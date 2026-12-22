import { Buffer } from 'buffer'
import * as anchor from '@coral-xyz/anchor'
import { PUBLIC_IDLS } from './idls-public.js'
import { SYNATRA_API_URL } from '../api.js'

// Read optional CJS-interop (.default) and Node-only (Wallet) properties off a
// shallow copy so browser ESM bundlers (Rollup/Vite) do not emit missing-export
// warnings against @coral-xyz/anchor's browser entry.
const anchorNs = { ...anchor }
const anchorMod = anchorNs.default || anchorNs
const { Program, web3, AnchorProvider } = anchorMod
const BN = anchorMod.BN || anchorNs.BN
const Wallet = anchorMod.Wallet || anchorNs.Wallet
const {
  AddressLookupTableAccount,
  AddressLookupTableProgram,
  ComputeBudgetProgram,
  Connection,
  PublicKey,
  SystemProgram,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
} = web3

export { BN, PublicKey, SYNATRA_API_URL, SystemProgram }

export const SOLANA_TOKEN_ADDRESS = 'So11111111111111111111111111111111111111111'
const WRAPPED_SOL_MINT = 'So11111111111111111111111111111111111111112'
export const SYNATRA_PROGRAM_ADDRESS = 'synatfE5AvWtbDT9sSvDsF9gmeqR9qeq3FA84bhxWur'
export const TOKEN_PROGRAM_ID = new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA')
const TOKEN_2022_PROGRAM_ID = new PublicKey('TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb')
export const ASSOCIATED_TOKEN_PROGRAM_ID = new PublicKey(
  'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL'
)
export const SPL_MINT_SIZE = 82
export const LEGACY_POOL_ACCOUNT_SIZE = 176
export const POOL_IDL_ACCOUNT_SIZE = 208
export const POOL_LIFECYCLE_OFFSET = 324 // 176 + 32 (withdrawer) + 58 * 2 (rolling windows)
export const EXTENDED_POOL_ACCOUNT_SIZE = 325 // POOL_LIFECYCLE_OFFSET + 1
export const POOL_ACCOUNT_SIZE = 336 // on-chain POOL_SPACE (176 + 32 + 128)
export const POOL_LIFECYCLES = Object.freeze(['active', 'paused', 'unwinding'])
export const RATE_SCALE = 100_000

const TEXT_ENCODER = new TextEncoder()
const SET_COMPUTE_UNIT_LIMIT = 2
const SET_COMPUTE_UNIT_PRICE = 3
const DEFAULT_JUPITER_COMPUTE_UNITS = 200_000
const STAKE_COMPUTE_UNITS = 120_000
const MAX_COMPUTE_UNIT_LIMIT = 1_400_000
const MAX_MULTIPLE_ACCOUNTS = 16
const DEFAULT_CONFIRM_TIMEOUT_MS = 90_000
const COMPUTE_BUDGET_PROGRAM_ID = ComputeBudgetProgram.programId.toBase58()
const JUPITER_V6_PROGRAM_ID = 'JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4'
export const JUPITER_V6_ALLOWED_PROGRAMS = Object.freeze([
  JUPITER_V6_PROGRAM_ID,
  TOKEN_PROGRAM_ID.toBase58(),
  TOKEN_2022_PROGRAM_ID.toBase58(),
  ASSOCIATED_TOKEN_PROGRAM_ID.toBase58(),
  COMPUTE_BUDGET_PROGRAM_ID,
  SystemProgram.programId.toBase58(),
])
const BASE58_PUBKEY_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/
const CANONICAL_BASE64_RE =
  /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/][AQgw]==|[A-Za-z0-9+/]{2}[AEIMQUYcgkosw048]=)?$/
const GLOBAL_ACCOUNT_DISCRIMINATOR = Uint8Array.from([167, 232, 232, 177, 200, 108, 114, 127])

export function isMissingTokenAccountError(err) {
  const msg = String(err?.message ?? '')
  return /could not find account|account not found/i.test(msg)
}

function isMissingAccountError(err) {
  const msg = String(err?.message ?? '')
  return /^Account does not exist\b/i.test(msg)
}

function validatePriorityFee(value) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new RangeError('priorityFeeMicroLamports must be a non-negative safe integer')
  }
  return value
}

function decodeBase64(value) {
  if (typeof value !== 'string') {
    throw new TypeError('Instruction data must be a base64 string')
  }
  if (!CANONICAL_BASE64_RE.test(value)) {
    throw new Error('Instruction data must be canonical base64')
  }
  if (value.length === 0) {
    return new Uint8Array(0)
  }
  if (typeof globalThis.atob === 'function') {
    const binary = globalThis.atob(value)
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i)
    }
    return bytes
  }
  if (typeof globalThis.Buffer === 'function') {
    return new Uint8Array(globalThis.Buffer.from(value, 'base64'))
  }
  throw new Error('No base64 decoder available')
}

export class KeypairWallet {
  constructor(payer) {
    this.payer = payer
  }

  get publicKey() {
    return this.payer.publicKey
  }

  async signTransaction(tx) {
    if (
      tx instanceof VersionedTransaction ||
      (typeof tx?.partialSign !== 'function' && typeof tx?.sign === 'function')
    ) {
      tx.sign([this.payer])
    } else if (typeof tx?.partialSign === 'function') {
      tx.partialSign(this.payer)
    } else {
      throw new TypeError('Unsupported transaction type')
    }
    return tx
  }

  async signAllTransactions(txs) {
    return Promise.all(txs.map((tx) => this.signTransaction(tx)))
  }
}

/**
 * Parse an 82-byte legacy SPL Token Mint account using DataView (no Node Buffer required).
 * @param {import('@solana/web3.js').AccountInfo<Uint8Array>} accountInfo
 * @returns {{ mintAuthority: PublicKey|null, supply: bigint, decimals: number, isInitialized: boolean, freezeAuthority: PublicKey|null }}
 */
export function parseSplMintAccount(accountInfo) {
  if (!accountInfo) {
    throw new Error('SPL Mint account not found')
  }
  if (!accountInfo.owner || !accountInfo.owner.equals(TOKEN_PROGRAM_ID)) {
    throw new Error('Invalid SPL Mint account owner')
  }
  const raw = accountInfo.data
  if (!(raw instanceof Uint8Array)) {
    throw new TypeError('Invalid SPL Mint account data: expected Uint8Array')
  }
  if (raw.byteLength !== SPL_MINT_SIZE) {
    throw new Error(`Invalid SPL Mint account data size: expected ${SPL_MINT_SIZE} bytes, got ${raw.byteLength}`)
  }
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength)
  if (raw[45] === 0) {
    throw new Error('SPL Mint account is not initialized')
  }
  const mintAuthorityOption = view.getUint32(0, true)
  const freezeAuthorityOption = view.getUint32(46, true)
  return {
    mintAuthority: mintAuthorityOption !== 0 ? new PublicKey(raw.subarray(4, 36)) : null,
    supply: view.getBigUint64(36, true),
    decimals: raw[44],
    isInitialized: true,
    freezeAuthority: freezeAuthorityOption !== 0 ? new PublicKey(raw.subarray(50, 82)) : null,
  }
}

/**
 * Fetch and decode an SPL Token Mint account using Connection.getAccountInfo.
 * @param {import('@solana/web3.js').Connection} connection
 * @param {PublicKey|string} mintAddress
 * @param {import('@solana/web3.js').Commitment} [commitment]
 * @returns {Promise<{ address: PublicKey, mintAuthority: PublicKey|null, supply: bigint, decimals: number, isInitialized: boolean, freezeAuthority: PublicKey|null }>}
 */
export async function fetchSplMint(connection, mintAddress, commitment) {
  const mintKey = asPublicKey(mintAddress, 'mintAddress')
  const info =
    commitment === undefined
      ? await connection.getAccountInfo(mintKey)
      : await connection.getAccountInfo(mintKey, commitment)
  if (!info) {
    throw new Error(`TokenAccountNotFoundError: Mint account not found: ${mintKey.toBase58()}`)
  }
  return {
    address: mintKey,
    ...parseSplMintAccount(info),
  }
}

/**
 * Convert a BN, bigint, number, or numeric string to a safe JS number when <= MAX_SAFE_INTEGER,
 * otherwise return an exact base-10 string.
 * @param {bigint|number|string|{toString(radix?: number): string}} value
 * @returns {number|string}
 */
export function toExactU64(value) {
  let exact
  if (typeof value === 'bigint') {
    exact = value
  } else if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) {
      throw new RangeError(`Invalid u64 number (expected safe integer): ${value}`)
    }
    exact = BigInt(value)
  } else if (typeof value === 'string') {
    if (!/^\d+$/.test(value)) {
      throw new RangeError(`Invalid u64 string: ${value}`)
    }
    exact = BigInt(value)
  } else if (value !== null && typeof value === 'object' && typeof value.toString === 'function') {
    const str = value.toString(10)
    if (typeof str !== 'string' || !/^\d+$/.test(str)) {
      throw new RangeError(`Invalid u64 value: ${String(str)}`)
    }
    exact = BigInt(str)
  } else {
    throw new RangeError(`Invalid u64 value: ${String(value)}`)
  }
  if (exact < 0n || exact > U64_MAX) {
    throw new RangeError(`Value out of u64 range [0, 2^64 - 1]: ${exact}`)
  }
  return exact <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(exact) : exact.toString(10)
}

export function toSafeU64(value, label = 'u64') {
  const exact = toExactU64(value)
  if (typeof exact !== 'number') {
    throw new RangeError(`${label} exceeds Number.MAX_SAFE_INTEGER: ${exact}`)
  }
  return exact
}

export const U64_MAX = (1n << 64n) - 1n
export const I64_MIN = -(1n << 63n)
export const I64_MAX = (1n << 63n) - 1n

/**
 * Convert a BN, bigint, number, or integer string to a safe JS number when within
 * [MIN_SAFE_INTEGER, MAX_SAFE_INTEGER], otherwise return an exact base-10 string.
 * @param {bigint|number|string|{toString(radix?: number): string}} value
 * @returns {number|string}
 */
export function toExactI64(value) {
  let exact
  if (typeof value === 'bigint') {
    exact = value
  } else if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) {
      throw new RangeError(`Invalid i64 number (expected safe integer): ${value}`)
    }
    exact = BigInt(value)
  } else if (typeof value === 'string') {
    if (!/^-?\d+$/.test(value)) {
      throw new RangeError(`Invalid i64 string: ${value}`)
    }
    exact = BigInt(value)
  } else if (value !== null && typeof value === 'object' && typeof value.toString === 'function') {
    const str = value.toString(10)
    if (typeof str !== 'string' || !/^-?\d+$/.test(str)) {
      throw new RangeError(`Invalid i64 value: ${String(str)}`)
    }
    exact = BigInt(str)
  } else {
    throw new RangeError(`Invalid i64 value: ${String(value)}`)
  }
  if (exact < I64_MIN || exact > I64_MAX) {
    throw new RangeError(`Value out of i64 range [-2^63, 2^63 - 1]: ${exact}`)
  }
  return exact >= BigInt(Number.MIN_SAFE_INTEGER) && exact <= BigInt(Number.MAX_SAFE_INTEGER)
    ? Number(exact)
    : exact.toString(10)
}

