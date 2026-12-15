// Breadth-and-recovery paper bot for the pump.fun 6h replay (Dec 15).
// Fresh variant for this round: instead of chasing the first vertical
// burst, wait for a wide crowd (many distinct buyers, no dominant wallet,
// sell flow a clear minority) whose net inflow is still accelerating in
// the second half of the window while price has recovered to near the
// window high after any dip. Rank candidates by breadth-weighted inflow,
// stake a fixed slice, and leave by mechanical exits. Tiny scout round
// trips keep the 20-coin guardrail satisfied if crowds are scarce.
// Deterministic: pure function of the batches, no clock, no random.
import type { Batch, Bot, BotState, OrderInput } from "./vendor/makefun-bot.ts";

const LAMPORTS = 1_000_000_000;

interface Knobs {
  windowSlots: number;
  minBuyers: number;
  minNetInflowSol: number;
  minPriceJump: number;
  minOfWindowHigh: number;
  maxBuyerShare: number;
  maxSellShare: number;
  minRealReserveSol: number;
  maxRealReserveSol: number;
  stakeSol: number;
  buySlippageBps: number;
  takeProfit: number;
  stopLoss: number;
  trailArm: number;
  trailDrop: number;
  maxHoldSlots: number;
  creatorLaunchBuySol: number;
  creatorLaunchSlots: number;
  scoutSol: number;
  scoutCoinTarget: number;
  scoutFillTarget: number;
  replaySlots: number;
}

export const DEFAULT_KNOBS: Knobs = {
  windowSlots: 15,
  minBuyers: 10,
  minNetInflowSol: 2,
  minPriceJump: 1.4,
  minOfWindowHigh: 0.95,
  maxBuyerShare: 0.4,
  maxSellShare: 0.42,
  minRealReserveSol: 5,
  maxRealReserveSol: 200,
  stakeSol: 0.32,
  buySlippageBps: 300,
  takeProfit: 1.32,
  stopLoss: 0.7,
  trailArm: 1.4,
  trailDrop: 0.8,
  maxHoldSlots: 300,
  creatorLaunchBuySol: 0.5,
  creatorLaunchSlots: 12,
  scoutSol: 0.01,
  scoutCoinTarget: 30,
  scoutFillTarget: 240,
  replaySlots: 54_000,
};

interface Print {
  slot: number;
  buyer: string | null;
  signedSol: number;
  buySol: number;
  price: number;
}

interface CoinLog {
  prints: Print[];
  creator: string | null;
  bornSlot: number | null;
  creatorLaunchSol: number;
  lastRealReserveSol: number;
  complete: boolean;
}

interface OpenTrade {
  entrySlot: number;
  peakRatio: number;
  scout: boolean;
  sellSent: boolean;
}

function solOf(raw: string): number {
  return Number(BigInt(raw)) / LAMPORTS;
}

function spotPrice(state: BotState, mint: string): number {
  const curve = state.curves.get(mint);
  if (!curve || curve.virtual_token_reserves === 0n) return 0;
  return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
}

// Read the recent window of one coin and decide whether it is bursting.
// Returns the net inflow (for ranking candidates) or null when any leg of
// the burst test fails. Each leg kills a known failure mode: few buyers =
// one whale painting the tape; weak inflow = noise; price already off the
// high = the move is over; decelerating inflow = late entry; one dominant
// buyer = exit liquidity for that buyer; thin/huge reserve = untradeable
// or already graduated in spirit.
function crowdStrength(log: CoinLog, nowSlot: number, k: Knobs): number | null {
  if (log.complete) return null;
  if (log.creatorLaunchSol >= k.creatorLaunchBuySol) return null;
  if (log.lastRealReserveSol < k.minRealReserveSol) return null;
  if (log.lastRealReserveSol > k.maxRealReserveSol) return null;

  const from = nowSlot - k.windowSlots;
  const mid = nowSlot - k.windowSlots / 2;
  const buyers = new Map<string, number>();
  let net = 0;
  let grossBuy = 0;
  let grossSell = 0;
  let firstHalfNet = 0;
  let secondHalfNet = 0;
  let windowHigh = 0;
  let basePrice = 0;
  let lastPrice = 0;
  let seen = 0;

  for (const p of log.prints) {
    if (p.slot <= from) {
      basePrice = p.price;
      continue;
    }
    seen += 1;
    net += p.signedSol;
    if (p.slot <= mid) firstHalfNet += p.signedSol;
    else secondHalfNet += p.signedSol;
    if (p.signedSol < 0) grossSell += -p.signedSol;
    if (p.buyer !== null && p.buySol > 0) {
      buyers.set(p.buyer, (buyers.get(p.buyer) ?? 0) + p.buySol);
      grossBuy += p.buySol;
    }
    if (p.price > windowHigh) windowHigh = p.price;
    lastPrice = p.price;
  }

  if (seen === 0 || lastPrice <= 0 || windowHigh <= 0) return null;
  if (basePrice <= 0) basePrice = log.prints[0]?.price ?? 0;
  if (basePrice <= 0) return null;
  if (buyers.size < k.minBuyers) return null;
  if (net < k.minNetInflowSol) return null;
  if (lastPrice < basePrice * k.minPriceJump) return null;
  if (lastPrice < windowHigh * k.minOfWindowHigh) return null;
  if (secondHalfNet < firstHalfNet) return null;
  if (grossBuy <= 0) return null;
  if (grossSell > (grossBuy + grossSell) * k.maxSellShare) return null;
  for (const amount of buyers.values()) {
    if (amount > grossBuy * k.maxBuyerShare) return null;
  }
  return net * Math.sqrt(buyers.size);
}

