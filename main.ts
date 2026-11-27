// Sharpe-first paper bot for "Pump.fun Sharpe Sprint — Cleanest Paper Bot Wins".
//
// The replay scores one 6-hour pump.fun forward window by HOURLY Sharpe ratio,
// best first, and a place needs net PnL above holding cash (above 0 after every
// fee). So this bot is built for steady, controlled gains, not a moonshot: small
// tickets, many distinct coins, hard stops, and entries only when the tape
// agrees with itself.
//
// How it works, per batch (one batch arrives per slot that carries events; the
// orders decided on a batch's slot fill two slots later, so every decision is
// made on the reserves the batch just settled):
//
//   ENTRY — two regimes, both gated by a dual filter (short-term trend AND
//   volume must agree):
//     SNIPER: a fresh launch (age <= 3 slots) whose FIRST TWO trades are buys,
//       with a calm tape — at most 2 distinct non-creator buyers, the creator
//       has not sold, the creator's own buy is at most 2.5 SOL, buys are at
//       least 60% of the tape's volume, and the price has not already run more
//       than +15% over its create price (never chase a launch that already
//       pumped). Volatility-scaled sizing: the wilder the opening run-up, the
//       smaller the ticket (1.0x under +5%, 0.7x under +15% — the cap binds
//       above that). Base ticket 0.02 SOL.
//     DIP: an older coin (age >= 100 slots) that fell 30-45% off its recent
//       high, holds at least 10 SOL of real reserves (deep enough that our
//       orders do not move its price), and shows renewed buying — of its last
//       6 trades at least 3 are buys, the last one is a buy, and net flow is
//       non-negative. Base ticket 0.06 SOL.
//     SCALE-INS: a position may be topped up toward its leg target (sniper
//       0.04 SOL, dip 0.09 SOL) in chunks of at least 0.005 SOL, only while
//       the price sits under +50% of average cost, the last 10 slots' flow is
//       still non-negative, and the creator has not sold. Adds are what lift a
//       round trip over the 0.01 SOL guardrail floor on coins whose 1%-of-real
//       reserve cap starts small.
//
//   EXITS — hard risk caps, evaluated every batch for every open position:
//     take-profit +40% over cost (basis = buy spend + tx fees paid);
//     stop-loss -10% under cost; trailing stop arms at +15% and exits on an
//     8% fall from the position's peak value; mean-reversion exit when the
//     move overextends to +40% AND the last 10 slots' flow turned negative;
//     max hold 30000 slots; stale exit after 20000 slots without a trade;
//     exit at once when the creator sells after we opened. Sells always use
//     wide-open slippage (10000 bps) so an exit never gets stranded by a
//     price jump in the latency. No partial take-profit: tests showed selling
//     half at +12% and stopping the rest at breakeven earned less than
//     letting the whole position run to +40% or the trailing stop.
//
//   GUARDRAILS: at most 5 open positions (the harness cap), at most 16 orders
//   per reply, every buy capped at 1% of the coin's real SOL reserve, and
//   buys use 500 bps of slippage — tight enough that a buy whose price ran
//   away in the 2-slot latency is refused instead of chased.
//
// Determinism: the bot reads no clock, no environment and no randomness; every
// decision is a pure function of the hello, the batches and the slots it has
// seen, so the two grading executions produce identical action logs. All money
// math is integer (bigint) basis points. Diagnostics go to stderr only; stdout
// carries replies alone.

