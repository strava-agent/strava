import { ethers } from "hardhat";

export const DAY = 86_400;
export const ETH = ethers.ZeroAddress;

/** Deploys the full AGENTEX system wired together, with one active agent priced in ETH and USDG. */
export const deploySystem = async () => {
  const [admin, treasury, creator, renter, executor, stranger] = await ethers.getSigners();

  const Registry = await ethers.getContractFactory("AgentRegistry");
  const registry = await Registry.deploy(admin.address);
  const Marketplace = await ethers.getContractFactory("RentalMarketplace");
  const marketplace = await Marketplace.deploy(await registry.getAddress(), admin.address, treasury.address, 1500);
  const Vault = await ethers.getContractFactory("AgentVault");
  const vault = await Vault.deploy(await marketplace.getAddress(), admin.address);
  const Performance = await ethers.getContractFactory("PerformanceRegistry");
  const performance = await Performance.deploy(admin.address);
  const Manager = await ethers.getContractFactory("ExecutionManager");
  const manager = await Manager.deploy(await vault.getAddress(), await marketplace.getAddress(), await performance.getAddress(), admin.address);

  await vault.setExecutionManager(await manager.getAddress());
  await marketplace.grantRole(await marketplace.EXECUTION_ROLE(), await manager.getAddress());
  await performance.grantRole(await performance.RECORDER_ROLE(), await manager.getAddress());
  await manager.grantRole(await manager.EXECUTOR_ROLE(), executor.address);

  const Token = await ethers.getContractFactory("MockERC20");
  const usdg = await Token.deploy("Mock Global Dollar", "mUSDG", 6);
  const base = await Token.deploy("Mock Wrapped Ether", "mWETH", 18);
  const alt = await Token.deploy("Mock Alt", "mALT", 18);
  await marketplace.setTokenAllowed(await usdg.getAddress(), true);

  const Router = await ethers.getContractFactory("MockRouter");
  const router = await Router.deploy();
  await manager.setRouterVerified(await router.getAddress(), true);
  // Router liquidity
  await base.mint(await router.getAddress(), ethers.parseEther("1000"));
  await alt.mint(await router.getAddress(), ethers.parseEther("1000"));

  await registry.connect(creator).registerAgent(creator.address, "ipfs://agent-meta", ethers.id("strategy-v1"), "ipfs://v1");
  const agentId = 1n;
  await registry.setStatus(agentId, 2); // Active
  await marketplace.connect(creator).setPrice(agentId, 30, ETH, ethers.parseEther("0.01"));
  await marketplace.connect(creator).setPrice(agentId, 30, await usdg.getAddress(), 10_000_000n); // 10 USDG

  return { admin, treasury, creator, renter, executor, stranger, registry, marketplace, vault, performance, manager, usdg, base, alt, router, agentId };
};

export type System = Awaited<ReturnType<typeof deploySystem>>;

/** Renter rents the agent, opens a vault account on mWETH and funds it. */
export const rentAndFund = async (s: System, amount = ethers.parseEther("1")) => {
  await s.marketplace.connect(s.renter).rent(s.agentId, 30, ETH, { value: ethers.parseEther("0.01") });
  const rentalId = 1n;
  await s.vault.connect(s.renter).openAccount(rentalId, await s.base.getAddress());
  const accountId = 1n;
  await s.base.mint(s.renter.address, amount);
  await s.base.connect(s.renter).approve(await s.vault.getAddress(), amount);
  await s.vault.connect(s.renter).deposit(accountId, await s.base.getAddress(), amount);
  return { rentalId, accountId };
};

export const swapData = async (s: System, tokenIn: string, tokenOut: string, amountIn: bigint) =>
  s.router.interface.encodeFunctionData("swap", [tokenIn, tokenOut, amountIn, await s.vault.getAddress()]);
