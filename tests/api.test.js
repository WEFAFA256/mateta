'use strict';
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const http = require('http');

process.env.MATETA_DATA = '/tmp/mateta-api-' + Math.random().toString(36).slice(2);
process.env.MATETA_CHECKPOINT_MS = '10000';

const { server, store } = require('../server/index');

let base;

function req(method, url, body, player = 'tester') {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const r = http.request(url, {
      method,
      agent: false,
      headers: {
        'content-type': 'application/json',
        'x-mateta-player': player,
        ...(data ? { 'content-length': Buffer.byteLength(data) } : {}),
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        try { resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString()) }); }
        catch (e) { resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString() }); }
      });
    });
    r.on('error', reject);
    if (data) r.write(data);
    r.end();
  });
}

test.before(async () => {
  await new Promise((res) => server.listen(0, res));
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(() => new Promise((res) => {
  if (server.closeAllConnections) server.closeAllConnections();
  server.close(res);
}));

test('health, table and fair endpoints respond', async () => {
  const health = await req('GET', base + '/api/health');
  assert.strictEqual(health.body.ok, true);

  const table = await req('GET', base + '/api/table');
  assert.strictEqual(table.body.version, 'v1');
  assert.strictEqual(table.body.zones.length, 6);
  assert.deepStrictEqual(table.body.zones.map((z) => z.multHundredths), [124, 161, 220, 303, 461, 746]);

  const fair = await req('GET', base + '/api/fair');
  assert.ok(fair.body.commitments.length >= 64);
  assert.ok(fair.body.commitments.every((c) => /^[0-9a-f]{64}$/.test(c.commitment)));
  assert.ok(fair.body.commitments.every((c) => !('seedHex' in c)), 'seeds must never leak');
});

test('a wager locks balance, reports landings, and can cash out at a checkpoint', async () => {
  const me0 = await req('GET', base + '/api/me');
  assert.strictEqual(me0.body.balance, 100000);

  const start = await req('POST', base + '/api/start', { stake: 10000, inputEvents: 10 });
  assert.strictEqual(start.status, 200);
  const roundId = start.body.round.roundId;
  assert.ok(/^[0-9a-f]{64}$/.test(start.body.round.commitment));

  const me1 = await req('GET', base + '/api/me');
  assert.strictEqual(me1.body.balance, 90000);
  assert.strictEqual(me1.body.locked, 10000);

  // drive landings until a checkpoint or a death
  let last = null;
  for (let ledge = 1; ledge <= 70; ledge++) {
    last = await req('POST', base + '/api/landing', { roundId, ledge, sinceLastMs: 400 });
    if (last.body.error) break;
    if (last.body.dead || last.body.checkpoint) break;
  }
  assert.ok(last.body.dead || last.body.checkpoint, 'expected terminal or checkpoint');

  if (last.body.checkpoint) {
    const cash = await req('POST', base + '/api/cashout', { roundId });
    assert.strictEqual(cash.status, 200);
    assert.strictEqual(cash.body.state, 'CASHED_OUT');
    assert.ok(Number.isInteger(cash.body.payout));
  } else {
    const me2 = await req('GET', base + '/api/me');
    assert.strictEqual(me2.body.locked, 0);
    assert.strictEqual(me2.body.balance, 90000);
  }
});

test('bad wagers are rejected by the server, not the client', async () => {
  const bad = await req('POST', base + '/api/start', { stake: 500 }, 'lowballer');
  assert.strictEqual(bad.status, 400);
  assert.strictEqual(bad.body.error, 'bad_stake');

  const huge = await req('POST', base + '/api/start', { stake: 999999 }, 'lowballer');
  assert.strictEqual(huge.body.error, 'insufficient_balance');
});

test('one round per player: a second start is refused', async () => {
  const a = await req('POST', base + '/api/start', { stake: 1000 }, 'racer');
  assert.ok(a.body.round);
  const b = await req('POST', base + '/api/start', { stake: 1000 }, 'racer');
  assert.strictEqual(b.body.error, 'round_active');
});

test('round state is only visible to its owner', async () => {
  const start = await req('POST', base + '/api/start', { stake: 1000 }, 'owner');
  const id = start.body.round.roundId;
  const peek = await req('GET', base + `/api/round?id=${id}`, null, 'intruder');
  assert.strictEqual(peek.body.error, 'wrong_player');
});

test('static client is served and no secrets are published', async () => {
  const idx = await req('GET', base + '/');
  assert.ok(String(idx.body).includes('Mateta'), 'branding present');
  const js = await req('GET', base + '/shell.js');
  assert.ok(String(js.body).includes('/api/landing'));
  assert.ok(!String(js.body).includes("localStorage.setItem('bunrush-adrenaline-state"));
});
