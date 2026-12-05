import test from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_SETTINGS, createInitialState } from "../js/scoring.js";
import { buildRoomPayload, normalizeRoomSettings } from "../js/room-payload.js";

test("room settings are limited to Firebase rule fields", () => {
  const settings = normalizeRoomSettings({
    ...DEFAULT_SETTINGS,
    backgroundColor: "#ffffff",
    obsoleteTheme: "light",
    experimental: true
  });
  assert.deepEqual(Object.keys(settings).sort(), Object.keys(DEFAULT_SETTINGS).sort());
});

test("invalid locally stored settings fall back to valid defaults", () => {
  const settings = normalizeRoomSettings({
    ...DEFAULT_SETTINGS,
    na: "<script>",
    ca: "red",
    p1: 0,
    pn: 3.5,
    pe: -10,
    r0: "yes"
  });
  assert.equal(settings.na, DEFAULT_SETTINGS.na);
  assert.equal(settings.ca, DEFAULT_SETTINGS.ca);
  assert.equal(settings.p1, DEFAULT_SETTINGS.p1);
  assert.equal(settings.pn, DEFAULT_SETTINGS.pn);
  assert.equal(settings.pe, DEFAULT_SETTINGS.pe);
  assert.equal(settings.r0, DEFAULT_SETTINGS.r0);
});

test("room payload defaults to the current secure room schema", () => {
  const payload = buildRoomPayload({
    uid: "owner-1",
    name: "Host",
    settings: { ...DEFAULT_SETTINGS, strayField: true },
    initialState: createInitialState("game-1"),
    createdAt: 100,
    seriesId: "series-1"
  });
  assert.equal(payload.meta.ownerUid, "owner-1");
  assert.equal(payload.meta.creatorUid, "owner-1");
  assert.equal(payload.meta.seriesName, "");
  assert.equal(Object.hasOwn(payload.meta, "tvQrFullscreenVisible"), false);
  assert.equal(payload.members["owner-1"].role, "owner");
  assert.equal(Object.hasOwn(payload.settings, "strayField"), false);
});
