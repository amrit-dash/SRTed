"""Which Sarvam key a job runs on. createJob decides and writes job["keySource"]; the worker only follows it."""
import base64
import os

from cryptography.hazmat.primitives.ciphers.aead import AESGCM


def open_key(master_b64: str, uid: str, sealed: dict) -> str:
    """Reverse of sealKey in functions/src/keys.ts: AES-256-GCM, uid as associated data, tag at the end of data."""
    aes = AESGCM(base64.b64decode(master_b64.strip()))
    return aes.decrypt(base64.b64decode(sealed["iv"]), base64.b64decode(sealed["data"]), uid.encode()).decode()


def key_for(db, job: dict) -> str:
    if job.get("keySource", "admin") != "own":  # jobs from before personal keys have no keySource
        return os.environ["SARVAM_API_KEY"]
    snap = db.collection("userKeys").document(job["uid"]).get()
    if not snap.exists:  # never fall back to the admin key: its owner didn't agree to pay for this file
        raise RuntimeError("Your Sarvam API key was removed before this file started. Add it in Settings and upload the file again.")
    return open_key(os.environ["USER_KEY_ENCRYPTION"], job["uid"], snap.to_dict())
