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
                                         outputs/{uid}/{id}/doc.json       (every word with its time + versions)
                                         outputs/{uid}/{id}/doc.orig.json  (untouched copy for "Restore AI version")
                                  updates jobs/{id}: stage, progress, status done|error
browser watches jobs/{id} live; /edit/{id} saves outputs/{uid}/{id}/doc.json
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
| `createJob` | allowlisted users, admins | Validates upload path, output type, language, models, pause length (off or 0.2–3 s) and the daily limit (20 files / 24 h, admins unlimited); picks the Sarvam key (`keySource`, see Secrets); creates `jobs/{id}` and starts the Cloud Run Job with `JOB_ID`. |
| `deleteJob` | owner or admin | Deletes the job doc, everything under `outputs/{uid}/{id}/` and any leftover upload. Refused while the worker is alive (heartbeat within 10 min). |
| `shareJob` | owner or admin (anyone can remove themselves) | Adds, changes or removes one person on a file (`view`, `edit` or `null`), up to 25 people. |
| `prepareWords` | owner, editor or admin | Gives an older file exact word times: runs the worker with `MODE=words` on `audio.mp3`. No Sarvam calls. |
| `setMyKey` | allowlisted users, admins | Tries the key on Sarvam, then stores it encrypted for the caller. |
| `removeMyKey` | anyone signed in | Deletes the caller's own key. |
| `setMyPrefs` | allowlisted users, admins | Saves the caller's defaults for new files. |
| `adminGetConfig` | admin | Reads admin key status, allowlist, who may use the admin key, admins. |
| `adminSetKeyAccess` | admin | Lets an approved person use the admin key, or stops them. |
| `adminSetSarvamKey` | admin | Adds a new Secret Manager version for `sarvam-api-key` and destroys older ones. Rejects keys that don't look like `sk_…`. |
| `adminSetAccess` | admin | Adds/removes emails in `allowlist` and `admins`. |
| `adminFetchModels` | admin | Discovers usable Sarvam speech/translation models (see below) and stores them in `settings/models`. |
| `adminSetDefaults` | admin | Sets default speech and translation models. |

Model discovery: Sarvam has no model-list API for speech or translation. `adminFetchModels` sends an invalid
model name, reads the accepted names from the error, tries each one with 1 s of silence, and keeps the ones that work.

## Data (Firestore)

| Path | Contents |
|---|---|
| `jobs/{id}` | `uid`, `email`, `fileName`, `storagePath`, `output`, `language`, `sttModel`, `translateModel`, `pauseSplit`, `keySource` (`own` or `admin`; missing on older jobs = `admin`), `status` (`starting` → `queued` → `running` → `done`/`error`), `stage`, `progress` (0–100), `outputPath`, `audioPath`, `wordsStatus`, `wordsError`, `sharedWith`, `editors`, `report`, `error`, timestamps. `updatedAt` is the worker's 1-minute heartbeat; 10 quiet minutes means it died and the UI shows the file as stopped. |
| `allowlist/{email}` | presence = may upload; `adminKey: true` = may also use the admin key |
| `admins/{email}` | presence = admin (also may upload) |
| `users/{uid}` | `key.last4` and `prefs` (own defaults); readable only by that person |
| `userKeys/{uid}` | encrypted Sarvam key; closed to every browser |
| `settings/models` | discovered models and defaults |
| `config/sarvam` | key metadata (never the key itself) |

## Access

Google sign-in only, with a verified email. Uploads are allowed only for emails in `allowlist` or `admins`; this is
enforced twice, in `storage.rules` and in `createJob`. The only output file a browser can write is `doc.json`.

| | Read job + files | Save `doc.json` | Share, delete |
|---|---|---|---|
| Owner | yes | yes, while approved | yes |
| Admin | any file | any file | any file |
| In `editors` | yes | yes | no |
| In `sharedWith` only | yes | no | no |

Shared people don't need to be on the allowlist, and sharing never gives upload rights. Emails in `sharedWith` and
`editors` are lowercase. Storage rules may read two Firestore documents per request, so keep the owner check first.

Two people can edit one file: the editor compares the live `doc.json` generation with the one it opened and asks before
replacing someone else's save. `savedBy` in the file's metadata names who saved last.

Files from before word documents may still have an `edited.srt`; it is read once as the starting point, never written.

## Secrets

A person's own key always wins, then the admin key if they are an admin or have `adminKey`, else `createJob` refuses
(`pickKeySource` in `functions/src/keys.ts`). The worker follows `keySource` and never falls back to the admin key.

Personal keys are sealed with AES-256-GCM, with the uid as associated data so a copied record won't open on another account.
The 32-byte master key is the secret `USER_KEY_ENCRYPTION`. `functions/src/keys.ts` seals and `worker/user_keys.py` opens;
change both together.

The admin Sarvam key lives in Secret Manager as `sarvam-api-key` (only the newest version enabled). The worker gets it
as the `SARVAM_API_KEY` env var via `--set-secrets`. The admin key never reaches the browser or Firestore, and the worker's Sarvam client
replaces it with `***` in its error messages, which are stored on the job.

`web/src/firebaseConfig.json` holds the Firebase web config. Its `apiKey` is a public client identifier, not a
secret; access is controlled by the rules above.
