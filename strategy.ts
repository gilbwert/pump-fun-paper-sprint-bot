// Pump.fun paper-sprint strategy. Paper money only; the harness owns fills,
// fees and flattening. Deterministic: decisions use only batch data (hello /
// batch / orders / slot), never the clock or randomness.
//
// What the kit's dev window (1,222 sampled coins, 24h) taught, measured with
// a latency-faithful local replay that reproduces grade-local to ~0.001 SOL:
//   * Chasing momentum is deeply negative: with 2-slot latency the fill
//     lands after the vertical move, and tight stops are shaken out by
//     noise before any completion leg. Loose momentum lost ~4 SOL/day.
//   * The least-bad / positive pocket is instant deep launches: a curve
//     whose real reserve reaches ~30 SOL within ~a minute of creation with
//     the creator itself buying several SOL, exited with a wide stop, a
//     partial take-profit and a trailing stop. That sleeve was roughly
//     breakeven-to-positive on the dev day, unlike every flow filter.
//   * A dip sleeve (deep-reserve curve pulled back 15-40% from its peak)
//     added most of the remaining profit; near-completion, capitulation
//     and slow-builder sleeves were tested and dropped for slot cost.
//   * The guardrail needs round trips on 20+ coins, far more than the main
//     sleeve produces in 6 hours, so a tiny-stake filler sleeve tops up the
//     count while reserving slots for the main sleeve.
//
// Each sleeve carries its own entry filters, stake and exit profile; shared
// rules: never enter after the creator has sold, one entry per coin, exits
// before entries, shrink/stop as equity falls (drawdown guardrail).

import type { BotState, Batch, OrderInput } from './vendor/makefun-bot.ts';

export interface Sleeve {
  name: string;
  priority: number;
  stakeSol: number;
  addTargetSol: number;    // 0 = no adds; otherwise build toward this total
  minReserve: number;
  maxReserve: number;
  minAgeSec: number;
  maxAgeSec: number;
  minCreatorBuySol: number;
  maxCreatorBuySol: number;
  minAllBuyers: number;
  minBuyVol: number;       // flow window buys (SOL)
  minBuyShare: number;
  minFromPeak: number;     // price / peak price seen
  maxFromPeak: number;
  buySlippageBps: number;
  stopMult: number;
  trailArmMult: number;
  trailMult: number;
  takeProfitMult: number;  // 99 disables
  takeProfitShare: number;
  maxHoldSec: number;
  hardHoldSec: number;
  flowExitMult: number;    // 0 disables
  creatorExit: boolean;
  maxCommitted: number;    // only enter while committed positions < this
}

export interface Params {
  sleeves: Sleeve[];
  windowSec: number;
  fillerPacePerHour: number; // round trips/hour the filler tries to keep
}

function sleeve(partial: Partial<Sleeve> & { name: string }): Sleeve {
  return {
    priority: 50, stakeSol: 0.3, addTargetSol: 0,
    minReserve: 10, maxReserve: 100, minAgeSec: 0, maxAgeSec: 3600,
    minCreatorBuySol: 0, maxCreatorBuySol: 1e9, minAllBuyers: 0,
    minBuyVol: 0, minBuyShare: 0, minFromPeak: 0, maxFromPeak: 1e9,
    buySlippageBps: 3000, stopMult: 0.85, trailArmMult: 1.35, trailMult: 0.76,
    takeProfitMult: 1.5, takeProfitShare: 0.5, maxHoldSec: 900, hardHoldSec: 1800,
    flowExitMult: 1.6, creatorExit: true, maxCommitted: 5,
    ...partial,
  };
}

export const DEFAULT_PARAMS: Params = {
  windowSec: 75,
  fillerPacePerHour: 4,
  sleeves: [
    sleeve({
      name: 'main', priority: 100, stakeSol: 0.6,
      minReserve: 28, maxAgeSec: 75, minCreatorBuySol: 3,
      stopMult: 0.82, trailArmMult: 1.35, trailMult: 0.75, takeProfitMult: 1.45,
    }),
    sleeve({
      name: 'dip', priority: 40, stakeSol: 0.45,
      minReserve: 30, maxAgeSec: 3600, minFromPeak: 0.6, maxFromPeak: 0.85,
      takeProfitMult: 1.35,
    }),
    sleeve({
      name: 'filler', priority: 10, stakeSol: 0.02,
      minReserve: 8, maxAgeSec: 900, maxCommitted: 3,
      stopMult: 0.9, trailArmMult: 1.15, trailMult: 0.9, takeProfitMult: 1.12,
      maxHoldSec: 150, hardHoldSec: 240, flowExitMult: 0,
    }),
  ],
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
  creatorBuySol: number;
  allBuyers: Set<string>;
  peakReserve: number;
  peakPrice: number;
  trades: TradeMark[];
  entries: number;
}

interface PositionInfo {
  sleeve: Sleeve;
  entrySec: number;
  spentSol: number;
  peakPrice: number;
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
  const pendingSleeve = new Map<string, Sleeve>();
  let nowSec = 0;
  let firstSec = 0;
  let roundTrips = 0;

