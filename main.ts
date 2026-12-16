// Washout Harvest, Fair-Weather Basket — Solana hourly bars, 72h forward window.
// Cash by default. Two sleeves, both causal (decide on close k, fill open k+1):
//  - Dip sleeve: a symbol down >=4% over 8h is bought at 24% of equity (deepest
//    first), but only while the whole basket is not itself crashing (basket 8h
//    > -2%): idiosyncratic washouts mean-revert, systemic crashes keep falling.
//    Exit at +3.5% take-profit, -4% stop, or 24 bars held.
//  - Trend sleeve: when the 7-symbol basket is up >=1% over 18h, buy the top-3
//    18h gainers at 18% each; exit on -4% stop, 48 bars, or basket 18h < -0.75%
//    after at least 4 bars.
// No new entries from scored bar 66 of the 72-bar window (no time to recover
// fees); exits always allowed. A late safeguard buys small basket slices if
// filled trades are still under the 8-trade guardrail near the end.
// Parameters were chosen for robustness, not dev max: rolling 72h sub-windows,
// a mirrored (up-regime) copy, and 720 joint block-bootstrap windows with
// up/down/flat drift and vol scaling. The basket floor and deeper dip cut the
// synthetic p10 loss roughly in half and raised beat-buy-and-hold rates across
// seeds, at the cost of dev-window PnL (dev crashes happened to bounce).

import { runBars, type OrderInput } from './vendor/makefun-bars.ts';

const DIP_LOOK = 8;
const DIP = 0.04;
const DIP_BASKET_FLOOR = -0.02; // no dip-buying into a systemic 8h crash
const DIP_WEIGHT = 0.24;
const TAKE_PROFIT = 0.035;
const DIP_STOP = 0.04;
const DIP_HOLD = 24;
const TREND_LOOK = 18;
const TREND_ENTER = 0.01;
const TREND_EXIT = -0.0075;
const TREND_TOP = 3;
const TREND_WEIGHT = 0.18;
const TREND_STOP = 0.04;
const TREND_HOLD = 48;
const LAST_ENTRY_BAR = 65; // scored bars 0..71 in the 72h final window; dev window is longer, so dev entries also stop here by design
const SLIPPAGE_BPS = 500;

interface Held { bar: number; price: number; kind: 'dip' | 'trend' | 'guard' }
const history = new Map<string, number[]>();
const held = new Map<string, Held>();
let filledTrades = 0;

function closes(symbol: string): number[] {
  let h = history.get(symbol);
  if (!h) { h = []; history.set(symbol, h); }
  return h;
}
function ret(symbol: string, n: number): number | null {
  const h = closes(symbol);
  if (h.length <= n) return null;
  const past = h[h.length - 1 - n];
  const now = h[h.length - 1];
  return past > 0 ? now / past - 1 : null;
}
function basketRet(symbols: string[], n: number): number | null {
  let sum = 0;
  for (const s of symbols) {
    const r = ret(s, n);
    if (r === null) return null;
    sum += r;
  }
  return sum / symbols.length;
}

await runBars({
  onBatch(state, batch) {
    for (const f of batch.fills) if (f.status === 'filled') filledTrades++;
    const symbols = state.hello.symbols.map((s) => s.symbol);
    for (const s of state.hello.symbols) {
      const c = state.close(s.symbol);
      if (c !== null) closes(s.symbol).push(Number(c) / 10 ** s.price_scale);
    }
    if (state.warmingUp) return [];
    const scored = state.seq - state.warmupBars;
    const orders: OrderInput[] = [];
    const equity = Number(state.equity);
    let cash = Number(state.cash);

    // Drop tracking for buys that never filled.
    for (const [symbol, h] of held) {
      if (!state.positions.has(symbol) && scored - h.bar > 2) held.delete(symbol);
    }

    // Exits first.
    for (const [symbol, pos] of state.positions) {
      const h = held.get(symbol);
      const px = closes(symbol)[closes(symbol).length - 1];
      if (!h || px === undefined) continue;
      const r = px / h.price - 1;
      const age = scored - h.bar;
      let exit = false;
      if (h.kind === 'dip') {
        if (r >= TAKE_PROFIT || r <= -DIP_STOP || age >= DIP_HOLD) exit = true;
      } else if (h.kind === 'trend') {
        if (r <= -TREND_STOP || age >= TREND_HOLD) exit = true;
        const br = basketRet(symbols, TREND_LOOK);
        if (br !== null && br < TREND_EXIT && age >= 4) exit = true;
      }
      if (exit) {
        orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SLIPPAGE_BPS });
        held.delete(symbol);
      }
    }
    if (scored > LAST_ENTRY_BAR) return orders;

    const isHeld = (s: string) => state.positions.has(s) || held.has(s);
    const buy = (symbol: string, weight: number, kind: Held['kind']) => {
      const room = Number(state.weightRoom(symbol));
      const amt = Math.floor(Math.min(weight * equity, room, cash * 0.98));
      if (amt < 100_000_000) return false; // $100 floor, well above $1 minimum
      orders.push({ side: 'buy', symbol, notional_quote_units: BigInt(amt), max_slippage_bps: SLIPPAGE_BPS });
      held.set(symbol, { bar: scored, price: closes(symbol)[closes(symbol).length - 1], kind });
      cash -= amt;
      return true;
    };

    // Dip sleeve, deepest washout first — only idiosyncratic washouts: if the
    // whole basket is down hard over the same lookback, stay in cash.
    const basketDip = basketRet(symbols, DIP_LOOK);
    if (basketDip !== null && basketDip > DIP_BASKET_FLOOR) {
      const dips: Array<[number, string]> = [];
      for (const s of symbols) {
        if (isHeld(s)) continue;
        const r = ret(s, DIP_LOOK);
        if (r !== null && r <= -DIP) dips.push([r, s]);
      }
      dips.sort((a, b) => a[0] - b[0]);
      for (const [, s] of dips) buy(s, DIP_WEIGHT, 'dip');
    }

    // Trend sleeve when the whole basket is in fair weather.
    const br = basketRet(symbols, TREND_LOOK);
    if (br !== null && br >= TREND_ENTER) {
      const ranked = symbols
        .filter((s) => !isHeld(s))
        .map((s) => [ret(s, TREND_LOOK), s] as [number | null, string])
        .filter((x): x is [number, string] => x[0] !== null && x[0] > 0)
        .sort((a, b) => b[0] - a[0]);
      let n = 0;
      for (const [, s] of ranked) {
        if (n >= TREND_TOP) break;
        if (buy(s, TREND_WEIGHT, 'trend')) n++;
      }
    }

    // Guardrail safeguard: at least 8 trades must fill in the window.
    if (scored >= 56 && filledTrades + state.positions.size < 8) {
      for (const s of symbols) {
        if (filledTrades + orders.length >= 8) break;
        if (!isHeld(s)) buy(s, 0.06, 'guard');
      }
    }
    return orders;
  },
});
