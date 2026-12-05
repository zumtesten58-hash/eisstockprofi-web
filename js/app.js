import { connectFirebase } from "./firebase.js";
import { createRoomService, normalizeRoomCode, cleanPlayerName } from "./room.js";
import { getFirebaseErrorDetails } from "./errors.js";
import { applyPendingAction, classifyPendingAction, createPendingAction } from "./recovery.js";
import {
  DEFAULT_SETTINGS,
  applyStock,
  createInitialState,
  getWinningAmount,
  getWinner,
  moveHistory,
  normalizeState,
  resetState
} from "./scoring.js";
import {
  addLocalArchive,
  clearSession,
  loadLocalArchive,
  loadPendingAction,
  loadAppearance,
  loadLocalState,
  loadProfile,
  loadRoomCache,
  loadSession,
  loadSettings,
  saveLocalState,
  saveLocalArchive,
  savePendingAction,
  clearPendingAction,
  saveAppearance,
  saveProfile,
  saveRoomCache,
  saveSession,
  saveSettings
} from "./storage.js";

const $ = id => document.getElementById(id);
const MAX_ARCHIVE_ITEMS = 20;
const MAX_MEASURED_GAME_DURATION_MS = 8 * 60 * 60 * 1000;
const query = new URLSearchParams(location.search);
const tvMode = query.get("tv") === "1";
const initialJoinCode = normalizeRoomCode(query.get("join") || "");
const initialJoinViewer = query.get("viewer") === "1";

let settings = loadSettings();
let appearance = loadAppearance();
let onlineError = "";
let onlineStatus = "starting";
let onlineInitializationPromise = null;
let profile = loadProfile();
let session = loadSession();
// Ein noch in der URL stehender Einladungs-Code darf beim Neuladen nicht erneut
// die Namenseingabe erzwingen, wenn genau dieser Raum bereits lokal gespeichert ist.
const restoreSavedInviteRoom = Boolean(
  initialJoinCode &&
  session.roomCode &&
  normalizeRoomCode(session.roomCode) === initialJoinCode
);
let roomCode = "";
let state = loadLocalState();
let stateLoaded = false;
let pendingAction = loadPendingAction();
let pendingRecoveryStatus = pendingAction ? (pendingAction.recoveryStatus || "unknown") : "";
let pendingActionInFlight = false;
let pendingJoinViewer = initialJoinViewer;
let diagnosticsRunning = false;
let onlineDiagnostics = null;
let localArchive = loadLocalArchive();
let remoteArchive = {};
let meta = {};
let members = {};
let presence = {};
let service = null;
let uid = "";
let connected = false;
let membershipEnsuredCode = "";
let roomUnsubscribe = null;
let connectionUnsubscribe = null;
let scannerStream = null;
let scannerFrame = 0;
let scannerDetector = null;
let scannerCanvas = document.createElement("canvas");
let scannerContext = scannerCanvas.getContext("2d", { willReadFrequently: true });
let scannerRunning = false;
let wakeLock = null;
let toastTimeout = 0;
let activeDialog = null;
let actionDialogResolver = null;
let lastRejectedQr = "";
let ownerIdentityMismatchNotified = false;
let lastWinnerDialogGameId = "";
let cachedQrUrl = "";
let tvQrPendingUrl = "";
let qrLibraryPromise = null;
let jsQrLibraryPromise = null;
let pendingJoinCode = "";
let pendingJoinSwitchConfirmed = false;
let joinConfirmationRequired = false;
let joinInProgress = false;
let sharedWriteInProgress = false;
let invitationPromptDismissed = false;
const archiveWritesInProgress = new Set();
const archiveFailureNotified = new Set();
let archiveUnsubscribe = null;
let archivePruneInProgress = false;

function hideToast() {
  const toast = $("toast");
  window.clearTimeout(toastTimeout);
  toastTimeout = 0;
  toast.classList.remove("visible", "toast-error");
  toast.replaceChildren();
  toast.setAttribute("role", "status");
  if (toast.parentElement !== document.body) document.body.append(toast);
}

function showToast(message) {
  const toast = $("toast");
  const target = activeDialog?.open ? activeDialog : document.body;
  if (toast.parentElement !== target) target.append(toast);
  window.clearTimeout(toastTimeout);
  toastTimeout = 0;
  toast.classList.remove("toast-error");
  toast.setAttribute("role", "status");
  toast.replaceChildren();
  toast.textContent = String(message ?? "");
  toast.classList.add("visible");
  toastTimeout = window.setTimeout(() => hideToast(), 3200);
}

function showErrorToast(title, message, diagnostics) {
  const dialog = $("error-dialog");
  if (dialog) {
    $("error-dialog-title").textContent = String(title || "Fehler");
    $("error-dialog-message").textContent = String(message || "Der Vorgang konnte nicht abgeschlossen werden.");
    $("error-dialog-details").textContent = String(diagnostics || "");

    const copy = $("copy-error-details");
    copy.onclick = async () => {
      const complete = `${title}\n${message}\n\n${diagnostics}`;
      try {
        await navigator.clipboard.writeText(complete);
        copy.textContent = "Kopiert";
      } catch {
        copy.textContent = "Kopieren nicht verfügbar";
      }
    };
    const closeError = () => {
      if (dialog.open) dialog.close();
    };
    $("close-error-dialog").onclick = closeError;
    $("close-error-dialog-footer").onclick = closeError;

    // Eigenes Dialogfenster statt eines Toasts innerhalb des Einstellungsdialogs:
    // Auf kleinen Displays bleiben Meldung und vollständige Diagnosedaten sichtbar.
    if (!dialog.open) {
      if (typeof dialog.showModal === "function") dialog.showModal();
      else dialog.setAttribute("open", "");
    }
    return;
  }

  // Kompatibler Fallback, falls ein älterer HTML-Stand geladen wird.
  const toast = $("toast");
  const target = activeDialog?.open ? activeDialog : document.body;
  if (toast.parentElement !== target) target.append(toast);
  window.clearTimeout(toastTimeout);
  toastTimeout = 0;
  toast.replaceChildren();
  toast.classList.add("visible", "toast-error");
  toast.setAttribute("role", "alert");
  const content = document.createElement("div");
  content.className = "toast-error-content";
  const heading = document.createElement("strong");
  heading.className = "toast-error-title";
  heading.textContent = String(title || "Fehler");
  const explanation = document.createElement("span");
  explanation.className = "toast-error-message";
  explanation.textContent = String(message || "Der Vorgang konnte nicht abgeschlossen werden.");
  const technical = document.createElement("pre");
  technical.className = "toast-error-details";
  technical.textContent = String(diagnostics || "");
  content.append(heading, explanation, technical);
  const actions = document.createElement("div");
  actions.className = "toast-error-actions";
  const copy = document.createElement("button");
  copy.type = "button";
  copy.className = "toast-error-copy";
  copy.textContent = "Details kopieren";
  copy.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(`${title}\n${message}\n\n${diagnostics}`);
      copy.textContent = "Kopiert";
    } catch {
      copy.textContent = "Kopieren nicht verfügbar";
    }
  });
  const close = document.createElement("button");
  close.type = "button";
  close.className = "toast-error-close";
  close.textContent = "×";
  close.title = "Fehlermeldung schließen";
  close.setAttribute("aria-label", "Fehlermeldung schließen");
  close.addEventListener("click", hideToast);
  actions.append(copy, close);
  toast.append(content, actions);
}
function showDialog(id) {
  const dialog = $(id);
  if (!dialog) return;
  if (typeof dialog.showModal === "function") {
    if (!dialog.open) dialog.showModal();
  } else {
    dialog.setAttribute("open", "");
  }
  activeDialog = dialog;
  const toast = $("toast");
  if (toast.classList.contains("visible") && toast.parentElement !== dialog) dialog.append(toast);
}

function closeDialog(id) {
  const dialog = $(id);
  if (!dialog) return;
  if (typeof dialog.close === "function" && dialog.open) dialog.close();
  else dialog.removeAttribute("open");
  const openDialogs = [...document.querySelectorAll("dialog[open]")];
  activeDialog = openDialogs.at(-1) || null;
  const toast = $("toast");
  if (toast.classList.contains("visible")) (activeDialog || document.body).append(toast);
}

function askActionDialog({ title, message, confirmLabel = "Bestätigen", danger = false, options = [], choiceLabel = "Teilnehmer auswählen" }) {
  return new Promise(resolve => {
    if (actionDialogResolver) settleActionDialog(false);
    $("action-dialog-title").textContent = title;
    $("action-dialog-message").textContent = message;
    $("action-dialog-confirm").textContent = confirmLabel;
    $("action-dialog-confirm").classList.toggle("button-danger", danger);
    $("action-dialog-confirm").classList.toggle("button-primary", !danger);
    const field = $("action-choice-field");
    const select = $("action-choice");
    select.replaceChildren();
    for (const optionData of options) {
      const option = document.createElement("option");
      option.value = optionData.value;
      option.textContent = optionData.label;
      select.append(option);
    }
    field.hidden = !options.length;
    $("action-choice-label").textContent = choiceLabel;
    actionDialogResolver = resolve;
    showDialog("action-dialog");
  });
}

function settleActionDialog(accepted) {
  const resolver = actionDialogResolver;
  if (!resolver) return;
  const hasChoice = !$("action-choice-field").hidden;
  const result = accepted ? (hasChoice ? $("action-choice").value || null : true) : null;
  actionDialogResolver = null;
  closeDialog("action-dialog");
  resolver(result);
}

function showSettings(tab = "general") {
  if (tvMode && !isRoomOwner()) return;
  fillSettingsForm();
  setSettingsTab(tab);
  showDialog("settings-dialog");
}

function setSettingsTab(tab) {
  document.querySelectorAll("[data-tab]").forEach(button => {
    const active = button.dataset.tab === tab;
    button.classList.toggle("active", active);
    button.setAttribute("aria-selected", String(active));
  });
  document.querySelectorAll("[data-section]").forEach(section => {
    section.hidden = section.dataset.section !== tab;
  });
}

function fillSettingsForm() {
  $("setting-name-a").value = settings.na;
  $("setting-name-b").value = settings.nb;
  $("setting-color-a").value = settings.ca;
  $("setting-color-b").value = settings.cb;
  $("setting-background-color").value = appearance.backgroundColor;
  $("setting-theme").value = appearance.theme;
  $("shared-settings").hidden = Boolean(roomCode && !isRoomOwner());
  $("setting-p1").value = settings.p1;
  $("setting-pn").value = settings.pn;
  $("setting-pw").value = settings.pw;
  $("setting-pe").value = settings.pe;
  $("setting-pe3").value = settings.pe3;
  $("setting-reset-zero").checked = settings.r0;
  $("setting-endless").checked = settings.endless;
  $("profile-name").value = tvMode ? "TV-Anzeige" : profile.name;
  const canEditRoomSettings = !roomCode || isRoomOwner();
  $("settings-hint").textContent = roomCode
    ? (canEditRoomSettings
        ? "Online: Teamnamen, Farben und Wertung gelten für alle. Dein persönliches Design bleibt nur auf diesem Gerät."
        : "Du kannst deinen Anzeigenamen und dein persönliches Design ändern. Teamfarben und Spielregeln verwaltet die Spielleitung.")
    : "Lokal: Einstellungen und persönliches Design werden auf diesem Gerät gespeichert.";
  $("series-name").value = meta.seriesName || "";
}

