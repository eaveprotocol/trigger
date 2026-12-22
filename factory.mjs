import {createHash} from 'node:crypto';
import {prepareEntry, screen} from './unified-monitor.mjs';
import unified from './unified-pins.json' with {type:'json'};
import pins from './v1-pins.json' with {type:'json'};
// V1. Event state is only a prefilter. The engine is authoritative.
import {
  ABI, addr, address, check, conditionStatus, hex, quantity, readAddress, readStage,
  scanWindow, simulateAt, snapshot, triggers, words,
} from './onchain.mjs';

// Settlement is enabled only for the published automatic pair deployment.
const pairFactory = '0x095b542ecfe4ae55616fa37777378bb143590f73';
const pairEngine = '0xea7ea7f8363a8dad0a5f7cfd0cc635e442397c77';
const pending = '0x1808eeb8', settleFromCore = '0x5ea7e90b';

async function simulateSettlement(call, entry, caller, margin) {
  const {id, sequence} = entry.strategy;
  check((margin || sequence === pairEngine) && entry.state === 2);
  const intent = await call({to:sequence,data:pending + id.slice(2)});
  check(words(intent,1)[0] !== 0n);
  if(margin) {
    const transaction={from:caller,to:sequence,data:pins.reconcile+intent.slice(2)};
    check(await call(transaction)==='0x');
    return {id,status:'simulated',operation:'reconcile',intent,stage:entry.stage,action:entry.action,transaction};
  }
  const transaction = {from:caller,to:pairFactory,data:settleFromCore + intent.slice(2)};
  check(await call(transaction) === intent, 'Core settlement simulation did not match the pending intent.');
  return {id, status:'simulated', operation:'settle', intent, stage:entry.stage, action:entry.action, transaction};
}

async function binding(call, factory) {
  const sequence = await readAddress(call, factory, ABI.sequence);
  check(await readAddress(call, sequence, ABI.boundary) === factory, "Factory and engine link mismatch.");
  return sequence;
}

function applyWindow(previous, page) {
  if (!page.strategies.length && !page.transitions.length && !page.changes.length) return previous;
  const entries = new Map(previous);
  for (const strategy of page.strategies) {
    const fields = words(strategy.encoded);
    entries.set(strategy.id, {
      strategy, source: fields[2], expiry: fields[3], allowed: addr(fields[5]),
      ...triggers(fields), state: 1, stage: 0, action: 0,
    });
  }
  for (const change of page.transitions) {
    const entry = entries.get(change.id);
    if (!entry) continue;
    if (change.state >= 3) entries.delete(change.id);
    else entries.set(change.id, { ...entry, ...change });
  }
  for (const { id } of page.changes) entries.delete(id);
  return entries;
}

