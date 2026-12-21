export const PUBLIC_MARKET_URL = "wss://api.derivws.com/trading/v1/options/ws/public";

// A public socket is never authenticated, even when the operator has saved tokens.
const fields = new Set(["active_symbols", "ticks", "subscribe", "ticks_history", "end",
  "count", "style", "granularity", "forget", "start", "adjust_start_time"]);
export function publicRequest(payload: object) {
  return Object.keys(payload).every(key => fields.has(key)) &&
    ["active_symbols", "ticks", "ticks_history", "forget"].some(key => Object.hasOwn(payload, key));
}

export function normalizeSymbol(row: Record<string, unknown>) {
  const symbol = String(row.underlying_symbol ?? row.symbol ?? "");
  return {
    symbol,
    display_name: String(row.underlying_symbol_name ?? row.display_name ?? symbol),
    market_display_name: String(row.market_display_name ?? row.market_name ?? row.market ?? ""),
  };
}

export function parseMarketTick(data: any, expected: string, now = Date.now()) {
  if (data?.error) throw new Error(String(data.error.message ?? data.error.code ?? "Subscription rejected"));
  const tick = data?.tick;
  const symbol = tick?.symbol ?? tick?.underlying_symbol;
  const epoch = Number(tick?.epoch);
  const quote = Number(tick?.quote);
  if (symbol !== expected || !Number.isSafeInteger(epoch) || Math.abs(now - epoch * 1000) > 120000 ||
      !Number.isFinite(quote) || quote <= 0) throw new Error("Missing, stale or mismatched tick for " + expected);
  return { symbol: expected, epoch, quote };
}

export function closedBars(rows: unknown, seconds: number, now: number) {
  if (!Array.isArray(rows)) return [];
  return rows.map(row => ({
    epoch: Number(row?.epoch), open: Number(row?.open), high: Number(row?.high),
    low: Number(row?.low), close: Number(row?.close),
  })).filter(c => Number.isSafeInteger(c.epoch) && c.epoch > 0 && c.epoch % seconds === 0 &&
    c.epoch + seconds <= now && [c.open,c.high,c.low,c.close].every(n => Number.isFinite(n) && n > 0) &&
    c.low <= Math.min(c.open,c.close) && c.high >= Math.max(c.open,c.close));
}
