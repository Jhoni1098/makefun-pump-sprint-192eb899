// Early Momentum, Volume Confirmed: a deterministic paper-trading bot for the
// make.fun pumpfun-replay template (10 SOL paper capital, ranked by net PnL).
//
// The variant tested here is deliberately not a pullback or capitulation bot.
// It only buys a young coin while it is still making its first move, but not
// in its first seconds: the dev window showed fresh curves are mostly
// bundled launches that get dumped, so entries wait at least 550 slots for
// the coin to survive, then require price 1.3x to 2.4x launch, still near
// its peak, with broad recent buy flow (at least eight distinct buyers, net
// inflow, low sell share, no single wallet dominating, the creator not
// leading the tape) and with the newest half of the window still
// contributing inflow, so volume is confirming rather than fading. Anything
// that has already run too far, rolled over, or is being carried by one
// wallet is skipped. Cash is the default because a round trip starts about
// 2.5% underwater after curve fees both ways plus transaction fees.
//
// Risk is mechanical. Stakes are 0.06 to 0.11 SOL scaled by flow strength and
// never above the harness size cap, at most four main positions at once, one
// entry per coin ever, at most 24 main entries. Exits value the position at
// what a sell would realise into the curve net of fees: a hard stop at 88%
// of cost, take profit at 150%, a trailing exit armed at 122% that sells on
// a 12% give-back, a flow-fade exit when sellers take over, and time stops
// for positions that are not clearly winning. A closed-loss budget stops new
// main entries after 0.18 SOL of realised main losses, so a bad window
// cannot keep compounding.
//
// Guardrail: the competition wants a round trip of at least 0.01 SOL on at
// least 20 distinct coins and drawdown of 50% or less. If completed plus
// in-flight round trips fall behind a pacing schedule that finishes early in
// the window, the bot places tiny 0.011 SOL probes on liquid untouched coins
// and sells them again shortly after they land. Probes are a compliance cost
// kept as cheap as possible, and one position slot is reserved for them.
//
// Pure function of the batches received: no clock, no network, no randomness,
// all windows in slots, ties broken by mint address. Two runs of the same
// replay produce identical orders. Paper only, nothing here trades for real.

import { runBot, type Batch, type Bot, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

export interface Params {
  minAge: number;
  maxAge: number;
  minRatio: number;
  maxRatio: number;
  nearPeak: number;
  window: number;
  minBuys: number;
  minBuyers: number;
  minNetSol: number;
  maxSellShare: number;
  maxBuyerShare: number;
  minRecentShare: number;
  minReserveSol: number;
  maxReserveSol: number;
  baseStakeSol: number;
  maxStakeSol: number;
  stopRatio: number;
  takeProfitRatio: number;
  trailArmRatio: number;
  trailGiveBack: number;
  maxHoldSlots: number;
  lossBudgetSol: number;
  maxMainEntries: number;
}

// Tuned on the kit dev window with the pilot local sim, preferring settings
// whose neighbours also scored well over the single best cell. The age floor
// was the big lever: entries in the first seconds lost heavily, waiting for
// survival past 550 slots turned the dev result positive.
export const DEFAULT_PARAMS: Params = {
  minAge: 550,
  maxAge: 3000,
  minRatio: 1.3,
  maxRatio: 2.4,
  nearPeak: 0.88,
  window: 150,
  minBuys: 9,
  minBuyers: 8,
  minNetSol: 1.0,
  maxSellShare: 0.3,
  maxBuyerShare: 0.4,
  minRecentShare: 0.35,
  minReserveSol: 2,
  maxReserveSol: 40,
  baseStakeSol: 0.06,
  maxStakeSol: 0.11,
  stopRatio: 0.88,
  takeProfitRatio: 1.5,
  trailArmRatio: 1.22,
  trailGiveBack: 0.12,
  maxHoldSlots: 5000,
  lossBudgetSol: 0.18,
  maxMainEntries: 24,
};

const SOL = 1e9;
const FEE_KEEP = 0.9875; // 95 + 30 bps curve fees, kept share of a sell gross
const BUY_SLIPPAGE_BPS = 600;
const SELL_SLIPPAGE_BPS = 8000;
const MAX_MAIN_POSITIONS = 4;
const PROBE_LAMPORTS = 11_000_000; // 0.011 SOL, just over the 0.01 bar
const PROBE_HOLD_SLOTS = 25;
const ROUND_TRIP_TARGET = 24; // guardrail is 20, keep a buffer for rejects
const PACING_END = 60_000; // elapsed slots by which round trips should be done
const ENTRY_SPACING_SLOTS = 15;

interface TapeTrade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
}

