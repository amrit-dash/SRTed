import { initializeApp } from "firebase-admin/app";
import { getFirestore, FieldValue, Timestamp } from "firebase-admin/firestore";
import { onCall, HttpsError, CallableRequest } from "firebase-functions/v2/https";
import { setGlobalOptions } from "firebase-functions/v2";
import { JobsClient } from "@google-cloud/run";
import { getStorage } from "firebase-admin/storage";
import { SecretManagerServiceClient } from "@google-cloud/secret-manager";
import { defineSecret } from "firebase-functions/params";
import { pickKeySource, sealKey } from "./keys";

initializeApp();
const db = getFirestore();
const REGION = "us-central1";
setGlobalOptions({ region: REGION, maxInstances: 5 });

const PROJECT = process.env.GCLOUD_PROJECT!;
const JOB_NAME = `projects/${PROJECT}/locations/${REGION}/jobs/subs-worker`;
const SECRET = `projects/${PROJECT}/secrets/sarvam-api-key`;
const USER_KEY_ENCRYPTION = defineSecret("USER_KEY_ENCRYPTION"); // seals people's own keys; the worker opens them
const DAILY_LIMIT = 20;
const SHARE_LIMIT = 25; // people per file

const OUTPUTS = ["hinglish", "english", "native", "english_audio"] as const;
const LANGS = ["hi-IN", "bn-IN", "gu-IN", "kn-IN", "ml-IN", "mr-IN", "od-IN", "pa-IN", "ta-IN", "te-IN"];

const jobs = new JobsClient();
const secrets = new SecretManagerServiceClient();

function email(req: CallableRequest): string {
  const t = req.auth?.token;
  if (!t?.email || !t.email_verified) throw new HttpsError("unauthenticated", "Sign in with Google first.");
  return t.email.toLowerCase();
}
async function isAdmin(e: string) {
  return (await db.doc(`admins/${e}`).get()).exists;
}
/** What an email may do. adminKey: may run files on the admin key without having one of their own. */
async function accessOf(e: string) {
  const [allow, admin] = await Promise.all([db.doc(`allowlist/${e}`).get(), isAdmin(e)]);
  return { admin, approved: allow.exists || admin, adminKey: admin || allow.data()?.adminKey === true };
}
async function requireApproved(req: CallableRequest) {
  const a = await accessOf(email(req));
  if (!a.approved) throw new HttpsError("permission-denied", "Your email is not approved yet. Ask the admin.");
  return a;
}
async function requireAdmin(req: CallableRequest) {
  const e = email(req);
  if (!(await isAdmin(e))) throw new HttpsError("permission-denied", "Admins only.");
  return e;
}

/** Seconds of mid-sentence silence that end a line; 0 = only at punctuation. */
function checkPause(pause: unknown): number {
  if (typeof pause !== "number" || !(pause === 0 || (pause >= 0.2 && pause <= 3)))
    throw new HttpsError("invalid-argument", "Pause length must be off or between 0.2 and 3 seconds.");
  return pause;
}

