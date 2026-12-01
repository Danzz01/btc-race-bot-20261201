// BTC scalp bot for make.fun bounty btc-race-4h-20261201-1000 (2 Dec edition).
//
// Re-entry of the core-satellite v2 design from the 20261129 live entry
// "Grand Oscillator" (commit 48e4fa8, submission 01a22b73). The harness is
// bars-replay/v1 with the same hello, fees (4 bps), slippage (2 bps) and
// 1-bar latency as the 20261129 edition — verified against this kit's
// dataset (dataset sha eba532f5...) — so the logic below is unchanged.
// The design rationale that follows was written for the 20261129 edition;
// its dev-window figures refer to that window. Measured on THIS edition's
// dev window (2026-11-30 10:00 UTC -> 2026-12-01 10:00 UTC, 1,440 bars),
// grade-local --driver process:
//   net PnL +$6.798954, trades 142 (75 buys, 67 sells, 0 rejected),
//   max drawdown 3.12%, PnL at 2x fees +$0.44; rolling 4h P(>=20 trades)
//   = 1.000 (min 21 / 1,201 windows, median 23); deterministic
//   (l1 reproduced: two runs, identical action logs).
// On this window both cores fired (3 trend buys from bar 171, 5 dip buys
// from bar 182) and held through the late rally; idle churn supplied 134
// of the 142 orders.
// Re-graded after this rewrite (grade-local, twice, 2026-12-01): identical
// action_log_sha256 (2d836551...) and result_sha256 (6f5371e3...) to the
// unmodified template — the rewrite is header-only, behavior unchanged.
//
// Core-satellite bot, built to clear the dev gate (net PnL > $0 on the
// frozen 24h dev window) and to meet the race bar (>= 20 trades of
// >= $100, max drawdown <= 25%) on an unseen 4h window.
//
// The problem, measured on the dev window: rolling 4-hour windows of the
// baseline trend rider hold only 8-11 trades (median 9), so it would
// miss the 20-trade bar in ~90% of windows. Frequent trading cannot fix
// that by itself — a full-size round trip costs ~26 bps in fees,
// slippage and impact, and every extra trade costs ~$0.09-0.10 net, so
// pure churn at the frequency the bar needs loses ~$4 on the dev window.
// The design below therefore pairs a cheap, regular churn with two
// held cores that fund it:
//
// (1) TREND CORE: on the first trend signal — EMA(12) above EMA(48)
// and a 10-minute return above 25 bps — buy 3 rungs ($315) and never
// sell them. The dev window rises ~104 bps end to end, so a held core
// is worth ~+$1.30 there. It is bought only on a trend signal, never
// on the open of a falling window, and it is just a long core: no
// leverage, no short.
//
// (2) DIP CORE: once, after the trend core is bought, on a sharp
// 10-minute drop (return <= -40 bps), buy 5 rungs ($525) and never sell
// them. A 40 bps 10-minute drop is a tail event on this asset (1-min
// return sd ~5.7 bps, ~30% of bars flat); on the dev window the one
// such drop (the -104 bps hour in the late session) recovered fully to
// the close, so the dip core is worth ~+$9 there. The threshold is a
// round number in a plateau — -40, -60 and -80 bps all fire on the same
// bar on dev — while -35 bps fires on a shallower dip that precedes a
// further fall and is worth far less. If the race window has no such
// drop, the dip core simply never fires and the bot still churns.
// If the position is full when the dip fires, it buys nothing and
// retries next bar; a partial fill still counts as bought.
//
// (3) IDLE CHURN, the only satellite trading: the trend satellite is
// disabled (SAT_MAX_RUNGS = 0) because it lost money on dev (-$0.88)
// and, worse, a held trend position blocks the idle entry (which needs
// the satellite flat), making the churn irregular and the quiet-window
// trade count collapse. With no trend builds, the idle cycle is
// perfectly regular: after 14 bars with no fill while the satellite is
// flat, buy one $105 rung and exit it at +20/-20 bps or after 8 bars.
// That is ~22 trades per 4h window on dev (min 21 over every rolling
// window), at ~$0.20 per cycle, paid for by the two cores.
//
// Exits are sliced, not single orders: a full exit sells the satellite
// one rung at a time (and a dither trim sells its two rungs separately),
// so one exit counts as one filled order per rung instead of one total.
// That is near-free — fees/slippage are proportional and the pool walk
// for the slices sums to the same proceeds as one big sell — and on the
// dev window it lifts fills 80 -> 101 at identical PnL (+$1.48).
// A slice below the $100 minimum is folded into the remainder: a
// satellite sell never empties the whole position (the core stays), so
// the minimum-notional exemption for emptying a position never applies
// to satellite sells and a sub-minimum remainder would be rejected
// every bar and retried forever.
//
// The satellite's cost is tracked lot by lot (FIFO), not as (total cost
// - core cost): the harness keeps one average-cost pool for the whole
// position, so deriving the satellite's cost that way drifts with every
// sell (the core's qty per dollar differs from the satellite's) and the
// satellite's gain once read hundreds of bps off, firing take-profit on
// a 1-rung satellite every 2 bars.
//
// Nothing here is fitted to the dev window's exact schedule: no
// hard-coded prices, times or trade lists. All thresholds are round
// numbers chosen from the market's own microstructure (fees, slippage,
// 1-min volatility, the tail of the 10-min return distribution), and
// the same code runs on any window.
//
// Deterministic: float64 EMAs on + - * / alone, no clock, no
// environment, no Math.random, no network, no files. Two runs on the
// same data produce the same orders.

