import test, { after, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { initializeTestEnvironment, assertFails, assertSucceeds } from "@firebase/rules-unit-testing";
import { ref, get, remove, set, update } from "firebase/database";

const ROOM_PATH = "rooms/ABCDEF1234";
const STATE_PATH = `${ROOM_PATH}/state`;

let env;
const zero = { ga: 0, pa: 0, gb: 0, pb: 0, win: false };
const state = {
  ...zero,
  history: [{ ...zero, eventCount: 0 }],
  hIdx: 0,
  events: [],
  gameId: "game-1",
  startedAt: 100,
  updatedAt: 100
};
const room = {
  meta: {
    ownerUid: "owner", creatorUid: "owner", extendedMode: true, paused: false,
    tvCodeVisible: false, tvQrFullscreenVisible: false,
    seriesId: "series-1", seriesName: "Test", schemaVersion: 2, createdAt: 100
  },
  settings: {
    na: "Team A", nb: "Team B", ca: "#00BFFF", cb: "#FF4500",
    p1: 6, pn: 3, pw: 12, pe: 0.5, pe3: 1.5, r0: true, endless: false
  },
  state,
  members: {
    owner: { name: "Owner", role: "owner", team: "", joinedAt: 1 },
    deputy: { name: "Deputy", role: "deputy", team: "", joinedAt: 1 },
    referee: { name: "Referee", role: "referee", team: "", joinedAt: 1 },
    player: { name: "Player", role: "player", team: "", joinedAt: 1 },
    scorer: { name: "Scorer", role: "scorer", team: "", joinedAt: 1 },
    viewer: { name: "Viewer", role: "viewer", team: "", joinedAt: 1 }
  },
  presence: {},
  archive: {}
};

before(async () => {
  const rules = await readFile(new URL("../firebase.database.rules.json", import.meta.url), "utf8");
  env = await initializeTestEnvironment({
    projectId: "demo-eisstock-live",
    database: { host: "127.0.0.1", port: 9000, rules }
  });
});
after(async () => env?.cleanup());
beforeEach(async () => {
  await env.clearDatabase();
  await env.withSecurityRulesDisabled(async ctx => set(ref(ctx.database(), ROOM_PATH), room));
});


test("extended-mode normal player can start a new game", async () => {
  const db = testEnvironment.authenticatedContext("player").database();
  const next = {
    ...initialState(),
    gameId: "game-next",
    startedAt: 300,
    updatedAt: 300,
    events: [{
      id: "new-game-by-player",
      type: "new-game",
      gameId: "game-next",
      player: "Player",
      at: 300,
      previousGameId: "game-1",
      score: { ga: 0, pa: 0, gb: 0, pb: 0, win: false }
    }]
  };
  await assertSucceeds(set(ref(db, STATE_PATH), next));
});

test("extended-mode normal player can archive a completed game", async () => {
  await testEnvironment.withSecurityRulesDisabled(async context => {
    await update(ref(context.database(), STATE_PATH), { win: true, ga: 3 });
  });
  const item = {
    gameId: "game-1",
    seriesId: "series-1",
    seriesName: "Test",
    roomCode: ROOM_CODE,
    startedAt: 100,
    finishedAt: 200,
    score: { ga: 3, gb: 0 },
    winner: "A",
    teamA: "Team A",
    teamB: "Team B"
  };
  const archiveRef = ref(testEnvironment.authenticatedContext("player").database(), "rooms/ABCDEF1234/archive/game-1");
  await assertSucceeds(set(archiveRef, item));
  await assertFails(remove(ref(testEnvironment.authenticatedContext("viewer").database(), "rooms/ABCDEF1234/archive")));
});

test("room owner can clear the archive but ordinary members cannot", async () => {
  await testEnvironment.withSecurityRulesDisabled(async context => {
    await set(ref(context.database(), "rooms/ABCDEF1234/archive/old-game"), { gameId: "old-game" });
  });
  const ownerDb = testEnvironment.authenticatedContext("owner").database();
  await assertSucceeds(remove(ref(ownerDb, "rooms/ABCDEF1234/archive")));
  await testEnvironment.withSecurityRulesDisabled(async context => {
    await set(ref(context.database(), "rooms/ABCDEF1234/archive/old-game"), { gameId: "old-game" });
  });
  const playerDb = testEnvironment.authenticatedContext("player").database();
  await assertFails(remove(ref(playerDb, "rooms/ABCDEF1234/archive")));
});

test("room owner can rename the room and configure the TV fullscreen QR", async () => {
  const ownerDb = testEnvironment.authenticatedContext("owner").database();
  await assertSucceeds(set(ref(ownerDb, "rooms/ABCDEF1234/meta/seriesName"), "Freitagsrunde"));
  await assertSucceeds(set(ref(ownerDb, "rooms/ABCDEF1234/meta/tvQrFullscreenVisible"), true));
  const memberDb = testEnvironment.authenticatedContext("player").database();
  await assertFails(set(ref(memberDb, "rooms/ABCDEF1234/meta/seriesName"), "Nicht erlaubt"));
  await assertFails(set(ref(memberDb, "rooms/ABCDEF1234/meta/tvQrFullscreenVisible"), false));
});

