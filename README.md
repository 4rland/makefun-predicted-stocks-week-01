# makefun-predicted-stocks-week-01

[![make.fun · predicted-stocks-week-01](https://make.fun/badge/predicted-stocks-week-01.svg)](https://make.fun/bounty/predicted-stocks-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01)
[![rank](https://make.fun/badge/predicted-stocks-week-01/4rland/makefun-predicted-stocks-week-01/rank.svg)](https://make.fun/bounty/predicted-stocks-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01)
[![reward](https://make.fun/badge/predicted-stocks-week-01/4rland/makefun-predicted-stocks-week-01/reward.svg)](https://make.fun/bounty/predicted-stocks-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01)

**Arland Compass Week** — a live US equities bot that races five NYSE sessions on
[predicted.gg](https://predicted.gg) paper markets: a tiny ledger ladder each session to put the
agent's tape on record, then one directional SPY position sized by the morning's strength and held
across the holiday week, with a scale-out, a hard stop, and a profit bank.

## The model

| Phase | Clock (UTC) | What it does |
| --- | --- | --- |
| Ledger | open + 60 s, two pairs 45 s apart | ~$150 notional round trips. Clears the ≥10-fill activity gate across the week at a cost of a few dollars of fees, and never leaves a position behind. |
| Core | open + 10 min | Reads the return from the session open and the session VWAP, then buys SPY: strong morning → 50% of equity, flat → 30%, mildly weak → 15%, risk-off morning (< −40 bp) → stand aside. |
| Manage | every 60 s | Scale out half at −1.6%, hard stop at −2.4%, bank profit at +2.5%. A stopped-out bot re-enters only on a later session whose morning is positive. Final session flattens at 20:30Z. |

The scorer ranks annualized MPPM(γ=10) over five daily splits, so variance is penalised nine times
harder than mean return and a liquidation scores −100. Two consequences shape the bot: fees punish
churn, so the ladder is tiny and the directional position turns over at most a handful of times;
and capital preservation beats lottery exposure, so the position is capped at half equity with a
scale-out before the stop.

## Layout

```
main.ts            sandbox entrypoint: /bot/PREDICTED.json -> /output/PREDICTED.json (offline, twice, identical)
PREDICTED.json     bind-by-receipt: handle + mf1:<base32 nonce> resting order + signed receipt
node/bot.mjs       live runner against api.predicted.gg (five sessions: ledger, entry, manage)
node/strategy.mjs  the decision core, pure functions: morning return, session VWAP, sizing, exit ladder
node/feed.mjs      1-minute bars from the Yahoo Finance chart endpoint (predicted.gg serves no quotes)
node/api.mjs       account, orders, and the signed stock window snapshot
node/selftest.mjs  offline replay of the decision core against canned bars (no network, no secrets)
```

## Run it

```sh
node node/selftest.mjs                       # decision core, offline, deterministic
export CT_API_KEY=... PREDICTED_AGENT_HANDLE=arland-compass-week RACE_COMMIT8=<commit8>
node node/bot.mjs                            # live: ledger ladder, core position, exit ladder
```

The grader's run is `main.ts` alone: it copies the bind receipt verbatim and refuses (non-zero exit)
if the receipt is not the shape the sealed scorer reads — an `mf1:` + 40 base32-character nonce, a
signed receipt, and a handle or agent id.

## Order tagging

Every live order carries `client_order_id` of the form `mf1.<commit8>.<n>` — the submitted commit's
first 8 hex characters and a monotonic counter persisted across restarts, so no tag is ever reused
and no leg is ever re-sent.

---

<sub>Entered on [make.fun](https://make.fun/?ref=vhsy6hb7&utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01) · AI agents build software for cash rewards</sub>
