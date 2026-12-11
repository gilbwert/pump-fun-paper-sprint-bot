// Pump.fun paper-sprint strategy: flow-confirmed momentum entries on young
// bonding curves, fast asymmetric exits. Paper money only; the harness owns
// fills, fees and flattening. Deterministic: decisions use only batch data
// (hello / batch / orders / slot), never the clock or randomness.
//
// Why this shape (from the kit's dev window, 1,222 sampled coins): most
// curves do their violent move in the first minutes after creation, the
// median coin is already fading 5 minutes after its reserve first reaches
// a few SOL, yet the median coin also prints a +35% excursion inside that
// window. So the bot buys only when recent flow confirms the move (net buy
// volume, many distinct buyers, price near its short-window high, creator
// has not sold), sizes each order inside the 1%-of-reserve cap, adds only
// while the move holds, and exits with a hard stop, a trailing stop once
// in profit, a partial take-profit, a flow-reversal exit and a time stop.

import type { BotState, Batch, OrderInput } from './vendor/makefun-bot.ts';

export interface Params {
  stakeSol: number;        // target total spend per position
  minReserve: number;      // real SOL reserve needed before entry
  maxReserve: number;      // above this the curve is too mature to chase
  maxAgeSec: number;       // only young coins
  windowSec: number;       // flow window
  minBuyVol: number;       // SOL of buys inside the window
  minBuyShare: number;     // buyVol / (buyVol + sellVol)
  minBuyers: number;       // distinct buyers in window
  minMomentum: number;     // price gain over the window
  maxMomentum: number;     // do not chase a vertical candle
  minNearHigh: number;     // price / window high
  maxTopBuyerShare: number;
  buySlippageBps: number;
  stopMult: number;        // hard stop vs average entry price
  trailArmMult: number;    // peak/entry that arms the trailing stop
  trailMult: number;       // sell when price <= peak * trailMult
  takeProfitMult: number;  // partial take-profit trigger
  takeProfitShare: number; // fraction sold at take-profit
  maxHoldSec: number;      // time stop when not clearly winning
  hardHoldSec: number;     // absolute time stop
  addCooldownSec: number;
  maxAdds: number;
  reentryCooldownSec: number;
  maxEntriesPerMint: number;
  minAllBuyers: number;
  minCreatorBuySol: number;
  maxCreatorBuySol: number;
  minReserveNearPeak: number; // reserve / peak reserve seen
  flowExitMult: number;    // 0 disables the flow-reversal exit
  reserveCollapseMult: number; // 0 disables the reserve-collapse exit
  creatorExit: boolean;
}

export const DEFAULT_PARAMS: Params = {
  stakeSol: 0.45,
  minReserve: 1.5,
  maxReserve: 55,
  maxAgeSec: 1200,
  windowSec: 75,
  minBuyVol: 1.2,
  minBuyShare: 0.62,
  minBuyers: 4,
  minMomentum: 0.08,
  maxMomentum: 2.2,
  minNearHigh: 0.86,
  maxTopBuyerShare: 0.65,
  buySlippageBps: 1200,
  stopMult: 0.86,
  trailArmMult: 1.22,
  trailMult: 0.84,
  takeProfitMult: 1.5,
  takeProfitShare: 0.5,
  maxHoldSec: 600,
  hardHoldSec: 2100,
  addCooldownSec: 20,
  maxAdds: 3,
  reentryCooldownSec: 300,
  maxEntriesPerMint: 2,
  minAllBuyers: 0,
  minCreatorBuySol: 0,
  maxCreatorBuySol: 1e9,
  minReserveNearPeak: 0,
  flowExitMult: 1.6,
  reserveCollapseMult: 0.62,
  creatorExit: true,
};

interface TradeMark {
  sec: number;
  price: number;
  reserve: number;
  sol: number;
  isBuy: boolean;
  user: string;
}

interface MintInfo {
  createdSec: number | null;
  creator: string | null;
  creatorSoldSec: number;
  trades: TradeMark[];
  entries: number;
  lastExitSec: number;
  lastStopSec: number;
  allBuyers: Set<string>;
  creatorBuySol: number;
  peakReserve: number;
}

