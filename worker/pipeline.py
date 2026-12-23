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

    def word_spans(self, audio: torch.Tensor, a: float, b: float, words):
        """Time (start, end, score) of each display word, found in audio[a-pad : b+pad].
        Words with no sounds of their own (pure punctuation) get a zero-length span at the previous word's end."""
        dur = audio.size(1) / SR
        flat, owner = [], []
        for j, w in enumerate(words):
            for x in _norm(w):
                flat.append(x)
                owner.append(j)
        if not flat:
            return [(a, a, 0.0)] * len(words)
        s0, s1 = max(0.0, a - ALIGN_PAD), min(dur, b + ALIGN_PAD)
        clip = audio[:, int(s0 * SR):int(s1 * SR)]
        with torch.inference_mode():
            em, _ = self.model(clip)
            spans = self.aligner(em[0], self.tok(flat))
        ratio = clip.size(1) / em.size(1) / SR
        acc = {}
        for tok, j, sp in zip(flat, owner, spans):
            st, en = s0 + sp[0].start * ratio, s0 + sp[-1].end * ratio
            cap = 0.09 * len(tok) + 0.3  # stop a word stretching across laughter / pauses
            if en - st > cap:
                mid = s0 + sp[len(sp) // 2].start * ratio
                st, en = max(st, mid - cap / 2), min(en, mid + cap / 2)
            sc = sum(x.score * len(x) for x in sp) / sum(len(x) for x in sp)
            if j in acc:
                p0, p1, ps, pn = acc[j]
                acc[j] = (min(p0, st), max(p1, en), ps + sc, pn + 1)
            else:
                acc[j] = (st, en, sc, 1)
        out, last = [], a
        for j in range(len(words)):
            if j in acc:
                st, en, sc, n = acc[j]
                out.append((st, en, sc / n))
                last = en
            else:
                out.append((last, last, 0.0))
        return out

    def align(self, audio: torch.Tensor, segs_text, progress=None, pause=PAUSE_SPLIT):
        """segs_text: [(start, end, text)] -> [{start, end, text, score, words}] one per sentence unit,
        words = [[word, start, end], ...]. pause > 0: also end a line wherever the speaker stops for at
        least `pause` seconds mid-sentence."""
        dur = audio.size(1) / SR
        subs = []
        for n, (a, b, text) in enumerate(segs_text):
            units = split_units(text)
            allw, unit_of = [], []
            for k, u in enumerate(units):
                for w in u.split():
                    allw.append(w)
                    unit_of.append(k)
            if not allw or not any(_norm(w) for w in allw):
                continue
            spans = self.word_spans(audio, a, b, allw)
            for k in range(len(units)):
                idx = [j for j, o in enumerate(unit_of) if o == k]
                if not idx:
                    continue
                for piece in split_on_pauses([allw[j] for j in idx], [spans[j] for j in idx], pause):
                    ws = [[w, st, en] for w, (st, en, _) in piece]
                    scores = [sc for _, (_, _, sc) in piece if sc > 0] or [0.0]
                    subs.append({"start": ws[0][1], "end": ws[-1][2], "text": " ".join(w[0] for w in ws),
                                 "score": sum(scores) / len(scores), "words": ws})
            if progress and n % 10 == 0:
                progress(n / len(segs_text))
        subs.sort(key=lambda s: s["start"])
        finalize_times(subs, dur)
        return subs


def split_on_pauses(words, spans, pause):
    """Cut one sentence where the speaker goes quiet (laughter, a beat, silence) for >= pause seconds.
    words: display words; spans: (start, end, score) per word. Returns pieces: [[(word, span), ...], ...]."""
    items = list(zip(words, spans))
    if pause <= 0 or len(items) < 2:
        return [items]
    pieces, cur = [], [items[0]]
    for prev, it in zip(items, items[1:]):
        spoken = it[1][1] > it[1][0]  # words with no sound of their own never start a new line
        if spoken and it[1][0] - prev[1][1] >= pause:
            pieces.append(cur)
            cur = []
        cur.append(it)
    pieces.append(cur)
    if len(pieces) == 1:
        return pieces

    def lone(p):  # a single word with no sentence end: "I ... am a slang" -> keep "I" with the next part
        return len(p) == 1 and not re.search(r"[.?!]$", p[0][0])
    merged = []
    for p in pieces:
        if merged and lone(merged[-1]):
            p = merged.pop() + p
        merged.append(p)
    if len(merged) > 1 and lone(merged[-1]):
        last = merged.pop()
        merged[-1] = merged[-1] + last
    out = []
    for p in merged:  # tidy the cut: no dangling comma at the end, capital at the start
        p = [list(x) for x in p]
        p[-1][0] = p[-1][0].rstrip(",;:-–—") or p[-1][0]
        p[0][0] = p[0][0][:1].upper() + p[0][0][1:]
        out.append([(w, sp) for w, sp in p])
    return out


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
    return [{**s, "text": t, "words": remap_words(s["words"], t)} for s, t in zip(subs, texts)]


def remap_words(src, text):
    """Word times for converted text. Same word count (usual for native script): one to one.
    Otherwise (translation): spread over the spoken span by word length. Marked approximate in the doc."""
    tw = text.split()
    if not tw:
        return []
    if len(tw) == len(src):
        return [[t, w[1], w[2]] for t, w in zip(tw, src)]
    a, b = src[0][1], src[-1][2]
    total = sum(len(t) + 1 for t in tw)
    out, t0 = [], a
    for t in tw:
        d = (b - a) * (len(t) + 1) / total
        out.append([t, round(t0, 3), round(t0 + d, 3)])
        t0 += d
    return out


def build_doc(subs, approx=False, pause=PAUSE_SPLIT):
    """The editable word document: every word with its time, plus caption breaks per version.
    Captions render as first word start -> last word end + pad (pad = linger, default LINGER)."""
    words, breaks, nid = [], [], 1
    for s in subs:
        ws = s.get("words") or [[s["text"], s["start"], max(s["start"], s["end"] - LINGER)]]
        breaks.append(nid)
        for k, (t, a, b) in enumerate(ws):
            w = {"id": nid, "t": t, "s": round(a, 3), "e": round(max(a, b), 3)}
            if k == len(ws) - 1:
                pad = round(s["end"] - w["e"], 3)
                if abs(pad - LINGER) > 0.005:
                    w["pad"] = max(0.0, pad)
            words.append(w)
            nid += 1
    return {"v": 1, "approx": approx, "pause": pause, "nextId": nid, "words": words,
            "versions": [{"id": "sentences", "name": "Sentences", "breaks": breaks}]}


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


# --------------------------------------------------------------------------- backfill: word timings for existing files
def parse_srt(text):
    out = []
    for block in re.split(r"\n\s*\n", text.replace("\r", "").strip()):
        lines = block.split("\n")
        k = next((i for i, l in enumerate(lines) if "-->" in l), None)
        if k is None:
            continue
        a, b = [x.strip() for x in lines[k].split("-->")]
        sec = lambda t: (lambda h, m, rest: int(h) * 3600 + int(m) * 60 + float(rest.replace(",", ".")))(*t.split(":"))
        txt = " ".join(" ".join(lines[k + 1:]).split())
        if txt:
            out.append({"start": sec(a), "end": sec(b), "text": txt})
    return sorted(out, key=lambda c: c["start"])


def doc_captions(doc):
    """Sentences-version captions of a doc: [(start, end, [word dicts])]."""
    ws, br = doc["words"], set(doc["versions"][0]["breaks"])
    caps, cur = [], []
    for w in ws:
        if w["id"] in br and cur:
            caps.append(cur)
            cur = []
        cur.append(w)
    if cur:
        caps.append(cur)
    out = []
    for c in caps:
        spoken = [w for w in c if w["t"].strip()] or c
        out.append((spoken[0]["s"], spoken[-1]["e"] + spoken[-1].get("pad", LINGER), c))
    return out


def realign_doc(aligner: Aligner, audio: torch.Tensor, doc, progress=None):
    """Re-time every word of a doc against the audio, caption by caption. Keeps word ids, text, versions and
    each caption's on-screen end (stored as the last word's pad)."""
    caps = doc_captions(doc)
    for n, (a, b, ws) in enumerate(caps):
        spoken = [w for w in ws if w["t"].strip()]
        if not spoken:
            continue
        spans = aligner.word_spans(audio, a, max(a + 0.1, b - LINGER), [w["t"] for w in spoken])
        for w, (st, en, _) in zip(spoken, spans):
            w["s"], w["e"] = round(st, 3), round(max(st, en), 3)
        last = spoken[-1]
        pad = round(b - last["e"], 3)
        last.pop("pad", None)
        if abs(pad - LINGER) > 0.005:
            last["pad"] = max(0.0, pad)
        if progress and n % 10 == 0:
            progress(n / max(1, len(caps)))
    doc["approx"] = False
    return doc


def doc_from_srt(text, pause=PAUSE_SPLIT):
    """Words spread evenly over each caption: a starting point that realign_doc then times properly."""
    subs = []
    for c in parse_srt(text):
        tw = c["text"].split()
        span = max(0.1, c["end"] - LINGER - c["start"])
        ws = [[t, c["start"] + span * i / len(tw), c["start"] + span * (i + 1) / len(tw)] for i, t in enumerate(tw)]
        subs.append({**c, "words": ws})
    return build_doc(subs, approx=True, pause=pause)


# --------------------------------------------------------------------------- full run
def run(src_path: str, sarvam: Sarvam, output="hinglish", lang="hi-IN", aligner: Aligner = None, progress=None,
        pause: float = PAUSE_SPLIT):
    """progress(stage, fraction). pause: split lines at mid-sentence gaps this long (0 = only at punctuation).
    Returns (srt_text, report, doc)."""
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
        doc = build_doc(subs, approx=output == "english", pause=pause)
        rep.update({"duration": round(dur, 1), "segments": len(segs), "subtitles": len(subs),
                    "on_screen": round(sum(s["end"] - s["start"] for s in subs), 1)})
        return to_srt(subs), rep, doc


if __name__ == "__main__":  # local: python pipeline.py in.mp4 out.srt [output] [lang]
    import sys
    key = os.environ.get("SARVAM_API_KEY") or open(os.path.expanduser("~/.sarvam_key")).read()
    srt, rep, _ = run(sys.argv[1], Sarvam(key), *(sys.argv[3:5]),
                   progress=lambda st, f: print(f"{st} {f:.0%}", file=sys.stderr))
    open(sys.argv[2], "w").write(srt)
    print(json.dumps(rep, indent=1, ensure_ascii=False))
