// AUTO-GENERATED from openapi/synatra-api.json (synatraxyz/api).
// Do not edit by hand — run `npm run api:types` to regenerate.

export type Adjustment = {
  amount: number;
  categories: string;
  description?: string;
  slug: string;
  ticker: string;
};

export type ApyHistory = {
  "1y": Array<[number, number]>;
  "30d": Array<[number, number]>;
  "7d": Array<[number, number]>;
  "90d": Array<[number, number]>;
  alltime: Array<[number, number]>;
};

export type Apys = Record<string, CurrentApy>;

export type Category = {
  class: string;
  func?: string | null;
  label: string;
  source: string;
  ticker: string;
  type: string;
  wallet: string;
  weight: number;
};

export type Challenge = {
  challenge: string;
  expiresAt: number;
  message: string;
};

export type Channel = "staking" | "transfers" | "prices" | "positions";

export type Charts = {
  rate: number[][];
  supply: number[][];
};

export type CheckBody = {
  code?: string | null;
  durationMs?: number | null;
  lateAfter: number;
  name: string;
  reason?: string | null;
  status: Status;
};

export type CheckView = {
  badMs?: number | null;
  badReason: string;
  code: string;
  durationMs?: number | null;
  fails: number;
  lateAfterMs: number;
  name: string;
  okMs?: number | null;
  reason: string;
  reportMs?: number | null;
  reports: number;
  sinceMs?: number | null;
  state: string;
};

export type Claim = {
  address: string;
  caller?: string | null;
  claimAmount?: number | null;
  claimed: boolean;
  claimedDate?: string | null;
  claimedTransaction?: string | null;
  fulfilled: boolean;
  fulfilledDate?: string | null;
  fulfilledTransaction?: string | null;
  nonce: number;
  poolAddress: string;
  poolId: number;
  receiptAmount: number;
  unstakeDate: string;
  unstakeRate?: number | null;
  unstakeTransaction: string;
  user: string;
};

export type ClaimsLatency = {
  nowMs: number;
  pools: PoolLatency[];
};

export type ConfigReply = {
  changed: boolean;
  sha256: string;
  strategy: string;
  version: number;
};

export type ConfigView = {
  config: Record<string, unknown>;
  latest?: number;
  receivedMs: number;
  sha256: string;
  strategy: string;
  version: number;
};

export type CurrentApy = {
  "1y"?: number | null;
  "30d"?: number | null;
  "7d"?: number | null;
  "90d"?: number | null;
  alltime?: number | null;
};

export type EmptyObject = Record<string, unknown>;

export type ErrorBody = {
  error: string;
};

export type Flows = {
  burned: number;
  inTok: number;
  minted: number;
  nIn: number;
  nOut: number;
  outTok: number;
  rates: number;
  wIn: number;
  wOut: number;
};

export type FormattedPoolStats = {
  address: string;
  categories: Record<string, number>;
  id: number;
  prices: Record<string, number | null>;
  supply?: number | null;
  timestamp?: number | null;
};

export type Grant = {
  role: Role;
  strategy: string;
};

export type HealthBody = {
  checks: CheckBody[];
};

export type HealthReply = {
  changed: number;
  stored: number;
  strategy: string;
};

export type HealthView = {
  checks: CheckView[];
  strategy: string;
};

export type Holders = {
  prices: Record<string, number>;
  users: UserHolding[];
};

export type HoldersSummary = {
  holders: number;
  pools: Record<string, PoolSummary>;
  totalProfitUsd: number;
  totalValueUsd: number;
};

export type Kind = "month" | "quarter" | "year";

export type LiveCommandId = number | string;

export type LiveData = {
  claims?: Claim[];
  pools?: Pool[];
  positions?: UserHolding[];
  prices?: Price[];
  transactions?: ParsedTx[];
  transfers?: Transfer[];
};

export type LiveErrorCode = "invalid_json" | "unknown_command" | "invalid_id" | "invalid_channels" | "unknown_channel" | "invalid_user" | "invalid_snapshot" | "user_not_allowed" | "too_many_subscriptions" | "rate_limited" | "snapshot_failed";

