# Development

## Layout

```
web/         Vite + React site (Home, Editor, Settings, Admin)
functions/   Firebase callable functions (TypeScript)
worker/      Python pipeline + Cloud Run Job entrypoint
  tests/     pytest suite
docs/        these docs
deploy.sh    infra + deploy script
```

## Worker

Run the pipeline locally on a file (needs ffmpeg):

```bash
cd worker
python3 -m venv .venv && . .venv/bin/activate
pip install torch==2.5.1 torchaudio==2.5.1 requests pytest
SARVAM_API_KEY=sk_... python pipeline.py in.mp4 out.srt hinglish        # or: english | native hi-IN | english_audio
```

Without `SARVAM_API_KEY` it reads `~/.sarvam_key`. A JSON report (dropped and review lines) prints to stdout.

### Tests

```bash
cd worker
pip install pytest requests cryptography
python -m pytest -q tests
```

`tests/conftest.py` stubs `torch`/`torchaudio` when they aren't installed, so the Sarvam client tests run without
the heavy ML deps. `tests/test_sarvam_post.py` covers the retry rules in [WORKER.md](WORKER.md#sarvam-client-and-retries):
upload rewind on 5xx retry, transient-400 retry and its budget, other 400s being final, and the key never appearing
in errors. `tests/test_user_keys.py` checks that a key sealed by the functions code opens in Python (run `npm run build` in
`functions/` first, or those tests skip) and that a removed key never falls back to the admin key. No test hits the network.

## Web

```bash
cd web && npm install && npm run dev
```

Uses the real Firebase project from `src/firebaseConfig.json`; sign in with an allowlisted Google account.

To see signed-in screens with made-up data and no account, add `?preview=home`, `settings`, `settings-admin`, `admin`, `editor`,
`viewer`, `shared` or `signin`. `&nokey` shows someone without a Sarvam key. Dev server only. The README screenshots come from
these pages, and `docs/assets/banner.png` is `docs/assets/banner.html` captured at 1280×520, 2x.

## Functions

```bash
cd functions && npm install && npm run build
npm test                 # key sealing and which key is used
npm run test:emulator    # access rules, against the Firestore emulator (needs Java and the firebase CLI)
```

Deploy with `./deploy.sh <project> app`.

## Downstream copies

JokeBook vendors `worker/pipeline.py` as `srted_pipeline.py`. Its own `RetryingSarvam` subclass carries the same
retry fix; once JokeBook re-vendors this version, that subclass can go.
