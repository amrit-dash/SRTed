# Development

## Layout

```
web/         Vite + React site (Home, Editor, Admin)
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
pip install pytest requests
python -m pytest -q tests
```

`tests/conftest.py` stubs `torch`/`torchaudio` when they aren't installed, so the Sarvam client tests run without
the heavy ML deps. `tests/test_sarvam_post.py` covers the retry rules in [WORKER.md](WORKER.md#sarvam-client-and-retries):
upload rewind on 5xx retry, transient-400 retry and its budget, other 400s being final, and the key never appearing
in errors. No test hits the network.

## Web

```bash
cd web && npm install && npm run dev
```

Uses the real Firebase project from `src/firebaseConfig.json`; sign in with an allowlisted Google account.

## Functions

```bash
cd functions && npm install && npm run build
```

Deploy with `./deploy.sh <project> app`.

## Downstream copies

JokeBook vendors `worker/pipeline.py` as `srted_pipeline.py`. Its own `RetryingSarvam` subclass carries the same
retry fix; once JokeBook re-vendors this version, that subclass can go.
