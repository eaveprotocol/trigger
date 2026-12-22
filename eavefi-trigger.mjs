#!/usr/bin/env node
// Read-only CLI for Node.js 24.14+. Run --setup for an offline check.
// Direct queries default to mainnet. File watches read their network from the plan.
// See --help for monitoring flags and caller requirements.
//   node eavefi-trigger.mjs --sequence 0x... --caller 0x... --from-block 12345
// Verify the contract and caller before using the legacy sequence interface.
// Log discovery rechecks current state and permissions.
// Keep the discovery cursor and repeat simulations when following new blocks.
// A successful simulation does not guarantee execution or payment.

import { parseArgs } from 'node:util';
import { listRecords, watchFile } from './watch.mjs';
import { NETWORKS, address, check, quantity, transport, readMarkets, discover, simulate } from './onchain.mjs';
import { createFactoryTrigger } from './factory.mjs';
export { ABI, readMarkets, discover, simulate } from './onchain.mjs';
export { createFactoryTrigger, unified998 } from './factory.mjs';

const local = ['watch', 'history', 'cancel', 'delete'];
const usage = `node eavefi-trigger.mjs --setup
node eavefi-trigger.mjs --mainnet
node eavefi-trigger.mjs --mainnet --candidate unified --caller ADDRESS [--max-gas LIMIT] [--follow]
node eavefi-trigger.mjs --watch eavefi-strategy.json
node eavefi-trigger.mjs --list
node eavefi-trigger.mjs --history eavefi-strategy.json
node eavefi-trigger.mjs --cancel eavefi-strategy.json
node eavefi-trigger.mjs --delete eavefi-strategy.json
File monitoring uses the network in the JSON file. Records in ~/.quill expire seven days after a watch ends.
This CLI reads and simulates only. It cannot sign or send orders.`;
function setup() {
  const [major, minor] = process.versions.node.split('.').map(Number);
  check(major > 24 || (major === 24 && minor >= 14), "Use Node.js 24.14 or later.");
  const { DatabaseSync } = process.getBuiltinModule?.('node:sqlite') ?? {};
  check(typeof DatabaseSync === 'function' && typeof fetch === 'function' &&
    typeof WebSocket === 'function' && typeof AbortSignal.any === 'function',
    "Check your Node.js version (24.14+) and built-in SQLite, fetch and WebSocket support.");
  // Exercise the native driver and the SQL features used by the monitor
  // without touching an existing watch database or making any RPC requests.
  const db = new DatabaseSync(':memory:');
  try {
    db.exec('CREATE TABLE probe (v INTEGER) STRICT');
    db.prepare('INSERT INTO probe VALUES (?)').run(1);
    check(db.prepare('SELECT v FROM probe').get()?.v === 1, "SQLite read/write check failed");
  } finally {
    db.close();
  }
  return `OK · Node.js ${process.versions.node} · SQLite · fetch · WebSocket
Offline checks passed. Run node eavefi-trigger.mjs --mainnet for live quotes.`;
}

export async function run(args, rpc) {
  const { values: v, tokens } = parseArgs({ args, tokens: true, options: {
    list: { type: 'boolean' }, setup: { type: 'boolean' },
    ...Object.fromEntries(local.map(name => [name, { type: 'string' }])),
    mainnet: { type: 'boolean' }, help: { type: 'boolean' },
    'max-gas': {type:'string'}, candidate: {type:'string'}, factory: { type: 'string' }, follow: { type: 'boolean' },
    sequence: { type: 'string' }, caller: { type: 'string' }, 'from-block': { type: 'string' },
  } });
  if (v.help) return usage;
  if (v.setup) {
    check(tokens.length === 1, usage);
    return setup();
  }
  if (v.list) {
    check(tokens.length === 1, usage);
    return listRecords();
  }
  const mode = local.find(name => v[name] != null);
  if (mode) {
    check(tokens.length === 1 && v[mode], usage);
    const controller = new AbortController();
    const stop = () => controller.abort();
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    try {
      return await watchFile(mode, v[mode], { signal: controller.signal });
    } finally {
      process.off('SIGINT', stop);
      process.off('SIGTERM', stop);
    }
  }
  const chainId = v.mainnet ? 999 : 998;
  rpc ??= transport(NETWORKS[chainId].url);
  if (v.factory != null || v.follow || v.candidate!=null || v['max-gas']!=null) {
    const builtin = v.candidate==='unified' && v.factory==null && v['from-block']==null;
    check((!v.mainnet || v.candidate) && v.sequence == null && v.caller &&
      (builtin || (v.factory && /^\d+$/.test(v['from-block']))), usage);
    check(v['max-gas']==null || /^[1-9]\d*$/.test(v['max-gas']),usage);
    const trigger = createFactoryTrigger(rpc, {
      factory: v.factory, caller: v.caller, chainId, candidate:v.candidate, fromBlock: builtin?undefined:Number(v['from-block']),
      maxGas:v['max-gas']==null?undefined:Number(v['max-gas']),
    });
    if (!v.follow) return trigger.tick();
    let stopped = false;
    const stop = () => { stopped = true; };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    try {
      let delay = 1000;
      while (!stopped) {
        try {
          const page = await trigger.tick(v.candidate==='unified' ? {pages:10} : undefined);
          console.log(JSON.stringify(page));
          delay = 1000;
          if (page.catchingUp) continue;
        } catch (error) {
          if (!/timeout|timed out|fetch failed|HTTP (429|5\d\d)|rate limited|Block changed|invalid block height|invalid block time|RPC is behind/i.test(error.message))
            throw error;
          console.error("Retrying RPC in", delay, 'ms', error.message);
          await new Promise(resolve => setTimeout(resolve, delay));
          delay = Math.min(15000, delay * 2);
          continue;
        }
        if (!stopped) await new Promise(resolve => setTimeout(resolve, 1000));
      }
      return;
    } finally {
      process.off('SIGINT', stop);
      process.off('SIGTERM', stop);
    }
  }
  check(quantity(await rpc('eth_chainId')) === chainId, "Chain ID mismatch.");
  if (v.sequence == null && v.caller == null && v['from-block'] == null)
    return { chainId, ...await readMarkets(rpc, chainId) };
  check(/^\d+$/.test(v['from-block']) && v.sequence && v.caller, usage);
  const caller = address(v.caller);
  const { fromBlock, toBlock, strategies, rejected, changes } = await discover(rpc, v.sequence, Number(v['from-block']));
  const results = [...changes, ...rejected];
  for (const strategy of strategies) {
    try {
      results.push(await simulate(rpc, strategy, caller));
    } catch (error) {
      results.push({ id: strategy.id, status: 'not-simulated', reason: error.message });
    }
  }
  return { chainId, fromBlock, toBlock, results };
}

// Older Node versions would silently skip every CLI command.
if (import.meta.main === undefined) throw Error("Use Node.js 24.14 or later.");
if (import.meta.main) {
  try {
    
    const args = process.argv.slice(2);
    const localCommand = args.some(arg => /^(?:--(?:help|setup|list|watch|history|cancel|delete))(?:=|$)/.test(arg));
    if (!localCommand && !args.includes('--mainnet')) args.unshift('--mainnet');
    const result = await run(args);
    if (result !== undefined) console.log(typeof result === 'string' ? result : JSON.stringify(result, null, 2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
