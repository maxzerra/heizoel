/* Heizöl-Preis – App-Logik */
'use strict';

(() => {
  const VERSION = '1.0.0';
  const CFG = window.HEIZOEL_APP || {};
  const IS_LOCAL = ['localhost', '127.0.0.1'].includes(location.hostname);
  const DEFAULTS = { plz: '91472', ort: 'Ipsheim', liter: 3000, zeiten: ['10:00'], aktiv: true };
  const LITER_MIN = 500, LITER_MAX = 10000, LITER_STEP = 500, MAX_ZEITEN = 4;
  const LS = {
    token: 'heizoel.token', cfg: 'heizoel.cfg', prices: 'heizoel.prices',
    range: 'heizoel.range', endpoint: 'heizoel.endpoint', repo: 'heizoel.repo',
  };

  const $ = (id) => document.getElementById(id);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const ts = (iso) => { const t = Date.parse(iso || ''); return Number.isFinite(t) ? t : 0; };
  const euroFmt = new Intl.NumberFormat('de-DE', { style: 'currency', currency: 'EUR' });
  const euro = (x) => euroFmt.format(x);
  const zahl = (x) => Number(x).toLocaleString('de-DE');
  const validTime = (z) => typeof z === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(z);

  function loadJSON(key) {
    try { return JSON.parse(localStorage.getItem(key) || 'null'); } catch { return null; }
  }

  // ------------------------------------------------------------------ Projekt (GitHub)
  function repoInfo() {
    if (IS_LOCAL) return { owner: 'demo', repo: 'heizoel', api: location.origin + '/__mock' };
    const override = localStorage.getItem(LS.repo);
    if (override && /^[\w.-]+\/[\w.-]+$/.test(override)) {
      const [owner, repo] = override.split('/');
      return { owner, repo, api: 'https://api.github.com' };
    }
    const host = location.hostname;
    const owner = host.endsWith('.github.io') ? host.slice(0, -'.github.io'.length) : '';
    const seg = location.pathname.split('/').filter(Boolean)[0];
    const repo = seg && !seg.includes('.') ? seg : host;
    return { owner, repo, api: 'https://api.github.com' };
  }

  // ------------------------------------------------------------------ Zustand
  const state = {
    token: localStorage.getItem(LS.token) || '',
    cfg: normCfg(loadJSON(LS.cfg)),
    prices: loadJSON(LS.prices),
    subs: null,
    branch: null,
    pending: null,
    needsRefresh: false,
    range: Number(localStorage.getItem(LS.range)) || 90,
    lastLoad: 0,
  };

  function normCfg(c) {
    const o = Object.assign({}, DEFAULTS, c && typeof c === 'object' ? c : {});
    o.plz = /^\d{5}$/.test(String(o.plz)) ? String(o.plz) : DEFAULTS.plz;
    o.liter = clampLiter(o.liter);
    const zeiten = (Array.isArray(o.zeiten) ? o.zeiten : []).filter(validTime);
    o.zeiten = [...new Set(zeiten)].sort().slice(0, MAX_ZEITEN);
    if (!o.zeiten.length) o.zeiten = DEFAULTS.zeiten.slice();
    o.aktiv = o.aktiv !== false;
    return o;
  }
  function clampLiter(l) {
    const n = Math.round(Number(l) / LITER_STEP) * LITER_STEP;
    if (!Number.isFinite(n)) return DEFAULTS.liter;
    return Math.min(LITER_MAX, Math.max(LITER_MIN, n));
  }

  // ------------------------------------------------------------------ GitHub-Schnittstelle
  class ApiError extends Error {
    constructor(status, msg) { super(msg || 'HTTP ' + status); this.status = status; }
  }

  async function api(path, { method = 'GET', body, raw = false } = {}) {
    const R = repoInfo();
    const headers = { Accept: raw ? 'application/vnd.github.raw+json' : 'application/vnd.github+json' };
    if (state.token) headers.Authorization = 'Bearer ' + state.token;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    let res;
    try {
      res = await fetch(`${R.api}/repos/${R.owner}/${R.repo}${path}`, {
        method, headers, cache: 'no-store',
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
    } catch {
      throw new ApiError(0, 'offline');
    }
    if (!res.ok) throw new ApiError(res.status, await res.text().catch(() => ''));
    if (res.status === 204) return null;
    const text = await res.text();
    if (raw) return text;
    return text ? JSON.parse(text) : null;
  }

  async function readVar(name) {
    try {
      const r = await api(`/actions/variables/${name}`);
      return r && typeof r.value === 'string' ? r.value : null;
    } catch (e) {
      if (e.status === 404) return null;
      throw e;
    }
  }

  async function writeVar(name, value) {
    try {
      await api(`/actions/variables/${name}`, { method: 'PATCH', body: { name, value } });
    } catch (e) {
      if (e.status !== 404) throw e;
      await api('/actions/variables', { method: 'POST', body: { name, value } });
    }
  }

  async function getBranch() {
    if (!state.branch) {
      const r = await api('');
      state.branch = (r && r.default_branch) || 'main';
    }
    return state.branch;
  }

  async function dispatch(aktion) {
    const ref = await getBranch();
    await api(`/actions/workflows/${CFG.workflow || 'heizoel.yml'}/dispatches`, {
      method: 'POST', body: { ref, inputs: { aktion } },
    });
  }

  async function fetchPrices() {
    if (state.token) {
      try {
        return JSON.parse(await api('/contents/data/prices.json', { raw: true }));
      } catch (e) {
        if (e.status === 401) authLost();
      }
    }
    try {
      const r = await fetch('data/prices.json?t=' + Date.now(), { cache: 'no-store' });
      if (r.ok) return await r.json();
    } catch { /* offline */ }
    return null;
  }

  function errorText(e, fallback) {
    if (!e || typeof e.status !== 'number') return fallback;
    if (e.status === 0) return 'Keine Internetverbindung. Bitte später noch einmal versuchen.';
    if (e.status === 401) return 'Der Zugangscode ist ungültig oder abgelaufen.';
    if (e.status === 403) return 'Keine Berechtigung – bitte den Zugangscode prüfen.';
    if (e.status === 404) return 'Projekt oder Zeitplan bei GitHub nicht gefunden.';
    if (e.status === 422) return 'GitHub hat die Anfrage abgelehnt (Zeitplan prüfen).';
    return fallback;
  }

  function handleError(e, fallback) {
    console.warn(e);
    if (e && e.status === 401) { authLost(); return; }
    toast(errorText(e, fallback), 'bad');
  }

  function authLost() {
    if (!state.token) return;
    state.token = '';
    localStorage.removeItem(LS.token);
    renderTokenState();
    toast('Der Zugangscode ist ungültig oder abgelaufen. Bitte neu einrichten.', 'bad');
  }

  // ------------------------------------------------------------------ Laden
  async function loadAll() {
    state.lastLoad = Date.now();
    const [cfgRes, pricesRes] = await Promise.allSettled([
      state.token ? readVar('HEIZOEL_CONFIG') : Promise.resolve(null),
      fetchPrices(),
    ]);
    if (cfgRes.status === 'fulfilled') {
      if (cfgRes.value && !saveTimer && !state.saving) {
        try {
          state.cfg = normCfg(JSON.parse(cfgRes.value));
          localStorage.setItem(LS.cfg, JSON.stringify(state.cfg));
        } catch { /* kaputte Einstellung: lokale behalten */ }
      }
    } else {
      handleError(cfgRes.reason, 'Einstellungen konnten nicht geladen werden.');
    }
    if (pricesRes.status === 'fulfilled' && pricesRes.value) setPrices(pricesRes.value);
    renderAll();
    if (state.token) syncPush();
  }

  function setPrices(p) {
    state.prices = p;
    try { localStorage.setItem(LS.prices, JSON.stringify(p)); } catch { /* Speicher voll */ }
  }

  // ------------------------------------------------------------------ Speichern
  let saveTimer = null;
  let saveChain = Promise.resolve();

  function scheduleSave(delay = 900) {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(saveNow, delay);
  }

  function saveNow() {
    clearTimeout(saveTimer);
    saveTimer = null;
    const snapshot = JSON.stringify(state.cfg);
    localStorage.setItem(LS.cfg, snapshot);
    const refresh = state.needsRefresh;
    state.needsRefresh = false;
    state.saving = true;
    saveChain = saveChain.then(async () => {
      try {
        await writeVar('HEIZOEL_CONFIG', snapshot);
        toast('Gespeichert ✓', 'good');
        if (refresh) await requestRefresh(false);
      } catch (e) {
        handleError(e, 'Die Einstellung konnte nicht gespeichert werden.');
      } finally {
        state.saving = false;
      }
    });
    return saveChain;
  }

  // ------------------------------------------------------------------ Preis abrufen / schicken
  async function requestRefresh(mitNachricht) {
    if (!state.token) { showSetupHint(); return; }
    if (state.pending) { toast('Einen Moment – der Preis wird gerade schon abgerufen.'); return; }
    if (saveTimer) await saveNow();
    const since = Date.now();
    setPending({ since, mitNachricht });
    try {
      await dispatch(mitNachricht ? 'jetzt' : 'aktualisieren');
    } catch (e) {
      setPending(null);
      handleError(e, 'Der Abruf konnte nicht gestartet werden.');
      return;
    }
    pollUntil(since, mitNachricht);
  }

  async function pollUntil(since, mitNachricht) {
    const grenze = since - 20000;
    const deadline = since + 5 * 60 * 1000;
    await sleep(12000);
    while (Date.now() < deadline && state.pending && state.pending.since === since) {
      const p = await fetchPrices();
      if (p) {
        const preisNeu = Math.max(ts(p.aktuell && p.aktuell.zeit), ts(p.preis_fehler && p.preis_fehler.zeit));
        const pushNeu = Math.max(ts(p.letzte_nachricht), ts(p.push_fehler && p.push_fehler.zeit));
        const fertig = mitNachricht ? pushNeu >= grenze : preisNeu >= grenze;
        if (fertig) {
          setPrices(p);
          setPending(null);
          renderAll();
          if (mitNachricht) {
            if (p.push_fehler && ts(p.push_fehler.zeit) >= grenze) toast(p.push_fehler.text, 'bad');
            else toast('Nachricht verschickt ✓', 'good');
          } else if (p.preis_fehler && ts(p.preis_fehler.zeit) >= grenze) {
            toast('Der Preis konnte gerade nicht abgerufen werden.', 'bad');
          } else {
            toast('Preis aktualisiert ✓', 'good');
          }
          return;
        }
      }
      await sleep(6000);
    }
    if (state.pending && state.pending.since === since) {
      setPending(null);
      toast('Das dauert heute länger als sonst. Der neue Preis erscheint automatisch etwas später.');
    }
  }

  function setPending(p) {
    state.pending = p;
    const box = $('pProgress');
    box.classList.toggle('hidden', !p);
    if (p) {
      $('pProgressText').textContent = p.mitNachricht
        ? 'Preis wird abgerufen und verschickt … (ca. 1 Minute)'
        : 'Neuer Preis wird abgerufen … (ca. 1 Minute)';
    }
    $('btnSendNow').disabled = !!p;
    $('btnRefresh').disabled = !!p;
    $('btnRefresh').classList.toggle('spin', !!p);
  }

  // ------------------------------------------------------------------ Anzeige: Preis
  function relTime(iso) {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    const tag = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
    const diff = Math.round((tag(new Date()) - tag(d)) / 864e5);
    const hm = d.toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' });
    if (diff === 0) return `heute, ${hm} Uhr`;
    if (diff === 1) return `gestern, ${hm} Uhr`;
    return d.toLocaleDateString('de-DE', { weekday: 'short', day: '2-digit', month: '2-digit' }) + `, ${hm} Uhr`;
  }

  function renderPrices() {
    const p = state.prices;
    const a = p && p.aktuell;
    const preisEl = $('pPreis');
    const warn = $('pFehler');
    const meldungen = [];

    if (!a) {
      preisEl.classList.remove('skeleton');
      preisEl.textContent = '– €';
      $('pGesamt').textContent = 'Noch kein Preis abgerufen.';
      $('pTrend').classList.add('hidden');
      $('pStand').textContent = '';
      $('pHaendler').textContent = '';
      warn.classList.add('hidden');
      return;
    }

    preisEl.classList.remove('skeleton');
    preisEl.textContent = euro(a.preis100);

    const g = $('pGesamt');
    g.textContent = `Für ${zahl(a.liter)} Liter: `;
    const b = document.createElement('b');
    b.textContent = euro(a.gesamt);
    g.appendChild(b);

    const pill = $('pTrend');
    const v = a.vergleich;
    if (v && typeof v.diff === 'number') {
      const gestern = new Date(ts(a.zeit) - 864e5).toISOString().slice(0, 10);
      const wann = v.datum === gestern || !v.datum
        ? 'gestern'
        : 'am ' + new Date(v.datum + 'T12:00:00').toLocaleDateString('de-DE', { day: '2-digit', month: '2-digit' });
      if (Math.abs(v.diff) < 0.005) {
        pill.className = 'pill same';
        pill.textContent = `= gleich wie ${wann}`;
      } else if (v.diff < 0) {
        pill.className = 'pill down';
        pill.textContent = `▼ ${euro(-v.diff)} günstiger als ${wann}`;
      } else {
        pill.className = 'pill up';
        pill.textContent = `▲ ${euro(v.diff)} teurer als ${wann}`;
      }
    } else {
      pill.className = 'pill hidden';
    }

    $('pStand').textContent = 'Stand: ' + relTime(a.zeit);
    let h = a.haendler ? `Günstigster Händler: ${a.haendler}` : '';
    if (a.lieferung_tage) h += `${h ? ' · ' : ''}Lieferzeit bis ca. ${a.lieferung_tage} Tage`;
    $('pHaendler').textContent = h;

    if (a.liter !== state.cfg.liter && !state.pending) {
      meldungen.push(`Dieser Preis gilt für ${zahl(a.liter)} Liter. Der Preis für ${zahl(state.cfg.liter)} Liter wird in Kürze geholt.`);
    }
    if (p.preis_fehler && ts(p.preis_fehler.zeit) > ts(a.zeit)) {
      meldungen.push(`Letzter Abruf hat nicht geklappt (${p.preis_fehler.text}). Angezeigt wird der Preis von ${relTime(a.zeit)}.`);
    } else if (Date.now() - ts(a.zeit) > 30 * 3600 * 1000) {
      meldungen.push('Dieser Preis ist schon älter als einen Tag.');
    }
    warn.textContent = meldungen.join(' ');
    warn.classList.toggle('hidden', !meldungen.length);
  }

  // ------------------------------------------------------------------ Anzeige: Einstellungen
  function renderCfg() {
    const c = state.cfg;
    $('ortZeile').textContent = `${c.plz} ${c.ort || ''}`.trim();
    const sw = $('swAktiv');
    sw.setAttribute('aria-checked', String(c.aktiv));
    $('reminderBody').classList.toggle('hidden', !c.aktiv);
    $('offNote').classList.toggle('hidden', c.aktiv);
    renderTimes();
    renderLiter();
    $('plzInput').value = c.plz;
  }

  function renderTimes() {
    const box = $('times');
    box.textContent = '';
    const viele = state.cfg.zeiten.length > 1;
    state.cfg.zeiten.forEach((z, i) => {
      const chip = document.createElement('div');
      chip.className = 'time-chip';
      chip.innerHTML =
        '<svg class="clock" aria-hidden="true"><use href="#i-clock"/></svg>' +
        `<span class="time-text"><span class="tt">${z}</span><small>Uhr</small></span>` +
        '<span class="change">ändern</span>';
      const input = document.createElement('input');
      input.type = 'time';
      input.className = 'time-input';
      input.value = z;
      input.setAttribute('aria-label', `Uhrzeit ${z} ändern`);
      input.addEventListener('input', () => onTimeInput(i, input, chip));
      input.addEventListener('change', () => onTimeInput(i, input, chip));
      input.addEventListener('focus', () => chip.classList.add('focus'));
      input.addEventListener('blur', () => { chip.classList.remove('focus'); commitTimes(); });
      if (matchMedia('(pointer: fine)').matches) {
        input.addEventListener('click', () => { try { input.showPicker(); } catch { /* nicht unterstützt */ } });
      }
      chip.appendChild(input);
      if (viele) {
        const rm = document.createElement('button');
        rm.className = 'time-remove';
        rm.setAttribute('aria-label', `Uhrzeit ${z} entfernen`);
        rm.innerHTML = '<svg><use href="#i-x"/></svg>';
        rm.addEventListener('click', (ev) => { ev.stopPropagation(); removeTime(i); });
        chip.appendChild(rm);
      }
      box.appendChild(chip);
    });
    $('btnAddTime').classList.toggle('hidden', state.cfg.zeiten.length >= MAX_ZEITEN);
    $('zeitenHinweis').textContent = viele
      ? 'Zu diesen Uhrzeiten kommt jeden Tag der aktuelle Preis aufs Handy:'
      : 'Um diese Uhrzeit kommt jeden Tag der aktuelle Preis aufs Handy:';
  }

  function onTimeInput(i, input, chip) {
    const v = input.value;
    if (!validTime(v) || state.cfg.zeiten[i] === v) return;
    state.cfg.zeiten[i] = v;
    state.cfg.zeiten_geaendert = new Date().toISOString();
    chip.querySelector('.tt').textContent = v;
    scheduleSave(1500);
  }

  function commitTimes() {
    // erst nach dem Schließen des Drehrads sortieren (sonst schließt es sich beim Drehen)
    setTimeout(() => {
      if (document.activeElement && document.activeElement.classList.contains('time-input')) return;
      const sortiert = [...new Set(state.cfg.zeiten.filter(validTime))].sort();
      const vorher = state.cfg.zeiten.join(',');
      state.cfg.zeiten = sortiert.length ? sortiert : DEFAULTS.zeiten.slice();
      if (state.cfg.zeiten.join(',') !== vorher || saveTimer) {
        renderTimes();
        saveNow();
      }
    }, 50);
  }

  function addTime() {
    if (state.cfg.zeiten.length >= MAX_ZEITEN) return;
    const vorschlag = ['18:00', '08:00', '12:00', '20:00', '14:00', '06:00'].find((z) => !state.cfg.zeiten.includes(z)) || '16:00';
    state.cfg.zeiten.push(vorschlag);
    state.cfg.zeiten_geaendert = new Date().toISOString();
    renderTimes();
    scheduleSave(1500);
    const inputs = $('times').querySelectorAll('.time-input');
    const neu = inputs[inputs.length - 1];
    if (neu) {
      neu.focus();
      if (matchMedia('(pointer: fine)').matches) { try { neu.showPicker(); } catch { /* egal */ } }
    }
    toast(`Neue Uhrzeit ${vorschlag} Uhr – zum Ändern antippen`);
  }

  function removeTime(i) {
    if (state.cfg.zeiten.length <= 1) return;
    const z = state.cfg.zeiten[i];
    state.cfg.zeiten.splice(i, 1);
    state.cfg.zeiten_geaendert = new Date().toISOString();
    renderTimes();
    saveNow();
    toast(`${z} Uhr entfernt`);
  }

  function renderLiter() {
    $('literValue').textContent = zahl(state.cfg.liter);
    $('btnLiterMinus').disabled = state.cfg.liter <= LITER_MIN;
    $('btnLiterPlus').disabled = state.cfg.liter >= LITER_MAX;
    document.querySelectorAll('#literQuick button').forEach((b) => {
      b.classList.toggle('active', Number(b.dataset.l) === state.cfg.liter);
    });
  }

  function setLiter(l) {
    l = clampLiter(l);
    if (l === state.cfg.liter) return;
    state.cfg.liter = l;
    state.needsRefresh = true;
    renderLiter();
    renderPrices();
    scheduleSave(1400);
  }

  // ------------------------------------------------------------------ Mitteilungen (Push)
  const isIOS = /iPhone|iPad|iPod/.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const isStandalone = () => window.navigator.standalone === true ||
    window.matchMedia('(display-mode: standalone)').matches;
  const pushSupported = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;

  function b64ToU8(s) {
    const pad = '='.repeat((4 - (s.length % 4)) % 4);
    const bin = atob((s + pad).replace(/-/g, '+').replace(/_/g, '/'));
    return Uint8Array.from(bin, (c) => c.charCodeAt(0));
  }

  function sameServerKey(sub) {
    try {
      const k = sub.options && sub.options.applicationServerKey;
      if (!k) return true;
      const a = new Uint8Array(k);
      const b = b64ToU8(CFG.vapidPublicKey);
      return a.length === b.length && a.every((x, i) => x === b[i]);
    } catch { return true; }
  }

  async function getSub() {
    if (!pushSupported()) return null;
    const reg = await navigator.serviceWorker.getRegistration();
    return reg ? reg.pushManager.getSubscription() : null;
  }

  async function storeSub(sub) {
    const j = sub.toJSON();
    const eintrag = { endpoint: j.endpoint, keys: { p256dh: j.keys.p256dh, auth: j.keys.auth }, seit: new Date().toISOString() };
    let liste = [];
    try { liste = JSON.parse((await readVar('HEIZOEL_PUSH')) || '[]'); } catch { liste = []; }
    if (!Array.isArray(liste)) liste = [];
    const alt = localStorage.getItem(LS.endpoint);
    liste = liste.filter((s) => s && s.endpoint !== eintrag.endpoint && s.endpoint !== alt);
    liste.push(eintrag);
    liste = liste.slice(-5);
    await writeVar('HEIZOEL_PUSH', JSON.stringify(liste));
    localStorage.setItem(LS.endpoint, eintrag.endpoint);
    state.subs = liste;
  }

  async function enablePush(neu = false) {
    if (!pushSupported()) {
      toast(isIOS && !isStandalone()
        ? 'Bitte die App zuerst zum Home-Bildschirm hinzufügen und von dort öffnen.'
        : 'Dieses Gerät unterstützt keine Mitteilungen.', 'bad');
      return;
    }
    const btns = document.querySelectorAll('[data-push-btn]');
    btns.forEach((b) => { b.disabled = true; });
    try {
      const erlaubnis = await Notification.requestPermission();
      if (erlaubnis !== 'granted') {
        renderPush();
        toast('Mitteilungen wurden nicht erlaubt.', 'bad');
        return;
      }
      const reg = await navigator.serviceWorker.ready;
      let sub = await reg.pushManager.getSubscription();
      if (sub && (neu || !sameServerKey(sub))) {
        await sub.unsubscribe().catch(() => {});
        sub = null;
      }
      if (!sub) {
        sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToU8(CFG.vapidPublicKey) });
      }
      await storeSub(sub);
      renderPush();
      toast('Mitteilungen eingerichtet ✓ Zur Probe kommt gleich der aktuelle Preis.', 'good');
      requestRefresh(true);
    } catch (e) {
      handleError(e, 'Mitteilungen konnten nicht eingerichtet werden. Bitte noch einmal versuchen.');
    } finally {
      btns.forEach((b) => { b.disabled = false; });
      renderPush();
    }
  }

  async function syncPush() {
    if (!pushSupported() || Notification.permission !== 'granted') { renderPush(); return; }
    try {
      let liste = [];
      try { liste = JSON.parse((await readVar('HEIZOEL_PUSH')) || '[]'); } catch (e) { if (e.status) throw e; }
      state.subs = Array.isArray(liste) ? liste : [];
      let sub = await getSub();
      if (!sub) {
        try {
          const reg = await navigator.serviceWorker.ready;
          sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToU8(CFG.vapidPublicKey) });
        } catch { sub = null; }
      }
      if (sub && !state.subs.some((s) => s.endpoint === sub.endpoint)) await storeSub(sub);
    } catch (e) {
      console.warn('Push-Abgleich', e);
    }
    renderPush();
  }

  let pushRenderNr = 0;
  async function renderPush() {
    const nr = ++pushRenderNr;
    const box = $('pushBox');
    const sub = state.token && pushSupported() && Notification.permission === 'granted'
      ? await getSub().catch(() => null) : null;
    if (nr !== pushRenderNr) return; // inzwischen neu gezeichnet
    box.className = 'callout';
    box.textContent = '';
    if (!state.token) { box.classList.add('hidden'); return; }
    const p = state.prices || {};
    const add = (tag, text) => { const el = document.createElement(tag); el.textContent = text; box.appendChild(el); return el; };
    const knopf = (text, neu) => {
      const b = document.createElement('button');
      b.className = 'btn primary';
      b.dataset.pushBtn = '1';
      b.textContent = text;
      b.addEventListener('click', () => enablePush(neu));
      box.appendChild(b);
    };

    if (!pushSupported()) {
      box.classList.add('info');
      add('p', isIOS && !isStandalone()
        ? 'Mitteilungen funktionieren erst, wenn die App vom Home-Bildschirm aus geöffnet wird.'
        : 'Dieses Gerät oder dieser Browser unterstützt keine Mitteilungen.');
      return;
    }
    if (Notification.permission === 'denied') {
      box.classList.add('bad');
      add('p', isIOS
        ? 'Mitteilungen sind blockiert. Bitte in den iPhone-Einstellungen unter „Mitteilungen“ → „Heizöl“ erlauben.'
        : 'Mitteilungen sind in diesem Browser blockiert. Bitte in den Browser-Einstellungen für diese Seite erlauben.');
      return;
    }
    const pushFehler = p.push_fehler && ts(p.push_fehler.zeit) >= ts(p.letzte_nachricht) ? p.push_fehler : null;
    if (!sub) {
      box.classList.add('info');
      add('p', 'Damit die Erinnerung auf dem Handy ankommt, bitte einmal Mitteilungen erlauben.');
      knopf('Mitteilungen erlauben', false);
      return;
    }
    if (pushFehler) {
      box.classList.add('bad');
      add('p', 'Die letzte Nachricht kam nicht an: ' + pushFehler.text);
      knopf('Mitteilungen neu verbinden', true);
      return;
    }
    box.classList.add('good');
    box.innerHTML = '<svg aria-hidden="true"><use href="#i-check"/></svg>';
    add('span', 'Mitteilungen an dieses Handy sind eingerichtet.');
  }

  // ------------------------------------------------------------------ Diagramm
  function renderChart() {
    const box = $('chart');
    const stats = $('chartStats');
    const werte = state.prices && state.prices.trend && state.prices.trend.werte;
    document.querySelectorAll('#rangeSeg button').forEach((b) => {
      b.classList.toggle('active', Number(b.dataset.r) === state.range);
      b.setAttribute('aria-selected', String(Number(b.dataset.r) === state.range));
    });
    if (!Array.isArray(werte) || werte.length < 2) {
      box.innerHTML = '<p class="hint center">Noch keine Daten</p>';
      stats.textContent = '';
      return;
    }
    const letzte = Date.parse(werte[werte.length - 1][0]);
    const ab = letzte - state.range * 864e5;
    const pts = werte.filter((w) => Date.parse(w[0]) >= ab && Number.isFinite(w[1]));
    if (pts.length < 2) { box.innerHTML = '<p class="hint center">Noch keine Daten</p>'; stats.textContent = ''; return; }

    const W = Math.max(260, box.clientWidth || 320), H = 200;
    const pad = { l: 6, r: 48, t: 40, b: 26 };
    const vals = pts.map((p) => p[1]);
    let min = Math.min(...vals), max = Math.max(...vals);
    const spann = Math.max(max - min, 2);
    min -= spann * 0.08; max += spann * 0.08;
    const x = (i) => pad.l + (i * (W - pad.l - pad.r)) / (pts.length - 1);
    const y = (v) => pad.t + ((max - v) / (max - min)) * (H - pad.t - pad.b);
    const d = pts.map((p, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(p[1]).toFixed(1)}`).join('');
    const area = `${d}L${x(pts.length - 1).toFixed(1)},${H - pad.b}L${pad.l},${H - pad.b}Z`;
    const datum = (s, jahr) => new Date(s + 'T12:00:00').toLocaleDateString('de-DE', jahr ? { day: '2-digit', month: '2-digit', year: '2-digit' } : { day: '2-digit', month: '2-digit' });

    let grid = '';
    for (let k = 0; k <= 2; k++) {
      const v = min + ((max - min) * (k + 0.5)) / 3;
      const yy = y(v).toFixed(1);
      grid += `<line class="grid" x1="${pad.l}" x2="${W - pad.r + 4}" y1="${yy}" y2="${yy}"/>` +
        `<text class="axis" x="${W - pad.r + 8}" y="${(+yy + 4).toFixed(1)}">${Math.round(v)} €</text>`;
    }
    const lx = x(pts.length - 1), ly = y(pts[pts.length - 1][1]);
    box.innerHTML =
      `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="Preisverlauf">` +
      '<defs><linearGradient id="gfill" x1="0" y1="0" x2="0" y2="1">' +
      '<stop offset="0" stop-color="#f2a53a" stop-opacity=".35"/><stop offset="1" stop-color="#f2a53a" stop-opacity="0"/>' +
      '</linearGradient></defs>' + grid +
      `<path d="${area}" fill="url(#gfill)"/><path class="line" d="${d}"/>` +
      `<text class="axis" x="${pad.l}" y="${H - 6}">${datum(pts[0][0], true)}</text>` +
      `<text class="axis" x="${W - pad.r}" y="${H - 6}" text-anchor="end">${datum(pts[pts.length - 1][0], true)}</text>` +
      `<line id="cHair" class="grid" x1="0" x2="0" y1="${pad.t - 6}" y2="${H - pad.b}" style="display:none"/>` +
      `<circle class="dot" id="cDot" cx="${lx.toFixed(1)}" cy="${ly.toFixed(1)}" r="6"/>` +
      '</svg><div class="chart-tip" id="cTip"></div>';

    const tip = $('cTip'), dot = $('cDot'), hair = $('cHair');
    const zeige = (i) => {
      const px = x(i), py = y(pts[i][1]);
      dot.setAttribute('cx', px.toFixed(1)); dot.setAttribute('cy', py.toFixed(1));
      tip.innerHTML = `${euro(pts[i][1])}<small>${datum(pts[i][0], true)}</small>`;
      const breite = box.clientWidth;
      const links = Math.min(Math.max((px / W) * breite, 50), breite - 50);
      tip.style.left = links + 'px';
      return px;
    };
    zeige(pts.length - 1);
    const svg = box.querySelector('svg');
    const bewege = (ev) => {
      const r = svg.getBoundingClientRect();
      const rx = ((ev.clientX - r.left) / r.width) * W;
      const i = Math.round(((rx - pad.l) / (W - pad.l - pad.r)) * (pts.length - 1));
      const px = zeige(Math.min(pts.length - 1, Math.max(0, i)));
      hair.setAttribute('x1', px.toFixed(1)); hair.setAttribute('x2', px.toFixed(1)); hair.style.display = '';
    };
    const zurueck = () => { zeige(pts.length - 1); hair.style.display = 'none'; };
    svg.addEventListener('pointermove', bewege);
    svg.addEventListener('pointerdown', bewege);
    svg.addEventListener('pointerleave', zurueck);
    svg.addEventListener('pointerup', (ev) => { if (ev.pointerType !== 'mouse') setTimeout(zurueck, 1200); });

    let lo = pts[0], hi = pts[0];
    pts.forEach((p) => { if (p[1] < lo[1]) lo = p; if (p[1] > hi[1]) hi = p; });
    stats.innerHTML =
      `<div class="low"><span>Tiefster Preis</span><b>${euro(lo[1])}</b> <span>am ${datum(lo[0], true)}</span></div>` +
      `<div class="high"><span>Höchster Preis</span><b>${euro(hi[1])}</b> <span>am ${datum(hi[0], true)}</span></div>`;
  }

  // ------------------------------------------------------------------ Einrichtung (Zugangscode)
  function renderTokenState() {
    const hat = !!state.token;
    $('setupCard').classList.toggle('hidden', hat);
    document.querySelectorAll('.needs-token').forEach((el) => el.classList.toggle('hidden', !hat));
    const R = repoInfo();
    $('aboutText').textContent = `Version ${VERSION} · Projekt: ${R.owner}/${R.repo}`;
  }

  function showSetupHint() {
    $('setupCard').classList.remove('hidden');
    $('setupCard').scrollIntoView({ behavior: 'smooth', block: 'center' });
    toast('Bitte zuerst den Zugangscode einfügen.');
  }

  function setupMsg(text, kind) {
    const m = $('setupMsg');
    m.textContent = text;
    m.className = 'msg ' + kind;
  }

  async function saveToken() {
    const t = $('tokenInput').value.trim().replace(/\s+/g, '');
    if (!t) { setupMsg('Bitte zuerst den Zugangscode einfügen.', 'bad'); return; }
    if (!IS_LOCAL && !/^(github_pat_|ghp_)[A-Za-z0-9_]{20,}$/.test(t)) {
      setupMsg('Das sieht nicht wie ein Zugangscode aus. Er beginnt mit „github_pat_“.', 'bad');
      return;
    }
    const btn = $('btnSaveToken');
    btn.disabled = true;
    btn.textContent = 'Wird geprüft …';
    state.token = t;
    try {
      await api('');
      await api('/actions/variables?per_page=1');
      await api('/actions/workflows?per_page=1');
    } catch (e) {
      state.token = '';
      const texte = {
        0: 'Keine Internetverbindung. Bitte später noch einmal versuchen.',
        401: 'Dieser Zugangscode ist ungültig oder abgelaufen.',
        403: 'Dem Zugangscode fehlen Berechtigungen (Actions und Variables jeweils „Lesen und Schreiben“).',
        404: `Das Projekt „${repoInfo().owner}/${repoInfo().repo}“ wurde nicht gefunden oder der Code hat keinen Zugriff darauf.`,
      };
      setupMsg(texte[e.status] || 'Der Zugangscode konnte nicht geprüft werden.', 'bad');
      btn.disabled = false;
      btn.textContent = 'Speichern';
      return;
    }
    localStorage.setItem(LS.token, t);
    $('tokenInput').value = '';
    btn.disabled = false;
    btn.textContent = 'Speichern';
    setupMsg('', 'hidden');
    renderTokenState();
    toast('Eingerichtet ✓', 'good');
    await loadAll();
    $('reminderCard').scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  async function pasteToken() {
    try {
      const text = await navigator.clipboard.readText();
      if (text) { $('tokenInput').value = text.trim(); return; }
    } catch { /* nicht erlaubt */ }
    $('tokenInput').focus();
    toast('Bitte lange auf das Feld drücken und „Einsetzen“ wählen.');
  }

  // ------------------------------------------------------------------ Einstellungen-Blatt
  function openSettings() { $('settingsSheet').classList.remove('hidden'); }
  function closeSettings() { $('settingsSheet').classList.add('hidden'); }

  function savePlz() {
    const v = $('plzInput').value.trim();
    if (!/^\d{5}$/.test(v)) { toast('Bitte eine 5-stellige Postleitzahl eingeben.', 'bad'); return; }
    if (v === state.cfg.plz) { closeSettings(); return; }
    state.cfg.plz = v;
    state.cfg.ort = v === DEFAULTS.plz ? DEFAULTS.ort : '';
    state.needsRefresh = true;
    renderCfg();
    saveNow();
    closeSettings();
  }

  // ------------------------------------------------------------------ Home-Bildschirm-Anleitung
  function maybeShowInstall() {
    const zeigen = isIOS && !isStandalone() && !sessionStorage.getItem('heizoel.installSkip');
    $('installOverlay').classList.toggle('hidden', !zeigen);
  }

  // ------------------------------------------------------------------ Kleine Meldung unten
  let toastTimer = null;
  function toast(text, kind = '') {
    const t = $('toast');
    t.textContent = text;
    t.className = 'toast ' + kind;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.add('hidden'), kind === 'bad' ? 5000 : 2800);
  }

  // ------------------------------------------------------------------ Start
  function renderAll() {
    renderTokenState();
    renderCfg();
    renderPrices();
    renderChart();
    renderPush();
  }

  function bind() {
    $('btnSendNow').addEventListener('click', () => requestRefresh(true));
    $('btnRefresh').addEventListener('click', () => requestRefresh(false));
    $('swAktiv').addEventListener('click', () => {
      state.cfg.aktiv = !state.cfg.aktiv;
      state.cfg.zeiten_geaendert = new Date().toISOString();
      renderCfg();
      saveNow();
    });
    $('btnAddTime').addEventListener('click', addTime);
    $('btnLiterMinus').addEventListener('click', () => setLiter(state.cfg.liter - LITER_STEP));
    $('btnLiterPlus').addEventListener('click', () => setLiter(state.cfg.liter + LITER_STEP));
    document.querySelectorAll('#literQuick button').forEach((b) => b.addEventListener('click', () => setLiter(Number(b.dataset.l))));
    document.querySelectorAll('#rangeSeg button').forEach((b) => b.addEventListener('click', () => {
      state.range = Number(b.dataset.r);
      localStorage.setItem(LS.range, String(state.range));
      renderChart();
    }));
    $('btnSaveToken').addEventListener('click', saveToken);
    $('btnPasteToken').addEventListener('click', pasteToken);
    $('btnSettings').addEventListener('click', openSettings);
    $('btnCloseSettings').addEventListener('click', closeSettings);
    $('settingsSheet').addEventListener('click', (ev) => { if (ev.target.id === 'settingsSheet') closeSettings(); });
    $('btnSavePlz').addEventListener('click', savePlz);
    $('btnReconnect').addEventListener('click', () => { closeSettings(); enablePush(true); });
    $('btnChangeToken').addEventListener('click', () => {
      if (state.token && !confirm('Zugangscode wirklich ändern? Danach muss ein neuer Code eingefügt werden.')) return;
      state.token = '';
      localStorage.removeItem(LS.token);
      closeSettings();
      renderAll();
      showSetupHint();
    });
    $('btnInstallLater').addEventListener('click', () => {
      sessionStorage.setItem('heizoel.installSkip', '1');
      $('installOverlay').classList.add('hidden');
    });
    let resizeTimer;
    window.addEventListener('resize', () => { clearTimeout(resizeTimer); resizeTimer = setTimeout(renderChart, 150); });
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && Date.now() - state.lastLoad > 60000 && !state.pending) loadAll();
    });
    window.addEventListener('pagehide', () => { if (saveTimer) saveNow(); });
  }

  function init() {
    bind();
    renderAll();
    maybeShowInstall();
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register('sw.js').catch((e) => console.warn('Service Worker', e));
    }
    loadAll();
  }

  init();
})();
