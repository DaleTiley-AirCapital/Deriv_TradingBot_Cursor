import {features,candidates,mark,value,open,metrics,book,canEnter,assess,money,risk,
  type Sym,type Signal,type Terms,type Trade,type Plan,type Candle,type Filters} from "./paperEngine.js";
import {beginStudy,endStudy,fourHours,split} from "./studyStats.js";
export const version="multipliers-v1";
export const cost=(leverage:number,commission:number)=>money(commission+risk*leverage*.0001);
export const validation=split(.5),test=split(.8);
const boundary=[validation,split(.6),split(.7),test];
const yieldCPU=()=>new Promise<void>(r=>setImmediate(r));

export function replay(symbol:Sym,data:Candle[],index:Map<number,number>,signals:Signal[],plan:Plan,terms:Terms,
  start:number,end:number,stress=false){
  let next=start;
  const trades:Trade[]=[];
  let missing=0;
  for(const s of signals){
    if(s.t<next||s.t<start)continue;
    const t=s.t+(stress?120:60),until=t+plan.minutes*60;
    if(until>=end)break;
    const i=index.get(t);
    // Require a complete potential holding period even if an early stop would win.
    if(i===undefined||data[i+plan.minutes-1]?.t!==until-60){missing++;continue;}
    const p=open(symbol,s,plan,{...terms,fee:money(terms.fee*(stress?2:1))},t,data[i].o);
    for(let j=i;j<i+plan.minutes;j++){
      const bar=data[j];
      mark(p,bar.t+60,bar.l,bar.h,bar.c,bar.o);
      if(p.exit)break;
    }
    trades.push(p);
    next=p.last+60;
  }
  return {trades,missing};
}
export function combined(all:Trade[],paths:Record<string,number[]>){
  const b=book(),accepted:Trade[]=[];
  const ordered=all.slice().sort((a,b)=>a.t-b.t||a.symbol.localeCompare(b.symbol));
  let skipped=0;
  const active=new Map<Trade,Trade>();
  let cursor=ordered[0]?.t??0;
  const advance=(t:number)=>{
    while(cursor<t&&active.size){
      cursor+=60;
      assess(b,cursor);
      for(const [live,result] of active){
        live.pnl=paths[live.symbol+"-"+live.t][(cursor-live.t)/60-1];
        if(cursor>=result.last){
          b.cash=money(b.cash+result.pnl);
          b.positions.splice(b.positions.indexOf(live),1);
          accepted.push(result);active.delete(live);
        }
      }
      assess(b,cursor);
    }
    if(!active.size&&isFinite(t))cursor=t;
  };
  for(const p of ordered){
    advance(p.t);assess(b,p.t);
    if(!canEnter(b,p.symbol)){skipped++;continue;}
    const live={...p,pnl:-p.fee};active.set(live,p);b.positions.push(live);assess(b,p.t);
  }
  advance(Infinity);
  return {...metrics(accepted),skipped,markedDD:b.dd};
}
function lower(trades:Trade[]){
  const groups=new Map<number,number[]>();
  for(const p of trades){
    const key=Math.floor(p.t/604800);
    if(!groups.has(key))groups.set(key,[]);
    groups.get(key)!.push(p.pnl);
  }
  const weeks=Array.from(groups.values()).map(arr=>[arr.length,arr.reduce((a,b)=>a+b,0)]);
  if(weeks.length<8)return null;
  let seed=3709;
  const boot=Array.from({length:3000},()=>{
    let n=0,total=0;
    for(let j=0;j<weeks.length;j++){
      seed=(Math.imul(seed,1664525)+1013904223)>>>0;
      const [k,s]=weeks[Math.floor(seed/4294967296*weeks.length)];
      n+=k;total+=s;
    }
    return total/n;
  }).sort((a,b)=>a-b);
  return money(boot[24]);
}
export function quality(trades:Trade[],min=40){
  const m=metrics(trades);
  if(m.n<min)return -1e6+m.n;
  // Penalise unstable estimates, deep drawdowns and sparse samples.
  const se=Math.sqrt(trades.reduce((a,b)=>a+(b.pnl-m.mean!)**2,0)/m.n/m.n);
  return m.mean!-se-.2*m.dd/m.n;
}