import { runBot, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const BPS = 10_000n;
const MIN_BUY_LAMPORTS = 5_000_000n; // 0.005 SOL: smallest buy worth a tx fee

// ---------------------------------------------------------------- parameters
const P = {
  // sniper leg (fresh launches)
  maxAge: 3, // slots since create inside which a first buy may be decided
  sniperFirstNBuys: 2, // the first N trades must all be buys
  maxBuyers: 2, // distinct non-creator buyers at most (a bundled launch dumps)
  maxDevBuy: 2_500_000_000n, // creator's own buy in the create slot, at most
  minRealSol: 200_000_000n, // real SOL reserve at decision, at least
  chaseCapBps: 1500, // skip when the price already ran +15% over create
  minBuyShareBps: 6000, // buys must be >= 60% of the tape's volume
  sniperStake: 20_000_000n, // 0.02 SOL base ticket
  sniperTarget: 40_000_000n,
  sniperMaxAdds: 2,
  sniperAddSize: 10_000_000n,
  // dip leg (older coins, mean-reversion entry)
  dipMinAge: 100,
  dipMinBps: 3000, // 30% off the recent high
  dipMaxBps: 4500, // 45% off the recent high
  dipMinReal: 10_000_000_000n, // 10 SOL of real reserves, at least
  dipFlowTrades: 6, // renewed buying is judged over the last 6 trades
  dipMinBuys: 3,
  dipStake: 60_000_000n, // 0.06 SOL base ticket
  dipTarget: 90_000_000n,
  dipMaxAdds: 1,
  dipAddSize: 20_000_000n,
  // shared
  addDelay: 5, // slots between buys on one coin
  addCapBps: 15000, // adds only while price <= +50% over average cost
  buySlipBps: 500,
  sellSlipBps: 10_000,
  // exits
  tpBps: 4000, // take profit +40%
  slBps: 1000, // stop loss -10%
  trailArmBps: 1500, // trailing stop arms at +15%
  trailBps: 800, // ...and exits on an 8% fall from the peak value
  overextBps: 4000, // mean-reversion exit at +40% when flow turns negative
  flowWin: 10, // slots for the recent-flow window
  maxHold: 30_000, // slots
  staleSlots: 20_000, // slots without a trade
};

// ---------------------------------------------------------------- curve math
const ceilDiv = (a: bigint, b: bigint): bigint => (a + b - 1n) / b;

/** What selling `tokens` against (vq, vt) pays after curve fees (95 + 30 bps). */
function sellValue(tokens: bigint, vq: bigint, vt: bigint, pbps: bigint, cbps: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const q = (tokens * vq) / (vt + tokens);
  return q - ceilDiv(q * pbps, BPS) - ceilDiv(q * cbps, BPS);
}

// ---------------------------------------------------------------- tape state
interface Tick {
  slot: number;
  isBuy: boolean;
  sol: bigint;
  user: Pubkey;
}

interface Coin {
  mint: Pubkey;
  createSlot: number;
  creator: Pubkey;
  vq0: bigint;
  vt0: bigint;
  devBuy: bigint;
  trades: number;
  buyers: Set<Pubkey>;
  bought: bigint;
  soldByOthers: bigint;
  devSold: boolean;
  /** Biggest single creator sell, in bps of the real reserve before it. */
  devSellMaxBps: bigint;
  /** Highest price vs create, in bps (10000 = flat). */
  peakRunup: bigint;
  lastTradeSlot: number;
  recent: Tick[];
  buysSent: number;
  spentSent: bigint;
  lastBuySlot: number;
  leg: 'sniper' | 'dip' | null;
  done: boolean;
  complete: boolean;
  /** Fee bps of the coin's latest trade (fallback 95/30 before any trade). */
  feeBps: bigint;
  creatorFeeBps: bigint;
}

interface Held {
  openedSlot: number;
  txPaid: bigint;
  best: bigint;
  devMax0: bigint;
}

const coins = new Map<Pubkey, Coin>();
const held = new Map<Pubkey, Held>();
const selling = new Set<Pubkey>();

function newCoin(mint: Pubkey, slot: number, creator: Pubkey, vq0: bigint, vt0: bigint): Coin {
  return {
    mint, createSlot: slot, creator, vq0, vt0,
    devBuy: 0n, trades: 0, buyers: new Set(), bought: 0n, soldByOthers: 0n,
    devSold: false, devSellMaxBps: 0n, peakRunup: BPS, lastTradeSlot: slot,
    recent: [], buysSent: 0, spentSent: 0n, lastBuySlot: 0,
    leg: null, done: false, complete: false, feeBps: 95n, creatorFeeBps: 30n,
  };
}

function readEvents(state: BotState, batch: Batch): void {
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      coins.set(e.mint, newCoin(e.mint, e.slot, e.creator, BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)));
    } else if (e.event === 'TradeEvent') {
      const c = coins.get(e.mint);
      if (c === undefined) continue;
      const sol = BigInt(e.sol_amount);
      c.trades += 1;
      c.lastTradeSlot = e.slot;
      c.recent.push({ slot: e.slot, isBuy: e.is_buy, sol, user: e.user });
      c.feeBps = BigInt(e.fee_basis_points);
      c.creatorFeeBps = BigInt(e.creator_fee_basis_points);
      // Track the peak price (run-up vs create) from post-trade reserves.
      const vt = BigInt(e.virtual_token_reserves);
      if (vt > 0n && c.vq0 > 0n) {
        const ru = (BigInt(e.virtual_quote_reserves) * c.vt0 * BPS) / (vt * c.vq0);
        if (ru > c.peakRunup) c.peakRunup = ru;
      }
      const isDev = e.user === c.creator;
      if (e.is_buy) {
        c.bought += sol;
        if (isDev && e.slot === c.createSlot) c.devBuy += sol;
        else if (!isDev) c.buyers.add(e.user);
      } else if (isDev) {
        c.devSold = true;
        const rqBefore = BigInt(e.real_quote_reserves) + sol;
        if (rqBefore > 0n) {
          const bps = (sol * BPS) / rqBefore;
          if (bps > c.devSellMaxBps) c.devSellMaxBps = bps;
        }
      } else {
        c.soldByOthers += sol;
      }
    } else {
      const c = coins.get(e.mint);
      if (c !== undefined) {
        c.complete = true;
        c.done = true;
      }
    }
  }
}

