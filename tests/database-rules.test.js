import test, { after, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { initializeTestEnvironment, assertFails, assertSucceeds } from "@firebase/rules-unit-testing";
import { get, onValue, ref, remove, runTransaction, serverTimestamp, set, update } from "firebase/database";
import { applyStock, createInitialState, DEFAULT_SETTINGS, normalizeState } from "../js/scoring.js";
import { buildRoomPayload } from "../js/room-payload.js";

const PROJECT_ID = "demo-eisstock-live";
const ROOM_CODE = "ABCDEF1234";
const ROOM_PATH = `rooms/${ROOM_CODE}`;
const STATE_PATH = `${ROOM_PATH}/state`;

let testEnvironment;

function initialState() {
  const zero = { ga: 0, pa: 0, gb: 0, pb: 0, win: false };
  return {
    ...zero,
    history: [{ ...zero, eventCount: 0 }],
    hIdx: 0,
    events: [],
    gameId: "game-1",
    startedAt: 100,
    updatedAt: 100
  };
}

function roomFixture({ extendedMode = true, paused = false } = {}) {
  return {
    meta: {
      ownerUid: "owner",
      creatorUid: "owner",
      extendedMode,
      paused,
      tvCodeVisible: false,
      seriesId: "series-1",
      seriesName: "Test",
      schemaVersion: 2,
      createdAt: 100
    },
    settings: {
      na: "Team A",
      nb: "Team B",
      ca: "#00BFFF",
      cb: "#FF4500",
      p1: 6,
      pn: 3,
      pw: 12,
      pe: 0.5,
      pe3: 1.5,
      r0: true,
      endless: false
    },
    state: initialState(),
    members: {
      owner: { name: "Owner", role: "owner", team: "", joinedAt: 1 },
      deputy: { name: "Deputy", role: "deputy", team: "", joinedAt: 1 },
      referee: { name: "Referee", role: "referee", team: "", joinedAt: 1 },
      scorer: { name: "Scorer", role: "scorer", team: "", joinedAt: 1 },
      player: { name: "Player", role: "player", team: "", joinedAt: 1 },
      member: { name: "Member", role: "member", team: "", joinedAt: 1 },
      viewer: { name: "Viewer", role: "viewer", team: "", joinedAt: 1 }
    },
    presence: {},
    archive: {}
  };
}

function validStockState() {
  const before = { ga: 0, pa: 0, gb: 0, pb: 0, win: false };
  const after = { ga: 0, pa: 6, gb: 0, pb: 0, win: false };
  return {
    ...initialState(),
    pa: 6,
    history: [before, { ...after, eventCount: 1 }],
    hIdx: 1,
    events: [{
      id: "event-2",
      gameId: "game-1",
      type: "stock",
      team: "A",
      teamName: "Team A",
      teamNameA: "Team A",
      teamNameB: "Team B",
      teamColor: "#00BFFF",
      count: 1,
      pointsAdded: 6,
      player: "Player",
      at: 200,
      score: after
    }],
    updatedAt: 200
  };
}

async function seedRoom(options) {
  await testEnvironment.withSecurityRulesDisabled(async context => {
    await set(ref(context.database(), ROOM_PATH), roomFixture(options));
  });
}

function subscribeWithInitialValue(reference) {
  let stop = () => {};
  const initial = new Promise((resolve, reject) => {
    let received = false;
    stop = onValue(reference, snapshot => {
      if (received) return;
      received = true;
      resolve(snapshot);
    }, reject);
  });
  return { initial, stop: () => stop() };
}

function memberStateRef(uid) {
  return ref(testEnvironment.authenticatedContext(uid).database(), STATE_PATH);
}

before(async () => {
  const rules = await readFile(new URL("../firebase.database.rules.json", import.meta.url), "utf8");
  testEnvironment = await initializeTestEnvironment({
    projectId: PROJECT_ID,
    database: {
      host: "127.0.0.1",
      port: 9000,
      rules
    }
  });
});

after(async () => {
  await testEnvironment?.cleanup();
});

beforeEach(async () => {
  await testEnvironment.clearDatabase();
  await seedRoom();
});

test("the complete room-creation payload is accepted as a direct write", async () => {
  await testEnvironment.clearDatabase();
  const uid = "direct-room-owner";
  const code = "ZXCVBNM235";
  const db = testEnvironment.authenticatedContext(uid).database();
  const createdAt = 1700000000000;
  const payload = {
    meta: {
      schemaVersion: 2, ownerUid: uid, creatorUid: uid,
      extendedMode: false, paused: false, tvCodeVisible: false,
      seriesId: "direct-series-id", seriesName: "Emulator-Test", createdAt
    },
    settings: { ...DEFAULT_SETTINGS },
    state: normalizeState(createInitialState("direct-create-game")),
    members: { [uid]: { name: "Test-Host", role: "owner", team: "", joinedAt: createdAt } },
    presence: {},
    archive: {}
  };
  await assertSucceeds(set(ref(db, `rooms/${code}`), payload));
});

test("the shared room payload builder produces the rule-compatible shape", async () => {
  await testEnvironment.clearDatabase();
  const uid = "payload-builder-owner";
  const db = testEnvironment.authenticatedContext(uid).database();
  const payload = buildRoomPayload({
    uid,
    name: "Host",
    seriesName: "",
    settings: { ...DEFAULT_SETTINGS, obsoleteTheme: "light", backgroundColor: "#ffffff" },
    initialState: createInitialState("payload-builder-game"),
    createdAt: 1700000000000,
    seriesId: "payload-builder-series"
  });
  assert.deepEqual(Object.keys(payload.settings).sort(), Object.keys(DEFAULT_SETTINGS).sort());
  assert.equal(Object.hasOwn(payload.meta, "tvQrFullscreenVisible"), false);
  assert.equal(payload.meta.seriesName, "");
  const result = await runTransaction(ref(db, "rooms/PAYLOAD1234"), current =>
    current === null ? payload : undefined,
  { applyLocally: false });
  assert.equal(result.committed, true);
  assert.equal(result.snapshot.child("meta/ownerUid").val(), uid);
  assert.equal(result.snapshot.child(`members/${uid}/role`).val(), "owner");
});

test("the current scoring function output from a server state is accepted as a direct state write", async () => {
  const db = testEnvironment.authenticatedContext("owner").database();
  const stateRef = ref(db, STATE_PATH);
  const snapshot = await get(stateRef);
  assert.equal(snapshot.exists(), true);
  const computed = applyStock(
    normalizeState(snapshot.val()), "A", 1, { ...DEFAULT_SETTINGS },
    { uid: "owner", name: "Owner" }, "emulator-score-set", 200
  );
  await assertSucceeds(set(stateRef, computed));
});

test("the complete room-creation transaction used by the app is accepted", async () => {
  await testEnvironment.clearDatabase();
  const uid = "new-room-owner";
  const code = "ZXCVBNM234";
  const db = testEnvironment.authenticatedContext(uid).database();
  const createdAt = 1700000000000;
  const payload = {
    meta: {
      schemaVersion: 2,
      ownerUid: uid,
      creatorUid: uid,
      extendedMode: false,
      paused: false,
      tvCodeVisible: false,
      seriesId: "test-series-id",
      seriesName: "Emulator-Test",
      createdAt
    },
    settings: { ...DEFAULT_SETTINGS },
    state: normalizeState(createInitialState("create-room-game")),
    members: {
      [uid]: { name: "Test-Host", role: "owner", team: "", joinedAt: createdAt }
    },
    presence: {},
    archive: {}
  };

  // Mirrors createRoom(): read-modify-write transaction at /rooms/{code}.
  const result = await runTransaction(ref(db, `rooms/${code}`), current =>
    current === null ? payload : undefined,
    { applyLocally: false }
  );
  assert.equal(result.committed, true);
  assert.equal(result.snapshot.child("meta/ownerUid").val(), uid);
  assert.equal(result.snapshot.child("members").child(uid).child("role").val(), "owner");
  assertSucceeds(get(ref(db, `rooms/${code}/state`)));
  await assertSucceeds(remove(ref(db, `rooms/${code}`)));
});

test("newly created host can immediately subscribe and save the first stock", async () => {
  await testEnvironment.clearDatabase();
  const uid = "first-game-host";
  const code = "ZXCVBNM236";
  const db = testEnvironment.authenticatedContext(uid).database();
  const createdAt = 1700000000000;
  const roomPayload = {
    meta: {
      schemaVersion: 2,
      ownerUid: uid,
      creatorUid: uid,
      extendedMode: false,
      paused: false,
      tvCodeVisible: false,
      seriesId: "first-game-series",
      seriesName: "Erster Spieltest",
      createdAt
    },
    settings: { ...DEFAULT_SETTINGS },
    state: normalizeState(createInitialState("first-game-id")),
    members: {
      [uid]: { name: "Host", role: "owner", team: "", joinedAt: createdAt }
    },
    presence: {},
    archive: {}
  };

  const created = await runTransaction(ref(db, `rooms/${code}`), current =>
    current === null ? roomPayload : undefined,
    { applyLocally: false }
  );
  assert.equal(created.committed, true);

  const stateRef = ref(db, `rooms/${code}/state`);
  const watcher = subscribeWithInitialValue(stateRef);
  const initial = await watcher.initial;
  assert.equal(initial.child("gameId").val(), "first-game-id");

  try {
    const eventId = "first-stock-after-room-create";
    const scored = await runTransaction(stateRef, current => {
      if (!current) return;
      return applyStock(
        normalizeState(current),
        "A",
        1,
        { ...DEFAULT_SETTINGS },
        { uid, name: "Host" },
        eventId,
        1700000000100
      );
    }, { applyLocally: false });

    assert.equal(scored.committed, true);
    assert.equal(scored.snapshot.child("pa").val(), DEFAULT_SETTINGS.p1);
    assert.equal(scored.snapshot.child("events/0/id").val(), eventId);
  } finally {
    watcher.stop();
    await assertSucceeds(remove(ref(db, `rooms/${code}`)));
  }
});

test("an authenticated owner can update the updatedAt child through a transaction after the state listener loads", async () => {
  const db = testEnvironment.authenticatedContext("owner").database();
  const stateRef = ref(db, STATE_PATH);
  const watcher = subscribeWithInitialValue(stateRef);
  const initial = await watcher.initial;
  assert.equal(initial.child("updatedAt").val(), 100);
  const updatedAtRef = ref(db, `${STATE_PATH}/updatedAt`);
  const seen = [];
  try {
    const result = await runTransaction(updatedAtRef, current => {
      seen.push(current);
      return Number(current || 0) + 1;
    }, { applyLocally: false });
    assert.equal(result.committed, true, JSON.stringify({
      seen,
      snapshot: result.snapshot.val(),
      before: initial.child("updatedAt").val()
    }));
  } finally {
    watcher.stop();
  }
});

test("an authenticated owner can update a harmless state timestamp through a transaction after the state listener loads", async () => {
  const db = testEnvironment.authenticatedContext("owner").database();
  const stateRef = ref(db, STATE_PATH);
  const watcher = subscribeWithInitialValue(stateRef);
  const initial = await watcher.initial;
  assert.equal(initial.child("updatedAt").val(), 100);
  const seen = [];
  try {
    const result = await runTransaction(stateRef, current => {
      seen.push(current ? current.updatedAt : null);
      if (!current) return;
      return { ...current, updatedAt: Number(current.updatedAt || 0) + 1 };
    }, { applyLocally: false });
    assert.equal(result.committed, true, JSON.stringify({
      seen,
      snapshotUpdatedAt: result.snapshot.child("updatedAt").val(),
      previous: initial.child("updatedAt").val()
    }));
  } finally {
    watcher.stop();
  }
});

test("the exact scoring transaction used by the app works for an owner", async () => {
  const db = testEnvironment.authenticatedContext("owner").database();
  const stateRef = ref(db, STATE_PATH);
  const eventId = "emulator-score-transaction";
  const watcher = subscribeWithInitialValue(stateRef);
  const initialSnapshot = await watcher.initial;
  assert.equal(initialSnapshot.exists(), true);
  let updaterCalls = 0;
  let updaterSawCurrent = false;
  let computedState = null;
  try {
    const result = await runTransaction(stateRef, current => {
      updaterCalls++;
      updaterSawCurrent = Boolean(current);
      if (!current) return;
      computedState = applyStock(
        normalizeState(current),
        "A",
        1,
        { ...DEFAULT_SETTINGS },
        { uid: "owner", name: "Owner" },
        eventId,
        200
      );
      return computedState;
    }, { applyLocally: false });

    assert.ok(updaterCalls >= 1);
    assert.equal(updaterSawCurrent, true);
    assert.ok(computedState);
    assert.equal(result.committed, true, JSON.stringify({
      updaterCalls,
      updaterSawCurrent,
      hasHistory: Array.isArray(computedState.history),
      historyLength: computedState.history?.length,
      eventLength: computedState.events?.length,
      snapshot: result.snapshot.val()
    }));
    assert.equal(result.snapshot.child("pa").val(), DEFAULT_SETTINGS.p1);
    assert.equal(result.snapshot.child("events/0/id").val(), eventId);
  } finally {
    watcher.stop();
  }
});

test("an authenticated member can run a read-only no-op transaction for diagnostics", async () => {
  const db = testEnvironment.authenticatedContext("owner").database();
  const result = await runTransaction(ref(db, STATE_PATH), current => current, { applyLocally: false });
  assert.equal(result.committed, true);
  assert.equal(result.snapshot.child("gameId").val(), "game-1");
});

test("new normal-room participants can join as Lightspieler", async () => {
  const uid = "new-light-player";
  const db = testEnvironment.authenticatedContext(uid).database();
  await assertSucceeds(set(ref(db, `${ROOM_PATH}/members/${uid}`), {
    name: "Lightspieler",
    role: "scorer",
    team: "",
    joinedAt: 200
  }));
  const member = await get(ref(db, `${ROOM_PATH}/members/${uid}`));
  assert.equal(member.child("role").val(), "scorer");
  await assertSucceeds(set(ref(db, `${ROOM_PATH}/presence/${uid}`), {
    connected: true,
    lastSeen: 200
  }));
});

test("standard-mode participant can join, set presence and submit points", async () => {
  await testEnvironment.clearDatabase();
  await seedRoom({ extendedMode: false });
  const guestDb = testEnvironment.authenticatedContext("guest-1").database();
  const memberRef = ref(guestDb, `${ROOM_PATH}/members/guest-1`);

  const joined = await runTransaction(memberRef, current => current || {
    name: "Gast",
    role: "member",
    team: "",
    joinedAt: 200
  }, { applyLocally: false });
  assert.equal(joined.committed, true);
  assert.equal(joined.snapshot.child("role").val(), "member");

  await assertSucceeds(set(ref(guestDb, `${ROOM_PATH}/presence/guest-1`), {
    connected: true,
    lastSeen: serverTimestamp()
  }));
  await assertSucceeds(set(ref(guestDb, STATE_PATH), validStockState()));
});

test("standard-mode returning participant can refresh only their name and keep legacy member fields", async () => {
  await testEnvironment.clearDatabase();
  await seedRoom({ extendedMode: false });
  await testEnvironment.withSecurityRulesDisabled(async context => {
    await update(ref(context.database(), `${ROOM_PATH}/members/member`), { legacyNote: "alter Datenstand" });
  });
  const memberDb = testEnvironment.authenticatedContext("member").database();

  // Genau so aktualisiert die App ein bestehendes Mitglied: nur das Namensfeld.
  await assertSucceeds(set(ref(memberDb, `${ROOM_PATH}/members/member/name`), "Neuer Anzeigename"));

  const refreshed = await get(ref(memberDb, `${ROOM_PATH}/members/member`));
  assert.equal(refreshed.child("role").val(), "member");
  assert.equal(refreshed.child("name").val(), "Neuer Anzeigename");
  assert.equal(refreshed.child("legacyNote").val(), "alter Datenstand");
  await assertSucceeds(set(ref(memberDb, STATE_PATH), validStockState()));
});

test("extended-mode player can submit a valid score", async () => {
  await assertSucceeds(set(memberStateRef("player"), validStockState()));
});

test("room owner can assign the player role and that member can then score", async () => {
  const ownerDb = testEnvironment.authenticatedContext("owner").database();
  await assertSucceeds(update(ref(ownerDb, `${ROOM_PATH}/members/member`), { role: "player" }));
  await assertSucceeds(set(memberStateRef("member"), validStockState()));
});

test("owner can assign player role through the dedicated role field", async () => {
  const ownerDb = testEnvironment.authenticatedContext("owner").database();
  await assertSucceeds(set(ref(ownerDb, `${ROOM_PATH}/members/member/role`), "player"));
  await assertSucceeds(set(memberStateRef("member"), validStockState()));
});

test("ordinary member cannot promote their own role", async () => {
  const memberDb = testEnvironment.authenticatedContext("member").database();
  await assertFails(set(ref(memberDb, `${ROOM_PATH}/members/member/role`), "player"));
});

test("player score accepts the current per-event team snapshot fields", async () => {
  const state = validStockState();
  state.events[0].gameId = "game-1";
  state.events[0].teamName = "Moarschaft Nord";
  state.events[0].teamNameA = "Moarschaft Nord";
  state.events[0].teamNameB = "Moarschaft Süd";
  state.events[0].teamColor = "#123ABC";
  await assertSucceeds(set(memberStateRef("player"), state));
});

test("future optional event metadata remains compatible", async () => {
  const state = validStockState();
  state.events[0].clientBuild = "private-test-build";
  await assertSucceeds(set(memberStateRef("player"), state));
});

test("event metadata remains flexible for new optional fields", async () => {
  const state = validStockState();
  state.events[0].teamColor = "custom-display-value";
  state.events[0].futureFeature = { source: "client", version: 3 };
  await assertSucceeds(set(memberStateRef("player"), state));
});

test("a joined player can save a correction event without brittle event-by-event security checks", async () => {
  const state = initialState();
  state.events = [{
    id: "event-undo",
    type: "undo",
    player: "Player",
    at: 200,
    before: { ga: 0, pa: 6, gb: 0, pb: 0, win: false },
    score: { ga: 0, pa: 0, gb: 0, pb: 0, win: false }
  }];
  state.history = [{ ...state.history[0], eventCount: 1 }];
  state.updatedAt = 200;
  await assertSucceeds(set(memberStateRef("player"), state));
});

test("a joined player can write the current state without server-side replay validation", async () => {
  const state = validStockState();
  state.pa = 999;
  await assertSucceeds(set(memberStateRef("player"), state));
});

test("viewer cannot modify the shared game state", async () => {
  await assertFails(set(memberStateRef("viewer"), validStockState()));
});

test("paused room rejects state changes, including from the owner", async () => {
  await testEnvironment.clearDatabase();
  await seedRoom({ extendedMode: true, paused: true });
  await assertFails(set(memberStateRef("owner"), validStockState()));
});

test("referee retains permission to start a new game", async () => {
  const next = {
    ...initialState(),
    history: [{ ...initialState().history[0], eventCount: 1 }],
    gameId: "game-2",
    startedAt: 200,
    updatedAt: 200,
    events: [{
      id: "event-reset",
      type: "new-game",
      player: "Referee",
      at: 200,
      previousGameId: "game-1",
      score: { ga: 0, pa: 0, gb: 0, pb: 0, win: false }
    }]
  };
  await assertSucceeds(set(memberStateRef("referee"), next));
});

test("standard mode keeps the existing member correction permission", async () => {
  await testEnvironment.clearDatabase();
  await seedRoom({ extendedMode: false });
  const state = initialState();
  state.events = [{
    id: "event-undo",
    type: "undo",
    player: "Member",
    at: 200,
    before: { ga: 0, pa: 6, gb: 0, pb: 0, win: false },
    score: { ga: 0, pa: 0, gb: 0, pb: 0, win: false }
  }];
  state.history = [{ ...state.history[0], eventCount: 1 }];
  state.updatedAt = 200;
  await assertSucceeds(set(memberStateRef("member"), state));
});

test("scorer may archive a completed game without duplicating participant names", async () => {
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
  const archiveRef = ref(testEnvironment.authenticatedContext("scorer").database(), `${ROOM_PATH}/archive/game-1`);
  await assertSucceeds(set(archiveRef, item));
  await testEnvironment.withSecurityRulesDisabled(async context => {
    const saved = await get(ref(context.database(), `${ROOM_PATH}/archive/game-1`));
    assert.equal(Object.hasOwn(saved.val(), "members"), false);
  });
});

test("new archive records reject duplicated participant-name arrays", async () => {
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
    teamB: "Team B",
    members: ["Player", "Scorer"]
  };
  const archiveRef = ref(testEnvironment.authenticatedContext("scorer").database(), `${ROOM_PATH}/archive/game-1`);
  await assertFails(set(archiveRef, item));
});

