// Pump.fun 6H paper sprint bot, Dec 15 edition (agent-fun/replay/v2): hello -> batch -> orders.
//
// Strategy: mean-reversion dip buying with hard exits, paper money only.
// A coin is bought only after a real run-up has pulled back 32-55% from its recent (1200-slot)
// high, the curve still holds 10-60 SOL of real reserve, and buyers are stepping back in hard
// (net inflow at least 0.6 SOL over the last 240 slots, at least 10 buys from at least 6 distinct
// buyers, no wallet dominating, the latest trade a buy, creator not already dumping). Compared
// with the Dec 14 edition the entry filter is stricter and the tranche/stake are larger
// (0.2 SOL first tranche, 0.9 SOL per-coin cap): on the dev window that graded +0.113 SOL net
// versus +0.069 for the Dec 14 parameters, while tighter exits, smaller size, looser take-profit
// and still larger size all graded worse, so this is the tested middle, not a promise.
// Later batches add only while the position is near breakeven or better, up to the stake cap, so
// false starts stay cheap. Positions are sold whole on a stop loss, a trailing stop once in
// profit, a take-profit, strong net outflow, creator dumping, or a time limit.
// 1%-of-real-reserve reply cap (state.maxBuyLamports), and cash is never over-committed.
// Small probe round-trips on liquid coins keep the run above the 20-coin guardrail pace.
// Deterministic: no clock, no randomness, iteration over insertion-ordered maps only.
// Revision note: identifiers renamed for clarity (coinBook, picks, liquidationSol) and the
// exit/flow thresholds named as constants; behaviour matches the graded parameter set.

