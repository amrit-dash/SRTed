const test = require("node:test");
const assert = require("node:assert/strict");
const { randomBytes } = require("node:crypto");
const { sealKey, openKey, pickKeySource } = require("../lib/keys.js");

const master = randomBytes(32).toString("base64");

test("a sealed key opens for its owner and never contains the plain key", () => {
  const s = sealKey(master, "uid-1", "plain-example-value");
  assert.equal(openKey(master, "uid-1", s), "plain-example-value");
  assert.ok(!JSON.stringify(s).includes("plain-example"));
  assert.ok(!Buffer.from(s.data, "base64").toString("latin1").includes("plain-example"));
});
test("a sealed key does not open for another account or another master key", () => {
  const s = sealKey(master, "uid-1", "plain-example-value");
  assert.throws(() => openKey(master, "uid-2", s));
  assert.throws(() => openKey(randomBytes(32).toString("base64"), "uid-1", s));
});
test("a bad master key is refused", () => {
  assert.throws(() => sealKey("short", "uid-1", "plain-example-value"), /32 bytes/);
});
test("own key always wins, then the admin key if allowed, else none", () => {
  for (const admin of [true, false]) for (const adminKey of [true, false]) {
    assert.equal(pickKeySource({ hasOwnKey: true, admin, adminKey }), "own");
    assert.equal(pickKeySource({ hasOwnKey: false, admin, adminKey }), admin || adminKey ? "admin" : null);
  }
});
