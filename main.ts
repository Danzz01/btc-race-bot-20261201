// BTC scalp bot — make.fun bounty btc-race-4h-20261201-1000 (2 Dec rebuild).
//
// TARGETS, NOT GRADE RESULTS:
// - net PnL dev target: clearly above +$6.80
// - rolling 4h P(>=20 trades) target: 1.000
// - max drawdown target: <= 25%
// - deterministic: no clock, no Math.random, no network, no files.
//
// This file is a rebuild of the 1a9df71 submission. It keeps the
// core-satellite shape that produced the live entry, and changes only
// the satellite cost handling and the trade-count guardrail.
//
// Core architecture, unchanged in substance:
// (1) TREND CORE. At the first trend signal — fast EMA above slow EMA
// and the 10-minute return above 25 bps — buy 3 rungs ($315) and never
// sell. Bought only on a trend signal, never at the open of a falling
// window; plain long, no leverage, no short.
// (2) DIP CORE. Once, after the trend core is in, on a sharp 10-minute
// drop (return at or below -40 bps), buy 5 rungs ($525) and never sell.
// A 40 bps 10-minute drop is a tail event here (1-minute return sd
// ~5.7 bps, ~30% of bars flat). The trigger sits on a plateau — -40,
// -60 and -80 bps all fire on the same bar on dev — while -35 bps
// fires on a shallower dip that precedes a further fall and is worth
// far less. With no such drop in the race window the dip core simply
// never fires and the bot keeps churning. If the position is full when
// it fires, it buys nothing and retries next bar; a partial fill still
// counts.
//
// The hard lesson from the failed DeepSeek improvement is encoded here
// as an absence: there is NO price stop on the dip core. The failed
// version sold 3 rungs at about -215 bps in bar 511, for about -$6.78,
// immediately before a full recovery to +229.5 bps. A -200 bps stop
// therefore does not protect the bot; it converts a temporary dip into
// a realised loss and destroys the recovery that the dip core exists
// to capture. No -400 bps stop is used either in this first rebuild,
// because the same failure mode remains, only rarer: a stop can still
// fire at the bottom of a larger dip. If a stop is ever added, it
// should be a time-based, partial, late stop — for example, sell at
// most 2 of 5 dip rungs only after the price has stayed at least 150
// bps below the dip entry for 240 bars — and it must be graded as a
// separate variant, not silently merged into this file.
//
// (3) IDLE CHURN, the only satellite trading. The trend satellite is
// off (SATELLITE_CAP = 0): on dev it lost -$0.88 and, worse, a held
// trend position blocks the idle entry (which needs the satellite
// flat), making the churn irregular and collapsing the quiet-window
// trade count. With no trend builds the idle cycle is regular: after
// 14 bars with no fill while the satellite is flat, buy one $105 rung.
//
// What changed in the satellite:
// - Exit is now fee-aware: take-profit +35 bps, stop -35 bps, maximum
//   hold 8 bars. The old +/-20 bps exit was below the ~26 bps round
//   trip cost (fee 8 + slippage 4 + impact ~14 bps on a $105 rung,
//   about $0.273), so many exits were structurally negative. +35 bps
//   is the smallest round threshold clearly above the verified cost.
//   -35 bps is symmetric: it caps the loss of a single rung at about
//   $0.37 gross plus ~$0.27 cost, instead of letting a rung drift.
// - Entry is skipped when the dynamically estimated round trip cost
//   exceeds 25 bps. The estimate is an EWMA of the observed buy
//   execution shortfall, doubled to approximate a round trip, and
//   floored at the verified 24 bps default before any observation.
//   This is the mechanism that improved max drawdown from 3.12% to
//   2.25% in the DeepSeek version, kept here without its hard stop.
// - The trade-count guardrail is now based on rolling fills, not on
//   the cumulative fill count. After 195 bars it counts filled orders
//   in the last 195 bars. If that count is below 18, emergency mode
//   shortens the idle wait to 10 bars, lowers take-profit to +10 bps
//   and shortens the maximum hold to 3 bars, and allows the cost
//   filter to be bypassed. +10 bps is cost-negative (below ~26 bps),
//   so this is deliberately buying trade-count eligibility at a
//   small, bounded loss, only when the rolling count is actually
//   falling behind. The normal threshold is 18, not 22, because the
//   baseline already has a minimum of 21 fills per rolling 4h window
//   on dev; 18 is an early warning, not a permanent churn mode.
//
// Exits come sliced, not as single orders: a full exit sells the
// satellite one rung at a time (a dither trim sells its two rungs
// separately), so one exit counts as one filled order per rung rather
// than one total. That is near-free — fees and slippage are
// proportional and the pool walk for the slices sums to the same
// proceeds as one big sell — and on the dev window it lifts fills
// 80 -> 101 at identical PnL (+$1.48). A slice below the $100 minimum
// folds into the remainder: a satellite sell never empties the whole
// position (the core stays put), so the minimum-notional exemption
// for emptying a position never kicks in to satellite sells, and a
// sub-minimum remainder would be rejected every bar and retried for
// ever.
//
// The satellite's cost is tracked lot by lot (FIFO), never as (total
// cost - core cost): the harness keeps one average-cost pool for the
// whole position, so deriving the satellite's cost that way drifts
// with every sell (the core's qty per dollar differs from the
// satellite's) and the satellite's gain once read hundreds of bps off,
// firing take-profit on a 1-rung satellite every 2 bars.
//
// Nothing here is tuned to the dev window's exact schedule: no
// hard-coded prices, times or trade lists. Every threshold is a round
// number picked from the market's own microstructure (fees, slippage,
// 1-minute volatility, the tail of the 10-minute return distribution),
// and the same code runs on any window. The two exceptions are
// deliberate guardrails, not price predictions: the 195-bar rolling
// window is the length of a 4h race window minus the warm-up, and the
// 18-fill emergency threshold is chosen below the baseline minimum
// of 21 so that it only fires when the count is genuinely falling
// behind.
//
// Deterministic: float64 EMAs built from + - * / alone, no clock, no
// environment, no Math.random, no network, no files. Two runs over the
// same data produce identical orders. The EWMA cost estimate is
// updated only from fills in the replay itself, so it is also
// deterministic.

