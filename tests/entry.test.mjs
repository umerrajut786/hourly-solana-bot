import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const SYMBOLS = ['SOL', 'WETH', 'RAY'];

// Drive the bot over the real bars-replay wire protocol with a
// toy account: orders decided on bar k fill at bar k+1's close,
// no fees. Enough to prove the bot speaks the protocol, sizes
// inside the caps, trades a rising market, stays mostly in cash
// in a falling one, and still clears the min-trades guardrail.
async function runBot(priceAt) {
  const child = spawn(process.execPath, [`${root}main.ts`], { stdio: ['pipe', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (d) => { stderr += d; });
  const lines = createInterface({ input: child.stdout });
  const replies = [];
  const waiters = [];
  lines.on('line', (line) => {
    const reply = JSON.parse(line);
    replies.push(reply);
    waiters.shift()?.(reply);
  });
  const nextReply = () => new Promise((resolve) => waiters.push(resolve));
  const send = (obj) => child.stdin.write(`${JSON.stringify(obj)}\n`);

  send({
    type: 'hello',
    protocol: 'agent-fun/bars-replay/v1',
    seed: '42',
    symbols: SYMBOLS.map((symbol) => ({ symbol, mint: 'x', price_scale: 6, qty_scale: 6 })),
    capital: { quote: 'USDC', quote_scale: 6, quote_units: '10000000000' },
    bar_interval: '1h',
    first_close_ms: 0,
    caps: { max_open_positions: 10, max_orders_per_bar: 16, max_weight_bps: 2500, shorts: false, leverage: false },
    fees: { fee_bps: 10, slippage_bps: 5, min_notional_quote_units: '1000000' },
    latency_bars: 1,
  });

  let cash = 10_000_000_000n;
  const positions = new Map(); // symbol -> qty (6dp)
  let pending = [];
  let totalOrders = 0;
  let maxBuyWeight = 0;

  for (let seq = 0; seq < 72; seq++) {
    // Fill yesterday's orders at this bar's price.
    for (const order of pending) {
      const price = priceAt(order.symbol, seq);
      if (order.side === 'buy') {
        const spend = BigInt(order.notional_quote_units);
        if (spend <= cash) {
          cash -= spend;
          const qty = BigInt(Math.round((Number(spend) / 1e6 / price) * 1e6));
          positions.set(order.symbol, (positions.get(order.symbol) ?? 0n) + qty);
        }
      } else {
        const qty = BigInt(order.qty);
        const held = positions.get(order.symbol) ?? 0n;
        const sold = qty < held ? qty : held;
        cash += BigInt(Math.round((Number(sold) / 1e6) * price * 1e6));
        if (sold === held) positions.delete(order.symbol);
        else positions.set(order.symbol, held - sold);
      }
    }
    pending = [];
    const equity = cash + [...positions.entries()].reduce(
      (sum, [sym, qty]) => sum + BigInt(Math.round((Number(qty) / 1e6) * priceAt(sym, seq) * 1e6)),
      0n,
    );
    const bars = SYMBOLS.map((symbol) => {
      const raw = String(Math.round(priceAt(symbol, seq) * 1e6));
      return { symbol, t: seq * 3_600_000, o: raw, h: raw, l: raw, c: raw, v: null, o_depth: ['9000000000000'], c_depth: ['9000000000000'] };
    });
    const replyPromise = nextReply();
    send({
      type: 'batch',
      seq,
      t: seq * 3_600_000,
      bars,
      fills: [],
      account: {
        cash_quote_units: cash.toString(),
        positions: [...positions.entries()].map(([symbol, qty]) => ({ symbol, qty: qty.toString(), cost_quote_units: '0' })),
        equity_quote_units: equity.toString(),
      },
    });
    const reply = await replyPromise;
    assert.equal(reply.seq, seq, 'reply echoes seq');
    assert.ok(Array.isArray(reply.orders), 'orders array');
    assert.ok(reply.orders.length <= 16, 'within max_orders_per_bar');
    for (const order of reply.orders) {
      totalOrders++;
      if (order.side === 'buy') {
        maxBuyWeight = Math.max(maxBuyWeight, Number(order.notional_quote_units) / Number(equity));
      }
    }
    pending = reply.orders;
  }
  send({
    type: 'done',
    seq: 72,
    account: { cash_quote_units: cash.toString(), positions: [], equity_quote_units: cash.toString() },
  });
  child.stdin.end();
  const code = await new Promise((resolve) => child.on('close', resolve));
  assert.equal(code, 0, stderr);
  return { replies, totalOrders, maxBuyWeight, cash, positions };
}

test('rising market: buys the trend, inside the weight cap, deterministically', async () => {
  const rising = (sym, seq) => (sym === 'SOL' ? 100 * 1.01 ** seq : sym === 'WETH' ? 50 * 1.004 ** seq : 10 * 0.999 ** seq);
  const a = await runBot(rising);
  const b = await runBot(rising);
  assert.deepEqual(a.replies, b.replies, 'identical action logs across runs');
  assert.ok(a.totalOrders >= 8, `only ${a.totalOrders} orders`);
  assert.ok(a.maxBuyWeight <= 0.25, `buy weight ${a.maxBuyWeight} over cap`);
  const bought = new Set(a.replies.flatMap((r) => r.orders.filter((o) => o.side === 'buy').map((o) => o.symbol)));
  assert.ok(bought.has('SOL'), 'bought the strongest trend');
  // The falling symbol is never bought as a real position; at
  // most it appears as a $120 min-trades probe.
  for (const reply of a.replies) {
    for (const order of reply.orders) {
      if (order.side === 'buy' && order.symbol === 'RAY') {
        assert.ok(BigInt(order.notional_quote_units) <= 120_000_000n, 'RAY probe-sized only');
      }
    }
  }
});

test('falling market: stays in cash but still clears min-trades via probes', async () => {
  const falling = (sym, seq) => (sym === 'SOL' ? 100 * 0.99 ** seq : sym === 'WETH' ? 50 * 0.995 ** seq : 10 * 0.992 ** seq);
  const run = await runBot(falling);
  assert.ok(run.totalOrders >= 8, `only ${run.totalOrders} orders, guardrail is 8 trades`);
  // Every buy in a falling market is a tiny probe, never a full position.
  for (const reply of run.replies) {
    for (const order of reply.orders) {
      if (order.side === 'buy') {
        assert.ok(BigInt(order.notional_quote_units) <= 120_000_000n, 'probe-sized only');
      }
    }
  }
});
