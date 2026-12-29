'use strict';
/* MATETA HTTP server — serves the static client and the authoritative API.
 * Run: node server/index.js   (PORT default 8787) */

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const engine = require('./engine');
const { Store } = require('./store');
const { Actor } = require('./actor');

const TABLE = JSON.parse(fs.readFileSync(path.join(__dirname, 'generated', 'table.json'), 'utf8'));
const PORT = Number(process.env.PORT || 8787);
const PUBLIC_DIR = path.join(__dirname, '..', 'public');

const store = new Store().load();
const actor = new Actor(store, TABLE);

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json',
  '.wasm': 'application/wasm', '.png': 'image/png', '.svg': 'image/svg+xml',
  '.data': 'application/octet-stream', '.unx': 'application/octet-stream',
  '.ico': 'image/x-icon',
};

const json = (res, code, obj) => {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(body);
};

/** Player identity: a signed cookie-ish header for the demo. Replace with real auth later. */
function playerId(req) {
  const h = req.headers['x-mateta-player'];
  if (typeof h === 'string' && /^[a-zA-Z0-9_-]{4,40}$/.test(h)) return h;
  return 'guest';
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let n = 0;
    const chunks = [];
    req.on('data', (c) => {
      n += c.length;
      if (n > 64 * 1024) { reject(new Error('body_too_large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); }
      catch (e) { reject(new Error('bad_json')); }
    });
    req.on('error', reject);
  });
}

const routes = {
  'GET /api/health': () => ({ ok: true, table: TABLE.version, clock: Date.now() }),

  'GET /api/table': () => ({ version: TABLE.version, houseEdge: TABLE.houseEdge, zones: TABLE.zones }),

  'GET /api/fair': () => ({
    version: TABLE.version,
    scale: TABLE.scale,
    commitments: store.commitments(),
    cursor: store.seedCursor,
    note: 'Seeds are assigned in sequence from this committed pool; a seed is revealed only after its round is terminal.',
  }),

  'GET /api/me': (req) => {
    const p = store.player(playerId(req));
    return {
      playerId: p.id, balance: p.balance, locked: p.locked,
      bestLedges: p.bestLedges, bestWin: p.bestWin, flags: p.flags, rounds: p.rounds,
      activeRound: store.activeRound(p.id) ? store.activeRound(p.id).roundId : null,
    };
  },

  'POST /api/start': async (req) => {
    actor.sweep();
    const b = await readBody(req);
    const out = actor.start(playerId(req), Number(b.stake), { deviceId: b.deviceId, inputEvents: b.inputEvents });
    if (out.error) return { error: out.error };
    return out;
  },

  'POST /api/landing': async (req) => {
    actor.sweep();
    const b = await readBody(req);
    return actor.reportLanding(playerId(req), String(b.roundId), Number(b.ledge), {
      sinceLastMs: b.sinceLastMs,
    });
  },

  'POST /api/cashout': async (req) => {
    actor.sweep();
    const b = await readBody(req);
    return actor.cashOut(playerId(req), String(b.roundId), b.mode === 'auto' ? 'auto' : 'manual');
  },

  'POST /api/continue': async (req) => {
    actor.sweep();
    const b = await readBody(req);
    return actor.continueRun(playerId(req), String(b.roundId));
  },

  'POST /api/reveal': async (req) => {
    const b = await readBody(req);
    return actor.reveal(playerId(req), String(b.roundId));
  },

  'GET /api/round': (req, url) => {
    actor.sweep();
    const id = url.searchParams.get('id');
    const r = store.rounds.get(id);
    if (!r) return { error: 'no_round' };
    if (r.playerId !== playerId(req)) return { error: 'wrong_player' };
    return {
      roundId: r.roundId, state: r.state, stake: r.stake, cp: r.cp, ledge: r.ledge,
      zone: r.zone, deadlineAt: r.deadlineAt, flags: r.flags, payout: r.payout,
    };
  },
};

function serveStatic(req, res, pathname) {
  const rel = pathname === '/' ? '/index.html' : pathname;
  const file = path.join(PUBLIC_DIR, path.normalize(rel).replace(/^(\.\.[\/\\])+/, ''));
  if (!file.startsWith(PUBLIC_DIR)) { res.writeHead(403); res.end(); return; }
  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404); res.end('not found'); return; }
    res.writeHead(200, {
      'content-type': MIME[path.extname(file)] || 'application/octet-stream',
      'cache-control': 'no-cache',
    });
    res.end(buf);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const key = `${req.method} ${url.pathname}`;
  if (routes[key]) {
    try {
      const out = await routes[key](req, url);
      json(res, out && out.error ? 400 : 200, out);
    } catch (e) {
      json(res, 400, { error: e.message || 'bad_request' });
    }
    return;
  }
  if (req.method === 'GET') return serveStatic(req, res, url.pathname);
  res.writeHead(405); res.end('method not allowed');
});

// Server-owned expiry sweep: nothing in the client decides when an offer dies.
const sweeper = setInterval(() => actor.sweep(), 250);
sweeper.unref();

if (require.main === module) {
  server.listen(PORT, () => {
    console.log(`MATETA listening on http://localhost:${PORT}  (table ${TABLE.version})`);
  });
}

module.exports = { server, store, actor, TABLE, sweeper };
