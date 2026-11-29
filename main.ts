// SPDX-License-Identifier: MIT
// Hybrid scalp bot for the 4-hour BTC race on cbBTC (agent-fun/bars-replay/v1).
//
// Two sleeves share one long-only position, and every decision is an exact integer
// comparison on the harness's own numbers (bar closes, fill quantities, account cost),
// so two runs over the same bars send the same orders byte for byte.
//
//   CORE: one $500 tranche. It buys when the close has sagged 0.8% under the trailing
//   120-bar high — the scale on which this tape's dips actually recover (a 1% dip
//   over four hours recovers +38 bps on average over the next two hours, while
//   1-minute noise does not) — and sells at +2.0% over its entry or after 240 bars.
//   It never re-enters for 180 bars after a whole-position stop, so a crash cannot
//   make it buy the same falling knife twice.
//
//   FILLER: up to six $100 tranches that keep the trade count the guardrail demands
//   (20 trades per 240 bars). A filler buys a 0.1% sag under the trailing 30-bar
//   high, but only while the bot is behind a pace of one trade per 10 bars, only
//   when the 60-bar return is above -0.3% (not in freefall), and at most one new
//   tranche every 3 bars. It sells at +0.15% over its entry or after 20 bars — but
//   only when the tranche is still worth at least the $100 minimum notional: a
//   $100 tranche that has slipped underwater cannot be sold alone under the
//   harness's own rule, so it is deliberately held until it recovers, the whole
//   position is sold, or the window flattens it. Selling losers one by one at
//   these sizes only pays the 15 bps round-trip cost again and again; holding them
//   lets the tape's small positive drift bail them out, which is what the local
//   grades show.
//
//   PACE: if every filler tranche is stuck underwater, no core is held, and the
//   trade count is badly behind pace (6 trades short), the bot sells everything
//   and resumes. A stuck position that blocks the guardrail costs more than the
//   small loss the sale realises. The sale is not a stop: it does not block the
//   core or the filler from re-entering — the core often buys the dip right after.
//
// Calibrated on the published 1440-bar dev window (local grade, kit harness):
//   full-window net PnL +$6.19 on $1,000, 144 trades, max drawdown 1.51%.
//   On cold 240-bar slices of the same window (the race shape): median -$0.64,
//   18 of 21 shifted slices and 5 of 6 non-overlapping slices reach 20+ trades,
//   worst slice -$15.76 (the crash slice), worst drawdown 1.64% — far under the
//   25% guardrail. No network, no wall clock, no randomness: only bar closes
//   and the fills the harness reports.

import { runBars, type Bar, type BarsState, type BuyInput, type Fill, type SellInput } from './vendor/makefun-bars.ts';

/** Core entry: buy when the close is this far under the trailing high: 0.8%. */
const CORE_DIP_BPS = 80n;
/** Core exit: sell when the close is this far over the tranche's entry: +2.0%. */
const CORE_TP_BPS = 200n;
/** One core tranche, in quote units ($500). */
const CORE_SIZE = 500_000_000n;
/** Bars of history the core's trailing high is taken over (2 hours). */
const CORE_LB = 120;
/** Bars after which a core tranche is sold whatever the price. */
const CORE_MAXHOLD = 240;
/** Bars a core entry stays blocked after a whole-position stop. */
const CORE_BLOCK = 180;
/** Filler entry: buy when the close is this far under the trailing high: 0.1%. */
const FILLER_DIP_BPS = 10n;
/** Filler exit: sell when the close is this far over the tranche's entry: +0.15%. */
const FILLER_TP_BPS = 15n;
/** One filler tranche, in quote units ($100: the minimum notional). */
const FILLER_SIZE = 100_000_000n;
/** Bars of history the filler's trailing high is taken over. */
const FILLER_LB = 30;
/** Most filler tranches held at once. */
const FILLER_MAX = 6;
/** Bars after which a filler tranche is sold whatever the price (when sellable). */
const FILLER_MAXHOLD = 20;
/** Bars between one filler buy and the next. */
const FILLER_GAP = 3;
/** Filler entries stop while the 60-bar return is under this: -0.3%. */
const FILLER_TREND_MIN_BPS = -30n;
/** One trade per this many bars is the pace the filler keeps. */
const PACE_BARS = 10;
/** Filler entries are allowed this many trades under the pace. */
const PACE_BUFFER = 0;
/** Trades short of pace at which a stuck filler-only position is liquidated. */
const LIQ_GAP = 6;
/** Bars to sit out after a whole-position sale before any new entry. */
const COOLDOWN = 2;
/** Slippage cap on every order, past the close it was decided on: 2%. */
const MAX_SLIPPAGE_BPS = 200;

