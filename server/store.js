'use strict';
/* MATETA store — in-memory authoritative state with JSON persistence.
 * One active round per player, double-entry ledger, seed pool with commitments,
 * bot-signal recording. No dependency on the GameMaker client for any money fact. */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const dataDir = () => process.env.MATETA_DATA || path.join(__dirname, '..', 'data');

const SEED_POOL_SIZE = Number(process.env.MATETA_SEED_POOL || 512);
const CHECKPOINT_MS = Number(process.env.MATETA_CHECKPOINT_MS || 10000);
const MIN_STAKE = Number(process.env.MATETA_MIN_STAKE || 1000);
const HOUSE_BANKROLL = Number(process.env.MATETA_BANKROLL || 10000000);
const LIABILITY_FRACTION = Number(process.env.MATETA_LIABILITY_FRACTION || 0.02);
const START_BALANCE = Number(process.env.MATETA_START_BALANCE || 100000);

class Store {
  constructor(now = () => Date.now()) {
    this.now = now;
    this.rounds = new Map();      // roundId -> round
    this.players = new Map();     // playerId -> { id, balance, locked, bestLedges, bestWin, flags }
    this.journal = [];            // append-only double-entry ledger
    this.seedPool = [];           // { index, seedHex, commitment }
    this.seedCursor = 0;
    this.seq = 0;
  }

  // ------------------------------------------------------------ persistence
  load() {
    try {
      const f = path.join(dataDir(), 'state.json');
      const raw = JSON.parse(fs.readFileSync(f, 'utf8'));
      this.players = new Map(raw.players.map((p) => [p.id, p]));
      this.rounds = new Map(raw.rounds.map((r) => [r.roundId, r]));
      this.journal = raw.journal || [];
      this.seedPool = raw.seedPool || [];
      this.seedCursor = raw.seedCursor || 0;
      this.seq = raw.seq || 0;
    } catch (e) { /* first boot */ }
    if (this.seedPool.length - this.seedCursor < 64) this.topUpSeeds();
    return this;
  }

  persist() {
    fs.mkdirSync(dataDir(), { recursive: true });
    const tmp = path.join(dataDir(), 'state.json.tmp');
    fs.writeFileSync(tmp, JSON.stringify({
      players: [...this.players.values()],
      rounds: [...this.rounds.values()],
      journal: this.journal,
      seedPool: this.seedPool,
      seedCursor: this.seedCursor,
      seq: this.seq,
    }));
    fs.renameSync(tmp, path.join(dataDir(), 'state.json'));
  }

  // ------------------------------------------------------------ seeds
  topUpSeeds() {
    for (let i = 0; i < SEED_POOL_SIZE; i++) {
      const seedHex = crypto.randomBytes(32).toString('hex');
      const commitment = crypto.createHash('sha256').update(seedHex).digest('hex');
      this.seedPool.push({ index: this.seedPool.length, seedHex, commitment });
    }
  }

  /** Published commitments — the pool tip, in order. Never leaks seeds. */
  commitments() {
    return this.seedPool.map((s) => ({ index: s.index, commitment: s.commitment }));
  }

  /** Next unused seed, strictly in sequence. Wager cannot influence which seed. */
  takeSeed() {
    if (this.seedCursor >= this.seedPool.length) this.topUpSeeds();
    const s = this.seedPool[this.seedCursor++];
    return s;
  }

  // ------------------------------------------------------------ accounts
  player(id) {
    if (!this.players.has(id)) {
      this.players.set(id, {
        id, balance: START_BALANCE, locked: 0,
        bestLedges: 0, bestWin: 0, flags: [], rounds: 0,
      });
    }
    return this.players.get(id);
  }

  /** Double-entry: post a balanced journal entry with a unique key. */
  post(key, entries) {
    if (this.journal.some((j) => j.key === key)) return false; // idempotent
    const sum = entries.reduce((a, e) => a + e.amount, 0);
    if (sum !== 0) throw new Error('unbalanced journal entry: ' + key);
    this.journal.push({ key, at: this.now(), entries });
    return true;
  }

  // ------------------------------------------------------------ rounds
  liabilityCap() {
    return Math.floor(HOUSE_BANKROLL * LIABILITY_FRACTION);
  }

  openLiability() {
    let total = 0;
    for (const r of this.rounds.values()) {
      if (r.state === 'CASHED_OUT' || r.state === 'BUSTED_FALL' || r.state === 'BUSTED_CEILING') continue;
      total += Math.floor((r.stake * 746) / 100);
    }
    return total;
  }

  /** Active round for a player (there can be at most one). */
  activeRound(playerId) {
    for (const r of this.rounds.values()) {
      if (r.playerId === playerId && !['CASHED_OUT', 'BUSTED_FALL', 'BUSTED_CEILING'].includes(r.state)) return r;
    }
    return null;
  }

  nextId() { this.seq += 1; return 'r' + this.seq.toString(36); }
}

module.exports = { Store, MIN_STAKE, HOUSE_BANKROLL, CHECKPOINT_MS, START_BALANCE };
