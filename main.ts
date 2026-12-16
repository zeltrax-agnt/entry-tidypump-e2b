// Broad Crowd Pyramid Harvester — pump.fun 6h paper-trading replay entry.
//
// Breadth first, concentration second, harvest always. The bot probes only
// mints where a broad crowd is absorbing real selling without the price
// giving way: many distinct buyers in a short tape window, no single wallet
// dominating, the creator not selling into it, price pulled back from its
// peak but not dead, and real reserve already in a proven band. It holds at
// most two positions at once and pyramids into them with cap-paced adds every
// batch (pending adds included) while flow stays supportive, up to a per-mint
// cap — size is earned by confirmed demand, not guessed at entry. Winners are
// harvested in stages (bank most at ~1.77x, more at ~1.84x) and the remainder
// rides a trailing exit; losers are cut on a tight stop, a collapse in net
// flow, staleness, or a time stop, recycling the slots across many mints over
// the window. Reserve accounting tracks the bot's own curve offset from its
// fills, so price, real reserve, exit value, and the per-batch order cap are
// all computed on true (recorded + offset) reserves. Paper trading only;
// deterministic: no clock, no randomness, no network, iteration only over
// insertion-ordered maps.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

export const DEFAULTS = {
  WINDOW: 63,
  MIN_RQ: 13,
  MAX_RQ: 68,
  MIN_AGE: 152,
  MAX_AGE: 30000,
  PROBE_SOL: 0.24,
  MINT_CAP_SOL: 6.9,
  CASH_RESERVE_SOL: 0.35,
  HARVEST1_X: 1.77,
  HARVEST2_X: 1.84,
  TRAIL: 0.163,
  TRAIL_ARM_X: 1.19,
  STOP_X: 0.947,
  COOLDOWN: 84,
  MAX_EPISODES: 2,
  BUY_SLIP_BPS: 3000,
  SELL_SLIP_BPS: 10000,
  DIP_HI: 0.98, DIP_LO: 0.56, RUN_LO: 0.84, RUN_HI: 5.26, MAX_BUYER_SHARE: 0.41,
  G1_BUYERS: 7, G1_BUYS: 3, G1_BUYSOL: 3.12, G1_NET: -0.44, G1_SELL: 1.48,
  G2_BUYERS: 14, G2_BUYSOL: 2.46, G2_SELL: 2.37, G2_NET: -0.52,
  ADD_DIP: 1.023, ADD_XLO: 0.81, ADD_XHI: 9, ADD_NET: 0.034, ADD_BUYERS: 0, ADD_BUYSOL: 1.83, ADD_MAX_SOL: 99,
  H1_FRAC: 0.72, H2_FRAC: 0.52, TIME1: 1604, TIME1_X: 0.89, TIME2: 6000, TIME2_X: 1.35,
  CREATOR_SELL_MAX: 0.065, SCORE_ABS: 0.8, ADD_PENDING_OK: 1, MAX_POS: 2,
};
export type Params = typeof DEFAULTS;

interface TapeEvent {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
}

interface MintInfo {
  createdSlot: number | null;
  creator: string | null;
  firstPrice: number;
  peakPrice: number;
  peakRq: number;
  lastTradeSlot: number;
  tape: TapeEvent[];
  tapeHead: number;
  lastEvalSlot: number;
  episodes: number;
  cooldownUntil: number;
  // episode state
  stage: number;
  peakX: number;
  entrySlot: number;
  lastBuyPrice: number;
  lastHarvestX: number;
  boughtSol: number;
  offQ: number; // SOL of own net buy quote still in the curve (reserve offset)
  offT: number; // tokens of own net buys
}


function infoFor(infos: Map<string, MintInfo>, mint: string): MintInfo {
  let m = infos.get(mint);
  if (!m) {
    m = {
      createdSlot: null, creator: null, firstPrice: 0, peakPrice: 0, peakRq: 0,
      lastTradeSlot: -1, tape: [], tapeHead: 0, lastEvalSlot: -999,
      episodes: 0, cooldownUntil: 0, stage: 0, peakX: 0, entrySlot: -1,
      lastBuyPrice: 0, lastHarvestX: 0, boughtSol: 0, offQ: 0, offT: 0,
    };
    infos.set(mint, m);
  }
  return m;
}

