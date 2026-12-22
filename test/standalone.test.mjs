import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ABI, run } from '../eavefi-trigger.mjs';
import { matches } from '../conditions.mjs';
import { stages } from '../protocol.mjs';
import { watchFile } from '../watch.mjs';

const kit = join(import.meta.dirname, '..');
const cli = join(kit, 'eavefi-trigger.mjs');
const example = join(kit, 'examples', 'strategy.testnet.json');

// Fail the subprocess even if the CLI catches the connection error and retries.
const offline = 'data:text/javascript,' + encodeURIComponent(`
  function offline() {
    console.error('Unexpected network access during an offline command');
    process.exit(1);
  }
  for (const name of ['fetch', 'WebSocket'])
    if (typeof globalThis[name] === 'function') globalThis[name] = offline;
`);

function sandbox(t) {
  const home = mkdtempSync(join(tmpdir(), 'quill-standalone-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const env = { HOME: home, USERPROFILE: home, TMPDIR: home, TMP: home, TEMP: home };
  if (process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
  const command = (...args) => execFileSync(process.execPath, ['--import', offline, cli, ...args], {
    cwd: home, env, encoding: 'utf8', timeout: 5000, stdio: 'pipe',
  });
  const json = (...args) => JSON.parse(command(...args));
  return { command, json, data: join(home, '.quill') };
}

test('help, setup and empty history work offline from an unrelated directory', t => {
  const { command, json, data } = sandbox(t);
  const help = command('--help');
  for (const flag of ['--setup', '--watch', '--history', '--list', '--cancel', '--delete'])
    assert.ok(help.includes(flag), flag);
  assert.match(command('--setup'), /\bOK\b/);
  assert.throws(() => command('--setup', '--watch', example), /--setup/);
  assert.equal(existsSync(data), false, 'setup must not initialize local watch storage');
  assert.deepEqual(json('--list'), []);
});

async function watchExample(data, pause = false) {
  const plan = JSON.parse(readFileSync(example, 'utf8'));
  assert.deepEqual(plan, {
    version: 1, network: 'testnet', duration: 3600,
    blocks: [
      { kind: 'if', asset: 'BTC', field: 'mark', op: 'ge', value: '1' },
      { kind: 'then', asset: 'ETH', ratio: 25, leverage: 1, limits: null },
    ],
  });
  const controller = new AbortController();
  let now = Date.now(), polls = 0, closed = 0;
  const record = await watchFile('watch', example, {
    data, signal: controller.signal, clock: () => now, log() {},
    async connect(network, strategy) {
      assert.equal(network, 'testnet');
      assert.deepEqual(strategy, plan);
      return {
        symbols: ['BTC', 'ETH'], maxLeverage: { BTC: 40, ETH: 25 },
        async market() {
          const mark = ++polls === 1 ? '0.99' : '1';
          const time = ++now;
          return { network, time, markets: { BTC: { mark, time } } };
        },
        close() { closed++; },
      };
    },
    async sleep() {
      assert.equal(polls, 1, 'BTC at the threshold should end this watch');
      if (pause) controller.abort();
    },
  });
  assert.equal(closed, 1);
  assert.equal(polls, pause ? 1 : 2);
  assert.deepEqual(record.plan, plan);
  assert.equal(record.expires - record.created, 3_600_000);
  return record;
}

test('the sample matches at equality and its history survives a fresh CLI process', async t => {
  const { data, json } = sandbox(t);
  const record = await watchExample(data);
  assert.equal(record.status, 'matched');
  assert.deepEqual(record.events, [{ time: record.created + 2, values: ['1'], then: [1] }]);
  assert.deepEqual(json('--history', example), record);
  assert.deepEqual(json('--list'), [record]);
  assert.deepEqual(json('--watch', example), record);
});

test('the README spread block checks both best prices at full precision', () => {
  const plan = JSON.parse(readFileSync(example, 'utf8'));
  const spread = { kind: 'and', asset: 'ETH', field: 'spread', op: 'le', value: '0.1' };
  plan.blocks.splice(1, 0, spread);
  const config = { network: plan.network, symbols: ['BTC', 'ETH'] };
  const [stage] = stages(plan, config);
  const quoted = ask => ({ BTC: { mark: '1' }, ETH: { bid: '1999', ask, spread: '0.01' } });
  assert.equal(matches(stage, quoted('2001.00000001')), false);
  assert.equal(matches(stage, quoted('2001')), true);
  assert.throws(() => matches(stage, quoted(undefined)));
  assert.throws(() => stages({ ...plan, blocks: [{ ...spread, kind: 'if' }, plan.blocks[2]] }, config));
});

test('a paused local watch can be cancelled and deleted without a market connection', async t => {
  const { data, json } = sandbox(t);
  const record = await watchExample(data, true);
  assert.equal(record.status, 'watching');
  assert.deepEqual(record.events, []);
  assert.deepEqual(json('--history', example), record);
  const cancelled = json('--cancel', example);
  assert.deepEqual(cancelled, { ...record, status: 'cancelled' });
  assert.deepEqual(json('--list'), [cancelled]);
  assert.deepEqual(json('--delete', example), { deleted: true });
  assert.equal(json('--history', example), null);
  assert.deepEqual(json('--list'), []);
  assert.deepEqual(json('--delete', example), { deleted: false });
});

test('provider scans only the requested contract and chain, in windows of up to 100 blocks', async () => {
  const sequence = '0x' + 'a'.repeat(40);
  const caller = '0x' + 'b'.repeat(40);
  const scan = ['--sequence', sequence, '--caller', caller, '--from-block'];
  const ranges = [];
  const rpc = async (method, params) => {
    if (method === 'eth_chainId') return '0x3e6';
    if (method === 'eth_blockNumber') return '0x75';
    assert.equal(method, 'eth_getLogs');
    const [{ address, topics, fromBlock, toBlock }] = params;
    assert.equal(address, sequence);
    assert.deepEqual(topics, [[ABI.registered, ABI.cancelled, ABI.updated]]);
    ranges.push([fromBlock, toBlock]);
    return [];
  };
  await assert.rejects(run(['--mainnet', ...scan, '10'], rpc), /Chain ID/);
  const first = await run([...scan, '10'], rpc);
  assert.deepEqual(first, { chainId: 998, fromBlock: 10, toBlock: 109, results: [] });
  const last = await run([...scan, String(first.toBlock + 1)], rpc);
  assert.deepEqual(last, { chainId: 998, fromBlock: 110, toBlock: 117, results: [] });
  assert.deepEqual(ranges, [['0xa', '0x6d'], ['0x6e', '0x75']]);
});

test('a timeout retries a smaller prefix and reports its actual end without skipping blocks', async () => {
  const sequence = '0x' + 'a'.repeat(40), caller = '0x' + 'b'.repeat(40);
  const ranges = [];
  const result = await run(['--sequence', sequence, '--caller', caller, '--from-block', '10'], async (method, params) => {
    if (method === 'eth_chainId') return '0x3e6';
    if (method === 'eth_blockNumber') return '0x75';
    assert.equal(method, 'eth_getLogs');
    ranges.push([params[0].fromBlock, params[0].toBlock]);
    if (ranges.length === 1) throw Error('execution aborted (timeout = 5s)');
    return [];
  });
  assert.deepEqual(ranges, [['0xa', '0x6d'], ['0xa', '0x13']]);
  assert.equal(result.toBlock, 19);
});

test('scan reports owner edits across windows and ignores removed events without simulating stale work', async () => {
  const sequence = '0x' + 'a'.repeat(40), owner = '0x' + 'b'.repeat(40);
  const id = '0x' + '1'.repeat(64), newId = '0x' + '2'.repeat(64);
  const who = '0x' + '0'.repeat(24) + owner.slice(2);
  const log = (...topics) => ({ address: sequence, topics, data: '0x' });
  const update = log(ABI.updated, id, newId, who);
  const cancel = log(ABI.cancelled, newId, who);
  const scan = logs => run(['--sequence', sequence, '--caller', owner, '--from-block', '1'], async method => {
    if (method === 'eth_chainId') return '0x3e6';
    if (method === 'eth_blockNumber') return '0x1';
    assert.equal(method, 'eth_getLogs');
    return logs;
  });
  assert.deepEqual((await scan([update, { ...cancel, removed: true }])).results, [
    { status: 'updated', id, newId, owner },
  ]);
  assert.deepEqual((await scan([cancel])).results, [{ status: 'cancelled', id: newId, owner }]);
  await assert.rejects(scan([log(ABI.updated, id, who)]));
  await assert.rejects(scan([{ ...cancel, address: owner }]));
});

test('legacy OR history remains readable and cancellable without restarting a watch', async t => {
  const { data } = sandbox(t);
  const file = join(data, '..', 'legacy.json');
  const condition = { asset: 'BTC', field: 'mark', kind: 'if', op: 'ge', value: '1' };
  // Sorted keys reproduce the original watch identity.
  const plan = {
    blocks: [condition, { ...condition, asset: 'ETH', kind: 'or' }, { asset: 'ETH', kind: 'then', limits: null, ratio: 25 }],
    duration: 3600, network: 'testnet', version: 1,
  };
  const json = JSON.stringify(plan);
  writeFileSync(file, json);
  const command = mode => watchFile(mode, file, { data, connect: () => assert.fail('legacy watch opened a feed') });
  await assert.rejects(command('watch'), /OR/);
  assert.equal(await command('history'), null);
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
  const db = new DatabaseSync(join(data, 'kit-testnet.sqlite'));
  try {
    const key = createHash('sha256').update(json).digest();
    const id = createHash('sha256').update(key).digest('hex');
    db.prepare('INSERT INTO watches(id,plan,created,expires) VALUES(?,?,?,?)')
      .run(id, json, Date.now(), Date.now() + 3600000);
  } finally {
    db.close();
  }
  const old = await command('history');
  assert.deepEqual(old.plan, plan);
  await assert.rejects(command('watch'), /OR/);
  assert.deepEqual(await command('history'), old);
  assert.equal((await command('cancel')).status, 'cancelled');
  assert.deepEqual(await command('delete'), { deleted: true });
  writeFileSync(file, JSON.stringify({ blocks: plan.blocks, expiry: 2_000_000_000, network: 'testnet', version: 2 }));
  await assert.rejects(command('watch'), /OR/);
});

test('V1 factory requires chain 998 and the reverse engine link before reading logs', async () => {
  const factory = '0x' + 'a'.repeat(40), caller = '0x' + 'b'.repeat(40);
  const command = ['--factory', factory, '--caller', caller, '--from-block', '1'];
  await assert.rejects(run(command, async () => '0x3e7'), /998/);
  await assert.rejects(run([...command, '--mainnet'], async () => assert.fail('mainnet request')));
  const calls = [];
  await assert.rejects(run(command, async (method, params) => {
    if (method === 'eth_chainId') return '0x3e6';
    if (method === 'eth_getBlockByNumber') return { number: '0x1', hash: '0x' + '2'.repeat(64) };
    assert.equal(method, 'eth_call');
    calls.push(params[0]);
    return '0x' + '0'.repeat(24) + 'c'.repeat(40);
  }), /link/);
  assert.deepEqual(calls, [
    { to: factory, data: ABI.sequence },
    { to: '0x' + 'c'.repeat(40), data: ABI.boundary },
  ]);
});

test('factory backfill adapts after a timeout and never simulates historical pages', async () => {
  const { createFactoryTrigger } = await import('../eavefi-trigger.mjs');
  const factory = '0x' + 'a'.repeat(40), caller = '0x' + 'b'.repeat(40), sequence = '0x' + 'c'.repeat(40);
  const ranges = [];
  const monitor = createFactoryTrigger(async (method, params) => {
    if (method === 'eth_chainId') return '0x3e6';
    if (method === 'eth_getBlockByNumber') {
      const number = params[0] === 'latest' ? '0x100' : params[0];
      return { number, hash: '0x' + number.slice(2).padStart(64, '0') };
    }
    if (method === 'eth_call') {
      const [{ data }] = params;
      assert.ok([ABI.sequence, ABI.boundary].includes(data));
      return '0x' + '0'.repeat(24) + (data === ABI.sequence ? sequence : factory).slice(2);
    }
    assert.equal(method, 'eth_getLogs');
    ranges.push([Number(params[0].fromBlock), Number(params[0].toBlock)]);
    if (ranges.length === 1) throw Error('execution aborted (timeout = 5s)');
    return [];
  }, { factory, caller, fromBlock: 10 });
  for (let i = 0; i < 3; i++) {
    const page = await monitor.tick();
    assert.equal(page.catchingUp, true);
    assert.deepEqual(page.results, []);
  }
  assert.deepEqual(ranges, [[10, 109], [10, 19], [20, 29], [30, 49]]);
});

test('pair settlement rechecks the pending intent and locks duplicate relays', async () => {
  const { createFactoryTrigger } = await import('../eavefi-trigger.mjs');
  const factory = '0x095b542ecfe4ae55616fa37777378bb143590f73';
  const sequence = '0xea7ea7f8363a8dad0a5f7cfd0cc635e442397c77';
  const caller = '0x' + 'b'.repeat(40);
  const id = '0xf93855440108afb2a55185b09c66e02db36a856c2d7f715f8c90f8e36b08e54e';
  const intent = '0x93245e0177b52ebeb840b32b7241344d18bd68c58eadedf5d1b1bd49895e2af9';
  const pack = fields => '0x' + fields.map(x => x.padStart(64, '0')).join('');
  const owner = '8aa81cca514caaf9ac9167683d0218a11439fd52';
  // Chain 998 registration at 0x4553d0d, with expiry shortened to exercise post-expiry settlement.
  const fields = ['20','5c0','20',owner,owner,'1','1a28fcc91d2',owner,
    ...'c0 2 40 280 40 100 1 0 2 1 0 324a9a700 1 2 1 b71b00 6b49d200 324a9a700 1e'.split(' '),
    '8dee0a7ee79de911f01e55382da6c693aa796096',
    ...'1 0 40 100 1 0 2 1 1 1 1 2 0 b71b00 6b49d200 64 0'.split(' '),
    'f2f0960af745158090278af30aff7bd12685e882','1','0'];
  const log = (topic, logIndex, data) => ({ address: sequence, topics:[topic,id,pack([owner])],
    blockNumber:'0x100',logIndex,data:pack(data) });
  let simulations = 0;
  const monitor = createFactoryTrigger(async (method, params) => {
    if (method === 'eth_chainId') return '0x3e6';
    if (method === 'eth_getBlockByNumber') return { number:'0x100', hash:'0x'+'e'.repeat(64),
      timestamp:'0x'+Math.floor(Date.now()/1000).toString(16) };
    if (method === 'eth_getLogs') return [log(ABI.registered,'0x1',fields),log(ABI.changed,'0x2',['2','0','0'])];
    assert.equal(method,'eth_call');
    const [tx] = params;
    if (tx.data === ABI.sequence) return pack([sequence.slice(2)]);
    if (tx.data === ABI.boundary) return pack([factory.slice(2)]);
    if (tx.data === '0x1808eeb8'+id.slice(2)) return intent;
    assert.deepEqual(tx, {from:caller,to:factory,data:'0x5ea7e90b'+intent.slice(2)});
    simulations++;
    return intent;
  }, {factory,caller,fromBlock:256});
  const [item] = (await monitor.tick()).results;
  assert.equal(item.operation,'settle');
  await assert.rejects(monitor.dispatch({id,intent},assert.fail));
  const tx = await monitor.dispatch(item, async request => request);
  assert.deepEqual(tx, {chainId:998,from:caller,to:factory,data:'0x5ea7e90b'+intent.slice(2)});
  assert.equal(simulations,2);
  await assert.rejects(monitor.dispatch(item,assert.fail));
  assert.deepEqual((await monitor.tick()).results,[]);
});

test('GTC rechecks the exact action and never dispatches the manual override', async () => {
  const { createFactoryTrigger } = await import('../eavefi-trigger.mjs');
  const factory = '0x6381b4ce775601d69d2e00ea4913c34540f16317';
  const caller = '0x'+'a'.repeat(40);
  const id = '0x'+'b'.repeat(64);
  const registered = '0x89a8735e096e84eea0a0ee729240ce8786fe9997e1334ca98d01268388854cf6';
  let state = 1, height = 0, eligible = true;
  const kit = createFactoryTrigger(async (method,params) => {
    if (method==='eth_chainId') return '0x3e6';
    if (method==='eth_getBlockByNumber') return {hash:id,number:'0x10',timestamp:'0x'+Math.floor(Date.now()/1000).toString(16)};
    if (method==='eth_getLogs') return [{address:factory,topics:[registered,id]}];
    assert.equal(method,'eth_call');
    const [tx] = params;
    assert.equal(tx.to,factory);
    if (tx.data==='0x9c3f1e90'+id.slice(2))
      return '0x'+[1,2,state,height,0,0,0,0,0].map(v=>v.toString(16).padStart(64,'0')).join('');
    assert.equal(tx.data,(state===1?'0x9d637556':'0x7489ec23')+id.slice(2));
    assert.equal(tx.from,caller);
    if (!eligible) throw Error('blocked');
    return '0x';
  },{factory,caller,fromBlock:16});
  const next = async () => (await kit.tick()).results[0];
  const place = await next();
  assert.equal(place.operation,'place');
  await kit.dispatch(place,async tx=>assert.equal(tx.data,'0x9d637556'+id.slice(2)));
  assert.equal((await next()).status,'pending');
  state=2;
  height=101;
  const cancel=await next();
  assert.equal(cancel.operation,'cancelOrder');
  await assert.rejects(kit.dispatch({...cancel,operation:'place'},assert.fail));
  eligible=false;
  await assert.rejects(kit.dispatch(cancel,assert.fail),/blocked/);
  eligible=true;
  await kit.dispatch(await next(),async tx=>assert.deepEqual(tx,{to:factory,from:caller,data:'0x7489ec23'+id.slice(2),chainId:998}));
  await assert.rejects(kit.dispatch(cancel,assert.fail));
  state=4;
  assert.equal((await next()).status,'inactive');
});

test('Core spend fees require a fresh simulation and a confirmed debit per token and payee',async () => {
  const {createFactoryTrigger}=await import('../eavefi-trigger.mjs');
  const factory='0x249a2eca20bb963740bd75b7844d56f1f5fa0d88';
  const caller='0x'+'a'.repeat(40), id='0x'+'c'.repeat(64);
  const pack=n=>n.toString(16).padStart(64,'0');
  const words=(...values)=>'0x'+values.map(pack).join('');
  const topic='0x9fa550b3467ff0d2e19a1efad680dddbfb943e29b41cb9b608f3c47335188791';
  let due=4200, reward=1800, height=0, verified=false, state=1;
  const monitor=createFactoryTrigger(async (method,params)=>{
    if(method==='eth_chainId')return '0x3e6';
    if(method==='eth_getBlockByNumber')return {number:'0xa',timestamp:'0x'+Math.floor(Date.now()/1000).toString(16),hash:id};
    if(method==='eth_getLogs')return [{address:factory,topics:[topic,id]}];
    assert.equal(method,'eth_call');
    const [{to,data,from}]=params;
    assert.equal(to,factory);
    const selector=data.slice(0,10);
    assert.equal(data.slice(10,74),id.slice(2));
    if(selector==='0x9c3f1e90')return words(1,2,state,12,0,0,0,0,12000000,9000000000,123,0,0);
    if(selector==='0xddbfd8ef')return words(0,1,0,0,0,0,0,0,0,0,0);
    if(selector==='0x1d3a3025')return data.endsWith(pack(1105))?words(1,2,due,reward,1):words(0,0,0,0,0);
    if(selector==='0x857c5ffe')return words(height,12006000,due,1,0);
    assert.equal(from,caller);
    if(selector==='0xc9c877f9'&&!verified) throw Error('not debited');
    return '0x';
  },{factory,caller,fromBlock:10});
  const next=async()=> (await monitor.tick()).results[0];
  const submit=async (item,selector,...args)=>{
    const tx=await monitor.dispatch(item,async tx=>tx);
    assert.deepEqual(tx,{from:caller,to:factory,data:selector+id.slice(2)+args.map(pack).join(''),chainId:998});
  };
  await submit(await next(),'0x11392df0',123);
  state=2;
  await submit(await next(),'0xa1a63c0f',123);
  state=4;
  const item=await next();
  assert.equal(item.token,'HYPE');
  await assert.rejects(monitor.dispatch({...item,part:2},assert.fail));
  await assert.rejects(monitor.dispatch({...item,token:'USDC'},assert.fail));
  await assert.rejects(monitor.dispatch(item,async()=>{throw Object.assign(Error('rejected'),{code:4001});}));
  await submit(await next(),'0x00ad0ba0',1105,1);
  assert.equal((await next()).status,'pending');
  height=33;
  assert.equal((await next()).status,'awaiting-core');
  verified=true;
  await submit(await next(),'0xc9c877f9',1105,33);
  height=0;
  due=0;
  await submit(await next(),'0x00ad0ba0',1105,2);
  reward=0;
  assert.equal((await next()).status,'inactive');
  assert.deepEqual((await monitor.tick()).results,[]);
});

test('Candidate network, release and runtime checks fail closed before log scans',async()=>{
  const args=['--factory','0x'+'a'.repeat(40),'--caller','0x'+'b'.repeat(40),'--from-block','42','--mainnet','--candidate','spot'];
  await assert.rejects(run(args,async()=> '0x3e6'), /999/);
  await assert.rejects(run(args,async method=>{
    if(method==='eth_chainId')return '0x3e7';
    if(method==='eth_blockNumber')return '0x32';
    assert.equal(method,'eth_getCode');
    return '0x6000';
  }),/release mismatch/);
});

test('a later observation needs a newer head within the original five seconds', async () => {
  const { snapshot, readStage } = await import('../onchain.mjs');
  const timestamp = Math.floor(Date.now()/1000)-2;
  const hex = value => '0x'+value.toString(16);
  const hash = '0x'+'77'.repeat(32);
  const header = {number:'0x20',timestamp:hex(timestamp),hash};
  async function run(observed, head = {...header,number:'0x21',timestamp:hex(timestamp+1)}, reorg=false) {
    let reads = 0;
    return snapshot(async (method, [tag,block]) => {
      if (method==='eth_call') {
        assert.equal(block,header.number);
        return '0x'+[...Array(36).fill(0),9,observed].map(x=>x.toString(16).padStart(64,'0')).join('');
      }
      assert.equal(method,'eth_getBlockByNumber');
      if(tag==='latest')return reads++ ? head : header;
      assert.equal(tag,header.number);
      return reorg ? {...header,hash:'0x'+'00'.repeat(32)} : header;
    },(call,time)=>readStage(call,'0x'+'23'.repeat(20),1n,[0,0,3,0],time));
  }
  assert.equal((await run(timestamp+1)).height,32);
  await assert.rejects(run(timestamp+1,header));
  await assert.rejects(run(timestamp+2));
  await assert.rejects(run(timestamp+6));
  await assert.rejects(run(timestamp-6));
  await assert.rejects(run(timestamp+1,undefined,true));
});

test('Unified mainnet rejects arbitrary factories before discovery',async()=>{
  const {createFactoryTrigger}=await import('../eavefi-trigger.mjs');
  const args={candidate:'unified',factory:'0x'+'1'.repeat(40),caller:'0x'+'2'.repeat(40),fromBlock:1};
  assert.throws(()=>createFactoryTrigger(null,{...args,chainId:999}),/Wrong unified mainnet deployment/);
  await assert.rejects(createFactoryTrigger(async method=>{
    if(method==='eth_chainId')return '0x3e6';
    if(method==='eth_getBlockByNumber')return {number:'0x1',hash:'0x'+'1'.repeat(64),timestamp:'0x'+Math.floor(Date.now()/1000).toString(16)};
    assert.equal(method,'eth_getCode');
    return '0x6000';
  },args).tick(),/release mismatch/);
});

import { decodePlan, screen } from '../unified-monitor.mjs';
import pins from '../unified-pins.json' with {type:'json'};

const abiWords=values=>'0x'+values.map(n=>BigInt(n).toString(16).padStart(64,'0')).join('');
const mixedPlan=[32,2000,0,96,1,32,64,416,2,0,0,0,1,2000000000000,1,10712,5,0,5000000000,
  2,0,13500000000,1080540000,0,0,0,0,0,0,0,0,0,10712,0,3,8800000000,0,12000000,1500000000,10,0,50,0,0,0,0,120007,1];

test('unified plan offsets, predicate order and action indices',()=>{
  const {stages:[stage]}=decodePlan(abiWords(mixedPlan));
  assert.deepEqual(stage.actions.map(a=>[a.index,a.side]),[[0,0],[1,3]]);
  assert.equal(stage.conditions[1].field,5);
  assert.deepEqual(stage.actions.map(a=>a.asset),[10712,120007]);
  for(const invalid of [mixedPlan.slice(0,-1),[...mixedPlan,0],mixedPlan.with(5,64),
    mixedPlan.with(14,2),mixedPlan.with(11,3),mixedPlan.with(16,2),mixedPlan.with(32,3),mixedPlan.with(46,10712),mixedPlan.with(33,1),mixedPlan.with(47,2),mixedPlan.with(15,3)])
    assert.throws(()=>decodePlan(abiWords(invalid)));
});

test('published 998 plans use verified legacy slots only at the original address',async()=>{
  const raw=abiWords([...mixedPlan.slice(0,32),...mixedPlan.slice(34,46)].with(15,2));
  assert.throws(()=>decodePlan(raw));
  const {stages:[{conditions,actions}]}=decodePlan(raw,true);
  assert.deepEqual(conditions.map(c=>c.asset),[3,11035]);
  assert.deepEqual(actions.map(a=>a.asset),[11035,135]);
  const frame=Array(40).fill(0n);
  frame[0]=2000000000000n;
  frame[4]=5n;
  frame.splice(36,4,777n,1000n,1999n,2001n);
  const result=await screen(async({data,to})=>{
    assert.equal(to,undefined);
    assert.equal(data,pins.published998.quote+abiWords([1,2,1,0,0,0,1]).slice(2));
    return abiWords(frame);
  },1000,{reader:1,spot:2,published:true},[{
    id:1,allowed:0n,state:1,plan:{expiry:2000n,conditions,order:actions[0],target:0n},
  }],3n);
  assert.equal(result.matched.length,1);
});

test('unified prefilter uses one height, inclusive spreads, limits, GTC and armed exits',async()=>{
  const frame=[777n,1000n,96n,3n,2000000000000n,0n,0n,2000n,1999n,2001n,0n,1999n,2001n];
  const {stages:[{conditions:[mark],actions:[buy,sell]}]}=decodePlan(abiWords(mixedPlan));
  const spread={asset:120007,field:3,value:10000000n,above:false};
  const both=[mark,spread,{...spread,asset:10712,field:5},{asset:10712,field:4,value:1999n,above:true}];
  const entry=(id,conditions=both,order=buy,target=0n)=>({id,allowed:0n,state:1,plan:{expiry:2000n,conditions,order,target}});
  const batch=[entry(1),entry(2,[{...mark,value:mark.value+1n}]),entry(3,[mark,{...spread,value:9999999n}]),
    entry(4,both,sell),entry(5,[],buy,2000n),entry(6,[],buy,1999n),
    entry(7,both,{...buy,limit:1n,gtc:true,up:true,cancel:2000n}),
    entry(8,both,{...buy,gtc:true,up:true,cancel:1999n}),entry(9,both,{...sell,limit:1999n})];
  let calls=0;
  const call=async({data,to})=>{
    calls++;
    assert.equal(to,4);
    assert.equal(data,pins.EavefiStrategyFactory.prices+abiWords([64,192,3,0,120007,10712,3,1,3,2]).slice(2));
    return abiWords(frame);
  };
  const binding={factory:4,reader:1,spot:2};
  const result=await screen(call,1000,binding,batch,3n);
  assert.equal(calls,1);
  assert.deepEqual(result.matched.map(e=>e.id),[1,6,7,9]);
  assert.deepEqual(result.waiting.map(e=>e.status),['waiting-if','waiting-and','waiting-limit','waiting-exit','cancel-condition']);
  const pending={state:2};
  const excluded=await screen(call,2000,binding,[entry(1),{...entry(2),allowed:1n},pending],3n);
  assert.equal(calls,1);
  assert.deepEqual(excluded.waiting.map(e=>e.status),['expired','restricted']);
  assert.deepEqual(excluded.maintenance,[pending]);
  for(const read of [call,async()=>abiWords([1]),async()=>{throw Error('offline');}]){
    const unavailable=await screen(read,1006,binding,[...batch,pending],3n);
    assert.equal(unavailable.summary.checked,0);
    assert.equal(unavailable.matched.length,0);
    assert.equal(unavailable.maintenance[0],pending);
    assert(unavailable.waiting.every(e=>e.status==='quote-unavailable'));
  }
});

test('unified rejects malformed gas ceilings on both networks before RPC',async()=>{
  let calls=0;
  const args=['--candidate','unified','--caller','0x'+'1'.repeat(40)];
  for(const network of [[],['--mainnet']])
    for(const gas of ['0','1.2','1e3','9007199254740992'])
      await assert.rejects(run([...args,...network,'--max-gas',gas],async()=>{calls++;}));
  assert.equal(calls,0);
});

test('998 rate limit with null RPC id is retryable, mismatched successes remain invalid',async t=>{
  const {transport}=await import('../onchain.mjs');
  const rpc=transport('https://rpc.invalid');
  let reply={jsonrpc:'2.0',id:null,error:{code:-32005,message:'rate limited'}};
  t.mock.method(globalThis,'fetch',async()=>Response.json(reply));
  await assert.rejects(rpc('eth_chainId'),/RPC rate limited/);
  reply={jsonrpc:'2.0',id:null,result:'0x3e6'};
  await assert.rejects(rpc('eth_chainId'),/Invalid RPC/);
});

test('unified 999 accepts only the pinned mainnet factory and deployment block',async()=>{
  const {createFactoryTrigger,unified998}=await import('../eavefi-trigger.mjs');
  const caller='0x'+'2'.repeat(40);
  const factory='0x6CBEe73446Ad1B047dFABBF653c7C1b7764E57C6', fromBlock=54587082;
  const open=options=>createFactoryTrigger(null,{chainId:999,caller,candidate:'unified',...options});
  for(const options of [{},{factory,fromBlock}]) assert.equal(typeof open(options).tick,'function');
  for(const options of [unified998,{factory:caller,fromBlock},{factory,fromBlock:fromBlock+1}])
    assert.throws(()=>open(options),/Wrong unified mainnet deployment/);
  await assert.rejects(run(['--mainnet','--candidate','unified','--caller',caller],
    async method=>{ assert.equal(method,'eth_chainId'); return '0x3e6'; }),/chain/i);
});
