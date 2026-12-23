import { backgroundPool as pool } from "@workspace/db";
import { computeFeaturesFromSlice, type CandleRow } from "../core/backtest/featureSlice.js";
import { getEnginesForSymbol } from "../core/engineRegistry.js";
import { classifyRegime } from "../core/regimeEngine.js";
import { runSymbolCoordinator } from "../core/symbolCoordinator.js";
import { beginStudy,endStudy,fourHours,split,validate,impulse,type Point,type Fit } from "./studyStats.js";

const version="m1-30d-v1";
const universe=["CRASH300","BOOM300","R_75","R_100"];
const day=86400, windowSize=30*1440;
const log=(label:string,value:unknown)=>console.log("[Study] "+label+" "+JSON.stringify(value));

async function bars(symbol:string,a:number,b:number):Promise<CandleRow[]>{
  return (await pool.query(`select open_ts as "openTs",close_ts as "closeTs",open,high,low,close
    from candles where symbol=$1 and timeframe='1m' and not is_interpolated
    and open_ts >= $2 and open_ts < $3 and close_ts=open_ts+60 and mod(open_ts::bigint,60)=0
    and low>0 and low<=least(open,close) and high>=greatest(open,close) order by open_ts`,[symbol,a,b])).rows;
}

// Research uses the native engines before any promoted runtime gate. In particular
// the CRASH300 native pair is a benchmark, not the promoted service adapter.
function signals(symbol:string,t:number,history:CandleRow[]) {
  const last=history.at(-1);
  if(!last || last.closeTs!==t || history.length<windowSize*.995 || history[0].openTs<t-30*day || history.at(-1441)?.closeTs!==t-day)return null;
  const f=computeFeaturesFromSlice(symbol,history);
  if(!f)return null;
  const regime=classifyRegime(f);
  const outputs=getEnginesForSymbol(symbol).flatMap(run=>{
    const result=run({features:f,operationalRegime:regime.regime,regimeConfidence:regime.confidence,runtimeCalibration:null});
    return result?[result]:[];
  });
  const win=runSymbolCoordinator(symbol,outputs)?.winner;
  const native=win && Number.isFinite(win.confidence)?{score:win.confidence,direction:win.direction==="buy"?1:-1}:null;
  const swing=impulse(Array.from({length:25},(_,i)=>history[history.length-1-(24-i)*60].close));
  const move=Number((win?.metadata?.componentScores as Record<string,number>|undefined)?.expectedMoveSufficiency);
  return {native,swing,engine:win?.engineName,move:Number.isFinite(move)?move:null};
}

async function historical(symbol:string) {
  const points:Point[]=[];
  let rolling:CandleRow[]=[];
  let skipped=0,breakouts=0,movePassed=0,confPassed=0,both=0;
  let next=beginStudy-30*day;
  for(let from=beginStudy;from<endStudy;from+=14*day){
    const end=Math.min(endStudy,from+14*day);
    const until=end;
    rolling=rolling.concat(await bars(symbol,next,until));
    next=until;
    let i=0, left=0;
    for(let t=from;t<end;t+=fourHours){
      while(i<rolling.length&&rolling[i].openTs<t)i++;
      while(left<i && rolling[left].openTs<t-30*day)left++;
      if(i-left<windowSize*.995 || rolling[i]?.openTs!==t || rolling[i+62]?.openTs!==t+62*60){skipped++;continue;}
      const s=signals(symbol,t,rolling.slice(left,i));
      if(!s){skipped++;continue;}
      if(s.engine==="r75_breakout_engine"){
        breakouts++;
        const m=(s.move??0)>=55,c=(s.native?.score??0)>=.65;
        if(m)movePassed++;if(c)confPassed++;if(m&&c)both++;
      }
      const ret=(lag:number)=>10000*(rolling[i+lag+60].open/rolling[i+lag].open-1);
      points.push({t,native:s.native,swing:s.swing,gross:ret(1),stress:ret(2)});
      if(points.length%5===0)await new Promise<void>(resolve=>setImmediate(resolve));
    }
    rolling=rolling.filter(c=>c.openTs>=end-30*day);
  }
  const heldN=points.filter(p=>p.t>=split(.8)).length;
  const coverage={n:points.length,skipped,heldN,split:split(.8),breakouts,movePassed,confPassed,both};
  log("windows",{symbol,...coverage});
  if(points.length<(endStudy-beginStudy)/fourHours*.75 || heldN<(endStudy-split(.8))/fourHours*.75)
    throw Error("insufficient complete windows for "+symbol);
  const result={coverage,native:validate(points,"native"),swing:validate(points,"swing")};
  for(const key of ["native","swing"] as const) log("validation",{symbol,key,...result[key]});
  await pool.query("insert into paper_studies(version,symbol,result) values ($1,$2,$3) on conflict do nothing",[version,symbol,JSON.stringify(result)]);
}

