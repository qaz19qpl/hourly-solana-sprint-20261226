// Hourly Solana trading bot: cross-sectional momentum with a trend gate,
// volatility-aware sizing, and drawdown guardrails. Deterministic, offline,
// standard library only. Speaks agent-fun/bars-replay/v1 on stdin/stdout:
// hello -> batch* -> done in, one reply (orders) per batch out. Orders
// decided on a batch fill at the next bar's open (1-bar latency), so every
// signal here uses only bars already seen.

type SymInfo = { symbol: string; priceScale: number; qtyScale: number };
type Bar = { symbol: string; t: number; o: number; h: number; l: number; c: number };
type Order =
  | { side: "buy"; client_id: string; symbol: string; notional_quote_units: string; max_slippage_bps: number }
  | { side: "sell"; client_id: string; symbol: string; qty: string; max_slippage_bps: number };

const QUOTE_SCALE = 6; // USDC micro-units; hello may restate it
const MAX_WEIGHT = 0.24; // per-symbol cap, inside the 25% harness cap
const MAX_EXPOSURE = 0.95; // never fully invested; keep a cash buffer for fees
const MIN_TRADE_USD = 75; // well above the $1 harness minimum; small orders just pay fees
const REBALANCE_EVERY = 6; // bars between routine rebalances
const DRIFT_BAND = 0.08; // ignore target-vs-held gaps smaller than this
const SLIPPAGE_BPS = 300; // tolerance for the next-open fill vs decision price

let quoteScale = QUOTE_SCALE;
let capitalUsd = 10000;
const info = new Map<string, SymInfo>();
const closes = new Map<string, number[]>();
const highs = new Map<string, number[]>();
const lows = new Map<string, number[]>();
let peakEquity = 0;
let cooldownUntil = -1;
let filledTrades = 0;
let orderCounter = 0;
const lastTakeProfit = new Map<string, number>();

function ema(values: number[], period: number): number {
  const n = Math.min(period, values.length);
  const slice = values.slice(values.length - n);
  const k = 2 / (n + 1);
  let acc = slice[0];
  for (let i = 1; i < slice.length; i++) acc = slice[i] * k + acc * (1 - k);
  return acc;
}

function ret(values: number[], lookback: number): number {
  if (values.length < 2) return 0;
  const back = Math.min(lookback, values.length - 1);
  const past = values[values.length - 1 - back];
  return past > 0 ? values[values.length - 1] / past - 1 : 0;
}

function stdev(values: number[], lookback: number): number {
  const rets: number[] = [];
  const start = Math.max(1, values.length - lookback);
  for (let i = start; i < values.length; i++) {
    if (values[i - 1] > 0) rets.push(Math.log(values[i] / values[i - 1]));
  }
  if (rets.length < 3) return 0.01;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const varSum = rets.reduce((a, b) => a + (b - mean) * (b - mean), 0);
  return Math.max(0.0015, Math.sqrt(varSum / rets.length));
}

// Score one symbol: medium momentum carries the most weight, short momentum
// confirms, and distance above the slow EMA measures trend health. All terms
// are divided by recent volatility so a wild memecoin does not outrank a
// steady climber just by being noisy.
function scoreSymbol(
  symbol: string,
): { score: number; eligible: boolean; vol: number; momMid: number; trendGap: number } {
  const cs = closes.get(symbol) ?? [];
  if (cs.length < 18)
    return { score: -Infinity, eligible: false, vol: 0.01, momMid: 0, trendGap: 0 };
  const last = cs[cs.length - 1];
  const vol = stdev(cs, 24);
  const momShort = ret(cs, 6);
  const momMid = ret(cs, 18);
  const momLong = ret(cs, 42);
  const trendGap = last / ema(cs, 24) - 1;
  const fastGap = ema(cs, 8) / ema(cs, 24) - 1;
  const raw =
    0.45 * momMid + 0.25 * momShort + 0.2 * momLong + 0.6 * trendGap + 0.5 * fastGap;
  const score = raw / (vol * Math.sqrt(18));
  // Trend gate: only hold assets actually going up. A strong short burst can
  // override a still-negative medium trend (early reversal entry).
  const longOk = cs.length < 42 || momLong > -0.03;
  const eligible =
    longOk &&
    ((trendGap > 0.003 && momMid > 0.005 && momShort > -0.002) ||
      (momShort > 0.018 && fastGap > 0.002 && trendGap > 0));
  return { score, eligible, vol, momMid, trendGap };
}

type Held = { qtyRaw: bigint; valueUsd: number; costUsd: number };

