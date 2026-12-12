// Pricing-mistake detection.
//  1) "drop":  the same item at the same branch fell sharply since the previous snapshot (78 -> 8).
//  2) "cross": the same item (same chain + same name) is far cheaper at one branch than the chain median.
// Both work on compact states: { vendors: { [vendorId]: { c, n, s, d, i: { [itemId]: [price, name] } } } }

export const DEFAULTS = {
  dropRatio: 0.5, // new <= old * dropRatio
  dropMinOld: 15, // ignore cheap items
  minAbs: 8, // minimum absolute saving in SAR
  crossRatio: 0.4, // price <= median * crossRatio
  crossMinMedian: 15,
  minBranches: 3, // branches of the chain that must carry the item
  ignoreZero: true, // price 0 on HungerStation means "price depends on the chosen option", not a mistake
};

export function norm(s) {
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
export function detect(prev, cur, opts = {}, knownAlerts = []) {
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
export function mergeAlerts(prevAlerts, found, cur, scanned, now = Date.now(), resolvedTtlMs = 24 * 3600e3) {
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
export function compareStats(prev, cur, only = null) {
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