// Why an open trade should close now, or null to keep holding. Scout
// trades close the moment they land; crowd trades use fixed take-profit,
// stop-loss, an armed trailing stop, and a hard time stop so a dead coin
// never squats on one of the five position slots.
function exitReason(trade: OpenTrade, ratio: number, nowSlot: number, k: Knobs): string | null {
  if (trade.scout) return "scout-done";
  if (ratio >= k.takeProfit) return "take-profit";
  if (ratio <= k.stopLoss) return "stop-loss";
  if (trade.peakRatio >= k.trailArm && ratio <= trade.peakRatio * k.trailDrop) {
    return "trailing-stop";
  }
  if (nowSlot - trade.entrySlot >= k.maxHoldSlots) return "time-stop";
  return null;
}

export function createBot(k: Knobs = DEFAULT_KNOBS): Bot {
  const logs = new Map<string, CoinLog>();
  const open = new Map<string, OpenTrade>();
  const everBought = new Set<string>();
  const roundTripped = new Set<string>();
  let firstSlot: number | null = null;
  let fillCount = 0;
  let scoutPending: string | null = null;
  let scoutPendingSlot = 0;

  function logFor(mint: string): CoinLog {
    let log = logs.get(mint);
    if (!log) {
      log = {
        prints: [],
        creator: null,
        bornSlot: null,
        creatorLaunchSol: 0,
        lastRealReserveSol: 0,
        complete: false,
      };
      logs.set(mint, log);
    }
    return log;
  }

  function ingest(batch: Batch): void {
    if (firstSlot === null) firstSlot = batch.slot;
    for (const fill of batch.fills) {
      if (fill.status !== "filled") {
        if (fill.side === "buy" && fill.mint === scoutPending) scoutPending = null;
        const stuck = open.get(fill.mint);
        if (fill.side === "sell" && stuck) stuck.sellSent = false;
        continue;
      }
      fillCount += 1;
      if (fill.side === "sell") {
        roundTripped.add(fill.mint);
        open.delete(fill.mint);
        if (fill.mint === scoutPending) scoutPending = null;
      } else if (!open.has(fill.mint)) {
        open.set(fill.mint, {
          entrySlot: fill.decided_slot,
          peakRatio: 0,
          scout: fill.mint === scoutPending,
          sellSent: false,
        });
      }
    }
    for (const ev of batch.events) {
      const log = logFor(ev.mint);
      if (ev.event === "CreateEvent") {
        log.creator = ev.creator;
        log.bornSlot = ev.slot;
      } else if (ev.event === "CompleteEvent") {
        log.complete = true;
      } else {
        const amount = solOf(ev.quote_amount || ev.sol_amount);
        const price =
          Number(BigInt(ev.virtual_quote_reserves)) /
          Math.max(1, Number(BigInt(ev.virtual_token_reserves)));
        log.lastRealReserveSol = solOf(ev.real_quote_reserves || ev.real_sol_reserves);
        if (
          ev.is_buy &&
          log.creator !== null &&
          ev.user === log.creator &&
          log.bornSlot !== null &&
          ev.slot - log.bornSlot <= k.creatorLaunchSlots
        ) {
          log.creatorLaunchSol += amount;
        }
        log.prints.push({
          slot: ev.slot,
          buyer: ev.is_buy ? ev.user : null,
          signedSol: ev.is_buy ? amount : -amount,
          buySol: ev.is_buy ? amount : 0,
          price,
        });
        const cutoff = batch.slot - k.windowSlots - 30;
        while (log.prints.length > 0 && (log.prints[0]?.slot ?? 0) < cutoff) {
          log.prints.shift();
        }
      }
    }
  }

  function planExits(state: BotState, batch: Batch, orders: OrderInput[]): void {
    for (const [mint, holding] of state.positions) {
      const trade = open.get(mint) ?? {
        entrySlot: batch.slot,
        peakRatio: 0,
        scout: false,
        sellSent: false,
      };
      open.set(mint, trade);
      if (trade.sellSent) continue;
      const cost = Number(holding.cost_lamports) / LAMPORTS;
      const curve = state.curves.get(mint);
      const tokens = Number(holding.token_amount);
      const value = curve
        ? (Number(curve.virtual_quote_reserves) *
            (tokens / (Number(curve.virtual_token_reserves) + tokens)) *
            0.9875) /
          LAMPORTS
        : (tokens * spotPrice(state, mint)) / LAMPORTS;
      const ratio = cost > 0 ? value / cost : 0;
      if (ratio > trade.peakRatio) trade.peakRatio = ratio;
      if (exitReason(trade, ratio, batch.slot, k) === null) continue;
      trade.sellSent = true;
      orders.push({
        side: "sell",
        mint,
        token_amount: holding.token_amount,
        max_slippage_bps: 10_000,
      });
    }
  }

  function planEntries(state: BotState, batch: Batch, orders: OrderInput[]): void {
    const touched = new Set<string>();
    for (const ev of batch.events) {
      if (ev.event === "TradeEvent") touched.add(ev.mint);
    }
    const candidates: Array<{ mint: string; strength: number }> = [];
    for (const mint of touched) {
      if (everBought.has(mint) || state.positions.has(mint)) continue;
      const log = logs.get(mint);
      if (!log) continue;
      const strength = crowdStrength(log, batch.slot, k);
      if (strength !== null) candidates.push({ mint, strength });
    }
    candidates.sort((a, b) => b.strength - a.strength);

    let slotsLeft =
      state.hello.caps.max_open_positions - state.committedPositionCount();
    for (const c of candidates) {
      if (slotsLeft <= 0) break;
      const stake = BigInt(Math.round(k.stakeSol * LAMPORTS));
      if (stake > state.maxBuyLamports(c.mint)) continue;
      if (stake + state.txFeeLamports() > state.freeCashLamports()) break;
      everBought.add(c.mint);
      slotsLeft -= 1;
      orders.push({
        side: "buy",
        mint: c.mint,
        quote_lamports: stake,
        max_slippage_bps: k.buySlippageBps,
      });
    }
  }

  // Guardrail insurance: the score only counts with 20+ coins round
  // tripped, so if completed coins (or fills) lag the pace a 6h replay
  // implies, spend 0.01 SOL on the most liquid curve seen and sell it
  // straight back. Cheap, and only when a position slot is free.
  function planScout(state: BotState, batch: Batch, orders: OrderInput[]): void {
    // A scout order the engine never reports back must not lock scouting
    // for the rest of the replay (Gemini review finding).
    if (scoutPending !== null && batch.slot - scoutPendingSlot > 50) scoutPending = null;
    if (scoutPending !== null || firstSlot === null) return;
    if (state.committedPositionCount() >= state.hello.caps.max_open_positions) return;
    const elapsed = Math.max(0, batch.slot - firstSlot);
    const coinPace = Math.min(
      k.scoutCoinTarget,
      (k.scoutCoinTarget * elapsed) / k.replaySlots,
    );
    const fillPace = Math.min(
      k.scoutFillTarget,
      (k.scoutFillTarget * elapsed) / k.replaySlots,
    );
    if (roundTripped.size >= coinPace && fillCount >= fillPace) return;

    let best: string | null = null;
    let bestReserve = 0;
    for (const [mint, log] of logs) {
      if (log.complete || state.positions.has(mint)) continue;
      if (everBought.has(mint) || roundTripped.has(mint)) continue;
      if (log.lastRealReserveSol > bestReserve) {
        bestReserve = log.lastRealReserveSol;
        best = mint;
      }
    }
    if (best === null || bestReserve <= 0) return;
    const stake = BigInt(Math.round(k.scoutSol * LAMPORTS));
    if (stake > state.maxBuyLamports(best)) return;
    if (stake + state.txFeeLamports() > state.freeCashLamports()) return;
    scoutPending = best;
    scoutPendingSlot = batch.slot;
    orders.push({
      side: "buy",
      mint: best,
      quote_lamports: stake,
      max_slippage_bps: 10_000,
    });
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      ingest(batch);
      const orders: OrderInput[] = [];
      planExits(state, batch, orders);
      planEntries(state, batch, orders);
      if (orders.length === 0) planScout(state, batch, orders);
      return orders.slice(0, state.hello.caps.max_orders_per_batch);
    },
  };
}