test("history pointer cannot exceed the twentieth snapshot", async () => {
  const state = {
    ...initialState(),
    history: Array.from({ length: 21 }, () => ({ ga: 0, pa: 0, gb: 0, pb: 0, win: false })),
    hIdx: 20
  };
  await assertFails(set(memberStateRef("owner"), state));
});

test("unauthenticated clients cannot read a room", async () => {
  const db = testEnvironment.unauthenticatedContext().database();
  await assertFails(get(ref(db, ROOM_PATH)));
});

test("owner can transfer ownership with one atomic multi-location write", async () => {
  const ownerDb = testEnvironment.authenticatedContext("owner").database();
  await assertSucceeds(update(ref(ownerDb, ROOM_PATH), {
    "meta/ownerUid": "player",
    "members/player/role": "owner",
    "members/owner/role": "player"
  }));

  const [savedOwnerUid, savedNewOwnerRole, savedFormerOwnerRole] = await Promise.all([
    get(ref(ownerDb, `${ROOM_PATH}/meta/ownerUid`)),
    get(ref(ownerDb, `${ROOM_PATH}/members/player/role`)),
    get(ref(ownerDb, `${ROOM_PATH}/members/owner/role`))
  ]);
  assert.equal(savedOwnerUid.val(), "player");
  assert.equal(savedNewOwnerRole.val(), "owner");
  assert.equal(savedFormerOwnerRole.val(), "player");

  const newOwnerDb = testEnvironment.authenticatedContext("player").database();
  await assertSucceeds(set(ref(newOwnerDb, `${ROOM_PATH}/meta/tvCodeVisible`), true));
  await assertSucceeds(set(ref(newOwnerDb, `${ROOM_PATH}/meta/paused`), true));
  const formerOwnerDb = testEnvironment.authenticatedContext("owner").database();
  await assertFails(set(ref(formerOwnerDb, `${ROOM_PATH}/meta/paused`), false));
});

