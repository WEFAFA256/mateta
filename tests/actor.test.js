'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const engine = require('../server/engine');
const { Store } = require('../server/store');
const { Actor } = require('../server/actor');

const TABLE = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'server', 'generated', 'table.json'), 'utf8'));

const crypto = require('crypto');
/** Deterministic seed whose landings 1..10 all survive the PURPLE zone hazard. */
const SAFE_SEED = (() => {
  const haz = TABLE.zones[0].hazardNano;
  for (let t = 0; t < 100000; t++) {
    const seed = crypto.createHash('sha256').update('test-seed-' + t).digest('hex');
    let ok = true;
    for (let i = 1; i <= 10; i++) if (engine.landingRoll(seed, 'safe', i) < haz) { ok = false; break; }
    if (ok) return seed;
  }
  throw new Error('no safe seed');
})();

function fresh(clock = { t: 1000000 }) {
  process.env.MATETA_DATA = '/tmp/mateta-test-' + Math.random().toString(36).slice(2);
  process.env.MATETA_CHECKPOINT_MS = '10000';
  const store = new Store(() => clock.t).load();
  // Pin the next seed so tests are deterministic (round ids stay 'safe' for roll lookup).
  const seedHex = SAFE_SEED;
  store.takeSeed = () => ({ index: store.seedCursor++, seedHex, commitment: crypto.createHash('sha256').update(seedHex).digest('hex') });
  store.nextId = () => 'safe';
  const actor = new Actor(store, TABLE, () => clock.t);
  return { store, actor, clock };
}

/** Drives landings until the round reaches a checkpoint (or dies). */
function climbToCheckpoint(actor, player, roundId, clock) {
  for (let ledge = 1; ledge <= 80; ledge++) {
    clock.t += 500;
    const out = actor.reportLanding(player, roundId, ledge, { sinceLastMs: 500 });
    if (out.error) return out;
    if (out.checkpoint) return out;
    if (out.dead) return out;
  }
  return null;
}

test('start locks the stake and writes a balanced journal entry', () => {
  const { store, actor } = fresh();
  const out = actor.start('alice', 10000);
  assert.ok(out.round && out.round.roundId);
  const p = store.player('alice');
  assert.strictEqual(p.balance, 100000 - 10000);
  assert.strictEqual(p.locked, 10000);
  const j = store.journal.find((x) => x.key === `round:${out.round.roundId}:lock`);
  assert.strictEqual(j.entries.reduce((a, e) => a + e.amount, 0), 0);
});

test('bad stakes and double-start are rejected', () => {
  const { actor } = fresh();
  assert.strictEqual(actor.start('bob', 500).error, 'bad_stake');
  assert.strictEqual(actor.start('bob', 1000.5).error, 'bad_stake');
  assert.strictEqual(actor.start('bob', 200000).error, 'insufficient_balance');
  actor.start('bob', 1000);
  assert.strictEqual(actor.start('bob', 1000).error, 'round_active');
});

test('one active round per player, and seeds are assigned in sequence', () => {
  const { store, actor } = fresh();
  const a = actor.start('p1', 1000).round;
  const b = actor.start('p2', 1000).round;
  assert.strictEqual(b.seedIndex, a.seedIndex + 1);
  assert.strictEqual(store.seedCursor, 2);
});

test('checkpoint opens, cash-out credits exactly floor(stake*mult/100) once', () => {
  const { store, actor, clock } = fresh();
  const { round } = actor.start('carol', 10000);
  const cp = climbToCheckpoint(actor, 'carol', round.roundId, clock);
  assert.ok(cp.checkpoint, 'expected to reach a checkpoint');
  assert.strictEqual(cp.checkpoint.payout, 12400);

  const out = actor.cashOut('carol', round.roundId);
  assert.strictEqual(out.payout, 12400);
  assert.strictEqual(store.player('carol').balance, 90000 + 12400);
  assert.strictEqual(store.player('carol').locked, 0);
  assert.strictEqual(store.rounds.get(round.roundId).state, engine.S.CASHED_OUT);
});

test('cash-out is idempotent and a second request is refused', () => {
  const { store, actor, clock } = fresh();
  const { round } = actor.start('dave', 5000);
  climbToCheckpoint(actor, 'dave', round.roundId, clock);
  const first = actor.cashOut('dave', round.roundId);
  const second = actor.cashOut('dave', round.roundId);
  assert.strictEqual(first.payout, 6200);
  assert.strictEqual(second.error, 'no_offer');
  assert.strictEqual(store.journal.filter((j) => j.key === `round:${round.roundId}:payout`).length, 1);
  assert.strictEqual(store.player('dave').balance, 95000 + 6200);
});

