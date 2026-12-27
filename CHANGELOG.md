# Changelog

## Unreleased

### Added
- Personal Sarvam keys: people add their own in Settings, stored encrypted. An own key always wins over the admin key.
- Admins choose who may use the admin key, per person, on the Admin page.
- Settings page: appearance, own key, and defaults for new files. The admin key and models moved here from Admin.
- README banner and screenshots, MIT licence, contributing and security guides, tests for keys and access.

### Changed
- Approved people no longer use the admin key automatically.
- `deploy.sh` reads the deploy account from `deploy.env`.

### Fixed
- A clean clone builds: the editor demo no longer needs a file from outside the repository.
- Phones: pages with a switch no longer scroll sideways, and Sign out stays visible for accounts without a photo.

## 2026-12-23

### Fixed
- Worker: `Sarvam._post` rewinds every upload before each attempt. Retries after a 429, 5xx or network error used
  to re-send an exhausted file handle (empty body), which Sarvam rejects with
  `400 Failed to read the file`, failing the whole transcription.
- Worker: that 400 is now retried with its own budget (4 retries, 2/4/8/16 s). Other 400s, 401 and 403 stay final.
- Worker: Sarvam error messages never include the API key.

- Worker: only the audio is pulled out of a video, streamed from Cloud Storage. Large videos used to fill the
  container's memory and get the job killed at 60%.
- A worker that dies now shows as stopped after 10 minutes instead of a frozen percentage.

### Added
- Sharing: owners share a file by email as Can edit or Can view; "Shared with you" list; no upload rights given.
- Admins can open, edit, share and delete any file from `/admin`; "Show older files" there.
- Editor warns before one person's save replaces another's.
- Word document (`doc.json`): every word with its time. Text and timing edits apply to every version.
- "Up to N words" caption versions, and karaoke ASS export.
- `prepareWords`: exact word times for files made before word documents.
- `worker/tests/`: pytest suite for the Sarvam client retry rules.
- `docs/`: architecture, worker, deploy and development guides.
