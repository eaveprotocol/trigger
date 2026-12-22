import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { expiryAt, maxActions, maxConditions, requireValid, stages, validPlanShape } from './protocol.mjs';
import { openMarkets } from './markets.mjs';
import { databasePath, openMonitor } from './monitor.mjs';

const localData = () => join(homedir(), '.quill');
const defaults = { retention: 7, maxWatches: 1000, maxAge: 12000 };

// Readable offline, including strategies whose original file was changed or lost.
export function listRecords(data = localData()) {
  return ['testnet', 'mainnet'].flatMap(network => {
    if (!existsSync(databasePath(data, network))) return [];
    const store = openMonitor({ ...defaults, network, data });
    try {
      return store.read();
    } finally {
      store.close();
    }
  });
}

// File names, indentation and object key order can change. Block order is significant.
function strategy(file) {
  const info = statSync(file);
  requireValid(info.isFile() && info.size <= 65536, "Select a strategy JSON file of 64 KiB or less.");
  const parsed = JSON.parse(readFileSync(file, 'utf8'));
  requireValid(validPlanShape(parsed) && ['mainnet', 'testnet'].includes(parsed.network) &&
    parsed.blocks.length >= 2 && parsed.blocks.length <= maxConditions + maxActions,
    "Check the strategy version, network, expiry and blocks.");
  const json = JSON.stringify(parsed, (_, v) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v);
  return { plan: JSON.parse(json), key: createHash('sha256').update(json).digest('hex') };
}

export async function watchFile(mode, file, {
  data = localData(), clock = Date.now, connect = openMarkets,
  signal, sleep = delay, log = console.error,
} = {}) {
  const { plan, key } = strategy(file);
  const config = { ...defaults, network: plan.network, data };
  const store = openMonitor(config, clock);
  let feed, row;
  const read = () => store.read([key], row)[0];
  try {
    if (mode === 'cancel') return store.stop(key);
    if (mode === 'delete') return { deleted: store.deleteWatch(key) };
    row = read();
    if (mode === 'history') return row;
    requireValid(mode === 'watch', "Unsupported watch command.");
    // Keep legacy history addressable by the original file hash, without resuming it.
    requireValid(!plan.blocks.some(b => b?.kind === 'or'),
      "OR is unsupported. Review IF and AND conditions and export a new strategy.");
    if (row && row.status !== 'watching') return row;
    if (!row && plan.version === 2) expiryAt(plan, Math.floor(clock() / 1000));
    feed = await connect(plan.network, plan, { signal });
    config.symbols = feed.symbols;
    config.maxLeverage = feed.maxLeverage;
    const groups = stages(plan, config);
    // A separate process can cancel or delete a watch while the connection opens.
    row = row ? read() : store.create(key, plan);
    requireValid(!row?.error, "Cannot save this record. Check your previous watch history.");
    let waiting, step, latest = 0, previousFrameTime = 0;
    while (row?.status === 'watching' && !signal?.aborted) {
      if (step !== row.events.length) {
        // A competing process may advance the IF while our quote is in flight.
        // The local price cache can return that same packet on the next poll.
        previousFrameTime = latest;
        step = row.events.length;
        log(`${plan.network} · ${step + 1}/${groups.length} stages being monitored · Press Ctrl+C to pause`);
      }
      let frame;
      try {
        frame = await feed.market(groups[step]);
        waiting = undefined;
      } catch (error) {
        if (signal?.aborted) break;
        if (waiting !== error.message) log(error.message);
        waiting = error.message;
      }
      if (frame && !signal?.aborted) {
        store.observe(frame, key, row, previousFrameTime);
        latest = Math.max(latest, frame.time);
      }
      row = read();
      if (row?.status !== 'watching') break;
      if (step !== row.events.length) log(JSON.stringify(row.events.at(-1)));
      await sleep(1000, undefined, { signal });
      row = read();
    }
    return row;
  } catch (error) {
    if (signal?.aborted && error.name === 'AbortError') return read();
    throw error;
  } finally {
    feed?.close();
    store.close();
  }
}
