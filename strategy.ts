// Filtered early-momentum bot for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// Thesis: most pump.fun curves die within minutes. The tradable edge is narrow — buy only
// young curves that already show broad, non-bundled demand (several distinct buyers, real SOL
// in the curve, creator still holding, price rising but not yet exploded), size small enough
// that the 1%-of-reserve cap and curve fees stay cheap, and exit asymmetrically: cut losers
// fast, trail winners, leave on creator sells, stale tapes or a time stop. Anything that does
// not pass every filter is skipped — holding cash (0 PnL) beats forcing trades that pay
// 125 bps per side plus a tx fee each way.
//
// A second, relaxed tier exists only to satisfy the competition's minimum bar (a round trip
// of at least 0.01 SOL on at least 20 coins): while fewer than 20 such coins are banked it
// admits plainer young curves at minimum size, with the same exits. Once the bar is met the
// relaxed tier switches off.
//
// Deterministic by construction: no clock, no randomness, no I/O; iteration follows the
// insertion order of maps fed by the batch stream, and exits are considered in mint order.

import type { Batch, Bot, BotState, Mark, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Entry age window in slots since the CreateEvent. */
  minAge: number;
  maxAge: number;
  /** Real SOL reserve window at entry (lamports). */
  minRq: bigint;
  maxRq: bigint;
  /** Creator's own buys in the create slot, at most (lamports). */
  maxDevBuy: bigint;
  /** Distinct non-creator buyers seen so far: window. */
  minBuyers: number;
  maxBuyers: number;
  /** Trades seen so far, at least. */
  minTrades: number;
  /** Sold-by-others / bought-by-others ratio cap, bps. */
  maxSellRatioBps: number;
  /** Price now over create price, bps: window. */
  minRunupBps: number;
  maxRunupBps: number;
  /** Recent-flow window (slots) and its minimum net SOL inflow (lamports). */
  flowWindow: number;
  minFlow: bigint;
  /** Distinct buyers inside the flow window, at least. */
  minFlowBuyers: number;
  /** The most recent trade must be a buy. */
  lastMustBeBuy: boolean;
  /** SOL to spend per strict-tier position (lamports; the 1% reserve cap still applies). */
  stake: bigint;
  /** SOL per relaxed-tier (bar-pacing) position. */
  probeStake: bigint;
  /** Smallest buy worth sending; also the guardrail round-trip floor. */
  minBuy: bigint;
  /** Slippage allowed on buys (bps). Sells always go at 10000 so exits are never refused. */
  buySlipBps: number;
  /** Exits, against cost including tx fees paid. */
  stopLossBps: number;
  takeProfitBps: number;
  /** Trailing stop: once value reaches cost*(1+trailArmBps), exit on a fall of trailBps from peak. */
  trailArmBps: number;
  trailBps: number;
  /** Exit after holding this many slots. */
  maxHold: number;
  /** Exit when the creator sells while held. */
  exitOnDevSell: boolean;
  /** Exit when no trade has hit the coin for this many slots (0 = off). */
  staleSlots: number;
  /** Exit when net flow over flowWindow falls below minus this (lamports). */
  exitFlow: bigint;
  /** Relaxed tier: age cap and reserve floor (lamports). */
  probeMaxAge: number;
  probeMinRq: bigint;
  /** Stop opening new positions once equity falls below this share of starting cash (bps). */
  ddHaltBps: number;
  /** Halve the stake once equity falls below this share of starting cash (bps). */
  ddHalveBps: number;
  /** First take-profit: sell tp1PartBps of the position once worth tp1Bps over cost (0 = off). */
  tp1Bps: number;
  tp1PartBps: number;
  /** Second take-profit on the remainder (0 = off). */
  tp2Bps: number;
  tp2PartBps: number;
  /** Add-on buys per position, each addStake lamports, only while the position is up
   *  at least addMinGainBps over cost and recent net flow is positive (0 = off). */
  maxAdds: number;
  addStake: bigint;
  addMinGainBps: number;
}