function parseU64Internal(value, label, { allowZero }) {
  let n
  if (typeof value === 'bigint') {
    n = value
  } else if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) {
      throw new Error(`${label} must be a safe integer; pass a bigint or digit string above 2^53 - 1`)
    }
    n = BigInt(value)
  } else if (typeof value === 'string' && /^\d+$/.test(value)) {
    n = BigInt(value)
  } else {
    throw new Error(`${label} must be a ${allowZero ? 'non-negative' : 'positive'} integer`)
  }
  if (allowZero ? n < 0n : n <= 0n) {
    throw new Error(`${label} must be ${allowZero ? 'non-negative' : 'positive'}`)
  }
  if (n > U64_MAX) throw new Error(`${label} must be at most 2^64 - 1`)
  return n
}

/**
 * The one validator for on-chain positive u64 amounts and rates. Accepts a bigint, a safe-integer number,
 * or a base-10 digit string in [1, 2^64 - 1]. Use it instead of ad hoc `typeof` checks.
 * @param {unknown} value
 * @param {string} [label='amount']
 * @returns {bigint}
 */
export function parsePositiveU64(value, label = 'amount') {
  return parseU64Internal(value, label, { allowZero: false })
}

/**
 * Canonical validator for non-negative u64 integers (pool IDs, nonces, counts, supply caps)
 * in [0, 2^64 - 1].
 * @param {unknown} value
 * @param {string} [label='value']
 * @returns {bigint}
 */
export function parseNonNegativeU64(value, label = 'value') {
  return parseU64Internal(value, label, { allowZero: true })
}

/**
 * Preview minted receipt token base units for a deposit using exact on-chain integer math:
 * `floor(amount * RATE_SCALE / stakeRate)`.
 * @param {number|bigint|string} amount
 * @param {number|bigint|string} stakeRate
 * @returns {bigint}
 */
export function previewStake(amount, stakeRate) {
  const amt = parsePositiveU64(amount, 'amount')
  const rate = parsePositiveU64(stakeRate, 'stakeRate')
  return (amt * BigInt(RATE_SCALE)) / rate
}

/**
 * Preview underlying base units owed for an unstake using exact on-chain integer math:
 * `floor(receiptAmount * unstakeRate / RATE_SCALE)`.
 * @param {number|bigint|string} receiptAmount
 * @param {number|bigint|string} unstakeRate
 * @returns {bigint}
 */
export function previewUnstake(receiptAmount, unstakeRate) {
  const amt = parsePositiveU64(receiptAmount, 'receiptAmount')
  const rate = parsePositiveU64(unstakeRate, 'unstakeRate')
  return (amt * rate) / BigInt(RATE_SCALE)
}

function resolveCoreIdl({
  idls,
  target = 'deployed',
  surface = 'public',
  programPublicKey,
}) {
  if (target !== 'deployed' && target !== 'latest') {
    throw new Error(`Invalid IDL target "${target}". Expected "deployed" or "latest".`)
  }
  if (surface !== 'public' && surface !== 'admin') {
    throw new Error(`Invalid IDL surface "${surface}". Expected "public" or "admin".`)
  }
  if (!idls || typeof idls !== 'object' || !Object.hasOwn(idls, target) || !idls[target]) {
    throw new Error(`Missing IDL for target "${target}" and surface "${surface}".`)
  }
  return { ...structuredClone(idls[target]), address: programPublicKey.toBase58() }
}

/**
 * Derive a Synatra program PDA from a UTF-8 seed string.
 * @param {PublicKey|string} programId
 * @param {string} seed
 * @returns {PublicKey}
 */
export function getPda(programId, seed) {
  if (typeof seed !== 'string') {
    throw new TypeError('PDA seed must be a string')
  }
  const key = asPublicKey(programId, 'programId')
  const [pdaPublicKey] = PublicKey.findProgramAddressSync([TEXT_ENCODER.encode(seed)], key)
  return pdaPublicKey
}

/**
 * Derive the Global PDA (`"global"`).
 * @param {PublicKey|string} programId
 * @returns {PublicKey}
 */
export function getGlobalPda(programId) {
  return getPda(programId, 'global')
}

/**
 * Derive a Pool PDA (`"pool-{id}"`).
 * @param {PublicKey|string} programId
 * @param {number|bigint|string} poolId
 * @returns {PublicKey}
 */
export function getPoolPda(programId, poolId) {
  const id = parseNonNegativeU64(poolId, 'poolId')
  return getPda(programId, `pool-${id.toString(10)}`)
}

/**
 * Derive a ClaimRecord PDA (`["claim-{poolId}-", "{nonce}"]`).
 * @param {PublicKey|string} programId
 * @param {number|bigint|string} poolId
 * @param {number|bigint|string} nonce
 * @returns {PublicKey}
 */
export function getClaimRecordPda(programId, poolId, nonce) {
  const key = asPublicKey(programId, 'programId')
  const id = parseNonNegativeU64(poolId, 'poolId')
  const n = parseNonNegativeU64(nonce, 'nonce')
  const [pdaPublicKey] = PublicKey.findProgramAddressSync(
    [TEXT_ENCODER.encode(`claim-${id.toString(10)}-`), TEXT_ENCODER.encode(n.toString(10))],
    key
  )
  return pdaPublicKey
}

/**
 * Derive a per-user ClaimRecord v2 PDA (`["claim-v2", pool, signer, claim_seed_le]`).
 * @param {PublicKey|string} programId
 * @param {number|bigint|string} poolId
 * @param {PublicKey|string} signer
 * @param {number|bigint|string} claimSeed
 * @returns {PublicKey}
 */
export function getClaimRecordV2Pda(programId, poolId, signer, claimSeed) {
  const key = asPublicKey(programId, 'programId')
  const id = parseNonNegativeU64(poolId, 'poolId')
  const signerKey = asPublicKey(signer, 'signer')
  const seed = parseNonNegativeU64(claimSeed, 'claimSeed')
  const poolKey = getPoolPda(key, id)
  const seedBytes = new Uint8Array(8)
  new DataView(seedBytes.buffer).setBigUint64(0, seed, true)
  const [pdaPublicKey] = PublicKey.findProgramAddressSync(
    [TEXT_ENCODER.encode('claim-v2'), poolKey.toBuffer(), signerKey.toBuffer(), seedBytes],
    key
  )
  return pdaPublicKey
}

/**
 * Derive the SPL Associated Token Account address.
 * @param {PublicKey|string} owner
 * @param {PublicKey|string} mint
 * @returns {PublicKey}
 */
export function getAta(owner, mint) {
  const ownerKey = asPublicKey(owner, 'owner')
  const mintKey = asPublicKey(mint, 'mint')
  const [ataPublicKey] = PublicKey.findProgramAddressSync(
    [ownerKey.toBuffer(), TOKEN_PROGRAM_ID.toBuffer(), mintKey.toBuffer()],
    ASSOCIATED_TOKEN_PROGRAM_ID
  )
  return ataPublicKey
}

export function asPublicKey(value, label = 'publicKey') {
  if (value === null || value === undefined || value === '') {
    throw new Error(`Missing ${label}`)
  }
  if (value instanceof PublicKey) {
    return value
  }
  if (typeof value === 'string') {
    if (value.length < 32 || value.length > 44 || !BASE58_PUBKEY_RE.test(value)) {
      throw new Error(`Invalid ${label}: expected Base58 public key string (32-44 chars)`)
    }
    const pk = new PublicKey(value)
    if (pk.toBase58() !== value) {
      throw new Error(`Invalid ${label}: non-canonical Base58 public key`)
    }
    return pk
  }
  if (
    typeof value === 'object' &&
    !Array.isArray(value) &&
    !(value instanceof Uint8Array) &&
    typeof value.toBytes === 'function'
  ) {
    const bytes = value.toBytes()
    if (!(bytes instanceof Uint8Array) || bytes.byteLength !== 32) {
      throw new TypeError(`Invalid ${label}: PublicKey.toBytes() must return 32-byte Uint8Array`)
    }
    const pk = new PublicKey(bytes)
    if (typeof value.toBase58 === 'function' && pk.toBase58() !== value.toBase58()) {
      throw new Error(`Invalid ${label}: PublicKey.toBase58() does not match toBytes()`)
    }
    return pk
  }
  throw new TypeError(`Invalid ${label}: expected PublicKey or Base58 string`)
}

/**
 * Decode the 1-byte PoolLifecycle wire discriminant at offset 324.
 * @param {number} byte
 * @returns {'active'|'paused'|'unwinding'}
 */
export function decodePoolLifecycleByte(byte) {
  switch (byte) {
    case 0:
      return 'active'
    case 1:
      return 'paused'
    case 2:
      return 'unwinding'
    default:
      throw new RangeError(`Unknown PoolLifecycle byte: ${String(byte)} (expected 0, 1, or 2)`)
  }
}

export function decodePoolAccountBytes(coder, _idlTarget, data) {
  if (!ArrayBuffer.isView(data) || Object.prototype.toString.call(data) !== '[object Uint8Array]') {
    throw new TypeError('Expected Uint8Array account data')
  }
  if (data.byteLength === LEGACY_POOL_ACCOUNT_SIZE) {
    const padded = Buffer.alloc(POOL_IDL_ACCOUNT_SIZE)
    padded.set(data, 0)
    return { ...coder.decode('pool', padded), lifecycle: 'active' }
  }
  if (data.byteLength < EXTENDED_POOL_ACCOUNT_SIZE) {
    throw new RangeError(
      `pool account requires ${LEGACY_POOL_ACCOUNT_SIZE} bytes (legacy) or at least ${EXTENDED_POOL_ACCOUNT_SIZE} bytes, got ${data.byteLength}`
    )
  }
  const lifecycle = decodePoolLifecycleByte(data[POOL_LIFECYCLE_OFFSET])
  const decoded = coder.decode(
    'pool',
    Buffer.from(data.buffer, data.byteOffset, POOL_IDL_ACCOUNT_SIZE)
  )
  return { ...decoded, lifecycle }
}

export function normalizePoolAccount(raw) {
  if (!POOL_LIFECYCLES.includes(raw?.lifecycle)) {
    throw new RangeError(
      `Invalid pool lifecycle: ${String(raw?.lifecycle)} (expected active, paused, or unwinding)`
    )
  }
  const normalized = {
    ...raw,
    id: toExactU64(raw.id),
    stakeRate: toExactU64(raw.stakeRate),
    unstakeRate: toExactU64(raw.unstakeRate),
    receiptMaxSupply: toExactU64(raw.receiptMaxSupply),
    nonce: toExactU64(raw.nonce),
    lifecycle: raw.lifecycle,
  }
  if (normalized.withdrawer === undefined) {
    normalized.withdrawer = PublicKey.default
  }
  return normalized
}

