import { evaluateGroup, type Market } from "./market";
import { checkTrade, type Permissions, type RiskContext, type TradeInstruction } from "./risk";
import type { Strategy } from "./strategy";

/**
 * Strategy execution engine (simulation adapter).
 *
 * One `step` = one bar: evaluate exits, then entries, route every instruction through the risk
 * engine, and fill approved instructions against the synthetic market with fees, gas and price
 * impact. The backtester, paper trading and demo-mode rented instances all use this same code
 * path, so a strategy behaves identically across them. Real execution swaps the fill function for
 * the on-chain adapter in apps/agent-runtime.
 */

export type FeeModel = { dexFeeBps: number; gasPerSwap: number };
export const DEFAULT_FEES: FeeModel = { dexFeeBps: 30, gasPerSwap: 0.05 };

export type Position = {
  tokenIndex: number;
  tokenId: string;
  symbol: string;
  qty: number;
  entryPrice: number;
  costBasis: number;
  peakPrice: number;
  openedBar: number;
  openedAt: number;
};

export type Fill = {
  id: string;
  bar: number;
  time: number;
  side: "buy" | "sell";
  tokenId: string;
  symbol: string;
  price: number;
  qty: number;
  notional: number;
  fee: number;
  gas: number;
  slippageBps: number;
  realizedPnl: number | null;
  realizedPnlPct: number | null;
  reason: string;
};

export type EngineLog = { time: number; level: "info" | "signal" | "trade" | "risk" | "warn"; message: string };

export type EngineState = {
  cash: number;
  positions: Position[];
  fills: Fill[];
  logs: EngineLog[];
  equityCurve: { time: number; equity: number }[];
  dayStartEquity: number;
  currentDay: number;
  cooldowns: Record<string, number>;
  lastBar: number;
  fillCounter: number;
  feesPaid: number;
  gasPaid: number;
};

export type StepMode = "normal" | "exit_only" | "liquidate";

export type StepContext = {
  market: Market;
  strategy: Strategy;
  permissions: Permissions;
  fees: FeeModel;
  bar: number;
  time: number;
  mode: StepMode;
  emergencyStopped: boolean;
  rentalActive: boolean;
  maxLogs?: number;
  recordEquity?: boolean;
};

export const createEngineState = (capital: number, startBar: number): EngineState => ({
  cash: capital,
  positions: [],
  fills: [],
  logs: [],
  equityCurve: [],
  dayStartEquity: capital,
  currentDay: -1,
  cooldowns: {},
  lastBar: startBar - 1,
  fillCounter: 0,
  feesPaid: 0,
  gasPaid: 0,
});

export const markToMarket = (state: EngineState, market: Market, bar: number) => {
  let value = state.cash;
  for (const position of state.positions) {
    const price = market.close(position.tokenIndex, bar) ?? position.entryPrice;
    value += position.qty * price;
  }
  return value;
};

export const unrealizedPnl = (state: EngineState, market: Market, bar: number) =>
  state.positions.reduce((sum, p) => sum + p.qty * (market.close(p.tokenIndex, bar) ?? p.entryPrice) - p.costBasis, 0);

/** Price impact for a constant-product pool: trade size relative to pool depth. */
const estimateSlippageBps = (notionalUsd: number, liquidityUsd: number) =>
  liquidityUsd > 0 ? Math.round((notionalUsd / (liquidityUsd / 2)) * 10_000) : Number.POSITIVE_INFINITY;

const log = (state: EngineState, ctx: StepContext, level: EngineLog["level"], message: string) => {
  state.logs.push({ time: ctx.time, level, message });
  const limit = ctx.maxLogs ?? 400;
  if (state.logs.length > limit) state.logs.splice(0, state.logs.length - limit);
};

/** Quote-asset notional → USD for liquidity/slippage math. Demo uses a fixed reference rate. */
export type QuoteRate = { usdPerQuote: number };

const riskContext = (state: EngineState, ctx: StepContext, equity: number, holdsToken: boolean): RiskContext => ({
  emergencyStopped: ctx.emergencyStopped,
  rentalActive: ctx.rentalActive,
  availableCash: state.cash,
  equity,
  dayStartEquity: state.dayStartEquity,
  openPositions: state.positions.length,
  holdsToken,
});

