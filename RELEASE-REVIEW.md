# Bridge 3.12.0 · Prüfstand

Basis ist die ausgelieferte 3.10.5 (`2a635c3`).

- [Lokaler Transport](test/isolated-local.test.mjs) prüft mit synthetischen Eingaben das Modell, die Cloud-Sperre auf derselben TCP-Verbindung wie den Prompt und den Abbruch bei fehlerhaften Antworten.
- [Briefing und Cloud-Prüfung](test/local-briefing.test.mjs), [Dateiwechsel und Ersatzpfad](test/local-briefing-fallback.test.mjs) sowie [WebSocket](test/integration/automations.test.mjs) decken lokale Läufe, laufende Konfigurationswechsel und Rückfragen ab.
- [Upgrade](test/release-upgrade.test.mjs) prüft das Schema und erhaltene Altzeilen mit einer synthetischen Datenbank aus 3.10.5.

Der Test mit einem vertrauenswürdigen Ollama-Dienst, der vollständige Loopback- und WebSocket-Beleg und die Prüfung des Releasepakets bleiben separat.
