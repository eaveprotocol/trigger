// Unified V1. Only public prices are shared. Account state, authorization,
// intent and order validity are checked again by the exact child in eth_call.
import {check, words} from './onchain.mjs';
import pins from './unified-pins.json' with {type:'json'};

const Q=pins.EavefiStrategy;
const word=n=>BigInt(n).toString(16).padStart(64,'0');
const uint64=1n<<64n;
const assetKind=(id,spot)=>spot?id>=10000n && id<100000n:
  id<10000n || (id>=110000n && id<100000000n);
const positive=n=>n>0n && n<uint64;
const validBook=(bid,ask)=>positive(bid) && ask>bid && ask<uint64;

// plan() returns one dynamic tuple. Require canonical sequential offsets and
// bounded array lengths. Unknown formats cannot produce executable candidates.
const originalPerps=[3,4,135,0];
export function decodePlan(data,published=false) {
  const width=published?12:14;
  check(typeof data==='string' && data.length<=2+64*(5+8*5+12*5+8*14));
  const w=words(data);
  const count=Number(w[4]);
  check(w[0]===32n && positive(w[1]) && w[2]<(1n<<160n) && w[3]===96n && count>=1 && count<=8);
  const stages=[];
  let at=5+count, predicates=0, orders=0;
  for(let s=0;s<count;s++){
    check(w[5+s]===BigInt((at-5)*32) && w[at]===64n);
    const n=Number(w[at+2]);
    check(n>0 && (predicates+=n)<=12 && w[at+1]===BigInt((3+5*n)*32));
    at+=3;
    const conditions=[],actions=[];
    for(let j=0;j<n;j++,at+=5){
      const [join,asset,field,above,value]=w.slice(at,at+5);
      const spread=field===3n || field===5n;
      check(join===(j?1n:0n) && (published ? asset<4n && (field<4n || asset===2n) : assetKind(asset,field>=4n)) && field<=5n && field!==2n && above<=1n &&
        positive(value) &&
        (spread?j>0 && above===0n && value<=20000000000n:value<=10000000000000000n));
      conditions.push({asset:published?(field>=4n?11035:originalPerps[asset]):Number(asset),field:Number(field),above:above===1n,value});
    }
    const m=Number(w[at++]);
    check(m>0 && orders+m<=8);
    for(let j=0;j<m;j++,at+=width){
      const [side,limit,budget,size,cap,leverage,ratio,slip,gtc,cancel,up,gain,asset=published?(side<2n?11035n:135n):undefined,cross=published?0n:undefined]=w.slice(at,at+width);
      check(typeof asset==='bigint' && typeof cross==='bigint');
      check(assetKind(asset,side<2n) && cross<=1n && (side>=2n || !cross));
      check(side<=4n && positive(limit) && budget<uint64 && size<uint64 && cap<uint64 && leverage<=255n &&
        ratio<=100n && slip<=100n && gtc<=1n && cancel<uint64 && up<=1n && gain<=10000n);
      check(side<2n?positive(budget) && (gtc===1n?positive(cancel) && !gain:!cancel && !up) &&
        (!gain || side===0n):positive(size) && positive(cap) && leverage>0n && !gtc && !cancel && !up && !gain);
      actions.push({index:orders++,asset:Number(asset),side:Number(side),limit,gtc:!!gtc,cancel,up:!!up,paired:!!gain});
    }
    stages.push({conditions,actions});
  }
  check(at===w.length);
  return {expiry:w[1],stages};
}

export async function prepareEntry(call,entry,spot,published=false) {
  const {strategy:to,stage,action,id}=entry;
  const read=data=>call({to,data});
  const [current,raw]=await Promise.all([read(Q.id),read(Q.plan)]);
  check(current===id,'Stale strategy');
  const {expiry,stages}=decodePlan(raw,published);
  const group=stages[stage],order=group?.actions[action];
  check(order);
  let target=0n;
  if(order.paired) {
    const [exit]=words(await read(Q.takeProfit),1);
    check(exit<=1n);
    if(exit){
      const key=await read(Q.key+word(order.index));
      words(key,1);
      const o=words(await call({to:spot,data:pins.UnifiedSpot.orders+key.slice(2)}),13);
      check(o[2]===1n && o[11]===1n && positive(o[9]));
      target=o[9];
    }
  }
  return {expiry,conditions:target?[]:group.conditions,order,target};
}

function masksFor(entries) {
  const masks=new Map();
  const add=(id,mask)=>masks.set(id,(masks.get(id)??0)|mask);
  for(const {plan:{conditions,order}} of entries){
    for(const {asset,field} of conditions)add(asset,field===0?1:2);
    add(order.asset,order.side<2?2:3);
  }
  return masks;
}