/** Net flow, buy volume and total volume over the last `window` slots (prunes old ticks). */
function flow(c: Coin, slot: number, window: number): { net: bigint; buyVol: bigint; vol: bigint } {
  const from = slot - window;
  let drop = 0;
  while (drop < c.recent.length && c.recent[drop]!.slot <= from) drop++;
  if (drop > 0) c.recent.splice(0, drop);
  let net = 0n;
  let buyVol = 0n;
  let vol = 0n;
  for (const t of c.recent) {
    vol += t.sol;
    if (t.isBuy) {
      net += t.sol;
      buyVol += t.sol;
    } else {
      net -= t.sol;
    }
  }
  return { net, buyVol, vol };
}

/** Flow over the last `n` trades: net lamports, buy count, whether the last is a buy. */
function lastNFlow(c: Coin, n: number): { net: bigint; buys: number; lastBuy: boolean } {
  const recent = c.recent.slice(-n);
  let net = 0n;
  let buys = 0;
  let lastBuy = false;
  for (const t of recent) {
    if (t.isBuy) {
      net += t.sol;
      buys += 1;
      lastBuy = true;
    } else {
      net -= t.sol;
      lastBuy = false;
    }
  }
  return { net, buys, lastBuy };
}

/** Price now vs the create price, in bps (10000 = unchanged). */
function runupBps(c: Coin, vq: bigint, vt: bigint): bigint {
  if (vt === 0n || c.vq0 === 0n) return BPS;
  return (vq * c.vt0 * BPS) / (vt * c.vq0);
}

function hasPendingBuy(state: BotState, mint: Pubkey): boolean {
  for (const p of state.pending.values()) if (p.order.mint === mint && p.order.side === 'buy') return true;
  return false;
}

function hasPendingSell(state: BotState, mint: Pubkey): boolean {
  for (const p of state.pending.values()) if (p.order.mint === mint && p.order.side === 'sell') return true;
  return false;
}

// ---------------------------------------------------------------- entry gates
function sniperOk(c: Coin, slot: number, vq: bigint, vt: bigint, rq: bigint): boolean {
  if (c.trades < P.sniperFirstNBuys) return false;
  if (c.recent.length < P.sniperFirstNBuys) return false;
  for (let i = 0; i < P.sniperFirstNBuys; i++) {
    if (!c.recent[i]!.isBuy) return false; // the first trades must all be buys
  }
  if (c.devSold) return false;
  if (c.devBuy > P.maxDevBuy) return false;
  if (c.buyers.size > P.maxBuyers) return false;
  if (rq < P.minRealSol) return false;
  if (runupBps(c, vq, vt) > BPS + BigInt(P.chaseCapBps)) return false;
  const f = flow(c, slot, 1_000_000_000); // whole tape so far
  if (f.vol <= 0n || (f.buyVol * BPS) / f.vol < BigInt(P.minBuyShareBps)) return false;
  if (f.net < 0n) return false;
  if (c.soldByOthers > 0n && c.bought > 0n && c.soldByOthers > c.bought) return false;
  return true;
}

