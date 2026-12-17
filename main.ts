// SPDX-License-Identifier: MIT
// Absorption Sprint — deterministic paper-trading bot for pumpfun-forward-6h.
//
// Idea, from studying the dev window's forward returns: chasing coins whose
// price already pumped has negative expectancy after the ~1.25%/side curve
// fees. The pocket with a fat right tail is absorption: strong net buy flow
// over 3 minutes while the price is flat-to-down (buyers absorbing sells),
// the creator has not sold, on a young coin with a modest real reserve.
// We enter small (the 1%-of-real-reserve order cap binds anyway), cut
// losers at -8%, let winners run to +40% with a trailing stop, and pyramid
// only into positions already up >10%. One entry per coin, ever: re-entering
// a coin that already stopped us out was pure fee bleed in testing.
// If round trips fall behind the pace needed for the 20-coin guardrail,
// entry thresholds relax in two tiers so the bar is met in quiet windows.
//
// Protocol: agent-fun/replay/v2, NDJSON on stdin/stdout, one reply per batch.
// No clock, no randomness, no network: fully deterministic.

const SOL = 1_000_000_000;

// ---- strategy parameters (tuned on the dev window, checked per 6h quarter)
const P = {
  ageMin: 5, ageMax: 1800,          // seconds since create
  realMin: 1.5, realMax: 40,        // real SOL reserve window
  flowWin: 180,                     // net-flow lookback, seconds
  netFlow: 0.5,                     // min net buy flow over flowWin, SOL
  buyRatio: 1.5,                    // buy SOL >= ratio * sell SOL + 0.3
  uniqBuyers: 5,                    // distinct buyers over flowWin
  pxMin: -0.25, pxMax: 0.10,        // price change over flowWin (absorption)
  sizeSol: 0.2, minSizeSol: 0.02,   // initial order (cap usually binds)
  capFrac: 0.0095,                  // stay under 1% of real reserve
  tp: 0.40, sl: -0.08,
  trailArm: 0.10, trailDd: 0.08,    // trailing stop once up 10%
  trailArm2: 0.50, trailDd2: 0.18,  // wider trail for big winners
  holdMax: 600, staleSec: 90,       // time stop / dead-coin stop
  revSell: 1.2,                     // flow-reversal exit (30s sells exceed buys)
  repeatEvery: 15, repeatMinPnl: 0.10, maxPosSol: 1.4, // pyramid winners only
  maxPositions: 5, maxOrders: 16,
};

interface Trade { t: number; px: number; buy: number; sell: number; user: string }
interface Curve {
  mint: string; born: number; creator: string | null; creatorSold: boolean;
  vsol: number; vtok: number; real: number; lastT: number; complete: boolean;
  hist: Trade[];
}
interface Held { entryT: number; peakPx: number; lastAddT: number }

const curves = new Map<string, Curve>();
const held = new Map<string, Held>();
const entered = new Set<string>();          // one entry per coin, ever
const pending = new Map<string, { side: string; mint: string }>();
const boughtSol = new Map<string, number>();
const roundTripped = new Set<string>();
let cash = 10 * SOL;
let startT = -1;
let nowT = 0;
let orderSeq = 0;

function price(c: Curve): number { return c.vtok > 0 ? c.vsol / c.vtok : 0; }

function getCurve(mint: string, t: number): Curve {
  let c = curves.get(mint);
  if (!c) {
    c = { mint, born: t, creator: null, creatorSold: false, vsol: 30 * SOL,
          vtok: 1.073e15, real: 0, lastT: t, complete: false, hist: [] };
    curves.set(mint, c);
  }
  return c;
}

