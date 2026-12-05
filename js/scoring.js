// Reine Spiellogik. Diese Datei ist absichtlich unabhängig von Firebase und der Oberfläche.
// Die bisherige Punkteberechnung der Vorgängerversion bleibt unverändert.

export const DEFAULT_SETTINGS = Object.freeze({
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
});

export const HISTORY_LIMIT = 20;
export const EVENT_LIMIT = 200;

export function createInitialState(gameId = "local-game") {
  const state = {
    ga: 0,
    pa: 0,
    gb: 0,
    pb: 0,
    win: false,
    history: [],
    hIdx: -1,
    events: [],
    gameId,
    startedAt: Date.now(),
    updatedAt: Date.now()
  };
  const initialized = appendHistory(state);
  initialized.history[initialized.hIdx] = {
    ...initialized.history[initialized.hIdx],
    eventCount: 0
  };
  return initialized;
}

export function normalizeState(raw) {
  const source = raw && typeof raw === "object" ? raw : {};
  const events = Array.isArray(source.events)
    ? source.events.slice(-EVENT_LIMIT).map(event => {
        if (!event || typeof event !== "object") return event;
        const { uid: _legacyUid, ...privacySafeEvent } = event;
        return privacySafeEvent;
      })
    : [];
  const state = {
    ga: finiteNonNegative(source.ga),
    pa: finiteNonNegative(source.pa),
    gb: finiteNonNegative(source.gb),
    pb: finiteNonNegative(source.pb),
    win: source.win === true,
    history: Array.isArray(source.history) ? source.history.map(normalizeSnapshot).filter(Boolean).slice(-HISTORY_LIMIT) : [],
    hIdx: Number.isInteger(source.hIdx) ? source.hIdx : -1,
    events,
    gameId: typeof source.gameId === "string" && source.gameId ? source.gameId : "legacy-game",
    startedAt: Number.isFinite(source.startedAt) ? source.startedAt : Date.now(),
    updatedAt: Number.isFinite(source.updatedAt) ? source.updatedAt : Date.now(),
    endedAt: Number.isFinite(source.endedAt) ? source.endedAt : null
  };

  if (state.history.length === 0) {
    state.history = [snapshotOf(state)];
    state.hIdx = 0;
  } else {
    state.hIdx = Math.min(Math.max(state.hIdx, 0), state.history.length - 1);
  }

  // Übergangskompatibilität: ältere App-Versionen speicherten eventCount
  // vorübergehend am State-Root. Künftig liegt er beim aktiven History-Snapshot.
  const activeSnapshot = state.history[state.hIdx];
  const storedCount = Number.isInteger(activeSnapshot.eventCount)
    ? activeSnapshot.eventCount
    : Number.isInteger(source.eventCount)
      ? source.eventCount
      : events.length;
  state.history[state.hIdx] = {
    ...activeSnapshot,
    eventCount: Math.min(EVENT_LIMIT, Math.max(0, storedCount))
  };

  return state;
}

function finiteNonNegative(value) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : 0;
}

function normalizeSnapshot(item) {
  if (!item || typeof item !== "object") return null;
  const snapshot = {
    ga: finiteNonNegative(item.ga),
    pa: finiteNonNegative(item.pa),
    gb: finiteNonNegative(item.gb),
    pb: finiteNonNegative(item.pb),
    win: item.win === true
  };
  if (Number.isInteger(item.eventCount) && item.eventCount >= 0 && item.eventCount <= EVENT_LIMIT) {
    snapshot.eventCount = item.eventCount;
  }
  return snapshot;
}

function snapshotOf(state) {
  return {
    ga: state.ga,
    pa: state.pa,
    gb: state.gb,
    pb: state.pb,
    win: state.win === true
  };
}

function appendHistory(input) {
  const state = { ...input };
  let history = Array.isArray(state.history) ? [...state.history] : [];
  let index = Number.isInteger(state.hIdx) ? state.hIdx : -1;
  history = history.slice(0, index + 1);
  history.push(snapshotOf(state));
  if (history.length > HISTORY_LIMIT) history.shift();
  state.history = history;
  state.hIdx = history.length - 1;
  return state;
}

function addEvent(state, event) {
  const events = Array.isArray(state.events) ? [...state.events] : [];
  events.push(event);
  state.events = events.slice(-EVENT_LIMIT);
  const activeIndex = Number.isInteger(state.hIdx) ? state.hIdx : -1;
  if (activeIndex >= 0 && state.history?.[activeIndex]) {
    const history = [...state.history];
    history[activeIndex] = {
      ...history[activeIndex],
      eventCount: state.events.length
    };
    state.history = history;
  }
  return state;
}

function validateSettings(settings) {
  const p1 = Number(settings?.p1);
  const pn = Number(settings?.pn);
  const pw = Number(settings?.pw);
  if (![p1, pn, pw].every(value => Number.isInteger(value) && value > 0)) {
    throw new Error("Die Punkte-Einstellungen sind ungültig.");
  }
  if (typeof settings?.r0 !== "boolean" || typeof settings?.endless !== "boolean") {
    throw new Error("Die Spieleinstellungen sind ungültig.");
  }
}

