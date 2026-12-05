import test from "node:test";
import assert from "node:assert/strict";

const values = new Map();
globalThis.localStorage = {
  getItem(key) { return values.has(key) ? values.get(key) : null; },
  setItem(key, value) { values.set(key, String(value)); },
  removeItem(key) { values.delete(key); }
};

const {
  loadProfile,
  loadTvQrMode,
  normalizeTvQrMode,
  saveProfile,
  saveTvQrMode,
  shouldRestoreSavedInviteRoom
} = await import("../js/storage.js");

test("a TV viewer always processes the invitation even when the same room is saved locally", () => {
  assert.equal(shouldRestoreSavedInviteRoom({
    readOnlySession: true,
    initialJoinCode: "ABCDEF1234",
    savedRoomCode: "ABCDEF1234"
  }), false);
});

test("a normal invitation can restore the same locally saved room", () => {
  assert.equal(shouldRestoreSavedInviteRoom({
    initialJoinCode: "ABCDEF1234",
    savedRoomCode: "ABCDEF1234"
  }), true);
});

test("a different or missing saved room never suppresses a new invitation", () => {
  assert.equal(shouldRestoreSavedInviteRoom({
    initialJoinCode: "ABCDEF1234",
    savedRoomCode: "ZYXWVU9876"
  }), false);
  assert.equal(shouldRestoreSavedInviteRoom({
    initialJoinCode: "ABCDEF1234",
    savedRoomCode: ""
  }), false);
});

test("TV QR mode accepts only manual, always and never", () => {
  assert.equal(normalizeTvQrMode("manual"), "manual");
  assert.equal(normalizeTvQrMode("always"), "always");
  assert.equal(normalizeTvQrMode("never"), "never");
  assert.equal(normalizeTvQrMode("unexpected"), "manual");
});

test("TV QR mode persists locally and falls back to manual by default", () => {
  assert.equal(loadTvQrMode(), "manual");
  assert.equal(saveTvQrMode("always"), true);
  assert.equal(loadTvQrMode(), "always");
  assert.equal(saveTvQrMode("never"), true);
  assert.equal(loadTvQrMode(), "never");
});

test("the previously chosen display name remains available for a later invitation", () => {
  saveProfile({ name: "Eisstock-Fan" });
  assert.deepEqual(loadProfile(), { name: "Eisstock-Fan" });
});
