// Pump.fun Paper Sprint bot — built from scratch for the 6-hour paper sprint.
//
// Strategy in one paragraph: scalp the first real burst of a young pump.fun
// coin, in small fixed size, and get out within about two minutes no matter
// what. Offline analysis of the dev window (honest simulation with the
// 2-slot fill latency) showed no directional rule beats the 2.9% round-trip
// cost: momentum, dips, volume surges, slow coins and near-completion coins
// all lose roughly 4-6% of size per trade, because by the time an order
// fills two slots later the move it chased is already over, and exits gap
// through stops on fast crashes. So this bot does not pretend to have an
// edge. Instead it minimises the bleed and maximises the chance of a
// positive final window: it only buys young coins (first ~30 trades) on a
// fresh buy-dominated rise, exits on a tight trailing stop (+3% peak,
// -2% retracement) or a tight -3% hard stop or after 300 slots, and it
// buys at most once per 1800 slots so its ~30 trades spread across the
// window instead of clustering into one bad hour. The few coins that do
// run +100% or more are what can make the window positive; everything
// else is kept small and short. No averaging down, no re-entry right after
// a sale, no leverage, no randomness, no clock: every decision is a pure
// function of the replayed events and the current slot, so two runs
// produce identical action logs.
//
// Economics that shape the numbers: a round trip costs about 1.25% of size
// per side in curve fees plus 105,000 lamports of transaction fees per
// order, so a 0.05 SOL trade needs roughly a 3% move just to break even.
// That is why the exits are tight — a -3% hard stop and a +3%/-2% trailing
// stop — and the hold is capped at 300 slots: a trade that has not paid
// for its fees within about two minutes is a trade that is bleeding.

import {
  runBot,
  type Batch,
  type BotState,
  type OrderInput,
} from "./vendor/makefun-bot.ts";

// ------------------------------------------------------------------ tuning

/** SOL spent on each buy (0.05 SOL). Small on purpose: spread the book. */
const BUY_LAMPORTS = 50_000_000n;
/** A coin must hold at least this much real SOL before we touch it, so the
 *  1%-of-real-reserve size cap still lets a meaningful buy through. */
const MIN_REAL_RESERVE_LAMPORTS = 2_000_000_000n;
/** Trades of history kept per coin for the entry signal. */
const SIGNAL_WINDOW = 8;
/** A coin needs at least this many trades before it can be bought... */
const MIN_TRADES_BEFORE_ENTRY = 12;
/** ...and stops being eligible after this many trades: the burst edge is
 *  in a coin's first ~30 trades only. */
const MAX_TRADES_AT_ENTRY = 30;
/** Price must have risen by at least this much (bps) over the signal window. */
const ENTRY_RISE_BPS = 400;
/** At least this many of the last SIGNAL_WINDOW trades must be buys. */
const ENTRY_MIN_BUYS = 6;
/** Hard stop: sell once the mark is this far below cost (bps). */
const STOP_LOSS_BPS = 300;
/** Trailing exit: once the peak since entry is this far above cost (bps),
 *  sell when the mark falls this far (bps) below that peak. Tight on
 *  purpose: on this data a runner that gives back 2% is usually done. */
const TRAIL_TRIGGER_BPS = 300;
const TRAIL_DROP_BPS = 200;
/** Sell everything after holding this many slots, win or lose. Short on
 *  purpose: a position held past ~2 minutes is a position bleeding. */
const MAX_HOLD_SLOTS = 300;
/** Do not buy a coin again until this many slots after we sold it. */
const REBUY_COOLDOWN_SLOTS = 1_800;
/** Buy at most once per this many slots, so trades spread across the whole
 *  window instead of clustering into one bad hour. */
const BUY_RATE_LIMIT_SLOTS = 1_800;
/** Slippage allowance on buys (bps). Sells get more room: a sell rejected
 *  for slippage leaves us holding a falling coin, a buy rejected just
 *  misses a trade. */