async function evaluate(entries, call, timestamp, sequence, caller, offset, locked, margin) {
  const groups = new Map(), results = [], matched = [];
  for (const entry of entries.values()) {
    const { strategy: { id }, stage, state, expiry, allowed, stages } = entry;
    const current = stages[stage];
    const sent = locked.get(id);
    if (sent?.stage === stage && sent.action === entry.action && sent.state === state) continue;
    // A submitted IOC remains settleable after expiry. Settlement cannot open
    // a trade or redirect fees. A restricted order still checks its own caller.
    if ((margin || sequence === pairEngine) && state === 2) {
      matched.push(entry);
      continue;
    }
    if (expiry <= BigInt(timestamp) || state !== 1) continue;
    if (BigInt(allowed) !== 0n && allowed !== caller) continue;
    if (!current || current.funding) {
      results.push({ id, status: current ? 'funding-unavailable' : 'unsupported-conditions' });
      continue;
    }
    const key = current.masks.join(',');
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(entry);
  }

  // HyperEVMRead only consults source for SPOT. No shared mask includes that bit.
  const prices = new Map();
  const reader = groups.size ? await readAddress(call, sequence, ABI.reader) : null;
  function quote(current, source) {
    const key = current.masks.join(',');
    check(current.masks.every(mask => (mask & ~19) === 0));
    if (!prices.has(key)) prices.set(key, readStage(call, reader, source, current.masks, timestamp));
    return prices.get(key);
  }
  const failures = [];
  async function pool(items, work) {
    let i = 0;
    await Promise.all(Array.from({ length: Math.min(4, items.length) }, async () => {
      while (i < items.length) await work(items[i++]);
    }));
  }
  await pool([...groups.values()], async group => {
    const first = group[0];
    let market;
    try {
      market = await quote(first.stages[first.stage], first.source);
    } catch (err) {
      failures.push({ masks: first.stages[first.stage].masks, reason: err.message });
      return;
    }
    for (const entry of group) {
      try {
        const status = conditionStatus(entry.stages[entry.stage], entry.needsSpread, market);
        if (!status) matched.push(entry);
      } catch (err) {
        results.push({ id: entry.strategy.id, status: 'not-simulated', reason: err.message });
      }
    }
  });

  // Bound account-specific RPCs per round. Rotate deterministically even if one
  // permanently matching strategy keeps failing its balance or allowance check.
  matched.sort((a, b) => a.strategy.id.localeCompare(b.strategy.id));
  const start = offset < matched.length ? offset : 0;
  const batch = matched.slice(start, start + 16);
  await pool(batch, async entry => {
    const { strategy, stage, action } = entry;
    try {
      const { transaction, ...result } = entry.state === 2
        ? await simulateSettlement(call,entry,caller,margin)
        : await simulateAt(call, timestamp, strategy, caller, quote);
      if (result.status === 'simulated' && (result.stage !== stage || result.action !== action)) return;
      results.push(result);
    } catch (err) {
      results.push({ id: strategy.id, status: 'not-simulated', reason: err.message });
    }
  });
  return { results, failures, marketReads: prices.size, matched: matched.length, evaluated: batch.length };
}

async function verifyRuntime(rpc,to,pin,tag) {
  const code=await rpc('eth_getCode',[to,tag]);
  check(/^0x([0-9a-f]{2})+$/i.test(code));
  const raw=Buffer.from(code.slice(2),'hex');
  for (const [start,n] of pin.ranges) {
    check(start+n<=raw.length,'Factory release mismatch');
    raw.fill(0,start,start+n);
  }
  check(createHash('sha256').update(raw).digest('hex')===pin.sha256,'Factory release mismatch');
  return code.toLowerCase();
}

export const unified998=Object.freeze({factory:'0xa6f8af09f5b2eca7443f072a0b7a6c4dd5bf76e3',fromBlock:72748125});