export function normalizeClaimRecordAccount(record) {
  return {
    poolId: toExactU64(record.poolId),
    claimer: record.claimer,
    nonce: toExactU64(record.nonce),
    receiptAmount: toExactU64(record.receiptAmount),
    unstakeRate: toExactU64(record.unstakeRate),
    fulfilled: record.fulfilled,
  }
}

export class SynatraCore {
  /**
   * @param {string} rpcUrl
   * @param {import('@solana/web3.js').Keypair|null} [userKeypair=null]
   * @param {string} [synatraApiUrl=SYNATRA_API_URL]
   * @param {number} [priorityFeeMicroLamports=0]
   * @param {boolean} [enableLogging=false]
   * @param {Object|string} [options={}]
   */
  constructor(
    rpcUrl,
    userKeypair = null,
    synatraApiUrl = SYNATRA_API_URL,
    priorityFeeMicroLamports = 0,
    enableLogging = false,
    options = {}
  ) {
    const opts = typeof options === 'string' ? { programAddress: options } : options || {}
    const {
      programAddress = SYNATRA_PROGRAM_ADDRESS,
      idlTarget = 'deployed',
      surface = 'public',
      idlMap = surface === 'public' ? PUBLIC_IDLS : null,
      commitment = 'confirmed',
    } = opts

    /** @type {'deployed'|'latest'} */
    this.idlTarget = idlTarget
    /** @type {'public'|'admin'} */
    this.surface = surface
    /** @type {import('@solana/web3.js').PublicKey} */
    this.programPublicKey = asPublicKey(programAddress, 'programAddress')
    /** @type {Object} */
    this.idl = resolveCoreIdl({
      idls: idlMap,
      target: idlTarget,
      surface,
      programPublicKey: this.programPublicKey,
    })
    /** @type {import('@solana/web3.js').Connection} */
    this.connection = new Connection(rpcUrl, commitment)
    /** @type {import('@coral-xyz/anchor').AnchorProvider} */
    const WalletCtor = Wallet || KeypairWallet
    this.provider = new AnchorProvider(
      this.connection,
      userKeypair ? new WalletCtor(userKeypair) : {},
      { commitment }
    )
    /** @type {import('@coral-xyz/anchor').Program} */
    this.program = new Program(this.idl, this.provider)
    /** @type {number} */
    this.priorityFeeMicroLamports = validatePriorityFee(priorityFeeMicroLamports)
    /** @type {import('@solana/web3.js').PublicKey} */
    this.globalPublicKey = this._getPda('global')
    /** @type {import('@solana/web3.js').PublicKey|undefined} */
    this.userPublicKey = userKeypair ? userKeypair.publicKey : undefined
    /** @type {string} */
    this.synatraApiUrl = synatraApiUrl
    /** @type {boolean} */
    this.enableLogging = enableLogging
    /** @type {number} */
    const apiTimeoutMs = opts.apiTimeoutMs ?? 10_000
    if (typeof apiTimeoutMs !== 'number' || !Number.isInteger(apiTimeoutMs) || apiTimeoutMs < 0) {
      throw new RangeError('apiTimeoutMs must be a non-negative finite integer')
    }
    this.apiTimeoutMs = apiTimeoutMs
    /** @type {number} */
    this.confirmTimeoutMs = opts.confirmTimeoutMs ?? DEFAULT_CONFIRM_TIMEOUT_MS
    /** @type {string} */
    this.commitment = commitment
    /** @type {Map<string, Promise<any>>} */
    this._inflight = new Map()
  }

  /**
   * @param {import('@coral-xyz/anchor').Wallet|null} wallet
   * @returns {void}
   */
  setWallet(wallet) {
    if (wallet === null || wallet === undefined) {
      this.removeWallet()
      return
    }
    this.provider.wallet = wallet
    this.provider.publicKey = wallet.publicKey
    this.userPublicKey = wallet.publicKey
  }

  /**
   * @returns {void}
   */
  removeWallet() {
    this.provider.wallet = {}
    this.provider.publicKey = undefined
    this.userPublicKey = undefined
  }

  /**
   * @param {import('@coral-xyz/anchor').Provider} provider
   * @returns {void}
   */
  setProvider(provider) {
    if (!provider || typeof provider !== 'object') {
      throw new TypeError('provider must be an object')
    }
    this.provider = provider
    this.program = new Program(this.idl, this.provider)
    if (provider.connection) this.connection = provider.connection
    this.userPublicKey = provider.wallet?.publicKey ?? provider.publicKey ?? undefined
  }

  /**
   * @param {number} priorityFeeMicroLamports
   * @returns {void}
   */
  setPriorityFee(priorityFeeMicroLamports) {
    this.priorityFeeMicroLamports = validatePriorityFee(priorityFeeMicroLamports)
  }

  _snapshotSigningContext() {
    const signer = this._validateWallet()
    const wallet = this.provider?.wallet
    if (!wallet || typeof wallet.signTransaction !== 'function') {
      throw new Error('Wallet does not support signTransaction')
    }
    return { signer, wallet }
  }

  /**
   * @returns {import('@solana/web3.js').TransactionInstruction}
   */
  _addPriorityFee() {
    return ComputeBudgetProgram.setComputeUnitPrice({
      microLamports: this.priorityFeeMicroLamports,
    })
  }

  /**
   * @param {string} seed
   * @returns {import('@solana/web3.js').PublicKey}
   */
  _getPda(seed) {
    return getPda(this.programPublicKey, seed)
  }

  _validateWallet(overrideKey) {
    if (overrideKey !== undefined && overrideKey !== null && overrideKey !== '') {
      return asPublicKey(overrideKey, 'userPublicKey')
    }
    if (this.userPublicKey === undefined || this.userPublicKey === null || this.userPublicKey === '') {
      throw new Error('No wallet set')
    }
    return asPublicKey(this.userPublicKey, 'userPublicKey')
  }

  _validatePoolId(poolId) {
    try {
      parseNonNegativeU64(poolId, 'poolId')
    } catch (err) {
      throw new Error(`Invalid pool ID: ${err.message}`, { cause: err })
    }
  }

  _validateAmount(amount) {
    parsePositiveU64(amount, 'Amount')
  }

  _toBn(value) {
    return new BN(typeof value === 'bigint' ? value.toString(10) : value)
  }

  async _validateTokenBalance(tokenMint, requiredAmount, ownerKey = this.userPublicKey) {
    const owner = asPublicKey(ownerKey, 'userPublicKey')
    const required = parsePositiveU64(requiredAmount, 'Amount')
    if (tokenMint.toString() === SOLANA_TOKEN_ADDRESS) {
      const balance = BigInt(await this.connection.getBalance(owner))
      if (balance < required) throw new Error('Insufficient SOL balance')
    } else {
      const userTokenAta = this._getAta(owner, tokenMint)
      try {
        const balance = await this.connection.getTokenAccountBalance(userTokenAta)
        if (BigInt(balance.value.amount) < required) {
          throw new Error('Insufficient token balance')
        }
      } catch (err) {
        if (err instanceof Error && err.message === 'Insufficient token balance') throw err
        if (isMissingTokenAccountError(err)) {
          throw new Error('Token account not found or insufficient balance')
        }
        throw err
      }
    }
  }

  /**
   * @param {import('@solana/web3.js').PublicKey} userPublicKey
   * @param {import('@solana/web3.js').PublicKey} tokenPublicKey
   * @returns {import('@solana/web3.js').PublicKey}
   */
  _getAta(userPublicKey, tokenPublicKey) {
    return getAta(userPublicKey, tokenPublicKey)
  }

  /**
   * @param {number} poolId
   * @returns {import('@solana/web3.js').PublicKey}
   */
  _getPoolPublicKey(poolId) {
    return getPoolPda(this.programPublicKey, poolId)
  }

  /**
   * @param {number} poolId
   * @param {number} nonce
   * @returns {import('@solana/web3.js').PublicKey}
   */
  _requireMethod(methodName) {
    const fn = this.program.methods?.[methodName]
    if (!fn) {
      throw new Error(
        `Instruction "${methodName}" is not available on IDL target "${this.idlTarget}". Pass { idlTarget: "latest" } to target undeployed main instructions.`
      )
    }
    return fn
  }

  _validateClaimRecord(record, poolId, nonce, { checkNonce = true } = {}) {
    if (!record) throw new Error('Claim record not found')
    if (record.fulfilled === true) {
      throw new Error('Claim record is already fulfilled')
    }
    if (record.poolId !== undefined && record.poolId !== null) {
      const expectedPool = parseNonNegativeU64(poolId, 'poolId')
      const recordPool = parseNonNegativeU64(record.poolId, 'claimRecord.poolId')
      if (recordPool !== expectedPool) {
        throw new Error(
          `Claim record pool mismatch: claimRecord.poolId (${recordPool}) does not match poolId (${expectedPool})`
        )
      }
    }
    if (checkNonce && record.nonce !== undefined && record.nonce !== null) {
      const expectedNonce = parseNonNegativeU64(nonce, 'nonce')
      const recordNonce = parseNonNegativeU64(record.nonce, 'claimRecord.nonce')
      if (recordNonce !== expectedNonce) {
        throw new Error(
          `Claim record nonce mismatch: claimRecord.nonce (${recordNonce}) does not match nonce (${expectedNonce})`
        )
      }
    }
  }

  _getClaimRecordPublicKey(poolId, nonce) {
    return getClaimRecordPda(this.programPublicKey, poolId, nonce)
  }

  _getClaimRecordV2PublicKey(poolId, signer, claimSeed) {
    return getClaimRecordV2Pda(this.programPublicKey, poolId, signer, claimSeed)
  }

  async _fetchClaimRecordByKey(claimRecordPublicKey) {
    try {
      const record = await this.program.account.claimRecord.fetch(claimRecordPublicKey)
      if (!record) return null
      return normalizeClaimRecordAccount(record)
    } catch (err) {
      if (isMissingAccountError(err)) {
        if (this.enableLogging) {
          console.error('claim record not found:', err)
        }
        return null
      }
      throw err
    }
  }

  /**
   * @param {number} poolId
   * @returns {Promise<Object|null>}
   */
  async getPool(poolId) {
    this._validatePoolId(poolId)
    const poolPublicKey = this._getPoolPublicKey(poolId)
    const info = await this.connection.getAccountInfo(poolPublicKey)
    if (!info) return null
    if (!info.owner || !info.owner.equals(this.programPublicKey)) {
      throw new Error('Invalid Pool account owner')
    }
    const raw = decodePoolAccountBytes(this.program.coder.accounts, this.idlTarget, info.data)
    return normalizePoolAccount(raw, this.idlTarget)
  }

  /**
   * @param {number|bigint|string} poolId
   * @param {number|bigint|string} nonce
   * @returns {Promise<Object|null>}
   */
  async getClaimRecord(poolId, nonce) {
    this._validatePoolId(poolId)
    const parsedNonce = parseNonNegativeU64(nonce, 'nonce')
    const claimRecordPublicKey = this._getClaimRecordPublicKey(poolId, parsedNonce)
    return this._fetchClaimRecordByKey(claimRecordPublicKey)
  }

