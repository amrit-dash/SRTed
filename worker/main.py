"""Cloud Run Job entrypoint. One execution = one job document (JOB_ID env override)."""
import json
import os
import threading
import subprocess
import tempfile
import time
import traceback
import urllib.parse

import google.auth
import google.auth.transport.requests

from google.cloud import firestore, storage

import pipeline

JOB_ID = os.environ["JOB_ID"]
BUCKET = os.environ["BUCKET"]
KEY = os.environ["SARVAM_API_KEY"]  # mounted from Secret Manager (sarvam-api-key:latest)

STAGES = ["preparing", "transcribing", "aligning", "verifying", "converting"]
WEIGHT = {"preparing": (0, 3), "transcribing": (3, 60), "aligning": (60, 75), "verifying": (75, 92),
          "converting": (92, 99)}


def extract_audio(bucket, path, wav, mp3, workdir):
    """16 kHz mono WAV for the pipeline + small mono MP3 (about 0.35 MB per minute) for the browser editor."""
    outs = ["-vn", "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", wav, "-vn", "-ac", "1", "-ar", "22050", "-b:a", "48k", mp3]
    creds, _ = google.auth.default(scopes=["https://www.googleapis.com/auth/devstorage.read_only"])
    creds.refresh(google.auth.transport.requests.Request())
    url = f"https://storage.googleapis.com/{bucket.name}/{urllib.parse.quote(path)}"
    r = subprocess.run(["ffmpeg", "-v", "error", "-y", "-headers", f"Authorization: Bearer {creds.token}\r\n", "-i", url, *outs],
                       capture_output=True, text=True)
    if r.returncode == 0 and os.path.getsize(wav) > 1000:
        return
    print("streaming the audio failed, downloading instead:", r.stderr[-500:])
    src = os.path.join(workdir, "input" + os.path.splitext(path)[1].lower())
    bucket.blob(path).download_to_filename(src)
    try:
        subprocess.run(["ffmpeg", "-v", "error", "-y", "-i", src, *outs], check=True)
    finally:
        os.remove(src)


def prepare_words(ref, job, bucket):
    """MODE=words: give an older file exact word timings from its saved audio copy. No Sarvam calls."""
    base = f"outputs/{job['uid']}/{JOB_ID}"
    ref.update({"wordsStatus": "preparing", "updatedAt": firestore.SERVER_TIMESTAMP})
    try:
        with tempfile.TemporaryDirectory() as d:
            mp3, wav = os.path.join(d, "audio.mp3"), os.path.join(d, "audio.wav")
            bucket.blob(job["audioPath"]).download_to_filename(mp3)
            pipeline.to_wav(mp3, wav)
            audio = pipeline.load_wav(wav)
            pause = float(job.get("pauseSplit", pipeline.PAUSE_SPLIT))
            aligner = pipeline.Aligner()
            existing = bucket.blob(f"{base}/doc.json")
            if existing.exists():  # the person already edited with estimated timings: keep their words and versions
                doc = json.loads(existing.download_as_text())
            else:
                edited = bucket.blob(f"{base}/edited.srt")
                src = edited if edited.exists() else bucket.blob(job["outputPath"])
                doc = pipeline.doc_from_srt(src.download_as_text(), pause)
            doc = pipeline.realign_doc(aligner, audio, doc)
            if not bucket.blob(f"{base}/doc.orig.json").exists():  # "Restore AI version" starts from the original SRT
                orig = pipeline.realign_doc(aligner, audio, pipeline.doc_from_srt(bucket.blob(job["outputPath"]).download_as_text(), pause))
                bucket.blob(f"{base}/doc.orig.json").upload_from_string(json.dumps(orig), content_type="application/json")
            bucket.blob(f"{base}/doc.json").upload_from_string(json.dumps(doc), content_type="application/json")
        ref.update({"wordsStatus": "ready", "updatedAt": firestore.SERVER_TIMESTAMP})
    except Exception as e:
        traceback.print_exc()
        ref.update({"wordsStatus": "error", "wordsError": str(e)[:500]})
        raise


