import { account, allowed, brokerMark, cents, check, epoch, id, proposalRequest, validateQuote, type Row } from "../core/optionAccounting.js";
import WebSocket from "ws";
import { db, ticksTable, candlesTable, spikeEventsTable, platformStateTable } from "@workspace/db";
import { eq, and, count, sql } from "drizzle-orm";
import { createDecipheriv, scryptSync } from "crypto";
import { recordTick, validateActiveSymbols, markSymbolError, getAllSymbolStatuses, getApiSymbol, isSymbolStreamingDisabled, enableSymbolStreaming, disableSymbolStreaming } from "./symbolValidator.js";
import { closedBars, parseMarketTick, publicRequest, PUBLIC_MARKET_URL } from "./publicMarket.js";

const DERIV_WS_URL = "wss://ws.derivws.com/websockets/v3?app_id=1089";

export const V1_DEFAULT_SYMBOLS = [
  "BOOM1000", "CRASH1000", "BOOM900", "CRASH900",
  "BOOM600", "CRASH600", "BOOM500", "CRASH500",
  "BOOM300", "CRASH300",
  "R_75", "R_100",
];

export const ACTIVE_TRADING_SYMBOLS = [
  "CRASH300", "BOOM300",
  "R_75", "R_100",
];

export const RESEARCH_ONLY_SYMBOLS = [
  "R_10", "R_25", "R_50",
  "RDBULL", "RDBEAR",
  "JD10", "JD25", "JD50", "JD75", "JD100",
  "stpRNG", "stpRNG2", "stpRNG3", "stpRNG5",
  "RB100", "RB200",
];

export const ALL_SYMBOLS = [...V1_DEFAULT_SYMBOLS, ...RESEARCH_ONLY_SYMBOLS];

export type TradingMode = "paper" | "demo" | "real";

export interface BackfillSymbolProgress {
  symbol: string;
  phase: string;
  pct: number;
  candles: number;
  ticks: number;
  oldestDate?: string;
}

const TIMEFRAMES: Record<string, number> = {
  "1m": 60,
  "5m": 300,
  "15m": 900,
  "1h": 3600,
  "2h": 7200,
  "4h": 14400,
  "8h": 28800,
  "12h": 43200,
  "1d": 86400,
  "2d": 172800,
  "4d": 345600,
  "7d": 604800,
  "15d": 1296000,
  "30d": 2592000,
};

interface DerivTick {
  epoch: number;
  quote: number;
  symbol: string;
}

interface DerivCandle {
  epoch: number;
  open: number;
  high: number;
  low: number;
  close: number;
}

interface DerivTickHistory {
  prices: number[];
  times: number[];
}

interface AccountBalanceResponse {
  balance: {
    balance: number;
    currency: string;
    loginid: string;
  };
  error?: { message: string; code: string };
}

interface ProposalResponse {
  proposal: {
    id: string;
    ask_price: number;
    spot: number;
    spot_time: number;
  };
  error?: { message: string; code: string };
}

const symbolState: Record<string, {
  lastTickPrice: number | null;
  tickChanges: number[];
  ticksSinceLastSpike: number;
  openCandles: Record<string, { open: number; high: number; low: number; close: number; openTs: number; tickCount: number }>;
}> = {};

function getSymbolState(symbol: string) {
  if (!symbolState[symbol]) {
    symbolState[symbol] = {
      lastTickPrice: null,
      tickChanges: [],
      ticksSinceLastSpike: 0,
      openCandles: {},
    };
  }
  return symbolState[symbol];
}

async function detectAndStoreSpike(symbol: string, quote: number, epochTs: number) {
  const state = getSymbolState(symbol);

  if (state.lastTickPrice === null) {
    state.lastTickPrice = quote;
    return;
  }

  const change = Math.abs(quote - state.lastTickPrice);
  state.tickChanges.push(change);
  state.ticksSinceLastSpike++;

  if (state.tickChanges.length > 500) {
    state.tickChanges.shift();
  }

  if (state.tickChanges.length >= 50) {
    const mean = state.tickChanges.reduce((a, b) => a + b, 0) / state.tickChanges.length;
    const variance = state.tickChanges.reduce((a, b) => a + (b - mean) ** 2, 0) / state.tickChanges.length;
    const stdDev = Math.sqrt(variance);

    const zScore = stdDev > 0 ? (change - mean) / stdDev : 0;

    if (zScore > 4.0) {
      const direction = quote > state.lastTickPrice ? "up" : "down";
      const prevSpikeTicks = state.ticksSinceLastSpike;

      console.log(`[Deriv] SPIKE detected on ${symbol}: ${direction} by ${change.toFixed(4)} (z=${zScore.toFixed(2)}) after ${prevSpikeTicks} ticks`);

      await db.insert(spikeEventsTable).values({
        symbol,
        eventTs: epochTs,
        direction,
        spikeSize: change,
        ticksSincePreviousSpike: prevSpikeTicks,
      });

      state.ticksSinceLastSpike = 0;
    }
  }

  state.lastTickPrice = quote;
}

