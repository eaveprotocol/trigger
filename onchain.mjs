import { marketValue, unit } from './protocol.mjs';

const NETWORKS = {
  998: { url: 'https://rpc.hyperliquid-testnet.xyz/evm', perps: [3, 4, 135, 0] },
  999: { url: 'https://rpc.hyperliquid.xyz/evm', perps: [0, 1, 159, 5] },
};
const SYMBOLS = ['BTC', 'ETH', 'HYPE', 'SOL'];
const SIZE_DECIMALS = [5, 4, 2, 2];
// Review event topics and function selectors whenever the EavefiSequence v3 ABI changes.
export const ABI = {
  sequence: '0x529d15cc',
  boundary: '0x4515798d',
  changed: '0x2cbfe5e297c54bd5350b62487f5e035dd896339f95791a7646de070600ea617d',
  triggerChanged: '0xf2e15cf997f90363d1d11ae09e930fbf42de5b05f0e5d74e3b84d0a038aacd2e',
  registered: '0xbd780f2029424beb340df2d6155388585b2b1807573d3878d5536d5961926f55',
  cancelled: '0xc878cc2d8d04e3ba58c603fbd3b4f7ec3bcf710dbe0ea5967a86d603b82674c6',
  updated: '0xe106f49bf28ab2f7bd7614606c521fb9bb71b1dccd8ab59bde669befcd6ee8bd',
  allowedTrigger: '0x97a06eb5',
  progress: '0x7aebd2a8',
  reader: '0xd4fc42c6',
  readFor: '0x58873213',
  digest: '0xfd0f3652',
  orderIntent: '0x0781a73c',
  execute: '0x4db872d9',
};
const hex = n => '0x' + n.toString(16);
const addr = n => '0x' + n.toString(16).padStart(40, '0');
const word = n => n.toString(16).padStart(64, '0');
function check(ok, message = "Invalid RPC response or unsupported contract format.") {
  if (!ok) throw Error(message);
}
function address(value) {
  check(/^0x[0-9a-f]{40}$/i.test(value) && BigInt(value) !== 0n, "Enter a valid address.");
  return value.toLowerCase();
}
function quantity(value) {
  check(/^0x[0-9a-f]+$/i.test(value) && Number.isSafeInteger(Number(value)));
  return Number(value);
}
function words(data, length) {
  check(/^0x[0-9a-f]+$/i.test(data) && (data.length - 2) % 64 === 0);
  const fields = data.slice(2).match(/.{64}/g).map(x => BigInt('0x' + x));
  check(length === undefined || fields.length === length);
  return fields;
}

function transport(url) {
  let next = 0;
  return async (method, params = []) => {
    const id = ++next;
    const response = await fetch(url, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
      signal: AbortSignal.timeout(8000), redirect: 'error',
    });
    check(response.ok, 'RPC HTTP ' + response.status);
    const body = await response.json();
    // The public 998 endpoint may rate-limit a request before parsing its id.
    if (body?.jsonrpc === '2.0' && body.id === null && body.error?.code === -32005 &&
        body.error.message === 'rate limited') throw Error('RPC rate limited');
    check(body.id === id && body.jsonrpc === '2.0');
    if (body.error) throw Error(method + " error " + body.error.code + ' ' + body.error.message);
    check(body.result != null);
    return body.result;
  };
}

