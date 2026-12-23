import { allowed } from "../core/optionAccounting.js";
import { Router, type IRouter } from "express";
import { and, desc, eq } from "drizzle-orm";
import {
  backgroundPool,
  allocatorDecisionsTable,
  db,
  platformStateTable,
  serviceCandidatesTable,
  signalLogTable,
  tradesTable,
} from "@workspace/db";
import { listAllocatorExecutionFeed } from "../core/serviceExecutionRecords.js";

import { feedStart, paperPerformance } from "../core/paperPerformance.js";

const router: IRouter = Router();

type TradeRecord = typeof tradesTable.$inferSelect;

function deriveTradeAttribution(
  trade: TradeRecord,
): "v3_service_allocator_path" | "legacy_pre_v3_1_allocator_path" {
  return trade.serviceId
    && trade.serviceCandidateId
    && trade.allocatorDecisionId
    && trade.runtimeArtifactId
    && trade.lifecyclePlanId
    ? "v3_service_allocator_path"
    : "legacy_pre_v3_1_allocator_path";
}

function serializeTrade(r: TradeRecord) {
  const attribution = deriveTradeAttribution(r);
  return {
    id: r.id,
    brokerTradeId: r.brokerTradeId,
    symbol: r.symbol,
    serviceId: r.serviceId,
    serviceCandidateId: r.serviceCandidateId,
    allocatorDecisionId: r.allocatorDecisionId,
    runtimeArtifactId: r.runtimeArtifactId,
    lifecyclePlanId: r.lifecyclePlanId,
    sourcePolicyId: r.sourcePolicyId,
    attributionPath: r.attributionPath,
    attribution,
    strategyName: r.strategyName,
    side: r.side,
    entryTs: r.entryTs.toISOString(),
    exitTs: r.exitTs?.toISOString() ?? null,
    entryPrice: r.entryPrice,
    exitPrice: r.exitPrice,
    sl: r.sl,
    tp: r.tp,
    size: r.size,
    pnl: r.pnl,
    status: r.status,
    mode: r.mode,
    notes: r.notes,
    confidence: r.confidence,
    trailingStopPct: r.trailingStopPct,
    peakPrice: r.peakPrice,
    maxExitTs: r.maxExitTs?.toISOString() ?? null,
    exitReason: r.exitReason,
    currentPrice: r.currentPrice,
  };
}

router.post("/trade/mode/toggle", async (req, res): Promise<void> => {
  const { mode, active, confirmed } = req.body ?? {};

  if (!["paper", "demo", "real"].includes(mode)) {
    res.status(400).json({ success: false, message: "Mode must be paper, demo, or real" });
    return;
  }

  if (typeof active !== "boolean") {
    res.status(400).json({ success: false, message: "active must be a boolean" });
    return;
  }

  if (active && mode !== "paper" && !allowed(mode)) {
    res.status(403).json({success:false, message:"Broker orders disabled on this deployment."}); return;
  }
  if (mode === "real" && active && !confirmed) {
    res.status(400).json({
      success: false,
      message: "Real trading requires confirmation. Send { confirmed: true } to proceed.",
      requiresConfirmation: true,
    });
    return;
  }

  if ((mode === "demo" || mode === "real") && active) {
    const tokenKey = mode === "demo" ? "deriv_api_token_demo" : "deriv_api_token_real";
    const tokenRow = await db.select().from(platformStateTable).where(eq(platformStateTable.key, tokenKey)).limit(1);
    if (!tokenRow.length || !tokenRow[0].value) {
      res.status(403).json({
        success: false,
        message: `${mode === "demo" ? "Demo" : "Real"} trading requires a Deriv API token. Set it in Settings -> API Keys first.`,
      });
      return;
    }
  }

  const stateKey = `${mode}_mode_active`;
  await db.insert(platformStateTable).values({ key: stateKey, value: active ? "true" : "false" })
    .onConflictDoUpdate({ target: platformStateTable.key, set: { value: active ? "true" : "false", updatedAt: new Date() } });

  const allStates = await db.select().from(platformStateTable);
  const stateMap: Record<string, string> = {};
  for (const s of allStates) stateMap[s.key] = s.value;

  const paperActive = stateMap["paper_mode_active"] === "true";
  const demoActive = stateMap["demo_mode_active"] === "true";
  const realActive = stateMap["real_mode_active"] === "true";
  let derivedMode = "idle";
  if (realActive) derivedMode = "real";
  else if (demoActive) derivedMode = "demo";
  else if (paperActive) derivedMode = "paper";

  await db.insert(platformStateTable).values({ key: "mode", value: derivedMode })
    .onConflictDoUpdate({ target: platformStateTable.key, set: { value: derivedMode, updatedAt: new Date() } });

  const modeLabel = mode.charAt(0).toUpperCase() + mode.slice(1);
  res.json({
    success: true,
    message: `${modeLabel} trading ${active ? "activated" : "deactivated"}.`,
    mode: derivedMode,
  });
});

