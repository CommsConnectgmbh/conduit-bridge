# Freigabeprüfung Bridge 3.12.0

Arbeitsstand im Zweig `release/local-briefing-3.12.0`. Testdaten und Signaturschlüssel im Upgrade-Test sind eigens erzeugt. Die Release-Version bleibt 3.12.0. Der Paketbau liefert weder diese Datei noch die Tests und das Diagnose-Skript aus.

## Fable

1. **Start nach dem Upgrade und Rückweg · blockierend.** behoben durch: `test/release-upgrade.test.mjs` führt `src/db.mjs` und `src/automations.mjs` aus Bridge-Commit `1890b5a` aus, baut das aktuelle Paket, installiert es per `checkAndStage` und startet die Phase-4-Logik in einem neuen Prozess. Der Test prüft die neuen Spalten, Laufstatus, Chats und die Weiterinstallation über eine höhere Testversion. `test/integration/automations.test.mjs` ergänzt den HTTP-Start und eine erfolgreiche WebSocket-Rückfrage mit dem historischen Chat. Dieser Teil ist in der Sandbox wegen `listen EPERM` offen. Der Rückweg steht in `docs/ENTERPRISE.md`.
2. **Engine-Sperre in beiden Richtungen und unbelegte Claude-Herkunft · blockierend.** behoben durch: Regressionstests für fehlende Engine und Claude → lokal ohne Sammlung, Connector oder Modellaufruf. Lokale Läufe behalten ihr gespeichertes Modell. Bei Chats prüft der Test auch den Fall eines leeren Claude-Platzhalters.
3. **Kontextüberlauf · blockierend.** behoben durch: Prüfung von `model_info["<architektur>.context_length"]` auf mindestens das angeforderte `num_ctx`, strengere Eingabekalkulation nach UTF-8-Bytes und Tests für unbekannte und zu kleine Modellfenster. `scripts/check-local-limits.mjs` verlangt die Rückgabe des ersten Kennworts und einen ausdrücklichen Kontextfehler bei absichtlich kleinem Fenster. Die Skriptpfade wurden mit einer Attrappe geprüft. Der Lauf gegen Ollama steht aus.
4. **Verhaltensänderungen ohne lokales Modell.** behoben durch: Versionshinweis in `docs/ENTERPRISE.md` zu offenen Altläufen, unbelegten Chats sowie ungültiger oder nicht lesbarer Konfiguration.
5. **Herkunft der Paketdateien.** behoben durch: direkter Vergleich der Git-Blobs und der Paketquellen im Abschnitt „Paketbeleg“.
6. **Vertrauensgrenze und Zustellung.** behoben durch: Betreiberhinweise zum vertrauenswürdigen Prozess am Loopback-Port, zur Cloud-Sperre samt Dienstneustart und zur externen Zustellung über `deliver`. Ein Negativlauf gegen einen echten Cloud-Verweis steht aus.
7. **App-Anzeige und Abbruch über die echte Verbindung.** behoben durch: für den App-Test stehen die erweiterten WebSocket-Regressionstests mit künstlichen Ollama-Antworten bereit. Die Sichtprüfung in der App, Abbruch und Frist über eine echte HTTP-Verbindung stehen aus.
8. **Durchgehender App-Beleg mit Browser, Docker und semver.** behoben durch: offen für die bindende App-Prüfung mit Browser. Docker-Installerprüfungen und semver-Warnung bleiben getrennte Aufgaben außerhalb dieses Bridge-Worktrees.
9. **Offene Scout-Punkte aus PR45.** behoben durch: Zuordnung zur separaten Scout-Freigabe. Die sechs Befunde gehören zur ausgelieferten 3.10.4 und liegen außerhalb dieses Auftrags.

## Astra

