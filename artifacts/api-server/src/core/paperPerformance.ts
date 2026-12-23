export const feedStart=1797858909;
type Position={status:string; pnl:number|null; side:string; entry_price:number; mark:number|null; size:number;};
export function paperPerformance(rows:Position[]){
  let cash=0,peak=0,maxDrawdown=0,floating=0,open=0,closed=0,wins=0,missing=0,unpriced=0;
  // SQL returns chronological exits. Count open marks separately and never
  // treat an unpriced trade as a zero-return close.
  for(const row of rows){
    if(row.status==="open"){
      open++;
      if(row.mark===null||!(row.mark>0&&row.entry_price>0))missing++;
      else floating+=(row.side==="buy"?1:-1)*(row.mark/row.entry_price-1)*row.size;
    }else if(row.status==="closed"){
      if(row.pnl===null||!Number.isFinite(row.pnl)){unpriced++;continue;}
      closed++;
      if(row.pnl>0)wins++;
      cash+=row.pnl;peak=Math.max(peak,cash);
      maxDrawdown=Math.max(maxDrawdown,peak-cash);
    }
  }
  return {open,closed,wins,missing,unpriced,realised:unpriced?null:cash,floating:missing?null:floating,
    net:missing||unpriced?null:cash+floating,
    expectancy:closed&&!unpriced?cash/closed:null,
    maxClosedDrawdown:closed&&!unpriced?maxDrawdown:null};
}
