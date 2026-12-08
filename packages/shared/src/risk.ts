import { z } from "zod";
import { SUPPORTED_DEXES } from "./strategy";

/**
 * Risk management engine.
 *
 * Every trade instruction, whether produced by a builder strategy, an AI-generated strategy or
 * creator SDK code, passes through `checkTrade` before it can reach an execution adapter. The
 * renter's permissions always win over the creator's strategy. The on-chain ExecutionManager
 * enforces the subset of these rules that can be checked without price oracles (see docs/security.md).
 */

export const permissionsSchema = z.object({
  tradingEnabled: z.boolean(),
  allowBuy: z.boolean(),
  allowSell: z.boolean(),
  maxTradeSize: z.number().positive(),
  maxOpenPositions: z.number().int().min(1).max(50),
  maxDailyLossPct: z.number().positive().max(100),
  maxSlippageBps: z.number().int().min(1).max(5_000),
  approvedTokens: z.array(z.string()).max(200),
  approvedDexes: z.array(z.enum(SUPPORTED_DEXES)).min(1),
  expiryPolicy: z.enum(["close_positions", "manage_exits"]),
});
export type Permissions = z.infer<typeof permissionsSchema>;

/** Trading is always off until the renter explicitly configures and enables it. */
export const defaultPermissions = (capital: number): Permissions => ({
  tradingEnabled: false,
  allowBuy: true,
  allowSell: true,
  maxTradeSize: +(capital * 0.1).toFixed(6),
  maxOpenPositions: 3,
  maxDailyLossPct: 5,
  maxSlippageBps: 100,
  approvedTokens: [],
  approvedDexes: ["uniswap-v4", "uniswap-v3"],
  expiryPolicy: "manage_exits",
});

export type TradeInstruction = {
  side: "buy" | "sell";
  tokenId: string;
  /** Notional size in the quote asset. */
  amount: number;
  expectedSlippageBps: number;
  dex: (typeof SUPPORTED_DEXES)[number];
  reason: string;
};

export type RiskContext = {
  emergencyStopped: boolean;
  rentalActive: boolean;
  availableCash: number;
  equity: number;
  dayStartEquity: number;
  openPositions: number;
  holdsToken: boolean;
};

export type RiskDecision =
  | { approved: true; amount: number; notes: string[] }
  | { approved: false; reasons: string[] };

export const dailyLossPct = (context: Pick<RiskContext, "equity" | "dayStartEquity">) =>
  context.dayStartEquity > 0 ? Math.max(0, (1 - context.equity / context.dayStartEquity) * 100) : 0;

export const checkTrade = (instruction: TradeInstruction, permissions: Permissions, context: RiskContext): RiskDecision => {
  const reasons: string[] = [];
  const notes: string[] = [];

  if (!Number.isFinite(instruction.amount) || instruction.amount <= 0) {
    return { approved: false, reasons: ["Invalid trade amount."] };
  }
  if (context.emergencyStopped) reasons.push("Emergency stop is active.");
  if (!permissions.tradingEnabled) reasons.push("Trading is not enabled by the renter.");
  if (!permissions.approvedDexes.includes(instruction.dex)) reasons.push(`DEX ${instruction.dex} is not approved.`);
  if (instruction.expectedSlippageBps > permissions.maxSlippageBps) {
    reasons.push(`Expected slippage ${instruction.expectedSlippageBps} bps exceeds the ${permissions.maxSlippageBps} bps limit.`);
  }

  if (instruction.side === "buy") {
    if (!permissions.allowBuy) reasons.push("Buy permission is disabled.");
    if (!context.rentalActive) reasons.push("Rental is not active; new positions are blocked.");
    if (permissions.approvedTokens.length > 0 && !permissions.approvedTokens.includes(instruction.tokenId)) {
      reasons.push("Token is not on the renter's approved list.");
    }
    if (context.holdsToken) reasons.push("A position in this token is already open.");
    if (context.openPositions >= permissions.maxOpenPositions) reasons.push("Maximum open positions reached.");
    const lossToday = dailyLossPct(context);
    if (lossToday >= permissions.maxDailyLossPct) {
      reasons.push(`Daily loss limit reached (${lossToday.toFixed(2)}% ≥ ${permissions.maxDailyLossPct}%).`);
    }
    if (reasons.length) return { approved: false, reasons };

    let amount = instruction.amount;
    if (amount > permissions.maxTradeSize) {
      notes.push(`Size reduced from ${amount.toFixed(4)} to the ${permissions.maxTradeSize} max trade size.`);
      amount = permissions.maxTradeSize;
    }
    if (amount > context.availableCash) {
      notes.push("Size reduced to available capital.");
      amount = context.availableCash;
    }
    if (amount <= 0) return { approved: false, reasons: ["No available capital."] };
    return { approved: true, amount, notes };
  }

  if (!permissions.allowSell) reasons.push("Sell permission is disabled.");
  if (!context.holdsToken) reasons.push("No open position in this token.");
  if (reasons.length) return { approved: false, reasons };
  return { approved: true, amount: instruction.amount, notes };
};
