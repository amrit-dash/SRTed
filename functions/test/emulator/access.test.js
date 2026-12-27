// Runs the real functions and firestore.rules against the Firestore emulator. Sarvam and Cloud Run are stubbed: no network, no cost.
const test = require("node:test");
const assert = require("node:assert/strict");
const HOST = process.env.FIRESTORE_EMULATOR_HOST;
if (!HOST) throw new Error("Run with: npm run test:emulator");
process.env.USER_KEY_ENCRYPTION = Buffer.alloc(32, 7).toString("base64");
const PROJECT = (process.env.GCLOUD_PROJECT ||= "demo-srted");

let started = 0;
require("@google-cloud/run").JobsClient.prototype.runJob = async () => { started++; return [{}]; };
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  if (!String(url).startsWith("https://api.sarvam.ai")) return realFetch(url, init);
  return init.headers["api-subscription-key"].includes("rejected") ? new Response("no", { status: 403 }) : new Response("{}", { status: 200 });
};
const fn = require("../../lib/index.js");
const { openKey } = require("../../lib/keys.js");
const db = require("firebase-admin/firestore").getFirestore();

const as = (uid, data) => ({ data, auth: { uid, token: { email: `${uid}@example.com`, email_verified: true } } });
const job = (uid) => as(uid, { storagePath: `uploads/${uid}/a.wav`, fileName: "a.wav", output: "hinglish", language: "hi-IN" });
const source = async (uid) => (await db.doc(`jobs/${(await fn.createJob.run(job(uid))).jobId}`).get()).data().keySource;
const refused = (p, code) => assert.rejects(p, (e) => e.code === code || assert.fail(`${e.code}: ${e.message}`));

/** Read a document the way a browser would, through firestore.rules. The emulator accepts unsigned tokens. */
async function browserGet(uid, path, method = "GET") {
  const b = (x) => Buffer.from(JSON.stringify(x)).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  const token = `${b({ alg: "none", typ: "JWT" })}.${b({ sub: uid, user_id: uid, email: `${uid}@example.com`, email_verified: true, iat: now, exp: now + 600, aud: PROJECT, iss: `https://securetoken.google.com/${PROJECT}` })}.`;
  const r = await realFetch(`http://${HOST}/v1/projects/${PROJECT}/databases/(default)/documents/${path}`,
    { method, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: method === "PATCH" ? '{"fields":{}}' : undefined });
  return r.status;
}

test.before(async () => {
  await db.doc("admins/boss@example.com").set({});
  await db.doc("allowlist/user@example.com").set({});
});
test.after(() => require("firebase-admin/app").getApp().delete());

test("who can start a file, and on which key", async () => {
  await refused(fn.createJob.run(job("stranger")), "permission-denied");
  await refused(fn.createJob.run(job("user")), "failed-precondition");
  assert.equal(started, 0);
  assert.equal(await source("boss"), "admin");

  await refused(fn.adminSetKeyAccess.run(as("user", { email: "user@example.com", allow: true })), "permission-denied");
  await refused(fn.adminSetKeyAccess.run(as("boss", { email: "stranger@example.com", allow: true })), "not-found");
  await fn.adminSetKeyAccess.run(as("boss", { email: "User@example.com", allow: true }));
  assert.equal(await source("user"), "admin");
  await fn.adminSetAccess.run(as("boss", { list: "allowlist", email: "user@example.com", add: true }));
  assert.equal(await source("user"), "admin", "approving someone again keeps their admin key access");
  assert.deepEqual((await fn.adminGetConfig.run(as("boss"))).adminKeyUsers, ["user@example.com"]);

  for (const u of ["user", "boss"]) {
    await fn.setMyKey.run(as(u, { key: ` sk_own_key_${u}_1234 ` }));
    assert.equal(await source(u), "own", "own key wins over the admin key");
  }
  await fn.removeMyKey.run(as("user"));
  assert.equal(await source("user"), "admin");
  await fn.adminSetKeyAccess.run(as("boss", { email: "user@example.com", allow: false }));
  await refused(fn.createJob.run(job("user")), "failed-precondition");
});

test("saving a key: checked first, stored sealed, never readable from a browser", async () => {
  await refused(fn.setMyKey.run(as("stranger", { key: "sk_abcdefghij1234" })), "permission-denied");
  await refused(fn.setMyKey.run(as("user", { key: "nope" })), "invalid-argument");
  await refused(fn.setMyKey.run(as("user", { key: "sk_samvaad_abcdefghij" })), "invalid-argument");
  await refused(fn.setMyKey.run(as("user", { key: "sk_rejected_abcdefghij" })), "invalid-argument");
  assert.equal((await db.doc("userKeys/user").get()).exists, false);

  await fn.setMyKey.run(as("user", { key: "sk_own_key_user_1234" }));
  const sealed = (await db.doc("userKeys/user").get()).data();
  assert.equal(openKey(process.env.USER_KEY_ENCRYPTION, "user", sealed), "sk_own_key_user_1234");
  const profile = (await db.doc("users/user").get()).data();
  assert.equal(profile.key.last4, "1234");
  assert.ok(!JSON.stringify([sealed, profile]).includes("sk_own"));

  for (const who of ["user", "boss", "stranger"]) assert.equal(await browserGet(who, "userKeys/user"), 403);
  assert.equal(await browserGet("user", "users/user"), 200);
  assert.equal(await browserGet("boss", "users/user"), 403);
  assert.equal(await browserGet("user", "users/user", "PATCH"), 403);
  assert.equal(await browserGet("user", "userKeys/user", "PATCH"), 403);
  assert.equal(await browserGet("user", "allowlist/user@example.com", "PATCH"), 403, "nobody can give themselves the admin key");
});

test("defaults are checked and don't disturb the saved key", async () => {
  const p = { output: "native", language: "ta-IN", stt: null, translate: "mayura:v1", pauseSplit: 0 };
  await fn.setMyPrefs.run(as("user", p));
  const d = (await db.doc("users/user").get()).data();
  assert.deepEqual(d.prefs, p);
  assert.equal(d.key.last4, "1234");
  for (const bad of [{ output: "x" }, { language: "xx" }, { stt: "made-up" }, { pauseSplit: 9 }])
    await refused(fn.setMyPrefs.run(as("user", { ...p, ...bad })), "invalid-argument");
  await refused(fn.setMyPrefs.run(as("stranger", p)), "permission-denied");
});