export type LiveMessage = {
  channel: Channel;
  data: LiveData;
  id?: LiveCommandId;
  type: "snapshot";
  user?: string;
} | {
  channels: string[];
  id?: LiveCommandId;
  type: "subscribed";
  user?: string;
} | {
  channels: string[];
  id?: LiveCommandId;
  type: "unsubscribed";
  user?: string;
} | {
  action: string;
  channel: Channel;
  data: LiveData;
  type: "update";
} | {
  at: number;
  type: "heartbeat";
} | {
  dropped: number;
  type: "lagged";
} | {
  code: LiveErrorCode;
  id?: LiveCommandId;
  message: string;
  type: "error";
};

export type LoginBody = {
  challenge: string;
  pool?: number | null;
  signature: string;
};

export type MethodCount = {
  count: number;
  method: ParsedTxMethod;
};

export type MethodCounts = {
  methods: MethodCount[];
};

export type MethodPage = {
  limit: number;
  method: ParsedTxMethod;
  offset: number;
  total: number;
  transactions: MethodTx[];
};

export type MethodPageBody = MethodPage | ErrorBody;

export type MethodTx = {
  blockTime: number;
  hash: string;
};

export type MonthLatency = Quantiles & {
  month: string;
};

export type MonthRow = PoolReport & {
  period: PeriodInfo;
};

export type NotFound = {
  message: string;
};

export type ParsedTx = {
  amount?: number | null;
  caller?: string | null;
  claimAddress?: string | null;
  claimAmount?: number | null;
  index: number;
  manager?: string | null;
  method: ParsedTxMethod;
  newLimit?: number | null;
  nonce?: number | null;
  oracle?: string | null;
  poolAddress?: string | null;
  poolId?: number | null;
  receiptAmount?: number | null;
  receiptMaxSupply?: number | null;
  receiptToken?: string | null;
  signature: string;
  signer?: string | null;
  stakeRate?: number | null;
  stakeToken?: string | null;
  unix: number;
  unstakeRate?: number | null;
  user?: string | null;
};

export type ParsedTxMethod = "stake" | "unstake" | "fulfill" | "claim" | "withdraw" | "set-rates" | "update-limit" | "create-pool";

export type Partner = {
  name: string;
  programs: string[];
  slug: string;
};

export type PartnerDay = {
  balance: number;
  date: string;
  pnlUsd: number;
  tokens: number;
  usd: number;
};

export type PartnerPool = {
  balance: number;
  days?: PartnerDay[];
  pnlUsd: number;
  poolId: number;
  stakeToken: string;
  symbol: string;
  tvlTokens: number;
  tvlUsd: number;
};

export type PartnerView = Partner & {
  accounts: string[];
  claims: number;
  pendingClaims: number;
  pools: PartnerPool[];
  tvlUsd: number;
};

export type Pending = {
  amount: number;
  count: number;
  oldestMs?: number | null;
};

export type PeriodInfo = {
  kind: Kind;
  label: string;
  slug: string;
  t0: number;
  t1: number;
};

export type PeriodReports = {
  period: PeriodInfo;
  pools: PoolReport[];
};

export type Periods = {
  first?: number | null;
  nowMs: number;
  years: number[];
};

export type Pool = {
  address: string;
  apy?: number | null;
  currentSupply: number;
  decimals?: number | null;
  description?: string | null;
  id: number;
  manager: string;
  maxSupply: number;
  name?: string | null;
  nonce: number;
  oracle: string;
  receiptToken?: string | null;
  receiptTokenMint: string;
  stakeRate: number;
  stakeToken?: string | null;
  stakeTokenMint: string;
  treasury: number;
  unstakeRate: number;
};

export type PoolDetail = PoolReport & {
  charts: Charts;
  months: MonthRow[];
  period: PeriodInfo;
};

export type PoolHistories = Record<string, PoolHistory>;

export type PoolHistory = {
  apy?: ApyHistory;
  currentSupply: Array<[number, number]>;
  deposits?: Array<[number, number]>;
  holderCount?: Array<[number, number]>;
  maxSupply: Array<[number, number]>;
  stakeRate: Array<[number, number]>;
  unstakeRate: Array<[number, number]>;
  withdrawals?: Array<[number, number]>;
};