const closePosition = (state: EngineState, ctx: StepContext, position: Position, price: number, reason: string, usdPerQuote: number) => {
  const gross = position.qty * price;
  const liquidity = ctx.market.metric(position.tokenIndex, ctx.bar, "liquidity_usd") ?? 0;
  const slippageBps = Math.min(estimateSlippageBps(gross * usdPerQuote, liquidity), 2_000);
  const afterSlippage = gross * (1 - slippageBps / 10_000);
  const fee = afterSlippage * (ctx.fees.dexFeeBps / 10_000);
  const gas = ctx.fees.gasPerSwap / usdPerQuote;
  const proceeds = afterSlippage - fee - gas;
  const pnl = proceeds - position.costBasis;
  state.cash += proceeds;
  state.feesPaid += fee;
  state.gasPaid += gas;
  state.positions = state.positions.filter((p) => p !== position);
  state.cooldowns[position.tokenId] = ctx.bar + ctx.strategy.risk.cooldownBars;
  const fill: Fill = {
    id: `f${++state.fillCounter}`,
    bar: ctx.bar,
    time: ctx.time,
    side: "sell",
    tokenId: position.tokenId,
    symbol: position.symbol,
    price,
    qty: position.qty,
    notional: gross,
    fee,
    gas,
    slippageBps,
    realizedPnl: pnl,
    realizedPnlPct: (pnl / position.costBasis) * 100,
    reason,
  };
  state.fills.push(fill);
  log(state, ctx, "trade", `SELL ${position.symbol} @ ${price.toPrecision(5)} · ${reason} · PnL ${pnl >= 0 ? "+" : ""}${pnl.toFixed(5)}`);
};

const exitReason = (ctx: StepContext, position: Position, price: number): string | null => {
  const { exit } = ctx.strategy;
  const changePct = (price / position.entryPrice - 1) * 100;
  if (changePct >= exit.takeProfitPct) return `take profit (+${changePct.toFixed(1)}%)`;
  if (changePct <= -exit.stopLossPct) return `stop loss (${changePct.toFixed(1)}%)`;
  if (exit.trailingStopPct && position.peakPrice > position.entryPrice) {
    const fromPeak = (price / position.peakPrice - 1) * 100;
    if (fromPeak <= -exit.trailingStopPct) return `trailing stop (${fromPeak.toFixed(1)}% from peak)`;
  }
  if (exit.maxHoldBars && ctx.bar - position.openedBar >= exit.maxHoldBars) return "max hold time";
  if (exit.rules && evaluateGroup(ctx.market, position.tokenIndex, ctx.bar, exit.rules)) return "exit rule";
  return null;
};