async function updateOpenCandles(symbol: string, quote: number, epochTs: number) {
  const state = getSymbolState(symbol);

  for (const [tf, seconds] of Object.entries(TIMEFRAMES)) {
    const candleOpenTs = Math.floor(epochTs / seconds) * seconds;
    const key = `${tf}:${candleOpenTs}`;
    const prevKey = Object.keys(state.openCandles).find(k => k.startsWith(`${tf}:`) && k !== key);

    if (!state.openCandles[key]) {
      if (prevKey && state.openCandles[prevKey]) {
        const prev = state.openCandles[prevKey];
        const prevOpenTs = parseInt(prevKey.split(":")[1]);
        try {
          await db.insert(candlesTable).values({
            symbol,
            timeframe:      tf,
            openTs:         prevOpenTs,
            closeTs:        prevOpenTs + seconds,
            open:           prev.open,
            high:           prev.high,
            low:            prev.low,
            close:          prev.close,
            tickCount:      prev.tickCount,
            source:         "live",
            isInterpolated: false,
          }).onConflictDoNothing();
        } catch {
          // ignore duplicate
        }
        delete state.openCandles[prevKey];
      }

      state.openCandles[key] = {
        open: quote,
        high: quote,
        low: quote,
        close: quote,
        openTs: candleOpenTs,
        tickCount: 1,
      };
    } else {
      const c = state.openCandles[key];
      c.high = Math.max(c.high, quote);
      c.low = Math.min(c.low, quote);
      c.close = quote;
      c.tickCount++;
    }
  }
}

class DerivClient {
  private ws: WebSocket | null = null;
  private apiToken: string | null;
  private connecting: Promise<void> | null = null;
  private _authorized = false;
  get isAuthorized(): boolean { return this._authorized; }
  private desired = new Set<string>();
  private subscriptions = new Map<string, string>();
  private maintenance: ReturnType<typeof setInterval> | null = null;
  private queue = Promise.resolve();
  private lastMinute = new Map<string, number>();
  private nextHealthLog = 0;
  private pendingRequests = new Map<string, { resolve: (data: unknown) => void; reject: (error: Error) => void }>();
  private reqId = 1;
  private latestQuotes: Map<string, number> = new Map();
  public apiToConfiguredMap: Map<string, string> = new Map();

  constructor(apiToken: string | null) {
    this.apiToken = apiToken;
  }

  private nextReqId(): number {
    return this.reqId++;
  }

