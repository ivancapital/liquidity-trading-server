import type { Fill, Trade } from '../../../shared/backtest.js';
import { ScriptError } from '../../../../server/scripts/language.js';
import type { SeriesBar } from './market.js';

export type OrderSide = 'BUY' | 'SELL';
export type SimOrderType = 'LIMIT' | 'STOP_MARKET' | 'TAKE_PROFIT_MARKET';

/** Same fields as `LiquidityFuturesOrder`, which is what `open_order_info` reads. */
export interface SimOrder {
  orderId: string;
  symbol: string;
  status: 'NEW';
  type: SimOrderType;
  clientOrderId: string;
  price: number;
  stopPrice: number;
  originalSize: number;
  filledSize: number;
  side: OrderSide;
  updateTime: number;
  /** Trigger orders live in Binance's separate "algo" book (`cancel_order(..., isAlgo)`). */
  algo: boolean;
}

export interface SimPosition {
  side: OrderSide;
  size: number;
  entryPrice: number;
  updateTime: number;
}

interface OpenTrade {
  id: number;
  entryTs: number;
  entryBar: number;
  entryNotional: number;
  entryQty: number;
  exitNotional: number;
  exitQty: number;
  maxQty: number;
  gross: number;
  fees: number;
  fills: Fill[];
}

export interface AccountOptions {
  symbol: string;
  startBalance: number;
  leverage: number;
  feePct: number;
  slippagePct: number;
  log: (level: string, message: string) => void;
}

const EPS = 1e-9;
const opposite = (side: OrderSide): OrderSide => (side === 'BUY' ? 'SELL' : 'BUY');

/**
 * Simulated one-way futures account for a single symbol. Orders placed by the script fill at the close of
 * the bar the script runs on; resting orders are matched against the high / low of the following bars.
 */
export class SimAccount {
  balance: number;
  position: SimPosition | null = null;
  orders: SimOrder[] = [];
  readonly trades: Trade[] = [];
  /** Current price: the close of the bar the script is running on. */
  price = 0;
  /** Open time and index of the current bar; fills are stamped with it. */
  barTs = 0;
  barIndex = 0;
  liquidated = false;

  private open: OpenTrade | null = null;
  private nextOrderId = 1;
  private readonly feeRate: number;
  private readonly slipRate: number;

  constructor(private readonly o: AccountOptions) {
    this.balance = o.startBalance;
    this.feeRate = o.feePct / 100;
    this.slipRate = o.slippagePct / 100;
  }

  get leverage() {
    return this.o.leverage;
  }

  unrealized(price = this.price): number {
    const p = this.position;
    return p ? (price - p.entryPrice) * p.size * (p.side === 'BUY' ? 1 : -1) : 0;
  }

  equity(price = this.price): number {
    return this.balance + this.unrealized(price);
  }

  available(): number {
    const used = this.position ? (this.position.size * this.price) / this.o.leverage : 0;
    return Math.max(0, this.equity() - used);
  }

  /** A buy pays up, a sell receives less. */
  private slip(side: OrderSide, price: number): number {
    return price * (side === 'BUY' ? 1 + this.slipRate : 1 - this.slipRate);
  }

  // ---- orders placed by the script ----

  placeOrder(side: OrderSide, type: string, price: number, quantity: number): void {
    switch (type) {
      case 'MARKET':
        if (!(quantity > 0)) throw new ScriptError('order quantity must be above 0');
        this.fill(side, quantity, this.slip(side, this.price), 'market', false);
        return;

      case 'LIMIT': {
        if (!(quantity > 0)) throw new ScriptError('order quantity must be above 0');
        if (!(price > 0)) throw new ScriptError('limit order price must be above 0');
        // A limit through the market executes at once at the current price (never worse than the limit).
        if (side === 'BUY' ? price >= this.price : price <= this.price) {
          const taken = this.slip(side, this.price);
          this.fill(side, quantity, side === 'BUY' ? Math.min(price, taken) : Math.max(price, taken), 'limit', false);
          return;
        }
        this.addOrder(side, 'LIMIT', price, 0, quantity, false);
        return;
      }

      case 'STOP_MARKET':
      case 'TAKE_PROFIT_MARKET': {
        if (!(price > 0)) throw new ScriptError(`${type} trigger price must be above 0`);
        // stops trigger when the price moves against the position they protect, take profits the other way
        const below = (type === 'STOP_MARKET') === (side === 'SELL');
        if (below ? this.price <= price : this.price >= price)
          throw new ScriptError(`${type} ${side} at ${price} would trigger immediately (price ${this.price})`);
        // like the live server these are placed with closePosition, so they close the whole position
        this.addOrder(side, type, price, price, 0, true);
        return;
      }
    }

    throw new ScriptError(`order type '${type}' is not supported in a backtest (market, limit, stop_market and take_profit_market are)`);
  }

