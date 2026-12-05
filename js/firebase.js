import { getApps, initializeApp } from "https://www.gstatic.com/firebasejs/13.4.0/firebase-app.js";
import {
  browserLocalPersistence,
  indexedDBLocalPersistence,
  getAuth,
  onAuthStateChanged,
  setPersistence,
  signInAnonymously
} from "https://www.gstatic.com/firebasejs/13.4.0/firebase-auth.js";
import { getDatabase } from "https://www.gstatic.com/firebasejs/13.4.0/firebase-database.js";

// Der Web-API-Key ist kein Datenbank-Passwort. Der eigentliche Zugriffsschutz
// muss in Firebase Realtime Database Security Rules eingerichtet werden.
export const firebaseConfig = {
  apiKey: "AIzaSyB6J-4EwyyxuvL8L4kJsfLYBwhnd0xOX2U",
  authDomain: "eisstock-live.firebaseapp.com",
  projectId: "eisstock-live",
  databaseURL: "https://eisstock-live-default-rtdb.europe-west1.firebasedatabase.app"
};

export async function connectFirebase({ viewer = false } = {}) {
  // Das TV-Fenster erhält eine eigene anonyme Identität, getrennt vom normalen
  // Browser-Login. Sie bleibt auf diesem Gerät stabil, ist aber keine Benutzerregistrierung.
  const appName = viewer ? "eisstock-tv-viewer" : "[DEFAULT]";
  const existingApp = getApps().find(item => item.name === appName);
  const app = existingApp || (viewer
    ? initializeApp(firebaseConfig, appName)
    : initializeApp(firebaseConfig));
  const auth = getAuth(app);
  // IndexedDB ist für installierte iOS-Web-Apps und normale Browser-Sitzungen
  // die bevorzugte dauerhafte Speicherung. Falls Safari/Privatmodus IndexedDB
  // blockiert, bleibt localStorage als kompatibler Fallback verfügbar.
  try {
    await setPersistence(auth, indexedDBLocalPersistence);
  } catch (error) {
    console.warn("IndexedDB-Login-Speicherung nicht verfügbar; verwende localStorage:", error);
    await setPersistence(auth, browserLocalPersistence);
  }

  // Erst die Wiederherstellung aus browserLocalPersistence abwarten.
  // Andernfalls kann currentUser vor dem Abschluss der Initialisierung noch
  // null sein und unnötig eine neue anonyme UID erzeugt werden.
  const waitForInitialAuthState = () => {
    if (typeof auth.authStateReady === "function") return auth.authStateReady();
    return new Promise((resolve, reject) => {
      let unsubscribe = () => {};
      unsubscribe = onAuthStateChanged(
        auth,
        () => { unsubscribe(); resolve(); },
        error => { unsubscribe(); reject(error); }
      );
    });
  };

  await waitForInitialAuthState();
  if (!auth.currentUser) {
    await signInAnonymously(auth);
    await waitForInitialAuthState();
  }

  if (!auth.currentUser) {
    throw new Error("Die anonyme Anmeldung konnte nicht abgeschlossen werden.");
  }
  return {
    app,
    auth,
    db: getDatabase(app),
    uid: auth.currentUser.uid
  };
}