function validateSettingsForm() {
  const next = {
    na: cleanPlayerName($("setting-name-a").value) || "Team A",
    nb: cleanPlayerName($("setting-name-b").value) || "Team B",
    ca: $("setting-color-a").value,
    cb: $("setting-color-b").value,
    p1: Number($("setting-p1").value),
    pn: Number($("setting-pn").value),
    pw: Number($("setting-pw").value),
    pe: Number($("setting-pe").value),
    pe3: Number($("setting-pe3").value),
    r0: $("setting-reset-zero").checked,
    endless: $("setting-endless").checked
  };
  if (![next.p1, next.pn, next.pw].every(value => Number.isInteger(value) && value >= 1 && value <= 1000)) {
    throw new Error("Punktewerte müssen ganze Zahlen zwischen 1 und 1000 sein.");
  }
  if (![next.pe, next.pe3].every(value => Number.isFinite(value) && value >= 0 && value <= 9999)) {
    throw new Error("Die Beträge müssen zwischen 0 und 9999 Euro liegen.");
  }
  if (![next.ca, next.cb].every(value => /^#[0-9a-f]{6}$/i.test(value))) {
    throw new Error("Bitte gültige Teamfarben auswählen.");
  }
  if (next.na.length > 24 || next.nb.length > 24) throw new Error("Teamnamen dürfen maximal 24 Zeichen haben.");
  return next;
}

function currentMember() {
  return uid ? members[uid] || null : null;
}

function currentRole() {
  return currentMember()?.role || (roomCode || tvMode ? "viewer" : "owner");
}

function isRoomOwner() {
  return Boolean(roomCode && uid && meta.ownerUid === uid);
}

function isRoomCreator() {
  const creatorUid = meta.creatorUid || meta.ownerUid;
  return Boolean(roomCode && uid && creatorUid === uid);
}

function isOnlyRemainingMember() {
  const current = currentMember();
  return Boolean(
    roomCode &&
    uid &&
    current &&
    current.role !== "viewer" &&
    Object.keys(members).length === 1 &&
    Object.prototype.hasOwnProperty.call(members, uid)
  );
}

function canManageRoom() {
  return Boolean(roomCode && isRoomOwner());
}

function canScore() {
  if ((tvMode && !roomCode) || (state.win && !settings.endless)) return false;
  if (!roomCode) return true;
  if (!connected || !stateLoaded || meta.paused) return false;
  if (!meta.extendedMode) return currentRole() !== "viewer";
  return ["owner", "deputy", "referee", "scorer", "player", "member"].includes(currentRole());
}

function canScoreTeam(_team) {
  // In der Eisstockrunde dürfen alle berechtigten Teilnehmer für beide Teams schreiben.
  // Die Teamzuordnung dient nur zur Anzeige und ist keine Schreibberechtigung.
  return canScore();
}

function canCorrect() {
  if (meta.paused || (tvMode && !roomCode)) return false;
  if (!roomCode) return true;
  if (!connected || !stateLoaded) return false;
  if (!meta.extendedMode) return currentRole() !== "viewer";
  return ["owner", "deputy", "referee", "player", "member"].includes(currentRole());
}

function canReset() {
  if (meta.paused || (tvMode && !roomCode)) return false;
  if (!roomCode) return true;
  if (!connected || !stateLoaded) return false;
  if (!meta.extendedMode) return currentRole() !== "viewer";
  return ["owner", "deputy", "referee", "player", "member"].includes(currentRole());
}

function roleLabel(role) {
  return ({
    owner: "Spielleitung",
    deputy: "Spieler",
    referee: "Spieler",
    scorer: "Lightspieler",
    player: "Spieler",
    member: "Spieler",
    viewer: "Zuschauer"
  })[role] || "Teilnehmer";
}

function render() {
  $("team-name-a").textContent = settings.na;
  $("team-name-b").textContent = settings.nb;
  $("controls-title-a").textContent = settings.na;
  $("controls-title-b").textContent = settings.nb;
  $("game-score-a").textContent = state.ga;
  $("game-score-b").textContent = state.gb;
  $("round-points-a").textContent = state.pa;
  $("round-points-b").textContent = state.pb;

  document.documentElement.style.setProperty("--team-a", settings.ca);
  document.documentElement.style.setProperty("--team-b", settings.cb);
  applyAppearance();
  $("print-meta").replaceChildren();
  const printLogo = document.createElement("img");
  printLogo.src = "./icon.png";
  printLogo.alt = "";
  const printDetails = document.createElement("div");
  const printTitle = document.createElement("strong");
  printTitle.textContent = "Eisstock · Spielstand";
  const printSubtitle = document.createElement("span");
  printSubtitle.textContent = `${roomCode ? `Online-Raum ${roomCode}` : "Lokales Spiel"} · ${new Date().toLocaleString("de-AT")}`;
  printDetails.append(printTitle, printSubtitle);
  $("print-meta").append(printLogo, printDetails);
  $("team-card-a").style.setProperty("--team-color", settings.ca);
  $("team-card-b").style.setProperty("--team-color", settings.cb);
  $("team-card-a").style.borderColor = settings.ca;
  $("team-card-b").style.borderColor = settings.cb;

  const tvInviteVisible = Boolean(roomCode && meta.tvCodeVisible === true);
  const roomLabel = roomCode
    ? (tvMode && !tvInviteVisible ? "ONLINE · LIVE-SPIELSTAND" : `ONLINE · ${roomCode}`)
    : "LOKALER SPIELSTAND";
  $("room-info").textContent = state.win && !settings.endless ? `${roomLabel} · BEENDET` : roomLabel;
  $("connection-strip").hidden = !roomCode;
  $("connection-strip").classList.toggle("connected", Boolean(roomCode && connected));
  $("connection-strip").classList.toggle("warning", Boolean(roomCode && !connected));
  $("connection-dot").style.background = roomCode ? (connected ? "#43d39e" : "#f2bf59") : "#8797a6";
  $("connection-label").textContent = roomCode
    ? (connected ? "Online synchronisiert" : "Verbindung unterbrochen – Raum bleibt erhalten")
    : (onlineError ? "Firebase nicht verfügbar" : (service && connected ? "Firebase verbunden · Online-Raum bereit" : (service ? "Firebase wird verbunden …" : "Lokaler Spielstand")));
  $("connection-extra").textContent = roomCode ? `${Object.keys(members).length} Teilnehmer` : "";

  const scoreAllowed = canScore();
  document.querySelectorAll(".stock-button").forEach(button => {
    button.disabled = !canScoreTeam(button.dataset.team);
  });
  $("undo-button").disabled = !canCorrect() || state.hIdx <= 0;
  $("redo-button").disabled = !canCorrect() || state.hIdx >= state.history.length - 1;
  $("new-game-button").disabled = !canReset();
  $("score-controls").hidden = tvMode && !(scoreAllowed || currentRole() === "player");
  $("history-controls").hidden = tvMode && !canCorrect();
  $("event-panel").hidden = tvMode;
  $("app-footer").hidden = tvMode;
  $("top-actions").hidden = tvMode && !isRoomOwner();
  $("tv-actions").hidden = !tvMode;
  $("tv-footer").hidden = !tvMode;
  const tvWinner = getWinner(state);
  $("tv-room-label").textContent = state.win && !settings.endless
    ? `SPIEL BEENDET · ${tvWinner === "A" ? settings.na : settings.nb} GEWINNT`
    : (roomCode
        ? (tvInviteVisible ? `Eisstock · Raum ${roomCode}` : "Eisstock · Live-Spielstand")
        : "Eisstock · Lokale Anzeige");
  $("tv-last-update").textContent = state.win && !settings.endless
    ? `Endstand ${state.ga} : ${state.gb}`
    : (state.updatedAt ? `Aktualisiert ${new Date(state.updatedAt).toLocaleTimeString("de-AT", { hour: "2-digit", minute: "2-digit" })}` : "Warte auf Aktualisierung …");
  $("team-card-a").classList.toggle("winner-team", Boolean(state.win && tvWinner === "A"));
  $("team-card-b").classList.toggle("winner-team", Boolean(state.win && tvWinner === "B"));
  $("tv-qr-button").hidden = !(tvMode && tvInviteVisible);
  $("tv-qr-button").disabled = !(tvMode && tvInviteVisible);
  updateTvInvitePanel();
  const isFullscreen = Boolean(document.fullscreenElement || document.webkitFullscreenElement);
  $("fullscreen-button").textContent = isFullscreen ? "Vollbild beenden" : "Vollbild";
  $("tv-theme-button").textContent = appearance.theme === "light" ? "Dunkelmodus" : "Hellmodus";
  $("tv-theme-button").title = appearance.theme === "light" ? "Zum dunklen Design wechseln" : "Zum hellen Design wechseln";
  $("tv-theme-button").setAttribute("aria-label", $("tv-theme-button").title);
  $("tv-fullscreen-controls").hidden = !(tvMode && isFullscreen);

  renderEventHistory();
  renderOnlinePanel();
  renderPendingAction();
  renderOnlineDiagnostics();
  renderAdvancedPanel();
  renderArchive();

  if (state.win && !settings.endless) {
    archiveFinishedGame();
    if (!tvMode && lastWinnerDialogGameId !== state.gameId) {
      lastWinnerDialogGameId = state.gameId;
      showWinnerDialog();
    }
  }
}

function renderEventHistory() {
  const list = $("event-list");
  const events = Array.isArray(state.events)
    ? state.events
        .map((event, index) => ({ event: event || {}, index }))
        .sort((a, b) => ((Number(b.event.at) || 0) - (Number(a.event.at) || 0)) || (b.index - a.index))
        .slice(0, 20)
    : [];
  list.replaceChildren();
  if (events.length === 0) {
    const empty = document.createElement("li");
    empty.className = "form-hint";
    empty.textContent = "Noch keine Eintragungen vorhanden.";
    list.append(empty);
    return;
  }
  for (const entry of events) {
    const event = entry.event;
    const item = document.createElement("li");
    item.className = "event-item";
    const mark = document.createElement("span");
    mark.className = "event-mark";
    if (/^#[0-9a-f]{6}$/i.test(String(event.teamColor || ""))) {
      mark.style.background = event.teamColor;
    }
    const label = document.createElement("span");
    label.textContent = describeEvent(event);
    const time = document.createElement("time");
    time.dateTime = Number.isFinite(event.at) ? new Date(event.at).toISOString() : "";
    time.textContent = Number.isFinite(event.at)
      ? new Date(event.at).toLocaleString("de-AT", {
          day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit"
        })
      : "";
    item.append(mark, label, time);
    list.append(item);
  }
}

function describeEvent(event) {
  // Teamnamen werden pro Ereignis gespeichert. Bei alten Ereignissen ohne
  // Namens-Snapshot bleiben wir neutral, statt heutige Namen rückwirkend zuzuweisen.
  const teamName = event.teamName || (event.team === "A"
    ? (event.teamNameA || "Team A")
    : (event.teamNameB || "Team B"));
  if (event.type === "stock") return `${event.count} ${event.count === 1 ? "Stock" : "Stöcke"} für ${teamName}`;
  if (event.type === "undo") return "Eintrag korrigiert";
  if (event.type === "redo") return "Korrektur wiederhergestellt";
  if (event.type === "new-game") {
    return `Neues Spiel gestartet · ${event.teamNameA || "Team A"} gegen ${event.teamNameB || "Team B"}`;
  }
  return "Spielaktion";
}

function renderOnlinePanel() {
  const active = Boolean(roomCode);
  $("online-create-join").hidden = active;
  $("online-room-controls").hidden = !active;
  $("room-code-value").textContent = roomCode || "----------";
  $("member-count").textContent = `${Object.keys(members).length} Teilnehmer`;

  if (active && connected) {
    $("online-status-title").textContent = `Verbunden mit Raum ${roomCode}`;
    $("online-status-text").textContent = "Spielstand und Änderungen werden live synchronisiert.";
  } else if (active && onlineStatus === "error") {
    $("online-status-title").textContent = "Online-Verbindung fehlgeschlagen";
    $("online-status-text").textContent = onlineError || "Die Verbindung konnte nicht gestartet werden.";
  } else if (active) {
    $("online-status-title").textContent = `Raum ${roomCode} wird wiederverbunden`;
    $("online-status-text").textContent = "Der zuletzt geöffnete Raum bleibt lokal sichtbar. Die App versucht, die Datenbankverbindung wiederherzustellen.";
  } else if (onlineStatus === "starting" || onlineStatus === "connecting") {
    $("online-status-title").textContent = "Online-Funktionen werden gestartet …";
    $("online-status-text").textContent = "Firebase-Anmeldung und Datenbankverbindung werden vorbereitet.";
  } else if (onlineStatus === "error") {
    $("online-status-title").textContent = "Online-Verbindung fehlgeschlagen";
    $("online-status-text").textContent = onlineError || "Firebase konnte nicht gestartet werden.";
  } else if (connected) {
    $("online-status-title").textContent = "Online bereit";
    $("online-status-text").textContent = "Firebase ist verbunden. Du kannst einen Raum erstellen oder einem Raum beitreten.";
  } else {
    $("online-status-title").textContent = "Warte auf Datenbankverbindung …";
    $("online-status-text").textContent = "Die Anmeldung ist vorbereitet. Sobald die Datenbank erreichbar ist, kannst du Räume erstellen und ihnen beitreten.";
  }

  $("online-retry-button").hidden = onlineStatus !== "error";
  $("online-diagnostics-button").disabled = !service || diagnosticsRunning;
  $("create-room-button").disabled = !(service && connected);
  $("advanced-entry").hidden = !active || meta.extendedMode || !isRoomOwner();
  $("advanced-mode-state").textContent = meta.extendedMode ? "Erweiterter Modus ist aktiv" : "Erweiterter Modus ist ausgeschaltet";
  $("room-admin-actions").hidden = !active;
  const canShowTvCodeSetting = active && isRoomOwner();
  $("tv-code-visibility-setting").hidden = !canShowTvCodeSetting;
  $("tv-code-visible-checkbox").checked = meta.tvCodeVisible === true;
  $("tv-code-visible-checkbox").disabled = !connected || !canShowTvCodeSetting;
  $("tv-qr-fullscreen-checkbox").checked = meta.tvQrFullscreenVisible === true;
  $("tv-qr-fullscreen-checkbox").disabled = !connected || !canShowTvCodeSetting || meta.tvCodeVisible !== true;
  $("room-title-edit").hidden = !active || !canManageRoom();
  if (document.activeElement !== $("room-title-input")) $("room-title-input").value = meta.seriesName || "";
  $("save-room-title-button").disabled = !connected || !service || !canManageRoom();
  const canDeleteRoom = isRoomCreator() || isOnlyRemainingMember();
  $("delete-room-button").hidden = !canDeleteRoom;
  $("room-delete-hint").hidden = canDeleteRoom;
  $("room-delete-hint").textContent = isOnlyRemainingMember() && !isRoomCreator()
    ? "Du bist das letzte verbliebene Mitglied. Die Serverfunktion prüft die Löschberechtigung endgültig."
    : "Nur der ursprüngliche Ersteller oder das letzte verbliebene, nicht schreibgeschützte Mitglied kann löschen.";
  $("leave-room-button").hidden = false;
  $("leave-room-button").textContent = isRoomOwner() ? "Spielleitung übertragen & verlassen" : "Raum verlassen";
  $("tv-mode-button").disabled = !connected;
  $("clear-archive-button").hidden = Boolean(roomCode && !isRoomOwner());
  $("clear-archive-button").disabled = Boolean(roomCode && (!connected || !service));
  renderMemberList();
}

function formatPresence(memberUid) {
  const value = presence[memberUid];
  if (value?.connected) return { text: "online", className: "online" };
  const time = Number(value?.lastSeen);
  if (Number.isFinite(time) && Date.now() - time < 120000) return { text: "kurz getrennt", className: "grace" };
  if (Number.isFinite(time)) return { text: "offline", className: "" };
  return { text: "Status unbekannt", className: "" };
}

function getMemberDisplayName(memberUid, member) {
  if (memberUid === uid) return cleanPlayerName(profile.name) || "Name fehlt";
  // A previously cached owner UID can identify the old profile after the
  // browser's anonymous Firebase identity has changed. Never display that
  // stale account's old personal name again on this device.
  const cachedOwnerUid = roomCode ? loadRoomCache(roomCode)?.meta?.ownerUid : "";
  if (memberUid && memberUid === meta.ownerUid && memberUid !== uid && cachedOwnerUid === memberUid) {
    return "Frühere Anmeldung";
  }
  const storedName = cleanPlayerName(member?.name);
  return !storedName || /^Spieler-\d{6}$/i.test(storedName) ? "Name fehlt" : storedName;
}

function renderMemberList() {
  const list = $("member-list");
  list.replaceChildren();
  const entries = Object.entries(members);
  for (const [memberUid, member] of entries) {
    const item = document.createElement("li");
    item.className = "member-row";
    const name = document.createElement("span");
    name.className = "member-name";
    const displayName = getMemberDisplayName(memberUid, member);
    name.textContent = displayName;
    const role = document.createElement("span");
    role.className = "role-chip";
    role.textContent = roleLabel(member.role);
    const status = document.createElement("span");
    const presenceState = formatPresence(memberUid);
    status.className = `member-presence ${presenceState.className}`;
    status.textContent = presenceState.text;
    item.append(name, role, status);
    if (memberUid === meta.ownerUid) {
      const crown = document.createElement("span");
      crown.textContent = "★";
      crown.className = "member-owner-mark";
      crown.title = "Spielleitung";
      crown.style.color = "#f4c76b";
      item.append(crown);
    }
    list.append(item);
  }
}

function renderAdvancedPanel() {
  const active = Boolean(roomCode && meta.extendedMode);
  $("advanced-controls").hidden = !active;
  $("advanced-mode-state").textContent = active ? "Erweiterter Modus ist aktiv" : "Erweiterter Modus ist ausgeschaltet";
  $("pause-game-checkbox").checked = Boolean(meta.paused);
  $("pause-game-checkbox").disabled = !active || !isRoomOwner();
  $("transfer-owner-button").disabled = !isRoomOwner() || Object.keys(members).length < 2;
  renderRoleList();
}

function renderRoleList() {
  const list = $("role-list");
  list.replaceChildren();
  const canEdit = canManageRoom();
  for (const [memberUid, member] of Object.entries(members)) {
    const item = document.createElement("li");
    item.className = "member-row";
    const name = document.createElement("span");
    name.className = "member-name";
    const displayName = getMemberDisplayName(memberUid, member);
    name.textContent = displayName;
    item.append(name);

    if (memberUid === meta.ownerUid) {
      const ownerTag = document.createElement("span");
      ownerTag.className = "role-chip";
      ownerTag.textContent = "Spielleitung";
      item.append(ownerTag);
    } else {
      const roleSelect = document.createElement("select");
      roleSelect.className = "member-role-select";
      roleSelect.setAttribute("aria-label", `Rolle von ${displayName}`);
      roleSelect.dataset.memberUid = memberUid;
      roleSelect.dataset.memberField = "role";
      roleSelect.disabled = !canEdit;
      const roleOptions = [
        ["player", "Spieler"], ["scorer", "Lightspieler (nur Punkte)"], ["viewer", "Zuschauer"]
      ];
      for (const [value, label] of roleOptions) {
        const option = document.createElement("option");
        option.value = value;
        option.textContent = label;
        roleSelect.append(option);
      }
      roleSelect.value = ["player", "scorer", "viewer"].includes(member.role) ? member.role : "player";
      item.append(roleSelect);

      if (canEdit) {
        const removeButton = document.createElement("button");
        removeButton.type = "button";
        removeButton.className = "remove-member";
        removeButton.dataset.removeMember = memberUid;
        removeButton.textContent = "Entfernen";
        item.append(removeButton);
      }
    }
    list.append(item);
  }
}

function combinedArchive() {
  const items = roomCode
    ? Object.values(remoteArchive || {})
    : [...localArchive];
  return items
    .filter(item => item && typeof item === "object")
    .sort((a, b) =>
      ((Number(b.finishedAt) || 0) - (Number(a.finishedAt) || 0)) ||
      ((Number(b.startedAt) || 0) - (Number(a.startedAt) || 0)) ||
      String(b.gameId || "").localeCompare(String(a.gameId || ""))
    );
}

function stopArchiveSubscription() {
  if (archiveUnsubscribe) archiveUnsubscribe();
  archiveUnsubscribe = null;
}

function syncArchiveSubscription() {
  const canReadArchive = Boolean(roomCode && service && currentMember() && currentRole() !== "viewer");
  if (!canReadArchive) {
    stopArchiveSubscription();
    remoteArchive = {};
    renderArchive();
    return;
  }
  if (archiveUnsubscribe) return;

  const subscribedCode = roomCode;
  archiveUnsubscribe = service.subscribeArchive(
    subscribedCode,
    value => {
      if (roomCode !== subscribedCode) return;
      remoteArchive = value || {};
      renderArchive();
      void pruneRemoteArchiveIfNeeded();
    },
    error => reportOnlineError(error, { operation: "Spielarchiv live lesen" })
  );
}

async function pruneRemoteArchiveIfNeeded() {
  if (!roomCode || !service || !connected || !isRoomOwner() || archivePruneInProgress) return;
  const count = Object.values(remoteArchive || {}).filter(item => item && typeof item === "object").length;
  if (count <= MAX_ARCHIVE_ITEMS) return;

  const targetCode = roomCode;
  archivePruneInProgress = true;
  try {
    await service.pruneArchive(targetCode, MAX_ARCHIVE_ITEMS);
  } catch (error) {
    reportOnlineError(error, { operation: "Spielarchiv automatisch aufräumen" });
  } finally {
    archivePruneInProgress = false;
  }
}

function formatDuration(milliseconds) {
  if (!Number.isFinite(milliseconds) || milliseconds < 0) return "–";
  const totalMinutes = Math.round(milliseconds / 60000);
  if (totalMinutes < 60) return `${totalMinutes} Min.`;
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return minutes ? `${hours} Std. ${minutes} Min.` : `${hours} Std.`;
}

function renderArchive() {
  const archiveItems = combinedArchive();
  const visibleArchiveItems = archiveItems.slice(0, MAX_ARCHIVE_ITEMS);
  const archiveRestricted = Boolean(roomCode && currentRole() === "viewer");
  $("archive-block").hidden = archiveRestricted;
  $("stats-row").hidden = archiveRestricted;
  $("archive-count").textContent = `${visibleArchiveItems.length} Spiele${archiveItems.length > MAX_ARCHIVE_ITEMS ? " (letzte 20)" : ""}`;
  $("stat-games").textContent = visibleArchiveItems.length;

  // Lange Leerlaufzeiten zwischen Start und Ende sind keine echte Spieldauer.
  const timedGames = archiveItems.filter(item => {
    const duration = Number(item.finishedAt) - Number(item.startedAt);
    return Number.isFinite(duration) && duration >= 0 && duration <= MAX_MEASURED_GAME_DURATION_MS;
  });
  const averageDuration = timedGames.length
    ? timedGames.reduce((sum, item) => sum + Number(item.finishedAt) - Number(item.startedAt), 0) / timedGames.length
    : null;
  $("stat-average-duration").textContent = averageDuration === null ? "–" : formatDuration(averageDuration);
  $("stat-average-duration").title = "Laufzeiten über 8 Stunden werden wegen möglicher Leerlaufzeiten nicht in den Durchschnitt eingerechnet.";

  const list = $("archive-list");
  list.replaceChildren();
  if (!visibleArchiveItems.length) {
    const empty = document.createElement("p");
    empty.className = "form-hint";
    empty.textContent = "Abgeschlossene Spiele erscheinen hier.";
    list.append(empty);
    return;
  }

  visibleArchiveItems.forEach(item => {
    const row = document.createElement("div");
    row.className = "archive-item";

    const main = document.createElement("div");
    main.className = "archive-item-main";
    const teams = document.createElement("strong");
    // Never use the current settings as a fallback for an old match. Its team
    // names belong to the match snapshot, not to today's teams.
    const teamA = item.teamA || "Team A";
    const teamB = item.teamB || "Team B";
    teams.textContent = `${teamA} ${item.score?.ga ?? 0} : ${item.score?.gb ?? 0} ${teamB}`;

    const outcome = document.createElement("span");
    outcome.className = "archive-item-outcome";
    const winnerName = item.winner === "A" ? teamA : (item.winner === "B" ? teamB : "");
    outcome.textContent = winnerName ? `Sieger: ${winnerName}` : (item.winner === "draw" ? "Unentschieden" : "Ergebnis gespeichert");

    const series = document.createElement("span");
    series.className = "archive-item-series";
    series.textContent = item.seriesName ? `Runde: ${item.seriesName}` : "";
    main.append(teams, outcome);
    if (series.textContent) main.append(series);

    const metaInfo = document.createElement("div");
    metaInfo.className = "archive-item-meta";
    const date = document.createElement("time");
    date.textContent = Number.isFinite(item.finishedAt)
      ? new Date(item.finishedAt).toLocaleString("de-AT", { dateStyle: "short", timeStyle: "short" })
      : "Datum unbekannt";
    const duration = document.createElement("span");
    const elapsed = Number(item.finishedAt) - Number(item.startedAt);
    duration.textContent = Number.isFinite(item.startedAt) && Number.isFinite(item.finishedAt) && elapsed >= 0
      ? (elapsed <= MAX_MEASURED_GAME_DURATION_MS ? formatDuration(elapsed) : "Dauer nicht erfasst")
      : "";
    metaInfo.append(date, duration);
    row.append(main, metaInfo);
    list.append(row);
  });
}

async function archiveFinishedGame() {
  if (!state.win || !state.gameId || tvMode) return;
  if (roomCode && currentRole() === "viewer") return;
  const item = {
    gameId: state.gameId,
    seriesId: meta.seriesId || "local",
    seriesName: meta.seriesName || "",
    roomCode: roomCode || "",
    startedAt: state.startedAt || Date.now(),
    finishedAt: state.endedAt || state.updatedAt || Date.now(),
    score: { ga: state.ga, gb: state.gb },
    winner: getWinner(state) || "draw",
    teamA: settings.na,
    teamB: settings.nb
  };
  if (roomCode && service && connected) {
    const archiveKey = `${roomCode}:${state.gameId}`;
    if (archiveWritesInProgress.has(archiveKey)) return;
    archiveWritesInProgress.add(archiveKey);
    try {
      await service.archiveFinishedGame(roomCode, state, meta, settings, members);
      await pruneRemoteArchiveIfNeeded();
      archiveFailureNotified.delete(archiveKey);
    } catch (error) {
      // render() can run for every live update. Show a failed archive write only
      // once per game while continuing to retry on later renders/reconnects.
      if (!archiveFailureNotified.has(archiveKey)) {
        archiveFailureNotified.add(archiveKey);
        reportOnlineError(error, { operation: "Spiel archivieren" });
      }
    } finally {
      archiveWritesInProgress.delete(archiveKey);
    }
  } else if (!roomCode) {
    localArchive = addLocalArchive(item);
  }
  renderArchive();
}

function showWinnerDialog() {
  const winner = getWinner(state);
  const winnerName = winner === "A" ? settings.na : settings.nb;
  const amount = getWinningAmount(state, settings).toFixed(2);
  const isTriple = (state.ga === 3 || state.gb === 3) && (state.ga === 0 || state.gb === 0);
  $("winner-title").textContent = winner ? `${winnerName} gewinnt!` : "Spiel beendet";
  $("winner-title").style.color = winner === "A" ? settings.ca : settings.cb;
  $("winner-score").textContent = `${state.ga} : ${state.gb}`;
  $("winner-payment").textContent = winner
    ? `${winner === "A" ? settings.nb : settings.na} zahlt ${amount} €${isTriple ? " (3:0)" : ""}`
    : "";
  showDialog("winner-dialog");
}

function applyAppearance() {
  const theme = appearance.theme === "light" ? "light" : "dark";
  const fallbackColor = theme === "light" ? "#f2f5f9" : "#0b1118";
  const color = /^#[0-9a-f]{6}$/i.test(String(appearance.backgroundColor || "")) ? appearance.backgroundColor : fallbackColor;
  document.documentElement.dataset.theme = theme;
  document.documentElement.style.setProperty("--bg", color);
  if ($("setting-theme")) $("setting-theme").value = theme;
  if ($("setting-background-color")) $("setting-background-color").value = color;
}

function toggleTvTheme() {
  const theme = appearance.theme === "light" ? "dark" : "light";
  appearance = { theme, backgroundColor: theme === "light" ? "#f2f5f9" : "#0b1118" };
  saveAppearance(appearance);
  applyAppearance();
  render();
}

function updateFullscreenUi() {
  const isFullscreen = Boolean(document.fullscreenElement || document.webkitFullscreenElement);
  document.body.classList.toggle("tv-fullscreen", Boolean(tvMode && isFullscreen));
  $("tv-fullscreen-controls").hidden = !(tvMode && isFullscreen);
  $("fullscreen-button").textContent = isFullscreen ? "Vollbild beenden" : "Vollbild";
  // Der QR-Code bleibt im Vollbild standardmäßig ausgeblendet; die Spielleitung
  // kann diese Anzeige in den Online-Raumeinstellungen ausdrücklich erlauben.
  document.body.classList.remove("tv-controls-visible");
  updateTvInvitePanel();
}

async function syncProfileNameToRoom() {
  if (!roomCode || !profile.name || !service || !connected) return;
  if (currentMember()) await service.updateMember(roomCode, uid, { name: profile.name });
  if (membershipEnsuredCode !== roomCode) await handleOnlineConnected();
}

function saveCurrentState() {
  if (roomCode) {
    saveRoomCache(roomCode, { state, settings, meta, cachedAt: Date.now() });
  } else {
    saveLocalState(state);
  }
}

function updateConnectionStatus() {
  render();
}

async function handleOnlineConnected() {
  if (!service || !connected || joinInProgress) return;

  // Beim Öffnen eines Einladungslinks wird erst die bewusste Namenseingabe
  // abgeschlossen. Bis dahin darf kein alter gespeicherter Raum automatisch
  // im Hintergrund wieder verbunden werden.
  if (!tvMode && initialJoinCode && !restoreSavedInviteRoom && !membershipEnsuredCode && (!pendingJoinCode || joinConfirmationRequired)) return;

  if (pendingJoinCode && pendingJoinCode !== roomCode && profile.name && !joinConfirmationRequired) {
    const queuedCode = pendingJoinCode;
    const switchConfirmed = pendingJoinSwitchConfirmed;
    const queuedViewer = tvMode || pendingJoinViewer;
    joinInProgress = true;
    try {
      await joinRoomByCode(queuedCode, {
        quiet: true,
        viewer: queuedViewer,
        switchConfirmed
      });
    } finally {
      joinInProgress = false;
    }
    return;
  }

  if (pendingJoinCode === roomCode && !joinConfirmationRequired) {
    pendingJoinCode = "";
    pendingJoinSwitchConfirmed = false;
  }
  if (!roomCode) return;

  const remoteRoom = await service.roomExists(roomCode);
  if (!remoteRoom) {
    handleRoomDeleted();
    return;
  }

  const cachedOwnerUid = loadRoomCache(roomCode)?.meta?.ownerUid;
  const remoteOwnerUid = remoteRoom.meta?.ownerUid;
  const previousOwner = remoteOwnerUid ? remoteRoom.members?.[remoteOwnerUid] : null;
  const currentMemberBeforeJoin = remoteRoom.members?.[uid];

  // Falls iOS/Web-App-Speicher den lokalen Profilnamen verloren hat, den Namen
  // des bereits angemeldeten Firebase-Mitglieds wiederherstellen. Die UID ist
  // dabei der Schlüssel; andere Teilnehmernamen werden niemals übernommen.
  if (!profile.name && currentMemberBeforeJoin?.name) {
    profile = { name: cleanPlayerName(currentMemberBeforeJoin.name) };
    if (profile.name) saveProfile(profile);
  }

  const sameLocalOwnerProfile = previousOwner?.name && currentMemberBeforeJoin?.name === previousOwner.name;
  if (!ownerIdentityMismatchNotified && cachedOwnerUid && cachedOwnerUid === remoteOwnerUid && remoteOwnerUid !== uid && previousOwner?.role === "owner" && (!currentMemberBeforeJoin || sameLocalOwnerProfile)) {
    ownerIdentityMismatchNotified = true;
    showToast("Die Firebase-Anmeldung auf diesem Gerät hat eine andere Benutzer-ID. Der frühere Eintrag der Spielleitung ist noch im Raum. Du kannst als Teilnehmer weiterzählen; für Verwaltungsrechte muss die ursprüngliche Anmeldung wiederhergestellt oder die Spielleitung übertragen werden.");
  }

  if (membershipEnsuredCode !== roomCode) {
    const memberName = tvMode ? "TV-Anzeige" : profile.name;
    if (!memberName) {
      if (!tvMode && !joinConfirmationRequired) askJoinConfirmation(roomCode);
      return;
    }
    await service.joinRoom(roomCode, memberName, { viewer: tvMode });
    membershipEnsuredCode = roomCode;
  }
  await service.setPresence(roomCode, true);
}

async function initializeOnline() {
  if (onlineInitializationPromise) return onlineInitializationPromise;
  if (service) {
    if (connected) {
      try { await handleOnlineConnected(); } catch (error) { reportOnlineError(error); }
    }
    return;
  }

  onlineStatus = "connecting";
  onlineError = "";
  updateConnectionStatus();

  onlineInitializationPromise = (async () => {
    try {
      const connection = await connectFirebase({ viewer: tvMode });
      onlineError = "";
      service = createRoomService(connection.db, connection.uid, connection.app, connection.auth);
      uid = connection.uid;
      onlineStatus = "offline";

      if (connectionUnsubscribe) connectionUnsubscribe();
      connectionUnsubscribe = service.watchConnection(async value => {
        connected = value;
        onlineStatus = value ? "online" : "offline";
        if (value) onlineError = "";
        updateConnectionStatus();
        if (!connected) return;
        try {
          await handleOnlineConnected();
        } catch (error) {
          reportOnlineError(error, { operation: "reconnect" });
        }
      });

      if (initialJoinCode && !restoreSavedInviteRoom && !pendingJoinCode && !invitationPromptDismissed) {
        if (tvMode) {
          pendingJoinCode = initialJoinCode;
          pendingJoinViewer = true;
          pendingJoinSwitchConfirmed = false;
        } else {
          $("join-code-input").value = initialJoinCode;
          askJoinConfirmation(location.href);
        }
      } else if (session.roomCode && (!initialJoinCode || restoreSavedInviteRoom)) {
        const cache = loadRoomCache(session.roomCode);
        if (cache?.state) state = normalizeState(cache.state);
        if (cache?.settings) settings = { ...DEFAULT_SETTINGS, ...cache.settings };
        activateRoom(session.roomCode, { alreadyJoined: false });
      } else if (tvMode) {
        showToast("Für den TV-Modus fehlt ein gültiger Raumcode.");
      }
      updateConnectionStatus();
    } catch (error) {
      console.warn("Online-Funktionen nicht verfügbar:", error);
      onlineError = error?.message || "Firebase konnte nicht gestartet werden.";
      onlineStatus = "error";
      connected = false;
      service = null;
      if (connectionUnsubscribe) connectionUnsubscribe();
      connectionUnsubscribe = null;
      // Ein gespeicherter Online-Raum bleibt als Offline-Ansicht erkennbar.
      if (!roomCode && session.roomCode) roomCode = session.roomCode;
      updateConnectionStatus();
      reportOnlineError(error, {
        operation: "Firebase-Anmeldung und Datenbankstart",
        path: "Firebase Authentication / Realtime Database"
      });
    }
  })();

  try {
    await onlineInitializationPromise;
  } finally {
    onlineInitializationPromise = null;
  }
}
function activateRoom(code, { alreadyJoined = false } = {}) {
  stateLoaded = false;
  const normalized = normalizeRoomCode(code);
  if (!/^(?:[A-Z0-9]{6,12}|[A-Za-z0-9!_-]{8})$/.test(normalized)) throw new Error("Der Raumcode ist ungültig.");
  if (roomUnsubscribe) roomUnsubscribe();
  stopArchiveSubscription();
  roomCode = normalized;
  if (!tvMode) {
    session = { roomCode };
    saveSession(session);
  }
  membershipEnsuredCode = alreadyJoined ? normalized : "";
  const cache = loadRoomCache(normalized);
  if (cache?.state) state = normalizeState(cache.state);
  if (cache?.settings) settings = { ...DEFAULT_SETTINGS, ...cache.settings };
  if (cache?.meta) meta = cache.meta;
  members = {};
  presence = {};
  remoteArchive = {};

  if (service) {
    roomUnsubscribe = service.subscribe(normalized, {
      onMeta: value => { meta = value || {}; render(); void pruneRemoteArchiveIfNeeded(); },
      onSettings: value => {
        settings = { ...DEFAULT_SETTINGS, ...(value || {}) };
        saveSettings(settings);
        saveCurrentState();
        render();
      },
      onState: value => {
        if (!value) { stateLoaded = false; render(); return; }
        stateLoaded = true;
        state = normalizeState(value);
        saveCurrentState();
        reconcilePendingActionFromSnapshot(state);
        render();
      },
      onMembers: value => { members = value || {}; syncArchiveSubscription(); render(); },
      onPresence: value => { presence = value || {}; renderMemberList(); },
      onRoomMissing: () => handleRoomDeleted(),
      onError: error => reportOnlineError(error)
    });
  }
  render();
  if (connected && service && membershipEnsuredCode !== normalized) {
    if (profile.name) {
      service.joinRoom(normalized, profile.name, { viewer: tvMode })
        .then(() => { membershipEnsuredCode = normalized; return service.setPresence(normalized, true); })
        .catch(reportOnlineError);
    } else if (!tvMode) {
      askJoinConfirmation(normalized);
    }
  }
}

function handleRoomDeleted() {
  if (!roomCode) return;
  if (roomUnsubscribe) roomUnsubscribe();
  roomUnsubscribe = null;
  stopArchiveSubscription();
  stateLoaded = false;
  roomCode = "";
  meta = {};
  members = {};
  presence = {};
  remoteArchive = {};
  membershipEnsuredCode = "";
  clearSession();
  session = { roomCode: "" };
  const localCache = loadLocalState();
  state = localCache;
  showToast("Der Online-Raum wurde gelöscht.");
  render();
}

function reportOnlineError(error, options = {}) {
  const details = getFirebaseErrorDetails(error, options);
  console.error("[Eisstock] Online-Vorgang fehlgeschlagen", {
    operation: details.operation,
    path: details.path,
    code: details.code,
    error,
    verificationError: error?.verificationError || null
  });

  const role = currentRole();
  const memberLoaded = Boolean(currentMember());
  const requestedRole = options.requestedRole || "";
  const operation = details.operation.toLowerCase();
  const isStateWrite = operation.includes("spielstand");
  const roleAllowsScore = meta.extendedMode
    ? ["owner", "deputy", "referee", "scorer", "player", "member"].includes(role)
    : role !== "viewer";
  const locallyAllowedToScore = Boolean(
    roomCode && connected && stateLoaded && !meta.paused &&
    memberLoaded && roleAllowsScore
  );
  let explanation;

  if (details.classification === "permission-denied") {
    if (requestedRole) {
      explanation = `Firebase hat die Rollenänderung auf „${roleLabel(requestedRole)}“ abgelehnt. Prüfe, ob die aktuelle Spielleitung noch dem angemeldeten Gerät gehört.`;
    } else if (isStateWrite && meta.paused) {
      explanation = "Das Gerät sieht den Raum als pausiert. Firebase sperrt Spielstandänderungen während einer Pause.";
    } else if (isStateWrite && role === "viewer") {
      explanation = "Dieses Gerät ist als Zuschauer eingetragen. Zuschauer dürfen den Spielstand nur lesen.";
    } else if (isStateWrite && !memberLoaded) {
      explanation = "Für die aktuell angemeldete Firebase-UID wurde auf diesem Gerät keine Mitgliedschaft geladen. Der Beitritt oder die Anmeldung ist möglicherweise nicht mehr mit dem gespeicherten Raum verknüpft.";
    } else if (isStateWrite && locallyAllowedToScore) {
      explanation = `Dieses Gerät ist lokal als „${roleLabel(role)}“ zum Punkten berechtigt. Die App würde die Aktion erlauben, Firebase weist denselben Zugriff aber zurück. Damit stimmen die veröffentlichten Datenbankregeln oder die serverseitig gespeicherte Mitgliedschaft/Rolle nicht mit dem lokalen Stand überein. Es wurde keine Punkteberechnung geändert.`;
    } else if (operation.includes("einstellungen")) {
      explanation = "Gemeinsame Spieleinstellungen darf nur die aktuelle Spielleitung ändern. Persönliche Darstellung und Anzeigename werden lokal gespeichert.";
    } else {
      explanation = "Firebase hat diesen konkreten Datenbankzugriff abgelehnt. Ursache kann eine abweichende veröffentlichte Regelversion, eine nicht mehr passende Firebase-UID oder eine serverseitig geänderte Rolle sein. Die technischen Details stehen vollständig darunter.";
    }
  } else if (details.classification === "network") {
    explanation = "Die Datenbankverbindung ist unterbrochen oder hat nicht rechtzeitig geantwortet. Der Serverzustand wird vor jeder Wiederholung geprüft, damit keine doppelten Punkte entstehen.";
  } else if (details.classification === "not-found") {
    explanation = details.message || "Der angeforderte Raum oder Datensatz wurde nicht gefunden.";
  } else if (/functions\/not-found|function.*not found/i.test(`${details.code} ${details.message}`)) {
    explanation = "Die Firebase-Serverfunktion ist noch nicht bereitgestellt. Die normale Punktefunktion benötigt sie nicht; betroffen ist nur diese Serveraktion.";
  } else {
    explanation = details.message || "Der Online-Vorgang konnte nicht abgeschlossen werden.";
  }

  const uidShort = uid ? `${uid.slice(0, 8)}…` : "keine UID";
  const diagnosticLines = [
    `Fehlercode: ${details.code || "nicht angegeben"}`,
    `Vorgang: ${details.operation}`,
    `Datenbankpfad: ${details.path || "nicht vom Aufruf erfasst"}`,
    `Firebase-UID (gekürzt): ${uidShort}`,
    `Mitgliedschaft für aktuelle Firebase-UID geladen: ${memberLoaded ? "ja" : "nein"}`,
    `Mitgliedsrolle aus lokalem Stand: ${role}`,
    `Spielleitungs-UID entspricht diesem Gerät: ${meta.ownerUid && meta.ownerUid === uid ? "ja" : "nein"}`,
    `Rollenfreigabe für Spielstand laut lokalem Modus: ${locallyAllowedToScore ? "ja" : "nein"}`,
    `Modus: ${meta.extendedMode ? "erweitert" : "normal"}`,
    `Server-Pause laut letzter Synchronisierung: ${meta.paused ? "ja" : "nein"}`,
    `Datenbankverbindung: ${connected ? "verbunden" : "getrennt"}`,
    `Teilnehmerliste geladen: ${Object.keys(members).length}`,
    `Spielstand-Live-Listener geladen: ${stateLoaded ? "ja" : "nein"}`,
    `Spiel-ID im lokalen Stand: ${state?.gameId || "nicht verfügbar"}`,
    `Offene Aktion vorhanden: ${pendingAction ? "ja" : "nein"}`,
    `Aktions-ID: ${pendingAction?.eventId || "keine"}`,
    `Technische Meldung: ${details.message || "keine zusätzliche Meldung"}`
  ];
  if (error?.verificationError) {
    const verification = getFirebaseErrorDetails(error.verificationError);
    diagnosticLines.push(`Zusätzliche Statusprüfung: ${verification.code || verification.message}`);
  }
  showErrorToast("Online-Vorgang fehlgeschlagen", explanation, diagnosticLines.join("\n"));
}
function pendingActionDescription(action = pendingAction) {
  if (!action) return "";
  if (action.kind === "stock") return `${action.count} Stock/Stocks für Team ${action.team}`;
  if (action.kind === "history") return action.direction < 0 ? "Spielstand-Korrektur" : "Korrektur zurücknehmen";
  if (action.kind === "new-game") return "Neues Spiel starten";
  return "Spielaktion";
}

function renderPendingAction() {
  const banner = $("pending-action-banner");
  if (!banner) return;
  if (!pendingAction || pendingActionInFlight) {
    banner.hidden = true;
    return;
  }
  banner.hidden = false;
  const sameScope = pendingAction.uid === uid && pendingAction.roomCode === roomCode;
  $("pending-action-title").textContent = `Nicht bestätigte Aktion: ${pendingActionDescription()}`;
  let message = "Der zuletzt bestätigte Spielstand bleibt angezeigt. Die App sendet diese Aktion nicht automatisch erneut.";
  if (!sameScope) {
    message = "Diese Aktion gehört zu einem anderen Raum oder einer anderen Geräte-Anmeldung. Sie wird hier nicht erneut gesendet.";
  } else if (pendingRecoveryStatus === "retryable") {
    message = "Der Server-Spielstand ist noch exakt unverändert. Die Aktion kann mit derselben Aktions-ID sicher erneut gesendet werden.";
  } else if (pendingRecoveryStatus === "uncertain") {
    message = "Der Server-Spielstand hat sich verändert. Eine Wiederholung ist gesperrt, damit keine doppelten Punkte oder falschen Korrekturen entstehen.";
  } else if (pendingRecoveryStatus === "checking") {
    message = "Der Serverstand wird geprüft. Bis zur Klärung wird keine weitere Spielaktion gesendet.";
  }
  $("pending-action-message").textContent = message;
  $("pending-action-check-button").disabled = !(service && connected) || sharedWriteInProgress;
  $("pending-action-retry-button").hidden = !(sameScope && pendingRecoveryStatus === "retryable");
  $("pending-action-retry-button").disabled = !(service && connected && stateLoaded) || sharedWriteInProgress;
  $("pending-action-dismiss-button").disabled = sharedWriteInProgress;
}

function clearPendingActionState() {
  pendingAction = null;
  pendingRecoveryStatus = "";
  clearPendingAction();
  renderPendingAction();
}

function reconcilePendingActionFromSnapshot(remoteState) {
  if (!pendingAction || !remoteState) return;
  if (pendingAction.uid !== uid || pendingAction.roomCode !== roomCode) {
    pendingRecoveryStatus = "scope-mismatch";
    renderPendingAction();
    return;
  }
  const result = classifyPendingAction(pendingAction, remoteState);
  if (result.status === "applied") {
    const wasInFlight = pendingActionInFlight;
    clearPendingActionState();
    if (!wasInFlight) showToast("Die zuvor offene Spielaktion wurde am Server bestätigt. Es wurde nichts doppelt gebucht.");
    return;
  }
  pendingRecoveryStatus = result.canRetry ? "retryable" : result.status;
  pendingAction = { ...pendingAction, recoveryStatus: pendingRecoveryStatus };
  savePendingAction(pendingAction);
  renderPendingAction();
}

async function inspectPendingAction() {
  if (!pendingAction) return null;
  if (!service || !connected) {
    pendingRecoveryStatus = "unknown";
    renderPendingAction();
    showToast("Für die Prüfung muss die Datenbank verbunden sein.");
    return null;
  }
  if (pendingAction.uid !== uid || pendingAction.roomCode !== roomCode) {
    pendingRecoveryStatus = "scope-mismatch";
    renderPendingAction();
    showToast("Diese offene Aktion gehört zu einem anderen Raum oder einer anderen Geräte-Anmeldung.");
    return null;
  }
  try {
    const remoteState = await service.readState(roomCode);
    if (!remoteState) throw new Error("Der Server-Spielstand ist nicht vorhanden.");
    state = normalizeState(remoteState);
    stateLoaded = true;
    saveCurrentState();
    const result = classifyPendingAction(pendingAction, remoteState);
    if (result.status === "applied") {
      clearPendingActionState();
      showToast("Der Server bestätigt: Die Aktion wurde bereits gespeichert. Es wird nichts erneut gesendet.");
    } else {
      pendingRecoveryStatus = result.canRetry ? "retryable" : result.status;
      pendingAction = { ...pendingAction, recoveryStatus: pendingRecoveryStatus };
      savePendingAction(pendingAction);
      renderPendingAction();
      showToast(result.canRetry
        ? "Der Serverstand ist unverändert. Eine sichere Wiederholung ist jetzt freigegeben."
        : "Der Serverstand hat sich verändert. Die Aktion bleibt gesperrt und wird nicht wiederholt.");
    }
    render();
    return result;
  } catch (error) {
    pendingRecoveryStatus = "unknown";
    pendingAction = { ...pendingAction, recoveryStatus: "unknown" };
    savePendingAction(pendingAction);
    renderPendingAction();
    reportOnlineError(error, { operation: "Offene Spielaktion prüfen" });
    return null;
  }
}

async function commitOnlineAction(kind, details, operation) {
  const baseState = await service.readState(roomCode);
  if (!baseState) throw new Error("Der Server-Spielstand ist noch nicht verfügbar. Es wurde nichts gespeichert.");
  state = normalizeState(baseState);
  stateLoaded = true;
  saveCurrentState();

  const eventId = crypto.randomUUID();
  const action = createPendingAction({
    roomCode,
    uid,
    eventId,
    kind,
    baseState,
    actor: { uid, name: profile.name || currentMember()?.name || "Teilnehmer" },
    settings: { ...settings },
    timestamp: Date.now(),
    ...details
  });

  if (!savePendingAction(action)) {
    throw new Error("Die Wiederherstellungsinformation konnte nicht lokal gespeichert werden. Aus Sicherheitsgründen wurde keine Spielaktion gesendet.");
  }
  pendingAction = action;
  pendingActionInFlight = true;
  pendingRecoveryStatus = "checking";
  renderPendingAction();

  try {
    const nextState = await service.transactState(
      roomCode,
      current => applyPendingAction(action, current),
      { eventId }
    );
    if (nextState) {
      state = normalizeState(nextState);
      saveCurrentState();
    }
    pendingActionInFlight = false;
    clearPendingActionState();
    return state;
  } catch (error) {
    // Eine fehlende Erfolgsantwort bedeutet nicht zwingend, dass der Server
    // nichts gespeichert hat. Vor jeder möglichen Wiederholung wird daher
    // zuerst der echte Serverstand anhand der Aktions-ID und Basisversion geprüft.
    try {
      const remoteState = await service.readState(roomCode);
      if (remoteState) {
        state = normalizeState(remoteState);
        saveCurrentState();
        const result = classifyPendingAction(action, remoteState);
        if (result.status === "applied") {
          pendingActionInFlight = false;
          clearPendingActionState();
          showToast("Die Aktion wurde am Server gespeichert; nur die Bestätigung ging verloren. Kein Doppelpunkt wurde gebucht.");
          render();
          return state;
        }
        pendingRecoveryStatus = result.canRetry ? "retryable" : result.status;
        pendingAction = { ...action, recoveryStatus: pendingRecoveryStatus };
        savePendingAction(pendingAction);
      } else {
        pendingRecoveryStatus = "unknown";
      }
    } catch (verificationError) {
      pendingRecoveryStatus = "unknown";
      pendingAction = { ...action, recoveryStatus: "unknown" };
      savePendingAction(pendingAction);
      error.verificationError = verificationError;
    }
    pendingActionInFlight = false;
    render();
    reportOnlineError(error, { operation });
    return null;
  }
}

async function retryPendingAction() {
  if (!pendingAction || sharedWriteInProgress) return;
  const classification = await inspectPendingAction();
  if (classification?.status === "applied") return;
  if (!classification?.canRetry) return;
  const action = pendingAction;
  if (action.uid !== uid || action.roomCode !== roomCode) return;

  sharedWriteInProgress = true;
  render();
  try {
    const nextState = await service.transactState(
      roomCode,
      current => applyPendingAction(action, current),
      { eventId: action.eventId }
    );
    if (nextState) {
      state = normalizeState(nextState);
      saveCurrentState();
    }
    clearPendingActionState();
    showToast("Die offene Spielaktion wurde jetzt bestätigt.");
  } catch (error) {
    try {
      const remoteState = await service.readState(roomCode);
      if (remoteState) {
        state = normalizeState(remoteState);
        const result = classifyPendingAction(action, remoteState);
        if (result.status === "applied") {
          clearPendingActionState();
          showToast("Die Aktion war bereits gespeichert. Es wurde nichts doppelt gebucht.");
        } else {
          pendingRecoveryStatus = result.canRetry ? "retryable" : result.status;
          pendingAction = { ...action, recoveryStatus: pendingRecoveryStatus };
          savePendingAction(pendingAction);
        }
      } else {
        pendingRecoveryStatus = "unknown";
      }
    } catch {
      pendingRecoveryStatus = "unknown";
    }
    reportOnlineError(error, { operation: "Offene Spielaktion erneut senden" });
  } finally {
    sharedWriteInProgress = false;
    render();
  }
}

async function discardPendingAction() {
  if (!pendingAction) return;
  const confirmed = await askActionDialog({
    title: "Offene Spielaktion verwerfen?",
    message: "Die Aktion wird auf diesem Gerät nicht mehr erneut gesendet. Falls sie bereits am Server gespeichert wurde, bleibt sie dort bestehen. Verwerfen bedeutet nicht, dass eine möglicherweise gespeicherte Aktion rückgängig gemacht wird.",
    confirmLabel: "Aktion verwerfen"
  });
  if (!confirmed) return;
  clearPendingActionState();
  showToast("Die offene Wiederherstellungsaktion wurde verworfen.");
}

function renderOnlineDiagnostics() {
  const container = $("online-diagnostics-results");
  if (!container) return;
  container.replaceChildren();
  if (!onlineDiagnostics?.length) {
    container.hidden = true;
    return;
  }
  container.hidden = false;
  const list = document.createElement("ul");
  list.className = "online-diagnostics-list";
  for (const check of onlineDiagnostics) {
    const item = document.createElement("li");
    item.className = `online-diagnostic-item status-${check.status}`;
    const heading = document.createElement("strong");
    heading.textContent = check.name;
    const detail = document.createElement("span");
    detail.textContent = check.detail;
    item.append(heading, detail);
    if (check.path) {
      const path = document.createElement("small");
      path.textContent = check.path;
      item.append(path);
    }
    list.append(item);
  }
  container.append(list);
}

async function runOnlineDiagnostics() {
  if (!service || diagnosticsRunning) return;
  diagnosticsRunning = true;
  onlineDiagnostics = null;
  $("online-diagnostics-button").textContent = "Prüfung läuft …";
  render();
  try {
    onlineDiagnostics = await service.diagnose(roomCode);
  } catch (error) {
    onlineDiagnostics = [{
      name: "Diagnose konnte nicht gestartet werden",
      status: "fail",
      detail: error.message || "Unbekannter Fehler",
      path: "Firebase Realtime Database"
    }];
  } finally {
    diagnosticsRunning = false;
    $("online-diagnostics-button").textContent = "Verbindung & Rechte prüfen";
    render();
  }
}

async function createOnlineRoom() {
  const button = $("create-room-button");
  if (!service) {
    showToast(onlineStatus === "error"
      ? `Firebase ist nicht bereit: ${onlineError || "Verbindung fehlgeschlagen."}`
      : "Firebase wird noch gestartet. Bitte warte auf den Status „Online bereit“.");
    void initializeOnline();
    return;
  }
  if (!connected) {
    showToast("Die Firebase-Anmeldung ist vorhanden, aber die Datenbankverbindung fehlt noch. Bitte kurz warten und erneut versuchen.");
    return;
  }

  const name = cleanPlayerName($("profile-name").value || profile.name);
  if (!name) {
    showToast("Bitte einen Spitznamen eingeben.");
    $("profile-name").focus();
    return;
  }
  button.disabled = true;
  button.textContent = "Online-Raum wird erstellt …";
  profile = { name };
  saveProfile(profile);
  try {
    const code = await service.createRoom({
      name,
      settings,
      seriesName: $("series-name").value.trim(),
      initialState: createInitialState(crypto.randomUUID())
    });
    membershipEnsuredCode = code;
    activateRoom(code, { alreadyJoined: true });
    await service.setPresence(code, true);
    showToast(`Raum ${code} wurde erstellt.`);
  } catch (error) {
    reportOnlineError(error);
  } finally {
    button.disabled = false;
    button.textContent = "Online-Raum erstellen";
  }
}
async function joinRoomByCode(code, { quiet = false, viewer = false, switchConfirmed = false } = {}) {
  joinConfirmationRequired = false;
  const rawCode = String(code || "").trim();
  const normalized = normalizeRoomCode(rawCode);
  if (!rawCode) {
    showToast("Bitte zuerst den Raumcode eingeben.");
    return;
  }
  if (!/^(?:[A-Z0-9]{6,12}|[A-Za-z0-9!_-]{8})$/.test(normalized)) {
    showToast("Der Raumcode ist ungültig. Er muss 6 bis 12 Zeichen lang sein.");
    return;
  }

  const name = viewer ? (tvMode ? "TV-Anzeige" : "Zuschauer") : cleanPlayerName($("profile-name").value || profile.name);
  if (!name && !viewer) {
    askJoinConfirmation(normalized);
    return;
  }

  if (roomCode && roomCode !== normalized && isRoomOwner()) {
    if (pendingJoinCode === normalized) pendingJoinCode = "";
    pendingJoinSwitchConfirmed = false;
    pendingJoinViewer = false;
    showToast("Als aktuelle Spielleitung musst du zuerst die Spielleitung übertragen oder den Raum löschen.");
    return;
  }
  if (roomCode && roomCode !== normalized && !switchConfirmed) {
    const confirmed = await askActionDialog({
      title: "Raum wechseln?",
      message: `Du wechselst von Raum ${roomCode} zu ${normalized}. Deine Mitgliedschaft im bisherigen Raum wird beendet.`,
      confirmLabel: "Raum wechseln",
      danger: true
    });
    if (!confirmed) {
      if (pendingJoinCode === normalized) pendingJoinCode = "";
      pendingJoinSwitchConfirmed = false;
      pendingJoinViewer = false;
      return;
    }
  }

  pendingJoinCode = normalized;
  pendingJoinSwitchConfirmed = Boolean(roomCode && roomCode !== normalized) || switchConfirmed;

  if (!service) {
    showToast(onlineStatus === "error"
      ? `Firebase ist nicht bereit: ${onlineError || "Verbindung fehlgeschlagen."} Der Beitritt bleibt vorgemerkt.`
      : "Firebase wird noch gestartet. Der Beitritt wird automatisch fortgesetzt, sobald die Verbindung bereit ist.");
    void initializeOnline();
    return;
  }
  if (!connected) {
    showToast("Die App ist angemeldet, aber die Datenbank ist noch nicht erreichbar. Der Beitritt wird vorgemerkt.");
    return;
  }

  try {
    // Check existence before changing the current membership. This separates
    // an unknown room code from Firebase initialization/network failures.
    const targetRoom = await service.roomExists(normalized);
    if (!targetRoom) throw new Error(`Kein Raum mit dem Code ${normalized} gefunden. Bitte den Code prüfen.`);

    if (!viewer) {
      profile = { name };
      saveProfile(profile);
    }
    const previousRoom = roomCode && roomCode !== normalized ? roomCode : "";
    await service.joinRoom(normalized, name, { viewer });
    if (previousRoom) {
      try {
        await service.leaveRoom(previousRoom);
      } catch (error) {
        reportOnlineError(error, { operation: "Vorherigen Raum verlassen" });
      }
    }
    membershipEnsuredCode = normalized;
    activateRoom(normalized, { alreadyJoined: true });
    await service.setPresence(normalized, true);
    closeDialog("settings-dialog");
    closeDialog("confirm-join-dialog");
    pendingJoinCode = "";
    pendingJoinSwitchConfirmed = false;
    pendingJoinViewer = false;
    showToast(`Du bist Raum ${normalized} beigetreten.`);
  } catch (error) {
    if (pendingJoinCode === normalized) {
      pendingJoinCode = "";
      pendingJoinSwitchConfirmed = false;
      pendingJoinViewer = false;
    }
    reportOnlineError(error, { operation: "join" });
  }
}
async function saveSettingsAction() {
  try {
    const next = validateSettingsForm();
    appearance = { theme: $("setting-theme").value, backgroundColor: $("setting-background-color").value };
    saveAppearance(appearance);
    applyAppearance();
    if (roomCode) {
      const canEditRoomSettings = isRoomOwner();
      if (!canEditRoomSettings) {
        profile = { name: cleanPlayerName($("profile-name").value) || profile.name };
        if (profile.name) saveProfile(profile);
        if (roomCode && connected && service && profile.name) await syncProfileNameToRoom();
        closeDialog("settings-dialog");
        showToast("Persönliches Design und Anzeigename gespeichert. Team-Einstellungen verwaltet die Spielleitung.");
        return;
      }
      if (!connected || !service) throw new Error("Team-Einstellungen können offline nicht gespeichert werden. Dein persönliches Design ist bereits lokal gespeichert.");
      await service.updateSettings(roomCode, next);
      settings = next;
      saveSettings(settings);
      const seriesName = $("series-name").value.trim().slice(0, 40);
      if (isRoomOwner()) await service.setMeta(roomCode, "seriesName", seriesName);
    } else {
      settings = next;
      saveSettings(settings);
      render();
    }
    profile = { name: cleanPlayerName($("profile-name").value) || profile.name };
    if (profile.name) saveProfile(profile);
    if (roomCode && connected && service && profile.name) await syncProfileNameToRoom();
    closeDialog("settings-dialog");
    showToast("Einstellungen gespeichert.");
  } catch (error) {
    reportOnlineError(error, { operation: "Einstellungen speichern" });
  }
}


async function saveRoomTitle() {
  if (!roomCode || !service || !connected || !canManageRoom()) {
    showToast("Nur die verbundene Spielleitung kann die Raumbezeichnung ändern.");
    return;
  }
  const input = $("room-title-input");
  const seriesName = String(input.value || "").trim().slice(0, 40);
  try {
    await service.setMeta(roomCode, "seriesName", seriesName);
    meta = { ...meta, seriesName };
    render();
    showToast(seriesName ? `Raumbezeichnung auf „${seriesName}“ geändert.` : "Raumbezeichnung entfernt.");
  } catch (error) {
    reportOnlineError(error, { operation: "Raumbezeichnung speichern" });
  }
}

async function clearArchiveAction() {
  if (roomCode && !isRoomOwner()) {
    showToast("Das Online-Spielarchiv kann nur die Spielleitung leeren.");
    return;
  }
  if (roomCode && (!service || !connected)) {
    showToast("Zum Leeren des Online-Archivs muss die Datenbank verbunden sein.");
    return;
  }
  const confirmed = await askActionDialog({
    title: "Spielarchiv leeren?",
    message: "Alle bereits abgeschlossenen Spiele werden dauerhaft aus diesem Archiv entfernt. Der aktuelle Spielstand und ein laufendes Spiel bleiben unverändert.",
    confirmLabel: "Archiv endgültig leeren",
    danger: true
  });
  if (!confirmed) return;
  try {
    if (roomCode) {
      await service.clearArchive(roomCode);
      remoteArchive = {};
    } else {
      localArchive = [];
      saveLocalArchive([]);
    }
    renderArchive();
    showToast("Spielarchiv wurde geleert. Der laufende Spielstand blieb unverändert.");
  } catch (error) {
    reportOnlineError(error, { operation: "Spielarchiv leeren" });
  }
}

async function resetSettings() {
  const canResetShared = !roomCode || isRoomOwner();
  const confirmed = await askActionDialog({
    title: canResetShared ? "Einstellungen zurücksetzen?" : "Persönliches Design zurücksetzen?",
    message: canResetShared
      ? "Teamnamen, Teamfarben, Wertung und dein persönliches Design werden auf die Standardwerte zurückgesetzt."
      : "Nur dein persönlicher Hell-/Dunkelmodus und deine Hintergrundfarbe werden auf Standard gesetzt. Die Einstellungen des Online-Raums bleiben unverändert.",
    confirmLabel: canResetShared ? "Alles zurücksetzen" : "Design zurücksetzen"
  });
  if (!confirmed) return;
  const defaults = { ...DEFAULT_SETTINGS };
  const defaultAppearance = { theme: "dark", backgroundColor: "#0b1118" };
  appearance = defaultAppearance;
  saveAppearance(appearance);
  applyAppearance();
  if (roomCode && !isRoomOwner()) {
    fillSettingsForm();
    showToast("Persönliches Design zurückgesetzt. Team-Einstellungen kann nur die Spielleitung zurücksetzen.");
    return;
  }
  if (roomCode && (!connected || !service)) {
    fillSettingsForm();
    showToast("Persönliches Design zurückgesetzt. Team-Einstellungen konnten offline nicht zurückgesetzt werden.");
    return;
  }
  try {
    if (roomCode) await service.updateSettings(roomCode, defaults);
    else saveSettings(defaults);
    settings = defaults;
    fillSettingsForm();
    render();
    showToast("Teamfarben, Wertung und persönliches Design wurden auf Standard gesetzt.");
  } catch (error) {
    reportOnlineError(error, { operation: "Einstellungen zurücksetzen" });
  }
}

async function addStock(team, count) {
  if (sharedWriteInProgress) return;
  if (roomCode && pendingAction) {
    showToast("Zuerst muss die offene Spielaktion geprüft oder abgeschlossen werden. Es wird nichts doppelt gesendet.");
    return;
  }
  if (!canScoreTeam(team)) {
    showToast(tvMode
      ? "Die TV-Anzeige ist schreibgeschützt."
      : (meta.paused ? "Die Punkteingabe wurde von der Spielleitung pausiert." : "Punkteingaben sind derzeit nicht freigegeben oder der Spielstand wird noch geladen."));
    return;
  }

  sharedWriteInProgress = true;
  render();
  if ("vibrate" in navigator) navigator.vibrate(35);
  try {
    if (roomCode) {
      const latestSettings = await service.readSettings(roomCode);
      if (latestSettings) settings = { ...DEFAULT_SETTINGS, ...latestSettings };
      await commitOnlineAction("stock", { team, count }, "Spielstand speichern");
    } else {
      const eventId = crypto.randomUUID();
      const timestamp = Date.now();
      const actor = { uid, name: profile.name || currentMember()?.name || "Lokal" };
      state = applyStock(state, team, count, settings, actor, eventId, timestamp);
      saveLocalState(state);
    }
  } catch (error) {
    reportOnlineError(error, { operation: "score" });
  } finally {
    sharedWriteInProgress = false;
    render();
  }
}

async function historyStep(direction) {
  if (sharedWriteInProgress) return;
  if (roomCode && pendingAction) {
    showToast("Zuerst muss die offene Spielaktion geprüft oder abgeschlossen werden.");
    return;
  }
  if (!canCorrect()) return showToast("Du hast keine Berechtigung für Korrekturen.");

  sharedWriteInProgress = true;
  render();
  try {
    if (roomCode) {
      await commitOnlineAction("history", { direction }, "Spielkorrektur speichern");
    } else {
      const eventId = crypto.randomUUID();
      const timestamp = Date.now();
      const actor = { uid, name: profile.name || currentMember()?.name || "Lokal" };
      const next = moveHistory(state, direction, actor, eventId, timestamp, settings);
      if (!next) return;
      state = next;
      saveLocalState(state);
    }
  } catch (error) {
    reportOnlineError(error, { operation: "Spielkorrektur speichern" });
  } finally {
    sharedWriteInProgress = false;
    render();
  }
}

async function newGame() {
  if (sharedWriteInProgress) return;
  if (roomCode && pendingAction) {
    showToast("Zuerst muss die offene Spielaktion geprüft oder abgeschlossen werden.");
    return;
  }
  if (!canReset()) return showToast("Du darfst kein neues Spiel starten.");

  sharedWriteInProgress = true;
  render();
  try {
    const hasScore = state.ga || state.gb || state.pa || state.pb;
    if (hasScore && !state.win) {
      const confirmed = await askActionDialog({
        title: "Neues Spiel starten?",
        message: "Der aktuelle Spielstand wird zurückgesetzt. Der bisherige Punktestand geht dabei verloren; abgeschlossene Spiele bleiben im Archiv.",
        confirmLabel: "Neues Spiel starten"
      });
      if (!confirmed) return;
    }

    const newGameId = crypto.randomUUID();
    if (roomCode) {
      if (state.win) {
        await service.archiveFinishedGame(roomCode, state, meta, settings, members);
        await pruneRemoteArchiveIfNeeded();
      }
      const saved = await commitOnlineAction("new-game", { newGameId }, "Neues Spiel speichern");
      if (!saved) return;
    } else {
      const eventId = crypto.randomUUID();
      const timestamp = Date.now();
      const actor = { uid, name: profile.name || currentMember()?.name || "Lokal" };
      state = resetState(state, actor, eventId, newGameId, timestamp, settings);
      saveLocalState(state);
    }
    lastWinnerDialogGameId = "";
    closeDialog("winner-dialog");
  } catch (error) {
    reportOnlineError(error, { operation: "Neues Spiel speichern" });
  } finally {
    sharedWriteInProgress = false;
    render();
  }
}

async function enableAdvancedMode() {
  if (!isRoomOwner() || !connected) return;
  const confirmed = await askActionDialog({
    title: "Erweiterten Modus aktivieren?",
    message: "Du kannst danach die Rollen Spieler, Lightspieler und Zuschauer vergeben. Die Spielleitung verwaltet zusätzlich Raum, Einstellungen und Pause.",
    confirmLabel: "Erweiterten Modus aktivieren"
  });
  if (!confirmed) return;
  try {
    await service.setMeta(roomCode, "extendedMode", true);
    const updates = Object.entries(members)
      .filter(([memberUid, member]) => memberUid !== meta.ownerUid && member.role === "member")
      .map(([memberUid]) => service.updateMember(roomCode, memberUid, { role: "player" }));
    await Promise.all(updates);
    showToast("Erweiterter Modus aktiviert.");
  } catch (error) {
    reportOnlineError(error);
  }
}

async function changeMemberField(memberUid, field, value) {
  if (!canManageRoom() || field !== "role") return;
  try {
    await service.updateMember(roomCode, memberUid, { role: value });
    showToast("Teilnehmerrolle aktualisiert.");
  } catch (error) {
    reportOnlineError(error, { operation: "role", requestedRole: value });
    renderRoleList();
  }
}

async function removeRoomMember(memberUid) {
  if (!canManageRoom() || memberUid === meta.ownerUid) return;
  const member = members[memberUid];
  const confirmed = await askActionDialog({
    title: "Teilnehmer entfernen?",
    message: `${member ? getMemberDisplayName(memberUid, member) : "Dieser Teilnehmer"} verliert den Zugriff auf diesen Raum.`,
    confirmLabel: "Teilnehmer entfernen",
    danger: true
  });
  if (!confirmed) return;
  try {
    await service.removeMember(roomCode, memberUid);
    showToast("Teilnehmer entfernt.");
  } catch (error) {
    reportOnlineError(error);
  }
}

async function transferOwnership() {
  if (!isRoomOwner()) return;
  const candidates = Object.entries(members).filter(([memberUid]) => memberUid !== uid);
  if (!candidates.length) return showToast("Es gibt keinen anderen Teilnehmer.");
  const newOwnerUid = await askActionDialog({
    title: "Spielleitung übertragen",
    message: "Wähle aus, wer den Raum künftig verwalten soll.",
    confirmLabel: "Spielleitung übertragen",
    options: candidates.map(([memberUid, member]) => ({ value: memberUid, label: `${getMemberDisplayName(memberUid, member)} · ${roleLabel(member.role)}` }))
  });
  if (!newOwnerUid) return;
  try {
    await service.transferOwnership(roomCode, uid, newOwnerUid);
    showToast("Spielleitung übertragen.");
  } catch (error) {
    reportOnlineError(error);
  }
}

async function togglePause(paused) {
  if (!roomCode || !isRoomOwner()) return;
  try {
    await service.setMeta(roomCode, "paused", Boolean(paused));
    showToast(paused ? "Punkteingaben pausiert." : "Spiel fortgesetzt.");
  } catch (error) {
    reportOnlineError(error);
  }
}

async function leaveRoom() {
  if (!roomCode || !service) return;
  if (isRoomOwner()) {
    const candidates = Object.entries(members).filter(([memberUid]) => memberUid !== uid);
    if (!candidates.length) return showToast("Du bist allein im Raum. Übertrage zuerst die Spielleitung an einen Teilnehmer oder lösche den Raum.");
    const newOwnerUid = await askActionDialog({
      title: "Raum verlassen",
      message: "Als Spielleitung musst du zuerst jemanden bestimmen, der den Raum übernimmt. Danach verlässt du den Raum.",
      confirmLabel: "Übertragen & verlassen",
      danger: true,
      options: candidates.map(([memberUid, member]) => ({ value: memberUid, label: getMemberDisplayName(memberUid, member) }))
    });
    if (!newOwnerUid) return;
    try {
      await service.transferOwnership(roomCode, uid, newOwnerUid);
    } catch (error) {
      reportOnlineError(error);
      return;
    }
  } else {
    const confirmed = await askActionDialog({
      title: "Raum verlassen?",
      message: "Du wirst aus der Teilnehmerliste entfernt. Der Online-Raum und der Spielstand bleiben bestehen.",
      confirmLabel: "Raum verlassen",
      danger: true
    });
    if (!confirmed) return;
  }
  const oldCode = roomCode;
  try {
    await service.leaveRoom(oldCode);
  } catch (error) {
    reportOnlineError(error, { operation: "Raum verlassen" });
  }
  if (roomUnsubscribe) roomUnsubscribe();
  roomUnsubscribe = null;
  stopArchiveSubscription();
  roomCode = "";
  connected = Boolean(connected);
  membershipEnsuredCode = "";
  meta = {};
  members = {};
  presence = {};
  remoteArchive = {};
  clearSession();
  state = loadLocalState();
  settings = loadSettings();
  closeDialog("settings-dialog");
  render();
  showToast("Du hast den Raum verlassen.");
}

async function deleteCurrentRoom() {
  const isCreator = isRoomCreator();
  const isSoleMember = isOnlyRemainingMember();
  if (!isCreator && !isSoleMember) {
    showToast("Nur der ursprüngliche Ersteller oder das letzte verbliebene, nicht schreibgeschützte Mitglied darf den Raum löschen.");
    return;
  }
  if (!service || !connected) {
    showToast("Zum Löschen muss die Datenbankverbindung aktiv sein.");
    return;
  }
  const confirmed = await askActionDialog({
    title: "Raum endgültig löschen?",
    message: isCreator
      ? `Raum ${roomCode} und alle zugehörigen Daten werden endgültig gelöscht. Das kann nicht rückgängig gemacht werden.`
      : `Du bist das einzige verbliebene Mitglied in Raum ${roomCode}. Die Serverfunktion prüft deine Berechtigung und löscht den Raum nur, wenn tatsächlich niemand anderer mehr Mitglied ist.`,
    confirmLabel: "Endgültig löschen",
    danger: true
  });
  if (!confirmed) return;
  try {
    await service.deleteRoom(roomCode);
    handleRoomDeleted();
    closeDialog("settings-dialog");
    showToast("Raum gelöscht.");
  } catch (error) {
    reportOnlineError(error);
  }
}

function inviteUrl(code = roomCode, tv = false, spectator = false) {
  const url = new URL(location.href);
  url.search = "";
  url.hash = "";
  url.searchParams.set("join", code);
  if (tv) url.searchParams.set("tv", "1");
  if (spectator) url.searchParams.set("viewer", "1");
  return url.toString();
}

function inviteText() {
  const url = inviteUrl(roomCode);
  return `Komm in meinen Eisstock-Raum!\nRaumcode: ${roomCode}\nHier beitreten: ${url}`;
}

async function copyTvInviteLink() {
  if (!roomCode) return;
  await copyText(inviteUrl(roomCode, true), "TV-Link kopiert. Öffne ihn im Browser des Smart-TVs.");
}

async function shareRoom() {
  if (!roomCode) return;
  const message = inviteText();
  const url = inviteUrl(roomCode);
  if (navigator.share) {
    try {
      await navigator.share({ title: "Eisstock-Einladung", text: `Komm in meinen Eisstock-Raum!\nRaumcode: ${roomCode}`, url });
      return;
    } catch (error) {
      if (error?.name === "AbortError") return;
      console.warn("Native Teilen-Funktion nicht verfügbar:", error);
    }
  }
  $("share-text").value = message;
  showDialog("share-dialog");
}

async function copyText(text, successMessage) {
  try {
    if (navigator.clipboard?.writeText && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      showToast(successMessage);
      return true;
    }
  } catch (error) {
    console.warn("Clipboard API nicht verfügbar:", error);
  }
  $("share-text").value = text;
  showDialog("share-dialog");
  return false;
}

async function copyRoomCode() {
  if (roomCode) await copyText(roomCode, "Raumcode kopiert.");
}

async function ensureQrLibrary() {
  if (typeof window.qrcode === "function") return window.qrcode;
  if (!qrLibraryPromise) {
    qrLibraryPromise = new Promise((resolve, reject) => {
      const script = document.createElement("script");
      script.src = new URL("./vendor/qrcode.js", import.meta.url).href;
      script.async = true;
      script.onload = () => {
        if (typeof window.qrcode === "function") resolve(window.qrcode);
        else reject(new Error("Die lokale QR-Bibliothek wurde geladen, stellt aber keine QR-Funktion bereit."));
      };
      script.onerror = () => reject(new Error("Die lokale QR-Bibliothek konnte nicht geladen werden."));
      document.head.append(script);
    }).catch(error => {
      qrLibraryPromise = null;
      throw error;
    });
  }
  return qrLibraryPromise;
}

async function drawQrToCanvas(canvas, url, shouldDraw = () => true) {
  const context = canvas?.getContext("2d");
  if (!context) throw new Error("Der QR-Code kann in diesem Browser nicht gezeichnet werden.");
  const createQr = await ensureQrLibrary();

  // Select the smallest QR version that fits the invitation URL with high error correction.
  let qr = null;
  for (let version = 1; version <= 40; version++) {
    const candidate = createQr(version, "H");
    candidate.addData(url);
    try {
      candidate.make();
      qr = candidate;
      break;
    } catch (error) {
      if (!/code length overflow/i.test(String(error?.message || error))) throw error;
    }
  }
  if (!qr) throw new Error("Der Einladungslink ist zu lang für einen QR-Code.");
  if (!shouldDraw()) return false;

  const moduleCount = qr.getModuleCount();
  const quietZone = 4;
  const moduleSize = canvas.width / (moduleCount + quietZone * 2);
  context.clearRect(0, 0, canvas.width, canvas.height);
  context.fillStyle = "#ffffff";
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.fillStyle = "#09131d";
  for (let row = 0; row < moduleCount; row++) {
    for (let col = 0; col < moduleCount; col++) {
      if (!qr.isDark(row, col)) continue;
      const x1 = Math.round((col + quietZone) * moduleSize);
      const y1 = Math.round((row + quietZone) * moduleSize);
      const x2 = Math.round((col + quietZone + 1) * moduleSize);
      const y2 = Math.round((row + quietZone + 1) * moduleSize);
      context.fillRect(x1, y1, Math.max(1, x2 - x1), Math.max(1, y2 - y1));
    }
  }
  canvas.dataset.ready = "true";
  canvas.dataset.qrUrl = url;
  return true;
}

function updateTvInvitePanel() {
  const fullscreen = Boolean(document.body.classList.contains("tv-fullscreen"));
  const visible = Boolean(tvMode && roomCode && meta.tvCodeVisible === true && (!fullscreen || meta.tvQrFullscreenVisible === true));
  const panel = $("tv-invite-panel");
  panel.hidden = !visible;
  $("tv-qr-button").hidden = !visible;
  if (!visible) {
    tvQrPendingUrl = "";
    return;
  }

  const code = roomCode;
  const url = inviteUrl(code, false, true);
  $("tv-invite-code").textContent = code;
  $("tv-invite-status").textContent = "QR-Code zum Beitreten";
  const canvas = $("tv-qr-canvas");
  if (canvas.dataset.ready === "true" && canvas.dataset.qrUrl === url) return;
  if (tvQrPendingUrl === url) return;

  tvQrPendingUrl = url;
  drawQrToCanvas(canvas, url, () =>
    tvQrPendingUrl === url &&
    tvMode &&
    roomCode === code &&
    meta.tvCodeVisible === true
  ).then(drawn => {
    if (drawn && roomCode === code && meta.tvCodeVisible === true) {
      $("tv-invite-status").textContent = "Scannen und dem Spiel beitreten";
    }
  }).catch(error => {
    console.error("TV-Einladungs-QR konnte nicht erstellt werden:", error);
    if (roomCode === code && meta.tvCodeVisible === true) {
      $("tv-invite-status").textContent = "QR-Code konnte nicht erstellt werden";
    }
  }).finally(() => {
    if (tvQrPendingUrl === url) tvQrPendingUrl = "";
  });
}

async function generateQr() {
  if (!roomCode) return showToast("Es ist kein Online-Raum geöffnet.");
  if (tvMode && meta.tvCodeVisible !== true) {
    return showToast("Die Spielleitung hat den Beitrittscode für die TV-Anzeige ausgeblendet.");
  }
  const url = inviteUrl(roomCode, false, tvMode);
  showDialog("qr-dialog");
  $("qr-room-code").textContent = roomCode;
  const canvas = $("qr-canvas");

  if (cachedQrUrl === url && canvas.dataset.ready === "true" && canvas.dataset.qrUrl === url) {
    $("qr-status").textContent = "QR-Code ist bereit. Mit einem zweiten Gerät scannen.";
    return;
  }

  $("qr-status").textContent = "QR-Funktion wird geladen …";
  canvas.dataset.ready = "false";
  try {
    await drawQrToCanvas(canvas, url);
    cachedQrUrl = url;
    $("qr-status").textContent = "QR-Code ist bereit. Mit einem zweiten Gerät scannen.";
  } catch (error) {
    console.error(error);
    canvas.dataset.ready = "false";
    $("qr-status").textContent = `QR-Code konnte nicht erstellt werden: ${error?.message || "unbekannter Fehler"}`;
    showToast("QR-Code konnte nicht erstellt werden.");
  }
}

function extractInvitation(value) {
  const source = String(value || "").trim();
  try {
    const url = new URL(source);
    if (url.origin !== location.origin) return { code: "", viewer: false };
    const currentPath = new URL(location.href).pathname.replace(/\/$/, "");
    const scanPath = url.pathname.replace(/\/$/, "");
    if (currentPath !== scanPath) return { code: "", viewer: false };
    return {
      code: normalizeRoomCode(url.searchParams.get("join") || ""),
      viewer: url.searchParams.get("viewer") === "1"
    };
  } catch {
    const code = normalizeRoomCode(source);
    return { code: /^[A-Z0-9]{6,12}$/.test(code) ? code : "", viewer: false };
  }
}

function extractRoomCode(value) {
  return extractInvitation(value).code;
}

function askJoinConfirmation(invitation) {
  const details = extractInvitation(invitation);
  const normalized = details.code;
  if (!normalized || !/^(?:[A-Z0-9]{6,12}|[A-Za-z0-9!_-]{8})$/.test(normalized)) {
    $("scanner-status").textContent = "Dieser QR-Code ist kein Eisstock-Einladungslink. Erwarte einen Eisstock-Link oder einen gültigen Raumcode (6–12 Zeichen).";
    showToast("Dieser QR-Code enthält keine Eisstock-Einladung.");
    return;
  }
  pendingJoinCode = normalized;
  pendingJoinSwitchConfirmed = false;
  pendingJoinViewer = details.viewer;
  if (details.viewer) {
    // Der QR-Code auf der TV-Anzeige ist ausdrücklich ein Zuschauer-Link.
    // Normale Einladungslinks bleiben unverändert und führen zum Mitspielen.
    profile = { name: "Zuschauer" };
    saveProfile(profile);
    $("profile-name").value = profile.name;
    joinConfirmationRequired = false;
    showToast("TV-Einladung erkannt. Du trittst als Zuschauer bei.");
    if (service && connected) {
      void joinRoomByCode(normalized, { viewer: true });
    } else {
      void initializeOnline();
    }
    return;
  }

  joinConfirmationRequired = true;
  $("detected-room-code").textContent = normalized;
  const nameInput = $("join-display-name");
  // Jede normale Einladung braucht eine bewusste Namenseingabe.
  nameInput.value = "";
  nameInput.setCustomValidity("");
  showDialog("confirm-join-dialog");
  requestAnimationFrame(() => nameInput.focus());
}

async function ensureJsQrLibrary() {
  if (typeof window.jsQR === "function") return window.jsQR;
  if (!jsQrLibraryPromise) {
    jsQrLibraryPromise = new Promise((resolve, reject) => {
      const script = document.createElement("script");
      script.src = new URL("./vendor/jsQR.js", import.meta.url).href;
      script.async = true;
      script.onload = () => {
        if (typeof window.jsQR === "function") resolve(window.jsQR);
        else reject(new Error("Der lokale QR-Scanner wurde geladen, stellt aber keine Erkennungsfunktion bereit."));
      };
      script.onerror = () => reject(new Error("Der lokale QR-Scanner konnte nicht geladen werden."));
      document.head.append(script);
    }).catch(error => {
      jsQrLibraryPromise = null;
      throw error;
    });
  }
  return jsQrLibraryPromise;
}

async function startScanner() {
  lastRejectedQr = "";
  if (!navigator.mediaDevices?.getUserMedia) {
    $("scanner-status").textContent = "Dieser Browser bietet keinen Kamerazugriff. Du kannst unten den Raumcode eingeben.";
    showDialog("scanner-dialog");
    return;
  }
  showDialog("scanner-dialog");
  $("scanner-status").textContent = "Kamera wird gestartet …";
  try {
    scannerStream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: { facingMode: { ideal: "environment" }, width: { ideal: 1280 }, height: { ideal: 720 } }
    });
    const video = $("scanner-video");
    video.srcObject = scannerStream;
    await video.play();
    scannerDetector = "BarcodeDetector" in window ? new BarcodeDetector({ formats: ["qr_code"] }) : null;
    if (!scannerDetector && typeof window.jsQR !== "function") {
      $("scanner-status").textContent = "QR-Scanner wird geladen …";
      await ensureJsQrLibrary();
    }
    if (!scannerDetector && typeof window.jsQR !== "function") {
      throw new Error("QR-Erkennung ist in diesem Browser nicht verfügbar.");
    }
    scannerRunning = true;
    $("scanner-status").textContent = "Kamera aktiv – QR-Code in den Rahmen halten.";
    scanFrame();
  } catch (error) {
    console.warn("Kamerazugriff oder QR-Scanner fehlgeschlagen:", error);
    $("scanner-status").textContent = error?.name === "NotAllowedError"
      ? "Kamerazugriff wurde nicht erlaubt. Du kannst unten den Raumcode manuell eingeben."
      : (error?.message || "Kamera oder QR-Scanner konnte nicht gestartet werden. Du kannst unten den Raumcode manuell eingeben.");
    stopScanner(false);
  }
}

