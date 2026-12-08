import { checkTrade, type Permissions, type RiskContext, type Strategy, type TradeInstruction } from "@agentex/shared";

/**
 * Production agent lifecycle manager (not yet wired to a database).
 *
 * Responsibilities, per running instance and per strategy bar:
 *   1. pull market data for the strategy's universe (MarketDataProvider)
 *   2. evaluate the pinned strategy version → TradeInstructions
 *   3. run every instruction through checkTrade with the renter's permissions
 *   4. hand approved instructions to the execution adapter (execution.ts → ExecutionManager)
 *   5. index fills from chain events and update instance state / PerformanceRegistry
 *
 * Instances are processed through a queue so one slow RPC call never stalls other renters, and
 * each instance is processed by exactly one worker at a time (lease per instance id).
 * The demo web app runs the same strategy + risk code in-process with a simulated adapter.
 */

export interface MarketDataProvider {
  /** Latest metric snapshot for the given tokens; must include price and liquidity. */
  snapshot(tokens: string[]): Promise<Record<string, Record<string, number>>>;
}

export interface InstanceStore {
  leaseRunnable(limit: number): Promise<{ id: string; strategy: Strategy; permissions: Permissions; context: RiskContext }[]>;
  release(id: string): Promise<void>;
  recordDecision(id: string, instruction: TradeInstruction, approved: boolean, reasons: string[]): Promise<void>;
}

export interface Executor {
  submit(instanceId: string, instruction: TradeInstruction, amount: number): Promise<{ hash: string }>;
}

type Deps = { store: InstanceStore; executor: Executor; evaluate: (strategy: Strategy) => Promise<TradeInstruction[]> };

export const processBatch = async ({ store, executor, evaluate }: Deps, limit = 25) => {
  const batch = await store.leaseRunnable(limit);
  await Promise.allSettled(
    batch.map(async (instance) => {
      try {
        for (const instruction of await evaluate(instance.strategy)) {
          const decision = checkTrade(instruction, instance.permissions, instance.context);
          await store.recordDecision(instance.id, instruction, decision.approved, decision.approved ? decision.notes : decision.reasons);
          if (decision.approved) await executor.submit(instance.id, instruction, decision.amount);
        }
      } finally {
        await store.release(instance.id);
      }
    }),
  );
  return batch.length;
};
