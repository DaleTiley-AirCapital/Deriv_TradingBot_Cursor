import {test} from "node:test";
import assert from "node:assert/strict";
import {backgroundPool as db,pool} from "@workspace/db";
import {runPaperCycle,permitted} from "../src/worker/paperForward.js";
import {version} from "../src/worker/paperOptimise.js";
import type {Summary} from "../src/worker/paperFit.js";

test("virtual ledger only on loopback, concurrent ticks, repeated exit and restart",async t=>{
  assert.equal(process.env.DATABASE_URL,"postgresql://postgres@127.0.0.1:55439/multiplier_fixture");
  t.after(async()=>{await Promise.all([db.end(),pool.end()]);});
  process.env.DERIV_RESEARCH_ONLY="true";process.env.DERIV_DEMO_ORDERS="false";
  const flags={paper_mode_active:"true",real_mode_active:"false",demo_mode_active:"false",
    streaming:"true",streaming_symbols:"R_75,BOOM300,CRASH300",kill_switch:"false"};
  assert.ok(permitted(flags));
  for(const k of Object.keys(flags).filter(k=>k!=="streaming_symbols")){
    assert.equal(permitted({...flags,[k]:""}),false);
  }
  assert.equal(permitted({...flags,real_mode_active:"true"}),false);
  process.env.DERIV_DEMO_ORDERS="true";assert.equal(permitted(flags),false);
  process.env.DERIV_DEMO_ORDERS="false";
  await db.query(`create table platform_state(key text primary key,value text);
    create table ticks(symbol text,epoch_ts int,quote float8,id serial);
    create table sim_ledgers(version text primary key,state jsonb,updated timestamptz default now());
    create table sim_positions(version text,symbol text,t int,result jsonb,primary key(version,symbol,t));
    create table sim_scans(version text,symbol text,t int,result jsonb,primary key(version,symbol,t));`);
  for(const [k,v] of Object.entries(flags))await db.query("insert into platform_state values($1,$2)",[k,v]);
  const now=Math.floor(Date.now()/1000);
  const state=async()=>(await db.query("select state from sim_ledgers")).rows[0].state;
  await runPaperCycle([]);
  const b=await state();assert.equal(b.account.cash,10000);
  b.checked.R_75=now+3600;b.pending=[{t:now-62,symbol:"R_75",side:1,atr:1}];
  await db.query("update sim_ledgers set state=$1 where version=$2",[b,version]);
  await db.query("insert into ticks(symbol,epoch_ts,quote) values('R_75',$1,100)",[now-2]);
  const models=[{symbol:"R_75",terms:{leverage:20,fee:.58},plan:{frame:5,stop:1,target:2,minutes:15,trail:false}}] as Summary[];
  let calls=0;
  const simulate=()=>runPaperCycle(models,async()=>{calls++;return [{symbol:"R_75" as const,side:1,leverage:20,ask:50,commission:.48,spot:100,ts:now-2,expiry:0}];});
  await Promise.all([simulate(),simulate()]);
  assert.equal(calls,1);assert.equal((await state()).account.positions.length,1);
  await db.query("insert into ticks(symbol,epoch_ts,quote) values('R_75',$1,102)",[now-1]);
  await simulate();await simulate();
  assert.equal((await state()).account.cash,10019.42);
  assert.equal((await state()).account.positions.length,0);
  assert.equal((await db.query("select * from sim_positions")).rowCount,1);
  await db.query("update platform_state set value='true' where key='kill_switch'");
  await simulate();assert.equal((await state()).active,false);
});