export type PoolHistoryOf = PoolHistory & {
  pool_id: number;
};

export type PoolHolding = {
  firstSeenAt?: number;
  lastSeenAt?: number;
  poolId: number;
  profitUsd: number;
  tokenBalance: number;
  valueUsd: number;
};

export type PoolLatency = {
  last30d?: null | Quantiles;
  months: MonthLatency[];
  pending: Pending;
  poolId: number;
  stakeToken: string;
  symbol: string;
};

export type PoolReport = Stats & {
  flows: Flows;
  poolId: number;
  receipt: string;
  stake: string;
  usd0?: number | null;
  usd1?: number | null;
};

export type PoolReports = PeriodReports | YearReports;

export type PoolStats = {
  address: string;
  adjustments?: Adjustment[];
  categories?: Category[];
  date?: number | null;
  id: number;
  positions?: Position[];
  prices?: Record<string, number>;
  supply?: number | null;
  wallets?: string[];
};

export type PoolStatsBody = FormattedPoolStats | PoolStats;

export type PoolStatsByIdBody = FormattedPoolStats | PoolStats | EmptyObject;

export type PoolSummary = {
  holders: number;
  profitUsd: number;
  valueUsd: number;
};

export type Portfolio = {
  activityByPool?: Record<string, Seen>;
  address: string;
  firstSeenAt?: number | null;
  lastSeenAt?: number | null;
  [key: string]: PortfolioDays | Record<string, Seen> | string | number | null | undefined;
};

export type PortfolioDayEntry = {
  balance?: number | null;
  costBasis?: number | null;
  date?: string | null;
  pnlTokens?: number | null;
  pnlUsd?: number | null;
  rate?: number | null;
  valueUsd?: number | null;
};

export type PortfolioDays = Record<string, PortfolioDayEntry>;

export type Position = {
  address?: string | null;
  amount: number;
  apr?: number;
  class: string;
  decimals?: number | null;
  price: number;
  source: string;
  ticker: string;
  type: string;
  wallet?: string | null;
};

export type Price = {
  pair: string;
  unix: number;
  value: number;
};

export type PriceDay = {
  date: string;
  [key: string]: number | string;
};

export type PriceHistory = Record<string, PriceDay>;

export type Quantiles = {
  maxH: number;
  n: number;
  p50H: number;
  p90H: number;
  p99H: number;
  within1h: number;
  within24h: number;
  within5m: number;
};

export type Role = "driver" | "admin";

export type RpcErrorObject = {
  code: number;
  data?: unknown;
  message: string;
};

export type RpcFailure = {
  error: RpcErrorObject;
  id: unknown;
  jsonrpc: string;
};

export type RpcMethod = "getBalance" | "getAccountInfo" | "getMultipleAccounts" | "getTokenAccountsByOwner" | "getTokenAccountBalance" | "getLatestBlockhash" | "getMinimumBalanceForRentExemption" | "getSignatureStatuses" | "getRecentPrioritizationFees" | "getBlockHeight" | "sendTransaction" | "simulateTransaction";

export type RpcRequest = {
  id: unknown;
  jsonrpc: string;
  method: RpcMethod;
  params?: unknown[] | null;
};

export type RpcResponse = RpcResult | RpcFailure;

export type RpcResult = {
  id: unknown;
  jsonrpc: string;
  result: unknown;
};

export type Seat = {
  pool: number;
  role: Role;
};

export type Seen = {
  firstSeenAt: number;
  lastSeenAt: number;
};

export type Session = {
  address: string;
  admin: boolean;
  expiresAt: number;
  name: string;
  pools: Seat[];
  strategies: Grant[];
  token: string;
};

export type Stats = {
  apy: number;
  cap: number;
  days: number;
  end: number;
  r0: number;
  r1: number;
  ret: number;
  running: boolean;
  s0: number;
  s1: number;
  tvl0: number;
  tvl1: number;
  yieldTok: number;
};

export type Status = "ok" | "degraded" | "down";