router.post("/trade/paper/start", async (_req, res): Promise<void> => {
  await db.insert(platformStateTable).values({ key: "paper_mode_active", value: "true" })
    .onConflictDoUpdate({ target: platformStateTable.key, set: { value: "true", updatedAt: new Date() } });
  await db.insert(platformStateTable).values({ key: "mode", value: "paper" })
    .onConflictDoUpdate({ target: platformStateTable.key, set: { value: "paper", updatedAt: new Date() } });
  res.json({ success: true, message: "Paper trading mode activated. System is now routing signals through portfolio allocator." });
});

router.post("/trade/live/start", async (req, res): Promise<void> => {
  if (!allowed("demo")) { res.status(403).json({success:false,message:"Broker orders disabled."}); return; }
  const { confirmed } = req.body ?? {};
  if (!confirmed) {
    res.status(400).json({
      success: false,
      message: "Live trading requires confirmation. Send { confirmed: true } to proceed.",
      requiresConfirmation: true,
    });
    return;
  }
  const tokenRow = await db.select().from(platformStateTable).where(eq(platformStateTable.key, "deriv_api_token")).limit(1);
  const demoTokenRow = await db.select().from(platformStateTable).where(eq(platformStateTable.key, "deriv_api_token_demo")).limit(1);
  if (!demoTokenRow.length || !demoTokenRow[0].value) {
    res.status(403).json({ success: false, message: "Live trading requires a Deriv API token. Set it in Settings -> API Keys first." });
    return;
  }
  await db.insert(platformStateTable).values({ key: "demo_mode_active", value: "true" })
    .onConflictDoUpdate({ target: platformStateTable.key, set: { value: "true", updatedAt: new Date() } });
  await db.insert(platformStateTable).values({ key: "mode", value: "live" })
    .onConflictDoUpdate({ target: platformStateTable.key, set: { value: "live", updatedAt: new Date() } });
  res.json({ success: true, message: "Demo trading mode activated." });
});

router.post("/trade/stop", async (_req, res): Promise<void> => {
  for (const modeKey of ["paper_mode_active", "demo_mode_active", "real_mode_active"]) {
    await db.insert(platformStateTable).values({ key: modeKey, value: "false" })
      .onConflictDoUpdate({ target: platformStateTable.key, set: { value: "false", updatedAt: new Date() } });
  }
  await db.insert(platformStateTable).values({ key: "mode", value: "idle" })
    .onConflictDoUpdate({ target: platformStateTable.key, set: { value: "idle", updatedAt: new Date() } });
  res.json({ success: true, message: "Trading stopped. All new signals will be rejected." });
});

router.get("/trade/open", async (_req, res): Promise<void> => {
  const rows = await db.select().from(tradesTable)
    .where(eq(tradesTable.status, "open"))
    .orderBy(desc(tradesTable.entryTs));
  res.json(rows.map(serializeTrade));
});

