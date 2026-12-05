# Firebase Realtime Database Rules

## Verbindliche Quelldatei

Die einzige gepflegte Quelle für die Firebase-Realtime-Database-Regeln dieses Projekts ist:

`firebase.database.rules.json`

Die Datei enthält bereits den vollständigen JSON-Wrapper `{"rules": ...}`. Für die Firebase Console wird die **gesamte Datei unverändert** kopiert – nicht nur der innere `rules`-Block.

Die Tests unter `tests/database-rules.test.js` laden genau diese Datei. Änderungen an den Regeln werden damit vor Veröffentlichung im Firebase Database Emulator geprüft.

## Regeln manuell in Firebase veröffentlichen

1. Im GitHub-Projekt die Datei `firebase.database.rules.json` öffnen.
2. Den vollständigen Dateiinhalt kopieren.
3. In der Firebase Console das Projekt `eisstock-live` öffnen.
4. **Realtime Database → Rules** öffnen.
5. Den bisherigen Inhalt vollständig durch den kopierten JSON-Inhalt ersetzen.
6. **Publish / Veröffentlichen** auswählen.

Danach verwendet Firebase denselben Regelstand, der im Repository liegt und in CI getestet wird.

## Sicherheitsmodell

- Nicht angemeldete Nutzer dürfen keine Räume lesen oder ändern.
- Ein Raum kann nur von seinem ursprünglichen Ersteller erstellt und gelöscht werden (mit den vorhandenen Legacy-Ausnahmen).
- Teilnehmer dürfen nur ihre eigene Mitgliedschaft anlegen/verlassen; Spielleitung und Stellvertretung verwalten Rollen.
- Zuschauer dürfen den Spielstand nicht verändern.
- Im erweiterten Modus dürfen Spieler und Punktezähler gültige Stock-Einträge schreiben; Korrektur- und Verwaltungsrechte bleiben bei Spielleitung, Stellvertretung und Schiedsrichter.
- Pausierte Räume sperren Punkteänderungen.
- Einstellungen bleiben der Spielleitung vorbehalten.
- Archiv-Einträge sind nur für berechtigte Teilnehmer eines beendeten Spiels möglich.
- Die eigentlichen Spielstandfelder werden auf Typen und vernünftige Wertebereiche geprüft. Ereignis-Metadaten bleiben bewusst flexibel, damit neue optionale Felder keine gültigen Punktebuchungen blockieren.
- Die Regeln spielen keine Ereignisse serverseitig nach und sind kein Schutz vor absichtlicher Spielstandsmanipulation durch einen modifizierten Client. Sie sichern Raumzugang, Mitgliedschaft, Rollen, Zuschauer-Sperre und Pausenstatus.

## Wartungsregel

Wenn künftig neue Felder direkt am State-Root, an Mitgliedern, Einstellungen oder Metadaten ergänzt werden, muss zuerst geprüft werden, ob die jeweilige Validierung erweitert werden muss. Optionale Ereignis-Metadaten können dagegen ergänzt werden, solange sie die vorhandenen Berechtigungsprüfungen nicht umgehen.

**Wichtig:** Ein grüner GitHub-Test veröffentlicht die Regeln nicht automatisch in Firebase. Die manuelle Veröffentlichung oben bleibt erforderlich.
