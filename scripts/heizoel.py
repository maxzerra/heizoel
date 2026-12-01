#!/usr/bin/env python3
"""Heizöl-Preis-App: holt den günstigsten Heizölpreis und schickt ihn aufs Handy.

Läuft automatisch über GitHub Actions (siehe .github/workflows/heizoel.yml).

Aktionen (Umgebungsvariable AKTION):
  zeitplan      – prüft, ob eine eingestellte Uhrzeit ansteht, und schickt dann den Preis
  jetzt         – holt den Preis sofort und schickt ihn aufs Handy
  aktualisieren – holt den Preis sofort, ohne Benachrichtigung (für die App-Anzeige)

Einstellungen kommen aus der GitHub-Variable HEIZOEL_CONFIG (setzt die App),
die Handys für Benachrichtigungen aus der GitHub-Variable HEIZOEL_PUSH (setzt die App).
"""
from __future__ import annotations

import datetime as dt
import json
import os
import re
import subprocess
import sys
import time
from pathlib import Path
from zoneinfo import ZoneInfo

import requests

TZ = ZoneInfo("Europe/Berlin")
ROOT = Path(__file__).resolve().parent.parent
DATA = ROOT / "data"
PRICES_FILE = DATA / "prices.json"
STATE_FILE = DATA / "state.json"

DEFAULT_CONFIG = {
    "plz": "91472",
    "ort": "Ipsheim",
    "liter": 3000,
    "zeiten": ["10:00"],
    "aktiv": True,
}
LITER_MIN, LITER_MAX = 500, 30000
MAX_ZEITEN = 6
VORLAUF_MIN = 12          # so viele Minuten vor einer Uhrzeit darf ein Lauf schon "warten"
VERSPAETUNG_MAX_MIN = 120  # bis zu so viel später wird eine verpasste Nachricht noch geschickt
AUFFRISCHEN_STUNDEN = 3    # so oft wird der Preis für die App-Anzeige aufgefrischt (tagsüber)
VERLAUF_MAX = 400

ESYOIL_CALC = "https://www.esyoil.com/api/oil/calculate"
ESYOIL_TREND = "https://www.esyoil.com/api/oil/chart-data/jahresuebersicht/12"
HTTP_HEADERS = {
    "User-Agent": "Mozilla/5.0 (compatible; HeizoelPreisApp/1.0)",
    "Accept": "application/json",
}

IN_ACTIONS = os.environ.get("GITHUB_ACTIONS") == "true"
BRANCH = os.environ.get("GITHUB_REF_NAME") or "main"


# ---------------------------------------------------------------- Hilfen

def log(*args):
    print(*args, flush=True)


def jetzt() -> dt.datetime:
    override = os.environ.get("HEIZOEL_JETZT")  # nur für Tests
    if override:
        return dt.datetime.fromisoformat(override).astimezone(TZ)
    return dt.datetime.now(TZ)


def iso(d: dt.datetime) -> str:
    return d.astimezone(TZ).isoformat(timespec="seconds")


def parse_iso(s) -> dt.datetime | None:
    if not s or not isinstance(s, str):
        return None
    try:
        d = dt.datetime.fromisoformat(s.replace("Z", "+00:00"))
    except ValueError:
        return None
    if d.tzinfo is None:
        d = d.replace(tzinfo=TZ)
    return d.astimezone(TZ)


def euro(x: float) -> str:
    """1234.5 -> '1.234,50 €'"""
    s = f"{x:,.2f}".replace(",", "X").replace(".", ",").replace("X", ".")
    return f"{s} €"


def zahl(x: int) -> str:
    return f"{x:,}".replace(",", ".")


def lade_json(path: Path, default):
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (FileNotFoundError, json.JSONDecodeError):
        return default


def speichere_json(path: Path, data) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")


# ---------------------------------------------------------------- Einstellungen

ZEIT_RE = re.compile(r"^([01]\d|2[0-3]):([0-5]\d)$")


