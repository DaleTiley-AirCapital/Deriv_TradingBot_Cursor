import {test} from "node:test";
import assert from "node:assert/strict";
import {paperPerformance} from "../src/core/paperPerformance.js";
test("empty, open and closed paper P&L are distinct",()=>{
  const open={status:"open",entry_price:100,side:"sell",mark:110,pnl:null,size:100};
  const closed=(pnl:number)=>({...open,status:"closed",pnl});
  assert.equal(paperPerformance([]).expectancy,null);
  const p=paperPerformance([closed(12),closed(-5),closed(-4),closed(1),open]);
  assert.equal(p.expectancy,1);
  assert.equal(p.maxClosedDrawdown,9);
  assert.equal(p.wins,2);
  assert.equal(Math.round(p.net!),-6);
  assert.equal(paperPerformance([{...open,mark:null}]).net,null);
  assert.equal(paperPerformance([{...closed(1),pnl:null}]).expectancy,null);
});
