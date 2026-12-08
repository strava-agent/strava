// Position bookkeeping for SDK strategy runs. Plain JS so it can be loaded both by the sandbox
// harness (to build ctx.position for creator code) and by the runtime parent, which independently
// replays the returned signals to compute stats. Creator code never computes its own results.

/** Platform caps: creator config can tighten these but never exceed them. */
export const LIMITS = { maxPositionSizePct: 50, maxOpenPositions: 10, maxStopLossPct: 50, maxTakeProfitPct: 500 };
export const FEE_BPS = 30;

export const normalizeConfig = (raw) => {
  const cfg = raw && typeof raw === "object" ? raw : {};
  const risk = cfg.risk && typeof cfg.risk === "object" ? cfg.risk : {};
  const exit = cfg.exit && typeof cfg.exit === "object" ? cfg.exit : {};
  const clamp = (value, fallback, min, max) => (Number.isFinite(Number(value)) ? Math.min(max, Math.max(min, Number(value))) : fallback);
  return {
    positionSizePct: clamp(risk.positionSizePct, 10, 0.5, LIMITS.maxPositionSizePct),
    maxOpenPositions: Math.round(clamp(risk.maxOpenPositions, 3, 1, LIMITS.maxOpenPositions)),
    takeProfitPct: clamp(exit.takeProfitPct, 20, 0.5, LIMITS.maxTakeProfitPct),
    // A stop loss is mandatory for every agent.
    stopLossPct: clamp(exit.stopLossPct, 8, 0.5, LIMITS.maxStopLossPct),
  };
};

export const createBook = (capital = 1) => ({ cash: capital, positions: new Map(), trades: [], equity: [] });

export const positionView = (book, tokenIndex, price, bar) => {
  const p = book.positions.get(tokenIndex);
  if (!p) return null;
  return { entryPrice: p.entryPrice, qty: p.qty, pnlPct: (price / p.entryPrice - 1) * 100, barsHeld: bar - p.openedBar };
};

/** Applies platform exits (TP/SL) for a token before the strategy sees the bar. */
export const applyExits = (book, cfg, tokenIndex, price, bar) => {
  const p = book.positions.get(tokenIndex);
  if (!p) return null;
  const change = (price / p.entryPrice - 1) * 100;
  if (change >= cfg.takeProfitPct) return close(book, tokenIndex, price, bar, "take profit");
  if (change <= -cfg.stopLossPct) return close(book, tokenIndex, price, bar, "stop loss");
  return null;
};

export const open = (book, cfg, tokenIndex, price, bar, equity) => {
  if (book.positions.has(tokenIndex) || book.positions.size >= cfg.maxOpenPositions) return null;
  const spend = Math.min(book.cash, (equity * cfg.positionSizePct) / 100);
  if (spend <= 0) return null;
  const net = spend * (1 - FEE_BPS / 10_000);
  book.cash -= spend;
  book.positions.set(tokenIndex, { entryPrice: price, qty: net / price, cost: spend, openedBar: bar });
  const trade = { bar, tokenIndex, side: "buy", price, notional: spend };
  book.trades.push(trade);
  return trade;
};

export const close = (book, tokenIndex, price, bar, reason) => {
  const p = book.positions.get(tokenIndex);
  if (!p) return null;
  const proceeds = p.qty * price * (1 - FEE_BPS / 10_000);
  book.cash += proceeds;
  book.positions.delete(tokenIndex);
  const trade = { bar, tokenIndex, side: "sell", price, notional: proceeds, pnl: proceeds - p.cost, reason };
  book.trades.push(trade);
  return trade;
};

export const equityOf = (book, prices) => {
  let value = book.cash;
  for (const [tokenIndex, p] of book.positions) value += p.qty * (prices[tokenIndex] ?? p.entryPrice);
  return value;
};

/**
 * Replays signals against bars. Signals are { bar, tokenIndex, action }. Used by the parent to
 * compute authoritative stats from the strategy's decisions alone.
 */
export const replay = (bars, signals, rawConfig, capital = 1) => {
  const cfg = normalizeConfig(rawConfig);
  const book = createBook(capital);
  const byBar = new Map();
  for (const s of signals) {
    if (!byBar.has(s.bar)) byBar.set(s.bar, []);
    byBar.get(s.bar).push(s);
  }
  for (let bar = 0; bar < bars.length; bar++) {
    const row = bars[bar];
    const prices = row.map((m) => (m ? m.price : null));
    row.forEach((m, tokenIndex) => m && applyExits(book, cfg, tokenIndex, m.price, bar));
    const equity = equityOf(book, prices);
    for (const s of byBar.get(bar) ?? []) {
      const m = row[s.tokenIndex];
      if (!m) continue;
      if (s.action === "buy") open(book, cfg, s.tokenIndex, m.price, bar, equity);
      else if (s.action === "sell") close(book, s.tokenIndex, m.price, bar, "strategy signal");
    }
    book.equity.push(equityOf(book, prices));
  }
  const sells = book.trades.filter((t) => t.side === "sell");
  const wins = sells.filter((t) => t.pnl > 0).length;
  let peak = -Infinity;
  let maxDrawdownPct = 0;
  for (const e of book.equity) {
    peak = Math.max(peak, e);
    maxDrawdownPct = Math.max(maxDrawdownPct, (1 - e / peak) * 100);
  }
  const final = book.equity[book.equity.length - 1] ?? capital;
  return {
    bars: bars.length,
    signals: signals.length,
    trades: book.trades.length,
    roiPct: (final / capital - 1) * 100,
    winRatePct: sells.length ? (wins / sells.length) * 100 : null,
    maxDrawdownPct,
  };
};