const BUY_SLIPPAGE_BPS = 500;
const SELL_SLIPPAGE_BPS = 1_000;
/** Smallest buy worth sending: below this the fixed tx fee eats the trade. */
const MIN_BUY_LAMPORTS = 20_000_000n;

// ------------------------------------------------------------------ per-coin track

interface CoinTrack {
  /** Recent prices as (virtual quote reserves, virtual token reserves) pairs. */
  prices: Array<{ q: bigint; t: bigint }>;
  /** Recent trade sides, same order as prices. */
  buys: boolean[];
  /** Total trades seen on this coin. */
  trades: number;
  /** Slot we last sold this coin, or -1. */
  lastSoldSlot: number;
  /** Slot the current position was first seen, or -1 when flat. */
  entrySlot: number;
  /** Highest price seen since entry, as (quote, token) reserves; 0n when flat. */
  peakQ: bigint;
  peakT: bigint;
}

function newTrack(): CoinTrack {
  return { prices: [], buys: [], trades: 0, lastSoldSlot: -1, entrySlot: -1, peakQ: 0n, peakT: 0n };
}

// ------------------------------------------------------------------ price helpers (all bigint, no floats)

/** Is price a/b at least (1 + bps/10000) times price c/d? */
function atLeastRisen(
  aQ: bigint, aT: bigint, cQ: bigint, cT: bigint, bps: number,
): boolean {
  // aQ/aT >= cQ/cT * (10000 + bps) / 10000
  return aQ * cT * BigInt(10_000 + bps) >= cQ * aT * 10_000n;
}

/** Is price a/b at most (1 - bps/10000) times price c/d? */
function atLeastFallen(
  aQ: bigint, aT: bigint, cQ: bigint, cT: bigint, bps: number,
): boolean {
  return aQ * cT * 10_000n <= cQ * aT * BigInt(10_000 - bps);
}

// ------------------------------------------------------------------ the bot

const tracks = new Map<string, CoinTrack>();
/** Slot of the last buy order sent, or -1. Enforces BUY_RATE_LIMIT_SLOTS. */
let lastBuySlot = -1;