interface Coin {
  mint: string;
  createdSlot: number;
  creator: string;
  launchPrice: number;
  peakRatio: number;
  lastTradeSlot: number;
  tape: TapeTrade[];
  entered: boolean;
  probed: boolean;
}

interface Held {
  kind: 'main' | 'probe';
  sinceSlot: number;
  peakValueRatio: number;
}

interface Flow {
  buySol: number;
  sellSol: number;
  buys: number;
  buyers: Set<string>;
  largestBuyerSol: number;
  creatorBuySol: number;
  largestSellSol: number;
}

function emptyFlow(): Flow {
  return {
    buySol: 0, sellSol: 0, buys: 0, buyers: new Set(),
    largestBuyerSol: 0, creatorBuySol: 0, largestSellSol: 0,
  };
}

function flowBetween(coin: Coin, slot: number, maxAge: number, minAge: number): Flow {
  const out = emptyFlow();
  const byBuyer = new Map<string, number>();
  for (const t of coin.tape) {
    const age = slot - t.slot;
    if (age > maxAge || age <= minAge) continue;
    if (t.buy) {
      out.buySol += t.sol;
      out.buys += 1;
      out.buyers.add(t.user);
      const total = (byBuyer.get(t.user) ?? 0) + t.sol;
      byBuyer.set(t.user, total);
      if (total > out.largestBuyerSol) out.largestBuyerSol = total;
      if (t.user === coin.creator) out.creatorBuySol += t.sol;
    } else {
      out.sellSol += t.sol;
      if (t.sol > out.largestSellSol) out.largestSellSol = t.sol;
    }
  }
  return out;
}