export function createFactoryTrigger(rpc, { factory, caller, fromBlock, chainId=998, candidate, maxGas }) {
  if(candidate==='unified'){
    const release=chainId===998?unified998:unified.mainnet;
    if(chainId!==998)check(chainId===999 && release?.chainId===999,'Unified 999 release unavailable. Use 998');
    if(factory===undefined && fromBlock===undefined)({factory,fromBlock}=release);
    if(chainId===999) check(address(factory)===address(release.factory) && fromBlock===release.fromBlock &&
      fromBlock>0 && release.runtime,'Wrong unified mainnet deployment');
  }
  check(maxGas===undefined || (candidate==='unified' && Number.isSafeInteger(maxGas) && maxGas>0),'Invalid gas ceiling');
  factory = address(factory);
  caller = address(caller);
  check(Number.isSafeInteger(fromBlock) && fromBlock >= 0, "Check the starting block.");
  if(candidate==='unified'){
    const profile=chainId===998 && factory===unified998.factory ? unified.published998 : unified;
    return unifiedTrigger(rpc,factory,caller,fromBlock,maxGas,chainId,profile);
  }
  const margin=candidate==='hedge'||candidate==='perp';
  check((chainId===998 || chainId===999) &&
    (margin || candidate==='spot' || (candidate===undefined && chainId===998)), 'Select a V1 release and network');
  const chain=async()=>{
    check(quantity(await rpc('eth_chainId',[]))===chainId,'HyperEVM '+chainId+' only');
    if(!candidate) return;
    const tag=await rpc('eth_blockNumber',[]);
    const call=tx=>rpc('eth_call',[tx,tag]);
    await verifyRuntime(rpc,factory,margin?pins.margin:pins.spot,tag);
    check(words(await call({to:factory,data:'0x82100e3f'}),1)[0]===BigInt(fromBlock),'Wrong deployment block');
    if(margin) {
      const engine=await binding(call,factory);
      await verifyRuntime(rpc,engine,pins[candidate],tag);
      await verifyRuntime(rpc,await readAddress(call,engine,ABI.reader),pins.reader,tag);
    }
  };
  if (candidate==='spot' || (!candidate && (factory===gtcFactory || factory===spendFactory)))
    return gtcTrigger(rpc,caller,fromBlock,factory,chain,chainId,candidate);
  let entries = new Map(), cursor = fromBlock, previousHash, sequence, offset = 0, busy = false;
  let windowSize = 100, ceiling = 100;
  const ready = new Map(), locked = new Map();
  async function block(tag) {
    const b = await rpc('eth_getBlockByNumber', [tag, false]);
    check(/^0x[0-9a-f]{64}$/i.test(b.hash) && (tag === 'latest' || quantity(b.number) === quantity(tag)));
    return b;
  }
  async function tick() {
    check(!busy, "A request is already running.");
    busy = true;
    ready.clear();
    try {
      await chain();
      const head = await block('latest'), latest = quantity(head.number);
      const resolved = await binding(tx => rpc('eth_call', [tx, head.number]), factory);
      check(!sequence || resolved === sequence, "The engine changed. Check the deployment address.");
      if (resolved === pairEngine || factory === pairFactory) check(resolved === pairEngine && factory === pairFactory);
      sequence = resolved;
      const reorg = !!previousHash && (latest < cursor - 1 || (await block(hex(cursor - 1))).hash !== previousHash);
      if (reorg) {
        entries.clear();
        cursor = fromBlock;
        previousHash = undefined;
        offset = 0;
      }
      check(latest >= fromBlock, "The start block is ahead of the current block.");
      const start = cursor;
      let changes = [], rejected = [];
      if (cursor <= latest) {
        const target = Math.min(latest, cursor + windowSize - 1);
        const page = await scanWindow(rpc, sequence, cursor, target, true);
        const end = page.toBlock === latest ? head : await block(hex(page.toBlock));
        check((await block(head.number)).hash === head.hash, "Block changed while fetching logs.");
        // A shorter page means the RPC timed out. Continue at its proven range
        // and grow gradually, avoiding a full timeout on every historical page.
        const read = page.toBlock - cursor + 1;
        if (page.toBlock < target) {
          ceiling = Math.max(read, Math.floor((target - cursor + 1) / 2));
          windowSize = read;
        } else if (read === windowSize) {
          windowSize = Math.min(ceiling, windowSize * 2);
        }
        entries = applyWindow(entries, page);
        cursor = page.toBlock + 1;
        previousHash = end.hash;
        changes = page.changes;
        rejected = page.rejected;
      }
      const info = { chainId, factory, sequence, fromBlock: start, toBlock: cursor - 1,
        reorg, changes, rejected, tracked: entries.size, catchingUp: cursor <= latest };
      if (info.catchingUp) return { ...info, results: [] };
      const out = await snapshot(rpc, async (call, time, height) => {
        check(height >= latest, "The RPC is behind.");
        return evaluate(entries, call, time, sequence, caller, offset, locked, margin);
      });
      check((await block(hex(cursor - 1))).hash === previousHash, "Block changed during simulation.");
      offset = (offset < out.matched ? offset : 0) + out.evaluated;
      if (offset >= out.matched) offset = 0;
      for (const [id, entry] of entries) {
        if (entry.expiry <= BigInt(out.timestamp) && !((margin || sequence === pairEngine) && entry.state === 2)) entries.delete(id);
      }
      for (const id of locked.keys()) if (!entries.has(id)) locked.delete(id);
      for (const item of out.results) if (item.status === 'simulated') ready.set(item.id, {intent:item.intent, operation:item.operation});
      return { ...info, ...out, tracked: entries.size };
    } finally {
      busy = false;
    }
  }

  // A provider supplies its own wallet callback. Never trust externally supplied
  // calldata, gas, value or destination. Rebuild and simulate immediately before handoff.
  async function dispatch({ id, intent, operation }, submit) {
    check(!busy && typeof submit === 'function' && !!intent && ready.get(id)?.intent === intent && ready.get(id)?.operation === operation && !(locked.get(id)?.intent === intent && locked.get(id)?.state === entries.get(id)?.state),
      "This order cannot be submitted now.");
    const entry = entries.get(id);
    ready.delete(id);
    locked.set(id, { intent, state:entry.state, stage: entry.stage, action: entry.action });
    let handedOff = false;
    try {
      await chain();
      const checked = await snapshot(rpc, async (call, timestamp) => {
        check(await binding(call, factory) === sequence);
        if (entry.state === 2) return simulateSettlement(call,entry,caller,margin);
        return simulateAt(call, timestamp, entry.strategy, caller);
      });
      check(checked.status === 'simulated' && checked.intent === intent && checked.operation === operation && entries.get(id) === entry,
        "The strategy or its conditions changed. Refresh and check again.");
      handedOff = true;
      return await submit({ ...checked.transaction, chainId });
    } finally {
      if (!handedOff && locked.get(id)?.intent === intent) locked.delete(id);
    }
  }
  return { tick, dispatch };
}

