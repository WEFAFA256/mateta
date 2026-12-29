'use strict';
/* MATETA engine — pure functions, no I/O.
 * Loads the generated table, rolls per-landing hazards from a committed seed,
 * and encodes the round state machine transitions. Everything here is unit-tested
 * in tests/engine.test.js and is usable from the HTTP layer without any state. */

const crypto = require('crypto');

const SCALE = 1000000000; // hazard resolution: 1e-9 per landing

/** Deterministic uniform integer in [0, SCALE) for one landing of one round. */
function landingRoll(seedHex, roundId, index) {
  // Rejection sampling: draw 8 bytes, reject values >= floor(2^64 / SCALE) * SCALE.
  const limit = (0x10000000000000000n / BigInt(SCALE)) * BigInt(SCALE);
  for (let attempt = 0; attempt < 8; attempt++) {
    const msg = `mateta:landing:${roundId}:${index}:${attempt}`;
    const h = crypto.createHmac('sha256', Buffer.from(seedHex, 'hex')).update(msg).digest();
    const v = h.readBigUInt64BE(0);
    if (v < limit) return Number(v % BigInt(SCALE));
  }
  // 8 rejections has probability (SCALE/2^64)^8 ~ 10^-94: unreachable.
  throw new Error('rejection sampling failed');
}

/** Zone index for a landing number (1-based, cumulative over the run). */
function zoneForLedge(table, ledge) {
  let acc = 0;
  for (let i = 0; i < table.zones.length; i++) {
    acc += table.zones[i].ledges;
    if (ledge <= acc) return i;
  }
  return table.zones.length - 1; // past the last zone: clamp
}

/** Absolute landing threshold of checkpoint cp (1..6). */
function checkpointAt(table, cp) {
  let acc = 0;
  for (let i = 0; i < cp; i++) acc += table.zones[i].ledges;
  return acc;
}

function payout(stake, multHundredths) {
  // Integer UGX only. floor(stake * mult / 100), never float money.
  return Math.floor((stake * multHundredths) / 100);
}

const S = {
  CREATED: 'CREATED',
  PLAYING: 'PLAYING',
  AT_CHECKPOINT: 'AT_CHECKPOINT',
  CASHED_OUT: 'CASHED_OUT',
  BUSTED_FALL: 'BUSTED_FALL',
  BUSTED_CEILING: 'BUSTED_CEILING',
};

const TERMINAL = new Set([S.CASHED_OUT, S.BUSTED_FALL, S.BUSTED_CEILING]);

/** True when the server may accept a landing report. */
function canAcceptLanding(round) {
  return round.state === S.PLAYING;
}

/**
 * One landing claim from the client. Pure: returns the decision, does not mutate.
 * `round` carries { seedHex, roundId, ledge, cp, state, deadlineAt }.
 * Rule set:
 *  - ledge must advance by exactly 1 (a skip means the client is lying; reject).
 *  - zone = zoneForLedge(ledge); roll against that zone's hazard.
 *  - if the roll kills -> BUSTED_FALL.
 *  - if ledge == next checkpoint threshold -> AT_CHECKPOINT with an offer.
 */
function decideLanding(table, round, claimedLedge) {
  if (!canAcceptLanding(round)) return { kind: 'reject', reason: 'not_playing' };
  if (claimedLedge !== round.ledge + 1) {
    return { kind: 'reject', reason: claimedLedge > round.ledge + 1 ? 'skip' : 'rewind' };
  }
  const ledge = claimedLedge;
  const zi = zoneForLedge(table, ledge);
  const zone = table.zones[zi];
  const roll = landingRoll(round.seedHex, round.roundId, ledge);

  const nextCp = round.cp + 1;
  const cpLedge = nextCp <= table.checkpoints.length ? table.checkpoints[nextCp - 1].atLanding : null;

  if (roll < zone.hazardNano) {
    return { kind: 'dead', ledge, zone: zi, roll, reason: 'hazard' };
  }
  if (cpLedge !== null && ledge === cpLedge) {
    return {
      kind: 'checkpoint',
      ledge, zone: zi, roll,
      cp: nextCp,
      multHundredths: table.checkpoints[nextCp - 1].multHundredths,
      payout: payout(round.stake, table.checkpoints[nextCp - 1].multHundredths),
    };
  }
  return { kind: 'land', ledge, zone: zi, roll };
}

/** Server deadline check for an open checkpoint offer. */
function offerExpired(round, nowMs) {
  return round.state === S.AT_CHECKPOINT && nowMs >= round.deadlineAt;
}

module.exports = {
  SCALE, S, TERMINAL,
  landingRoll, zoneForLedge, checkpointAt, payout,
  canAcceptLanding, decideLanding, offerExpired,
};
