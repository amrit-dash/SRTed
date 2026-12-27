# Settings and API keys

Everyone who signs in has a **Settings** page (`/settings`).

![The Settings page with appearance, API key and defaults](assets/settings.png)

| Section | Who sees it |
|---|---|
| Appearance (match device, light, dark; saved on the device) | everyone |
| Your Sarvam key | approved people, and anyone who still has a saved key |
| Your defaults (subtitle text, script, models, pause length) | approved people |
| Admin Sarvam key, Models for everyone | admins |

## Your own key

1. Create a key at [dashboard.sarvam.ai](https://dashboard.sarvam.ai). Samvaad (Voice Agents) keys don't work.
2. Paste it under **Your Sarvam key** and press **Test and save**. It is tried on Sarvam first and only saved if it works.

Sarvam bills whoever owns the key. **Remove my key** deletes it from SRTed; to cancel the key itself, use Sarvam's dashboard.

## Which key a file uses

1. Your own key, if you saved one. This is true for admins too.
2. The admin key, if you are an admin or an admin allowed you.
3. Otherwise you can't start a file until you add a key.

The choice is made when the file starts. If you remove your key before the worker picks the file up, the file fails with a
message; it never switches to the admin key.

## For admins

- **Allow someone to use the admin key:** Admin → Approved people → switch on **Admin key**. New approvals start switched off.
  The person needs to reload the site to see the change.
- **Change the admin key:** Settings → Admin Sarvam key.
- **Models:** Settings → Models for everyone. **Fetch models** asks Sarvam what exists and tries each one. The defaults here
  apply to anyone who hasn't picked their own.

## How keys are stored

- Personal keys are encrypted with AES-256-GCM in `userKeys/{uid}`. Firestore rules refuse every browser read and write there.
  The encryption key is the Secret Manager secret `USER_KEY_ENCRYPTION`, which only the functions and the worker can read.
- The admin key is a Secret Manager secret, `sarvam-api-key`.
- The site only ever gets the last 4 characters back.
- Someone with owner access to the Google Cloud project could still decrypt personal keys. Use an SRTed site run by someone you trust.
