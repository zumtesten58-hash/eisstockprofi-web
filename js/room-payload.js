import { DEFAULT_SETTINGS, createInitialState, normalizeState } from "./scoring.js";

function cleanText(value, fallback, maxLength) {
  const cleaned = String(value ?? "").replace(/[<>\x00-\x1F]/g, "").trim().slice(0, maxLength);
  return cleaned || fallback;
}

function numberInRange(value, fallback, min, max, integer = false) {
  const number = Number(value);
  if (!Number.isFinite(number) || number < min || number > max || (integer && !Number.isInteger(number))) {
    return fallback;
  }
  return number;
}

export function normalizeRoomSettings(value) {
  const source = value && typeof value === "object" ? value : {};
  const defaults = DEFAULT_SETTINGS;
  return {
    na: cleanText(source.na, defaults.na, 24),
    nb: cleanText(source.nb, defaults.nb, 24),
    ca: /^#[0-9a-f]{6}$/i.test(String(source.ca || "")) ? source.ca : defaults.ca,
    cb: /^#[0-9a-f]{6}$/i.test(String(source.cb || "")) ? source.cb : defaults.cb,
    p1: numberInRange(source.p1, defaults.p1, 1, 1000, true),
    pn: numberInRange(source.pn, defaults.pn, 1, 1000, true),
    pw: numberInRange(source.pw, defaults.pw, 1, 1000, true),
    pe: numberInRange(source.pe, defaults.pe, 0, 9999),
    pe3: numberInRange(source.pe3, defaults.pe3, 0, 9999),
    r0: typeof source.r0 === "boolean" ? source.r0 : defaults.r0,
    endless: typeof source.endless === "boolean" ? source.endless : defaults.endless
  };
}

export function buildRoomPayload({
  uid,
  name,
  settings,
  seriesName = "",
  initialState = createInitialState(),
  createdAt = Date.now(),
  seriesId = crypto.randomUUID()
}) {
  const cleanName = cleanText(name, "", 24);
  if (!String(uid || "").trim()) {
    throw new Error("Für einen Online-Raum ist eine Firebase-UID erforderlich.");
  }
  if (!cleanName) {
    throw new Error("Ein Anzeigename ist erforderlich. Bitte gib einen Namen oder Spitznamen ein.");
  }

  const timestamp = Number.isFinite(Number(createdAt)) ? Number(createdAt) : Date.now();
  return {
    meta: {
      schemaVersion: 2,
      ownerUid: uid,
      creatorUid: uid,
      extendedMode: false,
      paused: false,
      tvCodeVisible: false,
      seriesId: String(seriesId || crypto.randomUUID()).slice(0, 128),
      seriesName: String(seriesName || "").replace(/[<>\x00-\x1F]/g, "").trim().slice(0, 40),
      createdAt: timestamp
    },
    settings: normalizeRoomSettings(settings),
    state: normalizeState(initialState),
    members: {
      [uid]: { name: cleanName, role: "owner", team: "", joinedAt: timestamp }
    },
    presence: {},
    archive: {}
  };
}
