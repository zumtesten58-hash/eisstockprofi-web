import { DEFAULT_SETTINGS, createInitialState, normalizeState } from "./scoring.js";

const KEYS = Object.freeze({
  settings: "eisstock.settings.v2",
  appearance: "eisstock.appearance.v1",
  profile: "eisstock.profile.v2",
  session: "eisstock.session.v2",
  localState: "eisstock.local-state.v2",
  roomCache: "eisstock.room-cache.v1",
  localArchive: "eisstock.local-archive.v1",
  pendingAction: "eisstock.pending-action.v1",
  tvQrMode: "eisstock.tv-qr-mode.v1"
});

function readJson(key, fallback) {
  try {
    const value = localStorage.getItem(key);
    return value ? JSON.parse(value) : fallback;
  } catch {
    return fallback;
  }
}

function writeJson(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch (error) {
    console.warn(`Lokales Speichern für ${key} nicht möglich:`, error);
    return false;
  }
}

function readLegacyValue(key) {
  try {
    return localStorage.getItem(key) || "";
  } catch {
    return "";
  }
}

function removeLegacyValue(key) {
  try {
    localStorage.removeItem(key);
  } catch {
    // Private-Browsing-/Speicherrestriktionen dürfen den App-Start nicht blockieren.
  }
}

function migrateLegacy() {
  const currentSettings = readJson(KEYS.settings, null);
  if (currentSettings) {
    removeLegacyValue("es_v3_cfg");
  } else {
    const oldSettings = readJson("es_v3_cfg", null);
    if (oldSettings && typeof oldSettings === "object") {
      if (writeJson(KEYS.settings, { version: 2, value: { ...DEFAULT_SETTINGS, ...oldSettings } })) {
        removeLegacyValue("es_v3_cfg");
      }
    } else {
      removeLegacyValue("es_v3_cfg");
    }
  }

  const currentProfile = readJson(KEYS.profile, null);
  if (!currentProfile) {
    // Alte Anzeigenamen werden aus Datenschutzgründen nicht übernommen.
    // Die App fragt bei der nächsten Online-Teilnahme erneut nach einem Namen.
    if (writeJson(KEYS.profile, { version: 5, value: { name: "" } })) {
      removeLegacyValue("es_name");
    }
  }

  const currentSession = readJson(KEYS.session, null);
  if (!currentSession) {
    const oldRoom = readLegacyValue("es_room");
    if (writeJson(KEYS.session, { version: 2, value: { roomCode: oldRoom } })) {
      removeLegacyValue("es_room");
    }
  } else {
    removeLegacyValue("es_room");
  }
}

migrateLegacy();

export function loadSettings() {
  const stored = readJson(KEYS.settings, null);
  const candidate = stored?.value && typeof stored.value === "object" ? stored.value : {};
  return { ...DEFAULT_SETTINGS, ...candidate };
}

export function saveSettings(settings) {
  return writeJson(KEYS.settings, { version: 2, value: settings });
}

export function loadAppearance() {
  const stored = readJson(KEYS.appearance, null);
  const backgroundColor = typeof stored?.backgroundColor === "string" && /^#[0-9a-f]{6}$/i.test(stored.backgroundColor)
    ? stored.backgroundColor
    : (stored?.theme === "light" ? "#f2f5f9" : "#0b1118");
  const theme = stored?.theme === "light" ? "light" : "dark";
  return { theme, backgroundColor };
}

export function saveAppearance(appearance) {
  const theme = appearance?.theme === "light" ? "light" : "dark";
  const backgroundColor = typeof appearance?.backgroundColor === "string" && /^#[0-9a-f]{6}$/i.test(appearance.backgroundColor)
    ? appearance.backgroundColor
    : (theme === "light" ? "#f2f5f9" : "#0b1118");
  return writeJson(KEYS.appearance, { theme, backgroundColor });
}

export function normalizeTvQrMode(value) {
  return ["manual", "always", "never"].includes(value) ? value : "manual";
}

export function loadTvQrMode() {
  const stored = readJson(KEYS.tvQrMode, null);
  return normalizeTvQrMode(stored?.version === 1 ? stored.value : null);
}

export function saveTvQrMode(value) {
  return writeJson(KEYS.tvQrMode, { version: 1, value: normalizeTvQrMode(value) });
}

