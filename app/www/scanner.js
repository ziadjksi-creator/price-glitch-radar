// Phone-side scanner: discovers vendors for a district and reads menus through the site's own light JSON endpoints.
// Pure logic (no DOM): `fetchFn` and `store` are injected so it runs in the app (native HTTP) and in Node tests.
import { detect, mergeAlerts, compareStats } from './detect.js?v=__BUILD__';

export class Blocked extends Error {}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function createScanner({ base = 'https://hungerstation.com', city = 'الرياض', store, fetchFn = fetch, onProgress = () => {} }) {
  const CITY = encodeURIComponent(city);
  const P = { phase: 'idle', req: 0, err: 0, scanned: 0, total: 0, vendors: 0, blocked: false, error: null };
  let buildId = null, stopFlag = false;
  const emit = () => onProgress({ ...P });

  async function jget(path, q) {
    const u = `${base}/_next/data/${buildId}/sa-ar${path}.json?${new URLSearchParams(q)}`;
    for (let a = 0; a < 3; a++) {
      P.req++;
      const r = await fetchFn(u, { cache: 'no-store' });
      if (r.status === 403 || r.status === 429) throw new Blocked('HTTP ' + r.status);
      if (r.status === 404) return null;
      if (r.ok) return (await r.json()).pageProps;
      await sleep(1500 * 2 ** a);
    }
    P.err++;
    throw new Error('failed ' + u);
  }

