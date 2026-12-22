import type { Keypair, PublicKey, TransactionInstruction } from '@solana/web3.js';
import type {
  BuildInstructionOptions,
  ClaimRecordAccount,
  ClaimRecordLike,
  FulfillFromTreasuryOptions,
  I64,
  IdlSurface,
  IdlTarget,
  PoolAccount,
  PoolLifecycle,
  PoolLike,
  ResolveIdlOptions,
  SynatraClient,
  SynatraClientOptions,
  U64,
  U64Input,
  WalletLike,
  ZapOptions,
} from './index.js';

export type {
  BuildInstructionOptions,
  ClaimRecordAccount,
  ClaimRecordLike,
  FulfillFromTreasuryOptions,
  I64,
  IdlSurface,
  IdlTarget,
  PoolAccount,
  PoolLifecycle,
  PoolLike,
  ResolveIdlOptions,
  SynatraClientOptions,
  U64,
  U64Input,
  WalletLike,
  ZapOptions,
};

export {
  JUPITER_V6_ALLOWED_PROGRAMS,
  POOL_LIFECYCLES,
  RATE_SCALE,
  SOLANA_TOKEN_ADDRESS,
  SYNATRA_API_URL,
  SYNATRA_PROGRAM_ADDRESS,
  decodePoolLifecycleByte,
  getAta,
  getClaimRecordPda,
  getClaimRecordV2Pda,
  getGlobalPda,
  getPda,
  getPoolPda,
  previewStake,
  previewUnstake,
  resolveIdl,
  toExactU64,
} from './index.js';

export interface GlobalAccount {
  admin: PublicKey;
  count: U64;
  legacyReserved?: number;
  pendingAdmin?: PublicKey;
  pendingAdminReadyAt?: I64;
  /** @deprecated Removed from the on-chain Global layout; never decoded from current accounts. */
  allowPublicPoolCreation?: boolean;
  [key: string]: unknown;
}

export interface AdminSignerOptions {
  signer?: PublicKey | string;
  manager?: PublicKey | string;
  /** Append trailing read-only Global PDA in remainingAccounts for global.admin authorization. */
  includeGlobal?: boolean;
  /** @deprecated Admin instructions do not accept a separate payer account; passing payer throws at runtime. */
  payer?: PublicKey | string;
}

export interface AdminRemainingOptions {
  includeGlobal?: boolean;
}

// These builders select the instruction by stake mint alone. Other pool fields
// remain accepted, including the receipt mint when a full pool is available.
type AdminPoolInput = Omit<PoolLike, 'receiptToken'> & { receiptToken?: PoolLike['receiptToken'] };

export interface AdminFulfillOptions extends AdminSignerOptions {
  pool?: AdminPoolInput;
  claimRecord?: ClaimRecordLike;
  claimRecordAddress?: PublicKey | string;
  claimSeed?: U64Input;
  claimer?: PublicKey | string;
}

export interface CreatePoolParams {
  poolId?: U64Input;
  manager: PublicKey | string;
  oracle?: PublicKey | string | null;
  withdrawer?: PublicKey | string | null;
  stakeToken: PublicKey | string;
  receiptToken: PublicKey | string;
  stakeRate: U64Input;
  unstakeRate: U64Input;
  receiptMaxSupply: U64Input;
  nonce?: U64Input;
}

export declare class SynatraAdminClient extends SynatraClient {
  surface: 'admin';

  constructor(
    rpcUrl: string,
    userKeypair?: Keypair | null,
    synatraApiUrl?: string | null,
    priorityFeeMicroLamports?: number,
    enableLogging?: boolean,
    options?: SynatraClientOptions | string
  );

  /** Decode account bytes with the configured IDL, without fetching or verifying the account owner. */
  decodeGlobalAccount(data: Uint8Array): GlobalAccount;
  decodePoolAccount(data: Uint8Array): PoolAccount;
  decodeClaimRecordAccount(data: Uint8Array): ClaimRecordAccount;

  getGlobal(): Promise<GlobalAccount>;
  getPoolBalance(poolId: U64Input): Promise<U64>;
  getWithdrawableSol(poolId: U64Input): Promise<U64>;

  buildInitializeInstruction(
    adminPublicKey: PublicKey | string,
    count: U64Input,
    allowPublicPoolCreation?: boolean | AdminSignerOptions,
    opts?: AdminSignerOptions
  ): Promise<TransactionInstruction>;
  initialize(
    adminPublicKey: PublicKey | string,
    count: U64Input,
    allowPublicPoolCreation?: boolean
  ): Promise<string>;

  buildCreatePoolInstruction(params: CreatePoolParams, opts?: AdminSignerOptions): Promise<TransactionInstruction>;
  createPool(params: CreatePoolParams): Promise<string>;

  buildSetRatesInstruction(
    poolId: U64Input,
    stakeRate: U64Input,
    unstakeRate: U64Input,
    opts?: AdminSignerOptions & { pool?: PoolLike }
  ): Promise<TransactionInstruction>;
  setRates(
    poolId: U64Input,
    stakeRate: U64Input,
    unstakeRate: U64Input,
    opts?: AdminRemainingOptions
  ): Promise<string>;

  buildUpdateLimitInstruction(
    poolId: U64Input,
    newLimit: U64Input,
    opts?: AdminSignerOptions & { pool?: PoolLike }
  ): Promise<TransactionInstruction>;
  updateLimit(poolId: U64Input, newLimit: U64Input, opts?: AdminRemainingOptions): Promise<string>;

