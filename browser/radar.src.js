(() => {
if (window.__radar && window.__radar.running) return 'already running';
/*DETECT*/
const CITY = encodeURIComponent('الرياض');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const R = (window.__radar = window.__radar || {});
const idb = (() => {
  const open = () => new Promise((res, rej) => { const r = indexedDB.open('pgr', 1); r.onupgradeneeded = () => r.result.createObjectStore('kv'); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
  const tx = async (m, f) => { const d = await open(); return new Promise((res, rej) => { const t = d.transaction('kv', m); const o = f(t.objectStore('kv')); t.oncomplete = () => res(o && o.result); t.onerror = () => rej(t.error); }); };
  return { get: (k) => tx('readonly', (s) => s.get(k)), set: (k, v) => tx('readwrite', (s) => s.put(v, k)) };
})();

class Blocked extends Error {}
// Light JSON endpoint used by the site itself (about 10x smaller than the full HTML page).
async function jget(path, q) {
  const u = `/_next/data/${window.__NEXT_DATA__.buildId}/sa-ar${path}.json?${new URLSearchParams(q)}`;
  for (let a = 0; a < 3; a++) {
    R.p.req++;
    // no-store: the site sends max-age=14400, so without it the browser would hand back 4-hour-old prices
    const r = await fetch(u, { credentials: 'same-origin', cache: 'no-store' });
    if (r.status === 403 || r.status === 429) throw new Blocked('HTTP ' + r.status);
    if (r.status === 404) return null;
    if (r.ok) return (await r.json()).pageProps;
    await sleep(1500 * 2 ** a);
  }
  R.p.err++;
  throw new Error('failed ' + u);
}

R.stop = () => { R.stopFlag = true; };
R.output = (max = 300) => JSON.stringify({ meta: R.meta, alerts: (R.alerts || []).slice(0, max) });

R.start = async (o = {}) => {
  if (R.running) return 'already running';
  R.running = true; R.stopFlag = false;
  const cfg = { districts: 'all', concurrency: 3, delayMs: 300, maxPages: 150, deadlineMin: 25, discoveryMin: 8, ttlH: 24, ...o };
  const t0 = Date.now(), deadline = t0 + cfg.deadlineMin * 60e3;
  const stop = () => R.stopFlag || Date.now() > deadline;
  R.p = { phase: 'init', req: 0, err: 0, scanned: 0, total: 0, vendors: 0, blocked: false };
  const pool = async (items, n, fn) => { let i = 0; await Promise.all(Array.from({ length: n }, async () => { while (i < items.length && !stop()) await fn(items[i++]); })); };
  try {
    const db = (await idb.get('vendors')) || { ts: 0, done: [], complete: false, vendors: {} };
    if (db.scope !== cfg.districts) { db.scope = cfg.districts; db.done = []; db.complete = false; db.vendors = {}; }
    const prev = (await idb.get('state')) || { vendors: {} };
    const prevAlerts = (await idb.get('alerts')) || [];
    const state = { vendors: structuredClone(prev.vendors) };

    // ---- discovery ----
    R.p.phase = 'discovery';
    if (db.complete && Date.now() - db.ts >= cfg.ttlH * 3600e3) { db.done = []; db.complete = false; }
    if (!db.complete) {
      const html = await (await fetch(`/sa-ar/restaurants/regions/${CITY}`, { cache: 'no-store' })).text();
      const re = new RegExp(`href="(?:https?://[^"/]+)?/sa-ar/restaurants/regions/${CITY}/([^"/?#]+)"`, 'gi');
      let slugs = [...new Set([...html.matchAll(re)].map((m) => m[1]))];
      if (cfg.districts !== 'all') { const want = cfg.districts.split(',').map((s) => s.trim()); slugs = slugs.filter((s) => want.includes(decodeURIComponent(s))); }
      const pending = slugs.filter((s) => !db.done.includes(s));
      const dStop = () => stop() || Date.now() > t0 + cfg.discoveryMin * 60e3;
      let i = 0;
      await Promise.all(Array.from({ length: 2 }, async () => {
        while (i < pending.length && !dStop()) {
          const slug = pending[i++]; let zero = 0;
          for (let page = 1; page <= cfg.maxPages && !dStop(); page++) {
            const q = { city: 'الرياض', district: decodeURIComponent(slug) }; if (page > 1) q.page = page;
            const props = await jget(`/restaurants/regions/${CITY}/${slug}`, q);
            const list = (props?.vendorList?.data || []).filter((v) => v.id && !v.isDarkstore && (v.vertical || 'restaurants') === 'restaurants');
            if (!list.length) break;
            let fresh = 0;
            for (const v of list) { if (!db.vendors[v.id]) { db.vendors[v.id] = { id: v.id, c: v.chainId ?? null, n: v.chainName || '', s: v.status || '', d: slug, l: v.location ? [v.location.latitude, v.location.longitude] : null }; fresh++; } else { db.vendors[v.id].s = v.status || ''; if (v.location) db.vendors[v.id].l = [v.location.latitude, v.location.longitude]; } }
            zero = fresh ? 0 : zero + 1; if (zero >= 2) break;
            R.p.vendors = Object.keys(db.vendors).length;
            await sleep(cfg.delayMs);
          }
          if (!dStop()) db.done.push(slug);
        }
      }));
      db.complete = slugs.every((s) => db.done.includes(s)); if (db.complete) db.ts = Date.now();
    }
    await idb.set('vendors', db);
    R.p.vendors = Object.keys(db.vendors).length;

    // ---- menus ----
    R.p.phase = 'menus';
    const ids = Object.keys(db.vendors).sort((a, b) => (state.vendors[a]?.t ?? 0) - (state.vendors[b]?.t ?? 0));
    R.p.total = ids.length;
    const scanned = new Set();
    await pool(ids, cfg.concurrency, async (id) => {
      const k = db.vendors[id];
      try {
        const props = await jget(`/restaurants/regions/${CITY}/${k.d}/x-${id}`, { city: 'الرياض', district: decodeURIComponent(k.d), branch: `x-${id}` });
        if (props === null) { delete state.vendors[id]; delete db.vendors[id]; return; }
        const v = props.vendor;
        if (v && Array.isArray(props.vendorMenu)) {
          const items = {};
          for (const g of props.vendorMenu) for (const it of g.items || []) { const p = parseFloat(it.price); if (Number.isFinite(p) && it.id && it.name) items[it.id] = [p, String(it.name).trim()]; }
          state.vendors[id] = { c: v.chain_id ?? null, n: v.chain_name || k.n, s: v.status || '', d: k.d, l: k.l ?? null, t: Date.now(), i: items };
          scanned.add(id);
        }
      } catch (e) { if (e instanceof Blocked) { R.p.blocked = true; R.p.error = e.message; R.stopFlag = true; } }
      R.p.scanned = scanned.size;
      await sleep(cfg.delayMs + Math.random() * cfg.delayMs);
    });
    for (const id of Object.keys(state.vendors)) if (!db.vendors[id]) delete state.vendors[id];

    // ---- detect + save ----
    R.p.phase = 'detect';
    const found = detect(prev, state, {}, prevAlerts);
    const cmp = compareStats(prev, state, scanned);
    const alerts = mergeAlerts(prevAlerts, found, state, scanned);
    state.ts = Date.now();
    await idb.set('state', state); await idb.set('vendors', db); await idb.set('alerts', alerts);
    R.alerts = alerts;
    R.meta = {
      lastRun: new Date().toISOString(), durationMin: Math.round((Date.now() - t0) / 600) / 100,
      vendorsKnown: Object.keys(db.vendors).length, vendorsInState: Object.keys(state.vendors).length,
      vendorsScannedThisRun: scanned.size, itemsTotal: Object.values(state.vendors).reduce((n, v) => n + Object.keys(v.i).length, 0),
      discoveryComplete: db.complete, alertsActive: alerts.filter((a) => a.status === 'active').length,
      requests: R.p.req, errors: R.p.err, blocked: R.p.blocked, city: 'الرياض', hadPrevious: Object.keys(prev.vendors).length > 0, compared: cmp.items, changed: cmp.changed,
    };
    R.p.phase = 'done';
  } catch (e) {
    R.p.error = String(e); R.p.phase = 'error'; if (e instanceof Blocked) R.p.blocked = true;
  } finally { R.running = false; }
  return 'finished';
};
return 'radar loaded';
})()
