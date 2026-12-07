import type { AnchorProvider, Program, Provider, Wallet } from '@coral-xyz/anchor';
import type {
  Commitment,
  Connection,
  Keypair,
  PublicKey,
  TransactionInstruction,
} from '@solana/web3.js';

export type IdlTarget = 'deployed' | 'latest';
export type IdlSurface = 'public' | 'admin';
export type U64 = number | string;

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

export interface BuildInstructionOptions {
  userPublicKey?: PublicKey | string;
  payerPublicKey?: PublicKey | string;
  pool?: PoolAccount;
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
}

export interface ClaimRecordAccount {
  poolId: U64;
  claimer: PublicKey;
  nonce: U64;
  receiptAmount: U64;
  unstakeRate: U64;
  fulfilled: boolean;
}

export declare const RATE_SCALE: number;
export declare const SOLANA_TOKEN_ADDRESS: string;
export declare const SYNATRA_API_URL: string;
export declare const SYNATRA_PROGRAM_ADDRESS: string;

export declare function toExactU64(value: bigint | number | string | { toString(radix?: number): string }): U64;
export declare function previewStake(amount: number | bigint | string, stakeRate: number | bigint | string): bigint;
export declare function previewUnstake(receiptAmount: number | bigint | string, unstakeRate: number | bigint | string): bigint;
export declare function resolveIdl(opts?: ResolveIdlOptions): Record<string, unknown>;
export declare function getPda(programId: PublicKey | string, seed: string): PublicKey;
export declare function getGlobalPda(programId: PublicKey | string): PublicKey;
export declare function getPoolPda(programId: PublicKey | string, poolId: number | bigint | string): PublicKey;
export declare function getClaimRecordPda(programId: PublicKey | string, poolId: number | bigint | string, nonce: number | bigint | string): PublicKey;
export declare function getAta(owner: PublicKey | string, mint: PublicKey | string): PublicKey;

export declare class SynatraClient {
  idlTarget: IdlTarget;
  surface: 'public';
  programPublicKey: PublicKey;
  idl: Record<string, unknown>;
  connection: Connection;
  provider: AnchorProvider;
  program: Program;
  priorityFeeMicroLamports: number;
  globalPublicKey: PublicKey;
  userPublicKey: PublicKey | undefined;
  synatraApiUrl: string;
  enableLogging: boolean;

  constructor(
    rpcUrl: string,
    userKeypair?: Keypair | null,
    synatraApiUrl?: string,
    priorityFeeMicroLamports?: number,
    enableLogging?: boolean,
    options?: SynatraClientOptions | string
  );

  setWallet(wallet: Wallet): void;
  removeWallet(): void;
  setProvider(provider: Provider): void;
  setPriorityFee(priorityFeeMicroLamports: number): void;

  getPool(poolId: number): Promise<PoolAccount | null>;
  getClaimRecord(poolId: number, nonce: number): Promise<ClaimRecordAccount | null>;
  getSignatureSlot(signature: string): Promise<number | null>;
  getCurrentSupply(poolIdOrMint: number | PublicKey | string): Promise<U64>;
  getClaims(address?: PublicKey | string): Promise<unknown[]>;
  getPools(
    poolIds?: number[] | null,
    opts?: { knownReceiptMints?: Array<string | PublicKey> }
  ): Promise<unknown[]>;
  getTransactions(address: string, limit?: number, offset?: number): Promise<unknown[]>;
  getApys(): Promise<unknown>;
  getPoolApy(poolId: number): Promise<unknown>;
  getPoolsHistory(days?: number | null): Promise<unknown>;
  getStats(): Promise<unknown[]>;
  getPrices(): Promise<unknown>;
  getLatestPrices(): Promise<unknown>;

  buildStakeInstruction(poolId: number, amount: number | bigint | string, opts?: BuildInstructionOptions): Promise<TransactionInstruction>;
  buildUnstakeInstruction(poolId: number, receiptAmount: number | bigint | string, opts?: BuildInstructionOptions): Promise<TransactionInstruction>;
  stake(poolId: number, amount: number | bigint | string): Promise<string>;
  unstake(poolId: number, receiptAmount: number | bigint | string): Promise<string>;
  zap(poolId: number, swapInstructions: Record<string, unknown>, stakeAmount: number | bigint | string): Promise<string>;
}
