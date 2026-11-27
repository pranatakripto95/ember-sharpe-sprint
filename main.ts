// Ember Sharpe Sprint — paper bot for Pump.fun Sharpe Sprint (agent-fun/replay/v2).
//
// Why this bot is built for Sharpe, not for raw PnL:
//   The final window ranks by HOURLY Sharpe ratio: mean hourly return
//   divided by the standard deviation of hourly returns, with PnL > 0
//   only as a qualifier. One 5x runner followed by five -20% losers can
//   win a PnL race and still lose a Sharpe race, because the hourly
//   equity curve is jagged. Twelve variants were graded on the dev
//   window and on rebuilt stress copies of it; the lesson was sharp:
//   loose entries (peak +30%, any retrace) add coins that each lose
//   ~0.003 SOL, while a strict pullback entry is the only one whose
//   dev Sharpe came close to zero. So this bot trades FEW, PROVEN
//   coins at a moderate stake, with bounded exits:
//     * stake 0.05 SOL per coin (10 SOL paper capital, max 5 open),
//     * take profit at +35% and stop loss at -10%: the edge lives in
//       the fat tail of runners, and a short TP cuts that tail off
//       (a TP +12% variant graded Sharpe -0.32; TP +35% graded -0.02),
//     * a trailing exit that arms at +20% and sells on a 12% pullback
//       from the position peak, so a winner that turns is banked while
//       it is still a winner,
//     * a stall exit (900 slots under water) and a hard max-hold
//       (2400 slots below +15%) so no position squats on one of the 5
//       open slots while it bleeds slowly.
//
// Entry — only a proven coin, on a pullback:
//   * real reserve >= 20 SOL and >= 30 trades: the curve has real
//     liquidity and real activity behind it, not a fresh launch,
//   * buys are >= 55% of traded SOL: demand, not distribution,
//   * the coin has peaked >= +50% over its first-seen price, then
//     retraced to <= 85% of that peak: it proved it can run, and the
//     froth is out. (The strictest variant, retrace <= 80%, graded
//     Sharpe -0.021 on 71 coins; retrace <= 85% adds 13 coins for the
//     6h final window's 20-coin guardrail at Sharpe -0.084 — the
//     chosen trade-off, with the best stress median of the
//     high-trip variants.)
//   * one filled buy per mint, ever; a rejected/failed buy may retry
//     after 100 slots while the entry window (21600 slots) is open.
//
// The hello message sets the caps (max 5 open positions, max 16
// orders per batch, 2-slot latency). Every batch the bot answers
// with its orders for that slot, exits first so freed slots and
// cash can be reused by entries in the same batch.
//
// Costs: ~1.25% curve fees each way plus 0.000105 SOL tx per order,
// so a 0.05 SOL stake pays ~0.2% in tx fees per leg. Guardrail:
// >= 20 coins round-tripped at >= 0.01 SOL, max drawdown 50%
// (this bot's worst case per trade is bounded, so drawdown stays
// in single digits on dev: 1.8% for the final variant).
//
// Determinism: BigInt cross-multiplication only. No clock, no
// environment, no randomness — the two grading runs must agree
// byte for byte on their action logs.

import { runBot } from './vendor/makefun-bot.ts';
import type { BotState, BuyInput, OrderInput, SellInput } from './vendor/makefun-bot.ts';

// ---- tunables: one place, lamports / bps / slots ---------------------------
// V12: V3 exactly, except retrace loosened 80% -> 85%: the only
// change, to add trips for the 6h final window (V3's 71 dev trips
// project to ~18 final trips, just under the 20-coin guardrail).
// Peak >= +50%, reserve >= 20 SOL, >= 30 trades, buy share >= 55%
// stay strict; exits stay V3 (TP +35%, SL -10%, trail 88%).
const STAKE = 50_000_000n; // 0.05 SOL per coin
const MIN_BUY = 15_000_000n; // 0.015 SOL; guardrail needs >= 0.01
const MIN_RESERVE = 20_000_000_000n; // 20 SOL real reserve
const MIN_TRADES = 30;
const MIN_BUY_SHARE = 5_500; // buys >= 55% of traded SOL
const MIN_PEAK = 5_000; // peaked >= +50% vs first-seen price
const MAX_RETRACE = 8_500; // retraced to <= 85% of peak price
const MIN_BOUNCE = 0; // V12: no bounce requirement
const ENTRY_AGE = 21_600; // entry window, slots since creation
const RETRY_WAIT = 100; // slots before a failed buy may retry
const TAKE_PROFIT = 13_500; // sell at 135% of cost (+35%)
const STOP_LOSS = 9_000; // sell at 90% of cost (-10%)
const TRAIL_ARM = 12_000; // trailing arms at +20%
const TRAIL_KEEP = 8_800; // sell if value falls to 88% of position peak
const STALL_AFTER = 900; // slots under water before freeing the slot
const MAX_HOLD = 2_400; // slots; then exit unless already >= +15%
const BUY_SLIP = 3_000; // 30% slippage on buys (2-slot latency)
const SELL_SLIP = 10_000; // exits must execute

