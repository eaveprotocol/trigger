// Local watches send only instrument names to HyperCore. Plans, accounts and history stay local.
import { stages, requireValid, display, fixed, catalog, updateBook } from './protocol.mjs';
import { isBookField, observationTime } from './conditions.mjs';

const MAX_AGE = 12_000;
const fresh = (t, now) => Number.isSafeInteger(t) && t > 0 && now - t <= MAX_AGE && t <= now + 1500;

export async function openMarkets(network, plan, { signal } = {}) {
  signal?.throwIfAborted();
  requireValid(['mainnet', 'testnet'].includes(network) && plan?.network === network, "Strategy network mismatch");
  const host = network === 'mainnet' ? 'api.hyperliquid.xyz' : 'api.hyperliquid-testnet.xyz';
  // A local watch only needs its own markets, even when another native market is unavailable.
  const { symbols, maxLeverage } = await catalog(
    { network, info: 'https://' + host + '/info' }, { signal, requirePrimary: false },
  );
  signal?.throwIfAborted();
  // Validate THEN markets too. Subscribe only to inputs needed by conditions.
  stages(plan, { network, symbols, maxLeverage });
  const conditions = plan.blocks.filter(b => b.kind !== 'then');
  const contexts = new Set(conditions.filter(b => !isBookField(b.field)).map(b => b.asset));
  const bookAssets = new Set(conditions.filter(b => isBookField(b.field)).map(b => b.asset));
  const prices = new Map(), books = new Map(), lastValid = new Map();
  let socket, closed = false, connectedAt, retryAt = 0, retryMs = 1000;

  function disconnect() {
    const current = socket;
    socket = undefined;
    prices.clear();
    // Ignore old quotes even if the newer book was empty at reconnect.
    for (const [coin, { bookTime }] of books) books.set(coin, { bookTime });
    lastValid.clear();
    retryAt = Date.now() + retryMs;
    retryMs = Math.min(retryMs * 2, 30000);
    current?.close();
  }
  function close() {
    if (closed) return;
    closed = true;
    signal?.removeEventListener('abort', close);
    disconnect();
  }

  function update(channel, data) {
    if (channel === 'error' || (channel === 'subscriptionResponse' &&
        (data?.error != null || data?.success === false || data?.status === 'error'))) {
      disconnect();
      return;
    }
    const coin = data?.coin;
    const now = Date.now();
    if (channel === 'activeAssetCtx' && contexts.has(coin)) {
      prices.delete(coin);
      const { markPx, funding } = data.ctx;
      if (fixed(markPx) <= 0n) return;
      // Use arrival time because activeAssetCtx lacks an exchange timestamp.
      const price = { mark: markPx, time: now };
      prices.set(coin, price);
      // Convert Core rates to percentages and preserve missing values.
      const f = fixed(funding, 10);
      if (f >= -10000000000n && f <= 10000000000n) price.funding = display(f);
    } else if ((channel === 'l2Book' || channel === 'bbo') && bookAssets.has(coin)) {
      updateBook(books, channel, data, now, MAX_AGE);
    }
  }

  function connect() {
    const ws = new WebSocket('wss://' + host + '/ws');
    socket = ws;
    connectedAt = Date.now();
    ws.onopen = () => {
      if (socket !== ws) return;
      try {
        for (const [type, coins] of [['activeAssetCtx', contexts], ['l2Book', bookAssets], ['bbo', bookAssets]])
          for (const coin of coins)
            ws.send(JSON.stringify({ method: 'subscribe', subscription: { type, coin } }));
      } catch { disconnect(); }
    };
    ws.onmessage = ({ data }) => {
      if (socket !== ws) return;
      try {
        const packet = JSON.parse(data);
        update(packet.channel, packet.data);
      } catch { /* Discard malformed updates. */ }
    };
    ws.onerror = ws.onclose = () => { if (socket === ws) disconnect(); };
  }

  // Only the outer loop, polling every 1–5 seconds, initiates reconnects.
  // Require inputs for IF and every AND in the current step.
  async function market(stage) {
    signal?.throwIfAborted();
    requireValid(!closed, "The market feed is closed.");
    const now = Date.now();
    if (!socket && now >= retryAt) connect();
    const markets = Object.create(null);
    let time = 0, missing, stalled = false;
    const required = stage ? stage.conditions.map(c => c.block) : conditions;
    for (const { asset, field } of required) {
      const p = prices.get(asset), book = books.get(asset);
      const m = markets[asset] ??= fresh(p?.time, now) ? { ...p } : {};
      if (book?.bid != null && fresh(book.bookTime, now)) Object.assign(m, book);
      const t = observationTime(m, field);
      // Detect missing data even when other instruments or fields continue updating.
      const key = asset + ' ' + field;
      if (t == null) {
        missing ??= key;
        if (now - (lastValid.get(key) ?? connectedAt) > MAX_AGE) stalled = true;
        continue;
      }
      lastValid.set(key, t);
      time = Math.max(time, t);
    }
    if (socket && stalled) disconnect();
    if (missing) throw Error(missing + " market data pending");
    // Preserve backoff after a reconnect that delivered just a few packets.
    if (now - connectedAt >= MAX_AGE) retryMs = 1000;
    return { network, time, markets };
  }

  connect();
  signal?.addEventListener('abort', close, { once: true });
  return { symbols, maxLeverage, market, close };
}
