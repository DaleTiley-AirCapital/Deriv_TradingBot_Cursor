// A separate simulated multiplier portfolio. No broker order types or clients.
export type Sym="R_75"|"BOOM300"|"CRASH300";
export type Candle={t:number,o:number,h:number,l:number,c:number};
export type Filters={frame:number,rsi:number,edge:number,threshold:number,confirm:boolean,trend:boolean};
export type Plan=Filters & {stop:number,target:number,minutes:number,trail:boolean};
export type Terms={leverage:number,fee:number};
export type Signal={t:number,side:number,atr:number};
export type Trade={symbol:Sym,side:number,t:number,entry:number,expires:number,stop:number,target:number,
  initial:number,trail:boolean,leverage:number,fee:number,mark:number,last:number,pnl:number,exit?:string};
export const capital=10000,risk=50;
export const money=(n:number)=>Math.round(n*100)/100;
export const strategies={R_75:"Mean reversion",BOOM300:"Spike recovery",CRASH300:"Downside momentum"};
// Each feature is timestamped at the end of a complete candle. Never bridge gaps.
export function features(rows:Candle[],frame:number){
  const bars:Candle[]=[],out=[];
  const step=frame*60;
  for(let i=0;i+frame<=rows.length;i++){
    const a=rows[i];
    if(a.t%step)continue;
    const last=rows[i+frame-1];
    if(last.t!==a.t+step-60){bars.length=0;continue;}
    let h=a.h,l=a.l;
    for(let k=1;k<frame;k++){h=Math.max(h,rows[i+k].h);l=Math.min(l,rows[i+k].l);}
    i+=frame-1;
    if(bars.length&&bars[bars.length-1].t!==a.t-step)bars.length=0;
    bars.push({t:a.t,o:a.o,h,l,c:last.c});
    if(bars.length<28)continue;
    if(bars.length>28)bars.shift();
    const b=bars[26],c=bars[27];
    let atr=0,gain=0,loss=0;
    const rs:Record<number,number>={};
    for(let k=1;k<=21;k++){
      const z=bars[27-k],p=bars[26-k].c;
      if(k>=2&&k<=15)atr+=Math.max(z.h,p)-Math.min(z.l,p);
      gain+=Math.max(0,z.c-p);loss+=Math.max(0,p-z.c);
      if(k%7===0)rs[k]=gain+loss?100*gain/(gain+loss):50;
    }
    atr/=14;
    if(!(atr>0))continue;
    out.push({t:a.t+step,rs,atr,drift:(bars[25].c-bars[5].c)/atr,
      move:(b.c-bars[22].c)/atr,spike:(b.h-b.o)/atr,drop:(b.o-b.c)/atr,
      retrace:(b.h-c.c)/atr,follow:(c.c-b.c)/atr,body:(c.c-c.o)/atr,
      pullback:(c.h-b.c)/atr,range:(b.h-b.l)/atr});
  }
  return out;
}
export type Features=ReturnType<typeof features>;
export function candidates(symbol:Sym,ff:Features,p:Filters){
  const signals:Signal[]=[];
  for(const x of ff){
    const r=x.rs[p.rsi];
    let side=0;
    if(symbol==="R_75"){
      if(Math.abs(x.move)<p.threshold || (p.trend&&Math.abs(x.drift)>4))continue;
      side=x.move>0?-1:1;
      if((side===1?r>p.edge:r<100-p.edge)||side*x.body<=0||(p.confirm&&side*x.follow<=.15))continue;
    }else if(symbol==="BOOM300"){
      if(x.spike<p.threshold||r<100-p.edge||x.retrace<.25||x.body>=0||
        (p.confirm&&x.follow>=0)||(p.trend&&x.drift>2))continue;
      side=-1;
    }else{
      if(x.drop<p.threshold||x.range<1.5||r>p.edge||x.pullback<=0||x.follow>.5||
        (p.confirm&&x.body>=0)||(p.trend&&x.drift>=0))continue;
      side=-1;
    }
    signals.push({t:x.t,side,atr:x.atr});
  }
  return signals;
}
export function open(symbol:Sym,s:Signal,p:Plan,terms:Terms,t:number,entry:number):Trade{
  if(!(entry>0&&s.atr>0&&Math.abs(s.side)===1&&t>=s.t+60&&terms.leverage>0&&terms.fee>=0&&terms.fee<risk))
    throw Error("invalid paper entry");
  const initial=p.stop*s.atr;
  return {symbol,t,entry,side:s.side,initial,trail:p.trail,expires:t+p.minutes*60,
    stop:entry-s.side*initial,target:entry+s.side*p.target*s.atr,...terms,mark:entry,last:t,pnl:-terms.fee};
}
export function value(p:Trade,mark:number){
  return Math.max(-risk,money(risk*p.leverage*p.side*(mark/p.entry-1)-p.fee));
}
// Stop first on an ambiguous minute. Only the next bar can use a new trailing stop.
export function mark(p:Trade,t:number,lo:number,hi:number,close:number,first=close){
  const d=p.side,bad=d>0?lo:hi,good=d>0?hi:lo;
  let px=close;
  if(d*(bad-p.stop)<=0){
    px=d*(first-p.stop)<0?first:p.stop;p.exit="stop";
  }else if(value(p,bad)<=-risk){
    px=bad;p.exit="stop-out";
  }else if(d*(good-p.target)>=0){
    px=p.target;p.exit="target";
  }else if(t>=p.expires)p.exit="timeout";
  else if(p.trail&&d*(good-p.stop)>p.initial)p.stop=good-d*p.initial;
  p.last=t;p.mark=px;p.pnl=value(p,px);
  if(p.pnl<=-risk)p.exit="stop-out";
}
export type Book={cash:number,high:number,dd:number,day:number,week:number,dayStart:number,weekStart:number,
  daily:boolean,weekly:boolean,halt:boolean,positions:Trade[]};
