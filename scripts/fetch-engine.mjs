#!/usr/bin/env node
/* Downloads the untouched Run Bun Rush engine artifacts into public/.
 * They are large binaries (wasm/data/unx) and belong to the upstream repo, so they are
 * not committed here. Run once after cloning, before `node server/index.js`. */

import { createWriteStream } from 'node:fs';
import { mkdir, rename, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pipeline } from 'node:stream/promises';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC = join(ROOT, 'public');
const BASE = process.env.ENGINE_BASE ||
  'https://raw.githubusercontent.com/WEFAFA256/bunbun-rush/main';

const FILES = ['game.unx', 'runner.wasm', 'runner.data', 'runner.js', 'runner.json', 'audio-worklet.js'];

async function exists(p) {
  try { const s = await stat(p); return s.size > 0; } catch { return false; }
}

async function download(name) {
  const dest = join(PUBLIC, name);
  if (await exists(dest)) { console.log(`skip   ${name} (present)`); return; }
  const tmp = `${dest}.part`;
  const res = await fetch(`${BASE}/${name}`);
  if (!res.ok) throw new Error(`${name}: HTTP ${res.status}`);
  await pipeline(res.body, createWriteStream(tmp));
  await rename(tmp, dest);
  console.log(`got    ${name} (${(await stat(dest)).size} bytes)`);
}

await mkdir(PUBLIC, { recursive: true });
for (const f of FILES) await download(f);
console.log('engine artifacts ready in public/');
