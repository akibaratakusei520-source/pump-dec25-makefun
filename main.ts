// Pump.fun 6H Paper Sprint (Dec 25) entry.
// Selective momentum, capital-preservation first: small fixed stakes only
// on curves already showing repeated buying, hard take-profit / stop-loss /
// time exits, at most eight positions at once. Speaks agent-fun/replay/v2
// on stdin/stdout with no dependencies.

const SOL = 1_000_000_000n;
const STAKE = 60_000_000n; // 0.06 SOL per entry, well over the 0.01 round-trip bar
const MAX_POSITIONS = 8;
const MAX_ENTRIES = 70;
const TAKE_PROFIT = 1.25;
const STOP_LOSS = 0.80;
const MAX_HOLD_SLOTS = 2400; // roughly sixteen minutes of slots

interface Coin {
  trades: number;
  buys: number;
  sells: number;
  buyVol: bigint;
  sellVol: bigint;
  firstPrice: number;
  lastPrice: number;
  peakPrice: number;
  realQuote: bigint;
  virtualToken: bigint;
  virtualQuote: bigint;
  lastBuySlot: number;
  complete: boolean;
  cooldownUntil: number;
}

interface Held {
  tokens: bigint;
  cost: bigint;
  sinceSlot: number;
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const pending = new Set<string>();
let caps = { max_open_positions: MAX_POSITIONS, max_order_bps_of_real_reserve: 500, max_orders_per_batch: 16 };
let cash = 0n;
let entriesMade = 0;
let orderSeq = 0;

function priceOf(vq: bigint, vt: bigint): number {
  if (vt === 0n) return 0;
  return Number(vq) / Number(vt);
}

function coinFor(mint: string): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      trades: 0, buys: 0, sells: 0, buyVol: 0n, sellVol: 0n,
      firstPrice: 0, lastPrice: 0, peakPrice: 0, realQuote: 0n,
      virtualToken: 0n, virtualQuote: 0n, lastBuySlot: -1,
      complete: false, cooldownUntil: 0,
    };
    coins.set(mint, c);
  }
  return c;
}

function applyEvent(e: any, slot: number): void {
  if (!e || typeof e.mint !== "string") return;
  const c = coinFor(e.mint);
  if (e.event === "CompleteEvent") {
    c.complete = true;
    return;
  }
  if (e.event === "CreateEvent") {
    c.virtualToken = BigInt(e.virtual_token_reserves ?? 0);
    c.virtualQuote = BigInt(e.virtual_quote_reserves ?? e.virtual_sol_reserves ?? 0);
    c.lastPrice = priceOf(c.virtualQuote, c.virtualToken);
    c.firstPrice = c.lastPrice;
    c.peakPrice = c.lastPrice;
    return;
  }
  if (e.event !== "TradeEvent") return;
  c.trades += 1;
  const amount = BigInt(e.quote_amount ?? e.sol_amount ?? 0);
  if (e.is_buy) {
    c.buys += 1;
    c.buyVol += amount;
    c.lastBuySlot = slot;
  } else {
    c.sells += 1;
    c.sellVol += amount;
  }
  c.virtualToken = BigInt(e.virtual_token_reserves ?? c.virtualToken);
  c.virtualQuote = BigInt(e.virtual_quote_reserves ?? e.virtual_sol_reserves ?? c.virtualQuote);
  c.realQuote = BigInt(e.real_quote_reserves ?? e.real_sol_reserves ?? c.realQuote);
  const p = priceOf(c.virtualQuote, c.virtualToken);
  if (p > 0) {
    if (c.firstPrice === 0) c.firstPrice = p;
    c.lastPrice = p;
    if (p > c.peakPrice) c.peakPrice = p;
  }
}

function sellValue(c: Coin, tokens: bigint): bigint {
  // Gross curve proceeds for selling every token back into the reserves.
  const denom = c.virtualToken + tokens;
  if (denom === 0n || tokens === 0n) return 0n;
  return (c.virtualQuote * tokens) / denom;
}