export function book():Book{
  return {cash:capital,high:capital,dd:0,day:0,week:0,dayStart:capital,weekStart:capital,
    daily:false,weekly:false,halt:false,positions:[]};
}
export function assess(b:Book,now:number){
  const day=Math.floor((now+7200)/86400),week=Math.floor((day+3)/7);
  const equity=money(b.cash+b.positions.reduce((a,p)=>a+p.pnl,0));
  if(day!==b.day){b.day=day;b.dayStart=equity;b.daily=false;}
  if(week!==b.week){b.week=week;b.weekStart=equity;b.weekly=false;}
  b.high=Math.max(b.high,equity);b.dd=Math.max(b.dd,money(b.high-equity));
  if(equity<=b.dayStart-200)b.daily=true;
  if(equity<=b.weekStart-500)b.weekly=true;
  if(b.dd>=1000)b.halt=true;
  return equity;
}
export function canEnter(b:Book,symbol:Sym){
  const worst=b.cash-(b.positions.length+1)*risk;
  return !(b.halt||b.daily||b.weekly)&&b.positions.length<3&&!b.positions.some(p=>p.symbol===symbol)
    &&worst>=Math.max(b.dayStart-200,b.weekStart-500,b.high-1000);
}
export function metrics(trades:Trade[]){
  let total=0,up=0,down=0,wins=0,peak=0,dd=0,run=0,lossRun=0;
  for(const p of trades){
    total+=p.pnl;peak=Math.max(peak,total);dd=Math.max(dd,peak-total);
    if(p.pnl>0){wins++;up+=p.pnl;run=0;}else{down-=p.pnl;lossRun=Math.max(lossRun,++run);}
  }
  const n=trades.length;
  return {n,wins,net:money(total),mean:n?money(total/n):null,pf:down?money(up/down):null,dd:money(dd),lossRun};
}