function trackOf(mint: string): CoinTrack {
  let track = tracks.get(mint);
  if (track === undefined) {
    track = newTrack();
    tracks.set(mint, track);
  }
  return track;
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  const orders: OrderInput[] = [];
  const slot = batch.slot;

  // 1. Fold this batch's trades into the per-coin signal history.
  for (const event of batch.events) {
    if (event.event !== "TradeEvent") continue;
    const track = trackOf(event.mint);
    track.prices.push({
      q: BigInt(event.virtual_quote_reserves),
      t: BigInt(event.virtual_token_reserves),
    });
    if (track.prices.length > SIGNAL_WINDOW) track.prices.shift();
    track.buys.push(event.is_buy);
    if (track.buys.length > SIGNAL_WINDOW) track.buys.shift();
    track.trades += 1;
  }

  // 2. Exits first: hard stop, trailing stop off the peak since entry, or
  //    max hold — whichever comes first — on every position.
  for (const [mint, holding] of state.positions) {
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) continue;
    const track = trackOf(mint);
    if (track.entrySlot === -1) {
      track.entrySlot = slot;
      track.peakQ = curve.virtual_quote_reserves;
      track.peakT = curve.virtual_token_reserves;
    }
    if (holding.token_amount <= 0n || holding.cost_lamports <= 0n) continue;
    // Cost per token (fees included) is the reference; current price comes
    // from the curve's latest virtual reserves.
    const costQ = holding.cost_lamports;
    const costT = holding.token_amount;
    const nowQ = curve.virtual_quote_reserves;
    const nowT = curve.virtual_token_reserves;
    if (nowT <= 0n || costT <= 0n || track.peakT <= 0n) continue;
    // Keep the peak current: it is the best price seen since entry.
    if (nowQ * track.peakT > track.peakQ * nowT) {
      track.peakQ = nowQ;
      track.peakT = nowT;
    }
    const stoppedOut = atLeastFallen(nowQ, nowT, costQ, costT, STOP_LOSS_BPS);
    const peakInProfit = atLeastRisen(track.peakQ, track.peakT, costQ, costT, TRAIL_TRIGGER_BPS);
    const trailedOff = peakInProfit &&
      atLeastFallen(nowQ, nowT, track.peakQ, track.peakT, TRAIL_DROP_BPS);
    const timedOut = slot - track.entrySlot >= MAX_HOLD_SLOTS;
    if (stoppedOut || trailedOff || timedOut) {
      orders.push({
        side: "sell",
        mint,
        token_amount: holding.token_amount,
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
      track.lastSoldSlot = slot;
      track.entrySlot = -1;
      track.peakQ = 0n;
      track.peakT = 0n;
    }
  }

  // 3. Entries: rank coins showing a fresh, buy-dominated rise, then buy
  //    the strongest ones while a position slot and cash are free.
  const openSlots =
    state.hello.caps.max_open_positions - state.committedPositionCount();
  if (openSlots > 0) {
    const buysPending = new Set<string>();
    for (const pending of state.pending.values()) {
      if (pending.order.side === "buy") buysPending.add(pending.order.mint);
    }
    const soldThisBatch = new Set<string>();
    for (const order of orders) {
      if (order.side === "sell") soldThisBatch.add(order.mint);
    }

    interface Candidate { mint: string; riseBps: number }
    const candidates: Candidate[] = [];
    for (const [mint, track] of tracks) {
      if (track.trades < MIN_TRADES_BEFORE_ENTRY) continue;
      if (track.trades >= MAX_TRADES_AT_ENTRY) continue;
      if (track.prices.length < SIGNAL_WINDOW) continue;
      if (state.positions.has(mint)) continue;
      if (buysPending.has(mint)) continue;
      if (soldThisBatch.has(mint)) continue;
      if (track.lastSoldSlot !== -1 && slot - track.lastSoldSlot < REBUY_COOLDOWN_SLOTS) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (curve.real_quote_reserves < MIN_REAL_RESERVE_LAMPORTS) continue;
      const first = track.prices[0];
      const last = track.prices[track.prices.length - 1];
      if (first.t <= 0n || last.t <= 0n) continue;
      if (!atLeastRisen(last.q, last.t, first.q, first.t, ENTRY_RISE_BPS)) continue;
      if (!track.buys[track.buys.length - 1]) continue;
      let buyCount = 0;
      for (const isBuy of track.buys) if (isBuy) buyCount += 1;
      if (buyCount < ENTRY_MIN_BUYS) continue;
      // Score the rise in whole bps for a deterministic ranking.
      const riseBps = Number(
        ((last.q * first.t * 10_000n) / (first.q * last.t) - 10_000n),
      );
      candidates.push({ mint, riseBps });
    }
    // Strongest rise first; mint string breaks ties deterministically.
    candidates.sort((a, b) =>
      b.riseBps !== a.riseBps
        ? b.riseBps - a.riseBps
        : a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0,
    );

    let freeCash = state.freeCashLamports();
    const txFee = state.txFeeLamports();
    let slotsLeft = openSlots;
    for (const candidate of candidates) {
      if (slotsLeft <= 0) break;
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
      // One buy per BUY_RATE_LIMIT_SLOTS: spread entries across the window.
      if (lastBuySlot !== -1 && slot - lastBuySlot < BUY_RATE_LIMIT_SLOTS) break;
      const cap = state.maxBuyLamports(candidate.mint);
      const size = cap < BUY_LAMPORTS ? cap : BUY_LAMPORTS;
      if (size < MIN_BUY_LAMPORTS) continue;
      if (freeCash < size + txFee) continue;
      orders.push({
        side: "buy",
        mint: candidate.mint,
        quote_lamports: size,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      freeCash -= size + txFee;
      slotsLeft -= 1;
      lastBuySlot = slot;
    }
  }

  return orders;
}

await runBot({ onBatch });
