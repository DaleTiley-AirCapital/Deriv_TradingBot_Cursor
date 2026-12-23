import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { once } from "node:events";
import { browserAccess } from "../src/browserAccess.js";

test("private API denies anonymous, forged and cross-site requests", async t => {
  process.env.RAILWAY_PROJECT_ID = "fixture";
  delete process.env.DERIV_BROWSER_SHA256;
  delete process.env.DERIV_BROWSER_ADDITIONAL_SHA256;
  const app = express();
  app.use(browserAccess);
  app.use((_req,res)=>{res.status(204).end();});
  const server=app.listen(0,"127.0.0.1");
  t.after(()=>{server.close();});
  await once(server,"listening");
  const addr=server.address();
  assert.ok(addr && typeof addr==="object");
  const host="127.0.0.1:"+addr.port;
  const base="http://"+host;
  assert.equal((await fetch(base+"/api/healthz")).status,200);
  assert.equal((await fetch(base+"/api/trades")).status,401);
  const root=await fetch(base);
  assert.equal(root.status,401);
  const issued=root.headers.get("set-cookie")!;
  assert.match(issued,/HttpOnly/);
  assert.match(issued,/Secure/);
  assert.match(issued,/SameSite=Lax/i);
  const cookie=issued.split(";")[0];
  const fingerprint=(await root.text()).match(/<code>([0-9a-f]{64})<\/code>/)![1];
  assert.equal((await fetch(base+"/api/trades",{headers:{cookie}})).status,401);
  process.env.DERIV_BROWSER_SHA256=fingerprint;
  assert.equal((await fetch(base+"/api/trades",{headers:{cookie:"__Host-deriv_device="+fingerprint}})).status,401);
  assert.equal((await fetch(base+"/api/trades",{headers:{cookie}})).status,204);
  for(const headers of [{cookie},{cookie,origin:"https://example.invalid"}]){
    assert.equal((await fetch(base+"/api/settings",{method:"POST",headers})).status,403);
  }
  assert.equal((await fetch(base+"/api/settings",{method:"POST",headers:{cookie,origin:"https://"+host}})).status,204);
  delete process.env.DERIV_BROWSER_SHA256;
  assert.equal((await fetch(base+"/api/trades",{headers:{cookie}})).status,401);
});

test("direct app links keep the requested page through device approval", async t => {
  process.env.RAILWAY_PROJECT_ID = "fixture";
  delete process.env.DERIV_BROWSER_SHA256;
  delete process.env.DERIV_BROWSER_ADDITIONAL_SHA256;
  const app = express();
  app.use(browserAccess);
  app.use((_req,res) => { res.status(204).end(); });
  const server = app.listen(0,"127.0.0.1");
  t.after(() => {
    server.close();
    delete process.env.DERIV_BROWSER_SHA256;
    delete process.env.DERIV_BROWSER_ADDITIONAL_SHA256;
    delete process.env.RAILWAY_PROJECT_ID;
  });
  await once(server,"listening");
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  const base = "http://127.0.0.1:" + addr.port;
  const first = await fetch(base + "/data?next=https://example.invalid");
  assert.equal(first.status,401);
  assert.match(first.headers.get("content-type")!,/text\/html/);
  const html = await first.text();
  assert.match(html,/href="\/data"/);
  assert.doesNotMatch(html,/example.invalid/);
  const cookie = first.headers.get("set-cookie")!.split(";")[0];
  const digest = html.match(/<code>([0-9a-f]{64})<\/code>/)![1];
  for (const path of ["/research","/data/","/settings","/"]) {
    const page = await fetch(base + path, {headers:{cookie}});
    assert.equal(page.status,401);
    assert.equal(page.headers.get("set-cookie"),null);
    assert.ok((await page.text()).includes(digest));
  }
  for (const path of ["/api/settings","/assets/file.js","/other","/data.json"]) {
    const response = await fetch(base + path);
    assert.equal(response.status,401);
    assert.equal(response.headers.get("set-cookie"),null);
    assert.deepEqual(await response.json(),{error:"Browser approval required"});
  }
  process.env.DERIV_BROWSER_SHA256 = "f".repeat(64);
  process.env.DERIV_BROWSER_ADDITIONAL_SHA256 = digest;
  assert.equal((await fetch(base + "/data",{headers:{cookie}})).status,204);
  assert.equal((await fetch(base + "/data")).status,401);
  assert.equal((await fetch(base + "/api/settings",{headers:{cookie:"__Host-deriv_device="+digest}})).status,401);
  delete process.env.DERIV_BROWSER_ADDITIONAL_SHA256;
  assert.equal((await fetch(base + "/data",{headers:{cookie}})).status,401);
});
