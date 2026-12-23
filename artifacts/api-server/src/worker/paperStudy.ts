import { runCalibration } from "./calibratePaper.js";
import { repairStudyHistory } from "./studyHistory.js";
import { backgroundPool as pool } from "@workspace/db";
import { getEnabledRegisteredSymbols } from "../symbol-services/shared/SymbolServiceRegistry.js";

export const symbols = ["R_75","CRASH300","BOOM300","R_100"];
export const start = 1797858909;
export function report(section: string, result: unknown) {
  console.log("[Study] " + section + " " + JSON.stringify(result));
}

export async function inventory() {
  const keys = ["paper_mode_active","demo_mode_active","real_mode_active","kill_switch","symbol_service_mode","symbol_services_enabled",
    "enabled_symbol_services","enabled_symbols","streaming_symbols","streaming",...symbols.map(s=>"symbol_service_enabled_"+s)];
  const {rows} = await pool.query("select key,value from platform_state where key=any($1)",[keys]);
  const state = Object.fromEntries(rows.map(r=>[r.key,r.value]));
  const registry = getEnabledRegisteredSymbols(state);
  const runtime = (await pool.query("select key from platform_state where key like 'promoted_service_runtime_%' or key like 'staged_synthesis_candidate_%'")).rows.map(r=>r.key);
  report("registry",{state,registry,runtime});
  const actual = (await pool.query(`select symbol,status,count(*)::int as n, count(*) filter(where pnl>0)::int as wins,
      sum(pnl) as realized, sum(case when status='open' then (case when side='buy' then 1 else -1 end)*
      (current_price-entry_price)/nullif(entry_price,0)*size end) as floating
      from trades where mode='paper' and entry_ts>=to_timestamp($1) group by symbol,status`,[start])).rows;
  report("paper",actual);
  for(const symbol of symbols){
    const stats=await pool.query(`with bars as (
      select open_ts,open_ts-lag(open_ts) over(order by open_ts) as gap, is_interpolated as synth from candles
      where timeframe='1m' and symbol=$1)
      select count(*)::int as n, count(*) filter(where synth)::int as synthetic,
      min(open_ts) as first,max(open_ts) as last,max(gap) as maxgap,
      count(*) filter(where gap>60)::int as gaps,
      max(open_ts) filter(where open_ts < $2-86400) as old_end,
      count(*) filter(where open_ts >= $2-86400*30 and open_ts < $2)::int as recent_before_start,
      count(*) filter(where open_ts >= $2)::int as recent
      from bars`,[symbol,start]);
    report("coverage",{symbol,...stats.rows[0]});
  }
  return {registry,actual};
}

// The frozen tape is derived from paired V3Scan direction and rejection logs.
// Each 7-character event encodes base36 seconds since start (rounded up),
// side, engine (B breakout, R reversal, T continuation, X Crash) and reason.
export async function replay() {
  const tape = process.env.DERIV_REPLAY_20261223;
  if (!tape) return;
  if (!/^(?:[0-9a-z]{4}[bs][BRTX][CMDS]){1673}$/.test(tape)) throw Error("Invalid replay input");
  const entries = tape.match(/.{7}/g)!.map(code=>({
    t:start+parseInt(code.slice(0,4),36),symbol:code[5]==="X"?"CRASH300":"R_75",direction:code[4]==="b"?1:-1,engine:code[5],reason:code[6]
  }));
  if (entries.some((e,i)=>i>0 && entries[i-1].t>=e.t)) throw Error("Tape is not ordered");
  const cut = Math.floor(Date.now()/1000)-5;
  for(const symbol of ["R_75","CRASH300"]){
    const events=entries.filter(e=>e.symbol===symbol);
    const ticks=(await pool.query(`select epoch_ts as t, min(quote) as px from ticks
      where symbol=$1 and epoch_ts between $2 and $3 and quote>0
      group by epoch_ts having min(quote)=max(quote) order by epoch_ts`,[symbol,start,Math.min(cut,events[events.length-1].t+432020)])).rows;
    function fill(t:number) {
      let lo=0,hi=ticks.length;
      while(lo<hi){const mid=(lo+hi)>>>1;if(ticks[mid].t<t)lo=mid+1;else hi=mid;}
      return lo<ticks.length && ticks[lo].t<=t+5?ticks[lo]:undefined;
    }
    for(const minutes of [15,60,240,1440,7200]){
      let pending=0,missing=0;
      const obs:{r:number;reason:string;engine:string;t:number;out:number}[]=[];
      for(const event of events){
        const entry=fill(event.t+1);
        if (!entry) {missing++;continue;}
        if(entry.t+minutes*60>cut){pending++;continue;}
        const exit=fill(entry.t+minutes*60);
        if(!exit){missing++;continue;}
        obs.push({r:event.direction*(exit.px-entry.px)/entry.px*10000,reason:event.reason,engine:event.engine,t:entry.t,out:exit.t});
      }
      const summary=(list:typeof obs)=>({
        n:list.length,wins:list.filter(x=>x.r>0).length,flat:list.filter(x=>x.r===0).length,
        wins2:list.filter(x=>x.r>2).length,wins4:list.filter(x=>x.r>4).length,
        grossBp:list.length?+(list.reduce((s,x)=>s+x.r,0)/list.length).toFixed(3):null
      });
      let next=0;
      const independent=obs.filter(o=>{if(o.t<=next)return false;next=o.out;return true;});
      report("replay",{symbol,minutes,cut,pending,missing,...summary(obs),nonOverlap:summary(independent)});
      if(minutes===60)for(const reason of ["M","C","D","S"]){
        const batch=obs.filter(x=>x.reason===reason);
        if(batch.length) report("reason",{symbol,reason,...summary(batch)});
      }
    }
  }
}
export async function research() {
  if (process.env.DERIV_RESEARCH_ONLY!=="true" || process.env.DERIV_DEMO_ORDERS!=="false" || !process.env.DERIV_REPLAY_20261223) return;
  await inventory();
  await replay();
  await repairStudyHistory();
  await inventory();
  await runCalibration();
  await inventory();
  report("complete",true);
}
