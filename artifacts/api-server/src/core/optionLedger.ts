import { pool, db, tradesTable } from "@workspace/db";
import { sql } from "drizzle-orm";
import { getDerivClientForMode, type DerivClient } from "../infrastructure/deriv.js";
import { account, allowed, supportsOption, brokerMark, cents, check, id, settlement, verifyOpenCash, validatePosition, type Row, type Ticket, type Mode } from "./optionAccounting.js";

type Entry = typeof tradesTable.$inferInsert;
type Fill = NonNullable<Awaited<ReturnType<DerivClient["buyContract"]>>>;
type Quote = Awaited<ReturnType<DerivClient["optionQuote"]>>;
type Ledger = { id: string; account_ref: string; mode: Mode; trade_id: number; contract_id: string;
  purchase: Fill; quote: Quote; sale: { sellId: string; proceeds: number } | null; reason: string | null;
  status: "open" | "sell_pending" | "buy_pending" };
const ticket = (l: Ledger): Ticket => ({ ...l.purchase, symbol: l.quote.symbol, type: l.quote.type });
function positive(value: unknown) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

async function connected(mode: Mode) {
  const client = await getDerivClientForMode(mode);
  check(client?.isAuthorized, "Missing verified broker connection");
  return { client, login: account(client.authData, mode) };
}

async function inspect(row: Ledger, client: DerivClient, requestExit?: string) {
  check(row.account_ref === account(client.authData, row.mode) && row.purchase && row.purchase.contract === row.contract_id,
    "Broker ticket requires manual reconciliation");
  const p = await client.contractSnapshot(row.contract_id);
  const t = ticket(row);
  validatePosition(t, p);
  if (String(p.is_sold) === "1") {
    const movements = await client.movements(row.purchase.time - 60);
    const result = settlement(t, p, movements);
    check(result.transactions.some(x => x.transactionId === t.buyId && x.time === row.purchase.time), "Purchase time mismatch");
    if (row.sale) check(row.sale.sellId === result.sellId && row.sale.proceeds === result.sold, "Sale receipt mismatch");
    const exit = positive(p.exit_spot ?? p.exit_tick);
    const entry = positive(p.entry_spot ?? p.entry_tick);
    check(entry, "Broker entry spot unavailable");
    await db.transaction(async tx => {
      const lock = await tx.execute(sql`UPDATE option_ledger SET status='settled', updated_at=now(),
        settlement=${JSON.stringify({ ...result, entry, exit, reportedCommission: p.commission ?? null })}::jsonb
        WHERE id=${row.id} AND status IN ('open','sell_pending') AND contract_id=${t.contract} RETURNING id`);
      if (!lock.rows.length) return;
      const done = await tx.execute(sql`UPDATE trades SET status='closed', pnl=${result.pnl / 100},
        entry_price=${entry}, size=${result.cost/100}, exit_ts=to_timestamp(${result.time}),
        exit_price=${exit}, current_price=${exit}, exit_reason=${row.reason || "broker_" + result.status}
        WHERE id=${row.trade_id} AND broker_trade_id=${t.contract} AND mode=${row.mode} AND status='open' RETURNING id`);
      check(done.rows.length === 1, "Local position mismatch");
      const capital = await tx.execute(sql`UPDATE platform_state SET value=(value::numeric + ${result.pnl}::numeric/100)::text,
        updated_at=now() WHERE key=${row.mode + "_capital"} RETURNING key`);
      check(capital.rows.length === 1, "Missing capital record");
    });
    return "settled";
  }
  check(String(p.is_sold) === "0" && p.status === "open", "Unknown broker state");
  const cash = verifyOpenCash(t, await client.movements(row.purchase.time - 60));
  check(cash.purchase.time === row.purchase.time, "Broker purchase time mismatch");
  const mark = String(p.is_valid_to_sell) === "1" ? brokerMark(p) : null;
  await pool.query("UPDATE trades SET pnl=$1, current_price=$2, entry_price=coalesce($3,entry_price) WHERE id=$4 AND mode=$5 AND status='open' AND broker_trade_id=$6",
    [mark ? (mark.pnl - cash.fees) / 100 : null, positive(p.current_spot), positive(p.entry_spot ?? p.entry_tick), row.trade_id, row.mode, t.contract]);
  check(mark, "Early sale unavailable. Recheck on next reconciliation.");
  if (!requestExit || row.status !== "open") return row.status;
  check(allowed(row.mode), "Broker orders disabled");
  // Persist intent before the network call. A second process cannot also submit a sell.
  const claim = await pool.query("UPDATE option_ledger SET status='sell_pending', reason=$2, updated_at=now() WHERE id=$1 AND status='open' RETURNING id", [row.id, requestExit]);
  if (!claim.rows.length) return "sell_pending";
  const receipt = await client.sellContract(row.contract_id);
  if (!receipt) {
    await pool.query("UPDATE option_ledger SET status='open', reason=NULL, updated_at=now() WHERE id=$1 AND status='sell_pending' AND sale IS NULL", [row.id]);
    return "open";
  }
  await pool.query("UPDATE option_ledger SET sale=$2,updated_at=now() WHERE id=$1 AND status='sell_pending'", [row.id, receipt]);
  // A sell response is a receipt, not a statement. Reconciliation posts the P&L.
  return "sell_pending";
}

