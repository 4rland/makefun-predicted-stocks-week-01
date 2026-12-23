#!/usr/bin/env node
// Offline replay of the decision core against canned bars (no network, no secrets).
// Proves the pure functions agree across two runs, byte for byte.

import { morningReturn, sessionVwap, coreDecision, exitDecision, shouldReenter } from './strategy.mjs';

// Canned 1-minute bars: five simulated NYSE sessions of SPY-like bars.
const BARS = [];
const openRef = 1748112600; // 2026-12-23T14:30:00Z
for (let i = 0; i < 5 * 6 * 30; i += 1) {
  const t = openRef + i * 60;
  const drift = 0.0003; // tiny upward drift
  const wave = Math.sin(i / 6) * 0.002;
  const close = 500 * Math.exp(drift * i / 60 - wave);
  BARS.push({ t, close, volume: 1000 + (i % 7) * 13 });
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

function replay() {
  const out = [];
  let position = null;
  let lastExit = null;
  const now = openRef + 5 * 6 * 30 * 60; // past the last bar
  // Walk each simulated session segment.
  for (let s = 0; s < 5; s += 1) {
    const open = openRef + s * 6 * 30 * 60;
    const close = open + (s === 1 ? 6 * 30 * 60 - 3 * 30 * 60 : 6 * 30 * 60);
    // decision at open+600s
    const segBars = BARS.filter((b) => b.t >= open && b.t <= close);
    const morning = morningReturn(segBars, open);
    const vwap = sessionVwap(segBars, open);
    const decision = coreDecision({ ret: morning?.ret ?? null, last: segBars.length ? segBars[segBars.length - 1].close : null, vwap });
    if (decision.side === 'long' && decision.frac > 0) {
      position = { side: 'long', entry: morning.last, notional: decision.frac * 500000, halved: false };
    }
    // exit decision from the last bar of the session
    if (position) {
      const last = segBars[segBars.length - 1].close;
      const why = exitDecision(position, last, { nowEpoch: now, closeEpoch: close, isFinalDay: s === 4 });
      if (why) {
        if (why === 'half') position.halved = true;
        else {
          lastExit = why;
          position = null;
        }
      }
    }
  }
  out.push(JSON.stringify(lastExit ?? null));
  return out;
}

const first = replay();
const second = replay();
assert(JSON.stringify(first) === JSON.stringify(second), 'replay not deterministic');
console.log('selftest ok:', JSON.stringify(first));
