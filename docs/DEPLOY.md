# Deploy

Everything is deployed by `deploy.sh`. It is idempotent: re-running it is safe.

```bash
./deploy.sh ai-subs-amrit          # all: one-time setup + worker + app
./deploy.sh ai-subs-amrit worker   # after editing worker/ (Cloud Build, ~10 min)
./deploy.sh ai-subs-amrit app      # functions + rules + website
./deploy.sh ai-subs-amrit setup    # infra setup only
```

## Requirements

- `gcloud` and `firebase` CLIs, signed in as the deploy account set at the top of `deploy.sh` (`ACCOUNT`).
- Node 22 (functions and web build).
- No local Docker: the worker image is built by Cloud Build.
- gcloud's bundled Python 3.14 breaks `gcloud storage`; the script uses Homebrew Python 3.13 when present.

## What each mode does

**setup**
1. Enables APIs (Run, Cloud Build, Artifact Registry, Secret Manager, Firestore, Storage, Functions, …).
2. Creates Firestore and the Storage bucket (`us-central1`, 1-day lifecycle on `uploads/`).
3. Creates the `subs` Artifact Registry repo with a cleanup policy that keeps the 2 newest images.
4. Creates the `sarvam-api-key` secret, seeding it from `~/.sarvam_key` if no version is enabled.
5. Creates the `subs-worker` service account and grants IAM to it and to the Functions service account.
6. Seeds the first admin (`ADMIN` in `deploy.sh`).

**worker**: builds `worker/` with Cloud Build into
`us-central1-docker.pkg.dev/<project>/subs/worker:latest` and (re)deploys the Cloud Run Job `subs-worker`
with `SARVAM_API_KEY` from Secret Manager and `BUCKET`.

**app**: writes the web Firebase config, builds `web/`, then `firebase deploy` for functions, Firestore and
Storage rules and indexes, and Hosting.

## One-time manual step

For a new project: Firebase console → Authentication → enable the Google provider.

## Rotating the Sarvam key

Use **Admin → Sarvam key** on the site (calls `adminSetSarvamKey`), or:

```bash
printf %s "$NEW_KEY" | gcloud secrets versions add sarvam-api-key --data-file=-
```

then disable or destroy the old version (the admin page destroys old versions for you). The next job picks up `latest`.

## Cost

The free tier covers normal use (Hosting, Firestore, Functions, Cloud Run at roughly 5–10 vCPU-min per hour of audio,
Storage in `us-central1`). Small fixed cost: Artifact Registry for the ~2.5 GB worker image. Sarvam usage is billed
by Sarvam. The project has a ₹500/month budget alert.
