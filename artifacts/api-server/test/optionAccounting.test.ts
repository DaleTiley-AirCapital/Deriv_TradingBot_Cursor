import test from "node:test";
import assert from "node:assert/strict";
import { allowed, account, cents, id, brokerMark, proposalRequest, settlement, validateQuote } from "../src/core/optionAccounting.js";

const ticket = { contract: "27", cost: 10000, buyId: "1001", symbol: "R_75", type: "CALL" };
const p = { contract_id: 27, contract_type:"CALL", underlying:"R_75", buy_price:"100.00", currency:"USD",
  sell_price:"80", transaction_ids:{ buy:1001, sell:1002 }, is_sold:1, status:"sold", profit:"-20.00", entry_spot:100, exit_spot:101 };
const buy = { action_type:"buy", transaction_id:1001, contract_id:27, amount:"-100", transaction_time:1800000000 };
const sale = { action_type:"sell", transaction_id:1002, contract_id:27, amount:80, transaction_time:1800000060 };
const statement = [buy, sale];
test("rising spot and 100 to 80 resale book a $20 loss", () => {
  assert.equal(settlement(ticket, p, statement).pnl, -2000);
});
test("refused or missing sale is never a final settlement", () => {
  assert.throws(() => settlement(ticket,{...p,is_sold:0,status:"open"},statement));
  assert.throws(() => settlement(ticket,p,[buy]));
  assert.throws(() => settlement(ticket,p,[sale]));
});
test("reconnect and duplicate statement callbacks do not multiply cash", () => {
  assert.equal(settlement(ticket,p,[sale,buy,sale,buy]).pnl,-2000);
  assert.throws(() => settlement(ticket,p,[...statement,{...sale,amount:81}]));
});
test("late settlement is accepted only once the matching statement arrives",()=>{
  assert.throws(()=>settlement(ticket,p,[buy]));
  assert.equal(settlement(ticket,p,[buy,sale]).sold,8000);
  assert.throws(()=>settlement(ticket,p,[buy,{...sale,amount:101}]));
});
test("expiry can pay zero, or pay a confirmed winning amount",()=>{
  for(const amount of [0,184.25]) {
    assert.equal(settlement(ticket,{...p,status:amount?"won":"lost",profit:amount-100,sell_price:amount},[buy,{...sale,amount}]).pnl,cents(amount)-10000);
  }
});
test("separately itemised fees count once and unknown movements block",()=>{
  const fee={...sale,action_type:"fee",transaction_id:1003,amount:"-0.35"};
  assert.equal(settlement(ticket,{...p,commission:"5.00"},[...statement,fee,fee]).pnl,-2035);
  assert.throws(()=>settlement(ticket,p,[...statement,{...fee,action_type:"adjustment"}]));
});
test("cross-account and unrelated contract data cannot settle an option",()=>{
  for(const patch of [{currency:"EUR"},{contract_id:28},{contract_type:"MULTUP"},{buy_price:99},{profit:1}])
    assert.throws(()=>settlement(ticket,{...p,...patch},statement));
  assert.throws(()=>account({ loginid:"test", is_virtual:0,currency:"USD" },"demo"));
  assert.throws(()=>account(null,"real"));
});
test("resale value uses the executable bid, never the maximum payout",()=>{
  const position={...p,is_sold:0,status:"open",is_valid_to_sell:1,payout:190,bid_price:80};
  assert.deepEqual(brokerMark(position),{bid:8000,cost:10000,pnl:-2000});
  assert.throws(()=>brokerMark({...position,is_valid_to_sell:0}));
  assert.throws(()=>brokerMark({...position,bid_price:null}));
});
test("money and identifiers fail closed",()=>{
  assert.equal(cents("12.3400"),1234);
  for (const invalid of [undefined,null,"",true,Infinity,NaN,"1.001"," 2",{}]) assert.throws(()=>cents(invalid));
  for(const invalid of [0,"1e2","1abc",9007199254740992]) assert.throws(()=>id(invalid));
});
test("orders default off, including real and research modes",()=>{
  const optIn={DERIV_DEMO_ORDERS:"true",DERIV_RESEARCH_ONLY:"false"};
  assert.equal(allowed("demo",{}),false);
  assert.equal(allowed("demo",optIn),true);
  assert.equal(allowed("real",optIn),false);
  assert.equal(allowed("demo",{...optIn,DERIV_RESEARCH_ONLY:"true"}),false);
});
test("catalogue required and no unsupported option limit orders",()=>{
  const catalog=[{contract_type:"CALL",min_contract_duration:"1m",max_contract_duration:"7d"}];
  assert.throws(()=>proposalRequest(catalog,"R_75","PUT",100));
  assert.throws(()=>proposalRequest([],"R_75","CALL",100));
  assert.equal("limit_order" in proposalRequest(catalog,"R_75","CALL",100),false);
});
test("reject expired quotes, premium changes and invalid terms",()=>{
  const now=1800000000;
  const q={id:"q",ask_price:"100.00",spot:170,spot_time:now,payout:190,date_expiry:(Math.floor(now/86400)+6)*86400-1};
  assert.equal(validateQuote(q,100,now).ask,10000);
  assert.throws(()=>validateQuote(q,100,now+20));
  assert.throws(()=>validateQuote(q,90,now));
  assert.throws(()=>validateQuote({...q,date_expiry:now+300},100,now));
});

test("five-day public quote uses UTC calendar expiry, including across midnight",()=>{
  const spot_time=1797763670;
  const q={id:"fixture",ask_price:3,payout:5.98,spot:100,spot_time,date_expiry:1798243199};
  assert.equal(validateQuote(q,3,spot_time+1).expiry,1798243199);
  assert.throws(()=>validateQuote({...q,date_expiry:q.date_expiry-86400},3,spot_time));
  assert.throws(()=>validateQuote({...q,date_expiry:q.date_expiry+86400},3,spot_time));
  assert.equal(validateQuote({...q,spot_time:1797811199},3,1797811200).expiry,q.date_expiry);
});

test("unsupported products and similarly named indices stay outside option accounting",()=>{
  const available=[{contract_type:"CALL",min_contract_duration:"1d",max_contract_duration:"365d"}];
  for (const name of ["CRASH300","CRASH300N","BOOM300","BOOM300N","1HZ75V","1HZ100V"])
    assert.throws(()=>proposalRequest(available,name,"CALL",3));
  assert.equal(proposalRequest(available,"R_100","CALL",3).symbol,"R_100");
  assert.throws(()=>proposalRequest([{...available[0],underlying_symbol:"R_100"}],"R_75","CALL",3));
});