export async function reconcileMode(mode: Mode) {
  const { client, login } = await connected(mode);
  const records = await pool.query<Ledger>("SELECT * FROM option_ledger WHERE mode=$1 AND status IN ('buy_pending','open','sell_pending') ORDER BY id", [mode]);
  const expected = new Set<string>();
  let blocked = false;
  for (const row of records.rows) {
    if (row.status === "buy_pending" || row.account_ref !== login) { blocked = true; continue; }
    try {
      const state = await inspect(row, client);
      if (state !== "settled") expected.add(row.contract_id);
      if (state === "sell_pending") blocked = true;
    } catch { blocked = true; }
  }
  const portfolio = await client.getPortfolio();
  check(portfolio, "Portfolio unavailable");
  const remote = portfolio.contracts.map(c => id(c.contract_id));
  const local = await pool.query("SELECT broker_trade_id FROM trades WHERE mode=$1 AND status='open'", [mode]);
  check(!blocked && remote.length === expected.size && local.rows.length === expected.size &&
    remote.every(k => expected.has(k)) && local.rows.every(r => expected.has(r.broker_trade_id)) &&
    new Set(remote).size === remote.length && new Set(local.rows.map(r=>r.broker_trade_id)).size === local.rows.length,
    "Unresolved contract or unmatched broker exposure");
  return { client, login };
}

// Only run for an explicitly enabled virtual account. Re-quote the actual stake before submitting.
export async function preflightOptions(symbol: string) {
  check(allowed("demo") && supportsOption(symbol), "Unsupported broker option");
  const { client } = await reconcileMode("demo");
  const balance = await client.getAccountBalance();
  check(balance?.currency === "USD", "Quote currency mismatch");
  const stake = Math.min(300, Math.floor(cents(balance.balance) / 200)) / 100;
  check(stake > 0, "No premium within risk budget");
  for (const side of ["CALL","PUT"] as const) {
    const quote = await client.optionQuote(symbol, side, stake);
    check(quote.symbol === symbol && quote.type === side, "Unexpected option series");
  }
}

export async function enterOption(mode: Mode, entry: Entry): Promise<number | null> {
  check(supportsOption(entry.symbol) && allowed(mode) && mode === "demo" && entry.mode === mode && !!entry.serviceCandidateId, "Broker entry disabled or untracked");
  const { client, login } = await reconcileMode(mode);
  const balance = await client.getAccountBalance();
  check(balance?.currency === "USD" && cents(entry.size) > 0 && cents(entry.size) * 200 <= cents(balance.balance),
    "Option premium exceeds 0.5% risk limit");
  check(entry.side === "buy" || entry.side === "sell", "Invalid direction");
  const q = await client.optionQuote(entry.symbol, entry.side === "buy" ? "CALL" : "PUT", entry.size);
  check(q.symbol === entry.symbol, "Unexpected option symbol");
  const claim = await pool.query(`INSERT INTO option_ledger (mode, account_ref, candidate, quote, status)
    SELECT $1,$2,$3,$4,'buy_pending'
    WHERE EXISTS (SELECT 1 FROM platform_state WHERE key='kill_switch' AND value='false')
      AND EXISTS (SELECT 1 FROM platform_state WHERE key='demo_mode_active' AND value='true')
      AND NOT EXISTS (SELECT 1 FROM option_ledger WHERE mode=$1 AND status IN ('buy_pending','sell_pending'))
    ON CONFLICT DO NOTHING RETURNING id`, [mode, login, entry.serviceCandidateId, q]);
  if (!claim.rows.length) return null;
  const key = claim.rows[0].id;
  const fill = await client.buyContract(q);
  if (!fill) {
    await pool.query("UPDATE option_ledger SET status='rejected', updated_at=now() WHERE id=$1", [key]);
    return null;
  }
  // Never replay a buy after a lost acknowledgement. Keep the receipt even if local insertion fails.
  await pool.query("UPDATE option_ledger SET purchase=$2,contract_id=$3,updated_at=now() WHERE id=$1", [key,fill,fill.contract]);
  return db.transaction(async tx => {
    const [saved] = await tx.insert(tradesTable).values({ ...entry, brokerTradeId: fill.contract,
      entryTs: new Date(fill.time * 1000), size: fill.cost / 100, status:"open", mode, pnl: null,
      entryPrice: q.spot, peakPrice: q.spot, currentPrice: q.spot }).returning();
    const linked = await tx.execute(sql`UPDATE option_ledger SET status='open',trade_id=${saved.id},updated_at=now()
      WHERE id=${key} AND status='buy_pending' RETURNING id`);
    check(linked.rows.length === 1, "Missing order intent");
    return saved.id;
  });
}

export async function requestOptionExit(tradeId: number, mode: Mode, reason: string) {
  const result = await pool.query<Ledger>("SELECT * FROM option_ledger WHERE trade_id=$1 AND mode=$2 AND status IN ('open','sell_pending')", [tradeId,mode]);
  check(result.rows.length === 1, "No unique broker record");
  const { client } = await connected(mode);
  return inspect(result.rows[0], client, reason);
}

let busy = false;
export async function reconcileOutstanding() {
  if (busy) return;
  busy = true;
  try {
    const modes = await pool.query(`SELECT mode FROM option_ledger WHERE status IN ('buy_pending','open','sell_pending')
      UNION SELECT mode FROM trades WHERE status='open' AND mode IN ('demo','real')`);
    for (const { mode } of modes.rows) {
      try { await reconcileMode(mode); }
      catch {
        await pool.query("UPDATE trades SET pnl=NULL WHERE mode=$1 AND status='open'", [mode]);
        console.warn("[Ledger] Unresolved broker exposure. Entries remain blocked until reconciled.", mode);
      }
    }
  } finally { busy = false; }
}