// Use one EVM block tag and validate its timestamp and hash.
// Core can advance between calls. Displayed quotes are indicative.
async function snapshot(rpc, read) {
  const block = await rpc('eth_getBlockByNumber', ['latest', false]);
  const timestamp = quantity(block.timestamp);
  const fresh = () => {
    const age = Math.floor(Date.now() / 1000) - timestamp;
    check(age >= -1 && age <= 5, "Invalid block time. Refresh and try again.");
  };
  fresh();
  check(/^0x[0-9a-f]{64}$/i.test(block.hash));
  const height = quantity(block.number);
  const call = tx => rpc('eth_call', [tx, block.number]);
  // HyperEVM can timestamp a tagged eth_call at execution time. If the
  // reader crossed a block boundary, require a fresh head confirming that
  // time. Never change the block tag used for strategy and balance reads.
  call.confirmObservation = async observed => {
    const head = await rpc('eth_getBlockByNumber', ['latest', false]);
    const end = quantity(head.timestamp);
    fresh();
    return quantity(head.number) > height && end <= Math.floor(Date.now()/1000) &&
      end - timestamp <= 5 && observed <= BigInt(end);
  };
  const result = await read(call, timestamp, height);
  check((await rpc('eth_getBlockByNumber', [block.number, false])).hash === block.hash, "Block changed");
  fresh();
  return { height, timestamp, ...result };
}

// HyperCore L1Read expects abi.encode(index) without a selector.
// Price scale is 10^(6 - szDecimals). This read omits funding rates.
export async function readMarkets(rpc, chainId) {
  return snapshot(rpc, async call => {
    const [l1] = words(await call({ to: addr(0x809), data: '0x' }), 1);
    check(l1 > 0n && l1 < 2n ** 64n);
    const markets = await Promise.all(SYMBOLS.map(async (symbol, i) => {
      const data = '0x' + word(NETWORKS[chainId].perps[i]);
      const [[mark], [bid, ask]] = await Promise.all([
        call({ to: addr(0x806), data }).then(v => words(v, 1)),
        call({ to: addr(0x80e), data }).then(v => words(v, 2)),
      ]);
      check(mark > 0n && bid > 0n && ask > bid && mark < 2n ** 64n && ask < 2n ** 64n,
        symbol + " mark price or quote is invalid.");
      const digits = 6 - SIZE_DECIMALS[i];
      const price = n => {
        const s = n.toString().padStart(digits + 1, '0');
        return s.slice(0, -digits) + '.' + s.slice(-digits);
      };
      const market = { symbol, mark: price(mark), bid: price(bid), ask: price(ask), funding: null };
      const spread = marketValue(market, 'spread');
      check(spread != null, symbol + " spread unavailable.");
      return { ...market, spread };
    }));
    const [end] = words(await call({ to: addr(0x809), data: '0x' }), 1);
    check(end >= l1 && end < 2n ** 64n);
    return { hyperCoreBlock: l1.toString(), hyperCoreBlockEnd: end.toString(), markets };
  });
}

export async function discover(rpc, sequence, fromBlock) {
  return scanWindow(rpc, address(sequence), fromBlock, quantity(await rpc('eth_blockNumber')));
}