function decide(slot: number): any[] {
  const orders: any[] = [];
  const room = Math.min(caps.max_orders_per_batch, 12);

  // Exits first: take profit, cut losses, never marry a memecoin.
  for (const [mint, h] of held) {
    if (orders.length >= room) break;
    if (pending.has(mint) || h.tokens === 0n) continue;
    const c = coins.get(mint);
    if (!c || c.complete) continue;
    const value = sellValue(c, h.tokens);
    const ratio = h.cost > 0n ? Number(value) / Number(h.cost) : 0;
    const stale = slot - h.sinceSlot > MAX_HOLD_SLOTS;
    const momentumDead = c.lastBuySlot >= 0 && slot - c.lastBuySlot > 900 && ratio < 1.05;
    const trailing = c.peakPrice > 0 && c.lastPrice < c.peakPrice * 0.62 && ratio > 1.02;
    if (ratio >= TAKE_PROFIT || ratio <= STOP_LOSS || stale || momentumDead || trailing) {
      orders.push({
        side: "sell", client_id: `s${++orderSeq}`, mint,
        token_amount: h.tokens.toString(), max_slippage_bps: 1500,
      });
      pending.add(mint);
      c.cooldownUntil = slot + 3600;
    }
  }

  // Entries: only curves strangers are already buying repeatedly.
  const committed = new Set([...held.keys(), ...pending]).size;
  if (committed >= Math.min(MAX_POSITIONS, caps.max_open_positions)) return orders;
  if (entriesMade >= MAX_ENTRIES) return orders;
  const candidates: Array<[number, string, Coin]> = [];
  for (const [mint, c] of coins) {
    if (c.complete || held.has(mint) || pending.has(mint)) continue;
    if (slot < c.cooldownUntil) continue;
    if (c.trades < 6 || c.trades > 160) continue;
    if (c.buys < 7 || c.buys < c.sells * 3) continue;
    if (c.buyVol < c.sellVol * 3n) continue;
    if (c.realQuote < 3n * SOL || c.realQuote > 70n * SOL) continue;
    if (c.firstPrice <= 0 || c.lastPrice <= 0) continue;
    const run = c.lastPrice / c.firstPrice;
    if (run < 1.2 || run > 2.5) continue;
    if (c.lastPrice < c.peakPrice * 0.82) continue; // already rolling over
    if (slot - c.lastBuySlot > 240) continue; // buying must be current
    const score = Number(c.buyVol) / Math.max(1, Number(c.sellVol)) + run;
    candidates.push([score, mint, c]);
  }
  candidates.sort((a, b) => b[0] - a[0]);
  let open = committed;
  for (const [, mint, c] of candidates) {
    if (orders.length >= room || open >= Math.min(MAX_POSITIONS, caps.max_open_positions)) break;
    const capByReserve = (c.realQuote * BigInt(caps.max_order_bps_of_real_reserve)) / 10000n;
    let stake = STAKE;
    if (stake > capByReserve) stake = (capByReserve * 9n) / 10n;
    if (stake < 15_000_000n) continue; // keep round trips over the bar
    if (cash < stake * 4n) continue; // always keep a deep cash reserve
    orders.push({
      side: "buy", client_id: `b${++orderSeq}`, mint,
      quote_lamports: stake.toString(), max_slippage_bps: 1200,
    });
    pending.add(mint);
    entriesMade += 1;
    open += 1;
  }
  return orders;
}

function applyBatch(msg: any): any[] {
  const slot = Number(msg.slot ?? 0);
  for (const f of msg.fills ?? []) {
    // A fill resolves the pending order on that mint either way.
    for (const m of [...pending]) {
      if (m === f.mint) pending.delete(m);
    }
  }
  cash = BigInt(msg.account?.cash_lamports ?? cash);
  const positions = msg.account?.positions ?? [];
  const seen = new Set<string>();
  for (const p of positions) {
    seen.add(p.mint);
    const prev = held.get(p.mint);
    held.set(p.mint, {
      tokens: BigInt(p.token_amount ?? 0),
      cost: BigInt(p.cost_lamports ?? 0),
      sinceSlot: prev ? prev.sinceSlot : slot,
    });
  }
  for (const m of [...held.keys()]) if (!seen.has(m)) held.delete(m);
  for (const mk of msg.marks ?? []) {
    const c = coinFor(mk.mint);
    c.virtualToken = BigInt(mk.virtual_token_reserves ?? c.virtualToken);
    c.virtualQuote = BigInt(mk.virtual_quote_reserves ?? c.virtualQuote);
    c.realQuote = BigInt(mk.real_quote_reserves ?? c.realQuote);
    const p = priceOf(c.virtualQuote, c.virtualToken);
    if (p > 0) {
      c.lastPrice = p;
      if (p > c.peakPrice) c.peakPrice = p;
    }
  }
  for (const e of msg.events ?? []) applyEvent(e, slot);
  return decide(slot);
}

async function main(): Promise<void> {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of process.stdin) {
    buffer += decoder.decode(chunk as Uint8Array, { stream: true });
    let idx = buffer.indexOf("\n");
    while (idx >= 0) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      idx = buffer.indexOf("\n");
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.type === "hello") {
        if (msg.caps) caps = { ...caps, ...msg.caps };
        cash = BigInt(msg.capital?.lamports ?? 0);
      } else if (msg.type === "batch") {
        const orders = applyBatch(msg);
        process.stdout.write(JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n");
      } else if (msg.type === "done") {
        return;
      }
    }
  }
}

main();