// Only the fixed, previously released 998 address uses slot-based quotes.
async function originalFrame(call,binding,masks){
  const fields=originalPerps.map(id=>((masks.get(id)??0)&1) | ((masks.get(id)??0)&2?16:0));
  const data=pins.published998.quote+[binding.reader,binding.spot,...fields,Number(masks.has(11035))].map(word).join('');
  const raw=words(await call({data}),40);
  const result=[raw[36],raw[37],96n,BigInt(masks.size)];
  for(const [id,mask] of masks){
    if(id===11035)result.push(0n,raw[38],raw[39]);
    else {
      const at=originalPerps.indexOf(id)*9;
      check(at>=0 && raw[at+4]===[5n,4n,2n,2n][at/9]);
      result.push(mask&1?raw[at]:0n,mask&2?raw[at+1]:0n,mask&2?raw[at+8]:0n);
    }
  }
  return result;
}

// One factory view for each batch. No order can span snapshots.
export async function quote(call,time,binding,entries) {
  const masks=masksFor(entries),n=masks.size;
  check(n>0 && n<=64);
  const data=pins.EavefiStrategyFactory.prices+
    [64,96+32*n,n,...masks.keys(),n,...masks.values()].map(word).join('');
  const raw=binding.published?await originalFrame(call,binding,masks):words(await call({to:binding.factory,data}),4+3*n);
  const [height,observed,offset,count]=raw;
  const now=BigInt(time);
  check(offset===96n && count===BigInt(n) && positive(height) && positive(observed) && observed+5n>=now &&
    (observed<=now || (observed<=now+5n && await call.confirmObservation?.(observed))),'Stale market snapshot');
  const markets=new Map();
  let at=4;
  for(const [id,mask] of masks){
    const [mark,bid,ask]=raw.slice(at,at+3);
    check(mask&1?positive(mark):mark===0n);
    check(mask&2?validBook(bid,ask):bid===0n && ask===0n);
    markets.set(id,{mark,bid,ask});
    at+=3;
  }
  return {height:String(height),markets};
}

function match({conditions,order,target},{markets}){
  for(const [i,{asset,field,above,value}] of conditions.entries()){
    const {mark,bid,ask}=markets.get(asset);
    const price=field===0?mark:bid;
    const met=field===3 || field===5 ? (ask-bid)*20000000000n<=(ask+bid)*value :
      above?price>=value:price<=value;
    if(!met)return i?'waiting-and':'waiting-if';
  }
  const {bid,ask}=markets.get(order.asset);
  if(target)return bid>=target?null:'waiting-exit';
  if(order.gtc)return (order.up?bid>=order.cancel:bid<=order.cancel)?'cancel-condition':null;
  const buy=order.side===0 || order.side===2;
  return (buy?ask>order.limit:bid<order.limit)?'waiting-limit':null;
}

// Evaluate every active plan before selecting any execution simulations.
// Keep lifecycle work independent of entry prices and expiry.
export async function screen(call,time,binding,entries,caller) {
  const waiting=[],matched=[],maintenance=[],eligible=[];
  const skip=({id,strategy,stage,action},status)=>waiting.push({id,strategy,stage,action,status});
  for(const entry of entries){
    if(entry.state!==1){maintenance.push(entry);continue;}
    if(entry.allowed!==0n && entry.allowed!==BigInt(caller))skip(entry,'restricted');
    else if(!entry.plan)skip(entry,'plan-unavailable');
    else if(entry.plan.expiry<=BigInt(time))skip(entry,'expired');
    else eligible.push(entry);
  }
  let checked=0;
  const heights=new Set();
  async function inspect(batch,depth=0){
    if(!batch.length)return;
    const split=async()=>{
      const at=Math.floor(batch.length/2);
      await inspect(batch.slice(0,at),depth+1);
      await inspect(batch.slice(at),depth+1);
    };
    if(masksFor(batch).size>64)return split();
    let frame;
    try {frame=await quote(call,time,binding,batch);}
    catch {
      // Isolate an empty book without flooding RPC during an outage.
      if(depth<4 && masksFor(batch).size>1 && batch.length>1)return split();
      for(const e of batch)skip(e,'quote-unavailable');
      return;
    }
    heights.add(frame.height);
    checked+=batch.length;
    for(const entry of batch){
      const status=match(entry.plan,frame);
      if(status)skip(entry,status);
      else matched.push(entry);
    }
  }
  await inspect(eligible);
  return {waiting,matched,maintenance,summary:{active:waiting.length+matched.length,checked,
    matched:matched.length,coreHeight:heights.size===1?[...heights][0]:null}};
}
