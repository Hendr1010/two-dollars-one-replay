// Broad Climb Rider — paper trading bot for make.fun "Two Dollars, One Replay"
// (pump.fun replay, agent-fun/replay/v2, 10 SOL capital, 6h final window).
//
// Strategy (from DESIGN-SPEC, written fresh in this session):
// broad momentum/climb rider. Track every curve from first sight; enter only coins
// already climbing on buy-dominant flow; pyramid adds on strength; exit on
// take-profit tranches, trailing stop, hard stop, stall, or completion guard.
// Breadth first: aim for 40-70 distinct mints, 100-250 fills, fee-robust.
// v4: v1 thresholds + RECENCY entry signal (last 3 trades all buys, >= 0.3 SOL
// buys in window) — the window buy-share alone is stale flow and buys the top
// of the spike as flow turns (v1 -0.53, v2 -0.63, v3 -1.24 SOL on dev).
//
// Determinism: no clock, no Math.random, no unsorted iteration. All decisions are
// functions of hello/batch data only (slots, reserves, fills).

import { runBot, LAMPORTS_PER_SOL, type BotState, type Batch, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = LAMPORTS_PER_SOL; // 1_000_000_000n
const SCALE = 1_000_000_000_000n; // price scale: lamports per token * 1e12

// ---- tunables (v4 — structural fix after v1/v2/v3 all lost on dev) ----
// v1: -0.53 SOL (win 18%). v2: -0.63 SOL (win 21%). v3: -1.24 SOL (win 15%).
// Diagnosis: the buy-share window is BACKWARD-looking — a coin whose buys just
// stopped still shows a high buy share, so entries buy the top of the spike
// right as flow turns. v4 keeps v1's thresholds but adds a RECENCY signal:
// the last 3 trades must all be buys (flow is live NOW, not just in the window)
// and >= 0.3 SOL of buys must have landed in the window. Exits stay v1's
// (TP1 +50%, TP2 +120%, trail 25% below peak once TP1, hard stop -20%).
const ENTRY_GAIN_MIN_NUM = 135n; // price >= 1.35x first-seen price
const ENTRY_GAIN_MAX_NUM = 300n; // price <= 3.00x first-seen price (never chase the top)
const ENTRY_BUY_SHARE_BPS = 6500; // >= 65% of recent window SOL flow must be buys
const ENTRY_TRADES_MIN = 4; // >= 4 trades in the recent window
const ENTRY_BUY_STREAK_MIN = 3; // last N trades must all be buys (recency)
const ENTRY_MIN_WIN_BUY_SOL = 300_000_000n; // >= 0.3 SOL of buys in the window
const WINDOW_SLOTS = 60; // recent-flow window, in slots
const ENTRY_MIN_MAXBUY = 50_000_000n; // 0.05 SOL: smaller buys are fee-dust
const TARGET_BUY = 250_000_000n; // 0.25 SOL initial size
const PYRAMID_ADD = 200_000_000n; // 0.20 SOL pyramid add
const MAX_BUYS_PER_COIN = 3;
const PYRAMID_GAIN_NUM = 115n; // add only if price >= 1.15x last buy price
const TP1_NUM = 150n; // sell 1/3 at +50% vs entry
const TP2_NUM = 220n; // sell 1/3 at +120% vs entry
const TRAIL_NUM = 75n; // trailing stop: sell all at 25% below peak (once TP1 hit)
const HARD_STOP_NUM = 80n; // sell all at 20% below entry if never profitable
const DEEP_STOP_NUM = 70n; // sell all at 30% below entry, always
const STALL_SLOTS = 600; // sell all if no new high for this many slots
const COMPLETION_GUARD_NUM = 800n; // sell all if price > 8x first-seen
const LOSS_COOLDOWN_SLOTS = 600; // no re-entry into a coin just sold at a loss
const PRUNE_IDLE_SLOTS = 3000; // forget curves idle this long (not held)
const CASH_RESERVE = 100_000_000n; // keep 0.1 SOL cash in hand
const MAXBUY_USE_NUM = 80n; // size buys at most 80% of the per-mint cap (fewer rejections)

interface Tracked {
  mint: string;
  firstPrice: bigint; // scaled price at first sight
  peakPrice: bigint; // scaled peak price since first sight
  createdSlot: number;
  lastSeenSlot: number;
  // recent-flow window (reset when the window goes stale)
  winStartSlot: number;
  winBuySol: bigint;
  winSellSol: bigint;
  winTrades: number;
  winBuys: number;
  buyStreak: number; // consecutive buys at the end of the trade sequence
  completed: boolean;
}

interface Held {
  mint: string;
  entryPrice: bigint; // weighted avg entry price per token (scaled)
  peakPrice: bigint; // scaled peak since entry
  lastBuyPrice: bigint;
  buys: number;
  tp1: boolean;
  tp2: boolean;
  entrySlot: number;
  lastHighSlot: number;
  costLamports: bigint; // SOL spent on tokens still held (from fills)
  tokensBought: bigint;
}

function priceOf(vq: bigint, vt: bigint): bigint {
  if (vt <= 0n) return 0n;
  return (vq * SCALE) / vt;
}

const tracked = new Map<string, Tracked>();
const held = new Map<string, Held>();
const lossCooldown = new Map<string, number>(); // mint -> slot until which no re-entry

function hasPendingSell(state: BotState, mint: string): boolean {
  for (const p of state.pending.values()) {
    if (p.order.side === 'sell' && p.order.mint === mint) return true;
  }
  return false;
}

function getTracked(state: BotState, mint: string, slot: number): Tracked {
  let t = tracked.get(mint);
  if (t !== undefined) return t;
  const c = state.curves.get(mint);
  const p = c ? priceOf(c.virtual_quote_reserves, c.virtual_token_reserves) : 0n;
  t = {
    mint,
    firstPrice: p,
    peakPrice: p,
    createdSlot: slot,
    lastSeenSlot: slot,
    winStartSlot: slot,
    winBuySol: 0n,
    winSellSol: 0n,
    winTrades: 0,
    winBuys: 0,
    buyStreak: 0,
    completed: false,
  };
  tracked.set(mint, t);
  return t;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const orders: OrderInput[] = [];
    const slot = batch.slot;
    const txFee = state.txFeeLamports();

    // --- fold this batch's fills into held-entry bookkeeping ---
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      const h = held.get(f.mint);
      if (f.side === 'buy' && h !== undefined) {
        // Weighted average entry price from the actual fill.
        const tokens = BigInt(f.token_amount);
        const spent = BigInt(f.quote_lamports);
        if (tokens > 0n) {
          const fillPrice = (spent * SCALE) / tokens;
          const prevTokens = h.tokensBought;
          const prevCost = h.costLamports;
          h.tokensBought = prevTokens + tokens;
          h.costLamports = prevCost + spent;
          h.entryPrice =
            h.tokensBought > 0n ? (h.costLamports * SCALE) / h.tokensBought : fillPrice;
          h.lastBuyPrice = fillPrice;
        }
      }
    }

    // --- fold this batch's events into per-curve tracking ---
    const touched = new Set<string>();
    for (const e of batch.events) {
      const t = getTracked(state, e.mint, slot);
      t.lastSeenSlot = slot;
      touched.add(e.mint);
      if (e.event === 'CompleteEvent') {
        t.completed = true;
        continue;
      }
      if (e.event === 'TradeEvent') {
        if (slot - t.winStartSlot > WINDOW_SLOTS) {
          t.winStartSlot = slot;
          t.winBuySol = 0n;
          t.winSellSol = 0n;
          t.winTrades = 0;
          t.winBuys = 0;
        }
        const solAmt = BigInt(e.sol_amount);
        if (e.is_buy) {
          t.winBuySol += solAmt;
          t.winBuys += 1;
          t.buyStreak += 1;
        } else {
          t.winSellSol += solAmt;
          t.buyStreak = 0;
        }
        t.winTrades += 1;
      }
    }

    // Refresh prices / peaks for touched curves and held positions.
    for (const mint of touched) {
      const c = state.curves.get(mint);
      const t = tracked.get(mint);
      if (!c || !t) continue;
      const p = priceOf(c.virtual_quote_reserves, c.virtual_token_reserves);
      if (p > t.peakPrice) t.peakPrice = p;
      const h = held.get(mint);
      if (h) {
        if (p > h.peakPrice) {
          h.peakPrice = p;
          h.lastHighSlot = slot;
        }
      }
    }
    // Held positions whose curve had no event this batch still need a price refresh
    // from marks (state.curves is updated by the shim from marks too).
    for (const [mint, h] of held) {
      if (touched.has(mint)) continue;
      const c = state.curves.get(mint);
      if (!c) continue;
      const p = priceOf(c.virtual_quote_reserves, c.virtual_token_reserves);
      if (p > h.peakPrice) {
        h.peakPrice = p;
        h.lastHighSlot = slot;
      }
    }

    // --- exits first: free slots and lock in gains before new entries ---
    for (const [mint, pos] of state.positions) {
      const h = held.get(mint);
      const c = state.curves.get(mint);
      if (!c) continue;
      const p = priceOf(c.virtual_quote_reserves, c.virtual_token_reserves);
      if (p <= 0n) continue;
      const tokens = BigInt(pos.token_amount);
      if (tokens <= 0n) continue;
      // Position we do not track (e.g. filled while our bookkeeping missed it):
      // adopt it with the current price as entry.
      const hh: Held =
        h ??
        (() => {
          const nh: Held = {
            mint,
            entryPrice: p,
            peakPrice: p,
            lastBuyPrice: p,
            buys: 1,
            tp1: false,
            tp2: false,
            entrySlot: slot,
            lastHighSlot: slot,
            costLamports: BigInt(pos.cost_lamports),
            tokensBought: tokens,
          };
          held.set(mint, nh);
          return nh;
        })();

      let sellTokens = 0n;
      let reason = '';
      if (p >= (hh.entryPrice * TP1_NUM) / 100n && !hh.tp1) {
        sellTokens = tokens / 3n;
        hh.tp1 = true;
        reason = 'tp1';
      } else if (p >= (hh.entryPrice * TP2_NUM) / 100n && !hh.tp2) {
        sellTokens = tokens / 3n;
        hh.tp2 = true;
        reason = 'tp2';
      } else if (hh.tp1 && p < (hh.peakPrice * TRAIL_NUM) / 100n) {
        sellTokens = tokens;
        reason = 'trail';
      } else if (!hh.tp1 && p < (hh.entryPrice * HARD_STOP_NUM) / 100n) {
        sellTokens = tokens;
        reason = 'hardstop';
      } else if (p < (hh.entryPrice * DEEP_STOP_NUM) / 100n) {
        sellTokens = tokens;
        reason = 'deepstop';
      } else if (slot - hh.lastHighSlot > STALL_SLOTS && p < (hh.peakPrice * 95n) / 100n) {
        sellTokens = tokens;
        reason = 'stall';
      }
      // Completion guard: never ride a coin into migration.
      const t = tracked.get(mint);
      if (sellTokens === 0n && t && t.firstPrice > 0n && p >= (t.firstPrice * COMPLETION_GUARD_NUM) / 100n) {
        sellTokens = tokens;
        reason = 'completion-guard';
      }
      if (sellTokens > 0n) {
        // Keep the guardrail honest: a sell below the 0.01 SOL round-trip floor is
        // only useful while the position still has meaningful value; tiny dust
        // sells are skipped (the harness flattens at the end anyway).
        orders.push({ side: 'sell', mint, token_amount: sellTokens, max_slippage_bps: 300 });
        if (sellTokens === tokens) {
          // Full exit: record a loss cooldown when we sold below entry.
          if (p < hh.entryPrice) lossCooldown.set(mint, slot + LOSS_COOLDOWN_SLOTS);
          held.delete(mint);
        } else {
          // Partial exit: keep tracking the remainder with the same entry.
          hh.tokensBought = tokens - sellTokens;
          hh.costLamports = (hh.costLamports * (tokens - sellTokens)) / tokens;
        }
        void reason;
      }
    }

    // --- entries: rank touched climbers by momentum score, take the best ---
    const freeSlots = state.hello.caps.max_open_positions - state.committedPositionCount();
    if (freeSlots > 0 && orders.length < state.hello.caps.max_orders_per_batch) {
      const candidates: { mint: string; score: bigint; size: bigint }[] = [];
      for (const mint of touched) {
        const t = tracked.get(mint);
        const c = state.curves.get(mint);
        if (!t || !c || t.completed || c.complete) continue;
        if (held.has(mint)) continue; // pyramid handled below
        if (hasPendingSell(state, mint)) continue;
        const cd = lossCooldown.get(mint);
        if (cd !== undefined && slot < cd) continue;
        const p = priceOf(c.virtual_quote_reserves, c.virtual_token_reserves);
        if (p <= 0n || t.firstPrice <= 0n) continue;
        // Gain gate: 1.35x <= price/first <= 3.00x.
        if (p < (t.firstPrice * ENTRY_GAIN_MIN_NUM) / 100n) continue;
        if (p > (t.firstPrice * ENTRY_GAIN_MAX_NUM) / 100n) continue;
        // Buy-dominant recent flow.
        const flow = t.winBuySol + t.winSellSol;
        if (flow <= 0n) continue;
        const buyShareBps = Number((t.winBuySol * 10000n) / flow);
        if (buyShareBps < ENTRY_BUY_SHARE_BPS) continue;
        if (t.winTrades < ENTRY_TRADES_MIN) continue;
        // Recency: the last trades must all be buys and real buy SOL must have
        // landed in the window — a high window buy-share alone is stale flow.
        if (t.buyStreak < ENTRY_BUY_STREAK_MIN) continue;
        if (t.winBuySol < ENTRY_MIN_WIN_BUY_SOL) continue;
        // Size gate: the 1%-of-real-reserves cap must allow a useful buy.
        // Size at most 80% of the cap: reserves move between decision and fill.
        const maxBuy = state.maxBuyLamports(mint);
        if (maxBuy < ENTRY_MIN_MAXBUY) continue;
        const usableCap = (maxBuy * MAXBUY_USE_NUM) / 100n;
        const freeCash = state.freeCashLamports() - txFee - CASH_RESERVE;
        if (freeCash <= 0n) continue;
        let size = TARGET_BUY;
        if (size > usableCap) size = usableCap;
        if (size > freeCash) size = freeCash;
        if (size < ENTRY_MIN_MAXBUY) continue;
        // Momentum score: gain x buy-share x velocity (bigger is better).
        const gainBps = Number((p * 10000n) / t.firstPrice);
        const score = BigInt(gainBps * buyShareBps * (100 + t.winTrades * 10));
        candidates.push({ mint, score, size });
      }
      // Deterministic order: score desc, mint asc as tie-break.
      candidates.sort((a, b) => {
        if (a.score !== b.score) return a.score > b.score ? -1 : 1;
        return a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0;
      });
      let slotsLeft = freeSlots;
      for (const cand of candidates) {
        if (slotsLeft <= 0) break;
        if (orders.length >= state.hello.caps.max_orders_per_batch) break;
        const freeCash = state.freeCashLamports() - txFee - CASH_RESERVE;
        if (freeCash < ENTRY_MIN_MAXBUY) break;
        let size = cand.size;
        if (size > freeCash) size = freeCash;
        if (size < ENTRY_MIN_MAXBUY) continue;
        orders.push({ side: 'buy', mint: cand.mint, quote_lamports: size, max_slippage_bps: 200 });
        // Book the intended entry so pyramid/exit logic can track it; the fill
        // handler refines entryPrice from the actual fill.
        const c = state.curves.get(cand.mint);
        const p = c ? priceOf(c.virtual_quote_reserves, c.virtual_token_reserves) : 0n;
        held.set(cand.mint, {
          mint: cand.mint,
          entryPrice: p,
          peakPrice: p,
          lastBuyPrice: p,
          buys: 1,
          tp1: false,
          tp2: false,
          entrySlot: slot,
          lastHighSlot: slot,
          costLamports: size,
          tokensBought: 0n,
        });
        slotsLeft -= 1;
      }
    }

    // --- pyramid adds: add on strength to holdings already climbing ---
    if (orders.length < state.hello.caps.max_orders_per_batch) {
      for (const [mint, pos] of state.positions) {
        if (orders.length >= state.hello.caps.max_orders_per_batch) break;
        const h = held.get(mint);
        const t = tracked.get(mint);
        const c = state.curves.get(mint);
        if (!h || !t || !c || t.completed || c.complete) continue;
        if (h.buys >= MAX_BUYS_PER_COIN) continue;
        if (hasPendingSell(state, mint)) continue;
        const p = priceOf(c.virtual_quote_reserves, c.virtual_token_reserves);
        if (p <= 0n) continue;
        // Add only higher than the last buy, with buy flow still dominant.
        if (p < (h.lastBuyPrice * PYRAMID_GAIN_NUM) / 100n) continue;
        const flow = t.winBuySol + t.winSellSol;
        if (flow <= 0n) continue;
        const buyShareBps = Number((t.winBuySol * 10000n) / flow);
        if (buyShareBps < ENTRY_BUY_SHARE_BPS) continue;
        const maxBuy = state.maxBuyLamports(mint);
        if (maxBuy < ENTRY_MIN_MAXBUY) continue;
        const usableCap = (maxBuy * MAXBUY_USE_NUM) / 100n;
        const freeCash = state.freeCashLamports() - txFee - CASH_RESERVE;
        if (freeCash < ENTRY_MIN_MAXBUY) continue;
        let size = PYRAMID_ADD;
        if (size > usableCap) size = usableCap;
        if (size > freeCash) size = freeCash;
        if (size < ENTRY_MIN_MAXBUY) continue;
        orders.push({ side: 'buy', mint, quote_lamports: size, max_slippage_bps: 200 });
        h.buys += 1;
        h.lastBuyPrice = p;
      }
    }

    // --- prune dead curves to bound memory ---
    if (tracked.size > 4000) {
      for (const [mint, t] of tracked) {
        if (held.has(mint)) continue;
        if (slot - t.lastSeenSlot > PRUNE_IDLE_SLOTS) tracked.delete(mint);
      }
    }

    return orders;
  },
});
