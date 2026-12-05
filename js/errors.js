const PERMISSION_DENIED_PATTERN = /PERMISSION_DENIED|permission_denied|permission-denied/i;
const NETWORK_ERROR_PATTERN = /network|offline|unavailable|disconnect|timeout/i;

export function annotateFirebaseOperation(error, operation, path) {
  const source = error instanceof Error ? error : new Error(String(error ?? "Unbekannter Fehler"));
  const wrapped = new Error(source.message || "Firebase-Vorgang fehlgeschlagen");
  wrapped.name = source.name || "FirebaseOperationError";
  wrapped.code = source.code || "";
  wrapped.firebaseOperation = operation || "Datenbankzugriff";
  wrapped.firebasePath = path || "";
  wrapped.cause = source;
  return wrapped;
}

export function sanitizeFirebasePath(value) {
  return String(value || "")
    .replace(/^rooms\/[^/]+/, "rooms/{Raumcode}")
    .replace(/\/members\/[^/]+(?=\/|$)/g, "/members/{UID}")
    .replace(/\/presence\/[^/]+(?=\/|$)/g, "/presence/{UID}");
}

export function getFirebaseErrorDetails(error, fallback = {}) {
  const original = error?.cause || error;
  const message = String(original?.message || error?.message || "Unbekannter Fehler");
  const explicitCode = String(error?.code || original?.code || "");
  // Realtime Database liefert permission_denied je nach SDK-/Plattformpfad
  // gelegentlich nur im Meldungstext statt in error.code.
  const code = explicitCode || (
    PERMISSION_DENIED_PATTERN.test(message) ? "PERMISSION_DENIED" :
    NETWORK_ERROR_PATTERN.test(message) ? "NETWORK_ERROR" :
    /not-found|not found/i.test(message) ? "NOT_FOUND" : ""
  );
  const operation = String(error?.firebaseOperation || fallback.operation || "Datenbankzugriff");
  const path = sanitizeFirebasePath(error?.firebasePath || fallback.path || "");

  const classification = PERMISSION_DENIED_PATTERN.test(`${code} ${message}`)
    ? "permission-denied"
    : NETWORK_ERROR_PATTERN.test(`${code} ${message}`)
      ? "network"
      : /not-found|not found/i.test(`${code} ${message}`)
        ? "not-found"
        : "other";

  const safeMessage = message
    .replace(/rooms\/[A-Za-z0-9!_-]+/g, "rooms/{Raumcode}")
    .replace(/members\/[A-Za-z0-9_-]+/g, "members/{UID}")
    .replace(/presence\/[A-Za-z0-9_-]+/g, "presence/{UID}")
    .slice(0, 500);

  return { code, message: safeMessage, operation, path, classification };
}
