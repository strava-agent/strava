import { describe, expect, it } from "vitest";
import {
  aggregateAgent,
  checkTrade,
  createMarket,
  defaultPermissions,
  defaultStrategy,
  DEMO_RULES,
  fromUnits,
  maxDrawdownPct,
  parseStrategyPrompt,
  PRODUCTION_RULES,
  runBacktest,
  splitRental,
  timeWeightedReturnPct,
  toUnits,
  validateStrategy,
  buildPaymentTokens,
  STRAVA_TOKEN,
  type InstanceRecord,
  type Permissions,
  type RiskContext,
} from "../src";

describe("validateStrategy", () => {
  it("accepts the default strategy", () => {
    expect(validateStrategy(defaultStrategy()).ok).toBe(true);
  });

  it("rejects malformed input", () => {
    const result = validateStrategy({ schemaVersion: 1 });
    expect(result.ok).toBe(false);
    expect(result.errors.length).toBeGreaterThan(0);
  });

  it("detects contradictory numeric conditions", () => {
    const s = defaultStrategy();
    s.entry.conditions = [
      { id: "a", metric: "rsi_14", op: "gt", value: 70 },
      { id: "b", metric: "rsi_14", op: "lt", value: 30 },
    ];
    const result = validateStrategy(s);
    expect(result.ok).toBe(false);
    expect(result.errors[0]?.message).toMatch(/contradict/);
  });

  it("detects conditions that conflict with the universe filter", () => {
    const s = defaultStrategy();
    s.market.minLiquidityUsd = 100_000;
    s.entry.conditions = [{ id: "a", metric: "liquidity_usd", op: "lt", value: 50_000 }];
    expect(validateStrategy(s).ok).toBe(false);
  });

  it("detects increasing AND decreasing", () => {
    const s = defaultStrategy();
    s.entry.conditions = [
      { id: "a", metric: "volume_24h_usd", op: "increasing" },
      { id: "b", metric: "volume_24h_usd", op: "decreasing" },
    ];
    expect(validateStrategy(s).ok).toBe(false);
  });

  it("allows the same contradiction inside an OR group", () => {
    const s = defaultStrategy();
    s.entry = {
      logic: "any",
      conditions: [
        { id: "a", metric: "rsi_14", op: "gt", value: 70 },
        { id: "b", metric: "rsi_14", op: "lt", value: 30 },
      ],
    };
    expect(validateStrategy(s).ok).toBe(true);
  });

  it("rejects over-allocation", () => {
    const s = defaultStrategy();
    s.risk.positionSizePct = 40;
    s.risk.maxOpenPositions = 3;
    expect(validateStrategy(s).ok).toBe(false);
  });

  it("rejects out-of-range RSI", () => {
    const s = defaultStrategy();
    s.entry.conditions = [{ id: "a", metric: "rsi_14", op: "gt", value: 140 }];
    expect(validateStrategy(s).ok).toBe(false);
  });
});

describe("market", () => {
  it("is deterministic and prefix-stable", () => {
    const a = createMarket(42, 60);
    a.ensureLength(100);
    const b = createMarket(42, 60);
    b.ensureLength(300);
    for (let bar = 0; bar < 100; bar++) {
      expect(a.close(0, bar)).toBe(b.close(0, bar));
    }
  });
});

const permissions = (overrides: Partial<Permissions> = {}): Permissions => ({
  ...defaultPermissions(1),
  tradingEnabled: true,
  maxTradeSize: 0.1,
  ...overrides,
});
const context = (overrides: Partial<RiskContext> = {}): RiskContext => ({
  emergencyStopped: false,
  rentalActive: true,
  availableCash: 1,
  equity: 1,
  dayStartEquity: 1,
  openPositions: 0,
  holdsToken: false,
  ...overrides,
});
const buy = { side: "buy" as const, tokenId: "sim:nova", amount: 0.05, expectedSlippageBps: 20, dex: "uniswap-v3" as const, reason: "test" };

describe("risk engine", () => {
  it("blocks all trading until the renter enables it", () => {
    const decision = checkTrade(buy, defaultPermissions(1), context());
    expect(decision.approved).toBe(false);
  });

  it("approves a compliant buy", () => {
    expect(checkTrade(buy, permissions(), context()).approved).toBe(true);
  });

  it("clamps size to the renter's max trade size", () => {
    const decision = checkTrade({ ...buy, amount: 0.5 }, permissions(), context());
    expect(decision.approved && decision.amount).toBe(0.1);
  });

  it("blocks buys after the daily loss limit", () => {
    const decision = checkTrade(buy, permissions({ maxDailyLossPct: 5 }), context({ equity: 0.94, dayStartEquity: 1 }));
    expect(decision.approved).toBe(false);
  });

  it("blocks new positions when the rental has expired but allows exits", () => {
    expect(checkTrade(buy, permissions(), context({ rentalActive: false })).approved).toBe(false);
    const sell = { ...buy, side: "sell" as const };
    expect(checkTrade(sell, permissions(), context({ rentalActive: false, holdsToken: true })).approved).toBe(true);
  });

  it("enforces emergency stop, slippage, token and dex allowlists", () => {
    expect(checkTrade(buy, permissions(), context({ emergencyStopped: true })).approved).toBe(false);
    expect(checkTrade({ ...buy, expectedSlippageBps: 500 }, permissions(), context()).approved).toBe(false);
    expect(checkTrade(buy, permissions({ approvedTokens: ["sim:orbt"] }), context()).approved).toBe(false);
    expect(checkTrade(buy, permissions({ approvedDexes: ["uniswap-v2"] }), context()).approved).toBe(false);
  });

  it("rejects invalid amounts", () => {
    expect(checkTrade({ ...buy, amount: Number.NaN }, permissions(), context()).approved).toBe(false);
    expect(checkTrade({ ...buy, amount: -1 }, permissions(), context()).approved).toBe(false);
  });
});