  connect(): Promise<void> {
    if (this.connecting) return this.connecting;
    if (this.ws?.readyState === WebSocket.OPEN && (this.apiToken === null || this._authorized)) {
      return Promise.resolve();
    }
    const market = this.apiToken === null;
    this.connecting = new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(market ? PUBLIC_MARKET_URL : DERIV_WS_URL, { handshakeTimeout: 12000 });
      this.ws = ws;
      ws.on("open", () => {
        if (market) { resolve(); return; }
        this.authorize().then(resolve, err => { ws.terminate(); reject(err); });
      });
      ws.on("message", raw => {
        if (this.ws !== ws) return;
        try { this.handleMessage(JSON.parse(raw.toString())); }
        catch { console.warn("[Deriv] Invalid socket message"); }
      });
      ws.on("error", err => {
        reject(err);
        console.warn(market ? "[Market] Socket error" : "[Deriv] Account socket error", err.message);
      });
      ws.on("close", () => {
        const reason = new Error("Deriv disconnected");
        reject(reason);
        if (this.ws !== ws) return;
        this.ws = null;
        this._authorized = false;
        this.authData = null;
        for (const request of this.pendingRequests.values()) request.reject(reason);
        for (const symbol of this.subscriptions.keys()) markSymbolError(symbol, "Disconnected, retrying");
        this.subscriptions.clear();
        this.latestQuotes.clear();
        this.lastMinute.clear();
      });
    }).finally(() => { this.connecting = null; });
    return this.connecting;
  }

  async marketRequest(payload: object): Promise<Record<string, unknown>> {
    if (this.apiToken !== null || !publicRequest(payload)) throw new Error("Expected a public data request");
    await this.connect();
    return await this.send(payload) as Record<string, unknown>;
  }

  private send(payload: object): Promise<unknown> {
    if (this.apiToken === null && !publicRequest(payload)) return Promise.reject(new Error("Public data only"));
    // Railway research instances can collect quotes but must never change a broker position.
    if ((!allowed("demo") || !this._authorized || String(this.authData?.is_virtual) !== "1") &&
        ["buy", "buy_contract_for_multiple_accounts", "sell", "sell_contract_for_multiple_accounts",
         "contract_update", "cancel", "sell_expired"].some(key => Object.hasOwn(payload, key))) {
      return Promise.reject(new Error("Broker orders disabled on this research deployment"));
    }
    return new Promise((resolve, reject) => {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
        reject(new Error("WebSocket not connected"));
        return;
      }

      const reqId = this.nextReqId();
      const message = { ...payload, req_id: reqId };
      const key = String(reqId);
      const done = () => { clearTimeout(timer); this.pendingRequests.delete(key); };
      const timer = setTimeout(() => {
        done();
        reject(new Error("Deriv request timed out"));
      }, this.apiToken === null ? 12000 : 30000);
      this.pendingRequests.set(key, {
        resolve: data => { done(); resolve(data); },
        reject: err => { done(); reject(err); },
      });
      this.ws.send(JSON.stringify(message), err => {
        if (err) { done(); reject(err); }
      });
    });
  }

  private handleMessage(data: Record<string, unknown>) {
    const pending = this.pendingRequests.get(String(data.req_id));
    if (pending) {
      pending.resolve(data);
      return; // First tick is checked and persisted by subscribe().
    }
    if (this.apiToken !== null || !data.tick) return;
    const id = (data.subscription as { id?: string } | undefined)?.id;
    if (!id) return;
    for (const [symbol, sub] of this.subscriptions) {
      if (id !== sub || !this.desired.has(symbol)) continue;
      const tick = parseMarketTick(data, getApiSymbol(symbol));
      this.processTick(tick).catch(err => {
        markSymbolError(symbol, "Tick storage failed");
        console.error("[Market] Tick storage failed", symbol, err instanceof Error ? err.message : "DB error");
      });
      break;
    }
  }

  private async processTick(tick: DerivTick) {
    const apiSymbol = tick.symbol;
    const configuredSymbol = this.apiToConfiguredMap.get(apiSymbol) || apiSymbol;
    const { epoch, quote } = tick;
    if (isSymbolStreamingDisabled(configuredSymbol)) return;

    await db.insert(ticksTable).values({
      symbol: configuredSymbol,
      epochTs: epoch,
      quote,
    }).onConflictDoNothing();

    if (isSymbolStreamingDisabled(configuredSymbol)) return;
    recordTick(configuredSymbol, quote, epoch);
    this.latestQuotes.set(configuredSymbol, quote);
    await detectAndStoreSpike(configuredSymbol, quote, epoch);
  }

  // Fetch completed broker bars even with the trading scheduler paused.
  async syncLatestClosed1mFromApi(configuredSymbol: string, count = 4): Promise<number> {
    return this.syncClosedBars(configuredSymbol, 60, count);
  }

  private async syncClosedBars(configuredSymbol: string, seconds: number, count: number) {
    if (isSymbolStreamingDisabled(configuredSymbol)) return 0;
    const apiSymbol = (await validateActiveSymbols()).get(configuredSymbol)?.apiSymbol;
    if (!apiSymbol) throw new Error("Unknown symbol " + configuredSymbol);
    const result = await this.marketRequest({
      ticks_history: apiSymbol, style: "candles", granularity: seconds, count, end: "latest",
    });
    const closed = closedBars(result.candles, seconds, Math.floor(Date.now() / 1000));
    if (closed.length === 0) throw new Error("No completed bars for " + apiSymbol);
    if (isSymbolStreamingDisabled(configuredSymbol)) return 0;
    const values = closed.map((c) => ({
      symbol: configuredSymbol,
      timeframe: seconds === 60 ? "1m" : "5m",
      openTs: c.epoch,
      closeTs: c.epoch + seconds,
      open: c.open,
      high: c.high,
      low: c.low,
      close: c.close,
      tickCount: 0,
      source: "live_api",
      isInterpolated: false,
    }));

    await db.insert(candlesTable).values(values).onConflictDoUpdate({
      target: [candlesTable.symbol, candlesTable.timeframe, candlesTable.openTs],
      set: {
        closeTs: sql`excluded.close_ts`,
        open: sql`excluded.open`,
        high: sql`excluded.high`,
        low: sql`excluded.low`,
        close: sql`excluded.close`,
        tickCount: sql`excluded.tick_count`,
        source: sql`excluded.source`,
        isInterpolated: sql`excluded.is_interpolated`,
      },
    });

    return values.length;
  }

  public authData: Record<string, unknown> | null = null;

  private async authorize(): Promise<void> {
    const response = await this.send({ authorize: this.apiToken }) as Record<string, unknown>;
    if (response.error) {
      const err = response.error as Record<string, unknown>;
      throw new Error(`Deriv auth failed: ${err.message}`);
    }
    this._authorized = true;
    this.authData = (response.authorize || null) as Record<string, unknown> | null;
    console.log("[Deriv] Authorized successfully.");
  }

  async getTickHistory(symbol: string, count = 5000): Promise<DerivTickHistory | null> {
    if (!this._authorized) throw new Error("Not authorized");
    console.log(`[Deriv] Fetching ${count} historical ticks for ${symbol}...`);
    const response = await this.send({
      ticks_history: symbol,
      count,
      end: "latest",
      style: "ticks",
    }) as Record<string, unknown>;

    if (response.error) {
      const err = response.error as Record<string, unknown>;
      console.error(`[Deriv] Tick history error for ${symbol}:`, err.message);
      return null;
    }

    return response.history as DerivTickHistory;
  }

  async getCandleHistoryWithEnd(symbol: string, granularity: number, count = 5000, endEpoch?: number, silent = false): Promise<DerivCandle[] | null> {
    if (!this._authorized) throw new Error("Not authorized");
    const tf = Object.entries(TIMEFRAMES).find(([, s]) => s === granularity)?.[0] || `${granularity}s`;
    if (!silent) {
      const endLabel = endEpoch ? new Date(endEpoch * 1000).toISOString().slice(0, 10) : "latest";
      console.log(`[Deriv] Fetching ${count} candles (${tf}) for ${symbol} ending ${endLabel}...`);
    }
    const response = await this.send({
      ticks_history: symbol,
      count,
      end: endEpoch ?? "latest",
      style: "candles",
      granularity,
    }) as Record<string, unknown>;

    if (response.error) {
      const err = response.error as Record<string, unknown>;
      console.error(`[Deriv] Candle history error for ${symbol}:`, err.message);
      return null;
    }

    return response.candles as DerivCandle[];
  }

  async getCandleHistory(symbol: string, granularity: number, count = 1000): Promise<DerivCandle[] | null> {
    if (!this._authorized) throw new Error("Not authorized");
    const tf = Object.entries(TIMEFRAMES).find(([, s]) => s === granularity)?.[0] || `${granularity}s`;
    console.log(`[Deriv] Fetching ${count} candles (${tf}) for ${symbol}...`);
    const response = await this.send({
      ticks_history: symbol,
      count,
      end: "latest",
      style: "candles",
      granularity,
    }) as Record<string, unknown>;

    if (response.error) {
      const err = response.error as Record<string, unknown>;
      console.error(`[Deriv] Candle history error for ${symbol}:`, err.message);
      return null;
    }

    return response.candles as DerivCandle[];
  }

  async getAccountBalance(): Promise<{ balance: number; currency: string } | null> {
    if (!this._authorized) throw new Error("Not authorized");
    const response = await this.send({ balance: 1 }) as AccountBalanceResponse;
    if (response.error) {
      console.error("[Deriv] Balance error:", response.error.message);
      return null;
    }
    return { balance: cents(response.balance.balance) / 100, currency: response.balance.currency };
  }

  async getPortfolio(): Promise<{ contracts: Array<{ contract_id: number; buy_price: number; payout: number; symbol: string; contract_type: string; currency: string }> } | null> {
    if (!this._authorized) throw new Error("Not authorized");
    const response = await this.send({ portfolio: 1 }) as Record<string, unknown>;
    if ((response as Record<string, unknown>).error) {
      console.error("[Deriv] Portfolio error:", ((response as Record<string, unknown>).error as Record<string, string>).message);
      return null;
    }
    const portfolio = (response as Record<string, unknown>).portfolio as Record<string, unknown>;
    check(Array.isArray(portfolio?.contracts), "Missing account portfolio");
    const contracts = (portfolio.contracts) as Array<{ contract_id: number; buy_price: number; payout: number; symbol: string; contract_type: string; currency: string }>;
    return { contracts };
  }

  async getOpenContractPnl() {
    const portfolio = await this.getPortfolio();
    check(portfolio, "Portfolio unavailable");
    let cost = 0, bids = 0;
    for (const contract of portfolio.contracts) {
      const p = await this.contractSnapshot(id(contract.contract_id));
      check(["CALL","PUT"].includes(String(p.contract_type)), "Unsupported contract in account");
      const value = brokerMark(p);
      cost += value.cost;
      bids += value.bid;
    }
    return { totalBuyPrice: cost / 100, resaleValue: bids / 100, unrealizedPnl: (bids - cost) / 100 };
  }

  async contractSnapshot(contract: string): Promise<Row> {
    check(this._authorized, "Disconnected");
    const r = await this.send({ proposal_open_contract: 1, contract_id: Number(id(contract)) }) as Row;
    const p = r.proposal_open_contract as Row;
    check(!r.error && p && id(p.contract_id) === contract, "Broker contract unavailable");
    return p;
  }

  async movements(from: number): Promise<Row[]> {
    const result: Row[] = [];
    const until = Math.floor(Date.now()/1000);
    for (let offset = 0; offset < 5000; offset += 500) {
      const r = await this.send({ statement: 1, limit: 500, offset, date_from: epoch(from), date_to: until }) as Row;
      const rows = (r.statement as Row)?.transactions;
      check(!r.error && Array.isArray(rows), "Statement unavailable");
      result.push(...rows);
      if (rows.length < 500) return result;
    }
    throw new Error("Statement window exceeded, review required");
  }

  async optionQuote(symbol: string, type: "CALL" | "PUT", stake: number) {
    check(this._authorized, "Disconnected");
    const apiSymbol = getApiSymbol(symbol);
    const result = await this.send({ contracts_for: apiSymbol }) as Row;
    const available = (result.contracts_for as Row)?.available;
    check(!result.error && Array.isArray(available), "No broker catalogue");
    const request = proposalRequest(available, apiSymbol, type, stake);
    const quote = await this.send(request) as Row;
    check(!quote.error && quote.proposal, "Quote unavailable");
    return { ...validateQuote(quote.proposal as Row, stake, Math.floor(Date.now()/1000)), type, symbol: apiSymbol };
  }

  async getSpotPrice(symbol: string): Promise<number | null> {
    const cached = this.latestQuotes.get(symbol);
    if (cached) return cached;
    if (!this._authorized) throw new Error("Not authorized");
    const response = await this.send({
      proposal: 1,
      amount: 1,
      basis: "stake",
      contract_type: "CALL",
      currency: "USD",
      duration: 1,
      duration_unit: "m",
      symbol,
    }) as ProposalResponse;
    if (response.error) {
      console.error(`[Deriv] Spot price error for ${symbol}:`, response.error.message);
      return null;
    }
    const spot = response.proposal.spot;
    this.latestQuotes.set(symbol, spot);
    return spot;
  }

  async buyContract(quote: { id: string; ask: number; timestamp: number }) {
    check(allowed("demo") && this._authorized && account(this.authData, "demo"), "Orders disabled");
    check(Math.floor(Date.now()/1000)-quote.timestamp <= 15, "Quote expired before submission");
    const r = await this.send({ buy: quote.id, price: quote.ask / 100 }) as Row;
    if (r.error) return null;
    const fill = r.buy as Row;
    check(fill && cents(fill.buy_price) > 0 && cents(fill.buy_price) <= quote.ask, "Unexpected buy response");
    return { contract: id(fill.contract_id), buyId: id(fill.transaction_id), cost: cents(fill.buy_price),
      time: epoch(fill.purchase_time ?? fill.start_time), balance: cents(fill.balance_after) };
  }

  async sellContract(contract: string) {
    check(allowed("demo") && this._authorized && account(this.authData, "demo"), "Orders disabled");
    const r = await this.send({ sell: Number(id(contract)), price: 0 }) as Row;
    if (r.error) return null;
    const fill = r.sell as Row;
    check(fill && id(fill.contract_id) === contract && cents(fill.sold_for) >= 0, "Unexpected sell response");
    return { sellId: id(fill.transaction_id), proceeds: cents(fill.sold_for), balance: cents(fill.balance_after) };
  }

  getLatestQuote(symbol: string): number | null {
    return this.latestQuotes.get(symbol) ?? null;
  }

  async backfill(
    symbol: string,
    tickCount = 5000,
    onProgress?: (update: BackfillSymbolProgress) => void,
  ): Promise<{ ticks: number; candles: number }> {
    let storedTicks = 0;
    let storedCandles = 0;

    const apiSymbol = getApiSymbol(symbol);
    const YEARS_TO_BACKFILL = 3;
    const CANDLES_PER_PAGE = 5000;
    const now = Math.floor(Date.now() / 1000);
    const targetStart = now - (YEARS_TO_BACKFILL * 365.25 * 24 * 60 * 60);

    const totalExpected1m = Math.ceil((now - targetStart) / 60);
    const totalExpected5m = Math.ceil((now - targetStart) / 300);
    const totalExpectedCandles = totalExpected1m + totalExpected5m;

    const emit = (phase: string, candles: number, oldestDate?: string) => {
      if (!onProgress) return;
      const pct = Math.min(100, Math.round((candles / totalExpectedCandles) * 100));
      onProgress({ symbol, phase, pct, candles, ticks: storedTicks, oldestDate });
    };

    emit("ticks", 0);
    const history = await this.getTickHistory(apiSymbol, tickCount);
    if (history && history.prices && history.times) {
      const values = history.prices.map((price, i) => ({
        symbol,
        epochTs: history.times[i],
        quote: price,
      }));

      for (let i = 0; i < values.length; i += 500) {
        const chunk = values.slice(i, i + 500);
        await db.insert(ticksTable).values(chunk).onConflictDoNothing();
        storedTicks += chunk.length;
      }
      console.log(`[Deriv] Stored ${storedTicks} historical ticks for ${symbol}`);

      let prevPrice: number | null = null;
      const changes: number[] = [];
      let ticksSince = 0;
      for (let i = 0; i < values.length; i++) {
        const { quote: price, epochTs } = values[i];
        if (prevPrice !== null) {
          const change = Math.abs(price - prevPrice);
          changes.push(change);
          ticksSince++;
          if (changes.length >= 50) {
            const mean = changes.reduce((a, b) => a + b, 0) / changes.length;
            const variance = changes.reduce((a, b) => a + (b - mean) ** 2, 0) / changes.length;
            const stdDev = Math.sqrt(variance);
            if (stdDev > 0 && (change - mean) / stdDev > 4.0) {
              const direction = price > prevPrice ? "up" : "down";
              await db.insert(spikeEventsTable).values({
                symbol, eventTs: epochTs, direction,
                spikeSize: change, ticksSincePreviousSpike: ticksSince,
              }).onConflictDoNothing();
              ticksSince = 0;
            }
          }
          if (changes.length > 500) changes.shift();
        }
        prevPrice = price;
      }
    }

    let cumulativeCandles = 0;

    for (const [tf, granularity] of [["1m", 60], ["5m", 300]] as [string, number][]) {
      const tfExpected = tf === "1m" ? totalExpected1m : totalExpected5m;
      const coverageResult = await db
        .select({
          cnt: count(),
          minTs: sql<number>`MIN(${candlesTable.openTs})`,
          maxTs: sql<number>`MAX(${candlesTable.openTs})`,
        })
        .from(candlesTable)
        .where(and(eq(candlesTable.symbol, symbol), eq(candlesTable.timeframe, tf)));
      const existingCnt = coverageResult[0]?.cnt ?? 0;
      const existingMinTs = coverageResult[0]?.minTs ?? 0;
      const existingMaxTs = coverageResult[0]?.maxTs ?? 0;
      const coversStart = existingMinTs > 0 && existingMinTs <= targetStart + 86400;
      const coversEnd = existingMaxTs > 0 && existingMaxTs >= now - 3600;
      const coverageRatio = tfExpected > 0 ? existingCnt / tfExpected : 0;

      if (coversStart && coversEnd && coverageRatio >= 0.85) {
        console.log(`[Deriv] Skipping ${symbol} ${tf} backfill: ${existingCnt} candles covering ${new Date(existingMinTs * 1000).toISOString().slice(0, 10)} to ${new Date(existingMaxTs * 1000).toISOString().slice(0, 10)} (${(coverageRatio * 100).toFixed(1)}%)`);
        cumulativeCandles += existingCnt;
        storedCandles += existingCnt;
        emit(`candles_${tf}`, cumulativeCandles);
        continue;
      }

      let endEpoch = now;
      let totalForTf = 0;
      let pages = 0;
      const maxPages = Math.ceil((YEARS_TO_BACKFILL * 365.25 * 24 * 60 * 60) / (granularity * CANDLES_PER_PAGE)) + 5;

      while (endEpoch > targetStart && pages < maxPages) {
        const candles = await this.getCandleHistoryWithEnd(apiSymbol, granularity, CANDLES_PER_PAGE, endEpoch, true);
        if (!candles || candles.length === 0) break;

        const values = candles.map(c => ({
          symbol,
          timeframe:      tf,
          openTs:         c.epoch,
          closeTs:        c.epoch + granularity,
          open:           c.open,
          high:           c.high,
          low:            c.low,
          close:          c.close,
          tickCount:      0,
          source:         "historical",
          isInterpolated: false,
        }));
        for (let i = 0; i < values.length; i += 500) {
          const chunk = values.slice(i, i + 500);
          await db.insert(candlesTable).values(chunk).onConflictDoNothing();
          totalForTf += chunk.length;
        }

        cumulativeCandles += values.length;
        const oldestEpoch = candles[0].epoch;
        if (oldestEpoch >= endEpoch) break;
        endEpoch = oldestEpoch - 1;
        pages++;

        if (pages % 5 === 0) {
          const oldestDate = new Date(oldestEpoch * 1000).toISOString().slice(0, 10);
          emit(`candles_${tf}`, cumulativeCandles, oldestDate);
        }

        if (pages % 20 === 0) {
          const oldestDate = new Date(oldestEpoch * 1000).toISOString().slice(0, 10);
          console.log(`[Backfill] ${symbol} ${tf}: ${totalForTf} candles so far, oldest=${oldestDate}, page ${pages}`);
        }

        await new Promise(r => setTimeout(r, 100));
      }

      const oldestStored = endEpoch > targetStart ? new Date(endEpoch * 1000).toISOString().slice(0, 10) : new Date(targetStart * 1000).toISOString().slice(0, 10);
      console.log(`[Backfill] ${symbol} ${tf}: ${totalForTf} candles total (oldest≈${oldestStored}, ${pages} pages)`);
      storedCandles += totalForTf;
    }

    emit("done", cumulativeCandles);
    return { ticks: storedTicks, candles: storedCandles };
  }

  private async subscribe(symbol: string) {
    if (this.subscriptions.has(symbol)) return;
    const api = (await validateActiveSymbols()).get(symbol)?.apiSymbol;
    if (!api) throw new Error("No active Deriv market found for " + symbol);
    const response = await this.marketRequest({ ticks: api, subscribe: 1 });
    const id = (response.subscription as {id?: string} | undefined)?.id;
    try {
      const tick = parseMarketTick(response, api);
      if (!id || this.ws?.readyState !== WebSocket.OPEN) throw new Error("Missing subscription for " + symbol);
      this.apiToConfiguredMap.set(api, symbol);
      await this.processTick(tick);
      if (this.ws?.readyState !== WebSocket.OPEN) throw new Error("Deriv disconnected");
      this.subscriptions.set(symbol, id);
      console.log("[Market] First tick stored", symbol, api, tick.epoch);
    } catch (error) {
      if (id) await this.forget(id);
      throw error;
    }
  }

  private async forget(id: string) {
    if (this.ws?.readyState !== WebSocket.OPEN) return;
    try {
      const result = await this.send({ forget: id }) as {error?: unknown};
      if (result.error) this.ws?.terminate();
    } catch { this.ws?.terminate(); }
  }

  private async unsubscribe(symbol: string) {
    const id = this.subscriptions.get(symbol);
    this.subscriptions.delete(symbol);
    this.latestQuotes.delete(symbol);
    this.lastMinute.delete(symbol);
    markSymbolError(symbol, "");
    if (id) await this.forget(id);
  }

  private serialize(work: () => Promise<void>) {
    const result = this.queue.then(work);
    this.queue = result.catch(() => {});
    return result;
  }

  private async saveSelection(changes: string[], enabled: boolean) {
    const values = [
      { key: "streaming", value: String(this.desired.size > 0) },
      { key: "streaming_symbols", value: [...this.desired].join(",") },
      ...changes.map(symbol => ({ key: "streaming_disabled_" + symbol, value: String(!enabled) })),
    ];
    await db.insert(platformStateTable).values(values).onConflictDoUpdate({
      target: platformStateTable.key, set: { value: sql`excluded.value`, updatedAt: new Date() },
    });
  }

  private runMaintenance() {
    if (this.maintenance || !this.desired.size) return;
    let busy = false;
    const cycle = async () => {
      if (busy) return;
      busy = true;
      try {
        await this.serialize(async () => {
          if (!this.desired.size) return;
          await this.connect();
          const healthy = new Set(this.getSubscribedSymbols());
          for (const symbol of this.desired) {
            if (healthy.has(symbol)) continue;
            try {
              await this.unsubscribe(symbol);
              await this.subscribe(symbol);
            } catch (err) {
              markSymbolError(symbol, err instanceof Error ? err.message : "Subscription failed");
            }
          }
        });
        const minute = Math.floor((Date.now() - 4000) / 60000);
        let updated = false;
        for (const symbol of this.getSubscribedSymbols()) {
          const last = this.lastMinute.get(symbol);
          if (last === minute) continue;
          try {
            await this.syncClosedBars(symbol, 60, 6);
            if (last === undefined || Math.floor(last / 5) !== Math.floor(minute / 5)) {
              await this.syncClosedBars(symbol, 300, 3);
            }
            if (this.desired.has(symbol)) this.lastMinute.set(symbol, minute);
            updated = true;
          } catch (err) {
            console.warn("[Market] Candle sync", symbol, err instanceof Error ? err.message : "failed");
          }
        }
        if (Date.now() >= this.nextHealthLog && this.desired.size) {
          this.nextHealthLog = Date.now() + (this.nextHealthLog ? 300000 : 30000);
          const stats = await db.execute(sql`
            SELECT s.symbol,
              (SELECT max(epoch_ts) FROM ticks WHERE symbol = s.symbol) AS latest_tick,
              (SELECT count(*) FROM ticks WHERE symbol = s.symbol AND epoch_ts >= extract(epoch FROM now()) - 60) AS ticks_60s,
              (SELECT max(close_ts) FROM candles WHERE symbol = s.symbol AND timeframe = '1m' AND source = 'live_api' AND open_ts > extract(epoch FROM now()) - 600) AS closed_1m,
              (SELECT max(close_ts) FROM candles WHERE symbol = s.symbol AND timeframe = '5m' AND source = 'live_api' AND open_ts > extract(epoch FROM now()) - 1200) AS closed_5m
            FROM unnest(ARRAY[${sql.join([...this.desired].map(s => sql`${s}`), sql`, `)}]::text[]) AS s(symbol)
          `);
          console.log("[Market] Stored feed health", JSON.stringify(stats.rows));
        }
        if (updated) {
          await db.insert(platformStateTable).values({ key: "last_sync_at", value: new Date().toISOString() })
            .onConflictDoUpdate({ target: platformStateTable.key, set: { value: sql`excluded.value`, updatedAt: new Date() } });
        }
      } catch (err) {
        console.warn("[Market] Retrying feed", err instanceof Error ? err.message : "failed");
      } finally { busy = false; }
    };
    this.maintenance = setInterval(cycle, 10000);
    void cycle();
  }

  startStreaming(symbols: string[], restore = false) {
    return this.serialize(async () => {
      if (this.apiToken !== null) throw new Error("Use the public feed for streaming");
      const failures: string[] = [];
      const added: string[] = [];
      for (const symbol of new Set(symbols)) {
        if (!ALL_SYMBOLS.includes(symbol)) throw new Error("Unknown symbol");
        const disabled = isSymbolStreamingDisabled(symbol);
        if (restore && disabled) continue;
        if (restore) this.desired.add(symbol);
        enableSymbolStreaming(symbol);
        try {
          await this.subscribe(symbol);
          this.desired.add(symbol);
          added.push(symbol);
        } catch (err) {
          if (disabled) disableSymbolStreaming(symbol);
          const reason = err instanceof Error ? err.message : "Subscription failed";
          markSymbolError(symbol, reason);
          failures.push(symbol + " — " + reason);
          if (this.ws?.readyState !== WebSocket.OPEN && !restore) break;
        }
      }
      this.runMaintenance();
      if (!restore && added.length) await this.saveSelection(added, true);
      if (failures.length) throw new Error(failures.join(", "));
    });
  }

  pauseStreaming(symbol?: string) {
    return this.serialize(async () => {
      for (const s of symbol ? [symbol] : [...this.desired]) {
        this.desired.delete(s);
        if (symbol) disableSymbolStreaming(s);
        await this.unsubscribe(s);
      }
      if (!this.desired.size && this.maintenance) {
        clearInterval(this.maintenance);
        this.maintenance = null;
      }
      await this.saveSelection(symbol ? [symbol] : [], false);
    });
  }

  disconnect() {
    this.ws?.close();
  }

  isStreaming(): boolean {
    return this.getSubscribedSymbols().length > 0;
  }

  getSubscribedSymbols(): string[] {
    if (this.ws?.readyState !== WebSocket.OPEN) return [];
    return getAllSymbolStatuses().filter(s => this.subscriptions.has(s.symbol) && s.streaming).map(s => s.symbol);
  }
}

