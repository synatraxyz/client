import {
  ComputeBudgetProgram,
  PACKET_DATA_SIZE,
  PublicKey,
  SendTransactionError,
  Transaction,
  VersionedTransaction,
} from '@solana/web3.js'
import {
  POOL_LIFECYCLES,
  RATE_SCALE,
  SOLANA_TOKEN_ADDRESS,
  SYNATRA_API_URL,
  SYNATRA_PROGRAM_ADDRESS,
  SynatraClient,
  getAta,
  getClaimRecordPda,
  getClaimRecordV2Pda,
  getGlobalPda,
  getPoolPda,
  previewStake,
  previewUnstake,
  resolveIdl,
} from '../SynatraClient.js'
import { SynatraApiClient } from '../api.js'
import {
  TOKEN_PROGRAM_ID,
  decodePoolAccountBytes,
  fetchSplMint,
  isMissingTokenAccountError,
  normalizePoolAccount,
  parseNonNegativeU64,
  parsePositiveU64,
  parseSplMintAccount,
} from '../src/core.js'

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const SYMBOL_RE = /^y[A-Za-z0-9]{1,12}$/i

const MAX_POOL_ID = 10_000
const MAX_POSITION_POOLS = 128
const MAX_CACHE_ENTRIES_DEFAULT = 256
const MAX_CACHE_TTL_MS = 3_600_000
const MAX_RATE_LIMIT_PER_MIN = 100_000
const DEFAULT_API_TIMEOUT_MS = 10_000
const MAX_API_TIMEOUT_MS = 300_000
const MAX_TX_WIRE_BYTES = PACKET_DATA_SIZE
const MAX_TX_BASE64_LEN = Math.ceil(MAX_TX_WIRE_BYTES / 3) * 4
const STRICT_BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/
const SPL_TOKEN_ACCOUNT_SIZE = 165
const RPC_BATCH_CHUNK_SIZE = 100
const MAX_SIMULATION_LOGS = 64
const MAX_SIMULATION_LOG_LINE_CHARS = 512
const MAX_SIMULATION_TOTAL_LOG_CHARS = 16_384
const MAX_SANITIZED_ERROR_CHARS = 2048

const KEYPAIR_ARRAY_RE =
  /\[\s*(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\s*,\s*){63}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\s*\]/g
const URL_BASIC_AUTH_RE = /((?:https?|wss?):\/\/)([^/\s@]+)@/gi
const ALCHEMY_INFURA_PATH_KEY_RE = /((?:https?|wss?):\/\/[^/\s]+\/(?:v2|v3))\/([A-Za-z0-9._-]{8,})/gi
const QUICKNODE_PATH_KEY_RE =
  /((?:https?|wss?):\/\/[A-Za-z0-9.-]*(?:quiknode\.pro|quicknode\.com))\/([A-Za-z0-9_-]{8,})(\/?)/gi
const GENERIC_PATH_KEY_RE =
  /((?:https?|wss?):\/\/[^/\s]+\/(?:api[-_]?key|apikey|key|token))\/([A-Za-z0-9._-]{8,})/gi
