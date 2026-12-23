import {backgroundPool as pool} from "@workspace/db";
import {assess,book,canEnter,candidates,features,mark,money,open,value,type Book,type Signal,type Trade} from "./paperEngine.js";
import {bars,fitPortfolio,log,type Summary} from "./paperFit.js";
import {markets,paperOnly,sample,type Market} from "./paperQuotes.js";
import {cost,version} from "./paperOptimise.js";

type Pending=Signal&{symbol:Market};
type Account={started:number,account:Book,checked:Record<string,number>,pending:Pending[],
  latest:Record<string,string>,active:boolean,ticks:Record<string,number>,scans:number,gaps:number};
export function permitted(s:Record<string,string>){
  return paperOnly()&&s.kill_switch==="false"&&s.paper_mode_active==="true"&&s.demo_mode_active==="false"&&
    s.real_mode_active==="false"&&s.streaming==="true";
}
const epoch=()=>Math.floor(Date.now()/1000);
const tick=async(models:Summary[],quote=sample)=>{
  const c=await pool.connect();
  try{
    await c.query("begin");
    const lock=await c.query("select pg_try_advisory_xact_lock(77481366) as ok");
    if(!lock.rows[0].ok){await c.query("rollback");return;}
    const now=epoch();
    const read=async()=>Object.fromEntries((await c.query("select key,value from platform_state where key=any($1)",
      [["kill_switch","paper_mode_active","demo_mode_active","real_mode_active","streaming","streaming_symbols"]])).rows.map(r=>[r.key,r.value]));
    const flags=await read();
    const previous=(await c.query("select state from sim_ledgers where version=$1 for update",[version])).rows[0]?.state;
    const state:Account=previous??{started:now,account:book(),checked:{},pending:[],latest:{},active:false,ticks:{},scans:0,gaps:0};
    const b=state.account;
    const was=state.active;
    state.active=permitted(flags);
    const enabled=String(flags.streaming_symbols??"").split(",");
    const events:Record<string,unknown>[]=[];
    const scan=async(symbol:Market,t:number,status:string,signal?:Signal)=>{
      state.latest[symbol]=status;
      const result={status,signal};
      await c.query(`insert into sim_scans(version,symbol,t,result) values ($1,$2,$3,$4)
        on conflict(version,symbol,t) do update set result=excluded.result`,[version,symbol,t,result]);
      events.push({symbol,t,status});
    };
    for(const symbol of markets){
      state.ticks[symbol]=(await c.query("select epoch_ts as t from ticks where symbol=$1 and epoch_ts<=$2 and quote>0 order by epoch_ts desc limit 1",[symbol,now])).rows[0]?.t??0;
    }
    // Replay stored ticks after a restart, in timestamp order across the portfolio.
    const marks:{p:Trade,t:number,px:number}[]=[];
    for(const p of b.positions){
      const r=await c.query(`select epoch_ts as t,quote as px from ticks where symbol=$1 and epoch_ts>$2
        and epoch_ts<=$3 and quote>0 order by epoch_ts,id limit 90000`,[p.symbol,p.last,now]);
      for(const x of r.rows)marks.push({p,t:x.t,px:x.px});
    }
    for(const {p,t,px} of marks.sort((a,b)=>a.t-b.t)){
      if(p.exit||p.last>=t)continue;
      assess(b,t);
      const gap=t-p.last>15;
      mark(p,t,px,px,px);
      if(gap){state.gaps++;p.exit="data gap";p.mark=px;p.pnl=value(p,px);}
      if(flags.kill_switch==="true"||!paperOnly())p.exit="halt";
      if(p.exit){
        b.cash=money(b.cash+p.pnl);b.positions.splice(b.positions.indexOf(p),1);
        await c.query("insert into sim_positions(version,symbol,t,result) values($1,$2,$3,$4)",[version,p.symbol,p.t,p]);
        events.push({symbol:p.symbol,closed:p.exit,pnl:p.pnl});
      }
      assess(b,t);
    }
    assess(b,now);
    const current=(symbol:Market)=>state.active&&enabled.includes(symbol)&&now-state.ticks[symbol]<=12;
    for(const {symbol,plan} of models){
      const frame=plan.frame*60;
      const t=Math.floor(now/frame)*frame;
      const age=now-t;
      if(!current(symbol))continue;
      // At boot check readiness without manufacturing an entry in the past.
      if(!state.checked[symbol]||state.checked[symbol]<t){
        if(age<5)continue;
        const rows=await bars(symbol,t-frame*30,t);
        const ff=features(rows,plan.frame);
        const ready=ff.at(-1)?.t===t;
        if(!ready&&age<48)continue;
        const signal=ready?candidates(symbol,ff.slice(-1),plan)[0]:undefined;
        const status=!ready?"incomplete bars":age>=50||t<state.started?"warm-up":
          !signal?"no setup":!canEnter(b,symbol)?"risk limit":"pending";
        if(signal&&status==="pending")state.pending.push({...signal,symbol});
        state.checked[symbol]=t;state.scans++;
        await scan(symbol,t,status,signal);
      }
    }
    for(const s of state.pending.slice()){
      const {symbol,t}=s;
      if(now<t+60&&current(symbol))continue;
      state.pending.splice(state.pending.indexOf(s),1);
      const {plan,terms}=models.find(m=>m.symbol===symbol)!;
      if(!current(symbol)||epoch()>t+75||!canEnter(b,symbol)){
        await scan(symbol,t,"paused, expired or risk limited",s);continue;
      }
      let q;
      try{
        [q]=await quote(symbol,[s.side],terms.leverage);
        if(q&&q.ts<t+60&&epoch()<t+68){state.pending.push(s);continue;}
      }
      catch{await scan(symbol,t,"quote unavailable",s);continue;}
      const fresh=await read();
      if(!permitted(fresh)||!String(fresh.streaming_symbols).split(",").includes(symbol)||
        !q||q.leverage!==terms.leverage||q.ask!==50||q.ts<t+60||q.ts>t+75||epoch()>t+76||epoch()-q.ts>6||q.ts>epoch()+1||
        (q.expiry>0&&q.expiry<q.ts+plan.minutes*60)){
        await scan(symbol,t,"stale or invalid proposal",s);continue;
      }
      const p=open(symbol,s,plan,{leverage:q.leverage,fee:cost(q.leverage,q.commission)},q.ts,q.spot);
      b.positions.push(p);assess(b,q.ts);
      await scan(symbol,t,"opened",s);
    }
    const equity=assess(b,epoch());
    await c.query(`insert into sim_ledgers(version,state) values($1,$2)
      on conflict(version) do update set state=excluded.state,updated=clock_timestamp()`,[version,state]);
    await c.query("commit");
    if(events.length||was!==state.active||!previous||now%60<5)log("heartbeat",{version,active:state.active,brokerOrders:false,
      scans:state.scans,open:b.positions.length,cash:b.cash,equity,dd:b.dd,latest:state.latest,
      ages:markets.map(k=>now-state.ticks[k]),events});
  }catch(e){await c.query("rollback").catch(()=>{});throw e;}
  finally{c.release();}
};

export async function portfolio(){
  if(!paperOnly()){log("paused","unsafe flags");return;}
  let models:Summary[]|undefined;
  const cycle=async()=>{
    try{
      models??=await fitPortfolio();
      await tick(models);
    }catch(e){log("cycle-error",String(e).slice(0,145));}
    finally{setTimeout(()=>void cycle(),models?4000:90000);}
  };
  await cycle();
}
export {tick as runPaperCycle};
