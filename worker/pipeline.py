"""Audio -> sentence-level SRT.

Same rules as the hinglish-srt skill:
  * Sarvam saaras:v3 (mode=translit) on 2-9s segments cut at pauses -> verbatim text in Roman letters
  * MMS forced alignment -> word times -> one subtitle per sentence, shown only while spoken
  * verify: re-transcribe flagged subtitles at their exact times; drop ones with no speech, report the rest
  * output text transform (translation / native script) happens per subtitle, so timing is identical for all outputs
"""
import difflib
import json
import os
import re
import subprocess
import tempfile
import time
import wave
from concurrent.futures import ThreadPoolExecutor

import requests
import torch
from torchaudio.pipelines import MMS_FA as bundle

SARVAM = "https://api.sarvam.ai"
TRANSIENT_400 = "Failed to read the file"  # Sarvam's answer to an empty/truncated upload
RETRY_DELAYS_400 = (2, 4, 8, 16)
SR = 16000

# segmentation
TARGET, MAX_SEG, PAD = 6.0, 9.0, 0.15
# subtitles
MAX_LINE, MAX_UNIT = 42, 84
LINGER, MIN_DUR, ALIGN_PAD = 0.3, 0.8, 0.3
PAUSE_SPLIT = 0.6  # default: a gap this long between two words (laugh, beat, silence) ends the line


# --------------------------------------------------------------------------- Sarvam
class Sarvam:
    def __init__(self, key: str, workers: int = 2, stt_model: str = "saaras:v3", translate_model: str = "mayura:v1"):
        self.key, self.workers = key.strip(), workers
        self.stt_model, self.translate_model = stt_model, translate_model

    def _post(self, path, retries=8, **kw):
        """POST with retries.

        Every attempt rewinds each upload in `files` first: without that, a resend after a
        429/5xx/network error uploads an empty body and Sarvam answers
        400 "Failed to read the file". That 400 gets its own extra budget of
        len(RETRY_DELAYS_400) retries; 401/403 and any other 400 are final.
        """
        err, k, flaky = None, 0, 0
        while k < retries:
            for v in (kw.get("files") or {}).values():
                if isinstance(v, (tuple, list)) and len(v) > 1 and hasattr(v[1], "seek"):
                    v[1].seek(0)
            try:
                r = requests.post(SARVAM + path, headers={"api-subscription-key": self.key}, timeout=120, **kw)
                if r.status_code == 200:
                    return r.json()
                err = f"{r.status_code} {r.text[:300]}"
                if r.status_code == 400 and TRANSIENT_400 in r.text and flaky < len(RETRY_DELAYS_400):
                    time.sleep(RETRY_DELAYS_400[flaky])
                    flaky += 1
                    continue
                if r.status_code in (400, 401, 403):
                    break  # not retryable
            except requests.RequestException as e:
                err = str(e)
            k += 1
            time.sleep(2 * k)
        if self.key and err:
            err = err.replace(self.key, "***")
        raise RuntimeError(f"Sarvam {path} failed: {err}")

    def stt(self, wav_path: str) -> str:
        with open(wav_path, "rb") as f:
            j = self._post("/speech-to-text", files={"file": (os.path.basename(wav_path), f, "audio/wav")},
                           data={"model": self.stt_model, "mode": "translit"})
        return (j.get("transcript") or "").strip()

    def translate_en(self, text: str) -> str:
        j = self._post("/translate", json={"input": text, "source_language_code": "auto",
                                           "target_language_code": "en-IN", "model": self.translate_model})
        return j["translated_text"].strip()

    def to_script(self, text: str, lang: str) -> str:
        j = self._post("/transliterate", json={"input": text, "source_language_code": "en-IN",
                                               "target_language_code": lang})
        return j["transliterated_text"].strip()


# --------------------------------------------------------------------------- audio
def to_wav(src: str, dst: str):
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-i", src, "-vn", "-ac", "1", "-ar", str(SR),
                    "-c:a", "pcm_s16le", dst], check=True)


