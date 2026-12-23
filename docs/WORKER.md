# Worker pipeline

`worker/pipeline.py` turns one audio or video file into a sentence-level SRT. `worker/main.py` wraps it as a
Cloud Run Job: it reads `jobs/{JOB_ID}`, downloads the upload, calls `pipeline.run`, uploads the SRT and an MP3
preview, and reports progress back to Firestore (writes throttled to one every 3 s).

## Stages

Progress weights shown in the UI: preparing 0–3 %, transcribing 3–60 %, aligning 60–75 %, verifying 75–92 %,
converting 92–99 %.

1. **Preparing**: `ffmpeg` converts the input to 16 kHz mono WAV (`to_wav`).
2. **Segmenting**: `segment` finds speech with `silencedetect` (−32 dB, 0.15 s) and cuts it into 2–9 s pieces
   (target 6 s). Long stretches without a pause are cut at the quietest 50 ms frame.
3. **Transcribing**: each segment goes to Sarvam speech-to-text (`saaras:v3` by default, `mode=translit`),
   which returns verbatim text in Roman letters. Runs `Sarvam.workers` (2) requests in parallel.
4. **Aligning**: torchaudio's MMS forced aligner gives a time for every word. Text is split into one subtitle per
   sentence, and also wherever the speaker pauses for at least `pauseSplit` seconds (default 0.6; 0 = punctuation
   only). Subtitles show only while spoken, plus a short linger (0.3 s, minimum 0.8 s on screen).
5. **Verifying**: subtitles that look stretched or have a low alignment score are re-transcribed at their exact
   times. No speech at all means the line was invented by STT and is dropped; a weak match is kept and added to the
   review list in the job report.
6. **Converting**: per-line transform for the chosen output, so timing is identical for every output type.

## Output types

| `output` | Text |
|---|---|
| `hinglish` | Verbatim, Roman letters (no transform) |
| `english` | Sarvam translate to English (`mayura:v1` by default) |
| `native` | Transliterated to the native script of `language` (`hi-IN`, `bn-IN`, `gu-IN`, `kn-IN`, `ml-IN`, `mr-IN`, `od-IN`, `pa-IN`, `ta-IN`, `te-IN`) |
| `english_audio` | For English speech; verbatim |

Lines longer than 42 characters wrap onto two lines at the space nearest the middle.

## Sarvam client and retries

`Sarvam._post` does one `requests.post` per attempt (120 s timeout):

- **Every attempt rewinds uploads.** Each file object in `files` is `seek(0)`'d first. Without this, a retry
  re-sends an exhausted file handle, uploads an empty body, and Sarvam answers
  `400 Failed to read the file, please check the audio format.`
- **429, 5xx and network errors**: up to 8 attempts, sleeping 2, 4, 6, … s between them.
- **400 containing "Failed to read the file"**: treated as transient, with its own extra budget of 4 retries
  (2 / 4 / 8 / 16 s) that does not use up the 8 above.
- **401, 403 and every other 400**: final, no retry.
- The final `RuntimeError` never contains the API key.

## Tunables (top of `pipeline.py`)

| Name | Default | Meaning |
|---|---|---|
| `TARGET`, `MAX_SEG`, `PAD` | 6.0, 9.0, 0.15 s | segment length target / max, padding |
| `MAX_LINE`, `MAX_UNIT` | 42, 84 chars | line wrap width, longest subtitle text |
| `LINGER`, `MIN_DUR`, `ALIGN_PAD` | 0.3, 0.8, 0.3 s | on-screen linger, minimum duration, alignment padding |
| `PAUSE_SPLIT` | 0.6 s | default mid-sentence pause that ends a line |
| `TRANSIENT_400`, `RETRY_DELAYS_400` | see above | transient-400 detection and backoff |

## Image

`worker/Dockerfile`: `python:3.11-slim` + ffmpeg, CPU-only torch/torchaudio 2.5.1, and the 1.2 GB MMS model baked
in at build time (`TORCH_HOME=/models`) so jobs don't download it. Only `pipeline.py` and `main.py` are copied in.

## Word document

`run()` returns `(srt, report, doc)`. `doc` holds every word with its start and end plus the caption breaks of each
version; `main.py` saves it as `doc.json` and `doc.orig.json`. The browser side is `web/src/doc.ts`.
Translated text has no real word times, so they are spread by word length and marked `approx`.

`MODE=words` (set by `prepareWords`) skips transcription and re-times an existing file's words from `audio.mp3`.