/** Volatility-scaled ticket: the wilder the opening run-up, the smaller the size. */
function sniperSize(c: Coin, vq: bigint, vt: bigint): bigint | null {
  const runup = runupBps(c, vq, vt);
  let rf: number;
  if (runup <= 10_500n) rf = 1.0;
  else if (runup <= 11_500n) rf = 0.7;
  else if (runup <= 12_500n) rf = 0.45;
  else return null;
  const bf = 0.7 + 0.1 * Math.min(c.buyers.size, 3);
  return BigInt(Math.floor(Number(P.sniperStake) * rf * bf));
}

function dipOk(c: Coin, vq: bigint, vt: bigint, rq: bigint): boolean {
  if (rq < P.dipMinReal) return false;
  if (c.devSold) return false;
  if (c.buyers.size < 1) return false;
  const runup = runupBps(c, vq, vt);
  const peak = c.peakRunup;
  if (peak <= runup) return false;
  const dd = ((peak - runup) * BPS) / peak;
  if (dd < BigInt(P.dipMinBps) || dd > BigInt(P.dipMaxBps)) return false;
  const f = lastNFlow(c, P.dipFlowTrades);
  if (!f.lastBuy) return false;
  if (f.buys < P.dipMinBuys) return false;
  if (f.net < 0n) return false;
  return true;
}