const ENC_KEY_SOURCE = process.env["DATABASE_URL"] || process.env["ENCRYPTION_SECRET"];
if (!ENC_KEY_SOURCE) {
  throw new Error("DATABASE_URL or ENCRYPTION_SECRET environment variable is required for secret decryption.");
}
const ENC_DERIVED_KEY = scryptSync(ENC_KEY_SOURCE, "deriv-quant-salt", 32);

function decryptStoredSecret(stored: string): string {
  if (!stored.startsWith("enc:")) return stored;
  const parts = stored.split(":");
  if (parts.length !== 3) return stored;
  const iv = Buffer.from(parts[1], "hex");
  const decipher = createDecipheriv("aes-256-cbc", ENC_DERIVED_KEY, iv);
  let decrypted = decipher.update(parts[2], "hex", "utf8");
  decrypted += decipher.final("utf8");
  return decrypted;
}

export async function getDbApiToken(): Promise<string | null> {
  try {
    const rows = await db.select().from(platformStateTable).where(eq(platformStateTable.key, "deriv_api_token"));
    const raw = rows[0]?.value || null;
    if (!raw) return null;
    return decryptStoredSecret(raw);
  } catch {
    return null;
  }
}

export async function getDbApiTokenForMode(mode: TradingMode): Promise<string | null> {
  const key = mode === "demo" ? "deriv_api_token_demo" : mode === "real" ? "deriv_api_token_real" : null;
  if (!key) return null;
  try {
    const rows = await db.select().from(platformStateTable).where(eq(platformStateTable.key, key));
    const raw = rows[0]?.value || null;
    if (!raw) return null;
    return decryptStoredSecret(raw);
  } catch {
    return null;
  }
}

