import { ethers, network } from "hardhat";
import { copyFileSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Full deploy to Elysium mainnet (Kinetiq's Hyperliquid L2, chain 99901, gas token HYPE): core contracts,
 * wiring, WHYPE, StravaV4Adapter on the Uniswap v4 PoolManager (where $STRAVA trades) and $STRAVA as a
 * rental payment token next to native HYPE. Writes deployments/elysium.json (a previous file is archived).
 *
 *   DEPLOYER_PRIVATE_KEY=0x... EXECUTOR_ADDRESS=0x... CONFIRM_MAINNET=yes \
 *   pnpm --filter @agentex/contracts exec hardhat run scripts/deploy-elysium.ts --network elysium
 *
 * Dry run on a local fork: FORK=1 FORK_CHAIN=elysium DRY_RUN=1 EXECUTOR_ADDRESS=0x... hardhat run scripts/deploy-elysium.ts
 *
 * Addresses: WHYPE and PoolManager from Uniswap's Elysium (99901) deployments, checked on-chain
 * (WHYPE name/symbol, PoolManager holds the HYPE/STRAVA pool's Initialize event).
 */
const WHYPE = "0xbA876237B0F021A6c6D852d6c26E107997cC5E81";
const POOL_MANAGER = "0xE2e105d3F7209A9DA11f83cCf3E7398a753823F1";
const STRAVA = "0x81b963c346a0375a019d0f1965386f5067be2d10";
/** The $STRAVA launch pool: native HYPE / STRAVA, dynamic fee, tick spacing 200, launchpad hook. */
const STRAVA_POOL = { currency0: ethers.ZeroAddress, currency1: STRAVA, fee: 0x800000, tickSpacing: 200, hooks: "0x6b1216a40b65c83e9c9e18a562c446697b8cf8ec" };

const main = async () => {
  const dryRun = process.env.DRY_RUN === "1";
  if ((network.name !== "elysium" && !dryRun) || (network.name === "elysium" && process.env.CONFIRM_MAINNET !== "yes")) throw new Error("Run with --network elysium and CONFIRM_MAINNET=yes");
  const executor = process.env.EXECUTOR_ADDRESS;
  if (!executor || !ethers.isAddress(executor)) throw new Error("Set EXECUTOR_ADDRESS");
  const [deployer] = await ethers.getSigners();
  if (!deployer) throw new Error("No deployer account. Set DEPLOYER_PRIVATE_KEY.");
  const treasury = process.env.TREASURY_ADDRESS ?? deployer.address;
  const feeBps = Number(process.env.PLATFORM_FEE_BPS ?? 1500);

  const file = join(__dirname, "..", "deployments", dryRun ? "elysium.dry-run.json" : "elysium.json");
  const out: Record<string, unknown> = {
    network: network.name,
    chainId: Number((await ethers.provider.getNetwork()).chainId),
    deployedAt: new Date().toISOString().slice(0, 10),
    deployer: deployer.address,
    treasury,
    executor,
    platformFeeBps: feeBps,
    token: STRAVA,
  };
  const save = () => writeFileSync(file, JSON.stringify(out, null, 2));
  if (existsSync(file) && !dryRun) copyFileSync(file, file.replace(/\.json$/, `.archived-${Date.now()}.json`));

  console.log(`Deploying to ${network.name} (chainId ${out.chainId}) from ${deployer.address}`);
  console.log("balance", ethers.formatEther(await ethers.provider.getBalance(deployer.address)), "HYPE");

  const deploy = async (name: string, ...args: unknown[]) => {
    const c = await (await ethers.getContractFactory(name)).deploy(...args);
    await c.waitForDeployment();
    out[name] = await c.getAddress();
    save();
    console.log(name, out[name], "tx", c.deploymentTransaction()?.hash);
    return c as any;
  };
  const post: Record<string, unknown> = {};
  out.postDeploy = post;
  const step = async (label: string, send: Promise<any>, extra: Record<string, unknown> = {}) => {
    const tx = await send;
    await tx.wait();
    post[label] = { ...extra, tx: tx.hash };
    save();
    console.log(label, tx.hash);
  };

  await deploy("AgentRegistry", deployer.address);
  const marketplace = await deploy("RentalMarketplace", out.AgentRegistry, deployer.address, treasury, feeBps);
  const vault = await deploy("AgentVault", out.RentalMarketplace, deployer.address);
  const performance = await deploy("PerformanceRegistry", deployer.address);
  const manager = await deploy("ExecutionManager", out.AgentVault, out.RentalMarketplace, out.PerformanceRegistry, deployer.address);

  await step("AgentVault.setExecutionManager", vault.setExecutionManager(out.ExecutionManager));
  await step("RentalMarketplace.grantRole(EXECUTION_ROLE, ExecutionManager)", marketplace.grantRole(await marketplace.EXECUTION_ROLE(), out.ExecutionManager));
  await step("PerformanceRegistry.grantRole(RECORDER_ROLE, ExecutionManager)", performance.grantRole(await performance.RECORDER_ROLE(), out.ExecutionManager));
  await step("ExecutionManager.grantRole(EXECUTOR_ROLE)", manager.grantRole(await manager.EXECUTOR_ROLE(), executor), { executor });

  await step("AgentVault.setWeth", vault.setWeth(WHYPE), { weth: WHYPE, name: "WHYPE" });
  await step("RentalMarketplace.setTokenAllowed", marketplace.setTokenAllowed(STRAVA, true), { token: STRAVA, name: "STRAVA (18 decimals)" });

  const adapter = await deploy("StravaV4Adapter", POOL_MANAGER, WHYPE);
  if ((await adapter.poolManager()).toLowerCase() !== POOL_MANAGER.toLowerCase() || (await adapter.weth()).toLowerCase() !== WHYPE.toLowerCase()) throw new Error("adapter constructor args mismatch");
  await step("ExecutionManager.setRouterVerified(StravaV4Adapter)", manager.setRouterVerified(out.StravaV4Adapter, true), { router: out.StravaV4Adapter });

  out.uniswap = { poolManager: POOL_MANAGER, stravaPool: STRAVA_POOL };
  save();
  console.log("\nDONE", JSON.stringify(out, null, 2));
  console.log("balance left", ethers.formatEther(await ethers.provider.getBalance(deployer.address)), "HYPE");
};

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