// Tuned on the dev window with an offline engine port (multi-fail-key means,
// preferring flat regions over single best cells) and confirmed with grade-local:
// only curves that reach 15 SOL of real reserve within 10 slots of creation, already
// up 2.5x-4x on broad demand with a modest creator buy, showed a positive edge after
// the 125 bps/side curve fees; wider nets all lost money. Banking half the position
// at +8% (tp1Bps) was the single biggest improvement; add-on buys into strength and
// a second partial exit both tested worse and stay off.
export const DEFAULT_PARAMS: Params = {
  minAge: 1,
  maxAge: 10,
  minRq: 15_000_000_000n,
  maxRq: 45_000_000_000n,
  maxDevBuy: 1_500_000_000n,
  minBuyers: 2,
  maxBuyers: 40,
  minTrades: 3,
  maxSellRatioBps: 6_000,
  minRunupBps: 25_000,
  maxRunupBps: 40_000,
  flowWindow: 25,
  minFlow: 150_000_000n,
  minFlowBuyers: 2,
  lastMustBeBuy: true,
  stake: 250_000_000n,
  probeStake: 15_000_000n,
  minBuy: 10_000_000n,
  buySlipBps: 1_500,
  stopLossBps: 1_000,
  takeProfitBps: 9_000,
  trailArmBps: 1_800,
  trailBps: 1_200,
  maxHold: 60,
  exitOnDevSell: true,
  staleSlots: 90,
  exitFlow: 400_000_000n,
  probeMaxAge: 400,
  probeMinRq: 1_200_000_000n,
  ddHaltBps: 6_200,
  ddHalveBps: 7_800,
  tp1Bps: 800,
  tp1PartBps: 5_000,
  tp2Bps: 0,
  tp2PartBps: 5_000,
  maxAdds: 0,
  addStake: 150_000_000n,
  addMinGainBps: 1_000,
};

const BPS = 10_000n;
const FEE_BPS = 125n; // protocol 95 + creator 30, the fallback the fills use

interface Tick {
  slot: number;
  isBuy: boolean;
  sol: bigint;
  user: Pubkey;
}

interface Coin {
  createSlot: number;
  creator: Pubkey;
  vq0: bigint;
  vt0: bigint;
  devBuy: bigint;
  devSold: boolean;
  trades: number;
  buyers: Set<Pubkey>;
  bought: bigint;
  sold: bigint;
  lastTradeSlot: number;
  lastIsBuy: boolean;
  recent: Tick[];
  /** A buy was sent for this coin; never buy it again. */
  boughtSent: boolean;
  complete: boolean;
}

interface Held {
  openedSlot: number;
  txPaid: bigint;
  best: bigint;
  devSoldAtOpen: boolean;
  /** A sell is in flight (or was sent and not yet resolved). */
  exiting: boolean;
  tookTp1: boolean;
  tookTp2: boolean;
  adds: number;
}

/** What selling `tokens` against mark reserves would pay after curve fees, capped at real SOL. */
function sellValue(tokens: bigint, vq: bigint, vt: bigint, rq: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  let q = (tokens * vq) / (vt + tokens);
  if (q > rq) q = rq;
  const fee = (q * FEE_BPS + BPS - 1n) / BPS;
  return q - fee;
}