/**
 * Fügt 1–4 Stöcke hinzu. Die Berechnung entspricht der bisherigen addStock()-Funktion:
 * erster Eintrag: p1 + (Anzahl - 1) * pn; weitere Einträge: Anzahl * pn.
 */
export function applyStock(rawState, team, count, settings, actor, eventId, timestamp = Date.now()) {
  if (team !== "A" && team !== "B") throw new Error("Ungültige Mannschaft.");
  if (!Number.isInteger(count) || count < 1 || count > 4) throw new Error("Es können 1 bis 4 Stöcke eingetragen werden.");
  validateSettings(settings);

  const state = normalizeState(rawState);
  if (state.win && !settings.endless) throw new Error("Das Spiel ist bereits beendet.");

  const currentPoints = team === "A" ? state.pa : state.pb;
  const addedPoints = currentPoints === 0
    ? Number(settings.p1) + (count - 1) * Number(settings.pn)
    : count * Number(settings.pn);

  // Originale Punkteberechnung – bewusst nicht verändert.
  if (team === "A") {
    state.pa += addedPoints;
    if (state.pa >= Number(settings.pw)) {
      state.ga++;
      state.pa = 0;
      if (settings.r0) state.pb = 0;
    }
  } else {
    state.pb += addedPoints;
    if (state.pb >= Number(settings.pw)) {
      state.gb++;
      state.pb = 0;
      if (settings.r0) state.pa = 0;
    }
  }

  // Originale Siegprüfung – bewusst nicht verändert.
  if (!settings.endless) {
    if ((state.ga + state.gb) === 3 || state.ga >= 3 || state.gb >= 3) state.win = true;
  } else {
    state.win = false;
  }

  if (state.win) state.endedAt = timestamp;
  state.updatedAt = timestamp;
  const next = appendHistory(state);
  const teamNameA = String(settings.na || "Team A").trim().slice(0, 24) || "Team A";
  const teamNameB = String(settings.nb || "Team B").trim().slice(0, 24) || "Team B";
  return addEvent(next, {
    id: eventId,
    gameId: state.gameId,
    type: "stock",
    team,
    teamName: team === "A" ? teamNameA : teamNameB,
    teamNameA,
    teamNameB,
    teamColor: team === "A" ? settings.ca : settings.cb,
    count,
    pointsAdded: addedPoints,
    player: actor?.name || "Unbekannt",
    at: timestamp,
    score: snapshotOf(next)
  });
}

export function moveHistory(rawState, direction, actor, eventId, timestamp = Date.now(), context = {}) {
  if (direction !== -1 && direction !== 1) throw new Error("Ungültige Korrektur.");
  const state = normalizeState(rawState);
  const newIndex = (state.hIdx || 0) + direction;
  const past = state.history[newIndex];
  if (!past) return null;

  const before = snapshotOf(state);
  state.ga = past.ga;
  state.pa = past.pa;
  state.gb = past.gb;
  state.pb = past.pb;
  state.win = past.win;
  state.hIdx = newIndex;
  state.endedAt = state.win ? (state.endedAt || timestamp) : null;
  state.updatedAt = timestamp;
  return addEvent(state, {
    id: eventId,
    gameId: state.gameId,
    type: direction < 0 ? "undo" : "redo",
    teamNameA: String(context.na || "Team A").trim().slice(0, 24) || "Team A",
    teamNameB: String(context.nb || "Team B").trim().slice(0, 24) || "Team B",
    player: actor?.name || "Unbekannt",
    at: timestamp,
    before,
    score: snapshotOf(state)
  });
}

export function resetState(rawState, actor, eventId, newGameId, timestamp = Date.now(), context = {}) {
  const previous = normalizeState(rawState);
  const next = {
    ga: 0,
    pa: 0,
    gb: 0,
    pb: 0,
    win: false,
    history: [],
    hIdx: -1,
    events: previous.events,
    gameId: newGameId,
    startedAt: timestamp,
    updatedAt: timestamp,
    endedAt: null
  };
  const withHistory = appendHistory(next);
  return addEvent(withHistory, {
    id: eventId,
    gameId: newGameId,
    type: "new-game",
    teamNameA: String(context.na || "Team A").trim().slice(0, 24) || "Team A",
    teamNameB: String(context.nb || "Team B").trim().slice(0, 24) || "Team B",
    player: actor?.name || "Unbekannt",
    at: timestamp,
    previousGameId: previous.gameId,
    score: snapshotOf(withHistory)
  });
}

export function getWinner(state) {
  if (!state?.win) return null;
  if (state.ga > state.gb) return "A";
  if (state.gb > state.ga) return "B";
  return null;
}

export function getWinningAmount(state, settings) {
  const isTriple = (state.ga === 3 || state.gb === 3) && (state.ga === 0 || state.gb === 0);
  return Number(isTriple ? settings.pe3 : settings.pe);
}

