'use strict';
/* MATETA round actor — the only place a round changes state.
 * All timers, all kills, all money come from here. The client is a renderer. */

const engine = require('./engine');

const MAX_REPORTS_PER_SEC = 30;      // degrades cut-scenes / bots
const MAX_LEDGES_PER_SEC = 30;       // physical plausibility ceiling
const CHECKPOINT_MS = Number(process.env.MATETA_CHECKPOINT_MS || 10000);

class Actor {
  constructor(store, table, now = () => Date.now()) {
    this.store = store;
    this.table = table;
    this.now = now;
  }

  // ------------------------------------------------------------ start
  start(playerId, stake, meta = {}) {
    const p = this.store.player(playerId);
    if (!Number.isInteger(stake) || stake < Number(process.env.MATETA_MIN_STAKE || 1000)) {
      return { error: 'bad_stake' };
    }
    if (stake > p.balance) return { error: 'insufficient_balance' };
    if (this.store.activeRound(playerId)) return { error: 'round_active' };

    const worst = Math.floor((stake * 746) / 100);
    if (worst > this.store.liabilityCap()) return { error: 'over_liability_cap' };
    if (this.store.openLiability() + worst > Math.floor(10000000 * 0.10)) {
      return { error: 'aggregate_cap' };
    }

    const seed = this.store.takeSeed();
    const roundId = this.store.nextId();
    const round = {
      roundId,
      playerId,
      stake,
      state: engine.S.PLAYING,
      ledge: 0,
      cp: 0,
      zone: -1,
      seedHex: seed.seedHex,
      commitment: seed.commitment,
      seedIndex: seed.index,
      deadlineAt: null,
      createdAt: this.now(),
      lastReportAt: this.now(),
      reports: 0,
      landedAt: [],
      inputEvents: Number(meta.inputEvents || 0),
      deviceId: meta.deviceId || null,
      flags: [],
      outcome: null,
      payout: 0,
    };

    // stake locked: balance -> locked, double-entry
    p.balance -= stake;
    p.locked += stake;
    p.rounds += 1;
    this.store.post(`round:${roundId}:lock`, [
      { account: `player:${playerId}:available`, amount: -stake },
      { account: `player:${playerId}:locked`, amount: stake },
    ]);
    this.store.rounds.set(roundId, round);
    this.store.persist();
    return { round: publicRound(round) };
  }

  // ------------------------------------------------------------ landing
  reportLanding(playerId, roundId, ledge, meta = {}) {
    const r = this.store.rounds.get(roundId);
    if (!r) return { error: 'no_round' };
    if (r.playerId !== playerId) return { error: 'wrong_player' };
    const now = this.now();
    if (r.state !== engine.S.PLAYING) return { error: 'not_playing', state: r.state };

    // ---- bot/plausibility signals (recorded, never silent-kill) ----
    if (now - r.lastReportAt < 33) r.flags.push('fast_landings');
    if (Number(meta.sinceLastMs) > 0) r.landedAt.push(Number(meta.sinceLastMs));
    if (r.landedAt.length >= 8) {
      const g = r.landedAt.slice(-8);
      const mean = g.reduce((a, b) => a + b, 0) / g.length;
      const sd = Math.sqrt(g.reduce((a, b) => a + (b - mean) ** 2, 0) / g.length);
      if (mean > 0 && sd / mean < 0.08) r.flags.push('regular_intervals');
    }
    if (r.inputEvents === 0 && r.ledge > 4) r.flags.push('no_input_events');

    r.reports += 1;
    const elapsed = Math.max(1, now - r.createdAt) / 1000;
    if (r.ledge + 1 > MAX_LEDGES_PER_SEC * elapsed + 3) r.flags.push('impossible_progress');
    r.lastReportAt = now;

    // Advance the run to the reported ledge one step at a time (the game's score
    // can skip or repeat after a fall; the server rolls every intermediate ledge).
    const need = ledge - r.ledge;
    if (need <= 0) return { error: 'rewind' };
    if (need > 3) { r.flags.push('impossible_progress'); return { error: 'skip' }; }

    for (let step = 0; step < need; step++) {
      const d = engine.decideLanding(this.table, r, r.ledge + 1);
      if (d.kind === 'reject') return { error: d.reason };
      r.ledge = d.ledge;
      r.zone = d.zone;

      if (d.kind === 'dead') {
        r.state = engine.S.BUSTED_FALL;
        r.outcome = 'busted_fall';
        r.payout = 0;
        this.settleLoss(r);
        return { state: r.state, dead: true, ledge: r.ledge, zone: r.zone, reason: d.reason };
      }

      if (d.kind === 'checkpoint') {
        r.state = engine.S.AT_CHECKPOINT;
        r.cp = d.cp;
        r.deadlineAt = now + CHECKPOINT_MS;
        return {
          state: r.state, ledge: r.ledge, zone: r.zone,
          checkpoint: {
            cp: d.cp, multHundredths: d.multHundredths, payout: d.payout,
            deadlineAt: r.deadlineAt,
          },
        };
      }
    }

    return { state: r.state, ledge: r.ledge, zone: r.zone };
  }