function applyEvent(e: any, touched: Set<string>): void {
  const t = Number(e.timestamp ?? nowT);
  if (startT < 0) startT = t;
  nowT = Math.max(nowT, t);
  const c = getCurve(e.mint, t);
  touched.add(e.mint);
  if (e.event === "CreateEvent") {
    c.born = t; c.creator = e.creator ?? null;
    c.vsol = Number(e.virtual_quote_reserves); c.vtok = Number(e.virtual_token_reserves);
    c.real = 0;
  } else if (e.event === "TradeEvent") {
    if (!c.creator && e.creator) c.creator = e.creator;
    c.vsol = Number(e.virtual_quote_reserves); c.vtok = Number(e.virtual_token_reserves);
    c.real = Number(e.real_quote_reserves);
    const amt = Number(e.quote_amount) / SOL;
    if (c.creator && e.user === c.creator && !e.is_buy) c.creatorSold = true;
    c.hist.push({ t, px: price(c), buy: e.is_buy ? amt : 0, sell: e.is_buy ? 0 : amt, user: e.user });
    while (c.hist.length && c.hist[0].t < t - 300) c.hist.shift();
  } else if (e.event === "CompleteEvent") {
    c.complete = true;
  }
  c.lastT = t;
}

function flow(c: Curve, win: number): { buy: number; sell: number; uniq: number; px0: number } {
  let buy = 0, sell = 0, px0 = 0;
  const users = new Set<string>();
  for (const h of c.hist) {
    if (h.t >= nowT - win) {
      if (!px0) px0 = h.px;
      buy += h.buy; sell += h.sell;
      if (h.buy > 0) users.add(h.user);
    }
  }
  return { buy, sell, uniq: users.size, px0 };
}

// ---- decision logic, once per batch ---------------------------------------

