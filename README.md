<p align="center"><img src="docs/assets/banner.png" alt="SRTed: subtitles for stand-up and Hinglish video, on screen only while the line is spoken" width="100%"></p>

SRTed (say "sorted") turns an audio or video file into subtitles. Each sentence gets its own line, timed to the words, and
the screen clears when the speaker stops, so a punchline isn't left hanging through the laugh.

**Live site:** [srted.web.app](https://srted.web.app). Anyone can sign in with Google; an admin has to approve your email before you can upload.

![The SRTed home page: upload options on the left, files and their progress on the right](docs/assets/home.png)

## What it does

- **Four kinds of text:** Hinglish in Roman letters, an English translation, the language's own script (10 Indian languages), or plain English speech.
- **Word-level timing:** every word is aligned to the audio, then lines break at sentence ends and at pauses you choose.
- **Checks itself:** suspicious lines are transcribed again. Lines with no speech behind them are removed, doubtful ones are listed for you.
- **Browser editor:** play the audio, fix text, drag timings on the waveform, and make short "up to N words" versions.
- **Exports:** SRT, or karaoke-style ASS with each word lit as it's spoken.
- **Sharing:** give one person view or edit access to one file.
- **Your own API key:** people use their own [Sarvam](https://dashboard.sarvam.ai) key, or the admin's key if the admin allows it.

![The editor: caption preview, waveform timeline and editable lines](docs/assets/editor.png)

## How it works

```mermaid
flowchart LR
  B[Browser] -->|upload| S[(Cloud Storage)]
  B -->|createJob| F[Cloud Functions]
  F -->|job + which key| D[(Firestore)]
  F -->|start| W[Cloud Run worker]
  S --> W
  W <-->|speech to text, translation| V[Sarvam API]
  W -->|word timing| M[MMS aligner]
  W -->|SRT, words, audio copy| S
  W -->|live progress| D
  D --> B
```

The upload is deleted once the subtitles are ready. A small audio copy stays 30 days so the file can be edited.
More in [Architecture](docs/ARCHITECTURE.md) and [Worker pipeline](docs/WORKER.md).

## Whose key pays

```mermaid
flowchart TD
  U[Approved person starts a file] --> O{Saved their own key?}
  O -->|yes| OWN[Their key is used]
  O -->|no| A{Admin, or allowed to use the admin key?}
  A -->|yes| ADM[The admin key is used]
  A -->|no| N[Asked to add a key in Settings]
```

Personal keys are encrypted before they are stored, and no browser can read them back, not even an admin's.
See [Settings and API keys](docs/SETTINGS.md).

## Run your own

You need a Firebase project on the Blaze plan, a Sarvam API key, Node 22, and the `gcloud` and `firebase` CLIs. Docker isn't needed.

```bash
git clone https://github.com/amrit-dash/SRTed.git
cd SRTed
cp deploy.env.example deploy.env     # set your Google account
./deploy.sh your-project-id
```

Before the first deploy, change the three Hosting site names in `firebase.json` to your own, and enable Google sign-in in the
Firebase console. [Deploy](docs/DEPLOY.md) has the full steps and running costs.

To work on the code, see [Development](docs/DEVELOPMENT.md).

## Docs

| | |
|---|---|
| [Settings and API keys](docs/SETTINGS.md) | Adding a key, the admin key, defaults |
| [Architecture](docs/ARCHITECTURE.md) | Functions, data, access rules, secrets |
| [Worker pipeline](docs/WORKER.md) | From audio to timed lines |
| [Deploy](docs/DEPLOY.md) | Setup, upgrades, key rotation, cost |
| [Development](docs/DEVELOPMENT.md) | Local runs and tests |
| [Contributing](CONTRIBUTING.md), [Security](SECURITY.md), [Changelog](CHANGELOG.md) | |

## License

The code is [MIT](LICENSE). The worker downloads Meta's MMS alignment model, which has its own licence (CC BY-NC 4.0,
non-commercial). Check it, or swap the aligner, before using SRTed commercially. Sarvam's API has its own terms.
