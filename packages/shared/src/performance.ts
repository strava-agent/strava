import type { Fill } from "./engine";

export type EquityPoint = { time: number; equity: number };
/** Deposits (+) and withdrawals (−) into an account; excluded from returns. */
export type CashFlow = { time: number; amount: number };

export type PerformanceStats = {
  roiPct: number;
  winRatePct: number | null;
  maxDrawdownPct: number;
  profitFactor: number | null;
  totalTrades: number;
  closedTrades: number;
  realizedPnl: number;
};

export const PERIODS = {
  "24H": 86_400_000,
  "7D": 7 * 86_400_000,
  "30D": 30 * 86_400_000,
  "90D": 90 * 86_400_000,
  ALL: Number.POSITIVE_INFINITY,
} as const;
export type PeriodKey = keyof typeof PERIODS;

export const maxDrawdownPct = (curve: EquityPoint[]) => {
  let peak = Number.NEGATIVE_INFINITY;
  let worst = 0;
  for (const point of curve) {
    peak = Math.max(peak, point.equity);
    if (peak > 0) worst = Math.max(worst, (1 - point.equity / peak) * 100);
  }
  return worst;
};

/**
 * Time-weighted return: chains sub-period returns between cash flows so deposits and withdrawals
 * do not count as profit or loss. This is the number leaderboards rank on.
 */
export const timeWeightedReturnPct = (curve: EquityPoint[], flows: CashFlow[] = []) => {
  if (curve.length < 2) return 0;
  const sortedFlows = [...flows].sort((a, b) => a.time - b.time);
  let growth = 1;
  let startEquity = curve[0]!.equity;
  let flowIndex = 0;
  // Flows at or before the first point are already part of the starting equity.
  while (flowIndex < sortedFlows.length && sortedFlows[flowIndex]!.time <= curve[0]!.time) flowIndex++;
  for (let i = 1; i < curve.length; i++) {
    const point = curve[i]!;
    let flowInPeriod = 0;
    while (flowIndex < sortedFlows.length && sortedFlows[flowIndex]!.time <= point.time) {
      flowInPeriod += sortedFlows[flowIndex]!.amount;
      flowIndex++;
    }
    if (flowInPeriod !== 0) {
      // Equity just before the flow = reported equity minus the flow.
      const before = point.equity - flowInPeriod;
      if (startEquity > 0) growth *= before / startEquity;
      startEquity = point.equity;
    }
  }
  const last = curve[curve.length - 1]!.equity;
  if (startEquity > 0) growth *= last / startEquity;
  return (growth - 1) * 100;
};

export const tradeStats = (fills: Fill[]) => {
  const closes = fills.filter((f) => f.side === "sell" && f.realizedPnl !== null);
  const wins = closes.filter((f) => (f.realizedPnl ?? 0) > 0);
  const grossProfit = wins.reduce((sum, f) => sum + (f.realizedPnl ?? 0), 0);
  const grossLoss = closes.filter((f) => (f.realizedPnl ?? 0) <= 0).reduce((sum, f) => sum - (f.realizedPnl ?? 0), 0);
  return {
    totalTrades: fills.length,
    closedTrades: closes.length,
    winRatePct: closes.length ? (wins.length / closes.length) * 100 : null,
    // Undefined (null) when there are no losing trades yet.
    profitFactor: grossLoss > 0 ? grossProfit / grossLoss : null,
    realizedPnl: grossProfit - grossLoss,
  };
};

export const computeStats = (curve: EquityPoint[], fills: Fill[], flows: CashFlow[] = []): PerformanceStats => {
  const stats = tradeStats(fills);
  return {
    roiPct: timeWeightedReturnPct(curve, flows),
    maxDrawdownPct: maxDrawdownPct(curve),
    ...stats,
  };
};

export const statsForPeriod = (curve: EquityPoint[], fills: Fill[], period: PeriodKey, now: number, flows: CashFlow[] = []) => {
  const span = PERIODS[period];
  const from = Number.isFinite(span) ? now - span : Number.NEGATIVE_INFINITY;
  const window = curve.filter((p) => p.time >= from && p.time <= now);
  return computeStats(
    window,
    fills.filter((f) => f.time >= from && f.time <= now),
    flows.filter((f) => f.time >= from && f.time <= now),
  );
};

export const downsample = <T>(points: T[], maxPoints: number): T[] => {
  if (points.length <= maxPoints) return points;
  const stride = points.length / maxPoints;
  const out: T[] = [];
  for (let i = 0; i < maxPoints; i++) out.push(points[Math.floor(i * stride)]!);
  out.push(points[points.length - 1]!);
  return out;
};
