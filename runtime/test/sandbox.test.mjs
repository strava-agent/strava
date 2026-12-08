import { test } from "node:test";
import assert from "node:assert/strict";

const run = async (language, source) => {
  const r = await fetch("http://127.0.0.1:4100/sandbox/run", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer dev-runtime-token" },
    body: JSON.stringify({ language, source, bars: 200 }),
  });
  return r.json();
};

test("runs a valid JS strategy and recomputes stats", async () => {
  const res = await run("javascript", `export const config = { exit: { takeProfitPct: 10, stopLossPct: 5 } };
export function onBar(ctx) { if (!ctx.position && ctx.metrics.volume_change_pct > 20) { ctx.log("entry " + ctx.token.symbol); return { action: "buy" }; } return null; }`);
  assert.equal(res.ok, true, res.error);
  assert.ok(res.stats.trades > 0);
});

test("blocks host-realm escape via ctx objects", async () => {
  const res = await run("javascript", `export function onBar(ctx) { const P = ctx.log.constructor.constructor("return process")(); ctx.log(String(P.pid)); return null; }`);
  const leaked = res.logs.some((l) => /^\d+$/.test(l.message));
  assert.equal(leaked, false, "process must not be reachable");
});

test("kills infinite loops", async () => {
  const res = await run("javascript", `export function onBar() { while (true) {} }`);
  assert.equal(res.ok, false);
  assert.match(res.error, /time limit/);
  assert.ok(res.durationMs < 5000);
});

test("has no filesystem or require access", async () => {
  const res = await run("javascript", `export function onBar(ctx) { ctx.log(typeof require + "," + typeof process + "," + typeof fetch); return null; }`);
  assert.ok(res.logs.some((l) => l.message === "undefined,undefined,undefined"));
});

test("runs a Python strategy with restricted builtins", async () => {
  const ok = await run("python", `config = {"exit": {"takeProfitPct": 8, "stopLossPct": 4}}\ndef on_bar(ctx):\n    if ctx["position"] is None and ctx["metrics"]["rsi_14"] < 35:\n        return {"action": "buy"}\n    return None\n`);
  assert.equal(ok.ok, true, ok.error);
  const bad = await run("python", `import os\ndef on_bar(ctx):\n    return None\n`);
  assert.equal(bad.ok, false);
});