async function scanFrame() {
  if (!scannerRunning) return;
  const video = $("scanner-video");
  if (video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA && video.videoWidth > 0) {
    const width = Math.min(video.videoWidth, 800);
    const height = Math.round(video.videoHeight * width / video.videoWidth);
    scannerCanvas.width = width;
    scannerCanvas.height = height;
    scannerContext.drawImage(video, 0, 0, width, height);
    try {
      let decoded = "";
      if (scannerDetector) {
        const results = await scannerDetector.detect(scannerCanvas);
        decoded = results?.[0]?.rawValue || "";
      } else if (window.jsQR) {
        const image = scannerContext.getImageData(0, 0, width, height);
        decoded = window.jsQR(image.data, width, height, { inversionAttempts: "attemptBoth" })?.data || "";
      }
      if (decoded) {
        const code = extractRoomCode(decoded);
        if (code) {
          stopScanner(true);
          askJoinConfirmation(decoded);
          return;
        }
        if (decoded !== lastRejectedQr) {
          lastRejectedQr = decoded;
          $("scanner-status").textContent = "QR-Code erkannt, aber keine Eisstock-Einladung. Bitte den QR-Code aus dem Eisstock-Raum scannen.";
        }
      }
    } catch (error) {
      console.debug("QR-Scanversuch fehlgeschlagen:", error);
    }
  }
  scannerFrame = requestAnimationFrame(scanFrame);
}

