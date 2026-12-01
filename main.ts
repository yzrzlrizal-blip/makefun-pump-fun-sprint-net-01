// Momentum Sniper — a pump.fun replay bot (agent-fun/replay/v2).
//
// Idea: most pump.fun curves die fast, but the ones real buyers pile into
// early keep running. This bot buys a small fixed stake in a fresh coin only
// after it proves early momentum (price up 12% from creation on at least 4
// trades, with enough real SOL behind it that the size cap allows a real
// round trip), then exits on a take-profit, a trailing stop once it runs,
// a stop-loss, or a stale timer. One buy per coin, at most 5 open at once,
// so the worst case is bounded and the book keeps recycling through the
// day's new coins.
//
// Prices are compared as exact bigint rationals (virtual quote reserves
// over virtual token reserves), never floats, and the bot reads no clock,
// no environment and no randomness, so two runs agree byte for byte.

import {
  LAMPORTS_PER_SOL,
  runBot,
  type Batch,
  type BotState,
  type BuyInput,
  type OrderInput,
  type SellInput,
} from './vendor/makefun-bot.ts';

// ------------------------------------------------------------------ tuning
/** SOL spent per buy (0.05 SOL), before the per-coin size cap. */
const STAKE_LAMPORTS = LAMPORTS_PER_SOL / 20n;
/** A round trip must be at least this big to count toward the guardrail. */
const MIN_BUY_LAMPORTS = LAMPORTS_PER_SOL / 100n;
/** Trades a coin needs before it can be bought. */
const MIN_TRADES = 4;
/** Buy once the price is this far above the creation price (12%). */
const BUY_RISE_NUM = 112n;
const BUY_RISE_DEN = 100n;
/** Take profit: sell at +50% over the buy price. */
const TAKE_PROFIT_NUM = 150n;
const TAKE_PROFIT_DEN = 100n;
/** Arm the trailing stop once the price is +25% over the buy price. */
const TRAIL_ARM_NUM = 125n;
const TRAIL_ARM_DEN = 100n;
/** Trailing stop: sell at 15% below the peak since the buy. */
const TRAIL_DROP_NUM = 85n;
const TRAIL_DROP_DEN = 100n;
/** Stop loss: sell at -35% under the buy price. */
const STOP_LOSS_NUM = 65n;
const STOP_LOSS_DEN = 100n;
/** Give up on a flat coin after this many slots (~3.3h at 0.4s/slot). */
const STALE_SLOTS = 30_000;
/** Slippage allowance on fills (10%). */
const BUY_SLIPPAGE_BPS = 1000;
const SELL_SLIPPAGE_BPS = 1000;

// ------------------------------------------------------------------ prices
/** A price as an exact rational: quote lamports per token. */
interface Price {
  num: bigint;
  den: bigint;
}

/** price >= ref * (num/den) — all bigint, no floats. */
function priceAtLeast(price: Price, ref: Price, num: bigint, den: bigint): boolean {
  return price.num * ref.den * den >= price.den * ref.num * num;
}

/** price <= ref * (num/den). */
function priceAtMost(price: Price, ref: Price, num: bigint, den: bigint): boolean {
  return price.num * ref.den * den <= price.den * ref.num * num;
}

/** Current mark price of a curve from its virtual reserves. */
function markPrice(state: BotState, mint: string): Price | null {
  const curve = state.curves.get(mint);
  if (curve === undefined || curve.complete) return null;
  if (curve.virtual_token_reserves <= 0n || curve.virtual_quote_reserves <= 0n) return null;
  return { num: curve.virtual_quote_reserves, den: curve.virtual_token_reserves };
}

// ------------------------------------------------------------------ memory
/** Creation price of each coin, captured from its CreateEvent. */
const createPrice = new Map<string, Price>();
/** Coins already decided (bought or passed on) — one shot per coin. */
const decided = new Set<string>();

interface Held {
  /** Buy price: SOL per token, fees included. */
  cost: Price;
  /** Best price seen since the buy. */
  peak: Price;
  /** Slot the buy was decided on. */
  buySlot: number;
  /** A sell is already in flight for this coin. */
  selling: boolean;
}

