import { createEngineState, DEFAULT_FEES, step, type FeeModel, type Fill } from "./engine";
import { createMarket, type Market } from "./market";
import { computeStats, downsample, type EquityPoint, type PerformanceStats } from "./performance";
import type { Permissions } from "./risk";
import { TIMEFRAMES, type Strategy } from "./strategy";
import { validateStrategy } from "./validate";

export type BacktestInput = {
  strategy: Strategy;
  capital: number;
  days: number;
  seed: number;
  /** USD value of one unit of the quote asset; used for liquidity/gas math. */
  usdPerQuote: number;
  fees?: FeeModel;
  endTime?: number;
  /** Max equity points returned (downsampled). Pass Infinity for the full curve. */
  curvePoints?: number;
  /**
   * Real price history (see createSeriesMarket). Its last bar is "now"; the test covers up to
   * `days` of it after a warm-up. Without it the run uses the synthetic market for `seed`.
   */
  market?: Market;
};

export type BacktestResult = {
  dataSource: "synthetic" | "market";
  seed: number;
  days: number;
  capital: number;
  finalEquity: number;
  stats: PerformanceStats;
  feesPaid: number;
  gasPaid: number;
  equityCurve: EquityPoint[];
  fills: Fill[];
  openPositions: number;
};

const WARMUP_BARS = 30;

/** Permissions used for backtests: exactly what the strategy itself declares. */
export const strategyPermissions = (strategy: Strategy, capital: number): Permissions => ({
  tradingEnabled: true,
  allowBuy: true,
  allowSell: true,
  maxTradeSize: capital,
  maxOpenPositions: strategy.risk.maxOpenPositions,
  maxDailyLossPct: strategy.risk.maxDailyLossPct,
  maxSlippageBps: strategy.risk.maxSlippageBps,
  approvedTokens: [],
  approvedDexes: [...strategy.market.dexes],
  expiryPolicy: "manage_exits",
});

export const runBacktest = (input: BacktestInput): BacktestResult => {
  const validation = validateStrategy(input.strategy);
  if (!validation.ok || !validation.strategy) {
    throw new Error(`Strategy failed validation: ${validation.errors.map((e) => e.message).join(" ")}`);
  }
  const strategy = validation.strategy;
  const minutes = TIMEFRAMES[strategy.execution.timeframe];
  const barMs = minutes * 60_000;
  const requestedBars = Math.max(1, Math.round((input.days * 24 * 60) / minutes));
  const real = input.market;
  if (real && real.timeframeMinutes !== minutes) throw new Error("Market timeframe does not match the strategy timeframe");
  const bars = real ? Math.min(requestedBars, real.length() - WARMUP_BARS) : requestedBars;
  if (bars < 1) throw new Error("Not enough price history yet for this timeframe");
  const market = real ?? createMarket(input.seed, minutes);
  market.ensureLength(WARMUP_BARS + bars);
  const offset = real ? real.length() - WARMUP_BARS - bars : 0;

  const endTime = input.endTime ?? Date.now();
  const startTime = endTime - bars * barMs;
  const state = createEngineState(input.capital, WARMUP_BARS + offset);
  const permissions = strategyPermissions(strategy, input.capital);
  const fees = input.fees ?? DEFAULT_FEES;

  for (let i = 0; i < bars; i++) {
    step(
      state,
      {
        market,
        strategy,
        permissions,
        fees,
        bar: WARMUP_BARS + offset + i,
        time: startTime + (i + 1) * barMs,
        mode: "normal",
        emergencyStopped: false,
        rentalActive: true,
        maxLogs: 50,
      },
      { usdPerQuote: input.usdPerQuote },
    );
  }

  const finalEquity = state.equityCurve[state.equityCurve.length - 1]?.equity ?? input.capital;
  const curve = [{ time: startTime, equity: input.capital }, ...state.equityCurve];
  return {
    dataSource: real ? "market" : "synthetic",
    seed: input.seed,
    days: real ? (bars * minutes) / (24 * 60) : input.days,
    capital: input.capital,
    finalEquity,
    stats: computeStats(curve, state.fills),
    feesPaid: state.feesPaid,
    gasPaid: state.gasPaid,
    equityCurve: Number.isFinite(input.curvePoints ?? 240) ? downsample(curve, input.curvePoints ?? 240) : curve,
    fills: state.fills,
    openPositions: state.positions.length,
  };
};
