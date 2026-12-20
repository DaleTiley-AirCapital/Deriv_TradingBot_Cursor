// Fixed-payout USD options only. Quote prices are not spot prices.
// Keep all calculations in safe integer cents and reject unsupported precision.
export type Mode = "demo" | "real";
export type Row = Record<string, unknown>;
export function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}
export function cents(value: unknown): number {
  check(typeof value === "number" || typeof value === "string", "Missing USD amount");
  const match = /^(-?)(\d+)(?:\.(\d{1,2})0*)?$/.exec(String(value));
  check(match, "Invalid USD amount or precision");
  const amount = Number(match[2]) * 100 + Number((match[3] ?? "").padEnd(2, "0"));
  check(Number.isSafeInteger(amount), "Amount outside safe range");
  return match[1] ? -amount : amount;
}
export function id(value: unknown): string {
  check((typeof value === "string" || typeof value === "number") && /^[1-9]\d*$/.test(String(value))
    && Number.isSafeInteger(Number(value)), "Invalid broker ID");
  return String(value);
}
export function epoch(value: unknown): number {
  const t = Number(id(value));
  check(t >= 946684800 && t < 4102444800, "Invalid broker timestamp");
  return t;
}
export function account(auth: Row | null, mode: Mode): string {
  check(auth && typeof auth.loginid === "string" && auth.loginid.length > 0 &&
    String(auth.is_virtual) === (mode === "demo" ? "1" : "0") && auth.currency === "USD", "Account type or currency mismatch");
  return auth.loginid;
}
export function allowed(mode: string, env: NodeJS.ProcessEnv = process.env) {
  return mode === "demo" && env.DERIV_RESEARCH_ONLY === "false" && env.DERIV_DEMO_ORDERS === "true";
}
// Public catalogue checked 2026-12-20. New symbols require separate product validation.
export function supportsOption(symbol: string) {
  return symbol === "R_75" || symbol === "R_100";
}
function seconds(duration: unknown) {
  const d = /^(\d+)([smhd])$/.exec(String(duration));
  if (!d) return NaN;
  const units: Record<string,number> = { s: 1, m: 60, h: 3600, d: 86400 };
  return Number(d[1]) * units[d[2]];
}
export function proposalRequest(available: Row[], symbol: string, type: "CALL" | "PUT", amount: number) {
  const stake = cents(amount);
  check(stake > 0 && supportsOption(symbol) && ["CALL","PUT"].includes(type), "Invalid option request");
  check(available.some(c => c.contract_type === type &&
    (c.underlying_symbol ?? c.underlying ?? symbol) === symbol &&
    seconds(c.min_contract_duration) <= 432000 && seconds(c.max_contract_duration) >= 432000 &&
    (c.min_stake == null || Number(c.min_stake) <= amount) &&
    (c.max_stake == null || Number(c.max_stake) >= amount)), "Five-day option unavailable");
  // The authenticated v3 adapter uses the legacy symbol field.
  return { proposal: 1, symbol, contract_type: type, currency: "USD", amount: stake / 100,
    basis: "stake", duration: 5, duration_unit: "d" };
}
export function validateQuote(q: Row, amount: number, now: number) {
  check(typeof q.id === "string" && q.id.length > 0 && cents(q.ask_price) === cents(amount)
    && cents(q.payout) > cents(q.ask_price) && Number.isFinite(Number(q.spot)) && Number(q.spot)>0, "Invalid option quote");
  const age = now - epoch(q.spot_time);
  check(age >= -2 && age <= 15, "Stale quote");
  // Deriv's five-day synthetic options expire at the end of UTC day +5.
  const dayEnd = (Math.floor(epoch(q.spot_time) / 86400) + 6) * 86400 - 1;
  check(epoch(q.date_expiry) === dayEnd && dayEnd > now, "Unexpected expiry");
  return { id: q.id, ask: cents(q.ask_price), payout: cents(q.payout), spot: Number(q.spot),
    timestamp: epoch(q.spot_time), expiry: epoch(q.date_expiry) };
}
export type Ticket = { contract: string; buyId: string; cost: number; symbol: string; type: string };
export function validatePosition(ticket: Ticket, position: Row) {
  check(id(position.contract_id) === ticket.contract && position.currency === "USD" &&
    (position.underlying_symbol ?? position.underlying) === ticket.symbol &&
    position.contract_type === ticket.type && ["CALL","PUT"].includes(ticket.type) &&
    ticket.cost > 0 && cents(position.buy_price) === ticket.cost, "Contract identity or price mismatch");
  const ids = position.transaction_ids as Row;
  check(ids && id(ids.buy) === ticket.buyId, "Buy transaction mismatch");
  return ids;
}
export function brokerMark(position: Row) {
  check(String(position.is_sold) === "0" && String(position.is_valid_to_sell) === "1"
    && position.currency === "USD", "No executable resale quote");
  const bid = cents(position.bid_price);
  const cost = cents(position.buy_price);
  check(bid >= 0 && cost > 0, "Invalid resale quote");
  return { bid, cost, pnl: bid - cost };
}
export function matchPurchase(ticket: Ticket, statement: Row[]) {
  const entries = new Map<string, { action: string; amount: number; time: number }>();
  for (const item of statement) {
    if (String(item.contract_id) !== ticket.contract) continue;
    const tx = id(item.transaction_id);
    const entry = { action: String(item.action_type), amount: cents(item.amount), time: epoch(item.transaction_time) };
    const prev = entries.get(tx);
    check(!prev || (prev.amount === entry.amount && prev.time === entry.time && prev.action === entry.action),
      "Conflicting transaction replay");
    entries.set(tx, entry);
  }
  const purchase = entries.get(ticket.buyId);
  check(purchase?.action === "buy" && purchase.amount === -ticket.cost, "Unmatched purchase");
  return { entries, purchase };
}
export function verifyOpenCash(ticket: Ticket, statement: Row[]) {
  const { entries, purchase } = matchPurchase(ticket, statement);
  let fees = 0;
  for (const [key, entry] of entries) {
    if (key === ticket.buyId) continue;
    check(["fee", "commission"].includes(entry.action) && entry.amount <= 0, "Unresolved movement on open position");
    fees -= entry.amount;
  }
  check(Number.isSafeInteger(fees), "Invalid charges");
  return { purchase, fees };
}
export function settlement(ticket: Ticket, position: Row, statement: Row[]) {
  const ids = validatePosition(ticket, position);
  check(String(position.is_sold) === "1" && ["sold","won","lost"].includes(String(position.status)), "Settlement not final");
  const { entries, purchase } = matchPurchase(ticket, statement);
  const sellId = id(ids.sell);
  const sale = entries.get(sellId);
  check(sale?.action === "sell" && sale.amount >= 0 && sale.amount === cents(position.sell_price) &&
        sale.time >= purchase.time, "Unmatched sale");
  // Embedded commissions are already in the cash movements. Unclassified adjustments
  // need manual review, never silently book them as profits or double-charge fees.
  let fees = 0;
  for (const [key, entry] of entries) {
    if (key === ticket.buyId || key === sellId) continue;
    check(["fee", "commission"].includes(entry.action) && entry.amount <= 0, "Unclassified broker movement");
    fees -= entry.amount;
  }
  const pnl = sale.amount - ticket.cost - fees;
  check(Number.isSafeInteger(pnl), "Invalid net settlement");
  if (position.profit != null) check([pnl, sale.amount-ticket.cost].includes(cents(position.profit)), "Profit mismatch");
  return { sellId, sold: sale.amount, cost: ticket.cost, fees, pnl, time: sale.time,
    status: String(position.status), transactions: Array.from(entries, ([transactionId, data]) => ({ transactionId, ...data })) };
}