function stopScanner(close = false) {
  scannerRunning = false;
  if (scannerFrame) cancelAnimationFrame(scannerFrame);
  scannerFrame = 0;
  if (scannerStream) scannerStream.getTracks().forEach(track => track.stop());
  scannerStream = null;
  const video = $("scanner-video");
  video.pause();
  video.srcObject = null;
  if (close) closeDialog("scanner-dialog");
}

async function enterTvMode() {
  if (!roomCode) return;
  const url = inviteUrl(roomCode, true);
  const opened = window.open(url, "_blank");
  if (!opened) showToast("Der Browser hat das neue Fenster blockiert. Bitte Pop-ups für diese Seite erlauben.");
  else opened.opener = null;
}

function exitTvMode() {
  if (!tvMode) return;
  try { wakeLock?.release(); } catch { /* ignorieren */ }
  wakeLock = null;

  const destination = new URL(location.href);
  destination.searchParams.delete("tv");
  destination.searchParams.delete("viewer");
  if (roomCode) destination.searchParams.set("join", roomCode);
  else destination.searchParams.delete("join");

  if (isRoomOwner() && roomCode) {
    session = { roomCode };
    saveSession(session);
    const ownName = cleanPlayerName(currentMember()?.name);
    if (ownName) {
      profile = { name: ownName };
      saveProfile(profile);
    }
  } else if (roomCode) {
    destination.searchParams.set("viewer", "1");
  }
  destination.hash = "";
  location.replace(destination.toString());
}

