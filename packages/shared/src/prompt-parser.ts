import { defaultStrategy, type Condition, type Strategy, type Timeframe } from "./strategy";

/**
 * Deterministic natural-language → strategy parser.
 *
 * This is the fallback used when no LLM provider is configured, and it also post-processes LLM
 * output in the API. It only ever produces a Strategy config; it can never produce transactions.
 * The result must still pass validateStrategy before it can be backtested or published.
 */

export type ParsedPrompt = {
  strategy: Strategy;
  assumptions: string[];
  recognized: string[];
  conflicts: string[];
};

const parseAmount = (raw: string, suffix?: string) => {
  const value = Number(raw.replace(/,/g, ""));
  const multiplier = suffix?.toLowerCase() === "m" ? 1_000_000 : suffix?.toLowerCase() === "k" ? 1_000 : 1;
  return value * multiplier;
};

const firstPct = (text: string, patterns: RegExp[]) => {
  for (const pattern of patterns) {
    const match = text.match(pattern);
    if (match?.[1]) return Number(match[1]);
  }
  return null;
};

let idCounter = 0;
const cid = () => `p${++idCounter}`;

export const parseStrategyPrompt = (prompt: string): ParsedPrompt => {
  const text = prompt.toLowerCase();
  const strategy = defaultStrategy();
  strategy.entry.conditions = [];
  const assumptions: string[] = [];
  const recognized: string[] = [];
  const conflicts: string[] = [];
  const entry: Condition[] = [];

  const liquidity = text.match(/liquidity\s*(?:above|over|>|greater than|of at least|at least)\s*\$?\s*([\d,.]+)\s*([km])?/);
  if (liquidity?.[1]) {
    const value = parseAmount(liquidity[1], liquidity[2]);
    entry.push({ id: cid(), metric: "liquidity_usd", op: "gt", value });
    strategy.market.minLiquidityUsd = Math.min(strategy.market.minLiquidityUsd, value);
    recognized.push(`Liquidity above $${value.toLocaleString("en-US")}`);
  }
  const volumeMin = text.match(/volume\s*(?:above|over|>|greater than|of at least|at least)\s*\$?\s*([\d,.]+)\s*([km])?/);
  if (volumeMin?.[1]) {
    const value = parseAmount(volumeMin[1], volumeMin[2]);
    entry.push({ id: cid(), metric: "volume_24h_usd", op: "gt", value });
    strategy.market.minVolumeUsd = Math.min(strategy.market.minVolumeUsd, value);
    recognized.push(`24h volume above $${value.toLocaleString("en-US")}`);
  }
  if (/(increasing|rising|growing|surging) volume|volume (is )?(increasing|rising|growing|surging)/.test(text)) {
    entry.push({ id: cid(), metric: "volume_change_pct", op: "gt", value: 0 });
    recognized.push("Volume increasing");
  }
  if (/(buying|buy) (momentum|pressure)|more buyers|strong (buying|buys)/.test(text)) {
    entry.push({ id: cid(), metric: "buy_pressure_pct", op: "gt", value: 55 });
    recognized.push("Buy pressure above 55%");
    assumptions.push('"Strong buying momentum" interpreted as buy pressure > 55% of bar volume.');
  }
  const newTokens = /new (tokens|listings|launches|pairs)|newly launched|fresh launches/.test(text);
  if (newTokens) {
    const ageHours = Number(text.match(/(?:younger|newer|less) than\s*(\d+)\s*(?:h|hours?)/)?.[1] ?? 72);
    entry.push({ id: cid(), metric: "token_age_hours", op: "lt", value: ageHours });
    recognized.push(`Token age under ${ageHours}h`);
    if (!text.match(/(?:younger|newer|less) than/)) assumptions.push('"New tokens" interpreted as pools younger than 72 hours.');
  }
  const minAge = text.match(/(?:older than|age (?:above|over|>)|at least)\s*(\d+)\s*(?:h|hours?)\s*(?:old)?/);
  if (minAge?.[1] && !/(younger|newer)/.test(text.slice(Math.max(0, (minAge.index ?? 0) - 10), minAge.index))) {
    entry.push({ id: cid(), metric: "token_age_hours", op: "gt", value: Number(minAge[1]) });
    recognized.push(`Token age over ${minAge[1]}h`);
  }
  const rsiBelow = text.match(/rsi\s*(?:below|under|<)\s*(\d+)/);
  if (rsiBelow?.[1]) {
    entry.push({ id: cid(), metric: "rsi_14", op: "lt", value: Number(rsiBelow[1]) });
    recognized.push(`RSI below ${rsiBelow[1]}`);
  }
  const rsiAbove = text.match(/rsi\s*(?:above|over|>)\s*(\d+)/);
  if (rsiAbove?.[1]) {
    entry.push({ id: cid(), metric: "rsi_14", op: "gt", value: Number(rsiAbove[1]) });
    recognized.push(`RSI above ${rsiAbove[1]}`);
  }
  if (/uptrend|trend(ing)? up|above (its|the) (moving )?average|trend following/.test(text)) {
    entry.push({ id: cid(), metric: "price_vs_sma_pct", op: "gt", value: 0 });
    recognized.push("Price above its 20-bar average");
  }
  if (/dip|oversold|mean reversion|buy the dip/.test(text) && !rsiBelow) {
    entry.push({ id: cid(), metric: "rsi_14", op: "lt", value: 35 });
    recognized.push("RSI below 35 (oversold)");
    assumptions.push('"Oversold / dip" interpreted as RSI(14) < 35.');
  }
  const breakout = text.match(/(?:price|pumped|up|breakout of)\s*(?:more than|over|above)?\s*(\d+)\s*%/);
  if (/breakout|breaking out/.test(text)) {
    entry.push({ id: cid(), metric: "price_change_pct", op: "gt", value: breakout?.[1] ? Number(breakout[1]) : 5 });
    recognized.push(`Price up more than ${breakout?.[1] ?? 5}% over 6 bars`);
  }

  if (entry.length === 0) {
    entry.push({ id: cid(), metric: "volume_change_pct", op: "gt", value: 0 }, { id: cid(), metric: "price_vs_sma_pct", op: "gt", value: 0 });
    assumptions.push("No explicit entry rules found; defaulted to rising volume with price above its average.");
  }
  strategy.entry = { logic: /\bor\b/.test(text) && !/\band\b/.test(text) ? "any" : "all", conditions: entry };

  const takeProfit = firstPct(text, [/(\d+(?:\.\d+)?)\s*%\s*take[- ]?profit/, /take[- ]?profit\s*(?:of|at)?\s*\+?(\d+(?:\.\d+)?)\s*%/, /(?:sell|exit) (?:at|when)\s*(?:profit\s*(?:>=|of|reaches)?\s*)?\+?(\d+(?:\.\d+)?)\s*%\s*(?:profit|gain)/]);
  if (takeProfit !== null) {
    strategy.exit.takeProfitPct = takeProfit;
    recognized.push(`Take profit +${takeProfit}%`);
  } else assumptions.push(`No take profit given; using +${strategy.exit.takeProfitPct}%.`);

  const stopLoss = firstPct(text, [/(\d+(?:\.\d+)?)\s*%\s*stop[- ]?loss/, /stop[- ]?loss\s*(?:of|at)?\s*-?(\d+(?:\.\d+)?)\s*%/, /cut losses? (?:at|after)\s*-?(\d+(?:\.\d+)?)\s*%/]);
  if (stopLoss !== null) {
    strategy.exit.stopLossPct = stopLoss;
    recognized.push(`Stop loss -${stopLoss}%`);
  } else assumptions.push(`No stop loss given; using -${strategy.exit.stopLossPct}%.`);

  const trailing = firstPct(text, [/trailing stop\s*(?:of|at)?\s*(\d+(?:\.\d+)?)\s*%/, /(\d+(?:\.\d+)?)\s*%\s*trailing/]);
  if (trailing !== null) {
    strategy.exit.trailingStopPct = trailing;
    recognized.push(`Trailing stop ${trailing}%`);
  }
  const positionSize = firstPct(text, [/(\d+(?:\.\d+)?)\s*%\s*(?:of (?:capital|balance|portfolio) )?per (?:trade|position)/, /position size\s*(?:of)?\s*(\d+(?:\.\d+)?)\s*%/]);
  if (positionSize !== null) {
    strategy.risk.positionSizePct = positionSize;
    recognized.push(`Position size ${positionSize}%`);
  }
  const maxPositions = text.match(/(?:max(?:imum)?|up to|at most)\s*(\d+)\s*(?:open )?positions/);
  if (maxPositions?.[1]) {
    strategy.risk.maxOpenPositions = Number(maxPositions[1]);
    recognized.push(`Max ${maxPositions[1]} open positions`);
  }
  const dailyLoss = firstPct(text, [/daily loss (?:limit )?(?:of )?(\d+(?:\.\d+)?)\s*%/, /(\d+(?:\.\d+)?)\s*%\s*daily loss/]);
  if (dailyLoss !== null) {
    strategy.risk.maxDailyLossPct = dailyLoss;
    recognized.push(`Daily loss limit ${dailyLoss}%`);
  }
  const timeframe = text.match(/\b(5m|15m|1h|4h)\b|every (5|15) minutes|(hourly)|every 4 hours/);
  if (timeframe) {
    const tf: Timeframe = timeframe[1] ? (timeframe[1] as Timeframe) : timeframe[2] ? (`${timeframe[2]}m` as Timeframe) : timeframe[3] ? "1h" : "4h";
    strategy.execution.timeframe = tf;
    recognized.push(`Runs every ${tf}`);
  }
  if (/\busdg\b/.test(text)) strategy.market.quoteAsset = "USDG";

  if (/low[- ]risk|conservative|safe/.test(text) && (strategy.risk.positionSizePct > 20 || strategy.exit.stopLossPct > 15)) {
    conflicts.push("You asked for a low-risk agent, but the position size or stop loss you specified is aggressive.");
  }
  if (takeProfit !== null && stopLoss !== null && takeProfit < stopLoss / 2) {
    conflicts.push(`Take profit (+${takeProfit}%) is much smaller than the stop loss (-${stopLoss}%); the agent needs a very high win rate to break even.`);
  }
  if (/never sell|hold forever|no stop/.test(text)) {
    conflicts.push("Every AGENTEX agent must have a stop loss; requests to never sell cannot be honored.");
  }

  return { strategy, assumptions, recognized, conflicts };
};