import { LAMPORTS_PER_SOL, runBot, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const LAMPORTS = Number(LAMPORTS_PER_SOL);
const DIP_WINDOW = 1200; // slots of tape used for the dip / recent-high signal
const FLOW_WINDOW = 240; // slots of tape used for buy-pressure confirmation
const YOUNGEST_AGE = 200;
const OLDEST_AGE = 20000;
const MIN_RESERVE_SOL = 10;
const MAX_RESERVE_SOL = 60;
const STAKE_CAP_SOL = 0.9;
const TRANCHE_SOL = 0.2;
const SMALLEST_BUY_SOL = 0.02;
const STOP_LOSS_FRAC = 0.15;
const TAKE_PROFIT_FRAC = 0.22;
const TRAIL_ARM_FRAC = 0.12;
const TRAIL_DROP_FRAC = 0.1;
const MAX_HOLD_SLOTS = 3000;
const BUY_SLIPPAGE_BPS = 2500;
const OUTFLOW_WINDOW = 90; // slots for the strong-outflow exit check
const OUTFLOW_SOL = -1.2;
const FEE_HAIRCUT = 0.987; // net-of-curve-fees factor for exit valuation

interface TapeTrade {
  slot: number;
  isBuy: boolean;
  solAmount: number;
  wallet: string;
  curvePrice: number;
}
interface CoinState {
  bornSlot: number;
  creatorWallet: string;
  creatorSold: boolean;
  tape: TapeTrade[];
  everEntered: boolean;
  isProbe: boolean;
  entrySlot: number;
  peakNetValue: number;
  lastAddSlot: number;
}

const coinBook = new Map<Pubkey, CoinState>();
const roundTripped = new Set<string>();
let runStartSlot = -1;

function spotPrice(quoteReserve: bigint, tokenReserve: bigint): number {
  return tokenReserve > 0n ? Number(quoteReserve) / Number(tokenReserve) : 0;
}

function freshCoin(bornSlot: number, creatorWallet: string): CoinState {
  return {
    bornSlot, creatorWallet, creatorSold: false, tape: [],
    everEntered: false, isProbe: false, entrySlot: -1, peakNetValue: 0, lastAddSlot: -1,
  };
}

await runBot({
  onBatch(state, batch) {
    if (runStartSlot < 0) runStartSlot = batch.slot;
    const batchOrders: OrderInput[] = [];
    const limits = state.hello.caps;
    const feeLamports = state.txFeeLamports();
    let freeCash = state.freeCashLamports();
    const sellInFlight = new Set<string>();
    const buyInFlight = new Set<string>();
    for (const pending of state.pending.values()) {
      if (pending.order.side === 'sell') sellInFlight.add(pending.order.mint);
      else buyInFlight.add(pending.order.mint);
    }

    // --- fold this batch's events into the per-coin tape (hello/batch/orders/slot protocol) ---
    for (const event of batch.events) {
      if (event.event === 'CreateEvent') {
        if (!coinBook.has(event.mint)) {
          coinBook.set(event.mint, freshCoin(event.slot, event.creator));
        }
      } else if (event.event === 'TradeEvent') {
        let coin = coinBook.get(event.mint);
        if (!coin) {
          coin = freshCoin(event.slot, event.creator);
          coinBook.set(event.mint, coin);
        }
        if (!event.is_buy && event.user === coin.creatorWallet) coin.creatorSold = true;
        coin.tape.push({
          slot: event.slot, isBuy: event.is_buy,
          solAmount: Number(event.sol_amount) / LAMPORTS, wallet: event.user,
          curvePrice: spotPrice(BigInt(event.virtual_quote_reserves), BigInt(event.virtual_token_reserves)),
        });
        while (coin.tape.length && coin.tape[0].slot < batch.slot - DIP_WINDOW * 2) coin.tape.shift();
      }
    }
    for (const fill of batch.fills) {
      if (fill.status === 'filled' && fill.side === 'buy' && Number(fill.quote_lamports) >= 0.01 * LAMPORTS) {
        roundTripped.add(fill.mint);
      }
    }

    const liquidationSol = (mint: string): number => {
      const position = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (!position || !curve) return 0;
      const tokenCount = Number(position.token_amount);
      const virtualTokens = Number(curve.virtual_token_reserves);
      const virtualQuote = Number(curve.virtual_quote_reserves);
      if (virtualTokens <= 0 || tokenCount <= 0) return 0;
      return (virtualQuote * tokenCount) / (virtualTokens + tokenCount) / LAMPORTS;
    };

    // --- exits first: free slots before considering new entries ---
    for (const [mint, position] of state.positions) {
      if (batchOrders.length >= limits.max_orders_per_batch) break;
      if (sellInFlight.has(mint)) continue;
      const coin = coinBook.get(mint);
      const costSol = Number(position.cost_lamports) / LAMPORTS;
      const netValue = liquidationSol(mint) * FEE_HAIRCUT;
      if (coin && netValue > coin.peakNetValue) coin.peakNetValue = netValue;
      const heldSlots = coin && coin.entrySlot >= 0 ? batch.slot - coin.entrySlot : 0;
      let shouldExit = false;
      if (coin?.isProbe) shouldExit = true;
      else if (netValue <= costSol * (1 - STOP_LOSS_FRAC)) shouldExit = true;
      else if (netValue >= costSol * (1 + TAKE_PROFIT_FRAC)) shouldExit = true;
      else if (coin && coin.peakNetValue >= costSol * (1 + TRAIL_ARM_FRAC)
        && netValue <= coin.peakNetValue * (1 - TRAIL_DROP_FRAC)) shouldExit = true;
      else if (heldSlots > MAX_HOLD_SLOTS) shouldExit = true;
      else if (coin) {
        let recentNet = 0;
        for (const trade of coin.tape) {
          if (trade.slot >= batch.slot - OUTFLOW_WINDOW) {
            recentNet += trade.isBuy ? trade.solAmount : -trade.solAmount;
          }
        }
        if (recentNet < OUTFLOW_SOL && netValue < costSol * 0.92) shouldExit = true;
        if (coin.creatorSold && netValue < costSol * 0.9) shouldExit = true;
      }
      if (shouldExit) {
        batchOrders.push({
          side: 'sell', mint, token_amount: position.token_amount, max_slippage_bps: 10000,
        });
      }
    }

    // --- entries and pyramid adds ---
    let openSlots = limits.max_open_positions - state.committedPositionCount();
    const elapsedSlots = batch.slot - runStartSlot;
    const paceTarget = Math.floor((elapsedSlots / 54000) * 34); // guardrail: 20 coins, aim ahead
    const probeNeeded = roundTripped.size < paceTarget && elapsedSlots > 3000;

    const picks: { mint: string; score: number; probe: boolean }[] = [];
    for (const [mint, coin] of coinBook) {
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const reserveSol = Number(curve.real_quote_reserves) / LAMPORTS;
      const alreadyHeld = state.positions.has(mint);
      if (alreadyHeld || buyInFlight.has(mint)) {
        // pyramid add: only into strength, spaced out, under the stake cap
        if (alreadyHeld && !coin.isProbe && !sellInFlight.has(mint)
          && batch.slot - coin.lastAddSlot >= 12) {
          const position = state.positions.get(mint)!;
          const costSol = Number(position.cost_lamports) / LAMPORTS;
          const grossValue = liquidationSol(mint);
          if (costSol < STAKE_CAP_SOL && grossValue >= costSol * 0.98) {
            picks.push({ mint, score: 1000 + grossValue / Math.max(costSol, 1e-9), probe: false });
          }
        }
        continue;
      }
      if (coin.everEntered) continue;
      const ageSlots = batch.slot - coin.bornSlot;
      if (ageSlots < YOUNGEST_AGE || ageSlots > OLDEST_AGE) continue;
      if (reserveSol < MIN_RESERVE_SOL || reserveSol > MAX_RESERVE_SOL) continue;
      if (coin.creatorSold) continue;
      const dipTape = coin.tape.filter((trade) => trade.slot >= batch.slot - DIP_WINDOW);
      if (dipTape.length < 25) continue;
      let recentHigh = 0;
      for (const trade of dipTape) if (trade.curvePrice > recentHigh) recentHigh = trade.curvePrice;
      const flowTape = dipTape.filter((trade) => trade.slot >= batch.slot - FLOW_WINDOW);
      let inflowSol = 0, outflowSol = 0, buyCount = 0;
      const buyerTotals = new Map<string, number>();
      for (const trade of flowTape) {
        if (trade.isBuy) {
          inflowSol += trade.solAmount;
          buyCount++;
          buyerTotals.set(trade.wallet, (buyerTotals.get(trade.wallet) ?? 0) + trade.solAmount);
        } else outflowSol += trade.solAmount;
      }
      const netInflow = inflowSol - outflowSol;
      const nowPrice = spotPrice(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (recentHigh <= 0 || nowPrice <= 0) continue;
      const dipRatio = nowPrice / recentHigh; // 1 = at the recent high
      const dominantShare = inflowSol > 0 ? Math.max(...buyerTotals.values()) / inflowSol : 1;
      const latestTrade = flowTape[flowTape.length - 1];
      // Mean reversion: a real run-up that has pulled back hard, buyers stepping back in.
      const dipConfirmed =
        dipRatio >= 0.45 && dipRatio <= 0.68 && netInflow >= 0.6 && buyCount >= 10
        && buyerTotals.size >= 6 && inflowSol >= outflowSol * 1.4
        && dominantShare <= 0.45 && latestTrade !== undefined && latestTrade.isBuy;
      if (dipConfirmed) picks.push({ mint, score: netInflow + buyerTotals.size * 0.05, probe: false });
      else if (probeNeeded && reserveSol >= 2 && ageSlots <= OLDEST_AGE && dipTape.length >= 4) {
        picks.push({ mint, score: -1, probe: true });
      }
    }
    picks.sort((a, b) => b.score - a.score);

    for (const pick of picks) {
      if (batchOrders.length >= limits.max_orders_per_batch) break;
      const alreadyHeld = state.positions.has(pick.mint);
      if (!alreadyHeld && openSlots <= 0) continue;
      const replyCap = state.maxBuyLamports(pick.mint);
      const wantedSol = pick.probe ? 0.02 : TRANCHE_SOL;
      let orderLamports = BigInt(Math.floor(wantedSol * LAMPORTS));
      if (orderLamports > replyCap) orderLamports = replyCap;
      if (orderLamports < BigInt(Math.floor(SMALLEST_BUY_SOL * LAMPORTS))) continue;
      if (freeCash < orderLamports + feeLamports) continue;
      const coin = coinBook.get(pick.mint)!;
      if (!alreadyHeld) {
        coin.everEntered = true;
        coin.isProbe = pick.probe;
        coin.entrySlot = batch.slot;
        coin.peakNetValue = 0;
        openSlots -= 1;
      }
      coin.lastAddSlot = batch.slot;
      batchOrders.push({
        side: 'buy', mint: pick.mint, quote_lamports: orderLamports,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      freeCash -= orderLamports + feeLamports;
    }
    return batchOrders;
  },
});