export type Transfer = {
  amount: number;
  key?: string | null;
  poolAddress?: string | null;
  poolId: number;
  signature?: string | null;
  tokenAddress?: string | null;
  unix: number;
  user: string;
};

export type User = {
  activityByPool?: Record<string, Seen>;
  address?: string | null;
  claims?: Claim[] | null;
  firstSeenAt?: number | null;
  lastSeenAt?: number | null;
  portfolio?: Record<string, PortfolioDays> | null;
  transactions?: ParsedTx[] | null;
  transfers?: Transfer[] | null;
};

export type UserHolding = {
  address: string;
  firstSeenAt?: number;
  lastSeenAt?: number;
  pools: PoolHolding[];
  totalProfitUsd: number;
  totalValueUsd: number;
};

export type YearReports = {
  periods: PeriodReports[];
  year: number;
};

export interface SynatraApiClientOptions {
  baseUrl?: string;
  fetch?: typeof globalThis.fetch;
  headers?: Record<string, string>;
  timeoutMs?: number;
}

export interface ApiRequestOptions<Q = never> {
  onResponse?: (response: { status: number; headers: Headers }) => void;
  signal?: AbortSignal;
  headers?: Record<string, string>;
  timeoutMs?: number;
  query?: Q;
}

export interface ApyQuery {
  timeframes?: string;
}

export interface PoolHistoryQuery {
  apy?: boolean;
  from?: number;
  to?: number;
  /** @deprecated Not in OpenAPI spec; use `apy`/`from`/`to` instead. */
  window?: string;
}

export interface PoolStatsQuery {
  raw?: string;
}

export interface TimeRangeQuery {
  from?: number;
  to?: number;
}

export interface ClaimsQuery {
  fulfilled?: boolean;
  from?: number;
  to?: number;
  /** @deprecated Not in OpenAPI spec; use `from`/`to` instead. */
  limit?: number;
  /** @deprecated Not in OpenAPI spec; use `from`/`to` instead. */
  offset?: number;
}

export interface PoolClaimsQuery {
  fulfilled?: boolean;
  limit?: number;
  from?: number;
  to?: number;
  /** @deprecated Pool claims support a limit and date filters only. */
  offset?: number;
}

export interface HoldersQuery {
  users?: string;
  pool?: number | string;
  limit?: number;
  /** @deprecated The holders endpoint does not support offsets. */
  offset?: number;
}

export interface PortfolioQuery {
  poolId?: number;
  from?: number;
  to?: number;
}

export interface TransactionsQuery {
  method?: string;
  poolId?: number;
  user?: string;
  signer?: string;
  claim?: string;
  signature?: string;
  limit?: number;
  offset?: number;
  from?: number;
  to?: number;
}

export interface ScopedTransactionsQuery {
  limit?: number;
  offset?: number;
  from?: number;
  to?: number;
}

export interface PoolTransactionsQuery {
  limit?: number;
  offset?: number;
  method?: string;
  from?: number;
  to?: number;
}

export interface StakingTransactionsQuery {
  limit?: number;
  offset?: number;
}

export interface UserTransfersQuery {
  poolId?: number;
  from?: number;
  to?: number;
}

export interface PoolReportsQuery {
  p?: string;
  y?: number;
}

export interface PoolReportQuery {
  p?: string;
}

export interface StrategyConfigQuery {
  version?: number;
}

export declare const SYNATRA_API_URL: string;

export type ExactJson<T> = T extends number ? number | string :
  T extends object ? { [K in keyof T]: ExactJson<T[K]> } : T;

export interface ExactSynatraApiClient {
  readonly baseUrl: string;

