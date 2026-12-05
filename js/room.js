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
} from "https://www.gstatic.com/firebasejs/13.4.0/firebase-database.js";
import { DEFAULT_SETTINGS, createInitialState, normalizeState } from "./scoring.js";
import { annotateFirebaseOperation } from "./errors.js";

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

export function createRoomService(db, uid, firebaseApp = db.app, auth = null) {
  const path = code => `rooms/${code}`;
  const roomRef = code => ref(db, path(code));
  const memberRef = (code, memberUid = uid) => ref(db, `${path(code)}/members/${memberUid}`);
  const presenceRef = (code, memberUid = uid) => ref(db, `${path(code)}/presence/${memberUid}`);
  const stateRef = code => ref(db, `${path(code)}/state`);
  const settingsRef = code => ref(db, `${path(code)}/settings`);

  async function runOperation(operation, targetPath, action) {
    try {
      return await action();
    } catch (error) {
      throw annotateFirebaseOperation(error, operation, targetPath);
    }
  }

  // runTransaction() benötigt einen initial geladenen lokalen Snapshot. Ein einmaliges
  // get() reicht dafür nicht zuverlässig: Der Realtime-Listener muss während der
  // Transaktion aktiv bleiben. Der App-Listener bleibt ohnehin aktiv; dieser
  // zusätzliche Listener schließt Start-/Reconnect-Rennen sicher ab.
  async function waitForStateCache(code, timeoutMs = 10000) {
    return new Promise((resolve, reject) => {
      let unsubscribe = () => {};
      let settled = false;
      const finishError = error => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        unsubscribe();
        reject(error);
      };
      const timer = setTimeout(() => {
        const error = new Error("Der Online-Spielstand wurde nicht rechtzeitig vom Server geladen. Es wurde nichts gebucht.");
        error.code = "STATE_LOAD_TIMEOUT";
        finishError(error);
      }, timeoutMs);

      unsubscribe = onValue(stateRef(code), snapshot => {
        if (settled || !snapshot.exists()) return;
        settled = true;
        clearTimeout(timer);
        resolve(() => unsubscribe());
      }, finishError);
    });
  }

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
          tvCodeVisible: false,
          tvQrFullscreenVisible: false,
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
      const result = await runOperation("Online-Raum erstellen", path(code), () =>
        runTransaction(roomRef(code), current => current === null ? payload : undefined, { applyLocally: false })
      );
      if (result.committed) return code;
    }
    throw new Error("Es konnte kein freier Raumcode erzeugt werden. Bitte erneut versuchen.");
  }

  async function readRoomSummary(code) {
    // Nur Meta, Mitglieder und den möglichen Legacy-Zeitstempel laden.
    // Der große Spielverlauf und das Archiv werden beim normalen Beitritt
    // nicht zusätzlich heruntergeladen.
    const [metaSnapshot, membersSnapshot, legacyCreatedAtSnapshot] = await Promise.all([
      runOperation("Raum-Metadaten lesen", `${path(code)}/meta`, () => get(ref(db, `${path(code)}/meta`))),
      runOperation("Teilnehmerliste lesen", `${path(code)}/members`, () => get(ref(db, `${path(code)}/members`))),
      runOperation("Legacy-Zeitstempel lesen", `${path(code)}/createdAt`, () => get(ref(db, `${path(code)}/createdAt`)))
    ]);

    let legacyRoom = null;
    if (!metaSnapshot.exists() || !membersSnapshot.exists()) {
      // Alte V3-Räume können noch einen Root-Zeitstempel besitzen, aber keine
      // aktuellen Meta-/Mitgliederdaten. Nur für diese Legacy-Fälle wird das
      // vollständige alte Schema gelesen.
      const legacySnapshot = await runOperation("Legacy-Raum lesen", path(code), () => get(roomRef(code)));
      if (!legacySnapshot.exists()) return null;
      legacyRoom = legacySnapshot.val() || {};
    }

    const meta = metaSnapshot.val() || legacyRoom?.meta || {};
    return {
      meta,
      members: membersSnapshot.val() || legacyRoom?.members || {},
      createdAt: meta.createdAt || (legacyCreatedAtSnapshot.exists() ? legacyCreatedAtSnapshot.val() : null) || legacyRoom?.createdAt || null
    };
  }

  async function roomExists(code) {
    return readRoomSummary(code);
  }

  async function joinRoom(code, name, { viewer = false } = {}) {
    let roomData = await readRoomSummary(code);
    if (!roomData) throw new Error(`Der Raum ${code} wurde nicht gefunden.`);
    let roomMeta = roomData.meta || {};
    // Alträume aus der V3-Version hatten noch keine Firebase-UID und keine Meta-Daten.
    // Der erste Benutzer der neuen Version übernimmt einmalig die technische Spielleitung.
    if (!roomMeta.ownerUid && !viewer) {
      const ownerUidRef = ref(db, `${path(code)}/meta/ownerUid`);
      const ownerTransaction = await runOperation("Legacy-Spieler als Spielleitung übernehmen", `${path(code)}/meta/ownerUid`, () =>
        runTransaction(ownerUidRef, current => current || uid, { applyLocally: false })
      );
      const claimedOwnerUid = ownerTransaction.snapshot.val();
      if (claimedOwnerUid === uid) {
        const defaults = {
          schemaVersion: 2,
          extendedMode: false,
          paused: false,
          tvCodeVisible: false,
          seriesId: crypto.randomUUID(),
          seriesName: "",
          createdAt: roomData.createdAt || Date.now()
        };
        await Promise.all(Object.entries(defaults).map(([key, value]) => {
          const child = ref(db, `${path(code)}/meta/${key}`);
          return runOperation("Legacy-Raum-Metadaten ergänzen", `${path(code)}/meta/${key}`, () =>
            runTransaction(child, current => current === null ? value : current, { applyLocally: false })
          );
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
        const creatorTransaction = await runOperation("Ursprünglichen Raumersteller speichern", `${path(code)}/meta/creatorUid`, () =>
          runTransaction(creatorRef, current => current || uid, { applyLocally: false })
        );
        roomMeta = { ...roomMeta, creatorUid: creatorTransaction.snapshot.val() || uid };
        roomData.meta = roomMeta;
      } catch (error) {
        // Legacy rooms remain usable even before the updated Database Rules
        // have been published; isRoomCreator() then falls back to ownerUid.
        console.warn("Creator-Information für alten Raum konnte noch nicht ergänzt werden:", error);
      }
    }

    const cleanName = cleanPlayerName(name);
    if (!cleanName) throw new Error("Ein Anzeigename ist erforderlich. Bitte gib einen Namen oder Spitznamen ein.");

    const ownMemberRef = memberRef(code);
    const ownMemberSnapshot = await runOperation("Eigene Mitgliedschaft prüfen", `${path(code)}/members/{eigene UID}`, () => get(ownMemberRef));
    if (ownMemberSnapshot.exists()) {
      // Bei einer Rückkehr nur den Anzeigenamen aktualisieren. Ein vollständiger
      // Schreibvorgang des ganzen Mitgliedsdatensatzes kann durch alte oder
      // zusätzliche Felder in älteren Räumen unnötig an Firebase-Regeln scheitern.
      await runOperation("Eigenen Anzeigenamen aktualisieren", `${path(code)}/members/${uid}/name`, () =>
        set(ref(db, `${path(code)}/members/${uid}/name`), cleanName)
      );
      return roomData;
    }

    const defaultRole = viewer ? "viewer" : (roomMeta.extendedMode ? "player" : (roomMeta.ownerUid === uid ? "owner" : "member"));
    const memberTransaction = await runOperation("Raum-Mitgliedschaft anlegen", `${path(code)}/members/${uid}`, () =>
      runTransaction(ownMemberRef, current => {
        if (current) return current;
        return { name: cleanName, role: defaultRole, team: "", joinedAt: Date.now() };
      }, { applyLocally: false })
    );

    if (!memberTransaction.committed) {
      throw annotateFirebaseOperation(
        new Error("Firebase hat die Mitgliedschafts-Transaktion nicht übernommen."),
        "Raum-Mitgliedschaft anlegen",
        `${path(code)}/members/{eigene UID}`
      );
    }
    // Falls ein zweiter Tab denselben Benutzer exakt gleichzeitig hinzugefügt
    // hat, wird danach ausschließlich der Name aktualisiert.
    if (memberTransaction.snapshot.child("name").val() !== cleanName) {
      await runOperation("Eigenen Anzeigenamen nach gleichzeitigem Beitritt aktualisieren", `${path(code)}/members/${uid}/name`, () =>
        set(ref(db, `${path(code)}/members/${uid}/name`), cleanName)
      );
    }
    return roomData;
  }

  function subscribe(code, handlers) {
    const removers = [];
    let roomWasSeen = false;
    let missingReported = false;
    const reportMissing = () => {
      if (!roomWasSeen || missingReported) return;
      missingReported = true;
      handlers.onRoomMissing?.();
    };
    const listen = (child, callback) => {
      removers.push(onValue(ref(db, `${path(code)}/${child}`), snapshot => callback(snapshot.val(), snapshot), error => {
        handlers.onError?.(annotateFirebaseOperation(error, `Live-Daten lesen (${child})`, `${path(code)}/${child}`));
      }));
    };
    listen("meta", (value, snapshot) => {
      if (snapshot.exists()) roomWasSeen = true;
      else reportMissing();
      handlers.onMeta?.(value || {});
    });
    listen("settings", value => handlers.onSettings?.(value || {}));
    // Der State existiert bei jedem gültigen Raum. Sein Wegfall signalisiert
    // die Raumlöschung, ohne den kompletten Raum zusätzlich herunterzuladen.
    listen("state", (value, snapshot) => {
      if (snapshot.exists()) roomWasSeen = true;
      else reportMissing();
      handlers.onState?.(value ? normalizeState(value) : null);
    });
    listen("members", value => handlers.onMembers?.(value || {}));
    listen("presence", value => handlers.onPresence?.(value || {}));
    return () => removers.splice(0).forEach(unsubscribe => unsubscribe());
  }

  function subscribeArchive(code, callback, onError) {
    return onValue(ref(db, `${path(code)}/archive`), snapshot => {
      callback(snapshot.val() || {});
    }, error => {
      onError?.(annotateFirebaseOperation(error, "Live-Daten lesen (archive)", `${path(code)}/archive`));
    });
  }

  function watchConnection(callback) {
    return onValue(ref(db, ".info/connected"), snapshot => callback(snapshot.val() === true));
  }

  async function setPresence(code, connected) {
    const target = presenceRef(code);
    if (connected) {
      await runOperation("Automatische Präsenz bei Verbindungsabbruch registrieren", `${path(code)}/presence/{eigene UID}`, () =>
        onDisconnect(target).set({ connected: false, lastSeen: serverTimestamp() })
      );
      await runOperation("Online-Status speichern", `${path(code)}/presence/{eigene UID}`, () =>
        set(target, { connected: true, lastSeen: serverTimestamp() })
      );
    } else {
      // Mitgliedschaft bleibt bewusst bestehen. Nur der Präsenzstatus ändert sich.
      await runOperation("Offline-Status speichern", `${path(code)}/presence/{eigene UID}`, () =>
        set(target, { connected: false, lastSeen: serverTimestamp() })
      );
    }
  }

  async function leaveRoom(code) {
    const targetPresence = presenceRef(code);
    try { await onDisconnect(targetPresence).cancel(); } catch { /* Verbindung kann bereits weg sein. */ }
    try { await remove(targetPresence); } catch { /* Präsenz kann bereits abgelaufen sein. */ }
    await runOperation("Eigene Mitgliedschaft verlassen", `${path(code)}/members/{eigene UID}`, () => remove(memberRef(code)));
  }

  async function removeMember(code, memberUid) {
    await runOperation("Teilnehmer entfernen", `${path(code)}/members/{UID}`, () => remove(memberRef(code, memberUid)));
    await runOperation("Teilnehmer-Präsenz entfernen", `${path(code)}/presence/{UID}`, () => remove(presenceRef(code, memberUid)));
  }

  async function updateMember(code, memberUid, values) {
    const patch = {};
    if (typeof values.name === "string") patch.name = cleanPlayerName(values.name);
    if (typeof values.team === "string") patch.team = ["A", "B"].includes(values.team) ? values.team : "";

    // Rollenänderungen laufen gezielt über den Rollen-Knoten. Dafür gibt es
    // eine eigene, eng begrenzte Firebase-Schreibregel; Profilfelder bleiben
    // von dieser Berechtigung unberührt.
    if (typeof values.role === "string") {
      await runOperation("Teilnehmerrolle ändern", `${path(code)}/members/{UID}/role`, () =>
        set(ref(db, `${path(code)}/members/${memberUid}/role`), values.role)
      );
    }
    if (Object.keys(patch).length) {
      await runOperation("Teilnehmerprofil aktualisieren", `${path(code)}/members/{UID}`, () =>
        update(memberRef(code, memberUid), patch)
      );
    }
  }

  async function transferOwnership(code, currentOwnerUid, newOwnerUid) {
    if (!currentOwnerUid || !newOwnerUid || currentOwnerUid === newOwnerUid) {
      throw new Error("Die neue Spielleitung ist ungültig.");
    }

    const ownerRef = ref(db, `${path(code)}/meta/ownerUid`);
    const [ownerSnapshot, currentMemberSnapshot, newMemberSnapshot] = await Promise.all([
      runOperation("Aktuelle Spielleitung lesen", `${path(code)}/meta/ownerUid`, () => get(ownerRef)),
      runOperation("Bisherige Spielleitung lesen", `${path(code)}/members/{bisherige UID}`, () => get(memberRef(code, currentOwnerUid))),
      runOperation("Neue Spielleitung lesen", `${path(code)}/members/{neue UID}`, () => get(memberRef(code, newOwnerUid)))
    ]);
    if (ownerSnapshot.val() !== currentOwnerUid || !currentMemberSnapshot.exists() || !newMemberSnapshot.exists()) {
      throw new Error("Die Spielleitung oder der ausgewählte Teilnehmer hat sich zwischenzeitlich geändert.");
    }

    // Alle drei Änderungen werden als ein atomarer Multi-Location-Write gespeichert.
    // So kann weder ein Zwischenzustand mit zwei Spielleitungs-Konten noch eine verwaiste
    // Owner-Rolle entstehen, wenn das Gerät während der Übergabe die Verbindung verliert.
    try {
      await runOperation("Spielleitung atomar übertragen", path(code), () =>
        update(roomRef(code), {
          "meta/ownerUid": newOwnerUid,
          [`members/${newOwnerUid}/role`]: "owner",
          [`members/${currentOwnerUid}/role`]: "player"
        })
      );
    } catch (writeError) {
      // Ein Netzwerkabbruch kann auftreten, nachdem Firebase den atomaren Write
      // bereits übernommen hat. Vor einer Erfolgsmeldung wird der Serverzustand
      // daher noch einmal gelesen. Bei einem nicht erreichbaren Server wird
      // ausdrücklich NICHT zurückgerollt: der Ausgang ist dann unbekannt.
      let latestOwner;
      let latestFormerOwner;
      let latestNewOwner;
      try {
        [latestOwner, latestFormerOwner, latestNewOwner] = await Promise.all([
          runOperation("Übergabestatus prüfen", `${path(code)}/meta/ownerUid`, () => get(ownerRef)),
          runOperation("Rolle der bisherigen Spielleitung prüfen", `${path(code)}/members/{bisherige UID}/role`, () => get(ref(db, `${path(code)}/members/${currentOwnerUid}/role`))),
          runOperation("Rolle der neuen Spielleitung prüfen", `${path(code)}/members/{neue UID}/role`, () => get(ref(db, `${path(code)}/members/${newOwnerUid}/role`)))
        ]);
      } catch (verificationError) {
        const uncertain = new Error(
          "Die Verbindung wurde während der Übertragung der Spielleitung unterbrochen. Firebase konnte den endgültigen Zustand nicht bestätigen. Es wurde absichtlich keine automatische Rücknahme versucht. Bitte die Teilnehmerliste neu laden und prüfen, wer als Spielleitung markiert ist."
        );
        uncertain.code = writeError?.code || verificationError?.code || "TRANSFER_STATUS_UNKNOWN";
        throw annotateFirebaseOperation(uncertain, "Spielleitungs-Übergabe prüfen", path(code));
      }

      if (
        latestOwner.val() === newOwnerUid &&
        latestFormerOwner.val() === "player" &&
        latestNewOwner.val() === "owner"
      ) {
        // Der atomare Write wurde übernommen; nur die Bestätigung ging verloren.
        return;
      }

      if (latestOwner.val() === currentOwnerUid) {
        // Der Server bestätigt eindeutig, dass der Write nicht übernommen wurde.
        throw writeError;
      }

      const inconsistent = new Error(
        "Firebase zeigt nach der Übergabe einen unerwarteten Rollenstand. Bitte die Teilnehmerliste neu laden und die Spielleitung kontrollieren, bevor weitere Verwaltungsänderungen vorgenommen werden."
      );
      inconsistent.code = "TRANSFER_STATE_INCONSISTENT";
      throw annotateFirebaseOperation(inconsistent, "Spielleitungs-Übergabe prüfen", path(code));
    }
  }

  async function setMeta(code, key, value) {
    await runOperation("Raum-Metadaten aktualisieren", `${path(code)}/meta/${key}`, () =>
      set(ref(db, `${path(code)}/meta/${key}`), value)
    );
  }

  async function readSettings(code) {
    const snapshot = await runOperation("Spieleinstellungen lesen", `${path(code)}/settings`, () => get(settingsRef(code)));
    return snapshot.exists() ? snapshot.val() : null;
  }

  async function readState(code) {
    const snapshot = await runOperation("Spielstand vom Server lesen", `${path(code)}/state`, () => get(stateRef(code)));
    return snapshot.exists() ? normalizeState(snapshot.val()) : null;
  }

  async function updateSettings(code, settings) {
    const transaction = await runOperation("Spieleinstellungen speichern", `${path(code)}/settings`, () =>
      runTransaction(settingsRef(code), current => ({ ...(current || {}), ...settings }), { applyLocally: false })
    );
    if (!transaction.committed) {
      throw annotateFirebaseOperation(new Error("Die Spieleinstellungen wurden nicht übernommen."), "Spieleinstellungen speichern", `${path(code)}/settings`);
    }
  }

  async function transactState(code, updater, { eventId = "" } = {}) {
    const releaseCache = await runOperation(
      "Spielstand vor Transaktion laden",
      `${path(code)}/state`,
      () => waitForStateCache(code)
    );
    let updateError = null;
    let updaterReturnedNoChange = false;
    let duplicateAlreadyPresent = false;

    try {
      const transaction = await runOperation("Spielstand speichern", `${path(code)}/state`, () =>
        runTransaction(stateRef(code), current => {
          updateError = null;
          updaterReturnedNoChange = false;
          duplicateAlreadyPresent = false;

          if (!current) {
            updateError = new Error("Der Server-Spielstand ist noch nicht verfügbar. Bitte Verbindung prüfen und erneut versuchen.");
            updateError.code = "STATE_NOT_LOADED";
            return;
          }

          const normalized = normalizeState(current);
          if (eventId && normalized.events.some(event => event?.id === eventId)) {
            duplicateAlreadyPresent = true;
            updaterReturnedNoChange = true;
            return;
          }

          try {
            const next = updater(normalized);
            if (!next) {
              updaterReturnedNoChange = true;
              return;
            }
            return next;
          } catch (error) {
            updateError = error;
            return;
          }
        }, { applyLocally: false })
      );

      const confirmedState = transaction.snapshot.exists()
        ? normalizeState(transaction.snapshot.val())
        : null;

      // Ist die Antwort nach einer bereits gespeicherten Aktion verloren gegangen,
      // liefert die gleiche Aktions-ID den vorhandenen Serverstand zurück, statt
      // den Punkt ein zweites Mal zu buchen.
      if (eventId && confirmedState?.events.some(event => event?.id === eventId)) {
        return confirmedState;
      }
      if (!transaction.committed) {
        if (updateError) {
          throw annotateFirebaseOperation(updateError, "Spielstand berechnen", `${path(code)}/state`);
        }
        if (updaterReturnedNoChange && duplicateAlreadyPresent && confirmedState) return confirmedState;
        if (updaterReturnedNoChange) return null;
        throw annotateFirebaseOperation(
          new Error("Firebase hat die Spielstand-Transaktion nicht übernommen."),
          "Spielstand speichern",
          `${path(code)}/state`
        );
      }
      return confirmedState;
    } finally {
      releaseCache();
    }
  }

  async function diagnose(roomCode = "") {
    const checks = [];
    const add = (name, status, detail, pathLabel = "") => {
      checks.push({ name, status, detail, path: pathLabel });
    };

    const currentUid = auth?.currentUser?.uid || "";
    add(
      "Firebase-Anmeldung",
      currentUid && currentUid === uid ? "ok" : "fail",
      currentUid ? (currentUid === uid ? "Anonyme Anmeldung aktiv; UID stimmt mit dem Raumdienst überein." : "Die aktuelle Firebase-UID passt nicht zur UID des Raumdienstes.") : "Firebase Authentication hat auf diesem Gerät keinen angemeldeten Benutzer.",
      "Firebase Authentication"
    );

    let databaseConnected = false;
    try {
      // .info/connected is a special local RTDB status path and is read through onValue.
      const connectedSnapshot = await new Promise((resolve, reject) => {
        onValue(ref(db, ".info/connected"), resolve, reject, { onlyOnce: true });
      });
      databaseConnected = connectedSnapshot.val() === true;
      add(
        "Realtime-Database-Verbindung",
        databaseConnected ? "ok" : "fail",
        databaseConnected ? "Die Datenbank meldet eine aktive Verbindung." : "Firebase meldet aktuell keine aktive Datenbankverbindung.",
        ".info/connected"
      );
    } catch (error) {
      add("Realtime-Database-Verbindung", "fail", error.message || "Verbindungsstatus konnte nicht gelesen werden.", ".info/connected");
    }

    if (roomCode) {
      let roomMeta = null;
      let member = null;
      let remoteState = null;
      try {
        const snapshot = await runOperation("Diagnose: Raum-Metadaten lesen", `${path(roomCode)}/meta`, () => get(ref(db, `${path(roomCode)}/meta`)));
        roomMeta = snapshot.exists() ? snapshot.val() : null;
        add("Raumzugriff", roomMeta ? "ok" : "fail", roomMeta ? "Die Raum-Metadaten sind lesbar." : "Der Raum oder seine Metadaten wurden nicht gefunden.", `${path(roomCode)}/meta`);
      } catch (error) {
        add("Raumzugriff", "fail", error.message || "Raum-Metadaten konnten nicht gelesen werden.", `${path(roomCode)}/meta`);
      }

      try {
        const snapshot = await runOperation("Diagnose: eigene Mitgliedschaft lesen", `${path(roomCode)}/members/{eigene UID}`, () => get(memberRef(roomCode)));
        member = snapshot.exists() ? snapshot.val() : null;
        add(
          "Eigene Mitgliedschaft",
          member ? "ok" : "fail",
          member ? `Mitgliedschaft gefunden; Rolle: ${String(member.role || "unbekannt")}.` : "Für die angemeldete UID ist in diesem Raum keine Mitgliedschaft vorhanden.",
          `${path(roomCode)}/members/{eigene UID}`
        );
      } catch (error) {
        add("Eigene Mitgliedschaft", "fail", error.message || "Die eigene Mitgliedschaft konnte nicht gelesen werden.", `${path(roomCode)}/members/{eigene UID}`);
      }

      try {
        const snapshot = await runOperation("Diagnose: Spielstand lesen", `${path(roomCode)}/state`, () => get(stateRef(roomCode)));
        remoteState = snapshot.exists() ? normalizeState(snapshot.val()) : null;
        add("Spielstand lesen", remoteState ? "ok" : "fail", remoteState ? `Spielstand ist lesbar (Spiel-ID ${remoteState.gameId}, zuletzt aktualisiert ${remoteState.updatedAt}).` : "Der Spielstand-Knoten fehlt.", `${path(roomCode)}/state`);
      } catch (error) {
        add("Spielstand lesen", "fail", error.message || "Der Spielstand konnte nicht gelesen werden.", `${path(roomCode)}/state`);
      }

      if (!member || !roomMeta || !remoteState) {
        add("Spielstand schreiben", "skip", "Der Schreibtest wurde übersprungen, weil Raum, Mitgliedschaft oder Spielstand nicht vollständig lesbar sind.", `${path(roomCode)}/state`);
      } else if (member.role === "viewer" || roomMeta.paused === true) {
        add(
          "Spielstand schreiben",
          "skip",
          member.role === "viewer" ? "Zuschauer dürfen den Spielstand laut Regelwerk nicht verändern." : "Der Raum ist pausiert; Schreibzugriffe sind laut Regelwerk gesperrt.",
          `${path(roomCode)}/state`
        );
      } else {
        let releaseCache = null;
        let probeKey = "";
        let probeValue = "";
        let probeCommitted = false;
        let cleanupError = null;
        try {
          releaseCache = await waitForStateCache(roomCode);
          probeKey = crypto.randomUUID().replace(/-/g, "");
          probeValue = crypto.randomUUID();
          const transaction = await runOperation("Diagnose: Spielstand-Transaktion testen", `${path(roomCode)}/state`, () =>
            runTransaction(stateRef(roomCode), current => {
              if (!current) return;
              const normalized = normalizeState(current);
              return {
                ...normalized,
                diagnosticProbe: {
                  ...(current.diagnosticProbe || {}),
                  [uid]: {
                    ...((current.diagnosticProbe || {})[uid] || {}),
                    [probeKey]: probeValue
                  }
                }
              };
            }, { applyLocally: false })
          );
          probeCommitted = transaction.committed;
          if (!probeCommitted || transaction.snapshot.child("diagnosticProbe").child(uid).child(probeKey).val() !== probeValue) {
            add("Spielstand schreiben", "fail", "Firebase hat eine harmlose Test-Transaktion am echten Spielstand-Knoten nicht bestätigt. Es wurde kein Punktestand verändert.", `${path(roomCode)}/state`);
          } else {
            add("Spielstand schreiben", "ok", "Eine Test-Transaktion am echten Spielstand-Knoten wurde akzeptiert.", `${path(roomCode)}/state`);
          }
        } catch (error) {
          add("Spielstand schreiben", "fail", error.message || "Die Test-Transaktion am Spielstand wurde abgelehnt.", `${path(roomCode)}/state`);
          // Ein Verbindungsfehler kann die Erfolgsantwort verlieren, obwohl der
          // Marker bereits auf dem Server liegt. Vor dem Aufräumen exakt prüfen.
          if (probeKey && probeValue) {
            try {
              const markerSnapshot = await get(ref(db, `${path(roomCode)}/state/diagnosticProbe/${uid}/${probeKey}`));
              probeCommitted = markerSnapshot.val() === probeValue;
            } catch (verificationError) {
              cleanupError = verificationError;
            }
          }
        } finally {
          if (probeCommitted && probeKey) {
            try {
              await runOperation("Diagnose-Testmarker entfernen", `${path(roomCode)}/state/diagnosticProbe/{UID}/{Diagnosemarker}`, () =>
                remove(ref(db, `${path(roomCode)}/state/diagnosticProbe/${uid}/${probeKey}`))
              );
            } catch (error) {
              cleanupError = error;
            }
          }
          if (releaseCache) releaseCache();
        }
        if (cleanupError) {
          add("Diagnose aufräumen", "warn", `Der temporäre Testmarker konnte nicht automatisch entfernt werden: ${probeKey}. Bitte den Marker nach Wiederherstellung der Schreibrechte entfernen.`, `${path(roomCode)}/state/diagnosticProbe/{UID}/{Diagnosemarker}`);
        } else if (probeCommitted) {
          add("Diagnose aufräumen", "ok", "Der temporäre Testmarker wurde wieder entfernt.", `${path(roomCode)}/state/diagnosticProbe/{UID}/{Diagnosemarker}`);
        }
      }
    } else {
      add("Raumzugriff", "skip", "Kein Raum geöffnet; es wird stattdessen der echte Raum-Erstellungsvorgang getestet.", "rooms/{neuer Raumcode}");
      add("Eigene Mitgliedschaft", "skip", "Ohne geöffneten Raum gibt es keine zu prüfende Mitgliedschaft.", "rooms/{Raumcode}/members/{eigene UID}");
      add("Spielstand lesen", "skip", "Ohne geöffneten Raum gibt es keinen Spielstand zum Lesen.", "rooms/{Raumcode}/state");
      add("Spielstand schreiben", "skip", "Der Test des Spielstand-Schreibrechts ist erst innerhalb eines geöffneten Raums möglich.", "rooms/{Raumcode}/state");
    }

    // Testet den gleichen vollständigen Root-Transaktionsaufbau wie createRoom(),
    // legt aber ausschließlich einen zufälligen Kurzzeit-Raum an und löscht ihn
    // direkt danach wieder. Der Raumcode wird bei fehlgeschlagener Bereinigung
    // in der Diagnose genannt, damit nichts unbemerkt zurückbleibt.
    let temporaryRoomCode = "";
    let temporaryRoomCreated = false;
    let roomCleanupError = null;
    try {
      for (let attempt = 0; attempt < 3 && !temporaryRoomCreated; attempt++) {
        temporaryRoomCode = generateRoomCode();
        const createdAt = Date.now();
        const probePayload = {
          meta: {
            schemaVersion: 2,
            ownerUid: uid,
            creatorUid: uid,
            extendedMode: false,
            paused: false,
            tvCodeVisible: false,
            seriesId: crypto.randomUUID(),
            seriesName: "Verbindungsdiagnose",
            createdAt
          },
          settings: { ...DEFAULT_SETTINGS },
          state: normalizeState(createInitialState(crypto.randomUUID())),
          members: {
            [uid]: { name: "Diagnose", role: "owner", team: "", joinedAt: createdAt }
          },
          presence: {},
          archive: {}
        };
        const result = await runOperation("Diagnose: Raum-Erstellung testen", `rooms/${temporaryRoomCode}`, () =>
          runTransaction(roomRef(temporaryRoomCode), current => current === null ? probePayload : undefined, { applyLocally: false })
        );
        temporaryRoomCreated = result.committed;
      }
      if (!temporaryRoomCreated) {
        add("Online-Raum erstellen", "fail", "Der vollständige Probe-Raum konnte nicht angelegt werden.", "rooms/{neuer Raumcode}");
      } else {
        try {
          await runOperation("Diagnose-Test-Raum löschen", `rooms/${temporaryRoomCode}`, () => remove(roomRef(temporaryRoomCode)));
          add("Online-Raum erstellen", "ok", "Der vollständige Probe-Raum wurde mit Host-Mitgliedschaft angelegt und anschließend gelöscht.", "rooms/{neuer Raumcode}");
        } catch (error) {
          roomCleanupError = error;
          add("Online-Raum erstellen", "warn", `Der Probe-Raum wurde angelegt, konnte aber nicht gelöscht werden. Raumcode: ${temporaryRoomCode}. ${error.message || ""}`, `rooms/${temporaryRoomCode}`);
        }
      }
    } catch (error) {
      add("Online-Raum erstellen", "fail", error.message || "Der echte Raum-Erstellungsvorgang wurde abgelehnt.", "rooms/{neuer Raumcode}");
      if (temporaryRoomCode) {
        try {
          const snapshot = await get(roomRef(temporaryRoomCode));
          if (!snapshot.exists()) {
            add("Diagnose aufräumen", "ok", "Es wurde kein temporärer Raum angelegt.", `rooms/${temporaryRoomCode}`);
          } else if (
            snapshot.child("meta/ownerUid").val() === uid &&
            snapshot.child("meta/seriesName").val() === "Verbindungsdiagnose" &&
            snapshot.child(`members/${uid}/name`).val() === "Diagnose"
          ) {
            await remove(roomRef(temporaryRoomCode));
            add("Diagnose aufräumen", "ok", "Ein möglicherweise trotz Verbindungsfehler angelegter Diagnoseraum wurde sicher entfernt.", `rooms/${temporaryRoomCode}`);
          } else {
            add("Diagnose aufräumen", "warn", `Der temporäre Code ${temporaryRoomCode} enthält keinen eindeutig zuordenbaren Diagnose-Raum und wurde deshalb nicht gelöscht.`, `rooms/${temporaryRoomCode}`);
          }
        } catch (cleanupError) {
          roomCleanupError = cleanupError;
          add("Diagnose aufräumen", "warn", `Ob ein Diagnoseraum angelegt wurde, konnte nach dem Verbindungsfehler nicht geprüft werden. Prüfe bei Bedarf den Raumcode ${temporaryRoomCode}. ${cleanupError.message || ""}`, `rooms/${temporaryRoomCode}`);
        }
      }
    }

    return checks;
  }

  async function clearArchive(code) {
    await runOperation("Spielarchiv löschen", `${path(code)}/archive`, () =>
      remove(ref(db, `${path(code)}/archive`))
    );
  }

  async function pruneArchive(code, maxEntries = 20) {
    const archiveRef = ref(db, `${path(code)}/archive`);
    const limit = Math.max(1, Math.min(100, Math.floor(Number(maxEntries) || 20)));
    await runOperation("Spielarchiv automatisch begrenzen", `${path(code)}/archive`, () =>
      runTransaction(archiveRef, current => {
        if (!current || typeof current !== "object") return;
        const entries = Object.entries(current)
          .filter(([, item]) => item && typeof item === "object")
          .sort((a, b) =>
            (Number(b[1].finishedAt) || 0) - (Number(a[1].finishedAt) || 0) ||
            (Number(b[1].startedAt) || 0) - (Number(a[1].startedAt) || 0) ||
            String(b[0]).localeCompare(String(a[0]))
          );
        if (entries.length <= limit) return;
        return Object.fromEntries(entries.slice(0, limit));
      }, { applyLocally: false })
    );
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
      teamB: settings?.nb || "Team B"
      // Teilnehmernamen werden nicht zusätzlich im Archiv dupliziert.
    };
    await runOperation("Abgeschlossenes Spiel archivieren", `${path(code)}/archive/{Spiel-ID}`, () =>
      runTransaction(archiveItemRef, current => current === null ? item : undefined, { applyLocally: false })
    );
  }

  async function deleteRoom(code) {
    // Für die Löschberechtigung reicht der Metadaten-Knoten; das Archiv muss
    // dafür nicht vollständig vom Server übertragen werden.
    const metaSnapshot = await runOperation(
      "Raum-Metadaten vor dem Löschen lesen",
      `${path(code)}/meta`,
      () => get(ref(db, `${path(code)}/meta`))
    );
    // Die Metadaten reichen zur Identifikation des Erstellers. Ein zusätzlicher
    // Spielstand-Lesezugriff ist für das Löschen nicht erforderlich.
    if (!metaSnapshot.exists()) return;
    const roomMeta = metaSnapshot.val() || {};
    const creatorUid = roomMeta.creatorUid || roomMeta.ownerUid;

    // Creator deletion stays a direct Realtime Database operation.
    if (creatorUid === uid) {
      await runOperation("Online-Raum löschen", path(code), () => remove(roomRef(code)));
      return;
    }

    // The callable re-checks membership atomically on the trusted server.
    // The browser's participant count is only a UI hint and is never trusted.
    if (!firebaseApp) throw new Error("Die Firebase-App ist nicht verfügbar.");
    const { getFunctions, httpsCallable } = await import(
      "https://www.gstatic.com/firebasejs/13.4.0/firebase-functions.js"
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
    subscribeArchive,
    watchConnection,
    setPresence,
    leaveRoom,
    removeMember,
    updateMember,
    transferOwnership,
    setMeta,
    updateSettings,
    readSettings,
    readState,
    transactState,
    diagnose,
    archiveFinishedGame,
    pruneArchive,
    clearArchive,
    deleteRoom
  };
}

export function cleanPlayerName(value) {
  return String(value || "").replace(/[<>\u0000-\u001F]/g, "").trim().slice(0, 24);
}

