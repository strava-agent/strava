# Security model

> The Agent Strava smart contracts have **not** been independently audited. Only deposit what you can afford to lose.

## Principles

1. **Creators never control renter funds.** Capital lives in `AgentVault` accounts owned by the renter. There is no function that lets a creator, the platform or the executor withdraw it.
2. **Agents propose, renters decide.** Every instruction passes the risk engine with the renter's permissions. Trading is **disabled by default** and needs an explicit opt-in plus a risk acknowledgement.
3. **No unrestricted wallet access.** The executor key can only call `ExecutionManager.executeSwap`. The vault approves the exact input amount to a renter-approved, platform-verified router, resets the approval, and checks balance deltas (`spent ≤ amountIn`, `received ≥ minAmountOut`).
4. **AI can't bypass risk.** LLMs only emit strategy JSON. That JSON is schema-parsed, then validated, then subject to the same risk checks as everything else.
5. **Performance can't be faked.** Leaderboards use fills from the execution path (`PerformanceRegistry` only accepts writes from `ExecutionManager`), time-weighted and net of costs, with median aggregation and anti-sybil eligibility rules.

## Threats covered by the code in this repository

| Threat | Mitigation |
| --- | --- |
| Creator code exfiltrates keys or calls the network | Code runs in the agent runtime, never in the web server. Fresh process, empty env, Node permission model, sandbox-realm objects only, restricted Python builtins, time/memory/output caps. Production adds a container with no network. The runtime holds no renter keys |
| vm escape via host objects | ctx is built inside the vm context from JSON; results cross back as JSON strings. Covered by a test |
| Executor key compromise | Can only swap within the limits each renter set, through verified routers, with output returned to the vault. Admin can pause `ExecutionManager`, and renters can emergency-stop |
| Malicious router / calldata | Platform `verifiedRouter` allowlist **and** per-account renter allowlist, exact approval, approval reset, balance-delta checks. A test covers short-changing and over-pulling routers |
| Rental expiry abuse | After expiry `ExecutionManager` only allows swaps back into the base token. Withdrawals always work, even while paused |
| Reentrancy | `nonReentrant` on all value-moving functions, checks-effects-interactions, pull payments for creator earnings |
| Fee-on-transfer / odd ERC-20s | Marketplace rejects transfer deltas ≠ price. Vault credits actual received amounts. SafeERC20 everywhere |
| Fee manipulation | `platformFeeBps ≤ 3000`, and the split is stored per payment, so changes only affect new rentals |
| Self-renting to pump stats | Blocked in both contract and API. Creator-owned instances are excluded from rankings |
| Leaderboard cherry-picking | Median across instances, ≥ 3 independent renters, ≥ 30 closed trades, ≥ 14-day record, on-chain source only in production |
| Silent strategy changes | Versions are immutable (DB trigger plus on-chain config hash), and rentals pin their version |
| Unverified addresses | Token and DEX addresses come from Uniswap's official Elysium deployments and are checked on-chain. Pool keys are read from the PoolManager's own `Initialize` event and must hash to the pool id before any swap |

## Threats covered by the web app (not in this repository)

| Threat | Mitigation |
| --- | --- |
| SIWE replay / phishing | Single-use, address-bound nonce with 5-minute TTL. Domain must match the request host. 10-minute message expiry |
| Session theft | HttpOnly, SameSite=Lax, Secure in production, HMAC-signed, 7-day TTL. `SESSION_SECRET` is required outside demo mode |
| Brute force / abuse | Per-route rate limits. Emergency stop is exempt |
| IDOR | Every instance, draft and agent mutation checks ownership. Instance lookups return 404 for non-owners |
| Clickjacking / sniffing | `X-Frame-Options: DENY`, `nosniff`, a strict referrer policy and a permissions policy |
| Secrets exposure | Only `NEXT_PUBLIC_*` values reach the client. Server secrets live in `lib/server/env.ts` (`server-only`). No private keys in the web app |
| Audit trail | Security-relevant actions are written to `audit_log`, which is append-only via DB trigger |

## Known gaps

- Smart-contract wallet (ERC-1271) SIWE verification needs an RPC-backed check.
- Rate limits and nonces are in-memory, so multi-instance deployments need Redis.
- Daily **loss** limits are enforced off-chain only. On-chain the vault enforces daily buy volume, because loss limits need a price oracle.
- Container isolation for the runtime is documented but not provisioned in this repo.
- No independent audit, no bug bounty, no formal verification.

## Reporting a vulnerability

Send a DM to [@strava_agent](https://x.com/strava_agent) on X with details and steps to reproduce. Please don't open a public issue for security problems.
