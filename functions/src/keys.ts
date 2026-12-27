import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

/** A person's Sarvam key as stored in userKeys/{uid}. data = ciphertext followed by the 16-byte GCM tag, which is
 *  the layout Python's AESGCM reads in worker/user_keys.py. Both sides must change together. */
export type SealedKey = { v: 1; iv: string; data: string };

function masterBytes(master: string): Buffer {
  const b = Buffer.from(master.trim(), "base64");
  if (b.length !== 32) throw new Error("USER_KEY_ENCRYPTION must be 32 bytes, base64 encoded.");
  return b;
}

/** AES-256-GCM. The uid is authenticated too, so a sealed key copied onto another account won't open. */
export function sealKey(master: string, uid: string, key: string): SealedKey {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", masterBytes(master), iv);
  c.setAAD(Buffer.from(uid, "utf8"));
  const data = Buffer.concat([c.update(key, "utf8"), c.final(), c.getAuthTag()]);
  return { v: 1, iv: iv.toString("base64"), data: data.toString("base64") };
}

export function openKey(master: string, uid: string, sealed: SealedKey): string {
  const raw = Buffer.from(sealed.data, "base64");
  const d = createDecipheriv("aes-256-gcm", masterBytes(master), Buffer.from(sealed.iv, "base64"));
  d.setAAD(Buffer.from(uid, "utf8"));
  d.setAuthTag(raw.subarray(raw.length - 16));
  return Buffer.concat([d.update(raw.subarray(0, raw.length - 16)), d.final()]).toString("utf8");
}

export type KeySource = "own" | "admin";

/** Which key pays for a file: a person's own key always wins, then the admin key if they may use it, else none. */
export function pickKeySource(p: { hasOwnKey: boolean; admin: boolean; adminKey: boolean }): KeySource | null {
  if (p.hasOwnKey) return "own";
  return p.admin || p.adminKey ? "admin" : null;
}