router.get("/trade/positions", async (_req, res): Promise<void> => {
  const rows = await db.select().from(tradesTable)
    .where(eq(tradesTable.status, "open"))
    .orderBy(desc(tradesTable.entryTs));

  const now = new Date();

  const positions = rows.map((r) => {
    const currentPrice = r.currentPrice ?? r.entryPrice;
    const direction = r.side as "buy" | "sell";
    const floatingPnlPct = direction === "buy"
      ? (currentPrice - r.entryPrice) / r.entryPrice
      : (r.entryPrice - currentPrice) / r.entryPrice;
    const floatingPnl = r.mode === "paper" ? floatingPnlPct * r.size : r.pnl;
    const maxExitTs = r.maxExitTs ?? new Date(r.entryTs.getTime() + 120 * 60 * 60 * 1000);
    const hoursRemaining = Math.max(0, (maxExitTs.getTime() - now.getTime()) / (1000 * 60 * 60));
    const attribution = deriveTradeAttribution(r);

    return {
      id: r.id,
      symbol: r.symbol,
      serviceId: r.serviceId,
      serviceCandidateId: r.serviceCandidateId,
      allocatorDecisionId: r.allocatorDecisionId,
      runtimeArtifactId: r.runtimeArtifactId,
      lifecyclePlanId: r.lifecyclePlanId,
      sourcePolicyId: r.sourcePolicyId,
      attributionPath: r.attributionPath,
      attribution,
      strategyName: r.strategyName,
      side: r.side,
      entryTs: r.entryTs.toISOString(),
      entryPrice: r.entryPrice,
      currentPrice,
      sl: r.sl,
      tp: r.tp,
      size: r.size,
      floatingPnl,
      floatingPnlPct: floatingPnl != null && r.size > 0 ? floatingPnl / r.size * 100 : null,
      valuation: r.mode === "paper" ? "spot_simulation" : floatingPnl == null ? "unavailable" : "broker_bid",
      hoursRemaining: Math.round(hoursRemaining * 10) / 10,
      maxExitTs: r.maxExitTs?.toISOString() ?? null,
      peakPrice: r.peakPrice,
      confidence: r.confidence,
      mode: r.mode,
    };
  });

  res.json(positions);
});

import {metrics,money,type Trade} from "../worker/paperEngine.js";
import {version as paperVersion} from "../worker/paperOptimise.js";

router.get("/trade/paper/portfolio",async (_req,res):Promise<void>=>{
  const c=await backgroundPool.connect();
  try{
    await c.query("begin isolation level repeatable read read only");
    const ledger=(await c.query("select state,updated from sim_ledgers where version=$1",[paperVersion])).rows[0];
    if(!ledger){await c.query("commit");res.json({waiting:true});return;}
    const states=await c.query(`select symbol,case when symbol='TOTAL' then result else result->'summary' end as detail
      from sim_models where version=$1 order by symbol`,[paperVersion]);
    const records=(await c.query("select result from sim_positions where version=$1 order by (result->>'last')::int,symbol",[paperVersion])).rows;
    await c.query("commit");
    const closed:Trade[]=records.map(row=>row.result);
    const b=ledger.state.account;
    const now=Math.floor(Date.now()/1000);
    const stale=b.positions.some((p:Trade)=>now-p.last>15);
    const models=states.rows.filter(m=>m.symbol!=="TOTAL").map(({symbol,detail})=>({
      ...detail,forward:metrics(closed.filter(x=>x.symbol===symbol))
    }));
    res.json({version:paperVersion,updated:ledger.updated,now,...ledger.state,models,
      history:states.rows.find(x=>x.symbol==="TOTAL")?.detail,
      equity:stale?null:money(b.cash+b.positions.reduce((a:number,p:Trade)=>a+p.pnl,0)),
      closed:metrics(closed),recent:closed.slice(-20).reverse()});
  }catch{
    await c.query("rollback").catch(()=>{});
    res.status(503).json({error:"Portfolio data unavailable"});
  }finally{c.release();}
});