def lade_config() -> dict:
    cfg = dict(DEFAULT_CONFIG)
    raw = os.environ.get("HEIZOEL_CONFIG", "").strip()
    if raw:
        try:
            user = json.loads(raw)
            if isinstance(user, dict):
                cfg.update(user)
        except json.JSONDecodeError:
            log("Warnung: HEIZOEL_CONFIG ist kein gültiges JSON – nehme Standardwerte.")

    plz = str(cfg.get("plz", "")).strip()
    cfg["plz"] = plz if re.fullmatch(r"\d{5}", plz) else DEFAULT_CONFIG["plz"]
    try:
        liter = int(cfg.get("liter", DEFAULT_CONFIG["liter"]))
    except (TypeError, ValueError):
        liter = DEFAULT_CONFIG["liter"]
    cfg["liter"] = max(LITER_MIN, min(LITER_MAX, liter))
    zeiten = cfg.get("zeiten")
    if not isinstance(zeiten, list):
        zeiten = DEFAULT_CONFIG["zeiten"]
    cfg["zeiten"] = sorted({z for z in zeiten if isinstance(z, str) and ZEIT_RE.match(z)})[:MAX_ZEITEN]
    cfg["aktiv"] = bool(cfg.get("aktiv", True))
    return cfg


def lade_geraete() -> list[dict]:
    raw = os.environ.get("HEIZOEL_PUSH", "").strip()
    if not raw:
        return []
    try:
        subs = json.loads(raw)
    except json.JSONDecodeError:
        log("Warnung: HEIZOEL_PUSH ist kein gültiges JSON.")
        return []
    if isinstance(subs, dict):
        subs = [subs]
    gut = []
    for s in subs if isinstance(subs, list) else []:
        if (isinstance(s, dict) and isinstance(s.get("endpoint"), str)
                and isinstance(s.get("keys"), dict)
                and s["keys"].get("p256dh") and s["keys"].get("auth")):
            gut.append({"endpoint": s["endpoint"], "keys": {"p256dh": s["keys"]["p256dh"], "auth": s["keys"]["auth"]}})
    return gut


# ---------------------------------------------------------------- Preise holen

class PreisFehler(Exception):
    pass


def hole_preis(plz: str, liter: int) -> dict:
    params = {
        "zipcode": plz,
        "amount": liter,
        "unloadingPoints": 1,
        "deliveryTimes": "normal",
        "paymentTypes": "all",
        "products": "normal",
        "hoseLengths": "fortyMetre",
        "deliveryVehicles": "withTrailer",
    }
    letzter_fehler = "unbekannt"
    for versuch in range(3):
        if versuch:
            time.sleep(5 * versuch)
        try:
            r = requests.post(ESYOIL_CALC, params=params, headers=HTTP_HEADERS, timeout=30)
            if r.status_code != 200:
                letzter_fehler = f"Preisportal antwortet mit Status {r.status_code}"
                continue
            daten = r.json()
            angebote = []
            for o in daten.get("priceOffers") or []:
                try:
                    p100 = float(o["pricing"]["_100L"]["brutto"])
                    gesamt = float(o["pricing"]["total"]["brutto"])
                except (KeyError, TypeError, ValueError):
                    continue
                if 20 <= p100 <= 1000 and gesamt > 0:
                    angebote.append((p100, gesamt, o))
            if not angebote:
                letzter_fehler = "Für diese Postleitzahl/Menge gibt es gerade keine Angebote"
                continue
            p100, gesamt, o = min(angebote, key=lambda a: a[0])
            haendler = ((o.get("dealer") or {}).get("shortName") or (o.get("dealer") or {}).get("name") or "").strip()
            tage = (o.get("delivery") or {}).get("durationDays")
            return {
                "zeit": iso(jetzt()),
                "preis100": round(p100, 2),
                "gesamt": round(gesamt, 2),
                "liter": liter,
                "haendler": haendler,
                "lieferung_tage": tage if isinstance(tage, int) else None,
                "angebote": len(angebote),
            }
        except (requests.RequestException, ValueError) as e:
            letzter_fehler = f"Preisportal nicht erreichbar ({type(e).__name__})"
    raise PreisFehler(letzter_fehler)