/** What selling tokens into this curve would realise, net of curve and tx fees. */
function realizableLamports(vq: bigint, vt: bigint, tokens: bigint, txFee: bigint): number {
  if (tokens === 0n || vt === 0n) return 0;
  const gross = (Number(vq) * Number(tokens)) / (Number(vt) + Number(tokens));
  return gross * FEE_KEEP - Number(txFee);
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const coins = new Map<string, Coin>();
  const held = new Map<string, Held>();
  const pendingBuy = new Set<string>();
  const pendingSell = new Set<string>();
  const buyCost = new Map<string, number>();
  const roundTripsDone = new Set<string>();
  let firstSlot: number | null = null;
  let lastMainEntrySlot = -1_000_000;
  let mainEntries = 0;
  let closedMainPnlLamports = 0;
  let lastProbeScanSlot = -1_000_000;

  function noteFills(batch: Batch): void {
    for (const f of batch.fills) {
      if (f.side === 'buy') {
        pendingBuy.delete(f.mint);
        if (f.status === 'filled') {
          buyCost.set(f.mint, Number(f.quote_lamports));
          if (!held.has(f.mint)) {
            held.set(f.mint, { kind: 'main', sinceSlot: f.decided_slot, peakValueRatio: 0 });
          }
        } else {
          held.delete(f.mint);
        }
      } else {
        pendingSell.delete(f.mint);
        if (f.status === 'filled') {
          const cost = buyCost.get(f.mint) ?? 0;
          if (cost >= 10_000_000) roundTripsDone.add(f.mint);
          const h = held.get(f.mint);
          if (h?.kind === 'main' && cost > 0) {
            closedMainPnlLamports += Number(f.quote_lamports) - cost;
          }
          held.delete(f.mint);
          buyCost.delete(f.mint);
        }
      }
    }
  }

  function ingest(state: BotState, batch: Batch): void {
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const vt = Number(e.virtual_token_reserves);
        coins.set(e.mint, {
          mint: e.mint,
          createdSlot: e.slot,
          creator: e.creator,
          launchPrice: vt > 0 ? Number(e.virtual_quote_reserves) / vt : 0,
          peakRatio: 1,
          lastTradeSlot: e.slot,
          tape: [],
          entered: false,
          probed: false,
        });
      } else if (e.event === 'TradeEvent') {
        let coin = coins.get(e.mint);
        if (coin === undefined) {
          // First seen through a trade: age and launch price are unknown, so
          // it can serve as a probe candidate but never as a main entry.
          coin = {
            mint: e.mint, createdSlot: -1, creator: e.creator, launchPrice: 0,
            peakRatio: 0, lastTradeSlot: e.slot, tape: [], entered: true, probed: false,
          };
          coins.set(e.mint, coin);
        }
        coin.lastTradeSlot = e.slot;
        coin.tape.push({
          slot: e.slot, buy: e.is_buy,
          sol: Number(e.quote_amount) / SOL, user: e.user,
        });
        if (coin.tape.length > 400) {
          coin.tape = coin.tape.filter((t) => batch.slot - t.slot <= 2000);
        }
        const curve = state.curves.get(e.mint);
        if (curve !== undefined && coin.launchPrice > 0 && curve.virtual_token_reserves > 0n) {
          const ratio = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves) / coin.launchPrice;
          if (ratio > coin.peakRatio) coin.peakRatio = ratio;
        }
      }
    }
  }

  function exitOrders(state: BotState, batch: Batch, orders: OrderInput[]): void {
    const tx = state.txFeeLamports();
    for (const [mint, h] of [...held.entries()]) {
      if (pendingSell.has(mint) || pendingBuy.has(mint)) continue;
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined || curve === undefined || curve.complete) continue;
      const cost = Number(pos.cost_lamports);
      if (cost <= 0) continue;
      const value = realizableLamports(
        curve.virtual_quote_reserves, curve.virtual_token_reserves, pos.token_amount, tx,
      );
      const ratio = value / cost;
      if (ratio > h.peakValueRatio) h.peakValueRatio = ratio;
      const age = batch.slot - h.sinceSlot;
      const coin = coins.get(mint);
      let sell = false;
      if (h.kind === 'probe') {
        sell = age >= PROBE_HOLD_SLOTS || ratio <= 0.9 || ratio >= 1.1;
      } else {
        const fade = coin === undefined ? emptyFlow() : flowBetween(coin, batch.slot, 120, 0);
        const fadeVolume = fade.buySol + fade.sellSol;
        const sellersLead = fadeVolume > 0 && fade.sellSol / fadeVolume >= 0.6
          && fade.buySol - fade.sellSol <= -0.6;
        sell = ratio <= p.stopRatio
          || ratio >= p.takeProfitRatio
          || (h.peakValueRatio >= p.trailArmRatio && ratio <= h.peakValueRatio * (1 - p.trailGiveBack))
          || (sellersLead && ratio < 1.1)
          || (age >= 1800 && ratio < 1.08)
          || age >= p.maxHoldSlots
          || (coin !== undefined && age >= 300 && batch.slot - coin.lastTradeSlot >= 900);
      }
      if (sell && orders.length < state.hello.caps.max_orders_per_batch) {
        orders.push({
          side: 'sell', mint, token_amount: pos.token_amount,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
        pendingSell.add(mint);
      }
    }
  }

  function mainEntry(state: BotState, batch: Batch, orders: OrderInput[]): void {
    if (mainEntries >= p.maxMainEntries) return;
    if (closedMainPnlLamports <= -p.lossBudgetSol * SOL) return;
    if (batch.slot - lastMainEntrySlot < ENTRY_SPACING_SLOTS) return;
    const mainOpen = [...held.values()].filter((h) => h.kind === 'main').length
      + [...pendingBuy].filter((m) => held.get(m)?.kind === 'main').length;
    if (mainOpen >= MAX_MAIN_POSITIONS) return;
    if (state.committedPositionCount() >= state.hello.caps.max_open_positions) return;

    let best: { coin: Coin; stake: number; score: number } | null = null;
    const seen = new Set<string>();
    for (const e of batch.events) {
      if (e.event !== 'TradeEvent' || seen.has(e.mint)) continue;
      seen.add(e.mint);
      const coin = coins.get(e.mint);
      if (coin === undefined || coin.entered || coin.probed || coin.launchPrice <= 0) continue;
      if (held.has(e.mint) || pendingBuy.has(e.mint)) continue;
      const age = batch.slot - coin.createdSlot;
      if (age < p.minAge || age > p.maxAge) continue;
      const curve = state.curves.get(e.mint);
      if (curve === undefined || curve.complete) continue;
      const reserveSol = Number(curve.real_quote_reserves) / SOL;
      if (reserveSol < p.minReserveSol || reserveSol > p.maxReserveSol) continue;
      const ratio = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves) / coin.launchPrice;
      if (ratio < p.minRatio || ratio > p.maxRatio) continue;
      if (coin.peakRatio > 0 && ratio < coin.peakRatio * p.nearPeak) continue;

      const half = Math.floor(p.window / 2);
      const flow = flowBetween(coin, batch.slot, p.window, 0);
      const recent = flowBetween(coin, batch.slot, half, 0);
      const net = flow.buySol - flow.sellSol;
      const recentNet = recent.buySol - recent.sellSol;
      const volume = flow.buySol + flow.sellSol;
      if (flow.buys < p.minBuys || flow.buyers.size < p.minBuyers) continue;
      if (net < p.minNetSol || volume <= 0) continue;
      if (flow.sellSol / volume > p.maxSellShare) continue;
      if (flow.buySol <= 0 || flow.largestBuyerSol / flow.buySol > p.maxBuyerShare) continue;
      if (flow.creatorBuySol / flow.buySol > 0.25) continue;
      if (flow.largestSellSol > 0.8) continue;
      if (recentNet < p.minRecentShare * net || recentNet <= 0) continue;

      const cap = Number(state.maxBuyLamports(e.mint));
      const strength = Math.min(1, net / 3) * 0.6 + Math.min(1, flow.buyers.size / 12) * 0.4;
      const wanted = (p.baseStakeSol + (p.maxStakeSol - p.baseStakeSol) * strength) * SOL;
      const stake = Math.floor(Math.min(wanted, cap));
      if (stake < 25_000_000) continue; // wait for a cap that allows a real stake
      const score = net * Math.min(1, flow.buyers.size / 10) * Math.min(ratio, 2);
      if (best === null || score > best.score
        || (score === best.score && coin.mint < best.coin.mint)) {
        best = { coin, stake, score };
      }
    }
    if (best === null) return;
    const tx = Number(state.txFeeLamports());
    if (Number(state.freeCashLamports()) < best.stake + tx) return;
    if (orders.length >= state.hello.caps.max_orders_per_batch) return;
    best.coin.entered = true;
    held.set(best.coin.mint, { kind: 'main', sinceSlot: batch.slot, peakValueRatio: 0 });
    pendingBuy.add(best.coin.mint);
    mainEntries += 1;
    lastMainEntrySlot = batch.slot;
    orders.push({
      side: 'buy', mint: best.coin.mint, quote_lamports: BigInt(best.stake),
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    });
  }

  function probeEntry(state: BotState, batch: Batch, orders: OrderInput[]): void {
    if (firstSlot === null) return;
    const elapsed = batch.slot - firstSlot;
    const expected = ROUND_TRIP_TARGET * Math.min(1, elapsed / PACING_END);
    const inFlight = new Set<string>([...roundTripsDone]);
    for (const mint of held.keys()) inFlight.add(mint);
    for (const mint of pendingBuy) inFlight.add(mint);
    if (inFlight.size >= Math.min(ROUND_TRIP_TARGET, Math.ceil(expected))) return;
    if (batch.slot - lastProbeScanSlot < 50) return;
    lastProbeScanSlot = batch.slot;
    if (state.committedPositionCount() >= state.hello.caps.max_open_positions) return;
    if ([...held.values()].some((h) => h.kind === 'probe')) return;

    let best: { coin: Coin; reserve: number } | null = null;
    for (const coin of coins.values()) {
      if (coin.entered || coin.probed || held.has(coin.mint) || pendingBuy.has(coin.mint)) continue;
      if (batch.slot - coin.lastTradeSlot > 100) continue;
      if (coin.createdSlot >= 0 && batch.slot - coin.createdSlot < 500) continue;
      const curve = state.curves.get(coin.mint);
      if (curve === undefined || curve.complete) continue;
      const reserve = Number(curve.real_quote_reserves);
      if (reserve < 5 * SOL) continue; // cap then allows well over the probe size
      if (Number(state.maxBuyLamports(coin.mint)) < PROBE_LAMPORTS) continue;
      if (best === null || reserve > best.reserve
        || (reserve === best.reserve && coin.mint < best.coin.mint)) {
        best = { coin, reserve };
      }
    }
    if (best === null) return;
    const tx = Number(state.txFeeLamports());
    if (Number(state.freeCashLamports()) < PROBE_LAMPORTS + tx) return;
    if (orders.length >= state.hello.caps.max_orders_per_batch) return;
    best.coin.probed = true;
    held.set(best.coin.mint, { kind: 'probe', sinceSlot: batch.slot, peakValueRatio: 0 });
    pendingBuy.add(best.coin.mint);
    orders.push({
      side: 'buy', mint: best.coin.mint, quote_lamports: BigInt(PROBE_LAMPORTS),
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    });
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      if (firstSlot === null) firstSlot = batch.slot;
      noteFills(batch);
      ingest(state, batch);
      const orders: OrderInput[] = [];
      exitOrders(state, batch, orders);
      mainEntry(state, batch, orders);
      probeEntry(state, batch, orders);
      return orders;
    },
  };
}

// Run only when executed as the entrypoint (node main.ts), not when imported
// by an offline simulator for local testing.
const entryPath = process.argv[1] ?? '';
if (entryPath.endsWith('/main.ts') || entryPath.endsWith('\\main.ts')) {
  await runBot(createStrategy(DEFAULT_PARAMS));
}