export async function optimise(symbol:Sym,data:Candle[],terms:Terms){
  const index=new Map(data.map((b,i)=>[b.t,i]));
  const screen:{filter:Filters,score:number}[]=[];
  const audit:{plan:Plan,n:number,net:number,score:number}[]=[];
  const frames=[5,15,30,60,240];
  const run=(signals:Signal[],plan:Plan,from=beginStudy,to=validation,stress=false)=>
    replay(symbol,data,index,signals,plan,terms,from,to,stress);
  function fit(signals:Signal[],plan:Plan){
    const x=run(signals,plan).trades;
    const score=quality(x);
    audit.push({plan,n:x.length,net:metrics(x).net,score});
    return score;
  }
  for(const frame of frames){
    const ff=features(data,frame);
    for(const rsi of [7,14,21])for(const edge of [20,25,30])for(const threshold of [1,1.5,2])
      for(const confirm of [false,true])for(const trend of [false,true]){
        const filter={frame,rsi,edge,threshold,confirm,trend};
        const sig=candidates(symbol,ff,filter);
        const scores=[15,60,240].map(minutes=>fit(sig,{...filter,stop:1.5,target:3,minutes,trail:false}));
        screen.push({filter,score:Math.max(...scores)});
        if(screen.length%12===0)await yieldCPU();
      }
  }
  // Take two finalists per timeframe. Keep the validation and final returns
  // out of the choice of entry and exit parameters.
  const finalists:{plan:Plan,score:number}[]=[];
  for(const frame of frames){
    const ff=features(data,frame);
    const best=screen.filter(s=>s.filter.frame===frame).sort((a,b)=>b.score-a.score).slice(0,2);
    for(const {filter} of best){
      const signals=candidates(symbol,ff,filter);
      const exits:{plan:Plan,score:number}[]=[];
      for(const stop of [.5,1,1.5,2,3])for(const target of [1,1.5,2,3,4])
        for(const minutes of [15,60,240,1440])for(const trail of [false,true]){
          if(target<stop||target>stop*3)continue;
          const plan={...filter,stop,target,minutes,trail};
          const score=fit(signals,plan);
          exits.push({plan,score});
          if(exits.length%10===0)await yieldCPU();
        }
      finalists.push(exits.sort((a,b)=>b.score-a.score)[0]);
    }
  }
  // Freeze the winner before any validation. A losing winner remains an experiment.
  const {plan}=finalists.sort((a,b)=>b.score-a.score)[0];
  const sig=candidates(symbol,features(data,plan.frame),plan);
  const train=metrics(run(sig,plan).trades);
  const folds=boundary.slice(1).map((hi,i)=>run(sig,plan,boundary[i],hi).trades);
  const walk=metrics(folds.flat());
  const held=run(sig,plan,test,endStudy),stress=run(sig,plan,test,endStudy,true);
  const base=metrics(held.trades),bad=metrics(stress.trades);
  const low=lower(held.trades);
  const unique=new Set(audit.map(a=>JSON.stringify(a.plan))).size;
  const summary={symbol,plan,terms,unique,train,folds:folds.map(metrics),walk,base,bad,low,
    excluded:held.missing,decision:"research only"};
  function paths(trades:Trade[]){
    const byTime:Record<string,number[]>={};
    for(const p of trades){
      const i=index.get(p.t)!;
      const line:number[]=[];
      for(let k=i;data[k].t<p.last-60;k++)line.push(value(p,data[k].c));
      line.push(p.pnl);byTime[symbol+"-"+p.t]=line;
    }
    return byTime;
  }
  return {summary,audit,held:held.trades,stress:stress.trades,paths:paths(held.trades),stressedPaths:paths(stress.trades)};
}