export async function scanWindow(rpc, sequence, fromBlock, latest, lifecycle = false) {
  sequence = address(sequence);
  const events = [ABI.registered, ABI.cancelled, ABI.updated];
  if (lifecycle) events.push(ABI.changed, ABI.triggerChanged);
  check(Number.isSafeInteger(fromBlock) && fromBlock >= 0 && fromBlock <= latest, "Check the starting block.");
  let toBlock = Math.min(latest, fromBlock + 99);
  const scan = end => rpc('eth_getLogs', [{
    address: sequence, topics: [events],
    fromBlock: hex(fromBlock), toBlock: hex(end),
  }]);
  // A slow archive may abort a 100-block query. Only advance past the range actually read.
  let logs;
  try {
    logs = await scan(toBlock);
  } catch (error) {
    if (toBlock === fromBlock || !/timeout|timed out/i.test(error.message)) throw error;
    toBlock = fromBlock + Math.floor((toBlock - fromBlock) / 10);
    logs = await scan(toBlock);
  }
  const strategies = [], rejected = [], changes = [];
  const transitions = [];
  if (lifecycle) logs.sort((a,b) => quantity(a.blockNumber) - quantity(b.blockNumber)
    || quantity(a.logIndex) - quantity(b.logIndex));
  for (const log of logs) {
    if (log.removed) continue;
    const [topic, id, third, fourth] = log.topics;
    check(address(log.address) === sequence);
    words(id, 1);
    if (lifecycle && topic === ABI.changed) {
      check(log.topics.length === 3);
      const [state, stage, action] = words(log.data, 3);
      check(state >= 1n && state <= 8n && stage <= 8n && action <= 8n);
      transitions.push({ id, state: Number(state), stage: Number(stage), action: Number(action) });
      continue;
    }
    if (lifecycle && topic === ABI.triggerChanged) {
      check(log.topics.length === 4 && log.data === '0x');
      const [allowed] = words(fourth, 1);
      check(allowed < 2n ** 160n);
      transitions.push({ id, allowed: addr(allowed) });
      continue;
    }
    if (topic === ABI.cancelled || topic === ABI.updated) {
      const updated = topic === ABI.updated;
      check(log.data === '0x' && log.topics.length === (updated ? 4 : 3));
      const [account] = words(updated ? fourth : third, 1);
      const owner = address(addr(account));
      if (updated) words(third, 1);
      changes.push(updated ? { status: 'updated', id, newId: third, owner } : { status: 'cancelled', id, owner });
      continue;
    }
    check(topic === ABI.registered && log.topics.length === 3);
    const owner = third;
    const [offset, size] = words(log.data);
    check(offset === 32n && size === BigInt((log.data.length - 130) / 2));
    // The event bytes contain abi.encode(strategy).
    const encoded = '0x' + log.data.slice(130);
    const fields = words(encoded);
    check(fields[0] === 32n && fields[1] === words(owner, 1)[0]);
    if (triggers(fields)) strategies.push({ sequence, id, encoded });
    else rejected.push({ id, status: 'unsupported-conditions' });
  }
  // A registration and its cancellation or replacement may share a scan window.
  const retired = new Set(changes.map(change => change.id));
  const current = entry => !retired.has(entry.id);
  return { fromBlock, toBlock, strategies: strategies.filter(current), rejected: rejected.filter(current), changes, ...(lifecycle ? { transitions } : {}) };
}

// Inspect the entire signed expression, including later stages. Never reinterpret a
// legacy OR as AND. Offsets in Stage[] are relative to the word after its length.
function triggers(fields) {
  check(fields[0] === 32n && fields[6] === 192n && fields[7] >= 1n && fields[7] <= 8n);
  const stages = [];
  let total = 0, needsSpread = false;
  for (let i = 0; i < Number(fields[7]); i++) {
    const offset = fields[8 + i];
    check(offset != null && offset % 32n === 0n && offset >= fields[7] * 32n);
    const start = 8 + Number(offset / 32n);
    check(fields[start] === 64n);
    const count = Number(fields[start + 2]);
    const first = start + 3;
    total += count;
    check(count > 0 && total <= 12 && first + 5 * count <= fields.length);
    const conditions = [], masks = [0, 0, 0, 0];
    let funding = false;
    for (let j = 0; j < count; j++) {
      const at = first + 5 * j;
      if (fields[at] !== (j === 0 ? 0n : 1n)) return null;
      const [, asset, field, above, value] = fields.slice(at, at + 5);
      check(asset <= 3n && above <= 1n);
      if (field > 3n) return null;
      if (field === 2n) funding = true;
      if (field < 2n && (value === 0n || value > 10n ** 16n)) return null;
      conditions.push({ asset: Number(asset), field: Number(field), above: above === 1n, value });
      masks[Number(asset)] |= field === 3n ? 16 : 1 << Number(field);
      if (field === 3n) {
        if (j === 0 || above !== 0n || value === 0n || value > 200n * unit) return null;
        needsSpread = true;
      }
    }
    stages.push({ conditions, masks, funding });
  }
  return { stages, needsSpread };
}

export { NETWORKS, check, address, quantity, transport, snapshot, hex, addr, words, triggers };

export async function readAddress(call, to, data) {
  const [value] = words(await call({ to, data }), 1);
  return address(addr(value));
}

