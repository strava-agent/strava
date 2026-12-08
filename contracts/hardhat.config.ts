import type { HardhatUserConfig } from "hardhat/config";
import "@nomicfoundation/hardhat-toolbox";

const deployerKey = process.env.DEPLOYER_PRIVATE_KEY;

// Mainnet-fork mode for fork tests only (FORK=1). Never sends transactions to the live network.
// Default RPC is dRPC: publicnode refuses state reads on any non-head block ("Archive requests require
// a personal token"), which breaks pinned forks. FORK_BLOCK pins the fork block (cache-friendly); FORK_BLOCK=latest forks the chain head.
const fork = process.env.FORK === "1";
const DEFAULT_FORK_BLOCK = 114_035_000;
const forkBlock = process.env.FORK_BLOCK === "latest" ? undefined : Number(process.env.FORK_BLOCK ?? DEFAULT_FORK_BLOCK);

const config: HardhatUserConfig = {
  solidity: {
    version: "0.8.24",
    settings: { optimizer: { enabled: true, runs: 200 }, evmVersion: "cancun" },
  },
  networks: {
    hardhat: fork
      ? {
          chainId: 4663,
          hardfork: "cancun",
          forking: {
            url: process.env.FORK_RPC_URL ?? "https://robinhood.drpc.org",
            ...(forkBlock !== undefined ? { blockNumber: forkBlock } : {}),
          },
          chains: { 4663: { hardforkHistory: { cancun: 0 } } },
        }
      : {},
    // Mainnet only. Chain ID from https://docs.robinhood.com/chain/connecting
    robinhood: {
      url: process.env.ROBINHOOD_RPC_URL ?? "https://rpc.mainnet.chain.robinhood.com",
      chainId: 4663,
      accounts: deployerKey ? [deployerKey] : [],
    },
  },
  mocha: { timeout: fork ? 600_000 : 40_000 },
  gasReporter: { enabled: process.env.REPORT_GAS === "true" },
};

export default config;
