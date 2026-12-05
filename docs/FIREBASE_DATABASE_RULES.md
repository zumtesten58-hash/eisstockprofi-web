# Firebase Realtime Database Rules

## Verbindliche Quelldatei

Die einzige gepflegte Quelle für die Firebase-Realtime-Database-Regeln ist:

`firebase.database.rules.json`

Die Datei enthält den vollständigen JSON-Wrapper einschließlich des äußeren `rules`-Objekts. Änderungen müssen in genau dieser Datei vorgenommen und mit `tests/database-rules.test.js` im Firebase Emulator geprüft werden.

## Minimales Zugriffsmodell

- Global sind Lesen und Schreiben standardmäßig gesperrt.
- Nicht angemeldete Benutzer dürfen keine Räume lesen oder ändern.
- Ein angemeldeter Benutzer kann Raum-Metadaten und Teilnehmerliste lesen, um den Beitritt über einen Raumcode zu ermöglichen. Der vollständige Raum, Einstellungen, Spielstand, Präsenz und Archiv bleiben auf den aktuellen Besitzer und Mitglieder beschränkt.
- Raumcodes werden serverseitig auf die bekannten Formate geprüft.
- Ein neuer Raum kann nur angelegt werden, wenn `meta.ownerUid` und `meta.creatorUid` auf die angemeldete UID zeigen und die initiale Mitgliedschaft dieselbe UID als Besitzer enthält.
- Nur der ursprüngliche Ersteller kann den Raum über den vorgesehenen direkten Löschpfad entfernen. Für die Löschprüfung genügen die Metadaten; ein zusätzlicher Spielstand-Lesezugriff ist nicht erforderlich.
- Ein Teilnehmer kann seine eigene Mitgliedschaft anlegen oder verlassen. Besitzer und Stellvertretung verwalten andere Teilnehmer. Ein Teilnehmer kann sich nicht selbst hochstufen.
- Ein Besitzerwechsel ist nur als atomare Änderung von `meta.ownerUid`, der neuen Besitzerrolle und der bisherigen Besitzerrolle zulässig.
- Gemeinsame Spieleinstellungen darf nur die Spielleitung ändern.
- Im normalen Modus dürfen Mitglieder außer Zuschauern den Spielstand ändern.
- Im erweiterten Modus dürfen Spielleitung, Stellvertretung, Schiedsrichter, Punktezähler, Spieler und normale Mitglieder Punkte eintragen. Das entspricht der Berechtigungsprüfung in `js/app.js`.
- Korrekturen und neue Spiele sind im erweiterten Modus auf Spielleitung, Stellvertretung und Schiedsrichter beschränkt. Archiv-Einträge sind nur für berechtigte Rollen bei einem beendeten Spiel möglich.
- Pausierte Räume sperren Spielstandänderungen serverseitig.
- Zuschauer dürfen lesen, aber nicht schreiben.
- Die State-Validierung begrenzt Punktwerte, Spielverlauf, Ereignisanzahl und erlaubte Felder. Unbekannte Felder direkt am State-Root werden abgelehnt. Optionale Ereignis-Metadaten bleiben innerhalb einzelner Ereignisse kompatibel.
- Der Diagnosemarker liegt ausschließlich unter `state/diagnosticProbe/{UID}/{Diagnose-ID}`. Er ist kein allgemeines Freifeld am Spielstand.

## Transaktionen und doppelte Punkte

- Vor `runTransaction()` wartet `js/room.js` auf einen aktiven Live-Listener zum aktuellen Spielstand und hält ihn während der Transaktion aktiv.
- Jede Spielaktion erhält eine eindeutige Aktions-ID.
- Die Wiederherstellungslogik prüft nach einer unklaren Antwort zuerst, ob diese Aktions-ID bereits im Serverzustand steht.
- Eine Wiederholung ist nur bei unverändertem Ausgangszustand mit derselben Aktions-ID zulässig. Bei verändertem oder nicht abrufbarem Serverzustand wird nicht blind erneut gebucht.

## Fehlerdiagnose

Unter **Optionen → Online-Raum → Verbindung & Rechte prüfen** werden Anmeldung, Datenbankverbindung, Metadaten, Mitgliedschaft, Spielstand-Lesen und ein kontrollierter Schreibtest geprüft.

Bei einem Schreibfehler zeigt ein eigenes Fehlerdialogfenster auf Desktop und Smartphone dieselben technischen Angaben:
- normalisierter Firebase-Fehlercode,
- betroffener Vorgang und Datenbankpfad,
- gekürzte Firebase-UID,
- lokal geladene Mitgliedschaft und Rolle,
- Übereinstimmung mit der Besitzer-UID,
- lokale Rollenfreigabe, Modus und Pausenstatus,
- Verbindungszustand, geladene Teilnehmerzahl und Spiel-ID,
- technische Firebase-Meldung sowie gegebenenfalls den Fehler einer Statusprüfung.

Ein lokaler Rollenstand ist kein Beweis für die Serverberechtigung. Bei `permission_denied` müssen daher die aktiven Firebase-Regeln und die serverseitige Mitgliedschaft geprüft werden.

## Regeln in Firebase veröffentlichen

1. Vor dem Ändern den vollständigen aktuell veröffentlichten Regelstand aus Firebase sichern.
2. Den vollständigen Inhalt von `firebase.database.rules.json` aus dem geprüften GitHub-Commit kopieren.
3. Firebase Console → Projekt `eisstock-live` → Realtime Database → **Rules** öffnen.
4. Den vorhandenen Inhalt vollständig ersetzen und **Publish / Veröffentlichen** auswählen.
5. Die veröffentlichten Regeln erneut auslesen und mit der GitHub-Datei vergleichen.
6. Erst danach die Online-Diagnose in einem Test-Raum ausführen und einen Punkte-Eintrag mit Besitzer, Schiedsrichter, Punktezähler und Spieler prüfen.

**Wichtig:** Ein erfolgreicher GitHub-Test veröffentlicht die Regeln nicht automatisch in Firebase. Die veröffentlichte Datenbankkonfiguration muss separat kontrolliert werden.
