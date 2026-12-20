// Only public market data. No auth, subscriptions, account access or orders.
import WebSocket from "ws";
import { proposalRequest, validateQuote } from "../src/core/optionAccounting.js";
const ws = new WebSocket("wss://api.derivws.com/trading/v1/options/ws/public", { handshakeTimeout: 7000 });
const abort = setTimeout(()=>{ console.log("[catalogue] request deadline"); ws.terminate(); }, 25000);
let seq=0;
const report = (s:string, data:object)=>console.log("[catalogue]",s,JSON.stringify(data));
function query(payload:Record<string,unknown>):Promise<any> {
  if (!payload.active_symbols && !payload.contracts_for && payload.proposal!==1) throw new Error("Unexpected request");
  const req_id=++seq;
  return new Promise((resolve,reject)=>{
    const done=()=>{ clearTimeout(timer); ws.off("message", onMessage); };
    const timer=setTimeout(()=>{ done(); reject(new Error("Data unavailable")); },4000);
    function onMessage(data:WebSocket.RawData){
      const r=JSON.parse(data.toString());
      if(r.req_id!==req_id) return;
      done();
      if(r.error) reject(new Error(r.error.code));
      else resolve(r);
    }
    ws.on("message",onMessage);
    ws.send(JSON.stringify({...payload,req_id}));
  });
}
ws.on("error", e=>report("connection",{message:e.message.slice(0,100)}));
try {
  await new Promise<void>((resolve,reject)=>{ws.once("open",resolve);ws.once("error",reject);});
  const active=(await query({active_symbols:"brief"})).active_symbols;
  report("universe",{matches:active.map((r:any)=>[r.underlying_symbol??r.symbol,r.underlying_symbol_name??r.display_name]).filter(([s]:string[])=>/^(CRASH300|BOOM300|R_75$|R_100$)/.test(s))});
  for (const underlying_symbol of ["CRASH300N","R_75","BOOM300N","R_100"]) {
    if(ws.readyState!==WebSocket.OPEN) break;
    try {
      const rows=(await query({contracts_for:underlying_symbol})).contracts_for.available;
      const options=rows.filter((r:any)=>["CALL","PUT"].includes(r.contract_type));
      report(underlying_symbol,{total:rows.length,types:[...new Set(rows.map((r:any)=>r.contract_type))],terms:options.map((r:any)=>[r.contract_type,r.min_contract_duration,r.max_contract_duration,r.barriers,r.start_type]).slice(0,14)});
      for (const type of ["CALL","PUT"] as const) {
        try {
          const {symbol,...request}=proposalRequest(options,underlying_symbol,type,3);
          const p=(await query({...request,underlying_symbol})).proposal;
          const terms={ask:p.ask_price,payout:p.payout,spotTime:p.spot_time,expiry:p.date_expiry};
          report(symbol+" "+type,terms);
          validateQuote(p,3,Math.floor(Date.now()/1000));
          report(symbol+" "+type,{validated:true});
        } catch(err) { report(underlying_symbol+" "+type,{unverified:(err as Error).message}); }
      }
    } catch(err) {report(underlying_symbol,{unverified:(err as Error).message});}
  }
} catch { report("offline",{verified:false}); }
finally {clearTimeout(abort);ws.terminate();}
