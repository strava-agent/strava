import type { HardhatUserConfig } from "hardhat/config";
import "@nomicfoundation/hardhat-toolbox";

const deployerKey = process.env.DEPLOYER_PRIVATE_KEY;

// Mainnet-fork mode for fork tests only (FORK=1 FORK_CHAIN=elysium). Never sends transactions to the live network.
const fork = process.env.FORK === "1";
const RPC = process.env.ELYSIUM_RPC_URL ?? "https://rpc.elysium.kinetiq.xyz";

const config: HardhatUserConfig = {
  solidity: {
    version: "0.8.24",
    settings: { optimizer: { enabled: true, runs: 200 }, evmVersion: "cancun" },
  },
  networks: {
    hardhat: fork
      ? {
          chainId: 99901,
          hardfork: "cancun",
          forking: { url: process.env.FORK_RPC_URL ?? RPC },
          chains: { 99901: { hardforkHistory: { cancun: 0 } } },
        }
      : {},
    // Elysium mainnet: Kinetiq's Hyperliquid L2, gas token HYPE.
    elysium: {
      url: RPC,
      chainId: 99901,
      accounts: deployerKey ? [deployerKey] : [],
    },
  },
  mocha: { timeout: fork ? 600_000 : 40_000 },
  gasReporter: { enabled: process.env.REPORT_GAS === "true" },
};

export default config;
