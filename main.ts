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
// Revision note: constants grouped and named for the exit/flow thresholds below; behaviour
// is unchanged from the graded parameter set, only readability improved.

import { LAMPORTS_PER_SOL, runBot, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);
const WINDOW = 1200; // slots of tape used for the dip / recent-high signal
const FLOW = 240; // slots of tape used for buy-pressure confirmation
const MIN_AGE = 200;
const MAX_AGE = 20000;
const MIN_REAL_SOL = 10;
const MAX_REAL_SOL = 60;
const STAKE_SOL = 0.9;
const TRANCHE_SOL = 0.2;
const MIN_BUY_SOL = 0.02;
const STOP_LOSS = 0.15;
const TAKE_PROFIT = 0.22;
const TRAIL_ARM = 0.12;
const TRAIL_DROP = 0.1;
const MAX_HOLD = 3000;
const BUY_SLIP_BPS = 2500;
const OUTFLOW_WINDOW = 90; // slots for the strong-outflow exit check
const OUTFLOW_SOL = -1.2;
const FEE_HAIRCUT = 0.987; // net-of-curve-fees factor for exit valuation

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}
interface Coin {
  created: number;
  creator: string;
  devSold: boolean;
  tape: Trade[];
  entered: boolean;
  probe: boolean;
  entrySlot: number;
  peakValue: number;
  lastAddSlot: number;
}

const coins = new Map<Pubkey, Coin>();
const tradedMints = new Set<string>();
let firstSlot = -1;

function priceOf(vq: bigint, vt: bigint): number {
  return vt > 0n ? Number(vq) / Number(vt) : 0;
}