export function createStrategy(params: Params = DEFAULT_PARAMS): Bot {
  const P = params;
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Held>();
  /** Distinct mints with a filled buy of at least minBuy (the guardrail bar's coins). */
  const barCoins = new Set<Pubkey>();
  let startCash: bigint | null = null;

  const flowOf = (c: Coin, slot: number): { net: bigint; buyers: number } => {
    const from = slot - P.flowWindow;
    let drop = 0;
    while (drop < c.recent.length && c.recent[drop]!.slot <= from) drop++;
    if (drop > 0) c.recent.splice(0, drop);
    let net = 0n;
    const buyers = new Set<Pubkey>();
    for (const t of c.recent) {
      if (t.isBuy) {
        net += t.sol;
        if (t.user !== c.creator) buyers.add(t.user);
      } else {
        net -= t.sol;
      }
    }
    return { net, buyers: buyers.size };
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const slot = batch.slot;
      if (startCash === null) startCash = BigInt(state.hello.capital.lamports);
      const tx = state.txFeeLamports();
      const cap = state.hello.caps.max_orders_per_batch;
      const marks = new Map<Pubkey, Mark>();
      for (const m of batch.marks) marks.set(m.mint, m);

      // Fold this slot's events into the per-coin tapes.
      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          if (!coins.has(e.mint)) {
            coins.set(e.mint, {
              createSlot: e.slot,
              creator: e.creator,
              vq0: BigInt(e.virtual_quote_reserves),
              vt0: BigInt(e.virtual_token_reserves),
              devBuy: 0n,
              devSold: false,
              trades: 0,
              buyers: new Set(),
              bought: 0n,
              sold: 0n,
              lastTradeSlot: e.slot,
              lastIsBuy: false,
              recent: [],
              boughtSent: false,
              complete: false,
            });
          }
        } else if (e.event === 'TradeEvent') {
          const c = coins.get(e.mint);
          if (c === undefined) continue;
          const sol = BigInt(e.sol_amount);
          c.trades++;
          c.lastTradeSlot = e.slot;
          c.lastIsBuy = e.is_buy;
          c.recent.push({ slot: e.slot, isBuy: e.is_buy, sol, user: e.user });
          const isDev = e.user === c.creator;
          if (e.is_buy) {
            if (isDev) {
              if (e.slot === c.createSlot) c.devBuy += sol;
            } else {
              c.buyers.add(e.user);
              c.bought += sol;
            }
          } else if (isDev) {
            c.devSold = true;
          } else {
            c.sold += sol;
          }
        } else {
          const c = coins.get(e.mint);
          if (c !== undefined) c.complete = true;
        }
      }

      // Fold fills: track tx fees paid per position and the guardrail coin count.
      for (const f of batch.fills) {
        if (f.client_id.startsWith('_')) {
          held.delete(f.mint);
          continue;
        }
        const h = held.get(f.mint);
        if (h !== undefined && f.status !== 'rejected') h.txPaid += BigInt(f.tx_fee_lamports);
        if (f.side === 'sell') {
          if (h !== undefined) h.exiting = false;
        } else if (f.status === 'filled') {
          if (BigInt(f.quote_lamports) >= P.minBuy) barCoins.add(f.mint);
          if (h === undefined) {
            held.set(f.mint, {
              openedSlot: f.slot,
              txPaid: BigInt(f.tx_fee_lamports),
              best: 0n,
              devSoldAtOpen: coins.get(f.mint)?.devSold ?? false,
              exiting: false,
              tookTp1: false, tookTp2: false,
              adds: 0,
            });
          }
        }
      }
      // Forget positions the account no longer shows and no order is pending on.
      for (const mint of [...held.keys()]) {
        if (state.positions.has(mint)) continue;
        let pending = false;
        for (const p of state.pending.values()) if (p.order.mint === mint) pending = true;
        if (!pending) held.delete(mint);
      }

      const pendingMints = new Set<Pubkey>();
      for (const p of state.pending.values()) pendingMints.add(p.order.mint);

      // Equity estimate for the drawdown guard: cash plus liquidation value of positions.
      let equity = state.cash;
      for (const [mint, pos] of state.positions) {
        const mk = marks.get(mint);
        const cv = state.curves.get(mint);
        const vq = mk ? BigInt(mk.virtual_quote_reserves) : (cv?.virtual_quote_reserves ?? 0n);
        const vt = mk ? BigInt(mk.virtual_token_reserves) : (cv?.virtual_token_reserves ?? 0n);
        const rq = mk ? BigInt(mk.real_quote_reserves) : (cv?.real_quote_reserves ?? 0n);
        const v = sellValue(pos.token_amount, vq, vt, rq) - tx;
        if (v > 0n) equity += v;
      }
      const halted = equity * BPS < startCash * BigInt(P.ddHaltBps);
      const halved = equity * BPS < startCash * BigInt(P.ddHalveBps);

      const orders: OrderInput[] = [];

      // 1) Exits first, in mint order.
      const heldMints = [...state.positions.keys()].sort();
      for (const mint of heldMints) {
        if (orders.length >= cap) break;
        const pos = state.positions.get(mint)!;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        let h = held.get(mint);
        if (h === undefined) {
          h = { openedSlot: slot, txPaid: tx, best: 0n, devSoldAtOpen: coins.get(mint)?.devSold ?? false, exiting: false, tookTp1: false, tookTp2: false, adds: 0 };
          held.set(mint, h);
        }
        if (h.exiting || pendingMints.has(mint)) continue;
        const mk = marks.get(mint);
        const vq = mk ? BigInt(mk.virtual_quote_reserves) : curve.virtual_quote_reserves;
        const vt = mk ? BigInt(mk.virtual_token_reserves) : curve.virtual_token_reserves;
        const rq = mk ? BigInt(mk.real_quote_reserves) : curve.real_quote_reserves;
        const value = sellValue(pos.token_amount, vq, vt, rq) - tx;
        const basis = pos.cost_lamports + h.txPaid;
        if (value > h.best) h.best = value;
        // First take-profit: bank part of a winner, trail the rest.
        if (
          P.tp1Bps > 0 &&
          !h.tookTp1 &&
          basis > 0n &&
          value * BPS >= basis * (BPS + BigInt(P.tp1Bps))
        ) {
          const part = (pos.token_amount * BigInt(P.tp1PartBps)) / BPS;
          if (part > 0n && part < pos.token_amount) {
            orders.push({ side: 'sell', mint, token_amount: part, max_slippage_bps: 10_000 });
            h.tookTp1 = true;
            h.exiting = true;
            pendingMints.add(mint);
            continue;
          }
        }
        // Second take-profit on what is left after the first.
        if (
          P.tp2Bps > 0 &&
          h.tookTp1 &&
          !h.tookTp2 &&
          basis > 0n &&
          value * BPS >= basis * (BPS + BigInt(P.tp2Bps))
        ) {
          const part = (pos.token_amount * BigInt(P.tp2PartBps)) / BPS;
          if (part > 0n && part < pos.token_amount) {
            orders.push({ side: 'sell', mint, token_amount: part, max_slippage_bps: 10_000 });
            h.tookTp2 = true;
            h.exiting = true;
            pendingMints.add(mint);
            continue;
          }
        }
        let exit = false;
        if (basis > 0n) {
          if (value * BPS <= basis * (BPS - BigInt(P.stopLossBps))) exit = true;
          if (value * BPS >= basis * (BPS + BigInt(P.takeProfitBps))) exit = true;
          if (
            h.best * BPS >= basis * (BPS + BigInt(P.trailArmBps)) &&
            value * BPS <= h.best * (BPS - BigInt(P.trailBps))
          ) {
            exit = true;
          }
        }
        if (slot - h.openedSlot >= P.maxHold) exit = true;
        const c = coins.get(mint);
        if (c !== undefined) {
          if (P.exitOnDevSell && c.devSold && !h.devSoldAtOpen) exit = true;
          if (P.staleSlots > 0 && slot - c.lastTradeSlot >= P.staleSlots) exit = true;
          if (flowOf(c, slot).net < -P.exitFlow) exit = true;
        }
        if (!exit) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        h.exiting = true;
        pendingMints.add(mint);
      }

      // 2) Add-ons: press a position that is already working, never average down.
      if (!halted && P.maxAdds > 0) {
        let free = state.freeCashLamports() - tx * BigInt(orders.length);
        for (const mint of heldMints) {
          if (orders.length >= cap) break;
          const pos = state.positions.get(mint)!;
          const h = held.get(mint);
          const c = coins.get(mint);
          const curve = state.curves.get(mint);
          if (h === undefined || c === undefined || curve === undefined || curve.complete) continue;
          if (h.exiting || h.adds >= P.maxAdds || pendingMints.has(mint)) continue;
          if (slot - h.openedSlot >= P.maxHold) continue;
          const mk = marks.get(mint);
          const vq = mk ? BigInt(mk.virtual_quote_reserves) : curve.virtual_quote_reserves;
          const vt = mk ? BigInt(mk.virtual_token_reserves) : curve.virtual_token_reserves;
          const rq = mk ? BigInt(mk.real_quote_reserves) : curve.real_quote_reserves;
          const value = sellValue(pos.token_amount, vq, vt, rq) - tx;
          const basis = pos.cost_lamports + h.txPaid;
          if (basis <= 0n || value * BPS < basis * (BPS + BigInt(P.addMinGainBps))) continue;
          if (flowOf(c, slot).net <= 0n) continue;
          const sizeCap = (state.maxBuyLamports(mint) * 97n) / 100n;
          let want = P.addStake;
          if (halved) want = want / 2n;
          const amount = want < sizeCap ? want : sizeCap;
          if (amount < P.minBuy || free < amount + tx * 2n) continue;
          orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: P.buySlipBps });
          h.adds++;
          free -= amount + tx;
          pendingMints.add(mint);
        }
      }

      // 3) Entries.
      if (!halted) {
        let free = state.freeCashLamports() - tx * BigInt(orders.length);
        let open = state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length;
        const needBar = barCoins.size < 20;
        for (const [mint, c] of coins) {
          if (orders.length >= cap) break;
          if (open >= state.hello.caps.max_open_positions) break;
          if (c.boughtSent || c.complete || c.devSold) continue;
          if (state.positions.has(mint) || pendingMints.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          const age = slot - c.createSlot;
          const rq = curve.real_quote_reserves;
          const vq = curve.virtual_quote_reserves;
          const vt = curve.virtual_token_reserves;
          if (vt <= 0n || c.vt0 <= 0n || c.vq0 <= 0n) continue;

          let want: bigint | null = null;
          // Strict tier.
          if (age >= P.minAge && age <= P.maxAge && rq >= P.minRq && rq <= P.maxRq) {
            const runup = (vq * c.vt0 * BPS) / (vt * c.vq0);
            const fl = flowOf(c, slot);
            const sellOk = c.bought === 0n || c.sold * BPS <= c.bought * BigInt(P.maxSellRatioBps);
            if (
              c.devBuy <= P.maxDevBuy &&
              c.trades >= P.minTrades &&
              c.buyers.size >= P.minBuyers &&
              c.buyers.size <= P.maxBuyers &&
              sellOk &&
              runup >= BigInt(P.minRunupBps) &&
              runup <= BigInt(P.maxRunupBps) &&
              fl.net >= P.minFlow &&
              fl.buyers >= P.minFlowBuyers &&
              (!P.lastMustBeBuy || c.lastIsBuy)
            ) {
              want = P.stake;
            }
          }
          // Relaxed tier, only while the 20-coin bar is unmet.
          if (want === null && needBar && age <= P.probeMaxAge && rq >= P.probeMinRq && c.lastIsBuy) {
            want = P.probeStake;
          }
          if (want === null) continue;
          if (halved) want = want / 2n;
          // The per-reply size cap, with a small margin for the harness's own-flow shift.
          const sizeCap = (state.maxBuyLamports(mint) * 97n) / 100n;
          const amount = want < sizeCap ? want : sizeCap;
          if (amount < P.minBuy) continue;
          if (free < amount + tx * 2n) continue;
          orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: P.buySlipBps });
          c.boughtSent = true;
          free -= amount + tx;
          open++;
          pendingMints.add(mint);
        }
      }
      return orders;
    },
  };
}