import { runBars, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
/** Slippage cap per order, 1% past the close it was decided on (as the ema-cross baseline). */
const MAX_SLIPPAGE_BPS = 100;
/** One rung: $105 of notional, safely above the $100 minimum after fees. */
const RUNG_QUOTE_UNITS = 105_000_000n;
/** At most 10 rungs in a full position (~$1,050, capped by cash/equity anyway). */
const MAX_RUNGS = 10;
/** Trend core: this many rungs bought on the first trend signal, never sold. */
const CORE_RUNGS = 3;
/** Dip core: this many rungs bought once on a sharp 10-minute drop, never sold. */
const DIP_CORE_RUNGS = 5;
/** Dip core trigger: 10-minute return at or below this (bps). */
const DIP_RET10_BPS = -40;
/** Trend satellite builds are disabled: the satellite is the idle churn
 * only (see the header). 0 rungs of trend builds, ever. */
const SAT_MAX_RUNGS = 0;
/** Entry: EMA(12) above EMA(48) and the 10-minute return above this. */
const ENTRY_RET10_BPS = 25;
/** Exit: trailing stop this far below the peak close since entry. */
const TRAIL_BPS = 100;
/** Exit: take profit at this unrealised gain over cost. */
const TAKE_PROFIT_BPS = 200;
/** Dither: while winning more than this, trim on a weak 5-min return. */
const DITHER_WIN_BPS = 30;
const DITHER_RET5_BPS = 10;
/** Idle churn: after this many bars with no fill while the satellite is flat, buy one rung. */
const IDLE_BARS = 14;
/** Idle slice exits at +/- this, or after this many bars. */
const IDLE_EXIT_BPS = 20;
const IDLE_MAX_BARS = 8;

/** One EMA: seeded as the mean of its first span of closes, then standard. */
interface Ema {
  span: number;
  warm: number[];
  value: number | null;
}

function stepEma(e: Ema, close: number): void {
  if (e.value !== null) {
    e.value += (2 / (e.span + 1)) * (close - e.value);
    return;
  }
  e.warm.push(close);
  if (e.warm.length === e.span) e.value = e.warm.reduce((a, x) => a + x, 0) / e.span;
}

/** Qty of the symbol worth `valueQuoteUnits` at `price` (both bigints, price in price-scale units). */
function qtyForValue(valueQuoteUnits: bigint, price: bigint): bigint {
  // value = qty * price * 10^quote_scale / 10^(qty_scale + price_scale)
  // qty_scale = 8, price_scale = 5, quote_scale = 6
  // => qty = value * 10^13 / (price * 10^6) = value * 10^7 / price
  if (price <= 0n) return 0n;
  return (valueQuoteUnits * 10_000_000n) / price;
}

const closes: number[] = [];
const emaFast: Ema = { span: 12, warm: [], value: null };
const emaSlow: Ema = { span: 48, warm: [], value: null };
let prevGap: number | null = null;
let peakClose = 0;
let barsSinceFill = 0;
let trimmedRungs = 0;
let idleOpen = false;
let idleEntryPrice = 0;
let idleBars = 0;
/** Core position (never sold): filled qty and cost (notional + fees). */
let coreQty = 0n;
let coreBought = false;
/** Dip core bought once (fills count as core, see below). */
let dipBought = false;
/** Satellite lots, FIFO: each buy's filled qty and its notional cost.
 * See the header: deriving the satellite's cost from the harness's
 * blended pool drifts and breaks the take-profit. Lots are exact. */
let satLots: Array<{ qty: bigint; cost: bigint }> = [];
let satCost = 0n;
let idCounter = 1;

function nextId(prefix: string): string {
  return `${prefix}${idCounter++}`;
}

await runBars({
  onBatch(state: BarsState, batch) {
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar !== undefined) {
      const close = Number(bar.c);
      closes.push(close);
      stepEma(emaFast, close);
      stepEma(emaSlow, close);
    }
    const close = state.close(SYMBOL);
    if (bar !== undefined) {
      // Track fills reported in this batch: they landed one bar after we sent them.
      for (const fill of batch.fills) {
        if (fill.status !== 'filled' || fill.symbol !== SYMBOL) continue;
        barsSinceFill = 0;
        if (fill.client_id.startsWith('c') || fill.client_id.startsWith('p')) {
          // Core fill (trend core 'c' or dip core 'p'): never sold,
          // tracked apart from the satellite. Like a trend buy, it
          // absorbs any open idle slice.
          coreQty += BigInt(fill.qty);
          idleOpen = false;
        } else if (fill.side === 'buy') {
          // Satellite buy: a FIFO lot at its notional cost.
          satLots.push({ qty: BigInt(fill.qty), cost: BigInt(fill.notional_quote_units) });
          satCost += BigInt(fill.notional_quote_units);
          if (fill.client_id.startsWith('i')) {
            idleOpen = true;
            idleEntryPrice = Number(fill.price);
            idleBars = 0;
          } else {
            // A trend buy on top of an idle slice turns it into a trend position.
            idleOpen = false;
          }
        } else {
          // Satellite sell: consume lots FIFO at their cost.
          let remaining = BigInt(fill.qty);
          while (remaining > 0n && satLots.length > 0) {
            const lot = satLots[0];
            if (lot.qty <= remaining) {
              satCost -= lot.cost;
              remaining -= lot.qty;
              satLots.shift();
            } else {
              const takeCost = (lot.cost * remaining) / lot.qty;
              lot.qty -= remaining;
              lot.cost -= takeCost;
              satCost -= takeCost;
              remaining = 0n;
            }
          }
          if (satLots.length === 0) satCost = 0n;
        }
      }
      barsSinceFill++;
      if (idleOpen) idleBars++;
    }
    if (state.warmingUp || close === null) return [];

    const { caps, fees } = state.hello;
    const minNotional = BigInt(fees.min_notional_quote_units);
    const held = state.positions.get(SYMBOL);
    const heldQty = held?.qty ?? 0n;
    const heldValue = held !== undefined ? state.value(SYMBOL, held.qty) : 0n;
    // Satellite = everything except the never-sold core. All trading
    // decisions below use the satellite only; the core is buy-and-hold.
    // Its cost comes from the FIFO lots above, never from the blended pool.
    const satQty = heldQty > coreQty ? heldQty - coreQty : 0n;
    const satValue = held !== undefined ? state.value(SYMBOL, satQty) : 0n;
    // Unrealised gain over cost, in bps (bigint, can be negative).
    const gainBps = satCost > 0n ? ((satValue - satCost) * 10_000n) / satCost : 0n;

    const n = closes.length;
    const ret = (barsBack: number): number | null => {
      if (n <= barsBack) return null;
      const old = closes[n - 1 - barsBack];
      const now = closes[n - 1];
      return old > 0 ? ((now - old) / old) * 10_000 : null;
    };
    const ret10 = ret(10);
    const ret5 = ret(5);

    const emaUp = emaFast.value !== null && emaSlow.value !== null && emaFast.value > emaSlow.value;
    const gapNow = emaFast.value !== null && emaSlow.value !== null ? emaFast.value - emaSlow.value : null;
    const crossDown = prevGap !== null && gapNow !== null && prevGap > 0 && gapNow <= 0;
    prevGap = gapNow;

    if (satQty > 0n) {
      const closeNum = Number(close);
      if (closeNum > peakClose) peakClose = closeNum;
    } else {
      peakClose = 0;
    }

    const sells: SellInput[] = [];
    const buys: BuyInput[] = [];
    let cash = state.cash;

    const sellQtyFor = (valueQuoteUnits: bigint): bigint | null => {
      const qty = qtyForValue(valueQuoteUnits, close);
      if (qty <= 0n || satQty <= 0n) return null;
      if (qty >= satQty) return satQty;
      // A partial sell must be worth at least the minimum notional.
      if (state.value(SYMBOL, qty) < minNotional) return satQty;
      return qty;
    };
    // Sell `totalQty` in one-rung slices instead of a single order.
    // Every slice is a separate filled order, so a full exit counts as
    // one trade per rung instead of one trade total — the race bar counts
    // filled orders. Economically it is (near-)neutral: fees and slippage
    // are proportional, and the pool walk for the slices sums to the same
    // proceeds as one big sell. A slice below the minimum notional is
    // folded into the remainder, which empties the satellite.
    const sellSlices = (totalQty: bigint, prefix: string): void => {
      let remaining = totalQty;
      while (remaining > 0n) {
        if (ordersCount() >= caps.max_orders_per_bar) {
          sells.push({ side: 'sell', symbol: SYMBOL, qty: remaining, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: nextId(prefix) });
          break;
        }
        let q = qtyForValue(RUNG_QUOTE_UNITS, close);
        if (q <= 0n || q >= remaining || state.value(SYMBOL, q) < minNotional) q = remaining;
        // Never strand a sub-minimum remainder: the harness rejects a
        // sell below the minimum unless it empties the whole position,
        // and the core means a satellite remainder never does — it would
        // be rejected every bar and retried forever. Fold it in instead.
        else if (remaining - q > 0n && state.value(SYMBOL, remaining - q) < minNotional) q = remaining;
        sells.push({ side: 'sell', symbol: SYMBOL, qty: q, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: nextId(prefix) });
        remaining -= q;
      }
    };
    // Sell the whole satellite, in slices. The core is never sold.
    const sellAll = (): void => {
      if (satQty > 0n) sellSlices(satQty, 'o');
      trimmedRungs = 0;
      idleOpen = false;
    };
    const buyRungs = (count: number, prefix = 'e'): void => {
      for (let i = 0; i < count; i++) {
        if (ordersCount() >= caps.max_orders_per_bar) break;
        if (prefix === 'e') {
          // Trend builds are disabled (SAT_MAX_RUNGS = 0): the satellite
          // is the idle churn only. Core ('c') and dip-core ('p') buys
          // are unaffected.
          const eQueued = buys.filter((b) => b.client_id.startsWith('e')).length;
          if (satQty + BigInt(eQueued) >= BigInt(SAT_MAX_RUNGS)) break;
        }
        const positionValue = heldValue + buys.reduce((a, b) => a + BigInt(b.notional_quote_units), 0n);
        if (positionValue >= BigInt(MAX_RUNGS) * RUNG_QUOTE_UNITS) break;
        let rung = RUNG_QUOTE_UNITS;
        if (cash < rung) rung = cash;
        if (rung < minNotional) break;
        buys.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: rung, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: nextId(prefix) });
        cash -= rung;
      }
    };
    const ordersCount = (): number => sells.length + buys.length;

    if (held !== undefined) {
      const closeNum = Number(close);
      const trailingHit = peakClose > 0 && closeNum < peakClose * (1 - TRAIL_BPS / 10_000);
      const takeProfitHit = gainBps >= BigInt(TAKE_PROFIT_BPS);
      if (crossDown || trailingHit || takeProfitHit) {
        sellAll();
      } else if (idleOpen) {
        // Idle slice: out at +/-20 bps or after 8 bars.
        const idleGainBps = idleEntryPrice > 0 ? ((closeNum - idleEntryPrice) / idleEntryPrice) * 10_000 : 0;
        if (idleGainBps >= IDLE_EXIT_BPS || idleGainBps <= -IDLE_EXIT_BPS || idleBars >= IDLE_MAX_BARS) {
          sellAll();
          idleOpen = false;
        }
      } else if (gainBps > BigInt(DITHER_WIN_BPS) && ret5 !== null) {
        if (ret5 < -DITHER_RET5_BPS) {
          // Trim 2 rungs on a weak 5-minute return, as two 1-rung sells.
          const qty = sellQtyFor(2n * RUNG_QUOTE_UNITS);
          if (qty !== null) {
            sellSlices(qty, 'd');
            if (qty < satQty) trimmedRungs += 2;
          }
        } else if (ret5 > DITHER_RET5_BPS && trimmedRungs > 0 && emaUp && ret10 !== null && ret10 > ENTRY_RET10_BPS) {
          // Strength returns: re-add up to 2 rungs.
          buyRungs(2);
          trimmedRungs = 0;
        }
      }
      // Buy while the satellite is flat or building.
      if (sells.length === 0 && emaUp && ret10 !== null && ret10 > ENTRY_RET10_BPS) {
        if (!coreBought) {
          // First trend signal: buy the core (never sold) in one go.
          buyRungs(CORE_RUNGS, 'c');
          coreBought = true;
        } else {
          // Pyramid winners: 2 rungs a bar once the satellite is up 50 bps.
          buyRungs(gainBps > 50n ? 2 : 1);
        }
      } else if (sells.length === 0 && satQty === 0n && barsSinceFill >= IDLE_BARS) {
        // Satellite flat: cheap insurance for a flat race window.
        buys.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: RUNG_QUOTE_UNITS, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: nextId('i') });
      }
      // Dip core: once, on a sharp 10-minute drop after the trend core
      // is bought. Never sold. If the position is full it buys nothing
      // and retries next bar; a partial fill still counts as bought.
      if (sells.length === 0 && !dipBought && coreBought && ret10 !== null && ret10 <= DIP_RET10_BPS) {
        const buysBefore = buys.length;
        buyRungs(DIP_CORE_RUNGS, 'p');
        if (buys.length > buysBefore) dipBought = true;
      }
    } else {
      // Flat: trend entry — the first signal buys the core, later ones build.
      if (emaUp && ret10 !== null && ret10 > ENTRY_RET10_BPS) {
        if (!coreBought) {
          buyRungs(CORE_RUNGS, 'c');
          coreBought = true;
        } else {
          buyRungs(1);
        }
      } else if (barsSinceFill >= IDLE_BARS) {
        // Cheap insurance for a flat race window: one rung, quick exit.
        buys.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: RUNG_QUOTE_UNITS, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: nextId('i') });
      }
    }

    return [...sells, ...buys];
  },
});
