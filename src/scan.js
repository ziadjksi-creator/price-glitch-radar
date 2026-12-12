// Entry point: discover vendors -> scan menus -> detect price mistakes -> write ./out (published to the data branch).
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import {
  getHtml, pageProps, parseDistricts, parseVendorList, parseVendor,
  districtUrl, vendorUrl, sleep, stats, BASE, CITY_ENC,
} from './hs.js';
import { detect, mergeAlerts } from './detect.js';

const env = (k, d) => (process.env[k] !== undefined && process.env[k] !== '' ? process.env[k] : d);
const cfg = {
  out: env('OUT_DIR', 'out'),
  districts: env('DISTRICTS', 'all'), // "all" or comma-separated district names/slugs, e.g. "الياسمين,العليا"
  maxPages: Number(env('MAX_PAGES', 150)),
  concurrency: Number(env('CONCURRENCY', 5)),
  delayMs: Number(env('DELAY_MS', 150)),
  deadlineMin: Number(env('DEADLINE_MIN', 40)),
  discoveryMin: Number(env('DISCOVERY_MIN', 12)),
  discoveryTtlH: Number(env('DISCOVERY_TTL_H', 24)),
  maxVendors: Number(env('MAX_VENDORS', 100000)),
};

const t0 = Date.now();
const deadline = t0 + cfg.deadlineMin * 60e3;
const log = (...a) => console.log(`[${((Date.now() - t0) / 1000).toFixed(0)}s]`, ...a);

fs.mkdirSync(cfg.out, { recursive: true });
const P = (f) => path.join(cfg.out, f);
const readGz = (f) => { try { return JSON.parse(zlib.gunzipSync(fs.readFileSync(P(f)))); } catch { return null; } };
const writeGz = (f, o) => fs.writeFileSync(P(f), zlib.gzipSync(JSON.stringify(o), { level: 9 }));
const readJson = (f) => { try { return JSON.parse(fs.readFileSync(P(f), 'utf8')); } catch { return null; } };

async function pool(items, n, fn, stop) {
  let i = 0;
  await Promise.all(Array.from({ length: n }, async () => {
    while (i < items.length && !stop()) await fn(items[i++]);
  }));
}

// ---------- 1. discovery ----------
async function discover(db) {
  const now = Date.now();
  if (db.complete && now - db.ts < cfg.discoveryTtlH * 3600e3) {
    log(`discovery cached: ${Object.keys(db.vendors).length} vendors`);
    return;
  }
  if (db.complete) { db.done = []; db.complete = false; } // TTL expired -> start a new pass (keeps known vendors)

  const cityHtml = await getHtml(`${BASE}/sa-ar/restaurants/regions/${CITY_ENC}`);
  let districts = parseDistricts(cityHtml || '');
  if (!districts.length) throw new Error('no districts found on city page');
  if (cfg.districts !== 'all') {
    const want = cfg.districts.split(',').map((s) => s.trim()).filter(Boolean);
    districts = districts.filter((s) => want.some((w) => decodeURIComponent(s) === w || s === w));
    if (!districts.length) throw new Error('DISTRICTS filter matched nothing');
  }
  const pending = districts.filter((d) => !db.done.includes(d));
  log(`districts: ${districts.length}, pending: ${pending.length}`);

  const stopAt = Math.min(deadline, t0 + cfg.discoveryMin * 60e3);
  const stop = () => Date.now() > stopAt;

  await pool(pending, 3, async (slug) => {
    let zeroNew = 0;
    for (let page = 1; page <= cfg.maxPages && !stop(); page++) {
      let props;
      try { props = pageProps(await getHtml(districtUrl(slug, page))); } catch { break; }
      const list = parseVendorList(props);
      if (!list.length) break;
      let fresh = 0;
      for (const v of list) {
        if (!db.vendors[v.id]) { db.vendors[v.id] = { ...v, d: slug }; fresh++; }
        else { db.vendors[v.id].s = v.s; if (v.l) db.vendors[v.id].l = v.l; }
      }
      zeroNew = fresh ? 0 : zeroNew + 1;
      if (zeroNew >= 2) break;
      await sleep(cfg.delayMs);
    }
    if (!stop()) db.done.push(slug);
  }, stop);

  db.complete = districts.every((d) => db.done.includes(d));
  if (db.complete) db.ts = Date.now();
  log(`discovery: ${Object.keys(db.vendors).length} vendors, complete=${db.complete}`);
}

