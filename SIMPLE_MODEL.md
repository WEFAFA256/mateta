# MATETA — Simple Edge Model (v1)

No ceiling distribution, no inverse CDF, no optimal-stopping proof in the product path.
One sentence:

> **Every landing, the server rolls one number. If it is under that zone's hazard rate,
> the run dies — the client animates a bat hit / crumbling ledge. Otherwise the bunny
> lands and the ladder advances.**

The client's only jobs: render, and report "a landing happened at ledge N, tier T".
It never reports death, never reports survival, never owns a timer, never owns a wallet.

## 1. The ladder (derived, not typed)

Per-zone survival `q`, ledge count `n`, per-landing hazard `h = 1 - q^(1/n)`,
`F_k = prod q`, `M_k = floor_2((1-h)/F_k)` with `h = 0.03`.

| CP | Zone | ledges `n` | zone survival `q` | per-landing hazard | `F_k` | multiplier `M_k` |
|----|------|-----------|-------------------|--------------------|-------|------------------|
| 1 | PURPLE    | 10 | 0.780 | 2.45% | 0.7800 | 1.24x |
| 2 | WOODS     | 10 | 0.769 | 2.59% | 0.6000 | 1.61x |
| 3 | CLOUDS    | 10 | 0.733 | 3.05% | 0.4400 | 2.20x |
| 4 | SPACE     | 10 | 0.727 | 3.13% | 0.3200 | 3.03x |
| 5 | WIREFRAME | 10 | 0.656 | 4.12% | 0.2100 | 4.61x |
| 6 | OPERA     | 20 | 0.619 | 2.37% | 0.1300 | 7.46x |

Realized `F_k * M_k` is 96.60%-96.98% everywhere -> headroom `h ~ 3%`, never above.
Hazard rises with depth and never with the player's win/loss history. That is the
whole rule: depth-only difficulty.

## 2. Per-landing roll

```
u_i = rejection_uniform(HMAC_SHA256(seed, "mateta:landing:<roundId>:<ledge>:<attempt>"))  // [0, 1e9)
dead if u_i < hazardNano[zone]
```

Deterministic given the round seed, so any player can be shown the seed after the round
and reproduce every kill in a spreadsheet.

## 3. Round state machine (one row per round)

```
CREATED --stake locked--> PLAYING
PLAYING --landing, u_i < hazard--> BUSTED_FALL
PLAYING --landing at a zone threshold--> AT_CHECKPOINT_k
AT_CHECKPOINT_k --cash out--> CASHED_OUT
AT_CHECKPOINT_k --continue--> PLAYING
AT_CHECKPOINT_k --server deadline (auto cash-out)--> CASHED_OUT
any --reveal seed only once terminal--> (verification)
```

Rules that make it unfair to cheat:
- `cashOut` accepted only in `AT_CHECKPOINT_k` for the *same* `k` the server opened.
- Continue/expiry serialized: server deadline wins at or after `deadlineAt`.
- One terminal transition per round; payout idempotency key `(roundId, 'payout')`.
- Reload never refunds a live stake.
- Disconnect mid-jump -> forfeit; disconnect at an open offer -> paid `M_k`.
- All timers are server clocks.

## 4. Money math (integer UGX)

```
payout = floor(stake * multHundredths / 100)
```
Never floats. Ledger is double-entry: `player:<id>:available`, `player:<id>:locked`,
`house:bankroll`, `house:ggr`.

## 5. Seal & reveal

Seed pool generated at boot; commitments published (`GET /api/fair`); the round is
assigned the next unused seed **in sequence**, so the wager cannot pick its own seed.
Seed is revealed only after the round is terminal.

## 6. Bot sniffing (flag, never auto-ban)

Computed on server arrival timestamps:
- `fast_landings` — >20% of gaps under 120 ms
- `regular_intervals` — CV < 0.08 over >=8 gaps
- `impossible_progress` — >30 ledges/sec or a >3 ledge jump in one report
- `no_input_events` — client reported zero pointer/key events
- `fingerprint_reuse` — same device id across accounts

Effects: flag recorded on round + player; caps on stake for flagged accounts, review
queue. Bots still lose at the same edge — the only thing they steal is promotion money,
which is why bonuses are cash-first and capped separately.
