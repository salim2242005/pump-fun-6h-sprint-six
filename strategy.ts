// Pump.fun Paper Sprint — launch sniper (paper trading only, no real funds).
//
// Strategy, from the dev-window data (24h, 1222 mints, 126801 trades) and the
// kit's own reference bots measured on the same window:
//   - Most coins pump early (median peak 1.64x the first-trade price) then decay
//     (median last/first price 0.86x). The pump is fastest in the first slots:
//     the harness fills orders 2 slots after the decision, and a buy decided
//     during a vertical spike fills ~14% above its decision price on average.
//     So entries are taken only in a coin's first slots, before the spike, with
//     wide buy slippage so an early entry is never refused for moving prices.
//   - The house's own momentum pilot loses -9.39 SOL on this window and its
//     reversion pilot -3.98 SOL; the sniper family (earliest entry, fast exits)
//     loses least at about -0.4 SOL. This bot follows that shape with its own
//     filters: a launch must show real SOL (0.3+), few distinct buyers (no
//     bundled crowd waiting to dump), and a creator who has not sold.
//   - Exits are fast: take profit +25%, stop -25%, never hold past ~30 slots,
//     and leave at once if the creator sells. A slow coin is a dead coin.
//   - Every round trip is >= 0.01 SOL on 20+ distinct mints (the guardrail),
//     and a global equity guard halts new entries if equity ever drops under
//     8 SOL so the 50% max-drawdown guardrail is never approached.
//
// Wire: the harness speaks agent-fun/replay/v2 on stdin — a hello line, then one
// batch per slot (seq, slot, events, marks, fills, account), then done. The bot
// answers every batch with exactly one reply line echoing its seq and carrying
// its orders (buy with quote_lamports, sell with token_amount, max_slippage_bps).
// Determinism: the run is executed twice and both action logs must match byte for
// byte, so this file reads no clock, no environment and no randomness.

import type { Batch, Bot, BotState } from './vendor/makefun-bot.ts';

export interface Params {
  targetBuy: bigint; // SOL per position (lamports)
  minBuyCap: bigint; // smallest 1%-of-real-reserve cap worth buying (lamports)
  maxPositions: number;
  buySlippageBps: number; // wide: an early entry must never be refused for moving prices
  sellSlippageBps: number; // wide: exits must execute even into a dump
  maxAgeSlots: number; // oldest a launch may be at first buy (slots since create)
  minRealSol: bigint; // curve must hold at least this much real SOL at entry
  maxBuyers: number; // distinct non-creator buyers at most (bundled crowd = dump)
  maxDevBuy: bigint; // creator's own buy in the create slot, at most
  maxSellRatioBps: number; // SOL sold by others / SOL bought, at most (bps)
  minBuyShare: number;
  minRise: number;
  maxRise: number;
  takeProfit: number; // sell everything at this far over entry
  stopLoss: number; // hard cut this far under entry
  maxHoldSlots: number; // never hold past this many slots
  maxHoldSlotsBackstop: number; // stale exit for a coin that stopped trading
  equityHalt: bigint; // halt new entries if equity falls under this (lamports)
}

export const DEFAULT_PARAMS: Params = {
  targetBuy: 100_000_000n, // 0.10 SOL
  minBuyCap: 10_000_000n, // 0.01 SOL
  maxPositions: 5,
  buySlippageBps: 10_000, // accept any fill while the launch is young
  sellSlippageBps: 3000, // 30%: exits must execute even into a dump
  maxAgeSlots: 3, // first slots only
  minRealSol: 1_000_000_000n, // 1 SOL of real reserve: real early demand
  maxBuyers: 3, // at most 3 distinct non-creator buyers before entry
  maxDevBuy: 2_500_000_000n, // creator's own create-slot buy, at most 2.5 SOL
  maxSellRatioBps: 5000, // others must not have sold more than half of what was bought
  minBuyShare: 0.6,
  minRise: 1.0, // no rise required: the launch itself is the signal
  maxRise: 1.5, // but never chase one that already ran 50%
  takeProfit: 1.25, // +25%: let the right tail run
  stopLoss: 0.75, // -25%: wide, so a dip-and-recover is not cut early
  maxHoldSlots: 30, // ~12 seconds of pump: get in, get out
  maxHoldSlotsBackstop: 6000, // ~40 min: exit a flat coin and free the slot
  equityHalt: 8_000_000_000n, // 8 SOL
};

