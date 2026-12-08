import { createRng, type Rng } from "./rng";
import type { Condition, MetricKey, RuleGroup } from "./strategy";

/**
 * Synthetic market generator.
 *
 * Produces reproducible OHLC-like series (close, volume, liquidity, buy ratio) for a universe of
 * fictional tokens. Used for backtests, paper trading and demo-mode trading when no real market
 * data provider is configured. Output is always labeled as synthetic in the UI; it is never
 * presented as real market history.
 *
 * Each token has its own RNG stream, so growing a market to more bars never changes earlier bars.
 */

const SYMBOLS = [
  "NOVA", "ORBT", "FLUX", "KITE", "MOTH", "ZEPH", "LUMA", "VOLT", "RIFT", "ECHO",
  "PYRE", "HALO", "DUNE", "GLYF", "TIDE", "QUILL", "SABLE", "CRUX", "FERN", "OPAL",
];

export type MarketToken = {
  id: string;
  symbol: string;
  launchBar: number;
  synthetic: boolean;
};

type TokenGenerator = {
  rng: Rng;
  price: number;
  liquidity: number;
  baseVolume: number;
  volatility: number;
  drift: number;
  regimeBarsLeft: number;
};

export type Market = {
  seed: number;
  timeframeMinutes: number;
  tokens: MarketToken[];
  length: () => number;
  ensureLength: (bars: number) => void;
  close: (tokenIndex: number, bar: number) => number | null;
  metric: (tokenIndex: number, bar: number, metric: MetricKey) => number | null;
};

export type TokenSeries = {
  close: number[];
  volume: number[];
  liquidity: number[];
  buyRatio: number[];
};

const sumVolume = (out: TokenSeries, from: number, to: number) => {
  let total = 0;
  for (let b = Math.max(0, from); b <= to; b++) total += out.volume[b] ?? 0;
  return total;
};

/** Strategy metrics for one token at one bar. Shared by synthetic and real (indexed) series. */
export const seriesMetric = (out: TokenSeries, firstBar: number, bar: number, key: MetricKey, timeframeMinutes: number): number | null => {
  const close = out.close[bar];
  if (close === undefined || !Number.isFinite(close)) return null;
  const barsPerDay = Math.max(1, Math.round((24 * 60) / timeframeMinutes));
  switch (key) {
    case "liquidity_usd":
      return out.liquidity[bar] ?? null;
    case "volume_24h_usd":
      return sumVolume(out, Math.max(firstBar, bar - barsPerDay + 1), bar);
    case "volume_change_pct": {
      if (bar - 11 < firstBar) return null;
      const recent = sumVolume(out, bar - 5, bar);
      const prior = sumVolume(out, bar - 11, bar - 6);
      return prior > 0 ? (recent / prior - 1) * 100 : null;
    }
    case "price_change_pct": {
      if (bar - 6 < firstBar) return null;
      return (close / out.close[bar - 6]! - 1) * 100;
    }
    case "token_age_hours":
      return ((bar - firstBar) * timeframeMinutes) / 60;
    case "buy_pressure_pct":
      return (out.buyRatio[bar] ?? 0.5) * 100;
    case "price_vs_sma_pct": {
      if (bar - 19 < firstBar) return null;
      let sum = 0;
      for (let b = bar - 19; b <= bar; b++) sum += out.close[b]!;
      return (close / (sum / 20) - 1) * 100;
    }
    case "rsi_14": {
      if (bar - 14 < firstBar) return null;
      let gains = 0;
      let losses = 0;
      for (let b = bar - 13; b <= bar; b++) {
        const change = out.close[b]! - out.close[b - 1]!;
        if (change > 0) gains += change;
        else losses -= change;
      }
      if (losses === 0) return 100;
      return 100 - 100 / (1 + gains / losses);
    }
  }
};

/** A real token's aligned bar series (same length and bar times for every token in the market). */
export type SeriesToken = { id: string; symbol: string; series: TokenSeries };

/**
 * Market over real, pre-aligned price history (e.g. indexed DEX candles). Bars before a token's
 * first observed price are NaN and count as "not listed yet". It cannot grow: ensureLength is a no-op.
 */
export const createSeriesMarket = (timeframeMinutes: number, input: SeriesToken[]): Market => {
  const length = Math.max(0, ...input.map((t) => t.series.close.length));
  const tokens: MarketToken[] = input.map((t) => {
    const first = t.series.close.findIndex((c) => Number.isFinite(c));
    return { id: t.id, symbol: t.symbol, launchBar: first < 0 ? length : first, synthetic: false };
  });
  const listed = (tokenIndex: number, bar: number) => {
    const token = tokens[tokenIndex];
    return token !== undefined && bar >= token.launchBar && bar < length && Number.isFinite(input[tokenIndex]!.series.close[bar]);
  };
  return {
    seed: 0,
    timeframeMinutes,
    tokens,
    length: () => length,
    ensureLength: () => {},
    close: (tokenIndex, bar) => (listed(tokenIndex, bar) ? input[tokenIndex]!.series.close[bar]! : null),
    metric: (tokenIndex, bar, key) => (listed(tokenIndex, bar) ? seriesMetric(input[tokenIndex]!.series, tokens[tokenIndex]!.launchBar, bar, key, timeframeMinutes) : null),
  };
};

const pickRegime = (generator: TokenGenerator, scale: number) => {
  const roll = generator.rng.next();
  // Per-bar drift calibrated so regimes average out: real markets are not a one-way ride.
  if (roll < 0.3) generator.drift = generator.rng.range(0.0004, 0.0022) * scale;
  else if (roll < 0.62) generator.drift = generator.rng.range(-0.0024, -0.0004) * scale;
  else generator.drift = generator.rng.range(-0.0004, 0.0004) * scale;
  generator.regimeBarsLeft = Math.floor(generator.rng.range(30, 140));
};

