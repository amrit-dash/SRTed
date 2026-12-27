# Deploy

Everything is deployed by `deploy.sh`. It is idempotent: re-running it is safe.

```bash
./deploy.sh your-project-id          # all: one-time setup + worker + app
./deploy.sh your-project-id worker   # after editing worker/ (Cloud Build, ~10 min)
./deploy.sh your-project-id app      # functions + rules + website
./deploy.sh your-project-id setup    # infra setup only
```

## Requirements

- `gcloud` and `firebase` CLIs, signed in as the account in `deploy.env`.
- `deploy.env`: copy `deploy.env.example` and set `ACCOUNT` (and `ADMIN` if the first admin is someone else). Git ignores it.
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
6. Seeds the first admin (`ADMIN` in `deploy.env`).

**worker**: builds `worker/` with Cloud Build into
`us-central1-docker.pkg.dev/<project>/subs/worker:latest` and (re)deploys the Cloud Run Job `subs-worker`
with `SARVAM_API_KEY` and `USER_KEY_ENCRYPTION` from Secret Manager and `BUCKET`.

**app**: writes the web Firebase config, builds `web/`, then `firebase deploy` for functions, Firestore and
Storage rules and indexes, and Hosting.

**worker** and **app** both first make sure the `USER_KEY_ENCRYPTION` secret exists. It is generated once. Don't replace or
delete it: every saved personal key would become unreadable and people would have to add theirs again.

## Upgrading a site from before personal keys

Deploy the worker before the app, or run the full deploy, which does it in that order. An old worker ignores `keySource` and
would run everything on the admin key.

After the upgrade, approved people who aren't admins can't start files until they add a key in Settings, or you switch on
**Admin key** for them on the Admin page.

## One-time manual steps

For a new project: change the three `site` names in `firebase.json` to your own Hosting sites and the matching addresses in
`deploy.sh` (storage CORS list), then Firebase console → Authentication → enable the Google provider.

## Rotating the admin Sarvam key

Use **Settings → Admin Sarvam key** on the site (calls `adminSetSarvamKey`), or:

```bash
printf %s "$NEW_KEY" | gcloud secrets versions add sarvam-api-key --data-file=-
```

then disable or destroy the old version (the Settings page destroys old versions for you). The next job picks up `latest`.

## Cost

The free tier covers normal use (Hosting, Firestore, Functions, Cloud Run at roughly 5–10 vCPU-min per hour of audio,
Storage in `us-central1`). Small fixed cost: Artifact Registry for the ~2.5 GB worker image. Sarvam usage is billed
by Sarvam. Set a budget alert on the project.