def hole_trend() -> list | None:
    try:
        r = requests.get(ESYOIL_TREND, headers=HTTP_HEADERS, timeout=30)
        r.raise_for_status()
        werte = []
        for p in r.json().get("data") or []:
            d, v = p.get("date"), p.get("value")
            if isinstance(d, str) and isinstance(v, (int, float)):
                werte.append([d[:10], round(float(v), 2)])
        return werte or None
    except (requests.RequestException, ValueError) as e:
        log(f"Trend konnte nicht geladen werden: {type(e).__name__}")
        return None


# ---------------------------------------------------------------- Preise-Datei

def leere_preise() -> dict:
    return {"version": 1, "aktuell": None, "verlauf": [], "trend": None,
            "preis_fehler": None, "push_fehler": None, "letzte_nachricht": None}


def vergleich_mit_vortag(verlauf: list, neu: dict) -> dict | None:
    """Sucht den letzten Preis eines früheren Tages mit derselben Literzahl."""
    heute = parse_iso(neu["zeit"]).date()
    for e in reversed(verlauf):
        d = parse_iso(e.get("zeit"))
        if d and d.date() < heute and e.get("liter") == neu["liter"]:
            return {"diff": round(neu["preis100"] - e["preis100"], 2), "datum": d.date().isoformat()}
    return None


def trage_preis_ein(preise: dict, neu: dict) -> None:
    verlauf = preise.setdefault("verlauf", [])
    neu = dict(neu)
    neu["vergleich"] = vergleich_mit_vortag(verlauf, neu)
    eintrag = {k: neu[k] for k in ("zeit", "preis100", "gesamt", "liter")}
    # sehr kurz hintereinander abgerufene Preise ersetzen statt anhängen
    if verlauf:
        letzte = parse_iso(verlauf[-1].get("zeit"))
        if letzte and verlauf[-1].get("liter") == neu["liter"] and \
                (parse_iso(neu["zeit"]) - letzte) < dt.timedelta(minutes=20):
            verlauf.pop()
    verlauf.append(eintrag)
    del verlauf[:-VERLAUF_MAX]
    preise["aktuell"] = neu
    preise["preis_fehler"] = None


def trend_veraltet(preise: dict) -> bool:
    t = preise.get("trend") or {}
    return t.get("aktualisiert") != jetzt().date().isoformat()


def frische_trend_auf(preise: dict) -> None:
    if trend_veraltet(preise):
        werte = hole_trend()
        if werte:
            preise["trend"] = {"aktualisiert": jetzt().date().isoformat(),
                               "beschreibung": "Deutschland-Durchschnitt, € je 100 Liter (Quelle: esyoil)",
                               "werte": werte}


# ---------------------------------------------------------------- Benachrichtigung

def nachricht_text(p: dict) -> tuple[str, str]:
    titel = f"Heizöl: {euro(p['preis100'])} je 100 l"
    zeilen = [f"{zahl(p['liter'])} Liter kosten {euro(p['gesamt'])}"]
    v = p.get("vergleich")
    if v:
        diff = v["diff"]
        if abs(diff) < 0.005:
            zeilen.append("= Gleicher Preis wie gestern")
        elif diff < 0:
            zeilen.append(f"▼ {euro(abs(diff))} günstiger als gestern")
        else:
            zeilen.append(f"▲ {euro(diff)} teurer als gestern")
    if p.get("haendler"):
        zeilen.append(f"Günstigster Händler: {p['haendler']}")
    return titel, "\n".join(zeilen)


