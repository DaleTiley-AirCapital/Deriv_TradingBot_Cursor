import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { pool, backgroundPool } from "@workspace/db";
import { DerivClient } from "../src/infrastructure/deriv.js";
import { preflightOptions, enterOption, reconcileMode, reconcileOutstanding, requestOptionExit } from "../src/core/optionLedger.js";

test("PostgreSQL replay with a synthetic broker and no network orders", async t => {
  assert.equal(process.env.DATABASE_URL,"postgresql://postgres@127.0.0.1:55439/postgres");
  t.after(async()=>{ await Promise.all([pool.end(),backgroundPool.end()]); });
  const sql = (query:string) => pool.query(query);
  const row = async(query:string) => (await sql(query)).rows[0];
  assert.equal((await row("SELECT to_regclass('public.trades') AS existing")).existing,null);
  const source = readFileSync(new URL("../src/index.ts",import.meta.url),"utf8");
  for (const table of ["trades","platform_state","option_ledger"]) {
    const start = source.indexOf("CREATE TABLE IF NOT EXISTS "+table+" (");
    assert.ok(start >= 0);
    await sql(source.slice(start,source.indexOf(");",start)+2));
  }
  for (const match of source.matchAll(/CREATE UNIQUE INDEX IF NOT EXISTS option_[^;]+;|"ALTER TABLE trades ADD COLUMN IF NOT EXISTS [^"]+"/g))
    await sql(match[0].replaceAll('"',''));
  await sql("INSERT INTO platform_state(key,value) VALUES ('kill_switch','true'),('demo_mode_active','true'),('deriv_api_token_demo','offline-fixture'),('demo_capital','20000')");
  const capital = async()=>Number((await row("SELECT value FROM platform_state WHERE key='demo_capital'")).value);
  const record = async()=>row("SELECT t.status AS trade,l.status AS ledger,t.pnl FROM trades t JOIN option_ledger l ON t.id=l.trade_id");
  let buys=0, sells=0, connections=0;
  let live:any, sold=false, delayed=true, extra=false, saleMode="refused";
  const now=Math.floor(Date.now()/1000)-3;
  const purchase={contract_id:27,transaction_id:1001,transaction_time:now,action_type:"buy",amount:-100};
  const sale={contract_id:27,transaction_id:1002,transaction_time:now+1,action_type:"sell",amount:80};
  const fee={contract_id:27,transaction_id:1003,transaction_time:now+1,action_type:"fee",amount:-0.35};
  const proto=DerivClient.prototype as any;
  t.mock.method(proto,"connect",async function(this:any){
    live=this; connections++;
    this._authorized=true;
    this.authData={loginid:"fixture",is_virtual:1,currency:"USD"};
  });
  t.mock.method(proto,"send",async (r:any)=>{
    if (r.portfolio) return {portfolio:{contracts:extra?[{contract_id:73}]:buys===1&&!sold?[{contract_id:27}]:[]}};
    if (r.balance) return {balance:{balance:20000,currency:"USD"}};
    if (r.contracts_for) return {contracts_for:{available:[{contract_type:"CALL",min_contract_duration:"1m",max_contract_duration:"7d"},{contract_type:"PUT",min_contract_duration:"1m",max_contract_duration:"7d"}]}};
    if (r.proposal) return {proposal:{id:"q",ask_price:r.amount,payout:r.amount*2,spot:100,spot_time:now,date_expiry:(Math.floor(now/86400)+6)*86400-1}};
    if (r.buy) {
      buys++;
      if (buys>1) throw new Error("missing acknowledgement");
      return {buy:{contract_id:27,transaction_id:1001,buy_price:100,purchase_time:now,balance_after:19900}};
    }
    if (r.proposal_open_contract) return {proposal_open_contract:{
      contract_id:27,underlying:"R_75",contract_type:"CALL",currency:"USD",buy_price:100,entry_spot:100,
      current_spot:101,exit_spot:101,is_sold:sold?1:0,status:sold?"sold":"open",bid_price:80,
      is_valid_to_sell:sold?0:1,sell_price:80,transaction_ids:{buy:1001,sell:1002},profit:-20
    }};
    if (r.sell) {
      sells++;
      if (saleMode==="refused") return {error:{message:"refused"}};
      throw new Error("lost sale response");
    }
    if (r.statement) return {statement:{transactions:delayed?[purchase]:[purchase,sale,sale,fee,fee]}};
    throw new Error("Unexpected broker call");
  });
  process.env.DERIV_RESEARCH_ONLY="true";
  process.env.DERIV_DEMO_ORDERS="true";
  const entry={symbol:"R_75",mode:"demo",side:"buy",size:100,serviceCandidateId:"candidate",
    entryPrice:100,sl:95,tp:110,strategyName:"synthetic"};
  await t.test("research, real money, risk, stop switch and unmatched exposure block entry",async()=>{
    await assert.rejects(enterOption("demo",entry));
    process.env.DERIV_RESEARCH_ONLY="false";
    await assert.rejects(enterOption("real",{...entry,mode:"real"}));
    await assert.rejects(enterOption("demo",{...entry,size:101}));
    assert.equal(await enterOption("demo",entry),null);
    await sql("UPDATE platform_state SET value='false' WHERE key='kill_switch'");
    extra=true;
    await assert.rejects(enterOption("demo",entry));
    extra=false;
    assert.equal(buys,0);
  });
  await t.test("option preflight validates both quotes without buying",async()=>{
    await assert.rejects(preflightOptions("CRASH300"));
    await preflightOptions("R_75");
    assert.equal(buys,0);
  });
  const trade=await enterOption("demo",entry);
  assert.ok(trade);
  await t.test("duplicate entry and refused sale leave one open trade",async()=>{
    assert.equal(await enterOption("demo",entry),null);
    assert.equal(buys,1);
    assert.equal(await requestOptionExit(trade,"demo","stop"),"open");
    assert.deepEqual(await record(),{trade:"open",ledger:"open",pnl:-20});
    assert.equal(await capital(),20000);
  });
  await t.test("lost response survives reconnect and cannot send a duplicate sale",async()=>{
    saleMode="timeout";
    await assert.rejects(requestOptionExit(trade,"demo","stop"),/lost sale/);
    live._authorized=false;
    await reconcileOutstanding();
    assert.equal(connections,2);
    assert.equal(await requestOptionExit(trade,"demo","stop"),"sell_pending");
    assert.equal(sells,2);
    sold=true;
    await assert.rejects(reconcileMode("demo"));
    assert.equal((await record()).ledger,"sell_pending");
    assert.equal(await capital(),20000);
  });
  await t.test("missing capital rolls the trade and settlement back together",async()=>{
    delayed=false;
    await sql("UPDATE platform_state SET key='held' WHERE key='demo_capital'");
    await assert.rejects(reconcileMode("demo"));
    assert.equal((await record()).trade,"open");
    assert.equal((await record()).ledger,"sell_pending");
    await sql("UPDATE platform_state SET key='demo_capital' WHERE key='held'");
  });
  await t.test("two process restarts and concurrent callbacks book one net loss while stopped",async()=>{
    await sql("UPDATE platform_state SET value='true' WHERE key='kill_switch'");
    const child = () => promisify(execFile)(process.execPath,
      ["--import","tsx","test/recoverPending.ts",JSON.stringify([purchase,sale,sale,fee,fee])],{timeout:20000});
    // Two fresh processes start with no memory of the sell request and the same pending row.
    await Promise.all([child(),child()]);
    await Promise.all([reconcileMode("demo"),reconcileMode("demo")]);
    await reconcileOutstanding();
    assert.deepEqual(await record(),{trade:"closed",ledger:"settled",pnl:-20.35});
    assert.equal(await capital(),19979.65);
    assert.equal(sells,2);
  });
  await t.test("ambiguous buy and late external fill stay quarantined",async()=>{
    await sql("UPDATE platform_state SET value='false' WHERE key='kill_switch'");
    const next={...entry,serviceCandidateId:"second"};
    await assert.rejects(enterOption("demo",next),/missing acknowledgement/);
    extra=true;
    await reconcileOutstanding();
    await assert.rejects(enterOption("demo",next));
    assert.equal((await row("SELECT status FROM option_ledger WHERE candidate='second'")).status,"buy_pending");
    assert.equal(buys,2);
    assert.equal(await capital(),19979.65);
  });
});
