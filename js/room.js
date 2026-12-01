import {
  get,
  onValue,
  onDisconnect,
  ref,
  remove,
  runTransaction,
  serverTimestamp,
  set,
  update
} from "https://www.gstatic.com/firebasejs/10.7.1/firebase-database.js";
import { createInitialState, normalizeState } from "./scoring.js";

const ROOM_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const ROOM_CODE_LENGTH = 10;

export function generateRoomCode() {
  const output = [];
  const limit = Math.floor(256 / ROOM_ALPHABET.length) * ROOM_ALPHABET.length;
  while (output.length < ROOM_CODE_LENGTH) {
    const bytes = new Uint8Array(ROOM_CODE_LENGTH * 2);
    crypto.getRandomValues(bytes);
    for (const byte of bytes) {
      if (byte >= limit) continue;
      output.push(ROOM_ALPHABET[byte % ROOM_ALPHABET.length]);
      if (output.length === ROOM_CODE_LENGTH) break;
    }
  }
  return output.join("");
}

export function normalizeRoomCode(value) {
  const raw = String(value || "").trim();
  // Alte V3-Räume verwendeten 8 Zeichen aus Groß-/Kleinbuchstaben, Ziffern und -!_.
  // Solche Codes müssen exakt erhalten bleiben, da Firebase-Pfade case-sensitive sind.
  if (/^[A-Za-z0-9!_-]{8}$/.test(raw) && (/[a-z]/.test(raw) || /[!_-]/.test(raw))) return raw;
  return raw.toUpperCase().replace(/[^A-Z0-9]/g, "");
}