// ---- per-coin bookkeeping ---------------------------------------------------
interface CoinBook {
  born: number; // slot of first sight
  firstQ: bigint; // virtual SOL at first sight
  firstT: bigint; // virtual tokens at first sight
  buyVol: bigint; // SOL bought on this curve
  sellVol: bigint; // SOL sold on this curve
  filled: boolean; // a buy has filled for this mint
  retryAt: number; // earliest slot a failed buy may retry
  peakQ: bigint; // virtual SOL at highest price seen
  peakT: bigint; // virtual tokens at highest price seen
  troughQ: bigint; // virtual SOL at lowest price since the peak
  troughT: bigint; // virtual tokens at lowest price since the peak
  troughSet: boolean;
}

const book = new Map<string, CoinBook>();
// Best value/cost (bps) and first-seen slot per open position.
const bestBps = new Map<string, bigint>();
const openedAt = new Map<string, number>();

/** Price of (q, t) relative to (rq, rt), in bps above 10000. Negative when down. */
function relBps(q: bigint, t: bigint, rq: bigint, rt: bigint): bigint {
  if (rq <= 0n || rt <= 0n || t <= 0n) return 0n;
  return (q * rt * 10_000n) / (rq * t) - 10_000n;
}

/** Mark value of `tokens` at current virtual reserves, in lamports. */
function valueNow(tokens: bigint, vQ: bigint, vT: bigint): bigint {
  if (vT <= 0n || tokens <= 0n) return 0n;
  return (tokens * vQ) / vT;
}

/** Is price (q, t) above price (rq, rt)? Cross-multiplied, no division. */
function priceAbove(q: bigint, t: bigint, rq: bigint, rt: bigint): boolean {
  return q * rt > rq * t;
}

function freshBook(slot: number, q: bigint, t: bigint): CoinBook {
  return {
    born: slot, firstQ: q, firstT: t, buyVol: 0n, sellVol: 0n,
    filled: false, retryAt: 0, peakQ: q, peakT: t,
    troughQ: q, troughT: t, troughSet: false,
  };
}