let derivClientDemo: DerivClient | null = null;
let lastTokenDemo: string | null = null;
let derivClientReal: DerivClient | null = null;
let lastTokenReal: string | null = null;
let derivClient: DerivClient | null = null;
let lastToken: string | null = null;

export async function getDerivClientWithDbToken(): Promise<DerivClient> {
  const token = await getDbApiToken();
  if (!token) {
    const demoToken = await getDbApiTokenForMode("demo");
    const realToken = await getDbApiTokenForMode("real");
    const fallbackToken = demoToken || realToken;
    if (!fallbackToken) {
      throw new Error("No Deriv API token configured. Add it in Settings → API Keys.");
    }
    if (!derivClient || lastToken !== fallbackToken) {
      if (derivClient) {
        derivClient.disconnect();
      }
      derivClient = new DerivClient(fallbackToken);
      lastToken = fallbackToken;
    }
  } else if (!derivClient || lastToken !== token) {
    if (derivClient) {
      derivClient.disconnect();
    }
    derivClient = new DerivClient(token);
    lastToken = token;
  }
  if (!derivClient.isAuthorized) {
    await derivClient.connect();
  }
  return derivClient;
}

let publicClient: DerivClient | undefined;
export function getMarketDataClient(): DerivClient {
  return publicClient ??= new DerivClient(null);
}

