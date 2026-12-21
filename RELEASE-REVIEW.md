# Bridge 3.12.0 · Prüfstand

Basis ist die ausgelieferte 3.10.4 (`1890b5a`). Dieser Worktree enthält die Korrekturen für den lokalen Briefingpfad.

| Beleg | Abdeckung |
| --- | --- |
| [Lokaler Transport](test/isolated-local.test.mjs) | Modell- und Cloud-Prüfung auf derselben TCP-Verbindung wie der Prompt, Abbruch, Frist, leere oder abgebrochene Antwort |
| [Briefing und Chat-Bindung](test/local-briefing.test.mjs), [WebSocket](test/integration/automations.test.mjs) | Synthetischer lokaler Lauf, abgelehnte Rückfragen, Claude-Herkunft auf Datenbankebene |
| [Ersatzpfad der App](test/local-briefing-fallback.test.mjs) | Gesperrtes Claude-Briefing samt Konnektor bei lokaler Historie oder Schalter, bisheriger App-Pfad für Bestandsnutzer ohne lokale Historie |
| [Upgrade](test/release-upgrade.test.mjs) | Synthetischer Upgrade- und Wiederanlaufbeleg ab 3.10.4 mit eigens erzeugtem Testschlüssel |

Mit `node --test` bestanden 103 Tests. Acht Loopback-Tests wurden übersprungen und drei Integrationsfälle brachen beim Start des gemeinsamen Listeners mit `listen EPERM` ab. Die Fallback-Sperrfälle schlugen am vorherigen Worktree-Stand fehl. Die Positivkontrolle für bisherige App-Briefings bestand an beiden Ständen.

Offen sind der Loopback- und WebSocket-Beleg außerhalb der Sandbox sowie der Probelauf gegen einen vertrauenswürdigen Ollama-Dienst mit synthetischen Eingaben. Das endgültige Releasepaket wird separat gebaut und geprüft.
