// Clean Hourly Solana Paper Bot (Dec 22)
//
// Cash by default. Risk is taken only on confirmed dislocations: a symbol that
// has fallen well below its 24h high, sits under its fast EMA, and then closes
// up on the hour (a reclaim) earns a first tranche; a further leg down with
// another up close earns one add. A separate, tightly gated trend entry only
// fires when market breadth is broad and the move is strong but not stretched.
// Exits are volatility-scaled (take-profit, stop, trailing stop, stale and
// hard time stops), sizes halve in an 8% equity drawdown, and a small-scalp
// floor keeps the trade count honest if the main signals stay quiet.
//
// Deterministic: no clock, no environment, no randomness. Warm-up bars build
// history only. Orders decided on a bar fill at the next open per the harness.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

type Kind = 'dip' | 'trend' | 'scalp';

interface Series {
  closes: number[]; // USDC price per unit
  highs: number[];
  ema6: number;
  ema12: number;
  lastOpen: number;
  lastClose: number;
  prevClose: number;
}

interface Meta {
  kind: Kind;
  entryBar: number; // traded-bar index of first buy decision
  tranches: number;
  lastBuyPrice: number;
  peakPrice: number;
  tpHalfDone: boolean;
  pendingBuy: boolean;
  pendingSell: boolean; // full exit sent, fill not yet seen: keep meta until it lands
}

const MAX_HELD = 3;
const SYMBOL_CAP = 0.25; // 25% per-symbol cap (also enforced via weightRoom)

const series = new Map<string, Series>();
const metas = new Map<string, Meta>();
const scalpCooldownUntil = new Map<string, number>();
let peakEquity = 0;
let filledTrades = 0;

function priceOf(state: BarsState, symbol: string, raw: string): number {
  const info = state.symbols.get(symbol);
  const scale = info === undefined ? 0 : info.price_scale;
  return Number(BigInt(raw)) / 10 ** scale;
}

function dailyVol(s: Series): number {
  const closes = s.closes;
  const n = Math.min(closes.length - 1, 72);
  if (n < 8) return 0.05; // not enough history: assume 5% daily vol
  const rets: number[] = [];
  for (let i = closes.length - n; i < closes.length; i++) {
    const a = closes[i - 1]!;
    const b = closes[i]!;
    if (a > 0 && b > 0) rets.push(Math.log(b / a));
  }
  if (rets.length < 8) return 0.05;
  const mean = rets.reduce((x, y) => x + y, 0) / rets.length;
  const variance = rets.reduce((x, y) => x + (y - mean) ** 2, 0) / rets.length;
  return Math.sqrt(variance) * Math.sqrt(24);
}

function high24(s: Series): number {
  const from = Math.max(0, s.highs.length - 24);
  let h = 0;
  for (let i = from; i < s.highs.length; i++) h = Math.max(h, s.highs[i]!);
  return h;
}

