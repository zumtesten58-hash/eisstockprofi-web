import test from "node:test";
import assert from "node:assert/strict";
import {
  annotateFirebaseOperation,
  getFirebaseErrorDetails,
  sanitizeFirebasePath
} from "../js/errors.js";

test("Firebase operation errors retain operation and redact room and member identifiers", () => {
  const original = Object.assign(
    new Error("PERMISSION_DENIED at rooms/ABCDEF1234/members/user-123/name"),
    { code: "PERMISSION_DENIED" }
  );
  const wrapped = annotateFirebaseOperation(
    original,
    "Anzeigenamen aktualisieren",
    "rooms/ABCDEF1234/members/user-123/name"
  );

  const details = getFirebaseErrorDetails(wrapped);
  assert.equal(details.classification, "permission-denied");
  assert.equal(details.operation, "Anzeigenamen aktualisieren");
  assert.equal(details.path, "rooms/{Raumcode}/members/{UID}/name");
  assert.equal(details.message.includes("ABCDEF1234"), false);
  assert.equal(details.message.includes("user-123"), false);
});

test("Firebase state write permission errors are classified consistently", () => {
  const error = annotateFirebaseOperation(
    Object.assign(new Error("Permission denied"), { code: "PERMISSION_DENIED" }),
    "Spielstand speichern",
    "rooms/ROOM123456/state"
  );
  const details = getFirebaseErrorDetails(error);
  assert.equal(details.classification, "permission-denied");
  assert.equal(details.path, "rooms/{Raumcode}/state");
});

test("network errors are distinguishable from permission errors", () => {
  const error = Object.assign(new Error("Client is offline"), { code: "NETWORK_ERROR" });
  assert.equal(getFirebaseErrorDetails(error).classification, "network");
});

test("unclassified errors retain a short readable message", () => {
  const details = getFirebaseErrorDetails(new Error("Unexpected local failure"));
  assert.equal(details.classification, "other");
  assert.equal(details.message, "Unexpected local failure");
});

test("Firebase paths redact both room codes and member identifiers", () => {
  assert.equal(
    sanitizeFirebasePath("rooms/ABCDEF1234/presence/user-123"),
    "rooms/{Raumcode}/presence/{UID}"
  );
});

test("permission_denied text is normalized when the SDK omits error.code", () => {
  const error = annotateFirebaseOperation(
    new Error("Firebase: Error (PERMISSION_DENIED: Permission denied)"),
    "Spielstand speichern",
    "rooms/ROOM123456/state"
  );
  const details = getFirebaseErrorDetails(error);
  assert.equal(details.code, "PERMISSION_DENIED");
  assert.equal(details.classification, "permission-denied");
  assert.equal(details.path, "rooms/{Raumcode}/state");
});
