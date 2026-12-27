import type { Keypair, PublicKey, TransactionInstruction } from '@solana/web3.js';
import type {
  BuildInstructionOptions,
  ClaimRecordAccount,
  ClaimRecordLike,
  IdlSurface,
  IdlTarget,
  PoolAccount,
  PoolLike,
  ResolveIdlOptions,
  RollingRateWindow,
  SynatraClient,
  SynatraClientOptions,
  U64,
  U64Input,
  UnstakeOptions,
  WalletLike,
  ZapOptions,
} from './index.js';

export type {
  BuildInstructionOptions,
  ClaimRecordAccount,
  ClaimRecordLike,
  IdlSurface,
  IdlTarget,
  PoolAccount,
  PoolLike,
  ResolveIdlOptions,
  RollingRateWindow,
  SynatraClientOptions,
  U64,
  U64Input,
  UnstakeOptions,
  WalletLike,
  ZapOptions,
};

export {
  JUPITER_V6_ALLOWED_PROGRAMS,
  RATE_SCALE,
  SOLANA_TOKEN_ADDRESS,
  SYNATRA_API_URL,
  SYNATRA_PROGRAM_ADDRESS,
  getAta,
  getClaimRecordPda,
  getGlobalPda,
  getPda,
  getPoolPda,
  previewStake,
  previewUnstake,
  resolveIdl,
  toExactU64,
} from './index.js';

export type ProtocolState = 'Active' | 'Frozen' | 'Unwind';

export interface GlobalAccount {
  admin: PublicKey;
  count: U64;
  pendingAdmin: PublicKey;
  unwindAuthority: PublicKey;
  state: ProtocolState;
  /** @deprecated Removed from the on-chain Global layout; never decoded from current accounts. */
  allowPublicPoolCreation?: boolean;
  [key: string]: unknown;
}

export interface AdminSignerOptions {
  signer?: PublicKey | string;
  manager?: PublicKey | string;
  /** @deprecated Admin instructions do not accept a separate payer account; passing payer throws at runtime. */
  payer?: PublicKey | string;
}

export interface FulfillOptions {
  fromTreasury?: boolean;
}

// These builders select the instruction by stake mint alone. Other pool fields
// remain accepted, including the receipt mint when a full pool is available.
type AdminPoolInput = Omit<PoolLike, 'receiptToken'> & { receiptToken?: PoolLike['receiptToken'] };

export interface CreatePoolParams {
  poolId?: U64Input;
  manager: PublicKey | string;
  oracle?: PublicKey | string | null;
  withdrawer?: PublicKey | string | null;
  stakeToken?: PublicKey | string | null;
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
    opts?: AdminSignerOptions
  ): Promise<TransactionInstruction>;
  buildInitializeInstruction(
    adminPublicKey: PublicKey | string,
    count: U64Input,
    allowPublicPoolCreation?: boolean | AdminSignerOptions,
    opts?: AdminSignerOptions
  ): Promise<TransactionInstruction>;
  initialize(
    adminPublicKey: PublicKey | string,
    count?: U64Input,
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
  setRates(poolId: U64Input, stakeRate: U64Input, unstakeRate: U64Input): Promise<string>;

  buildSetMaxSupplyInstruction(
    poolId: U64Input,
    newMaxSupply: U64Input,
    opts?: AdminSignerOptions & { pool?: PoolLike }
  ): Promise<TransactionInstruction>;
  setMaxSupply(poolId: U64Input, newMaxSupply: U64Input): Promise<string>;

  buildFulfillSolInstruction(
    poolId: U64Input,
    nonce: U64Input,
    opts?: AdminSignerOptions & FulfillOptions & { pool?: AdminPoolInput; claimRecord?: ClaimRecordLike }
  ): Promise<TransactionInstruction>;
  fulfillSol(poolId: U64Input, nonce: U64Input, opts?: FulfillOptions): Promise<string>;

  buildFulfillTokenInstruction(
    poolId: U64Input,
    nonce: U64Input,
    opts?: AdminSignerOptions & FulfillOptions & { pool?: AdminPoolInput; claimRecord?: ClaimRecordLike }
  ): Promise<TransactionInstruction>;
  fulfillToken(poolId: U64Input, nonce: U64Input, opts?: FulfillOptions): Promise<string>;

  buildFulfillInstruction(
    poolId: U64Input,
    nonce: U64Input,
    opts?: AdminSignerOptions & FulfillOptions & { pool?: AdminPoolInput; claimRecord?: ClaimRecordLike }
  ): Promise<TransactionInstruction>;
  fulfill(poolId: U64Input, nonce: U64Input, opts?: FulfillOptions): Promise<string>;

  buildWithdrawSolInstruction(
    poolId: U64Input,
    amount: U64Input,
    destination: PublicKey | string,
    opts?: AdminSignerOptions
  ): Promise<TransactionInstruction>;
  withdrawSol(
    poolId: U64Input,
    amount: U64Input,
    destination: PublicKey | string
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
    destination: PublicKey | string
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
    destination: PublicKey | string
  ): Promise<string>;

  buildSetUnwindAuthorityInstruction(
    unwindAuthorityPublicKey: PublicKey | string,
    opts?: AdminSignerOptions
  ): Promise<TransactionInstruction>;
  setUnwindAuthority(unwindAuthorityPublicKey: PublicKey | string): Promise<string>;

  buildProposeAdminInstruction(
    newAdminPublicKey?: PublicKey | string | null,
    opts?: AdminSignerOptions
  ): Promise<TransactionInstruction>;
  proposeAdmin(newAdminPublicKey?: PublicKey | string | null): Promise<string>;

  buildAcceptAdminInstruction(opts?: AdminSignerOptions): Promise<TransactionInstruction>;
  acceptAdmin(): Promise<string>;

  buildSetManagerInstruction(
    poolId: U64Input,
    newManagerPublicKey: PublicKey | string,
    opts?: AdminSignerOptions & { pool?: PoolLike }
  ): Promise<TransactionInstruction>;
  setManager(poolId: U64Input, newManagerPublicKey: PublicKey | string): Promise<string>;

  buildSetOracleInstruction(
    poolId: U64Input,
    newOraclePublicKey?: PublicKey | string | null,
    opts?: AdminSignerOptions & { pool?: PoolLike }
  ): Promise<TransactionInstruction>;
  setOracle(poolId: U64Input, newOraclePublicKey?: PublicKey | string | null): Promise<string>;

  buildSetWithdrawerInstruction(
    poolId: U64Input,
    newWithdrawerPublicKey?: PublicKey | string | null,
    opts?: AdminSignerOptions & { pool?: PoolLike }
  ): Promise<TransactionInstruction>;
  setWithdrawer(
    poolId: U64Input,
    newWithdrawerPublicKey?: PublicKey | string | null
  ): Promise<string>;

  buildFreezeInstruction(
    poolId?: U64Input | null,
    opts?: AdminSignerOptions & { pool?: PoolLike }
  ): Promise<TransactionInstruction>;
  freeze(poolId?: U64Input | null): Promise<string>;

  buildUnfreezeInstruction(
    poolId?: U64Input | null,
    opts?: AdminSignerOptions & { pool?: PoolLike }
  ): Promise<TransactionInstruction>;
  unfreeze(poolId?: U64Input | null): Promise<string>;

  buildUnwindInstruction(opts?: AdminSignerOptions): Promise<TransactionInstruction>;
  unwind(): Promise<string>;
}
