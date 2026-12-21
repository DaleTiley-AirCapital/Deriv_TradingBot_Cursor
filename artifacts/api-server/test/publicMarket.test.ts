import test from "node:test";
import assert from "node:assert/strict";
import { closedBars, normalizeSymbol, parseMarketTick, publicRequest } from "../src/infrastructure/publicMarket.js";

test("public channel only accepts market data and subscription control", () => {
  for (const request of [{ active_symbols: "brief" }, { ticks: "R_75", subscribe: 1 },
    { ticks_history: "R_100", end: "latest", style: "candles", count: 4, granularity: 60 }, { forget: "id" }]) {
    assert.equal(publicRequest(request), true);
  }
  for (const op of ["authorize", "buy", "sell", "proposal", "balance", "portfolio"]) {
    assert.equal(publicRequest({ ticks: "R_75", [op]: 1 }), false);
  }
});
test("catalogue preserves exact Deriv IDs and accepts legacy field names", () => {
  for (const symbol of ["BOOM300N","CRASH300N","R_75","R_100"]) {
    assert.equal(normalizeSymbol({underlying_symbol: symbol, underlying_symbol_name: "name"}).symbol, symbol);
    assert.equal(normalizeSymbol({symbol}).symbol, symbol);
  }
});
test("only fresh ticks from the requested market can confirm streaming", () => {
  const tick = {symbol: "BOOM300N", epoch: 1800, quote: 1.25};
  assert.deepEqual(parseMarketTick({tick}, tick.symbol, 1800000), tick);
  assert.throws(() => parseMarketTick({tick}, "BOOM300", 1800000));
  assert.throws(() => parseMarketTick({tick}, tick.symbol, 2000000));
  assert.throws(() => parseMarketTick({tick: {...tick, quote: null}}, tick.symbol, 1800000));
  assert.throws(() => parseMarketTick({error: {message: "Rejected"}}, tick.symbol), /Rejected/);
});
test("exclude incomplete, malformed or misaligned broker candles", () => {
  const c = {epoch: 1800, open: 10, high: 11, low: 9, close: 10};
  assert.deepEqual(closedBars([c, {...c,epoch:1860}, {...c,epoch:1799}, {...c,high:8}], 60, 1860), [c]);
  assert.deepEqual(closedBars([c], 300, 2099), []);
  assert.deepEqual(closedBars([c], 300, 2100), [c]);
});
