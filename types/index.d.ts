import type { AnchorProvider, Program, Provider } from '@coral-xyz/anchor';
import type {
  Commitment,
  Connection,
  Keypair,
  PublicKey,
  Transaction,
  TransactionInstruction,
  VersionedTransaction,
} from '@solana/web3.js';

export type IdlTarget = 'deployed' | 'latest';
export type IdlSurface = 'public' | 'admin';
export type PoolLifecycle = 'active' | 'paused' | 'unwinding';
export type U64 = number | string;
export type I64 = number | string;
export type U64Input = number | bigint | string;

export interface WalletLike {
  publicKey: PublicKey;
  signTransaction:
    | (<T extends Transaction | VersionedTransaction>(tx: T) => Promise<T>)
    | ((tx: Transaction | VersionedTransaction) => Promise<Transaction | VersionedTransaction>);
  signAllTransactions?:
    | (<T extends Transaction | VersionedTransaction>(txs: T[]) => Promise<T[]>)
    | ((
        txs: Array<Transaction | VersionedTransaction>
      ) => Promise<Array<Transaction | VersionedTransaction>>);
}

export interface SynatraClientOptions {
  programAddress?: string | PublicKey;
  idlTarget?: IdlTarget;
  commitment?: Commitment;
  apiTimeoutMs?: number;
  confirmTimeoutMs?: number;
}

export interface ResolveIdlOptions {
  target?: IdlTarget;
  surface?: IdlSurface;
  programAddress?: string | PublicKey;
}

export interface PoolLike {
  id?: U64Input;
  manager?: PublicKey | string;
  oracle?: PublicKey | string;
  withdrawer?: PublicKey | string;
  stakeToken: PublicKey | string;
  receiptToken: PublicKey | string;
  stakeRate?: U64Input;
  unstakeRate?: U64Input;
  receiptMaxSupply?: U64Input;
  nonce?: U64Input;
  lifecycle?: PoolLifecycle;
}

export interface ClaimRecordLike {
  poolId?: U64Input;
  claimer: PublicKey | string;
  nonce?: U64Input;
  receiptAmount?: U64Input;
  unstakeRate?: U64Input;
  fulfilled?: boolean;
}

export interface BuildInstructionOptions {
  userPublicKey?: PublicKey | string;
  payerPublicKey?: PublicKey | string;
  pool?: PoolLike;
}

export interface FulfillFromTreasuryOptions {
  userPublicKey?: PublicKey | string;
  signer?: PublicKey | string;
  pool?: Omit<PoolLike, 'receiptToken'> & { receiptToken?: PoolLike['receiptToken'] };
  claimRecord?: ClaimRecordLike;
  claimRecordAddress?: PublicKey | string;
  claimSeed?: U64Input;
  claimer?: PublicKey | string;
}

export interface ZapOptions {
  allowedProgramIds?: ReadonlyArray<PublicKey | string> | ReadonlySet<PublicKey | string>;
}

export interface PoolAccount {
  id: U64;
  manager: PublicKey;
  oracle: PublicKey;
  stakeToken: PublicKey;
  receiptToken: PublicKey;
  stakeRate: U64;
  unstakeRate: U64;
  receiptMaxSupply: U64;
  nonce: U64;
  withdrawer: PublicKey;
  lifecycle: PoolLifecycle;
}

export interface ClaimRecordAccount {
  poolId: U64;
  claimer: PublicKey;
  nonce: U64;
  receiptAmount: U64;
  unstakeRate: U64;
  fulfilled: boolean;
}

export declare const JUPITER_V6_ALLOWED_PROGRAMS: readonly string[];
export declare const POOL_LIFECYCLES: readonly PoolLifecycle[];
export declare const RATE_SCALE: number;
export declare const SOLANA_TOKEN_ADDRESS: string;
export declare const SYNATRA_API_URL: string;
export declare const SYNATRA_PROGRAM_ADDRESS: string;

export declare function decodePoolLifecycleByte(byte: number): PoolLifecycle;
export declare function toExactU64(value: bigint | number | string | { toString(radix?: number): string }): U64;
export declare function previewStake(amount: U64Input, stakeRate: U64Input): bigint;
export declare function previewUnstake(receiptAmount: U64Input, unstakeRate: U64Input): bigint;
export declare function resolveIdl(opts?: ResolveIdlOptions): Record<string, unknown>;
export declare function getPda(programId: PublicKey | string, seed: string): PublicKey;
export declare function getGlobalPda(programId: PublicKey | string): PublicKey;
export declare function getPoolPda(programId: PublicKey | string, poolId: U64Input): PublicKey;
export declare function getClaimRecordPda(programId: PublicKey | string, poolId: U64Input, nonce: U64Input): PublicKey;
export declare function getClaimRecordV2Pda(
  programId: PublicKey | string,
  poolId: U64Input,
  signer: PublicKey | string,
  claimSeed: U64Input
): PublicKey;
export declare function getAta(owner: PublicKey | string, mint: PublicKey | string): PublicKey;

