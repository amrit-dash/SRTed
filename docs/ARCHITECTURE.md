# Architecture

SRTed has three parts: a React website, a handful of Firebase callable functions, and a Python worker that runs
as a Cloud Run Job, one execution per uploaded file.

```
browser ──upload──▶ Cloud Storage  uploads/{uid}/…            (deleted after processing; lifecycle rule 1 day)
   │
   └─ callable createJob ─▶ Firestore jobs/{id} (status "starting")
                           └─▶ Cloud Run Job "subs-worker", env JOB_ID={id}
                                  worker/main.py → worker/pipeline.py
                                  writes outputs/{uid}/{id}/<name> - <type>.srt
                                         outputs/{uid}/{id}/audio.mp3      (48 kbps copy for the editor)
                                  updates jobs/{id}: stage, progress, status done|error
browser watches jobs/{id} live; /edit/{id} saves outputs/{uid}/{id}/edited.srt
```

## Components

| Piece | Code | Runs on |
|---|---|---|
| Website | `web/` (Vite + React + Firebase JS SDK) | Firebase Hosting (`srted`, `srtgenai`, `ai-subs-amrit` sites) |
| Callable functions | `functions/src/index.ts` | Cloud Functions v2, `us-central1` |
| Worker | `worker/main.py` (job entrypoint), `worker/pipeline.py` (audio → SRT) | Cloud Run Job `subs-worker`, 2 vCPU / 4 GiB |
| Security rules | `firestore.rules`, `storage.rules` | Firebase |
| Infra script | `deploy.sh` | your machine (gcloud + firebase CLIs) |

## Callable functions

| Function | Who | What |
|---|---|---|
| `createJob` | allowlisted users, admins | Validates upload path, output type, language, models, pause length (off or 0.2–3 s) and the daily limit (20 files / 24 h, admins unlimited); creates `jobs/{id}` and starts the Cloud Run Job with `JOB_ID`. |
| `deleteJob` | owner or admin | Deletes the job doc, SRT, `edited.srt`, audio copy and any leftover upload. |
| `adminGetConfig` | admin | Reads key status, allowlist, admins, model settings. |
| `adminSetSarvamKey` | admin | Adds a new Secret Manager version for `sarvam-api-key` and destroys older ones. Rejects keys that don't look like `sk_…`. |
| `adminSetAccess` | admin | Adds/removes emails in `allowlist` and `admins`. |
| `adminFetchModels` | admin | Discovers usable Sarvam speech/translation models (see below) and stores them in `settings/models`. |
| `adminSetDefaults` | admin | Sets default speech and translation models. |

Model discovery: Sarvam has no model-list API for speech or translation. `adminFetchModels` sends an invalid
model name, reads the accepted names from the error, tries each one with 1 s of silence, and keeps the ones that work.

## Data (Firestore)

| Path | Contents |
|---|---|
| `jobs/{id}` | `uid`, `email`, `fileName`, `storagePath`, `output`, `language`, `sttModel`, `translateModel`, `pauseSplit`, `status` (`starting` → `queued` → `running` → `done`/`error`), `stage`, `progress` (0–100), `outputPath`, `audioPath`, `report`, `error`, timestamps |
| `allowlist/{email}` | presence = may upload |
| `admins/{email}` | presence = admin (also may upload) |
| `settings/models` | discovered models and defaults |
| `config/sarvam` | key metadata (never the key itself) |

## Access

Google sign-in only, with a verified email. Uploads are allowed only for emails in `allowlist` or `admins`; this is
enforced twice, in `storage.rules` and in `createJob`. Users can read their own jobs and outputs. The only output
file a user can write is `edited.srt` for their own job.

## Secrets

The Sarvam API key lives in Secret Manager as `sarvam-api-key` (only the newest version enabled). The worker gets it
as the `SARVAM_API_KEY` env var via `--set-secrets`. The key never reaches the browser or Firestore, and the worker's Sarvam client
replaces it with `***` in its error messages, which are stored on the job.

`web/src/firebaseConfig.json` holds the Firebase web config. Its `apiKey` is a public client identifier, not a
secret; access is controlled by the rules above.
