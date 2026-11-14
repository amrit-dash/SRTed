# Changelog

## Unreleased

### Fixed
- Worker: `Sarvam._post` rewinds every upload before each attempt. Retries after a 429, 5xx or network error used
  to re-send an exhausted file handle (empty body), which Sarvam rejects with
  `400 Failed to read the file`, failing the whole transcription.
- Worker: that 400 is now retried with its own budget (4 retries, 2/4/8/16 s). Other 400s, 401 and 403 stay final.
- Worker: Sarvam error messages never include the API key.

### Added
- `worker/tests/`: pytest suite for the Sarvam client retry rules.
- `docs/`: architecture, worker, deploy and development guides.