// Separate contract wallets place one GTC each. The cancel action has its own
// precondition and must run while the original order is still outstanding.
const gtcFactory = '0x6381b4ce775601d69d2e00ea4913c34540f16317';
const registered = '0x89a8735e096e84eea0a0ee729240ce8786fe9997e1334ca98d01268388854cf6';
const stopped = '0x1d19fd95a8301a83d3e02da59d47316f37bb99675c57158849e48e8b6d5cd1ba';
const closed = '0xa6d2e807fd6661f89b08bff59f70318836a926242c5476f51aa2c0fb36ef0ddb';

const spendFactory = '0x249a2eca20bb963740bd75b7844d56f1f5fa0d88';
const spendRegistered = '0x9fa550b3467ff0d2e19a1efad680dddbfb943e29b41cb9b608f3c47335188791';
const encodeWord = n => n.toString(16).padStart(64,'0');

function gtcTrigger(rpc, caller, fromBlock, factory, chain, chainId, candidate) {
  const spend = candidate==='spot' || factory === spendFactory;
  const topics = spend ? [spendRegistered] : [registered,stopped,closed];
  const active = new Set(), ready = new Map(), locked = new Map();
  let cursor = fromBlock, hash, busy = false, offset = 0;
  const block = height => rpc('eth_getBlockByNumber',[height,false]);

  // The new factory keeps unsettled fees in the child Core account. Even a
  // stopped strategy may owe its buy fees. Only relay fixed contract payouts.
  async function inspectSpend(call,id,stateData) {
    const fields = words(stateData,13);
    const state = fields[2], cloid = fields[10];
    const data = (selector,...args) => selector + id.slice(2) + args.map(encodeWord).join('');
    const read = async (selector,count,...args) => words(await call({to:factory,data:data(selector,...args)}),count);
    async function simulate(operation,selector,...args) {
      const transaction = {from:caller,to:factory,data:data(selector,...args)};
      // The first empty IOC observation advances the recorded Core height.
      const key = transaction.data + ':' + fields[3];
      if (locked.get(id) === key) return {id,status:'pending'};
      check(await call(transaction) === '0x');
      return {id,intent:id,operation,status:'simulated',transaction,key};
    }
    if (state === 1n) return simulate('place','0x11392df0',cloid);
    if (state === 2n || state === 3n) {
      const [,ioc] = await read('0xddbfd8ef',11);
      if (!ioc) {
        try { return await simulate('cancelOrder','0xc56c139a',0n); }
        catch { /* A fully filled order has no hold. Try the independent ledger check. */ }
      }
      return simulate('settle','0xa1a63c0f',cloid);
    }
    if (state !== 4n && state !== 5n) return {id,status:'inactive'};
    return inspectPayout(id,chainId,candidate,read,simulate);
  }

  async function inspect(call, id) {
    const stateData = await call({to:factory,data:'0x9c3f1e90'+id.slice(2)});
    if (spend) return inspectSpend(call,id,stateData);
    const [,,state,height] = words(stateData,9);
    if (state < 1n || state > 3n) return {id,status:'inactive'};
    const operation = state === 1n ? 'place' : 'cancelOrder';
    const key = [operation,height].join('/');
    if (locked.get(id) === key) return {id,status:'pending'};
    const data = (state === 1n ? '0x9d637556' : '0x7489ec23') + id.slice(2);
    const transaction = {from:caller,to:factory,data};
    // No owner override, arbitrary cloid, destination, value or user calldata.
    const response = await call(transaction);
    check(response === '0x');
    return {id,intent:id,operation,status:'simulated',transaction,key};
  }

  async function tick() {
    check(!busy);
    busy = true;
    ready.clear();
    try {
      await chain();
      const latest = quantity((await block('latest')).number);
      check(latest >= fromBlock);
      const reorg = !!hash && (cursor-1 > latest || (await block(hex(cursor-1))).hash !== hash);
      if (reorg) {
        cursor = fromBlock;
        active.clear();
        offset = 0;
      }
      const start = cursor;
      if (cursor <= latest) {
        const end = Math.min(cursor+99,latest);
        const before = (await block(hex(end))).hash;
        const logs = await rpc('eth_getLogs',[{address:factory,fromBlock:hex(cursor),toBlock:hex(end),
          topics:[topics]}]);
        check(/^0x[0-9a-f]{64}$/i.test(before) && (await block(hex(end))).hash === before);
        const next = new Set(active);
        for (const log of logs) {
          if (log.removed) continue;
          const [event,id] = log.topics;
          check(address(log.address) === factory && topics.includes(event));
          words(id,1);
          if (event === topics[0]) next.add(id);
          else next.delete(id);
        }
        active.clear();
        for (const id of next) active.add(id);
        for (const id of locked.keys()) if (!active.has(id)) locked.delete(id);
        hash = before;
        cursor = end+1;
      }
      const info = {chainId,factory,fromBlock:start,toBlock:cursor-1,reorg,
        tracked:active.size,catchingUp:cursor<=latest,results:[]};
      if (info.catchingUp || !active.size) return info;
      const ids = [...active];
      if (offset >= ids.length) offset = 0;
      const page = ids.slice(offset,offset+4);
      const values = await snapshot(rpc, async (call,time,height) => {
        check(height >= latest);
        return {results:await Promise.all(page.map(async id => {
          try { return await inspect(call,id); }
          catch (err) { return {id,status:'unavailable',reason:err.message}; }
        }))};
      });
      check((await block(hex(cursor-1))).hash === hash);
      offset += page.length;
      info.results = values.results.map(({transaction,key,...result}) => {
        if (spend && result.status === 'inactive') {
          active.delete(result.id);
          locked.delete(result.id);
        }
        if (transaction) ready.set(result.id,{key,operation:result.operation,token:result.token,part:result.part});
        return result;
      });
      return info;
    } finally { busy = false; }
  }

  async function dispatch({id,intent,operation,token,part},submit) {
    const item = ready.get(id);
    check(!busy && item && item.operation === operation && item.token === token && item.part === part && intent === id && typeof submit === 'function');
    busy = true;
    ready.delete(id);
    try {
      await chain();
      const checked = await snapshot(rpc,call=>inspect(call,id));
      check(checked.status === 'simulated' && checked.key === item.key);
      locked.set(id,item.key);
      try { return await submit({...checked.transaction,chainId}); }
      catch (err) {
        if (err?.code === 4001) locked.delete(id);
        throw err;
      }
    } finally { busy = false; }
  }
  return {tick,dispatch};
}