test("current owner cannot assign an additional owner without an atomic ownership transfer", async () => {
  const ownerDb = testEnvironment.authenticatedContext("owner").database();
  await assertFails(set(ref(ownerDb, `${ROOM_PATH}/members/player/role`), "owner"));
  const saved = await get(ref(ownerDb, ROOM_PATH));
  assert.equal(saved.child("meta/ownerUid").val(), "owner");
  assert.equal(saved.child("members/player/role").val(), "player");
});

test("denied ownership transfer cannot partially change owner roles", async () => {
  const deputyDb = testEnvironment.authenticatedContext("deputy").database();
  await assertFails(update(ref(deputyDb, ROOM_PATH), {
    "meta/ownerUid": "deputy",
    "members/deputy/role": "owner",
    "members/owner/role": "deputy"
  }));

  const [savedOwnerUid, savedDeputyRole, savedOwnerRole] = await Promise.all([
    get(ref(deputyDb, `${ROOM_PATH}/meta/ownerUid`)),
    get(ref(deputyDb, `${ROOM_PATH}/members/deputy/role`)),
    get(ref(deputyDb, `${ROOM_PATH}/members/owner/role`))
  ]);
  assert.equal(savedOwnerUid.val(), "owner");
  assert.equal(savedDeputyRole.val(), "deputy");
  assert.equal(savedOwnerRole.val(), "owner");
});

