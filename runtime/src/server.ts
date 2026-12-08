import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { runSandbox } from "./sandbox";
import { describeExecution } from "./execution";

/**
 * AGENTEX agent runtime.
 *
 * A separate service from the web app. It owns everything that executes strategy logic:
 *   POST /sandbox/run        run creator SDK code in an isolated child process (used by the studio)
 *   GET  /health             liveness + which execution adapters are configured
 * The production instance loop (market data → strategy → risk → ExecutionManager) lives in
 * ./lifecycle.ts and only starts when its credentials and contract addresses are configured.
 */

const PORT = Number(process.env.PORT ?? 4100);
const TOKEN = process.env.AGENT_RUNTIME_TOKEN ?? "dev-runtime-token";
const MAX_CONCURRENT = Number(process.env.SANDBOX_CONCURRENCY ?? 2);
let running = 0;

const runSchema = z.object({
  language: z.enum(["javascript", "python"]),
  source: z.string().min(1).max(50_000),
  bars: z.number().int().min(10).max(2_000).default(300),
  seed: z.number().int().min(0).max(1_000_000).default(7),
  ownerId: z.string().max(64).optional(),
});

const send = (res: ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};

const authorized = (req: IncomingMessage) => {
  const header = req.headers.authorization ?? "";
  const expected = Buffer.from(`Bearer ${TOKEN}`);
  const actual = Buffer.from(header);
  return expected.length === actual.length && timingSafeEqual(expected, actual);
};

const readJson = (req: IncomingMessage, limit = 200_000) =>
  new Promise<unknown>((resolve, reject) => {
    let body = "";
    req.on("data", (chunk: Buffer) => {
      body += chunk.toString();
      if (body.length > limit) {
        reject(new Error("Body too large"));
        req.destroy();
      }
    });
    req.on("end", () => {
      try {
        resolve(JSON.parse(body || "{}"));
      } catch {
        reject(new Error("Invalid JSON"));
      }
    });
  });

const server = createServer(async (req, res) => {
  try {
    if (req.method === "GET" && req.url === "/health") return send(res, 200, { ok: true, sandbox: { running, maxConcurrent: MAX_CONCURRENT }, execution: describeExecution() });
    if (req.method === "POST" && req.url === "/sandbox/run") {
      if (!authorized(req)) return send(res, 401, { error: "unauthorized" });
      if (running >= MAX_CONCURRENT) return send(res, 429, { error: "Sandbox busy, retry shortly" });
      const parsed = runSchema.safeParse(await readJson(req));
      if (!parsed.success) return send(res, 422, { error: "invalid request", details: parsed.error.issues });
      running++;
      try {
        const result = await runSandbox(parsed.data);
        console.log(`[sandbox] ${parsed.data.language} owner=${parsed.data.ownerId ?? "?"} ok=${result.ok} ${result.durationMs}ms`);
        return send(res, 200, result);
      } finally {
        running--;
      }
    }
    send(res, 404, { error: "not found" });
  } catch (error) {
    send(res, 400, { error: (error as Error).message });
  }
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`[agent-runtime] listening on http://127.0.0.1:${PORT}`);
  console.log(`[agent-runtime] execution adapters: ${JSON.stringify(describeExecution())}`);
});
