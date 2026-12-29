'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const engine = require('../server/engine');
const TABLE = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'server', 'generated', 'table.json'), 'utf8'));

test('table: ladder is derived from survival and stays under the 3% edge', () => {
  let F = 1;
  for (const z of TABLE.zones) {
    F *= z.survival;
    assert.ok(Math.abs(z.F - F) < 1e-9, `${z.key} F mismatch`);
    assert.ok(z.payoutEdge <= 0.9701, `${z.key} payout edge ${z.payoutEdge} exceeds cap`);
    assert.ok(z.payoutEdge > 0.965, `${z.key} payout edge ${z.payoutEdge} suspiciously low`);
  }
  assert.strictEqual(TABLE.checkpoints.length, 6);
  assert.deepStrictEqual(TABLE.zones.map((z) => z.multHundredths), [124, 161, 220, 303, 461, 746]);
});

test('landingRoll is deterministic and in range', () => {
  const seed = '11'.repeat(32);
  const a = engine.landingRoll(seed, 'r1', 1);
  const b = engine.landingRoll(seed, 'r1', 1);
  assert.strictEqual(a, b);
  assert.ok(a >= 0 && a < engine.SCALE);
  const c = engine.landingRoll(seed, 'r1', 2);
  assert.notStrictEqual(a, c);
});

test('landingRoll distribution is flat (chi-square) over 20k draws', () => {
  const seed = '22'.repeat(32);
  const bins = new Array(10).fill(0);
  const N = 20000;
  for (let i = 0; i < N; i++) bins[Math.floor((engine.landingRoll(seed, 'r9', i) / engine.SCALE) * 10)]++;
  const expected = N / 10;
  const chi = bins.reduce((acc, o) => acc + (o - expected) ** 2 / expected, 0);
  assert.ok(chi < 27.88, `chi-square ${chi.toFixed(2)} exceeds p=0.001 critical (9 df)`);
});

test('zoneForLedge maps cumulative thresholds', () => {
  assert.strictEqual(engine.zoneForLedge(TABLE, 1), 0);
  assert.strictEqual(engine.zoneForLedge(TABLE, 10), 0);
  assert.strictEqual(engine.zoneForLedge(TABLE, 11), 1);
  assert.strictEqual(engine.zoneForLedge(TABLE, 70), 5);
  assert.strictEqual(engine.zoneForLedge(TABLE, 200), 5); // clamps past the ladder
});

test('payout is integer UGX, floor, never float', () => {
  assert.strictEqual(engine.payout(10000, 124), 12400);
  assert.strictEqual(engine.payout(10000, 746), 74600);
  assert.strictEqual(engine.payout(3333, 161), 5366); // 3333*161/100 = 5366.13 -> 5366
  assert.ok(Number.isInteger(engine.payout(1, 124)));
});

test('decideLanding rejects skips and rewinds', () => {
  const round = { seedHex: '33'.repeat(32), roundId: 'r5', ledge: 0, cp: 0, stake: 10000, state: engine.S.PLAYING };
  assert.strictEqual(engine.decideLanding(TABLE, round, 2).reason, 'skip');
  const r2 = { ...round, ledge: 3 };
  assert.strictEqual(engine.decideLanding(TABLE, r2, 2).reason, 'rewind');
});

test('decideLanding opens the checkpoint exactly at the threshold landing', () => {
  // Find a seed whose rolls survive landings 1..10 so the CP1 boundary is reached.
  const round = { seedHex: null, roundId: 'rcp', ledge: 9, cp: 0, stake: 10000, state: engine.S.PLAYING };
  const haz = TABLE.zones[0].hazardNano;
  for (let t = 0; t < 20000; t++) {
    const seed = t.toString(16).padStart(64, '0');
    if (engine.landingRoll(seed, 'rcp', 10) >= haz) {
      round.seedHex = seed;
      const d = engine.decideLanding(TABLE, round, 10);
      assert.strictEqual(d.kind, 'checkpoint');
      assert.strictEqual(d.cp, 1);
      assert.strictEqual(d.multHundredths, 124);
      assert.strictEqual(d.payout, 12400);
      return;
    }
  }
  assert.fail('no surviving seed found');
});

test('a killing roll produces dead with the right zone', () => {
  const haz = TABLE.zones[0].hazardNano;
  for (let t = 0; t < 20000; t++) {
    const seed = t.toString(16).padStart(64, '0');
    if (engine.landingRoll(seed, 'rdead', 1) < haz) {
      const d = engine.decideLanding(TABLE, { seedHex: seed, roundId: 'rdead', ledge: 0, cp: 0, stake: 5000, state: engine.S.PLAYING }, 1);
      assert.strictEqual(d.kind, 'dead');
      assert.strictEqual(d.zone, 0);
      return;
    }
  }
  assert.fail('no killing seed found');
});

test('offer expiry is evaluated against the server clock only', () => {
  const r = { state: engine.S.AT_CHECKPOINT, deadlineAt: 1000 };
  assert.strictEqual(engine.offerExpired(r, 999), false);
  assert.strictEqual(engine.offerExpired(r, 1000), true);
  assert.strictEqual(engine.offerExpired({ ...r, state: engine.S.PLAYING }, 5000), false);
});
