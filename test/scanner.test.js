import test from 'node:test';
import assert from 'node:assert/strict';
import { startMock } from './mock-server.js';
import { createScanner } from '../app/www/scanner.js';

const memStore = () => { const m = new Map(); return { get: async (k) => structuredClone(m.get(k)), set: async (k, v) => void m.set(k, structuredClone(v)) }; };

test('app scanner: discovery, menus, drop detection, locations, resolve', async () => {
  const { server, port } = await startMock();
  const base = `http://127.0.0.1:${port}`;
  const store = memStore();
  const sc = () => createScanner({ base, store });
  const set = (v, item, price) => fetch(`${base}/__set?v=${v}&item=${item}&price=${price}`).then((r) => r.text());
  const opts = { districts: 'الياسمين', delayMs: 0, concurrency: 4 };

  let r = await sc().run(opts);
  assert.equal(r.meta.vendorsInState, 12);
  assert.equal(r.meta.itemsTotal, 144);
  assert.equal(r.alerts.length, 0);
  assert.ok((await store.get('state')).vendors[Object.keys((await store.get('state')).vendors)[0]].l, 'location stored');

  await set(1001, 100000, 8); // chain 1 item0: 78 -> 8 at a Yasmin branch (even ids -> district 0 = الياسمين)
  r = await sc().run(opts);
  const act = r.alerts.filter((a) => a.status === 'active');
  assert.equal(act.length, 1);
  assert.equal(act[0].type, 'drop');
  assert.equal(act[0].newPrice, 8);
  assert.ok(act[0].branches[0].l, 'alert branch carries coordinates');

  await set(1001, 100000, 78);
  r = await sc().run(opts);
  assert.equal(r.alerts.filter((a) => a.status === 'resolved').length, 1);
  server.close();
});

test('app scanner stops on HTTP 403 (never fights a block)', async () => {
  const fetch403 = async (u) => ({ status: 403, ok: false, text: async () => '"buildId":"X"' });
  const sc = createScanner({ base: 'http://x', store: { get: async () => undefined, set: async () => {} }, fetchFn: fetch403 });
  await assert.rejects(sc.run({ delayMs: 0 }));
  assert.equal(sc.progress().phase, 'error');
});
