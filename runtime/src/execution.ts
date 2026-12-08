import { createPublicClient, createWalletClient, encodeFunctionData, http, parseAbi, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { ROBINHOOD_CHAIN, type DexId } from "@agentex/shared";

/**
 * Execution infrastructure (production path).
 *
 *   strategy → risk engine → ExecutionManager.executeSwap(accountId, router, tokenIn, tokenOut, amountIn, minOut, calldata)
 *                                └─ checks rental active, renter permissions, router allowlist, limits
 *                                └─ AgentVault approves exact amountIn, calls router, verifies ≥ minOut arrived in the vault
 *
 * Nothing here is hardcoded: DEX quoter/router addresses come from env and are only used when
 * DEX_ADDRESSES_VERIFIED=true (an operator must check them against Uniswap's official deployment
 * list and the block explorer first). The executor key can only call ExecutionManager; it never
 * holds or can withdraw renter funds.
 */

const env = process.env;
// Mainnet only: Robinhood Chain (4663).
const chain = ROBINHOOD_CHAIN;
const isAddress = (v: string | undefined): v is Address => !!v && /^0x[a-fA-F0-9]{40}$/.test(v);

const dexConfig = {
  verified: env.DEX_ADDRESSES_VERIFIED === "true",
  quoter: env.UNISWAP_V3_QUOTER,
  router: env.UNISWAP_V3_SWAP_ROUTER,
};

export const describeExecution = () => ({
  chain: chain.name,
  chainId: chain.id,
  marketData: env.MARKET_DATA_PROVIDER ? `configured (${env.MARKET_DATA_PROVIDER}) — adapter not yet implemented` : "synthetic only",
  uniswapV3:
    isAddress(dexConfig.quoter) && isAddress(dexConfig.router)
      ? dexConfig.verified
        ? "configured"
        : "addresses set but DEX_ADDRESSES_VERIFIED is not true — disabled"
      : "not configured",
  executionManager: isAddress(env.EXECUTION_MANAGER_ADDRESS) ? "configured" : "waiting for contract deployment",
  executorKey: env.EXECUTOR_PRIVATE_KEY ? "present" : "missing",
});

const quoterAbi = parseAbi([
  "function quoteExactInputSingle((address tokenIn, address tokenOut, uint256 amountIn, uint24 fee, uint160 sqrtPriceLimitX96) params) returns (uint256 amountOut, uint160 sqrtPriceX96After, uint32 initializedTicksCrossed, uint256 gasEstimate)",
]);
const swapRouterAbi = parseAbi([
  "function exactInputSingle((address tokenIn, address tokenOut, uint24 fee, address recipient, uint256 amountIn, uint256 amountOutMinimum, uint160 sqrtPriceLimitX96) params) payable returns (uint256 amountOut)",
]);
const executionManagerAbi = parseAbi([
  "function executeSwap(uint256 accountId, address router, address tokenIn, address tokenOut, uint256 amountIn, uint256 minAmountOut, bytes data) returns (uint256 amountOut)",
]);

export type Quote = { amountOut: bigint; gasEstimate: bigint };

export interface DexAdapter {
  readonly id: DexId;
  quote(tokenIn: Address, tokenOut: Address, amountIn: bigint): Promise<Quote>;
  buildSwap(tokenIn: Address, tokenOut: Address, amountIn: bigint, minAmountOut: bigint, recipient: Address): { router: Address; data: Hex };
}

const publicClient = () => createPublicClient({ transport: http(env.RPC_URL ?? chain.rpcUrl) });

export class UniswapV3Adapter implements DexAdapter {
  readonly id = "uniswap-v3" as const;
  constructor(
    private readonly quoter: Address,
    private readonly router: Address,
    private readonly feeTier = 3000,
  ) {}

  static fromEnv(): UniswapV3Adapter {
    if (!dexConfig.verified || !isAddress(dexConfig.quoter) || !isAddress(dexConfig.router)) {
      throw new Error("Uniswap v3 adapter is not configured with verified addresses");
    }
    return new UniswapV3Adapter(dexConfig.quoter, dexConfig.router, Number(env.UNISWAP_V3_FEE_TIER ?? 3000));
  }

  async quote(tokenIn: Address, tokenOut: Address, amountIn: bigint): Promise<Quote> {
    // QuoterV2 is non-view; simulate it with eth_call.
    const { result } = await publicClient().simulateContract({
      address: this.quoter,
      abi: quoterAbi,
      functionName: "quoteExactInputSingle",
      args: [{ tokenIn, tokenOut, amountIn, fee: this.feeTier, sqrtPriceLimitX96: 0n }],
    });
    return { amountOut: result[0], gasEstimate: result[3] };
  }

  buildSwap(tokenIn: Address, tokenOut: Address, amountIn: bigint, minAmountOut: bigint, recipient: Address) {
    return {
      router: this.router,
      data: encodeFunctionData({
        abi: swapRouterAbi,
        functionName: "exactInputSingle",
        args: [{ tokenIn, tokenOut, fee: this.feeTier, recipient, amountIn, amountOutMinimum: minAmountOut, sqrtPriceLimitX96: 0n }],
      }),
    };
  }
}

/** Applies the renter's slippage limit to a fresh quote. */
export const minOutWithSlippage = (quoted: bigint, maxSlippageBps: number) => (quoted * BigInt(10_000 - maxSlippageBps)) / 10_000n;

export type OnchainTrade = { accountId: bigint; tokenIn: Address; tokenOut: Address; amountIn: bigint; maxSlippageBps: number; vault: Address };

/**
 * Submits an approved trade through ExecutionManager: quote → slippage bound → simulate → send →
 * wait for receipt. Failed simulations are never broadcast.
 */
export const executeOnchain = async (adapter: DexAdapter, trade: OnchainTrade) => {
  if (!isAddress(env.EXECUTION_MANAGER_ADDRESS) || !env.EXECUTOR_PRIVATE_KEY) throw new Error("ExecutionManager or executor key not configured");
  const account = privateKeyToAccount(env.EXECUTOR_PRIVATE_KEY as Hex);
  const quote = await adapter.quote(trade.tokenIn, trade.tokenOut, trade.amountIn);
  const minOut = minOutWithSlippage(quote.amountOut, trade.maxSlippageBps);
  const swap = adapter.buildSwap(trade.tokenIn, trade.tokenOut, trade.amountIn, minOut, trade.vault);
  const client = publicClient();
  const { request } = await client.simulateContract({
    account,
    address: env.EXECUTION_MANAGER_ADDRESS,
    abi: executionManagerAbi,
    functionName: "executeSwap",
    args: [trade.accountId, swap.router, trade.tokenIn, trade.tokenOut, trade.amountIn, minOut, swap.data],
  });
  const wallet = createWalletClient({ account, transport: http(env.RPC_URL ?? chain.rpcUrl) });
  const hash = await wallet.writeContract(request);
  const receipt = await client.waitForTransactionReceipt({ hash, timeout: 60_000 });
  if (receipt.status !== "success") throw new Error(`Swap reverted: ${hash}`);
  return { hash, quotedOut: quote.amountOut, minOut, gasUsed: receipt.gasUsed };
};