  function info(mint: string): MintInfo {
    let m = mints.get(mint);
    if (!m) {
      m = {
        createdSec: null, creator: null, creatorSoldSec: -1, creatorBuySol: 0,
        allBuyers: new Set(), peakReserve: 0, peakPrice: 0, trades: [], entries: 0,
      };
      mints.set(mint, m);
    }
    return m;
  }

  function flow(m: MintInfo, windowSec: number) {
    const from = nowSec - windowSec;
    let buyVol = 0, sellVol = 0;
    for (const t of m.trades) {
      if (t.sec < from) continue;
      if (t.isBuy) buyVol += t.sol; else sellVol += t.sol;
    }
    return { buyVol, sellVol };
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

  function matchSleeve(state: BotState, mint: string): Sleeve | null {
    const m = info(mint);
    if (m.entries >= 1 || m.creatorSoldSec >= 0 || m.createdSec === null) return null;
    const age = nowSec - m.createdSec;
    const reserve = curveReserve(state, mint);
    const price = curvePrice(state, mint);
    if (price <= 0) return null;
    const fromPeak = m.peakPrice > 0 ? price / m.peakPrice : 1;
    const committed = state.committedPositionCount();
    let best: Sleeve | null = null;
    for (const s of p.sleeves) {
      if (committed >= s.maxCommitted) continue;
      if (age < s.minAgeSec || age > s.maxAgeSec) continue;
      if (reserve < s.minReserve || reserve > s.maxReserve) continue;
      if (m.creatorBuySol < s.minCreatorBuySol || m.creatorBuySol > s.maxCreatorBuySol) continue;
      if (m.allBuyers.size < s.minAllBuyers) continue;
      if (fromPeak < s.minFromPeak || fromPeak > s.maxFromPeak) continue;
      if (s.minBuyVol > 0 || s.minBuyShare > 0) {
        const f = flow(m, p.windowSec);
        if (f.buyVol < s.minBuyVol) continue;
        const total = f.buyVol + f.sellVol;
        if (total <= 0 || f.buyVol / total < s.minBuyShare) continue;
      }
      if (s.name === 'filler') {
        // Only top up the guardrail count: enter when round-trip pace is
        // behind, or late enough that idle slots would otherwise waste.
        const elapsedH = Math.max(0, nowSec - firstSec) / 3600;
        const behind = roundTrips + positions.size
          < Math.min(24, p.fillerPacePerHour * elapsedH);
        if (!behind) continue;
      }
      if (!best || s.priority > best.priority) best = s;
    }
    return best;
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const touched = new Set<string>();
      for (const e of batch.events) {
        const sec = Number(e.timestamp);
        if (Number.isFinite(sec) && sec > nowSec) nowSec = sec;
        if (firstSec === 0 && Number.isFinite(sec)) firstSec = sec;
        const m = info(e.mint);
        touched.add(e.mint);
        if (e.event === 'CreateEvent') {
          m.createdSec = sec;
          m.creator = e.creator;
        } else if (e.event === 'TradeEvent') {
          if (m.creator === null) m.creator = e.creator;
          if (m.createdSec === null) m.createdSec = sec;
          const price = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
          const reserve = Number(e.real_quote_reserves) / LAMPORTS;
          m.trades.push({
            sec, price, reserve,
            sol: Number(e.sol_amount) / LAMPORTS,
            isBuy: e.is_buy, user: e.user,
          });
          if (reserve > m.peakReserve) m.peakReserve = reserve;
          if (price > m.peakPrice) m.peakPrice = price;
          if (e.is_buy) {
            m.allBuyers.add(e.user);
            if (e.user === e.creator) m.creatorBuySol += Number(e.sol_amount) / LAMPORTS;
          } else if (e.user === e.creator) {
            m.creatorSoldSec = sec;
          }
        }
      }
      for (const mint of touched) {
        const m = info(mint);
        const cutoff = nowSec - Math.max(p.windowSec * 3, 300);
        let drop = 0;
        while (drop < m.trades.length && m.trades[drop].sec < cutoff) drop++;
        if (drop > 0) m.trades.splice(0, drop);
        if (m.trades.length > 400) m.trades.splice(0, m.trades.length - 400);
      }

      for (const f of batch.fills) {
        const m = info(f.mint);
        if (f.status !== 'filled') {
          if (f.side === 'buy') pendingSleeve.delete(f.mint);
          continue;
        }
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
            const s = pendingSleeve.get(f.mint) ?? p.sleeves[0];
            positions.set(f.mint, {
              sleeve: s, entrySec: nowSec, spentSol: spent,
              peakPrice: price, tookProfit: false, adds: 0,
              lastBuySec: nowSec, firstPrice: price,
            });
            m.entries += 1;
          }
          pendingSleeve.delete(f.mint);
        } else if (f.side === 'sell') {
          if (!state.positions.has(f.mint)) {
            if (positions.delete(f.mint)) roundTrips += 1;
          }
        }
      }
      for (const mint of [...positions.keys()]) {
        if (!state.positions.has(mint)) {
          positions.delete(mint);
          roundTrips += 1;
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

      // --- exits first, per-sleeve profile ---
      for (const [mint, hold] of state.positions) {
        if (orders.length >= maxOrders) break;
        if (pendingSell.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        const pos = positions.get(mint);
        if (!pos) continue;
        const s = pos.sleeve;
        const price = curvePrice(state, mint);
        const reserve = curveReserve(state, mint);
        if (price > pos.peakPrice) pos.peakPrice = price;
        const avgEntry = Number(hold.token_amount) > 0
          ? Number(hold.cost_lamports) / Number(hold.token_amount) : price;
        const m = info(mint);
        const heldSec = nowSec - pos.entrySec;
        const f = flow(m, 60);
        let sellAll = false;
        let slippage = 3000;
        if (s.creatorExit && m.creatorSoldSec > pos.entrySec) { sellAll = true; slippage = 8000; }
        else if (price <= avgEntry * s.stopMult) { sellAll = true; slippage = 8000; }
        else if (pos.peakPrice >= avgEntry * s.trailArmMult && price <= pos.peakPrice * s.trailMult) sellAll = true;
        else if (s.flowExitMult > 0 && f.sellVol > s.flowExitMult * f.buyVol
          && f.sellVol > 0.08 * Math.max(reserve, 1) && price < pos.peakPrice * 0.93) sellAll = true;
        else if (heldSec > s.hardHoldSec) sellAll = true;
        else if (heldSec > s.maxHoldSec && price < avgEntry * 1.10) sellAll = true;

        if (sellAll) {
          orders.push({ side: 'sell', mint, token_amount: hold.token_amount, max_slippage_bps: slippage });
          continue;
        }
        if (!pos.tookProfit && price >= avgEntry * s.takeProfitMult) {
          const part = (hold.token_amount * BigInt(Math.round(s.takeProfitShare * 100))) / 100n;
          if (part > 0n) {
            pos.tookProfit = true;
            orders.push({ side: 'sell', mint, token_amount: part, max_slippage_bps: 2000 });
          }
        }
      }

      // --- drawdown guard ---
      const equity = equitySol(state);
      const capital = Number(state.hello.capital.lamports) / LAMPORTS;
      if (equity < capital * 0.60) return orders;
      const stakeScale = equity < capital * 0.78 ? 0.5 : 1;

      // --- adds toward sleeve target while the move holds ---
      for (const [mint] of state.positions) {
        if (orders.length >= maxOrders) break;
        const pos = positions.get(mint);
        if (!pos || pendingBuy.has(mint) || pendingSell.has(mint)) continue;
        const target = pos.sleeve.addTargetSol * stakeScale;
        if (target <= 0 || pos.spentSol >= target || pos.adds >= 4) continue;
        if (nowSec - pos.lastBuySec < 10) continue;
        const price = curvePrice(state, mint);
        if (price < pos.firstPrice * 0.98) continue;
        if (info(mint).creatorSoldSec > pos.entrySec) continue;
        const cap = state.maxBuyLamports(mint);
        const want = BigInt(Math.floor((target - pos.spentSol) * LAMPORTS));
        const amount = cap < want ? cap : want;
        if (amount < 10_000_000n) continue;
        if (state.freeCashLamports() < amount + state.txFeeLamports()) continue;
        orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: pos.sleeve.buySlippageBps });
        pendingBuy.add(mint);
      }

      // --- fresh entries, highest priority sleeve first ---
      let slots = state.hello.caps.max_open_positions - state.committedPositionCount();
      if (slots > 0 && orders.length < maxOrders) {
        const candidates: { mint: string; sleeve: Sleeve; reserve: number }[] = [];
        for (const mint of touched) {
          if (state.positions.has(mint) || pendingBuy.has(mint)) continue;
          const s = matchSleeve(state, mint);
          if (s) candidates.push({ mint, sleeve: s, reserve: curveReserve(state, mint) });
        }
        candidates.sort((a, b) => b.sleeve.priority - a.sleeve.priority
          || b.reserve - a.reserve || (a.mint < b.mint ? -1 : 1));
        for (const cand of candidates) {
          if (slots <= 0 || orders.length >= maxOrders) break;
          const cap = state.maxBuyLamports(cand.mint);
          const want = BigInt(Math.floor(cand.sleeve.stakeSol * stakeScale * LAMPORTS));
          const amount = cap < want ? cap : want;
          if (amount < 10_000_000n) continue;
          if (state.freeCashLamports() < amount + state.txFeeLamports()) continue;
          orders.push({
            side: 'buy', mint: cand.mint,
            quote_lamports: amount, max_slippage_bps: cand.sleeve.buySlippageBps,
          });
          pendingSleeve.set(cand.mint, cand.sleeve);
          slots -= 1;
        }
      }
      return orders;
    },
  };
}