1. **Cloud-Sperre vor dem Versand · blockierend.** behoben durch: `GET http://127.0.0.1:11434/api/status` unmittelbar vor jedem Prompt. Nur `cloud.disabled === true` erlaubt den Versand. Der gemeinsame Modellpfad deckt Erstlauf, Wiederholung und Rückfrage ab. Tests belegen mit künstlichem HTTP, dass der Chat-POST bei aktiver Cloud oder unklarem Status ausbleibt und dass bei bestätigter Sperre geantwortet wird. Die echte Offline-Prüfung steht aus.
2. **Rückweg für aktualisierte Geräte · blockierend.** behoben durch: beidseitiger Test des zurückgesetzten Feeds mit 3.10.4 sowie anschließend `checkAndStage` mit einem signierten Paket der höheren Testversion 3.12.1. Mit `CONDUIT_LOCAL_BRIEFING=0` bleiben lokale und ungeklärte Läufe und Rückfragen gesperrt. Datenbank, Nachrichten und lokale Modellbindung bleiben erhalten. Die Anleitung beschreibt den Paket-Revert im App-Repo. Der Test simuliert den Feed, die Veröffentlichung selbst ist offen.
3. **Auswirkungen auf Bestandsdaten · blockierend.** behoben durch: Upgrade-Test mit wartenden und unterbrochenen manuellen und geplanten Läufen, einer begonnenen Zustellung und Chats mit und ohne gespeicherte Claude-Antwort. Er prüft den sichtbaren Fehlerstatus, neue manuelle Läufe und den Zustand der Zustellung ohne erneuten Versand. Die Fälle stehen im Versionshinweis.
4. **Kontoübergreifende Chat-Bindung · blockierend.** behoben durch: Eigentümer im Sammel-UPDATE und im Merkschlüssel und Abgleich mit dem Eigentümer des Chats bei Rückfragen. Der Test deckt zwei Konten mit derselben Automations-ID, Wechsel, Löschen der Konfiguration und Neustart ab und prüft, dass lokale Bindungen erhalten bleiben.
5. **Symbolischer Link ohne Ziel · blockierend.** behoben durch: Prüfung des Verzeichniseintrags mit `lstatSync`. Der Regressionstest aktiviert das App-Briefing und belegt, dass bei einem Link ohne Ziel weder Ersatzbriefing noch Connector oder Modell starten.
6. **Wirksame Kontextgrenze · blockierend.** behoben durch: Modellauskunft als Vorbedingung, strengere Eingabekalkulation und ein separater echter Ollama-Probelauf als Skript. Modelltests decken fehlendes und zu kleines Fenster sowie Eingabeüberlauf ab. Der Nachweis der wirksamen Grenze für echte Ollama-Versionen und Modelle steht aus.
7. **Git-Beweiskette und Geltungsbereich der Installation · blockierend.** behoben durch: Elterncommit, vollständige Pfadliste, SHA-256 und Signaturprüfung direkt aus den Git-Blobs, plus bytegleicher Neubau des vorigen Pakets. Die automatische Installation gilt für Bridges mit passender Update- und Neustartkonfiguration und im zulässigen Zeitfenster. Abschaltung, Meldemodus und Versionsbindung sind berücksichtigt. Siehe „Paketbeleg“.
8. **semver-Warnung und ausgelassene Docker-Prüfungen.** behoben durch: Zuordnung zu getrennten App- und Installeraufgaben, keine Änderungen daran in diesem Auftrag.

## Paketbeleg

App-Commit `a4411084d5447e5d677618e1f35422c297ff22d4`, direktes Elternobjekt `cb1e8f92024e6235d102ae896c0750a286954b17`. Vollständige Liste der Änderungen laut `git diff-tree --no-commit-id --name-status -r a441108`:

| Status | Git-Pfad | SHA-256 des Git-Blobs |
| --- | --- | --- |
| M | `public/bridge/v3/bridge.tar.gz` | `cca9a72cbc77ce56003047c08883a9b24fe5a2384feb4d54276236edeff89e39` |
| M | `public/bridge/v3/bridge.tar.gz.sig` | `93a2b4f01c1dcb4035d5cbd7696d8a1964bffbf854546388b7dcc027bd603010` |

Das Archiv aus `a441108` stimmt bytegenau mit dem Neubau aus dem historischen Bridge-Commit `e855582` überein. Das Archiv hat 395.232 Bytes. Die aus demselben App-Commit entnommene Signatur verifiziert dieses Archiv mit dem im Updater eingebauten öffentlichen Schlüssel. Alle 75 Dateien unter `src/` stimmen bytegenau mit `e855582` überein.

Das ausgelieferte 3.10.4-Archiv im Elterncommit hat SHA-256 `6a50b07060b3e2243809a101d50b807f96663299346c283f6b0969b76daa640f`. Sein Signaturblob hat SHA-256 `c8fac77edcb0b052a7deb5300a0a03678fa13e878fc067fdb13eee0887887d70` und verifiziert gegen denselben eingebauten Schlüssel. Alle 73 Dateien unter `src/` stimmen bytegenau mit `1890b5a` überein. In beiden Paketen stimmen Lockfile und Paketmetadaten mit den jeweiligen Quellen überein, beim Manifest mit der paketüblichen Auslassung der Entwicklungsabhängigkeiten.

Diese Werte belegen das historische Paketpaar der abgelehnten Prüfung. Für den korrigierten Stand liegt ein per Testschlüssel signierter Upgrade-Beleg vor. Das endgültig zu verteilende Archiv samt Signatur muss mit dem korrigierten Stand neu gebaut und geprüft werden.

## Teststand in der Sandbox

- `npm test`: 423 gemeldete Tests, davon 391 bestanden, 10 fehlgeschlagen, 13 abgebrochen und 9 übersprungen. Die 10 Fehler melden `listen EPERM` auf `127.0.0.1`. Der Lauf wurde nach 45 Sekunden beendet, weil weitere Socket-Suites auf ihre Einrichtung warteten. Die Zahlen bilden daher keinen vollständigen Testlauf ab.
- Separater Lauf ohne die Dateien mit zwingendem Loopback-Listener: 399 Tests, davon 394 bestanden und 5 übersprungen, 0 Fehler und 0 Abbrüche. Der Upgrade-Test und die in der Sandbox ausführbaren Regressionstests waren grün.
- `git diff --check` und die Syntaxprüfung des Ollama-Diagnose-Skripts sind grün. Es wurden keine echten Modell-CLIs gestartet.