  /**
   * Fetch a per-user ClaimRecord v2 account keyed by `(pool, signer, claimSeed)`.
   * @param {number|bigint|string} poolId
   * @param {PublicKey|string} signer
   * @param {number|bigint|string} claimSeed
   * @returns {Promise<Object|null>}
   */
  async getClaimRecordV2(poolId, signer, claimSeed) {
    this._validatePoolId(poolId)
    const signerKey = asPublicKey(signer, 'signer')
    const parsedSeed = parseNonNegativeU64(claimSeed, 'claimSeed')
    const claimRecordPublicKey = this._getClaimRecordV2PublicKey(poolId, signerKey, parsedSeed)
    return this._fetchClaimRecordByKey(claimRecordPublicKey)
  }

  /**
   * The slot a confirmed transaction landed in, or null if the node has no status.
   * @param {string} signature
   * @param {Object} [opts]
   * @returns {Promise<number|null>}
   */
  async getSignatureSlot(signature, opts) {
    const { value } =
      opts !== undefined
        ? await this.connection.getSignatureStatus(signature, opts)
        : await this.connection.getSignatureStatus(signature)
    return value?.slot ?? null
  }

  /**
   * Fetch current receipt token supply by pool ID (number) or mint PublicKey/address.
   * @param {number|PublicKey|string} poolIdOrMint
   * @returns {Promise<number|string>}
   */
  async getCurrentSupply(poolIdOrMint) {
    let mintKey
    if (
      poolIdOrMint instanceof PublicKey ||
      typeof poolIdOrMint === 'string' ||
      (typeof poolIdOrMint === 'object' &&
        poolIdOrMint !== null &&
        typeof poolIdOrMint.toBytes === 'function')
    ) {
      mintKey = asPublicKey(poolIdOrMint, 'receiptTokenMint')
    } else {
      const pool = await this.getPool(poolIdOrMint)
      if (!pool) throw new Error('Pool not found')
      mintKey = pool.receiptToken
    }
    const tokenMint = await fetchSplMint(this.connection, mintKey)
    return toExactU64(tokenMint.supply)
  }

  async _fetchPoolCountFromChain() {
    const info = await this.connection.getAccountInfo(this.globalPublicKey)
    if (!info) return 0
    if (!info.owner || !info.owner.equals(this.programPublicKey)) {
      throw new Error('Invalid Global account owner')
    }
    const minGlobalBytes = 48
    if (info.data.byteLength < minGlobalBytes) {
      throw new Error(
        `Truncated Global account data: expected at least ${minGlobalBytes} bytes, got ${info.data.byteLength}`
      )
    }
    for (let i = 0; i < GLOBAL_ACCOUNT_DISCRIMINATOR.length; i++) {
      if (info.data[i] !== GLOBAL_ACCOUNT_DISCRIMINATOR[i]) {
        throw new Error('Invalid Global account discriminator')
      }
    }
    // Global layout: 8-byte discriminator + 32-byte admin pubkey + 8-byte u64 count (48 bytes).
    const view = new DataView(info.data.buffer, info.data.byteOffset, info.data.byteLength)
    return toSafeU64(view.getBigUint64(40, true), 'global.count')
  }

  _normalizePoolMints(pool, { requireStakeToken = true, requireReceiptToken = true } = {}) {
    if (!pool || typeof pool !== 'object') {
      throw new Error('Pool must be an object')
    }
    let stakeToken = null
    if (pool.stakeTokenMint !== undefined && pool.stakeTokenMint !== null) {
      const rawMint = asPublicKey(pool.stakeTokenMint, 'stakeTokenMint')
      if (rawMint.toBase58() === WRAPPED_SOL_MINT) {
        if (typeof pool.stakeToken === 'string' && pool.stakeToken.trim().toUpperCase() === 'SOL') {
          stakeToken = new PublicKey(SOLANA_TOKEN_ADDRESS)
        } else {
          throw new Error(
            'Ambiguous Wrapped SOL mint (So11111111111111111111111111111111111111112) without native SOL marker; pass SOLANA_TOKEN_ADDRESS for native SOL pools'
          )
        }
      } else {
        stakeToken = rawMint
      }
    } else if (pool.stakeToken !== undefined && pool.stakeToken !== null) {
      if (typeof pool.stakeToken === 'string' && pool.stakeToken.trim().toUpperCase() === 'SOL') {
        stakeToken = new PublicKey(SOLANA_TOKEN_ADDRESS)
      } else {
        const rawKey = asPublicKey(pool.stakeToken, 'stakeToken')
        if (rawKey.toBase58() === WRAPPED_SOL_MINT) {
          throw new Error(
            'Ambiguous Wrapped SOL mint (So11111111111111111111111111111111111111112); pass SOLANA_TOKEN_ADDRESS for native SOL pools'
          )
        }
        stakeToken = rawKey
      }
    } else if (requireStakeToken) {
      throw new Error('Missing stakeToken')
    }

    const rawReceipt = pool.receiptTokenMint ?? pool.receiptToken
    let receiptToken = null
    if (rawReceipt !== undefined && rawReceipt !== null) {
      receiptToken = asPublicKey(rawReceipt, 'receiptToken')
    } else if (requireReceiptToken) {
      throw new Error('Missing receiptToken')
    }

    if (requireStakeToken && stakeToken && stakeToken.equals(PublicKey.default)) {
      throw new Error('stakeToken cannot be the default public key')
    }
    if (requireReceiptToken && receiptToken && receiptToken.equals(PublicKey.default)) {
      throw new Error('receiptToken cannot be the default public key')
    }
    if (
      requireStakeToken &&
      requireReceiptToken &&
      stakeToken &&
      receiptToken &&
      stakeToken.equals(receiptToken)
    ) {
      throw new Error('stakeToken cannot equal receiptToken')
    }

    return {
      stakeToken,
      receiptToken,
      isNativeSol: Boolean(stakeToken && stakeToken.toBase58() === SOLANA_TOKEN_ADDRESS),
    }
  }

  _assertPoolIdMatches(pool, poolId) {
    if (pool && pool.id !== undefined && pool.id !== null) {
      const expected = parseNonNegativeU64(poolId, 'poolId')
      const actual = parseNonNegativeU64(pool.id, 'pool.id')
      if (actual !== expected) {
        throw new Error(`Pool ID mismatch: pool.id (${actual}) does not match poolId (${expected})`)
      }
    }
  }

  /**
   * Build an unsigned stake instruction without requiring a private key or connected wallet.
   * @param {number} poolId
   * @param {number} amount
   * @param {Object} [opts]
   * @param {PublicKey|string} [opts.userPublicKey]
   * @param {PublicKey|string} [opts.payerPublicKey]
   * @param {Object} [opts.pool]
   * @returns {Promise<TransactionInstruction>}
   */
  async buildStakeInstruction(poolId, amount, opts = {}) {
    this._validatePoolId(poolId)
    this._validateAmount(amount)
    const signer = this._validateWallet(opts.userPublicKey)
    const payer = opts.payerPublicKey ? asPublicKey(opts.payerPublicKey, 'payerPublicKey') : signer
    const pool = opts.pool || (await this.getPool(poolId))
    if (!pool) throw new Error('Pool not found')
    this._assertPoolIdMatches(pool, poolId)
    if (pool.stakeRate !== undefined && pool.stakeRate !== null) {
      if (previewStake(amount, pool.stakeRate) === 0n) {
        throw new Error('Stake amount is too small: expected receipt amount rounds down to 0')
      }
    }

    const poolPublicKey = this._getPoolPublicKey(poolId)
    const { stakeToken, receiptToken, isNativeSol } = this._normalizePoolMints(pool, {
      requireStakeToken: true,
      requireReceiptToken: true,
    })
    const userReceiptAta = this._getAta(signer, receiptToken)

    if (isNativeSol) {
      return this.program.methods
        .stakeSol(this._toBn(amount))
        .accounts({
          signer,
          payer,
          pool: poolPublicKey,
          receiptToken,
          userReceiptAta,
          associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
          tokenProgram: TOKEN_PROGRAM_ID,
          systemProgram: SystemProgram.programId,
        })
        .instruction()
    }

    return this.program.methods
      .stakeToken(this._toBn(amount))
      .accounts({
        signer,
        payer,
        pool: poolPublicKey,
        stakeToken,
        receiptToken,
        userStakeAta: this._getAta(signer, stakeToken),
        userReceiptAta,
        poolStakeAta: this._getAta(poolPublicKey, stakeToken),
        associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
        tokenProgram: TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      })
      .instruction()
  }

  /**
   * Build an unsigned unstake instruction without requiring a private key or connected wallet.
   * @param {number} poolId
   * @param {number} receiptAmount
   * @param {Object} [opts]
   * @param {PublicKey|string} [opts.userPublicKey]
   * @param {PublicKey|string} [opts.payerPublicKey]
   * @param {Object} [opts.pool]
   * @returns {Promise<TransactionInstruction>}
   */
  async buildUnstakeInstruction(poolId, receiptAmount, opts = {}) {
    this._validatePoolId(poolId)
    this._validateAmount(receiptAmount)
    const signer = this._validateWallet(opts.userPublicKey)
    const payer = opts.payerPublicKey ? asPublicKey(opts.payerPublicKey, 'payerPublicKey') : signer
    const pool = opts.pool || (await this.getPool(poolId))
    if (!pool) throw new Error('Pool not found')
    this._assertPoolIdMatches(pool, poolId)
    if (pool.unstakeRate !== undefined && pool.unstakeRate !== null) {
      if (previewUnstake(receiptAmount, pool.unstakeRate) === 0n) {
        throw new Error('Unstake amount is too small: expected payout amount rounds down to 0')
      }
    }

    const poolPublicKey = this._getPoolPublicKey(poolId)
    const { receiptToken } = this._normalizePoolMints(pool, {
      requireStakeToken: false,
      requireReceiptToken: true,
    })
    const nonce = parseNonNegativeU64(pool.nonce, 'pool.nonce')
    const claimRecordPublicKey = this._getClaimRecordPublicKey(poolId, nonce)
    const userReceiptAta = this._getAta(signer, receiptToken)

    return this.program.methods
      .unstake(this._toBn(receiptAmount))
      .accounts({
        signer,
        payer,
        pool: poolPublicKey,
        receiptToken,
        userReceiptAta,
        claimRecord: claimRecordPublicKey,
        associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
        tokenProgram: TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      })
      .instruction()
  }

