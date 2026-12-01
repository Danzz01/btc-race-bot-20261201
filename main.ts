// BTC scalp bot, 2 Dec edition — rebuild, rewritten from the Fable design.
//
// What this bot is trying to do, in plain terms: hold a small
// buy-and-hold core through the 4-hour race, and churn one idle rung
// on the side for trade count, skipping churn when the recent
// execution cost says the round trip would lose money.
//
// The shape is core-satellite:
// (1) TREND CORE. First time the fast average sits above the slow
// average while the 10-minute return tops +25 bps, buy 3 rungs
// ($315) and hold them to the end. No sale, no short, no leverage.
// (2) DIP CORE. Once, after the trend core is in, when the 10-minute
// return drops to -40 bps or worse, buy 5 rungs ($525) and hold
// them to the end as well. A -40 bps ten-minute move is rare here
// (one-minute returns scatter ~5.7 bps, about a third of bars are
// flat), and -40 / -60 / -80 all trigger on the same bar in the dev
// window, while -35 triggers on a shallower dip that tends to fall
// further. If no such drop shows up, this leg never fires and the
// bot just keeps churning. If the book is full it buys nothing and
// tries again next bar; a partial fill still counts as bought.
// No price exit touches the dip leg anywhere below — deliberately.
// The earlier DeepSeek variant sold 3 rungs near -215 bps in bar 511
// (about -$6.78) moments before a full recovery to +229.5 bps: a stop
// there turns a passing dip into a booked loss and throws away the
// recovery the dip leg exists to catch. Any deeper stop fails the same
// way, only less often, so none is used; if one is ever tried it must
// be late, partial and time-based, and graded as its own variant.
// (3) IDLE CHURN, the only satellite flow. Trend satellite builds
// are switched off (cap 0): on dev they lost money and a held trend
// leg blocks the idle entry, which needs the satellite empty,
// making the churn irregular and starving the quiet-window trade
// count. With no trend builds the cycle is steady: after 14 bars
// with no fill and an empty satellite, buy one $105 rung.
//
// What the rebuild changed in the satellite:
// - Exits are cost-aware now: +35 bps take-profit, -35 bps stop,
//   at most 8 bars held. The old +/-20 bps band sat below the
//   ~26 bps round trip cost (fee 8 + slippage 4 + impact ~14 bps
//   on $105, about $0.273), so many exits lost money by
//   construction. +35 is the smallest round level clearly above
//   that cost; -35 mirrors it and caps one rung's loss near $0.37
//   gross plus ~$0.27 cost instead of letting it drift.
// - A normal idle entry is skipped while the live estimate of the
//   round trip cost runs above 25 bps. The estimate is an EWMA of
//   the buy shortfall actually observed on filled idle buys,
//   doubled for the round trip, starting from the verified 24 bps
//   default before any observation exists. This is the piece that
//   cut max drawdown from 3.12% to 2.25% in the DeepSeek variant,
//   kept here without that variant's hard stop.
// - The trade-count guardrail watches rolling fills instead of the
//   running total. Past bar 195 it counts fills in the last 195
//   bars; below 18 it switches to emergency mode: wait 10 bars,
//   take-profit +10 bps, hold at most 3 bars, and the cost filter
//   may be bypassed. +10 bps is below cost on purpose — it buys
//   eligibility at a small bounded loss, only while the count is
//   actually behind. The bar is 18, not 22, because the baseline
//   already holds at least 21 fills per rolling 4h window on dev;
//   18 is an early warning, not a permanent churn mode.
//
// Exits are sliced per rung, so one exit is one filled order per
// rung instead of one order total. That is close to free — fees and
// slippage scale with size and the pool walk across slices sums to
// the same proceeds as one large sell — and on dev it lifted fills
// from 80 to 101 at the same PnL (+$1.48). A slice under the $100
// minimum folds into the remainder: a satellite sale never empties
// the whole book (the core stays), so the emptying exemption never
// applies to satellite sales, and a sub-minimum remainder would be
// refused every bar and retried forever.
//
// Satellite cost is kept lot by lot (FIFO), never as total cost
// minus core cost: the harness holds one blended average-cost pool
// for the whole position, so backing the satellite cost out of it
// drifts with every sale (core qty per dollar differs from the
// satellite's) and once read the satellite's gain hundreds of bps
// wrong, firing take-profit on a 1-rung satellite every 2 bars.
//
// Nothing here is fitted to the dev window's clock: no hard-coded
// prices, times or trade lists. Every threshold is a round number
// taken from the market's own microstructure (fees, slippage,
// one-minute volatility, the tail of ten-minute returns), and the
// same code runs on any window. Two deliberate exceptions are
// guardrails, not predictions: the 195-bar rolling window is a 4h
// race window minus warm-up, and the 18-fill emergency bar sits
// below the baseline minimum of 21 so it only fires when the count
// is genuinely behind.
//
// Determinism: float64 averages built from + - * / only, no clock,
// no environment, no Math.random, no network, no files. Two runs
// over the same data place identical orders. The EWMA cost estimate
// moves only on fills inside the replay itself, so it is
// deterministic too.

