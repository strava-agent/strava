import { z } from "zod";

export const METRICS = {
  liquidity_usd: { label: "Pool liquidity", unit: "usd", hint: "USD liquidity in the token's deepest pool" },
  volume_24h_usd: { label: "24h volume", unit: "usd", hint: "Rolling 24-bar swap volume" },
  volume_change_pct: { label: "Volume change", unit: "pct", hint: "Volume over the last 6 bars vs the 6 bars before" },
  price_change_pct: { label: "Price change", unit: "pct", hint: "Price change over the last 6 bars" },
  token_age_hours: { label: "Token age", unit: "hours", hint: "Hours since the pool was created" },
  rsi_14: { label: "RSI (14)", unit: "index", hint: "Relative strength index, 0-100" },
  buy_pressure_pct: { label: "Buy pressure", unit: "pct", hint: "Share of volume from buys in the last bar" },
  price_vs_sma_pct: { label: "Price vs SMA(20)", unit: "pct", hint: "Distance of price above/below its 20-bar average" },
} as const;

export type MetricKey = keyof typeof METRICS;
export const METRIC_KEYS = Object.keys(METRICS) as [MetricKey, ...MetricKey[]];

export const OPERATORS = {
  gt: ">",
  gte: "≥",
  lt: "<",
  lte: "≤",
  increasing: "is increasing",
  decreasing: "is decreasing",
} as const;
export type Operator = keyof typeof OPERATORS;
export const OPERATOR_KEYS = Object.keys(OPERATORS) as [Operator, ...Operator[]];
export const isTrendOperator = (op: Operator) => op === "increasing" || op === "decreasing";

export const TIMEFRAMES = { "5m": 5, "15m": 15, "1h": 60, "4h": 240 } as const;
export type Timeframe = keyof typeof TIMEFRAMES;

export const STRATEGY_CATEGORIES = [
  "Momentum",
  "Trend Following",
  "Mean Reversion",
  "New Listings",
  "Whale Tracking",
  "Breakout",
] as const;
export type StrategyCategory = (typeof STRATEGY_CATEGORIES)[number];

export const RISK_LEVELS = ["Low", "Medium", "High", "Degen"] as const;
export type RiskLevel = (typeof RISK_LEVELS)[number];

/** DEX protocols a strategy may name. On Elysium every traded pool is Uniswap v4 (launchpad pools are hooked v4 pools). */
export const SUPPORTED_DEXES = ["uniswap-v4", "uniswap-v3", "uniswap-v2"] as const;
export const DEX_LABELS: Record<(typeof SUPPORTED_DEXES)[number], string> = { "uniswap-v4": "Uniswap v4", "uniswap-v3": "Uniswap v3", "uniswap-v2": "Uniswap v2" };
export type DexId = (typeof SUPPORTED_DEXES)[number];

export const conditionSchema = z.object({
  id: z.string().min(1).max(40),
  metric: z.enum(METRIC_KEYS),
  op: z.enum(OPERATOR_KEYS),
  value: z.number().finite().optional(),
});
export type Condition = z.infer<typeof conditionSchema>;

export const ruleGroupSchema = z.object({
  logic: z.enum(["all", "any"]),
  conditions: z.array(conditionSchema).max(12),
});
export type RuleGroup = z.infer<typeof ruleGroupSchema>;

export const strategySchema = z.object({
  schemaVersion: z.literal(1),
  market: z.object({
    // Strategies saved before the move to Elysium say "robinhood-chain" / "ETH" / "USDG"; they read as Elysium / HYPE.
    network: z.preprocess((v) => (v === "robinhood-chain" ? "elysium" : v), z.enum(["elysium"])),
    quoteAsset: z.preprocess((v) => (v === "ETH" || v === "USDG" ? "HYPE" : v), z.enum(["HYPE"])),
    pairs: z.array(z.string().min(1).max(24)).max(50),
    minLiquidityUsd: z.number().min(0),
    minVolumeUsd: z.number().min(0),
    dexes: z.array(z.enum(SUPPORTED_DEXES)).min(1),
  }),
  entry: ruleGroupSchema,
  exit: z.object({
    takeProfitPct: z.number().positive().max(10_000),
    stopLossPct: z.number().positive().max(100),
    trailingStopPct: z.number().positive().max(100).nullable(),
    maxHoldBars: z.number().int().positive().max(10_000).nullable(),
    rules: ruleGroupSchema.nullable(),
  }),
  risk: z.object({
    positionSizePct: z.number().positive().max(100),
    maxOpenPositions: z.number().int().min(1).max(50),
    maxDailyLossPct: z.number().positive().max(100),
    maxSlippageBps: z.number().int().min(1).max(5_000),
    cooldownBars: z.number().int().min(0).max(1_000),
  }),
  execution: z.object({
    timeframe: z.enum(["5m", "15m", "1h", "4h"]),
  }),
});
export type Strategy = z.infer<typeof strategySchema>;