  /**
   * Build an unsigned `unstake_v2` instruction using a per-user ClaimRecord v2 PDA (`claim-v2`).
   * Requires `{ idlTarget: 'latest' }`.
   */
  async buildUnstakeV2Instruction(poolId, receiptAmount, claimSeed, opts = {}) {
    this._validatePoolId(poolId)
    const parsedAmount = parsePositiveU64(receiptAmount, 'receiptAmount')
    const parsedSeed = parseNonNegativeU64(claimSeed, 'claimSeed')
    const signer = this._validateWallet(opts.userPublicKey)
    const payer = opts.payerPublicKey ? asPublicKey(opts.payerPublicKey, 'payerPublicKey') : signer
    const pool = opts.pool || (await this.getPool(poolId))
    if (!pool) throw new Error('Pool not found')
    this._assertPoolIdMatches(pool, poolId)
    if (pool.unstakeRate !== undefined && pool.unstakeRate !== null) {
      if (previewUnstake(parsedAmount, pool.unstakeRate) === 0n) {
        throw new Error('Unstake amount is too small: expected payout amount rounds down to 0')
      }
    }

    const poolPublicKey = this._getPoolPublicKey(poolId)
    const { receiptToken } = this._normalizePoolMints(pool, {
      requireStakeToken: false,
      requireReceiptToken: true,
    })
    const userReceiptAta = this._getAta(signer, receiptToken)
    const claimRecordPublicKey = this._getClaimRecordV2PublicKey(poolId, signer, parsedSeed)

    return this._requireMethod('unstakeV2')(this._toBn(parsedAmount), this._toBn(parsedSeed))
      .accounts({
        signer,
        payer,
        pool: poolPublicKey,
        receiptToken,
        userReceiptAta,
        claimRecord: claimRecordPublicKey,
        tokenProgram: TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      })
      .instruction()
  }

  async unstakeV2(poolId, receiptAmount, claimSeed) {
    const { signer, wallet } = this._snapshotSigningContext()
    this._validatePoolId(poolId)
    const parsedAmount = parsePositiveU64(receiptAmount, 'receiptAmount')
    const parsedSeed = parseNonNegativeU64(claimSeed, 'claimSeed')
    const pool = await this.getPool(poolId)
    if (!pool) throw new Error('Pool not found')
    this._assertPoolIdMatches(pool, poolId)
    const { receiptToken } = this._normalizePoolMints(pool, {
      requireStakeToken: false,
      requireReceiptToken: true,
    })
    await this._validateTokenBalance(receiptToken, parsedAmount, signer)
    const ix = await this.buildUnstakeV2Instruction(poolId, parsedAmount, parsedSeed, {
      userPublicKey: signer,
      payerPublicKey: signer,
      pool,
    })
    const instructions = this.priorityFeeMicroLamports > 0 ? [this._addPriorityFee(), ix] : [ix]
    return this._sendAndConfirmInstructions(instructions, { payerKey: signer, wallet })
  }

  /**
   * Build an unsigned `instant_unstake_sol` instruction (`Unwinding`-only).
   * Requires `{ idlTarget: 'latest' }`.
   */
  async buildInstantUnstakeSolInstruction(poolId, receiptAmount, minPayoutOut, opts = {}) {
    this._validatePoolId(poolId)
    const parsedAmount = parsePositiveU64(receiptAmount, 'receiptAmount')
    const parsedMinPayout = parseNonNegativeU64(minPayoutOut, 'minPayoutOut')
    const signer = this._validateWallet(opts.userPublicKey)
    if (opts.payerPublicKey !== undefined && opts.payerPublicKey !== null) {
      const payer = asPublicKey(opts.payerPublicKey, 'payerPublicKey')
      if (!payer.equals(signer)) {
        throw new Error('instant_unstake_sol does not accept a separate payer account')
      }
    }
    const pool = opts.pool || (await this.getPool(poolId))
    if (!pool) throw new Error('Pool not found')
    this._assertPoolIdMatches(pool, poolId)
    if (pool.unstakeRate !== undefined && pool.unstakeRate !== null) {
      if (previewUnstake(parsedAmount, pool.unstakeRate) === 0n) {
        throw new Error('Unstake amount is too small: expected payout amount rounds down to 0')
      }
    }
    const { receiptToken, isNativeSol } = this._normalizePoolMints(pool, {
      requireStakeToken: true,
      requireReceiptToken: true,
    })
    if (!isNativeSol) {
      throw new Error('Pool type mismatch: instantUnstakeSol requires a native SOL pool')
    }
    return this._requireMethod('instantUnstakeSol')(
      this._toBn(parsedAmount),
      this._toBn(parsedMinPayout)
    )
      .accounts({
        signer,
        pool: this._getPoolPublicKey(poolId),
        receiptToken,
        userReceiptAta: this._getAta(signer, receiptToken),
        tokenProgram: TOKEN_PROGRAM_ID,
      })
      .instruction()
  }

  async instantUnstakeSol(poolId, receiptAmount, minPayoutOut) {
    const { signer, wallet } = this._snapshotSigningContext()
    this._validatePoolId(poolId)
    const parsedAmount = parsePositiveU64(receiptAmount, 'receiptAmount')
    const parsedMinPayout = parseNonNegativeU64(minPayoutOut, 'minPayoutOut')
    const pool = await this.getPool(poolId)
    if (!pool) throw new Error('Pool not found')
    this._assertPoolIdMatches(pool, poolId)
    const { receiptToken, isNativeSol } = this._normalizePoolMints(pool, {
      requireStakeToken: true,
      requireReceiptToken: true,
    })
    if (!isNativeSol) {
      throw new Error('Pool type mismatch: instantUnstakeSol requires a native SOL pool')
    }
    await this._validateTokenBalance(receiptToken, parsedAmount, signer)
    const ix = await this.buildInstantUnstakeSolInstruction(poolId, parsedAmount, parsedMinPayout, {
      userPublicKey: signer,
      pool,
    })
    const instructions = this.priorityFeeMicroLamports > 0 ? [this._addPriorityFee(), ix] : [ix]
    return this._sendAndConfirmInstructions(instructions, { payerKey: signer, wallet })
  }

  /**
   * Build an unsigned `instant_unstake_token` instruction (`Unwinding`-only).
   * Requires `{ idlTarget: 'latest' }`.
   */
  async buildInstantUnstakeTokenInstruction(poolId, receiptAmount, minPayoutOut, opts = {}) {
    this._validatePoolId(poolId)
    const parsedAmount = parsePositiveU64(receiptAmount, 'receiptAmount')
    const parsedMinPayout = parseNonNegativeU64(minPayoutOut, 'minPayoutOut')
    const signer = this._validateWallet(opts.userPublicKey)
    const payer = opts.payerPublicKey ? asPublicKey(opts.payerPublicKey, 'payerPublicKey') : signer
    const pool = opts.pool || (await this.getPool(poolId))
    if (!pool) throw new Error('Pool not found')
    this._assertPoolIdMatches(pool, poolId)
    if (pool.unstakeRate !== undefined && pool.unstakeRate !== null) {
      if (previewUnstake(parsedAmount, pool.unstakeRate) === 0n) {
        throw new Error('Unstake amount is too small: expected payout amount rounds down to 0')
      }
    }
    const { stakeToken, receiptToken, isNativeSol } = this._normalizePoolMints(pool, {
      requireStakeToken: true,
      requireReceiptToken: true,
    })
    if (isNativeSol) {
      throw new Error('Pool type mismatch: instantUnstakeToken requires an SPL token pool')
    }
    const poolPublicKey = this._getPoolPublicKey(poolId)
    return this._requireMethod('instantUnstakeToken')(
      this._toBn(parsedAmount),
      this._toBn(parsedMinPayout)
    )
      .accounts({
        signer,
        payer,
        pool: poolPublicKey,
        stakeToken,
        receiptToken,
        userReceiptAta: this._getAta(signer, receiptToken),
        poolStakeAta: this._getAta(poolPublicKey, stakeToken),
        userStakeAta: this._getAta(signer, stakeToken),
        associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
        tokenProgram: TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      })
      .instruction()
  }

  async instantUnstakeToken(poolId, receiptAmount, minPayoutOut) {
    const { signer, wallet } = this._snapshotSigningContext()
    this._validatePoolId(poolId)
    const parsedAmount = parsePositiveU64(receiptAmount, 'receiptAmount')
    const parsedMinPayout = parseNonNegativeU64(minPayoutOut, 'minPayoutOut')
    const pool = await this.getPool(poolId)
    if (!pool) throw new Error('Pool not found')
    this._assertPoolIdMatches(pool, poolId)
    const { receiptToken, isNativeSol } = this._normalizePoolMints(pool, {
      requireStakeToken: true,
      requireReceiptToken: true,
    })
    if (isNativeSol) {
      throw new Error('Pool type mismatch: instantUnstakeToken requires an SPL token pool')
    }
    await this._validateTokenBalance(receiptToken, parsedAmount, signer)
    const ix = await this.buildInstantUnstakeTokenInstruction(
      poolId,
      parsedAmount,
      parsedMinPayout,
      { userPublicKey: signer, payerPublicKey: signer, pool }
    )
    const instructions = this.priorityFeeMicroLamports > 0 ? [this._addPriorityFee(), ix] : [ix]
    return this._sendAndConfirmInstructions(instructions, { payerKey: signer, wallet })
  }

  async buildInstantUnstakeInstruction(poolId, receiptAmount, minPayoutOut, opts = {}) {
    this._validatePoolId(poolId)
    const pool = opts.pool || (await this.getPool(poolId))
    if (!pool) throw new Error('Pool not found')
    this._assertPoolIdMatches(pool, poolId)
    const { isNativeSol } = this._normalizePoolMints(pool, {
      requireStakeToken: true,
      requireReceiptToken: true,
    })
    if (isNativeSol) {
      return this.buildInstantUnstakeSolInstruction(poolId, receiptAmount, minPayoutOut, {
        ...opts,
        pool,
      })
    }
    return this.buildInstantUnstakeTokenInstruction(poolId, receiptAmount, minPayoutOut, {
      ...opts,
      pool,
    })
  }

  async instantUnstake(poolId, receiptAmount, minPayoutOut) {
    const { signer, wallet } = this._snapshotSigningContext()
    this._validatePoolId(poolId)
    const parsedAmount = parsePositiveU64(receiptAmount, 'receiptAmount')
    const parsedMinPayout = parseNonNegativeU64(minPayoutOut, 'minPayoutOut')
    const pool = await this.getPool(poolId)
    if (!pool) throw new Error('Pool not found')
    this._assertPoolIdMatches(pool, poolId)
    const { receiptToken } = this._normalizePoolMints(pool, {
      requireStakeToken: true,
      requireReceiptToken: true,
    })
    await this._validateTokenBalance(receiptToken, parsedAmount, signer)
    const ix = await this.buildInstantUnstakeInstruction(poolId, parsedAmount, parsedMinPayout, {
      userPublicKey: signer,
      pool,
    })
    const instructions = this.priorityFeeMicroLamports > 0 ? [this._addPriorityFee(), ix] : [ix]
    return this._sendAndConfirmInstructions(instructions, { payerKey: signer, wallet })
  }

