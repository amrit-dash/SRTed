#!/usr/bin/env bash
# Usage: ./deploy.sh <project-id> [all|worker|app]
#   all    (default) one-time setup + worker image + functions/rules/hosting. Safe to re-run.
#   worker rebuild + redeploy only the Cloud Run Job (after editing worker/)
#   app    redeploy functions, rules and website only
set -euo pipefail

PROJECT=${1:?project id required}
WHAT=${2:-all}
cd "$(dirname "$0")"
[ -f deploy.env ] && . ./deploy.env     # your ACCOUNT and ADMIN; not in git, see deploy.env.example
ACCOUNT=${ACCOUNT:?set ACCOUNT in deploy.env (the Google account to deploy as)}
ADMIN=${ADMIN:-$ACCOUNT}                # first admin (seeded once)
REGION=us-central1                      # Cloud Storage free tier region
BUCKET=$PROJECT.firebasestorage.app
IMG=$REGION-docker.pkg.dev/$PROJECT/subs/worker:latest
WORKER_SA=subs-worker@$PROJECT.iam.gserviceaccount.com

export CLOUDSDK_CORE_ACCOUNT=$ACCOUNT CLOUDSDK_CORE_PROJECT=$PROJECT
# gcloud's bundled Python 3.14 crashes in `gcloud storage` (ssl.PROTOCOL_TLSv1 removed); 3.13 works
[ -x /opt/homebrew/bin/python3.13 ] && export CLOUDSDK_PYTHON=/opt/homebrew/bin/python3.13
FB=(firebase --account "$ACCOUNT" --project "$PROJECT" --non-interactive)
log() { printf '\n\033[1m== %s\033[0m\n' "$*"; }
NUM=$(gcloud projects describe "$PROJECT" --format='value(projectNumber)')
FN_SA=$NUM-compute@developer.gserviceaccount.com

# Seals people's own Sarvam keys. Created once and never replaced: a new value would make every saved key unreadable.
user_key_secret() {
  log "Secret for people's own keys"
  gcloud secrets describe USER_KEY_ENCRYPTION >/dev/null 2>&1 \
    || gcloud secrets create USER_KEY_ENCRYPTION --replication-policy=automatic
  if [ -z "$(gcloud secrets versions list USER_KEY_ENCRYPTION --format='value(name)')" ]; then
    openssl rand -base64 32 | gcloud secrets versions add USER_KEY_ENCRYPTION --data-file=-
  fi
  for sa in $WORKER_SA $FN_SA; do
    gcloud secrets add-iam-policy-binding USER_KEY_ENCRYPTION --member=serviceAccount:$sa \
      --role=roles/secretmanager.secretAccessor -q >/dev/null
  done
}