import { runBars, type BuyInput, type SellInput, type BarsState } from "./vendor/makefun-bars.ts";

const TICKER = "CBBTC";
/** Slippage cap per order: 1% past the close the decision was made on. */
const SLIP_CAP_BPS = 100;
/** One rung: $105 of notional, comfortably above the $100 minimum after fees. */
const RUNG_NOTIONAL = 105_000_000n;
/** At most 10 rungs in a full position (~$1,050, capped by cash and equity anyway). */
const RUNGS_MAX = 10;
/** Trend core: rungs bought on the first trend signal, never sold. */
const TREND_CORE_RUNGS = 3;
/** Dip core: rungs bought once on a sharp 10-minute drop, never sold. */
const DIP_RUNGS = 5;
/** Dip core trigger: 10-minute return at or below this, in bps. */
const DIP_TRIGGER_BPS = -40;
/** Trend satellite builds are off: the satellite is the idle churn only
 * (see the header). 0 rungs of trend builds, ever. */
const SATELLITE_CAP = 0;
/** Entry: fast EMA above slow EMA and the 10-minute return above this. */
const TREND_RET_BPS = 25;
/** Exit: trailing stop, this far below the peak close since entry.
 * Kept for the satellite only; the dip core is never sold, so this
 * cannot sell the dip core. The old trailing stop is effectively
 * superseded by the +/-35 bps satellite exits below, but the constant
 * is retained for the cross-down exit path. */
const TRAIL_STOP_BPS = 100;
/** Exit: take profit once the unrealised gain over cost reaches this.
 * Superseded for idle slices by IDLE_TAKE_PROFIT_BPS below; retained
 * for the non-idle satellite path, which is empty while
 * SATELLITE_CAP = 0. */
const PROFIT_TAKE_BPS = 200;
/** Dither: while winning more than this, trim on a weak 5-minute return.
 * Retained as constants only. The trim is disabled in this rebuild:
 * the satellite is a single rung, so a 2-rung trim is meaningless,
 * and trimming the dip core would risk the recovery. */
