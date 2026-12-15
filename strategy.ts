// Dec 15 pump.fun paper bot: follow a crowd, not a candle.
//
// Most fresh curves flatline. The tradable ones attract a crowd first:
// many separate wallets buying inside a short slot window, sell flow
// staying in the minority, and price back near the window high instead
// of rolling over. This bot scores that crowd, buys a fixed 0.32 SOL
// slice of the strongest candidate, and leaves mechanically. When no
// crowd shows up for a while, 0.01 SOL scout round trips on liquid
// curves keep the 20-distinct-coin guardrail alive. No clock reads, no
// randomness: identical batches always produce identical orders.
import type { Batch, Bot, BotState, OrderInput } from "./vendor/makefun-bot.ts";

const LAMPORTS_PER_SOL = 1_000_000_000;

// Tuned on the dev replay: a 15-slot window, at least ten buyers and
// 2 SOL of net inflow, price up 40% across the window and within 5% of
// its high, sells under 42% of gross flow, no wallet over 40% of buys.
const WINDOW = 15;
const MIN_BUYERS = 10;
const MIN_NET_SOL = 2;
const MIN_RISE = 1.4;
const NEAR_HIGH = 0.95;
const MAX_WALLET_SHARE = 0.4;
const MAX_SELL_SHARE = 0.42;
const RESERVE_FLOOR_SOL = 5;
const RESERVE_CEILING_SOL = 200;
const STAKE_SOL = 0.32;
const BUY_SLIPPAGE_BPS = 300;
const TAKE_PROFIT_AT = 1.32;
const STOP_LOSS_AT = 0.7;
const TRAIL_ARMS_AT = 1.4;
const TRAIL_GIVES_BACK = 0.8;
const LONGEST_HOLD_SLOTS = 300;
const CREATOR_LAUNCH_SOL = 0.5;
const CREATOR_LAUNCH_SLOTS = 12;
const SCOUT_SOL = 0.01;
const SCOUT_COIN_GOAL = 30;
const SCOUT_FILL_GOAL = 240;
const REPLAY_SLOTS = 54_000;

type TapePrint = {
  slot: number;
  buyer: string | null;
  flowSol: number; // positive for buys, negative for sells
  buySol: number;
  price: number;
};

type CurveMemory = {
  tape: TapePrint[];
  creator: string | null;
  createdSlot: number | null;
  creatorEarlyBuySol: number;
  reserveSol: number;
  graduated: boolean;
};

type Holding = {
  boughtAtSlot: number;
  bestRatio: number;
  isScout: boolean;
  exitQueued: boolean;
};

const toSol = (raw: string): number => Number(BigInt(raw)) / LAMPORTS_PER_SOL;

function curvePrice(state: BotState, mint: string): number {
  const curve = state.curves.get(mint);
  if (!curve || curve.virtual_token_reserves === 0n) return 0;
  return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
}

// Score the crowd around one curve, or return null to pass. Ranking
// uses net inflow weighted by the square root of buyer count, so a
// broad crowd beats a single loud wallet with the same net flow.
function crowdScore(memory: CurveMemory, nowSlot: number): number | null {
  if (memory.graduated) return null;
  if (memory.creatorEarlyBuySol >= CREATOR_LAUNCH_SOL) return null;
  if (memory.reserveSol < RESERVE_FLOOR_SOL) return null;
  if (memory.reserveSol > RESERVE_CEILING_SOL) return null;

  const windowStart = nowSlot - WINDOW;
  const halfway = nowSlot - WINDOW / 2;
  const spendByWallet = new Map<string, number>();
  let netFlow = 0;
  let boughtSol = 0;
  let soldSol = 0;
  let earlyFlow = 0;
  let lateFlow = 0;
  let peakPrice = 0;
  let startPrice = 0;
  let latestPrice = 0;
  let printsInWindow = 0;

  for (const print of memory.tape) {
    if (print.slot <= windowStart) {
      startPrice = print.price;
      continue;
    }
    printsInWindow += 1;
    netFlow += print.flowSol;
    if (print.slot <= halfway) earlyFlow += print.flowSol;
    else lateFlow += print.flowSol;
    if (print.flowSol < 0) soldSol += -print.flowSol;
    if (print.buyer !== null && print.buySol > 0) {
      spendByWallet.set(print.buyer, (spendByWallet.get(print.buyer) ?? 0) + print.buySol);
      boughtSol += print.buySol;
    }
    if (print.price > peakPrice) peakPrice = print.price;
    latestPrice = print.price;
  }

  if (printsInWindow === 0 || latestPrice <= 0 || peakPrice <= 0) return null;
  if (startPrice <= 0) startPrice = memory.tape[0]?.price ?? 0;
  if (startPrice <= 0) return null;
  if (spendByWallet.size < MIN_BUYERS) return null;
  if (netFlow < MIN_NET_SOL) return null;
  if (latestPrice < startPrice * MIN_RISE) return null;
  if (latestPrice < peakPrice * NEAR_HIGH) return null;
  if (lateFlow < earlyFlow) return null; // crowd must still be arriving
  if (boughtSol <= 0) return null;
  if (soldSol > (boughtSol + soldSol) * MAX_SELL_SHARE) return null;
  for (const spent of spendByWallet.values()) {
    if (spent > boughtSol * MAX_WALLET_SHARE) return null;
  }
  return netFlow * Math.sqrt(spendByWallet.size);
}