export const step = (state: EngineState, ctx: StepContext, rate: QuoteRate = { usdPerQuote: 1 }) => {
  const { market, strategy, permissions, bar } = ctx;
  const usdPerQuote = rate.usdPerQuote;
  const day = Math.floor(ctx.time / 86_400_000);
  if (day !== state.currentDay) {
    state.currentDay = day;
    state.dayStartEquity = markToMarket(state, market, bar);
  }

  // Exits
  for (const position of [...state.positions]) {
    const price = market.close(position.tokenIndex, bar);
    if (price === null) continue;
    position.peakPrice = Math.max(position.peakPrice, price);
    const reason = ctx.mode === "liquidate" ? "rental expired · closing per renter policy" : exitReason(ctx, position, price);
    if (!reason) continue;
    const instruction: TradeInstruction = {
      side: "sell",
      tokenId: position.tokenId,
      amount: position.qty * price,
      expectedSlippageBps: 0,
      dex: permissions.approvedDexes[0] ?? "uniswap-v3",
      reason,
    };
    const decision = checkTrade(instruction, permissions, riskContext(state, ctx, markToMarket(state, market, bar), true));
    if (!decision.approved) {
      log(state, ctx, "risk", `Blocked SELL ${position.symbol}: ${decision.reasons.join(" ")}`);
      continue;
    }
    closePosition(state, ctx, position, price, reason, usdPerQuote);
  }

  // Entries
  if (ctx.mode === "normal" && !ctx.emergencyStopped) {
    const slots = Math.min(strategy.risk.maxOpenPositions, permissions.maxOpenPositions) - state.positions.length;
    if (slots > 0) {
      const candidates: { tokenIndex: number; score: number }[] = [];
      market.tokens.forEach((token, tokenIndex) => {
        if (state.positions.some((p) => p.tokenIndex === tokenIndex)) return;
        if ((state.cooldowns[token.id] ?? -1) > bar) return;
        if (strategy.market.pairs.length && !strategy.market.pairs.includes(token.symbol)) return;
        const liquidity = market.metric(tokenIndex, bar, "liquidity_usd");
        const volume = market.metric(tokenIndex, bar, "volume_24h_usd");
        if (liquidity === null || volume === null) return;
        if (liquidity < strategy.market.minLiquidityUsd || volume < strategy.market.minVolumeUsd) return;
        if (!evaluateGroup(market, tokenIndex, bar, strategy.entry)) return;
        candidates.push({ tokenIndex, score: market.metric(tokenIndex, bar, "volume_change_pct") ?? 0 });
      });
      candidates.sort((a, b) => b.score - a.score);

      for (const candidate of candidates.slice(0, slots)) {
        const token = market.tokens[candidate.tokenIndex]!;
        const price = market.close(candidate.tokenIndex, bar)!;
        const equity = markToMarket(state, market, bar);
        const desired = (equity * strategy.risk.positionSizePct) / 100;
        const liquidity = market.metric(candidate.tokenIndex, bar, "liquidity_usd") ?? 0;
        const slippageBps = estimateSlippageBps(desired * usdPerQuote, liquidity);
        const maxSlippage = Math.min(strategy.risk.maxSlippageBps, permissions.maxSlippageBps);
        log(state, ctx, "signal", `BUY signal ${token.symbol} @ ${price.toPrecision(5)}`);
        if (slippageBps > maxSlippage) {
          log(state, ctx, "risk", `Skipped ${token.symbol}: price impact ${slippageBps} bps > ${maxSlippage} bps`);
          continue;
        }
        const decision = checkTrade(
          { side: "buy", tokenId: token.id, amount: desired, expectedSlippageBps: slippageBps, dex: strategy.market.dexes[0] ?? "uniswap-v3", reason: "entry rules" },
          permissions,
          riskContext(state, ctx, equity, false),
        );
        if (!decision.approved) {
          log(state, ctx, "risk", `Blocked BUY ${token.symbol}: ${decision.reasons.join(" ")}`);
          continue;
        }
        decision.notes.forEach((note) => log(state, ctx, "risk", `${token.symbol}: ${note}`));
        const gas = ctx.fees.gasPerSwap / usdPerQuote;
        const spend = decision.amount;
        const fee = spend * (ctx.fees.dexFeeBps / 10_000);
        const netIn = spend - fee - gas;
        if (netIn <= 0) continue;
        const fillPrice = price * (1 + slippageBps / 10_000);
        const qty = netIn / fillPrice;
        state.cash -= spend;
        state.feesPaid += fee;
        state.gasPaid += gas;
        state.positions.push({
          tokenIndex: candidate.tokenIndex,
          tokenId: token.id,
          symbol: token.symbol,
          qty,
          entryPrice: fillPrice,
          costBasis: spend,
          peakPrice: fillPrice,
          openedBar: bar,
          openedAt: ctx.time,
        });
        state.fills.push({
          id: `f${++state.fillCounter}`,
          bar,
          time: ctx.time,
          side: "buy",
          tokenId: token.id,
          symbol: token.symbol,
          price: fillPrice,
          qty,
          notional: spend,
          fee,
          gas,
          slippageBps,
          realizedPnl: null,
          realizedPnlPct: null,
          reason: "entry rules",
        });
        log(state, ctx, "trade", `BUY ${token.symbol} ${qty.toPrecision(4)} @ ${fillPrice.toPrecision(5)} (${spend.toFixed(5)} spent)`);
      }
    }
  }

  state.lastBar = bar;
  if (ctx.recordEquity !== false) state.equityCurve.push({ time: ctx.time, equity: markToMarket(state, market, bar) });
};