function avgCostPrice(state: BarsState, symbol: string): number | null {
  const pos = state.positions.get(symbol);
  const info = state.symbols.get(symbol);
  if (pos === undefined || info === undefined || pos.qty === 0n) return null;
  const costUsdc = Number(pos.cost) / 10 ** state.hello.capital.quote_scale;
  const qtyUnits = Number(pos.qty) / 10 ** info.qty_scale;
  return qtyUnits > 0 ? costUsdc / qtyUnits : null;
}

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  const tradedBar = state.seq - state.warmupBars;

  // --- fold fills: count trades, reconcile pending-buy metadata -------------
  for (const fill of batch.fills) {
    if (fill.status === 'filled') {
      filledTrades++;
      const meta = metas.get(fill.symbol);
      if (meta !== undefined && fill.side === 'buy') meta.pendingBuy = false;
      if (meta !== undefined && fill.side === 'sell' && meta.pendingSell) {
        // The full exit landed. Only now drop the metadata (and start any
        // scalp cooldown), so a rejected exit never orphans a live position.
        if (meta.kind === 'scalp') scalpCooldownUntil.set(fill.symbol, tradedBar + 6);
        metas.delete(fill.symbol);
      }
    } else if (fill.side === 'sell') {
      const meta = metas.get(fill.symbol);
      if (meta !== undefined) meta.pendingSell = false; // exit refused: retry next bar
    } else if (fill.side === 'buy') {
      const meta = metas.get(fill.symbol);
      if (meta !== undefined && meta.pendingBuy) {
        meta.pendingBuy = false;
        meta.tranches = Math.max(0, meta.tranches - 1);
        if (meta.tranches === 0 && !state.positions.has(fill.symbol)) metas.delete(fill.symbol);
      }
    }
  }

  // --- fold bars into history (warm-up bars included, history only) --------
  for (const bar of batch.bars) {
    const close = priceOf(state, bar.symbol, bar.c);
    const open = priceOf(state, bar.symbol, bar.o);
    const high = priceOf(state, bar.symbol, bar.h);
    let s = series.get(bar.symbol);
    if (s === undefined) {
      s = { closes: [], highs: [], ema6: close, ema12: close, lastOpen: open, lastClose: close, prevClose: close };
      series.set(bar.symbol, s);
    }
    s.prevClose = s.lastClose;
    s.lastOpen = open;
    s.lastClose = close;
    s.closes.push(close);
    s.highs.push(high);
    if (s.closes.length > 200) {
      s.closes.splice(0, s.closes.length - 200);
      s.highs.splice(0, s.highs.length - 200);
    }
    const k6 = 2 / (6 + 1);
    const k12 = 2 / (12 + 1);
    s.ema6 += k6 * (close - s.ema6);
    s.ema12 += k12 * (close - s.ema12);
  }

  if (state.warmingUp) return [];

  const equity = Number(state.equity) / 10 ** state.hello.capital.quote_scale;
  if (equity > peakEquity) peakEquity = equity;
  const sizeFactor = peakEquity > 0 && equity <= peakEquity * 0.92 ? 0.5 : 1;

  const orders: OrderInput[] = [];
  const maxOrders = state.hello.caps.max_orders_per_bar;
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  const soldThisBar = new Set<string>();

  const pushSell = (symbol: string, fraction: number): boolean => {
    const pos = state.positions.get(symbol);
    if (pos === undefined || pos.qty === 0n || orders.length >= maxOrders) return false;
    let qty = (pos.qty * BigInt(Math.round(fraction * 1000))) / 1000n;
    if (qty === 0n) qty = pos.qty;
    if (qty > pos.qty) qty = pos.qty;
    orders.push({ side: 'sell', symbol, qty, max_slippage_bps: 250 });
    soldThisBar.add(symbol);
    if (fraction >= 1) {
      const meta = metas.get(symbol);
      if (meta !== undefined) meta.pendingSell = true;
    }
    return true;
  };

  // --- exits first ----------------------------------------------------------
  for (const symbol of [...state.positions.keys()].sort()) {
    const s = series.get(symbol);
    const cost = avgCostPrice(state, symbol);
    if (s === undefined || cost === null || cost <= 0) continue;
    let meta = metas.get(symbol);
    if (meta === undefined) {
      meta = { kind: 'dip', entryBar: tradedBar, tranches: 1, lastBuyPrice: cost, peakPrice: s.lastClose, tpHalfDone: false, pendingBuy: false, pendingSell: false };
      metas.set(symbol, meta);
    }
    if (meta.pendingSell) continue; // full exit already in flight
    if (s.lastClose > meta.peakPrice) meta.peakPrice = s.lastClose;
    const gain = s.lastClose / cost - 1;
    const heldBars = tradedBar - meta.entryBar;
    const vol = dailyVol(s);

    if (meta.kind === 'scalp') {
      if (gain >= 0.016 || gain <= -0.026 || heldBars >= 9) pushSell(symbol, 1);
      continue;
    }

    const stop = Math.max(0.055, 1.2 * vol);
    const tp = Math.max(0.05, 1.0 * vol);
    const trailArmed = meta.peakPrice / cost - 1 >= 0.04;
    const trailHit = trailArmed && s.lastClose <= meta.peakPrice * 0.97;

    if (heldBars >= 48 || gain <= -stop || trailHit || (heldBars >= 28 && gain <= 0.005)) {
      pushSell(symbol, 1);
    } else if (!meta.tpHalfDone && gain >= tp) {
      if (pushSell(symbol, 0.5)) meta.tpHalfDone = true;
    }
  }

  // --- entries --------------------------------------------------------------
  // Same-reply sells never fund buys: spend only from current cash.
  let cashLeft = state.cash;
  const heldCount = (): number => {
    const held = new Set<string>(state.positions.keys());
    for (const [symbol, meta] of metas) if (meta.pendingBuy) held.add(symbol);
    for (const o of orders) if (o.side === 'buy') held.add(o.symbol);
    return held.size;
  };

  const tryBuy = (symbol: string, fractionOfEquity: number, kind: Kind): boolean => {
    if (orders.length >= maxOrders || soldThisBar.has(symbol)) return false;
    const s = series.get(symbol);
    if (s === undefined) return false;
    const wantUsdc = equity * fractionOfEquity * sizeFactor;
    let notional = BigInt(Math.floor(wantUsdc * 10 ** state.hello.capital.quote_scale));
    const capRoom = BigInt(Math.floor(equity * SYMBOL_CAP * 10 ** state.hello.capital.quote_scale))
      - state.value(symbol, state.positions.get(symbol)?.qty ?? 0n);
    const room = state.weightRoom(symbol);
    if (notional > capRoom) notional = capRoom;
    if (notional > room) notional = room;
    if (notional > cashLeft) notional = cashLeft;
    if (notional < minNotional || notional <= 0n) return false;
    const impact = state.impactBps(symbol, notional);
    if (impact !== null && impact > 60n) return false; // pool too thin for this size
    orders.push({ side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: 150 });
    cashLeft -= notional;
    const existing = metas.get(symbol);
    if (existing === undefined) {
      metas.set(symbol, {
        kind, entryBar: tradedBar, tranches: 1,
        lastBuyPrice: s.lastClose, peakPrice: s.lastClose,
        tpHalfDone: false, pendingBuy: true, pendingSell: false,
      });
    } else {
      existing.tranches++;
      existing.lastBuyPrice = s.lastClose;
      existing.pendingBuy = true;
    }
    return true;
  };

  const symbols = [...series.keys()].sort();
  const upClose = (s: Series): boolean => s.lastClose > s.lastOpen;

  // Dip add-on: a held dip position down a further 3% with another up close.
  for (const symbol of symbols) {
    const meta = metas.get(symbol);
    const s = series.get(symbol)!;
    if (meta === undefined || meta.kind !== 'dip' || meta.tranches !== 1 || meta.pendingBuy || meta.pendingSell) continue;
    if (!state.positions.has(symbol) || soldThisBar.has(symbol)) continue;
    if (s.lastClose <= meta.lastBuyPrice * 0.97 && upClose(s)) tryBuy(symbol, 0.11, 'dip');
  }

  // Breadth for the trend gate: symbols trading above their EMA12.
  let breadth = 0;
  for (const symbol of symbols) {
    const s = series.get(symbol)!;
    if (s.closes.length >= 12 && s.lastClose > s.ema12) breadth++;
  }

  interface Candidate { symbol: string; score: number; fraction: number; kind: Kind }
  const candidates: Candidate[] = [];

  for (const symbol of symbols) {
    if (state.positions.has(symbol) || metas.has(symbol) || soldThisBar.has(symbol)) continue;
    const s = series.get(symbol)!;
    if (s.closes.length < 13) continue;
    const vol = dailyVol(s);

    // Dip tranche 1: vol-scaled dislocation below the 24h high, under EMA6,
    // closing up (reclaim) on the hour.
    const dipThreshold = Math.min(0.10, Math.max(0.04, 0.75 * vol));
    const belowHigh = 1 - s.lastClose / high24(s);
    if (belowHigh >= dipThreshold && s.lastClose < s.ema6 && upClose(s)) {
      candidates.push({ symbol, score: belowHigh, fraction: 0.15, kind: 'dip' });
      continue;
    }

    // Trend entry: broad breadth, strong-but-not-blow-off 12h return, not
    // stretched above EMA6, fast EMA above slow EMA.
    const ret12 = s.lastClose / s.closes[s.closes.length - 13]! - 1;
    if (
      breadth >= 5 &&
      ret12 >= 0.015 && ret12 <= 0.06 &&
      s.lastClose <= s.ema6 * 1.03 &&
      s.ema6 > s.ema12
    ) {
      candidates.push({ symbol, score: ret12, fraction: 0.20, kind: 'trend' });
    }
  }

  candidates.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
  for (const c of candidates) {
    if (heldCount() >= MAX_HELD) break;
    tryBuy(c.symbol, c.fraction, c.kind);
  }

  // Trade floor: from traded bar 48, if fewer than 8 trades are on the books,
  // take small EMA6-dislocation scalps until the floor is met.
  if (tradedBar >= 48 && filledTrades < 8 && heldCount() < MAX_HELD) {
    const scalps: Candidate[] = [];
    for (const symbol of symbols) {
      if (state.positions.has(symbol) || metas.has(symbol) || soldThisBar.has(symbol)) continue;
      if ((scalpCooldownUntil.get(symbol) ?? -1) > tradedBar) continue;
      const s = series.get(symbol)!;
      if (s.closes.length < 13) continue;
      const dislocation = 1 - s.lastClose / s.ema6;
      // The longer the floor stays unmet, the smaller the dislocation we
      // accept; a close above the previous close counts as a reclaim too.
      const minDislocation = tradedBar >= 120 ? 0.003 : 0.005;
      if (dislocation >= minDislocation && (upClose(s) || s.lastClose > s.prevClose)) {
        scalps.push({ symbol, score: dislocation, fraction: 0.07, kind: 'scalp' });
      }
    }
    scalps.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
    let opened = 0;
    for (const c of scalps) {
      if (heldCount() >= MAX_HELD) break;
      if (tryBuy(c.symbol, c.fraction, c.kind)) {
        opened++;
        if (opened >= (tradedBar >= 96 ? 2 : 1)) break;
      }
    }
  }

  return orders;
}

await runBars({ onBatch });