def sende(titel: str, text: str, geraete: list[dict]) -> tuple[int, str | None]:
    """Schickt die Nachricht an alle Handys. Gibt (Anzahl erfolgreich, Fehlertext) zurück."""
    erfolgreich, fehler = 0, []
    vapid_key = os.environ.get("VAPID_PRIVATE_KEY", "").strip()
    if geraete and not vapid_key:
        fehler.append("Geheimer Schlüssel VAPID_PRIVATE_KEY fehlt in GitHub")
    elif geraete:
        from py_vapid import Vapid
        from pywebpush import WebPushException, webpush
        vapid = Vapid.from_string(vapid_key)
        owner = (os.environ.get("GITHUB_REPOSITORY_OWNER") or "").lower()
        sub = f"https://{owner}.github.io" if owner else "mailto:heizoel-app@users.noreply.github.com"
        payload = json.dumps({"title": titel, "body": text, "url": "./"}, ensure_ascii=False)
        for i, g in enumerate(geraete, 1):
            try:
                # Apple verlangt eine kurze Gültigkeit des Anmelde-Tokens (exp), daher 1 Stunde
                webpush(subscription_info=g, data=payload, vapid_private_key=vapid,
                        vapid_claims={"sub": sub, "exp": int(time.time()) + 3600},
                        ttl=6 * 3600, headers={"Urgency": "high"}, timeout=30)
                erfolgreich += 1
                log(f"Benachrichtigung an Handy {i} geschickt.")
            except WebPushException as e:
                status = getattr(e.response, "status_code", None)
                log(f"Handy {i}: Zustellung fehlgeschlagen (Status {status}).")
                if status in (404, 410):
                    fehler.append("Handy-Verbindung abgelaufen – bitte in der App „Mitteilungen neu verbinden“ tippen")
                else:
                    fehler.append(f"Zustellung fehlgeschlagen (Status {status})")
            except Exception as e:  # noqa: BLE001 – niemals den ganzen Lauf abbrechen
                log(f"Handy {i}: Fehler {type(e).__name__}")
                fehler.append("Zustellung fehlgeschlagen")

    ntfy = os.environ.get("NTFY_TOPIC", "").strip()
    if ntfy:
        try:
            r = requests.post("https://ntfy.sh/", json={"topic": ntfy, "title": titel, "message": text,
                                                       "tags": ["fuelpump"]}, timeout=20)
            r.raise_for_status()
            erfolgreich += 1
            log("Benachrichtigung über ntfy geschickt.")
        except requests.RequestException as e:
            log(f"ntfy fehlgeschlagen: {type(e).__name__}")
            fehler.append("ntfy-Zustellung fehlgeschlagen")

    if not geraete and not ntfy:
        fehler.append("Noch kein Handy für Mitteilungen eingerichtet – in der App „Mitteilungen erlauben“ tippen")
    if erfolgreich:
        return erfolgreich, None
    return 0, fehler[0] if fehler else "Unbekannter Fehler"


# ---------------------------------------------------------------- Zeitplan

def faellige_termine(cfg: dict, state: dict, now: dt.datetime) -> list[tuple[dt.datetime, str]]:
    if not cfg["aktiv"] or not cfg["zeiten"]:
        return []
    gesendet = set(state.get("gesendet", []))
    seit = parse_iso(cfg.get("zeiten_geaendert"))
    kandidaten = []
    for tage in (-1, 0, 1):
        tag = now.date() + dt.timedelta(days=tage)
        for z in cfg["zeiten"]:
            h, m = map(int, z.split(":"))
            slot = dt.datetime(tag.year, tag.month, tag.day, h, m, tzinfo=TZ)
            key = f"{tag.isoformat()}T{z}"
            if key in gesendet:
                continue
            if slot - now > dt.timedelta(minutes=VORLAUF_MIN):
                continue
            if now - slot > dt.timedelta(minutes=VERSPAETUNG_MAX_MIN):
                continue
            if seit and slot < seit:
                continue
            kandidaten.append((slot, key))
    kandidaten.sort()
    if not kandidaten:
        return []
    erster = kandidaten[0][0]
    return [k for k in kandidaten if k[0] - erster <= dt.timedelta(minutes=2)]


# ---------------------------------------------------------------- Git (nur in GitHub Actions)

def git(*args, check=True):
    r = subprocess.run(["git", *args], cwd=ROOT, capture_output=True, text=True)
    if check and r.returncode != 0:
        raise RuntimeError(f"git {' '.join(args)} fehlgeschlagen: {r.stderr.strip()}")
    return r


