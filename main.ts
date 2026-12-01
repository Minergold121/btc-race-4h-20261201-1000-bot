// Ladder scalp bot for the 4-hour BTC race: a regime-gated, time-boxed
// long-only trend rider that scales in and out in $125 slices.
//
// Why this shape: on the dev window a full-size round trip pays about
// 36 bps in fee, modelled slippage and pool impact, while the typical
// 1-minute move is only about 7 bps. Trading full size on every fast
// signal therefore loses to costs (the kit's EMA-cross baseline loses
// $74 on the dev window). Two facts change the arithmetic. First, the
// impact part of the cost scales with trade size against the pool's
// depth, so eight $125 fills pay far less impact in total than one
// $1,000 fill. Second, the dev window drifts up overall (buy-and-hold
// makes about +$25), so the bot's job is to stay long through the drift
// while still trading often enough to meet the race guardrail of at
// least 20 trades in 240 bars. This bot therefore runs slow cycles: it
// scales into a full position in eight $125 slices, holds it for up to
// 120 bars, then scales out in eight slices, and repeats. One cycle is
// about 16 trades, so two unhurried cycles in a 4-hour window clear the
// guardrail, while the slow pace keeps the cost of each cycle low.
// Slices stay well above the $100 minimum notional, so every scale-out
// slice is worth at least $100 at its mark and fills as its own trade
// instead of collapsing into one sale of the whole position.
//
// Entry: only when the close sits above its 60-bar EMA (the regime
// gate), or when the bot has sat flat for 30 bars without a gate
// signal (the patience fallback, so a flat or falling stretch cannot
// starve the bot of trades for a whole window). The fallback is what
// keeps the trade count up in every regime; the gate is what keeps
// most cycles pointed with the drift.
//
// Exit: whichever comes first of an 80 bps stop from the position's
// cost basis, an 80 bps fall from the cycle's peak close (a trailing
// stop that lets a real rally run but banks it on the turn), or 120
// bars held. A 20% equity drawdown flattens the bot and rests it for
// 30 bars, far inside the 25% guardrail.
//
// Rules the bot obeys: one position at most, long only, no wall clock,
// no randomness, no network, no files, no environment reads. Every
// decision is a pure function of the bars and fills the harness sent,
// so two runs on the same data answer every batch identically. Orders
// fill at the next bar's open, so the bot never assumes a fill lands
// at the close it decided on: the position it sees in the next batch
// is the truth it trades on.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

// Regime gate: the close must sit above this EMA of closes.
const GATE_SPAN = 60;
// Bars flat before the patience fallback starts a cycle anyway.
const FORCE_AFTER_BARS = 30;
// One ladder slice, in quote units (125 USDC = 125_000_000 units).
const SLICE_QUOTE_UNITS = 125_000_000n;
// Slices to scale in, and slices to scale out.
const IN_SLICES = 8;
const OUT_SLICES = 8;
// Exits, in basis points: stop from cost basis, trailing fall from
// the cycle's peak close, and the maximum hold.
const STOP_BPS = 80;
const TRAIL_BPS = 80;
const MAX_HOLD_BARS = 120;
// Bars to sit out after an exit completes.
const COOLDOWN_BARS = 2;
// Flatten and rest at this equity drawdown from the running peak,
// well inside the 25% guardrail.
const DD_FLATTEN_BPS = 2000;
const DD_REST_BARS = 30;
// Slippage headroom on every order, in basis points from the latest
// close. The modelled fill costs a few bps plus small-slice impact,
// so 100 bps fills in every ordinary minute and only refuses a
// violent gap, which is a minute worth skipping.
const MAX_SLIPPAGE_BPS = 100;

type Phase = 'flat' | 'in' | 'hold' | 'out';

interface Tracker {
  ema: number;
  seeded: boolean;
  priceScale: number;
  phase: Phase;
  inLeft: number;
  outLeft: number;
  cooldown: number;
  flatBars: number;
  barsHeld: number;
  peakClose: number;
  peakEquity: bigint;
}

function newTracker(): Tracker {
  return {
    ema: 0,
    seeded: false,
    priceScale: 5,
    phase: 'flat',
    inLeft: 0,
    outLeft: 0,
    cooldown: 0,
    flatBars: 0,
    barsHeld: 0,
    peakClose: 0,
    peakEquity: 0n,
  };
}

// Gain of the position against its cost basis, in basis points,
// from the harness's own cost (fees included) and mark.
function gainBps(state: BarsState, qty: bigint): number {
  const pos = state.positions.get(SYMBOL);
  if (pos === undefined || pos.cost === 0n) return 0;
  const value = state.value(SYMBOL, qty);
  return Number(((value - pos.cost) * 10000n) / pos.cost);
}

// The quantity for the next scale-out slice: an equal share of what
// is left, with the last slice taking everything, and never a dust
// sell: a slice worth under the $100 minimum sells the whole
// remainder instead, which the harness allows because it empties
// the position.
function sellQty(state: BarsState, qty: bigint, slicesLeft: number): bigint {
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  let part = qty / BigInt(Math.max(slicesLeft, 1));
  if (part <= 0n) part = qty;
  if (part < qty && state.value(SYMBOL, part) < minNotional) part = qty;
  return part;
}