/** Open positions with their entry facts, by mint. */
const held = new Map<string, Held>();

// ------------------------------------------------------------------ bot
await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    // 1. Fold in the fills: learn our buy prices, forget closed positions.
    for (const fill of batch.fills) {
      if (fill.client_id.startsWith('_')) {
        // A harness close (complete / flatten / writeoff): position is gone.
        held.delete(fill.mint);
        continue;
      }
      if (fill.status !== 'filled') continue;
      if (fill.side === 'buy') {
        const tokens = BigInt(fill.token_amount);
        const spent = BigInt(fill.quote_lamports);
        if (tokens > 0n && spent > 0n) {
          const cost: Price = { num: spent, den: tokens };
          held.set(fill.mint, { cost, peak: cost, buySlot: fill.decided_slot, selling: false });
        }
      } else {
        held.delete(fill.mint);
      }
    }

    // 2. Learn creation prices from this batch's events.
    for (const event of batch.events) {
      if (event.event === 'CreateEvent') {
        const vt = BigInt(event.virtual_token_reserves);
        const vq = BigInt(event.virtual_quote_reserves);
        if (vt > 0n && vq > 0n && !createPrice.has(event.mint)) {
          createPrice.set(event.mint, { num: vq, den: vt });
        }
      }
      if (event.event === 'CompleteEvent') {
        held.delete(event.mint);
      }
    }

    const orders: OrderInput[] = [];
    const { caps } = state.hello;
    const txFee = state.txFeeLamports();
    let free = state.freeCashLamports();
    let slots = caps.max_open_positions - state.committedPositionCount();

    // 3. Sells first: free the position slots and the cash for new buys.
    for (const [mint, info] of held) {
      if (info.selling) continue;
      const holding = state.positions.get(mint);
      if (holding === undefined || holding.token_amount <= 0n) {
        held.delete(mint);
        continue;
      }
      const price = markPrice(state, mint);
      if (price === null) continue;
      if (priceAtLeast(price, info.peak, 1n, 1n)) info.peak = price;

      const takeProfit = priceAtLeast(price, info.cost, TAKE_PROFIT_NUM, TAKE_PROFIT_DEN);
      const armed = priceAtLeast(info.peak, info.cost, TRAIL_ARM_NUM, TRAIL_ARM_DEN);
      const trailedOff =
        armed && priceAtMost(price, info.peak, TRAIL_DROP_NUM, TRAIL_DROP_DEN);
      const stoppedOut = priceAtMost(price, info.cost, STOP_LOSS_NUM, STOP_LOSS_DEN);
      const stale =
        state.slot - info.buySlot > STALE_SLOTS &&
        !priceAtLeast(price, info.cost, 110n, 100n);

      if (takeProfit || trailedOff || stoppedOut || stale) {
        if (orders.length >= caps.max_orders_per_batch) break;
        const sell: SellInput = {
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        };
        orders.push(sell);
        info.selling = true;
      }
    }

    // 4. Buys: one shot per fresh coin with proven early momentum.
    for (const event of batch.events) {
      if (orders.length >= caps.max_orders_per_batch) break;
      if (slots <= 0) break;
      if (event.event !== 'TradeEvent' && event.event !== 'CreateEvent') continue;
      const mint = event.mint;
      if (decided.has(mint) || held.has(mint)) continue;
      const created = createPrice.get(mint);
      if (created === undefined) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) {
        decided.add(mint);
        continue;
      }
      if (curve.trades < MIN_TRADES) continue;
      const price = markPrice(state, mint);
      if (price === null) continue;
      if (!priceAtLeast(price, created, BUY_RISE_NUM, BUY_RISE_DEN)) continue;

      const cap = state.maxBuyLamports(mint);
      if (cap < MIN_BUY_LAMPORTS) continue;
      decided.add(mint);
      const amount = cap < STAKE_LAMPORTS ? cap : STAKE_LAMPORTS;
      if (free < amount + txFee) continue;
      const buy: BuyInput = {
        side: 'buy',
        mint,
        quote_lamports: amount,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      };
      orders.push(buy);
      free -= amount + txFee;
      slots -= 1;
    }

    return orders;
  },
});