  getPools(options?: ApiRequestOptions): Promise<ExactJson<Pool[]>>;
  getPool(pool: number | string, options?: ApiRequestOptions): Promise<ExactJson<null | Pool>>;
  getPoolApy(pool: number | string, options?: ApiRequestOptions<ApyQuery>): Promise<ExactJson<CurrentApy>>;
  getPoolApy(pool: number | string, query?: ApyQuery, options?: ApiRequestOptions): Promise<ExactJson<CurrentApy>>;
  getPoolHistory(pool: number | string, query?: PoolHistoryQuery, options?: ApiRequestOptions): Promise<ExactJson<PoolHistoryOf>>;
  getPoolsHistory(query?: PoolHistoryQuery, options?: ApiRequestOptions): Promise<ExactJson<PoolHistories>>;
  getApys(options?: ApiRequestOptions<ApyQuery>): Promise<ExactJson<Apys>>;
  getApys(query?: ApyQuery, options?: ApiRequestOptions): Promise<ExactJson<Apys>>;
  getStatsPools(options?: ApiRequestOptions<PoolStatsQuery>): Promise<ExactJson<PoolStatsBody[]>>;
  getStatsPools(query?: PoolStatsQuery, options?: ApiRequestOptions): Promise<ExactJson<PoolStatsBody[]>>;
  getPoolStats(pool: number | string, options?: ApiRequestOptions<PoolStatsQuery>): Promise<ExactJson<PoolStatsByIdBody>>;
  getPoolStats(pool: number | string, query?: PoolStatsQuery, options?: ApiRequestOptions): Promise<ExactJson<PoolStatsByIdBody>>;
  getPrices(options?: ApiRequestOptions): Promise<ExactJson<Price[]>>;
  getPoolFloorHistory(options?: ApiRequestOptions<TimeRangeQuery>): Promise<ExactJson<PriceHistory>>;
  getPoolFloorHistory(query?: TimeRangeQuery, options?: ApiRequestOptions): Promise<ExactJson<PriceHistory>>;
  getClaim(address: string, options?: ApiRequestOptions): Promise<ExactJson<null | Claim>>;
  getClaims(query?: ClaimsQuery, options?: ApiRequestOptions): Promise<ExactJson<Claim[]>>;
  getClaimsLatency(options?: ApiRequestOptions): Promise<ExactJson<ClaimsLatency>>;
  getPoolClaims(pool: number | string, query?: PoolClaimsQuery, options?: ApiRequestOptions): Promise<ExactJson<Claim[]>>;
  getUserClaims(address: string, query?: ClaimsQuery, options?: ApiRequestOptions): Promise<ExactJson<Claim[]>>;
  getPoolUserClaims(pool: number | string, address: string, query?: ClaimsQuery, options?: ApiRequestOptions): Promise<ExactJson<Claim[]>>;
  getRecentClaims(options?: ApiRequestOptions): Promise<ExactJson<Claim[]>>;
  /** @deprecated GET /claims/recent takes no query parameters in OpenAPI; pass request options directly. */
  getRecentClaims(query?: ClaimsQuery, options?: ApiRequestOptions): Promise<ExactJson<Claim[]>>;
  getHolders(query?: HoldersQuery, options?: ApiRequestOptions): Promise<ExactJson<Holders>>;
  getHoldersSummary(options?: ApiRequestOptions): Promise<ExactJson<HoldersSummary>>;
  getPortfolio(address: string, options?: ApiRequestOptions<PortfolioQuery>): Promise<ExactJson<Portfolio>>;
  getPortfolio(address: string, query?: PortfolioQuery, options?: ApiRequestOptions): Promise<ExactJson<Portfolio>>;
  getUser(address: string, options?: ApiRequestOptions<TimeRangeQuery>): Promise<ExactJson<User>>;
  getUser(address: string, query?: TimeRangeQuery, options?: ApiRequestOptions): Promise<ExactJson<User>>;
  getTransactions(query?: TransactionsQuery, options?: ApiRequestOptions): Promise<ExactJson<ParsedTx[]>>;
  getUserTransactions(address: string, query?: ScopedTransactionsQuery, options?: ApiRequestOptions): Promise<ExactJson<ParsedTx[]>>;
  getPoolTransactions(poolId: number | string, query?: PoolTransactionsQuery, options?: ApiRequestOptions): Promise<ExactJson<ParsedTx[]>>;
  getClaimTransactions(address: string, query?: ScopedTransactionsQuery, options?: ApiRequestOptions): Promise<ExactJson<ParsedTx[]>>;
  getSignerTransactions(address: string, query?: ScopedTransactionsQuery, options?: ApiRequestOptions): Promise<ExactJson<ParsedTx[]>>;
  getTransaction(signature: string, options?: ApiRequestOptions): Promise<ExactJson<ParsedTx[]>>;
  getStakingTransactions(options?: ApiRequestOptions): Promise<ExactJson<MethodCounts>>;
  getStakingTransactionsByMethod(method: string, query?: StakingTransactionsQuery, options?: ApiRequestOptions): Promise<ExactJson<MethodPageBody>>;
  getTokenTransfers(tokenAddress: string, query?: TimeRangeQuery, options?: ApiRequestOptions): Promise<ExactJson<Transfer[]>>;
  getUserTransfers(address: string, query?: UserTransfersQuery, options?: ApiRequestOptions): Promise<ExactJson<Transfer[]>>;
  getReportPeriods(options?: ApiRequestOptions): Promise<ExactJson<Periods>>;
  getPoolReports(options?: ApiRequestOptions<PoolReportsQuery>): Promise<ExactJson<PoolReports>>;
  getPoolReports(query?: PoolReportsQuery, options?: ApiRequestOptions): Promise<ExactJson<PoolReports>>;
  getPoolReport(poolId: number | string, options?: ApiRequestOptions<PoolReportQuery>): Promise<ExactJson<PoolDetail>>;
  getPoolReport(poolId: number | string, query?: PoolReportQuery, options?: ApiRequestOptions): Promise<ExactJson<PoolDetail>>;
  getPartners(options?: ApiRequestOptions): Promise<ExactJson<PartnerView[]>>;
  getPartner(slug: string, options?: ApiRequestOptions): Promise<ExactJson<PartnerView>>;
  getStrategyConfig(name: string, options?: ApiRequestOptions<StrategyConfigQuery>): Promise<ExactJson<ConfigView>>;
  getStrategyConfig(name: string, query?: StrategyConfigQuery, options?: ApiRequestOptions): Promise<ExactJson<ConfigView>>;
  getStrategyHealth(name: string, options?: ApiRequestOptions): Promise<ExactJson<HealthView>>;
}