  private addOrder(side: OrderSide, type: SimOrderType, price: number, stopPrice: number, size: number, algo: boolean): void {
    this.orders.push({
      orderId: String(this.nextOrderId++),
      symbol: this.o.symbol,
      status: 'NEW',
      type,
      clientOrderId: '',
      price,
      stopPrice,
      originalSize: size,
      filledSize: 0,
      side,
      updateTime: this.barTs,
      algo,
    });
  }

  cancelOrder(orderId: string): void {
    this.orders = this.orders.filter((o) => o.orderId !== orderId);
  }

  cancelAll(algo: boolean): number {
    const before = this.orders.length;
    this.orders = this.orders.filter((o) => o.algo !== algo);
    return before - this.orders.length;
  }

  /** Reduce-only market close of (part of) the position. */
  closePosition(quantity: number, reason: string): void {
    const p = this.position;
    if (!p) return;
    const side = opposite(p.side);
    this.fill(side, quantity > 0 ? Math.min(quantity, p.size) : p.size, this.slip(side, this.price), reason, true);
  }

  // ---- bar processing ----

  /** Matches resting orders against a new bar, then moves the current price to its close. */
  processBar(bar: SeriesBar, index: number): void {
    this.barTs = bar.ts;
    this.barIndex = index;
    const alive = (o: SimOrder) => this.orders.includes(o);

    // 1. resting limit orders
    let addedByLimit = false;
    for (const o of this.orders.filter((x) => x.type === 'LIMIT')) {
      if (!alive(o)) continue;
      const hit = o.side === 'BUY' ? bar.low <= o.price : bar.high >= o.price;
      if (!hit) continue;
      this.cancelOrder(o.orderId);
      // a bar that opens beyond the limit fills at the open
      const price = o.side === 'BUY' ? Math.min(o.price, bar.open) : Math.max(o.price, bar.open);
      const sizeBefore = this.position?.side === o.side ? this.position.size : 0;
      try {
        this.fill(o.side, o.originalSize, price, 'limit', false);
      } catch (e) {
        this.o.log('WARNING', `limit order ${o.side} ${o.originalSize} @ ${o.price} was rejected when it filled: ${e instanceof Error ? e.message : e}`);
        continue;
      }
      if ((this.position?.side === o.side ? this.position.size : 0) > sizeBefore) addedByLimit = true;
    }

    // 2. stops before take profits: when one bar touches both, the stop is assumed to come first
    for (const type of ['STOP_MARKET', 'TAKE_PROFIT_MARKET'] as const) {
      // a position opened by a limit inside this bar may only be stopped in it; whether its target
      // was reached after the entry is unknown
      if (type === 'TAKE_PROFIT_MARKET' && addedByLimit) continue;
      for (const o of this.orders.filter((x) => x.type === type)) {
        if (!alive(o)) continue;
        const below = (type === 'STOP_MARKET') === (o.side === 'SELL');
        if (below ? bar.low > o.stopPrice : bar.high < o.stopPrice) continue;
        this.cancelOrder(o.orderId);
        const p = this.position;
        if (!p || p.side === o.side) {
          this.o.log('INFO', `${type} ${o.side} @ ${o.stopPrice} triggered without a position to close and expired`);
          continue;
        }
        const trigger = below ? Math.min(o.stopPrice, bar.open) : Math.max(o.stopPrice, bar.open);
        this.fill(o.side, p.size, this.slip(o.side, trigger), type === 'STOP_MARKET' ? 'stop' : 'take_profit', true);
      }
    }

    // 3. liquidation at the worst price of the bar
    const p = this.position;
    if (p) {
      const worst = p.side === 'BUY' ? bar.low : bar.high;
      if (this.equity(worst) <= 0) {
        this.o.log('ERROR', `account liquidated at ${worst}`);
        this.fill(opposite(p.side), p.size, worst, 'liquidation', true);
        this.balance = Math.max(0, this.balance);
        this.liquidated = true;
      }
    }

    this.price = bar.close;
  }