  buildFulfillSolInstruction(
    poolId: U64Input,
    nonce: U64Input | null | undefined,
    opts?: AdminFulfillOptions
  ): Promise<TransactionInstruction>;
  fulfillSol(
    poolId: U64Input,
    nonce: U64Input | null | undefined,
    opts?: AdminFulfillOptions
  ): Promise<string>;

  buildFulfillTokenInstruction(
    poolId: U64Input,
    nonce: U64Input | null | undefined,
    opts?: AdminFulfillOptions
  ): Promise<TransactionInstruction>;
  fulfillToken(
    poolId: U64Input,
    nonce: U64Input | null | undefined,
    opts?: AdminFulfillOptions
  ): Promise<string>;

  buildFulfillInstruction(
    poolId: U64Input,
    nonce: U64Input | null | undefined,
    opts?: AdminFulfillOptions
  ): Promise<TransactionInstruction>;
  fulfill(
    poolId: U64Input,
    nonce: U64Input | null | undefined,
    opts?: AdminFulfillOptions
  ): Promise<string>;

  buildWithdrawSolInstruction(
    poolId: U64Input,
    amount: U64Input,
    destination: PublicKey | string,
    opts?: AdminSignerOptions
  ): Promise<TransactionInstruction>;
  withdrawSol(
    poolId: U64Input,
    amount: U64Input,
    destination: PublicKey | string,
    opts?: AdminRemainingOptions
  ): Promise<string>;

  buildWithdrawTokenInstruction(
    poolId: U64Input,
    amount: U64Input,
    tokenMint: PublicKey | string,
    destination: PublicKey | string,
    opts?: AdminSignerOptions
  ): Promise<TransactionInstruction>;
  withdrawToken(
    poolId: U64Input,
    amount: U64Input,
    tokenMint: PublicKey | string,
    destination: PublicKey | string,
    opts?: AdminRemainingOptions
  ): Promise<string>;

  buildWithdrawInstruction(
    poolId: U64Input,
    amount: U64Input,
    destination: PublicKey | string,
    opts?: AdminSignerOptions & { pool?: AdminPoolInput }
  ): Promise<TransactionInstruction>;
  withdraw(
    poolId: U64Input,
    amount: U64Input,
    destination: PublicKey | string,
    opts?: AdminRemainingOptions
  ): Promise<string>;

  buildUpdateAdminInstruction(
    newAdminPublicKey: PublicKey | string,
    opts?: AdminSignerOptions
  ): Promise<TransactionInstruction>;
  updateAdmin(newAdminPublicKey: PublicKey | string): Promise<string>;

  buildUpdateManagerInstruction(
    poolId: U64Input,
    newManagerPublicKey: PublicKey | string,
    opts?: AdminSignerOptions & { pool?: PoolLike }
  ): Promise<TransactionInstruction>;
  updateManager(poolId: U64Input, newManagerPublicKey: PublicKey | string): Promise<string>;

  buildUpdateOracleInstruction(
    poolId: U64Input,
    newOraclePublicKey?: PublicKey | string | null,
    opts?: AdminSignerOptions & { pool?: PoolLike }
  ): Promise<TransactionInstruction>;
  updateOracle(poolId: U64Input, newOraclePublicKey?: PublicKey | string | null): Promise<string>;

  buildUpdateWithdrawerInstruction(
    poolId: U64Input,
    newWithdrawerPublicKey?: PublicKey | string | null,
    opts?: AdminSignerOptions & { pool?: PoolLike }
  ): Promise<TransactionInstruction>;
  updateWithdrawer(
    poolId: U64Input,
    newWithdrawerPublicKey?: PublicKey | string | null
  ): Promise<string>;

  buildMigratePoolInstruction(
    poolId: U64Input,
    opts?: AdminSignerOptions & { pool?: PoolLike }
  ): Promise<TransactionInstruction>;
  migratePool(poolId: U64Input): Promise<string>;

  buildPauseInstruction(
    poolId: U64Input,
    opts?: AdminSignerOptions & { pool?: PoolLike }
  ): Promise<TransactionInstruction>;
  pause(poolId: U64Input): Promise<string>;

  buildRestartInstruction(
    poolId: U64Input,
    opts?: AdminSignerOptions & { pool?: PoolLike }
  ): Promise<TransactionInstruction>;
  restart(poolId: U64Input): Promise<string>;

  buildTriggerUnwindInstruction(
    poolId: U64Input,
    opts?: AdminSignerOptions & { pool?: PoolLike }
  ): Promise<TransactionInstruction>;
  triggerUnwind(poolId: U64Input, opts?: AdminRemainingOptions): Promise<string>;

  buildProposeAdminInstruction(
    newAdminPublicKey: PublicKey | string,
    delaySecs: U64Input,
    opts?: AdminSignerOptions
  ): Promise<TransactionInstruction>;
  proposeAdmin(newAdminPublicKey: PublicKey | string, delaySecs: U64Input): Promise<string>;

  buildAcceptAdminInstruction(opts?: AdminSignerOptions): Promise<TransactionInstruction>;
  acceptAdmin(): Promise<string>;

  buildCancelAdminProposalInstruction(opts?: AdminSignerOptions): Promise<TransactionInstruction>;
  cancelAdminProposal(): Promise<string>;
}
