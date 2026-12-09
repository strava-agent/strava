// Cross-platform `FORK=1 FORK_CHAIN=elysium hardhat test test/Elysium.fork.test.ts` (works in cmd/PowerShell/sh).
const { spawnSync } = require("node:child_process");
const args = ["hardhat", "test", ...(process.argv.length > 2 ? process.argv.slice(2) : ["test/Elysium.fork.test.ts"])];
const r = spawnSync("npx", args, { stdio: "inherit", shell: true, env: { ...process.env, FORK: "1", FORK_CHAIN: "elysium" } });
process.exit(r.status ?? 1);
