/**
 * Robinhood Chain network configuration.
 *
 * Source: https://docs.robinhood.com/chain/connecting (verified 2026-10-30).
 * Robinhood Chain is an Arbitrum Orbit L2 with ETH as the native gas token.
 */
export const ROBINHOOD_CHAIN = {
  id: 4663,
  name: "Robinhood Chain",
  network: "robinhood-chain",
  nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  rpcUrl: "https://rpc.mainnet.chain.robinhood.com",
  explorerUrl: "https://robinhoodchain.blockscout.com",
  testnet: false,
} as const;

export type ChainConfig = typeof ROBINHOOD_CHAIN;

export type PaymentToken = {
  symbol: "ETH" | "USDG";
  name: string;
  /** null = native ETH. */
  address: `0x${string}` | null;
  decimals: number;
  /** Payments are only accepted when the address has been verified against authoritative docs. */
  enabled: boolean;
  note: string;
};

const isAddress = (value: string | undefined): value is `0x${string}` => !!value && /^0x[a-fA-F0-9]{40}$/.test(value);

/**
 * Payment token registry. ETH is native and always available. USDG is ERC-20 and its address must
 * come from configuration (USDG_TOKEN_ADDRESS + USDG_TOKEN_DECIMALS) after it has been verified
 * against Paxos / Robinhood documentation. We never ship a hardcoded token address.
 */
export const buildPaymentTokens = (env: { usdgAddress?: string; usdgDecimals?: string }): PaymentToken[] => {
  const usdgConfigured = isAddress(env.usdgAddress) && !!env.usdgDecimals && /^\d+$/.test(env.usdgDecimals);
  return [
    { symbol: "ETH", name: "Ether", address: null, decimals: 18, enabled: true, note: "Native gas token" },
    {
      symbol: "USDG",
      name: "Global Dollar",
      address: usdgConfigured ? (env.usdgAddress as `0x${string}`) : null,
      decimals: usdgConfigured ? Number(env.usdgDecimals) : 6,
      enabled: usdgConfigured,
      note: usdgConfigured
        ? "Configured via USDG_TOKEN_ADDRESS"
        : "Set USDG_TOKEN_ADDRESS and USDG_TOKEN_DECIMALS after verifying them with the issuer's docs",
    },
  ];
};

/** Reference rates used ONLY in demo mode to display quote-asset values in USD. */
export const DEMO_USD_RATES = { ETH: 3_000, USDG: 1 } as const;
