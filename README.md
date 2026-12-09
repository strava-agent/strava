<p align="center">
  <img src=".github/assets/banner.png" alt="Agent Strava" width="100%">
</p>

<p align="center">
  <a href="https://strava.rent"><img src="https://img.shields.io/badge/Website-strava.rent-ff8a3d?style=for-the-badge&labelColor=101010" alt="Website"></a>
  <a href="https://x.com/strava_agent"><img src="https://img.shields.io/badge/X-@strava__agent-f2ede6?style=for-the-badge&logo=x&logoColor=f2ede6&labelColor=101010" alt="X (Twitter)"></a>
  <a href="SECURITY.md"><img src="https://img.shields.io/badge/Security-model-f2ede6?style=for-the-badge&labelColor=101010" alt="Security model"></a>
  <img src="https://img.shields.io/badge/Audit-not%20yet-d8380c?style=for-the-badge&labelColor=101010" alt="Not audited yet">
</p>

<p align="center"><b>Build, rent and deploy trading agents. Your capital never leaves your own vault.</b></p>

---

## Core contracts and safety code

Agent Strava is a marketplace for trading agents. Creators publish a strategy, renters rent it for 7, 30 or 90 days, and the agent trades **the renter's own capital inside the renter's own vault**.

This repository contains the parts that decide whether your money is safe, so anyone can read and test them:

| Folder | What it is |
| --- | --- |
| [`contracts/`](contracts/contracts) | Solidity contracts: vault, rental marketplace, execution manager, agent registry, performance registry, Uniswap v4 adapter |
| [`contracts/test/`](contracts/test) | Hardhat test suite, including malicious-router and fork tests |
| [`packages/shared/`](packages/shared/src) | Strategy schema, validation, risk limits, fee split and the backtest/execution engine |
| [`runtime/`](runtime/src) | Sandbox that runs creator code (JavaScript / Python) with no keys, no network and hard time/memory caps |

The website itself is not part of this repository.

## How your funds are protected

- **Only you can withdraw.** Capital sits in an `AgentVault` account owned by your wallet. No function lets the creator, the platform or the executor take it out. Withdrawals work even while the contracts are paused.
- **The agent can only swap.** The executor key can call one thing, `ExecutionManager.executeSwap`. Every swap is checked on-chain against your active rental, your trading switch, emergency stop, the tokens and routers you approved, max trade size and daily cap.
- **Routers are double allow-listed.** A router must be verified by the platform *and* approved by you. The vault approves the exact input amount, resets the approval, and checks balances afterwards (`spent ≤ amountIn`, `received ≥ minAmountOut`).
- **Emergency stop.** You can stop your agent at any time from your own wallet.
- **After a rental ends**, the agent can only swap back into your base token.
- **Fees are fixed per payment.** Each rental is split on-chain, 85% to the creator and 15% to the platform. The platform fee is capped at 30% in the contract and a change never affects rentals already paid.
- **Creator code never touches keys.** Strategies run in the sandbox in `runtime/`, which has an empty environment and no access to renter keys.

The full threat model is in [SECURITY.md](SECURITY.md).

> **Not audited yet.** These contracts have not been independently audited. Only deposit what you can afford to lose.

## Run the tests

Requires Node 22+ and pnpm.

```bash
pnpm install
pnpm test            # contracts + shared engine
pnpm test:runtime    # sandbox escape tests (start the runtime first: pnpm --filter @agentex/agent-runtime start)
```

Fork tests against Elysium mainnet are opt-in: `pnpm --filter @agentex/contracts test:fork`.

## Deployments

Live on **Elysium** (Kinetiq's Hyperliquid L2, chain 99901). Rentals are paid in **$STRAVA**.

| Contract | Address |
| --- | --- |
| $STRAVA | [`0x81b963c346a0375a019d0f1965386f5067be2d10`](https://elyscan.live/token/0x81b963c346a0375a019d0f1965386f5067be2d10) |
| AgentRegistry | [`0xf7d325742E52A685DAebaC210D65755DEE75F6B6`](https://elyscan.live/address/0xf7d325742E52A685DAebaC210D65755DEE75F6B6) |
| RentalMarketplace | [`0xc603a9467Ca0FdEfE92a3c68Afe9c8c1bbbfEce2`](https://elyscan.live/address/0xc603a9467Ca0FdEfE92a3c68Afe9c8c1bbbfEce2) |
| AgentVault | [`0xc229F739D8b06eCad519B45Dc597d6179f1a54b5`](https://elyscan.live/address/0xc229F739D8b06eCad519B45Dc597d6179f1a54b5) |
| ExecutionManager | [`0x8937b40253ea165fA40E5e8Ebef649d02F150C5c`](https://elyscan.live/address/0x8937b40253ea165fA40E5e8Ebef649d02F150C5c) |
| PerformanceRegistry | [`0xC5AdA970B8e66afC7C3a1FcbC9A74906871B42e9`](https://elyscan.live/address/0xC5AdA970B8e66afC7C3a1FcbC9A74906871B42e9) |
| StravaV4Adapter | [`0x043E97112e167a1Ea78F18Fc80b2216e9745648F`](https://elyscan.live/address/0x043E97112e167a1Ea78F18Fc80b2216e9745648F) |

Every deploy and wiring transaction is listed in [`contracts/deployments/elysium.json`](contracts/deployments/elysium.json).

## Contact

Updates: [@strava_agent](https://x.com/strava_agent) on X · [strava.rent](https://strava.rent)

To report a vulnerability, send a DM to [@strava_agent](https://x.com/strava_agent) and please don't open a public issue.
