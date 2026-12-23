// Arland Compass Week — the decision core, as pure functions.
//
// Every choice the live bot makes is computed here from (bars, clock, equity) and nowhere else, so the
// whole strategy replays offline against canned bars (node/selftest.mjs) and the live run is a thin
// wrapper that only places the orders these functions return.
//
// The model
// ---------
// Five NYSE sessions (Dec 23, 24 [early close 18:00Z], 28, 29, 30). The sealed scorer ranks annualized
// MPPM(gamma=10): mean((1+r_t)^-9) over daily splits, so variance is penalised nine times harder than
// mean return, and any liquidation scores -100. Two consequences:
//
// 1. Fees dominate churn. predicted.gg charges per notional on each fill, so the ledger ladder uses tiny
//    $150 round trips (2 pairs per session = 20 fills across the week, a few dollars of fees total),
//    and the directional position turns over at most a handful of times.
// 2. Capital preservation beats lottery exposure. One directional SPY position sized 15-50% of equity
//    by morning strength, held across sessions for the holiday-week drift, with a scale-out at -1.6%,
//    a full stop at -2.4% of price, and a profit bank at +2.5%. A stopped-out position only re-enters
//    on a later session whose morning is positive, so a bad day cannot compound into a bad week.

export const TARGET_PCT = 0.025; // bank profit at +250 bp on the position
export const HALF_PCT = -0.016; // halve at -160 bp
export const STOP_PCT = -0.024; // full stop at -240 bp
export const FLAT_BPS = 0.0005; // morning inside +/-5 bp is "flat"
export const RISK_OFF = -0.004; // morning below -40 bp stands aside

/** Bars at or after `epoch`, i.e. the current regular session only. */
export function sessionBars(bars, epoch) {
  return bars.filter((b) => b.t >= epoch);
}

/** First traded bar of the session — the session open reference. */
export function openReference(bars, openEpoch) {
  const inSession = sessionBars(bars, openEpoch);
  return inSession.length > 0 ? inSession[0].close : null;
}

/** Return from the session open to the latest bar. */
export function morningReturn(bars, openEpoch) {
  const open = openReference(bars, openEpoch);
  if (open === null || bars.length === 0) return null;
  const last = bars[bars.length - 1].close;
  return { open, last, ret: last / open - 1 };
}

/** Session VWAP from volume-weighted bar closes. */
export function sessionVwap(bars, openEpoch) {
  const inSession = sessionBars(bars, openEpoch);
  let num = 0;
  let den = 0;
  for (const b of inSession) {
    const v = Number.isFinite(b.volume) && b.volume > 0 ? b.volume : 0;
    if (v === 0) continue;
    num += b.close * v;
    den += v;
  }
  return den > 0 ? num / den : null;
}

/** Keep any sizing fraction inside the sane band: safety code path never asks for leverage. */
export function clampFrac(frac) {
  if (!Number.isFinite(frac) || frac <= 0) return 0;
  const cap = Number.isFinite(Number(process.env.MAX_EXPOSURE_FRAC)) ? Number(process.env.MAX_EXPOSURE_FRAC) : 0.5;
  return Math.min(frac, Math.max(0, Math.min(cap, 0.5)));
}

/**
 * The entry decision. Returns { side: 'long'|'flat', frac, reason }.
 * Strong mornings take half equity, flat mornings 30%, mildly weak 15%, risk-off mornings stand aside.
 */
export function coreDecision({ ret, last, vwap }) {
  if (ret === null || !Number.isFinite(ret)) return { side: 'flat', frac: 0, reason: 'no_open_reference' };
  const aboveVwap = Number.isFinite(vwap) ? last >= vwap : true;
  if (ret <= RISK_OFF) return { side: 'flat', frac: 0, reason: 'risk_off_morning' };
  if (ret >= FLAT_BPS) {
    return aboveVwap
      ? { side: 'long', frac: clampFrac(0.5), reason: 'strong_morning_over_vwap' }
      : { side: 'long', frac: clampFrac(0.4), reason: 'strong_morning_under_vwap' };
  }
  if (ret <= -FLAT_BPS) {
    return { side: 'long', frac: clampFrac(0.15), reason: 'weak_morning_small_long' };
  }
  return { side: 'long', frac: clampFrac(0.3), reason: 'flat_morning_drift_long' };
}

/**
 * Exit decision for the position.
 * @returns {'target'|'stop'|'half'|'close'|null}
 */
export function exitDecision(position, last, clock) {
  if (!position || position.side === 'flat' || !(position.notional > 0)) return null;
  const sign = position.side === 'long' ? 1 : -1;
  const move = (last / position.entry - 1) * sign;
  if (clock.isFinalDay && clock.nowEpoch >= clock.closeEpoch) return 'close';
  if (move >= TARGET_PCT) return 'target';
  if (move <= STOP_PCT) return 'stop';
  if (move <= HALF_PCT && !position.halved) return 'half';
  return null;
}

/** A stopped-out position re-enters only on a later session with a positive morning. */
export function shouldReenter({ lastExit, morning }) {
  if (lastExit !== 'stop') return false;
  return Number.isFinite(morning?.ret) && morning.ret > 0.001;
}

/**
 * The ledger ladder: `pairs` round trips, `gapSec` apart, starting `firstOffsetSec` after the open.
 * Fixed per session, always market, always the same small notional.
 */
export function ledgerPlan({ openEpoch, pairs = 2, notional = 150, gapSec = 45, firstOffsetSec = 60 }) {
  const plan = [];
  for (let i = 0; i < pairs; i += 1) {
    const at = openEpoch + firstOffsetSec + i * 2 * gapSec;
    plan.push({ at, side: 'buy', notional, leg: `ledger-${i}-in` });
    plan.push({ at: at + gapSec, side: 'sell', notional, leg: `ledger-${i}-out` });
  }
  return plan;
}

/** Notional actually placeable: shares quantised to 6 decimals at the observed price. */
export function sharesFor(notional, price) {
  if (!(price > 0) || !(notional > 0)) return 0;
  return Math.floor((notional / price) * 1e6) / 1e6;
}
