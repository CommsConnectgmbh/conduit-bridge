# Bridge 3.12.0 · Prüfstand

Basis ist die ausgelieferte 3.10.4 (`1890b5a`). Der Prüfstand umfasst den lokalen Briefingpfad, die Eigentümerbindung von Automationsläufen und den Nachweis gespeicherter Claude-Antworten vor Rückfragen.

| Beleg | Abdeckung |
| --- | --- |
| [Lokaler Transport](test/isolated-local.test.mjs) | Modell- und Cloud-Prüfung auf derselben TCP-Verbindung wie der Prompt, Abbruch, Frist, leere oder abgebrochene Antwort |
| [Briefing und Chat-Bindung](test/local-briefing.test.mjs), [WebSocket](test/integration/automations.test.mjs) | Synthetischer lokaler Lauf, abgelehnte Rückfragen und Prüfung gespeicherter Claude-Antworten mit Unicode-Leerraum |
| [Ersatzpfad der App](test/local-briefing-fallback.test.mjs) | Gesperrtes Claude-Briefing samt Konnektor bei lokaler Historie oder Schalter, bisheriger App-Pfad für Bestandsnutzer ohne lokale Historie |
| [Automationsläufe](test/automations.test.mjs) | Gleiche Automations-ID für zwei Konten, getrennte Slots und Zustellziele, Retry, offene Zustellung, Meldung, Neuversand und Kontowechsel während Collect und Modelllauf |
| [Upgrade](test/release-upgrade.test.mjs) | Synthetische Datenbank aus 3.10.4, Verlauf ohne doppelten Tageslauf, gesperrte Altzeilen bei unklarer Herkunft, Datenbankzugriff mit 3.10.4 und signierte Vorwärtskorrektur |

Ein verknüpfter geplanter Chat mit derselben Automations-ID belegt den Eigentümer einer Altzeile. Bei jedem Laden einer gültigen Konfiguration werden Altzeilen ohne vorhandenen Chat übernommen, wenn mindestens ein gespeichertes Konto-Indiz vorliegt und alle gespeicherten sowie bekannten Konto-Indizien denselben konfigurierten Eigentümer ergeben. Unklare Altzeilen bleiben erhalten und gesperrt. 3.10.4 kann das erweiterte SQLite-Schema mit einer für diese Version gültigen Konfiguration öffnen und beschreiben. Die Eigentümertrennung setzt den neuen Laufzeitcode voraus.

Die frühen Sandbox-Listenerfehler gehören zu einem überholten Prüfstand. Im aktuellen `node --test`-Lauf bestanden die Eigentümer-, Upgrade-, Unicode- und Fallback-Tests. Die Sandbox blockierte weiterhin Loopback. Die lokalen TCP-Transporttests wurden übersprungen und die WebSocket-Integration brach beim Start ihres gemeinsamen Listeners mit `listen EPERM` ab.

Offen sind der Loopback- und WebSocket-Beleg außerhalb der Sandbox sowie der Probelauf gegen einen vertrauenswürdigen Ollama-Dienst mit synthetischen Eingaben. Das endgültige Releasepaket wird separat gebaut und geprüft.