interface Flow {
  buySol: number; sellSol: number; buys: number; sells: number;
  buyers: number; maxBuyerShare: number; creatorSellSol: number;
}

function flow(m: MintInfo, nowSlot: number, window: number): Flow {
  const from = nowSlot - window;
  let buySol = 0, sellSol = 0, buys = 0, sells = 0, creatorSellSol = 0;
  const byBuyer = new Map<string, number>();
  for (let i = m.tape.length - 1; i >= m.tapeHead; i--) {
    const t = m.tape[i];
    if (t.slot < from) break;
    if (t.buy) {
      buySol += t.sol; buys++;
      byBuyer.set(t.user, (byBuyer.get(t.user) ?? 0) + t.sol);
    } else {
      sellSol += t.sol; sells++;
      if (m.creator !== null && t.user === m.creator) creatorSellSol += t.sol;
    }
  }
  let maxBuyer = 0;
  for (const v of byBuyer.values()) if (v > maxBuyer) maxBuyer = v;
  return {
    buySol, sellSol, buys, sells,
    buyers: byBuyer.size,
    maxBuyerShare: buySol > 0 ? maxBuyer / buySol : 1,
    creatorSellSol,
  };
}

export function createBot(P: Params) {
  const infos = new Map<string, MintInfo>();
  return {
  onBatch(state: any, batch: any) {
    const slot = batch.slot;
    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;
    const tx = state.txFeeLamports();
    let free = state.freeCashLamports();

    // --- ingest events into per-mint tape ---------------------------------
    const touched = new Set<string>();
    for (const e of batch.events) {
      const m = infoFor(infos, e.mint);
      touched.add(e.mint);
      if (e.event === 'CreateEvent') {
        m.createdSlot = e.slot;
        m.creator = e.creator;
        const vt = Number(BigInt(e.virtual_token_reserves));
        const vq = Number(BigInt(e.virtual_quote_reserves));
        if (vt > 0) m.firstPrice = vq / vt;
      } else if (e.event === 'TradeEvent') {
        m.lastTradeSlot = e.slot;
        if (m.creator === null) m.creator = e.creator;
        m.tape.push({
          slot: e.slot, buy: e.is_buy,
          sol: Number(BigInt(e.quote_amount)) / 1e9, user: e.user,
        });
        // prune tape older than the window (amortised)
        while (m.tapeHead < m.tape.length && m.tape[m.tapeHead].slot < slot - P.WINDOW) m.tapeHead++;
        if (m.tapeHead > 512) { m.tape.splice(0, m.tapeHead); m.tapeHead = 0; }
      }
    }
    // fills: remember our own buy prices / sizes for episode bookkeeping
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      const m = infoFor(infos, f.mint);
      const qSol = Number(BigInt(f.quote_lamports)) / 1e9;
      const toks = Number(BigInt(f.token_amount));
      if (f.side === 'buy') {
        m.boughtSol += qSol;
        m.offQ += qSol / 1.0125; m.offT += toks;
        if (m.entrySlot < 0) m.entrySlot = f.decided_slot;
      } else {
        m.offQ -= qSol / 0.9875; m.offT -= toks;
      }
    }

    const pendingBuy = new Set<string>();
    const pendingSell = new Set<string>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'buy') pendingBuy.add(p.order.mint);
      else pendingSell.add(p.order.mint);
    }

    // True reserves: batch events carry recorded reserves, marks carry
    // recorded+own-offset. When an event touched the mint this batch the
    // curve in state is the recorded one, so add our offset back.
    const resOf = (mint: string) => {
      const c = state.curves.get(mint);
      if (!c) return null;
      const m = infoFor(infos, mint);
      const add = touched.has(mint) ? 1 : 0;
      return {
        vq: Number(c.virtual_quote_reserves) / 1e9 + add * m.offQ,
        vt: Number(c.virtual_token_reserves) - add * m.offT,
        rq: Number(c.real_quote_reserves) / 1e9 + add * m.offQ,
        rt: Number(c.real_token_reserves) - add * m.offT,
      };
    };
    const priceOf = (mint: string): number => {
      const r = resOf(mint);
      return r && r.vt > 0 ? (r.vq * 1e9) / r.vt : 0;
    };
    const rqOf = (mint: string): number => resOf(mint)?.rq ?? 0;
    const capOf = (mint: string): number => Math.max(0, rqOf(mint)) * (state.hello.caps.max_order_bps_of_real_reserve / 10000);
    // SOL a full exit would gross right now, walking the curve (before fees).
    const exitValueSol = (mint: string, tokens: bigint): number => {
      const r = resOf(mint);
      if (!r || tokens === 0n) return 0;
      const t = Number(tokens);
      if (r.vt <= 0 || r.vq <= 0) return 0;
      return r.vq - (r.vq * r.vt) / (r.vt + t);
    };

    // --- manage open positions first (exits and adds) ----------------------
    for (const [mint, pos] of state.positions) {
      const m = infoFor(infos, mint);
      const price = priceOf(mint);
      const rq = rqOf(mint);
      if (price > m.peakPrice) m.peakPrice = price;
      if (rq > m.peakRq) m.peakRq = rq;
      const costSol = Number(pos.cost_lamports) / 1e9;
      if (costSol <= 0) continue;
      const valueSol = exitValueSol(mint, pos.token_amount) * 0.9875;
      const x = valueSol / costSol;
      if (x > m.peakX) m.peakX = x;
      const age = m.entrySlot >= 0 ? slot - m.entrySlot : 0;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete || pendingSell.has(mint)) continue;

      const sell = (frac: number) => {
        if (orders.length >= maxOrders) return;
        let amt = (pos.token_amount * BigInt(Math.round(frac * 1000))) / 1000n;
        if (amt === 0n) amt = pos.token_amount;
        orders.push({ side: 'sell', mint, token_amount: amt, max_slippage_bps: P.SELL_SLIP_BPS });
        pendingSell.add(mint);
      };

      const f = flow(m, slot, P.WINDOW);
      const net = f.buySol - f.sellSol;
      let exited = false;
      if (x <= P.STOP_X && age > 30) { sell(1); exited = true; }
      else if (m.peakX >= P.TRAIL_ARM_X && x <= m.peakX * (1 - P.TRAIL)) { sell(1); exited = true; }
      else if (net < -Math.max(2.5, 0.3 * rq) && x < 1.1 && age > 60) { sell(1); exited = true; }
      else if (age > P.TIME1 && x < P.TIME1_X) { sell(1); exited = true; }
      else if (age > P.TIME2 && x < P.TIME2_X) { sell(1); exited = true; }
      else if (slot - m.lastTradeSlot > 1400 && x < 1.2 && age > 200) { sell(1); exited = true; }
      else if (rq >= 76 && x >= 1.5 && m.stage < 2) { sell(0.5); m.stage = 2; m.lastHarvestX = x; }
      else if (x >= P.HARVEST2_X && m.stage < 2) { sell(P.H2_FRAC); m.stage = 2; m.lastHarvestX = x; }
      else if (x >= P.HARVEST1_X && m.stage < 1) { sell(P.H1_FRAC); m.stage = 1; m.lastHarvestX = x; }

      if (exited) {
        m.cooldownUntil = slot + P.COOLDOWN;
        m.stage = 0; m.peakX = 0; m.entrySlot = -1; m.boughtSol = 0; m.lastHarvestX = 0;
        continue;
      }
      if (pendingSell.has(mint) || (pendingBuy.has(mint) && !P.ADD_PENDING_OK)) continue;

      // cap-paced pyramid add: only into confirmed strength
      let pendingSol = 0;
      for (const p of state.pending.values()) if (p.order.side === 'buy' && p.order.mint === mint) pendingSol += Number(BigInt(p.order.quote_lamports)) / 1e9;
      const committed = Math.max(costSol, m.boughtSol) + pendingSol;
      const reserve = x >= 1.3 ? 0.05 : P.CASH_RESERVE_SOL;
      const cashForAdd = Number(free) / 1e9 - reserve;
      const capSol = capOf(mint) * 0.995;
      const addSol = Math.min(capSol, P.ADD_MAX_SOL, P.MINT_CAP_SOL - committed, cashForAdd);
      const harvestBlock = m.lastHarvestX > 0 && x < m.lastHarvestX * 1.15;
      // Same creator-distribution guard as entry: never pyramid into a mint
      // whose creator is actively selling in the current tape window, even
      // if net flow is still positive — adds should follow the crowd, not
      // provide exit liquidity for the creator.
      if (
        addSol >= 0.03 && rq < 55 && x >= P.ADD_XLO && x < P.ADD_XHI && !harvestBlock &&
        f.creatorSellSol <= P.CREATOR_SELL_MAX &&
        (m.lastBuyPrice === 0 || price <= m.lastBuyPrice * P.ADD_DIP) &&
        net > P.ADD_NET && f.buyers >= P.ADD_BUYERS && f.buySol >= P.ADD_BUYSOL && orders.length < maxOrders
      ) {
        const amt = BigInt(Math.floor(addSol * 1e9));
        if (free >= amt + tx) {
          orders.push({ side: 'buy', mint, quote_lamports: amt, max_slippage_bps: P.BUY_SLIP_BPS });
          free -= amt + tx;
          pendingBuy.add(mint);
          m.lastBuyPrice = price;
        }
      }
    }

    // --- new probes ---------------------------------------------------------
    let slotsFree = Math.min(state.hello.caps.max_open_positions, P.MAX_POS) - state.committedPositionCount();
    if (slotsFree > 0 && orders.length < maxOrders) {
      interface Cand { mint: string; score: number; price: number; capSol: number }
      const cands: Cand[] = [];
      for (const mint of touched) {
        if (state.positions.has(mint) || pendingBuy.has(mint)) continue;
        const m = infoFor(infos, mint);
        if (slot < m.cooldownUntil || m.episodes >= P.MAX_EPISODES) continue;
        if (slot - m.lastEvalSlot < 4) continue;
        m.lastEvalSlot = slot;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        const rq = rqOf(mint);
        if (rq < P.MIN_RQ || rq > P.MAX_RQ) continue;
        const age = m.createdSlot !== null ? slot - m.createdSlot : P.MAX_AGE + 1;
        if (age < P.MIN_AGE || age > P.MAX_AGE) continue;
        const price = priceOf(mint);
        if (price <= 0) continue;
        if (price > m.peakPrice) m.peakPrice = price;
        if (m.firstPrice > 0) {
          const run = price / m.firstPrice;
          if (run < P.RUN_LO || run > P.RUN_HI) continue;
        }
        if (m.peakPrice > 0 && (price > m.peakPrice * P.DIP_HI || price < m.peakPrice * P.DIP_LO)) continue; // dip, not top, not dead
        const f = flow(m, slot, P.WINDOW);
        const net = f.buySol - f.sellSol;
        if (f.creatorSellSol > P.CREATOR_SELL_MAX) continue;
        if (f.maxBuyerShare > P.MAX_BUYER_SHARE) continue;
        const crowdMomentum =
          f.buyers >= P.G1_BUYERS && f.buys >= P.G1_BUYS && f.buySol >= P.G1_BUYSOL &&
          net >= P.G1_NET && f.sellSol >= P.G1_SELL;
        const absorption =
          f.buyers >= P.G2_BUYERS && f.buySol >= P.G2_BUYSOL && f.sellSol >= P.G2_SELL &&
          net >= P.G2_NET;
        if (!crowdMomentum && !absorption) continue;
        const capSol = capOf(mint) * 0.995;
        if (capSol < 0.03) continue;
        const score = net * Math.sqrt(f.buyers) * (absorption && !crowdMomentum ? P.SCORE_ABS : 1);
        cands.push({ mint, score, price, capSol });
      }
      cands.sort((a, b) => b.score - a.score);
      for (const c of cands) {
        if (slotsFree <= 0 || orders.length >= maxOrders) break;
        const cashSol = Number(free) / 1e9 - P.CASH_RESERVE_SOL;
        const probeSol = Math.min(c.capSol, P.PROBE_SOL, cashSol);
        if (probeSol < 0.03) continue;
        const amt = BigInt(Math.floor(probeSol * 1e9));
        if (free < amt + tx) continue;
        orders.push({ side: 'buy', mint: c.mint, quote_lamports: amt, max_slippage_bps: P.BUY_SLIP_BPS });
        free -= amt + tx;
        slotsFree--;
        const m = infoFor(infos, c.mint);
        m.episodes++;
        m.stage = 0; m.peakX = 0; m.entrySlot = slot;
        m.lastBuyPrice = c.price; m.lastHarvestX = 0; m.boughtSol = 0;
      }
    }

    return orders;
  },
  };
}
if (process.argv[1]?.endsWith('main.ts')) await runBot(createBot(DEFAULTS));