async function toggleFullscreen() {
  try {
    const currentFullscreen = document.fullscreenElement || document.webkitFullscreenElement;
    if (currentFullscreen) {
      if (document.exitFullscreen) await document.exitFullscreen();
      else if (document.webkitExitFullscreen) document.webkitExitFullscreen();
      else showToast("Vollbild kann in diesem Browser nur mit Esc beendet werden.");
    } else if (document.documentElement.requestFullscreen) {
      await document.documentElement.requestFullscreen();
      try { await screen.orientation?.lock?.("landscape"); } catch { /* Nicht von allen Geräten unterstützt. */ }
      await requestWakeLock();
    } else if (document.documentElement.webkitRequestFullscreen) {
      document.documentElement.webkitRequestFullscreen();
      await requestWakeLock();
    } else {
      showToast("Vollbild wird von diesem Browser nicht unterstützt.");
    }
  } catch (error) {
    showToast("Vollbild konnte nicht aktiviert werden. Bitte Browser-Einstellung prüfen.");
  }
}

async function requestWakeLock() {
  if (!tvMode || !navigator.wakeLock?.request) return;
  try { wakeLock = await navigator.wakeLock.request("screen"); } catch { wakeLock = null; }
}

function exportResultImage() {
  const canvas = document.createElement("canvas");
  canvas.width = 1600;
  canvas.height = 900;
  const context = canvas.getContext("2d");
  const gradient = context.createLinearGradient(0, 0, 1600, 900);
  gradient.addColorStop(0, appearance.backgroundColor || "#0b1118");
  gradient.addColorStop(1, "#172635");
  context.fillStyle = gradient;
  context.fillRect(0, 0, canvas.width, canvas.height);
  const logo = $("brand-logo");
  if (logo?.complete && logo.naturalWidth && logo.naturalHeight) {
    // Das ganze PNG proportional in eine quadratische Fläche einpassen.
    const logoBox = { x: 90, y: 48, size: 78 };
    const scale = Math.min(logoBox.size / logo.naturalWidth, logoBox.size / logo.naturalHeight);
    const width = logo.naturalWidth * scale;
    const height = logo.naturalHeight * scale;
    const x = logoBox.x + (logoBox.size - width) / 2;
    const y = logoBox.y + (logoBox.size - height) / 2;
    context.drawImage(logo, x, y, width, height);
  }
  context.fillStyle = "#eaf4fb";
  context.font = "800 44px system-ui, sans-serif";
  context.fillText("Eisstock", 170, 100);
  context.fillStyle = "#91a6b6";
  context.font = "500 22px system-ui, sans-serif";
  context.fillText(roomCode ? `Raum ${roomCode}` : "Lokales Spiel", 92, 140);

  const panels = [
    { x: 90, color: settings.ca, name: settings.na, score: state.ga, points: state.pa },
    { x: 830, color: settings.cb, name: settings.nb, score: state.gb, points: state.pb }
  ];
  for (const panel of panels) {
    context.fillStyle = "#111e2a";
    context.strokeStyle = panel.color;
    context.lineWidth = 6;
    roundRect(context, panel.x, 215, 680, 500, 35);
    context.fill();
    context.stroke();
    context.fillStyle = panel.color;
    context.textAlign = "center";
    context.font = "800 48px system-ui, sans-serif";
    context.fillText(panel.name, panel.x + 340, 310, 600);
    context.fillStyle = "#f5f8fb";
    context.font = "900 210px system-ui, sans-serif";
    context.fillText(String(panel.score), panel.x + 340, 535);
    context.fillStyle = "#9eafbd";
    context.font = "700 27px system-ui, sans-serif";
    context.fillText(`PUNKTE  ${panel.points}`, panel.x + 340, 625);
  }
  context.textAlign = "center";
  context.fillStyle = "#8fa5b5";
  context.font = "500 18px system-ui, sans-serif";
  context.fillText(new Date().toLocaleString("de-AT"), 800, 810);
  canvas.toBlob(blob => {
    if (!blob) return showToast("Bild konnte nicht erstellt werden.");
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `eisstock-${roomCode || "lokal"}-${Date.now()}.png`;
    link.click();
    URL.revokeObjectURL(url);
  }, "image/png");
}

