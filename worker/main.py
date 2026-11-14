"""Cloud Run Job entrypoint. One execution = one job document (JOB_ID env override)."""
import os
import subprocess
import tempfile
import time
import traceback

from google.cloud import firestore, storage

import pipeline

JOB_ID = os.environ["JOB_ID"]
BUCKET = os.environ["BUCKET"]
KEY = os.environ["SARVAM_API_KEY"]  # mounted from Secret Manager (sarvam-api-key:latest)

STAGES = ["preparing", "transcribing", "aligning", "verifying", "converting"]
WEIGHT = {"preparing": (0, 3), "transcribing": (3, 60), "aligning": (60, 75), "verifying": (75, 92),
          "converting": (92, 99)}


def main():
    db = firestore.Client()
    ref = db.collection("jobs").document(JOB_ID)
    job = ref.get().to_dict()
    if not job or job.get("status") not in ("queued", "starting"):
        print(f"job {JOB_ID} missing or already handled: {job and job.get('status')}")
        return
    ref.update({"status": "running", "stage": "preparing", "progress": 0, "startedAt": firestore.SERVER_TIMESTAMP})
    last = [0.0]

    def progress(stage, frac):
        lo, hi = WEIGHT.get(stage, (0, 100))
        now = time.time()
        if now - last[0] < 3 and frac not in (0, 1):
            return  # keep Firestore writes low
        last[0] = now
        ref.update({"stage": stage, "progress": int(lo + (hi - lo) * min(frac, 1))})

    bucket = storage.Client().bucket(BUCKET)
    try:
        with tempfile.TemporaryDirectory() as d:
            src = os.path.join(d, "input" + os.path.splitext(job["fileName"])[1].lower())
            bucket.blob(job["storagePath"]).download_to_filename(src)
            # small mono MP3 for the in-browser editor (about 0.35 MB per minute)
            preview = os.path.join(d, "audio.mp3")
            subprocess.run(["ffmpeg", "-v", "error", "-y", "-i", src, "-vn", "-ac", "1", "-ar", "22050", "-b:a", "48k", preview],
                           check=True)
            srt, report = pipeline.run(src, pipeline.Sarvam(KEY, stt_model=job.get("sttModel", "saaras:v3"),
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
        bucket.blob(job["storagePath"]).delete()  # don't keep user media around
        report["models"] = {"stt": job.get("sttModel", "saaras:v3"), "translate": job.get("translateModel", "mayura:v1"),
                            "aligner": "MMS_FA"}
        report["pauseSplit"] = float(job.get("pauseSplit", pipeline.PAUSE_SPLIT))
        ref.update({"status": "done", "stage": "done", "progress": 100, "outputPath": out_path, "audioPath": audio_path,
                    "report": report, "finishedAt": firestore.SERVER_TIMESTAMP})
    except Exception as e:
        traceback.print_exc()
        ref.update({"status": "error", "error": str(e)[:1000], "finishedAt": firestore.SERVER_TIMESTAMP})
        raise


if __name__ == "__main__":
    main()
