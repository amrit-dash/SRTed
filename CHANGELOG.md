# Changelog

## Unreleased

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