// ---------- 2. menu scan ----------
async function scanMenus(db, state) {
  const ids = Object.keys(db.vendors)
    .sort((a, b) => (state.vendors[a]?.t ?? 0) - (state.vendors[b]?.t ?? 0)) // oldest/never scanned first
    .slice(0, cfg.maxVendors);
  const scanned = new Set();
  const stop = () => Date.now() > deadline;
  let done = 0;

  await pool(ids, cfg.concurrency, async (id) => {
    const known = db.vendors[id];
    try {
      const html = await getHtml(vendorUrl(known.d, id));
      if (html === null) { delete state.vendors[id]; delete db.vendors[id]; return; }
      const v = parseVendor(pageProps(html));
      if (!v) return;
      state.vendors[id] = { c: v.c, n: v.n || known.n, s: v.s, d: known.d, l: known.l ?? null, t: Date.now(), i: v.i };
      scanned.add(id);
    } catch { /* counted in stats.errors */ }
    if (++done % 200 === 0) log(`scanned ${done}/${ids.length}`);
    await sleep(cfg.delayMs + Math.random() * cfg.delayMs);
  }, stop);

  // forget vendors no longer discovered
  for (const id of Object.keys(state.vendors)) if (!db.vendors[id]) delete state.vendors[id];
  log(`menus scanned: ${scanned.size}/${ids.length}`);
  return scanned;
}

// ---------- 3. notify (optional) ----------
async function notify(alerts) {
  const token = env('TELEGRAM_BOT_TOKEN', ''), chat = env('TELEGRAM_CHAT_ID', '');
  if (!token || !chat) return;
  const fresh = alerts.filter((a) => a.status === 'active' && a.isNew && a.severity >= 0.6).slice(0, 10);
  for (const a of fresh) {
    const b = a.branches[0];
    const text = `⚠️ ${a.chain} — ${a.item}\n${a.refPrice} → ${a.newPrice} ريال (${Math.round(a.severity * 100)}%-)\n${a.branches.length} فرع | ${b.s}\n${vendorUrl(b.d, b.v)}`;
    try {
      await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ chat_id: chat, text, disable_web_page_preview: true }),
      });
    } catch { /* ignore */ }
  }
}

// ---------- main ----------
const db = readGz('vendors.json.gz') || { ts: 0, done: [], complete: false, vendors: {} };
const prevState = readGz('state.json.gz') || { vendors: {} };
const prevAlerts = readJson('alerts.json')?.alerts || [];
const state = { vendors: structuredClone(prevState.vendors) };

await discover(db);
writeGz('vendors.json.gz', db);
const scanned = await scanMenus(db, state);

// detection compares previous snapshot (prevState) with the current one
const found = detect(prevState, state, {}, prevAlerts);
const alerts = mergeAlerts(prevAlerts, found, state, scanned);
await notify(alerts);

state.ts = Date.now();
writeGz('state.json.gz', state);
const itemsTotal = Object.values(state.vendors).reduce((n, v) => n + Object.keys(v.i).length, 0);
const meta = {
  lastRun: new Date().toISOString(),
  durationMin: Math.round((Date.now() - t0) / 600) / 100,
  vendorsKnown: Object.keys(db.vendors).length,
  vendorsInState: Object.keys(state.vendors).length,
  vendorsScannedThisRun: scanned.size,
  itemsTotal,
  discoveryComplete: db.complete,
  alertsActive: alerts.filter((a) => a.status === 'active').length,
  requests: stats.requests, errors: stats.errors,
  city: decodeURIComponent(CITY_ENC),
  hadPrevious: Object.keys(prevState.vendors).length > 0,
};
fs.writeFileSync(P('alerts.json'), JSON.stringify({ generatedAt: Date.now(), base: BASE, cityEnc: CITY_ENC, alerts }));
fs.writeFileSync(P('meta.json'), JSON.stringify(meta));
fs.copyFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'web', 'index.html'), P('index.html'));
log('done', JSON.stringify(meta));