async function inspectPayout(id,chainId,candidate,read,simulate,reserved) {
    const tokens = reserved ?? [0n,chainId===999?150n:1105n];
    const balances = await Promise.all(tokens.map(t=>read('0x1d3a3025',5,t)));
    let waiting = false;
    for (const [index,token] of tokens.entries()) {
      const [,,protocol,provider,settled] = balances[index];
      if (!(protocol || provider)) continue;
      if (!settled) { if (candidate) waiting=true; continue; }
      waiting = true;
      const [height,,,part] = await read('0x857c5ffe',5,token);
      if (height && part === 3n) continue;
      try {
        const item = height ? await simulate('acknowledge','0xc9c877f9',token,height)
          : await simulate('pay','0x00ad0ba0',token,protocol ? 1n : 2n);
        return {...item,token:reserved?'#'+token:token===0n?'USDC':'HYPE',part:Number(height?part:protocol?1n:2n)};
      } catch { /* Debits are asynchronous. Try the other token independently. */ }
    }
    return {id,status:waiting?'awaiting-core':'inactive'};
}

// One deployment for all IF/AND groups. State changes identify the child,
// never the transaction destination or calldata supplied by a third party.
async function unifiedBinding(rpc,call,factory,fromBlock,height,chainId,unified) {
  const F=unified.EavefiStrategyFactory,S=unified.UnifiedSpot,M=unified.UnifiedMargin;
  const verify=async(to,pin)=>{
    const code=await verifyRuntime(rpc,to,pin,hex(height));
    if(chainId===999)check('0x'+createHash('sha256').update(Buffer.from(code.slice(2),'hex')).digest('hex')
      ===unified.mainnet.runtime[to.toLowerCase()],'Mainnet runtime mismatch');
    return code;
  };
  await verify(factory,F);
  check(words(await call({to:factory,data:F.deploymentBlock}),1)[0]===BigInt(fromBlock),'Wrong deployment block');
  const [impl,spot,margin,reader]=await Promise.all([F.implementation,F.spot,F.margin,F.reader].map(data=>readAddress(call,factory,data)));
  await Promise.all([verify(impl,unified.EavefiStrategy),verify(spot,S),verify(margin,M),verify(reader,unified.reader)]);
  const market=await readAddress(call,spot,S.market);
  const code=await verify(market,unified.UnifiedMarket);
  for(const [start,n] of unified.UnifiedMarket.ranges)
    check(n===32 && code.slice(2+2*start,2+2*(start+n))===encodeWord(BigInt(spot)));
  const refs=await Promise.all([[impl,unified.EavefiStrategy.registry],[spot,S.registry],[margin,M.registry],
    [margin,M.feePayer],[market,unified.UnifiedMarket.owner]].map(([to,data])=>readAddress(call,to,data)));
  check(refs.every(ref=>ref===factory),'Wrong strategy registry');
  const token=chainId===999?'0xb88339cb7199b77e23db6e890353e22632ba630f':'0x2b3370ee501b4a559b57d449569354196457d8ab';
  check(await readAddress(call,margin,M.feeToken)===token);
  return {factory,impl,spot,reader,published:!!unified.quote};
}

