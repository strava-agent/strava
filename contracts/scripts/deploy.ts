import { ethers, network } from "hardhat";

/**
 * Deploys and wires the Agent Strava contracts to Robinhood Chain mainnet (4663).
 *
 *   DEPLOYER_PRIVATE_KEY=0x... TREASURY_ADDRESS=0x... EXECUTOR_ADDRESS=0x... \
 *   pnpm --filter @agentex/contracts deploy:mainnet
 *
 * Deliberately NOT done here (operator steps after verifying addresses from official docs):
 *   - marketplace.setTokenAllowed(USDG)       ← verified USDG address + decimals
 *   - manager.setRouterVerified(router, true) ← verified Uniswap router address
 *   - vault.setWeth(WETH)                     ← verified WETH address
 * These contracts have NOT been independently audited. Mainnet deploys move real funds: get an audit first.
 */
const main = async () => {
  const [deployer] = await ethers.getSigners();
  if (!deployer) throw new Error("No deployer account. Set DEPLOYER_PRIVATE_KEY.");
  const treasury = process.env.TREASURY_ADDRESS ?? deployer.address;
  const executor = process.env.EXECUTOR_ADDRESS;
  const feeBps = Number(process.env.PLATFORM_FEE_BPS ?? 1500);
  if (network.name === "robinhood" && process.env.CONFIRM_MAINNET !== "yes") {
    throw new Error("Refusing mainnet deploy without CONFIRM_MAINNET=yes (and an independent audit).");
  }
  console.log(`Deploying to ${network.name} (chainId ${network.config.chainId}) from ${deployer.address}`);

  const registry = await (await ethers.getContractFactory("AgentRegistry")).deploy(deployer.address);
  const marketplace = await (await ethers.getContractFactory("RentalMarketplace")).deploy(await registry.getAddress(), deployer.address, treasury, feeBps);
  const vault = await (await ethers.getContractFactory("AgentVault")).deploy(await marketplace.getAddress(), deployer.address);
  const performance = await (await ethers.getContractFactory("PerformanceRegistry")).deploy(deployer.address);
  const manager = await (await ethers.getContractFactory("ExecutionManager")).deploy(await vault.getAddress(), await marketplace.getAddress(), await performance.getAddress(), deployer.address);

  await (await vault.setExecutionManager(await manager.getAddress())).wait();
  await (await marketplace.grantRole(await marketplace.EXECUTION_ROLE(), await manager.getAddress())).wait();
  await (await performance.grantRole(await performance.RECORDER_ROLE(), await manager.getAddress())).wait();
  if (executor) await (await manager.grantRole(await manager.EXECUTOR_ROLE(), executor)).wait();

  const addresses = {
    network: network.name,
    chainId: network.config.chainId,
    AgentRegistry: await registry.getAddress(),
    RentalMarketplace: await marketplace.getAddress(),
    AgentVault: await vault.getAddress(),
    PerformanceRegistry: await performance.getAddress(),
    ExecutionManager: await manager.getAddress(),
  };
  console.log(JSON.stringify(addresses, null, 2));
  console.log("\nSet in apps/web/.env.local:");
  console.log(`NEXT_PUBLIC_AGENT_REGISTRY_ADDRESS=${addresses.AgentRegistry}`);
  console.log(`NEXT_PUBLIC_RENTAL_MARKETPLACE_ADDRESS=${addresses.RentalMarketplace}`);
  console.log(`NEXT_PUBLIC_AGENT_VAULT_ADDRESS=${addresses.AgentVault}`);
  console.log(`EXECUTION_MANAGER_ADDRESS=${addresses.ExecutionManager}  # apps/agent-runtime`);
};

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