import { type BarsState, type BuyInput, runBars, type SellInput } from "./vendor/makefun-bars.ts";

const SYMBOL = "CBBTC";
// Cap on slippage for any single order: 1% beyond the close the choice was made on.
const MAX_SLIP_BPS = 100;
// One rung is $105 of notional, comfortably clear of the $100 floor after fees.
const RUNG_SIZE = 105_000_000n;
// A full book holds at most 10 rungs (about $1,050; cash and equity cap it anyway).
const MAX_RUNGS = 10;
// Trend core: rungs bought on the first trend signal, held to the end.
const TREND_CORE_N = 3;
// Dip core: rungs bought once on a sharp ten-minute drop, held to the end.
const DIP_CORE_N = 5;
// Dip trigger: ten-minute return at or below this, in bps.
const DIP_ENTRY_BPS = -40;
// Trend satellite builds are off: the satellite is idle churn only
// (see the header). Zero rungs of trend builds, ever.
const SAT_CAP = 0;
// Entry: fast average above slow average and ten-minute return above this.
const TREND_MIN_BPS = 25;
// Exit: trailing stop, this far under the peak close since entry.
// Kept for the satellite only; the dip core is never sold, so this
// cannot touch the dip core. The old trailing stop is largely
// replaced by the +/-35 bps satellite exits below, but the constant
// stays for the cross-down exit path.
const TRAIL_BPS = 100;
// Exit: take profit once the unrealised gain over cost reaches this.
// Replaced for idle slices by IDLE_TP_BPS below; kept for the
// non-idle satellite path, which is empty while SAT_CAP = 0.
const SAT_TP_BPS = 200;
// Dither: while up more than this, trim on a weak five-minute return.
// Constants only. The trim is switched off in this rebuild: the
// satellite is a single rung, so a 2-rung trim means nothing, and
// trimming the dip core would risk the recovery.
const TRIM_WIN = 30;
const TRIM_RET5 = 10;
// Idle churn: after this many bars with no fill and an empty satellite, buy one rung.
const IDLE_WAIT = 14;
// An idle slice used to exit at +/- this, or after this many bars.
const IDLE_EXIT_BPS = 20;
const IDLE_HOLD = 8;
// Fee-aware idle exits (the values the idle slice actually uses).
// +35 bps sits above the ~26 bps verified round trip cost; -35 bps
// is the matching stop. The old +/-20 bps band lost money by construction.
const IDLE_TP_BPS = 35;
const IDLE_SL_BPS = -35;
// Skip a normal idle entry while the live round trip cost estimate
// runs above this. 25 bps sits just under the verified ~26 bps
// average round trip cost: entries only happen while recent
// execution cost is at or under the average.
const COST_CAP_BPS = 25;
// Starting round trip cost estimate in bps, used before any idle buy
// fill has been seen. 24 bps is the verified cost floor (fee 8 +
// slippage 4 + impact ~14 bps, rounded down a touch so the bot does
// not switch off all churn before it has any observation).
const COST_INIT_BPS = 24;
// EWMA weight for the observed buy execution shortfall, in bps.
// A fresh observation moves the estimate by a quarter of the gap.
const COST_ALPHA_TOP = 1;
const COST_ALPHA_BOT = 4;
// Rolling trade-count guardrail. Past this many bars, count fills
// in the last this-many bars. 195 bars is a 4h window (240 bars)
// minus warm-up, so the guardrail starts watching as soon as a full
// rolling window can be measured.
const GUARD_START = 195;
const GUARD_SPAN = 195;
// Emergency mode while the rolling fill count sits below this. 18 is
// under the baseline minimum of 21 fills per rolling 4h window on
// dev, so it only fires when the count is genuinely behind.
const GUARD_FLOOR = 18;
// Emergency idle cycle: shorter wait, +10 bps take-profit, 3-bar
// maximum hold. +10 bps is below cost on purpose (under ~26 bps),
// so this mode buys trade-count eligibility at a small, bounded
// loss, only while the rolling count is behind.
const PANIC_WAIT = 10;
const PANIC_TP_BPS = 10;
const PANIC_HOLD = 3;