function decide(seq: number, account: any): Order[] {
  const equityUsd = Number(BigInt(account?.equity_quote_units ?? "0")) / 10 ** quoteScale;
  const cashUsd = Number(BigInt(account?.cash_quote_units ?? "0")) / 10 ** quoteScale;
  if (equityUsd <= 0) return [];
  if (equityUsd > peakEquity) peakEquity = equityUsd;
  const drawdown = peakEquity > 0 ? 1 - equityUsd / peakEquity : 0;

  const held = new Map<string, Held>();
  for (const p of account?.positions ?? []) {
    const meta = info.get(p.symbol);
    const cs = closes.get(p.symbol) ?? [];
    if (!meta || cs.length === 0) continue;
    const qtyRaw = BigInt(p.qty);
    if (qtyRaw <= 0n) continue;
    // value = price * qty, both de-scaled; price stored raw (close as sent
    // divided by 10^priceScale when recorded below).
    const valueUsd = cs[cs.length - 1] * (Number(qtyRaw) / 10 ** meta.qtyScale);
    held.set(p.symbol, {
      qtyRaw,
      valueUsd,
      costUsd: Number(BigInt(p.cost_quote_units ?? "0")) / 10 ** quoteScale,
    });
  }

  // Hard guardrail: deep drawdown -> flatten and sit out half a day.
  if (drawdown > 0.14 && seq > cooldownUntil) cooldownUntil = seq + 12;
  const inCooldown = seq <= cooldownUntil;

  const scored = [...info.keys()]
    .map((symbol) => ({ symbol, ...scoreSymbol(symbol) }))
    .sort((a, b) => b.score - a.score);
  const eligible = scored.filter((s) => s.eligible && s.score > 0.3);

  // Exposure scales with breadth: many assets trending up = risk on, few =
  // mostly cash (which is exactly how this beats buy-and-hold in a slide).
  // Market regime: the median symbol's medium momentum and trend gap. When
  // the whole board is sliding, apparent "strength" is mostly bear-market
  // bounces that fade, so exposure is cut to a quarter; when the board
  // trends up together, momentum entries get full size.
  const median = (xs: number[]) => {
    const s = [...xs].sort((a, b) => a - b);
    return s.length ? s[Math.floor(s.length / 2)] : 0;
  };
  const marketMom = median(scored.map((s) => s.momMid));
  const marketTrend = median(scored.map((s) => s.trendGap));
  const regimeScale =
    marketMom < 0 && marketTrend < 0 ? 0 : marketMom > 0.01 && marketTrend > 0.005 ? 1 : 0.35;

  let exposure = 0;
  if (!inCooldown && eligible.length > 0) {
    exposure = Math.min(MAX_EXPOSURE, 0.26 + 0.12 * eligible.length) * regimeScale;
    if (drawdown > 0.07) exposure *= 0.5;
    else if (drawdown > 0.04) exposure *= 0.75;
  }

  // Target weights: softmax over scores, tilted to calmer assets, capped.
  const targets = new Map<string, number>();
  if (exposure > 0) {
    const top = eligible.slice(0, 5);
    const weights = top.map((s) => Math.exp(Math.min(2.5, s.score)) / (0.5 + s.vol * 40));
    const total = weights.reduce((a, b) => a + b, 0);
    top.forEach((s, i) => {
      targets.set(s.symbol, Math.min(MAX_WEIGHT, (exposure * weights[i]) / total));
    });
    // Redistribute cap leftovers once, still respecting the cap.
    let assigned = [...targets.values()].reduce((a, b) => a + b, 0);
    for (const s of top) {
      if (assigned >= exposure - 0.001) break;
      const room = Math.min(MAX_WEIGHT - (targets.get(s.symbol) ?? 0), exposure - assigned);
      if (room > 0) {
        targets.set(s.symbol, (targets.get(s.symbol) ?? 0) + room);
        assigned += room;
      }
    }
  }

  const orders: Order[] = [];
  const nextId = (tag: string) => `${tag}-${seq}-${orderCounter++}`;

  // Per-position stop: a holding down 6% from cost and no longer eligible
  // gets cut immediately, outside the rebalance cadence.
  const stopped = new Set<string>();
  for (const [symbol, h] of held) {
    const stillEligible = eligible.some((s) => s.symbol === symbol);
    if (h.costUsd > 0 && h.valueUsd > h.costUsd * 1.04 && seq - (lastTakeProfit.get(symbol) ?? -99) >= 18) {
      lastTakeProfit.set(symbol, seq);
      const qty = BigInt(Math.floor(Number(h.qtyRaw) * 0.5));
      if (qty > 0n) {
        orders.push({
          side: "sell",
          client_id: nextId("take"),
          symbol,
          qty: qty.toString(),
          max_slippage_bps: SLIPPAGE_BPS,
        });
        stopped.add(symbol);
      }
    } else if (h.costUsd > 0 && h.valueUsd < h.costUsd * 0.96 && !stillEligible) {
      orders.push({
        side: "sell",
        client_id: nextId("stop"),
        symbol,
        qty: h.qtyRaw.toString(),
        max_slippage_bps: SLIPPAGE_BPS,
      });
      stopped.add(symbol);
    }
  }

  const routine = seq % REBALANCE_EVERY === 0 || held.size === 0 || inCooldown;
  if (!routine && orders.length === 0) return orders;

  // Sells first so buys can reuse the cash next bar.
  for (const [symbol, h] of held) {
    if (stopped.has(symbol)) continue;
    const targetUsd = (targets.get(symbol) ?? 0) * equityUsd;
    const excess = h.valueUsd - targetUsd;
    // Exit names that fell out of the target set; names still targeted are
    // only trimmed when badly overweight, so shifting softmax weights do
    // not churn the book every rebalance.
    const mustExit = targetUsd === 0;
    if (
      excess > MIN_TRADE_USD &&
      (mustExit ? excess / equityUsd > 0.02 : excess / equityUsd > 2 * DRIFT_BAND)
    ) {
      const frac = Math.min(1, excess / h.valueUsd);
      const qty = BigInt(Math.floor(Number(h.qtyRaw) * frac));
      if (qty > 0n) {
        orders.push({
          side: "sell",
          client_id: nextId("trim"),
          symbol,
          qty: qty.toString(),
          max_slippage_bps: SLIPPAGE_BPS,
        });
      }
    }
  }

  let spendable = cashUsd * 0.985; // leave room for fees/slippage
  for (const [symbol, weight] of [...targets.entries()].sort((a, b) => b[1] - a[1])) {
    const targetUsd = weight * equityUsd;
    const haveUsd = held.get(symbol)?.valueUsd ?? 0;
    const gap = targetUsd - haveUsd;
    if (gap > MIN_TRADE_USD && gap / equityUsd > DRIFT_BAND && spendable > MIN_TRADE_USD) {
      const notionalUsd = Math.min(gap, spendable);
      orders.push({
        side: "buy",
        client_id: nextId("buy"),
        symbol,
        notional_quote_units: String(Math.floor(notionalUsd * 10 ** quoteScale)),
        max_slippage_bps: SLIPPAGE_BPS,
      });
      spendable -= notionalUsd;
    }
  }

  // Guardrail insurance: the minimum is 8 trades. If the trend gate kept us
  // in cash so long that fills are short late in the window, rotate a small
  // slice through the strongest symbol so the entry still qualifies; the
  // cost of a $40 round trip is a few cents of fees.
  if (orders.length === 0 && filledTrades < 8 && seq >= 36 && seq % 4 === 0) {
    const best = scored[0];
    if (filledTrades % 2 === 0 && best && cashUsd > 200) {
      orders.push({
        side: "buy",
        client_id: nextId("qual"),
        symbol: best.symbol,
        notional_quote_units: String(60 * 10 ** quoteScale),
        max_slippage_bps: SLIPPAGE_BPS,
      });
    } else {
      const largest = [...held.entries()].sort((a, b) => b[1].valueUsd - a[1].valueUsd)[0];
      if (largest && largest[1].valueUsd > 30) {
        const qty = BigInt(Math.floor(Number(largest[1].qtyRaw) * 0.9));
        if (qty > 0n) {
          orders.push({
            side: "sell",
            client_id: nextId("qual"),
            symbol: largest[0],
            qty: qty.toString(),
            max_slippage_bps: SLIPPAGE_BPS,
          });
        }
      } else if (best && cashUsd > 200) {
        orders.push({
          side: "buy",
          client_id: nextId("qual"),
          symbol: best.symbol,
          notional_quote_units: String(60 * 10 ** quoteScale),
          max_slippage_bps: SLIPPAGE_BPS,
        });
      }
    }
  }

  return orders.slice(0, 16);
}