function buySlice(state: BarsState): OrderInput[] {
  const amount = state.cash < SLICE_QUOTE_UNITS ? state.cash : SLICE_QUOTE_UNITS;
  if (amount < BigInt(state.hello.fees.min_notional_quote_units)) return [];
  return [
    {
      side: 'buy',
      symbol: SYMBOL,
      notional_quote_units: amount.toString(),
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    },
  ];
}

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  const t: Tracker = (state as unknown as { __tracker?: Tracker }).__tracker ??
    ((state as unknown as { __tracker: Tracker }).__tracker = newTracker());

  const bar = batch.bars.find((b) => b.symbol === SYMBOL);
  if (bar === undefined) return [];

  const sym = state.symbols.get(SYMBOL);
  t.priceScale = sym === undefined ? 5 : sym.price_scale;
  const close = Number(BigInt(bar.c)) / 10 ** t.priceScale;

  // Fold every bar into the regime EMA, warm-up bars included, so the
  // gate is warm by the time trading opens.
  const alpha = 2 / (GATE_SPAN + 1);
  if (!t.seeded) {
    t.ema = close;
    t.seeded = true;
  } else {
    t.ema = close * alpha + t.ema * (1 - alpha);
  }
  if (state.warmingUp) return [];

  // Equity drawdown guard: flatten and rest, far inside the guardrail.
  if (t.peakEquity === 0n || state.equity > t.peakEquity) t.peakEquity = state.equity;
  if (t.peakEquity > 0n) {
    const ddBps = Number(((t.peakEquity - state.equity) * 10000n) / t.peakEquity);
    if (ddBps >= DD_FLATTEN_BPS) {
      const pos = state.positions.get(SYMBOL);
      if (pos !== undefined && pos.qty > 0n) {
        t.phase = 'out';
        t.outLeft = 1;
        t.cooldown = DD_REST_BARS;
        t.flatBars = 0;
        return [
          {
            side: 'sell',
            symbol: SYMBOL,
            qty: pos.qty,
            max_slippage_bps: MAX_SLIPPAGE_BPS,
          },
        ];
      }
      t.phase = 'flat';
      t.cooldown = DD_REST_BARS;
      t.flatBars = 0;
      return [];
    }
  }

  const pos = state.positions.get(SYMBOL);
  const qty = pos === undefined ? 0n : pos.qty;
  const holding = qty > 0n;
  if (holding) t.barsHeld += 1;
  else t.barsHeld = 0;

  if (t.cooldown > 0) t.cooldown -= 1;

  if (t.phase === 'flat') {
    t.flatBars += 1;
    if (t.cooldown > 0) return [];
    const gateOpen = close > t.ema;
    const patient = t.flatBars >= FORCE_AFTER_BARS;
    if (!gateOpen && !patient) return [];
    // Start a cycle: the first scale-in slice goes out on this batch.
    t.phase = 'in';
    t.inLeft = IN_SLICES;
    t.flatBars = 0;
    t.peakClose = close;
    t.inLeft -= 1;
    const orders = buySlice(state);
    if (orders.length === 0) t.phase = 'hold';
    return orders;
  }

  if (t.phase === 'in') {
    if (close > t.peakClose) t.peakClose = close;
    if (!holding) {
      // No fill yet (or the slice was rejected): stay in the ladder
      // and try again next bar rather than abandoning the cycle.
      if (t.inLeft > 0) {
        t.inLeft -= 1;
        return buySlice(state);
      }
      t.phase = 'hold';
      return [];
    }
    if (t.inLeft > 0) {
      t.inLeft -= 1;
      const orders = buySlice(state);
      if (orders.length === 0) t.phase = 'hold';
      return orders;
    }
    t.phase = 'hold';
    return [];
  }

  if (t.phase === 'hold') {
    if (!holding) {
      // Position gone without an exit order (should not happen):
      // close the cycle cleanly instead of stranding the phase.
      // Keep a longer rest (e.g. after the drawdown guard) if one is
      // already running: never shorten a rest already in force.
      t.phase = 'flat';
      t.cooldown = Math.max(t.cooldown, COOLDOWN_BARS);
      t.flatBars = 0;
      return [];
    }
    if (close > t.peakClose) t.peakClose = close;
    const gain = gainBps(state, qty);
    const trailBps = Math.round((t.peakClose / close - 1) * 10000);
    const hitStop = gain <= -STOP_BPS;
    const hitTrail = trailBps >= TRAIL_BPS;
    const heldTooLong = t.barsHeld >= MAX_HOLD_BARS;
    if (hitStop || hitTrail || heldTooLong) {
      t.phase = 'out';
      t.outLeft = OUT_SLICES;
      const part = sellQty(state, qty, t.outLeft);
      t.outLeft -= 1;
      if (t.outLeft === 0) {
        t.phase = 'flat';
        t.cooldown = COOLDOWN_BARS;
        t.flatBars = 0;
      }
      return [
        {
          side: 'sell',
          symbol: SYMBOL,
          qty: part,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        },
      ];
    }
    return [];
  }

  // Phase 'out': keep selling equal slices until the position is empty.
  if (!holding) {
    t.phase = 'flat';
    // Keep a longer rest (e.g. after the drawdown guard) if one is
    // already running: never shorten a rest already in force.
    t.cooldown = Math.max(t.cooldown, COOLDOWN_BARS);
    t.flatBars = 0;
    return [];
  }
  const part = sellQty(state, qty, t.outLeft);
  t.outLeft -= 1;
  if (t.outLeft <= 0 || part >= qty) {
    t.phase = 'flat';
    t.cooldown = Math.max(t.cooldown, COOLDOWN_BARS);
    t.flatBars = 0;
  }
  return [
    {
      side: 'sell',
      symbol: SYMBOL,
      qty: part,
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    },
  ];
}

await runBars({ onBatch });