  // ------------------------------------------------------------ cash out
  cashOut(playerId, roundId, mode = 'manual') {
    const r = this.store.rounds.get(roundId);
    if (!r) return { error: 'no_round' };
    if (r.playerId !== playerId) return { error: 'wrong_player' };
    if (r.state !== engine.S.AT_CHECKPOINT) return { error: 'no_offer', state: r.state };

    // Server deadline: if the clock passed, the expiry action is auto-cashout,
    // which is the same credit — but it must never be *later* than the deadline.
    const now = this.now();
    const expired = now >= r.deadlineAt;
    const cp = this.table.checkpoints[r.cp - 1];
    const amount = engine.payout(r.stake, cp.multHundredths);

    return this.credit(r, amount, {
      outcome: expired ? 'cashout_expired' : (mode === 'auto' ? 'cashout_auto' : 'cashout'),
      cp: r.cp,
    });
  }

  credit(r, amount, info) {
    const p = this.store.player(r.playerId);
    p.locked -= r.stake;
    p.balance += amount;
    if (amount > p.bestWin) p.bestWin = amount;
    r.state = engine.S.CASHED_OUT;
    r.outcome = info.outcome;
    r.payout = amount;
    r.closedAt = this.now();
    // escrow out, house pays the difference, player receives the return
    this.store.post(`round:${r.roundId}:payout`, [
      { account: `player:${r.playerId}:locked`, amount: -r.stake },
      { account: 'house:bankroll', amount: -(amount - r.stake) },
      { account: `player:${r.playerId}:available`, amount: amount },
    ]);
    this.store.persist();
    return { state: r.state, payout: amount, balance: p.balance, cp: info.cp };
  }

  /** Forfeit the locked stake to the house. */
  settleLoss(r) {
    const p = this.store.player(r.playerId);
    p.locked -= r.stake;
    r.closedAt = this.now();
    this.store.post(`round:${r.roundId}:loss`, [
      { account: `player:${r.playerId}:locked`, amount: -r.stake },
      { account: 'house:ggr', amount: r.stake },
    ]);
    this.store.persist();
  }

  // ------------------------------------------------------------ continue
  continueRun(playerId, roundId) {
    const r = this.store.rounds.get(roundId);
    if (!r) return { error: 'no_round' };
    if (r.playerId !== playerId) return { error: 'wrong_player' };
    if (r.state !== engine.S.AT_CHECKPOINT) return { error: 'no_offer', state: r.state };
    if (this.now() >= r.deadlineAt) {
      // deadline already lost the race: expiry owns the transition
      return this.cashOut(playerId, roundId, 'auto');
    }
    r.state = engine.S.PLAYING;
    r.deadlineAt = null;
    this.store.persist();
    return { state: r.state, cp: r.cp };
  }

  // ------------------------------------------------------------ sweep
  /** Resolve offers whose server deadline has passed (called on any request + timer). */
  sweep() {
    const now = this.now();
    for (const r of this.store.rounds.values()) {
      if (r.state === engine.S.AT_CHECKPOINT && now >= r.deadlineAt) {
        this.cashOut(r.playerId, r.roundId, 'auto');
      }
    }
  }

  /** Reveal the seed only after the round is terminal. */
  reveal(playerId, roundId) {
    const r = this.store.rounds.get(roundId);
    if (!r) return { error: 'no_round' };
    if (r.playerId !== playerId) return { error: 'wrong_player' };
    if (!engine.TERMINAL.has(r.state)) return { error: 'round_open' };
    return { roundId, seedHex: r.seedHex, commitment: r.commitment };
  }
}

function publicRound(r) {
  return {
    roundId: r.roundId, stake: r.stake, state: r.state, cp: r.cp,
    commitment: r.commitment, seedIndex: r.seedIndex,
  };
}

module.exports = { Actor, publicRound };