function decide(batch: any): any[] {
  const orders: any[] = [];
  const positions = new Map<string, { tokens: number; cost: number }>();
  for (const p of batch.account?.positions ?? []) {
    positions.set(p.mint, { tokens: Number(p.token_amount), cost: Number(p.cost_lamports) });
  }
  cash = Number(batch.account?.cash_lamports ?? cash);
  for (const f of batch.fills ?? []) {
    pending.delete(f.client_id);
    if (f.status === "filled" && f.side === "buy") {
      boughtSol.set(f.mint, (boughtSol.get(f.mint) ?? 0) + Number(f.quote_lamports) / SOL);
    }
    if (f.status === "filled" && f.side === "sell" && (boughtSol.get(f.mint) ?? 0) >= 0.01) {
      roundTripped.add(f.mint);
    }
  }
  for (const mint of [...held.keys()]) if (!positions.has(mint)) held.delete(mint);
  for (const mint of positions.keys()) {
    if (!held.has(mint)) {
      const c = curves.get(mint);
      held.set(mint, { entryT: nowT, peakPx: c ? price(c) : 0, lastAddT: nowT });
    }
  }
  const pendingMints = new Set([...pending.values()].map((o) => o.mint));
  const pendingBuys = [...pending.values()].filter((o) => o.side === "buy").length;

  const send = (o: any) => {
    o.client_id = "o" + (++orderSeq);
    pending.set(o.client_id, { side: o.side, mint: o.mint });
    orders.push(o);
  };

  // exits first, then pyramid adds into proven winners
  for (const [mint, pos] of positions) {
    if (orders.length >= P.maxOrders || pendingMints.has(mint)) continue;
    const c = curves.get(mint); const h = held.get(mint);
    if (!c || !h || pos.tokens <= 0) continue;
    const px = price(c);
    h.peakPx = Math.max(h.peakPx, px);
    const entryPx = pos.cost / pos.tokens;
    const gross = c.vsol - (c.vsol * c.vtok) / (c.vtok + pos.tokens);
    const pnlr = (gross * (1 - 0.0125)) / pos.cost - 1;
    const f30 = flow(c, 30);
    const peakGain = entryPx > 0 ? h.peakPx / entryPx - 1 : 0;
    const trailDd = peakGain >= P.trailArm2 ? P.trailDd2 : P.trailDd;
    let exit = false;
    if (c.complete) exit = true;
    else if (pnlr >= P.tp) exit = true;
    else if (pnlr <= P.sl) exit = true;
    else if (peakGain >= P.trailArm && px <= h.peakPx * (1 - trailDd)) exit = true;
    else if (nowT - h.entryT >= P.holdMax) exit = true;
    else if (nowT - c.lastT >= P.staleSec && pnlr < 0.02) exit = true;
    else if (f30.sell > f30.buy + P.revSell && pnlr < 0.05 && nowT - h.entryT > 20) exit = true;
    if (exit) {
      send({ side: "sell", mint, token_amount: String(Math.floor(pos.tokens)), max_slippage_bps: 2000 });
      continue;
    }
    if (nowT - h.lastAddT >= P.repeatEvery && pnlr > P.repeatMinPnl && pos.cost / SOL < P.maxPosSol) {
      const f = flow(c, P.flowWin);
      if (f.buy - f.sell >= P.netFlow * 0.7 && f.buy >= P.buyRatio * f.sell) {
        const amt = Math.min(P.sizeSol * SOL, P.capFrac * c.real, cash * 0.5, P.maxPosSol * SOL - pos.cost);
        if (amt >= P.minSizeSol * SOL) {
          h.lastAddT = nowT;
          send({ side: "buy", mint, quote_lamports: String(Math.floor(amt)), max_slippage_bps: 1200 });
        }
      }
    }
  }

  // entries: absorption scan over coins that traded in this batch
  const room = P.maxPositions - positions.size - pendingBuys;
  if (room > 0 && orders.length < P.maxOrders) {
    // guardrail pace: 20 round trips per 6h; relax if behind after 1h
    const elapsed = startT >= 0 ? nowT - startT : 0;
    const pace = elapsed / 1080;
    let tier = 0;
    if (elapsed > 3600 && roundTripped.size < pace) tier = 1;
    if (elapsed > 3600 && roundTripped.size < pace * 0.55) tier = 2;
    const netFlow = P.netFlow * (tier === 1 ? 0.6 : tier === 2 ? 0.35 : 1);
    const uniqNeed = P.uniqBuyers - (tier >= 1 ? 1 : 0) - (tier >= 2 ? 1 : 0);
    const pxMax = P.pxMax + (tier >= 1 ? 0.05 : 0) + (tier >= 2 ? 0.05 : 0);

    const cand: { score: number; c: Curve }[] = [];
    for (const mint of touchedSet) {
      if (positions.has(mint) || pendingMints.has(mint) || entered.has(mint)) continue;
      const c = curves.get(mint);
      if (!c || c.complete || c.creatorSold) continue;
      const age = nowT - c.born;
      if (age < P.ageMin || age > P.ageMax) continue;
      const real = c.real / SOL;
      if (real < P.realMin || real > P.realMax) continue;
      const f = flow(c, P.flowWin);
      if (f.buy - f.sell < netFlow || f.buy < P.buyRatio * f.sell + 0.3 || f.uniq < uniqNeed) continue;
      if (!f.px0) continue;
      const chg = price(c) / f.px0 - 1;
      if (chg < P.pxMin || chg > pxMax) continue;
      const f10 = flow(c, 10);
      if (f10.px0 && price(c) < f10.px0 * 0.995) continue; // need an uptick, not a falling knife
      cand.push({ score: (f.buy - f.sell) + f.uniq * 0.05 + chg, c });
    }
    cand.sort((a, b) => b.score - a.score || (a.c.mint < b.c.mint ? -1 : 1));
    for (const { c } of cand.slice(0, room)) {
      if (orders.length >= P.maxOrders) break;
      const amt = Math.min(P.sizeSol * SOL, P.capFrac * c.real, Math.max(0, cash - 0.2 * SOL));
      if (amt < P.minSizeSol * SOL) continue;
      entered.add(c.mint);
      send({ side: "buy", mint: c.mint, quote_lamports: String(Math.floor(amt)), max_slippage_bps: 1200 });
    }
  }
  return orders;
}

let touchedSet = new Set<string>();

// ---- wire: NDJSON lines in, one reply per batch out ------------------------
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buf += chunk;
  let i: number;
  while ((i = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1);
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.type === "hello") {
      cash = Number(msg.capital?.lamports ?? cash);
    } else if (msg.type === "batch") {
      touchedSet = new Set<string>();
      for (const e of msg.events ?? []) applyEvent(e, touchedSet);
      for (const m of msg.marks ?? []) {
        const c = getCurve(m.mint, nowT);
        c.vsol = Number(m.virtual_quote_reserves); c.vtok = Number(m.virtual_token_reserves);
        c.real = Number(m.real_quote_reserves);
      }
      const orders = decide(msg);
      process.stdout.write(JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n");
    }
  }
});