test("only the current host can enable or disable the TV join code", async () => {
  const readDb = testEnvironment.authenticatedContext("owner").database();
  const ownerSetting = ref(readDb, `${ROOM_PATH}/meta/tvCodeVisible`);
  await assertSucceeds(set(ownerSetting, true));
  await assertSucceeds(set(ownerSetting, false));

  const memberDb = testEnvironment.authenticatedContext("member").database();
  const deputyDb = testEnvironment.authenticatedContext("deputy").database();
  await assertFails(set(ref(memberDb, `${ROOM_PATH}/meta/tvCodeVisible`), true));
  await assertFails(set(ref(deputyDb, `${ROOM_PATH}/meta/tvCodeVisible`), true));
});

test("legacy room owner can complete the first-time bootstrap before membership exists", async () => {
  await testEnvironment.clearDatabase();
  await testEnvironment.withSecurityRulesDisabled(async context => {
    await set(ref(context.database(), ROOM_PATH), {
      createdAt: 50,
      settings: {
        na: "Team A", nb: "Team B", ca: "#00BFFF", cb: "#FF4500",
        p1: 6, pn: 3, pw: 12, pe: 0.5, pe3: 1.5, r0: true, endless: false
      },
      state: initialState(),
      members: {},
      presence: {},
      archive: {}
    });
  });

  const ownerDb = testEnvironment.authenticatedContext("legacy-owner").database();
  const metaPath = `${ROOM_PATH}/meta`;

  // Exact order used by joinRoom(): claim owner, preserve creator, backfill defaults.
  await assertSucceeds(set(ref(ownerDb, `${metaPath}/ownerUid`), "legacy-owner"));
  await assertSucceeds(set(ref(ownerDb, `${metaPath}/creatorUid`), "legacy-owner"));
  await assertSucceeds(set(ref(ownerDb, `${metaPath}/schemaVersion`), 2));
  await assertSucceeds(set(ref(ownerDb, `${metaPath}/extendedMode`), false));
  await assertSucceeds(set(ref(ownerDb, `${metaPath}/paused`), false));
  await assertSucceeds(set(ref(ownerDb, `${metaPath}/seriesId`), "legacy-series"));
  await assertSucceeds(set(ref(ownerDb, `${metaPath}/seriesName`), ""));
  await assertSucceeds(set(ref(ownerDb, `${metaPath}/createdAt`), 50));

  // The host's own member record is created only after the metadata bootstrap.
  await assertSucceeds(set(ref(ownerDb, `${ROOM_PATH}/members/legacy-owner`), {
    name: "Host", role: "owner", team: "", joinedAt: 200
  }));
  await assertSucceeds(set(ref(ownerDb, `${ROOM_PATH}/presence/legacy-owner`), {
    connected: true, lastSeen: serverTimestamp()
  }));
  await assertSucceeds(set(ref(ownerDb, STATE_PATH), validStockState()));
});