// ---------------------------------------------------------------- the bot
await runBot({
  onBatch(state, batch) {
    readEvents(state, batch);
    const orders: OrderInput[] = [];
    const cap = state.hello.caps.max_orders_per_batch;
    const tx = state.txFeeLamports();

    // Bookkeeping from this batch's fills: opens, tx fees paid, harness closes.
    for (const f of batch.fills) {
      if (f.client_id.startsWith('_')) {
        held.delete(f.mint);
        selling.delete(f.mint);
        continue;
      }
      if (f.status === 'filled' && f.side === 'buy') {
        const h = held.get(f.mint);
        if (h === undefined) {
          const c = coins.get(f.mint);
          held.set(f.mint, {
            openedSlot: f.slot,
            txPaid: BigInt(f.tx_fee_lamports),
            best: 0n,
            devMax0: c !== undefined ? c.devSellMaxBps : 0n,
          });
        } else {
          h.txPaid += BigInt(f.tx_fee_lamports);
        }
      }
    }
    for (const mint of [...selling]) if (!hasPendingSell(state, mint)) selling.delete(mint);
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint) && !selling.has(mint) && !hasPendingBuy(state, mint)) held.delete(mint);
    }

    // ---- exits first: hard risk caps on every open position ----
    for (const [mint, pos] of state.positions) {
      if (orders.length >= cap) break;
      if (selling.has(mint)) continue;
      const c = coins.get(mint);
      let h = held.get(mint);
      if (h === undefined) {
        h = { openedSlot: state.slot, txPaid: tx, best: 0n, devMax0: c !== undefined ? c.devSellMaxBps : 0n };
        held.set(mint, h);
      }
      const curve = state.curves.get(mint);
      if (curve === undefined) continue;
      const value = sellValue(pos.token_amount, curve.virtual_quote_reserves, curve.virtual_token_reserves, c !== undefined ? c.feeBps : 95n, c !== undefined ? c.creatorFeeBps : 30n) - tx;
      const basis = pos.cost_lamports + h.txPaid;
      if (value > h.best) h.best = value;
      let exit = false;
      if (basis > 0n) {
        if (value * BPS >= basis * (BPS + BigInt(P.tpBps))) exit = true;
        if (value * BPS <= basis * (BPS - BigInt(P.slBps))) exit = true;
        if (h.best * BPS >= basis * (BPS + BigInt(P.trailArmBps)) && value * BPS <= h.best * (BPS - BigInt(P.trailBps))) exit = true;
        // Mean-reversion exit: the move overextended AND the flow turned negative.
        if (c !== undefined && value * BPS >= basis * (BPS + BigInt(P.overextBps))) {
          if (flow(c, state.slot, P.flowWin).net < 0n) exit = true;
        }
      }
      if (state.slot - h.openedSlot >= P.maxHold) exit = true;
      if (c !== undefined) {
        if (c.devSellMaxBps > h.devMax0) exit = true; // the creator sold after we opened
        if (state.slot - c.lastTradeSlot >= P.staleSlots) exit = true;
      }
      if (!exit) continue;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: P.sellSlipBps });
      selling.add(mint);
      if (c !== undefined) c.done = true;
    }

    // ---- entries: only coins that traded on this batch can have changed ----
    const seenMints: Pubkey[] = [];
    const seen = new Set<Pubkey>();
    for (const e of batch.events) {
      if (!seen.has(e.mint)) {
        seen.add(e.mint);
        seenMints.push(e.mint);
      }
    }
    let free = state.freeCashLamports();
    let openSlots = state.hello.caps.max_open_positions - state.committedPositionCount();
    for (const mint of seenMints) {
      if (orders.length >= cap) break;
      const c = coins.get(mint);
      if (c === undefined || c.done || c.complete) continue;
      const age = state.slot - c.createSlot;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const vq = curve.virtual_quote_reserves;
      const vt = curve.virtual_token_reserves;
      const rq = curve.real_quote_reserves;

      if (c.buysSent > 0) {
        // Scale-in: only while the tape stays calm and directional.
        const legMaxAdds = c.leg === 'dip' ? P.dipMaxAdds : P.sniperMaxAdds;
        if (c.buysSent > legMaxAdds) continue;
        if (!state.positions.has(mint) || selling.has(mint) || hasPendingBuy(state, mint)) continue;
        if (state.slot - c.lastBuySlot < P.addDelay) continue;
        if (c.devSold) continue;
        const pos = state.positions.get(mint)!;
        const h = held.get(mint);
        const basis = pos.cost_lamports + (h !== undefined ? h.txPaid : 0n);
        const curVal = sellValue(pos.token_amount, vq, vt, c.feeBps, c.creatorFeeBps);
        if (basis > 0n && (curVal * BPS) / basis > BPS + BigInt(P.addCapBps)) continue;
        if (flow(c, state.slot, P.flowWin).net < 0n) continue;
        const legTarget = c.leg === 'dip' ? P.dipTarget : P.sniperTarget;
        const legAdd = c.leg === 'dip' ? P.dipAddSize : P.sniperAddSize;
        const room = legTarget - c.spentSent;
        if (room < MIN_BUY_LAMPORTS) continue;
        const maxBuy = state.maxBuyLamports(mint);
        const amount = room < legAdd ? (room < maxBuy ? room : maxBuy) : (legAdd < maxBuy ? legAdd : maxBuy);
        if (amount < MIN_BUY_LAMPORTS || free < amount + tx) continue;
        orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: P.buySlipBps });
        free -= amount + tx;
        c.buysSent += 1;
        c.spentSent += amount;
        c.lastBuySlot = state.slot;
        continue;
      }

      // ---- fresh entry ----
      if (openSlots <= 0) continue;
      let size: bigint | null = null;
      let leg: 'sniper' | 'dip' | null = null;
      if (age <= P.maxAge) {
        if (!sniperOk(c, state.slot, vq, vt, rq)) continue;
        size = sniperSize(c, vq, vt);
        leg = 'sniper';
      } else if (age >= P.dipMinAge) {
        if (!dipOk(c, vq, vt, rq)) continue;
        size = P.dipStake;
        leg = 'dip';
      } else {
        continue;
      }
      if (size === null || size < MIN_BUY_LAMPORTS) continue;
      const maxBuy = state.maxBuyLamports(mint);
      const amount = size < maxBuy ? size : maxBuy;
      if (amount < MIN_BUY_LAMPORTS || free < amount + tx) continue;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: P.buySlipBps });
      free -= amount + tx;
      c.buysSent += 1;
      c.spentSent += amount;
      c.lastBuySlot = state.slot;
      if (c.leg === null) c.leg = leg;
      openSlots -= 1;
    }
    return orders;
  },
});