def load_wav(path: str) -> torch.Tensor:
    with wave.open(path) as w:
        assert w.getframerate() == SR and w.getnchannels() == 1
        raw = w.readframes(w.getnframes())
    return torch.frombuffer(bytearray(raw), dtype=torch.int16).float().unsqueeze(0) / 32768.0


def cut(wav_path: str, a: float, b: float, dst: str):
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-ss", f"{a:.3f}", "-to", f"{b:.3f}", "-i", wav_path, dst],
                   check=True)


# --------------------------------------------------------------------------- 1. segmentation
def segment(wav_path: str, audio: torch.Tensor):
    dur = audio.size(1) / SR
    log = subprocess.run(["ffmpeg", "-i", wav_path, "-af", "silencedetect=noise=-32dB:d=0.15", "-f", "null", "-"],
                         capture_output=True, text=True).stderr
    ss = [max(0.0, float(x)) for x in re.findall(r"silence_start: (-?[\d.]+)", log)]
    se = [float(x) for x in re.findall(r"silence_end: ([\d.]+)", log)]
    sil = list(zip(ss, se + [dur] * (len(ss) - len(se))))

    speech, t = [], 0.0
    for a, b in sil:
        if a > t + 0.05:
            speech.append([t, a])
        t = b
    if dur > t + 0.05:
        speech.append([t, dur])

    # RMS per 50ms frame, to cut long pause-less speech at the quietest point (gap between words)
    fr = int(SR * 0.05)
    n = audio.size(1) // fr
    rms = audio[0, : n * fr].reshape(n, fr).pow(2).mean(1).sqrt()

    def quietest(lo, hi):
        i0, i1 = int(lo / 0.05), min(int(hi / 0.05), n)
        return (i0 + int(torch.argmin(rms[i0:i1]))) * 0.05 + 0.025 if i1 > i0 else hi

    split = []
    for a, b in speech:
        while b - a > MAX_SEG:
            c = quietest(a + 3.5, a + 7.5)
            split.append([a, c])
            a = c
        split.append([a, b])

    segs = []
    for a, b in split:
        if segs and b - segs[-1][0] <= TARGET and a - segs[-1][1] < 0.6:
            segs[-1][1] = b
        elif segs and b - segs[-1][0] <= MAX_SEG and segs[-1][1] - segs[-1][0] < 2.0:
            segs[-1][1] = b
        else:
            segs.append([a, b])
    return segs, dur


# --------------------------------------------------------------------------- 2. transcription
def transcribe(sarvam: Sarvam, wav_path: str, segs, dur, work: str, progress=None):
    done = [0]

    def one(i):
        a, b = segs[i]
        f = os.path.join(work, f"seg{i:04d}.wav")
        cut(wav_path, max(0, a - PAD), min(dur, b + PAD), f)
        t = sarvam.stt(f)
        done[0] += 1
        if progress and done[0] % 5 == 0:
            progress(done[0] / len(segs))
        return t

    with ThreadPoolExecutor(sarvam.workers) as ex:  # >2 parallel triggers Sarvam rate limits
        texts = list(ex.map(one, range(len(segs))))
    return [(a, b, t) for (a, b), t in zip(segs, texts)]


# --------------------------------------------------------------------------- 3. alignment
_ONES = ("zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen "
         "sixteen seventeen eighteen nineteen").split()
_TENS = "_ _ twenty thirty forty fifty sixty seventy eighty ninety".split()