test("a participant cannot create an owner membership without being the claimed host", async () => {
  const guestDb = testEnvironment.authenticatedContext("guest-2").database();
  await assertFails(set(ref(guestDb, `${ROOM_PATH}/members/guest-2`), {
    name: "Gast", role: "owner", team: "", joinedAt: 200
  }));
});

test("an ordinary deputy cannot take ownership from an active owner", async () => {
  const deputyDb = testEnvironment.authenticatedContext("deputy").database();
  await assertFails(set(ref(deputyDb, `${ROOM_PATH}/meta/ownerUid`), "deputy"));
});


test("extended-mode referee can submit a stock using the same scoring function as the app", async () => {
  const db = testEnvironment.authenticatedContext("referee").database();
  const stateRef = ref(db, STATE_PATH);
  const watcher = subscribeWithInitialValue(stateRef);
  const initial = await watcher.initial;
  try {
    const next = applyStock(
      normalizeState(initial.val()),
      "A",
      1,
      { ...DEFAULT_SETTINGS },
      { uid: "referee", name: "Referee" },
      "referee-score-event",
      300
    );
    const result = await runTransaction(stateRef, current =>
      current ? applyStock(
        normalizeState(current),
        "A",
        1,
        { ...DEFAULT_SETTINGS },
        { uid: "referee", name: "Referee" },
        "referee-score-event",
        300
      ) : undefined,
    { applyLocally: false });
    assert.equal(result.committed, true);
    assert.equal(result.snapshot.child("pa").val(), next.pa);
    assert.equal(result.snapshot.child("events/0/id").val(), "referee-score-event");
  } finally {
    watcher.stop();
  }
});