export declare class SynatraApiClient {
  static exact(options?: string | SynatraApiClientOptions): ExactSynatraApiClient;
  readonly baseUrl: string;
  constructor(options?: string | SynatraApiClientOptions);

  getPools(options?: ApiRequestOptions): Promise<Pool[]>;
  getPool(pool: number | string, options?: ApiRequestOptions): Promise<null | Pool>;
  getPoolApy(pool: number | string, options?: ApiRequestOptions<ApyQuery>): Promise<CurrentApy>;
  getPoolApy(pool: number | string, query?: ApyQuery, options?: ApiRequestOptions): Promise<CurrentApy>;
  getPoolHistory(pool: number | string, query?: PoolHistoryQuery, options?: ApiRequestOptions): Promise<PoolHistoryOf>;
  getPoolsHistory(query?: PoolHistoryQuery, options?: ApiRequestOptions): Promise<PoolHistories>;
  getApys(options?: ApiRequestOptions<ApyQuery>): Promise<Apys>;
  getApys(query?: ApyQuery, options?: ApiRequestOptions): Promise<Apys>;
  getStatsPools(options?: ApiRequestOptions<PoolStatsQuery>): Promise<PoolStatsBody[]>;
  getStatsPools(query?: PoolStatsQuery, options?: ApiRequestOptions): Promise<PoolStatsBody[]>;
  getPoolStats(pool: number | string, options?: ApiRequestOptions<PoolStatsQuery>): Promise<PoolStatsByIdBody>;
  getPoolStats(pool: number | string, query?: PoolStatsQuery, options?: ApiRequestOptions): Promise<PoolStatsByIdBody>;
  getPrices(options?: ApiRequestOptions): Promise<Price[]>;
  getPoolFloorHistory(options?: ApiRequestOptions<TimeRangeQuery>): Promise<PriceHistory>;
  getPoolFloorHistory(query?: TimeRangeQuery, options?: ApiRequestOptions): Promise<PriceHistory>;
  getClaim(address: string, options?: ApiRequestOptions): Promise<null | Claim>;
  getClaims(query?: ClaimsQuery, options?: ApiRequestOptions): Promise<Claim[]>;
  getClaimsLatency(options?: ApiRequestOptions): Promise<ClaimsLatency>;
  getPoolClaims(pool: number | string, query?: PoolClaimsQuery, options?: ApiRequestOptions): Promise<Claim[]>;
  getUserClaims(address: string, query?: ClaimsQuery, options?: ApiRequestOptions): Promise<Claim[]>;
  getPoolUserClaims(pool: number | string, address: string, query?: ClaimsQuery, options?: ApiRequestOptions): Promise<Claim[]>;
  getRecentClaims(options?: ApiRequestOptions): Promise<Claim[]>;
  /** @deprecated GET /claims/recent takes no query parameters in OpenAPI; pass request options directly. */
  getRecentClaims(query?: ClaimsQuery, options?: ApiRequestOptions): Promise<Claim[]>;
  getHolders(query?: HoldersQuery, options?: ApiRequestOptions): Promise<Holders>;
  getHoldersSummary(options?: ApiRequestOptions): Promise<HoldersSummary>;
  getPortfolio(address: string, options?: ApiRequestOptions<PortfolioQuery>): Promise<Portfolio>;
  getPortfolio(address: string, query?: PortfolioQuery, options?: ApiRequestOptions): Promise<Portfolio>;
  getUser(address: string, options?: ApiRequestOptions<TimeRangeQuery>): Promise<User>;
  getUser(address: string, query?: TimeRangeQuery, options?: ApiRequestOptions): Promise<User>;
  getTransactions(query?: TransactionsQuery, options?: ApiRequestOptions): Promise<ParsedTx[]>;
  getUserTransactions(address: string, query?: ScopedTransactionsQuery, options?: ApiRequestOptions): Promise<ParsedTx[]>;
  getPoolTransactions(poolId: number | string, query?: PoolTransactionsQuery, options?: ApiRequestOptions): Promise<ParsedTx[]>;
  getClaimTransactions(address: string, query?: ScopedTransactionsQuery, options?: ApiRequestOptions): Promise<ParsedTx[]>;
  getSignerTransactions(address: string, query?: ScopedTransactionsQuery, options?: ApiRequestOptions): Promise<ParsedTx[]>;
  getTransaction(signature: string, options?: ApiRequestOptions): Promise<ParsedTx[]>;
  getStakingTransactions(options?: ApiRequestOptions): Promise<MethodCounts>;
  getStakingTransactionsByMethod(method: string, query?: StakingTransactionsQuery, options?: ApiRequestOptions): Promise<MethodPageBody>;
  getTokenTransfers(tokenAddress: string, query?: TimeRangeQuery, options?: ApiRequestOptions): Promise<Transfer[]>;
  getUserTransfers(address: string, query?: UserTransfersQuery, options?: ApiRequestOptions): Promise<Transfer[]>;
  getReportPeriods(options?: ApiRequestOptions): Promise<Periods>;
  getPoolReports(options?: ApiRequestOptions<PoolReportsQuery>): Promise<PoolReports>;
  getPoolReports(query?: PoolReportsQuery, options?: ApiRequestOptions): Promise<PoolReports>;
  getPoolReport(poolId: number | string, options?: ApiRequestOptions<PoolReportQuery>): Promise<PoolDetail>;
  getPoolReport(poolId: number | string, query?: PoolReportQuery, options?: ApiRequestOptions): Promise<PoolDetail>;
  getPartners(options?: ApiRequestOptions): Promise<PartnerView[]>;
  getPartner(slug: string, options?: ApiRequestOptions): Promise<PartnerView>;
  getStrategyConfig(name: string, options?: ApiRequestOptions<StrategyConfigQuery>): Promise<ConfigView>;
  getStrategyConfig(name: string, query?: StrategyConfigQuery, options?: ApiRequestOptions): Promise<ConfigView>;
  getStrategyHealth(name: string, options?: ApiRequestOptions): Promise<HealthView>;
}
