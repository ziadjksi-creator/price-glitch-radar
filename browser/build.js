// Builds browser/radar.js (single script to run inside a hungerstation.com tab) from radar.src.js + src/detect.js
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const dir = path.dirname(fileURLToPath(import.meta.url));
const detect = fs.readFileSync(path.join(dir, '..', 'src', 'detect.js'), 'utf8').replace(/^export /gm, '');
const src = fs.readFileSync(path.join(dir, 'radar.src.js'), 'utf8').replace('/*DETECT*/', detect);
fs.writeFileSync(path.join(dir, 'radar.js'), src);
console.log('radar.js', src.length, 'bytes');
