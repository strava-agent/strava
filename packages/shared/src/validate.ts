import { METRICS, isTrendOperator, strategySchema, type Condition, type MetricKey, type RuleGroup, type Strategy } from "./strategy";

export type ValidationIssue = { path: string; message: string };
export type ValidationResult = {
  ok: boolean;
  errors: ValidationIssue[];
  warnings: ValidationIssue[];
  strategy: Strategy | null;
};

type Interval = { min: number; minInclusive: boolean; max: number; maxInclusive: boolean };

const BOUNDED_METRICS: Partial<Record<MetricKey, [number, number]>> = {
  rsi_14: [0, 100],
  buy_pressure_pct: [0, 100],
  liquidity_usd: [0, Number.POSITIVE_INFINITY],
  volume_24h_usd: [0, Number.POSITIVE_INFINITY],
  token_age_hours: [0, Number.POSITIVE_INFINITY],
};

const narrow = (interval: Interval, condition: Condition): Interval => {
  const value = condition.value ?? 0;
  switch (condition.op) {
    case "gt":
      return value >= interval.min ? { ...interval, min: value, minInclusive: false } : interval;
    case "gte":
      return value > interval.min ? { ...interval, min: value, minInclusive: true } : interval;
    case "lt":
      return value <= interval.max ? { ...interval, max: value, maxInclusive: false } : interval;
    case "lte":
      return value < interval.max ? { ...interval, max: value, maxInclusive: true } : interval;
    default:
      return interval;
  }
};

const isEmpty = (interval: Interval) =>
  interval.min > interval.max ||
  (interval.min === interval.max && !(interval.minInclusive && interval.maxInclusive));

/** Finds conditions inside an AND group that can never be true at the same time. */
const findGroupContradictions = (group: RuleGroup, path: string, seedIntervals: Partial<Record<MetricKey, Interval>> = {}) => {
  const issues: ValidationIssue[] = [];
  if (group.logic !== "all") return issues;

  const intervals: Partial<Record<MetricKey, Interval>> = { ...seedIntervals };
  const trends: Partial<Record<MetricKey, Set<string>>> = {};

  for (const condition of group.conditions) {
    if (isTrendOperator(condition.op)) {
      const seen = (trends[condition.metric] ??= new Set());
      seen.add(condition.op);
      if (seen.has("increasing") && seen.has("decreasing")) {
        issues.push({ path, message: `${METRICS[condition.metric].label} cannot be increasing and decreasing at the same time.` });
      }
      continue;
    }
    const current = intervals[condition.metric] ?? { min: Number.NEGATIVE_INFINITY, minInclusive: true, max: Number.POSITIVE_INFINITY, maxInclusive: true };
    const next = narrow(current, condition);
    if (isEmpty(next)) {
      issues.push({ path, message: `Conditions on ${METRICS[condition.metric].label} contradict each other; no token can satisfy them.` });
    }
    intervals[condition.metric] = next;
  }
  return issues;
};

const checkConditionValues = (group: RuleGroup, path: string) => {
  const issues: ValidationIssue[] = [];
  group.conditions.forEach((condition, index) => {
    const conditionPath = `${path}.conditions[${index}]`;
    if (isTrendOperator(condition.op)) return;
    if (condition.value === undefined) {
      issues.push({ path: conditionPath, message: `${METRICS[condition.metric].label} needs a numeric value.` });
      return;
    }
    const bounds = BOUNDED_METRICS[condition.metric];
    if (bounds && (condition.value < bounds[0] || condition.value > bounds[1])) {
      issues.push({ path: conditionPath, message: `${METRICS[condition.metric].label} must be between ${bounds[0]} and ${bounds[1]}.` });
    }
  });
  return issues;
};

const sameConditions = (a: RuleGroup, b: RuleGroup) => {
  const key = (c: Condition) => `${c.metric}:${c.op}:${c.value ?? ""}`;
  const left = a.conditions.map(key).sort().join("|");
  const right = b.conditions.map(key).sort().join("|");
  return left.length > 0 && left === right;
};

/**
 * Validates a strategy: schema shape first, then semantic checks for contradictions and unsafe settings.
 * Every strategy (builder, AI prompt, or imported) must pass this before backtesting, publishing, or execution.
 */
export const validateStrategy = (input: unknown): ValidationResult => {
  const parsed = strategySchema.safeParse(input);
  if (!parsed.success) {
    return {
      ok: false,
      strategy: null,
      warnings: [],
      errors: parsed.error.issues.map((issue) => ({ path: issue.path.join("."), message: issue.message })),
    };
  }
  const strategy = parsed.data;
  const errors: ValidationIssue[] = [];
  const warnings: ValidationIssue[] = [];

  if (strategy.entry.conditions.length === 0) {
    errors.push({ path: "entry", message: "Add at least one entry condition, otherwise the agent never trades." });
  }
  errors.push(...checkConditionValues(strategy.entry, "entry"));
  if (strategy.exit.rules) errors.push(...checkConditionValues(strategy.exit.rules, "exit.rules"));

  const universeFloor: Partial<Record<MetricKey, Interval>> = {
    liquidity_usd: { min: strategy.market.minLiquidityUsd, minInclusive: true, max: Number.POSITIVE_INFINITY, maxInclusive: true },
    volume_24h_usd: { min: strategy.market.minVolumeUsd, minInclusive: true, max: Number.POSITIVE_INFINITY, maxInclusive: true },
  };
  const entryContradictions = findGroupContradictions(strategy.entry, "entry", universeFloor);
  errors.push(...entryContradictions);
  if (strategy.exit.rules) errors.push(...findGroupContradictions(strategy.exit.rules, "exit.rules"));

  const allocation = strategy.risk.positionSizePct * strategy.risk.maxOpenPositions;
  if (allocation > 100) {
    errors.push({
      path: "risk",
      message: `${strategy.risk.maxOpenPositions} positions × ${strategy.risk.positionSizePct}% would need ${allocation}% of capital. Lower the position size or the position count.`,
    });
  }
  if (strategy.exit.takeProfitPct < 1) {
    warnings.push({ path: "exit.takeProfitPct", message: "Take profit under 1% is likely to be eaten by swap fees and gas." });
  }
  if (strategy.exit.trailingStopPct && strategy.exit.trailingStopPct >= strategy.exit.takeProfitPct) {
    warnings.push({ path: "exit.trailingStopPct", message: "Trailing stop is wider than the take profit, so it will rarely trigger." });
  }
  if (strategy.exit.stopLossPct > 50) {
    warnings.push({ path: "exit.stopLossPct", message: "A stop loss above 50% offers little protection." });
  }
  const worstSingleLoss = (strategy.risk.positionSizePct * strategy.exit.stopLossPct) / 100;
  if (worstSingleLoss > strategy.risk.maxDailyLossPct) {
    warnings.push({
      path: "risk.maxDailyLossPct",
      message: `One stopped-out position can lose ~${worstSingleLoss.toFixed(1)}% of capital, more than the ${strategy.risk.maxDailyLossPct}% daily loss limit.`,
    });
  }
  if (strategy.risk.maxSlippageBps > 300) {
    warnings.push({ path: "risk.maxSlippageBps", message: "Slippage tolerance above 3% exposes renters to sandwich attacks." });
  }
  if (strategy.exit.rules && sameConditions(strategy.entry, strategy.exit.rules)) {
    errors.push({ path: "exit.rules", message: "Exit rules are identical to entry rules; positions would close as soon as they open." });
  }

  return { ok: errors.length === 0, errors, warnings, strategy };
};