test("authenticated nonmembers may inspect join metadata but cannot read private room data", async () => {
  const guestDb = testEnvironment.authenticatedContext("not-a-member").database();
  await assertSucceeds(get(ref(guestDb, `${ROOM_PATH}/meta`)));
  await assertSucceeds(get(ref(guestDb, `${ROOM_PATH}/members`)));
  await assertSucceeds(get(ref(guestDb, `${ROOM_PATH}/createdAt`)));
  await assertFails(get(ref(guestDb, ROOM_PATH)));
  await assertFails(get(ref(guestDb, `${ROOM_PATH}/settings`)));
  await assertFails(get(ref(guestDb, STATE_PATH)));
  await assertFails(get(ref(guestDb, `${ROOM_PATH}/archive`)));
});

test("only the explicit diagnostic probe branch accepts temporary state markers", async () => {
  const db = testEnvironment.authenticatedContext("referee").database();
  const stateRef = ref(db, STATE_PATH);
  const watcher = subscribeWithInitialValue(stateRef);
  await watcher.initial;
  const marker = ref(db, `${STATE_PATH}/diagnosticProbe/referee/0123456789abcdef0123456789abcdef`);
  try {
    await assertSucceeds(set(marker, "diagnostic-probe-token"));
    await assertSucceeds(remove(marker));
    await assertFails(set(ref(db, `${STATE_PATH}/unexpectedExtraField`), "not-allowed"));
  } finally {
    watcher.stop();
  }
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
  const archiveRef = ref(testEnvironment.authenticatedContext("player").database(), `${ROOM_PATH}/archive/game-1`);
  await assertSucceeds(set(archiveRef, item));
  await assertFails(remove(ref(testEnvironment.authenticatedContext("viewer").database(), `${ROOM_PATH}/archive`)));
});

