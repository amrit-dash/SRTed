# SRTed

Said “sorted”. Tagline: *Your subtitles, SRTed.* AI subtitles for stand-up and Hinglish videos.

Upload audio or video, get an SRT with one subtitle per sentence, shown only while it's spoken.
Outputs: Hinglish (Roman letters, verbatim), English translation, native script, or English speech.

Live: https://srted.web.app (also https://srtgenai.web.app and https://ai-subs-amrit.web.app). Admin: `/admin`.
Firebase / GCP project: `ai-subs-amrit` ("SRTed"), Blaze, ₹500/month budget alert. Region `us-central1`.

## Docs

- [Architecture](docs/ARCHITECTURE.md): components, functions, data model, access, secrets
- [Worker pipeline](docs/WORKER.md): stages, output types, Sarvam retries, tunables
- [Deploy](docs/DEPLOY.md): `deploy.sh` modes, setup, key rotation, cost
- [Development](docs/DEVELOPMENT.md): local runs, tests, layout
- [Changelog](CHANGELOG.md)

## How it works

```
browser ──upload──▶ Cloud Storage uploads/{uid}/…          (deleted after processing, lifecycle 1 day)
   │
   └─callable createJob ─▶ Firestore jobs/{id} ─▶ Cloud Run Job "subs-worker" (JOB_ID override)
                                                    1. ffmpeg → 16 kHz mono wav
                                                    2. cut 2–9 s segments at pauses
                                                    3. Sarvam STT (chosen model, mode=translit)
                                                    4. MMS forced alignment → one subtitle per sentence,
                                                       also split where the speaker pauses ≥ pauseSplit s (default 0.6)
                                                    5. verify: re-transcribe flagged lines, drop invented ones
                                                    6. translate / transliterate per line (if chosen)
                                                  ─▶ outputs/{uid}/{id}/<name> - <type>.srt + audio.mp3 (48 kbps, for the editor)
browser editor (/edit/{id}) ── plays audio.mp3, edits text/times ──▶ outputs/{uid}/{id}/edited.srt (Download prefers it)
```

| Piece | Where |
|---|---|
| Website (Vite + React) | `web/` → Firebase Hosting, two sites |
| Callable functions | `functions/src/index.ts`: `createJob`, `deleteJob`, `shareJob`, `adminGetConfig`, `adminSetSarvamKey`, `adminSetAccess`, `adminFetchModels`, `adminSetDefaults` |
| Worker | `worker/` → Docker image (CPU torch + baked 1.2 GB MMS model) → Cloud Run Job, 2 vCPU / 4 GiB |
| Sarvam key | Secret Manager `sarvam-api-key` (only newest version enabled) |
| Data | Firestore: `jobs`, `allowlist/{email}`, `admins/{email}`, `settings/models`, `config/sarvam` |

Access: Google sign-in; only emails in `allowlist` or `admins` can upload (enforced in Storage rules and
`createJob`). 20 files per user per day (admins unlimited).

Models: Sarvam has no model-list API for speech/translation. **Fetch models** (admin) sends an invalid model
name, reads the accepted names from the error, tries each with 1 s of silence, and stores the result in
`settings/models`. Users pick per file under *Models*; admins set defaults.

Editor: each finished file has **Play and edit**. Audio plays with the current line on a video-style screen; the
timeline shows the waveform with draggable subtitle blocks (drag edges = start/end, drag body = move, wheel = scroll,
ctrl/cmd + wheel = zoom). Lines: edit text and times, set start/end to the playhead, split at playhead, join with next,
add, delete, undo/redo. Save writes `edited.srt` (Storage rule lets the owner write only that file).
**Words and versions:** the worker saves `doc.json`: every word with its time, plus caption breaks per version
(`web/src/doc.ts` explains the model). Text and timing edits change the words, so they show in every version and
every download; splits and joins are per version. "+ New version" makes "up to N words" captions (breaks still
respect sentence ends and pauses, no single-word leftovers). Download offers SRT or a karaoke ASS (word lit as it's
spoken, or classic fill), styled in the browser. Older files get estimated word times until "Get exact word timings"
runs `prepareWords` (worker `MODE=words`: re-aligns words from `audio.mp3`, no Sarvam cost).

**Sharing:** the owner shares one file by email as *Can edit* or *Can view* (`shareJob` writes `sharedWith` and
`editors` on the job; Firestore and Storage rules read them). People see it under "Shared with you" after signing in
with that email; they don't need to be on the allowlist, and sharing never gives upload rights. No email is sent.
Admins can open, edit, share and delete any file from `/admin`. Saving
compares the stored `doc.json` generation with the one opened, so two editors can't silently overwrite each other.

**Delete** removes the job doc, SRT, edits, audio copy and any leftover upload (`deleteJob`, owner or admin).

## Deploy

```bash
./deploy.sh ai-subs-amrit          # everything (idempotent)
./deploy.sh ai-subs-amrit worker   # after editing worker/  (~10 min Cloud Build)
./deploy.sh ai-subs-amrit app      # functions + rules + website
```
Runs as amrit.dash60@gmail.com. Needs `gcloud`, `firebase`, Node 22. No Docker needed (Cloud Build).
gcloud's bundled Python 3.14 breaks `gcloud storage`; the script uses Homebrew Python 3.13 when present.

One-time manual step for a new project: Firebase console → Authentication → enable Google.

Local worker run (needs ffmpeg + `pip install torch==2.5.1 torchaudio==2.5.1 requests`):
`SARVAM_API_KEY=… python worker/pipeline.py in.mp4 out.srt hinglish`

Tests: `cd worker && python -m pytest -q tests` (see [Development](docs/DEVELOPMENT.md)).

## Cost

Free tier covers normal use: Hosting, Firestore, Functions, Cloud Run (~5–10 vCPU-min per hour of audio),
Storage in us-central1. Small fixed cost: Artifact Registry for the ~2.5 GB worker image (cleanup keeps 2).
Sarvam usage is billed by Sarvam.