test('expired offer cannot be continued: expiry owns the transition', () => {
  const { store, actor, clock } = fresh();
  const { round } = actor.start('erin', 10000);
  climbToCheckpoint(actor, 'erin', round.roundId, clock);
  clock.t += 10001;
  const out = actor.continueRun('erin', round.roundId);
  assert.strictEqual(out.state, engine.S.CASHED_OUT);
  assert.strictEqual(out.payout, 12400);
});

test('cash-out outside a checkpoint offer is refused', () => {
  const { actor } = fresh();
  const { round } = actor.start('frank', 1000);
  assert.strictEqual(actor.cashOut('frank', round.roundId).error, 'no_offer');
});

test('a death forfeits the stake to the house with a balanced journal', () => {
  const { store, actor, clock } = fresh();
  const { round } = actor.start('gina', 10000);
  let dead = null;
  for (let ledge = 1; ledge <= 400 && !dead; ledge++) {
    const r = store.rounds.get(round.roundId);
    if (r.state === engine.S.AT_CHECKPOINT) { actor.continueRun('gina', round.roundId); }
    clock.t += 500;
    const out = actor.reportLanding('gina', round.roundId, ledge, { sinceLastMs: 500 });
    if (out.dead) dead = out;
  }
  assert.ok(dead, 'expected a hazard death within 80 landings');
  assert.strictEqual(store.rounds.get(round.roundId).state, engine.S.BUSTED_FALL);
  assert.strictEqual(store.player('gina').balance, 90000);
  assert.strictEqual(store.player('gina').locked, 0);
  const j = store.journal.find((x) => x.key === `round:${round.roundId}:loss`);
  assert.strictEqual(j.entries.reduce((a, e) => a + e.amount, 0), 0);
});

test('landing reports must advance by exactly one and be owned by the player', () => {
  const { actor, clock } = fresh();
  const { round } = actor.start('hugo', 1000);
  assert.strictEqual(actor.reportLanding('hugo', round.roundId, 5).error, 'skip');
  assert.strictEqual(actor.reportLanding('ivy', round.roundId, 1).error, 'wrong_player');
  clock.t += 500;
  assert.ok(!actor.reportLanding('hugo', round.roundId, 1).error);
  clock.t += 500;
  assert.strictEqual(actor.reportLanding('hugo', round.roundId, 1).error, 'rewind');
});

test('seed is revealed only after the round is terminal', () => {
  const { store, actor, clock } = fresh();
  const { round } = actor.start('jane', 1000);
  assert.strictEqual(actor.reveal('jane', round.roundId).error, 'round_open');
  climbToCheckpoint(actor, 'jane', round.roundId, clock);
  actor.cashOut('jane', round.roundId);
  const rev = actor.reveal('jane', round.roundId);
  assert.strictEqual(rev.seedHex.length, 64);
  const recomputed = require('crypto').createHash('sha256').update(rev.seedHex).digest('hex');
  assert.strictEqual(recomputed, rev.commitment);
});

test('bot signals are recorded on the round, not silent-killed', () => {
  const { store, actor, clock } = fresh();
  const { round } = actor.start('bot', 1000, { inputEvents: 0 });
  const r = store.rounds.get(round.roundId);
  // 8 near-identical gaps + no input events
  for (let i = 1; i <= 8; i++) {
    clock.t += 500;
    actor.reportLanding('bot', round.roundId, i, { sinceLastMs: 500 });
  }
  assert.ok(r.flags.includes('regular_intervals'));
});

test('fast repeated reports are flagged', () => {
  const { store, actor, clock } = fresh();
  const { round } = actor.start('speedy', 1000);
  const r = store.rounds.get(round.roundId);
  clock.t += 10;
  actor.reportLanding('speedy', round.roundId, 1, {});
  clock.t += 10;
  actor.reportLanding('speedy', round.roundId, 2, {});
  assert.ok(r.flags.includes('fast_landings'));
});

test('liability cap blocks oversized wagers before the round starts', () => {
  const { actor } = fresh();
  // cap = 2% of 10,000,000 = 200,000 at 7.46x -> max stake ~26,809
  assert.strictEqual(actor.start('kate', 26810).error, 'over_liability_cap');
  assert.ok(actor.start('kate', 26809).round);
});

test('sweep auto-cashes-out expired offers on the server clock', () => {
  const { store, actor, clock } = fresh();
  const { round } = actor.start('liam', 10000);
  climbToCheckpoint(actor, 'liam', round.roundId, clock);
  clock.t += 20000;
  actor.sweep();
  const r = store.rounds.get(round.roundId);
  assert.strictEqual(r.state, engine.S.CASHED_OUT);
  assert.strictEqual(r.outcome, 'cashout_expired');
  assert.strictEqual(store.player('liam').balance, 90000 + 12400);
});
