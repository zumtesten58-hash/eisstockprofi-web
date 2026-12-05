import test from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_SETTINGS, applyStock, createInitialState, normalizeState } from "../js/scoring.js";
import {
  applyPendingAction,
  classifyPendingAction,
  createPendingAction,
  getStateFingerprint
} from "../js/recovery.js";

function makeAction(baseState, overrides = {}) {
  return createPendingAction({
    roomCode: "ABCDEF1234",
    uid: "owner",
    eventId: "pending-event-1",
    kind: "stock",
    baseState,
    actor: { uid: "owner", name: "Spielleitung" },
    settings: { ...DEFAULT_SETTINGS },
    timestamp: 200,
    team: "A",
    count: 1,
    ...overrides
  });
}

test("an unchanged server state marks the stored action safe to retry", () => {
  const base = createInitialState("game-1");
  const action = makeAction(base);
  const result = classifyPendingAction(action, base);
  assert.equal(result.status, "not-applied");
  assert.equal(result.canRetry, true);
});

test("an event ID already present on the server confirms the action without replay", () => {
  const base = createInitialState("game-1");
  const action = makeAction(base);
  const committed = applyPendingAction(action, base);
  const result = classifyPendingAction(action, committed);
  assert.equal(result.status, "applied");
  assert.equal(result.canRetry, false);
  assert.deepEqual(applyPendingAction(action, committed), normalizeState(committed));
});

test("a server-side change after the pending action blocks automatic replay", () => {
  const base = createInitialState("game-1");
  const action = makeAction(base);
  const otherAction = applyStock(
    base, "B", 1, { ...DEFAULT_SETTINGS },
    { uid: "guest", name: "Gast" }, "other-event", 200
  );
  const result = classifyPendingAction(action, otherAction);
  assert.equal(result.status, "uncertain");
  assert.equal(result.canRetry, false);
});

test("new-game action is confirmed by its unique next game ID", () => {
  const base = createInitialState("game-1");
  const action = makeAction(base, {
    kind: "new-game",
    newGameId: "game-2"
  });
  const result = applyPendingAction(action, base);
  assert.equal(result.gameId, "game-2");
  assert.equal(classifyPendingAction(action, result).status, "applied");
});

test("a missing remote state is never considered safe to retry", () => {
  const base = createInitialState("game-1");
  const action = makeAction(base);
  const result = classifyPendingAction(action, null);
  assert.equal(result.status, "unknown");
  assert.equal(result.canRetry, false);
});

test("state fingerprints include event history even when scores and timestamps match", () => {
  const base = createInitialState("game-1");
  const other = {
    ...base,
    events: [{ id: "different-event" }]
  };
  assert.notEqual(getStateFingerprint(base), getStateFingerprint(other));
});
