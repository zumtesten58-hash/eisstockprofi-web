# Firebase Realtime Database Rules

## Verbindliche Quelldatei

Die einzige gepflegte Quelle für die Firebase-Realtime-Database-Regeln ist:

`firebase.database.rules.json`

Die Datei enthält den vollständigen JSON-Wrapper einschließlich des äußeren `rules`-Objekts. Änderungen werden im Firebase Emulator mit `tests/database-rules.test.js` geprüft.

## Zugriffsmodell

- Global sind Lesen und Schreiben standardmäßig gesperrt.
- Nicht angemeldete Benutzer dürfen keine Räume lesen oder ändern.
- Angemeldete Benutzer dürfen Metadaten und Teilnehmerliste lesen, um den Raumcode zu prüfen und beizutreten. Den vollständigen Raumknoten dürfen die aktuelle Spielleitung und normale Mitglieder lesen; Zuschauer erhalten nur die ausdrücklich freigegebenen Live-Daten.
- Einstellungen, Spielstand und Präsenz bleiben auf Mitglieder beschränkt. Das Archiv ist für Zuschauer gesperrt.
- Nur die aktuelle Spielleitung darf die Raumbezeichnung in `meta.seriesName`, Teilnehmerrollen und Spielregeln ändern.
- Gemeinsame Spieleinstellungen, Teamnamen, Wertung, TV-Code-Sichtbarkeit und QR-Vollbildanzeige bleiben der Spielleitung vorbehalten.
- Ein Besitzerwechsel muss atomar erfolgen. Ein zweiter, unverbundener Besitzer ist nicht zulässig.

## Rollen im erweiterten Modus

| Rolle | Punkte | Korrektur | Neues Spiel | Pause / Regeln |
|---|---:|---:|---:|---:|
| Spielleitung | Ja | Ja | Ja | Ja |
| Spieler | Ja | Ja | Ja | Nein |
| Lightspieler | Ja | Nein | Nein | Nein |
| Zuschauer | Nein | Nein | Nein | Nein |

Neue Teilnehmer starten im erweiterten Modus automatisch als **Spieler**. Bereits vorhandene normale Teilnehmer werden beim Aktivieren des erweiterten Modus ebenfalls auf Spieler gesetzt. Im normalen Modus dürfen Mitglieder außer Zuschauern zählen, korrigieren und neue Spiele starten. **Lightspieler** ist die eingeschränkte Punkte-Rolle. Alte gespeicherte Rollen `deputy` und `referee` bleiben technisch lesbar und verhalten sich in der Oberfläche wie Spieler; Verwaltungs- und Pausenrechte liegen ausschließlich bei der aktuellen Spielleitung.

Die App setzt diese Gameplay-Rechte in der Oberfläche um. Die RTDB-Regeln sichern insbesondere den Zugang, die Mitgliedschaft, Zuschauer-Sperre und Pausenstatus. Sie spielen nicht jede Ereignisfolge serverseitig nach und sind daher kein Schutz vor einem absichtlich modifizierten Client.

## Spielarchiv

Abgeschlossene Spiele werden nach einem Sieg automatisch im Archiv gespeichert. Dafür gibt es keine eigene Teilnehmerrolle und keine manuelle Archiv-Übernahme. Das Archiv behält höchstens die 20 neuesten Spiele. Sobald die Spielleitung mit dem Raum verbunden ist, werden ältere Einträge automatisch entfernt. Lokal gespeicherte Archive sind ebenfalls auf 20 Spiele begrenzt.
Nur die Spielleitung kann das gesamte Archiv zusätzlich manuell leeren. Dabei bleiben ein laufendes Spiel und der aktuelle Spielstand unverändert. Spieldauern über acht Stunden werden als möglicherweise durch Leerlauf verursachte Laufzeit nicht in die Durchschnittsdauer aufgenommen.

## TV-QR-Code und Beitritt

- Ein normaler Einladungslink oder QR-Code für den Raum führt zum normalen Beitritt als Spieler.
- Der QR-Code, der in der TV-Anzeige eingeblendet wird, enthält zusätzlich die Kennzeichnung für einen schreibgeschützten Zuschauerbeitritt.
- Die Spielleitung kann die Anzeige von Beitrittscode und QR-Code im TV-Modus ein- oder ausschalten.
- Standardmäßig wird der QR-Code im TV-Vollbild ausgeblendet. Eine zweite, separate Option erlaubt der Spielleitung, ihn auch im Vollbild sichtbar zu lassen.
- Die TV-Vollbildoption kann nur aktiviert werden, wenn die normale TV-Code-Anzeige freigegeben ist.

## Transaktionen und doppelte Punkte

- Vor `runTransaction()` wartet `js/room.js` auf einen aktiven Live-Listener zum aktuellen Spielstand und hält ihn während der Transaktion aktiv.
- Jede Spielaktion erhält eine eindeutige Aktions-ID.
- Nach einer unklaren Antwort prüft die App zuerst, ob diese Aktions-ID bereits im Serverzustand steht.
- Eine Wiederholung ist nur bei unverändertem Ausgangszustand mit derselben Aktions-ID zulässig.
- Während eine normale Aktion läuft, bleibt die Wiederherstellung im Hintergrund. Eine sichtbare Meldung erscheint nur, wenn der Ausgang tatsächlich unklar bleibt.

## Verbindungsdiagnose

Der Statuspfad `.info/connected` ist ein spezieller RTDB-Statuspfad. Die App liest ihn mit `onValue()`, nicht mit einem normalen `get()`-Aufruf. Die Diagnose prüft außerdem Anmeldung, Raum-Metadaten, eigene Mitgliedschaft, Spielstand-Lesen und das tatsächliche Transaktions-Schreibrecht.

## Regeln in Firebase veröffentlichen

1. Den vollständigen aktuell veröffentlichten Regelstand aus Firebase sichern.
2. Den vollständigen Inhalt von `firebase.database.rules.json` aus dem geprüften GitHub-Commit kopieren.
3. Firebase Console → Projekt `eisstock-live` → Realtime Database → **Rules** öffnen.
4. Den vorhandenen Inhalt vollständig ersetzen und **Publish / Veröffentlichen** auswählen.
5. Die veröffentlichten Regeln erneut auslesen und mit der GitHub-Datei vergleichen.
6. Danach die Online-Diagnose und einen Punkte-Eintrag mit Spielleitung, Spieler und Lightspieler testen.

**Wichtig:** Ein erfolgreicher GitHub-Test veröffentlicht die Regeln nicht automatisch in Firebase. Die veröffentlichte Datenbankkonfiguration muss separat kontrolliert werden.