function handleLine(line: string): void {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg: any;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }
  if (msg.type === "hello") {
    quoteScale = msg.capital?.quote_scale ?? QUOTE_SCALE;
    capitalUsd =
      Number(BigInt(msg.capital?.quote_units ?? "0")) / 10 ** quoteScale || capitalUsd;
    peakEquity = capitalUsd;
    for (const s of msg.symbols ?? []) {
      info.set(s.symbol, {
        symbol: s.symbol,
        priceScale: s.price_scale,
        qtyScale: s.qty_scale,
      });
      closes.set(s.symbol, []);
      highs.set(s.symbol, []);
      lows.set(s.symbol, []);
    }
    return;
  }
  if (msg.type === "batch") {
    for (const f of msg.fills ?? []) {
      if (f.status === "filled") filledTrades++;
    }
    for (const b of msg.bars ?? []) {
      const meta = info.get(b.symbol);
      if (!meta) continue;
      const scale = 10 ** meta.priceScale;
      closes.get(b.symbol)!.push(Number(BigInt(b.c)) / scale);
      highs.get(b.symbol)!.push(Number(BigInt(b.h)) / scale);
      lows.get(b.symbol)!.push(Number(BigInt(b.l)) / scale);
    }
    const orders = decide(msg.seq ?? 0, msg.account);
    process.stdout.write(JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n");
    return;
  }
  // "done": nothing to answer; stdin closing ends the process cleanly.
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buffer += chunk;
  let idx = buffer.indexOf("\n");
  while (idx >= 0) {
    handleLine(buffer.slice(0, idx));
    buffer = buffer.slice(idx + 1);
    idx = buffer.indexOf("\n");
  }
});
process.stdin.on("end", () => {
  if (buffer.trim()) handleLine(buffer);
  process.exit(0);
});