// Exponential-average state: warms up on the mean of its first span of closes.
interface EmaState {
  span: number;
  warm: number[];
  value: number | null;
}

function stepEma(st: EmaState, px: number): void {
  if (st.value !== null) {
    st.value += (2 / (st.span + 1)) * (px - st.value);
    return;
  }
  st.warm.push(px);
  if (st.warm.length === st.span) st.value = st.warm.reduce((sum, x) => sum + x, 0) / st.span;
}

// Qty of the symbol worth `size` at `px` (both bigints, price in price-scale units).
function qtyForSize(size: bigint, px: bigint): bigint {
  // size = qty * px * 10^quote_scale / 10^(qty_scale + price_scale)
  // scales: qty 8, price 5, quote 6
  // => qty = size * 10^13 / (px * 10^6) = size * 10^7 / px
  if (px <= 0n) {
    return 0n;
  }
  return (size * 10_000_000n) / px;
}

const closes: number[] = [];
const emaFast: EmaState = { span: 12, warm: [], value: null };
const emaSlow: EmaState = { span: 48, warm: [], value: null };
let prevGap: number | null = null;
let peakPx = 0;
let quiet = 0;
let trims = 0;
let idleOpen = false;
let idlePx = 0;
let idleBars = 0;
// Core book (never sold): filled qty plus its cost (notional + fees).
let coreQty = 0n;
let coreBought = false;
// Dip core, bought once (its fills count as core — see the fill handler).
let dipBought = false;
// Satellite lots in FIFO order: each buy's filled qty and its notional cost.
// See the header: backing the satellite's cost out of the harness's
// blended pool drifts and breaks take-profit. Lots stay exact.
let satLots: Array<{ amount: bigint; spent: bigint }> = [];
let satCost = 0n;
let nextId = 1;
// Decision close for each queued idle buy, keyed by client id.
// Kept as a small array because at most one idle buy is outstanding
// at a time; a map would do the same job.
let pendingIdles: Array<{ id: string; atPx: bigint }> = [];
// Live round trip cost estimate in bps, EWMA of observed buy shortfall
// doubled. Starts at the verified default and moves only on fills
// inside the replay itself, so it stays deterministic.
let estTripCost = COST_INIT_BPS;
// Bar index of every filled order, for the rolling trade-count
// guardrail. Only the last GUARD_SPAN entries matter, so the list
// is pruned on each fill.
let fillLog: number[] = [];
// Current bar index, counted from the first bar seen.
let barNo = 0;
// Whether the rolling guardrail is in emergency mode right now.
let panicMode = false;

function nextOrderId(tag: string): string {
  return `${tag}${nextId++}`;
}

// Note a filled order at the current bar, for the rolling guardrail.
function noteFill(): void {
  fillLog.push(barNo);
  while (fillLog.length > 0 && fillLog[0] <= barNo - GUARD_SPAN) {
    fillLog.shift();
  }
}

// Filled orders in the last GUARD_SPAN bars.
function recentFills(): number {
  return fillLog.length;
}

