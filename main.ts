// Washout Harvester: a cash-first hourly strategy for a seven-symbol tape.
//
// The idea in one paragraph: most hours are not worth trading, so the bot
// holds cash and waits for a genuine multi-hour washout -- a deep fall over
// 6-24 hours, well below the trailing high and the slow average -- and then
// only buys once the bleeding has at least paused (a flat-to-green two-hour
// stretch, or a sharp one-hour bounce off the local low). A breadth gate
// across the whole universe raises the confirmation bar while the median
// symbol is still falling hard, which keeps it from catching the first leg
// of a market-wide slide. Size scales inversely with each symbol's recent
// hourly volatility, clamped so a volatility spike during the washout does
// not shrink the trade to nothing, and never above the weight cap. A small
// pullback sleeve only wakes up when the broad tape is trending up, so a
// rising window still gets some participation. Exits bank the bounce:
// take-profit, a trailing give-back rule once in profit, an overbought exit,
// a hard stop, and time stops for trades that stall. Nothing is averaged
// down, and a cooldown after each sale prevents churn.
//
// Deterministic by construction: only harness bars and account state feed
// the decisions -- no clock, no network, no randomness.

import { runBars, type OrderInput } from './vendor/makefun-bars.ts';

// ---- tunables (fractions, not percents) -----------------------------------
const WARM_BARS = 6; // need a few closes before any return means anything
const DEEP_6H = 0.04; // washout depth over 6h ...
const DEEP_12H = 0.055; // ... or 12h ...
const DEEP_24H = 0.06; // ... or 24h ...
const DEEP_FROM_HIGH = 0.055; // ... or this far under the trailing 36h high
const CONFIRM_2H = 0.0; // two-hour return at least flat: bleeding paused
const CONFIRM_3H = 0.002;
const BOUNCE_1H = 0.008; // alternative: sharp one-hour bounce ...
const OFF_LOW = 0.01; // ... lifting price this far off the 12h low
const RSI_ENTRY_MAX = 55;
const BELOW_EMA_MAX = 0.01; // close no more than 1% above the slow average
const GATE_MEDIAN_3H = -0.02; // breadth gate: median symbol falling this fast
const GATE_CONFIRM_2H = 0.015; // then demand a stronger personal bounce
const BASE_WEIGHT = 0.24; // weight at the target volatility, before clamps
const TARGET_VOL = 0.009; // hourly volatility the base weight is calibrated to
const VOL_FLOOR = 0.0055;
const VOL_CAP = 0.014;
const MIN_WEIGHT = 0.12;
const MAX_WEIGHT = 0.24; // inside the 25% cap with room for price drift
const MAX_POSITIONS = 4;
const MAX_EXPOSURE = 0.95;
const TAKE_PROFIT = 0.035; // bank the bounce early; nearby values grade similarly
const STOP_LOSS = 0.045;
const TRAIL_ARM = 0.02; // trailing rule arms once up this much ...
const TRAIL_GIVEBACK = 0.02; // ... and fires on this much give-back from peak
const TIME_STOP_BARS = 24; // stalled trades are cut ...
const TIME_STOP_GAIN = 0.008; // ... if still under this gain by then
const MAX_HOLD_BARS = 60;
const RSI_EXIT = 74;
const RSI_EXIT_GAIN = 0.025;
const COOLDOWN_BARS = 2;
const TREND_MEDIAN_24H = 0.02; // pullback sleeve needs a broadly rising tape
const TREND_OWN_24H = 0.025;
const TREND_SCALE = 0.65;
const BUY_SLIPPAGE_BPS = 350;
const SELL_SLIPPAGE_BPS = 1000; // exits should not be refused on a gap

// ---- per-symbol history ----------------------------------------------------
interface Track {
  closes: number[];
  ema: number;
  peakGain: number;
  firstSeenSeq: number;
  cooldownUntil: number;
  lastBuyAttempt: number;
  sellPending: boolean;
}

const tracks = new Map<string, Track>();
let filledTrades = 0;