test("room owner can clear the archive but ordinary members cannot", async () => {
  await testEnvironment.withSecurityRulesDisabled(async context => {
    await set(ref(context.database(), `${ROOM_PATH}/archive/old-game`), { gameId: "old-game" });
  });
  const ownerDb = testEnvironment.authenticatedContext("owner").database();
  await assertSucceeds(remove(ref(ownerDb, `${ROOM_PATH}/archive`)));
  await testEnvironment.withSecurityRulesDisabled(async context => {
    await set(ref(context.database(), `${ROOM_PATH}/archive/old-game`), { gameId: "old-game" });
  });
  const playerDb = testEnvironment.authenticatedContext("player").database();
  await assertFails(remove(ref(playerDb, `${ROOM_PATH}/archive`)));
});

test("only the current owner can change room rules, participant roles and pause", async () => {
  const ownerDb = testEnvironment.authenticatedContext("owner").database();
  const deputyDb = testEnvironment.authenticatedContext("deputy").database();
  const refereeDb = testEnvironment.authenticatedContext("referee").database();

  await assertSucceeds(set(ref(ownerDb, `${ROOM_PATH}/meta/paused`), true));
  await assertFails(set(ref(deputyDb, `${ROOM_PATH}/meta/paused`), false));
  await assertFails(set(ref(refereeDb, `${ROOM_PATH}/meta/paused`), false));
  await assertFails(set(ref(deputyDb, `${ROOM_PATH}/meta/seriesName`), "Nicht erlaubt"));
  await assertFails(set(ref(deputyDb, `${ROOM_PATH}/settings/na`), "Anderes Team"));
  await assertFails(set(ref(deputyDb, `${ROOM_PATH}/members/player/role`), "viewer"));
});