// ------------------------------------------------------------------ user: start a job
export const createJob = onCall(async (req) => {
  const e = email(req);
  const uid = req.auth!.uid;
  const who = await requireApproved(req);
  const keySource = pickKeySource({ ...who, hasOwnKey: (await db.doc(`userKeys/${uid}`).get()).exists });
  if (!keySource) throw new HttpsError("failed-precondition", "Add your Sarvam API key in Settings first.");

  const { storagePath, fileName, output, language, sttModel, translateModel, pauseSplit } = req.data ?? {};
  const pause = checkPause(pauseSplit ?? 0.6);
  const m = await modelSettings();
  const stt = sttModel ?? m.defaults.stt;
  const tr = translateModel ?? m.defaults.translate;
  if (!usable(m.stt, stt)) throw new HttpsError("invalid-argument", `Speech model ${stt} isn't available.`);
  if (!usable(m.translate, tr)) throw new HttpsError("invalid-argument", `Translation model ${tr} isn't available.`);
  if (typeof storagePath !== "string" || !storagePath.startsWith(`uploads/${uid}/`))
    throw new HttpsError("invalid-argument", "Bad upload path.");
  if (typeof fileName !== "string" || fileName.length > 200) throw new HttpsError("invalid-argument", "Bad file name.");
  if (!OUTPUTS.includes(output)) throw new HttpsError("invalid-argument", "Unknown output type.");
  if (output === "native" && !LANGS.includes(language)) throw new HttpsError("invalid-argument", "Pick a language.");

  const since = Timestamp.fromMillis(Date.now() - 24 * 3600 * 1000);
  const recent = await db.collection("jobs").where("uid", "==", uid).where("createdAt", ">", since).count().get();
  if (recent.data().count >= DAILY_LIMIT && !who.admin)
    throw new HttpsError("resource-exhausted", `Daily limit of ${DAILY_LIMIT} files reached.`);

  const ref = await db.collection("jobs").add({
    uid, email: e, fileName, storagePath, output, language: language ?? "hi-IN", sttModel: stt, translateModel: tr, pauseSplit: pause, keySource,
    status: "starting", stage: "queued", progress: 0, createdAt: FieldValue.serverTimestamp(),
  });
  try {
    await jobs.runJob({
      name: JOB_NAME,
      overrides: { containerOverrides: [{ env: [{ name: "JOB_ID", value: ref.id }] }] },
    });
    await ref.update({ status: "queued" });
  } catch (err) {
    await ref.update({ status: "error", error: "Could not start the worker: " + String(err).slice(0, 300) });
    throw new HttpsError("internal", "Could not start processing.");
  }
  return { jobId: ref.id };
});

// ------------------------------------------------------------------ models
type ModelInfo = { id: string; available: boolean; reason?: string };
type ModelSettings = { stt: ModelInfo[]; translate: ModelInfo[]; defaults: { stt: string; translate: string } };
const FALLBACK: ModelSettings = {
  stt: [{ id: "saaras:v3", available: true }],
  translate: [{ id: "mayura:v1", available: true }],
  defaults: { stt: "saaras:v3", translate: "mayura:v1" },
};
const usable = (list: ModelInfo[], id: string) => list.some((x) => x.id === id && x.available);

async function modelSettings(): Promise<ModelSettings> {
  const d = await db.doc("settings/models").get();
  return d.exists ? (d.data() as ModelSettings) : FALLBACK;
}

async function sarvamKey(): Promise<string> {
  const [v] = await secrets.accessSecretVersion({ name: `${SECRET}/versions/latest` });
  return v.payload!.data!.toString().trim();
}

function silentWav(seconds = 1, rate = 16000): Blob {
  const n = seconds * rate, b = Buffer.alloc(44 + n * 2);
  b.write("RIFF", 0); b.writeUInt32LE(36 + n * 2, 4); b.write("WAVEfmt ", 8); b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate * 2, 28);
  b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write("data", 36); b.writeUInt32LE(n * 2, 40);
  return new Blob([b], { type: "audio/wav" });
}

async function stt(key: string, model: string) {
  const f = new FormData();
  f.append("file", silentWav(), "probe.wav");
  f.append("model", model);
  f.append("mode", "translit");
  return fetch("https://api.sarvam.ai/speech-to-text", { method: "POST", headers: { "api-subscription-key": key }, body: f });
}
async function translate(key: string, model: string) {
  return fetch("https://api.sarvam.ai/translate", {
    method: "POST",
    headers: { "api-subscription-key": key, "Content-Type": "application/json" },
    body: JSON.stringify({ input: "namaste", source_language_code: "hi-IN", target_language_code: "en-IN", model }),
  });
}
/** Sarvam has no model list for these APIs; an invalid model name returns the accepted values. */
async function discover(r: Response): Promise<string[]> {
  const t = await r.text();
  return [...t.matchAll(/'([a-z][a-z0-9:._-]+)'/gi)].map((x) => x[1]);
}
async function reason(r: Response) {
  const t = await r.text();
  try {
    const j = JSON.parse(t);
    return String(j.detail ?? j.error?.message ?? t).slice(0, 200);
  } catch { return t.slice(0, 200); }
}