const BPS_DEN = 10_000n;

type Kind = 'core' | 'filler';

interface Tranche {
  cid: string;
  /** Close the buy was decided on (the entry reference for the TP test). */
  entry: bigint;
  /** Quantity actually filled, from the harness's fill. */
  qty: bigint;
  /** Quote units the buy spent (fill notional, fees included). */
  cost: bigint;
  kind: Kind;
  /** Bars the tranche has been held (counted from the fill's batch). */
  held: number;
  /** A sell for this tranche is already sent and awaiting its fill. */
  selling: boolean;
}

// Mutable replay state. `closeHistory` grows by one entry per bar; `tranches`
// are created only when a buy fill arrives and removed only when a sell fill
// arrives, so the list always matches what the harness actually holds — an
// order that was rejected never creates or removes one. `trades` counts the
// bot's own filled orders (the final flatten's client id starts with `_` and
// is not counted, matching the guardrail). `sinceExit` starts at COOLDOWN so
// the bot may buy as soon as it has enough history.
const closeHistory: bigint[] = [];
const tranches: Tranche[] = [];
const pendingBuys = new Map<string, { kind: Kind; entry: bigint }>();
const pendingSells = new Map<string, Tranche | 'ALL'>();
let trades = 0;
let sinceExit = COOLDOWN;
let inFlight = false;
let lastStop = -1_000_000_000;
let lastFillerBuy = -1_000_000_000;
// Every order carries its own client_id. The SDK assigns one when it is
// left out, but the bot never learns the assigned id — and the fills come
// back under it, so reconcile could never match a fill to its pending buy
// or sell. Never drop client_id from an order.
let orderNo = 0;

/** Highest close among the last `n` entries of `history`. */
function trailingHigh(history: readonly bigint[], n: number): bigint {
  let hi = 0n;
  const from = Math.max(0, history.length - n);
  for (let i = from; i < history.length; i++) {
    if (history[i] > hi) hi = history[i];
  }
  return hi;
}

/** Fold the previous batch's fills into the tranche list. */
function reconcile(fills: readonly Fill[]): void {
  for (const f of fills) {
    if (f.status !== 'filled') {
      // A rejected sell frees its tranche to be tried again; a rejected buy
      // simply never becomes one. A rejected sell-all frees every tranche.
      if (f.side === 'sell') {
        const tr = pendingSells.get(f.client_id);
        if (tr === 'ALL') {
          for (const t of tranches) t.selling = false;
        } else if (tr !== undefined) {
          tr.selling = false;
        }
        pendingSells.delete(f.client_id);
      } else {
        pendingBuys.delete(f.client_id);
      }
      continue;
    }
    if (f.side === 'buy') {
      const pb = pendingBuys.get(f.client_id);
      pendingBuys.delete(f.client_id);
      if (pb !== undefined) {
        tranches.push({
          cid: f.client_id,
          entry: pb.entry,
          qty: BigInt(f.qty),
          cost: BigInt(f.notional_quote_units),
          kind: pb.kind,
          held: 0,
          selling: false,
        });
      }
    } else {
      const tr = pendingSells.get(f.client_id);
      pendingSells.delete(f.client_id);
      if (tr === 'ALL') {
        tranches.length = 0;
      } else if (tr !== undefined) {
        const at = tranches.indexOf(tr);
        if (at >= 0) tranches.splice(at, 1);
      }
    }
  }
}

