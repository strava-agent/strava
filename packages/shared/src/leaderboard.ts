/**
 * Leaderboard eligibility and aggregation.
 *
 * Rankings never use creator-submitted numbers. They aggregate per-instance, account-level
 * results (time-weighted, net of fees, gas, deposits and withdrawals) and apply rules that make
 * manipulation expensive:
 *   - the creator's own instances are excluded (no self-renting to pump stats)
 *   - a minimum number of independent renter instances is required
 *   - ROI is the MEDIAN across instances, so one lucky or cherry-picked wallet cannot carry an agent
 *   - minimum closed-trade sample and minimum track record length
 *   - in production only on-chain verified records count
 */

export type RecordSource = "onchain" | "paper" | "simulated";

export type InstanceRecord = {
  instanceId: string;
  renterId: string;
  creatorOwned: boolean;
  source: RecordSource;
  roiPct: number;
  maxDrawdownPct: number;
  closedTrades: number;
  winningTrades: number;
  trackRecordDays: number;
};

export type EligibilityRules = {
  minIndependentInstances: number;
  minClosedTrades: number;
  minTrackRecordDays: number;
  allowedSources: RecordSource[];
};

export const PRODUCTION_RULES: EligibilityRules = {
  minIndependentInstances: 3,
  minClosedTrades: 30,
  minTrackRecordDays: 14,
  allowedSources: ["onchain"],
};

/** Demo mode ranks simulated records, and the UI labels every row as simulated. */
export const DEMO_RULES: EligibilityRules = { ...PRODUCTION_RULES, allowedSources: ["onchain", "paper", "simulated"] };

export type AgentAggregate = {
  eligible: boolean;
  reasons: string[];
  instances: number;
  roiPct: number | null;
  winRatePct: number | null;
  maxDrawdownPct: number | null;
  closedTrades: number;
  trackRecordDays: number;
  sources: RecordSource[];
};

export const median = (values: number[]) => {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
};

export const aggregateAgent = (records: InstanceRecord[], rules: EligibilityRules): AgentAggregate => {
  const counted = records.filter((r) => !r.creatorOwned && rules.allowedSources.includes(r.source));
  const distinctRenters = new Set(counted.map((r) => r.renterId)).size;
  const closedTrades = counted.reduce((sum, r) => sum + r.closedTrades, 0);
  const wins = counted.reduce((sum, r) => sum + r.winningTrades, 0);
  const trackRecordDays = counted.reduce((max, r) => Math.max(max, r.trackRecordDays), 0);

  const reasons: string[] = [];
  if (distinctRenters < rules.minIndependentInstances) {
    reasons.push(`Needs ${rules.minIndependentInstances} independent renters (has ${distinctRenters}).`);
  }
  if (closedTrades < rules.minClosedTrades) reasons.push(`Needs ${rules.minClosedTrades} closed trades (has ${closedTrades}).`);
  if (trackRecordDays < rules.minTrackRecordDays) {
    reasons.push(`Needs a ${rules.minTrackRecordDays}-day track record (has ${Math.floor(trackRecordDays)}).`);
  }

  return {
    eligible: reasons.length === 0,
    reasons,
    instances: counted.length,
    roiPct: median(counted.map((r) => r.roiPct)),
    winRatePct: closedTrades ? (wins / closedTrades) * 100 : null,
    // Report the median drawdown, but never let it look better than half the worst instance.
    maxDrawdownPct: counted.length
      ? Math.max(median(counted.map((r) => r.maxDrawdownPct)) ?? 0, Math.max(...counted.map((r) => r.maxDrawdownPct)) / 2)
      : null,
    closedTrades,
    trackRecordDays,
    sources: [...new Set(counted.map((r) => r.source))],
  };
};

export const LEADERBOARD_CATEGORIES = {
  roi_24h: "Top ROI 24H",
  roi_7d: "Top ROI 7D",
  roi_30d: "Top ROI 30D",
  roi_90d: "Top ROI 90D",
  roi_all: "Top ROI All Time",
  win_rate: "Highest Win Rate",
  low_drawdown: "Lowest Drawdown",
  most_rented: "Most Rented",
  creator_revenue: "Highest Creator Revenue",
} as const;
export type LeaderboardCategory = keyof typeof LEADERBOARD_CATEGORIES;
