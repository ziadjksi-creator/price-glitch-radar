// Usage: node tools/publish.mjs output.json
// Takes the JSON printed by window.__radar.output() (from the in-browser scanner), builds the static site
// (index.html + alerts.json + meta.json) and force-pushes it as ONE commit to the `data` branch (GitHub Pages source).
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const { meta, alerts } = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const out = fs.mkdtempSync(path.join(os.tmpdir(), 'pgr-site-'));
fs.writeFileSync(path.join(out, 'alerts.json'), JSON.stringify({
  generatedAt: Date.now(), base: 'https://hungerstation.com', cityEnc: '%D8%A7%D9%84%D8%B1%D9%8A%D8%A7%D8%B6', alerts,
}));
fs.writeFileSync(path.join(out, 'meta.json'), JSON.stringify(meta));
fs.copyFileSync(path.join(root, 'web', 'index.html'), path.join(out, 'index.html'));
fs.writeFileSync(path.join(out, '.nojekyll'), '');
const remote = execFileSync('git', ['-C', root, 'remote', 'get-url', 'origin'], { encoding: 'utf8' }).trim();
// keep the live app bundle (published by the app-web workflow) that sits next to the site on the data branch
try {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pgr-old-'));
  execFileSync('git', ['clone', '-q', '--depth', '1', '--branch', 'data', remote, tmp], { stdio: 'ignore' });
  if (fs.existsSync(path.join(tmp, 'app'))) fs.cpSync(path.join(tmp, 'app'), path.join(out, 'app'), { recursive: true });
} catch {}
const git = (...a) => execFileSync('git', ['-C', out, '-c', 'user.name=price-glitch-radar', '-c', 'user.email=bot@users.noreply.github.com', ...a], { stdio: 'inherit' });
git('init', '-q', '-b', 'data');
git('add', '-A');
git('commit', '-q', '-m', `scan ${new Date().toISOString()}`);
git('push', '-q', '--force', remote, 'data');
console.log('published', fs.readdirSync(out));