describe("backtest", () => {
  it("is reproducible and accounts for fees", () => {
    const input = { strategy: defaultStrategy(), capital: 1, days: 30, seed: 7, usdPerQuote: 3000, endTime: 1_700_000_000_000 };
    const a = runBacktest(input);
    const b = runBacktest(input);
    expect(a.finalEquity).toBe(b.finalEquity);
    expect(a.stats.totalTrades).toBeGreaterThan(0);
    expect(a.feesPaid).toBeGreaterThan(0);
    expect(a.dataSource).toBe("synthetic");
  });

  it("refuses invalid strategies", () => {
    const s = defaultStrategy();
    s.entry.conditions = [];
    expect(() => runBacktest({ strategy: s, capital: 1, days: 5, seed: 1, usdPerQuote: 1 })).toThrow();
  });
});

describe("performance math", () => {
  it("computes max drawdown", () => {
    expect(maxDrawdownPct([{ time: 0, equity: 100 }, { time: 1, equity: 120 }, { time: 2, equity: 90 }, { time: 3, equity: 130 }])).toBeCloseTo(25);
  });

  it("excludes deposits from time-weighted return", () => {
    const curve = [
      { time: 0, equity: 100 },
      { time: 1, equity: 110 },
      { time: 2, equity: 210 }, // +100 deposit
      { time: 3, equity: 231 },
    ];
    expect(timeWeightedReturnPct(curve, [{ time: 2, amount: 100 }])).toBeCloseTo(21, 5);
  });
});

describe("leaderboard eligibility", () => {
  const record = (overrides: Partial<InstanceRecord>): InstanceRecord => ({
    instanceId: Math.random().toString(),
    renterId: "r1",
    creatorOwned: false,
    source: "onchain",
    roiPct: 10,
    maxDrawdownPct: 5,
    closedTrades: 20,
    winningTrades: 10,
    trackRecordDays: 30,
    ...overrides,
  });

  it("excludes creator-owned instances and requires independent renters", () => {
    const result = aggregateAgent(
      [record({ renterId: "creator", creatorOwned: true, roiPct: 900 }), record({ renterId: "a" }), record({ renterId: "b" })],
      PRODUCTION_RULES,
    );
    expect(result.eligible).toBe(false);
    expect(result.instances).toBe(2);
    expect(result.roiPct).toBe(10);
  });

  it("uses the median so one outlier wallet cannot carry an agent", () => {
    const result = aggregateAgent(
      [record({ renterId: "a", roiPct: 2 }), record({ renterId: "b", roiPct: 4 }), record({ renterId: "c", roiPct: 500 })],
      PRODUCTION_RULES,
    );
    expect(result.eligible).toBe(true);
    expect(result.roiPct).toBe(4);
  });

  it("ignores simulated records in production rules", () => {
    const records = ["a", "b", "c"].map((renterId) => record({ renterId, source: "simulated" }));
    expect(aggregateAgent(records, PRODUCTION_RULES).instances).toBe(0);
    expect(aggregateAgent(records, DEMO_RULES).eligible).toBe(true);
  });
});

describe("rental fees", () => {
  it("splits 85/15 and always sums to gross", () => {
    const gross = toUnits("10", 6);
    const { creator, platform } = splitRental(gross, 1500);
    expect(fromUnits(creator, 6)).toBe("8.5");
    expect(fromUnits(platform, 6)).toBe("1.5");
    const odd = 1_000_001n;
    const split = splitRental(odd, 1500);
    expect(split.creator + split.platform).toBe(odd);
  });

  it("rejects fees above the cap", () => {
    expect(() => splitRental(100n, 5000)).toThrow();
  });
});

describe("payment token registry", () => {
  it("pays rentals in $STRAVA only", () => {
    const tokens = buildPaymentTokens({});
    expect(tokens.map((t) => t.symbol)).toEqual(["STRAVA"]);
    expect(tokens[0]!.address).toBe(STRAVA_TOKEN);
    expect(tokens[0]!.decimals).toBe(18);
  });
});

describe("prompt parser", () => {
  it("extracts the example prompt", () => {
    const parsed = parseStrategyPrompt(
      "Create an agent that finds new tokens with increasing volume, liquidity above $50,000, and strong buying momentum. Use a 20% take profit and 8% stop loss.",
    );
    expect(parsed.strategy.exit.takeProfitPct).toBe(20);
    expect(parsed.strategy.exit.stopLossPct).toBe(8);
    const metrics = parsed.strategy.entry.conditions.map((c) => c.metric);
    expect(metrics).toEqual(expect.arrayContaining(["liquidity_usd", "volume_change_pct", "buy_pressure_pct", "token_age_hours"]));
    expect(validateStrategy(parsed.strategy).ok).toBe(true);
  });

  it("flags conflicting intent", () => {
    const parsed = parseStrategyPrompt("A low risk agent with 50% per trade and a 40% stop loss");
    expect(parsed.conflicts.length).toBeGreaterThan(0);
  });
});