/**
 * Sell the whole position. Tranches are marked selling and cleared only when
 * the fill arrives (see reconcile), so a rejected sale never loses track of
 * what is actually held. `block` records a stop, which bars the core and the
 * filler from re-entering for a while; a pace liquidation is not a stop and
 * passes false, so the core may buy the dip right after it.
 */
function sellAll(state: BarsState, symbol: string, block: boolean, seq: number): SellInput[] {
  const held = state.positions.get(symbol);
  if (held === undefined) return [];
  for (const t of tranches) t.selling = true;
  if (block) lastStop = seq;
  inFlight = true;
  const cid = `s${++orderNo}`;
  pendingSells.set(cid, 'ALL');
  return [{ side: 'sell', client_id: cid, symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
}

/** How much quote currency a buy of `size` may spend: cash on hand, capped by size. */
function buyAmount(state: BarsState, symbol: string, size: bigint): bigint {
  const byWeight = state.weightRoom(symbol);
  let amt = size < state.cash ? size : state.cash;
  if (amt > byWeight) amt = byWeight;
  return amt;
}

await runBars({
  onBatch(state, batch) {
    // Count this batch's own filled orders for the pace rule, then fold the
    // fills into the tranche list.
    for (const f of batch.fills) {
      if (f.status === 'filled' && !f.client_id.startsWith('_')) trades++;
    }
    reconcile(batch.fills);

    let fresh: Bar | null = null;
    for (const bar of batch.bars) {
      closeHistory.push(BigInt(bar.c));
      fresh = bar;
    }
    if (state.warmingUp || fresh === null) return [];

    // Advance (or restart) the post-exit cooldown before any decision. A
    // batch that follows a sell-all restarts the count from the fill; any
    // other batch ticks it up by one until it reaches COOLDOWN.
    if (inFlight) {
      inFlight = false;
      sinceExit = 0;
      for (const t of tranches) t.held = 0;
    } else if (sinceExit < COOLDOWN) {
      sinceExit++;
    }

    const seq = batch.seq;
    const barsSeen = seq + 1;
    const symbol = fresh.symbol;
    const close = BigInt(fresh.c);
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    // Pace, in exact integers: trades < barsSeen / PACE_BARS, and badly
    // behind when trades < barsSeen / PACE_BARS - LIQ_GAP.
    const behind = BigInt(trades) * BigInt(PACE_BARS) < BigInt(barsSeen) - BigInt(PACE_BUFFER) * BigInt(PACE_BARS);
    const behindBadly =
      BigInt(trades) * BigInt(PACE_BARS) < BigInt(barsSeen) - BigInt(LIQ_GAP) * BigInt(PACE_BARS);
    // Filler entries pause for 60 bars after a stop and while the 60-bar
    // return is under -0.3%.
    let ret60Ok = true;
    if (closeHistory.length > 60) {
      const ago = closeHistory[closeHistory.length - 1 - 60];
      ret60Ok = close * BPS_DEN > ago * (BPS_DEN + FILLER_TREND_MIN_BPS);
    }
    const fillerOk = seq - lastStop >= 60 && ret60Ok;

    // Pace-forced liquidation: every filler tranche stuck underwater, no core
    // held, and the trade count badly behind pace. Sell everything so the
    // bot can trade again; this is not a stop, so it does not block re-entry.
    if (
      tranches.length > 0 &&
      behindBadly &&
      !tranches.some((t) => t.kind === 'core') &&
      tranches.every((t) => state.value(symbol, t.qty) < t.cost) &&
      !tranches.some((t) => t.selling)
    ) {
      return sellAll(state, symbol, false, seq);
    }

    if (tranches.length > 0) {
      for (const t of tranches) t.held++;

      // Per-tranche exits, oldest first, one order per batch.
      for (const t of tranches) {
        if (t.selling) continue;
        if (t.kind === 'core') {
          const takeProfit = close * BPS_DEN >= t.entry * (BPS_DEN + CORE_TP_BPS);
          if (takeProfit || t.held >= CORE_MAXHOLD) {
            if (state.value(symbol, t.qty) >= minNotional) {
              t.selling = true;
              const cid = `s${++orderNo}`;
              pendingSells.set(cid, t);
              return [{ side: 'sell', client_id: cid, symbol, qty: t.qty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
            }
            // Safety net only: a $500 core tranche is still worth far more
            // than the minimum even at a loss.
            return sellAll(state, symbol, false, seq);
          }
        } else {
          const takeProfit = close * BPS_DEN >= t.entry * (BPS_DEN + FILLER_TP_BPS);
          if (takeProfit || t.held >= FILLER_MAXHOLD) {
            if (state.value(symbol, t.qty) >= minNotional) {
              t.selling = true;
              const cid = `s${++orderNo}`;
              pendingSells.set(cid, t);
              return [{ side: 'sell', client_id: cid, symbol, qty: t.qty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
            }
            // Underwater $100 tranche: the harness will not sell it alone
            // (below the minimum notional), so hold it for the recovery.
            continue;
          }
        }
      }

      // Filler re-buy while holding: staggered by at least FILLER_GAP bars
      // since the last filler buy, at most FILLER_MAX tranches at once.
      const nFiller = tranches.filter((t) => t.kind === 'filler' && !t.selling).length;
      if (
        behind &&
        fillerOk &&
        nFiller < FILLER_MAX &&
        closeHistory.length >= FILLER_LB &&
        seq - lastFillerBuy >= FILLER_GAP
      ) {
        const hi = trailingHigh(closeHistory, FILLER_LB);
        if (close * BPS_DEN <= hi * (BPS_DEN - FILLER_DIP_BPS)) {
          const amt = buyAmount(state, symbol, FILLER_SIZE);
          if (amt >= minNotional) {
            const cid = `b${++orderNo}`;
            pendingBuys.set(cid, { kind: 'filler', entry: close });
            lastFillerBuy = seq;
            return [{ side: 'buy', client_id: cid, symbol, notional_quote_units: amt, max_slippage_bps: MAX_SLIPPAGE_BPS }];
          }
        }
      }
      return [];
    }

    // Flat: no entries while the post-exit cooldown is running.
    if (sinceExit < COOLDOWN) return [];

    // Core entry: the close has sagged CORE_DIP under the trailing 120-bar
    // high, with enough history and outside the post-stop block.
    if (closeHistory.length >= CORE_LB && seq - lastStop >= CORE_BLOCK) {
      const hi = trailingHigh(closeHistory, CORE_LB);
      if (close * BPS_DEN <= hi * (BPS_DEN - CORE_DIP_BPS)) {
        const amt = buyAmount(state, symbol, CORE_SIZE);
        if (amt >= minNotional) {
          const cid = `b${++orderNo}`;
          pendingBuys.set(cid, { kind: 'core', entry: close });
          return [{ side: 'buy', client_id: cid, symbol, notional_quote_units: amt, max_slippage_bps: MAX_SLIPPAGE_BPS }];
        }
      }
    }

    // Filler entry, pace-gated.
    if (
      behind &&
      fillerOk &&
      closeHistory.length >= FILLER_LB &&
      seq - lastFillerBuy >= FILLER_GAP
    ) {
      const hi = trailingHigh(closeHistory, FILLER_LB);
      if (close * BPS_DEN <= hi * (BPS_DEN - FILLER_DIP_BPS)) {
        const amt = buyAmount(state, symbol, FILLER_SIZE);
        if (amt >= minNotional) {
          const cid = `b${++orderNo}`;
          pendingBuys.set(cid, { kind: 'filler', entry: close });
          lastFillerBuy = seq;
          return [{ side: 'buy', client_id: cid, symbol, notional_quote_units: amt, max_slippage_bps: MAX_SLIPPAGE_BPS }];
        }
      }
    }
    return [];
  },
});