  async function run(o = {}) {
    const cfg = { districts: 'الياسمين', concurrency: 3, delayMs: 300, maxPages: 150, deadlineMin: 25, ttlH: 24, ...o };
    const t0 = Date.now(), deadline = t0 + cfg.deadlineMin * 60e3;
    stopFlag = false; Object.assign(P, { phase: 'init', req: 0, err: 0, scanned: 0, total: 0, vendors: 0, blocked: false, error: null });
    const stop = () => stopFlag || Date.now() > deadline;
    try {
      const db = (await store.get('vendors')) || { ts: 0, done: [], complete: false, vendors: {}, scope: '' };
      const prev = (await store.get('state')) || { vendors: {} };
      const prevAlerts = (await store.get('alerts')) || [];
      if (db.scope !== cfg.districts) { db.scope = cfg.districts; db.done = []; db.complete = false; db.vendors = {}; }
      const state = { vendors: structuredClone(prev.vendors) };

      // ---- discovery ----
      P.phase = 'discovery'; emit();
      if (db.complete && Date.now() - db.ts >= cfg.ttlH * 3600e3) { db.done = []; db.complete = false; }
      const cr = await fetchFn(`${base}/sa-ar/restaurants/regions/${CITY}`, { cache: 'no-store' });
      if (cr.status === 403 || cr.status === 429) throw new Blocked('HTTP ' + cr.status);
      const cityHtml = await cr.text();
      buildId = (/"buildId":"([^"]+)"/.exec(cityHtml) || [])[1];
      if (!buildId) throw new Error('buildId not found');
      if (!db.complete) {
        const re = new RegExp(`href="(?:https?://[^"/]+)?/sa-ar/restaurants/regions/${CITY}/([^"/?#]+)"`, 'gi');
        let slugs = [...new Set([...cityHtml.matchAll(re)].map((m) => m[1]))];
        const want = cfg.districts === 'all' ? null : cfg.districts.split(',').map((s) => s.trim());
        if (want) slugs = slugs.filter((s) => want.includes(decodeURIComponent(s)));
        const pending = slugs.filter((s) => !db.done.includes(s));
        for (const slug of pending) {
          let zero = 0;
          for (let page = 1; page <= cfg.maxPages && !stop(); page++) {
            const q = { city, district: decodeURIComponent(slug) }; if (page > 1) q.page = page;
            const props = await jget(`/restaurants/regions/${CITY}/${slug}`, q);
            const list = (props?.vendorList?.data || []).filter((v) => v.id && !v.isDarkstore && (v.vertical || 'restaurants') === 'restaurants');
            if (!list.length) break;
            let fresh = 0;
            for (const v of list) {
              const l = v.location ? [v.location.latitude, v.location.longitude] : null;
              if (!db.vendors[v.id]) { db.vendors[v.id] = { id: v.id, c: v.chainId ?? null, n: v.chainName || '', s: v.status || '', d: slug, l }; fresh++; }
              else { db.vendors[v.id].s = v.status || ''; if (l) db.vendors[v.id].l = l; }
            }
            zero = fresh ? 0 : zero + 1; if (zero >= 2) break;
            P.vendors = Object.keys(db.vendors).length; emit();
            await sleep(cfg.delayMs);
          }
          if (!stop()) db.done.push(slug);
        }
        db.complete = slugs.every((s) => db.done.includes(s)); if (db.complete) db.ts = Date.now();
      }
      await store.set('vendors', db);
      P.vendors = Object.keys(db.vendors).length;

      // ---- menus ----
      P.phase = 'menus';
      const ids = Object.keys(db.vendors).sort((a, b) => (state.vendors[a]?.t ?? 0) - (state.vendors[b]?.t ?? 0));
      P.total = ids.length; emit();
      const scanned = new Set();
      let i = 0;
      await Promise.all(Array.from({ length: cfg.concurrency }, async () => {
        while (i < ids.length && !stop()) {
          const id = ids[i++], k = db.vendors[id];
          try {
            const props = await jget(`/restaurants/regions/${CITY}/${k.d}/x-${id}`, { city, district: decodeURIComponent(k.d), branch: `x-${id}` });
            if (props === null) { delete state.vendors[id]; delete db.vendors[id]; continue; }
            const v = props.vendor;
            if (v && Array.isArray(props.vendorMenu)) {
              const items = {};
              for (const g of props.vendorMenu) for (const it of g.items || []) { const p = parseFloat(it.price); if (Number.isFinite(p) && it.id && it.name) items[it.id] = [p, String(it.name).trim()]; }
              state.vendors[id] = { c: v.chain_id ?? null, n: v.chain_name || k.n, s: v.status || '', d: k.d, l: k.l ?? null, t: Date.now(), i: items };
              scanned.add(id);
            }
          } catch (e) { if (e instanceof Blocked) { P.blocked = true; P.error = e.message; stopFlag = true; } }
          P.scanned = scanned.size; if (scanned.size % 25 === 0) emit();
          await sleep(cfg.delayMs + Math.random() * cfg.delayMs);
        }
      }));
      for (const id of Object.keys(state.vendors)) if (!db.vendors[id]) delete state.vendors[id];

      // ---- detect + save ----
      P.phase = 'detect'; emit();
      const found = detect(prev, state, cfg.detect || {}, prevAlerts);
      const cmp = compareStats(prev, state, scanned);
      const alerts = mergeAlerts(prevAlerts, found, state, scanned);
      state.ts = Date.now();
      await store.set('state', state); await store.set('vendors', db); await store.set('alerts', alerts);
      const meta = {
        lastRun: new Date().toISOString(), durationMin: Math.round((Date.now() - t0) / 600) / 100,
        vendorsKnown: Object.keys(db.vendors).length, vendorsInState: Object.keys(state.vendors).length,
        vendorsScannedThisRun: scanned.size, itemsTotal: Object.values(state.vendors).reduce((n, v) => n + Object.keys(v.i).length, 0),
        discoveryComplete: db.complete, alertsActive: alerts.filter((a) => a.status === 'active').length,
        compared: cmp.items, changed: cmp.changed,
        requests: P.req, errors: P.err, blocked: P.blocked, hadPrevious: Object.keys(prev.vendors).length > 0,
      };
      await store.set('meta', meta);
      // permanent history on the phone: every alert ever seen (kept after it is fixed) + a log of scan runs
      const hist = (await store.get('history')) || {};
      for (const a of alerts) {
        const h = hist[a.key] || { key: a.key, firstSeen: a.firstSeen };
        Object.assign(h, { chain: a.chain, item: a.item, type: a.type, newPrice: a.newPrice, refPrice: a.refPrice, sev: Math.max(h.sev || 0, a.severity), lastSeen: a.lastSeen || Date.now(), status: a.status, resolvedAt: a.resolvedAt || null, branches: a.branches.length });
        hist[a.key] = h;
      }
      const keep = Object.values(hist).sort((a, b) => (b.lastSeen || 0) - (a.lastSeen || 0)).slice(0, 3000);
      await store.set('history', Object.fromEntries(keep.map((h) => [h.key, h])));
      const runs = ((await store.get('runs')) || []).concat([{ ts: Date.now(), min: meta.durationMin, vendors: meta.vendorsScannedThisRun, items: meta.itemsTotal, alerts: meta.alertsActive, err: P.err, blocked: P.blocked }]).slice(-60);
      await store.set('runs', runs);
      P.phase = 'done'; emit();
      return { meta, alerts };
    } catch (e) {
      P.error = String(e); P.phase = 'error'; if (e instanceof Blocked) P.blocked = true; emit();
      throw e;
    }
  }

  return { run, stop: () => { stopFlag = true; }, progress: () => ({ ...P }) };
}