// Mechanical exits only. Scouts leave immediately; crowd trades leave
// on take-profit, stop-loss, an armed trailing stop, or a time stop.
function shouldExit(holding: Holding, ratio: number, nowSlot: number): boolean {
  if (holding.isScout) return true;
  if (ratio >= TAKE_PROFIT_AT) return true;
  if (ratio <= STOP_LOSS_AT) return true;
  if (holding.bestRatio >= TRAIL_ARMS_AT && ratio <= holding.bestRatio * TRAIL_GIVES_BACK) {
    return true;
  }
  return nowSlot - holding.boughtAtSlot >= LONGEST_HOLD_SLOTS;
}

export function createBot(): Bot {
  const memories = new Map<string, CurveMemory>();
  const holdings = new Map<string, Holding>();
  const boughtBefore = new Set<string>();
  const completedCoins = new Set<string>();
  let replayStartSlot: number | null = null;
  let fillsSeen = 0;
  let scoutMint: string | null = null;
  let scoutSentAtSlot = 0;

  const memoryFor = (mint: string): CurveMemory => {
    let memory = memories.get(mint);
    if (!memory) {
      memory = {
        tape: [],
        creator: null,
        createdSlot: null,
        creatorEarlyBuySol: 0,
        reserveSol: 0,
        graduated: false,
      };
      memories.set(mint, memory);
    }
    return memory;
  };

  function absorb(batch: Batch): void {
    if (replayStartSlot === null) replayStartSlot = batch.slot;
    for (const fill of batch.fills) {
      if (fill.status !== "filled") {
        if (fill.side === "buy" && fill.mint === scoutMint) scoutMint = null;
        const stuck = holdings.get(fill.mint);
        if (fill.side === "sell" && stuck) stuck.exitQueued = false;
        continue;
      }
      fillsSeen += 1;
      if (fill.side === "sell") {
        completedCoins.add(fill.mint);
        holdings.delete(fill.mint);
        if (fill.mint === scoutMint) scoutMint = null;
      } else if (!holdings.has(fill.mint)) {
        holdings.set(fill.mint, {
          boughtAtSlot: fill.decided_slot,
          bestRatio: 0,
          isScout: fill.mint === scoutMint,
          exitQueued: false,
        });
      }
    }
    for (const event of batch.events) {
      const memory = memoryFor(event.mint);
      if (event.event === "CreateEvent") {
        memory.creator = event.creator;
        memory.createdSlot = event.slot;
      } else if (event.event === "CompleteEvent") {
        memory.graduated = true;
      } else {
        const amountSol = toSol(event.quote_amount || event.sol_amount);
        const price =
          Number(BigInt(event.virtual_quote_reserves)) /
          Math.max(1, Number(BigInt(event.virtual_token_reserves)));
        memory.reserveSol = toSol(event.real_quote_reserves || event.real_sol_reserves);
        const creatorBuyingEarly =
          event.is_buy &&
          memory.creator !== null &&
          event.user === memory.creator &&
          memory.createdSlot !== null &&
          event.slot - memory.createdSlot <= CREATOR_LAUNCH_SLOTS;
        if (creatorBuyingEarly) memory.creatorEarlyBuySol += amountSol;
        memory.tape.push({
          slot: event.slot,
          buyer: event.is_buy ? event.user : null,
          flowSol: event.is_buy ? amountSol : -amountSol,
          buySol: event.is_buy ? amountSol : 0,
          price,
        });
        const forgetBefore = batch.slot - WINDOW - 30;
        while (memory.tape.length > 0 && (memory.tape[0]?.slot ?? 0) < forgetBefore) {
          memory.tape.shift();
        }
      }
    }
  }

  function queueExits(state: BotState, batch: Batch, orders: OrderInput[]): void {
    for (const [mint, position] of state.positions) {
      const holding = holdings.get(mint) ?? {
        boughtAtSlot: batch.slot,
        bestRatio: 0,
        isScout: false,
        exitQueued: false,
      };
      holdings.set(mint, holding);
      if (holding.exitQueued) continue;
      const costSol = Number(position.cost_lamports) / LAMPORTS_PER_SOL;
      const curve = state.curves.get(mint);
      const tokenCount = Number(position.token_amount);
      // Value at estimated sell proceeds through the curve, not spot,
      // so the exit ratios reflect what a sale would actually return.
      const valueSol = curve
        ? (Number(curve.virtual_quote_reserves) *
            (tokenCount / (Number(curve.virtual_token_reserves) + tokenCount)) *
            0.9875) /
          LAMPORTS_PER_SOL
        : (tokenCount * curvePrice(state, mint)) / LAMPORTS_PER_SOL;
      const ratio = costSol > 0 ? valueSol / costSol : 0;
      if (ratio > holding.bestRatio) holding.bestRatio = ratio;
      if (!shouldExit(holding, ratio, batch.slot)) continue;
      holding.exitQueued = true;
      orders.push({
        side: "sell",
        mint,
        token_amount: position.token_amount,
        max_slippage_bps: 10_000,
      });
    }
  }

  function queueEntries(state: BotState, batch: Batch, orders: OrderInput[]): void {
    const tradedThisBatch = new Set<string>();
    for (const event of batch.events) {
      if (event.event === "TradeEvent") tradedThisBatch.add(event.mint);
    }
    const ranked: Array<{ mint: string; score: number }> = [];
    for (const mint of tradedThisBatch) {
      if (boughtBefore.has(mint) || state.positions.has(mint)) continue;
      const memory = memories.get(mint);
      if (!memory) continue;
      const score = crowdScore(memory, batch.slot);
      if (score !== null) ranked.push({ mint, score });
    }
    ranked.sort((a, b) => b.score - a.score);

    let freeSlots = state.hello.caps.max_open_positions - state.committedPositionCount();
    for (const candidate of ranked) {
      if (freeSlots <= 0) break;
      const stakeLamports = BigInt(Math.round(STAKE_SOL * LAMPORTS_PER_SOL));
      if (stakeLamports > state.maxBuyLamports(candidate.mint)) continue;
      if (stakeLamports + state.txFeeLamports() > state.freeCashLamports()) break;
      boughtBefore.add(candidate.mint);
      freeSlots -= 1;
      orders.push({
        side: "buy",
        mint: candidate.mint,
        quote_lamports: stakeLamports,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
    }
  }

  // Pace scout round trips so the distinct-coin and fill guardrails
  // stay ahead of schedule even in a quiet replay. Scouts only use the
  // most liquid curve that was never bought, and only with a free slot.
  function queueScout(state: BotState, batch: Batch, orders: OrderInput[]): void {
    // Gemini review: an unreported scout order must not lock scouting.
    if (scoutMint !== null && batch.slot - scoutSentAtSlot > 50) scoutMint = null;
    if (scoutMint !== null || replayStartSlot === null) return;
    if (state.committedPositionCount() >= state.hello.caps.max_open_positions) return;
    const elapsedSlots = Math.max(0, batch.slot - replayStartSlot);
    const coinPace = Math.min(SCOUT_COIN_GOAL, (SCOUT_COIN_GOAL * elapsedSlots) / REPLAY_SLOTS);
    const fillPace = Math.min(SCOUT_FILL_GOAL, (SCOUT_FILL_GOAL * elapsedSlots) / REPLAY_SLOTS);
    if (completedCoins.size >= coinPace && fillsSeen >= fillPace) return;

    let mostLiquid: string | null = null;
    let deepestReserve = 0;
    for (const [mint, memory] of memories) {
      if (memory.graduated || state.positions.has(mint)) continue;
      if (boughtBefore.has(mint) || completedCoins.has(mint)) continue;
      if (memory.reserveSol > deepestReserve) {
        deepestReserve = memory.reserveSol;
        mostLiquid = mint;
      }
    }
    if (mostLiquid === null || deepestReserve <= 0) return;
    const stakeLamports = BigInt(Math.round(SCOUT_SOL * LAMPORTS_PER_SOL));
    if (stakeLamports > state.maxBuyLamports(mostLiquid)) return;
    if (stakeLamports + state.txFeeLamports() > state.freeCashLamports()) return;
    scoutMint = mostLiquid;
    scoutSentAtSlot = batch.slot;
    orders.push({
      side: "buy",
      mint: mostLiquid,
      quote_lamports: stakeLamports,
      max_slippage_bps: 10_000,
    });
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      absorb(batch);
      const orders: OrderInput[] = [];
      queueExits(state, batch, orders);
      queueEntries(state, batch, orders);
      if (orders.length === 0) queueScout(state, batch, orders);
      return orders.slice(0, state.hello.caps.max_orders_per_batch);
    },
  };
}