  _parseClaimTarget(poolId, nonce, opts = {}) {
    const hasAddress = opts.claimRecordAddress !== undefined && opts.claimRecordAddress !== null
    const hasSeed = opts.claimSeed !== undefined && opts.claimSeed !== null
    const hasNonce = nonce !== undefined && nonce !== null

    if (hasAddress && hasSeed) {
      throw new Error('Specify either claimRecordAddress or claimSeed, not both')
    }
    if ((hasAddress || hasSeed) && hasNonce) {
      throw new Error('Pass nonce=null/undefined when targeting a claim by claimRecordAddress or claimSeed')
    }

    if (hasAddress) {
      const claimRecordPublicKey = asPublicKey(opts.claimRecordAddress, 'claimRecordAddress')
      if (claimRecordPublicKey.equals(PublicKey.default)) {
        throw new Error('claimRecordAddress cannot be the default public key')
      }
      return {
        kind: 'address',
        claimRecordPublicKey,
        expectedNonce: nonce,
        checkNonce: false,
      }
    }
    if (hasSeed) {
      const parsedSeed = parseNonNegativeU64(opts.claimSeed, 'claimSeed')
      const recordClaimer =
        opts.claimRecord?.claimer !== undefined && opts.claimRecord?.claimer !== null
          ? asPublicKey(opts.claimRecord.claimer, 'claimer')
          : null
      const optClaimer =
        opts.claimer !== undefined && opts.claimer !== null
          ? asPublicKey(opts.claimer, 'claimer')
          : null
      if (recordClaimer && optClaimer && !recordClaimer.equals(optClaimer)) {
        throw new Error('Claimer mismatch: opts.claimer does not match claimRecord.claimer')
      }
      const claimerKey = recordClaimer ?? optClaimer ?? asPublicKey(undefined, 'claimer')
      if (claimerKey.equals(PublicKey.default)) {
        throw new Error('claimer cannot be the default public key')
      }
      return {
        kind: 'v2',
        claimRecordPublicKey: this._getClaimRecordV2PublicKey(poolId, claimerKey, parsedSeed),
        claimerKey,
        parsedSeed,
        expectedNonce: parsedSeed,
        checkNonce: true,
      }
    }
    if (hasNonce) {
      const parsedNonce = parseNonNegativeU64(nonce, 'nonce')
      return {
        kind: 'legacy',
        claimRecordPublicKey: this._getClaimRecordPublicKey(poolId, parsedNonce),
        parsedNonce,
        expectedNonce: parsedNonce,
        checkNonce: true,
      }
    }
    throw new Error('Provide nonce, claimSeed (with claimer), or claimRecordAddress')
  }

  _fetchClaimRecordForTarget(poolId, target) {
    switch (target.kind) {
      case 'legacy':
        return this.getClaimRecord(poolId, target.parsedNonce)
      case 'v2':
        return this.getClaimRecordV2(poolId, target.claimerKey, target.parsedSeed)
      case 'address':
        return this._fetchClaimRecordByKey(target.claimRecordPublicKey)
      default:
        throw new Error(`Unsupported claim target kind: ${String(target.kind)}`)
    }
  }

  _finalizeClaimTarget(poolId, target, record) {
    this._validateClaimRecord(record, poolId, target.expectedNonce, {
      checkNonce: target.checkNonce,
    })
    const claimer = asPublicKey(record.claimer, 'claimer')
    if (claimer.equals(PublicKey.default)) {
      throw new Error('claimer cannot be the default public key')
    }
    if (target.kind === 'v2' && !claimer.equals(target.claimerKey)) {
      throw new Error(
        'Claim record claimer mismatch: claimRecord.claimer does not match claimSeed claimer'
      )
    }
    return { claimRecordPublicKey: target.claimRecordPublicKey, claimer }
  }

  async _resolveClaimTarget(poolId, nonce, opts = {}) {
    const target = this._parseClaimTarget(poolId, nonce, opts)
    const record = opts.claimRecord || (await this._fetchClaimRecordForTarget(poolId, target))
    return this._finalizeClaimTarget(poolId, target, record)
  }

  async _resolveTreasuryClaimTarget(poolId, nonce, opts = {}) {
    return this._resolveClaimTarget(poolId, nonce, opts)
  }

  /**
   * Build an unsigned permissionless `fulfill_sol_from_treasury` instruction (`Unwinding`-only).
   * Requires `{ idlTarget: 'latest' }`.
   */
  async buildFulfillSolFromTreasuryInstruction(poolId, nonce, opts = {}) {
    this._validatePoolId(poolId)
    const signer = this._validateWallet(opts.userPublicKey ?? opts.signer)
    if (opts.pool) {
      this._assertPoolIdMatches(opts.pool, poolId)
      const { isNativeSol } = this._normalizePoolMints(opts.pool, {
        requireStakeToken: true,
        requireReceiptToken: false,
      })
      if (!isNativeSol) {
        throw new Error('Pool type mismatch: fulfillSolFromTreasury requires a native SOL pool')
      }
    }
    const { claimRecordPublicKey, claimer } = await this._resolveTreasuryClaimTarget(
      poolId,
      nonce,
      opts
    )
    return this._requireMethod('fulfillSolFromTreasury')()
      .accounts({
        signer,
        pool: this._getPoolPublicKey(poolId),
        claimRecord: claimRecordPublicKey,
        claimer,
      })
      .instruction()
  }

  async fulfillSolFromTreasury(poolId, nonce, opts = {}) {
    const { signer, wallet } = this._snapshotSigningContext()
    const ix = await this.buildFulfillSolFromTreasuryInstruction(poolId, nonce, {
      ...opts,
      userPublicKey: signer,
    })
    const instructions = this.priorityFeeMicroLamports > 0 ? [this._addPriorityFee(), ix] : [ix]
    return this._sendAndConfirmInstructions(instructions, { payerKey: signer, wallet })
  }

  /**
   * Build an unsigned permissionless `fulfill_token_from_treasury` instruction (`Unwinding`-only).
   * Requires `{ idlTarget: 'latest' }`.
   */
  async buildFulfillTokenFromTreasuryInstruction(poolId, nonce, opts = {}) {
    this._validatePoolId(poolId)
    const signer = this._validateWallet(opts.userPublicKey ?? opts.signer)
    const pool = opts.pool || (await this.getPool(poolId))
    if (!pool) throw new Error('Pool not found')
    this._assertPoolIdMatches(pool, poolId)
    const { stakeToken, isNativeSol } = this._normalizePoolMints(pool, {
      requireStakeToken: true,
      requireReceiptToken: false,
    })
    if (isNativeSol) {
      throw new Error('Pool type mismatch: fulfillTokenFromTreasury requires an SPL token pool')
    }
    const { claimRecordPublicKey, claimer } = await this._resolveTreasuryClaimTarget(
      poolId,
      nonce,
      opts
    )
    const poolPublicKey = this._getPoolPublicKey(poolId)
    return this._requireMethod('fulfillTokenFromTreasury')()
      .accounts({
        signer,
        pool: poolPublicKey,
        claimRecord: claimRecordPublicKey,
        stakeToken,
        claimer,
        poolStakeAta: this._getAta(poolPublicKey, stakeToken),
        claimerStakeAta: this._getAta(claimer, stakeToken),
        associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
        tokenProgram: TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      })
      .instruction()
  }

  async fulfillTokenFromTreasury(poolId, nonce, opts = {}) {
    const { signer, wallet } = this._snapshotSigningContext()
    const ix = await this.buildFulfillTokenFromTreasuryInstruction(poolId, nonce, {
      ...opts,
      userPublicKey: signer,
    })
    const instructions = this.priorityFeeMicroLamports > 0 ? [this._addPriorityFee(), ix] : [ix]
    return this._sendAndConfirmInstructions(instructions, { payerKey: signer, wallet })
  }

  async buildFulfillFromTreasuryInstruction(poolId, nonce, opts = {}) {
    this._validatePoolId(poolId)
    const pool = opts.pool || (await this.getPool(poolId))
    if (!pool) throw new Error('Pool not found')
    this._assertPoolIdMatches(pool, poolId)
    const { isNativeSol } = this._normalizePoolMints(pool, {
      requireStakeToken: true,
      requireReceiptToken: false,
    })
    if (isNativeSol) {
      return this.buildFulfillSolFromTreasuryInstruction(poolId, nonce, { ...opts, pool })
    }
    return this.buildFulfillTokenFromTreasuryInstruction(poolId, nonce, { ...opts, pool })
  }

  async fulfillFromTreasury(poolId, nonce, opts = {}) {
    const { signer, wallet } = this._snapshotSigningContext()
    const ix = await this.buildFulfillFromTreasuryInstruction(poolId, nonce, {
      ...opts,
      userPublicKey: signer,
    })
    const instructions = this.priorityFeeMicroLamports > 0 ? [this._addPriorityFee(), ix] : [ix]
    return this._sendAndConfirmInstructions(instructions, { payerKey: signer, wallet })
  }

  /**
   * @param {number} poolId
   * @param {number} amount
   * @returns {Promise<string>} Transaction signature
   */
  async stake(poolId, amount) {
    const { signer, wallet } = this._snapshotSigningContext()
    this._validatePoolId(poolId)
    this._validateAmount(amount)

    const pool = await this.getPool(poolId)
    if (!pool) throw new Error('Pool not found')
    this._assertPoolIdMatches(pool, poolId)
    if (pool.stakeRate !== undefined && pool.stakeRate !== null) {
      if (previewStake(amount, pool.stakeRate) === 0n) {
        throw new Error('Stake amount is too small: expected receipt amount rounds down to 0')
      }
    }
    const { stakeToken } = this._normalizePoolMints(pool, {
      requireStakeToken: true,
      requireReceiptToken: true,
    })
    await this._validateTokenBalance(stakeToken, amount, signer)
    const ix = await this.buildStakeInstruction(poolId, amount, {
      userPublicKey: signer,
      payerPublicKey: signer,
      pool,
    })
    const instructions = this.priorityFeeMicroLamports > 0 ? [this._addPriorityFee(), ix] : [ix]
    return this._sendAndConfirmInstructions(instructions, { payerKey: signer, wallet })
  }

  /**
   * @param {number} poolId
   * @param {number} receiptAmount
   * @returns {Promise<string>} Transaction signature
   */
  async unstake(poolId, receiptAmount) {
    const { signer, wallet } = this._snapshotSigningContext()
    this._validatePoolId(poolId)
    this._validateAmount(receiptAmount)

    const pool = await this.getPool(poolId)
    if (!pool) throw new Error('Pool not found')
    this._assertPoolIdMatches(pool, poolId)
    if (pool.unstakeRate !== undefined && pool.unstakeRate !== null) {
      if (previewUnstake(receiptAmount, pool.unstakeRate) === 0n) {
        throw new Error('Unstake amount is too small: expected payout amount rounds down to 0')
      }
    }
    const { receiptToken } = this._normalizePoolMints(pool, {
      requireStakeToken: false,
      requireReceiptToken: true,
    })
    await this._validateTokenBalance(receiptToken, receiptAmount, signer)
    const ix = await this.buildUnstakeInstruction(poolId, receiptAmount, {
      userPublicKey: signer,
      payerPublicKey: signer,
      pool,
    })
    const instructions = this.priorityFeeMicroLamports > 0 ? [this._addPriorityFee(), ix] : [ix]
    return this._sendAndConfirmInstructions(instructions, { payerKey: signer, wallet })
  }

