// Clean Hourly Solana: conservative dip-tranche paper bot (bars-replay/v1).
// Cash by default. Buys only confirmed dips (or a broad-breadth trend add-on),
// in tranches, with volatility-scaled take-profit / stop / trailing exits.
// A late trade-floor scalp mode guarantees the minimum-trade guardrail.
// Deterministic: no clock, no randomness, no environment reads.
import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, OrderInput } from './vendor/makefun-bars.ts';

interface Hist {
  closes: number[];
  highs: number[];
  ema6: number;
  ema12: number;
  lastSeq: number;
}
interface Meta {
  kind: 'dip' | 'trend' | 'scalp';
  entryBar: number; // traded-bar index of the decision that opened it
  entry: number; // weighted decision-close of tranches (fill is next open)
  firstEntry: number;
  spent: number; // fraction-of-equity notionals, for weighting
  tranches: number;
  peak: number;
  tpDone: boolean;
  vol: number; // vol24 at entry
}

const hist = new Map<string, Hist>();
const meta = new Map<string, Meta>();
const pending = new Map<string, Meta>(); // buy sent, fill not yet seen
const cooldown = new Map<string, number>(); // symbol -> traded bar until which no re-entry
let peakEquity = 0;
let filledTrades = 0;
let sentOrders = 0;

function price(state: BarsState, symbol: string, raw: string): number {
  const s = state.symbols.get(symbol);
  return Number(raw) / 10 ** (s ? s.price_scale : 0);
}

function vol24(h: Hist): number {
  const c = h.closes;
  if (c.length < 8) return 0.04;
  const rets: number[] = [];
  for (let i = Math.max(1, c.length - 24); i < c.length; i++) {
    if (c[i - 1] > 0 && c[i] > 0) rets.push(Math.log(c[i] / c[i - 1]));
  }
  if (rets.length < 4) return 0.04;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const varr = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length;
  return Math.sqrt(varr) * Math.sqrt(24); // hourly sigma scaled to a day
}

function buyOrder(state: BarsState, symbol: string, frac: number, cashLeft: bigint): OrderInput | null {
  const equity = Number(state.equity);
  let notional = BigInt(Math.floor(equity * frac));
  const room = (state.weightRoom(symbol) * 98n) / 100n;
  if (notional > room) notional = room;
  const cashCap = (cashLeft * 98n) / 100n;
  if (notional > cashCap) notional = cashCap;
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  if (notional < minNotional * 2n) return null;
  const impact = state.impactBps(symbol, notional);
  if (impact !== null && impact > 200n) return null; // pool too thin for this size
  return { side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: 300 };
}