/** Check a pasted key's shape, then try it on Sarvam. Returns the trimmed key. */
async function checkSarvamKey(raw: unknown): Promise<string> {
  const key = String(raw ?? "").trim();
  if (!/^sk_[A-Za-z0-9_]{10,}$/.test(key)) throw new HttpsError("invalid-argument", "That doesn't look like a Sarvam key.");
  if (key.startsWith("sk_samvaad_"))
    throw new HttpsError("invalid-argument", "This is a Samvaad (Voice Agents) key. Use a key from dashboard.sarvam.ai.");

  // test before saving
  const r = await translate(key, "mayura:v1");
  if (r.status === 401 || r.status === 403) throw new HttpsError("invalid-argument", "Sarvam rejected this key.");
  if (!r.ok) throw new HttpsError("unavailable", `Sarvam test call failed (${r.status}). Try again.`);
  return key;
}

// ------------------------------------------------------------------ settings: a person's own key and defaults
/** Save the caller's own Sarvam key, sealed. userKeys/{uid} is closed to every browser; users/{uid} holds only last4. */
export const setMyKey = onCall({ secrets: [USER_KEY_ENCRYPTION] }, async (req) => {
  await requireApproved(req);
  const uid = req.auth!.uid;
  const key = await checkSarvamKey(req.data?.key);
  const last4 = key.slice(-4);
  const batch = db.batch();
  batch.set(db.doc(`userKeys/${uid}`), { ...sealKey(USER_KEY_ENCRYPTION.value(), uid, key), updatedAt: FieldValue.serverTimestamp() });
  batch.set(db.doc(`users/${uid}`), { key: { last4, updatedAt: FieldValue.serverTimestamp() } }, { merge: true });
  await batch.commit();
  return { ok: true, last4 };
});

/** Anyone signed in can remove their own key, even after losing upload access. */
export const removeMyKey = onCall(async (req) => {
  email(req);
  const uid = req.auth!.uid;
  const batch = db.batch();
  batch.delete(db.doc(`userKeys/${uid}`));
  batch.set(db.doc(`users/${uid}`), { key: FieldValue.delete() }, { merge: true });
  await batch.commit();
  return { ok: true };
});

/** Starting values for the caller's new files. Each file can still change them. */
export const setMyPrefs = onCall(async (req) => {
  await requireApproved(req);
  const { output, language, stt: s, translate: t, pauseSplit } = req.data ?? {};
  if (!OUTPUTS.includes(output)) throw new HttpsError("invalid-argument", "Unknown output type.");
  if (!LANGS.includes(language)) throw new HttpsError("invalid-argument", "Pick a language.");
  const pause = checkPause(pauseSplit);
  const m = await modelSettings();
  // null = follow the site default, so an admin changing it still reaches people who never picked a model
  if ((s !== null && !usable(m.stt, s)) || (t !== null && !usable(m.translate, t)))
    throw new HttpsError("invalid-argument", "Pick available models.");
  await db.doc(`users/${req.auth!.uid}`).set({ prefs: { output, language, stt: s, translate: t, pauseSplit: pause } }, { merge: true });
  return { ok: true };
});

/** Give an older file exact word timings from its saved audio copy (worker MODE=words). Owner, editor or admin. No Sarvam cost. */
export const prepareWords = onCall(async (req) => {
  const e = email(req);
  const { jobId } = req.data ?? {};
  if (typeof jobId !== "string" || !/^[\w-]{1,64}$/.test(jobId)) throw new HttpsError("invalid-argument", "Bad file id.");
  const ref = db.doc(`jobs/${jobId}`);
  const job = (await ref.get()).data();
  if (!job || (job.uid !== req.auth!.uid && !(job.editors ?? []).includes(e) && !(await isAdmin(e)))) throw new HttpsError("permission-denied", "This isn't your file.");
  if (job.status !== "done" || !job.audioPath) throw new HttpsError("failed-precondition", "This file has no audio copy to time words against.");
  const beat = (job.updatedAt as Timestamp | undefined)?.toMillis() ?? 0;
  if (job.wordsStatus === "preparing" && Date.now() - beat < 10 * 60 * 1000) return { started: false };
  await ref.update({ wordsStatus: "preparing", updatedAt: FieldValue.serverTimestamp() });
  try {
    await jobs.runJob({
      name: JOB_NAME,
      overrides: { containerOverrides: [{ env: [{ name: "JOB_ID", value: jobId }, { name: "MODE", value: "words" }] }] },
    });
  } catch (err) {
    await ref.update({ wordsStatus: "error", wordsError: String(err).slice(0, 300) });
    throw new HttpsError("internal", "Could not start the worker.");
  }
  return { started: true };
});

