# MATETA

Server-authoritative **Run Bun Rush** — a tap-to-hop climb across six zones, with a
per-landing hazard roll that gives the house its edge and a server that owns every
money fact.

Original game engine: GameMaker HTML5 export (`runner.js` / `runner.wasm` / `game.unx`),
kept untouched apart from the existing `BB|` event bridge. This repo is a **separate copy**
of `WEFAFA256/bunbun-rush`; the clean upstream repo is not modified.

## Quick start

```bash
node scripts/fetch-engine.mjs   # pull the engine artifacts into public/ (once)
node server/index.js            # http://localhost:8787
npm test                        # node --test tests/*.test.js
python3 tools/make_table.py     # regenerate the hazard ladder
```

Requires Node 22+ (uses `node:test`, `BigInt`). No npm dependencies.

## Deploy

Any Node host works — `render.yaml` is included:

- **Build:** `node scripts/fetch-engine.mjs`
- **Start:** `node server/index.js`
- **Health check:** `/api/health`

On a host without a persistent disk the JSON state file resets on restart; fine for a
demo, swap in Postgres/SQLite before real money.

## Layout

```
public/            static client (engine + shell)
  index.html       MATETA menu, HUD, checkpoint + result panels
  shell.js         renderer only: reports landings, asks the server for everything
  shell.css        MATETA calligraphic brand + panel styling
server/
  index.js         HTTP API + static file serving
  actor.js         round state machine: start, landing, cashout, continue, sweep, reveal
  engine.js        pure functions: hazard roll, ladder lookup, integer payout
  store.js         in-memory state + JSON persistence, double-entry ledger, seed pool
  table.json       editable zone survival inputs
  generated/table.json  derived hazards + multipliers (do not edit by hand)
scripts/fetch-engine.mjs   downloads game.unx / runner.wasm / runner.data / runner.js
tools/make_table.py        derives the ladder from survival: M_k = floor_2((1-h)/F_k)
tests/                     engine, actor and HTTP API tests (29 cases)
SIMPLE_MODEL.md            the edge model, state machine and bot-signal rules
```

## How the edge works

Every landing the server rolls once from the round's committed seed:

```
u_i = HMAC_SHA256(seed, "mateta:landing:<roundId>:<ledge>:<attempt>") -> rejection-sampled
dead if u_i < hazardNano[zone]
```

* `hazardNano` rises with depth and never with a player's win/loss history.
* `F_k` = probability of surviving to checkpoint k; `M_k = floor_2((1-h)/F_k)` with `h = 3%`.
* Realized `F_k * M_k` = 96.60% ... 96.98% — the edge is bounded, not typed in.
* The client cannot skip a zone, claim a checkpoint the server did not open, or
  decide when an offer expires.

## API

| Method | Path | Body / Query | Returns |
|---|---|---|---|
| GET | `/api/health` | — | `{ ok, table, clock }` |
| GET | `/api/table` | — | zone ladder with `hazardNano`, `multHundredths` |
| GET | `/api/fair` | — | published seed commitments + cursor (never seeds) |
| GET | `/api/me` | — | balance, locked, best climb, flags |
| POST | `/api/start` | `{ stake, deviceId, inputEvents }` | `{ round: { roundId, commitment, ... } }` |
| POST | `/api/landing` | `{ roundId, ledge, sinceLastMs }` | `{ ledge, zone, dead?, checkpoint? }` |
| POST | `/api/cashout` | `{ roundId, mode? }` | `{ state, payout, balance, cp }` |
| POST | `/api/continue` | `{ roundId }` | `{ state }` or expiry result |
| POST | `/api/reveal` | `{ roundId }` | seed + commitment (terminal rounds only) |
| GET | `/api/round?id=` | — | live round snapshot (owner only) |

Player identity is the `x-mateta-player` header for this demo build; swap for real auth
before any money moves.

## Env

| Var | Default | Meaning |
|---|---|---|
| `PORT` | 8787 | HTTP port |
| `MATETA_DATA` | `./data` | state + journal directory |
| `MATETA_CHECKPOINT_MS` | 10000 | server-owned offer deadline |
| `MATETA_MIN_STAKE` | 1000 | minimum wager (UGX) |
| `MATETA_BANKROLL` | 10000000 | house bankroll used for the liability cap |
| `MATETA_LIABILITY_FRACTION` | 0.02 | max single-round payout as a fraction of bankroll |
| `MATETA_START_BALANCE` | 100000 | demo starting balance |

## Status

Play-money prototype. No PSP, no licence, no KYC — see `SIMPLE_MODEL.md §6` for the
bot-signal list and the open money items that must be resolved before real money.