def hole_neuesten_stand():
    if IN_ACTIONS:
        git("fetch", "--quiet", "origin", BRANCH)
        git("reset", "--quiet", "--hard", f"origin/{BRANCH}")


def lade_dateien() -> tuple[dict, dict]:
    preise = lade_json(PRICES_FILE, None) or leere_preise()
    for k, v in leere_preise().items():
        preise.setdefault(k, v)
    state = lade_json(STATE_FILE, None) or {}
    state.setdefault("gesendet", [])
    return preise, state


def speichere(aenderung, nachricht: str) -> None:
    """Wendet `aenderung(preise, state)` auf den neuesten Stand an und speichert (in Actions: commit + push)."""
    for versuch in range(6):
        hole_neuesten_stand()
        preise, state = lade_dateien()
        aenderung(preise, state)
        state["gesendet"] = state["gesendet"][-60:]
        speichere_json(PRICES_FILE, preise)
        speichere_json(STATE_FILE, state)
        if not IN_ACTIONS:
            return
        git("add", "data/prices.json", "data/state.json")
        if git("diff", "--cached", "--quiet", check=False).returncode == 0:
            return
        git("-c", "user.name=Heizöl-App", "-c", "user.email=41898282+github-actions[bot]@users.noreply.github.com",
            "commit", "--quiet", "-m", nachricht)
        if git("push", "--quiet", "origin", f"HEAD:{BRANCH}", check=False).returncode == 0:
            return
        log("Speichern kollidiert mit einer anderen Änderung – neuer Versuch …")
        time.sleep(3 + 3 * versuch)
    raise RuntimeError("Konnte Daten nicht speichern.")


def halte_zeitplan_aktiv(state: dict) -> None:
    """GitHub pausiert Zeitpläne nach 60 Tagen ohne Aktivität – einmal täglich wieder 'anschubsen'."""
    heute = jetzt().date().isoformat()
    if state.get("wachgehalten") == heute or not IN_ACTIONS:
        return
    repo, token = os.environ.get("GITHUB_REPOSITORY"), os.environ.get("GH_TOKEN")
    if repo and token:
        try:
            requests.put(f"https://api.github.com/repos/{repo}/actions/workflows/heizoel.yml/enable",
                         headers={"Authorization": f"Bearer {token}", "Accept": "application/vnd.github+json"},
                         timeout=20)
        except requests.RequestException:
            pass
    state["wachgehalten"] = heute


# ---------------------------------------------------------------- Ablauf

def preis_holen_oder_fehler(cfg) -> tuple[dict | None, str | None]:
    try:
        p = hole_preis(cfg["plz"], cfg["liter"])
        log(f"Preis: {p['preis100']} €/100 l, {p['liter']} l = {p['gesamt']} € ({p['angebote']} Angebote)")
        return p, None
    except PreisFehler as e:
        log(f"Preis konnte nicht geholt werden: {e}")
        return None, str(e)


def lauf_sofort(cfg, geraete, mit_nachricht: bool) -> None:
    preis, fehler = preis_holen_oder_fehler(cfg)
    now = iso(jetzt())
    push_fehler = None
    if mit_nachricht:
        if preis:
            temp, _ = lade_dateien()
            vorschau = dict(preis, vergleich=vergleich_mit_vortag(temp.get("verlauf", []), preis))
            titel, text = nachricht_text(vorschau)
        else:
            titel, text = "Heizölpreis gerade nicht verfügbar", f"{fehler}. Bitte später noch einmal versuchen."
        _, push_fehler = sende(titel, text, geraete)

    def aenderung(preise, state):
        if preis:
            trage_preis_ein(preise, preis)
        else:
            preise["preis_fehler"] = {"zeit": now, "text": fehler}
        if mit_nachricht:
            preise["push_fehler"] = {"zeit": now, "text": push_fehler} if push_fehler else None
            if not push_fehler:
                preise["letzte_nachricht"] = now
        frische_trend_auf(preise)
        halte_zeitplan_aktiv(state)

    speichere(aenderung, "Preis aktualisiert" if preis else "Preisabruf fehlgeschlagen")