export const createMarket = (seed: number, timeframeMinutes = 60, tokenCount = 16): Market => {
  const scale = timeframeMinutes / 60;
  const volScale = Math.sqrt(scale);
  const master = createRng(seed);

  const tokens: MarketToken[] = [];
  const series: TokenSeries[] = [];
  const generators: TokenGenerator[] = [];

  for (let i = 0; i < tokenCount; i++) {
    const symbol = SYMBOLS[i % SYMBOLS.length] ?? `T${i}`;
    // A third of the universe launches mid-series so "new token" strategies have something to find.
    const launchBar = i % 3 === 2 ? Math.floor(master.range(40, 1200) / scale) : 0;
    tokens.push({ id: `sim:${symbol.toLowerCase()}${i >= SYMBOLS.length ? i : ""}`, symbol, launchBar, synthetic: true });
    series.push({ close: [], volume: [], liquidity: [], buyRatio: [] });
    const rng = createRng(seed * 31 + i * 7919 + 17);
    const generator: TokenGenerator = {
      rng,
      price: rng.range(0.02, 12),
      liquidity: launchBar > 0 ? rng.range(15_000, 60_000) : rng.range(40_000, 2_500_000),
      baseVolume: rng.range(2_000, 90_000) * scale,
      volatility: rng.range(0.007, 0.026) * volScale,
      drift: 0,
      regimeBarsLeft: 0,
    };
    pickRegime(generator, scale);
    generators.push(generator);
  }

  let length = 0;

  const generateBar = (tokenIndex: number, bar: number) => {
    const token = tokens[tokenIndex]!;
    const generator = generators[tokenIndex]!;
    const out = series[tokenIndex]!;
    const { rng } = generator;

    if (bar < token.launchBar) {
      out.close.push(Number.NaN);
      out.volume.push(0);
      out.liquidity.push(0);
      out.buyRatio.push(0.5);
      return;
    }
    if (--generator.regimeBarsLeft <= 0) pickRegime(generator, scale);

    const age = bar - token.launchBar;
    const launchBoost = age < 48 / scale ? 2.2 : 1;
    const shock = rng.next() < 0.01 ? rng.normal() * 0.12 * volScale : 0;
    const ret = generator.drift + rng.normal() * generator.volatility * launchBoost + shock;
    generator.price = Math.max(generator.price * Math.exp(ret), 1e-8);

    const activity = 1 + Math.abs(ret) * 25 + (generator.drift > 0 ? 0.4 : 0);
    const volume = generator.baseVolume * activity * launchBoost * Math.exp(rng.normal() * 0.35);
    generator.liquidity = Math.max(5_000, generator.liquidity * (1 + ret * 0.35 + (volume / generator.liquidity) * 0.002));
    const buyRatio = Math.min(0.95, Math.max(0.05, 0.5 + ret * 6 + rng.normal() * 0.08));

    out.close.push(generator.price);
    out.volume.push(volume);
    out.liquidity.push(generator.liquidity);
    out.buyRatio.push(buyRatio);
  };

  const ensureLength = (bars: number) => {
    for (let bar = length; bar < bars; bar++) {
      for (let t = 0; t < tokens.length; t++) generateBar(t, bar);
    }
    length = Math.max(length, bars);
  };

  const listed = (tokenIndex: number, bar: number) => {
    const token = tokens[tokenIndex];
    return token !== undefined && bar >= token.launchBar && bar < length;
  };

  const metric = (tokenIndex: number, bar: number, key: MetricKey): number | null =>
    listed(tokenIndex, bar) ? seriesMetric(series[tokenIndex]!, tokens[tokenIndex]!.launchBar, bar, key, timeframeMinutes) : null;

  return {
    seed,
    timeframeMinutes,
    tokens,
    length: () => length,
    ensureLength,
    close: (tokenIndex, bar) => (listed(tokenIndex, bar) ? series[tokenIndex]!.close[bar]! : null),
    metric,
  };
};

const TREND_LOOKBACK = 3;

export const evaluateCondition = (market: Market, tokenIndex: number, bar: number, condition: Condition): boolean => {
  const value = market.metric(tokenIndex, bar, condition.metric);
  if (value === null) return false;
  if (condition.op === "increasing" || condition.op === "decreasing") {
    const previous = market.metric(tokenIndex, bar - TREND_LOOKBACK, condition.metric);
    if (previous === null) return false;
    return condition.op === "increasing" ? value > previous : value < previous;
  }
  const target = condition.value ?? 0;
  switch (condition.op) {
    case "gt":
      return value > target;
    case "gte":
      return value >= target;
    case "lt":
      return value < target;
    case "lte":
      return value <= target;
  }
};

export const evaluateGroup = (market: Market, tokenIndex: number, bar: number, group: RuleGroup): boolean => {
  if (group.conditions.length === 0) return false;
  return group.logic === "all"
    ? group.conditions.every((c) => evaluateCondition(market, tokenIndex, bar, c))
    : group.conditions.some((c) => evaluateCondition(market, tokenIndex, bar, c));
};

const marketCache = new Map<string, Market>();

/** Shared, cached market per (seed, timeframe) so many instances can read one feed. */
export const getSharedMarket = (seed: number, timeframeMinutes: number) => {
  const key = `${seed}:${timeframeMinutes}`;
  let market = marketCache.get(key);
  if (!market) {
    market = createMarket(seed, timeframeMinutes);
    marketCache.set(key, market);
  }
  return market;
};