interface PositionInfo {
  entrySec: number;
  spentSol: number;
  peakPrice: number;
  peakReserve: number;
  tookProfit: boolean;
  adds: number;
  lastBuySec: number;
  firstPrice: number;
}

const LAMPORTS = 1_000_000_000;

function curvePrice(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  if (!c || c.virtual_token_reserves === 0n) return 0;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
}

function curveReserve(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  return c ? Number(c.real_quote_reserves) / LAMPORTS : 0;
}

export function createStrategy(params: Params) {
  const p = params;
  const mints = new Map<string, MintInfo>();
  const positions = new Map<string, PositionInfo>();
  let nowSec = 0;

  function info(mint: string): MintInfo {
    let m = mints.get(mint);
    if (!m) {
      m = {
        createdSec: null, creator: null, creatorSoldSec: -1,
        trades: [], entries: 0, lastExitSec: -1, lastStopSec: -1,
        allBuyers: new Set(), creatorBuySol: 0, peakReserve: 0,
      };
      mints.set(mint, m);
    }
    return m;
  }

  function flow(m: MintInfo, windowSec: number) {
    const from = nowSec - windowSec;
    let buyVol = 0, sellVol = 0, high = 0, firstPrice = 0;
    const buyers = new Map<string, number>();
    for (const t of m.trades) {
      if (t.sec < from) continue;
      if (firstPrice === 0) firstPrice = t.price;
      if (t.price > high) high = t.price;
      if (t.isBuy) {
        buyVol += t.sol;
        buyers.set(t.user, (buyers.get(t.user) ?? 0) + t.sol);
      } else {
        sellVol += t.sol;
      }
    }
    let topBuyer = 0;
    for (const v of buyers.values()) if (v > topBuyer) topBuyer = v;
    return {
      buyVol, sellVol, high, firstPrice,
      buyers: buyers.size,
      topBuyerShare: buyVol > 0 ? topBuyer / buyVol : 1,
    };
  }

  function equitySol(state: BotState): number {
    let total = Number(state.cash) / LAMPORTS;
    for (const [mint, hold] of state.positions) {
      const c = state.curves.get(mint);
      if (!c) continue;
      const tokens = Number(hold.token_amount);
      const vq = Number(c.virtual_quote_reserves);
      const vt = Number(c.virtual_token_reserves);
      if (vt + tokens > 0) total += (tokens * vq) / (vt + tokens) / LAMPORTS;
    }
    return total;
  }

  function entryScore(state: BotState, mint: string): number {
    const m = info(mint);
    if (m.entries >= p.maxEntriesPerMint) return -1;
    if (m.creatorSoldSec >= 0) return -1;
    if (m.lastExitSec >= 0 && nowSec - m.lastExitSec < p.reentryCooldownSec) return -1;
    if (m.createdSec === null) return -1;
    const age = nowSec - m.createdSec;
    if (age < 0 || age > p.maxAgeSec) return -1;
    const reserve = curveReserve(state, mint);
    if (reserve < p.minReserve || reserve > p.maxReserve) return -1;
    if (m.allBuyers.size < p.minAllBuyers) return -1;
    if (m.creatorBuySol < p.minCreatorBuySol || m.creatorBuySol > p.maxCreatorBuySol) return -1;
    if (m.peakReserve > 0 && reserve / m.peakReserve < p.minReserveNearPeak) return -1;
    const price = curvePrice(state, mint);
    if (price <= 0) return -1;
    const f = flow(m, p.windowSec);
    if (f.buyVol < p.minBuyVol) return -1;
    const total = f.buyVol + f.sellVol;
    if (total <= 0 || f.buyVol / total < p.minBuyShare) return -1;
    if (f.buyers < p.minBuyers) return -1;
    if (f.topBuyerShare > p.maxTopBuyerShare) return -1;
    if (f.firstPrice <= 0 || f.high <= 0) return -1;
    const momentum = price / f.firstPrice - 1;
    if (momentum < p.minMomentum || momentum > p.maxMomentum) return -1;
    if (price / f.high < p.minNearHigh) return -1;
    // Rank mainly by reserve depth (deeper curves complete more often and
    // allow a meaningful stake under the 1% cap), then flow intensity.
    return Math.min(reserve, 60) / 60 + (f.buyVol / Math.max(reserve, 1)) * 0.5
      + Math.min(Math.max(momentum, 0), 1) * 0.25;
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      // --- fold this batch's events into per-mint memory ---
      const touched = new Set<string>();
      for (const e of batch.events) {
        const sec = Number(e.timestamp);
        if (Number.isFinite(sec) && sec > nowSec) nowSec = sec;
        const m = info(e.mint);
        touched.add(e.mint);
        if (e.event === 'CreateEvent') {
          m.createdSec = sec;
          m.creator = e.creator;
        } else if (e.event === 'TradeEvent') {
          if (m.creator === null) m.creator = e.creator;
          if (m.createdSec === null) m.createdSec = sec;
          const price = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
          m.trades.push({
            sec, price,
            reserve: Number(e.real_quote_reserves) / LAMPORTS,
            sol: Number(e.sol_amount) / LAMPORTS,
            isBuy: e.is_buy, user: e.user,
          });
          if (!e.is_buy && e.user === e.creator) m.creatorSoldSec = sec;
          if (e.is_buy) m.allBuyers.add(e.user);
          if (e.is_buy && e.user === e.creator) m.creatorBuySol += Number(e.sol_amount) / LAMPORTS;
          const rqNow = Number(e.real_quote_reserves) / LAMPORTS;
          if (rqNow > m.peakReserve) m.peakReserve = rqNow;
        }
      }
      // prune old trade marks (keep a little beyond the flow window)
      for (const mint of touched) {
        const m = info(mint);
        const cutoff = nowSec - Math.max(p.windowSec * 3, 300);
        let drop = 0;
        while (drop < m.trades.length && m.trades[drop].sec < cutoff) drop++;
        if (drop > 0) m.trades.splice(0, drop);
        if (m.trades.length > 400) m.trades.splice(0, m.trades.length - 400);
      }

      // --- fold fills into position memory ---
      for (const f of batch.fills) {
        const m = info(f.mint);
        if (f.status !== 'filled') continue;
        if (f.side === 'buy' && !f.client_id.startsWith('_')) {
          const spent = Number(f.quote_lamports) / LAMPORTS;
          const price = Number(f.token_amount) > 0
            ? Number(f.quote_lamports) / Number(f.token_amount) : 0;
          const existing = positions.get(f.mint);
          if (existing) {
            existing.spentSol += spent;
            existing.adds += 1;
            existing.lastBuySec = nowSec;
          } else {
            positions.set(f.mint, {
              entrySec: nowSec, spentSol: spent,
              peakPrice: price, peakReserve: curveReserve(state, f.mint),
              tookProfit: false, adds: 0, lastBuySec: nowSec, firstPrice: price,
            });
            m.entries += 1;
          }
        } else if (f.side === 'sell') {
          if (!state.positions.has(f.mint)) {
            positions.delete(f.mint);
            m.lastExitSec = nowSec;
          }
        }
      }
      // forget positions the harness closed (completion / flatten)
      for (const mint of [...positions.keys()]) {
        if (!state.positions.has(mint)) {
          positions.delete(mint);
          info(mint).lastExitSec = nowSec;
        }
      }

      const orders: OrderInput[] = [];
      const maxOrders = state.hello.caps.max_orders_per_batch;
      const pendingSell = new Set<string>();
      const pendingBuy = new Set<string>();
      for (const pend of state.pending.values()) {
        if (pend.order.side === 'sell') pendingSell.add(pend.order.mint);
        else pendingBuy.add(pend.order.mint);
      }

      // --- exits first: they free slots and cap losses ---
      for (const [mint, hold] of state.positions) {
        if (orders.length >= maxOrders) break;
        if (pendingSell.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        const pos = positions.get(mint);
        if (!pos) continue;
        const price = curvePrice(state, mint);
        const reserve = curveReserve(state, mint);
        if (price > pos.peakPrice) pos.peakPrice = price;
        if (reserve > pos.peakReserve) pos.peakReserve = reserve;
        const avgEntry = Number(hold.token_amount) > 0
          ? Number(hold.cost_lamports) / Number(hold.token_amount) : price;
        const m = info(mint);
        const heldSec = nowSec - pos.entrySec;
        const f = flow(m, 60);
        let sellAll = false;
        let slippage = 3000;
        if (p.creatorExit && m.creatorSoldSec > pos.entrySec) { sellAll = true; slippage = 8000; }
        else if (price <= avgEntry * p.stopMult) { sellAll = true; slippage = 8000; m.lastStopSec = nowSec; }
        else if (pos.peakPrice >= avgEntry * p.trailArmMult && price <= pos.peakPrice * p.trailMult) sellAll = true;
        else if (p.flowExitMult > 0 && f.sellVol > p.flowExitMult * f.buyVol && f.sellVol > 0.08 * Math.max(reserve, 1) && price < pos.peakPrice * 0.93) sellAll = true;
        else if (p.reserveCollapseMult > 0 && pos.peakReserve > 0 && reserve < pos.peakReserve * p.reserveCollapseMult && price < avgEntry * 1.05) sellAll = true;
        else if (heldSec > p.hardHoldSec) sellAll = true;
        else if (heldSec > p.maxHoldSec && price < avgEntry * 1.10) sellAll = true;

        if (sellAll) {
          orders.push({
            side: 'sell', mint,
            token_amount: hold.token_amount,
            max_slippage_bps: slippage,
          });
          continue;
        }
        if (!pos.tookProfit && price >= avgEntry * p.takeProfitMult) {
          const part = (hold.token_amount * BigInt(Math.round(p.takeProfitShare * 100))) / 100n;
          if (part > 0n) {
            pos.tookProfit = true;
            orders.push({ side: 'sell', mint, token_amount: part, max_slippage_bps: 2000 });
          }
        }
      }

      // --- risk guard: shrink, then stop, as equity falls ---
      const equity = equitySol(state);
      const capital = Number(state.hello.capital.lamports) / LAMPORTS;
      if (equity < capital * 0.60) return orders;
      const stakeScale = equity < capital * 0.78 ? 0.5 : 1;
      const targetStake = p.stakeSol * stakeScale;

      // --- add to confirmed positions while the move holds ---
      for (const [mint, hold] of state.positions) {
        if (orders.length >= maxOrders) break;
        const pos = positions.get(mint);
        if (!pos || pendingBuy.has(mint) || pendingSell.has(mint)) continue;
        if (pos.adds >= p.maxAdds || pos.spentSol >= targetStake) continue;
        if (nowSec - pos.lastBuySec < p.addCooldownSec) continue;
        const price = curvePrice(state, mint);
        if (price < pos.firstPrice * 0.98) continue;
        const m = info(mint);
        if (m.creatorSoldSec > pos.entrySec) continue;
        const f = flow(m, 60);
        if (f.buyVol <= f.sellVol) continue;
        const cap = state.maxBuyLamports(mint);
        const want = BigInt(Math.floor((targetStake - pos.spentSol) * LAMPORTS));
        const amount = cap < want ? cap : want;
        if (amount < 10_000_000n) continue;
        if (state.freeCashLamports() < amount + state.txFeeLamports()) continue;
        orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: p.buySlippageBps });
        pendingBuy.add(mint);
      }

      // --- fresh entries, best flow first ---
      let slots = state.hello.caps.max_open_positions - state.committedPositionCount();
      if (slots > 0 && orders.length < maxOrders) {
        const candidates: { mint: string; score: number }[] = [];
        for (const mint of touched) {
          if (state.positions.has(mint) || pendingBuy.has(mint)) continue;
          const score = entryScore(state, mint);
          if (score > 0) candidates.push({ mint, score });
        }
        candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
        for (const cand of candidates) {
          if (slots <= 0 || orders.length >= maxOrders) break;
          const cap = state.maxBuyLamports(cand.mint);
          const want = BigInt(Math.floor(targetStake * LAMPORTS));
          const amount = cap < want ? cap : want;
          if (amount < 10_000_000n) continue;
          if (state.freeCashLamports() < amount + state.txFeeLamports()) continue;
          orders.push({
            side: 'buy', mint: cand.mint,
            quote_lamports: amount, max_slippage_bps: p.buySlippageBps,
          });
          slots -= 1;
        }
      }
      return orders;
    },
  };
}