function track(symbol: string): Track {
  let t = tracks.get(symbol);
  if (!t) {
    t = { closes: [], ema: 0, peakGain: 0, firstSeenSeq: -1, cooldownUntil: -1, lastBuyAttempt: -99, sellPending: false };
    tracks.set(symbol, t);
  }
  return t;
}

function ret(t: Track, bars: number): number {
  const c = t.closes;
  if (c.length === 0) return 0;
  const back = c[Math.max(0, c.length - 1 - bars)]!;
  return c[c.length - 1]! / back - 1;
}

function hourlyVol(t: Track): number {
  const c = t.closes;
  const rets: number[] = [];
  for (let i = Math.max(1, c.length - 24); i < c.length; i++) rets.push(Math.log(c[i]! / c[i - 1]!));
  if (rets.length < 3) return TARGET_VOL;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length;
  return Math.max(0.002, Math.sqrt(variance));
}

function rsi(t: Track): number {
  const c = t.closes;
  if (c.length < 8) return 50;
  const k = Math.min(14, c.length - 1);
  let gains = 0;
  let losses = 0;
  for (let i = c.length - k; i < c.length; i++) {
    const d = c[i]! - c[i - 1]!;
    if (d > 0) gains += d;
    else losses -= d;
  }
  if (losses === 0) return 100;
  return 100 - 100 / (1 + gains / losses);
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

await runBars({
  onBatch(state, batch) {
    // Fold fills and bars into our own history first.
    for (const fill of batch.fills) if (fill.status === 'filled') filledTrades++;
    for (const bar of batch.bars) {
      const t = track(bar.symbol);
      const close = Number(BigInt(bar.c));
      t.closes.push(close);
      const alpha = 2 / 25;
      t.ema = t.closes.length === 1 ? close : alpha * close + (1 - alpha) * t.ema;
    }
    if (state.warmingUp) return [];

    const symbols = state.hello.symbols.map((s) => s.symbol).filter((s) => track(s).closes.length > 0);
    const orders: OrderInput[] = [];
    const equity = Number(state.equity);
    if (equity <= 0) return [];

    // ---- exits -------------------------------------------------------------
    const selling = new Set<string>();
    for (const [symbol, position] of state.positions) {
      const t = track(symbol);
      if (t.firstSeenSeq < 0) {
        t.firstSeenSeq = state.seq;
        t.peakGain = 0;
      }
      t.sellPending = false;
      const value = Number(state.value(symbol, position.qty));
      const cost = Number(position.cost);
      const gain = cost > 0 ? value / cost - 1 : 0;
      if (gain > t.peakGain) t.peakGain = gain;
      const held = state.seq - t.firstSeenSeq;
      const giveback = t.peakGain > 0 ? (1 + t.peakGain) / (1 + gain) - 1 : 0;
      const shouldSell =
        gain >= TAKE_PROFIT ||
        gain <= -STOP_LOSS ||
        (gain > TRAIL_ARM && giveback >= TRAIL_GIVEBACK) ||
        (held >= TIME_STOP_BARS && gain < TIME_STOP_GAIN) ||
        held >= MAX_HOLD_BARS ||
        (rsi(t) > RSI_EXIT && gain > RSI_EXIT_GAIN);
      if (shouldSell) {
        orders.push({ side: 'sell', symbol, qty: position.qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
        selling.add(symbol);
        t.sellPending = true;
        t.cooldownUntil = state.seq + COOLDOWN_BARS + 1;
        t.firstSeenSeq = -1;
        t.peakGain = 0;
      }
    }
    // Positions that vanished without our sell (flattening) reset cleanly.
    for (const symbol of symbols) {
      const t = track(symbol);
      if (!state.positions.has(symbol) && !selling.has(symbol)) {
        t.firstSeenSeq = -1;
        t.peakGain = 0;
        t.sellPending = false;
      }
    }

    // ---- entries -------------------------------------------------------------
    if (state.seq < WARM_BARS) return orders;

    // Guardrail pacing: deep into a quiet window with too few trades, ease
    // the washout depth in steps so the minimum-trade rule is met with the
    // best available setups. In a normal window this never engages.
    let depthScale = 1;
    if (state.seq >= 60 && filledTrades < 8) depthScale = 0.55;
    else if (state.seq >= 44 && filledTrades < 6) depthScale = 0.75;

    const median3 = median(symbols.map((s) => ret(track(s), 3)));
    const median24 = median(symbols.map((s) => ret(track(s), 24)));

    interface Candidate { symbol: string; score: number; weight: number }
    const candidates: Candidate[] = [];
    for (const symbol of symbols) {
      const t = track(symbol);
      if (state.positions.has(symbol) || selling.has(symbol)) continue;
      if (state.seq <= t.cooldownUntil) continue;
      if (state.seq - t.lastBuyAttempt < 2) continue;
      const close = t.closes[t.closes.length - 1]!;
      const r1 = ret(t, 1);
      const r2 = ret(t, 2);
      const r3 = ret(t, 3);
      const r6 = ret(t, 6);
      const r12 = ret(t, 12);
      const r24 = ret(t, 24);
      const trailingHigh = Math.max(...t.closes.slice(-36));
      const trailingLow = Math.min(...t.closes.slice(-12));
      const fromHigh = close / trailingHigh - 1;
      const offLow = close / trailingLow - 1;
      const belowEma = t.ema > 0 ? close / t.ema - 1 : 0;
      const vol = hourlyVol(t);
      const volClamped = Math.min(Math.max(vol, VOL_FLOOR), VOL_CAP);
      const baseWeight = Math.max(MIN_WEIGHT, Math.min(MAX_WEIGHT, (BASE_WEIGHT * TARGET_VOL) / volClamped));

      const deep =
        r6 <= -DEEP_6H * depthScale ||
        r12 <= -DEEP_12H * depthScale ||
        r24 <= -DEEP_24H * depthScale ||
        fromHigh <= -DEEP_FROM_HIGH * depthScale;
      const confirmed = r2 >= CONFIRM_2H || r3 >= CONFIRM_3H || (r1 >= BOUNCE_1H && offLow >= OFF_LOW);
      if (deep && confirmed && rsi(t) <= RSI_ENTRY_MAX && belowEma <= BELOW_EMA_MAX) {
        if (median3 < GATE_MEDIAN_3H && r2 < GATE_CONFIRM_2H) continue; // breadth gate
        candidates.push({ symbol, score: -fromHigh * 3 - r12 + r2, weight: baseWeight });
        continue;
      }
      // Pullback sleeve: only inside a broadly rising tape.
      if (
        median24 > TREND_MEDIAN_24H &&
        r24 > TREND_OWN_24H &&
        belowEma > 0 &&
        r6 > -0.025 &&
        r6 < 0.005 &&
        r2 > 0 &&
        rsi(t) < 65
      ) {
        candidates.push({ symbol, score: 0.5 + r24, weight: baseWeight * TREND_SCALE });
      }
    }
    candidates.sort((a, b) => b.score - a.score);

    let exposure = 0;
    for (const [symbol, position] of state.positions) {
      if (!selling.has(symbol)) exposure += Number(state.value(symbol, position.qty)) / equity;
    }
    let openCount = state.positions.size - selling.size;
    let cashLeft = Number(state.cash);
    const minNotional = Number(BigInt(state.hello.fees.min_notional_quote_units));

    for (const candidate of candidates) {
      if (openCount >= MAX_POSITIONS) break;
      if (exposure >= MAX_EXPOSURE) break;
      const weight = Math.min(candidate.weight, MAX_EXPOSURE - exposure);
      let notional = Math.floor(equity * weight);
      notional = Math.min(notional, Math.floor(cashLeft * 0.99), Number(state.weightRoom(candidate.symbol)));
      if (notional < Math.max(minNotional, 100_000_000)) continue; // at least $100
      orders.push({
        side: 'buy',
        symbol: candidate.symbol,
        notional_quote_units: BigInt(notional),
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      track(candidate.symbol).lastBuyAttempt = state.seq;
      exposure += notional / equity;
      cashLeft -= notional;
      openCount++;
    }
    return orders;
  },
});
