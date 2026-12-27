# Security

Please report security problems privately: open the repository's **Security** tab and choose **Report a vulnerability**.
Don't open a public issue. Include the steps to reproduce it and what someone could do with it.

Only the latest version on `main` is supported.

`web/src/firebaseConfig.json` contains a Firebase web `apiKey`. That is a public client identifier, not a secret; access is
controlled by `firestore.rules`, `storage.rules` and the functions. How Sarvam keys are protected is described in
[Settings and API keys](docs/SETTINGS.md#how-keys-are-stored).
