import { createScanner } from './scanner.js';

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const BASE = 'https://hungerstation.com', CITY_ENC = '%D8%A7%D9%84%D8%B1%D9%8A%D8%A7%D8%B6';
const cap = window.Capacitor?.Plugins || {};
const VER = window.APP_VERSION || 'dev';
$('ver').textContent = 'v' + VER;
const toast = (m) => { const t = $('toast'); t.textContent = m; t.style.display = 'block'; clearTimeout(toast.t); toast.t = setTimeout(() => (t.style.display = 'none'), 3200); };
const num = (x) => Number(x).toLocaleString('ar-EG');

// ---------- storage (history lives on the phone) ----------
const idb = (() => {
  const open = () => new Promise((res, rej) => { const r = indexedDB.open('pgr-app', 1); r.onupgradeneeded = () => r.result.createObjectStore('kv'); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
  const tx = async (m, f) => { const d = await open(); return new Promise((res, rej) => { const t = d.transaction('kv', m); const o = f(t.objectStore('kv')); t.oncomplete = () => res(o && o.result); t.onerror = () => rej(t.error); }); };
  return { get: (k) => tx('readonly', (s) => s.get(k)), set: (k, v) => tx('readwrite', (s) => s.put(v, k)), del: (k) => tx('readwrite', (s) => s.delete(k)) };
})();

// ---------- settings (inputs saved automatically) ----------
const SET = ['q', 'band', 'radius', 'sort', 'type', 'maxp', 'mins', 'open', 'resv', 'favonly', 'hidv', 's_district', 's_every', 's_speed', 'd_drop', 'd_minold', 'd_mins', 'd_cross', 'd_br', 'n_on', 'n_min', 'n_rad'];
let cfgSaved = {}; try { cfgSaved = JSON.parse(localStorage.getItem('cfg') || '{}'); } catch {}
for (const id of SET) { const el = $(id); if (!(id in cfgSaved)) continue; if (el.type === 'checkbox') el.checked = !!cfgSaved[id]; else el.value = cfgSaved[id]; }
const val = (id) => ($(id).type === 'checkbox' ? $(id).checked : $(id).value);
const saveCfg = () => localStorage.setItem('cfg', JSON.stringify(Object.fromEntries(SET.map((id) => [id, val(id)]))));

// ---------- location ----------
let me = null; try { me = JSON.parse(localStorage.getItem('me') || 'null'); } catch {}
const km = (a, b) => { const t = (x) => x * Math.PI / 180, dLa = t(b[0] - a[0]), dLo = t(b[1] - a[1]); const h = Math.sin(dLa / 2) ** 2 + Math.cos(t(a[0])) * Math.cos(t(b[0])) * Math.sin(dLo / 2) ** 2; return 12742 * Math.asin(Math.sqrt(h)); };
const geoUi = () => { $('geo').textContent = me ? '📍 حدّث موقعي' : '📍 موقعي'; $('geoinfo').textContent = me ? `النطاق ${Number(val('radius')) ? val('radius') + ' كم' : 'مفتوح'}` : 'اسمح بالموقع للفلترة بالنطاق'; };
async function locate() {
  try {
    if (cap.Geolocation) { await cap.Geolocation.requestPermissions(); const p = await cap.Geolocation.getCurrentPosition({ enableHighAccuracy: true, timeout: 15000 }); me = { lat: p.coords.latitude, lng: p.coords.longitude }; }
    else me = await new Promise((res, rej) => navigator.geolocation.getCurrentPosition((p) => res({ lat: p.coords.latitude, lng: p.coords.longitude }), rej, { enableHighAccuracy: true, timeout: 15000 }));
    localStorage.setItem('me', JSON.stringify(me)); geoUi(); renderAll(); toast('اتحدد موقعك ✅');
  } catch { toast('لازم تسمح بصلاحية الموقع من إعدادات التطبيق'); }
}
$('geo').onclick = locate;

// ---------- data ----------
let alerts = [], meta = null, state = { vendors: {} }, hist = {}, runs = [], marks = {};
const ago = (ts) => { if (!ts) return '—'; const m = Math.max(0, Math.round((Date.now() - ts) / 60000)); return m < 1 ? 'دلوقتي' : m < 60 ? `من ${m} د` : m < 2880 ? `من ${Math.round(m / 60)} س` : `من ${Math.round(m / 1440)} يوم`; };
const stL = { OPEN: 'مفتوح', CLOSE: 'مقفول', CLOSED: 'مقفول', BUSY: 'مشغول' };
const radiusKm = () => Number(val('radius'));
const vname = (id) => state.vendors[id]?.n || '#' + id;

// ---------- alerts tab ----------
function renderAlerts() {
  const q = val('q').trim().toLowerCase(), [lo, hi] = val('band').split('-').map(Number), R = radiusKm(), sort = val('sort');
  const maxp = parseFloat(val('maxp')), mins = parseFloat(val('mins')), type = val('type');
  const rows = alerts.map((a) => {
    const b = a.branches.map((x) => ({ ...x, km: me && x.l ? km([me.lat, me.lng], x.l) : null })).sort((x, y) => (x.km ?? 1e9) - (y.km ?? 1e9));
    // a branch with unknown coordinates is kept (we can't prove it is outside the radius) and sorted last
    const inR = R && me ? b.filter((x) => x.km === null || x.km <= R) : b;
    return inR.length ? { ...a, branches: inR, minKm: inR[0].km } : null;
  }).filter(Boolean).filter((a) => {
    const mk = marks[a.key];
    if (mk === 'hide' ? !val('hidv') : val('hidv')) return false;
    if (val('favonly') && mk !== 'fav') return false;
    if (a.status !== 'active' && !val('resv')) return false;
    if (a.severity < lo || a.severity > hi + 1e-9) return false;
    if (type && a.type !== type) return false;
    if (!isNaN(maxp) && a.newPrice > maxp) return false;
    if (!isNaN(mins) && a.refPrice - a.newPrice < mins) return false;
    if (q && !(a.chain + ' ' + a.item + ' ' + a.branches.map((b) => vname(b.v)).join(' ')).toLowerCase().includes(q)) return false;
    return !val('open') || a.branches.some((b) => b.s === 'OPEN');
  }).sort((x, y) => x.status !== y.status ? (x.status === 'active' ? -1 : 1)
    : sort === 'near' ? (x.minKm ?? 1e9) - (y.minKm ?? 1e9) : sort === 'new' ? y.firstSeen - x.firstSeen
    : sort === 'price' ? x.newPrice - y.newPrice : sort === 'save' ? (y.refPrice - y.newPrice) - (x.refPrice - x.newPrice) : y.severity - x.severity);
  $('list').innerHTML = rows.length ? rows.map((a) => `<div class="card ${a.status === 'resolved' ? 'res' : ''}">
    <div class="top"><div><div class="chain">${marks[a.key] === 'fav' ? '⭐ ' : ''}${esc(a.chain)}</div><div class="item">${esc(a.item)}</div></div><div><span class="new">${a.newPrice}</span><span class="old">${a.refPrice}</span></div></div>
    <div class="badges"><span class="b pct">-${Math.round(a.severity * 100)}٪</span><span class="b">وفّر ${(a.refPrice - a.newPrice).toFixed(0)} ر.س</span><span class="b">${a.type === 'drop' ? 'نزل عن آخر قراءة' : 'أرخص من باقي الفروع'}</span><span class="b">${ago(a.firstSeen)}</span>${a.status === 'resolved' ? '<span class="b ok">اتصلح</span>' : a.isNew ? '<span class="b n">جديد</span>' : ''}</div>
    ${a.branches.slice(0, 6).map((b) => `<div class="br"><span>${esc(vname(b.v))} · <span class="${esc(b.s)}">${stL[b.s] || esc(b.s || '—')}</span>${b.km != null ? ` · ${b.km.toFixed(1)} كم` : ''}</span><span>${b.l ? `<a target="_blank" rel="noopener" href="https://www.google.com/maps?q=${b.l[0]},${b.l[1]}">خريطة</a>` : ''}<a target="_blank" rel="noopener" href="${BASE}/sa-ar/restaurants/regions/${CITY_ENC}/${b.d}/x-${b.v}">افتح ↗</a></span></div>`).join('')}
    ${a.branches.length > 6 ? `<div class="hint">+${a.branches.length - 6} فروع تانية</div>` : ''}
    <div class="acts"><button data-a="fav" data-k="${esc(a.key)}">${marks[a.key] === 'fav' ? '★ شيل' : '☆ مفضلة'}</button><button data-a="hide" data-k="${esc(a.key)}">${marks[a.key] === 'hide' ? '👁 رجّع' : '🙈 اخفي'}</button><button data-a="share" data-k="${esc(a.key)}">↗ شارك</button></div></div>`).join('')
    : '<div class="empty">مفيش أخطاء سعرية ظاهرة بالفلاتر دي 👌<br><span class="hint">جرّب توسّع الخصم أو النطاق، أو ابدأ فحص.</span></div>';
}
$('list').addEventListener('click', async (e) => {
  const b = e.target.closest('button[data-a]'); if (!b) return;
  const k = b.dataset.k, a = alerts.find((x) => x.key === k); if (!a) return;
  if (b.dataset.a === 'share') {
    const txt = `${a.chain} — ${a.item}\n${a.refPrice} ← ${a.newPrice} ريال (-${Math.round(a.severity * 100)}٪)\n${BASE}/sa-ar/restaurants/regions/${CITY_ENC}/${a.branches[0].d}/x-${a.branches[0].v}`;
    try { if (cap.Share) await cap.Share.share({ text: txt }); else if (navigator.share) await navigator.share({ text: txt }); else { await navigator.clipboard.writeText(txt); toast('اتنسخ'); } } catch {}
    return;
  }
  const t = b.dataset.a; if (marks[k] === t) delete marks[k]; else marks[k] = t;
  await idb.set('marks', marks); renderAlerts();
});

// ---------- history tab ----------
function renderHist() {
  const hs = Object.values(hist), act = hs.filter((h) => h.status === 'active').length;
  const total = runs.length, last = runs[runs.length - 1];
  $('stats').innerHTML = [[hs.length, 'تنبيه اتسجل'], [act, 'نشط دلوقتي'], [hs.length - act, 'اتصلح'], [hs.length ? Math.round(100 * Math.max(...hs.map((h) => h.sev))) + '٪' : '—', 'أعلى خصم'], [total, 'عدد الفحوصات'], [last ? num(last.items) : '—', 'أصناف في آخر فحص']]
    .map(([v, l]) => `<div class="st"><b>${typeof v === 'number' ? num(v) : v}</b><span>${l}</span></div>`).join('');
  const f = val('hf'), q = $('hq').value.trim().toLowerCase();
  const rows = hs.filter((h) => (!f || h.status === f) && (!q || (h.chain + ' ' + h.item).toLowerCase().includes(q))).sort((a, b) => b.firstSeen - a.firstSeen).slice(0, 150);
  $('hlist').innerHTML = rows.length ? rows.map((h) => `<div class="card"><div class="top"><div><div class="chain">${esc(h.chain)}</div><div class="item">${esc(h.item)}</div></div><div><span class="new">${h.newPrice}</span><span class="old">${h.refPrice}</span></div></div><div class="badges"><span class="b pct">-${Math.round(h.sev * 100)}٪</span><span class="b">أول ظهور ${ago(h.firstSeen)}</span>${h.status === 'resolved' ? `<span class="b ok">اتصلح · عاش ${Math.max(1, Math.round(((h.resolvedAt || h.lastSeen) - h.firstSeen) / 60000))} د</span>` : '<span class="b n">نشط</span>'}<span class="b">${h.branches} فرع</span></div></div>`).join('') : '<div class="empty">السجل فاضي لحد دلوقتي.</div>';
  $('runs').innerHTML = runs.length ? [...runs].reverse().slice(0, 15).map((r) => `<div class="br"><span>${ago(r.ts)} · ${num(r.vendors)} مطعم · ${r.min} د</span><span>${r.blocked ? '⚠️ حظر' : r.err ? r.err + ' خطأ' : '✅'} · ${r.alerts} تنبيه</span></div>`).join('') : '<div class="hint">لسه مفيش فحوصات.</div>';
}
$('hf').onchange = $('hq').oninput = renderHist;

// ---------- vendors tab ----------
function renderVend() {
  const q = $('vq').value.trim().toLowerCase(), R = radiusKm(), s = $('vsort').value;
  let list = Object.entries(state.vendors).map(([id, v]) => ({ id, n: v.n, c: v.c, s: v.s, d: v.d, l: v.l, items: Object.keys(v.i || {}).length, km: me && v.l ? km([me.lat, me.lng], v.l) : null }));
  const all = list.length; if (R && me) list = list.filter((v) => v.km !== null && v.km <= R);
  if (q) list = list.filter((v) => (v.n + ' ' + v.c).toLowerCase().includes(q));
  list.sort((a, b) => s === 'name' ? String(a.n).localeCompare(String(b.n), 'ar') : s === 'items' ? b.items - a.items : (a.km ?? 1e9) - (b.km ?? 1e9));
  $('vinfo').textContent = all ? `${num(list.length)} من ${num(all)} مطعم تم فحصهم${R && me ? ` (داخل ${R} كم)` : ''}` : 'لسه مفيش مطاعم متفحصة. ابدأ فحص.';
  $('vlist').innerHTML = list.slice(0, 120).map((v) => `<div class="br"><span>${esc(v.n)} · <span class="${esc(v.s)}">${stL[v.s] || esc(v.s || '—')}</span> · ${num(v.items)} صنف${v.km != null ? ` · ${v.km.toFixed(1)} كم` : ''}</span><a target="_blank" rel="noopener" href="${BASE}/sa-ar/restaurants/regions/${CITY_ENC}/${v.d || ''}/x-${v.id}">افتح ↗</a></div>`).join('');
}
$('vq').oninput = $('vsort').onchange = renderVend;

const renderAll = () => { renderAlerts(); renderHist(); renderVend(); geoUi(); renderMeta(); };
function renderMeta() {
  if (running) return;
  if (lastErr) { $('meta').textContent = lastErr; return; }
  if (!meta) return;
  $('meta').textContent = `آخر فحص ${ago(new Date(meta.lastRun).getTime())} · ${num(meta.vendorsInState)} مطعم · ${num(meta.itemsTotal)} صنف · ${num(meta.alertsActive)} تنبيه نشط${meta.blocked ? ' · ⚠️ هنقرستيشن رفض الطلبات (توقف)' : ''}${meta.hadPrevious ? '' : ' · أول فحص: المقارنة بين الفروع بس'}`;
}

// ---------- scanning ----------
const SPEED = { slow: { concurrency: 2, delayMs: 600 }, norm: { concurrency: 3, delayMs: 300 }, fast: { concurrency: 4, delayMs: 150 } };
const scanner = createScanner({ base: BASE, store: idb, onProgress: (p) => {
  const busy = p.phase === 'menus' || p.phase === 'discovery'; $('bar').style.display = busy ? 'block' : 'none';
  $('bari').style.width = p.total ? Math.round(100 * p.scanned / p.total) + '%' : '5%';
  if (p.phase === 'discovery') $('meta').textContent = `بدوّر على المطاعم… ${num(p.vendors)}`;
  else if (p.phase === 'menus') $('meta').textContent = `بقرا المنيوهات… ${num(p.scanned)}/${num(p.total)} (${p.total ? Math.round(100 * p.scanned / p.total) : 0}٪)`;
  else if (p.phase === 'error') { lastErr = (p.blocked ? '⚠️ هنقرستيشن رفض الطلبات (' : 'خطأ (') + (p.error || '') + ') — الفحص التلقائي اتوقف. استخدم «من الموقع».'; $('meta').textContent = lastErr; }
  else if (p.phase === 'done') lastErr = '';
} });
let running = false, timer = null, wake = null, lastErr = '';
async function notifyNew(list) {
  if (!val('n_on') || !cap.LocalNotifications) return;
  const min = Number(val('n_min')) / 100, R = radiusKm();
  const fresh = list.filter((a) => a.status === 'active' && a.isNew && a.severity >= min && (!val('n_rad') || !me || !R || a.branches.some((b) => b.l && km([me.lat, me.lng], b.l) <= R) )).slice(0, 5);
  if (!fresh.length) return;
  try { await cap.LocalNotifications.requestPermissions(); await cap.LocalNotifications.schedule({ notifications: fresh.map((a, i) => ({ id: (Date.now() % 1e9) + i, title: `${a.chain}: ${a.item}`, body: `${a.refPrice} ← ${a.newPrice} ريال (-${Math.round(a.severity * 100)}٪)` })) }); } catch {}
}
async function scan() {
  if (running) return; running = true; $('go').style.display = 'none'; $('stop').style.display = '';
  try { wake = await navigator.wakeLock?.request('screen'); } catch {}
  try {
    const r = await scanner.run({ districts: val('s_district').trim() || 'الياسمين', ...SPEED[val('s_speed')] || SPEED.norm, detect: {
      dropRatio: 1 - Number(val('d_drop')) / 100, dropMinOld: Number(val('d_minold')), minAbs: Number(val('d_mins')), crossRatio: Number(val('d_cross')) / 100, minBranches: Number(val('d_br')) } });
    await notifyNew(r.alerts);
  } catch {} finally { running = false; $('go').style.display = ''; $('stop').style.display = 'none'; try { await wake?.release(); } catch {} ; await load(); schedule(); }
}
function schedule() { clearTimeout(timer); if (lastErr || meta?.blocked) return; // never keep retrying against a block
  const m = Number(val('s_every')); if (m && !running) timer = setTimeout(scan, m * 60e3); }
async function load() {
  alerts = (await idb.get('alerts')) || []; meta = await idb.get('meta'); state = (await idb.get('state')) || { vendors: {} };
  hist = (await idb.get('history')) || {}; runs = (await idb.get('runs')) || []; marks = (await idb.get('marks')) || {};
  renderAll(); storInfo();
}
async function syncSite() {
  try {
    const [al, me2] = await Promise.all([fetch('../alerts.json?t=' + Date.now()).then((r) => r.json()), fetch('../meta.json?t=' + Date.now()).then((r) => r.json())]);
    const old = new Map(alerts.map((a) => [a.key, a]));
    alerts = (al.alerts || []).map((a) => ({ ...a, isNew: !old.has(a.key) && a.status === 'active' }));
    meta = { ...me2, source: 'site' };
    for (const a of alerts) { const h = hist[a.key] || { key: a.key, firstSeen: a.firstSeen }; Object.assign(h, { chain: a.chain, item: a.item, type: a.type, newPrice: a.newPrice, refPrice: a.refPrice, sev: Math.max(h.sev || 0, a.severity), lastSeen: a.lastSeen || Date.now(), status: a.status, resolvedAt: a.resolvedAt || null, branches: a.branches.length }); hist[a.key] = h; }
    await idb.set('alerts', alerts); await idb.set('meta', meta); await idb.set('history', hist);
    renderAll(); await notifyNew(alerts); toast(`اتحدّث من الموقع: ${alerts.filter((a) => a.status === 'active').length} تنبيه نشط`);
  } catch (e) { toast('تعذّر التحديث من الموقع: ' + (e.message || e)); }
}
$('sync').onclick = syncSite;
$('go').onclick = scan; $('stop').onclick = () => scanner.stop();

// ---------- storage / backup ----------
async function storInfo() {
  try {
    const p = await navigator.storage?.persisted?.(), e = await navigator.storage?.estimate?.();
    $('storinfo').textContent = `المساحة المستخدمة: ${e ? (e.usage / 1048576).toFixed(1) + ' MB' : '—'} · تخزين ثابت: ${p ? 'مفعّل ✅' : 'مش مفعّل'}`;
  } catch { $('storinfo').textContent = ''; }
}
$('persist').onclick = async () => { try { const ok = await navigator.storage.persist(); toast(ok ? 'التخزين اتثبّت ✅' : 'الجهاز رفض التثبيت'); } catch { toast('مش مدعوم'); } storInfo(); };
const KEYS = ['state', 'alerts', 'meta', 'history', 'runs', 'marks'];
$('exp').onclick = async () => {
  try {
    const dump = { app: 'price-glitch-radar', v: VER, at: Date.now(), cfg: JSON.parse(localStorage.getItem('cfg') || '{}'), me };
    for (const k of KEYS) dump[k] = await idb.get(k);
    const json = JSON.stringify(dump), name = `radar-backup-${new Date().toISOString().slice(0, 10)}.json`;
    if (cap.Filesystem && cap.Share) {
      const r = await cap.Filesystem.writeFile({ path: name, data: json, directory: 'CACHE', encoding: 'utf8' });
      await cap.Share.share({ title: name, url: r.uri, dialogTitle: 'احفظ النسخة الاحتياطية' });
    } else { const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([json], { type: 'application/json' })); a.download = name; a.click(); }
  } catch (e) { toast('تعذّر التصدير: ' + (e.message || e)); }
};
$('imp').onclick = () => $('impf').click();
$('impf').onchange = async () => {
  try {
    const d = JSON.parse(await $('impf').files[0].text()); if (d.app !== 'price-glitch-radar') throw new Error('ملف مش مناسب');
    for (const k of KEYS) if (d[k] != null) await idb.set(k, d[k]);
    if (d.cfg) localStorage.setItem('cfg', JSON.stringify(d.cfg)); if (d.me) localStorage.setItem('me', JSON.stringify(d.me));
    toast('اتسترجعت البيانات ✅'); setTimeout(() => location.reload(), 800);
  } catch (e) { toast('فشل الاسترجاع: ' + (e.message || e)); }
};
$('clr').onclick = async () => {
  if (!confirm('هيتمسح السجل وبيانات المقارنة (آخر الأسعار). الفحص الجاي هيبقى كأنه أول فحص. متأكد؟')) return;
  for (const k of [...KEYS, 'vendors']) await idb.del(k); await load(); toast('اتمسح');
};
$('about').textContent = `النسخة ${VER} · بيفحص منيوهات هنقرستيشن من موبايلك وبيقارن بآخر فحص وبين فروع نفس السلسلة. للمراقبة فقط.`;

// ---------- wiring ----------
for (const id of SET) { $(id).addEventListener('input', () => { saveCfg(); if (id === 's_every') schedule(); if (id.startsWith('s_') || id.startsWith('d_') || id.startsWith('n_')) return; renderAll(); }); }
document.querySelector('nav').addEventListener('click', (e) => { const b = e.target.closest('button[data-t]'); if (!b) return; document.querySelectorAll('nav button').forEach((x) => x.classList.toggle('on', x === b)); document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('on', t.id === 't-' + b.dataset.t)); scrollTo(0, 0); });
await load(); schedule();
try { await navigator.storage?.persist?.(); } catch {}
try { await cap.Geolocation?.requestPermissions(); await cap.LocalNotifications?.requestPermissions(); } catch {}
if (!me) locate();