  // ---- fills ----

  private fill(side: OrderSide, quantity: number, price: number, reason: string, reduceOnly: boolean): void {
    let remaining = quantity;
    const closing = this.position && this.position.side !== side ? Math.min(remaining, this.position.size) : 0;
    const adding = reduceOnly ? 0 : remaining - closing;

    if (adding > EPS) {
      const sizeAfter = adding + (this.position && this.position.side === side ? this.position.size : 0);
      const required = (sizeAfter * price) / this.o.leverage;
      const equity = this.equity(price);
      if (required > equity + EPS)
        throw new ScriptError(
          `insufficient margin: ${side} ${quantity} @ ${price.toFixed(2)} needs ${required.toFixed(2)} USDT at ${this.o.leverage}x but the account equity is ${equity.toFixed(2)} USDT`,
        );
    }

    if (closing > EPS && this.position && this.open) {
      const p = this.position;
      const pnl = (price - p.entryPrice) * closing * (p.side === 'BUY' ? 1 : -1);
      const fee = price * closing * this.feeRate;
      this.balance += pnl - fee;
      this.open.exitNotional += price * closing;
      this.open.exitQty += closing;
      this.open.gross += pnl;
      this.open.fees += fee;
      this.open.fills.push({ ts: this.barTs, side, price, qty: closing, fee, pnl, reason });
      p.size -= closing;
      p.updateTime = this.barTs;
      remaining -= closing;
      if (p.size <= EPS) this.closeTrade(reason);
    }

    if (adding > EPS) {
      const fee = price * adding * this.feeRate;
      this.balance -= fee;
      if (!this.position) {
        this.position = { side, size: 0, entryPrice: price, updateTime: this.barTs };
        this.open = {
          id: this.trades.length + 1,
          entryTs: this.barTs,
          entryBar: this.barIndex,
          entryNotional: 0,
          entryQty: 0,
          exitNotional: 0,
          exitQty: 0,
          maxQty: 0,
          gross: 0,
          fees: 0,
          fills: [],
        };
      }
      const p = this.position;
      const t = this.open as OpenTrade;
      p.entryPrice = (p.entryPrice * p.size + price * adding) / (p.size + adding);
      p.size += adding;
      p.updateTime = this.barTs;
      t.entryNotional += price * adding;
      t.entryQty += adding;
      t.maxQty = Math.max(t.maxQty, p.size);
      t.fees += fee;
      t.fills.push({ ts: this.barTs, side, price, qty: adding, fee, pnl: 0, reason });
    }
  }

  private closeTrade(reason: string): void {
    const p = this.position;
    const t = this.open;
    if (!p || !t) return;
    const pnl = t.gross - t.fees;
    this.trades.push({
      id: t.id,
      side: p.side === 'BUY' ? 'long' : 'short',
      entryTs: t.entryTs,
      entryPrice: t.entryNotional / t.entryQty,
      exitTs: this.barTs,
      exitPrice: t.exitNotional / t.exitQty,
      qty: t.maxQty,
      pnl,
      fees: t.fees,
      returnPct: (pnl / t.entryNotional) * 100,
      barsHeld: this.barIndex - t.entryBar,
      exitReason: reason,
      balanceAfter: this.balance,
      fills: t.fills,
    });
    this.position = null;
    this.open = null;
    // close-position trigger orders expire with the position they protected
    this.orders = this.orders.filter((o) => !o.algo);
  }
}