def lauf_zeitplan(cfg, geraete) -> None:
    preise, state = lade_dateien()
    now = jetzt()
    termine = faellige_termine(cfg, state, now)

    if termine:
        slot = termine[0][0]
        if slot > now:
            warte = (slot - now).total_seconds()
            log(f"Warte {int(warte)} Sekunden bis {slot:%H:%M} Uhr …")
            time.sleep(warte)
        preis, fehler = preis_holen_oder_fehler(cfg)
        now = jetzt()
        if not preis and now - slot < dt.timedelta(minutes=VERSPAETUNG_MAX_MIN - 25):
            # nicht als erledigt markieren – der nächste Lauf versucht es erneut
            speichere(lambda p, s: p.__setitem__("preis_fehler", {"zeit": iso(now), "text": fehler}),
                      "Preisabruf fehlgeschlagen")
            return
        if preis:
            vorschau = dict(preis, vergleich=vergleich_mit_vortag(preise.get("verlauf", []), preis))
            titel, text = nachricht_text(vorschau)
        else:
            titel, text = "Heizölpreis heute nicht verfügbar", f"{fehler}. Die App versucht es zur nächsten Uhrzeit wieder."
        _, push_fehler = sende(titel, text, geraete)
        stempel = iso(now)

        def aenderung(p, s):
            if preis:
                trage_preis_ein(p, preis)
            else:
                p["preis_fehler"] = {"zeit": stempel, "text": fehler}
            p["push_fehler"] = {"zeit": stempel, "text": push_fehler} if push_fehler else None
            if not push_fehler:
                p["letzte_nachricht"] = stempel
            for _, key in termine:
                if key not in s["gesendet"]:
                    s["gesendet"].append(key)
            frische_trend_auf(p)
            halte_zeitplan_aktiv(s)

        speichere(aenderung, f"Heizölpreis für {slot:%H:%M} Uhr verschickt")
        return

    # Keine Nachricht fällig: tagsüber gelegentlich den Preis für die App-Anzeige auffrischen
    akt = preise.get("aktuell") or {}
    letzte = parse_iso(akt.get("zeit"))
    fehler_zeit = parse_iso((preise.get("preis_fehler") or {}).get("zeit"))
    juengster_versuch = max([d for d in (letzte, fehler_zeit) if d], default=None)
    auffrischen = (6 <= now.hour < 22) and (
        juengster_versuch is None
        or now - juengster_versuch > dt.timedelta(hours=AUFFRISCHEN_STUNDEN)
        or (akt.get("liter") != cfg["liter"] and now - juengster_versuch > dt.timedelta(minutes=15))
    )
    if auffrischen:
        lauf_sofort(cfg, geraete, mit_nachricht=False)
    elif trend_veraltet(preise) or state.get("wachgehalten") != now.date().isoformat():
        def aenderung(p, s):
            frische_trend_auf(p)
            halte_zeitplan_aktiv(s)
        speichere(aenderung, "Tägliche Pflege")
    else:
        log("Nichts zu tun.")


def main() -> int:
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    except AttributeError:
        pass
    aktion = (os.environ.get("AKTION") or "zeitplan").strip().lower()
    cfg = lade_config()
    geraete = lade_geraete()
    log(f"Aktion: {aktion} · Uhrzeiten: {', '.join(cfg['zeiten']) or '–'} · "
        f"{'eingeschaltet' if cfg['aktiv'] else 'ausgeschaltet'} · Handys: {len(geraete)}")
    hole_neuesten_stand()
    if aktion in ("jetzt", "test"):
        lauf_sofort(cfg, geraete, mit_nachricht=True)
    elif aktion == "aktualisieren":
        lauf_sofort(cfg, geraete, mit_nachricht=False)
    else:
        lauf_zeitplan(cfg, geraete)
    return 0


if __name__ == "__main__":
    sys.exit(main())