async function forward(){
  const settings=(await pool.query("select key,value from platform_state where key=any($1)",[["kill_switch","paper_mode_active","streaming","streaming_symbols","demo_mode_active","real_mode_active"]])).rows;
  const state=Object.fromEntries(settings.map(r=>[r.key,r.value]));
  const now=Math.floor(Date.now()/1000);
  // Resolve past forecasts even after a pause. Require an actual recorded tick
  // in the execution window, never fill an outage with an earlier quote.
  await pool.query(`with marks as (
    select o.symbol,o.t,o.family,
     (select quote from ticks where symbol=o.symbol and epoch_ts between o.t+60 and o.t+65 order by epoch_ts,id limit 1) as a,
     (select quote from ticks where symbol=o.symbol and epoch_ts between o.t+3660 and o.t+3665 order by epoch_ts,id limit 1) as b
     from paper_observations o where version=$1 and status='pending' and t+3700<$2)
    update paper_observations o set status=case when a>0 and b>0 then 'resolved' else 'missing' end,
      return_bp=case when a>0 and b>0 then 10000*o.direction*(b/a-1)-2 end
      from marks m where o.version=$1 and (o.symbol,o.t,o.family)=(m.symbol,m.t,m.family)`,[version,now]);
  if(state.kill_switch!=="false"||state.paper_mode_active!=="true"||state.streaming!=="true"||
      state.demo_mode_active==="true"||state.real_mode_active==="true")return;
  const t=Math.floor(now/fourHours)*fourHours;
  if(now-t<5||now-t>50)return;
  const models=(await pool.query("select symbol,result from paper_studies where version=$1",[version])).rows;
  for(const {symbol,result} of models){
    if(!state.streaming_symbols?.split(",").includes(symbol))continue;
    const s=signals(symbol,t,await bars(symbol,t-30*day,t));
    if(!s){log("skipped",{symbol,t,reason:"incomplete candle window"});continue;}
    for(const key of ["native","swing"] as const){
      const fit:Fit|null=result[key].model;
      const x=s[key];
      const direction=fit && x && x.score>=fit.cut?x.direction*fit.sign:0;
      await pool.query(`insert into paper_observations(version,symbol,t,family,direction,status)
        select $1,$2,$3,$4,$5,$6 where extract(epoch from clock_timestamp())<$3::int+60
        on conflict do nothing`,[version,symbol,t,key,direction,direction?"pending":"no_signal"]);
    }
  }
}

export async function runCalibration(){
  await pool.query(`create table if not exists paper_studies(
    version text not null,symbol text not null,result jsonb not null,created_at timestamptz default now(),
    primary key(version,symbol));
    create table if not exists paper_observations(
    version text not null,symbol text not null,t int not null,family text not null,direction int not null,
    status text not null,return_bp double precision,created_at timestamptz default now(),
    primary key(version,symbol,t,family));`);
  let busy=false;
  const check=async()=>{
    if(busy)return;
    busy=true;
    try{await forward();}catch(err){log("monitor-error",err instanceof Error?err.message.slice(0,120):"unknown");}
    finally{busy=false;}
  };
  setInterval(()=>void check(),15000);
  const summary=[];
  for(const symbol of universe){
    const prior=(await pool.query("select result from paper_studies where version=$1 and symbol=$2",[version,symbol])).rows[0];
    if(prior)log("frozen",{symbol,coverage:prior.result.coverage});
    if(!prior){
      try{await historical(symbol);}catch(err){log("failure",{symbol,error:err instanceof Error?err.message.slice(0,170):"unknown"});continue;}
    }
    summary.push(symbol);
    const last=Math.floor(Date.now()/60000)*60-60;
    const recent=await bars(symbol,last-30*day,last);
    log("preflight",{symbol,last,n:recent.length,continuousDay:recent.at(-1441)?.closeTs===last-day,
      ready:!!signals(symbol,last,recent)});
  }
  await check();
  log("monitoring",{symbols:summary,version,intervalHours:4,orders:false});
}
