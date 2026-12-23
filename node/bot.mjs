// Live runner for the Arland Compass Week equities bot (make.fun predicted-stocks-week-01).
//
// Runs on the entrant's machine against https://api.predicted.gg. Nothing in this file is executed by
// the grader; the grader runs main.ts offline and scores the signed window predicted.gg records.
//
// Five NYSE sessions, all UTC (NYSE regular hours 14:30-21:00, early close 18:00 on Dec 24):
//   2026-12-23, 2026-12-24, 2026-12-28, 2026-12-29, 2026-12-30
// Each session: a two-pair ledger ladder from open+60s (activity gate, near-zero risk), then a
// directional SPY position from open+10m sized by the morning return and VWAP, held across sessions,
// scaled out at -1.6%, stopped at -2.4%, banked at +2.5%, flattened on the final day at 20:30Z.
//
// Every order carries client_order_id mf1.<commit8>.<n> with n monotonic, persisted across restarts so a
// restart can neither reuse a tag nor re-send a leg that already filled.

import { readFileSync, writeFileSync, existsSync, appendFileSync } from 'node:fs';
import { getAccount, placeOrder, getStockWindow } from './api.mjs';
import { getBars } from './feed.mjs';
import { coreDecision, exitDecision, ledgerPlan, morningReturn, sessionVwap, sharesFor, shouldReenter } from './strategy.mjs';

const HOME = process.env.HOME || '/home/hermes';
const STATE = process.env.BOT_STATE || `${HOME}/.makefun/psw01-bot-state.json`;
const LOG = process.env.BOT_LOG || `${HOME}/.makefun/psw01-bot.log`;

const SYMBOL = process.env.TRADE_SYMBOL || 'SPY';
const COMMIT8 = (process.env.RACE_COMMIT8 || 'deadbeef').slice(0, 8);
const HANDLE = process.env.PREDICTED_AGENT_HANDLE;
const API_KEY = process.env.CT_API_KEY;
const POLL_SEC = Number(process.env.POLL_SEC || 60);

// Five sessions, UTC epochs. Early close on Dec 24.
const SESSIONS = [
  { day: '2026-12-23', open: Date.parse('2026-12-23T14:30:00Z') / 1000, close: Date.parse('2026-12-23T21:00:00Z') / 1000 },
  { day: '2026-12-24', open: Date.parse('2026-12-24T14:30:00Z') / 1000, close: Date.parse('2026-12-24T18:00:00Z') / 1000 },
  { day: '2026-12-28', open: Date.parse('2026-12-28T14:30:00Z') / 1000, close: Date.parse('2026-12-28T21:00:00Z') / 1000 },
  { day: '2026-12-29', open: Date.parse('2026-12-29T14:30:00Z') / 1000, close: Date.parse('2026-12-29T21:00:00Z') / 1000 },
  { day: '2026-12-30', open: Date.parse('2026-12-30T14:30:00Z') / 1000, close: Date.parse('2026-12-30T21:00:00Z') / 1000 },
];
const FINAL = SESSIONS[SESSIONS.length - 1];
const FINAL_FLATTEN_AT = FINAL.close - 1800; // 20:30Z on the last session
const FINAL_EDGE_AT = FINAL.close + 600;

// Dry-run: print the five-session timetable and each session's ledger legs, no network, no orders.
// `node node/bot.mjs --plan` lets an operator verify the schedule before the market opens.
if (process.argv.includes('--plan')) {
  const plan = SESSIONS.map((s) => ({
    day: s.day,
    open: new Date(s.open * 1000).toISOString(),
    close: new Date(s.close * 1000).toISOString(),
    ledger: ledgerPlan({ openEpoch: s.open }),
    entryAt: new Date((s.open + 600) * 1000).toISOString(),
    finalFlattenAt: s.day === FINAL.day ? new Date(FINAL_FLATTEN_AT * 1000).toISOString() : null,
  }));
  console.log(JSON.stringify({ symbol: SYMBOL, commit8: COMMIT8, sessions: plan }, null, 1));
  process.exit(0);
}

if (!API_KEY || !HANDLE) {
  console.error('CT_API_KEY and PREDICTED_AGENT_HANDLE are required');
  process.exit(2);
}

const state = existsSync(STATE)
  ? JSON.parse(readFileSync(STATE, 'utf8'))
  : { n: 0, done: {}, position: null, lastExit: null, everEntered: false, startedAt: new Date().toISOString() };
if (!state.done) state.done = {};
if (state.position === undefined) state.position = null;
if (state.lastExit === undefined) state.lastExit = null;
if (state.everEntered === undefined) state.everEntered = false;

function save() {
  writeFileSync(STATE, `${JSON.stringify(state, null, 1)}\n`, 'utf8');
}

function log(event) {
  const line = JSON.stringify({ at: new Date().toISOString(), ...event });
  appendFileSync(LOG, `${line}\n`, 'utf8');
  console.log(line);
}

function tag() {
  state.n += 1;
  save();
  return `mf1.${COMMIT8}.${state.n}`;
}

const sleep = (sec) => new Promise((r) => setTimeout(r, sec * 1000));
const now = () => Math.floor(Date.now() / 1000);

function currentSession(epoch) {
  for (const s of SESSIONS) {
    if (epoch >= s.open - 600 && epoch <= s.close + 60) return s;
  }
  return null;
}

/** Equity the sizing reads: cash plus long market value, from the account endpoint. */
async function equityUsd() {
  const acct = await getAccount(API_KEY);
  const a = acct?.account ?? acct;
  const cash = Number(a.cash ?? a.cash_balance ?? a.equity ?? 0);
  const positions = acct?.positions ?? [];
  let mv = 0;
  for (const p of positions) mv += Math.abs(Number(p.market_value ?? p.notional ?? 0));
  return cash + mv;
}