// Only market masks are shared. The account-specific spot, leverage and margin
// checks always run inside execute, for the exact strategy and caller.
export async function readStage(call, reader, source, masks, timestamp) {
  check(source > 0n && source < 2n ** 160n);
  const data = ABI.readFor + word(source) + masks.map(word).join('');
  const books = words(await call({ to: reader, data }));
  check(books.length === 38 || books.length === 34);
  const stride = (books.length - 2) / SYMBOLS.length;
  const sequence = books.at(-2), observed = books.at(-1), now = BigInt(timestamp);
  check(sequence > 0n && sequence < 2n ** 64n && now - observed <= 5n &&
    (observed <= now || (observed <= now + 5n && await call.confirmObservation?.(observed))),
    "IF price unavailable.");
  return { books, stride };
}

export function conditionStatus({ conditions, funding }, needsSpread, { books, stride }) {
  if (funding) return 'funding-unavailable';
  check(!needsSpread || stride === 9, "The previous reader cannot verify a spread.");
  for (const [index, { asset, field, above, value }] of conditions.entries()) {
    const base = asset * stride;
    const price = books[base + (field === 0 ? 0 : 1)];
    check(books[base + 4] === BigInt(SIZE_DECIMALS[asset]) && price > 0n && price < 2n ** 64n,
      "IF price unavailable.");
    if (field === 3) {
      const ask = books[base + 8];
      check(ask > price && ask < 2n ** 64n, "Spread quotes unavailable.");
      if ((ask - price) * 200n * unit > (ask + price) * value) return 'waiting-and';
    } else if (above ? price < value : price > value) {
      return index === 0 ? 'waiting-if' : 'waiting-and';
    }
  }
  return null;
}

export async function simulateAt(call, timestamp, { sequence, id, encoded }, caller, quote) {
  const to = address(sequence), from = address(caller);
  const fields = words(encoded), candidates = triggers(fields);
  if (!candidates) return { id, status: 'unsupported-conditions' };
  const read = (selector, args) => call({ to, data: selector + args.slice(2) });
  const [digest, policy, progress] = await Promise.all([
    read(ABI.digest, encoded), read(ABI.allowedTrigger, id), read(ABI.progress, id),
  ]);
  check(digest === id, "Strategy ID mismatch.");
  const [allowed] = words(policy, 1);
  const [state, stage, action, , , owner, source, expiry] = words(progress, 8);
  check(fields[1] === owner && fields[2] === source && fields[3] === expiry);
  if (state !== 1n) return { id, status: 'inactive' };
  if (expiry <= BigInt(timestamp)) return { id, status: 'expired' };
  if (allowed !== 0n && BigInt(from) !== allowed) return { id, status: 'restricted' };
  const current = candidates.stages[Number(stage)];
  check(current);
  if (current.funding) return { id, status: 'funding-unavailable' };
  const market = quote ? await quote(current, source)
    : await readStage(call, await readAddress(call, to, ABI.reader), source, current.masks, timestamp);
  const status = conditionStatus(current, candidates.needsSpread, market);
  if (status) return { id, status };
  const expected = await read(ABI.orderIntent, id + word(stage) + word(action));
  const [target] = words(expected, 1);
  check(target !== 0n, "Missing order ID.");
  const data = ABI.execute + word(64) + word(target) + encoded.slice(66);
  const transaction = { to, from, data };
  const intent = await call(transaction);
  check(words(intent, 1)[0] === target, "Order ID mismatch in simulation.");
  return { id, status: 'simulated', stage: Number(stage), action: Number(action), intent, transaction };
}

export async function simulate(rpc, strategy, caller) {
  if (!triggers(words(strategy.encoded))) return { id: strategy.id, status: 'unsupported-conditions' };
  return snapshot(rpc, async (call, timestamp) => {
    const { transaction, ...result } = await simulateAt(call, timestamp, strategy, caller);
    return result;
  });
}
