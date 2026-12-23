// Scores are causal. Returns are basis points on unit spot notional, never option payouts.
export type Signal = { score: number; direction: number };
export type Point = {t:number; native:Signal|null; swing:Signal|null; gross:number; stress:number};
export type Fit = {key:"native"|"swing"; cut:number; sign:number; samples:number};
type Result = {t:number; bp:number; stressed:number; direction:number};
export const fourHours=14400;
export const endStudy=Date.UTC(2026,11,21)/1000;
export const beginStudy=Date.UTC(2025,9,18)/1000;
export const split=(x:number)=>beginStudy+Math.floor((endStudy-beginStudy)*x/fourHours)*fourHours;
export const round=(x:number)=>+x.toFixed(4);
export const pct=(v:number[],p:number)=>[...v].sort((a,b)=>a-b)[Math.floor((v.length-1)*p)];

// One four-hour impulse in units of trailing 24-hour hourly volatility.
// Only close prices available at decision time may be supplied.
export function impulse(prices:number[]):Signal|null{
  if(prices.length!==25 || !prices.every(p=>Number.isFinite(p)&&p>0))return null;
  const rms=Math.sqrt(prices.slice(1).reduce((a,p,i)=>a+Math.log(p/prices[i])**2,0)/24);
  if(!(rms>0))return null;
  const z=Math.log(prices[24]/prices[20])/(2*rms);
  return z===0?null:{score:Math.abs(z),direction:Math.sign(z)};
}

export function fit(points:Point[],key:Fit["key"],until:number):Fit|null {
  // One full interval of embargo, including the delayed exit, on every refit.
  const training=points.filter(p=>p.t+fourHours<until && p[key]!=null);
  if(training.length<40)return null;
  const cut=pct(training.map(p=>p[key]!.score),key==="native"?0.5:0.75);
  const samples=training.filter(p=>p[key]!.score>=cut);
  const sign=key==="swing" && samples.reduce((a,p)=>a+p.gross*p[key]!.direction,0)<0?-1:1;
  return {key,cut,sign,samples:samples.length};
}
export function evaluate(points:Point[],model:Fit|null):Result[]{
  if(!model)return [];
  return points.flatMap(p=>{
    const s=p[model.key];
    if(!s || s.score<model.cut)return [];
    const direction=s.direction*model.sign;
    return [{t:p.t,direction,bp:direction*p.gross-2,stressed:direction*p.stress-4}];
  });
}

export function stats(results:Result[]){
  if(!results.length)return {n:0};
  const blocks=new Map<number,number[]>();
  let equity=1, peak=1, dd=0, gain=0, loss=0, wins=0, stress=0, streak=0, maxStreak=0;
  for(const row of results){
    const week=Math.floor(row.t/604800);
    if(!blocks.has(week))blocks.set(week,[]);
    blocks.get(week)!.push(row.bp);
    equity*=1+row.bp/10000;
    peak=Math.max(peak,equity);
    dd=Math.max(dd,1-equity/peak);
    if(row.bp>0){wins++;gain+=row.bp;streak=0;}else{loss-=row.bp;maxStreak=Math.max(maxStreak,++streak);}
    stress+=row.stressed;
  }
  const groups=[...blocks.values()];
  const means:number[]=[];
  let seed=12891;
  if(groups.length>=8)for(let j=0;j<4000;j++){
    let sum=0,n=0;
    for(let k=0;k<groups.length;k++){
      seed=(Math.imul(seed,1664525)+1013904223)>>>0;
      const block=groups[Math.floor(groups.length*seed/4294967296)];
      sum+=block.reduce((a,v)=>a+v,0);n+=block.length;
    }
    means.push(sum/n);
  }
  const n=results.length;
  return {n,wins,netPct:round((equity-1)*100),ddPct:round(100*dd),maxStreak,
    bp:round((gain-loss)/n),stressBp:round(stress/n),pf:loss?round(gain/loss):null,
    weeks:groups.length,ci95:means.length?[round(pct(means,.025)),round(pct(means,.975))]:null,
    lowerAdjusted:means.length?round(pct(means,.025/8)):null};
}

export function validate(points:Point[],key:Fit["key"]){
  const folds=[.35,.5,.65].map((a,i)=>{
    const lo=split(a),hi=split([.5,.65,.8][i]);
    const model=fit(points,key,lo);
    const results=evaluate(points.filter(p=>p.t>=lo && p.t+fourHours<hi),model);
    return {model,results};
  });
  const walk=stats(folds.flatMap(row=>row.results));
  const model=fit(points,key,split(.8));
  const test=points.filter(p=>p.t>=split(.8));
  const results=evaluate(test,model);
  const held=stats(results);
  const monthly:Record<string,number>={};
  for(const r of results){const month=new Date(r.t*1000).toISOString().slice(0,7);monthly[month]=round((monthly[month]??0)+r.bp);}
  // Direction-matched permutation of observation times (same number, duration and side).
  let seed=4567,matchedBp=0;
  for(let i=0;i<500 && results.length;i++){
    const pool=test.slice(); let pnl=0;
    for(const r of results){
      seed=(Math.imul(seed,1664525)+1013904223)>>>0;
      const k=Math.floor(pool.length*seed/4294967296);
      pnl+=r.direction*pool[k].gross-2;
      pool[k]=pool[pool.length-1]; pool.pop();
    }
    matchedBp+=pnl/results.length/500;
  }
  const evidence=held.n>=50 && (held.weeks??0)>=8 && walk.n>=50 && folds.every(f=>f.results.length>0);
  const passed=evidence && (walk.bp??0)>0 && (held.lowerAdjusted??-1)>0 && (held.pf??0)>=1.3 &&
    (held.ddPct??100)<=10 && (held.stressBp??0)>0 && (held.bp??0)>matchedBp;
  return {model,walk,held,foldCounts:folds.map(f=>f.results.length),monthlySumBp:monthly,
    controlBp:results.length?round(matchedBp):null,decision:passed?"review_only":evidence?"reject":"insufficient"};
}
