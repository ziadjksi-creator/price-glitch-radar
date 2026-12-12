// End-to-end: mock HungerStation + real scan.js, three scenarios across several runs.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const execFileP = promisify(execFile);
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { startMock } from './mock-server.js';

const { server, port } = await startMock();
const out = fs.mkdtempSync(path.join(os.tmpdir(), 'pgr-'));
const base = `http://127.0.0.1:${port}`;

const run = async (label, extra = {}) => {
  try {
    await execFileP('node', ['src/scan.js'], {
      env: { ...process.env, BASE_URL: base, OUT_DIR: out, DELAY_MS: '0', CONCURRENCY: '4', ...extra },
    });
  } catch (e) { console.log(e.stdout, e.stderr); throw new Error(label + ' failed'); }
  const alerts = JSON.parse(fs.readFileSync(path.join(out, 'alerts.json'), 'utf8')).alerts;
  const meta = JSON.parse(fs.readFileSync(path.join(out, 'meta.json'), 'utf8'));
  console.log(`${label}: vendors=${meta.vendorsInState} items=${meta.itemsTotal} active=${alerts.filter((a) => a.status === 'active').length} resolved=${alerts.filter((a) => a.status === 'resolved').length}`);
  return { alerts, meta };
};
const set = (v, item, price) => fetch(`${base}/__set?v=${v}&item=${item}&price=${price}`).then((r) => r.text());

// run 1: baseline, nothing suspicious (pagination: 24 vendors over 2 districts x 2 pages)
let { alerts, meta } = await run('run1 baseline');
assert.equal(meta.vendorsInState, 24);
assert.equal(meta.itemsTotal, 24 * 12);
assert.equal(meta.discoveryComplete, true);
assert.equal(alerts.length, 0);
assert.ok(fs.existsSync(path.join(out, 'index.html')));

// run 2: planted glitch 78 -> 8 at one branch of chain 1
await set(1001, 100000, 8);
({ alerts } = await run('run2 glitch'));
assert.equal(alerts.length, 1);
assert.equal(alerts[0].type, 'drop');
assert.equal(alerts[0].refPrice, 78);
assert.equal(alerts[0].newPrice, 8);
assert.equal(alerts[0].isNew, true);
assert.equal(alerts[0].branches[0].v, 1001);

// run 3: nothing changed -> still active, no longer "new"
({ alerts } = await run('run3 unchanged'));
assert.equal(alerts.length, 1);
assert.equal(alerts[0].status, 'active');
assert.equal(alerts[0].isNew, false);

// run 4: first glitch fixed, a second one appears (chain 2: 95 -> 5)
await set(1001, 100000, 78);
await set(1010, 200001, 5);
({ alerts } = await run('run4 fix + new glitch'));
const act = alerts.filter((a) => a.status === 'active');
const res = alerts.filter((a) => a.status === 'resolved');
assert.equal(act.length, 1);
assert.equal(act[0].newPrice, 5);
assert.equal(act[0].chain, 'مطعم الشرق');
assert.equal(res.length, 1);
assert.equal(res[0].newPrice, 8);

// run 5: DISTRICTS filter on a fresh output dir only discovers that district
fs.rmSync(out, { recursive: true, force: true });
({ meta } = await run('run5 one district', { DISTRICTS: 'الياسمين' }));
assert.equal(meta.vendorsInState, 12);

server.close();
console.log('\nE2E OK');