def _num(n):
    n = int(n)
    if n < 20:
        return _ONES[n]
    if n < 100:
        return _TENS[n // 10] + ("" if n % 10 == 0 else " " + _ONES[n % 10])
    if n < 1000:
        return _ONES[n // 100] + " hundred" + ("" if n % 100 == 0 else " " + _num(n % 100))
    return " ".join(_ONES[int(d)] for d in str(n))


def _norm(w):
    w = re.sub(r"\d+", lambda m: " " + _num(m.group()) + " ", w.lower())
    return [x for x in re.sub(r"[^a-z' ]", " ", w).replace("'", "").split() if x]


def split_units(text):
    """One unit per sentence; long sentences split near the middle (prefer comma); 1-word fragments merged."""
    out = []
    for s in re.split(r"(?<=[.?!])\s+", text.strip()):
        s = s.strip()
        while len(s) > MAX_UNIT:
            mid = len(s) // 2
            cands = [m.end() for m in re.finditer(r",\s", s) if 20 < m.end() < len(s) - 15]
            c = min(cands, key=lambda x: abs(x - mid)) if cands else s.rfind(" ", 0, mid + 10)
            if c <= 0:
                break
            out.append(s[:c].strip())
            s = s[c:].strip()
        if s:
            out.append(s)
    merged = []
    for u in out:
        if merged and len(u.split()) <= 1 and len(merged[-1]) + len(u) < 40:
            merged[-1] += " " + u
        else:
            merged.append(u)
    return merged


class Aligner:
    def __init__(self):
        self.model = bundle.get_model()
        self.tok = bundle.get_tokenizer()
        self.aligner = bundle.get_aligner()

    def align(self, audio: torch.Tensor, segs_text, progress=None, pause=PAUSE_SPLIT):
        """segs_text: [(start, end, text)] -> [{start, end, text, score}] one per sentence unit.
        pause > 0: also end a line wherever the speaker stops for at least `pause` seconds mid-sentence."""
        dur = audio.size(1) / SR
        subs = []
        for n, (a, b, text) in enumerate(segs_text):
            units = split_units(text)
            flat, owner, word_of = [], [], []  # token -> unit index, token -> (unit, word index)
            for k, u in enumerate(units):
                for j, w in enumerate(u.split()):
                    for x in _norm(w):
                        flat.append(x)
                        owner.append(k)
                        word_of.append((k, j))
            if not flat:
                continue
            s0, s1 = max(0.0, a - ALIGN_PAD), min(dur, b + ALIGN_PAD)
            clip = audio[:, int(s0 * SR):int(s1 * SR)]
            with torch.inference_mode():
                em, _ = self.model(clip)
                spans = self.aligner(em[0], self.tok(flat))
            ratio = clip.size(1) / em.size(1) / SR
            wt = []
            for w, sp in zip(flat, spans):
                st, en = s0 + sp[0].start * ratio, s0 + sp[-1].end * ratio
                cap = 0.09 * len(w) + 0.3  # stop a word stretching across laughter / pauses
                if en - st > cap:
                    mid = s0 + sp[len(sp) // 2].start * ratio
                    st, en = max(st, mid - cap / 2), min(en, mid + cap / 2)
                wt.append((st, en, sum(x.score * len(x) for x in sp) / sum(len(x) for x in sp)))
            for k, u in enumerate(units):
                idx = [i for i, o in enumerate(owner) if o == k]
                if not idx:
                    continue
                for piece, pidx in split_on_pauses(u, idx, word_of, wt, pause):
                    subs.append({"start": wt[pidx[0]][0], "end": wt[pidx[-1]][1], "text": piece,
                                 "score": sum(wt[i][2] for i in pidx) / len(pidx)})
            if progress and n % 10 == 0:
                progress(n / len(segs_text))
        subs.sort(key=lambda s: s["start"])
        finalize_times(subs, dur)
        return subs


def split_on_pauses(text, idx, word_of, wt, pause):
    """Cut one sentence where the speaker goes quiet (laughter, a beat, silence) for >= pause seconds.
    Returns [(text, token indices)]. Words with no sound tokens (pure punctuation) stay with the word before."""
    words = text.split()
    if pause <= 0 or len(words) < 2:
        return [(text, idx)]
    # time span of each spoken word in this sentence
    span = {}
    for i in idx:
        j = word_of[i][1]
        a, b = span.get(j, (wt[i][0], wt[i][1]))
        span[j] = (min(a, wt[i][0]), max(b, wt[i][1]))
    spoken = sorted(span)
    cuts = [spoken[n + 1] for n in range(len(spoken) - 1) if span[spoken[n + 1]][0] - span[spoken[n]][1] >= pause]
    if not cuts:
        return [(text, idx)]
    out, bounds = [], [0] + cuts + [len(words)]
    for a, b in zip(bounds, bounds[1:]):
        piece = " ".join(words[a:b]).strip().rstrip(",;:-–—").strip()
        pidx = [i for i in idx if a <= word_of[i][1] < b]
        if piece and pidx:
            out.append((piece, pidx))
    # a lone word cut off by a pause ("I ... am a slang") joins the next piece, unless it's a sentence of its own ("Bhai!")
    merged = []
    for piece, pidx in out:
        if merged and len(merged[-1][0].split()) == 1 and not re.search(r"[.?!]$", merged[-1][0]):
            prev, pi = merged.pop()
            piece, pidx = f"{prev} {piece}", pi + pidx
        merged.append((piece, pidx))
    if len(merged) > 1 and len(merged[-1][0].split()) == 1 and not re.search(r"[.?!]$", merged[-1][0]):
        last, li = merged.pop()
        merged[-1] = (f"{merged[-1][0]} {last}", merged[-1][1] + li)
    return [(p[0].upper() + p[1:], i) for p, i in merged] or [(text, idx)]


def finalize_times(subs, dur):
    for k, s in enumerate(subs):
        nxt = subs[k + 1]["start"] if k + 1 < len(subs) else dur
        s["end"] = min(max(s["end"] + LINGER, s["start"] + MIN_DUR), nxt - 0.04)
        s["end"] = max(s["end"], s["start"] + 0.2)


# --------------------------------------------------------------------------- 4. verification
def _words(t):
    return re.sub(r"[^a-z ]", "", t.lower()).split()


def verify(sarvam: Sarvam, wav_path: str, subs, dur, work: str):
    """Re-transcribe flagged subtitles (stretched or low alignment score) at their exact times.
    No speech at all -> drop the subtitle (invented by STT). Low match -> keep, add to review list with
    a transcription of a wider window so a human can fix it."""
    flagged = [i for i, s in enumerate(subs)
               if (s["end"] - s["start"] - LINGER) / max(len(s["text"]), 1) > 0.13 or s["score"] < 0.1]
    drop, review = set(), []

    def check(i):
        s = subs[i]
        f = os.path.join(work, f"chk{i:04d}.wav")
        cut(wav_path, s["start"], s["end"], f)
        got = sarvam.stt(f)
        ratio = difflib.SequenceMatcher(None, _words(s["text"]), _words(got)).ratio()
        wide = None
        if ratio < 0.5:
            f2 = os.path.join(work, f"chkw{i:04d}.wav")
            cut(wav_path, max(0, s["start"] - 3), min(dur, s["end"] + 3), f2)
            wide = sarvam.stt(f2)
        return i, got, ratio, wide

    with ThreadPoolExecutor(sarvam.workers) as ex:
        results = list(ex.map(check, flagged))
    for i, got, ratio, wide in results:
        s = subs[i]
        if not got.strip():
            drop.add(i)
            review.append({"start": round(s["start"], 2), "text": s["text"], "action": "removed",
                           "reason": "no speech found at this time"})
        elif ratio < 0.5:
            review.append({"start": round(s["start"], 2), "text": s["text"], "action": "check",
                           "heard_here": got, "heard_around": wide})
    kept = [s for i, s in enumerate(subs) if i not in drop]
    finalize_times(kept, dur)
    return kept, {"checked": len(flagged), "removed": len(drop), "review": review}


def spot_check(sarvam: Sarvam, wav_path: str, subs, work: str, n=8):
    """Random sample re-transcription: average text match = timing quality score."""
    import random
    if not subs:
        return None
    random.seed(0)
    pick = random.sample(range(len(subs)), min(n, len(subs)))

    def one(i):
        s = subs[i]
        f = os.path.join(work, f"spot{i:04d}.wav")
        cut(wav_path, s["start"], s["end"], f)
        return difflib.SequenceMatcher(None, _words(s["text"]), _words(sarvam.stt(f))).ratio()

    with ThreadPoolExecutor(sarvam.workers) as ex:
        r = list(ex.map(one, pick))
    return round(sum(r) / len(r), 3)


# --------------------------------------------------------------------------- 5. output text
def transform(sarvam: Sarvam, subs, output: str, lang: str):
    if output in ("hinglish", "english_audio"):
        return subs
    fn = sarvam.translate_en if output == "english" else (lambda t: sarvam.to_script(t, lang))
    with ThreadPoolExecutor(sarvam.workers) as ex:
        texts = list(ex.map(lambda s: fn(s["text"]), subs))
    return [{**s, "text": t} for s, t in zip(subs, texts)]


def wrap(t):
    if len(t) <= MAX_LINE:
        return t
    mid = len(t) // 2
    l, r = t.rfind(" ", 0, mid + 1), t.find(" ", mid)
    sp = l if r == -1 or (l != -1 and mid - l <= r - mid) else r
    return t if sp <= 0 else t[:sp] + "\n" + t[sp + 1:]


def ts(x):
    ms = int(round(x * 1000))
    h, ms = divmod(ms, 3600000)
    m, ms = divmod(ms, 60000)
    s, ms = divmod(ms, 1000)
    return f"{h:02}:{m:02}:{s:02},{ms:03}"


def to_srt(subs):
    return "".join(f"{n}\n{ts(s['start'])} --> {ts(s['end'])}\n{wrap(s['text'])}\n\n" for n, s in enumerate(subs, 1))


# --------------------------------------------------------------------------- full run
def run(src_path: str, sarvam: Sarvam, output="hinglish", lang="hi-IN", aligner: Aligner = None, progress=None,
        pause: float = PAUSE_SPLIT):
    """progress(stage, fraction). pause: split lines at mid-sentence gaps this long (0 = only at punctuation).
    Returns (srt_text, report)."""
    p = progress or (lambda *_: None)
    with tempfile.TemporaryDirectory() as work:
        wav_path = os.path.join(work, "audio.wav")
        p("preparing", 0)
        to_wav(src_path, wav_path)
        audio = load_wav(wav_path)
        segs, dur = segment(wav_path, audio)
        p("transcribing", 0)
        segs_text = transcribe(sarvam, wav_path, segs, dur, work, lambda f: p("transcribing", f))
        p("aligning", 0)
        aligner = aligner or Aligner()
        subs = aligner.align(audio, segs_text, lambda f: p("aligning", f), pause=pause)
        p("verifying", 0)
        subs, rep = verify(sarvam, wav_path, subs, dur, work)
        rep["spot_check"] = spot_check(sarvam, wav_path, subs, work)
        if output not in ("hinglish", "english_audio"):
            p("converting", 0)
        subs = transform(sarvam, subs, output, lang)
        rep.update({"duration": round(dur, 1), "segments": len(segs), "subtitles": len(subs),
                    "on_screen": round(sum(s["end"] - s["start"] for s in subs), 1)})
        return to_srt(subs), rep


if __name__ == "__main__":  # local: python pipeline.py in.mp4 out.srt [output] [lang]
    import sys
    key = os.environ.get("SARVAM_API_KEY") or open(os.path.expanduser("~/.sarvam_key")).read()
    srt, rep = run(sys.argv[1], Sarvam(key), *(sys.argv[3:5]),
                   progress=lambda st, f: print(f"{st} {f:.0%}", file=sys.stderr))
    open(sys.argv[2], "w").write(srt)
    print(json.dumps(rep, indent=1, ensure_ascii=False))