def main():
    db = firestore.Client()
    ref = db.collection("jobs").document(JOB_ID)
    job = ref.get().to_dict()
    if os.environ.get("MODE") == "words":
        if job and job.get("status") == "done" and job.get("audioPath"):
            prepare_words(ref, job, storage.Client().bucket(BUCKET))
        return
    if not job or job.get("status") not in ("queued", "starting"):
        print(f"job {JOB_ID} missing or already handled: {job and job.get('status')}")
        return
    ref.update({"status": "running", "stage": "preparing", "progress": 0, "startedAt": firestore.SERVER_TIMESTAMP,
                "updatedAt": firestore.SERVER_TIMESTAMP})
    last = [0.0]
    alive = threading.Event()

    def heartbeat():  # proves the worker is alive even in long quiet stages; the app shows "stopped" if this goes silent
        while not alive.wait(60):
            try:
                ref.update({"updatedAt": firestore.SERVER_TIMESTAMP})
            except Exception as e:  # never let the heartbeat kill the job
                print("heartbeat failed:", e)
    threading.Thread(target=heartbeat, daemon=True).start()

    def progress(stage, frac):
        lo, hi = WEIGHT.get(stage, (0, 100))
        now = time.time()
        if now - last[0] < 3 and frac not in (0, 1):
            return  # keep Firestore writes low
        last[0] = now
        ref.update({"stage": stage, "progress": int(lo + (hi - lo) * min(frac, 1)), "updatedAt": firestore.SERVER_TIMESTAMP})

    bucket = storage.Client().bucket(BUCKET)
    try:
        with tempfile.TemporaryDirectory() as d:
            # Cloud Run's disk is RAM: never keep the (up to 2 GB) video around. Pull only the audio out of it,
            # streamed straight from Cloud Storage; fall back to download -> extract -> delete.
            src, preview = os.path.join(d, "audio.wav"), os.path.join(d, "audio.mp3")
            extract_audio(bucket, job["storagePath"], src, preview, d)
            srt, report, doc = pipeline.run(src, pipeline.Sarvam(KEY, stt_model=job.get("sttModel", "saaras:v3"),
                                                       translate_model=job.get("translateModel", "mayura:v1")), job.get("output", "hinglish"),
                                       job.get("language", "hi-IN"), progress=progress,
                                       pause=float(job.get("pauseSplit", pipeline.PAUSE_SPLIT)))
            audio_path = f"outputs/{job['uid']}/{JOB_ID}/audio.mp3"
            bucket.blob(audio_path).upload_from_filename(preview, content_type="audio/mpeg")
        base = os.path.splitext(job["fileName"])[0]
        label = {"hinglish": "Hinglish", "english": "English", "native": job.get("language", "native"),
                 "english_audio": "English"}.get(job.get("output"), "subs")
        out_path = f"outputs/{job['uid']}/{JOB_ID}/{base} - {label}.srt"
        bucket.blob(out_path).upload_from_string(srt, content_type="application/x-subrip; charset=utf-8")
        doc_json = json.dumps(doc, ensure_ascii=False)  # every word with its time: versions + edits build on this
        for name in ("doc.json", "doc.orig.json"):
            bucket.blob(f"outputs/{job['uid']}/{JOB_ID}/{name}").upload_from_string(doc_json, content_type="application/json")
        bucket.blob(job["storagePath"]).delete()  # don't keep user media around
        report["models"] = {"stt": job.get("sttModel", "saaras:v3"), "translate": job.get("translateModel", "mayura:v1"),
                            "aligner": "MMS_FA"}
        report["pauseSplit"] = float(job.get("pauseSplit", pipeline.PAUSE_SPLIT))
        alive.set()
        ref.update({"status": "done", "stage": "done", "progress": 100, "outputPath": out_path, "audioPath": audio_path,
                    "report": report, "wordsStatus": "ready", "finishedAt": firestore.SERVER_TIMESTAMP})
    except Exception as e:
        traceback.print_exc()
        alive.set()
        ref.update({"status": "error", "error": str(e)[:1000], "finishedAt": firestore.SERVER_TIMESTAMP})
        raise


if __name__ == "__main__":
    main()
