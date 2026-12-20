// Called only by the isolated PostgreSQL test. Recreate all application state in a fresh process.
import assert from "node:assert/strict";
import { pool, backgroundPool } from "@workspace/db";
import { DerivClient } from "../src/infrastructure/deriv.js";
import { reconcileOutstanding } from "../src/core/optionLedger.js";
assert.equal(process.env.DATABASE_URL,"postgresql://postgres@127.0.0.1:55439/postgres");
process.env.DERIV_RESEARCH_ONLY="true";
const proto=DerivClient.prototype as any;
let orders=0;
proto.connect=async function(){
  this._authorized=true;
  this.authData={loginid:"fixture",is_virtual:1,currency:"USD"};
};
proto.send=async(r:any)=>{
  if (r.portfolio) return {portfolio:{contracts:[]}};
  if (r.proposal_open_contract) return {proposal_open_contract:{
    contract_id:27,underlying:"R_75",contract_type:"CALL",currency:"USD",buy_price:100,entry_spot:100,
    exit_spot:101,is_sold:1,status:"sold",sell_price:80,transaction_ids:{buy:1001,sell:1002},profit:-20
  }};
  if (r.statement) return {statement:{transactions:JSON.parse(process.argv[2])}};
  orders++;
  throw new Error("Only reads permitted");
};
try {
  await reconcileOutstanding();
  const result=await pool.query("SELECT status FROM option_ledger WHERE contract_id='27'");
  assert.equal(result.rows[0].status,"settled");
  assert.equal(orders,0);
} finally { await Promise.all([pool.end(),backgroundPool.end()]); }