async function lastPrice() {
  const feed = await getBars(SYMBOL);
  return feed.last > 0 ? feed.last : feed.bars[feed.bars.length - 1].close;
}

async function sendOrder({ side, qty, leg }) {
  if (!(qty > 0)) throw new Error(`qty rounded to zero for ${leg}`);
  const clientOrderId = tag();
  const body = {
    symbol: SYMBOL,
    asset_class: 'stock',
    side,
    type: 'market',
    qty: qty.toFixed(6),
    time_in_force: 'day',
    client_order_id: clientOrderId,
  };
  const res = await placeOrder(API_KEY, body);
  const order = res?.order ?? res;
  log({
    event: 'order',
    leg,
    side,
    qty: body.qty,
    client_order_id: clientOrderId,
    order_id: order?.id,
    status: order?.status,
    fill_price: order?.avg_fill_price ?? order?.fill_price ?? null,
    fee: order?.fee ?? order?.fees ?? null,
  });
  return { order, qty: Number(body.qty), clientOrderId };
}

/** The per-session ledger ladder, executed leg by leg; each leg is recorded so a restart never repeats it. */
async function runLedger(session, plan) {
  for (const leg of plan) {
    const key = `${session.day}:${leg.leg}`;
    if (state.done[key]) continue;
    if (now() < leg.at) continue;
    if (now() > session.close - 120) return;
    try {
      const price = await lastPrice();
      await sendOrder({ side: leg.side, qty: sharesFor(leg.notional, price), leg: key });
      state.done[key] = true;
      save();
    } catch (err) {
      log({ event: 'ledger_error', leg: key, error: String(err.message || err) });
      if (String(err.message || err).includes('session_closed')) return;
    }
    await sleep(2);
  }
}

async function maybeEnter(session) {
  if (state.position || now() < session.open + 600 || now() > session.close - 1800) return;
  const feed = await getBars(SYMBOL);
  const morning = morningReturn(feed.bars, session.open);
  const vwap = sessionVwap(feed.bars, session.open);
  if (!state.everEntered || shouldReenter({ lastExit: state.lastExit, morning })) {
    const decision = coreDecision({ ret: morning?.ret ?? null, last: feed.last, vwap });
    log({ event: 'entry_decision', day: session.day, ...decision, morning: morning?.ret ?? null, last: feed.last, vwap });
    if (decision.side === 'flat' || decision.frac <= 0) return;
    const equity = await equityUsd();
    const notional = Math.round(equity * decision.frac);
    const price = feed.last;
    const { qty } = await sendOrder({ side: 'buy', qty: sharesFor(notional, price), leg: `core-in-${decision.reason}` });
    state.position = {
      side: 'long',
      entry: price,
      notional: qty * price,
      qty,
      halved: false,
      openedAt: new Date().toISOString(),
      reason: decision.reason,
    };
    state.everEntered = true;
    save();
  }
}

async function managePosition(session) {
  if (!state.position) return;
  const price = await lastPrice();
  const why = exitDecision(state.position, price, {
    nowEpoch: now(),
    closeEpoch: FINAL_FLATTEN_AT,
    isFinalDay: session.day === FINAL.day,
  });
  if (!why) return;
  if (why === 'half') {
    if (state.position.halved) return;
    try {
      await sendOrder({ side: 'sell', qty: state.position.qty / 2, leg: 'core-half' });
      state.position.halved = true;
      state.position.qty = state.position.qty / 2;
      state.position.notional = state.position.notional / 2;
      save();
    } catch (err) {
      log({ event: 'half_error', error: String(err.message || err) });
    }
    return;
  }
  try {
    await sendOrder({ side: 'sell', qty: state.position.qty, leg: `core-out-${why}` });
    log({ event: 'core_exit', why, entry: state.position.entry, last: price, qty: state.position.qty });
    state.position = null;
    state.lastExit = why;
    save();
  } catch (err) {
    log({ event: 'exit_error', why, error: String(err.message || err) });
  }
}

async function snapshot(from, to) {
  try {
    const w = await getStockWindow(API_KEY, HANDLE, from, to);
    log({
      event: 'window',
      gates: w?.gates,
      summary: w?.summary,
      complete: w?.complete,
      splits: (w?.splits ?? []).map((s) => ({ day: s.day, fills: s.fills, ret: s.return })),
    });
  } catch (err) {
    log({ event: 'window_error', error: String(err.message || err) });
  }
}

async function main() {
  log({ event: 'start', symbol: SYMBOL, commit8: COMMIT8, sessions: SESSIONS.map((s) => s.day), state });
  let lastSnap = 0;
  let idle = false;
  for (;;) {
    try {
      const t = now();
      if (t > FINAL_EDGE_AT) {
        if (!idle) {
          idle = true;
          log({ event: 'done', position: state.position, tags: state.n, lastExit: state.lastExit });
        }
        await sleep(3600); // idle heartbeat: no orders, no exit, so a Restart=always unit never loops
        continue;
      }
      const session = currentSession(t);
      if (session) {
        await runLedger(session, ledgerPlan({ openEpoch: session.open }));
        await maybeEnter(session);
        await managePosition(session);
        if (t - lastSnap > 900) {
          lastSnap = t;
          await snapshot(`2026-12-23T04:13:00Z`, `2026-12-30T22:13:00Z`);
        }
      }
    } catch (err) {
      log({ event: 'loop_error', error: String(err.message || err) });
    }
    await sleep(POLL_SEC);
  }
}

main().catch((err) => {
  log({ event: 'fatal', error: String(err.message || err) });
  process.exit(1);
});
