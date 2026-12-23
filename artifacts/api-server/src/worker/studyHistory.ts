import { backgroundPool as pool } from "@workspace/db";
import { getMarketDataClient } from "../infrastructure/deriv.js";
import { closedBars } from "../infrastructure/publicMarket.js";

const api = { R_75: "R_75", CRASH300: "CRASH300N", BOOM300: "BOOM300N", R_100: "R_100" };
const delay = (ms:number)=>new Promise(r=>setTimeout(r,ms));

// Limit this repair to the gap between the migrated history and the first
// four-feed session. Use closed M1 bars only and never replace existing data.
export async function repairStudyHistory() {
  const client=getMarketDataClient();
  const connection=await pool.connect();
  try {
    await connection.query("select pg_advisory_lock(893128172)");
    const jobs=[];
    for (const [symbol,wire] of Object.entries(api)){
      const {rows}=await connection.query(`
        select max(open_ts) filter(where open_ts<1797858600 and source<>'public_gap_v1')+60 as lo,
               min(open_ts) filter(where open_ts>=1797858600 or source='public_gap_v1') as hi
        from candles where timeframe='1m' and symbol=$1 and not is_interpolated`,[symbol]);
      const {lo,hi}=rows[0];
      if(lo && hi && lo>=1777000000 && hi<=1797858960 && hi>lo) jobs.push({lo,hi,symbol,wire,n:0});
    }
    // Older histories accepted ten calls per minute on this feed. Leave
    // headroom, and advance by the actual response length even on short pages.
    let count=5000;
    for (let page=0;page<200 && jobs.some(j=>j.hi>j.lo);page++){
      for(const job of jobs){
        const {symbol,wire,lo,hi}=job;
        if(hi<=lo) continue;
        for(let retry=0;retry<6;retry++){
          const began=Date.now();
          try{
            const response=await client.marketRequest({ticks_history:wire,style:"candles",granularity:60,count,end:String(hi-1)});
            if(response.error && (response.error as {code?:string}).code!=="RateLimit") count=2000;
            if(response.error) throw Error("market history "+String((response.error as {code?:string}).code));
            const bars=closedBars(response.candles,60,hi)
              .filter(c=>c.epoch>=lo && c.epoch>=hi-5001*60).sort((a,b)=>a.epoch-b.epoch);
            if(!bars.length || bars[bars.length-1].epoch<hi-3600) throw Error("no matching bars");
            const r=await connection.query(`insert into candles(symbol,timeframe,open_ts,close_ts,open,high,low,close,tick_count,source,is_interpolated)
              select $1,'1m',epoch,epoch+60,open,high,low,close,0,'public_gap_v1',false
              from jsonb_to_recordset($2::jsonb) as v(epoch int,open float8,high float8,low float8,close float8)
              on conflict(symbol,timeframe,open_ts) do nothing`,[symbol,JSON.stringify(bars)]);
            job.hi=bars[0].epoch;
            job.n+=r.rowCount??0;
            if(page%5===0 || job.hi<=lo) console.log("[Study] history",symbol,page,job.n,job.hi,lo);
            break;
          }catch(err){
            console.warn("[Study] history retry",symbol,retry,err instanceof Error?err.message.slice(0,80):"unavailable");
            if(retry===5)throw Error("history repair incomplete for "+symbol);
            await delay(err instanceof Error && err.message.includes("RateLimit") ? 65000 : 3000*2**retry);
          }finally{
            await delay(Math.max(0,6200-(Date.now()-began)));
          }
        }

      }
    }
    if(jobs.some(j=>j.hi>j.lo)) throw Error("history repair still incomplete");
    console.log("[Study] history finished",JSON.stringify(jobs));
  } finally {
    await connection.query("select pg_advisory_unlock(893128172)").catch(()=>{});
    connection.release();
    client.disconnect();
  }
}
