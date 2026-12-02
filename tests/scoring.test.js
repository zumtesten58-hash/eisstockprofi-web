import test from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_SETTINGS,
  applyStock,
  createInitialState,
  getWinner,
  normalizeState,
  moveHistory,
  resetState
} from "../js/scoring.js";

const actor = { uid: "test-user", name: "Test" };
let sequence = 0;
const id = () => `event-${++sequence}`;

function settings(overrides = {}) {
  return { ...DEFAULT_SETTINGS, ...overrides };
}

test("erster Stock verwendet den konfigurierten Erstwert", () => {
  const result = applyStock(createInitialState(), "A", 1, settings(), actor, id(), 1000);
  assert.equal(result.pa, 6);
  assert.equal(result.ga, 0);
});

test("mehrere Stöcke im ersten Eintrag verwenden Erstwert plus Folgepunkte", () => {
  const result = applyStock(createInitialState(), "A", 4, settings(), actor, id(), 1000);
  assert.equal(result.ga, 1);
  assert.equal(result.pa, 0);
});

test("weitere Einträge verwenden Anzahl mal Folgepunkte", () => {
  let result = applyStock(createInitialState(), "A", 1, settings({ pw: 20 }), actor, id(), 1000);
  result = applyStock(result, "A", 2, settings({ pw: 20 }), actor, id(), 2000);
  assert.equal(result.pa, 12);
  assert.equal(result.ga, 0);
});

test("Gegnerpunkte werden bei einem Spielpunkt gemäß Einstellung zurückgesetzt", () => {
  let result = createInitialState();
  result = applyStock(result, "A", 1, settings(), actor, id(), 1000);
  result = applyStock(result, "B", 1, settings(), actor, id(), 2000);
  assert.equal(result.pa, 6);
  assert.equal(result.pb, 6);
  result = applyStock(result, "A", 4, settings(), actor, id(), 3000);
  assert.equal(result.ga, 1);
  assert.equal(result.pb, 0);
});

test("Gegnerpunkte bleiben erhalten, wenn r0 deaktiviert ist", () => {
  let result = createInitialState();
  result = applyStock(result, "A", 1, settings(), actor, id(), 1000);
  result = applyStock(result, "B", 1, settings(), actor, id(), 2000);
  result = applyStock(result, "A", 4, settings({ r0: false }), actor, id(), 3000);
  assert.equal(result.ga, 1);
  assert.equal(result.pb, 6);
});

test("Siegprüfung beendet bei insgesamt drei Spielpunkten", () => {
  let result = createInitialState();
  for (let round = 0; round < 3; round++) {
    result = applyStock(result, "A", 4, settings(), actor, id(), 1000 + round);
  }
  assert.equal(result.ga, 3);
  assert.equal(result.win, true);
  assert.equal(getWinner(result), "A");
});

test("Endlosmodus unterdrückt die Siegmarkierung", () => {
  let result = createInitialState();
  for (let round = 0; round < 4; round++) {
    result = applyStock(result, "A", 4, settings({ endless: true }), actor, id(), 1000 + round);
  }
  assert.equal(result.ga, 4);
  assert.equal(result.win, false);
});

test("Undo und Redo stellen exakt die vorherigen Spielstände wieder her", () => {
  let result = createInitialState();
  result = applyStock(result, "A", 1, settings(), actor, id(), 1000);
  result = applyStock(result, "B", 2, settings({ pw: 20 }), actor, id(), 2000);
  result = moveHistory(result, -1, actor, id(), 3000);
  assert.equal(result.pa, 6);
  assert.equal(result.pb, 0);
  result = moveHistory(result, 1, actor, id(), 4000);
  assert.equal(result.pa, 6);
  assert.equal(result.pb, 9);
});

test("neues Spiel setzt nur den aktuellen Spielstand und die Verlaufsbasis zurück", () => {
  let result = applyStock(createInitialState(), "A", 1, settings(), actor, id(), 1000);
  const previousEventCount = result.events.length;
  result = resetState(result, actor, id(), "next-game", 2000);
  assert.equal(result.ga, 0);
  assert.equal(result.pa, 0);
  assert.equal(result.win, false);
  assert.equal(result.gameId, "next-game");
  assert.equal(result.events.length, previousEventCount + 1);
  assert.equal(result.history.length, 1);
});

test("ungültige Mannschaft und Stockzahl werden zurückgewiesen", () => {
  assert.throws(() => applyStock(createInitialState(), "C", 1, settings(), actor, id()), /Mannschaft/);
  assert.throws(() => applyStock(createInitialState(), "A", 5, settings(), actor, id()), /1 bis 4/);
});


test("Firebase-UIDs werden weder in neuen noch in migrierten Ereignissen gespeichert", () => {
  const result = applyStock(
    createInitialState(),
    "A",
    1,
    settings(),
    { uid: "anonymous-firebase-uid", name: "Gast" },
    id(),
    1000
  );

  assert.equal(Object.hasOwn(result.events.at(-1), "uid"), false);

  const migrated = normalizeState({
    ...result,
    events: [{ id: "legacy-event", type: "stock", player: "Gast", uid: "old-firebase-uid", at: 1000 }]
  });
  assert.equal(Object.hasOwn(migrated.events[0], "uid"), false);
  assert.equal(migrated.events[0].player, "Gast");
});


test("event counter is stored in the active history snapshot", () => {
  const initial = createInitialState();
  assert.equal(Object.hasOwn(initial, "eventCount"), false);
  assert.equal(initial.history[initial.hIdx].eventCount, 0);

  const legacyHistory = [{ ga: 0, pa: 0, gb: 0, pb: 0, win: false }];
  const legacyEvents = Array.from({ length: 7 }, (_, index) => ({
    id: `legacy-${index}`,
    type: "stock",
    player: "Gast",
    at: index + 1
  }));
  const migrated = normalizeState({
    ...initial,
    history: legacyHistory,
    events: legacyEvents,
    eventCount: 7
  });

  assert.equal(Object.hasOwn(migrated, "eventCount"), false);
  assert.equal(migrated.history[migrated.hIdx].eventCount, 7);

  const next = applyStock(migrated, "A", 1, settings(), actor, id(), 9000);
  assert.equal(next.history[next.hIdx].eventCount, 8);
  assert.equal(Object.hasOwn(next, "eventCount"), false);
});