test("archive and room data are readable by players but not by TV viewers", async () => {
  const playerDb = testEnvironment.authenticatedContext("player").database();
  const viewerDb = testEnvironment.authenticatedContext("viewer").database();
  await assertSucceeds(get(ref(playerDb, ROOM_PATH)));
  await assertSucceeds(get(ref(playerDb, `${ROOM_PATH}/archive`)));
  await assertFails(get(ref(viewerDb, `${ROOM_PATH}/archive`)));
  await assertFails(get(ref(viewerDb, ROOM_PATH)));
});

test("room owner can transactionally retain only the newest 20 archive entries", async () => {
  await testEnvironment.withSecurityRulesDisabled(async context => {
    const entries = {};
    for (let index = 0; index < 25; index++) {
      const gameId = `game-${index}`;
      entries[gameId] = {
        gameId,
        seriesId: "series-1",
        seriesName: "Test",
        roomCode: ROOM_CODE,
        startedAt: 1000 + index,
        finishedAt: 2000 + index,
        score: { ga: 3, gb: 0 },
        winner: "A",
        teamA: "Team A",
        teamB: "Team B"
      };
    }
    await set(ref(context.database(), `${ROOM_PATH}/archive`), entries);
  });

  const ownerDb = testEnvironment.authenticatedContext("owner").database();
  const result = await runTransaction(ref(ownerDb, `${ROOM_PATH}/archive`), current => {
    const newest = Object.entries(current || {})
      .sort((a, b) => b[1].finishedAt - a[1].finishedAt)
      .slice(0, 20);
    return Object.fromEntries(newest);
  }, { applyLocally: false });

  assert.equal(result.committed, true);
  assert.equal(Object.keys(result.snapshot.val() || {}).length, 20);
  assert.equal(result.snapshot.child("game-24").exists(), true);
  assert.equal(result.snapshot.child("game-0").exists(), false);
});

test("room owner can rename the event round after creation", async () => {
  const ownerDb = testEnvironment.authenticatedContext("owner").database();
  await assertSucceeds(set(ref(ownerDb, `${ROOM_PATH}/meta/seriesName`), "Freitagsrunde"));
  const memberDb = testEnvironment.authenticatedContext("player").database();
  await assertFails(set(ref(memberDb, `${ROOM_PATH}/meta/seriesName`), "Nicht erlaubt"));
  await assertFails(set(ref(memberDb, `${ROOM_PATH}/meta/tvQrFullscreenVisible`), false));
});