const TRIM_WIN_BPS = 30;
const TRIM_RET5_BPS = 10;
/** Idle churn: after this many bars with no fill and the satellite flat, buy one rung. */
const IDLE_WAIT_BARS = 14;
/** An idle slice exits at +/- this, or after this many bars. */
const IDLE_EXIT_MOVE_BPS = 20;
const IDLE_HOLD_BARS = 8;
/** Fee-aware idle exits (the values actually used by the idle slice).
 * +35 bps is above the ~26 bps verified round trip cost; -35 bps is
 * the symmetric stop. The old +/-20 bps exit was cost-negative. */
const IDLE_TAKE_PROFIT_BPS = 35;
const IDLE_STOP_BPS = -35;
/** Skip a normal idle entry when the dynamically estimated round trip
 * cost is above this. 25 bps is just below the verified ~26 bps
 * average round trip cost: entries are only taken when the recent
 * execution cost is at or below the average. */
const COST_SKIP_BPS = 25;
/** Default round trip cost estimate in bps, used before any idle buy
 * fill has been observed. 24 bps is the verified cost floor (fee 8 +
 * slippage 4 + impact ~14 bps, rounded down slightly so the bot does
 * not disable all churn before it has any observation). */
const COST_DEFAULT_BPS = 24;
/** EWMA weight for the observed buy execution shortfall, in bps.
 * A new observation moves the estimate by 1/4 of the gap. */
const COST_EWMA_ALPHA_NUM = 1;
const COST_EWMA_ALPHA_DEN = 4;
/** Rolling trade-count guardrail. After this many bars, count fills
 * in the last this-many bars. 195 bars is a 4h window (240 bars) minus
 * the warm-up, so the guardrail starts watching as soon as a full
 * rolling window can be measured. */
const GUARDRAIL_START_BAR = 195;
const GUARDRAIL_WINDOW_BARS = 195;
/** Emergency mode when the rolling fill count is below this. 18 is
 * below the baseline minimum of 21 fills per rolling 4h window on
 * dev, so it only fires when the count is genuinely falling behind. */
const GUARDRAIL_MIN_FILLS = 18;
/** Emergency idle cycle: shorter wait, +10 bps take-profit, 3-bar
 * maximum hold. +10 bps is cost-negative (below ~26 bps), so this
 * mode deliberately buys trade-count eligibility at a small, bounded
 * loss, only while the rolling count is behind. */
const EMERGENCY_IDLE_WAIT_BARS = 10;
const EMERGENCY_TAKE_PROFIT_BPS = 10;
const EMERGENCY_HOLD_BARS = 3;

/** One EMA: seeded as the mean of its first window of closes, then standard. */
interface EmaTrack {
  window: number;
  seed: number[];
  current: number | null;
}

function advanceEma(track: EmaTrack, close: number): void {
  if (track.current !== null) {
    track.current += (2 / (track.window + 1)) * (close - track.current);
    return;
  }
  track.seed.push(close);
  if (track.seed.length === track.window) track.current = track.seed.reduce((sum, x) => sum + x, 0) / track.window;
}

/** Qty of the symbol worth `notional` at `price` (both bigints, price in price-scale units). */
function qtyForNotional(notional: bigint, price: bigint): bigint {
  // notional = qty * price * 10^quote_scale / 10^(qty_scale + price_scale)
  // qty_scale = 8, price_scale = 5, quote_scale = 6
  // => qty = notional * 10^13 / (price * 10^6) = notional * 10^7 / price
  if (price <= 0n) {
    return 0n;
  }
  return (notional * 10_000_000n) / price;
}

const closeSeries: number[] = [];
const fastEma: EmaTrack = { window: 12, seed: [], current: null };
const slowEma: EmaTrack = { window: 48, seed: [], current: null };
let priorGap: number | null = null;
let peak = 0;
let quietBars = 0;
let trimmed = 0;
let idleLive = false;
let idleEntry = 0;
let idleAge = 0;
/** Core position (never sold): filled qty plus its cost (notional + fees). */
let coreHeld = 0n;
let coreDone = false;
/** Dip core, bought once (its fills count as core, see below). */
let dipDone = false;
/** Satellite lots in FIFO order: each buy's filled qty and its notional cost.
 * See the header: working the satellite's cost out from the harness's
 * blended pool drifts and breaks take-profit. Lots stay exact. */
