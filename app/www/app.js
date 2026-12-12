import { createScanner } from './scanner.js';

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const BASE = 'https://hungerstation.com', CITY_ENC = '%D8%A7%D9%84%D8%B1%D9%8A%D8%A7%D8%B6';
const cap = window.Capacitor?.Plugins || {};
$('ver').textContent = 'v' + (window.APP_VERSION || 'dev');

// ---- storage (history lives on the phone) ----
const idb = (() => {
  const open = () => new Promise((res, rej) => { const r = indexedDB.open('pgr-app', 1); r.onupgradeneeded = () => r.result.createObjectStore('kv'); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
  const tx = async (m, f) => { const d = await open(); return new Promise((res, rej) => { const t = d.transaction('kv', m); const o = f(t.objectStore('kv')); t.oncomplete = () => res(o && o.result); t.onerror = () => rej(t.error); }); };
  return { get: (k) => tx('readonly', (s) => s.get(k)), set: (k, v) => tx('readwrite', (s) => s.put(v, k)) };
})();

// ---- location ----
let me = null; try { me = JSON.parse(localStorage.getItem('me') || 'null'); } catch {}
const km = (a, b) => { const t = (x) => x * Math.PI / 180, dLa = t(b[0] - a[0]), dLo = t(b[1] - a[1]); const h = Math.sin(dLa / 2) ** 2 + Math.cos(t(a[0])) * Math.cos(t(b[0])) * Math.sin(dLo / 2) ** 2; return 12742 * Math.asin(Math.sqrt(h)); };
async function locate() {
  try {
    if (cap.Geolocation) { await cap.Geolocation.requestPermissions(); const p = await cap.Geolocation.getCurrentPosition({ enableHighAccuracy: true, timeout: 15000 }); me = { lat: p.coords.latitude, lng: p.coords.longitude }; }
    else me = await new Promise((res, rej) => navigator.geolocation.getCurrentPosition((p) => res({ lat: p.coords.latitude, lng: p.coords.longitude }), rej, { enableHighAccuracy: true, timeout: 15000 }));
    localStorage.setItem('me', JSON.stringify(me)); $('geo').textContent = '📍 موقعي محفوظ'; render();
  } catch { alert('لازم تسمح بصلاحية الموقع عشان أفلتر بالنطاق'); }
}
$('geo').onclick = locate; if (me) $('geo').textContent = '📍 موقعي محفوظ';

// ---- rendering ----
let alerts = [], meta = null;
const ago = (ts) => { const m = Math.max(0, Math.round((Date.now() - ts) / 60000)); return m < 1 ? 'دلوقتي' : m < 60 ? `من ${m} د` : m < 2880 ? `من ${Math.round(m / 60)} س` : `من ${Math.round(m / 1440)} يوم`; };
const stL = { OPEN: 'مفتوح', CLOSE: 'مقفول', CLOSED: 'مقفول', BUSY: 'مشغول' };
function render() {
  const q = $('q').value.trim().toLowerCase(), [lo, hi] = $('band').value.split('-').map(Number), radius = Number($('radius').value), sort = $('sort').value;
  const rows = alerts.map((a) => {
    if (!me || !radius) return a;
    const b = a.branches.map((x) => ({ ...x, km: x.l ? km([me.lat, me.lng], x.l) : null })).filter((x) => x.km !== null && x.km <= radius).sort((x, y) => x.km - y.km);
    return b.length ? { ...a, branches: b, minKm: b[0].km } : null;
  }).filter(Boolean).filter((a) => (a.status === 'active' || $('resv').checked) && a.severity >= lo && a.severity <= hi + 1e-9
    && (!q || (a.chain + ' ' + a.item).toLowerCase().includes(q)) && (!$('open').checked || a.branches.some((b) => b.s === 'OPEN')))
    .sort((x, y) => x.status !== y.status ? (x.status === 'active' ? -1 : 1) : sort === 'near' ? (x.minKm ?? 1e9) - (y.minKm ?? 1e9) : sort === 'new' ? y.firstSeen - x.firstSeen : sort === 'price' ? x.newPrice - y.newPrice : y.severity - x.severity);
  $('list').innerHTML = rows.length ? rows.map((a) => `<div class="card ${a.status === 'resolved' ? 'res' : ''}">
    <div class="top"><div><div class="chain">${esc(a.chain)}</div><div class="item">${esc(a.item)}</div></div><div><span class="new">${a.newPrice}</span><span class="old">${a.refPrice}</span></div></div>
    <div class="badges"><span class="b pct">-${Math.round(a.severity * 100)}٪</span><span class="b">${a.type === 'drop' ? 'نزل عن آخر قراءة' : 'أرخص من باقي الفروع'}</span><span class="b">${ago(a.firstSeen)}</span>${a.status === 'resolved' ? '<span class="b">اتصلح</span>' : a.isNew ? '<span class="b n">جديد</span>' : ''}</div>
    ${a.branches.slice(0, 6).map((b) => `<div class="br"><span>فرع #${b.v} · <span class="${esc(b.s)}">${stL[b.s] || esc(b.s || '—')}</span>${b.km != null ? ` · ${b.km.toFixed(1)} كم` : ''}</span><a target="_blank" rel="noopener" href="${BASE}/sa-ar/restaurants/regions/${CITY_ENC}/${b.d}/x-${b.v}">افتح ↗</a></div>`).join('')}</div>`).join('')
    : '<div class="empty">مفيش أخطاء سعرية ظاهرة في النطاق ده 👌</div>';
  if (meta) $('meta').textContent = `آخر فحص ${ago(new Date(meta.lastRun).getTime())} · ${meta.vendorsInState.toLocaleString('ar-EG')} مطعم · ${meta.itemsTotal.toLocaleString('ar-EG')} صنف${meta.blocked ? ' · ⚠️ هنقرستيشن رفض الطلبات (توقف)' : ''}${meta.hadPrevious ? '' : ' · أول فحص: المقارنة بين الفروع بس'}`;
}
for (const id of ['q', 'band', 'radius', 'sort', 'open', 'resv']) $(id).addEventListener('input', render);

// ---- scanning ----
const scanner = createScanner({ base: BASE, store: idb, onProgress: (p) => {
  $('bar').style.display = p.phase === 'menus' || p.phase === 'discovery' ? 'block' : 'none';
  $('bari').style.width = p.total ? Math.round(100 * p.scanned / p.total) + '%' : '5%';
  if (p.phase === 'discovery') $('meta').textContent = `بدوّر على المطاعم… ${p.vendors}`;
  else if (p.phase === 'menus') $('meta').textContent = `بقرا المنيوهات… ${p.scanned}/${p.total}`;
  else if (p.phase === 'error') $('meta').textContent = (p.blocked ? '⚠️ هنقرستيشن رفض الطلبات: ' : 'خطأ: ') + (p.error || '');
} });
let running = false, timer = null, wake = null;
async function notifyNew(list) {
  const fresh = list.filter((a) => a.status === 'active' && a.isNew && a.severity >= 0.6 && (!me || a.branches.some((b) => b.l && km([me.lat, me.lng], b.l) <= (Number($('radius').value) || 1e9)))).slice(0, 5);
  if (!fresh.length || !cap.LocalNotifications) return;
  try { await cap.LocalNotifications.requestPermissions(); await cap.LocalNotifications.schedule({ notifications: fresh.map((a, i) => ({ id: Date.now() % 1e9 + i, title: `${a.chain}: ${a.item}`, body: `${a.refPrice} ← ${a.newPrice} ريال (-${Math.round(a.severity * 100)}٪)` })) }); } catch {}
}
async function scan() {
  if (running) return; running = true; $('go').style.display = 'none'; $('stop').style.display = '';
  try { wake = await navigator.wakeLock?.request('screen'); } catch {}
  try {
    const r = await scanner.run({ districts: $('district').value.trim() || 'الياسمين' });
    alerts = r.alerts; meta = r.meta; await notifyNew(alerts);
  } catch {} finally { running = false; $('go').style.display = ''; $('stop').style.display = 'none'; try { await wake?.release(); } catch {}; await load(); schedule();
try { await cap.Geolocation?.requestPermissions(); await cap.LocalNotifications?.requestPermissions(); } catch {}
if (!me) locate(); }
}
function schedule() { clearTimeout(timer); const m = Number($('every').value); localStorage.setItem('every', m); if (m && !running) timer = setTimeout(scan, m * 60e3); }
async function load() { alerts = (await idb.get('alerts')) || []; meta = await idb.get('meta'); render(); }
$('go').onclick = scan; $('stop').onclick = () => scanner.stop(); $('every').onchange = schedule; $('every').value = localStorage.getItem('every') || '0';
await load(); schedule();
try { await cap.Geolocation?.requestPermissions(); await cap.LocalNotifications?.requestPermissions(); } catch {}
if (!me) locate();
