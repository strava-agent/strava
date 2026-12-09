/**
 * Elysium network configuration.
 *
 * Elysium is Kinetiq's Hyperliquid L2 (an Arbitrum Orbit rollup settling to HyperEVM) with HYPE as
 * the native gas token. Chain ID and public RPC: Kinetiq docs, Uniswap sdk-core (ChainId.ELYSIUM),
 * checked against eth_chainId on 2026-12-09.
 */
export const ELYSIUM_CHAIN = {
  id: 99901,
  name: "Elysium",
  network: "elysium",
  nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 },
  rpcUrl: "https://rpc.elysium.kinetiq.xyz",
  explorerUrl: "https://elyscan.live",
  testnet: false,
} as const;

export type ChainConfig = typeof ELYSIUM_CHAIN;

/** $STRAVA, the platform token (Elysium, 18 decimals). Verified on-chain: name "strava agent", symbol STRAVA. */
export const STRAVA_TOKEN = "0x81b963c346a0375a019d0f1965386f5067be2d10" as const;

export type PaymentToken = {
  symbol: "STRAVA";
  name: string;
  address: `0x${string}`;
  decimals: number;
  enabled: boolean;
  note: string;
};

const isAddress = (value: string | undefined): value is `0x${string}` => !!value && /^0x[a-fA-F0-9]{40}$/.test(value);

/** Rentals are paid in $STRAVA only. STRAVA_TOKEN_ADDRESS may override the address (e.g. a fork). */
export const buildPaymentTokens = (env: { stravaAddress?: string } = {}): PaymentToken[] => [
  {
    symbol: "STRAVA",
    name: "Agent Strava",
    address: isAddress(env.stravaAddress) ? env.stravaAddress : STRAVA_TOKEN,
    decimals: 18,
    enabled: true,
    note: "Platform token on Elysium",
  },
];

/** Reference rates used ONLY in demo mode to display values in USD. */
export const DEMO_USD_RATES = { HYPE: 60, STRAVA: 0.00001 } as const;
