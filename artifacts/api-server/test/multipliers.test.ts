import {test} from "node:test";
import assert from "node:assert/strict";
import {mark,open,value,assess,book,canEnter,features,candidates} from "../src/worker/paperEngine.js";
import {cost,replay,combined} from "../src/worker/paperOptimise.js";
const plan={frame:5,rsi:14,edge:25,threshold:1.5,confirm:false,trend:false,minutes:15,trail:false,stop:1,target:2};
const enter=(side=1)=>open("R_75",{t:60,side,atr:1},plan,{leverage:20,fee:.58},120,100);
test("debit commission once, symmetric returns, losses capped",()=>{
  assert.equal(cost(20,.48),.58);assert.equal(value(enter(),101),9.42);
  assert.equal(value(enter(-1),99),9.42);assert.equal(value(enter(),50),-50);
});
test("ambiguous stop first, adverse gap and tick stop-out",()=>{
  const p=enter();mark(p,180,97,104,103,100);assert.equal(p.pnl,-10.58);
  const s=enter(-1);mark(s,180,98,105,99,104);assert.equal(s.pnl,-40.58);
  const q=enter();mark(q,180,80,80,80);assert.equal(q.exit,"stop-out");assert.equal(q.pnl,-50);
});
test("trailing barrier applies on subsequent tick, enforce timeout",()=>{
  const p=enter();p.trail=true;mark(p,180,99.5,101,100.5,100);assert.equal(p.stop,100);assert.equal(p.exit,undefined);
  mark(p,190,100,100,100);assert.equal(p.exit,"stop");
  const s=enter(-1);mark(s,s.expires,100,100,100);assert.equal(s.exit,"timeout");
});
test("reserve maximum loss, daily and weekly rollover, permanent high-water stop",()=>{
  const b=book(),t=1798044000;assess(b,t);b.positions.push(enter());
  assert.equal(canEnter(b,"R_75"),false);b.cash=9880;assess(b,t);assert.equal(canEnter(b,"BOOM300"),false);
  b.positions=[];b.cash=9800;assess(b,t);assert.ok(b.daily);
  assess(b,t+86400);assert.ok(!b.daily);b.cash=9500;assess(b,t+86400);assert.ok(b.weekly);
  b.cash=9000;assess(b,t+8*86400);assert.ok(b.halt);assert.equal(canEnter(b,"R_75"),false);
});
test("signals use completed bars, reject gaps and do not look ahead",()=>{
  const rows=Array.from({length:150},(_,i)=>({t:i*60,o:100,h:101,l:99,c:100}));
  const a=features(rows.slice(0,140),5);assert.equal(a.length,1);
  rows[145].h=1000;assert.deepEqual(features(rows,5)[0],a[0]);
  rows.splice(55,1);assert.equal(features(rows,5).length,0);
  const x={...a[0],rs:{14:90},spike:2,move:2,body:-1,follow:-1,retrace:1};
  for(const sym of ["R_75","BOOM300"] as const)assert.equal(candidates(sym,[x],plan)[0].side,-1);
  assert.equal(candidates("CRASH300",[{...x,rs:{14:10},range:2,drop:2,pullback:.1}],plan)[0].side,-1);
});
test("no overlapping positions and no missing-bar fills",()=>{
  const rows=Array.from({length:40},(_,i)=>({t:i*60,o:100,h:100,l:100,c:100}));
  const idx=new Map(rows.map((b,i)=>[b.t,i]));
  const run=()=>replay("R_75",rows,idx,[60,120].map(t=>({t,side:1,atr:1})),plan,{leverage:20,fee:.58},0,2100);
  const r=run();assert.equal(r.trades.length,1);assert.equal(r.trades[0].t,120);
  assert.equal(combined(r.trades,{"R_75-120":Array(15).fill(-.58)}).net,-.58);
  rows.splice(5,1);assert.equal(run().trades.length,0);
});