function roundRect(context, x, y, width, height, radius) {
  context.beginPath();
  context.moveTo(x + radius, y);
  context.arcTo(x + width, y, x + width, y + height, radius);
  context.arcTo(x + width, y + height, x, y + height, radius);
  context.arcTo(x, y + height, x, y, radius);
  context.arcTo(x, y, x + width, y, radius);
  context.closePath();
}

function wireEvents() {
  $("settings-button").addEventListener("click", () => showSettings("general"));
  $("action-dialog-confirm").addEventListener("click", () => settleActionDialog(true));
  $("action-dialog-cancel").addEventListener("click", () => settleActionDialog(false));
  $("action-dialog-close").addEventListener("click", () => settleActionDialog(false));
  $("action-dialog").addEventListener("cancel", event => { event.preventDefault(); settleActionDialog(false); });
  $("confirm-join-dialog").addEventListener("cancel", () => {
    joinConfirmationRequired = false;
    pendingJoinCode = "";
    pendingJoinSwitchConfirmed = false;
    invitationPromptDismissed = Boolean(initialJoinCode);
  });
  $("setting-background-color").addEventListener("input", event => {
    appearance = { ...appearance, backgroundColor: event.target.value };
    applyAppearance();
  });
  $("setting-theme").addEventListener("change", event => {
    const theme = event.target.value === "light" ? "light" : "dark";
    appearance = { theme, backgroundColor: theme === "light" ? "#f2f5f9" : "#0b1118" };
    $("setting-background-color").value = appearance.backgroundColor;
    applyAppearance();
  });
  $("reset-background-color").addEventListener("click", () => {
    appearance = { ...appearance, backgroundColor: appearance.theme === "light" ? "#f2f5f9" : "#0b1118" };
    $("setting-background-color").value = appearance.backgroundColor;
    saveAppearance(appearance);
    applyAppearance();
  });
  $("new-game-button").addEventListener("click", newGame);
  document.querySelectorAll(".stock-button").forEach(button => {
    button.addEventListener("click", () => addStock(button.dataset.team, Number(button.dataset.count)));
  });
  $("undo-button").addEventListener("click", () => historyStep(-1));
  $("redo-button").addEventListener("click", () => historyStep(1));
  $("toggle-events-button").addEventListener("click", () => {
    const list = $("event-list");
    list.hidden = !list.hidden;
    $("toggle-events-button").textContent = list.hidden ? "Anzeigen" : "Ausblenden";
    $("toggle-events-button").setAttribute("aria-expanded", String(!list.hidden));
  });
  document.querySelectorAll("[data-close-dialog]").forEach(button => {
    button.addEventListener("click", () => {
      if (button.dataset.closeDialog === "confirm-join-dialog") {
        joinConfirmationRequired = false;
        pendingJoinCode = "";
        pendingJoinSwitchConfirmed = false;
        invitationPromptDismissed = Boolean(initialJoinCode);
      }
      closeDialog(button.dataset.closeDialog);
    });
  });
  document.querySelectorAll("[data-tab]").forEach(button => button.addEventListener("click", () => setSettingsTab(button.dataset.tab)));
  $("save-settings-button").addEventListener("click", saveSettingsAction);
  $("defaults-button").addEventListener("click", resetSettings);
  $("create-room-button").addEventListener("click", createOnlineRoom);
  $("online-retry-button").addEventListener("click", () => initializeOnline());
  $("online-diagnostics-button").addEventListener("click", runOnlineDiagnostics);
  $("pending-action-check-button").addEventListener("click", inspectPendingAction);
  $("pending-action-retry-button").addEventListener("click", retryPendingAction);
  $("pending-action-dismiss-button").addEventListener("click", discardPendingAction);
  const promptManualJoin = () => {
    const code = $("join-code-input").value.trim();
    if (!code) {
      showToast("Bitte zuerst den Raumcode eingeben.");
      $("join-code-input").focus();
      return;
    }
    askJoinConfirmation(code);
  };
  $("join-room-button").addEventListener("click", promptManualJoin);
  const normalizeCodeInput = event => {
    const value = event.target.value;
    if (!/^[A-Za-z0-9!_-]{8}$/.test(value)) event.target.value = value.toUpperCase().replace(/[^A-Z0-9]/g, "");
  };
  $("join-code-input").addEventListener("input", normalizeCodeInput);
  $("scanner-manual-code").addEventListener("input", normalizeCodeInput);
  $("join-code-input").addEventListener("keydown", event => { if (event.key === "Enter") promptManualJoin(); });
  $("join-display-name").addEventListener("keydown", event => {
    if (event.key === "Enter") {
      event.preventDefault();
      $("confirm-join-button").click();
    }
  });
  $("share-room-button").addEventListener("click", shareRoom);
  $("copy-room-code-button").addEventListener("click", copyRoomCode);
  $("copy-invite-link-button").addEventListener("click", async () => {
    if (roomCode) await copyText(inviteUrl(roomCode), "Einladungslink kopiert.");
  });
  $("copy-tv-link-button").addEventListener("click", copyTvInviteLink);
  $("tv-qr-fullscreen-checkbox").addEventListener("change", async event => {
    const enabled = event.target.checked;
    if (!roomCode || !service || !connected || !isRoomOwner() || meta.tvCodeVisible !== true) {
      event.target.checked = meta.tvQrFullscreenVisible === true;
      showToast("Nur die Spielleitung kann die QR-Anzeige im Vollbild ändern.");
      return;
    }
    event.target.disabled = true;
    try {
      await service.setMeta(roomCode, "tvQrFullscreenVisible", enabled);
      meta = { ...meta, tvQrFullscreenVisible: enabled };
      render();
      showToast(enabled ? "Der QR-Code bleibt auch im Vollbild sichtbar." : "Der QR-Code wird im Vollbild ausgeblendet.");
    } catch (error) {
      event.target.checked = meta.tvQrFullscreenVisible === true;
      reportOnlineError(error);
    } finally {
      event.target.disabled = !connected || !isRoomOwner() || meta.tvCodeVisible !== true;
    }
  });
  $("tv-code-visible-checkbox").addEventListener("change", async event => {
    const enabled = event.target.checked;
    if (!roomCode || !service || !connected || !isRoomOwner()) {
      event.target.checked = meta.tvCodeVisible === true;
      showToast("Nur die verbundene Spielleitung kann diese TV-Einstellung ändern.");
      return;
    }
    event.target.disabled = true;
    try {
      await service.setMeta(roomCode, "tvCodeVisible", enabled);
      meta = { ...meta, tvCodeVisible: enabled };
      render();
      showToast(enabled
        ? "Beitrittscode und QR-Code werden im TV-Modus angezeigt."
        : "Beitrittscode und QR-Code sind im TV-Modus ausgeblendet.");
    } catch (error) {
      event.target.checked = meta.tvCodeVisible === true;
      reportOnlineError(error);
    } finally {
      event.target.disabled = !connected || !isRoomOwner();
    }
  });
  $("show-qr-button").addEventListener("click", generateQr);
  $("save-room-title-button").addEventListener("click", saveRoomTitle);
  $("clear-archive-button").addEventListener("click", clearArchiveAction);
  $("tv-qr-button").addEventListener("click", generateQr);
  $("qr-share-button").addEventListener("click", shareRoom);
  $("scan-qr-button").addEventListener("click", startScanner);
  $("close-scanner-button").addEventListener("click", () => { stopScanner(); closeDialog("scanner-dialog"); });
  $("scanner-manual-join-button").addEventListener("click", () => {
    const code = extractRoomCode($("scanner-manual-code").value);
    if (code) { stopScanner(true); askJoinConfirmation(code); }
    else showToast("Bitte einen gültigen Raumcode eingeben.");
  });
  $("confirm-join-button").addEventListener("click", async () => {
    const name = cleanPlayerName($("join-display-name").value);
    if (!name) {
      showToast("Bitte gib einen Anzeigenamen oder Spitznamen ein.");
      $("join-display-name").focus();
      return;
    }
    const code = pendingJoinCode || $("detected-room-code").textContent;
    if (!code) {
      showToast("Der Einladungs-Raumcode fehlt. Bitte den QR-Code erneut scannen.");
      return;
    }
    profile = { name };
    saveProfile(profile);
    $("profile-name").value = name;
    $("confirm-join-button").disabled = true;
    if (joinInProgress) return;
    joinInProgress = true;
    try {
      joinConfirmationRequired = false;
      await joinRoomByCode(code, { viewer: false });
    } finally {
      joinInProgress = false;
      $("confirm-join-button").disabled = false;
    }
  });
  $("copy-invite-button").addEventListener("click", async () => {
    const text = $("share-text").value;
    try {
      await navigator.clipboard.writeText(text);
      closeDialog("share-dialog");
      showToast("Einladung kopiert.");
    } catch {
      $("share-text").focus();
      $("share-text").select();
      showToast("Text markieren und kopieren.");
    }
  });
  $("enable-advanced-button").addEventListener("click", enableAdvancedMode);
  $("pause-game-checkbox").addEventListener("change", event => togglePause(event.target.checked));
  $("transfer-owner-button").addEventListener("click", transferOwnership);
  $("role-list").addEventListener("change", event => {
    const uidValue = event.target.dataset.memberUid;
    const field = event.target.dataset.memberField;
    if (uidValue && field) changeMemberField(uidValue, field, event.target.value);
  });
  $("role-list").addEventListener("click", event => {
    const uidValue = event.target.dataset.removeMember;
    if (uidValue) removeRoomMember(uidValue);
  });
  $("leave-room-button").addEventListener("click", leaveRoom);
  $("delete-room-button").addEventListener("click", deleteCurrentRoom);
  $("tv-mode-button").addEventListener("click", enterTvMode);
  $("fullscreen-button").addEventListener("click", toggleFullscreen);
  $("tv-fullscreen-controls").addEventListener("click", toggleFullscreen);
  $("tv-exit-button").addEventListener("click", exitTvMode);
  $("tv-theme-button").addEventListener("click", toggleTvTheme);
  $("winner-new-game-button").addEventListener("click", () => { closeDialog("winner-dialog"); newGame(); });
  $("export-image-button").addEventListener("click", exportResultImage);
  $("print-button").addEventListener("click", () => window.print());
  $("profile-name").addEventListener("change", async event => {
    const name = cleanPlayerName(event.target.value);
    if (!name) return;
    profile = { name };
    saveProfile(profile);
    if (roomCode && service && connected && currentMember()) {
      try { await service.updateMember(roomCode, uid, { name }); } catch (error) { reportOnlineError(error); }
    }
  });
  document.addEventListener("fullscreenchange", updateFullscreenUi);
  document.addEventListener("webkitfullscreenchange", updateFullscreenUi);
  document.addEventListener("visibilitychange", async () => {
    if (!tvMode || document.visibilityState !== "visible") {
      try { await wakeLock?.release(); } catch { /* ignorieren */ }
      wakeLock = null;
      return;
    }
    await requestWakeLock();
  });
  window.addEventListener("online", () => showToast("Internetverbindung verfügbar – Synchronisierung läuft."));
  window.addEventListener("offline", () => showToast("Offline. Der Online-Raum bleibt bestehen."));
  window.addEventListener("beforeunload", () => {
    // Absichtlich KEIN remove(members/uid): Hintergrundbetrieb und kurze Trennungen
    // dürfen keine Mitgliedschaft beenden. Firebase setzt nur presence auf offline.
    stopScanner();
    try { wakeLock?.release(); } catch { /* ignorieren */ }
  });
}

