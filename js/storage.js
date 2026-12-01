import { DEFAULT_SETTINGS, createInitialState, normalizeState } from "./scoring.js";

const KEYS = Object.freeze({
  settings: "eisstock.settings.v2",
  appearance: "eisstock.appearance.v1",
  profile: "eisstock.profile.v2",
  session: "eisstock.session.v2",
  localState: "eisstock.local-state.v2",
  roomCache: "eisstock.room-cache.v1",
  localArchive: "eisstock.local-archive.v1"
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

function migrateLegacy() {
  const currentSettings = readJson(KEYS.settings, null);
  if (!currentSettings) {
    const oldSettings = readJson("es_v3_cfg", null);
    if (oldSettings && typeof oldSettings === "object") {
      writeJson(KEYS.settings, { version: 2, value: { ...DEFAULT_SETTINGS, ...oldSettings } });
    }
  }

  const currentProfile = readJson(KEYS.profile, null);
  if (!currentProfile) {
    const oldName = localStorage.getItem("es_name") || "";
    writeJson(KEYS.profile, { version: 2, value: { name: oldName } });
  }

  const currentSession = readJson(KEYS.session, null);
  if (!currentSession) {
    const oldRoom = localStorage.getItem("es_room") || "";
    writeJson(KEYS.session, { version: 2, value: { roomCode: oldRoom } });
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

function createAnonymousDisplayName() {
  const suffix = Math.floor(100000 + Math.random() * 900000);
  return `Spieler-${suffix}`;
}

export function loadProfile() {
  const stored = readJson(KEYS.profile, null);
  const value = stored?.value && typeof stored.value === "object" ? stored.value : {};
  // Version 3 is a privacy migration: old stored real-name display names are
  // replaced once with a neutral nickname. New nicknames remain user-editable.
  if (stored?.version === 3 && typeof value.name === "string" && value.name.trim()) {
    return { name: value.name.trim().slice(0, 24) };
  }
  const profile = { name: createAnonymousDisplayName() };
  writeJson(KEYS.profile, { version: 3, value: profile });
  return profile;
}

export function saveProfile(profile) {
  const name = typeof profile?.name === "string" ? profile.name.trim().slice(0, 24) : "";
  return writeJson(KEYS.profile, { version: 3, value: { name: name || createAnonymousDisplayName() } });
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
  return Array.isArray(value) ? value.slice(-100) : [];
}

export function saveLocalArchive(archive) {
  return writeJson(KEYS.localArchive, { version: 1, value: archive.slice(-100) });
}

export function addLocalArchive(entry) {
  const entries = loadLocalArchive();
  if (entry?.gameId && entries.some(item => item.gameId === entry.gameId)) return entries;
  entries.push(entry);
  saveLocalArchive(entries);
  return entries;
}