// Read-only viewer windows must process their invitation URL even when the
// normal game tab has already saved the same room code in local storage.
export function shouldRestoreSavedInviteRoom({ readOnlySession = false, initialJoinCode = "", savedRoomCode = "" } = {}) {
  const inviteCode = String(initialJoinCode || "").trim();
  const savedCode = String(savedRoomCode || "").trim();
  return !readOnlySession && Boolean(inviteCode && savedCode && inviteCode === savedCode);
}

export function loadProfile() {
  const stored = readJson(KEYS.profile, null);
  const value = stored?.value && typeof stored.value === "object" ? stored.value : {};
  const rawName = typeof value.name === "string" ? value.name.trim().slice(0, 24) : "";
  // Früher automatisch erzeugte Spielernummern sind kein bewusst gewählter Name.
  // Sie werden einmalig entfernt, damit der nächste Beitritt nach einem Namen fragt.
  // Version 5 is a deliberate privacy reset: no old default or previously
  // entered full name is carried into a room. The user chooses a fresh label.
  if (stored?.version === 5) {
    removeLegacyValue("es_name");
    return { name: rawName };
  }
  const profile = { name: "" };
  if (writeJson(KEYS.profile, { version: 5, value: profile })) {
    removeLegacyValue("es_name");
  }
  return profile;
}

export function saveProfile(profile) {
  const name = typeof profile?.name === "string" ? profile.name.trim().slice(0, 24) : "";
  return writeJson(KEYS.profile, { version: 5, value: { name } });
}

export function loadSession() {
  const stored = readJson(KEYS.session, null);
  const value = stored?.value && typeof stored.value === "object" ? stored.value : {};
  return { roomCode: typeof value.roomCode === "string" ? value.roomCode : "" };
}

export function saveSession(session) {
  return writeJson(KEYS.session, { version: 2, value: session });
}

export function clearSession() {
  return saveSession({ roomCode: "" });
}

export function loadLocalState() {
  const stored = readJson(KEYS.localState, null);
  if (!stored?.value) return createInitialState();
  return normalizeState(stored.value);
}

export function saveLocalState(state) {
  return writeJson(KEYS.localState, { version: 2, value: state });
}

export function loadRoomCache(code) {
  const stored = readJson(KEYS.roomCache, {});
  return stored?.[code] && typeof stored[code] === "object" ? stored[code] : null;
}

export function saveRoomCache(code, value) {
  if (!code) return false;
  const stored = readJson(KEYS.roomCache, {});
  const next = stored && typeof stored === "object" ? stored : {};
  next[code] = value;
  const keys = Object.keys(next);
  for (const oldKey of keys.slice(0, Math.max(0, keys.length - 5))) delete next[oldKey];
  return writeJson(KEYS.roomCache, next);
}

export function loadLocalArchive() {
  const stored = readJson(KEYS.localArchive, null);
  const value = Array.isArray(stored) ? stored : stored?.value;
  return Array.isArray(value) ? value.slice(-20) : [];
}

export function saveLocalArchive(archive) {
  return writeJson(KEYS.localArchive, { version: 1, value: archive.slice(-20) });
}

export function loadPendingAction() {
  const stored = readJson(KEYS.pendingAction, null);
  const action = stored?.value;
  if (stored?.version !== 1 || !action || action.version !== 1) return null;
  if (
    typeof action.roomCode !== "string" ||
    typeof action.uid !== "string" ||
    typeof action.eventId !== "string" ||
    typeof action.baseFingerprint !== "string" ||
    !["stock", "history", "new-game"].includes(action.kind)
  ) return null;
  return action;
}

export function savePendingAction(action) {
  if (!action || typeof action !== "object") return false;
  return writeJson(KEYS.pendingAction, { version: 1, value: action });
}

export function clearPendingAction() {
  try {
    localStorage.removeItem(KEYS.pendingAction);
    return true;
  } catch (error) {
    console.warn("Offene Spielaktion konnte lokal nicht entfernt werden:", error);
    return false;
  }
}

export function addLocalArchive(entry) {
  const entries = loadLocalArchive();
  if (entry?.gameId && entries.some(item => item.gameId === entry.gameId)) return entries;
  entries.push(entry);
  saveLocalArchive(entries);
  return entries;
}

