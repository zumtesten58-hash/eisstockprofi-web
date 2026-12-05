import {
  applyStock,
  moveHistory,
  normalizeState,
  resetState
} from "./scoring.js";

export function getStateFingerprint(rawState) {
  const state = normalizeState(rawState);
  return JSON.stringify({
    gameId: state.gameId,
    updatedAt: state.updatedAt,
    score: [state.ga, state.pa, state.gb, state.pb, state.win],
    historyIndex: state.hIdx,
    activeHistory: state.history[state.hIdx] || null,
    eventIds: state.events.map(event => event?.id || "")
  });
}

export function createPendingAction({
  roomCode,
  uid,
  eventId,
  kind,
  baseState,
  actor,
  settings,
  timestamp,
  ...details
}) {
  if (!roomCode || !uid || !eventId || !baseState || !actor || !settings) {
    throw new Error("Die Wiederherstellungsdaten der Spielaktion sind unvollständig.");
  }
  if (!["stock", "history", "new-game"].includes(kind)) {
    throw new Error("Der Typ der Spielaktion ist ungültig.");
  }

  return {
    version: 1,
    roomCode,
    uid,
    eventId,
    kind,
    baseGameId: normalizeState(baseState).gameId,
    baseUpdatedAt: normalizeState(baseState).updatedAt,
    baseFingerprint: getStateFingerprint(baseState),
    actor: { uid: String(actor.uid || uid), name: String(actor.name || "Unbekannt").slice(0, 24) },
    settings: { ...settings },
    timestamp: Number.isFinite(timestamp) ? timestamp : Date.now(),
    createdAt: Date.now(),
    ...details
  };
}

export function classifyPendingAction(action, rawRemoteState) {
  if (!action || !rawRemoteState) {
    return { status: "unknown", canRetry: false, reason: "Der aktuelle Server-Spielstand ist nicht lesbar." };
  }

  const remoteState = normalizeState(rawRemoteState);
  const eventExists = remoteState.events.some(event => event?.id === action.eventId);
  if (eventExists || (action.kind === "new-game" && remoteState.gameId === action.newGameId)) {
    return { status: "applied", canRetry: false, reason: "Die Aktion ist bereits im Server-Spielstand enthalten." };
  }

  if (getStateFingerprint(remoteState) === action.baseFingerprint) {
    return { status: "not-applied", canRetry: true, reason: "Der Server-Spielstand ist unverändert. Die Aktion kann sicher mit derselben Aktions-ID erneut gesendet werden." };
  }

  return {
    status: "uncertain",
    canRetry: false,
    reason: "Der Server-Spielstand hat sich seit der offenen Aktion verändert. Eine erneute Buchung könnte einen Doppelpunkt oder eine falsche Korrektur verursachen."
  };
}

export function applyPendingAction(action, rawCurrentState) {
  const currentState = normalizeState(rawCurrentState);
  const classification = classifyPendingAction(action, currentState);

  if (classification.status === "applied") return currentState;
  if (!classification.canRetry) {
    const error = new Error(classification.reason);
    error.code = "PENDING_ACTION_CONFLICT";
    throw error;
  }

  if (action.kind === "stock") {
    return applyStock(
      currentState,
      action.team,
      action.count,
      action.settings,
      action.actor,
      action.eventId,
      action.timestamp
    );
  }

  if (action.kind === "history") {
    const next = moveHistory(
      currentState,
      action.direction,
      action.actor,
      action.eventId,
      action.timestamp,
      action.settings
    );
    if (!next) {
      const error = new Error("Diese Korrektur ist auf dem aktuellen Spielstand nicht mehr möglich.");
      error.code = "PENDING_ACTION_CONFLICT";
      throw error;
    }
    return next;
  }

  if (action.kind === "new-game") {
    return resetState(
      currentState,
      action.actor,
      action.eventId,
      action.newGameId,
      action.timestamp,
      action.settings
    );
  }

  throw new Error("Die gespeicherte Spielaktion kann nicht wiederhergestellt werden.");
}