  _deserializeInstruction(instruction) {
    if (!instruction || typeof instruction !== 'object' || Array.isArray(instruction)) {
      throw new TypeError('Invalid instruction: expected an object')
    }
    const programId = asPublicKey(instruction.programId, 'instruction.programId')
    if (!Array.isArray(instruction.accounts)) {
      throw new TypeError('Invalid instruction: accounts must be an array')
    }
    const keys = instruction.accounts.map((account, index) => {
      if (!account || typeof account !== 'object' || Array.isArray(account)) {
        throw new TypeError(`Invalid instruction: accounts[${index}] must be an object`)
      }
      if (typeof account.isSigner !== 'boolean') {
        throw new TypeError(`Invalid instruction: accounts[${index}].isSigner must be a boolean`)
      }
      if (typeof account.isWritable !== 'boolean') {
        throw new TypeError(`Invalid instruction: accounts[${index}].isWritable must be a boolean`)
      }
      return {
        pubkey: asPublicKey(account.pubkey, `instruction.accounts[${index}].pubkey`),
        isSigner: account.isSigner,
        isWritable: account.isWritable,
      }
    })
    return new TransactionInstruction({
      programId,
      keys,
      data: decodeBase64(instruction.data),
    })
  }

  _normalizeAllowedProgramIds(allowedProgramIds) {
    if (allowedProgramIds === undefined) return null
    if (!Array.isArray(allowedProgramIds) && !(allowedProgramIds instanceof Set)) {
      throw new TypeError('allowedProgramIds must be an array or Set of public keys')
    }
    const set = new Set()
    for (const entry of allowedProgramIds) {
      set.add(asPublicKey(entry, 'allowedProgramId').toBase58())
    }
    return set
  }

  _validateRouterInstruction(ix, signer, allowedProgramIdsSet = null) {
    if (ix.programId.equals(this.programPublicKey)) {
      throw new Error(
        `Invalid Jupiter swap payload: instruction programId cannot target Synatra program (${this.programPublicKey.toBase58()})`
      )
    }
    for (const key of ix.keys) {
      if (key.isSigner && !key.pubkey.equals(signer)) {
        throw new Error(
          `Invalid Jupiter swap payload: instruction cannot require foreign signer (${key.pubkey.toBase58()})`
        )
      }
    }
    if (allowedProgramIdsSet !== null && !allowedProgramIdsSet.has(ix.programId.toBase58())) {
      throw new Error(
        `Invalid Jupiter swap payload: programId ${ix.programId.toBase58()} is not in allowedProgramIds`
      )
    }
  }

  async _getMultipleAccountsInfoBatched(keys = []) {
    if (!keys.length) return []
    if (keys.length <= MAX_MULTIPLE_ACCOUNTS) {
      return this.connection.getMultipleAccountsInfo(keys)
    }
    const results = []
    for (let i = 0; i < keys.length; i += MAX_MULTIPLE_ACCOUNTS) {
      const batch = await this.connection.getMultipleAccountsInfo(
        keys.slice(i, i + MAX_MULTIPLE_ACCOUNTS)
      )
      results.push(...batch)
    }
    return results
  }

  async _getAddressLookupTables(addresses = []) {
    if (addresses === undefined || addresses === null) return []
    if (!Array.isArray(addresses)) {
      throw new TypeError('addressLookupTableAddresses must be an array')
    }
    if (!addresses.length) return []
    const keys = addresses.map((address, index) =>
      asPublicKey(address, `addressLookupTableAddresses[${index}]`)
    )
    const accounts = await this._getMultipleAccountsInfoBatched(keys)
    return accounts.map((account, i) => {
      if (!account) {
        throw new Error(`Address lookup table not found: ${keys[i].toBase58()}`)
      }
      if (!account.owner || !account.owner.equals(AddressLookupTableProgram.programId)) {
        throw new Error(`Invalid address lookup table owner for ${keys[i].toBase58()}`)
      }
      return new AddressLookupTableAccount({
        key: keys[i],
        state: AddressLookupTableAccount.deserialize(account.data),
      })
    })
  }

  _composeComputeBudget(jupiterInstructions = [], { signer = null, allowedProgramIdsSet = null } = {}) {
    const rawInstructions = jupiterInstructions ?? []
    if (!Array.isArray(rawInstructions)) {
      throw new TypeError('Invalid Jupiter swap payload: computeBudgetInstructions must be an array')
    }
    const budget = this.priorityFeeMicroLamports > 0 ? [this._addPriorityFee()] : []
    let hasComputeUnitLimit = false
    for (const instruction of rawInstructions) {
      const deserialized = this._deserializeInstruction(instruction)
      if (signer) {
        this._validateRouterInstruction(deserialized, signer, allowedProgramIdsSet)
      }
      if (deserialized.programId.toBase58() === COMPUTE_BUDGET_PROGRAM_ID) {
        const data = deserialized.data
        if (data.length > 0 && data[0] === SET_COMPUTE_UNIT_PRICE) {
          if (this.priorityFeeMicroLamports === 0) {
            budget.push(deserialized)
          }
          continue
        }
        if (data.length > 0 && data[0] === SET_COMPUTE_UNIT_LIMIT) {
          if (data.length < 5) {
            throw new Error('Malformed SetComputeUnitLimit instruction: expected at least 5 bytes')
          }
          hasComputeUnitLimit = true
          const view = new DataView(data.buffer, data.byteOffset, data.byteLength)
          budget.push(
            ComputeBudgetProgram.setComputeUnitLimit({
              units: Math.min(view.getUint32(1, true) + STAKE_COMPUTE_UNITS, MAX_COMPUTE_UNIT_LIMIT),
            })
          )
          continue
        }
      }
      budget.push(deserialized)
    }
    if (!hasComputeUnitLimit) {
      budget.push(
        ComputeBudgetProgram.setComputeUnitLimit({
          units: Math.min(DEFAULT_JUPITER_COMPUTE_UNITS + STAKE_COMPUTE_UNITS, MAX_COMPUTE_UNIT_LIMIT),
        })
      )
    }
    return budget
  }

  async _confirmTransactionBounded(signature, blockhash, lastValidBlockHeight, commitment) {
    const controller = new AbortController()
    let timer = null
    let timedOut = false
    const confirmPromise = this.connection.confirmTransaction(
      { signature, blockhash, lastValidBlockHeight, abortSignal: controller.signal },
      commitment
    )
    if (this.confirmTimeoutMs > 0) {
      confirmPromise.catch(() => {})
    }
    try {
      if (this.confirmTimeoutMs > 0) {
        const timeoutPromise = new Promise((_, reject) => {
          timer = setTimeout(() => {
            timedOut = true
            controller.abort()
            const err = new Error(
              `Transaction confirmation timed out after ${this.confirmTimeoutMs}ms: ${signature}`
            )
            err.signature = signature
            err.timedOut = true
            reject(err)
          }, this.confirmTimeoutMs)
          if (typeof timer.unref === 'function') timer.unref()
        })
        return await Promise.race([confirmPromise, timeoutPromise])
      }
      return await confirmPromise
    } catch (err) {
      if (timedOut || controller.signal.aborted) {
        if (typeof this.connection.getSignatureStatuses === 'function') {
          try {
            const statuses = await this.connection.getSignatureStatuses([signature])
            const status = statuses?.value?.[0]
            if (status?.err) {
              return { value: { err: status.err } }
            }
            if (
              status &&
              (status.confirmationStatus === 'confirmed' ||
                status.confirmationStatus === 'finalized')
            ) {
              return { value: { err: null } }
            }
          } catch {
            // Preserve the confirmation timeout error with signature attached.
          }
        }
      }
      if (err && typeof err === 'object' && !err.signature) {
        err.signature = signature
      }
      throw err
    } finally {
      if (timer !== null) clearTimeout(timer)
    }
  }

  async _sendAndConfirmInstructions(
    instructions,
    { lookupTables = [], payerKey, wallet, blockhashInfo } = {}
  ) {
    const commitment = this.commitment || this.connection?.commitment || 'confirmed'
    const feePayer = payerKey || this.userPublicKey
    const signerWallet = wallet || this.provider?.wallet
    const { blockhash, lastValidBlockHeight } =
      blockhashInfo || (await this.connection.getLatestBlockhash(commitment))
    const message = new TransactionMessage({
      payerKey: feePayer,
      recentBlockhash: blockhash,
      instructions,
    }).compileToV0Message(lookupTables)

    const signed = await signerWallet.signTransaction(new VersionedTransaction(message))
    const signature = await this.connection.sendRawTransaction(signed.serialize())
    const confirmation = await this._confirmTransactionBounded(
      signature,
      blockhash,
      lastValidBlockHeight,
      commitment
    )
    if (confirmation?.value?.err) {
      const error = new Error(`Transaction failed on-chain: ${signature}`)
      error.signature = signature
      error.txError = confirmation.value.err
      const failedIndex = confirmation.value.err?.InstructionError?.[0]
      const failedProgram =
        typeof failedIndex === 'number' ? instructions[failedIndex]?.programId : undefined
      if (failedProgram) error.failedProgramId = failedProgram.toBase58()
      if (typeof this.connection.getTransaction === 'function') {
        try {
          const tx = await this.connection.getTransaction(signature, {
            commitment: 'confirmed',
            maxSupportedTransactionVersion: 0,
          })
          const logs = tx?.meta?.logMessages
          if (Array.isArray(logs)) error.logs = logs
        } catch {
          // Best-effort log attribution; preserve the on-chain error if the RPC node refuses getTransaction.
        }
      }
      throw error
    }
    return signature
  }