export declare class SynatraClient {
  idlTarget: IdlTarget;
  surface: IdlSurface;
  programPublicKey: PublicKey;
  idl: Record<string, unknown>;
  connection: Connection;
  provider: AnchorProvider;
  program: Program;
  priorityFeeMicroLamports: number;
  globalPublicKey: PublicKey;
  userPublicKey: PublicKey | undefined;
  synatraApiUrl: string | null;
  enableLogging: boolean;
  apiTimeoutMs: number;
  confirmTimeoutMs: number;
  commitment: Commitment;

  constructor(
    rpcUrl: string,
    userKeypair?: Keypair | null,
    synatraApiUrl?: string | null,
    priorityFeeMicroLamports?: number,
    enableLogging?: boolean,
    options?: SynatraClientOptions | string
  );

  setWallet(wallet: WalletLike | null | undefined): void;
  removeWallet(): void;
  setProvider(provider: Provider): void;
  setPriorityFee(priorityFeeMicroLamports: number): void;

  getPool(poolId: U64Input): Promise<PoolAccount | null>;
  getClaimRecord(poolId: U64Input, nonce: U64Input): Promise<ClaimRecordAccount | null>;
  getClaimRecordV2(
    poolId: U64Input,
    signer: PublicKey | string,
    claimSeed: U64Input
  ): Promise<ClaimRecordAccount | null>;
  getSignatureSlot(signature: string, opts?: { searchTransactionHistory?: boolean }): Promise<number | null>;
  getCurrentSupply(poolIdOrMint: U64Input | PublicKey): Promise<U64>;
  getClaims(address?: PublicKey | string): Promise<unknown[]>;
  getPools(
    poolIds?: U64Input[] | null,
    opts?: { knownReceiptMints?: Array<string | PublicKey> }
  ): Promise<unknown[]>;
  getTransactions(address: PublicKey | string, limit?: number, offset?: number): Promise<unknown[]>;
  getApys(): Promise<unknown>;
  getPoolApy(poolId: U64Input): Promise<unknown>;
  getPoolsHistory(days?: number | null): Promise<unknown>;
  getStats(): Promise<unknown[]>;
  getPrices(): Promise<unknown>;
  getLatestPrices(): Promise<unknown>;

  buildStakeInstruction(poolId: U64Input, amount: U64Input, opts?: BuildInstructionOptions): Promise<TransactionInstruction>;
  buildUnstakeInstruction(poolId: U64Input, receiptAmount: U64Input, opts?: BuildInstructionOptions): Promise<TransactionInstruction>;
  buildUnstakeV2Instruction(
    poolId: U64Input,
    receiptAmount: U64Input,
    claimSeed: U64Input,
    opts?: BuildInstructionOptions
  ): Promise<TransactionInstruction>;
  buildInstantUnstakeSolInstruction(
    poolId: U64Input,
    receiptAmount: U64Input,
    minPayoutOut: U64Input,
    opts?: BuildInstructionOptions
  ): Promise<TransactionInstruction>;
  buildInstantUnstakeTokenInstruction(
    poolId: U64Input,
    receiptAmount: U64Input,
    minPayoutOut: U64Input,
    opts?: BuildInstructionOptions
  ): Promise<TransactionInstruction>;
  buildInstantUnstakeInstruction(
    poolId: U64Input,
    receiptAmount: U64Input,
    minPayoutOut: U64Input,
    opts?: BuildInstructionOptions
  ): Promise<TransactionInstruction>;
  buildFulfillSolFromTreasuryInstruction(
    poolId: U64Input,
    nonce: U64Input | null | undefined,
    opts?: FulfillFromTreasuryOptions
  ): Promise<TransactionInstruction>;
  buildFulfillTokenFromTreasuryInstruction(
    poolId: U64Input,
    nonce: U64Input | null | undefined,
    opts?: FulfillFromTreasuryOptions
  ): Promise<TransactionInstruction>;
  buildFulfillFromTreasuryInstruction(
    poolId: U64Input,
    nonce: U64Input | null | undefined,
    opts?: FulfillFromTreasuryOptions
  ): Promise<TransactionInstruction>;
  stake(poolId: U64Input, amount: U64Input): Promise<string>;
  unstake(poolId: U64Input, receiptAmount: U64Input): Promise<string>;
  unstakeV2(poolId: U64Input, receiptAmount: U64Input, claimSeed: U64Input): Promise<string>;
  instantUnstakeSol(poolId: U64Input, receiptAmount: U64Input, minPayoutOut: U64Input): Promise<string>;
  instantUnstakeToken(poolId: U64Input, receiptAmount: U64Input, minPayoutOut: U64Input): Promise<string>;
  instantUnstake(poolId: U64Input, receiptAmount: U64Input, minPayoutOut: U64Input): Promise<string>;
  fulfillSolFromTreasury(
    poolId: U64Input,
    nonce: U64Input | null | undefined,
    opts?: FulfillFromTreasuryOptions
  ): Promise<string>;
  fulfillTokenFromTreasury(
    poolId: U64Input,
    nonce: U64Input | null | undefined,
    opts?: FulfillFromTreasuryOptions
  ): Promise<string>;
  fulfillFromTreasury(
    poolId: U64Input,
    nonce: U64Input | null | undefined,
    opts?: FulfillFromTreasuryOptions
  ): Promise<string>;
  zap(poolId: U64Input, swapInstructions: Record<string, unknown>, stakeAmount: U64Input, opts?: ZapOptions): Promise<string>;
}
