// Tide Scalper — a 1-minute cbBTC scalper for make.fun's BTC scalp race.
// Trend-riding design: the bot stays long while the fast EMA sits above
// the slow EMA and the slow EMA keeps rising, and steps aside only when
// the trend itself turns (fast EMA crosses back below slow EMA while the
// slow-EMA slope has gone negative) or a stop-loss trips. A dip-buy mode
// buys deep pullbacks under a rising slow EMA. Exits also carry a wide
// take-profit and a long time-stop as backstops.
// Why ride instead of scalp: a full-size round trip on this pool costs
// roughly 37 bps in fee, slippage and price impact, while a typical
// 1-minute bar moves only ~7 bps, so tight take-profits lose money net
// of costs on every trade and forced short holds just churn fees. The
// edge here is exposure to the trend, not per-bar noise.
// Speaks agent-fun/bars-replay/v1 through the vendored shim: the hello
// message opens the session, each batch carries one fresh bar plus the
// fills of the previous reply's orders and the account, and this bot
// answers every batch with exactly one reply echoing its seq.
// Pure function of the bars and hello.seed: no clock, no network, no RNG.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const PARAMS = {
  fastPeriod: 6,
  slowPeriod: 18,
  volWindow: 20,
  slopeLookback: 10,
  dipVolMult: 2.0,
  takeProfitPct: 0.05,
  stopLossPct: 0.02,
  timeStopBars: 1440,
  cooldownBars: 1,
  maxSlippageBps: 150,
};

const SYM = 'CBBTC';

interface Candle {
  open: number;
  high: number;
  low: number;
  close: number;
}

class TideScalper {
  private closes: number[] = [];
  private candles: Candle[] = [];
  private fastEma: number | null = null;
  private slowEma: number | null = null;
  private slowEmaTrail: number[] = [];
  private prevFast: number | null = null;
  private prevSlow: number | null = null;
  private entryMark: number | null = null;
  private heldBars: number = 0;
  private coolLeft: number = 0;
  private orderSeq: number = 0;
  private pendingBuyId: string | null = null;

  private emaAlpha(period: number): number {
    return 2 / (period + 1);
  }

  private feed(c: Candle): void {
    this.candles.push(c);
    this.closes.push(c.close);
    if (this.fastEma === null) {
      this.fastEma = c.close;
    } else {
      const k = this.emaAlpha(PARAMS.fastPeriod);
      this.fastEma = c.close * k + this.fastEma * (1 - k);
    }
    if (this.slowEma === null) {
      this.slowEma = c.close;
    } else {
      const k = this.emaAlpha(PARAMS.slowPeriod);
      this.slowEma = c.close * k + this.slowEma * (1 - k);
    }
    this.slowEmaTrail.push(this.slowEma);
  }

  private meanTrueRange(): number {
    const n = Math.min(PARAMS.volWindow, this.candles.length);
    if (n === 0) return 0;
    let sum = 0;
    for (let i = this.candles.length - n; i < this.candles.length; i++) {
      const c = this.candles[i];
      const prev = i > 0 ? this.candles[i - 1].close : c.close;
      const tr = Math.max(c.high - c.low, Math.abs(c.high - prev), Math.abs(c.low - prev));
      sum += tr;
    }
    return sum / n;
  }

  private slowSlope(): number {
    const trail = this.slowEmaTrail;
    const lb = PARAMS.slopeLookback;
    if (trail.length <= lb) return 0;
    return trail[trail.length - 1] - trail[trail.length - 1 - lb];
  }

  private nextId(): string {
    this.orderSeq += 1;
    return `t${this.orderSeq}`;
  }

  decide(state: BarsState, batch: Batch): OrderInput[] {
    // Learn the entry price from any buy fill reported on this batch.
    for (const fill of batch.fills) {
      if (fill.status === 'filled' && fill.side === 'buy' && fill.client_id === this.pendingBuyId) {
        this.entryMark = Number(fill.price);
        this.heldBars = 0;
        this.pendingBuyId = null;
      }
      if (fill.status === 'filled' && fill.side === 'sell') {
        this.entryMark = null;
        this.heldBars = 0;
        this.coolLeft = PARAMS.cooldownBars;
      }
    }

    const bar = batch.bars.find((b) => b.symbol === SYM);
    // Missing bar for this minute: carry state, send no orders.
    if (bar === undefined) return [];

    const candle: Candle = {
      open: Number(bar.o),
      high: Number(bar.h),
      low: Number(bar.l),
      close: Number(bar.c),
    };
    this.prevFast = this.fastEma;
    this.prevSlow = this.slowEma;
    this.feed(candle);

    const held = state.positions.get(SYM);
    const havePosition = held !== undefined && held.qty > 0n;
    const mark = candle.close;

    if (havePosition) {
      this.heldBars += 1;
      // Fallback entry mark from the position cost if no fill was seen.
      if (this.entryMark === null && held.cost > 0n) {
        const sym = state.hello.symbols.find((s) => s.symbol === SYM);
        if (sym !== undefined) {
          const scale = BigInt(sym.qty_scale + sym.price_scale - state.hello.capital.quote_scale);
          this.entryMark = Number(held.cost) * Number(10n ** scale) / Number(held.qty);
        }
      }
      const entry = this.entryMark;
      const fast = this.fastEma as number;
      const slow = this.slowEma as number;
      const slope = this.slowSlope();
      // Reversal only counts when the trend itself turned: fast EMA back
      // below slow EMA while the slow-EMA slope is negative. A bare cross
      // during chop is noise and exiting on it just churns fees.
      const trendTurned = this.prevFast !== null && this.prevSlow !== null
        && this.prevFast >= this.prevSlow && fast < slow && slope < 0;
      let exit = false;
      if (entry !== null) {
        if (mark >= entry * (1 + PARAMS.takeProfitPct)) exit = true;
        if (mark <= entry * (1 - PARAMS.stopLossPct)) exit = true;
      }
      if (trendTurned) exit = true;
      if (this.heldBars >= PARAMS.timeStopBars) exit = true;
      if (exit) {
        const id = this.nextId();
        return [{ side: 'sell', symbol: SYM, qty: held.qty, max_slippage_bps: PARAMS.maxSlippageBps, client_id: id }];
      }
      return [];
    }

    // Flat: only enter once warmed up, not warming up, and off cooldown.
    if (state.warmingUp) return [];
    if (this.coolLeft > 0) {
      this.coolLeft -= 1;
      return [];
    }
    if (this.closes.length < PARAMS.slowPeriod) return [];
    if (this.prevFast === null || this.prevSlow === null) return [];
    if (state.cash <= 0n) return [];

    const fast = this.fastEma as number;
    const slow = this.slowEma as number;
    const slope = this.slowSlope();
    const vol = this.meanTrueRange();
    // Momentum (level): ride while fast EMA is above slow EMA and the
    // slow EMA is rising. A cross-up lands here the next bar, and the
    // level form re-enters right after an exit while the trend persists.
    const momentum = fast > slow && slope >= 0;
    // Dip-buy: a deep pullback under a rising slow EMA.
    const dip = candle.close <= slow - PARAMS.dipVolMult * vol && slope > 0 && vol > 0;

    if (momentum || dip) {
      const id = this.nextId();
      this.pendingBuyId = id;
      return [{ side: 'buy', symbol: SYM, notional_quote_units: state.cash, max_slippage_bps: PARAMS.maxSlippageBps, client_id: id }];
    }
    return [];
  }
}

const scalper = new TideScalper();

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    try {
      return scalper.decide(state, batch);
    } catch {
      // Never crash the run: answer the batch with no orders.
      return [];
    }
  },
});