/** Share one file with someone by email. role "view" or "edit" adds or changes them, null removes them.
 *  Owner or admin only, except that anyone can remove themselves. Sharing never gives upload rights. */
export const shareJob = onCall(async (req) => {
  const e = email(req);
  const { jobId, email: target, role } = req.data ?? {};
  if (typeof jobId !== "string" || !/^[\w-]{1,64}$/.test(jobId)) throw new HttpsError("invalid-argument", "Bad file id.");
  if (role !== "view" && role !== "edit" && role !== null) throw new HttpsError("invalid-argument", "Bad access level.");
  const who = String(target ?? "").trim().toLowerCase();
  if (who.length > 200 || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(who)) throw new HttpsError("invalid-argument", "That doesn't look like an email address.");
  const ref = db.doc(`jobs/${jobId}`);
  const admin = await isAdmin(e);
  await db.runTransaction(async (tx) => {
    const job = (await tx.get(ref)).data();
    const canShare = admin || job?.uid === req.auth!.uid;
    if (!job || (!canShare && !(role === null && who === e))) throw new HttpsError("permission-denied", "Only the person who uploaded this file or an admin can share it.");
    if (role && who === job.email) throw new HttpsError("invalid-argument", "This file already belongs to that person.");
    const others = (list?: string[]) => (list ?? []).filter((x) => x !== who);
    const sharedWith = others(job.sharedWith), editors = others(job.editors);
    if (role) sharedWith.push(who);
    if (role === "edit") editors.push(who);
    if (sharedWith.length > SHARE_LIMIT) throw new HttpsError("resource-exhausted", `A file can be shared with up to ${SHARE_LIMIT} people.`);
    tx.update(ref, { sharedWith, editors });
  });
  return { ok: true };
});

/** Delete a file's job, SRT, edited copy, audio preview and any leftover upload. Owner or admin. */
export const deleteJob = onCall(async (req) => {
  const e = email(req);
  const { jobId } = req.data ?? {};
  if (typeof jobId !== "string" || !/^[\w-]{1,64}$/.test(jobId)) throw new HttpsError("invalid-argument", "Bad file id.");
  const ref = db.doc(`jobs/${jobId}`);
  const snap = await ref.get();
  if (!snap.exists) return { deleted: false };
  const job = snap.data()!;
  if (job.uid !== req.auth!.uid && !(await isAdmin(e))) throw new HttpsError("permission-denied", "This isn't your file.");
  const beat = ((job.updatedAt ?? job.startedAt ?? job.createdAt) as Timestamp | undefined)?.toMillis() ?? 0;
  const busy = !["done", "error"].includes(job.status) && Date.now() - beat < 10 * 60 * 1000; // quiet 10 min = worker died
  if (busy) throw new HttpsError("failed-precondition", "This file is still being processed. Delete it once it finishes.");
  const bucket = getStorage().bucket();
  await bucket.deleteFiles({ prefix: `outputs/${job.uid}/${jobId}/` });
  if (typeof job.storagePath === "string" && job.storagePath.startsWith(`uploads/${job.uid}/`))
    await bucket.file(job.storagePath).delete({ ignoreNotFound: true });
  await ref.delete();
  return { deleted: true };
});