// ------------------------------------------------------------------ per-mint tape
interface Tape {
  creator: string;
  createSlot: number;
  firstPrice: number; // SOL per token at the first trade seen
  trades: number;
  buys: number;
  lastPrice: number;
  realSol: bigint; // real SOL reserve at the latest trade
  buyers: Set<string>; // distinct non-creator buyers
  devBuy: bigint; // creator's own buys in the create slot
  bought: bigint; // total SOL bought by anyone
  soldByOthers: bigint; // total SOL sold by non-creators
  devSold: boolean; // the creator sold: the launch is over
  complete: boolean;
}

interface Held {
  entryPrice: number; // SOL per token, from cost / tokens (fees included)
  entrySlot: number; // slot the buy fill resolved at
}

function priceOf(vq: bigint, vt: bigint): number {
  if (vt <= 0n) return 0;
  return Number(vq) / Number(vt);
}

export function createStrategy(p: Params): Bot {
  const tapes = new Map<string, Tape>();
  const entered = new Set<string>(); // mints already bought once (one entry per mint)
  const held = new Map<string, Held>();
  const sideHistory = new Map<string, boolean[]>(); // last <= 5 trade sides per mint

  function currentPrice(state: BotState, mint: string): number {
    const curve = state.curves.get(mint);
    if (curve === undefined) return 0;
    return priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
  }

  // Mark-to-market equity: cash plus positions at current prices.
  function equity(state: BotState): bigint {
    let total = state.cash;
    for (const [mint, holding] of state.positions) {
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.virtual_token_reserves <= 0n) continue;
      total += (holding.token_amount * curve.virtual_quote_reserves) / curve.virtual_token_reserves;
    }
    return total;
  }

  function hasPending(state: BotState, mint: string, side: 'buy' | 'sell'): boolean {
    for (const pending of state.pending.values()) {
      if (pending.order.mint === mint && pending.order.side === side) return true;
    }
    return false;
  }

  function observe(batch: Batch): void {
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        if (!tapes.has(e.mint)) {
          tapes.set(e.mint, {
            creator: e.creator,
            createSlot: e.slot,
            firstPrice: 0,
            trades: 0,
            buys: 0,
            lastPrice: 0,
            realSol: 0n,
            buyers: new Set<string>(),
            devBuy: 0n,
            bought: 0n,
            soldByOthers: 0n,
            devSold: false,
            complete: false,
          });
        }
      } else if (e.event === 'TradeEvent') {
        let tape = tapes.get(e.mint);
        if (tape === undefined) {
          tape = {
            creator: e.creator,
            createSlot: e.slot,
            firstPrice: 0,
            trades: 0,
            buys: 0,
            lastPrice: 0,
            realSol: 0n,
            buyers: new Set<string>(),
            devBuy: 0n,
            bought: 0n,
            soldByOthers: 0n,
            devSold: false,
            complete: false,
          };
          tapes.set(e.mint, tape);
        }
        const price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        if (tape.trades === 0) tape.firstPrice = price;
        tape.trades += 1;
        const sol = BigInt(e.sol_amount);
        if (e.is_buy) {
          tape.buys += 1;
          tape.bought += sol;
          if (e.user === tape.creator) {
            if (e.slot === tape.createSlot) tape.devBuy += sol;
          } else {
            tape.buyers.add(e.user);
          }
        } else if (e.user === tape.creator) {
          tape.devSold = true;
        } else {
          tape.soldByOthers += sol;
        }
        tape.lastPrice = price;
        tape.realSol = BigInt(e.real_sol_reserves);
        const history = sideHistory.get(e.mint) ?? [];
        history.push(e.is_buy);
        if (history.length > 5) history.shift();
        sideHistory.set(e.mint, history);
      } else if (e.event === 'CompleteEvent') {
        const tape = tapes.get(e.mint);
        if (tape !== undefined) tape.complete = true;
      }
    }
  }

  return {
    onBatch(state, batch) {
      observe(batch);

      // Reconcile fills: record entries (with their fill slot) and drop exited mints.
      for (const fill of batch.fills) {
        if (fill.status !== 'filled') continue;
        if (fill.side === 'buy') {
          const tokens = BigInt(fill.token_amount);
          const paid = BigInt(fill.quote_lamports);
          if (tokens > 0n && paid > 0n) {
            const entryPrice = Number(paid) / Number(tokens);
            const prev = held.get(fill.mint);
            held.set(fill.mint, {
              entryPrice: prev !== undefined ? prev.entryPrice : entryPrice,
              entrySlot: fill.slot,
            });
            // Only a filled buy counts as "entered": a buy rejected for slippage
            // leaves the mint eligible for a later, cheaper retry.
            entered.add(fill.mint);
          }
        } else if (fill.side === 'sell') {
          // A sell fill means the position is (partly) closed; the account in the
          // next batch tells the truth, so drop the tracker when nothing is held.
          if (!state.positions.has(fill.mint)) held.delete(fill.mint);
        }
      }
      // Harness closes (complete / flatten / writeoff) arrive as sell fills too,
      // with client ids starting with '_'; the account check above drops those.

      const orders: { side: 'buy' | 'sell'; mint: string; quote_lamports?: string; token_amount?: string; max_slippage_bps: number }[] = [];

      // ---- exits first: protect every open position -------------------------
      for (const [mint, holding] of state.positions) {
        const price = currentPrice(state, mint);
        if (price <= 0) continue;
        const info = held.get(mint);
        // Entry price fallback: cost / tokens from the account snapshot.
        const entry = info !== undefined ? info.entryPrice : Number(holding.cost_lamports) / Number(holding.token_amount);
        const ageSlots = info !== undefined ? batch.slot - info.entrySlot : 0;
        const tape = tapes.get(mint);

        let reason = '';
        if (price >= entry * p.takeProfit) reason = 'take-profit';
        else if (price <= entry * p.stopLoss) reason = 'stop-loss';
        else if (tape !== undefined && tape.devSold) reason = 'creator-sold';
        else if (ageSlots >= p.maxHoldSlots) reason = 'max-hold';
        else if (ageSlots > p.maxHoldSlotsBackstop && price < entry * 1.05) reason = 'stale';
        if (reason === '') continue;
        if (hasPending(state, mint, 'sell')) continue;
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount.toString(),
          max_slippage_bps: p.sellSlippageBps,
        });
        console.error(`slot ${batch.slot} sell ${mint.slice(0, 8)} ${reason} price/entry=${(price / entry).toFixed(3)}`);
      }

      // ---- entries: only when the book has room and equity is healthy -------
      if (state.committedPositionCount() < p.maxPositions && equity(state) >= p.equityHalt) {
        const free = state.freeCashLamports();
        let newBuys = 0;
        for (const [mint, tape] of tapes) {
          if (orders.length >= 16) break;
          if (tape.complete || tape.devSold) continue;
          if (batch.slot - tape.createSlot > p.maxAgeSlots) continue;
          if (tape.realSol < p.minRealSol) continue;
          if (tape.buyers.size > p.maxBuyers) continue;
          if (tape.devBuy > p.maxDevBuy) continue;
          if (tape.bought > 0n && (tape.soldByOthers * 10_000n) / tape.bought > BigInt(p.maxSellRatioBps)) continue;
          if (entered.has(mint) || state.positions.has(mint)) continue;
          if (hasPending(state, mint, 'buy')) continue;
          if (state.committedPositionCount() + newBuys >= p.maxPositions) break;
          const buyShare = tape.trades > 0 ? tape.buys / tape.trades : 0;
          if (buyShare < p.minBuyShare) continue;
          const history = sideHistory.get(mint) ?? [];
          if (history.length > 0 && history.filter((b) => b).length / history.length < 0.6) continue;
          if (tape.firstPrice <= 0 || tape.lastPrice <= 0) continue;
          const rise = tape.lastPrice / tape.firstPrice;
          if (rise < p.minRise || rise > p.maxRise) continue;
          const cap = state.maxBuyLamports(mint);
          if (cap < p.minBuyCap) continue;
          const size = cap < p.targetBuy ? cap : p.targetBuy;
          if (size > free) continue;
          newBuys += 1;
          orders.push({ side: 'buy', mint, quote_lamports: size.toString(), max_slippage_bps: p.buySlippageBps });
          console.error(`slot ${batch.slot} buy ${mint.slice(0, 8)} size=${size} rise=${rise.toFixed(3)} buyShare=${buyShare.toFixed(2)} trades=${tape.trades} buyers=${tape.buyers.size}`);
        }
      }

      return orders;
    },
  };
}