export async function syncLatestCanonical1mForSymbol(symbol: string): Promise<number> {
  const client = getMarketDataClient();
  return client.syncLatestClosed1mFromApi(symbol);
}

export async function getDerivClientForMode(mode: TradingMode): Promise<DerivClient | null> {
  if (mode === "paper") return null;

  const token = await getDbApiTokenForMode(mode);
  if (!token) return null;

  if (mode === "demo") {
    if (!derivClientDemo || lastTokenDemo !== token) {
      if (derivClientDemo) {
        derivClientDemo.disconnect();
      }
      derivClientDemo = new DerivClient(token);
      lastTokenDemo = token;
    }
    if (!derivClientDemo.isAuthorized) {
      await derivClientDemo.connect();
    }
    account(derivClientDemo.authData, "demo");
    return derivClientDemo;
  } else {
    if (!derivClientReal || lastTokenReal !== token) {
      if (derivClientReal) {
        derivClientReal.disconnect();
      }
      derivClientReal = new DerivClient(token);
      lastTokenReal = token;
    }
    if (!derivClientReal.isAuthorized) {
      await derivClientReal.connect();
    }
    account(derivClientReal.authData, "real");
    return derivClientReal;
  }
}

async function getEnabledSymbols(): Promise<string[]> {
  try {
    const rows = await db.select().from(platformStateTable).where(eq(platformStateTable.key, "enabled_symbols"));
    if (rows.length > 0 && rows[0].value) {
      const symbols = rows[0].value.split(",").filter((s: string) => ACTIVE_TRADING_SYMBOLS.includes(s));
      if (symbols.length > 0) return symbols;
    }
  } catch {}
  return [...ACTIVE_TRADING_SYMBOLS];
}

export function getActiveModes(stateMap: Record<string, string>): TradingMode[] {
  const modes: TradingMode[] = [];
  if (stateMap["paper_mode_active"] === "true") modes.push("paper");
  if (stateMap["demo_mode_active"] === "true") modes.push("demo");
  if (stateMap["real_mode_active"] === "true") modes.push("real");
  return modes;
}

export function isAnyModeActive(stateMap: Record<string, string>): boolean {
  return getActiveModes(stateMap).length > 0;
}

export function getModeCapitalKey(mode: TradingMode): string {
  switch (mode) {
    case "paper": return "paper_capital";
    case "demo": return "demo_capital";
    case "real": return "real_capital";
  }
}

export function getModeCapitalDefault(mode: TradingMode): string {
  switch (mode) {
    case "paper": return "600";
    case "demo": return "600";
    case "real": return "600";
  }
}

export { DerivClient, getEnabledSymbols };