function unifiedTrigger(rpc,factory,caller,fromBlock,maxGas,chainId,unified) {
  const F=unified.EavefiStrategyFactory,Q=unified.EavefiStrategy,S=unified.UnifiedSpot;
  const active=new Map(), ready=new Map(), locked=new Map();
  let cursor=fromBlock,hash,offset=0,matchOffset=0,busy=false;
  const block=async n=>(await rpc('eth_getBlockByNumber',[hex(n),false])).hash;
  // Pin immutable bindings independently of market freshness. Historical
  // getLogs retries must not age a later execution simulation out of its window.
  let archive;
  async function resolveBinding(allowArchive=false) {
    check(quantity(await rpc('eth_chainId',[]))===chainId,'Wrong HyperEVM chain');
    const head=await rpc('eth_getBlockByNumber',['latest',false]);
    const height=quantity(head.number);
    check(height>=fromBlock && /^0x[0-9a-f]{64}$/i.test(head.hash));
    // These contracts have one-time wiring. Recheck the canonical anchor on each tick
    // and all runtime pins again for every dispatch.
    if(allowArchive && archive && height>=archive.height && await block(archive.height)===archive.hash)
      return {height,binding:archive.binding};
    const call=tx=>rpc('eth_call',[tx,head.number]);
    const binding=await unifiedBinding(rpc,call,factory,fromBlock,height,chainId,unified);
    check(await block(height)===head.hash,'Block changed');
    archive={height,hash:head.hash,binding};
    return {height,binding};
  }
  async function checked(work) {
    const verified=await resolveBinding();
    return snapshot(rpc,async(call,time,height)=>{
      check(height>=verified.height && await block(archive.height)===archive.hash,'Block changed');
      return work(call,height,verified.binding);
    });
  }
  async function parallel(entries,work) {
    let cursor=0;
    const results=[];
    await Promise.all(Array.from({length:Math.min(4,entries.length)},async()=>{
      while(cursor<entries.length){
        const i=cursor++;
        results[i]=await work(entries[i]);
      }
    }));
    return results;
  }
  async function inspect(call,height,{impl,spot},entry) {
    const {id,strategy,state,stage,action}=entry;
    const view=async(to,data)=>call({to,data});
    const read=async(selector,count,...args)=>words(await view(spot,selector+id.slice(2)+args.map(encodeWord).join('')),count);
    async function simulate(to,data,operation,intent,version,result=false) {
      const key=to+data+':'+version;
      if(locked.get(id)===key)return {id,status:'pending'};
      const transaction={from:caller,to,data};
      const response=await call(transaction);
      if(result)check(words(response,1)[0]<=3n);
      else check(response==='0x');
      const cost={};
      if(maxGas!==undefined){
        cost.estimatedGas=quantity(await rpc('eth_estimateGas',[transaction]));
        check(cost.estimatedGas>0);
        if(cost.estimatedGas>maxGas)return {id,strategy,stage,action,status:'gas-limit',intent,operation,...cost};
      }
      return {id,strategy,stage,action,status:'simulated',intent,operation,transaction,key,...cost};
    }
    if(!strategy) {
      const fields=await read(S.orders,13);
      if(fields[2]!==4n && fields[2]!==5n)return {id,status:'awaiting-core'};
      return inspectPayout(id,chainId,true,read,(operation,selector,...args)=>
        simulate(spot,selector+id.slice(2)+args.map(encodeWord).join(''),operation,id,fields[3]),entry.tokens);
    }
    await readAddress(call,factory,F.ownerOf+encodeWord(BigInt(strategy)));
    check((await rpc('eth_getCode',[strategy,hex(height)])).toLowerCase()===
      '0x363d3d373d3d3d363d73'+impl.slice(2)+'5af43d82803e903d91602b57fd5bf3','Unknown strategy clone');
    check(await view(strategy,Q.id)===id,'Stale strategy');
    const intent=await view(strategy,state===1?Q.nextIntent:Q.pending);
    check(words(intent,1)[0]!==0n);
    if(state===1)return simulate(strategy,Q.execute+intent.slice(2),'execute',intent,0);
    const index=encodeWord(words(await view(strategy,Q.cursor),1)[0]);
    let version=0;
    if(words(await view(strategy,Q.isSpot+index),1)[0]===1n) {
      const key=await view(strategy,Q.key+index);
      words(key,1);
      const order=words(await view(spot,S.orders+key.slice(2)),13);
      version=order[3];
      if(order[2]===2n || order[2]===3n) {
        try { return await simulate(spot,S.cancelOrder+key.slice(2)+encodeWord(0n),'cancelOrder',intent,version); }
        catch { /* IOC or no eligible hold. Reconcile independently. */ }
      }
    }
    return simulate(strategy,Q.reconcile+intent.slice(2),'reconcile',intent,version,true);
  }
  async function tick({pages=1}={}) {
    check(!busy && Number.isInteger(pages) && pages>=1 && pages<=10);
    busy=true;
    ready.clear();
    try {
      const page=await (async()=>{
        const {height,binding}=await resolveBinding(true);
        const reorg=!!hash && (cursor-1>height || await block(cursor-1)!==hash);
        const start=reorg?fromBlock:cursor,end=Math.min(height,start+100*pages-1);
        const next=reorg?new Map():new Map(active);
        const before=await block(end);
        check(/^0x[0-9a-f]{64}$/i.test(before));
        // Share one verified end hash across consecutive historical log
        // pages. Never commit a partial range after a retry or a reorg.
        for(let from=start;from<=end;from+=100) {
          const logs=await rpc('eth_getLogs',[{address:[factory,binding.spot],fromBlock:hex(from),
            toBlock:hex(Math.min(from+99,end)),topics:[[unified.changed,unified.reserved]]}]);
          for(const log of logs) {
            if(log.removed)continue;
            if(address(log.address)===binding.spot) {
              const [event,key]=log.topics;
              check(event===unified.reserved && words(key,1)[0]!==0n);
              const [token]=words(log.topics[2],1);
              check(token<(1n<<64n));
              const tokens=[...new Set([...(next.get(key)?.tokens??[]),token])];
              next.set(key,{id:key,tokens});
              continue;
            }
            const [topic,target,id]=log.topics;
            check(address(log.address)===factory && topic===unified.changed && log.topics.length===3);
            const strategy=address(addr(words(target,1)[0]));
            check(words(id,1)[0]!==0n);
            const [a,b,c,allowed]=words(log.data,4);
            const [state,stage,action]=[a,b,c].map(Number);
            check(state>=1 && state<=6 && stage<=8 && action<=7 && allowed<2n**160n);
            if(state>2)next.delete(strategy);
            else next.set(strategy,{id,strategy,state,stage,action,allowed});
          }
        }
        const catchingUp=end<height;
        const entries=catchingUp?[]:[...next.values()];
        // Cache only signed instructions. Every factory change, including
        // activation of a paired sell, replaces this entry and drops the cache.
        const cold=entries.filter(e=>e.state===1 && !e.plan && (!e.allowed || e.allowed===BigInt(caller)));
        const read=tx=>rpc('eth_call',[tx,hex(end)]);
        await parallel(cold,async entry=>{
          try {
            const plan=await prepareEntry(read,entry,binding.spot,binding.published);
            next.set(entry.strategy,{...entry,plan});
          }catch { /* Retry an incomplete read next tick. */ }
        });
        const {items,summary,advance}=entries.length?await snapshot(rpc,async(call,time,latest)=>{
          check(latest>=end && latest>=archive.height && await block(archive.height)===archive.hash,'Block changed');
          const {matched,maintenance,waiting,summary}=await screen(call,time,binding,next.values(),caller);
          // All entry predicates are screened before any transaction simulation.
          // Rotate independent settlement work so it cannot starve entry checks.
          const index=reorg || offset>=maintenance.length?0:offset;
          const due=maintenance.slice(index,index+4);
          // Keep simulation work inside the five-second snapshot window.
          const startMatch=reorg || matchOffset>=matched.length?0:matchOffset;
          const selected=matched.slice(startMatch,startMatch+4);
          const queued=matched.filter((_,i)=>i<startMatch || i>=startMatch+selected.length);
          for (const {id,strategy,stage,action} of queued)
            waiting.push({id,strategy,stage,action,status:'matched-queued'});
          const inspected=await parallel([...selected,...due],async entry=>{
            try {return await inspect(call,latest,binding,entry);}
            catch {return {id:entry.id,status:'not-simulated'};}
          });
          // A temporary feed outage must not restart the simulation queue.
          const nextMatch=!reorg && summary.coreHeight===null ? matchOffset : startMatch+selected.length;
          return {items:[...waiting,...inspected],summary,advance:[index+due.length,nextMatch]};
        }):{items:[],advance:[0,0],summary:null};
        check(await block(end)===before,'Block changed');
        return {next,before,advance,items,summary,start,end,catchingUp,reorg};
      })();
      const {next,before,advance,items,summary,start,end,catchingUp,reorg}=page;
      if(reorg)locked.clear();
      active.clear();
      for(const [key,entry] of next)active.set(key,entry);
      const results=items.map(({transaction,key,...item})=>{
        if(item.status==='inactive')active.delete(item.id);
        if(transaction)ready.set(item.id,{...item,key});
        return item;
      });
      const ids=new Set([...active.values()].map(e=>e.id));
      for(const id of locked.keys())if(!ids.has(id))locked.delete(id);
      [offset,matchOffset]=advance;
      cursor=end+1;
      hash=before;
      return {factory,chainId,fromBlock:start,toBlock:end,tracked:active.size,catchingUp,reorg,summary,results};
    } finally {busy=false;}
  }
  async function dispatch({id,intent,operation,token,part},submit) {
    const item=ready.get(id);
    check(!busy && item && item.intent===intent && item.operation===operation && item.token===token &&
      item.part===part && typeof submit==='function');
    busy=true;
    ready.delete(id);
    try {
      const fresh=await checked(async(call,height,binding)=>{
        check(cursor-1<=height && await block(cursor-1)===hash);
        return inspect(call,height,binding,active.get(item.strategy??id));
      });
      check(fresh.status==='simulated' && fresh.key===item.key && fresh.intent===intent);
      check(quantity(await rpc('eth_chainId',[]))===chainId,'Wallet network changed');
      locked.set(id,item.key);
      try {return await submit({...fresh.transaction,chainId});}
      catch(err){if(err?.code===4001)locked.delete(id);throw err;}
    } finally {busy=false;}
  }
  return {tick,dispatch};
}