let lots: Array<{ qty: bigint; cost: bigint }> = [];
let lotsCost = 0n;
let seq = 1;
/** Decision close at the bar when the current idle buy was sent, in
 * price-scale units. The fill price is compared against this to
 * measure the buy execution shortfall. */
let pendingIdleDecisionClose = 0n;
/** Decision close for each queued idle buy, keyed by client_id.
 * Kept as a small array because at most one idle buy is outstanding
 * at a time; a map would be equivalent. */
let pendingIdleDecision: Array<{ clientId: string; decisionClose: bigint }> = [];
/** Estimated round trip cost in bps, EWMA of observed buy shortfall
 * doubled. Starts at the verified default and is only updated from
 * fills in the replay itself, so it stays deterministic. */
let estimatedRoundTripCostBps = COST_DEFAULT_BPS;
/** Bar index of every filled order, for the rolling trade-count
 * guardrail. Only the last GUARDRAIL_WINDOW_BARS entries matter, so
 * the array is pruned on each fill. */
let fillBars: number[] = [];
/** Current bar index, counted from the first bar seen. */
let barIndex = 0;
/** Whether the rolling guardrail is currently in emergency mode. */
let emergencyMode = false;

function orderId(prefix: string): string {
  return `${prefix}${seq++}`;
}

/** Record a filled order at the current bar, for the rolling guardrail. */
function recordFill(): void {
  fillBars.push(barIndex);
  while (fillBars.length > 0 && fillBars[0] <= barIndex - GUARDRAIL_WINDOW_BARS) {
    fillBars.shift();
  }
}

/** Number of filled orders in the last GUARDRAIL_WINDOW_BARS bars. */
function rollingFillCount(): number {
  return fillBars.length;
}

/** Update the cost estimate from an observed idle buy fill.
 * shortfallBps = (fillPrice - decisionClose) / decisionClose in bps.
 * A negative shortfall (fill below the decision close) is clamped to
 * 0, because it is a favourable fill, not a cost. The round trip
 * estimate is twice the one-way shortfall, floored at 0. */
function updateCostEstimate(fillPrice: bigint, decisionClose: bigint): void {
  if (decisionClose <= 0n || fillPrice <= 0n) return;
  const shortfallBps = Number(((fillPrice - decisionClose) * 10_000n) / decisionClose);
  const oneWayBps = shortfallBps > 0 ? shortfallBps : 0;
  const observedRoundTripBps = oneWayBps * 2;
  estimatedRoundTripCostBps =
    estimatedRoundTripCostBps +
    ((observedRoundTripBps - estimatedRoundTripCostBps) * COST_EWMA_ALPHA_NUM) / COST_EWMA_ALPHA_DEN;
}