async function boot() {
  document.body.classList.toggle("tv-mode", tvMode);
  // A normal invitation must not silently discard the room already open on
  // this browser. Restore it first so switching rooms can be confirmed and
  // the old membership can be cleaned up correctly. TV viewers stay separate.
  if (!tvMode && session.roomCode) {
    const savedCode = normalizeRoomCode(session.roomCode);
    if (/^(?:[A-Z0-9]{6,12}|[A-Za-z0-9!_-]{8})$/.test(savedCode)) {
      roomCode = savedCode;
      const cached = loadRoomCache(savedCode);
      if (cached?.state) state = normalizeState(cached.state);
      if (cached?.settings) settings = { ...DEFAULT_SETTINGS, ...cached.settings };
      if (cached?.meta) meta = cached.meta;
    } else {
      clearSession();
      session = { roomCode: "" };
    }
  }
  if (tvMode) {
    $("top-actions").hidden = true;
    $("tv-actions").hidden = false;
    profile = { name: "TV-Anzeige" };
    if (initialJoinCode) {
      state = createInitialState("tv-loading");
      settings = { ...DEFAULT_SETTINGS };
    }
  }
  wireEvents();
  render();
  if (!tvMode && initialJoinCode && !restoreSavedInviteRoom) {
    $("join-code-input").value = initialJoinCode;
    askJoinConfirmation(location.href);
  }
  if (tvMode) {
    try { await requestWakeLock(); } catch { /* optional */ }
  }
  await initializeOnline();
  render();
}

boot();