router.get("/trade/paper/performance", async (_req,res):Promise<void>=>{
  const records=await backgroundPool.query(`
    select tr.status,tr.pnl,tr.side,tr.entry_price,tr.size,
      case when tr.status='open' then (select quote from ticks where symbol=tr.symbol
        and epoch_ts>=extract(epoch from now())-15 order by epoch_ts desc limit 1) end as mark
    from trades tr where mode='paper' and entry_ts>=to_timestamp($1)
    order by exit_ts asc nulls last,id`,[feedStart]);
  const ready=(await backgroundPool.query("select to_regclass('paper_studies') is not null and to_regclass('paper_observations') is not null as ok")).rows[0].ok;
  const studies=ready?(await backgroundPool.query(`
    select s.symbol,f.family,s.result->f.family->'held' as holdout,
      s.result->f.family->>'decision' as decision,
      count(o.t) filter(where o.status='resolved')::int as resolved,
      count(o.t) filter(where o.status='pending')::int as pending,
      count(o.t) filter(where o.status='missing')::int as missing,
      avg(o.return_bp) as forward_bp, max(o.t) as latest
    from paper_studies s cross join (values ('native'),('swing')) f(family)
    left join paper_observations o on o.version=s.version and o.symbol=s.symbol and o.family=f.family
    where s.version='m1-30d-v1' group by s.symbol,s.result,f.family order by s.symbol,f.family`)).rows:[];
  res.json({since:feedStart,performance:paperPerformance(records.rows),studies});
});

router.get("/trade/history", async (req, res): Promise<void> => {
  const limit = Math.min(Number(req.query.limit || 50), 200);
  const filters: ReturnType<typeof eq>[] = [];
  if (req.query.symbol) filters.push(eq(tradesTable.symbol, String(req.query.symbol)));
  if (req.query.strategy) filters.push(eq(tradesTable.strategyName, String(req.query.strategy)));
  if (req.query.mode) filters.push(eq(tradesTable.mode, String(req.query.mode)));

  const rows = await db.select().from(tradesTable)
    .where(filters.length > 0 ? and(...filters) : undefined)
    .orderBy(desc(tradesTable.entryTs))
    .limit(limit);

  res.json(rows.map(serializeTrade));
});

router.get("/trade/allocator-feed", async (req, res): Promise<void> => {
  const limit = Math.min(Math.max(Number(req.query.limit || 100), 1), 500);
  const feed = await listAllocatorExecutionFeed(limit);
  res.json(feed.map((entry) => ({
    decision: entry.decision,
    candidate: entry.candidate,
    trade: entry.trade ? serializeTrade(entry.trade) : null,
  })));
});

router.post("/trade/paper/reset", async (_req, res): Promise<void> => {
  try {
    await db.delete(tradesTable).where(eq(tradesTable.mode, "paper"));
    await db.delete(allocatorDecisionsTable).where(eq(allocatorDecisionsTable.activeMode, "paper"));
    await db.delete(serviceCandidatesTable).where(eq(serviceCandidatesTable.activeMode, "paper"));
    await db.delete(signalLogTable).where(eq(signalLogTable.mode, "paper"));

    await db.insert(platformStateTable).values({ key: "paper_capital", value: "600" })
      .onConflictDoUpdate({ target: platformStateTable.key, set: { value: "600", updatedAt: new Date() } });

    await db.insert(platformStateTable).values({ key: "paper_mode_active", value: "false" })
      .onConflictDoUpdate({ target: platformStateTable.key, set: { value: "false", updatedAt: new Date() } });

    await db.insert(platformStateTable).values({ key: "mode", value: "idle" })
      .onConflictDoUpdate({ target: platformStateTable.key, set: { value: "idle", updatedAt: new Date() } });

    res.json({
      success: true,
      message: "Paper trading reset complete. Trades, allocator decisions, and service candidates cleared. Paper capital reset to 600 USD.",
      reset: {
        clearedTradesMode: "paper",
        clearedAllocatorDecisionMode: "paper",
        clearedServiceCandidateMode: "paper",
        clearedSignalLogMode: "paper",
        paperCapital: 600,
      },
    });
  } catch (err) {
    res.status(500).json({
      success: false,
      message: err instanceof Error ? err.message : "Paper reset failed",
    });
  }
});

export default router;