export const adminFetchModels = onCall({ timeoutSeconds: 120 }, async (req) => {
  const by = await requireAdmin(req);
  const key = await sarvamKey();
  const [sttIds, trIds] = await Promise.all([discover(await stt(key, "x")), discover(await translate(key, "x"))]);
  if (!sttIds.length || !trIds.length) throw new HttpsError("unavailable", "Couldn't read Sarvam's model list. Check the key.");

  const probe = async (ids: string[], fn: (k: string, m: string) => Promise<Response>): Promise<ModelInfo[]> =>
    Promise.all(ids.map(async (id) => {
      const r = await fn(key, id);
      return r.ok ? { id, available: true } : { id, available: false, reason: await reason(r) };
    }));
  const [sttList, trList] = await Promise.all([probe(sttIds, stt), probe(trIds, translate)]);

  const cur = await modelSettings();
  const pick = (list: ModelInfo[], want: string, prefer: string) =>
    usable(list, want) ? want : usable(list, prefer) ? prefer : list.find((x) => x.available)?.id ?? want;
  const settings: ModelSettings & Record<string, unknown> = {
    stt: sttList, translate: trList,
    defaults: { stt: pick(sttList, cur.defaults.stt, "saaras:v3"), translate: pick(trList, cur.defaults.translate, "mayura:v1") },
    fetchedAt: FieldValue.serverTimestamp(), fetchedBy: by,
  };
  await db.doc("settings/models").set(settings);
  return { stt: sttList.length, translate: trList.length };
});

export const adminSetDefaults = onCall(async (req) => {
  await requireAdmin(req);
  const m = await modelSettings();
  const { stt: s, translate: t } = req.data ?? {};
  if (!usable(m.stt, s) || !usable(m.translate, t)) throw new HttpsError("invalid-argument", "Pick available models.");
  await db.doc("settings/models").set({ defaults: { stt: s, translate: t } }, { merge: true });
  return { ok: true };
});

// ------------------------------------------------------------------ admin
export const adminGetConfig = onCall(async (req) => {
  await requireAdmin(req);
  const [cfg, allow, admins] = await Promise.all([
    db.doc("config/sarvam").get(),
    db.collection("allowlist").get(),
    db.collection("admins").get(),
  ]);
  return {
    sarvam: cfg.exists ? cfg.data() : null,
    allowlist: allow.docs.map((d) => d.id).sort(),
    adminKeyUsers: allow.docs.filter((d) => d.data().adminKey === true).map((d) => d.id).sort(),
    admins: admins.docs.map((d) => d.id).sort(),
  };
});

export const adminSetSarvamKey = onCall(async (req) => {
  const by = await requireAdmin(req);
  const key = await checkSarvamKey(req.data?.key);

  const [v] = await secrets.addSecretVersion({ parent: SECRET, payload: { data: Buffer.from(key, "utf8") } });
  // keep only the newest version enabled (Secret Manager free tier: 6 active versions)
  const [versions] = await secrets.listSecretVersions({ parent: SECRET, filter: "state:ENABLED" });
  await Promise.all(versions.filter((x) => x.name !== v.name).map((x) => secrets.destroySecretVersion({ name: x.name! })));

  await db.doc("config/sarvam").set({ last4: key.slice(-4), updatedAt: FieldValue.serverTimestamp(), updatedBy: by });
  return { ok: true, last4: key.slice(-4) };
});

export const adminSetAccess = onCall(async (req) => {
  const by = await requireAdmin(req);
  const { list, email: target, add } = req.data ?? {};
  if (!["allowlist", "admins"].includes(list)) throw new HttpsError("invalid-argument", "Bad list.");
  const e = String(target ?? "").trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e)) throw new HttpsError("invalid-argument", "Bad email.");
  if (list === "admins" && !add && e === by) throw new HttpsError("failed-precondition", "You can't remove yourself.");
  const ref = db.doc(`${list}/${e}`);
  if (add) await ref.set({ addedBy: by, addedAt: FieldValue.serverTimestamp() }, { merge: true }); // keeps adminKey
  else await ref.delete();
  return { ok: true };
});

/** Let one approved person run files on the admin key, or stop them. Files already started keep the key they began with. */
export const adminSetKeyAccess = onCall(async (req) => {
  await requireAdmin(req);
  const { email: target, allow } = req.data ?? {};
  const e = String(target ?? "").trim().toLowerCase();
  if (!/^[^@\s/]+@[^@\s/]+\.[^@\s/]+$/.test(e)) throw new HttpsError("invalid-argument", "Bad email.");
  if (typeof allow !== "boolean") throw new HttpsError("invalid-argument", "Bad access value.");
  const ref = db.doc(`allowlist/${e}`);
  if (!(await ref.get()).exists) throw new HttpsError("not-found", "Approve this person first.");
  await ref.update({ adminKey: allow });
  return { ok: true };
});
