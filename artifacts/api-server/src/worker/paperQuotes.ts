// Public catalogue and indicative price proposals only. No credentials or trading transport.
import WebSocket from "ws";
import { backgroundPool as pool } from "@workspace/db";
import { PUBLIC_MARKET_URL } from "../infrastructure/publicMarket.js";

export const codes={R_75:"R_75", BOOM300:"BOOM300N", CRASH300:"CRASH300N"};
export type Market=keyof typeof codes;
export const markets=Object.keys(codes) as Market[];
export const paperOnly=()=>process.env.DERIV_RESEARCH_ONLY==="true"&&process.env.DERIV_DEMO_ORDERS==="false";
export const stake=50;
export async function sample(symbol:Market,sides=[1,-1],fixed?:number){
  if(!paperOnly()||!markets.includes(symbol))throw Error("research only");
  const ws=new WebSocket(PUBLIC_MARKET_URL,{handshakeTimeout:6000});
  ws.on("error",()=>{});
  let id=0;
  const wire=codes[symbol];
  async function get(side?:number,multiplier?:number):Promise<any>{
    const req_id=++id;
    const request=side?{proposal:1,underlying_symbol:wire,amount:stake,currency:"USD",basis:"stake",
      contract_type:side===1?"MULTUP":"MULTDOWN",multiplier,req_id}:{contracts_for:wire,req_id};
    return new Promise((resolve,reject)=>{
      const end=()=>{clearTimeout(timer);ws.off("message",read);};
      const timer=setTimeout(()=>{end();reject(Error("timeout"));},5000);
      function read(data:WebSocket.RawData){
        try{
          const r=JSON.parse(data.toString());
          if(r.req_id!==req_id)return;
          end();
          if(r.error) reject(Error(String(r.error.code).slice(0,48)));
          else resolve(r);
        }catch{end();reject(Error("invalid reply"));}
      }
      ws.on("message",read);
      ws.send(JSON.stringify(request));
    });
  }
  const out=[];
  try{
    await new Promise<void>((ok,fail)=>{ws.once("open",ok);ws.once("error",fail);});
    const products:any[]=fixed?[]:(await get()).contracts_for.available;
    for(const side of sides){
      const item=products.find(p=>p.contract_type===(side===1?"MULTUP":"MULTDOWN"));
      if(!item&&!fixed)throw Error("unsupported contract");
      const range:number[]=(item?.multiplier_range??[]).map(Number).filter((x:number)=>x>0).sort((a:number,b:number)=>a-b);
      const leverage=fixed??range[0]??10;
      if(!fixed)console.log("[Paper] catalogue",symbol,side,JSON.stringify({range,keys:Object.keys(item)}));
      const p=(await get(side,leverage)).proposal;
      const detail=p.contract_details??{};
      const q={symbol,side,leverage,ask:Number(p.ask_price),spot:Number(p.spot),ts:Number(p.spot_time),
        commission:Number(p.commission??detail.commission??NaN),stop:Number(detail.stop_out??p.stop_out??NaN)};
      if(!fixed)console.log("[Paper] proposal",JSON.stringify({...q,keys:Object.keys(p),details:Object.keys(detail)}));
      if(!(q.ask===stake&&q.spot>0&&Math.abs(Date.now()/1000-q.ts)<15))throw Error("invalid quote");
      await pool.query(`insert into sim_quotes(symbol,side,ts,payload) values($1,$2,$3,$4) on conflict do nothing`,[symbol,side,q.ts,q]);
      out.push(q);
    }
  }finally{ws.terminate();}
  return out;
}

export async function catalogue(){
  if(!paperOnly())return;
  await pool.query(`create table if not exists sim_quotes(symbol text,side int,ts int,payload jsonb not null,primary key(symbol,side,ts))`);
  for(const symbol of markets){
    try{await sample(symbol);}catch(e){console.warn("[Paper] quote unavailable",symbol,(e as Error).message.slice(0,70));}
  }
}