await runBot({
  onBatch(state: BotState, batch): OrderInput[] {
    // --- fills: a buy counts only when it fills ---------------------------
    for (const f of batch.fills) {
      const b = book.get(f.mint);
      if (b === undefined) continue;
      if (f.side === 'buy' && f.status === 'filled') b.filled = true;
      if (f.side === 'buy' && f.status !== 'filled') b.retryAt = state.slot + RETRY_WAIT;
    }

    // --- events: update each coin's tape ----------------------------------
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        if (!book.has(e.mint)) {
          book.set(e.mint, freshBook(e.slot, BigInt(e.virtual_sol_reserves), BigInt(e.virtual_token_reserves)));
        }
      } else if (e.event === 'TradeEvent') {
        let b = book.get(e.mint);
        const q = BigInt(e.virtual_sol_reserves);
        const t = BigInt(e.virtual_token_reserves);
        if (b === undefined) {
          b = freshBook(e.slot, q, t);
          book.set(e.mint, b);
        }
        const vol = BigInt(e.sol_amount);
        if (e.is_buy) b.buyVol += vol; else b.sellVol += vol;
        if (priceAbove(q, t, b.peakQ, b.peakT)) {
          // New peak: the trough restarts from here.
          b.peakQ = q; b.peakT = t;
          b.troughQ = q; b.troughT = t; b.troughSet = true;
        } else if (b.troughSet && !priceAbove(q, t, b.troughQ, b.troughT)) {
          // New post-peak trough (lower price than any since the peak).
          b.troughQ = q; b.troughT = t;
        }
      }
    }

    const orders: OrderInput[] = [];
    const txFee = state.txFeeLamports();
    const maxOrders = state.hello.caps.max_orders_per_batch;

    // --- exits first --------------------------------------------------------
    const selling = new Set<string>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'sell') selling.add(p.order.mint);
    }
    for (const [mint, hold] of state.positions) {
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (selling.has(mint)) continue;
      const cost = hold.cost_lamports;
      if (cost <= 0n) continue;
      // Defensive guard: a position with no tokens has nothing to sell.
      // The SDK only reports positions with tokens > 0, so this never
      // fires in grading — it only keeps a bad state from emitting a
      // zero-amount sell order.
      if (hold.token_amount <= 0n) continue;
      const value = valueNow(hold.token_amount, curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (value <= txFee) continue;
      const nowBps = (value * 10_000n) / cost;
      const best = bestBps.get(mint) ?? nowBps;
      const peak = nowBps > best ? nowBps : best;
      bestBps.set(mint, peak);
      const opened = openedAt.get(mint);
      if (opened === undefined) openedAt.set(mint, state.slot);
      const held = opened === undefined ? 0 : state.slot - opened;

      let leave = false;
      if (nowBps >= TAKE_PROFIT) leave = true;
      else if (nowBps <= STOP_LOSS) leave = true;
      else if (peak >= TRAIL_ARM && nowBps * 10_000n <= peak * BigInt(TRAIL_KEEP)) leave = true;
      else if (held > STALL_AFTER && nowBps < 10_000n) leave = true;
      else if (held > MAX_HOLD && nowBps < 11_500n) leave = true;

      if (leave && orders.length < maxOrders) {
        const sell: SellInput = { side: 'sell', mint, token_amount: hold.token_amount, max_slippage_bps: SELL_SLIP };
        orders.push(sell);
        bestBps.delete(mint);
        openedAt.delete(mint);
      }
    }
    for (const mint of [...bestBps.keys()]) if (!state.positions.has(mint)) bestBps.delete(mint);
    for (const mint of [...openedAt.keys()]) if (!state.positions.has(mint)) openedAt.delete(mint);

    // --- entries: proven coins, retraced, bouncing -------------------------
    let cash = state.freeCashLamports();
    let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
    if (slotsLeft > 0) {
      const buying = new Set<string>();
      for (const p of state.pending.values()) {
        if (p.order.side === 'buy') buying.add(p.order.mint);
      }
      interface Pick { mint: string; score: bigint; amount: bigint }
      const picks: Pick[] = [];
      for (const [mint, b] of book) {
        if (b.filled || state.positions.has(mint) || buying.has(mint)) continue;
        if (state.slot < b.retryAt) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (state.slot - b.born > ENTRY_AGE) continue;
        if (curve.trades < MIN_TRADES) continue;
        if (curve.real_quote_reserves < MIN_RESERVE) continue;
        const traded = b.buyVol + b.sellVol;
        if (traded <= 0n) continue;
        if ((b.buyVol * 10_000n) / traded < MIN_BUY_SHARE) continue;
        const peakGain = relBps(b.peakQ, b.peakT, b.firstQ, b.firstT);
        if (peakGain < MIN_PEAK) continue;
        // Retraced to at most MAX_RETRACE of the peak price.
        if (curve.virtual_quote_reserves * b.peakT * 10_000n > b.peakQ * curve.virtual_token_reserves * BigInt(MAX_RETRACE)) continue;
        // Bounced off the post-peak trough by at least +2%.
        if (!b.troughSet) continue;
        const bounce = relBps(curve.virtual_quote_reserves, curve.virtual_token_reserves, b.troughQ, b.troughT);
        if (bounce < MIN_BOUNCE) continue;
        const cap = state.maxBuyLamports(mint);
        if (cap < MIN_BUY) continue;
        const amount = cap < STAKE ? cap : STAKE;
        // Prefer the deepest retrace that is already bouncing (cheapest entry).
        const score = relBps(curve.virtual_quote_reserves, curve.virtual_token_reserves, b.peakQ, b.peakT);
        picks.push({ mint, score, amount });
      }
      // Deepest retrace first; map order breaks ties deterministically.
      picks.sort((a, z) => (a.score < z.score ? -1 : a.score > z.score ? 1 : 0));
      for (const pick of picks) {
        if (slotsLeft <= 0 || orders.length >= maxOrders) break;
        if (cash < pick.amount + txFee) continue;
        const buy: BuyInput = { side: 'buy', mint: pick.mint, quote_lamports: pick.amount, max_slippage_bps: BUY_SLIP };
        orders.push(buy);
        cash -= pick.amount + txFee;
        slotsLeft -= 1;
      }
    }

    return orders;
  },
});
