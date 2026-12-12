(() => {
if (window.__radar && window.__radar.running) return 'already running';
// Pricing-mistake detection.
//  1) "drop":  the same item at the same branch fell sharply since the previous snapshot (78 -> 8).
//  2) "cross": the same item (same chain + same name) is far cheaper at one branch than the chain median.
// Both work on compact states: { vendors: { [vendorId]: { c, n, s, d, i: { [itemId]: [price, name] } } } }

const DEFAULTS = {
  dropRatio: 0.5, // new <= old * dropRatio
  dropMinOld: 15, // ignore cheap items
  minAbs: 8, // minimum absolute saving in SAR
  crossRatio: 0.4, // price <= median * crossRatio
  crossMinMedian: 15,
  minBranches: 3, // branches of the chain that must carry the item
  ignoreZero: true, // price 0 on HungerStation means "price depends on the chosen option", not a mistake
};

function norm(s) {
  return String(s)
    .replace(/[ً-ٟـ]/g, '')
    .replace(/[أإآ]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/ة/g, 'ه')
    .replace(/[٠-٩]/g, (d) => '٠١٢٣٤٥٦٧٨٩'.indexOf(d))
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

const median = (a) => {
  const s = [...a].sort((x, y) => x - y);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const r2 = (x) => Math.round(x * 100) / 100;

function pushAlert(map, a, branch) {
  const key = `${a.type}|${a.chainId ?? 'v' + branch.v}|${norm(a.item)}|${a.newPrice}`;
  let e = map.get(key);
  if (!e) {
    e = { key, ...a, branches: [] };
    map.set(key, e);
  }
  e.branches.push(branch);
}

// normalized names that appear exactly once in a menu -> [itemId, [price, name]]  (duplicates -> null)
function uniqueNames(items) {
  const m = new Map();
  for (const [id, it] of Object.entries(items)) {
    const n = norm(it[1]);
    m.set(n, m.has(n) ? null : [id, it]);
  }
  return m;
}

/** @returns candidate alerts (not yet merged with history) */
function detect(prev, cur, opts = {}, knownAlerts = []) {
  const o = { ...DEFAULTS, ...opts };
  const found = new Map();

  // 1) drop vs previous snapshot
  for (const [vid, v] of Object.entries(cur.vendors)) {
    const pv = prev?.vendors?.[vid];
    if (!pv) continue;
    let pNames = null, cNames = null;
    for (const [iid, [p1, name]] of Object.entries(v.i)) {
      if (o.ignoreZero && p1 === 0) continue;
      let old = pv.i[iid];
      if (!old) {
        // the restaurant re-created its menu (new item ids) - typos usually happen exactly then.
        // Fall back to the item name, only when it is unique in both menus and the old item is really gone.
        pNames ??= uniqueNames(pv.i);
        cNames ??= uniqueNames(v.i);
        const n = norm(name);
        const hit = cNames.get(n) && pNames.get(n);
        if (!hit || hit[0] in v.i) continue;
        old = hit[1];
      }
      const p0 = old[0];
      if (p0 >= o.dropMinOld && p1 <= p0 * o.dropRatio && p0 - p1 >= o.minAbs) {
        pushAlert(
          found,
          { type: 'drop', chainId: v.c, chain: v.n, item: name, refPrice: p0, newPrice: p1 },
          { v: Number(vid), i: iid, s: v.s, d: v.d, l: v.l },
        );
      }
    }
  }

  // 2) cross-branch vs chain median
  const byChain = new Map(); // chain|name -> Map(vid -> {price,iid,name})
  for (const [vid, v] of Object.entries(cur.vendors)) {
    if (v.c == null) continue;
    for (const [iid, [p, name]] of Object.entries(v.i)) {
      if (o.ignoreZero && p === 0) continue;
      const k = `${v.c}|${norm(name)}`;
      let m = byChain.get(k);
      if (!m) byChain.set(k, (m = new Map()));
      const ex = m.get(vid);
      if (!ex || p < ex.price) m.set(vid, { price: p, iid, name });
    }
  }
  for (const m of byChain.values()) {
    if (m.size < o.minBranches) continue;
    const med = median([...m.values()].map((x) => x.price));
    if (med < o.crossMinMedian) continue;
    for (const [vid, x] of m) {
      if (x.price <= med * o.crossRatio && med - x.price >= o.minAbs) {
        const v = cur.vendors[vid];
        pushAlert(
          found,
          { type: 'cross', chainId: v.c, chain: v.n, item: x.name, refPrice: r2(med), newPrice: x.price },
          { v: Number(vid), i: x.iid, s: v.s, d: v.d, l: v.l },
        );
      }
    }
  }

  // a "drop" that is also a "cross" for the same branch/item is reported once (as the drop)
  const out = [...found.values()];
  const dropKeys = new Set();
  for (const a of out) if (a.type === 'drop') for (const b of a.branches) dropKeys.add(`${b.v}|${b.i}`);
  // ...and a branch/item/price already tracked by an active alert (of another type) is not reported twice
  for (const k of knownAlerts) if (k.status === 'active' && k.type === 'drop') for (const b of k.branches) dropKeys.add(`${b.v}|${b.i}`);
  const result = [];
  for (const a of out) {
    if (a.type === 'cross') {
      a.branches = a.branches.filter((b) => !dropKeys.has(`${b.v}|${b.i}`));
      if (!a.branches.length) continue;
    }
    a.severity = r2(1 - a.newPrice / a.refPrice);
    result.push(a);
  }
  return result.sort((x, y) => y.severity - x.severity);
}

/**
 * Merge freshly detected candidates into the persisted alert list.
 * - keeps firstSeen for known alerts
 * - re-verifies existing alerts against the current prices of the branches that were re-scanned this run
 * - an alert whose branches all returned to another price is marked resolved (kept 24h for visibility)
 */
function mergeAlerts(prevAlerts, found, cur, scanned, now = Date.now(), resolvedTtlMs = 24 * 3600e3) {
  const map = new Map();
  for (const a of prevAlerts) map.set(a.key, a);

  const result = [];
  const handled = new Set();

  for (const f of found) {
    handled.add(f.key);
    const old = map.get(f.key);
    result.push({
      ...f,
      status: 'active',
      firstSeen: old?.firstSeen ?? now,
      lastSeen: now,
      isNew: !old || old.status === 'resolved',
    });
  }

  for (const a of prevAlerts) {
    if (handled.has(a.key)) continue;
    if (a.status === 'resolved') {
      if (now - a.resolvedAt < resolvedTtlMs) result.push({ ...a, isNew: false });
      continue;
    }
    // active alert not re-detected this run: check each branch's current price
    const still = [];
    let anyChecked = false;
    for (const b of a.branches) {
      const v = cur.vendors[b.v];
      if (!v) continue; // vendor vanished -> treat as resolved
      if (!scanned.has(String(b.v))) {
        still.push(b); // not re-scanned this run: keep as is
        continue;
      }
      anyChecked = true;
      const it = v.i[b.i];
      if (it && it[0] === a.newPrice) still.push({ ...b, s: v.s });
    }
    if (still.length) result.push({ ...a, branches: still, isNew: false });
    else result.push({ ...a, status: 'resolved', resolvedAt: now, isNew: false, _checked: anyChecked });
  }

  return result
    .map(({ _checked, ...r }) => r)
    .sort((x, y) => (x.status === y.status ? y.severity - x.severity : x.status === 'active' ? -1 : 1));
}

/**
 * Diagnostics: how many items were compared with the previous snapshot (same branch, same item id)
 * and how many of them changed price. `only` (Set of vendor ids) limits it to the branches re-read this run.
 */
function compareStats(prev, cur, only = null) {
  let vendors = 0, items = 0, changed = 0, down = 0;
  for (const [vid, v] of Object.entries(cur.vendors)) {
    const pv = prev?.vendors?.[vid];
    if (!pv || (only && !only.has(String(vid)))) continue;
    vendors++;
    for (const [iid, [p1]] of Object.entries(v.i)) {
      const old = pv.i[iid];
      if (!old) continue;
      items++;
      if (old[0] !== p1) { changed++; if (p1 < old[0]) down++; }
    }
  }
  return { vendors, items, changed, down };
}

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
