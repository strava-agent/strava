import { describe, expect, it } from "vitest";
import { createSeriesMarket, defaultStrategy, runBacktest, type TokenSeries } from "../src";

const series = (closes: number[]): TokenSeries => ({
  close: closes,
  volume: closes.map(() => 50_000),
  liquidity: closes.map(() => 500_000),
  buyRatio: closes.map(() => 0.5),
});

describe("createSeriesMarket", () => {
  const trend = Array.from({ length: 200 }, (_, i) => 1 + i * 0.01);
  const late = [...Array.from({ length: 50 }, () => Number.NaN), ...trend.slice(50)];
  const market = createSeriesMarket(60, [
    { id: "0xaaa", symbol: "AAA", series: series(trend) },
    { id: "0xbbb", symbol: "BBB", series: series(late) },
  ]);

  it("exposes real tokens and their first observed bar", () => {
    expect(market.length()).toBe(200);
    expect(market.tokens.map((t) => [t.symbol, t.launchBar, t.synthetic])).toEqual([
      ["AAA", 0, false],
      ["BBB", 50, false],
    ]);
  });

  it("returns null before a token has a price and real metrics after", () => {
    expect(market.close(1, 10)).toBeNull();
    expect(market.close(0, 10)).toBeCloseTo(1.1);
    expect(market.metric(0, 30, "price_change_pct")).toBeCloseTo((1.3 / 1.24 - 1) * 100);
    expect(market.metric(0, 30, "liquidity_usd")).toBe(500_000);
  });

  it("backtests over the most recent bars and reports the market data source", () => {
    const strategy = defaultStrategy();
    const result = runBacktest({ strategy, capital: 1, days: 3, seed: 1, usdPerQuote: 3000, market: createSeriesMarket(60, [{ id: "0xaaa", symbol: "AAA", series: series(trend) }]) });
    expect(result.dataSource).toBe("market");
    expect(result.days).toBe(3);
  });

  it("refuses to backtest without enough history", () => {
    const short = createSeriesMarket(60, [{ id: "0xaaa", symbol: "AAA", series: series(trend.slice(0, 20)) }]);
    expect(() => runBacktest({ strategy: defaultStrategy(), capital: 1, days: 3, seed: 1, usdPerQuote: 3000, market: short })).toThrow(/Not enough price history/);
  });
});