setup() {
  log "Enable APIs"
  gcloud services enable run.googleapis.com cloudbuild.googleapis.com artifactregistry.googleapis.com \
    secretmanager.googleapis.com firestore.googleapis.com firebasestorage.googleapis.com storage.googleapis.com \
    cloudfunctions.googleapis.com identitytoolkit.googleapis.com firebasehosting.googleapis.com \
    firebaserules.googleapis.com eventarc.googleapis.com

  log "Firestore"
  gcloud firestore databases describe --database='(default)' >/dev/null 2>&1 \
    || gcloud firestore databases create --location=$REGION

  log "Storage bucket"
  if ! gcloud storage buckets describe gs://$BUCKET >/dev/null 2>&1; then
    curl -sf -X POST -H "Authorization: Bearer $(gcloud auth print-access-token)" -H "Content-Type: application/json" \
      "https://firebasestorage.googleapis.com/v1alpha/projects/$PROJECT/defaultBucket" \
      -d "{\"location\":\"$REGION\"}" >/dev/null \
      || { echo "Create the default bucket in Firebase console > Storage > Get started ($REGION), then re-run."; exit 1; }
  fi
  cat > /tmp/subs-lifecycle.json <<'EOF'
{"rule":[{"action":{"type":"Delete"},"condition":{"age":1,"matchesPrefix":["uploads/"]}},
         {"action":{"type":"Delete"},"condition":{"age":30,"matchesPrefix":["outputs/"]}}]}
EOF
  cat > /tmp/subs-cors.json <<EOF
[{"origin":["https://$PROJECT.web.app","https://$PROJECT.firebaseapp.com","https://srted.web.app","https://srted.firebaseapp.com","https://srtgenai.web.app","https://srtgenai.firebaseapp.com","http://localhost:5173"],
  "method":["GET","POST","PUT"],"responseHeader":["Content-Type","Authorization","x-goog-resumable"],"maxAgeSeconds":3600}]
EOF
  gcloud storage buckets update gs://$BUCKET --lifecycle-file=/tmp/subs-lifecycle.json --cors-file=/tmp/subs-cors.json

  log "Artifact Registry (keep 2 newest images)"
  gcloud artifacts repositories describe subs --location=$REGION >/dev/null 2>&1 \
    || gcloud artifacts repositories create subs --repository-format=docker --location=$REGION
  cat > /tmp/subs-cleanup.json <<'EOF'
[{"name":"keep-2","action":{"type":"Keep"},"mostRecentVersions":{"keepCount":2}},
 {"name":"delete-rest","action":{"type":"Delete"},"condition":{"tagState":"ANY"}}]
EOF
  gcloud artifacts repositories set-cleanup-policies subs --location=$REGION --policy=/tmp/subs-cleanup.json --no-dry-run

  log "Secret"
  gcloud secrets describe sarvam-api-key >/dev/null 2>&1 \
    || gcloud secrets create sarvam-api-key --replication-policy=automatic
  if [ -z "$(gcloud secrets versions list sarvam-api-key --filter=state:enabled --format='value(name)')" ] \
     && [ -s ~/.sarvam_key ]; then
    tr -d '\n ' < ~/.sarvam_key | gcloud secrets versions add sarvam-api-key --data-file=-
  fi

  log "Service accounts + IAM"
  gcloud iam service-accounts describe $WORKER_SA >/dev/null 2>&1 \
    || gcloud iam service-accounts create subs-worker --display-name="SRTed worker"
  for r in roles/datastore.user roles/logging.logWriter; do
    gcloud projects add-iam-policy-binding $PROJECT --member=serviceAccount:$WORKER_SA --role=$r --condition=None -q >/dev/null
  done
  gcloud storage buckets add-iam-policy-binding gs://$BUCKET --member=serviceAccount:$WORKER_SA \
    --role=roles/storage.objectAdmin -q >/dev/null
  gcloud secrets add-iam-policy-binding sarvam-api-key --member=serviceAccount:$WORKER_SA \
    --role=roles/secretmanager.secretAccessor -q >/dev/null
  # Cloud Functions (default compute SA): start jobs, act as worker SA, manage the key secret, use Firestore
  for r in roles/run.developer roles/datastore.user; do
    gcloud projects add-iam-policy-binding $PROJECT --member=serviceAccount:$FN_SA --role=$r --condition=None -q >/dev/null
  done
  gcloud iam service-accounts add-iam-policy-binding $WORKER_SA --member=serviceAccount:$FN_SA \
    --role=roles/iam.serviceAccountUser -q >/dev/null
  gcloud secrets add-iam-policy-binding sarvam-api-key --member=serviceAccount:$FN_SA \
    --role=roles/secretmanager.secretVersionManager -q >/dev/null
  gcloud secrets add-iam-policy-binding sarvam-api-key --member=serviceAccount:$FN_SA \
    --role=roles/secretmanager.secretAccessor -q >/dev/null   # adminFetchModels reads the key
  # Storage rules read Firestore (allowlist) -> Firebase Storage service agent needs Firestore read
  gcloud projects add-iam-policy-binding $PROJECT \
    --member=serviceAccount:service-$NUM@gcp-sa-firebasestorage.iam.gserviceaccount.com \
    --role=roles/firebaserules.firestoreServiceAgent --condition=None -q >/dev/null || true

  log "Seed first admin: $ADMIN"
  TOKEN=$(gcloud auth print-access-token)
  for c in admins allowlist; do
    curl -sf -X PATCH -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
      "https://firestore.googleapis.com/v1/projects/$PROJECT/databases/(default)/documents/$c/$ADMIN" \
      -d '{"fields":{"addedBy":{"stringValue":"deploy.sh"}}}' >/dev/null
  done
}

worker() {
  user_key_secret
  log "Build worker image (Cloud Build, ~10-15 min first time)"
  gcloud builds submit worker --tag $IMG --region=$REGION --timeout=45m
  log "Deploy Cloud Run Job"
  gcloud run jobs deploy subs-worker --image $IMG --region $REGION --service-account $WORKER_SA \
    --cpu 2 --memory 4Gi --task-timeout 3600 --max-retries 0 --tasks 1 \
    --set-secrets SARVAM_API_KEY=sarvam-api-key:latest,USER_KEY_ENCRYPTION=USER_KEY_ENCRYPTION:latest --set-env-vars BUCKET=$BUCKET
}

app() {
  user_key_secret
  log "Web config"
  APP_ID=$("${FB[@]}" apps:list WEB --json | python3 -c "import json,sys;a=json.load(sys.stdin)['result'];print(a[0]['appId'] if a else '')")
  if [ -z "$APP_ID" ]; then
    APP_ID=$("${FB[@]}" apps:create WEB "SRTed" --json | python3 -c "import json,sys;print(json.load(sys.stdin)['result']['appId'])")
  fi
  "${FB[@]}" apps:sdkconfig WEB "$APP_ID" --json \
    | python3 -c "import json,sys;c=json.load(sys.stdin)['result'];c=c.get('sdkConfig',c);json.dump({k:c[k] for k in ('apiKey','authDomain','projectId','storageBucket','messagingSenderId','appId') if k in c},open('web/src/firebaseConfig.json','w'),indent=1)"
  log "Build web"
  (cd functions && npm ci --silent && npm run build)
  (cd web && npm ci --silent && npm run build)
  log "Firebase deploy"
  "${FB[@]}" deploy --only firestore,storage,functions,hosting --force
  "${FB[@]}" functions:artifacts:setpolicy --location $REGION --days 1 --force >/dev/null || true
}

case $WHAT in
  all) setup; worker; app ;;
  worker) worker ;;
  app) app ;;
  setup) setup ;;
  *) echo "unknown: $WHAT"; exit 1 ;;
esac
log "Done: https://srted.web.app  (also srtgenai.web.app, $PROJECT.web.app)  admin: /admin"