  /**
   * Swap through Jupiter and stake the proceeds in a single versioned transaction.
   * @param {number} poolId
   * @param {Object} swapInstructions
   * @param {number} stakeAmount
   * @param {{ allowedProgramIds?: ReadonlyArray<PublicKey|string>|ReadonlySet<PublicKey|string> }} [opts={}]
   * @returns {Promise<string>} Transaction signature
   */
  async zap(poolId, swapInstructions, stakeAmount, opts = {}) {
    const { signer, wallet } = this._snapshotSigningContext()
    this._validatePoolId(poolId)
    this._validateAmount(stakeAmount)
    const normalizedOpts = opts === undefined || opts === null ? {} : opts
    if (typeof normalizedOpts !== 'object' || Array.isArray(normalizedOpts)) {
      throw new TypeError('zap options must be an object')
    }
    const allowedProgramIdsSet = this._normalizeAllowedProgramIds(normalizedOpts.allowedProgramIds)
    if (
      !swapInstructions ||
      typeof swapInstructions !== 'object' ||
      Array.isArray(swapInstructions) ||
      !swapInstructions.swapInstruction
    ) {
      throw new Error('Invalid Jupiter swap payload: missing swapInstruction')
    }
    if (swapInstructions.tokenLedgerInstruction) {
      throw new Error('Unsupported Jupiter swap payload: tokenLedgerInstruction is not supported by zap()')
    }
    if (
      swapInstructions.setupInstructions !== undefined &&
      swapInstructions.setupInstructions !== null &&
      !Array.isArray(swapInstructions.setupInstructions)
    ) {
      throw new TypeError('Invalid Jupiter swap payload: setupInstructions must be an array')
    }
    if (
      swapInstructions.otherInstructions !== undefined &&
      swapInstructions.otherInstructions !== null &&
      !Array.isArray(swapInstructions.otherInstructions)
    ) {
      throw new TypeError('Invalid Jupiter swap payload: otherInstructions must be an array')
    }
    const rawLookupAddresses = swapInstructions.addressLookupTableAddresses ?? []
    if (!Array.isArray(rawLookupAddresses)) {
      throw new TypeError('addressLookupTableAddresses must be an array')
    }
    const lookupAddressKeys = rawLookupAddresses.map((address, index) =>
      asPublicKey(address, `addressLookupTableAddresses[${index}]`)
    )

    const deserializeAndValidate = (rawIx) => {
      const ix = this._deserializeInstruction(rawIx)
      this._validateRouterInstruction(ix, signer, allowedProgramIdsSet)
      return ix
    }

    const preInstructions = [
      ...this._composeComputeBudget(swapInstructions.computeBudgetInstructions, {
        signer,
        allowedProgramIdsSet,
      }),
      ...(swapInstructions.setupInstructions ?? []).map(deserializeAndValidate),
      deserializeAndValidate(swapInstructions.swapInstruction),
    ]
    if (swapInstructions.cleanupInstruction !== undefined && swapInstructions.cleanupInstruction !== null) {
      preInstructions.push(deserializeAndValidate(swapInstructions.cleanupInstruction))
    }
    if (swapInstructions.otherInstructions && swapInstructions.otherInstructions.length) {
      preInstructions.push(...swapInstructions.otherInstructions.map(deserializeAndValidate))
    }

    const commitment = this.commitment || this.connection?.commitment || 'confirmed'
    const [stakeIx, lookupTables, blockhashInfo] = await Promise.all([
      this.buildStakeInstruction(poolId, stakeAmount, {
        userPublicKey: signer,
        payerPublicKey: signer,
      }),
      this._getAddressLookupTables(lookupAddressKeys),
      this.connection.getLatestBlockhash(commitment),
    ])
    return this._sendAndConfirmInstructions([...preInstructions, stakeIx], {
      lookupTables,
      payerKey: signer,
      wallet,
      blockhashInfo,
    })
  }

  async _fetchJson(path) {
    if (!this.synatraApiUrl) return null
    const base = this.synatraApiUrl.replace(/\/+$/, '')
    const url = `${base}${path}`
    let entry = this._inflight.get(url)
    if (!entry) {
      let timer = null
      let init
      if (this.apiTimeoutMs > 0) {
        if (typeof AbortSignal?.timeout === 'function') {
          init = { signal: AbortSignal.timeout(this.apiTimeoutMs) }
        } else {
          const controller = new AbortController()
          init = { signal: controller.signal }
          timer = setTimeout(() => {
            const err = new Error(`Request timed out after ${this.apiTimeoutMs}ms`)
            err.name = 'TimeoutError'
            controller.abort(err)
          }, this.apiTimeoutMs)
          if (typeof timer.unref === 'function') timer.unref()
        }
      }
      if (typeof globalThis.fetch !== 'function') {
        throw new Error('No fetch implementation available')
      }
      const promise = (init ? globalThis.fetch(url, init) : globalThis.fetch(url))
        .then(async (response) => {
          if (!response.ok) {
            if (typeof response.body?.cancel === 'function') {
              try {
                await response.body.cancel()
              } catch {
                // Ignore body cancel failure
              }
            }
            throw new Error(`HTTP error! status: ${response.status}`)
          }
          return response.json()
        })
        .finally(() => {
          if (timer !== null) clearTimeout(timer)
          if (this._inflight.get(url) === entry) this._inflight.delete(url)
        })
      entry = { promise, waiters: 0 }
      this._inflight.set(url, entry)
    }
    entry.waiters += 1
    const data = await entry.promise
    return entry.waiters > 1 ? structuredClone(data) : data
  }

  /**
   * @param {PublicKey|string} [address]
   * @returns {Promise<Array>}
   */
  async getClaims(address) {
    const owner = address ? asPublicKey(address, 'address') : this._validateWallet()
    if (!this.synatraApiUrl) return []
    try {
      return await this._fetchJson(`/claims/users/${owner.toString()}`)
    } catch (err) {
      if (err instanceof TypeError) {
        throw new Error('Network error: Unable to fetch claims', { cause: err })
      }
      throw err
    }
  }

  /**
   * Fetch all pools from the Synatra API, or read them from chain in a batched
   * `getMultipleAccountsInfo` fallback (discovering pool IDs dynamically from `Global.count`
   * when `poolIds` is omitted).
   * @param {number[]|null} [poolIds=null]
   * @param {{ knownReceiptMints?: Array<string|PublicKey> }} [opts={}]
   * @returns {Promise<Array>}
   */
  async getPools(poolIds = null, opts = {}) {
    let normalizedWanted = null
    if (Array.isArray(poolIds)) {
      normalizedWanted = new Set(
        poolIds.map((id) => {
          this._validatePoolId(id)
          return parseNonNegativeU64(id, 'poolId').toString(10)
        })
      )
    }
    if (this.synatraApiUrl) {
      try {
        const apiPools = await this._fetchJson('/pools')
        if (normalizedWanted && Array.isArray(apiPools)) {
          return apiPools.filter(
            (pool) =>
              pool &&
              pool.id !== undefined &&
              pool.id !== null &&
              normalizedWanted.has(parseNonNegativeU64(pool.id, 'pool.id').toString(10))
          )
        }
        return apiPools
      } catch (err) {
        if (this.enableLogging) {
          console.error('Could not retrieve pool data from API:', err)
        }
      }
    }
    return this._getPoolsFromChain(poolIds, opts)
  }

  async _getPoolsFromChain(poolIds = null, opts = {}) {
    let ids = poolIds
    if (!Array.isArray(ids)) {
      const count = await this._fetchPoolCountFromChain()
      if (!count) return []
      ids = Array.from({ length: count }, (_, i) => i)
    } else {
      for (const id of ids) {
        this._validatePoolId(id)
      }
    }
    if (!ids.length) return []

    const poolKeys = ids.map((id) => this._getPoolPublicKey(id))
    const rawKnownMints = opts?.knownReceiptMints ?? []
    if (!Array.isArray(rawKnownMints)) {
      throw new TypeError('knownReceiptMints must be an array')
    }
    const knownMintKeyMap = new Map()
    for (const rawMint of rawKnownMints) {
      if (rawMint === null || rawMint === undefined || rawMint === '') continue
      const key = asPublicKey(rawMint, 'knownReceiptMint')
      const base58 = key.toBase58()
      if (!knownMintKeyMap.has(base58)) {
        knownMintKeyMap.set(base58, key)
      }
    }
    const knownMints = [...knownMintKeyMap.keys()]
    const knownMintKeys = [...knownMintKeyMap.values()]
    let infos
    try {
      infos = await this._getMultipleAccountsInfoBatched([...poolKeys, ...knownMintKeys])
    } catch (err) {
      if (this.enableLogging) {
        console.error('pools not readable from chain:', err)
      }
      throw err
    }

    const supplies = new Map()
    knownMints.forEach((mint, i) => {
      const info = infos[poolKeys.length + i]
      if (info) {
        try {
          supplies.set(mint, toExactU64(parseSplMintAccount(info).supply))
        } catch {
          // Ignore unreadable mint account.
        }
      }
    })

    const pools = []
    poolKeys.forEach((key, i) => {
      if (!infos[i]) return
      if (!infos[i].owner || !infos[i].owner.equals(this.programPublicKey)) return
      try {
        pools.push({
          key,
          account: decodePoolAccountBytes(
            this.program.coder.accounts,
            this.idlTarget,
            infos[i].data
          ),
        })
      } catch (err) {
        if (this.enableLogging) {
          console.error(`pool ${ids[i]} not decodable:`, err)
        }
      }
    })

    const missing = [
      ...new Set(
        pools.map(({ account: p }) => p.receiptToken.toString()).filter((m) => !supplies.has(m))
      ),
    ]
    if (missing.length) {
      try {
        const extra = await this._getMultipleAccountsInfoBatched(
          missing.map((m) => asPublicKey(m, 'receiptTokenMint'))
        )
        missing.forEach((mint, i) => {
          if (extra[i]) {
            try {
              supplies.set(mint, toExactU64(parseSplMintAccount(extra[i]).supply))
            } catch {
              // Ignore unreadable mint account.
            }
          }
        })
      } catch (err) {
        if (this.enableLogging) {
          console.error('receipt mints not readable from chain:', err)
        }
      }
    }

    return pools.map(({ key, account: pool }) => {
      const receiptTokenMint = pool.receiptToken.toString()
      const row = {
        id: toExactU64(pool.id),
        address: key.toBase58(),
        manager: pool.manager.toBase58(),
        oracle: pool.oracle.toBase58(),
        stakeRate: toExactU64(pool.stakeRate),
        unstakeRate: toExactU64(pool.unstakeRate),
        nonce: toExactU64(pool.nonce),
        maxSupply: toExactU64(pool.receiptMaxSupply),
        stakeTokenMint: pool.stakeToken.toString(),
        receiptTokenMint,
        currentSupply: supplies.get(receiptTokenMint),
        lifecycle: pool.lifecycle,
      }
      if (pool.withdrawer) {
        row.withdrawer = pool.withdrawer.toBase58()
      }
      return row
    })
  }

  async getTransactions(address, limit = 20, offset = 0) {
    if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 0) {
      throw new RangeError('limit must be a non-negative integer')
    }
    if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0) {
      throw new RangeError('offset must be a non-negative integer')
    }
    if (!this.synatraApiUrl || !address) return []
    const owner = asPublicKey(address, 'address').toBase58()
    return this._fetchJson(
      `/transactions/users/${encodeURIComponent(owner)}?limit=${limit}&offset=${offset}`
    )
  }

  async getApys() {
    if (!this.synatraApiUrl) return null
    return this._fetchJson('/apys')
  }

  async getPoolApy(poolId) {
    this._validatePoolId(poolId)
    if (!this.synatraApiUrl) return null
    return this._fetchJson(`/pools/${encodeURIComponent(String(poolId))}/apy`)
  }

  async getPoolsHistory(days = 90) {
    if (days !== null) {
      if (typeof days !== 'number' || !Number.isSafeInteger(days) || days < 0) {
        throw new RangeError('days must be a non-negative integer or null')
      }
    }
    if (!this.synatraApiUrl) return null
    if (days === null) {
      return this._fetchJson('/pools/history')
    }
    const DAY = 86400
    const from = Math.floor(Date.now() / 1000 / DAY) * DAY - days * DAY
    return this._fetchJson(`/pools/history?from=${from}`)
  }

  async getStats() {
    if (!this.synatraApiUrl) return []
    return this._fetchJson('/stats/pools')
  }

  async getPrices() {
    if (!this.synatraApiUrl) return null
    return this._fetchJson('/history/floors/pools')
  }

  async getLatestPrices() {
    if (!this.synatraApiUrl) return null
    return this._fetchJson('/prices')
  }
}
