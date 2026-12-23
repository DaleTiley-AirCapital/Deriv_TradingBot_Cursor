import {backgroundPool as db} from "@workspace/db";
import {catalogue,markets,paperOnly,type Market} from "./paperQuotes.js";
import {beginStudy,endStudy} from "./studyStats.js";
import {optimise,combined,cost,version} from "./paperOptimise.js";
import type {Candle,Trade} from "./paperEngine.js";
export type Summary=Awaited<ReturnType<typeof optimise>>["summary"];
export const log=(k:string,o:unknown)=>console.log("[Paper] "+k+" "+JSON.stringify(o));
export async function bars(symbol:Market,a:number,b:number):Promise<Candle[]>{
  const out:Candle[]=[];
  for(let i=a;i<b;i+=21*86400){
    const {rows}=await db.query(`select open_ts as t,open as o,high as h,low as l,close as c from candles
      where symbol=$1 and timeframe='1m' and not is_interpolated and open_ts>=$2 and open_ts<$3
      and close_ts=open_ts+60 and mod(open_ts::bigint,60)=0 and low>0
      and low<=least(open,close) and high>=greatest(open,close) order by open_ts`,[symbol,i,Math.min(i+21*86400,b)]);
    for(const row of rows)out.push(row);
  }
  return out;
}
export async function fitPortfolio(){
  if(!paperOnly())throw Error("execution flags unsafe");
  const client=await db.connect();
  try{
    await client.query("select pg_advisory_lock(78993335)");
    await db.query(`create table if not exists sim_models(version text,symbol text,result jsonb not null,
      created timestamptz default now(),primary key(version,symbol));
      create table if not exists sim_ledgers(version text primary key,state jsonb not null,updated timestamptz default now());
      create table if not exists sim_positions(version text,symbol text,t int,result jsonb not null,
        primary key(version,symbol,t));
      create table if not exists sim_scans(version text,symbol text,t int,result jsonb not null,
        primary key(version,symbol,t));`);
    await catalogue();
    const summaries:Summary[]=[],base:Trade[]=[],bad:Trade[]=[];
    const paths={},stress={};
    for(const symbol of markets){
      let row=(await db.query("select result from sim_models where version=$1 and symbol=$2",[version,symbol])).rows[0]?.result;
      if(!row){
        const quotes=(await db.query(`select distinct on(side) payload from sim_quotes where symbol=$1
          and ts>=extract(epoch from now())-600 order by side,ts desc`,[symbol])).rows.map(r=>r.payload);
        if(quotes.length!==2||quotes.some(q=>!(q.leverage>0&&Number.isFinite(q.commission)&&q.commission>=0&&q.leverage===quotes[0].leverage)))throw Error("missing current multiplier terms for "+symbol);
        const leverage=quotes[0].leverage;
        const fee=cost(leverage,Math.max(...quotes.map(q=>q.commission)));
        const data=await bars(symbol,beginStudy-7*86400,endStudy);
        log("history",{symbol,n:data.length});
        if(data.length<(endStudy-beginStudy)/60*.97)throw Error("insufficient history for "+symbol);
        row=await optimise(symbol,data,{leverage,fee});
        await db.query("insert into sim_models(version,symbol,result) values ($1,$2,$3)",[version,symbol,row]);
      }
      log("frozen",row.summary);
      summaries.push(row.summary);
      base.push(...row.held);bad.push(...row.stress);
      Object.assign(paths,row.paths);Object.assign(stress,row.stressedPaths);
    }
    const result={base:combined(base,paths),stress:combined(bad,stress)};
    await db.query("insert into sim_models(version,symbol,result) values($1,'TOTAL',$2) on conflict do nothing",[version,result]);
    log("combined",result);
    return summaries;
  }finally{
    await client.query("select pg_advisory_unlock(78993335)").catch(()=>{});
    client.release();
  }
}