await runBars({
  onBatch(state, batch) {
    // ---- ingest bars / fills ---------------------------------------------
    for (const bar of batch.bars) {
      let h = hist.get(bar.symbol);
      if (!h) {
        h = { closes: [], highs: [], ema6: 0, ema12: 0, lastSeq: -1 };
        hist.set(bar.symbol, h);
      }
      if (h.lastSeq === batch.seq) continue;
      h.lastSeq = batch.seq;
      const c = price(state, bar.symbol, bar.c);
      const hi = price(state, bar.symbol, bar.h);
      if (!(c > 0)) continue;
      h.closes.push(c);
      h.highs.push(hi > 0 ? hi : c);
      if (h.closes.length > 96) { h.closes.shift(); h.highs.shift(); }
      h.ema6 = h.ema6 === 0 ? c : h.ema6 + (2 / 7) * (c - h.ema6);
      h.ema12 = h.ema12 === 0 ? c : h.ema12 + (2 / 13) * (c - h.ema12);
    }
    for (const f of batch.fills) {
      if (f.status === 'filled' && !f.client_id.startsWith('_')) filledTrades++;
    }
    const equityNow = Number(state.equity);
    if (equityNow > peakEquity) peakEquity = equityNow;
    const drawdown = peakEquity > 0 ? 1 - equityNow / peakEquity : 0;
    const sizeScale = drawdown >= 0.08 ? 0.5 : 1; // DD guard: halve size after 8% DD

    // Reconcile meta with actual positions (fills land one bar after orders).
    for (const [sym, m] of pending) {
      if (state.positions.has(sym)) { meta.set(sym, m); pending.delete(sym); }
    }
    for (const sym of [...meta.keys()]) {
      if (!state.positions.has(sym) && !pending.has(sym)) meta.delete(sym);
    }
    if (state.warmingUp) return [];
    const bar = batch.seq - state.warmupBars; // traded-bar index
    const orders: OrderInput[] = [];
    let cashLeft = state.cash;

    const closeOf = (sym: string): number => {
      const h = hist.get(sym);
      return h && h.closes.length ? h.closes[h.closes.length - 1] : 0;
    };

    // ---- exits ------------------------------------------------------------
    for (const [sym, pos] of state.positions) {
      const m = meta.get(sym);
      const c = closeOf(sym);
      if (!m || !(c > 0) || pos.qty === 0n) continue;
      if (c > m.peak) m.peak = c;
      const ret = c / m.entry - 1;
      const peakRet = m.peak / m.entry - 1;
      const held = bar - m.entryBar;
      let sellQty: bigint | null = null;
      if (m.kind === 'scalp') {
        if (ret >= 0.016 || ret <= -0.026 || held >= 9) sellQty = pos.qty;
      } else {
        const tp = Math.max(0.05, 1.0 * m.vol);
        const stop = Math.max(0.055, 1.2 * m.vol);
        if (ret <= -stop) sellQty = pos.qty;
        else if (peakRet >= 0.04 && c <= m.peak * 0.97) sellQty = pos.qty; // 3% trail
        else if (held >= 48) sellQty = pos.qty; // max hold
        else if (held >= 28 && peakRet < 0.02 && ret < 0.005) sellQty = pos.qty; // stale
        else if (!m.tpDone && ret >= tp) { sellQty = pos.qty / 2n; m.tpDone = true; }
      }
      if (sellQty !== null && sellQty > 0n) {
        orders.push({ side: 'sell', symbol: sym, qty: sellQty, max_slippage_bps: 400 });
        sentOrders++;
        if (sellQty === pos.qty) {
          meta.delete(sym);
          cooldown.set(sym, bar + (m.kind === 'scalp' ? 2 : 5));
        }
      }
    }
    const heldCount = () => new Set([...state.positions.keys(), ...pending.keys()]).size;

    const symbols = [...state.symbols.keys()].sort();
    const breadth = symbols.filter((s) => {
      const h = hist.get(s);
      return h && h.closes.length >= 12 && closeOf(s) > h.ema12;
    }).length;

    // ---- second dip tranche ------------------------------------------------
    for (const [sym, m] of meta) {
      if (m.kind !== 'dip' || m.tranches >= 2 || m.tpDone) continue;
      const h = hist.get(sym);
      const c = closeOf(sym);
      if (!h || h.closes.length < 2 || !(c > 0)) continue;
      const prev = h.closes[h.closes.length - 2];
      if (c <= m.firstEntry * 0.97 && c > prev) {
        const frac = 0.11 * sizeScale;
        const o = buyOrder(state, sym, frac, cashLeft);
        if (o && o.side === 'buy') {
          orders.push(o); sentOrders++;
          cashLeft -= BigInt(o.notional_quote_units);
          m.entry = (m.entry * m.spent + c * frac) / (m.spent + frac);
          m.spent += frac;
          m.tranches++;
        }
      }
    }

    // ---- entries -----------------------------------------------------------
    interface Cand { sym: string; score: number; kind: Meta['kind']; frac: number; vol: number }
    const cands: Cand[] = [];
    for (const sym of symbols) {
      if (state.positions.has(sym) || pending.has(sym)) continue;
      if ((cooldown.get(sym) ?? -1) > bar) continue;
      const h = hist.get(sym);
      if (!h || h.closes.length < 13) continue;
      const c = closeOf(sym);
      const prev = h.closes[h.closes.length - 2];
      if (!(c > 0) || !(prev > 0)) continue;
      const vol = vol24(h);
      // Dip tranche 1: deep enough vs 24h high (vol-scaled), below EMA6, reclaiming.
      if (h.closes.length >= 24) {
        const high24 = Math.max(...h.highs.slice(-24));
        const dd = 1 - c / high24;
        const need = Math.min(0.09, Math.max(0.04, 0.9 * vol));
        if (dd >= need && c < h.ema6 && c > prev) {
          cands.push({ sym, score: dd / Math.max(vol, 0.01), kind: 'dip', frac: 0.15, vol });
          continue;
        }
      }
      // Trend add-on: only in broad strength with real 12h momentum.
      const ret12 = c / h.closes[h.closes.length - 13] - 1;
      // Not extended: skip blow-off moves already >6% in 12h or >3% over EMA6.
      if (breadth >= 5 && ret12 >= 0.015 && ret12 <= 0.06 && c > h.ema6 && c <= h.ema6 * 1.03 && h.ema6 > h.ema12) {
        cands.push({ sym, score: ret12, kind: 'trend', frac: 0.20, vol });
      }
    }
    cands.sort((a, b) => b.score - a.score || (a.sym < b.sym ? -1 : 1));
    for (const cand of cands) {
      if (heldCount() >= 3) break;
      const frac = cand.frac * sizeScale;
      const o = buyOrder(state, cand.sym, frac, cashLeft);
      if (!o || o.side !== 'buy') continue;
      orders.push(o); sentOrders++;
      cashLeft -= BigInt(o.notional_quote_units);
      const c = closeOf(cand.sym);
      pending.set(cand.sym, {
        kind: cand.kind, entryBar: bar, entry: c, firstEntry: c,
        spent: frac, tranches: 1, peak: c, tpDone: false, vol: cand.vol,
      });
    }

    // ---- trade floor ---------------------------------------------------------
    // From traded bar 48, if the 8-trade guardrail is at risk, run small
    // EMA6-dislocation scalps (they exit on TP/stop/9 bars, 2 trades each).
    const tradesEst = filledTrades + Math.max(0, sentOrders - filledTrades);
    if (bar >= 48 && tradesEst < 8 && heldCount() < 3) {
      const needDisloc = bar >= 60 ? 0.003 : 0.008;
      const scalps: { sym: string; disloc: number; vol: number }[] = [];
      for (const sym of symbols) {
        if (state.positions.has(sym) || pending.has(sym)) continue;
        const h = hist.get(sym);
        if (!h || h.closes.length < 8) continue;
        const c = closeOf(sym);
        const prev = h.closes[h.closes.length - 2];
        const disloc = h.ema6 / c - 1;
        if (disloc >= needDisloc && c > prev) scalps.push({ sym, disloc, vol: vol24(h) });
      }
      scalps.sort((a, b) => b.disloc - a.disloc || (a.sym < b.sym ? -1 : 1));
      let opened = 0;
      for (const s of scalps) {
        if (opened >= 2 || heldCount() >= 3) break;
        if (tradesEst + opened * 2 >= 10) break;
        const frac = 0.07 * sizeScale;
        const o = buyOrder(state, s.sym, frac, cashLeft);
        if (!o || o.side !== 'buy') continue;
        orders.push(o); sentOrders++; opened++;
        cashLeft -= BigInt(o.notional_quote_units);
        const c = closeOf(s.sym);
        pending.set(s.sym, {
          kind: 'scalp', entryBar: bar, entry: c, firstEntry: c,
          spent: frac, tranches: 1, peak: c, tpDone: false, vol: s.vol,
        });
      }
    }
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