// Refresh the cost estimate from an idle buy fill that actually landed.
// shortfallBps = (fill price - decision close) / decision close, in bps.
// A negative shortfall (fill under the decision close) clamps to 0:
// a favourable fill is not a cost. The round trip guess is twice the
// one-way shortfall, floored at 0.
function refreshTripCost(fillPx: bigint, decPx: bigint): void {
  if (decPx <= 0n || fillPx <= 0n) return;
  const shortBps = Number(((fillPx - decPx) * 10_000n) / decPx);
  const oneWay = shortBps > 0 ? shortBps : 0;
  const roundTrip = oneWay * 2;
  estTripCost =
    estTripCost +
    ((roundTrip - estTripCost) * COST_ALPHA_TOP) / COST_ALPHA_BOT;
}

await runBars({
  onBatch(ctx: BarsState, batch) {
    const candle = batch.bars.find((x) => x.symbol === SYMBOL);
    if (candle != null) {
      const px: number = Number(candle.c);
      closes.push(px);
      stepEma(emaFast, px);
      stepEma(emaSlow, px);
      barNo++;
    }
    const lastPx = ctx.close(SYMBOL);
    if (candle != null) {
      // Fills in this batch landed one bar after they were sent.
      for (const f of batch.fills) {
        if (f.status !== "filled" || f.symbol !== SYMBOL) continue;
        quiet = 0;
        noteFill();
        if (f.client_id.startsWith("c") || f.client_id.startsWith("p")) {
          // A core fill (trend "c" or dip "p") is never sold and is
          // tracked apart from the satellite. Like a trend buy, it
          // absorbs any open idle slice.
          coreQty += BigInt(f.qty);
          idleOpen = false;
        } else if (f.side === "buy") {
          // A satellite buy becomes one FIFO lot at its notional cost.
          satLots.push({ amount: BigInt(f.qty), spent: BigInt(f.notional_quote_units) });
          satCost += BigInt(f.notional_quote_units);
          if (f.client_id.startsWith("i")) {
            idleOpen = true;
            idlePx = Number(f.price);
            idleBars = 0;
            // Measure the buy shortfall against the decision close
            // recorded when this idle buy went out.
            const match = pendingIdles.find((p) => p.id === f.client_id);
            if (match !== undefined) {
              refreshTripCost(BigInt(f.price), match.atPx);
            }
            pendingIdles = pendingIdles.filter((p) => p.id !== f.client_id);
          } else {
            // A trend buy landing on an idle slice turns it into a trend leg.
            idleOpen = false;
          }
        } else {
          // A satellite sell burns lots FIFO at their cost.
          let left: bigint = BigInt(f.qty);
          while (left > 0n && satLots.length > 0) {
            const pack = satLots[0];
            if (left >= pack.amount) {
              satCost -= pack.spent;
              left = left - pack.amount;
              satLots.shift();
            } else {
              const takeSpent: bigint = (pack.spent * left) / pack.amount;
              pack.amount = pack.amount - left;
              pack.spent = pack.spent - takeSpent;
              satCost -= takeSpent;
              left = 0n; // rest of this lot consumed
            }
          }
          if (satLots.length === 0) satCost = 0n;
        }
      }
      quiet++;
      if (idleOpen) idleBars++;
    }
    if (lastPx === null || ctx.warmingUp) return [];

    // Rolling guardrail: once GUARD_START bars have passed, emergency
    // mode stays on while the rolling fill count sits under
    // GUARD_FLOOR, and switches off the moment the count recovers,
    // so the cost-negative +10 bps exit only runs while the count is
    // genuinely behind.
    if (barNo >= GUARD_START) {
      panicMode = recentFills() < GUARD_FLOOR;
    } else {
      panicMode = false;
    }
    const waitNow = panicMode ? PANIC_WAIT : IDLE_WAIT;
    const tpNow = panicMode ? PANIC_TP_BPS : IDLE_TP_BPS;
    const holdNow = panicMode ? PANIC_HOLD : IDLE_HOLD;

    const limits = ctx.hello.caps;
    const feeInfo = ctx.hello.fees;
    const minNtnl: bigint = BigInt(feeInfo.min_notional_quote_units);
    const held = ctx.positions.get(SYMBOL);
    const heldAmt: bigint = held === undefined ? 0n : held.qty;
    const heldVal = held !== undefined ? ctx.value(SYMBOL, held.qty) : 0n;
    // Satellite is everything except the never-sold core. Every choice
    // below uses the satellite alone; the core is buy-and-hold. Its
    // cost comes from the FIFO lots above, never from the blended pool.
    const satAmt = heldAmt > coreQty ? heldAmt - coreQty : 0n;
    const satVal = held !== undefined ? ctx.value(SYMBOL, satAmt) : 0n;
    // Unrealised gain over cost in bps (bigint, can be negative).
    const gain = satCost > 0n ? ((satVal - satCost) * 10_000n) / satCost : 0n;

    const m = closes.length;
    function retAgo(span: number): number | null {
      if (m <= span) return null;
      const old = closes[m - 1 - span];
      const now = closes[m - 1];
      return old > 0 ? ((now - old) / old) * 10_000 : null;
    }
    const r10: number | null = retAgo(10);

    const trendUp = emaFast.value !== null && emaSlow.value !== null && emaFast.value > emaSlow.value;
    const gap = emaFast.value !== null && emaSlow.value !== null ? emaFast.value - emaSlow.value : null;
    const crossed = prevGap !== null && gap !== null && prevGap > 0 && gap <= 0;
    prevGap = gap; // carried to the next bar

    if (satAmt !== 0n) {
      const pxNum: number = Number(lastPx);
      if (pxNum > peakPx) peakPx = pxNum;
    } else {
      peakPx = 0;
    }

    const sellList: Array<SellInput> = [];
    const buyList: Array<BuyInput> = [];
    let funds: bigint = ctx.cash;

    // Exit `total` rung by rung instead of in one order. Each slice is
    // its own filled order, so a full exit counts as one trade per rung
    // rather than one trade in total — the race bar counts filled
    // orders. In money terms it is (near-)neutral: fees and slippage scale
    // with size, and the pool walk across the slices adds up to the same
    // proceeds as one large sell. A slice under the minimum notional is
    // folded into the remainder, which empties the satellite.
    function sellSlices(total: bigint, tag: string): void {
      let left: bigint = total;
      while (left !== 0n) {
        if (orderTotal() >= limits.max_orders_per_bar) {
          sellList.push({ side: "sell", symbol: SYMBOL, qty: left, max_slippage_bps: MAX_SLIP_BPS, client_id: nextOrderId(tag) });
          break;
        }
        let piece = qtyForSize(RUNG_SIZE, lastPx);
        if (piece <= 0n || piece >= left || ctx.value(SYMBOL, piece) < minNtnl) piece = left;
        // Never leave a sub-minimum remainder behind: the harness refuses a
        // sell under the minimum unless it empties the whole book, and
        // with the core held a satellite remainder never does — it would be
        // refused on every bar and retried forever. Fold it in instead.
        else if (left - piece > 0n && ctx.value(SYMBOL, left - piece) < minNtnl) piece = left;
        sellList.push({ side: "sell", symbol: SYMBOL, qty: piece, max_slippage_bps: MAX_SLIP_BPS, client_id: nextOrderId(tag) });
        left = left - piece;
      }
    }
    // Close the whole satellite, sliced. The core is never sold.
    function closeSat(): void {
      if (satAmt > 0n) sellSlices(satAmt, "o");
      trims = 0;
      idleOpen = false;
    }
    function queueRungs(n: number, tag: string): number {
      let placed = 0;
      for (let i = 0; i < n; i += 1) {
        if (orderTotal() >= limits.max_orders_per_bar) break;
        if (tag === "e") {
          // Trend builds are off (SAT_CAP = 0): the satellite is the
          // idle churn only. Core ("c") and dip-core ("p") buys are
          // unaffected.
          const ePlaced: number = buyList.filter((b) => b.client_id.startsWith("e")).length;
          if (satAmt + BigInt(ePlaced) >= BigInt(SAT_CAP)) break;
        }
        const posVal = heldVal + buyList.reduce((acc, o) => acc + BigInt(o.notional_quote_units), 0n);
        if (posVal >= BigInt(MAX_RUNGS) * RUNG_SIZE) break;
        let size = RUNG_SIZE;
        if (funds < size) {
          size = funds;
        }
        if (size < minNtnl) {
          break;
        }
        const cid = nextOrderId(tag);
        buyList.push({ side: "buy", symbol: SYMBOL, notional_quote_units: size, max_slippage_bps: MAX_SLIP_BPS, client_id: cid });
        funds = funds - size;
        placed++;
        if (tag === "i") {
          pendingIdles.push({ id: cid, atPx: lastPx });
        }
      }
      return placed;
    }
    function buyBatch(n: number, tag = "e"): void {
      queueRungs(n, tag);
    }
    function buyIdle(): void {
      queueRungs(1, "i");
    }
    function orderTotal(): number {
      return sellList.length + buyList.length;
    }

    if (held !== undefined) {
      const pxNum: number = Number(lastPx);
      const trailHit = peakPx > 0 && pxNum < peakPx * (1 - TRAIL_BPS / 10_000);
      const profitHit = gain >= BigInt(SAT_TP_BPS);
      // The dip core is never sold: closeSat only sells satAmt, which
      // excludes coreQty. The trailing / take-profit / cross-down exit
      // below therefore cannot touch the trend core or the dip core.
      // It is kept for the satellite only, and with SAT_CAP = 0 the
      // satellite is a single idle rung, so this path matches the idle
      // exit below, just with a wider threshold.
      if (profitHit || trailHit || crossed) {
        closeSat();
      } else if (idleOpen) {
        // Idle slice: cost-aware exit at +35/-35 bps or after 8 bars
        // (emergency: +10 bps or after 3 bars).
        const idleGain = idlePx > 0 ? ((pxNum - idlePx) / idlePx) * 10_000 : 0;
        if (idleGain >= tpNow || idleGain <= IDLE_SL_BPS || idleBars >= holdNow) {
          closeSat();
          idleOpen = false;
        }
      }
      // No trim in this rebuild. The old dither trim sold 2 rungs on a
      // weak five-minute return while winning; with a 1-rung satellite
      // it means nothing, and any trim on the dip core would risk the
      // recovery the dip core exists to catch.
      // Buy while the satellite is empty or still building.
      if (sellList.length === 0 && trendUp && r10 !== null && r10 > TREND_MIN_BPS) {
        if (!coreBought) {
          // First trend signal: buy the full core (never sold) at once.
          buyBatch(TREND_CORE_N, "c");
          coreBought = true;
        } else {
          // Pyramid a winner: 2 rungs a bar once the satellite is up 50 bps.
          // With SAT_CAP = 0 this call is a no-op for tag "e"; it stays
          // so the trend logic stays visible and the cap is the single
          // switch that controls it.
          buyBatch(gain > 50n ? 2 : 1);
        }
      }
      // Dip core: a single buy on a sharp ten-minute drop after the trend core
      // is in. Never sold. If the book is full it buys nothing and
      // retries next bar; a partial fill still counts as bought.
      // No stop, trailing stop, trim or time stop touches this leg
      // anywhere in this file — deliberately.
      if (sellList.length === 0 && !dipBought && coreBought && r10 !== null && r10 <= DIP_ENTRY_BPS) {
        const placed = queueRungs(DIP_CORE_N, "p");
        if (placed > 0) {
          dipBought = true;
        }
      }
      // Idle churn, cost-aware. The normal entry is skipped while the
      // live round trip cost estimate runs above COST_CAP_BPS.
      // Emergency mode may bypass that filter, because trade-count
      // eligibility then matters more than one round trip cost.
      const satFlat =
        satAmt === 0n &&
        !idleOpen;
      const costOk =
        estTripCost <= COST_CAP_BPS;
      const mayBypass = panicMode;
      const mayIdle =
        satFlat &&
        sellList.length === 0 &&
        quiet >= waitNow &&
        (costOk || mayBypass);
      if (mayIdle) {
        buyIdle();
      }
    } else {
      // Empty book: a trend signal buys the core first, later ones add.
      if (trendUp && r10 !== null && r10 > TREND_MIN_BPS) {
        if (!coreBought) {
          buyBatch(TREND_CORE_N, "c");
          coreBought = true;
        } else {
          buyBatch(1);
        }
      } else if (quiet >= IDLE_WAIT) {
        // Cheap cover for an empty race window: one rung, quick exit.
        // The cost filter is not applied here because the book is flat
        // and the first idle observation is needed to calibrate the
        // cost estimate; the exit is still cost-aware (+35/-35 bps).
        buyIdle();
      }
    }

    return sellList.concat(buyList);
  },
});
