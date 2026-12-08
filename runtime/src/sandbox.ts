import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createMarket, METRIC_KEYS } from "@agentex/shared";
import { replay } from "./bookkeeping.mjs";

/**
 * Creator-code sandbox.
 *
 * Every run gets a fresh child process:
 *   - JS: `node --permission` (no child processes, workers, addons or fs writes; fs reads limited
 *     to the harness directory), --max-old-space-size, empty env, code evaluated in a vm context
 *     where creator code only ever sees sandbox-realm objects
 *   - Python: `python -I -S` with restricted builtins and an empty env
 *   - both: wall-clock kill timer, stdout size cap, CPU-time check
 * The parent recomputes results from the returned signals; creator code never reports its own PnL.
 *
 * Production: run this service inside a container with no network namespace, read-only root fs,
 * seccomp/AppArmor and cgroup CPU/memory limits (docs/security.md). Process-level limits here
 * are defence in depth, not the only boundary.
 */

const here = dirname(fileURLToPath(import.meta.url));

export const LIMITS = { wallMs: 8_000, memoryMb: 64, cpuMs: 2_000, maxOutputBytes: 2_000_000 };

export type SandboxRequest = { language: "javascript" | "python"; source: string; bars: number; seed: number };
export type SandboxResult = {
  ok: boolean;
  durationMs: number;
  limits: { cpuMs: number; memoryMb: number; wallMs: number; network: string };
  logs: { level: string; message: string }[];
  error: string | null;
  stats: { bars: number; signals: number; trades: number; roiPct: number; winRatePct: number | null; maxDrawdownPct: number } | null;
};

const buildBars = (seed: number, count: number) => {
  const market = createMarket(seed, 60);
  const warmup = 30;
  market.ensureLength(warmup + count);
  const bars = Array.from({ length: count }, (_, i) =>
    market.tokens.map((_, tokenIndex) => {
      const price = market.close(tokenIndex, warmup + i);
      if (price === null) return null;
      const metrics: Record<string, number> = { price };
      for (const key of METRIC_KEYS) metrics[key] = market.metric(tokenIndex, warmup + i, key) ?? 0;
      return metrics;
    }),
  );
  return { bars, tokens: market.tokens.map((t) => ({ id: t.id, symbol: t.symbol })) };
};

const command = (language: SandboxRequest["language"]) => {
  if (language === "javascript") {
    return {
      bin: process.execPath,
      args: [
        "--permission",
        `--allow-fs-read=${here}`,
        `--max-old-space-size=${LIMITS.memoryMb}`,
        "--disallow-code-generation-from-strings",
        join(here, "harness-js.mjs"),
      ],
    };
  }
  return { bin: process.env.PYTHON_BIN ?? (process.platform === "win32" ? "python" : "python3"), args: ["-I", "-S", join(here, "harness_py.py")] };
};

export const runSandbox = (request: SandboxRequest): Promise<SandboxResult> =>
  new Promise((resolve) => {
    const started = Date.now();
    const { bars, tokens } = buildBars(request.seed, request.bars);
    const { bin, args } = command(request.language);
    const limits = { ...LIMITS, network: "blocked in production container; not available to strategy code" };
    const done = (partial: Partial<SandboxResult>) =>
      resolve({ ok: false, durationMs: Date.now() - started, limits, logs: [], error: null, stats: null, ...partial });

    const child = spawn(bin, args, { env: {}, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    let stdout = "";
    let stderr = "";
    let killedFor: string | null = null;
    const timer = setTimeout(() => {
      killedFor = `Exceeded wall-clock limit of ${LIMITS.wallMs} ms`;
      child.kill("SIGKILL");
    }, LIMITS.wallMs);

    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
      if (stdout.length > LIMITS.maxOutputBytes) {
        killedFor = "Exceeded output limit";
        child.kill("SIGKILL");
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString()).slice(-4_000);
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      done({ error: request.language === "python" ? `Python runtime unavailable on this host (${error.message})` : error.message });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (killedFor) return done({ error: killedFor });
      let parsed: { ok: boolean; error: string | null; logs: SandboxResult["logs"]; signals: { bar: number; tokenIndex: number; action: string }[]; config: unknown };
      try {
        parsed = JSON.parse(stdout);
      } catch {
        const reason = /out of memory|heap/i.test(stderr) ? `Exceeded memory limit of ${LIMITS.memoryMb} MB` : stderr.trim().split("\n").slice(-3).join(" ") || `Sandbox exited with code ${code}`;
        return done({ error: reason });
      }
      const durationMs = Date.now() - started;
      if (!parsed.ok) return done({ error: parsed.error, logs: parsed.logs });
      const signals = parsed.signals.filter((s) => Number.isInteger(s.bar) && Number.isInteger(s.tokenIndex) && (s.action === "buy" || s.action === "sell"));
      resolve({
        ok: true,
        durationMs,
        limits,
        logs: [{ level: "info", message: `Ran ${request.bars} bars × ${tokens.length} tokens on synthetic data` }, ...parsed.logs],
        error: null,
        stats: replay(bars, signals, parsed.config),
      });
    });

    child.stdin.end(JSON.stringify({ source: request.source, bars, tokens }));
  });
