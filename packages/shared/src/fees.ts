/**
 * Rental revenue split. Mirrors RentalMarketplace.sol exactly: the platform share is rounded
 * down and the creator receives the remainder, so creator + platform always equals gross.
 */
export const BPS_DENOMINATOR = 10_000n;
export const DEFAULT_PLATFORM_FEE_BPS = 1_500; // 15% platform / 85% creator
export const MAX_PLATFORM_FEE_BPS = 3_000;

export const splitRental = (gross: bigint, platformFeeBps: number) => {
  if (gross < 0n) throw new Error("Gross amount cannot be negative");
  if (!Number.isInteger(platformFeeBps) || platformFeeBps < 0 || platformFeeBps > MAX_PLATFORM_FEE_BPS) {
    throw new Error(`Platform fee must be an integer between 0 and ${MAX_PLATFORM_FEE_BPS} bps`);
  }
  const platform = (gross * BigInt(platformFeeBps)) / BPS_DENOMINATOR;
  return { creator: gross - platform, platform };
};

export const toUnits = (amount: string | number, decimals: number): bigint => {
  const text = typeof amount === "number" ? amount.toFixed(decimals) : amount.trim();
  if (!/^\d+(\.\d+)?$/.test(text)) throw new Error(`Invalid amount: ${amount}`);
  const [whole, fraction = ""] = text.split(".");
  const padded = (fraction + "0".repeat(decimals)).slice(0, decimals);
  return BigInt(whole ?? "0") * 10n ** BigInt(decimals) + BigInt(padded || "0");
};

export const fromUnits = (units: bigint, decimals: number, maxFractionDigits = 6): string => {
  const negative = units < 0n;
  const abs = negative ? -units : units;
  const base = 10n ** BigInt(decimals);
  const whole = abs / base;
  const fraction = (abs % base).toString().padStart(decimals, "0").slice(0, maxFractionDigits).replace(/0+$/, "");
  return `${negative ? "-" : ""}${whole}${fraction ? `.${fraction}` : ""}`;
};