let conditionCounter = 0;
export const newConditionId = () => `c${Date.now().toString(36)}${(conditionCounter++).toString(36)}`;

export const defaultStrategy = (): Strategy => ({
  schemaVersion: 1,
  market: {
    network: "elysium",
    quoteAsset: "HYPE",
    pairs: [],
    minLiquidityUsd: 50_000,
    minVolumeUsd: 25_000,
    dexes: ["uniswap-v4"],
  },
  entry: {
    logic: "all",
    conditions: [
      { id: "e1", metric: "liquidity_usd", op: "gt", value: 50_000 },
      { id: "e2", metric: "volume_24h_usd", op: "increasing" },
      { id: "e3", metric: "token_age_hours", op: "gt", value: 1 },
    ],
  },
  exit: { takeProfitPct: 20, stopLossPct: 8, trailingStopPct: null, maxHoldBars: 48, rules: null },
  risk: { positionSizePct: 10, maxOpenPositions: 3, maxDailyLossPct: 5, maxSlippageBps: 100, cooldownBars: 2 },
  execution: { timeframe: "1h" },
});

export const formatMetricValue = (metric: MetricKey, value: number) => {
  const unit = METRICS[metric].unit;
  if (unit === "usd") {
    if (Math.abs(value) >= 1_000_000) return `$${+(value / 1_000_000).toFixed(2)}M`;
    if (Math.abs(value) >= 1_000) return `$${+(value / 1_000).toFixed(1)}k`;
    return `$${value}`;
  }
  if (unit === "pct") return `${value}%`;
  if (unit === "hours") return `${value}h`;
  return `${value}`;
};

export const describeCondition = (condition: Condition) => {
  const metric = METRICS[condition.metric];
  if (isTrendOperator(condition.op)) return `${metric.label} ${OPERATORS[condition.op]}`;
  return `${metric.label} ${OPERATORS[condition.op]} ${formatMetricValue(condition.metric, condition.value ?? 0)}`;
};

const joinGroup = (group: RuleGroup) =>
  group.conditions.map(describeCondition).join(group.logic === "all" ? " AND " : " OR ");

/** Plain-language explanation of a strategy; used by the studio and the agent detail page. */
export const explainStrategy = (strategy: Strategy): string[] => {
  const lines: string[] = [];
  const universe = strategy.market.pairs.length ? strategy.market.pairs.join(", ") : "any listed token";
  lines.push(
    `Scans ${universe} quoted in ${strategy.market.quoteAsset} on ${strategy.market.dexes.join(" / ")} every ${strategy.execution.timeframe}, ignoring pools under ${formatMetricValue("liquidity_usd", strategy.market.minLiquidityUsd)} liquidity or ${formatMetricValue("volume_24h_usd", strategy.market.minVolumeUsd)} daily volume.`,
  );
  lines.push(
    strategy.entry.conditions.length
      ? `Generates a BUY signal when ${joinGroup(strategy.entry)}.`
      : "Has no entry conditions, so it will never open a position.",
  );
  const exits = [`take profit at +${strategy.exit.takeProfitPct}%`, `stop loss at -${strategy.exit.stopLossPct}%`];
  if (strategy.exit.trailingStopPct) exits.push(`trailing stop of ${strategy.exit.trailingStopPct}%`);
  if (strategy.exit.maxHoldBars) exits.push(`time exit after ${strategy.exit.maxHoldBars} bars`);
  if (strategy.exit.rules?.conditions.length) exits.push(`rule exit when ${joinGroup(strategy.exit.rules)}`);
  lines.push(`Generates a SELL signal on: ${exits.join(", ")}.`);
  lines.push(
    `Sizes each position at ${strategy.risk.positionSizePct}% of capital, holds at most ${strategy.risk.maxOpenPositions} at once, stops opening trades after a ${strategy.risk.maxDailyLossPct}% daily loss, and rejects swaps with more than ${(strategy.risk.maxSlippageBps / 100).toFixed(2)}% slippage.`,
  );
  return lines;
};
