// SDG Alati · Privatni — jednosmjerni sync treninga u Google kalendar ("SDG Privatni").
// App je jedini izvor istine: svaka promjena u appu se preslika u kalendar, kalendar se nikad ne čita.
// Prijava: OAuth "token" redirect (bez servera). Token traje ~1 h; kad istekne, app se tiho
// ponovno prijavi (prompt=none) kad ima što poslati.
(function (g) {
  const STORE = 'sdg-privatni-gcal';
  const SCOPE = 'https://www.googleapis.com/auth/calendar.app.created openid email';
  const API = 'https://www.googleapis.com/calendar/v3';
  const TZ = 'Europe/Zagreb';
  const AUTO_GAP = 10 * 60 * 1000;   // tiha prijava najviše jednom u 10 min
  // OAuth klijent "SDG Alati web" (Google Cloud projekt sdg-alati-517723). Client ID nije tajna.
  const DEFAULT_CLIENT_ID = '1030380099134-0e2ftdmo3g657vhnajg3ha22q7mibre7.apps.googleusercontent.com';

  let st = load(), getItems = () => [], onChange = () => {}, running = false, again = false, timer = null;

  function load() {
    try { const s = JSON.parse(localStorage.getItem(STORE)); if (s) { const o = Object.assign(defaults(), s); if (!o.clientId) o.clientId = DEFAULT_CLIENT_ID; return o; } } catch (e) {}
    return defaults();
  }
  function defaults() { return { clientId: DEFAULT_CLIENT_ID, email: '', token: '', exp: 0, calId: '', synced: {}, duration: 60, enabled: false, lastSync: 0, lastError: '', needsLogin: false, lastAuto: 0, busy: false }; }
  function save() { try { localStorage.setItem(STORE, JSON.stringify(Object.assign({}, st, { busy: false }))); } catch (e) {} onChange(); }

  const redirectUri = () => location.origin + location.pathname.replace(/index\.html$/, '');
  const tokenOk = () => st.token && Date.now() < st.exp;
  const hex = s => Array.from(new TextEncoder().encode(s)).map(b => b.toString(16).padStart(2, '0')).join('');
  const eventId = sid => 'sdgp' + hex(sid);          // Google traži znakove a-v i 0-9; hex to zadovoljava

  // ---------- prijava ----------
  function authorize(silent) {
    if (!st.clientId) throw new Error('Nema Client ID');
    const nonce = Math.random().toString(36).slice(2);
    sessionStorage.setItem('sdg-gcal-nonce', nonce);
    const state = 'sdggcal.' + nonce + '.' + encodeURIComponent(location.hash || '');
    const p = new URLSearchParams({ client_id: st.clientId, redirect_uri: redirectUri(), response_type: 'token', scope: SCOPE, include_granted_scopes: 'true', state });
    if (st.email) p.set('login_hint', st.email);
    if (silent) p.set('prompt', 'none');
    else if (!st.email) p.set('prompt', 'select_account consent');
    if (silent) { st.lastAuto = Date.now(); save(); }
    location.assign('https://accounts.google.com/o/oauth2/v2/auth?' + p);
  }

  // Poziva se prije routera: pokupi token iz adrese i vrati prijašnji #hash.
  function handleRedirect() {
    const h = location.hash.slice(1);
    if (!/(^|&)state=sdggcal\./.test(h)) return false;
    const p = new URLSearchParams(h);
    const [, nonce, prev] = p.get('state').split('.');
    history.replaceState(null, '', location.pathname + decodeURIComponent(prev || ''));
    if (nonce !== sessionStorage.getItem('sdg-gcal-nonce')) return true;
    sessionStorage.removeItem('sdg-gcal-nonce');
    if (p.get('access_token')) {
      st.token = p.get('access_token');
      st.exp = Date.now() + (parseInt(p.get('expires_in') || '3600', 10) - 120) * 1000;
      st.enabled = true; st.needsLogin = false; st.lastError = '';
      save();
      fetch('https://openidconnect.googleapis.com/v1/userinfo', { headers: { Authorization: 'Bearer ' + st.token } })
        .then(r => r.ok ? r.json() : null).then(u => { if (u && u.email) { st.email = u.email; save(); } }).catch(() => {});
    } else {
      const err = p.get('error') || 'greška';
      st.needsLogin = true;
      st.lastError = /interaction_required|login_required|consent_required|account_selection_required/.test(err) ? '' : 'Prijava nije uspjela (' + err + ')';
      save();
    }
    return true;
  }

  // ---------- API ----------
  async function api(method, path, body) {
    const r = await fetch(API + path, { method, headers: Object.assign({ Authorization: 'Bearer ' + st.token }, body ? { 'Content-Type': 'application/json' } : {}), body: body ? JSON.stringify(body) : undefined });
    if (r.status === 401) { st.token = ''; st.exp = 0; const e = new Error('AUTH'); e.auth = true; throw e; }
    if (r.status === 204) return null;
    const j = await r.json().catch(() => null);
    if (!r.ok) { const e = new Error((j && j.error && j.error.message) || ('HTTP ' + r.status)); e.status = r.status; throw e; }
    return j;
  }
  async function ensureCalendar() {
    if (st.calId) return;
    const c = await api('POST', '/calendars', { summary: 'SDG Privatni', description: 'Privatni treninzi iz aplikacije SDG Alati. Ne uređuj ovdje — promjene radi u aplikaciji.', timeZone: TZ });
    st.calId = c.id; st.synced = {}; save();
  }
  function toEvent(it) {
    const start = new Date(it.ts), end = new Date(start.getTime() + st.duration * 60000);
    return {
      summary: 'Privatni: ' + it.name,
      description: [it.pkg, it.notes].filter(Boolean).join('\n\n'),
      start: { dateTime: start.toISOString(), timeZone: TZ },
      end: { dateTime: end.toISOString(), timeZone: TZ },
      status: 'confirmed',
    };
  }

  function diff() {
    const want = {};
    for (const it of getItems()) { if (it.cancelled) continue; const ev = toEvent(it); want[it.id] = { ev, h: JSON.stringify(ev) }; }
    const up = Object.keys(want).filter(id => st.synced[id] !== want[id].h);
    const del = Object.keys(st.synced).filter(id => !want[id]);
    return { want, up, del };
  }
  const pending = () => (st.enabled && st.clientId) ? (d => d.up.length + d.del.length)(diff()) : 0;

  async function upsert(id, w) {
    const eid = eventId(id), path = `/calendars/${encodeURIComponent(st.calId)}/events`;
    const known = id in st.synced;
    try {
      if (known) await api('PUT', `${path}/${eid}`, w.ev);
      else await api('POST', path, Object.assign({ id: eid }, w.ev));
    } catch (e) {
      if (known && e.status === 404) await api('POST', path, Object.assign({ id: eid }, w.ev));
      else if (!known && e.status === 409) await api('PUT', `${path}/${eid}`, w.ev);   // već postoji (npr. prije obrisan)
      else throw e;
    }
    st.synced[id] = w.h;
  }
  async function remove(id) {
    try { await api('DELETE', `/calendars/${encodeURIComponent(st.calId)}/events/${eventId(id)}`); }
    catch (e) { if (e.status !== 404 && e.status !== 410) throw e; }
    delete st.synced[id];
  }

  async function sync(opts = {}) {
    if (!st.enabled || !st.clientId) return;
    if (running) { again = true; return; }
    const d = diff();
    if (!d.up.length && !d.del.length) { st.lastError = ''; st.needsLogin = false; save(); return; }
    if (!tokenOk()) {
      st.needsLogin = true; save();
      const canAuto = opts.interactive || (document.visibilityState === 'visible' && !document.querySelector('dialog[open]') && Date.now() - st.lastAuto > AUTO_GAP);
      if (canAuto && navigator.onLine !== false) authorize(!opts.interactive);
      return;
    }
    running = true; st.busy = true; onChange();
    try {
      await ensureCalendar();
      const jobs = [...d.up.map(id => () => upsert(id, d.want[id])), ...d.del.map(id => () => remove(id))];
      let i = 0;
      const worker = async () => { while (i < jobs.length) { const j = jobs[i++]; await j(); save(); } };
      await Promise.all([worker(), worker(), worker()]);
      st.lastSync = Date.now(); st.lastError = ''; st.needsLogin = false;
    } catch (e) {
      if (e.auth) { st.needsLogin = true; st.lastError = ''; again = true; }   // token odbijen → ponovna (tiha) prijava
      else if (e.status === 404 && st.calId) { st.calId = ''; st.synced = {}; again = true; }   // kalendar obrisan u Googleu → napravi novi
      else st.lastError = navigator.onLine === false ? 'Nema interneta — poslat ću kasnije' : ('Greška: ' + e.message);
    } finally {
      running = false; st.busy = false; save();
      if (again) { again = false; setTimeout(() => sync(opts), 300); }
    }
  }

  function schedule(ms = 1200) { clearTimeout(timer); timer = setTimeout(() => sync(), ms); }

  g.GCal = {
    init(o) { getItems = o.items; onChange = o.onChange || onChange; addEventListener('online', () => schedule(500)); document.addEventListener('visibilitychange', () => { if (!document.hidden) schedule(800); }); },
    handleRedirect, schedule, sync,
    connect() { st.enabled = true; save(); authorize(false); },
    syncNow() { st.lastAuto = 0; return sync({ interactive: true }); },
    disconnect() {
      if (st.token) fetch('https://oauth2.googleapis.com/revoke?token=' + encodeURIComponent(st.token), { method: 'POST' }).catch(() => {});
      Object.assign(st, { enabled: false, token: '', exp: 0, needsLogin: false, lastError: '' }); save();   // calId i synced ostaju → nema duplikata kad se ponovno povežeš
    },
    setClientId(v) { st.clientId = v.trim(); save(); },
    setDuration(m) { st.duration = m; save(); schedule(); },
    state: () => ({ clientId: st.clientId, email: st.email, enabled: st.enabled, connected: st.enabled && !!st.calId, tokenOk: tokenOk(), needsLogin: st.needsLogin, lastSync: st.lastSync, lastError: st.lastError, duration: st.duration, busy: st.busy, pending: pending(), redirectUri: redirectUri() }),
  };
})(window);
