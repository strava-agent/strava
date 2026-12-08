// Sandbox harness for JavaScript strategies. Runs in a child process started with Node's
// permission model (no child processes, no workers, no addons, fs read limited to this folder,
// no fs write) and an empty environment. Creator code is evaluated in a fresh vm context that
// exposes no require, process, fetch, timers or globals beyond plain JS built-ins.
import vm from "node:vm";
import { applyExits, createBook, equityOf, normalizeConfig, open, close, positionView } from "./bookkeeping.mjs";

const MAX_LOGS = 200;
/** Runs inside the sandbox realm; only a JSON string crosses back to the host. */
const CALL_ON_BAR = "(() => { const r = __onBar(__makeCtx(JSON.parse(__json))); return r ? JSON.stringify({ action: r.action, reason: r.reason }) : null; })()";

const readInput = async () => {
  let data = "";
  for await (const chunk of process.stdin) data += chunk;
  return JSON.parse(data);
};

/** Turns ES module style exports into plain declarations we can collect from the context. */
const toScript = (source) =>
  `${source
    .replace(/^\s*export\s+default\s+/gm, "const __default = ")
    .replace(/^\s*export\s+(const|let|var|function|async function)\s+/gm, "$1 ")}
;({ config: typeof config !== "undefined" ? config : undefined, onBar: typeof onBar === "function" ? onBar : undefined })`;

const main = async () => {
  const { source, bars, tokens } = await readInput();
  const logs = [];
  const log = (level, message) => {
    if (logs.length < MAX_LOGS) logs.push({ level, message: String(message).slice(0, 500) });
  };

  const context = vm.createContext(Object.create(null), { codeGeneration: { strings: false, wasm: false } });
  let exported;
  try {
    exported = new vm.Script(toScript(source), { filename: "strategy.js" }).runInContext(context, { timeout: 1000 });
    context.__exports = exported;
  } catch (error) {
    process.stdout.write(JSON.stringify({ ok: false, error: `Compile/load error: ${error.message}`, logs, signals: [], config: null }));
    return;
  }
  if (!vm.runInContext("typeof __exports.onBar === 'function'", context)) {
    process.stdout.write(JSON.stringify({ ok: false, error: "Strategy must export a function named onBar(ctx).", logs, signals: [], config: null }));
    return;
  }
  // Sandbox-realm helpers: log buffer and ctx factory are created inside the context.
  vm.runInContext('var __logs = []; var __onBar = __exports.onBar; var __makeCtx = (c) => Object.freeze({ ...c, token: Object.freeze(c.token), metrics: Object.freeze(c.metrics), log: (m) => { if (__logs.length < 200) __logs.push(String(m).slice(0, 500)); } });', context);
  const config = JSON.parse(vm.runInContext("JSON.stringify(__exports.config ?? {})", context, { timeout: 100 }) ?? "{}");
  const cfg = normalizeConfig(config);
  const book = createBook(1);
  const signals = [];

  for (let bar = 0; bar < bars.length; bar++) {
    const row = bars[bar];
    const prices = row.map((m) => (m ? m.price : null));
    row.forEach((m, tokenIndex) => m && applyExits(book, cfg, tokenIndex, m.price, bar));
    const equity = equityOf(book, prices);
    for (let tokenIndex = 0; tokenIndex < row.length; tokenIndex++) {
      const metrics = row[tokenIndex];
      if (!metrics) continue;
      // Build ctx INSIDE the sandbox realm from JSON so creator code never holds a host object
      // (host objects would expose the host Function constructor).
      context.__json = JSON.stringify({ token: tokens[tokenIndex], metrics, position: positionView(book, tokenIndex, metrics.price, bar), bar });
      let result;
      try {
        const raw = vm.runInContext(CALL_ON_BAR, context, { timeout: 50 });
        result = raw ? JSON.parse(raw) : null;
      } catch (error) {
        if (error.code === "ERR_SCRIPT_EXECUTION_TIMEOUT") {
          process.stdout.write(JSON.stringify({ ok: false, error: `onBar exceeded the 50 ms per-call time limit at bar ${bar} (${tokens[tokenIndex].symbol})`, logs, signals: [], config: null }));
          return;
        }
        log("error", `bar ${bar} ${tokens[tokenIndex].symbol}: ${error.message}`);
        continue;
      }
      if (!result) continue;
      const action = result.action;
      if (action !== "buy" && action !== "sell") {
        log("warn", `ignored invalid action ${JSON.stringify(action)}`);
        continue;
      }
      signals.push({ bar, tokenIndex, action, reason: String(result.reason ?? "").slice(0, 80) });
      if (action === "buy") open(book, cfg, tokenIndex, metrics.price, bar, equity);
      else close(book, tokenIndex, metrics.price, bar, "strategy signal");
    }
  }
  const userLogs = JSON.parse(vm.runInContext("JSON.stringify(__logs)", context));
  for (const message of userLogs) log("info", message);
  process.stdout.write(JSON.stringify({ ok: true, error: null, logs, signals, config }));
};

main().catch((error) => {
  process.stdout.write(JSON.stringify({ ok: false, error: `Harness failure: ${error.message}`, logs: [], signals: [], config: null }));
});
