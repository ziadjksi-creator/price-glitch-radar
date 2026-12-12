import test from 'node:test';
import assert from 'node:assert/strict';
import { detect, mergeAlerts, norm } from '../src/detect.js';

const V = (c, n, s, items) => ({ c, n, s, d: 'd', i: Object.fromEntries(items.map(([id, p, name]) => [id, [p, name]])) });

test('drop 78 -> 8 is flagged, a 20% promo is not', () => {
  const prev = { vendors: { 1: V(1, 'A', 'OPEN', [[10, 78, 'برجر'], [11, 50, 'بطاطس']]) } };
  const cur = { vendors: { 1: V(1, 'A', 'OPEN', [[10, 8, 'برجر'], [11, 40, 'بطاطس']]) } };
  const f = detect(prev, cur);
  assert.equal(f.length, 1);
  assert.equal(f[0].type, 'drop');
  assert.equal(f[0].refPrice, 78);
  assert.equal(f[0].newPrice, 8);
  assert.ok(f[0].severity > 0.89);
});

test('cheap items and small absolute drops are ignored', () => {
  const prev = { vendors: { 1: V(1, 'A', 'OPEN', [[1, 10, 'x'], [2, 20, 'y']]) } };
  const cur = { vendors: { 1: V(1, 'A', 'OPEN', [[1, 1, 'x'], [2, 11, 'y']]) } };
  assert.equal(detect(prev, cur).length, 0);
});

test('cross-branch: one branch far below chain median is flagged without history', () => {
  const mk = (p) => V(7, 'سلسلة', 'OPEN', [[5, p, 'وجبة  دجاج']]);
  const cur = { vendors: { 1: mk(40), 2: mk(40), 3: mk(41), 4: mk(4) } };
  const f = detect({ vendors: {} }, cur);
  assert.equal(f.length, 1);
  assert.equal(f[0].type, 'cross');
  assert.equal(f[0].newPrice, 4);
  assert.deepEqual(f[0].branches.map((b) => b.v), [4]);
});

test('cross-branch needs enough branches', () => {
  const mk = (p) => V(7, 'س', 'OPEN', [[5, p, 'x']]);
  assert.equal(detect({ vendors: {} }, { vendors: { 1: mk(40), 2: mk(4) } }).length, 0);
});

test('chain-wide drop groups branches into one alert', () => {
  const p = (x) => V(9, 'سلسلة', 'OPEN', [[1, x, 'صنف']]);
  const prev = { vendors: { 1: p(60), 2: p(60), 3: p(60) } };
  const cur = { vendors: { 1: p(6), 2: p(6), 3: p(6) } };
  const f = detect(prev, cur);
  assert.equal(f.length, 1);
  assert.equal(f[0].branches.length, 3);
});

test('norm unifies arabic letter variants and digits', () => {
  assert.equal(norm('أَحْمَد ٣'), norm('احمد 3'));
});

test('alert lifecycle: new -> stays active while price stays -> resolved when fixed -> expires', () => {
  const now = 1_000_000;
  const prev = { vendors: { 1: V(1, 'A', 'OPEN', [[10, 78, 'برجر']]) } };
  const low = { vendors: { 1: V(1, 'A', 'OPEN', [[10, 8, 'برجر']]) } };
  const run1 = mergeAlerts([], detect(prev, low), low, new Set(['1']), now);
  assert.equal(run1[0].status, 'active');
  assert.equal(run1[0].isNew, true);

  // next run: price still 8, no longer a "drop" vs previous snapshot, alert must stay active
  const run2 = mergeAlerts(run1, detect(low, low), low, new Set(['1']), now + 60_000);
  assert.equal(run2[0].status, 'active');
  assert.equal(run2[0].isNew, false);
  assert.equal(run2[0].firstSeen, now);

  // not re-scanned this run: keep as is
  const run2b = mergeAlerts(run2, [], low, new Set(), now + 90_000);
  assert.equal(run2b[0].status, 'active');

  // price fixed
  const fixed = { vendors: { 1: V(1, 'A', 'OPEN', [[10, 78, 'برجر']]) } };
  const run3 = mergeAlerts(run2, detect(low, fixed), fixed, new Set(['1']), now + 120_000);
  assert.equal(run3[0].status, 'resolved');

  // resolved alerts disappear after the TTL
  const run4 = mergeAlerts(run3, [], fixed, new Set(['1']), now + 120_000 + 25 * 3600e3);
  assert.equal(run4.length, 0);
});

test('menu re-created with new ids: drop still caught through a unique name', () => {
  const prev = { vendors: { 1: V(1, 'A', 'OPEN', [[10, 78, 'برجر لحم'], [11, 12, 'بيبسي']]) } };
  const cur = { vendors: { 1: V(1, 'A', 'OPEN', [[90, 8, 'برجر  لحم'], [91, 12, 'بيبسي']]) } };
  const f = detect(prev, cur);
  assert.equal(f.length, 1);
  assert.equal(f[0].refPrice, 78);
  assert.equal(f[0].branches[0].i, '90');
});

test('name fallback is skipped for duplicate names or when the old item still exists', () => {
  const dup = { vendors: { 1: V(1, 'A', 'OPEN', [[10, 78, 'وجبة'], [11, 60, 'وجبة']]) } };
  assert.equal(detect(dup, { vendors: { 1: V(1, 'A', 'OPEN', [[90, 8, 'وجبة']]) } }).length, 0);
  const still = { vendors: { 1: V(1, 'A', 'OPEN', [[10, 78, 'وجبة']]) } };
  const renamed = { vendors: { 1: V(1, 'A', 'OPEN', [[10, 78, 'وجبة كبيرة'], [90, 8, 'وجبة']]) } };
  assert.equal(detect(still, renamed).length, 0);
});

test('price 0 (price depends on the option) is not reported', () => {
  const prev = { vendors: { 1: V(1, 'A', 'OPEN', [[10, 78, 'برجر']]) } };
  assert.equal(detect(prev, { vendors: { 1: V(1, 'A', 'OPEN', [[10, 0, 'برجر']]) } }).length, 0);
  const mk = (p) => V(7, 'س', 'OPEN', [[5, p, 'وجبة']]);
  assert.equal(detect({ vendors: {} }, { vendors: { 1: mk(40), 2: mk(40), 3: mk(41), 4: mk(0) } }).length, 0);
});

test('compareStats counts compared and changed items', async () => {
  const { compareStats } = await import('../src/detect.js');
  const prev = { vendors: { 1: V(1, 'A', 'OPEN', [[10, 78, 'x'], [11, 20, 'y']]), 2: V(1, 'A', 'OPEN', [[10, 78, 'x']]) } };
  const cur = { vendors: { 1: V(1, 'A', 'OPEN', [[10, 70, 'x'], [11, 20, 'y'], [12, 5, 'z']]), 2: V(1, 'A', 'OPEN', [[10, 80, 'x']]) } };
  assert.deepEqual(compareStats(prev, cur), { vendors: 2, items: 3, changed: 2, down: 1 });
  assert.deepEqual(compareStats(prev, cur, new Set(['1'])), { vendors: 1, items: 2, changed: 1, down: 1 });
});