export function createRoomService(db, uid, firebaseApp = db.app) {
  const path = code => `rooms/${code}`;
  const roomRef = code => ref(db, path(code));
  const memberRef = (code, memberUid = uid) => ref(db, `${path(code)}/members/${memberUid}`);
  const presenceRef = (code, memberUid = uid) => ref(db, `${path(code)}/presence/${memberUid}`);
  const stateRef = code => ref(db, `${path(code)}/state`);
  const settingsRef = code => ref(db, `${path(code)}/settings`);

  async function createRoom({ name, settings, seriesName = "", initialState = createInitialState() }) {
    const cleanName = cleanPlayerName(name);
    if (!cleanName) throw new Error("Ein Anzeigename ist erforderlich. Bitte gib einen Namen oder Spitznamen ein.");
    for (let attempt = 0; attempt < 8; attempt++) {
      const code = generateRoomCode();
      const createdAt = Date.now();
      const payload = {
        meta: {
          schemaVersion: 2,
          ownerUid: uid,
          creatorUid: uid,
          extendedMode: false,
          paused: false,
          seriesId: crypto.randomUUID(),
          seriesName: String(seriesName || "").trim().slice(0, 40),
          createdAt
        },
        settings,
        state: normalizeState(initialState),
        members: {
          [uid]: { name: cleanName, role: "owner", team: "", joinedAt: createdAt }
        },
        presence: {},
        archive: {}
      };
      const result = await runTransaction(roomRef(code), current => current === null ? payload : undefined, { applyLocally: false });
      if (result.committed) return code;
    }
    throw new Error("Es konnte kein freier Raumcode erzeugt werden. Bitte erneut versuchen.");
  }

  async function roomExists(code) {
    const snapshot = await get(roomRef(code));
    return snapshot.exists() ? snapshot.val() : null;
  }

  async function joinRoom(code, name, { viewer = false } = {}) {
    const snapshot = await get(roomRef(code));
    if (!snapshot.exists()) throw new Error(`Der Raum ${code} wurde nicht gefunden.`);
    let roomData = snapshot.val();
    let roomMeta = roomData.meta || {};
    // Alträume aus der V3-Version hatten noch keine Firebase-UID und keine Meta-Daten.
    // Der erste Benutzer der neuen Version übernimmt einmalig die technische Spielleitung.
    if (!roomMeta.ownerUid && !viewer) {
      const ownerUidRef = ref(db, `${path(code)}/meta/ownerUid`);
      const ownerTransaction = await runTransaction(ownerUidRef, current => current || uid, { applyLocally: false });
      const claimedOwnerUid = ownerTransaction.snapshot.val();
      if (claimedOwnerUid === uid) {
        const defaults = {
          schemaVersion: 2,
          extendedMode: false,
          paused: false,
          seriesId: crypto.randomUUID(),
          seriesName: "",
          createdAt: roomData.createdAt || Date.now()
        };
        await Promise.all(Object.entries(defaults).map(([key, value]) => {
          const child = ref(db, `${path(code)}/meta/${key}`);
          return runTransaction(child, current => current === null ? value : current, { applyLocally: false });
        }));
      }
      roomMeta = { ...roomMeta, ownerUid: claimedOwnerUid };
      roomData.meta = roomMeta;
    }

    // Preserve the original room creator separately from the current owner.
    // Backfill older rooms while their current owner is present.
    if (!roomMeta.creatorUid && roomMeta.ownerUid === uid) {
      const creatorRef = ref(db, `${path(code)}/meta/creatorUid`);
      try {
        const creatorTransaction = await runTransaction(creatorRef, current => current || uid, { applyLocally: false });
        roomMeta = { ...roomMeta, creatorUid: creatorTransaction.snapshot.val() || uid };
        roomData.meta = roomMeta;
      } catch (error) {
        // Legacy rooms remain usable even before the updated Database Rules
        // have been published; isRoomCreator() then falls back to ownerUid.
        console.warn("Creator-Information für alten Raum konnte noch nicht ergänzt werden:", error);
      }
    }

    const members = roomData.members || {};
    const alreadyMember = Object.prototype.hasOwnProperty.call(members, uid);

    const cleanName = cleanPlayerName(name);
    if (!cleanName) throw new Error("Ein Anzeigename ist erforderlich. Bitte gib einen Namen oder Spitznamen ein.");
    const defaultRole = viewer ? "viewer" : (roomMeta.extendedMode ? "player" : (roomMeta.ownerUid === uid ? "owner" : "member"));
    const memberTransaction = await runTransaction(memberRef(code), current => {
      if (current) {
        return {
          ...current,
          name: cleanName,
          joinedAt: current.joinedAt || Date.now()
        };
      }
      return { name: cleanName, role: defaultRole, team: "", joinedAt: Date.now() };
    }, { applyLocally: false });

    if (!memberTransaction.committed) throw new Error("Der Beitritt konnte nicht gespeichert werden.");
    return roomData;
  }

  function subscribe(code, handlers) {
    const removers = [];
    let roomWasSeen = false;
    removers.push(onValue(roomRef(code), snapshot => {
      if (snapshot.exists()) roomWasSeen = true;
      else if (roomWasSeen) handlers.onRoomMissing?.();
    }, error => handlers.onError?.(error)));
    const listen = (child, callback) => {
      removers.push(onValue(ref(db, `${path(code)}/${child}`), snapshot => callback(snapshot.val(), snapshot), error => {
        handlers.onError?.(error);
      }));
    };
    listen("meta", value => handlers.onMeta?.(value || {}));
    listen("settings", value => handlers.onSettings?.(value || {}));
    listen("state", value => handlers.onState?.(value ? normalizeState(value) : null));
    listen("members", value => handlers.onMembers?.(value || {}));
    listen("presence", value => handlers.onPresence?.(value || {}));
    listen("archive", value => handlers.onArchive?.(value || {}));
    return () => removers.splice(0).forEach(unsubscribe => unsubscribe());
  }

  function watchConnection(callback) {
    return onValue(ref(db, ".info/connected"), snapshot => callback(snapshot.val() === true));
  }

  async function setPresence(code, connected) {
    const target = presenceRef(code);
    if (connected) {
      await onDisconnect(target).set({ connected: false, lastSeen: serverTimestamp() });
      await set(target, { connected: true, lastSeen: serverTimestamp() });
    } else {
      // Mitgliedschaft bleibt bewusst bestehen. Nur der Präsenzstatus ändert sich.
      await set(target, { connected: false, lastSeen: serverTimestamp() });
    }
  }

  async function leaveRoom(code) {
    const targetPresence = presenceRef(code);
    try { await onDisconnect(targetPresence).cancel(); } catch { /* Verbindung kann bereits weg sein. */ }
    try { await remove(targetPresence); } catch { /* Präsenz kann bereits abgelaufen sein. */ }
    await remove(memberRef(code));
  }

  async function removeMember(code, memberUid) {
    await remove(memberRef(code, memberUid));
    await remove(presenceRef(code, memberUid));
  }

  async function updateMember(code, memberUid, values) {
    const patch = {};
    if (typeof values.name === "string") patch.name = cleanPlayerName(values.name);
    if (typeof values.role === "string") patch.role = values.role;
    if (typeof values.team === "string") patch.team = ["A", "B"].includes(values.team) ? values.team : "";
    await update(memberRef(code, memberUid), patch);
  }

  async function transferOwnership(code, currentOwnerUid, newOwnerUid) {
    // Die neue Owner-UID wird zuerst gespeichert. Danach werden die Rollen
    // nacheinander aktualisiert, damit die Regeln den Übergang eindeutig prüfen.
    await set(ref(db, `${path(code)}/meta/ownerUid`), newOwnerUid);
    await update(memberRef(code, currentOwnerUid), { role: "deputy" });
    await update(memberRef(code, newOwnerUid), { role: "owner" });
  }

  async function setMeta(code, key, value) {
    await set(ref(db, `${path(code)}/meta/${key}`), value);
  }

  async function readSettings(code) {
    const snapshot = await get(settingsRef(code));
    return snapshot.exists() ? snapshot.val() : null;
  }

  async function updateSettings(code, settings) {
    const transaction = await runTransaction(settingsRef(code), current => ({ ...(current || {}), ...settings }), { applyLocally: false });
    if (!transaction.committed) throw new Error("Die Einstellungen konnten nicht gespeichert werden.");
  }

  async function transactState(code, updater) {
    let updateError = null;
    const transaction = await runTransaction(stateRef(code), current => {
      if (!current) return;
      try {
        return updater(normalizeState(current));
      } catch (error) {
        updateError = error;
        return;
      }
    }, { applyLocally: false });
    if (!transaction.committed) throw updateError || new Error("Der Spielstand wurde zwischenzeitlich geändert oder die Änderung wurde abgelehnt.");
    return normalizeState(transaction.snapshot.val());
  }

  async function archiveFinishedGame(code, finalState, meta, settings, members) {
    if (!finalState?.win || !finalState.gameId) return;
    const archiveItemRef = ref(db, `${path(code)}/archive/${finalState.gameId}`);
    const winner = finalState.ga > finalState.gb ? "A" : (finalState.gb > finalState.ga ? "B" : "draw");
    const item = {
      gameId: finalState.gameId,
      seriesId: meta?.seriesId || code,
      seriesName: meta?.seriesName || "",
      roomCode: code,
      startedAt: finalState.startedAt || finalState.endedAt || Date.now(),
      finishedAt: finalState.endedAt || finalState.updatedAt || Date.now(),
      score: { ga: finalState.ga, gb: finalState.gb },
      winner,
      teamA: settings?.na || "Team A",
      teamB: settings?.nb || "Team B",
      members: Object.values(members || {}).map(member => member?.name).filter(Boolean)
    };
    await runTransaction(archiveItemRef, current => current === null ? item : undefined, { applyLocally: false });
  }

  async function deleteRoom(code) {
    const snapshot = await get(roomRef(code));
    if (!snapshot.exists()) return;
    const roomData = snapshot.val() || {};
    const creatorUid = roomData.meta?.creatorUid || roomData.meta?.ownerUid;

    // Creator deletion stays a direct Realtime Database operation.
    if (creatorUid === uid) {
      await remove(roomRef(code));
      return;
    }

    // The callable re-checks membership atomically on the trusted server.
    // The browser's participant count is only a UI hint and is never trusted.
    if (!firebaseApp) throw new Error("Die Firebase-App ist nicht verfügbar.");
    const { getFunctions, httpsCallable } = await import(
      "https://www.gstatic.com/firebasejs/10.7.1/firebase-functions.js"
    );
    const functions = getFunctions(firebaseApp, "europe-west1");
    const deleteRoomCallable = httpsCallable(functions, "deleteRoomIfAllowed");
    try {
      await deleteRoomCallable({ roomCode: code });
    } catch (error) {
      if (error?.code === "functions/not-found") {
        throw new Error("Die sichere Löschfunktion für den letzten Teilnehmer ist noch nicht auf Firebase bereitgestellt. Sie muss einmalig mit dem Firebase-CLI deployt werden.");
      }
      throw error;
    }
  }

  return {
    createRoom,
    roomExists,
    joinRoom,
    subscribe,
    watchConnection,
    setPresence,
    leaveRoom,
    removeMember,
    updateMember,
    transferOwnership,
    setMeta,
    updateSettings,
    readSettings,
    transactState,
    archiveFinishedGame,
    deleteRoom
  };
}

export function cleanPlayerName(value) {
  return String(value || "").replace(/[<>\u0000-\u001F]/g, "").trim().slice(0, 24);
}

