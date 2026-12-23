import {test} from "node:test";
import assert from "node:assert/strict";
import { fit, stats, validate, impulse, fourHours, beginStudy, split, type Point } from "../src/worker/studyStats.js";
const sample:Point[]=Array.from({length:2500},(_,i)=>({t:beginStudy+i*fourHours,native:{score:0.55+i%8/100,direction:1},swing:{score:i%7,direction:-1},gross:i%3?25:-30,stress:1}));
test("future returns and scores do not leak into the model or validation",()=>{
  const other=sample.map(p=>p.t>=split(.8)-fourHours?{...p,gross:-999,swing:{score:200,direction:1}}:p);
  for(const key of ["swing","native"] as const){
    const first=validate(sample,key),second=validate(other,key);
    assert.deepEqual(first.model,second.model);
    assert.deepEqual(first.walk,second.walk);
    assert.notEqual(first.held.bp,second.held.bp);
    assert.equal(first.decision==="review_only",false);
  }
});
test("sparse histories abstain; signal uses complete hourly prices",()=>{
  assert.equal(fit(sample.slice(0,12),"swing",split(.8)),null);
  assert.equal(impulse([1,2,3]),null);
  assert.equal(impulse(Array(25).fill(10)),null);
  assert.equal(impulse(Array.from({length:25},(_,i)=>100+i))?.direction,1);
});
test("basis point expectancy, compound drawdown and empty state",()=>{
  const out=stats([100,-200,50].map((bp,t)=>({t,bp,stressed:bp-2,direction:1})));
  assert.equal(out.bp,-16.6667);
  assert.equal(out.ddPct,2);
  assert.equal(out.pf,0.75);
  assert.deepEqual(stats([]),{n:0});
});