const KV_SECRET_RE =
  /([?&;\s,]|^)(api[-_]?key|apikey|x[-_]api[-_]key|access[-_]?token|auth[-_]?token|refresh[-_]?token|client[-_]?secret|private[-_]?key|token|secret|key|auth|password|passwd|pwd)=([^&\s'"#,;)}\]]+)/gi
const AUTH_SCHEME_RE = /\b(Bearer|Basic)\s+([A-Za-z0-9._~+/=-]{6,})/gi
const AUTH_HEADER_RE =
  /\b(Authorization|X-API-Key|X-Auth-Token|Api-Key)\s*:\s*(?!Bearer\b|Basic\b)([^\s,;'"}\]]+)/gi

const PROGRAM_INVOKE_RE = /^Program ([1-9A-HJ-NP-Za-km-z]{32,44}) invoke \[(\d+)\]$/
const PROGRAM_SUCCESS_RE = /^Program ([1-9A-HJ-NP-Za-km-z]{32,44}) success$/
const PROGRAM_FAILED_RE = /^Program ([1-9A-HJ-NP-Za-km-z]{32,44}) failed:\s*(.*)$/

export class McpToolError extends Error {
  constructor(code, message, { retryable = false, details = null } = {}) {
    super(message)
    this.name = 'McpToolError'
    this.code = code
    this.retryable = retryable
    this.details = details
  }

  toPayload() {
    const out = {
      code: this.code,
      message: sanitizeErrorMessage(this.message),
      retryable: this.retryable,
    }
    if (this.details !== null && this.details !== undefined) {
      out.details = sanitizeStructuredValue(this.details)
    }
    return out
  }
}

export function sanitizeErrorMessage(message) {
  if (message === null || message === undefined || message === '') {
    return 'Unknown error'
  }
  const raw = message instanceof Error ? message.message || message.name || 'Unknown error' : String(message)
  if (!raw) return 'Unknown error'

  let sanitized = raw
    .replace(KEYPAIR_ARRAY_RE, '[REDACTED_KEYPAIR]')
    .replace(URL_BASIC_AUTH_RE, '$1[REDACTED]@')
    .replace(ALCHEMY_INFURA_PATH_KEY_RE, '$1/[REDACTED]')
    .replace(QUICKNODE_PATH_KEY_RE, '$1/[REDACTED]$3')
    .replace(GENERIC_PATH_KEY_RE, '$1/[REDACTED]')
    .replace(KV_SECRET_RE, '$1$2=[REDACTED]')
    .replace(AUTH_SCHEME_RE, '$1 [REDACTED]')
    .replace(AUTH_HEADER_RE, '$1: [REDACTED]')

  if (sanitized.length > MAX_SANITIZED_ERROR_CHARS) {
    sanitized = sanitized.slice(0, MAX_SANITIZED_ERROR_CHARS) + '... [truncated]'
  }
  return sanitized
}

function sanitizeStructuredValue(value, depth = 0) {
  if (value === null || value === undefined) return value ?? null
  if (typeof value === 'boolean' || typeof value === 'number') {
    return typeof value === 'number' && !Number.isFinite(value) ? null : value
  }
  if (typeof value === 'bigint') return value.toString()
  if (typeof value === 'string') {
    const clean = sanitizeErrorMessage(value)
    return clean.length > MAX_SIMULATION_LOG_LINE_CHARS
      ? clean.slice(0, MAX_SIMULATION_LOG_LINE_CHARS) + '... [truncated]'
      : clean
  }
  if (depth >= 6) return '[Truncated]'
  if (Array.isArray(value)) {
    return value.slice(0, 64).map((item) => sanitizeStructuredValue(item, depth + 1))
  }
  if (typeof value === 'object') {
    const out = {}
    let count = 0
    for (const [k, v] of Object.entries(value)) {
      if (FORBIDDEN_KEYS.has(k)) continue
      if (count >= 32) break
      out[k] = sanitizeStructuredValue(v, depth + 1)
      count++
    }
    return out
  }
  return sanitizeErrorMessage(String(value))
}

function sanitizeSimulationLogs(rawLogs) {
  if (!Array.isArray(rawLogs)) return []
  let selected = rawLogs
  if (rawLogs.length > MAX_SIMULATION_LOGS) {
    const omitted = rawLogs.length - (MAX_SIMULATION_LOGS - 1)
    selected = [
      ...rawLogs.slice(0, 32),
      `... [${omitted} log lines truncated]`,
      ...rawLogs.slice(-(MAX_SIMULATION_LOGS - 33)),
    ]
  }
  const out = []
  let totalChars = 0
  for (const line of selected) {
    let clean = sanitizeErrorMessage(line === '' ? ' ' : line)
    if (line === '') clean = ''
    if (clean.length > MAX_SIMULATION_LOG_LINE_CHARS) {
      clean = clean.slice(0, MAX_SIMULATION_LOG_LINE_CHARS) + '... [truncated]'
    }
    if (totalChars + clean.length > MAX_SIMULATION_TOTAL_LOG_CHARS) {
      const remaining = MAX_SIMULATION_TOTAL_LOG_CHARS - totalChars
      if (remaining > 16) {
        out.push(clean.slice(0, remaining) + '... [truncated]')
      }
      break
    }
    out.push(clean)
    totalChars += clean.length
  }
  return out
}

function assertPlainObject(args, allowedKeys) {
  if (args === undefined || args === null) return {}
  if (typeof args !== 'object' || Array.isArray(args)) {
    throw new McpToolError('INVALID_ARGUMENT', 'Tool arguments must be a JSON object')
  }
  const allowed = new Set(allowedKeys)
  for (const key of Object.keys(args)) {
    if (FORBIDDEN_KEYS.has(key) || !allowed.has(key)) {
      throw new McpToolError('INVALID_ARGUMENT', `Unexpected argument "${key}"`)
    }
  }
  return args
}

function parsePubkey(value, label) {
  if (typeof value !== 'string' || value.length < 32 || value.length > 44) {
    throw new McpToolError('INVALID_ARGUMENT', `Invalid ${label}: expected base58 Solana public key`)
  }
  try {
    const pk = new PublicKey(value)
    if (pk.toBase58() !== value) {
      throw new Error('non-canonical base58')
    }
    return pk
  } catch {
    throw new McpToolError('INVALID_ARGUMENT', `Invalid ${label}: expected base58 Solana public key`)
  }
}

function parseU64Arg(value, label) {
  try {
    return parsePositiveU64(value, label)
  } catch (err) {
    throw new McpToolError('INVALID_ARGUMENT', `Invalid ${label}: ${err.message}`)
  }
}

function parseNonNegativeU64Arg(value, label) {
  try {
    return parseNonNegativeU64(value, label)
  } catch (err) {
    throw new McpToolError('INVALID_ARGUMENT', `Invalid ${label}: ${err.message}`)
  }
}

function parseTreasuryClaimTargetArgs(args) {
  const hasNonce = args.nonce !== undefined
  const hasSeed = args.claimSeed !== undefined
  const hasAddress = args.claimRecordAddress !== undefined
  const hasClaimer = args.claimer !== undefined

  const selectorCount = [hasNonce, hasSeed, hasAddress].filter(Boolean).length
  if (selectorCount !== 1) {
    throw new McpToolError(
      'INVALID_ARGUMENT',
      'Specify exactly one claim target: nonce, claimSeed (with claimer), or claimRecordAddress'
    )
  }
  if (hasClaimer && !hasSeed) {
    throw new McpToolError('INVALID_ARGUMENT', 'claimer may only be provided alongside claimSeed')
  }
  if (hasNonce) {
    return {
      kind: 'nonce',
      nonce: parseNonNegativeU64Arg(args.nonce, 'nonce'),
      claimSeed: null,
      claimer: null,
      claimRecordAddress: null,
    }
  }
  if (hasSeed) {
    if (!hasClaimer) {
      throw new McpToolError('INVALID_ARGUMENT', 'claimSeed requires claimer public key')
    }
    const claimSeed = parseNonNegativeU64Arg(args.claimSeed, 'claimSeed')
    const claimer = parsePubkey(args.claimer, 'claimer')
    if (claimer.equals(PublicKey.default)) {
      throw new McpToolError('INVALID_ARGUMENT', 'Invalid claimer: cannot be the default public key')
    }
    return { kind: 'seed', nonce: null, claimSeed, claimer, claimRecordAddress: null }
  }
  const claimRecordAddress = parsePubkey(args.claimRecordAddress, 'claimRecordAddress')
  if (claimRecordAddress.equals(PublicKey.default)) {
    throw new McpToolError(
      'INVALID_ARGUMENT',
      'Invalid claimRecordAddress: cannot be the default public key'
    )
  }
  return { kind: 'address', nonce: null, claimSeed: null, claimer: null, claimRecordAddress }
}

function parseNonNegativeSafeInt(value, label, max = Number.MAX_SAFE_INTEGER) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > max) {
    throw new McpToolError('INVALID_ARGUMENT', `Invalid ${label}: expected integer in [0, ${max}]`)
  }
  return value
}

function parseOptionalBoolean(value, label, defaultValue) {
  if (value === undefined) return defaultValue
  if (typeof value !== 'boolean') {
    throw new McpToolError('INVALID_ARGUMENT', `Invalid ${label}: expected boolean`)
  }
  return value
}

function parseStrictPoolId(raw) {
  if (typeof raw === 'number') {
    return Number.isSafeInteger(raw) && raw >= 0 && raw <= MAX_POOL_ID ? raw : null
  }
  if (typeof raw === 'string' && /^\d+$/.test(raw)) {
    const id = Number(raw)
    return Number.isSafeInteger(id) && id >= 0 && id <= MAX_POOL_ID ? id : null
  }
  return null
}

function extractPoolIdFromMeta(meta) {
  if (!meta || typeof meta !== 'object') return null
  return parseStrictPoolId(meta.id ?? meta.poolId ?? meta.pool_id)
}

function extractClaimPoolId(claim) {
  if (!claim || typeof claim !== 'object') return null
  return parseStrictPoolId(claim.poolId ?? claim.pool_id)
}

function extractPoolSymbol(meta) {
  if (!meta || typeof meta !== 'object') return null
  const candidates = [
    meta.symbol,
    meta.receiptSymbol,
    meta.receipt_symbol,
    meta.receiptToken,
    meta.name,
  ]
  for (const raw of candidates) {
    if (typeof raw !== 'string') continue
    const trimmed = raw.trim()
    if (SYMBOL_RE.test(trimmed)) return trimmed
  }
  return null
}

function extractAllPoolSymbolsLower(meta) {
  if (!meta || typeof meta !== 'object') return []
  const candidates = [
    meta.symbol,
    meta.receiptSymbol,
    meta.receipt_symbol,
    meta.receiptToken,
    meta.name,
  ]
  const out = []
  for (const raw of candidates) {
    if (typeof raw !== 'string') continue
    const trimmed = raw.trim()
    if (SYMBOL_RE.test(trimmed)) {
      out.push(trimmed.toLowerCase())
    }
  }
  return out
}

function parsePoolRef(value) {
  if (typeof value === 'number') {
    const id = parseStrictPoolId(value)
    if (id === null) {
      throw new McpToolError('INVALID_ARGUMENT', 'Invalid pool: expected non-negative pool ID')
    }
    return { kind: 'id', value: id }
  }
  if (typeof value === 'string') {
    if (/^\d+$/.test(value)) {
      const id = parseStrictPoolId(value)
      if (id === null) {
        throw new McpToolError('INVALID_ARGUMENT', 'Invalid pool: expected non-negative pool ID')
      }
      return { kind: 'id', value: id }
    }
    const trimmed = value.trim()
    if (trimmed === value && SYMBOL_RE.test(trimmed)) {
      return { kind: 'symbol', value: trimmed.toLowerCase() }
    }
  }
  throw new McpToolError(
    'INVALID_ARGUMENT',
    'Invalid pool: expected non-negative pool ID (0..N) or receipt symbol (e.g. "ySOL", "yZEC")'
  )
}

function pubkeyString(value) {
  if (value instanceof PublicKey) return value.toBase58()
  if (typeof value === 'string') return value
  return String(value)
}

function validateHttpUrl(value, label) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`Invalid ${label}: expected non-empty http(s) URL`)
  }
  let parsed
  try {
    parsed = new URL(value)
  } catch {
    throw new Error(`Invalid ${label}: expected valid http(s) URL`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Invalid ${label}: unsupported protocol "${parsed.protocol}"`)
  }
  return parsed
}

function isNonMainnetRpcUrl(rpcUrl) {
  try {
    const parsed = new URL(rpcUrl)
    const host = parsed.hostname.toLowerCase()
    if (host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]') {
      return true
    }
    return /(^|[.-])(devnet|testnet)([.-]|$)/i.test(host)
  } catch {
    return false
  }
}

function parseSplTokenAccountAmount(accountInfo, expectedOwner, expectedMint) {
  if (!accountInfo) return 0n
  if (!accountInfo.owner || !accountInfo.owner.equals(TOKEN_PROGRAM_ID)) {
    throw new Error('Invalid SPL Token account owner')
  }
  const raw = accountInfo.data
  if (!(raw instanceof Uint8Array) || raw.byteLength < SPL_TOKEN_ACCOUNT_SIZE) {
    throw new Error('Invalid SPL Token account data length')
  }
  if (raw[108] === 0) {
    throw new Error('SPL Token account is not initialized')
  }
  const accountMint = new PublicKey(raw.subarray(0, 32))
  if (!accountMint.equals(expectedMint)) {
    throw new Error('SPL Token account mint mismatch')
  }
  const accountOwner = new PublicKey(raw.subarray(32, 64))
  if (!accountOwner.equals(expectedOwner)) {
    throw new Error('SPL Token account owner mismatch')
  }
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength)
  return view.getBigUint64(64, true)
}

function toVersionedTransaction(tx) {
  if (tx instanceof VersionedTransaction) return tx
  if (tx instanceof Transaction) {
    const serialized = tx.serialize({ requireAllSignatures: false, verifySignatures: false })
    return VersionedTransaction.deserialize(serialized)
  }
  if (tx && typeof tx === 'object' && 'message' in tx && typeof tx.serialize === 'function') {
    return tx
  }
  throw new TypeError('Expected Transaction or VersionedTransaction')
}

function resolveTopLevelInstructionProgram(tx, err) {
  if (!tx || typeof tx !== 'object' || !err || typeof err !== 'object') return null
  if (!Array.isArray(err.InstructionError) || typeof err.InstructionError[0] !== 'number') {
    return null
  }
  const ixIdx = err.InstructionError[0]
  const compiled = tx.message?.compiledInstructions
  const keys = tx.message?.staticAccountKeys
  if (!Array.isArray(compiled) || !Array.isArray(keys)) return null
  const ix = compiled[ixIdx]
  if (!ix || typeof ix.programIdIndex !== 'number') return null
  const pk = keys[ix.programIdIndex]
  return pk instanceof PublicKey ? pk.toBase58() : typeof pk === 'string' ? pk : null
}

function buildFullSynatraErrorIdl(programPublicKey, clientIdl) {
  const merged = new Map()
  for (const target of ['deployed', 'latest']) {
    const full = resolveIdl({ target, surface: 'admin', programAddress: programPublicKey })
    if (Array.isArray(full?.errors)) {
      for (const entry of full.errors) {
        if (entry && typeof entry.code === 'number') {
          merged.set(entry.code, entry)
        }
      }
    }
  }
  if (Array.isArray(clientIdl?.errors)) {
    for (const entry of clientIdl.errors) {
      if (entry && typeof entry.code === 'number') {
        merged.set(entry.code, entry)
      }
    }
  }
  return {
    address: programPublicKey.toBase58(),
    errors: [...merged.values()],
  }
}

export function decodeIdlProgramError(idl, err, logs = [], opts = {}) {
  const errors = Array.isArray(idl?.errors) ? idl.errors : []
  const byCode = new Map(errors.map((e) => [e.code, e]))
  const targetProgram = opts?.programAddress
    ? String(opts.programAddress)
    : typeof idl?.address === 'string'
      ? idl.address
      : null

  let logCode = null
  let logErrorProgram = null
  let innermostFailedProgram = null
  let innermostFailedCode = null
  let sawProgramInvoke = false

  if (Array.isArray(logs)) {
    const stack = []
    for (const rawLine of logs) {
      if (typeof rawLine !== 'string') continue
      const invokeMatch = PROGRAM_INVOKE_RE.exec(rawLine)
      if (invokeMatch) {
        sawProgramInvoke = true
        stack.push(invokeMatch[1])
        continue
      }
      const successMatch = PROGRAM_SUCCESS_RE.exec(rawLine)
      if (successMatch) {
        if (stack.length > 0) stack.pop()
        continue
      }
      const failedMatch = PROGRAM_FAILED_RE.exec(rawLine)
      if (failedMatch) {
        const failedProg = failedMatch[1]
        if (innermostFailedProgram === null) {
          innermostFailedProgram = failedProg
          const hexInFail = /custom program error:\s*0x([0-9a-f]+)/i.exec(failedMatch[2])
          if (hexInFail) {
            innermostFailedCode = parseInt(hexInFail[1], 16)
          }
        }
        if (stack.length > 0) stack.pop()
        continue
      }
      if (logCode === null) {
        const decMatch = /Error Number:\s*(\d+)/.exec(rawLine)
        if (decMatch) {
          logCode = Number(decMatch[1])
          logErrorProgram = stack.length > 0 ? stack[stack.length - 1] : null
          continue
        }
        const hexMatch = /custom program error:\s*0x([0-9a-f]+)/i.exec(rawLine)
        if (hexMatch) {
          logCode = parseInt(hexMatch[1], 16)
          logErrorProgram = stack.length > 0 ? stack[stack.length - 1] : null
        }
      }
    }
  }

  const topLevelProgramId =
    opts?.failedProgramId || resolveTopLevelInstructionProgram(opts?.tx, err)

  if (targetProgram !== null) {
    if (innermostFailedProgram !== null) {
      if (innermostFailedProgram !== targetProgram) return null
    } else if (sawProgramInvoke && logErrorProgram !== null) {
      if (logErrorProgram !== targetProgram) return null
    } else if (topLevelProgramId !== null) {
      if (topLevelProgramId !== targetProgram) return null
    }
  }

  // 1. Anchor/Solana InstructionError: { InstructionError: [idx, { Custom: 6015 }] }
  let code = null
  if (err && typeof err === 'object' && Array.isArray(err.InstructionError)) {
    const inner = err.InstructionError[1]
    if (inner && typeof inner === 'object' && typeof inner.Custom === 'number') {
      code = inner.Custom
    }
  }
  // 2. Anchor log line: "Error Number: 6015." or "custom program error: 0x177f"
  if (code === null) {
    code = logCode ?? innermostFailedCode
  }
  if (code !== null && byCode.has(code)) {
    const entry = byCode.get(code)
    return { code: entry.code, name: entry.name, msg: entry.msg || null }
  }
  return null
}

export const READ_TOOL_DEFINITIONS = [
  {
    name: 'list_pools',
    description:
      'List all live Synatra staking pools dynamically (e.g. ySOL, yUSD, yBTC, yETH, yHYPE, yZEC) with rates, supply, cap, lifecycle (active/paused/unwinding), and APY. Read-only.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'get_pool',
    description:
      'Fetch on-chain and API state (including lifecycle: active/paused/unwinding) for a single Synatra pool by poolId (e.g. 0..5) or receipt symbol (e.g. "ySOL", "yZEC"). Read-only.',
    inputSchema: {
      type: 'object',
      properties: {
        pool: {
          description: 'Pool ID (non-negative integer) or receipt symbol (e.g. ySOL, yUSD, yBTC, yETH, yHYPE, yZEC)',
          oneOf: [{ type: 'integer', minimum: 0 }, { type: 'string' }],
        },
      },
      required: ['pool'],
      additionalProperties: false,
    },
  },
  {
    name: 'get_rates',
    description:
      'Fetch stake/unstake rates (scaled by 100000) for a pool and optionally preview exact integer mint/redeem outputs. Read-only.',
    inputSchema: {
      type: 'object',
      properties: {
        pool: {
          description: 'Pool ID or receipt symbol',
          oneOf: [{ type: 'integer', minimum: 0 }, { type: 'string' }],
        },
        stakeAmount: {
          description: 'Optional deposit amount in underlying base units (positive integer or base-10 string)',
          oneOf: [{ type: 'integer', minimum: 1 }, { type: 'string', pattern: '^\\d+$' }],
        },
        unstakeReceiptAmount: {
          description: 'Optional receipt token amount in base units (positive integer or base-10 string)',
          oneOf: [{ type: 'integer', minimum: 1 }, { type: 'string', pattern: '^\\d+$' }],
        },
      },
      required: ['pool'],
      additionalProperties: false,
    },
  },
  {
    name: 'get_user_position',
    description:
      'Read a wallet public address position across all live Synatra pools: receipt balances, redeemable value at unstakeRate, and open claims count. Read-only.',
    inputSchema: {
      type: 'object',
      properties: {
        wallet: { type: 'string', description: 'Base58 Solana wallet public key (never a private key)' },
      },
      required: ['wallet'],
      additionalProperties: false,
    },
  },
  {
    name: 'get_pending_claims',
    description:
      'List unstake claims for a wallet address (pending by default). In Synatra, claims are fulfilled automatically by the protocol rather than claimed by user tx. Read-only.',
    inputSchema: {
      type: 'object',
      properties: {
        wallet: { type: 'string', description: 'Base58 Solana wallet public key' },
        pool: {
          description: 'Optional pool ID or receipt symbol filter',
          oneOf: [{ type: 'integer', minimum: 0 }, { type: 'string' }],
        },
        includeFulfilled: {
          type: 'boolean',
          description: 'Include already-paid claims (default false)',
        },
      },
      required: ['wallet'],
      additionalProperties: false,
    },
  },
  {
    name: 'get_pool_config',
    description:
      'Read on-chain pool configuration (PDAs, manager, oracle, withdrawer, stake/receipt mints, supply cap, nonce, lifecycle, programAddress, idlTarget). Read-only.',
    inputSchema: {
      type: 'object',
      properties: {
        pool: {
          description: 'Pool ID or receipt symbol',
          oneOf: [{ type: 'integer', minimum: 0 }, { type: 'string' }],
        },
      },
      required: ['pool'],
      additionalProperties: false,
    },
  },
]

export const BUILD_TOOL_DEFINITIONS = [
  {
    name: 'build_stake_tx',
    description:
      'Build an UNSIGNED base64 Solana transaction to stake underlying assets into a Synatra pool (and optionally simulate it). Never signs or holds keys.',
    inputSchema: {
      type: 'object',
      properties: {
        pool: {
          description: 'Pool ID or receipt symbol',
          oneOf: [{ type: 'integer', minimum: 0 }, { type: 'string' }],
        },
        wallet: { type: 'string', description: 'Base58 user wallet public key' },
        payer: { type: 'string', description: 'Optional separate base58 fee-payer public key' },
        amount: {
          description: 'Deposit amount in base units (positive integer or base-10 string)',
          oneOf: [{ type: 'integer', minimum: 1 }, { type: 'string', pattern: '^\\d+$' }],
        },
        priorityFeeMicroLamports: {
          type: 'integer',
          minimum: 0,
          description: 'Optional compute unit price in microlamports (default 0)',
        },
        simulate: {
          type: 'boolean',
          description: 'Run RPC simulation on the unsigned transaction (default true)',
        },
      },
      required: ['pool', 'wallet', 'amount'],
      additionalProperties: false,
    },
  },
  {
    name: 'build_unstake_tx',
    description:
      'Build an UNSIGNED base64 Solana transaction to burn receipt tokens and open an unstake ClaimRecord (and optionally simulate it). Never signs or holds keys.',
    inputSchema: {
      type: 'object',
      properties: {
        pool: {
          description: 'Pool ID or receipt symbol',
          oneOf: [{ type: 'integer', minimum: 0 }, { type: 'string' }],
        },
        wallet: { type: 'string', description: 'Base58 user wallet public key' },
        payer: { type: 'string', description: 'Optional separate base58 fee-payer public key' },
        receiptAmount: {
          description: 'Receipt token amount to burn in base units (positive integer or base-10 string)',
          oneOf: [{ type: 'integer', minimum: 1 }, { type: 'string', pattern: '^\\d+$' }],
        },
        priorityFeeMicroLamports: {
          type: 'integer',
          minimum: 0,
          description: 'Optional compute unit price in microlamports (default 0)',
        },
        simulate: {
          type: 'boolean',
          description: 'Run RPC simulation on the unsigned transaction (default true)',
        },
      },
      required: ['pool', 'wallet', 'receiptAmount'],
      additionalProperties: false,
    },
  },
  {
    name: 'simulate_tx',
    description:
      'Simulate an unsigned base64 Solana transaction against RPC (sigVerify: false) and decode Synatra IDL program errors if present. Never signs or sends.',
    inputSchema: {
      type: 'object',
      properties: {
        unsignedTransactionBase64: {
          type: 'string',
          description: 'Base64-encoded serialized Solana transaction',
        },
      },
      required: ['unsignedTransactionBase64'],
      additionalProperties: false,
    },
  },
]

const BUILD_TOOL_NAMES = new Set(BUILD_TOOL_DEFINITIONS.map((t) => t.name))

export const LATEST_BUILD_TOOL_DEFINITIONS = [
  {
    name: 'build_unstake_v2_tx',
    description:
      'Build an UNSIGNED base64 Solana transaction for unstake_v2 using a per-user claim-v2 PDA (requires idlTarget "latest"). Never signs or holds keys.',
    inputSchema: {
      type: 'object',
      properties: {
        pool: {
          description: 'Pool ID or receipt symbol',
          oneOf: [{ type: 'integer', minimum: 0 }, { type: 'string' }],
        },
        wallet: { type: 'string', description: 'Base58 user wallet public key' },
        payer: { type: 'string', description: 'Optional separate base58 fee-payer public key' },
        receiptAmount: {
          description: 'Receipt token amount to burn in base units (positive integer or base-10 string)',
          oneOf: [{ type: 'integer', minimum: 1 }, { type: 'string', pattern: '^\\d+$' }],
        },
        claimSeed: {
          description: 'Per-user non-negative u64 claim seed (integer >= 0 or base-10 string)',
          oneOf: [{ type: 'integer', minimum: 0 }, { type: 'string', pattern: '^\\d+$' }],
        },
        priorityFeeMicroLamports: {
          type: 'integer',
          minimum: 0,
          description: 'Optional compute unit price in microlamports (default 0)',
        },
        simulate: {
          type: 'boolean',
          description: 'Run RPC simulation on the unsigned transaction (default true)',
        },
      },
      required: ['pool', 'wallet', 'receiptAmount', 'claimSeed'],
      additionalProperties: false,
    },
  },
  {
    name: 'build_instant_unstake_sol_tx',
    description:
      'Build an UNSIGNED base64 Solana transaction for instant_unstake_sol on an unwinding native SOL pool (requires idlTarget "latest"). Never signs or holds keys.',
    inputSchema: {
      type: 'object',
      properties: {
        pool: {
          description: 'Native SOL pool ID or receipt symbol (e.g. 0 or "ySOL")',
          oneOf: [{ type: 'integer', minimum: 0 }, { type: 'string' }],
        },
        wallet: {
          type: 'string',
          description: 'Base58 user wallet public key (signer and fee payer)',
        },
        receiptAmount: {
          description: 'Receipt token amount to burn in base units (positive integer or base-10 string)',
          oneOf: [{ type: 'integer', minimum: 1 }, { type: 'string', pattern: '^\\d+$' }],
        },
        minPayoutOut: {
          description: 'Minimum SOL payout in lamports (non-negative u64 integer or base-10 string)',
          oneOf: [{ type: 'integer', minimum: 0 }, { type: 'string', pattern: '^\\d+$' }],
        },
        priorityFeeMicroLamports: {
          type: 'integer',
          minimum: 0,
          description: 'Optional compute unit price in microlamports (default 0)',
        },
        simulate: {
          type: 'boolean',
          description: 'Run RPC simulation on the unsigned transaction (default true)',
        },
      },
      required: ['pool', 'wallet', 'receiptAmount', 'minPayoutOut'],
      additionalProperties: false,
    },
  },
  {
    name: 'build_instant_unstake_token_tx',
    description:
      'Build an UNSIGNED base64 Solana transaction for instant_unstake_token on an unwinding SPL token pool (requires idlTarget "latest"). Never signs or holds keys.',
    inputSchema: {
      type: 'object',
      properties: {
        pool: {
          description: 'SPL token pool ID or receipt symbol (e.g. "yUSD", "yZEC")',
          oneOf: [{ type: 'integer', minimum: 0 }, { type: 'string' }],
        },
        wallet: { type: 'string', description: 'Base58 user wallet public key' },
        payer: { type: 'string', description: 'Optional separate base58 fee-payer public key' },
        receiptAmount: {
          description: 'Receipt token amount to burn in base units (positive integer or base-10 string)',
          oneOf: [{ type: 'integer', minimum: 1 }, { type: 'string', pattern: '^\\d+$' }],
        },
        minPayoutOut: {
          description: 'Minimum underlying token payout in base units (non-negative u64 integer or base-10 string)',
          oneOf: [{ type: 'integer', minimum: 0 }, { type: 'string', pattern: '^\\d+$' }],
        },
        priorityFeeMicroLamports: {
          type: 'integer',
          minimum: 0,
          description: 'Optional compute unit price in microlamports (default 0)',
        },
        simulate: {
          type: 'boolean',
          description: 'Run RPC simulation on the unsigned transaction (default true)',
        },
      },
      required: ['pool', 'wallet', 'receiptAmount', 'minPayoutOut'],
      additionalProperties: false,
    },
  },
  {
    name: 'build_fulfill_sol_from_treasury_tx',
    description:
      'Build an UNSIGNED base64 Solana transaction for permissionless fulfill_sol_from_treasury on an unwinding native SOL pool (requires idlTarget "latest"). Never signs or holds keys.',
    inputSchema: {
      type: 'object',
      properties: {
        pool: {
          description: 'Native SOL pool ID or receipt symbol (e.g. 0 or "ySOL")',
          oneOf: [{ type: 'integer', minimum: 0 }, { type: 'string' }],
        },
        wallet: {
          type: 'string',
          description: 'Base58 permissionless caller / fee-payer public key',
        },
        nonce: {
          description: 'Legacy v1 ClaimRecord nonce (mutually exclusive with claimSeed and claimRecordAddress)',
          oneOf: [{ type: 'integer', minimum: 0 }, { type: 'string', pattern: '^\\d+$' }],
        },
        claimSeed: {
          description: 'Per-user v2 ClaimRecord seed (requires claimer; mutually exclusive with nonce and claimRecordAddress)',
          oneOf: [{ type: 'integer', minimum: 0 }, { type: 'string', pattern: '^\\d+$' }],
        },
        claimer: {
          type: 'string',
          description: 'Base58 claimer wallet public key (required when using claimSeed)',
        },
        claimRecordAddress: {
          type: 'string',
          description: 'Explicit base58 ClaimRecord PDA address (mutually exclusive with nonce and claimSeed)',
        },
        priorityFeeMicroLamports: {
          type: 'integer',
          minimum: 0,
          description: 'Optional compute unit price in microlamports (default 0)',
        },
        simulate: {
          type: 'boolean',
          description: 'Run RPC simulation on the unsigned transaction (default true)',
        },
      },
      required: ['pool', 'wallet'],
      additionalProperties: false,
    },
  },
  {
    name: 'build_fulfill_token_from_treasury_tx',
    description:
      'Build an UNSIGNED base64 Solana transaction for permissionless fulfill_token_from_treasury on an unwinding SPL token pool (requires idlTarget "latest"). Never signs or holds keys.',
    inputSchema: {
      type: 'object',
      properties: {
        pool: {
          description: 'SPL token pool ID or receipt symbol (e.g. "yUSD", "yZEC")',
          oneOf: [{ type: 'integer', minimum: 0 }, { type: 'string' }],
        },
        wallet: {
          type: 'string',
          description: 'Base58 permissionless caller / fee-payer public key',
        },
        nonce: {
          description: 'Legacy v1 ClaimRecord nonce (mutually exclusive with claimSeed and claimRecordAddress)',
          oneOf: [{ type: 'integer', minimum: 0 }, { type: 'string', pattern: '^\\d+$' }],
        },
        claimSeed: {
          description: 'Per-user v2 ClaimRecord seed (requires claimer; mutually exclusive with nonce and claimRecordAddress)',
          oneOf: [{ type: 'integer', minimum: 0 }, { type: 'string', pattern: '^\\d+$' }],
        },
        claimer: {
          type: 'string',
          description: 'Base58 claimer wallet public key (required when using claimSeed)',
        },
        claimRecordAddress: {
          type: 'string',
          description: 'Explicit base58 ClaimRecord PDA address (mutually exclusive with nonce and claimSeed)',
        },
        priorityFeeMicroLamports: {
          type: 'integer',
          minimum: 0,
          description: 'Optional compute unit price in microlamports (default 0)',
        },
        simulate: {
          type: 'boolean',
          description: 'Run RPC simulation on the unsigned transaction (default true)',
        },
      },
      required: ['pool', 'wallet'],
      additionalProperties: false,
    },
  },
]

const LATEST_BUILD_TOOL_NAMES = new Set(LATEST_BUILD_TOOL_DEFINITIONS.map((t) => t.name))

/**
 * Create a thin, zero-key MCP tool runtime wrapping `SynatraClient` + `SynatraApiClient`.
 */
export function createSynatraMcpRuntime(options = {}) {
  const {
    rpcUrl = 'https://api.devnet.solana.com',
    apiUrl: rawApiUrl,
    programAddress = SYNATRA_PROGRAM_ADDRESS,
    idlTarget = 'deployed',
    enableBuild = false,
    cacheTtlMs = 5000,
    maxRequestsPerMinute = 120,
    apiTimeoutMs = DEFAULT_API_TIMEOUT_MS,
    maxCacheEntries = MAX_CACHE_ENTRIES_DEFAULT,
    client: injectedClient = null,
    apiClient: injectedApi = null,
    getMintFn = fetchSplMint,
    nowFn = () => Date.now(),
  } = options

  if (typeof enableBuild !== 'boolean') {
    throw new TypeError('Invalid enableBuild: expected boolean')
  }
  if (
    typeof cacheTtlMs !== 'number' ||
    !Number.isSafeInteger(cacheTtlMs) ||
    cacheTtlMs < 0 ||
    cacheTtlMs > MAX_CACHE_TTL_MS
  ) {
    throw new RangeError(`Invalid cacheTtlMs: expected integer in [0, ${MAX_CACHE_TTL_MS}]`)
  }
  if (
    typeof maxRequestsPerMinute !== 'number' ||
    !Number.isSafeInteger(maxRequestsPerMinute) ||
    maxRequestsPerMinute < 1 ||
    maxRequestsPerMinute > MAX_RATE_LIMIT_PER_MIN
  ) {
    throw new RangeError(
      `Invalid maxRequestsPerMinute: expected integer in [1, ${MAX_RATE_LIMIT_PER_MIN}]`
    )
  }
  if (
    typeof apiTimeoutMs !== 'number' ||
    !Number.isSafeInteger(apiTimeoutMs) ||
    apiTimeoutMs < 1 ||
    apiTimeoutMs > MAX_API_TIMEOUT_MS
  ) {
    throw new RangeError(`Invalid apiTimeoutMs: expected integer in [1, ${MAX_API_TIMEOUT_MS}]`)
  }
  if (
    typeof maxCacheEntries !== 'number' ||
    !Number.isSafeInteger(maxCacheEntries) ||
    maxCacheEntries < 1
  ) {
    throw new RangeError('Invalid maxCacheEntries: expected positive safe integer')
  }
  if (idlTarget !== 'deployed' && idlTarget !== 'latest') {
    throw new Error(`Invalid idlTarget "${idlTarget}". Expected "deployed" or "latest".`)
  }
  if (!injectedClient) {
    validateHttpUrl(rpcUrl, 'rpcUrl')
  }

  let api = null
  if (injectedApi) {
    api = injectedApi
  } else if (rawApiUrl === '' || rawApiUrl === null) {
    api = null
  } else if (rawApiUrl === undefined) {
    if (!isNonMainnetRpcUrl(rpcUrl)) {
      api = new SynatraApiClient({ baseUrl: SYNATRA_API_URL, timeoutMs: apiTimeoutMs })
    }
  } else {
    validateHttpUrl(rawApiUrl, 'apiUrl')
    api = new SynatraApiClient({ baseUrl: rawApiUrl, timeoutMs: apiTimeoutMs })
  }

  // Never pass a keypair into SynatraClient. Pass `null` for API URL so RPC fallback never double-calls API.
  const client =
    injectedClient ||
    new SynatraClient(rpcUrl, null, null, 0, false, {
      programAddress,
      idlTarget,
      apiTimeoutMs,
    })

  const resolvedProgramKey =
    client.programPublicKey instanceof PublicKey
      ? client.programPublicKey
      : new PublicKey(client.programPublicKey || programAddress)
  const resolvedIdlTarget = client.idlTarget || idlTarget
  const resolvedGlobalKey =
    client.globalPublicKey instanceof PublicKey
      ? client.globalPublicKey
      : client.globalPublicKey
        ? new PublicKey(client.globalPublicKey)
        : getGlobalPda(resolvedProgramKey)

  const fullErrorIdl = buildFullSynatraErrorIdl(resolvedProgramKey, client.idl)

  const cache = new Map()
  const inFlight = new Map()
  let cacheGeneration = 0

  // O(1) circular ring buffer for sliding-window rate limiting
  const rateRing = new Float64Array(maxRequestsPerMinute)
  let rateHead = 0
  let rateCount = 0

  function checkRateLimit() {
    const now = nowFn()
    const cutoff = now - 60_000
    while (rateCount > 0 && rateRing[rateHead] < cutoff) {
      rateHead = (rateHead + 1) % maxRequestsPerMinute
      rateCount--
    }
    if (rateCount >= maxRequestsPerMinute) {
      throw new McpToolError(
        'RATE_LIMITED',
        `Rate limit exceeded (${maxRequestsPerMinute} requests/min)`,
        { retryable: true }
      )
    }
    const tail = (rateHead + rateCount) % maxRequestsPerMinute
    rateRing[tail] = now
    rateCount++
  }

  function pruneAndEvictCache(now) {
    for (const [k, entry] of cache.entries()) {
      if (entry.expiresAt <= now) {
        cache.delete(k)
      }
    }
    while (cache.size >= maxCacheEntries) {
      const oldestKey = cache.keys().next().value
      if (oldestKey === undefined) break
      cache.delete(oldestKey)
    }
  }

  function setCacheValue(key, value) {
    if (cacheTtlMs <= 0 || value === null || value === undefined) return
    const now = nowFn()
    if (cache.has(key)) {
      cache.delete(key)
    } else if (cache.size >= maxCacheEntries) {
      pruneAndEvictCache(now)
    }
    cache.set(key, { value, expiresAt: now + cacheTtlMs })
  }

  async function cached(key, loader) {
    if (cacheTtlMs > 0) {
      const now = nowFn()
      const hit = cache.get(key)
      if (hit) {
        if (hit.expiresAt > now) {
          cache.delete(key)
          cache.set(key, hit)
          return hit.value
        }
        cache.delete(key)
      }
    }
    if (inFlight.has(key)) {
      return inFlight.get(key)
    }
    const gen = cacheGeneration
    const promise = Promise.resolve()
      .then(() => loader())
      .then((value) => {
        if (gen === cacheGeneration) {
          setCacheValue(key, value)
        }
        return value
      })
      .finally(() => {
        if (inFlight.get(key) === promise) {
          inFlight.delete(key)
        }
      })
    inFlight.set(key, promise)
    return promise
  }

  function makeApiRequestOptions() {
    const opts = { timeoutMs: apiTimeoutMs }
    if (typeof AbortSignal?.timeout === 'function') {
      opts.signal = AbortSignal.timeout(apiTimeoutMs)
    }
    return opts
  }

  async function fetchLivePools() {
    return cached('pools:list', async () => {
      if (api !== null) {
        try {
          const list = await api.getPools(makeApiRequestOptions())
          if (Array.isArray(list)) return { source: 'api', pools: list }
        } catch {
          // Fallback to dynamic on-chain discovery via Global.count
        }
      }
      const pools =
        !Object.hasOwn(client, 'getPools') && typeof client._getPoolsFromChain === 'function'
          ? await client._getPoolsFromChain()
          : await client.getPools()
      return { source: 'rpc', pools: Array.isArray(pools) ? pools : [] }
    })
  }

  function findApiMetaByPoolId(pools, poolId) {
    if (!Array.isArray(pools)) return null
    return pools.find((p) => extractPoolIdFromMeta(p) === poolId) || null
  }

  function verifyApiPoolMetaAgainstOnChain(poolId, pool, apiMeta) {
    if (!apiMeta || typeof apiMeta !== 'object') return
    const expectedPoolAddress = getPoolPda(resolvedProgramKey, poolId).toBase58()
    const expectedReceiptMint = pubkeyString(pool.receiptToken)

    if (apiMeta.address !== undefined && apiMeta.address !== null) {
      if (typeof apiMeta.address !== 'string' || apiMeta.address !== expectedPoolAddress) {
        throw new McpToolError(
          'UPSTREAM_ERROR',
          `API metadata address mismatch for pool ${poolId}`,
          { retryable: false }
        )
      }
    }
    if (apiMeta.receiptTokenMint !== undefined && apiMeta.receiptTokenMint !== null) {
      if (
        typeof apiMeta.receiptTokenMint !== 'string' ||
        apiMeta.receiptTokenMint !== expectedReceiptMint
      ) {
        throw new McpToolError(
          'UPSTREAM_ERROR',
          `API metadata receiptTokenMint mismatch for pool ${poolId}`,
          { retryable: false }
        )
      }
    }
  }

  async function resolvePoolRef(parsedRef, rawRef) {
    if (parsedRef.kind === 'id') return { poolId: parsedRef.value, apiMeta: null }
    const { source, pools } = await fetchLivePools()
    const matches = pools.filter((p) => extractAllPoolSymbolsLower(p).includes(parsedRef.value))
    if (matches.length === 0) {
      throw new McpToolError('POOL_NOT_FOUND', `Unknown pool symbol "${rawRef}"`)
    }
    const resolvedIds = new Set()
    for (const match of matches) {
      const id = extractPoolIdFromMeta(match)
      if (id === null) {
        throw new McpToolError(
          'POOL_NOT_FOUND',
          `Pool metadata for "${rawRef}" is missing a valid numeric ID`
        )
      }
      resolvedIds.add(id)
    }
    if (resolvedIds.size > 1) {
      throw new McpToolError(
        'UPSTREAM_ERROR',
        `Ambiguous pool metadata for symbol "${rawRef}"`,
        { retryable: false }
      )
    }
    const [poolId] = resolvedIds
    return {
      poolId,
      apiMeta: source === 'api' ? matches[0] : null,
    }
  }

  function formatOnChainPool(pool, poolId, apiMeta = null) {
    return {
      poolId,
      symbol: extractPoolSymbol(apiMeta),
      poolAddress: getPoolPda(resolvedProgramKey, poolId).toBase58(),
      manager: pubkeyString(pool.manager),
      oracle: pubkeyString(pool.oracle),
      withdrawer: pubkeyString(pool.withdrawer),
      stakeToken: pubkeyString(pool.stakeToken),
      receiptToken: pubkeyString(pool.receiptToken),
      isNativeSol: pubkeyString(pool.stakeToken) === SOLANA_TOKEN_ADDRESS,
      stakeRate: pool.stakeRate,
      unstakeRate: pool.unstakeRate,
      rateScale: RATE_SCALE,
      receiptMaxSupply: String(pool.receiptMaxSupply),
      nonce: pool.nonce,
      lifecycle: pool.lifecycle,
    }
  }

  async function fetchPoolsBatch(poolIds) {
    const out = new Map()
    const missingIds = []
    const now = nowFn()
    for (const poolId of poolIds) {
      const hit = cacheTtlMs > 0 ? cache.get(`pool:${poolId}`) : null
      if (hit && hit.expiresAt > now) {
        cache.delete(`pool:${poolId}`)
        cache.set(`pool:${poolId}`, hit)
        out.set(poolId, hit.value)
      } else {
        missingIds.push(poolId)
      }
    }
    if (missingIds.length === 0) return out

    const canBatchDecode =
      !Object.hasOwn(client, 'getPool') &&
      typeof client.connection?.getMultipleAccountsInfo === 'function' &&
      typeof client.program?.coder?.accounts?.decode === 'function'

    if (canBatchDecode) {
      const pdaKeys = missingIds.map((id) => getPoolPda(resolvedProgramKey, id))
      const infos = []
      for (let i = 0; i < pdaKeys.length; i += RPC_BATCH_CHUNK_SIZE) {
        const chunk = await client.connection.getMultipleAccountsInfo(
          pdaKeys.slice(i, i + RPC_BATCH_CHUNK_SIZE)
        )
        infos.push(...chunk)
      }
      for (let i = 0; i < missingIds.length; i++) {
        const poolId = missingIds[i]
        const info = infos[i]
        if (!info || !info.owner || !info.owner.equals(resolvedProgramKey)) {
          out.set(poolId, null)
          continue
        }
        const raw = decodePoolAccountBytes(
          client.program.coder.accounts,
          resolvedIdlTarget,
          info.data
        )
        const normalized = normalizePoolAccount(raw, resolvedIdlTarget)
        setCacheValue(`pool:${poolId}`, normalized)
        out.set(poolId, normalized)
      }
      return out
    }

    const fetched = await Promise.all(
      missingIds.map(async (poolId) => [poolId, await cached(`pool:${poolId}`, () => client.getPool(poolId))])
    )
    for (const [poolId, pool] of fetched) {
      out.set(poolId, pool)
    }
    return out
  }

  async function simulateUnsignedTx(tx) {
    const vtx = toVersionedTransaction(tx)
    const commitment = client.commitment || client.connection?.commitment || 'confirmed'
    let res
    try {
      res = await client.connection.simulateTransaction(vtx, {
        sigVerify: false,
        replaceRecentBlockhash: false,
        commitment,
      })
    } catch (simErr) {
      const isSendTxError =
        simErr instanceof SendTransactionError ||
        simErr?.name === 'SendTransactionError' ||
        simErr?.code === -32002 ||
        simErr?.transactionError !== undefined ||
        (simErr?.data &&
          typeof simErr.data === 'object' &&
          ('err' in simErr.data || Array.isArray(simErr.data.logs)))
      if (!isSendTxError) {
        throw simErr
      }
      const rawLogs = Array.isArray(simErr.transactionLogs)
        ? simErr.transactionLogs
        : Array.isArray(simErr.logs)
          ? simErr.logs
          : Array.isArray(simErr.data?.logs)
            ? simErr.data.logs
            : []
      const rawErr =
        simErr.data?.err ??
        simErr.transactionError?.message ??
        simErr.transactionMessage ??
        simErr.message ??
        'Transaction simulation failed'
      const decodedProgramError = decodeIdlProgramError(fullErrorIdl, rawErr, rawLogs, {
        programAddress: resolvedProgramKey.toBase58(),
        tx: vtx,
      })
      return {
        ok: false,
        err: sanitizeStructuredValue(rawErr),
        decodedProgramError,
        unitsConsumed:
          typeof simErr.data?.unitsConsumed === 'number' ? simErr.data.unitsConsumed : null,
        logs: sanitizeSimulationLogs(rawLogs),
      }
    }

    const value = res?.value || res
    const rawLogs = Array.isArray(value?.logs) ? value.logs : []
    const rawErr = value?.err ?? null
    const decodedProgramError = rawErr
      ? decodeIdlProgramError(fullErrorIdl, rawErr, rawLogs, {
          programAddress: resolvedProgramKey.toBase58(),
          tx: vtx,
        })
      : null
    return {
      ok: rawErr === null,
      err: rawErr === null ? null : sanitizeStructuredValue(rawErr),
      decodedProgramError,
      unitsConsumed: typeof value?.unitsConsumed === 'number' ? value.unitsConsumed : null,
      logs: sanitizeSimulationLogs(rawLogs),
    }
  }

  async function finalizeUnsignedTx({ ix, payer, priorityFee, shouldSimulate }) {
    const { blockhash, lastValidBlockHeight } = await client.connection.getLatestBlockhash()
    const tx = new Transaction({ feePayer: payer, recentBlockhash: blockhash })
    if (priorityFee > 0) {
      tx.add(ComputeBudgetProgram.setComputeUnitPrice({ microLamports: priorityFee }))
    }
    tx.add(ix)

    const unsignedTransactionBase64 = tx
      .serialize({ requireAllSignatures: false, verifySignatures: false })
      .toString('base64')
    const simulation = shouldSimulate ? await simulateUnsignedTx(tx) : null
    return { blockhash, lastValidBlockHeight, unsignedTransactionBase64, simulation }
  }

  function listTools() {
    if (!enableBuild) {
      return [...READ_TOOL_DEFINITIONS]
    }
    return resolvedIdlTarget === 'latest'
      ? [...READ_TOOL_DEFINITIONS, ...BUILD_TOOL_DEFINITIONS, ...LATEST_BUILD_TOOL_DEFINITIONS]
      : [...READ_TOOL_DEFINITIONS, ...BUILD_TOOL_DEFINITIONS]
  }

  async function callTool(name, rawArgs = {}) {
    checkRateLimit()

    if ((BUILD_TOOL_NAMES.has(name) || LATEST_BUILD_TOOL_NAMES.has(name)) && !enableBuild) {
      throw new McpToolError(
        'READ_ONLY_MODE',
        `Tool "${name}" is disabled in read-only mode. Start the MCP server with --enable-build to enable unsigned transaction building.`
      )
    }
    if (LATEST_BUILD_TOOL_NAMES.has(name) && resolvedIdlTarget !== 'latest') {
      throw new McpToolError(
        'UNSUPPORTED_IDL_TARGET',
        `Tool "${name}" requires idlTarget "latest". Start the MCP server with --idl-target latest (or SYNATRA_IDL_TARGET=latest).`
      )
    }

    const asOf = new Date(nowFn()).toISOString()

    try {
      switch (name) {
        case 'list_pools': {
          assertPlainObject(rawArgs, [])
          const { source, pools } = await fetchLivePools()
          let responseSource = source
          let enrichedPools = pools
          if (source === 'api' && pools.length > 0) {
            const missingLifecycleIds = []
            const seenMissing = new Set()
            for (const entry of pools) {
              if (!entry || typeof entry !== 'object') continue
              if (entry.lifecycle !== undefined && entry.lifecycle !== null) {
                if (!POOL_LIFECYCLES.includes(entry.lifecycle)) {
                  throw new McpToolError(
                    'UPSTREAM_ERROR',
                    `API metadata has invalid lifecycle "${String(entry.lifecycle)}"`,
                    { retryable: false }
                  )
                }
                continue
              }
              const id = extractPoolIdFromMeta(entry)
              if (id !== null && !seenMissing.has(id)) {
                seenMissing.add(id)
                missingLifecycleIds.push(id)
              }
            }
            if (missingLifecycleIds.length > 0) {
              const onChainPools = await fetchPoolsBatch(missingLifecycleIds)
              let enrichedAny = false
              enrichedPools = pools.map((entry) => {
                if (!entry || typeof entry !== 'object') return entry
                if (POOL_LIFECYCLES.includes(entry.lifecycle)) return entry
                const id = extractPoolIdFromMeta(entry)
                const onChain = id !== null ? onChainPools.get(id) : null
                if (onChain && POOL_LIFECYCLES.includes(onChain.lifecycle)) {
                  enrichedAny = true
                  return { ...entry, lifecycle: onChain.lifecycle }
                }
                return entry
              })
              if (enrichedAny) {
                responseSource = 'rpc+api'
              }
            }
          }
          return {
            asOf,
            source: responseSource,
            programAddress: resolvedProgramKey.toBase58(),
            idlTarget: resolvedIdlTarget,
            count: enrichedPools.length,
            pools: enrichedPools,
          }
        }

        case 'get_pool': {
          const args = assertPlainObject(rawArgs, ['pool'])
          const poolRef = parsePoolRef(args.pool)
          const { poolId, apiMeta: resolvedMeta } = await resolvePoolRef(poolRef, args.pool)
          const [pool, livePools] = await Promise.all([
            cached(`pool:${poolId}`, () => client.getPool(poolId)),
            !resolvedMeta && api !== null
              ? fetchLivePools()
              : Promise.resolve({ source: resolvedMeta ? 'api' : 'rpc', pools: [] }),
          ])
          if (!pool) {
            throw new McpToolError('POOL_NOT_FOUND', `Pool ${poolId} not found on-chain`)
          }
          const apiMeta =
            resolvedMeta ||
            (livePools.source === 'api' ? findApiMetaByPoolId(livePools.pools, poolId) : null)
          verifyApiPoolMetaAgainstOnChain(poolId, pool, apiMeta)

          const supply = await cached(`supply:${poolId}`, () =>
            client.getCurrentSupply(pool.receiptToken)
          )
          const cap = BigInt(pool.receiptMaxSupply)
          const supplyBn = BigInt(supply)
          return {
            asOf,
            source: apiMeta ? 'rpc+api' : 'rpc',
            ...formatOnChainPool(pool, poolId, apiMeta),
            currentSupply: supplyBn.toString(),
            remainingCapacity: (cap > supplyBn ? cap - supplyBn : 0n).toString(),
            api: apiMeta,
          }
        }

        case 'get_rates': {
          const args = assertPlainObject(rawArgs, ['pool', 'stakeAmount', 'unstakeReceiptAmount'])
          const poolRef = parsePoolRef(args.pool)
          const stakeAmount =
            args.stakeAmount !== undefined ? parseU64Arg(args.stakeAmount, 'stakeAmount') : null
          const unstakeReceiptAmount =
            args.unstakeReceiptAmount !== undefined
              ? parseU64Arg(args.unstakeReceiptAmount, 'unstakeReceiptAmount')
              : null

          const { poolId } = await resolvePoolRef(poolRef, args.pool)
          const pool = await cached(`pool:${poolId}`, () => client.getPool(poolId))
          if (!pool) {
            throw new McpToolError('POOL_NOT_FOUND', `Pool ${poolId} not found on-chain`)
          }
          const result = {
            asOf,
            source: 'rpc',
            poolId,
            lifecycle: pool.lifecycle,
            stakeRate: pool.stakeRate,
            unstakeRate: pool.unstakeRate,
            rateScale: RATE_SCALE,
            stakeRateDecimal: pool.stakeRate / RATE_SCALE,
            unstakeRateDecimal: pool.unstakeRate / RATE_SCALE,
          }
          if (stakeAmount !== null) {
            const stakeRateBn = BigInt(pool.stakeRate)
            if (stakeRateBn <= 0n) {
              throw new McpToolError(
                'UPSTREAM_ERROR',
                `Pool ${poolId} has invalid on-chain stakeRate (${pool.stakeRate})`,
                { retryable: false }
              )
            }
            result.stakePreview = {
              inputAmount: stakeAmount.toString(),
              expectedReceipt: previewStake(stakeAmount, stakeRateBn).toString(),
            }
          }
          if (unstakeReceiptAmount !== null) {
            const unstakeRateBn = BigInt(pool.unstakeRate)
            if (unstakeRateBn <= 0n) {
              throw new McpToolError(
                'UPSTREAM_ERROR',
                `Pool ${poolId} has invalid on-chain unstakeRate (${pool.unstakeRate})`,
                { retryable: false }
              )
            }
            result.unstakePreview = {
              receiptAmount: unstakeReceiptAmount.toString(),
              expectedOwed: previewUnstake(unstakeReceiptAmount, unstakeRateBn).toString(),
            }
          }
          return result
        }

        case 'get_user_position': {
          const args = assertPlainObject(rawArgs, ['wallet'])
          const wallet = parsePubkey(args.wallet, 'wallet')
          const walletStr = wallet.toBase58()

          const [livePools, claimsResult] = await Promise.all([
            fetchLivePools(),
            api !== null
              ? api
                  .getUserClaims(walletStr, undefined, makeApiRequestOptions())
                  .then((data) =>
                    Array.isArray(data)
                      ? { ok: true, claims: data }
                      : { ok: false, claims: null }
                  )
                  .catch(() => ({ ok: false, claims: null }))
              : Promise.resolve({ ok: false, claims: null }),
          ])

          const seenPoolIds = new Set()
          const candidates = []
          for (const meta of livePools.pools) {
            const poolId = extractPoolIdFromMeta(meta)
            if (poolId === null || seenPoolIds.has(poolId)) continue
            seenPoolIds.add(poolId)
            candidates.push({ poolId, meta })
            if (candidates.length >= MAX_POSITION_POOLS) break
          }

          const poolMap = await fetchPoolsBatch(candidates.map((c) => c.poolId))
          const activePools = []
          for (const { poolId, meta } of candidates) {
            const pool = poolMap.get(poolId)
            if (!pool) continue
            if (livePools.source === 'api') {
              verifyApiPoolMetaAgainstOnChain(poolId, pool, meta)
            }
            activePools.push({
              poolId,
              meta,
              pool,
              receiptAta: getAta(wallet, pool.receiptToken),
            })
          }

          const balancesAndDecimals = new Array(activePools.length)
          if (typeof client.connection?.getMultipleAccountsInfo === 'function') {
            const ataKeys = activePools.map((entry) => entry.receiptAta)
            const mintKeys = []
            const mintIndexByKey = new Map()
            const cachedDecimalsByMint = new Map()
            const now = nowFn()

            for (const entry of activePools) {
              const mintStr = pubkeyString(entry.pool.receiptToken)
              const hit = cacheTtlMs > 0 ? cache.get(`mint:${mintStr}`) : null
              if (hit && hit.expiresAt > now) {
                cache.delete(`mint:${mintStr}`)
                cache.set(`mint:${mintStr}`, hit)
                cachedDecimalsByMint.set(mintStr, hit.value.decimals)
              } else if (!mintIndexByKey.has(mintStr)) {
                mintIndexByKey.set(mintStr, ataKeys.length + mintKeys.length)
                mintKeys.push(
                  entry.pool.receiptToken instanceof PublicKey
                    ? entry.pool.receiptToken
                    : new PublicKey(mintStr)
                )
              }
            }

            const allKeys = [...ataKeys, ...mintKeys]
            const infos = []
            for (let i = 0; i < allKeys.length; i += RPC_BATCH_CHUNK_SIZE) {
              const chunk = await client.connection.getMultipleAccountsInfo(
                allKeys.slice(i, i + RPC_BATCH_CHUNK_SIZE)
              )
              infos.push(...chunk)
            }

            for (const [mintStr, idx] of mintIndexByKey.entries()) {
              const mintInfo = infos[idx]
              if (mintInfo) {
                const parsedMint = parseSplMintAccount(mintInfo)
                setCacheValue(`mint:${mintStr}`, { decimals: parsedMint.decimals })
                cachedDecimalsByMint.set(mintStr, parsedMint.decimals)
              } else {
                cachedDecimalsByMint.set(mintStr, null)
              }
            }

            for (let i = 0; i < activePools.length; i++) {
              const entry = activePools[i]
              const ataInfo = infos[i]
              const mintKey =
                entry.pool.receiptToken instanceof PublicKey
                  ? entry.pool.receiptToken
                  : new PublicKey(pubkeyString(entry.pool.receiptToken))
              const balance = ataInfo
                ? parseSplTokenAccountAmount(ataInfo, wallet, mintKey)
                : 0n
              const decimals = cachedDecimalsByMint.get(mintKey.toBase58()) ?? null
              balancesAndDecimals[i] = { balance, decimals }
            }
          } else {
            const fetched = await Promise.all(
              activePools.map(async ({ pool, receiptAta }) => {
                try {
                  const bal = await client.connection.getTokenAccountBalance(receiptAta)
                  return {
                    balance: BigInt(bal.value.amount),
                    decimals: bal.value.decimals,
                  }
                } catch (err) {
                  const isMissing =
                    isMissingTokenAccountError(err) ||
                    err?.name === 'TokenAccountNotFoundError' ||
                    /TokenAccountNotFoundError/i.test(String(err?.message ?? ''))
                  if (!isMissing) throw err
                  try {
                    const mint = await cached(`mint:${pubkeyString(pool.receiptToken)}`, () =>
                      getMintFn(client.connection, pool.receiptToken)
                    )
                    return {
                      balance: 0n,
                      decimals: typeof mint?.decimals === 'number' ? mint.decimals : null,
                    }
                  } catch (mintErr) {
                    const isMintMissing =
                      isMissingTokenAccountError(mintErr) ||
                      mintErr?.name === 'TokenAccountNotFoundError' ||
                      /TokenAccountNotFoundError/i.test(String(mintErr?.message ?? ''))
                    if (!isMintMissing) throw mintErr
                    return { balance: 0n, decimals: null }
                  }
                }
              })
            )
            for (let i = 0; i < fetched.length; i++) {
              balancesAndDecimals[i] = fetched[i]
            }
          }

          const claimList = claimsResult.ok ? claimsResult.claims : null
          const positions = activePools.map(({ poolId, meta, pool, receiptAta }, i) => {
            const { balance, decimals } = balancesAndDecimals[i]
            const unstakeRateBn = BigInt(pool.unstakeRate)
            let redeemableUnderlying = '0'
            if (balance > 0n) {
              redeemableUnderlying =
                unstakeRateBn > 0n ? previewUnstake(balance, unstakeRateBn).toString() : null
            }

            let openClaimsCount = null
            let totalClaimsCount = null
            if (claimList !== null) {
              const poolClaims = claimList.filter((c) => extractClaimPoolId(c) === poolId)
              openClaimsCount = poolClaims.filter((c) => !c.fulfilled).length
              totalClaimsCount = poolClaims.length
            }

            return {
              poolId,
              symbol: extractPoolSymbol(meta),
              lifecycle: pool.lifecycle,
              receiptToken: pubkeyString(pool.receiptToken),
              receiptAta: receiptAta.toBase58(),
              balance: balance.toString(),
              decimals,
              unstakeRate: pool.unstakeRate,
              rateScale: RATE_SCALE,
              redeemableUnderlying,
              openClaimsCount,
              totalClaimsCount,
            }
          })

          const out = {
            asOf,
            source: claimsResult.ok ? 'rpc+api' : 'rpc',
            wallet: walletStr,
            positions,
          }
          if (!claimsResult.ok) {
            out.claimsUnavailable = true
          }
          return out
        }

        case 'get_pending_claims': {
          const args = assertPlainObject(rawArgs, ['wallet', 'pool', 'includeFulfilled'])
          const wallet = parsePubkey(args.wallet, 'wallet')
          const includeFulfilled = parseOptionalBoolean(
            args.includeFulfilled,
            'includeFulfilled',
            false
          )
          const poolRef = args.pool !== undefined ? parsePoolRef(args.pool) : null

          if (api === null) {
            throw new McpToolError(
              'API_DISABLED',
              'Pending claims require Synatra API, which is disabled in this runtime',
              { retryable: false }
            )
          }

          const query = includeFulfilled ? undefined : { fulfilled: false }
          const reqOpts = makeApiRequestOptions()
          const walletStr = wallet.toBase58()
          let claims
          if (poolRef !== null) {
            const { poolId } = await resolvePoolRef(poolRef, args.pool)
            claims = await api.getPoolUserClaims(poolId, walletStr, query, reqOpts)
          } else {
            claims = await api.getUserClaims(walletStr, query, reqOpts)
          }
          const list = Array.isArray(claims) ? claims : []
          const filtered = includeFulfilled ? list : list.filter((c) => !c.fulfilled)
          return {
            asOf,
            source: 'api',
            wallet: walletStr,
            includeFulfilled,
            count: filtered.length,
            payoutNote:
              'Synatra unstake claims are fulfilled asynchronously by the protocol; no user claim transaction is required.',
            claims: filtered,
          }
        }

        case 'get_pool_config': {
          const args = assertPlainObject(rawArgs, ['pool'])
          const poolRef = parsePoolRef(args.pool)
          const { poolId, apiMeta: resolvedMeta } = await resolvePoolRef(poolRef, args.pool)
          const [pool, livePools] = await Promise.all([
            cached(`pool:${poolId}`, () => client.getPool(poolId)),
            !resolvedMeta && api !== null
              ? fetchLivePools()
              : Promise.resolve({ source: resolvedMeta ? 'api' : 'rpc', pools: [] }),
          ])
          if (!pool) {
            throw new McpToolError('POOL_NOT_FOUND', `Pool ${poolId} not found on-chain`)
          }
          const apiMeta =
            resolvedMeta ||
            (livePools.source === 'api' ? findApiMetaByPoolId(livePools.pools, poolId) : null)
          verifyApiPoolMetaAgainstOnChain(poolId, pool, apiMeta)

          return {
            asOf,
            source: apiMeta ? 'rpc+api' : 'rpc',
            programAddress: resolvedProgramKey.toBase58(),
            idlTarget: resolvedIdlTarget,
            globalAddress: resolvedGlobalKey.toBase58(),
            ...formatOnChainPool(pool, poolId, apiMeta),
          }
        }

        case 'build_stake_tx': {
          const args = assertPlainObject(rawArgs, [
            'pool',
            'wallet',
            'payer',
            'amount',
            'priorityFeeMicroLamports',
            'simulate',
          ])
          const poolRef = parsePoolRef(args.pool)
          const wallet = parsePubkey(args.wallet, 'wallet')
          const payer = args.payer !== undefined ? parsePubkey(args.payer, 'payer') : wallet
          const amount = parseU64Arg(args.amount, 'amount')
          const priorityFee =
            args.priorityFeeMicroLamports !== undefined
              ? parseNonNegativeSafeInt(args.priorityFeeMicroLamports, 'priorityFeeMicroLamports', 10_000_000)
              : 0
          const shouldSimulate = parseOptionalBoolean(args.simulate, 'simulate', true)

          const { poolId, apiMeta } = await resolvePoolRef(poolRef, args.pool)

          // Fresh pool read (no stale cache)
          const pool = await client.getPool(poolId)
          if (!pool) {
            throw new McpToolError('POOL_NOT_FOUND', `Pool ${poolId} not found on-chain`)
          }
          if (apiMeta) {
            verifyApiPoolMetaAgainstOnChain(poolId, pool, apiMeta)
          }
          const stakeRateBn = BigInt(pool.stakeRate)
          if (stakeRateBn <= 0n) {
            throw new McpToolError(
              'UPSTREAM_ERROR',
              `Pool ${poolId} has invalid on-chain stakeRate (${pool.stakeRate})`,
              { retryable: false }
            )
          }
          const expectedReceipt = previewStake(amount, stakeRateBn)
          if (expectedReceipt === 0n) {
            throw new McpToolError(
              'INVALID_ARGUMENT',
              'Stake amount is too small: expected receipt amount rounds down to 0'
            )
          }

          const ix = await client.buildStakeInstruction(poolId, amount, {
            userPublicKey: wallet,
            payerPublicKey: payer,
            pool,
          })
          const { blockhash, lastValidBlockHeight, unsignedTransactionBase64, simulation } =
            await finalizeUnsignedTx({ ix, payer, priorityFee, shouldSimulate })
          const stakeToken = pubkeyString(pool.stakeToken)
          const isSol = stakeToken === SOLANA_TOKEN_ADDRESS

          return {
            asOf,
            unsigned: true,
            signed: false,
            instructionName: isSol ? 'stake_sol' : 'stake_token',
            poolId,
            poolAddress: getPoolPda(resolvedProgramKey, poolId).toBase58(),
            stakeToken,
            receiptToken: pubkeyString(pool.receiptToken),
            manager: pubkeyString(pool.manager),
            oracle: pubkeyString(pool.oracle),
            withdrawer: pubkeyString(pool.withdrawer),
            lifecycle: pool.lifecycle,
            programAddress: resolvedProgramKey.toBase58(),
            idlTarget: resolvedIdlTarget,
            wallet: wallet.toBase58(),
            payer: payer.toBase58(),
            amount: amount.toString(),
            expectedReceipt: expectedReceipt.toString(),
            blockhash,
            lastValidBlockHeight,
            unsignedTransactionBase64,
            simulation,
          }
        }

        case 'build_unstake_tx': {
          const args = assertPlainObject(rawArgs, [
            'pool',
            'wallet',
            'payer',
            'receiptAmount',
            'priorityFeeMicroLamports',
            'simulate',
          ])
          const poolRef = parsePoolRef(args.pool)
          const wallet = parsePubkey(args.wallet, 'wallet')
          const payer = args.payer !== undefined ? parsePubkey(args.payer, 'payer') : wallet
          const receiptAmount = parseU64Arg(args.receiptAmount, 'receiptAmount')
          const priorityFee =
            args.priorityFeeMicroLamports !== undefined
              ? parseNonNegativeSafeInt(args.priorityFeeMicroLamports, 'priorityFeeMicroLamports', 10_000_000)
              : 0
          const shouldSimulate = parseOptionalBoolean(args.simulate, 'simulate', true)

          const { poolId, apiMeta } = await resolvePoolRef(poolRef, args.pool)

          // Fresh pool read so `pool.nonce` is current for the ClaimRecord PDA
          const pool = await client.getPool(poolId)
          if (!pool) {
            throw new McpToolError('POOL_NOT_FOUND', `Pool ${poolId} not found on-chain`)
          }
          if (apiMeta) {
            verifyApiPoolMetaAgainstOnChain(poolId, pool, apiMeta)
          }
          const unstakeRateBn = BigInt(pool.unstakeRate)
          if (unstakeRateBn <= 0n) {
            throw new McpToolError(
              'UPSTREAM_ERROR',
              `Pool ${poolId} has invalid on-chain unstakeRate (${pool.unstakeRate})`,
              { retryable: false }
            )
          }
          const expectedOwed = previewUnstake(receiptAmount, unstakeRateBn)
          if (expectedOwed === 0n) {
            throw new McpToolError(
              'INVALID_ARGUMENT',
              'Unstake amount is too small: expected payout amount rounds down to 0'
            )
          }

          const ix = await client.buildUnstakeInstruction(poolId, receiptAmount, {
            userPublicKey: wallet,
            payerPublicKey: payer,
            pool,
          })
          const { blockhash, lastValidBlockHeight, unsignedTransactionBase64, simulation } =
            await finalizeUnsignedTx({ ix, payer, priorityFee, shouldSimulate })
          const claimRecordAddress = getClaimRecordPda(
            resolvedProgramKey,
            poolId,
            pool.nonce
          ).toBase58()

          return {
            asOf,
            unsigned: true,
            signed: false,
            instructionName: 'unstake',
            poolId,
            poolAddress: getPoolPda(resolvedProgramKey, poolId).toBase58(),
            stakeToken: pubkeyString(pool.stakeToken),
            receiptToken: pubkeyString(pool.receiptToken),
            manager: pubkeyString(pool.manager),
            oracle: pubkeyString(pool.oracle),
            withdrawer: pubkeyString(pool.withdrawer),
            lifecycle: pool.lifecycle,
            programAddress: resolvedProgramKey.toBase58(),
            idlTarget: resolvedIdlTarget,
            wallet: wallet.toBase58(),
            payer: payer.toBase58(),
            receiptAmount: receiptAmount.toString(),
            nonce: pool.nonce,
            nonceWarning:
              'Pool nonce is shared across all users of this pool; if another unstake lands before this transaction confirms, pool.nonce advances and this ClaimRecord PDA becomes stale.',
            claimRecordAddress,
            expectedOwed: expectedOwed.toString(),
            payoutNote:
              'Unstaking burns receipt tokens and opens a ClaimRecord; payout is fulfilled later by the protocol.',
            blockhash,
            lastValidBlockHeight,
            unsignedTransactionBase64,
            simulation,
          }
        }

        case 'build_unstake_v2_tx': {
          const args = assertPlainObject(rawArgs, [
            'pool',
            'wallet',
            'payer',
            'receiptAmount',
            'claimSeed',
            'priorityFeeMicroLamports',
            'simulate',
          ])
          const poolRef = parsePoolRef(args.pool)
          const wallet = parsePubkey(args.wallet, 'wallet')
          const payer = args.payer !== undefined ? parsePubkey(args.payer, 'payer') : wallet
          const receiptAmount = parseU64Arg(args.receiptAmount, 'receiptAmount')
          const claimSeed = parseNonNegativeU64Arg(args.claimSeed, 'claimSeed')
          const priorityFee =
            args.priorityFeeMicroLamports !== undefined
              ? parseNonNegativeSafeInt(args.priorityFeeMicroLamports, 'priorityFeeMicroLamports', 10_000_000)
              : 0
          const shouldSimulate = parseOptionalBoolean(args.simulate, 'simulate', true)

          const { poolId, apiMeta } = await resolvePoolRef(poolRef, args.pool)
          const pool = await client.getPool(poolId)
          if (!pool) {
            throw new McpToolError('POOL_NOT_FOUND', `Pool ${poolId} not found on-chain`)
          }
          if (apiMeta) {
            verifyApiPoolMetaAgainstOnChain(poolId, pool, apiMeta)
          }
          const unstakeRateBn = BigInt(pool.unstakeRate)
          if (unstakeRateBn <= 0n) {
            throw new McpToolError(
              'UPSTREAM_ERROR',
              `Pool ${poolId} has invalid on-chain unstakeRate (${pool.unstakeRate})`,
              { retryable: false }
            )
          }
          const expectedOwed = previewUnstake(receiptAmount, unstakeRateBn)
          if (expectedOwed === 0n) {
            throw new McpToolError(
              'INVALID_ARGUMENT',
              'Unstake amount is too small: expected payout amount rounds down to 0'
            )
          }

          const ix = await client.buildUnstakeV2Instruction(poolId, receiptAmount, claimSeed, {
            userPublicKey: wallet,
            payerPublicKey: payer,
            pool,
          })
          const { blockhash, lastValidBlockHeight, unsignedTransactionBase64, simulation } =
            await finalizeUnsignedTx({ ix, payer, priorityFee, shouldSimulate })
          const claimRecordAddress = getClaimRecordV2Pda(
            resolvedProgramKey,
            poolId,
            wallet,
            claimSeed
          ).toBase58()

          return {
            asOf,
            unsigned: true,
            signed: false,
            instructionName: 'unstake_v2',
            poolId,
            poolAddress: getPoolPda(resolvedProgramKey, poolId).toBase58(),
            stakeToken: pubkeyString(pool.stakeToken),
            receiptToken: pubkeyString(pool.receiptToken),
            manager: pubkeyString(pool.manager),
            oracle: pubkeyString(pool.oracle),
            withdrawer: pubkeyString(pool.withdrawer),
            lifecycle: pool.lifecycle,
            programAddress: resolvedProgramKey.toBase58(),
            idlTarget: resolvedIdlTarget,
            wallet: wallet.toBase58(),
            payer: payer.toBase58(),
            receiptAmount: receiptAmount.toString(),
            claimSeed: claimSeed.toString(),
            claimRecordAddress,
            expectedOwed: expectedOwed.toString(),
            payoutNote:
              'Unstaking burns receipt tokens and opens a per-user ClaimRecord v2 PDA; payout is fulfilled later by the protocol or from treasury during unwind.',
            blockhash,
            lastValidBlockHeight,
            unsignedTransactionBase64,
            simulation,
          }
        }

        case 'build_instant_unstake_sol_tx': {
          const args = assertPlainObject(rawArgs, [
            'pool',
            'wallet',
            'receiptAmount',
            'minPayoutOut',
            'priorityFeeMicroLamports',
            'simulate',
          ])
          const poolRef = parsePoolRef(args.pool)
          const wallet = parsePubkey(args.wallet, 'wallet')
          const receiptAmount = parseU64Arg(args.receiptAmount, 'receiptAmount')
          const minPayoutOut = parseNonNegativeU64Arg(args.minPayoutOut, 'minPayoutOut')
          const priorityFee =
            args.priorityFeeMicroLamports !== undefined
              ? parseNonNegativeSafeInt(args.priorityFeeMicroLamports, 'priorityFeeMicroLamports', 10_000_000)
              : 0
          const shouldSimulate = parseOptionalBoolean(args.simulate, 'simulate', true)

          const { poolId, apiMeta } = await resolvePoolRef(poolRef, args.pool)
          const pool = await client.getPool(poolId)
          if (!pool) {
            throw new McpToolError('POOL_NOT_FOUND', `Pool ${poolId} not found on-chain`)
          }
          if (apiMeta) {
            verifyApiPoolMetaAgainstOnChain(poolId, pool, apiMeta)
          }
          const stakeToken = pubkeyString(pool.stakeToken)
          if (stakeToken !== SOLANA_TOKEN_ADDRESS) {
            throw new McpToolError(
              'INVALID_ARGUMENT',
              `Pool ${poolId} is an SPL token pool; use build_instant_unstake_token_tx instead`
            )
          }
          const unstakeRateBn = BigInt(pool.unstakeRate)
          if (unstakeRateBn <= 0n) {
            throw new McpToolError(
              'UPSTREAM_ERROR',
              `Pool ${poolId} has invalid on-chain unstakeRate (${pool.unstakeRate})`,
              { retryable: false }
            )
          }
          const expectedPayout = previewUnstake(receiptAmount, unstakeRateBn)
          if (expectedPayout === 0n) {
            throw new McpToolError(
              'INVALID_ARGUMENT',
              'Unstake amount is too small: expected payout amount rounds down to 0'
            )
          }

          const ix = await client.buildInstantUnstakeSolInstruction(
            poolId,
            receiptAmount,
            minPayoutOut,
            { userPublicKey: wallet, pool }
          )
          const { blockhash, lastValidBlockHeight, unsignedTransactionBase64, simulation } =
            await finalizeUnsignedTx({ ix, payer: wallet, priorityFee, shouldSimulate })

          return {
            asOf,
            unsigned: true,
            signed: false,
            instructionName: 'instant_unstake_sol',
            poolId,
            poolAddress: getPoolPda(resolvedProgramKey, poolId).toBase58(),
            stakeToken,
            receiptToken: pubkeyString(pool.receiptToken),
            manager: pubkeyString(pool.manager),
            oracle: pubkeyString(pool.oracle),
            withdrawer: pubkeyString(pool.withdrawer),
            lifecycle: pool.lifecycle,
            programAddress: resolvedProgramKey.toBase58(),
            idlTarget: resolvedIdlTarget,
            wallet: wallet.toBase58(),
            payer: wallet.toBase58(),
            receiptAmount: receiptAmount.toString(),
            minPayoutOut: minPayoutOut.toString(),
            expectedPayout: expectedPayout.toString(),
            blockhash,
            lastValidBlockHeight,
            unsignedTransactionBase64,
            simulation,
          }
        }

        case 'build_instant_unstake_token_tx': {
          const args = assertPlainObject(rawArgs, [
            'pool',
            'wallet',
            'payer',
            'receiptAmount',
            'minPayoutOut',
            'priorityFeeMicroLamports',
            'simulate',
          ])
          const poolRef = parsePoolRef(args.pool)
          const wallet = parsePubkey(args.wallet, 'wallet')
          const payer = args.payer !== undefined ? parsePubkey(args.payer, 'payer') : wallet
          const receiptAmount = parseU64Arg(args.receiptAmount, 'receiptAmount')
          const minPayoutOut = parseNonNegativeU64Arg(args.minPayoutOut, 'minPayoutOut')
          const priorityFee =
            args.priorityFeeMicroLamports !== undefined
              ? parseNonNegativeSafeInt(args.priorityFeeMicroLamports, 'priorityFeeMicroLamports', 10_000_000)
              : 0
          const shouldSimulate = parseOptionalBoolean(args.simulate, 'simulate', true)

          const { poolId, apiMeta } = await resolvePoolRef(poolRef, args.pool)
          const pool = await client.getPool(poolId)
          if (!pool) {
            throw new McpToolError('POOL_NOT_FOUND', `Pool ${poolId} not found on-chain`)
          }
          if (apiMeta) {
            verifyApiPoolMetaAgainstOnChain(poolId, pool, apiMeta)
          }
          const stakeToken = pubkeyString(pool.stakeToken)
          if (stakeToken === SOLANA_TOKEN_ADDRESS) {
            throw new McpToolError(
              'INVALID_ARGUMENT',
              `Pool ${poolId} is a native SOL pool; use build_instant_unstake_sol_tx instead`
            )
          }
          const unstakeRateBn = BigInt(pool.unstakeRate)
          if (unstakeRateBn <= 0n) {
            throw new McpToolError(
              'UPSTREAM_ERROR',
              `Pool ${poolId} has invalid on-chain unstakeRate (${pool.unstakeRate})`,
              { retryable: false }
            )
          }
          const expectedPayout = previewUnstake(receiptAmount, unstakeRateBn)
          if (expectedPayout === 0n) {
            throw new McpToolError(
              'INVALID_ARGUMENT',
              'Unstake amount is too small: expected payout amount rounds down to 0'
            )
          }

          const ix = await client.buildInstantUnstakeTokenInstruction(
            poolId,
            receiptAmount,
            minPayoutOut,
            { userPublicKey: wallet, payerPublicKey: payer, pool }
          )
          const { blockhash, lastValidBlockHeight, unsignedTransactionBase64, simulation } =
            await finalizeUnsignedTx({ ix, payer, priorityFee, shouldSimulate })

          return {
            asOf,
            unsigned: true,
            signed: false,
            instructionName: 'instant_unstake_token',
            poolId,
            poolAddress: getPoolPda(resolvedProgramKey, poolId).toBase58(),
            stakeToken,
            receiptToken: pubkeyString(pool.receiptToken),
            manager: pubkeyString(pool.manager),
            oracle: pubkeyString(pool.oracle),
            withdrawer: pubkeyString(pool.withdrawer),
            lifecycle: pool.lifecycle,
            programAddress: resolvedProgramKey.toBase58(),
            idlTarget: resolvedIdlTarget,
            wallet: wallet.toBase58(),
            payer: payer.toBase58(),
            receiptAmount: receiptAmount.toString(),
            minPayoutOut: minPayoutOut.toString(),
            expectedPayout: expectedPayout.toString(),
            blockhash,
            lastValidBlockHeight,
            unsignedTransactionBase64,
            simulation,
          }
        }

        case 'build_fulfill_sol_from_treasury_tx': {
          const args = assertPlainObject(rawArgs, [
            'pool',
            'wallet',
            'nonce',
            'claimSeed',
            'claimer',
            'claimRecordAddress',
            'priorityFeeMicroLamports',
            'simulate',
          ])
          const poolRef = parsePoolRef(args.pool)
          const wallet = parsePubkey(args.wallet, 'wallet')
          const target = parseTreasuryClaimTargetArgs(args)
          const priorityFee =
            args.priorityFeeMicroLamports !== undefined
              ? parseNonNegativeSafeInt(args.priorityFeeMicroLamports, 'priorityFeeMicroLamports', 10_000_000)
              : 0
          const shouldSimulate = parseOptionalBoolean(args.simulate, 'simulate', true)

          const { poolId, apiMeta } = await resolvePoolRef(poolRef, args.pool)
          const pool = await client.getPool(poolId)
          if (!pool) {
            throw new McpToolError('POOL_NOT_FOUND', `Pool ${poolId} not found on-chain`)
          }
          if (apiMeta) {
            verifyApiPoolMetaAgainstOnChain(poolId, pool, apiMeta)
          }
          const stakeToken = pubkeyString(pool.stakeToken)
          if (stakeToken !== SOLANA_TOKEN_ADDRESS) {
            throw new McpToolError(
              'INVALID_ARGUMENT',
              `Pool ${poolId} is an SPL token pool; use build_fulfill_token_from_treasury_tx instead`
            )
          }

          const ixOpts = { userPublicKey: wallet, pool }
          if (target.kind === 'seed') {
            ixOpts.claimSeed = target.claimSeed
            ixOpts.claimer = target.claimer
          } else if (target.kind === 'address') {
            ixOpts.claimRecordAddress = target.claimRecordAddress
          }
          const ix = await client.buildFulfillSolFromTreasuryInstruction(
            poolId,
            target.kind === 'nonce' ? target.nonce : null,
            ixOpts
          )
          const { blockhash, lastValidBlockHeight, unsignedTransactionBase64, simulation } =
            await finalizeUnsignedTx({ ix, payer: wallet, priorityFee, shouldSimulate })

          return {
            asOf,
            unsigned: true,
            signed: false,
            instructionName: 'fulfill_sol_from_treasury',
            poolId,
            poolAddress: getPoolPda(resolvedProgramKey, poolId).toBase58(),
            stakeToken,
            receiptToken: pubkeyString(pool.receiptToken),
            manager: pubkeyString(pool.manager),
            oracle: pubkeyString(pool.oracle),
            withdrawer: pubkeyString(pool.withdrawer),
            lifecycle: pool.lifecycle,
            programAddress: resolvedProgramKey.toBase58(),
            idlTarget: resolvedIdlTarget,
            wallet: wallet.toBase58(),
            payer: wallet.toBase58(),
            claimRecordAddress: ix.keys[2].pubkey.toBase58(),
            claimer: ix.keys[3].pubkey.toBase58(),
            ...(target.kind === 'nonce' ? { nonce: target.nonce.toString() } : {}),
            ...(target.kind === 'seed' ? { claimSeed: target.claimSeed.toString() } : {}),
            blockhash,
            lastValidBlockHeight,
            unsignedTransactionBase64,
            simulation,
          }
        }

        case 'build_fulfill_token_from_treasury_tx': {
          const args = assertPlainObject(rawArgs, [
            'pool',
            'wallet',
            'nonce',
            'claimSeed',
            'claimer',
            'claimRecordAddress',
            'priorityFeeMicroLamports',
            'simulate',
          ])
          const poolRef = parsePoolRef(args.pool)
          const wallet = parsePubkey(args.wallet, 'wallet')
          const target = parseTreasuryClaimTargetArgs(args)
          const priorityFee =
            args.priorityFeeMicroLamports !== undefined
              ? parseNonNegativeSafeInt(args.priorityFeeMicroLamports, 'priorityFeeMicroLamports', 10_000_000)
              : 0
          const shouldSimulate = parseOptionalBoolean(args.simulate, 'simulate', true)

          const { poolId, apiMeta } = await resolvePoolRef(poolRef, args.pool)
          const pool = await client.getPool(poolId)
          if (!pool) {
            throw new McpToolError('POOL_NOT_FOUND', `Pool ${poolId} not found on-chain`)
          }
          if (apiMeta) {
            verifyApiPoolMetaAgainstOnChain(poolId, pool, apiMeta)
          }
          const stakeToken = pubkeyString(pool.stakeToken)
          if (stakeToken === SOLANA_TOKEN_ADDRESS) {
            throw new McpToolError(
              'INVALID_ARGUMENT',
              `Pool ${poolId} is a native SOL pool; use build_fulfill_sol_from_treasury_tx instead`
            )
          }

          const ixOpts = { userPublicKey: wallet, pool }
          if (target.kind === 'seed') {
            ixOpts.claimSeed = target.claimSeed
            ixOpts.claimer = target.claimer
          } else if (target.kind === 'address') {
            ixOpts.claimRecordAddress = target.claimRecordAddress
          }
          const ix = await client.buildFulfillTokenFromTreasuryInstruction(
            poolId,
            target.kind === 'nonce' ? target.nonce : null,
            ixOpts
          )
          const { blockhash, lastValidBlockHeight, unsignedTransactionBase64, simulation } =
            await finalizeUnsignedTx({ ix, payer: wallet, priorityFee, shouldSimulate })

          return {
            asOf,
            unsigned: true,
            signed: false,
            instructionName: 'fulfill_token_from_treasury',
            poolId,
            poolAddress: getPoolPda(resolvedProgramKey, poolId).toBase58(),
            stakeToken,
            receiptToken: pubkeyString(pool.receiptToken),
            manager: pubkeyString(pool.manager),
            oracle: pubkeyString(pool.oracle),
            withdrawer: pubkeyString(pool.withdrawer),
            lifecycle: pool.lifecycle,
            programAddress: resolvedProgramKey.toBase58(),
            idlTarget: resolvedIdlTarget,
            wallet: wallet.toBase58(),
            payer: wallet.toBase58(),
            claimRecordAddress: ix.keys[2].pubkey.toBase58(),
            claimer: ix.keys[4].pubkey.toBase58(),
            ...(target.kind === 'nonce' ? { nonce: target.nonce.toString() } : {}),
            ...(target.kind === 'seed' ? { claimSeed: target.claimSeed.toString() } : {}),
            blockhash,
            lastValidBlockHeight,
            unsignedTransactionBase64,
            simulation,
          }
        }

        case 'simulate_tx': {
          const args = assertPlainObject(rawArgs, ['unsignedTransactionBase64'])
          const b64 = args.unsignedTransactionBase64
          if (
            typeof b64 !== 'string' ||
            b64.length === 0 ||
            b64.length > MAX_TX_BASE64_LEN ||
            b64.length % 4 !== 0 ||
            !STRICT_BASE64_RE.test(b64)
          ) {
            throw new McpToolError(
              'INVALID_ARGUMENT',
              `Invalid unsignedTransactionBase64: expected canonical base64 string within ${MAX_TX_WIRE_BYTES} wire bytes`
            )
          }
          const bytes = Buffer.from(b64, 'base64')
          if (
            bytes.length === 0 ||
            bytes.length > MAX_TX_WIRE_BYTES ||
            bytes.toString('base64') !== b64
          ) {
            throw new McpToolError(
              'INVALID_ARGUMENT',
              `Invalid unsignedTransactionBase64: expected canonical base64 payload <= ${MAX_TX_WIRE_BYTES} bytes`
            )
          }
          let vtx
          try {
            vtx = VersionedTransaction.deserialize(bytes)
            if (vtx.serialize().length !== bytes.length) {
              throw new Error('trailing bytes')
            }
          } catch {
            throw new McpToolError(
              'INVALID_ARGUMENT',
              'Invalid unsignedTransactionBase64: could not deserialize Solana Transaction'
            )
          }
          if (
            !Array.isArray(vtx.signatures) ||
            vtx.signatures.length === 0 ||
            vtx.signatures.some((sig) => sig.some((byte) => byte !== 0))
          ) {
            throw new McpToolError(
              'INVALID_ARGUMENT',
              'simulate_tx only accepts unsigned transactions (all signature slots must be empty)'
            )
          }
          const staticKeys = vtx.message?.staticAccountKeys || []
          const compiledIxs = vtx.message?.compiledInstructions || []
          const targetsSynatra = compiledIxs.some((ix) => {
            const pid = staticKeys[ix.programIdIndex]
            return pid instanceof PublicKey && pid.equals(resolvedProgramKey)
          })
          if (!targetsSynatra) {
            throw new McpToolError(
              'INVALID_ARGUMENT',
              `simulate_tx only simulates transactions targeting Synatra program ${resolvedProgramKey.toBase58()}`
            )
          }
          const simulation = await simulateUnsignedTx(vtx)
          return { asOf, ...simulation }
        }

        default:
          throw new McpToolError('UNKNOWN_TOOL', `Unknown tool "${name}"`)
      }
    } catch (err) {
      if (err instanceof McpToolError) throw err
      throw new McpToolError('UPSTREAM_ERROR', sanitizeErrorMessage(err?.message || err), {
        retryable: true,
      })
    }
  }

  return {
    enableBuild,
    listTools,
    callTool,
    clearCache: () => {
      cacheGeneration++
      cache.clear()
      inFlight.clear()
    },
  }
}
