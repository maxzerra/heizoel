# Heizöl-Preis

Kleine private Web-App fürs iPhone: Sie zeigt den günstigsten Heizölpreis (Quelle: esyoil.com) und schickt ihn zu einstellbaren Uhrzeiten als Mitteilung aufs Handy.

- `index.html`, `app.js`, `app.css`, `sw.js`: die App (über GitHub Pages)
- `scripts/heizoel.py`: holt den Preis und verschickt die Mitteilungen
- `.github/workflows/heizoel.yml`: läuft alle 10 Minuten automatisch
- `data/prices.json`: Preisverlauf (schreibt das Skript)

Einstellungen (`HEIZOEL_CONFIG`) und verbundene Handys (`HEIZOEL_PUSH`) speichert die App als GitHub-Variablen. Der geheime Push-Schlüssel liegt als Secret `VAPID_PRIVATE_KEY` bei GitHub.
