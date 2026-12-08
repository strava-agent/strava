export declare const replay: (
  bars: (Record<string, number> | null)[][],
  signals: { bar: number; tokenIndex: number; action: string }[],
  config: unknown,
  capital?: number,
) => { bars: number; signals: number; trades: number; roiPct: number; winRatePct: number | null; maxDrawdownPct: number };