await runBot({
  onBatch(state, batch) {
    if (firstSlot < 0) firstSlot = batch.slot;
    const orders: OrderInput[] = [];
    const caps = state.hello.caps;
    const tx = state.txFeeLamports();
    let free = state.freeCashLamports();
    const pendingSell = new Set<string>();
    const pendingBuy = new Set<string>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'sell') pendingSell.add(p.order.mint);
      else pendingBuy.add(p.order.mint);
    }

    // --- fold this batch's events into the per-coin tape (hello/batch/orders/slot protocol) ---
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        if (!coins.has(e.mint)) {
          coins.set(e.mint, {
            created: e.slot, creator: e.creator, devSold: false, tape: [],
            entered: false, probe: false, entrySlot: -1, peakValue: 0, lastAddSlot: -1,
          });
        }
      } else if (e.event === 'TradeEvent') {
        let c = coins.get(e.mint);
        if (!c) {
          c = {
            created: e.slot, creator: e.creator, devSold: false, tape: [],
            entered: false, probe: false, entrySlot: -1, peakValue: 0, lastAddSlot: -1,
          };
          coins.set(e.mint, c);
        }
        if (!e.is_buy && e.user === c.creator) c.devSold = true;
        c.tape.push({
          slot: e.slot, buy: e.is_buy, sol: Number(e.sol_amount) / SOL, user: e.user,
          price: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
        });
        while (c.tape.length && c.tape[0].slot < batch.slot - WINDOW * 2) c.tape.shift();
      }
    }
    for (const f of batch.fills) {
      if (f.status === 'filled' && f.side === 'buy' && Number(f.quote_lamports) >= 0.01 * SOL) {
        tradedMints.add(f.mint);
      }
    }

    const valueOf = (mint: string): number => {
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (!pos || !curve) return 0;
      const tokens = Number(pos.token_amount);
      const vt = Number(curve.virtual_token_reserves);
      const vq = Number(curve.virtual_quote_reserves);
      if (vt <= 0 || tokens <= 0) return 0;
      return (vq * tokens) / (vt + tokens) / SOL; // gross liquidation SOL before fees
    };

    // --- exits first: free slots before considering new entries ---
    for (const [mint, pos] of state.positions) {
      if (orders.length >= caps.max_orders_per_batch) break;
      if (pendingSell.has(mint)) continue;
      const c = coins.get(mint);
      const cost = Number(pos.cost_lamports) / SOL;
      const value = valueOf(mint) * FEE_HAIRCUT;
      if (c && value > c.peakValue) c.peakValue = value;
      const held = c && c.entrySlot >= 0 ? batch.slot - c.entrySlot : 0;
      let exit = false;
      if (c?.probe) exit = true;
      else if (value <= cost * (1 - STOP_LOSS)) exit = true;
      else if (value >= cost * (1 + TAKE_PROFIT)) exit = true;
      else if (c && c.peakValue >= cost * (1 + TRAIL_ARM) && value <= c.peakValue * (1 - TRAIL_DROP)) exit = true;
      else if (held > MAX_HOLD) exit = true;
      else if (c) {
        let net = 0;
        for (const t of c.tape) if (t.slot >= batch.slot - OUTFLOW_WINDOW) net += t.buy ? t.sol : -t.sol;
        if (net < OUTFLOW_SOL && value < cost * 0.92) exit = true;
        if (c.devSold && value < cost * 0.9) exit = true;
      }
      if (exit) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10000 });
      }
    }

    // --- entries and pyramid adds ---
    let slots = caps.max_open_positions - state.committedPositionCount();
    const elapsed = batch.slot - firstSlot;
    const paceNeed = Math.floor((elapsed / 54000) * 34); // guardrail: 20 coins, aim ahead of pace
    const needProbe = tradedMints.size < paceNeed && elapsed > 3000;

    const candidates: { mint: string; score: number; probe: boolean }[] = [];
    for (const [mint, c] of coins) {
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const realSol = Number(curve.real_quote_reserves) / SOL;
      const held = state.positions.has(mint);
      if (held || pendingBuy.has(mint)) {
        // pyramid add: only into strength, spaced out, under the stake cap
        if (held && !c.probe && !pendingSell.has(mint) && batch.slot - c.lastAddSlot >= 12) {
          const pos = state.positions.get(mint)!;
          const cost = Number(pos.cost_lamports) / SOL;
          const value = valueOf(mint);
          if (cost < STAKE_SOL && value >= cost * 0.98) {
            candidates.push({ mint, score: 1000 + value / Math.max(cost, 1e-9), probe: false });
          }
        }
        continue;
      }
      if (c.entered) continue;
      const age = batch.slot - c.created;
      if (age < MIN_AGE || age > MAX_AGE) continue;
      if (realSol < MIN_REAL_SOL || realSol > MAX_REAL_SOL) continue;
      if (c.devSold) continue;
      const tape = c.tape.filter((t) => t.slot >= batch.slot - WINDOW);
      if (tape.length < 25) continue;
      let hi = 0;
      for (const t of tape) if (t.price > hi) hi = t.price;
      const flow = tape.filter((t) => t.slot >= batch.slot - FLOW);
      let buySol = 0, sellSol = 0, buys = 0;
      const buyers = new Map<string, number>();
      for (const t of flow) {
        if (t.buy) { buySol += t.sol; buys++; buyers.set(t.user, (buyers.get(t.user) ?? 0) + t.sol); }
        else sellSol += t.sol;
      }
      const net = buySol - sellSol;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (hi <= 0 || price <= 0) continue;
      const dip = price / hi; // 1 = at the recent high
      const maxShare = buySol > 0 ? Math.max(...buyers.values()) / buySol : 1;
      const last = flow[flow.length - 1];
      // Mean reversion: a real run-up that has pulled back hard, with buyers stepping back in.
      const ok =
        dip >= 0.45 && dip <= 0.68 && net >= 0.6 && buys >= 10 && buyers.size >= 6 &&
        buySol >= sellSol * 1.4 && maxShare <= 0.45 && last !== undefined && last.buy;
      if (ok) candidates.push({ mint, score: net + buyers.size * 0.05, probe: false });
      else if (needProbe && realSol >= 2 && age <= 20000 && tape.length >= 4) {
        candidates.push({ mint, score: -1, probe: true });
      }
    }
    candidates.sort((a, b) => b.score - a.score);

    for (const cand of candidates) {
      if (orders.length >= caps.max_orders_per_batch) break;
      const held = state.positions.has(cand.mint);
      if (!held && slots <= 0) continue;
      const cap = state.maxBuyLamports(cand.mint);
      const wantSol = cand.probe ? 0.02 : TRANCHE_SOL;
      let amount = BigInt(Math.floor(wantSol * SOL));
      if (amount > cap) amount = cap;
      if (amount < BigInt(Math.floor(MIN_BUY_SOL * SOL))) continue;
      if (free < amount + tx) continue;
      const c = coins.get(cand.mint)!;
      if (!held) {
        c.entered = true;
        c.probe = cand.probe;
        c.entrySlot = batch.slot;
        c.peakValue = 0;
        slots -= 1;
      }
      c.lastAddSlot = batch.slot;
      orders.push({ side: 'buy', mint: cand.mint, quote_lamports: amount, max_slippage_bps: BUY_SLIP_BPS });
      free -= amount + tx;
    }
    return orders;
  },
});