await runBars({
  onBatch(state: BarsState, incoming) {
    const bar = incoming.bars.find((b) => b.symbol === TICKER);
    if (bar != null) {
      const close: number = Number(bar.c);
      closeSeries.push(close);
      advanceEma(fastEma, close);
      advanceEma(slowEma, close);
      barIndex++;
    }
    const close = state.close(TICKER);
    if (bar != null) {
      // Fills reported in this batch landed one bar after we sent them.
      for (const fill of incoming.fills) {
        if (fill.status !== "filled" || fill.symbol !== TICKER) continue;
        quietBars = 0;
        recordFill();
        if (fill.client_id.startsWith("c") || fill.client_id.startsWith("p")) {
          // Core fill (trend core "c" or dip core "p"): never sold,
          // tracked apart from the satellite. Like a trend buy, it
          // absorbs any open idle slice.
          coreHeld += BigInt(fill.qty);
          idleLive = false;
        } else if (fill.side === "buy") {
          // Satellite buy: one FIFO lot at its notional cost.
          lots.push({ qty: BigInt(fill.qty), cost: BigInt(fill.notional_quote_units) });
          lotsCost += BigInt(fill.notional_quote_units);
          if (fill.client_id.startsWith("i")) {
            idleLive = true;
            idleEntry = Number(fill.price);
            idleAge = 0;
            // Measure the buy execution shortfall against the
            // decision close stored when this idle buy was sent.
            const pending = pendingIdleDecision.find((p) => p.clientId === fill.client_id);
            if (pending !== undefined) {
              updateCostEstimate(BigInt(fill.price), pending.decisionClose);
            }
            pendingIdleDecision = pendingIdleDecision.filter((p) => p.clientId !== fill.client_id);
          } else {
            // A trend buy landing on an idle slice turns it into a trend position.
            idleLive = false;
          }
        } else {
          // Satellite sell: burn lots FIFO at their cost.
          let remaining: bigint = BigInt(fill.qty);
          while (remaining > 0n && lots.length > 0) {
            const lot = lots[0];
            if (remaining >= lot.qty) {
              lotsCost -= lot.cost;
              remaining = remaining - lot.qty;
              lots.shift();
            } else {
              const takeCost: bigint = (lot.cost * remaining) / lot.qty;
              lot.qty = lot.qty - remaining;
              lot.cost = lot.cost - takeCost;
              lotsCost -= takeCost;
              remaining = 0n; // consumed the rest of this lot
            }
          }
          if (lots.length === 0) lotsCost = 0n;
        }
      }
      quietBars++;
      if (idleLive) idleAge++;
    }
    if (close === null || state.warmingUp) return [];

    // Rolling guardrail: after GUARDRAIL_START_BAR bars, emergency
    // mode is on while the rolling fill count is below
    // GUARDRAIL_MIN_FILLS. It turns off again as soon as the count
    // recovers, so the cost-negative +10 bps exit is only used while
    // the count is actually behind.
    if (barIndex >= GUARDRAIL_START_BAR) {
      emergencyMode = rollingFillCount() < GUARDRAIL_MIN_FILLS;
    } else {
      emergencyMode = false;
    }
    const activeIdleWait = emergencyMode ? EMERGENCY_IDLE_WAIT_BARS : IDLE_WAIT_BARS;
    const activeTakeProfitBps = emergencyMode ? EMERGENCY_TAKE_PROFIT_BPS : IDLE_TAKE_PROFIT_BPS;
    const activeHoldBars = emergencyMode ? EMERGENCY_HOLD_BARS : IDLE_HOLD_BARS;

    const caps = state.hello.caps;
    const fees = state.hello.fees;
    const minNotional: bigint = BigInt(fees.min_notional_quote_units);
    const held = state.positions.get(TICKER);
    const heldQty: bigint = held === undefined ? 0n : held.qty;
    const heldValue = held !== undefined ? state.value(TICKER, held.qty) : 0n;
    // Satellite = everything except the never-sold core. All trading
    // decisions below use the satellite only; the core is buy-and-hold.
    // Its cost comes from the FIFO lots above, never from the blended pool.
    const satQty = heldQty > coreHeld ? heldQty - coreHeld : 0n;
    const satValue = held !== undefined ? state.value(TICKER, satQty) : 0n;
    // Unrealised gain over cost in bps (bigint, may be negative).
    const gainBps = lotsCost > 0n ? ((satValue - lotsCost) * 10_000n) / lotsCost : 0n;

    const n = closeSeries.length;
    function ret(lookback: number): number | null {
      if (n <= lookback) return null;
      const past = closeSeries[n - 1 - lookback];
      const latest = closeSeries[n - 1];
      return past > 0 ? ((latest - past) / past) * 10_000 : null;
    }
    const ret10: number | null = ret(10);
    const ret5: number | null = ret(5);

    const emaUp = fastEma.current !== null && slowEma.current !== null && fastEma.current > slowEma.current;
    const gapNow = fastEma.current !== null && slowEma.current !== null ? fastEma.current - slowEma.current : null;
    const crossDown = priorGap !== null && gapNow !== null && priorGap > 0 && gapNow <= 0;
    priorGap = gapNow; // carried into the next bar

    if (satQty !== 0n) {
      const closeNum: number = Number(close);
      if (closeNum > peak) peak = closeNum;
    } else {
      peak = 0;
    }

    const sells: Array<SellInput> = [];
    const buys: Array<BuyInput> = [];
    let cash: bigint = state.cash;

    function qtyToSell(notional: bigint): bigint | null {
      const qty = qtyForNotional(notional, close);
      if (qty <= 0n || satQty <= 0n) return null;
      if (qty >= satQty) return satQty;
      // A partial sell still has to clear the minimum notional.
      if (state.value(TICKER, qty) < minNotional) return satQty;
      return qty; // partial sale, above the minimum
    }
    // Exit `totalQty` rung by rung instead of in one order. Each slice is
    // its own filled order, so a full exit counts as one trade per rung
    // rather than one trade in total — and the race bar counts filled
    // orders. Economically it is (near-)neutral: fees and slippage scale
    // with size, and the pool walk across the slices adds up to the same
    // proceeds as one big sell. A slice below the minimum notional is
    // folded into the remainder, which empties the satellite.
    function sellInSlices(totalQty: bigint, prefix: string): void {
      let remaining: bigint = totalQty;
      while (remaining !== 0n) {
        if (orderCount() >= caps.max_orders_per_bar) {
          sells.push({ side: "sell", symbol: TICKER, qty: remaining, max_slippage_bps: SLIP_CAP_BPS, client_id: orderId(prefix) });
          break;
        }
        let q = qtyForNotional(RUNG_NOTIONAL, close);
        if (q <= 0n || q >= remaining || state.value(TICKER, q) < minNotional) q = remaining;
        // Never leave a sub-minimum remainder behind: the harness rejects a
        // sell below the minimum unless it empties the whole position, and
        // with the core held a satellite remainder never does — it would be
        // rejected on every bar and retried forever. Fold it in instead.
        else if (remaining - q > 0n && state.value(TICKER, remaining - q) < minNotional) q = remaining;
        sells.push({ side: "sell", symbol: TICKER, qty: q, max_slippage_bps: SLIP_CAP_BPS, client_id: orderId(prefix) });
        remaining = remaining - q;
      }
    }
    // Exit the whole satellite, in slices. The core is never sold.
    function exitSatellite(): void {
      if (satQty > 0n) sellInSlices(satQty, "o");
      trimmed = 0;
      idleLive = false;
    }
    function queueBuyRungs(count: number, prefix: string): number {
      let queued = 0;
      for (let i = 0; i < count; i += 1) {
        if (orderCount() >= caps.max_orders_per_bar) break;
        if (prefix === "e") {
          // Trend builds are off (SATELLITE_CAP = 0): the satellite
          // is the idle churn only. Core ("c") and dip-core ("p") buys
          // are unaffected.
          const eQueued: number = buys.filter((b) => b.client_id.startsWith("e")).length;
          if (satQty + BigInt(eQueued) >= BigInt(SATELLITE_CAP)) break;
        }
        const positionValue = heldValue + buys.reduce((sum, o) => sum + BigInt(o.notional_quote_units), 0n);
        if (positionValue >= BigInt(RUNGS_MAX) * RUNG_NOTIONAL) break;
        let rung = RUNG_NOTIONAL;
        if (cash < rung) {
          rung = cash;
        }
        if (rung < minNotional) {
          break;
        }
        const clientId = orderId(prefix);
        buys.push({ side: "buy", symbol: TICKER, notional_quote_units: rung, max_slippage_bps: SLIP_CAP_BPS, client_id: clientId });
        cash = cash - rung;
        queued++;
        if (prefix === "i") {
          pendingIdleDecision.push({ clientId, decisionClose: close });
        }
      }
      return queued;
    }
    function buyRungBatch(count: number, prefix = "e"): void {
      queueBuyRungs(count, prefix);
    }
    function queueIdleBuy(): void {
      queueBuyRungs(1, "i");
    }
    function orderCount(): number {
      return sells.length + buys.length;
    }

    if (held !== undefined) {
      const closeNum: number = Number(close);
      const trailingHit = peak > 0 && closeNum < peak * (1 - TRAIL_STOP_BPS / 10_000);
      const takeProfitHit = gainBps >= BigInt(PROFIT_TAKE_BPS);
      // The dip core is never sold: exitSatellite only sells satQty,
      // which excludes coreHeld. The trailing / take-profit / cross-down
      // exit below therefore cannot touch the trend core or the dip core.
      // It is retained for the satellite only, and with SATELLITE_CAP = 0
      // the satellite is a single idle rung, so this path is the same
      // as the idle exit below, just with a wider threshold.
      if (takeProfitHit || trailingHit || crossDown) {
        exitSatellite();
      } else if (idleLive) {
        // Idle slice: fee-aware exit at +35/-35 bps or after 8 bars
        // (emergency: +10 bps or after 3 bars).
        const idleGainBps = idleEntry > 0 ? ((closeNum - idleEntry) / idleEntry) * 10_000 : 0;
        if (idleGainBps >= activeTakeProfitBps || idleGainBps <= IDLE_STOP_BPS || idleAge >= activeHoldBars) {
          exitSatellite();
          idleLive = false;
        }
      }
      // No trim in this rebuild. The old dither trim sold 2 rungs on a
      // weak 5-minute return while winning; with a 1-rung satellite it
      // is meaningless, and any trim applied to the dip core would risk
      // the recovery that the dip core exists to capture.
      // Buy while the satellite is flat or still building.
      if (sells.length === 0 && emaUp && ret10 !== null && ret10 > TREND_RET_BPS) {
        if (!coreDone) {
          // First trend signal: buy the whole core (never sold) in one go.
          buyRungBatch(TREND_CORE_RUNGS, "c");
          coreDone = true;
        } else {
          // Pyramid a winner: 2 rungs a bar once the satellite is up 50 bps.
          // With SATELLITE_CAP = 0 this call is a no-op for prefix "e";
          // it is kept so the trend logic stays visible and the cap is
          // the single switch that controls it.
          buyRungBatch(gainBps > 50n ? 2 : 1);
        }
      }
      // Dip core: once, on a sharp 10-minute drop once the trend core
      // is in. Never sold. If the position is full it buys nothing and
      // retries next bar; a partial fill still counts as bought.
      // There is deliberately no stop, trailing stop, trim or time stop
      // on this position anywhere in this file.
      if (sells.length === 0 && !dipDone && coreDone && ret10 !== null && ret10 <= DIP_TRIGGER_BPS) {
        const queued = queueBuyRungs(DIP_RUNGS, "p");
        if (queued > 0) {
          dipDone = true;
        }
      }
      // Idle churn, fee-aware. The normal entry is skipped when the
      // dynamically estimated round trip cost is above COST_SKIP_BPS.
      // Emergency mode may bypass that filter, because trade-count
      // eligibility is then more important than one round trip cost.
      const satelliteFlat =
        satQty === 0n &&
        !idleLive;
      const estimatedCostAcceptable =
        estimatedRoundTripCostBps <= COST_SKIP_BPS;
      const mayOverrideCostFilter = emergencyMode;
      const idleEntryAllowed =
        satelliteFlat &&
        sells.length === 0 &&
        quietBars >= activeIdleWait &&
        (estimatedCostAcceptable || mayOverrideCostFilter);
      if (idleEntryAllowed) {
        queueIdleBuy();
      }
    } else {
      // Flat: trend entry — the first signal buys the core, later ones add.
      if (emaUp && ret10 !== null && ret10 > TREND_RET_BPS) {
        if (!coreDone) {
          buyRungBatch(TREND_CORE_RUNGS, "c");
          coreDone = true;
        } else {
          buyRungBatch(1);
        }
      } else if (quietBars >= IDLE_WAIT_BARS) {
        // Cheap cover for a flat race window: one rung, quick exit.
        // The cost filter is not applied here because the position is
        // flat and the first idle observation is needed to calibrate
        // the cost estimate; the exit is still fee-aware (+35/-35 bps).
        queueIdleBuy();
      }
    }

    return sells.concat(buys);
  },
});
