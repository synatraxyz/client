import { ADMIN_IDLS } from './src/idls-admin.js'
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  JUPITER_V6_ALLOWED_PROGRAMS,
  PublicKey,
  RATE_SCALE,
  SOLANA_TOKEN_ADDRESS,
  SYNATRA_API_URL,
  SYNATRA_PROGRAM_ADDRESS,
  SynatraCore,
  SystemProgram,
  TOKEN_PROGRAM_ID,
  U64_MAX,
  WRAPPED_SOL_MINT,
  asPublicKey,
  decodePoolAccountBytes,
  getAta,
  getClaimRecordPda,
  getGlobalPda,
  getPda,
  getPoolPda,
  isMissingTokenAccountError,
  isPlainObject,
  normalizeClaimRecordAccount,
  normalizePoolAccount,
  parseNonNegativeU64,
  parsePositiveU64,
  previewStake,
  previewUnstake,
  toExactU64,
} from './src/core.js'

export { resolveIdl } from './src/resolve-idl.js'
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
  toExactU64,
}

// Require the full IDL layout and expose only this view, including for slices of larger buffers.
function decodeAccount(coder, name, data) {
  if (!ArrayBuffer.isView(data) || Object.prototype.toString.call(data) !== '[object Uint8Array]') {
    throw new TypeError('Expected Uint8Array account data')
  }
  const size = coder.size(name)
  if (data.byteLength < size) {
    throw new RangeError(`${name} account requires at least ${size} bytes, got ${data.byteLength}`)
  }
  return coder.decode(name, data.subarray(0, size))
}

function isNumericLikeObject(value) {
  return (
    value !== null &&
    typeof value === 'object' &&
    typeof value.toString === 'function' &&
    value.toString !== Object.prototype.toString &&
    /^-?\d+$/.test(value.toString(10))
  )
}

function normalizeProtocolState(state) {
  if (typeof state === 'string') {
    switch (state) {
      case 'Active':
      case 'Frozen':
      case 'Unwind':
        return state
      default:
        throw new Error(`Invalid Global.state variant: ${state}`)
    }
  }
  if (state && typeof state === 'object') {
    if ('active' in state || 'Active' in state) return 'Active'
    if ('frozen' in state || 'Frozen' in state) return 'Frozen'
    if ('unwind' in state || 'Unwind' in state) return 'Unwind'
  }
  throw new Error('Invalid Global.state variant')
}

function normalizeGlobalAccount(global) {
  const normalized = { ...global, count: toExactU64(global.count) }
  if (normalized.state !== undefined) {
    normalized.state = normalizeProtocolState(normalized.state)
  }
  return normalized
}

/**
 * Full-featured Synatra admin/manager/oracle/withdrawer client (uses full IDL; supports both
 * unsigned instruction building for external signers and direct RPC signing).
 */
export class SynatraAdminClient extends SynatraCore {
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
    const normalized = typeof options === 'string' ? { programAddress: options } : options || {}
    super(rpcUrl, userKeypair, synatraApiUrl, priorityFeeMicroLamports, enableLogging, {
      ...normalized,
      surface: 'admin',
      idlMap: ADMIN_IDLS,
    })
  }

  _requireMethod(methodName) {
    const fn = this.program.methods?.[methodName]
    if (!fn) {
      const hint =
        this.idlTarget === 'deployed'
          ? ' Pass { idlTarget: "latest" } to target undeployed main instructions.'
          : ' Pass { idlTarget: "deployed" } to target deployed mainnet instructions.'
      throw new Error(
        `Instruction "${methodName}" is not available on IDL target "${this.idlTarget}".${hint}`
      )
    }
    return fn
  }

  decodeGlobalAccount(data) {
    return normalizeGlobalAccount(decodeAccount(this.program.coder.accounts, 'global', data))
  }

  decodePoolAccount(data) {
    return normalizePoolAccount(
      decodePoolAccountBytes(this.program.coder.accounts, this.idlTarget, data),
      this.idlTarget
    )
  }

  decodeClaimRecordAccount(data) {
    return normalizeClaimRecordAccount(decodeAccount(this.program.coder.accounts, 'claimRecord', data))
  }

  /**
   * @returns {Promise<Object>}
   */
  async getGlobal() {
    return normalizeGlobalAccount(await this.program.account.global.fetch(this.globalPublicKey))
  }

  /**
   * @param {number} poolId
   * @returns {Promise<number|string>}
   */
  async getPoolBalance(poolId) {
    const pool = await this.getPool(poolId)
    if (!pool) throw new Error('Pool not found')
    const poolPublicKey = this._getPoolPublicKey(poolId)
    if (pool.stakeToken.toString() === SOLANA_TOKEN_ADDRESS) {
      return toExactU64(await this.connection.getBalance(poolPublicKey))
    }
    const poolAta = this._getAta(poolPublicKey, pool.stakeToken)
    try {
      const balance = await this.connection.getTokenAccountBalance(poolAta)
      return toExactU64(balance.value.amount)
    } catch (err) {
      if (isMissingTokenAccountError(err)) return 0
      throw err
    }
  }

  /**
   * @param {number|bigint|string} poolId
   * @returns {Promise<number|string>}
   */
  async getWithdrawableSol(poolId) {
    this._validatePoolId(poolId)
    const poolPublicKey = this._getPoolPublicKey(poolId)
    const accountInfo = await this.connection.getAccountInfo(poolPublicKey)
    if (!accountInfo) throw new Error('Pool account not found')
    if (!accountInfo.owner || !accountInfo.owner.equals(this.programPublicKey)) {
      throw new Error('Invalid pool account owner')
    }
    const decoded = decodePoolAccountBytes(
      this.program.coder.accounts,
      this.idlTarget,
      accountInfo.data
    )
    if (decoded.stakeToken.toBase58() !== SOLANA_TOKEN_ADDRESS) {
      throw new Error('Pool is not a native SOL pool')
    }
    const rentExempt = await this.connection.getMinimumBalanceForRentExemption(
      accountInfo.data.length
    )
    const lamports = BigInt(accountInfo.lamports)
    const rent = BigInt(rentExempt)
    return toExactU64(lamports > rent ? lamports - rent : 0n)
  }

  async _sendInstruction(ix, { signer, wallet }) {
    const instructions = this.priorityFeeMicroLamports > 0 ? [this._addPriorityFee(), ix] : [ix]
    return this._sendAndConfirmInstructions(instructions, { payerKey: signer, wallet })
  }

  _resolveAdminSigner(opts = {}, { allowManager = false, preferManager = false } = {}) {
    if (opts?.payer !== undefined && opts?.payer !== null) {
      throw new Error(
        'opts.payer is not supported: admin instructions do not have a separate payer account'
      )
    }
    const override = allowManager
      ? preferManager
        ? (opts?.manager ?? opts?.signer)
        : (opts?.signer ?? opts?.manager)
      : opts?.signer
    return this._validateWallet(override)
  }

  _validateClaimRecord(record, poolId, nonce) {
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
    if (record.nonce !== undefined && record.nonce !== null) {
      const expectedNonce = parseNonNegativeU64(nonce, 'nonce')
      const recordNonce = parseNonNegativeU64(record.nonce, 'claimRecord.nonce')
      if (recordNonce !== expectedNonce) {
        throw new Error(
          `Claim record nonce mismatch: claimRecord.nonce (${recordNonce}) does not match nonce (${expectedNonce})`
        )
      }
    }
  }

  _normalizeOptions(opts, label = 'opts') {
    if (opts === undefined || opts === null) return {}
    if (!isPlainObject(opts)) {
      throw new TypeError(`${label} must be a plain object`)
    }
    return opts
  }

  _resolveFromTreasury(opts) {
    const resolvedOpts = this._normalizeOptions(opts, 'opts')
    if (!Object.hasOwn(resolvedOpts, 'fromTreasury') || resolvedOpts.fromTreasury === undefined) {
      return false
    }
    if (typeof resolvedOpts.fromTreasury !== 'boolean') {
      throw new TypeError('opts.fromTreasury must be a boolean')
    }
    return resolvedOpts.fromTreasury
  }

  async buildInitializeInstruction(
    adminPublicKey,
    count,
    allowPublicPoolCreation = false,
    opts = {}
  ) {
    let resolvedCount = 0n
    let resolvedFlag = false
    let resolvedOpts = {}
    if (
      arguments.length <= 2 &&
      (count === undefined ||
        (count !== null &&
          typeof count === 'object' &&
          !Array.isArray(count) &&
          !isNumericLikeObject(count)))
    ) {
      resolvedOpts = count || {}
    } else {
      if (
        arguments.length === 3 &&
        allowPublicPoolCreation !== null &&
        typeof allowPublicPoolCreation === 'object' &&
        !Array.isArray(allowPublicPoolCreation)
      ) {
        resolvedFlag = false
        resolvedOpts = allowPublicPoolCreation
      } else {
        resolvedFlag = allowPublicPoolCreation
        resolvedOpts = opts
      }
      resolvedCount = parseNonNegativeU64(count, 'count')
    }
    const signer = this._resolveAdminSigner(resolvedOpts)
    const admin = asPublicKey(adminPublicKey, 'adminPublicKey')
    if (admin.equals(PublicKey.default)) {
      throw new Error('adminPublicKey cannot be the default public key')
    }
    if (typeof resolvedFlag !== 'boolean') {
      throw new Error('allowPublicPoolCreation must be a boolean')
    }
    if (resolvedFlag === true) {
      throw new Error(
        'allowPublicPoolCreation=true is no longer supported by the on-chain initialize instruction'
      )
    }
    if (resolvedCount !== 0n) {
      throw new Error('count is not supported (on-chain count starts at 0)')
    }
    return this._requireMethod('initialize')(admin)
      .accounts({
        signer,
        global: this.globalPublicKey,
        systemProgram: SystemProgram.programId,
      })
      .instruction()
  }

  async initialize(adminPublicKey, count, allowPublicPoolCreation = false) {
    const ctx = this._snapshotSigningContext()
    const ix =
      arguments.length <= 1
        ? await this.buildInitializeInstruction(adminPublicKey, { signer: ctx.signer })
        : await this.buildInitializeInstruction(
            adminPublicKey,
            count,
            allowPublicPoolCreation,
            { signer: ctx.signer }
          )
    return this._sendInstruction(ix, ctx)
  }

  async buildCreatePoolInstruction(params, opts = {}) {
    const signer = this._resolveAdminSigner(opts)
    if (!params || typeof params !== 'object') {
      throw new TypeError('params must be an object')
    }
    const {
      manager,
      oracle,
      withdrawer,
      stakeToken,
      receiptToken,
      stakeRate,
      unstakeRate,
      receiptMaxSupply,
      nonce = 0,
      poolId,
    } = params
    if (poolId === null) {
      throw new Error('Invalid pool ID: poolId cannot be null')
    }
    const rawPoolId = poolId !== undefined ? poolId : (await this.getGlobal()).count
    this._validatePoolId(rawPoolId)
    const resolvedPoolId = parseNonNegativeU64(rawPoolId, 'poolId')
    const managerKey = asPublicKey(manager, 'manager')
    if (managerKey.equals(PublicKey.default)) {
      throw new Error('manager cannot be the default public key')
    }
    const receiptTokenKey = asPublicKey(receiptToken, 'receiptToken')
    if (receiptTokenKey.equals(PublicKey.default)) {
      throw new Error('receiptToken cannot be the default public key')
    }

    let stakeTokenKey
    let stakeTokenAccount = null
    if (
      stakeToken === null ||
      stakeToken === undefined ||
      (typeof stakeToken === 'string' && stakeToken.trim().toUpperCase() === 'SOL')
    ) {
      stakeTokenKey = new PublicKey(SOLANA_TOKEN_ADDRESS)
      stakeTokenAccount = null
    } else {
      stakeTokenKey = asPublicKey(stakeToken, 'stakeToken')
      if (stakeTokenKey.equals(PublicKey.default)) {
        throw new Error('stakeToken cannot be the default public key')
      }
      if (stakeTokenKey.toBase58() === WRAPPED_SOL_MINT) {
        throw new Error(
          `Ambiguous Wrapped SOL mint (${WRAPPED_SOL_MINT}); pass SOLANA_TOKEN_ADDRESS for native SOL pools`
        )
      }
      stakeTokenAccount =
        stakeTokenKey.toBase58() === SOLANA_TOKEN_ADDRESS ? null : stakeTokenKey
    }

    const parsedStakeRate = parsePositiveU64(stakeRate, 'stakeRate')
    const parsedUnstakeRate = parsePositiveU64(unstakeRate, 'unstakeRate')
    const parsedReceiptMaxSupply = parseNonNegativeU64(receiptMaxSupply, 'receiptMaxSupply')
    const parsedNonce = parseNonNegativeU64(nonce, 'nonce')
    const poolPublicKey = this._getPoolPublicKey(resolvedPoolId)

    if (stakeTokenKey.equals(receiptTokenKey)) {
      throw new Error('stakeToken cannot equal receiptToken')
    }
    if (parsedNonce === U64_MAX) {
      throw new Error('nonce cannot be u64::MAX (claim counter exhausted)')
    }
    if (parsedNonce !== 0n) {
      throw new Error('nonce is not supported (new pools always start at nonce 0)')
    }
    const oracleKey =
      oracle === undefined || oracle === null ? null : asPublicKey(oracle, 'oracle')
    if (oracleKey && oracleKey.equals(PublicKey.default)) {
      throw new Error('oracle cannot be the default public key; pass null or omit to leave unset')
    }
    const withdrawerKey =
      withdrawer === undefined || withdrawer === null
        ? null
        : asPublicKey(withdrawer, 'withdrawer')
    if (withdrawerKey && withdrawerKey.equals(PublicKey.default)) {
      throw new Error(
        'withdrawer cannot be the default public key; pass null or omit to leave unset'
      )
    }

    return this._requireMethod('createPool')(
      managerKey,
      this._toBn(parsedStakeRate),
      this._toBn(parsedUnstakeRate),
      this._toBn(parsedReceiptMaxSupply),
      oracleKey,
      withdrawerKey
    )
      .accounts({
        signer,
        global: this.globalPublicKey,
        pool: poolPublicKey,
        stakeToken: stakeTokenAccount,
        receiptToken: receiptTokenKey,
        tokenProgram: TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      })
      .instruction()
  }

  async createPool(params) {
    const ctx = this._snapshotSigningContext()
    const ix = await this.buildCreatePoolInstruction(params, { signer: ctx.signer })
    return this._sendInstruction(ix, ctx)
  }

  async buildSetRatesInstruction(poolId, stakeRate, unstakeRate, opts = {}) {
    this._validatePoolId(poolId)
    if (opts?.pool) this._assertPoolIdMatches(opts.pool, poolId)
    const signer = this._resolveAdminSigner(opts, { allowManager: true })
    const parsedStakeRate = parsePositiveU64(stakeRate, 'stakeRate')
    const parsedUnstakeRate = parsePositiveU64(unstakeRate, 'unstakeRate')
    return this._requireMethod('setRates')(
      this._toBn(parsedStakeRate),
      this._toBn(parsedUnstakeRate)
    )
      .accounts({
        signer,
        global: this.globalPublicKey,
        pool: this._getPoolPublicKey(poolId),
      })
      .instruction()
  }

  async setRates(poolId, stakeRate, unstakeRate) {
    const ctx = this._snapshotSigningContext()
    const ix = await this.buildSetRatesInstruction(poolId, stakeRate, unstakeRate, {
      signer: ctx.signer,
    })
    return this._sendInstruction(ix, ctx)
  }

  async buildSetMaxSupplyInstruction(poolId, newMaxSupply, opts = {}) {
    this._validatePoolId(poolId)
    if (opts?.pool) this._assertPoolIdMatches(opts.pool, poolId)
    const signer = this._resolveAdminSigner(opts, { allowManager: true })
    const parsedMaxSupply = parseNonNegativeU64(newMaxSupply, 'newMaxSupply')
    return this._requireMethod('setMaxSupply')(this._toBn(parsedMaxSupply))
      .accounts({
        signer,
        global: this.globalPublicKey,
        pool: this._getPoolPublicKey(poolId),
      })
      .instruction()
  }

  async setMaxSupply(poolId, newMaxSupply) {
    const ctx = this._snapshotSigningContext()
    const ix = await this.buildSetMaxSupplyInstruction(poolId, newMaxSupply, {
      signer: ctx.signer,
    })
    return this._sendInstruction(ix, ctx)
  }

  async buildFulfillSolInstruction(poolId, nonce, opts = {}) {
    const resolvedOpts = this._normalizeOptions(opts, 'opts')
    this._validatePoolId(poolId)
    const parsedNonce = parseNonNegativeU64(nonce, 'nonce')
    const fromTreasury = this._resolveFromTreasury(resolvedOpts)
    const signer = this._resolveAdminSigner(resolvedOpts, { allowManager: true })
    if (resolvedOpts.pool) {
      this._assertPoolIdMatches(resolvedOpts.pool, poolId)
      const { isNativeSol } = this._normalizePoolMints(resolvedOpts.pool, {
        requireStakeToken: true,
        requireReceiptToken: false,
      })
      if (!isNativeSol) {
        throw new Error('Pool type mismatch: fulfillSol requires a native SOL pool')
      }
    }
    const poolPublicKey = this._getPoolPublicKey(poolId)
    const claimRecordPublicKey = this._getClaimRecordPublicKey(poolId, parsedNonce)
    const record = resolvedOpts.claimRecord || (await this.getClaimRecord(poolId, parsedNonce))
    this._validateClaimRecord(record, poolId, parsedNonce)
    const claimer = asPublicKey(record.claimer, 'claimer')
    if (claimer.equals(PublicKey.default)) {
      throw new Error('claimer cannot be the default public key')
    }
    return this._requireMethod('fulfillSol')(fromTreasury)
      .accounts({
        signer,
        global: this.globalPublicKey,
        pool: poolPublicKey,
        claimRecord: claimRecordPublicKey,
        claimer,
        systemProgram: SystemProgram.programId,
      })
      .instruction()
  }

  async fulfillSol(poolId, nonce, opts = {}) {
    const resolvedOpts = this._normalizeOptions(opts, 'opts')
    const fromTreasury = this._resolveFromTreasury(resolvedOpts)
    const ctx = this._snapshotSigningContext()
    const ix = await this.buildFulfillSolInstruction(poolId, nonce, {
      signer: ctx.signer,
      fromTreasury,
    })
    return this._sendInstruction(ix, ctx)
  }

  async buildFulfillTokenInstruction(poolId, nonce, opts = {}) {
    const resolvedOpts = this._normalizeOptions(opts, 'opts')
    this._validatePoolId(poolId)
    const parsedNonce = parseNonNegativeU64(nonce, 'nonce')
    const fromTreasury = this._resolveFromTreasury(resolvedOpts)
    const signer = this._resolveAdminSigner(resolvedOpts, { allowManager: true })
    const [pool, record] = await Promise.all([
      resolvedOpts.pool ? Promise.resolve(resolvedOpts.pool) : this.getPool(poolId),
      resolvedOpts.claimRecord
        ? Promise.resolve(resolvedOpts.claimRecord)
        : this.getClaimRecord(poolId, parsedNonce),
    ])
    if (!pool) throw new Error('Pool not found')
    this._assertPoolIdMatches(pool, poolId)
    const { stakeToken, isNativeSol } = this._normalizePoolMints(pool, {
      requireStakeToken: true,
      requireReceiptToken: false,
    })
    if (isNativeSol) {
      throw new Error('Pool type mismatch: fulfillToken requires an SPL token pool')
    }
    this._validateClaimRecord(record, poolId, parsedNonce)

    const poolPublicKey = this._getPoolPublicKey(poolId)
    const claimRecordPublicKey = this._getClaimRecordPublicKey(poolId, parsedNonce)
    const claimer = asPublicKey(record.claimer, 'claimer')
    if (claimer.equals(PublicKey.default)) {
      throw new Error('claimer cannot be the default public key')
    }

    const sourceOwner = fromTreasury ? poolPublicKey : signer
    return this._requireMethod('fulfillToken')(fromTreasury)
      .accounts({
        signer,
        global: this.globalPublicKey,
        pool: poolPublicKey,
        claimRecord: claimRecordPublicKey,
        stakeToken,
        claimer,
        sourceStakeAta: this._getAta(sourceOwner, stakeToken),
        claimerStakeAta: this._getAta(claimer, stakeToken),
        associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
        tokenProgram: TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      })
      .instruction()
  }

  async fulfillToken(poolId, nonce, opts = {}) {
    const resolvedOpts = this._normalizeOptions(opts, 'opts')
    const fromTreasury = this._resolveFromTreasury(resolvedOpts)
    const ctx = this._snapshotSigningContext()
    const ix = await this.buildFulfillTokenInstruction(poolId, nonce, {
      signer: ctx.signer,
      fromTreasury,
    })
    return this._sendInstruction(ix, ctx)
  }

  async buildFulfillInstruction(poolId, nonce, opts = {}) {
    const resolvedOpts = this._normalizeOptions(opts, 'opts')
    this._validatePoolId(poolId)
    const fromTreasury = this._resolveFromTreasury(resolvedOpts)
    const pool = resolvedOpts.pool || (await this.getPool(poolId))
    if (!pool) throw new Error('Pool not found')
    this._assertPoolIdMatches(pool, poolId)
    const { isNativeSol } = this._normalizePoolMints(pool, {
      requireStakeToken: true,
      requireReceiptToken: false,
    })
    if (isNativeSol) {
      return this.buildFulfillSolInstruction(poolId, nonce, { ...resolvedOpts, pool, fromTreasury })
    }
    return this.buildFulfillTokenInstruction(poolId, nonce, { ...resolvedOpts, pool, fromTreasury })
  }

  async fulfill(poolId, nonce, opts = {}) {
    const resolvedOpts = this._normalizeOptions(opts, 'opts')
    const fromTreasury = this._resolveFromTreasury(resolvedOpts)
    const ctx = this._snapshotSigningContext()
    const ix = await this.buildFulfillInstruction(poolId, nonce, {
      signer: ctx.signer,
      fromTreasury,
    })
    return this._sendInstruction(ix, ctx)
  }

  async buildWithdrawSolInstruction(poolId, amount, destination, opts = {}) {
    this._validatePoolId(poolId)
    const parsedAmount = parsePositiveU64(amount, 'amount')
    const manager = this._resolveAdminSigner(opts, { allowManager: true, preferManager: true })
    const destinationKey = asPublicKey(destination, 'destination')
    if (destinationKey.equals(PublicKey.default)) {
      throw new Error('destination cannot be the default public key')
    }
    return this._requireMethod('withdrawSol')(this._toBn(parsedAmount))
      .accounts({
        signer: manager,
        global: this.globalPublicKey,
        pool: this._getPoolPublicKey(poolId),
        destination: destinationKey,
      })
      .instruction()
  }

  async withdrawSol(poolId, amount, destination) {
    const ctx = this._snapshotSigningContext()
    const ix = await this.buildWithdrawSolInstruction(poolId, amount, destination, {
      manager: ctx.signer,
    })
    return this._sendInstruction(ix, ctx)
  }

  async buildWithdrawTokenInstruction(poolId, amount, tokenMint, destination, opts = {}) {
    this._validatePoolId(poolId)
    const parsedAmount = parsePositiveU64(amount, 'amount')
    const manager = this._resolveAdminSigner(opts, { allowManager: true, preferManager: true })
    const poolPublicKey = this._getPoolPublicKey(poolId)
    const tokenPublicKey = asPublicKey(tokenMint, 'tokenMint')
    if (tokenPublicKey.equals(PublicKey.default)) {
      throw new Error('tokenMint cannot be the default public key')
    }
    if (tokenPublicKey.toBase58() === SOLANA_TOKEN_ADDRESS) {
      throw new Error(
        'tokenMint cannot be SOLANA_TOKEN_ADDRESS in withdrawToken; use withdrawSol instead'
      )
    }
    const destinationPublicKey = asPublicKey(destination, 'destination')
    if (destinationPublicKey.equals(PublicKey.default)) {
      throw new Error('destination cannot be the default public key')
    }
    return this._requireMethod('withdrawToken')(this._toBn(parsedAmount))
      .accounts({
        signer: manager,
        global: this.globalPublicKey,
        pool: poolPublicKey,
        token: tokenPublicKey,
        destination: destinationPublicKey,
        poolAta: this._getAta(poolPublicKey, tokenPublicKey),
        destinationAta: this._getAta(destinationPublicKey, tokenPublicKey),
        associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
        tokenProgram: TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      })
      .instruction()
  }

  async withdrawToken(poolId, amount, tokenMint, destination) {
    const ctx = this._snapshotSigningContext()
    const ix = await this.buildWithdrawTokenInstruction(poolId, amount, tokenMint, destination, {
      manager: ctx.signer,
    })
    return this._sendInstruction(ix, ctx)
  }

  async buildWithdrawInstruction(poolId, amount, destination, opts = {}) {
    this._validatePoolId(poolId)
    const pool = opts.pool || (await this.getPool(poolId))
    if (!pool) throw new Error('Pool not found')
    this._assertPoolIdMatches(pool, poolId)
    const { stakeToken, isNativeSol } = this._normalizePoolMints(pool, {
      requireStakeToken: true,
      requireReceiptToken: false,
    })
    if (isNativeSol) {
      return this.buildWithdrawSolInstruction(poolId, amount, destination, opts)
    }
    return this.buildWithdrawTokenInstruction(poolId, amount, stakeToken, destination, opts)
  }

  async withdraw(poolId, amount, destination) {
    const ctx = this._snapshotSigningContext()
    const ix = await this.buildWithdrawInstruction(poolId, amount, destination, {
      manager: ctx.signer,
    })
    return this._sendInstruction(ix, ctx)
  }

  async buildSetUnwindAuthorityInstruction(unwindAuthorityPublicKey, opts = {}) {
    const signer = this._resolveAdminSigner(opts)
    const unwindAuthority = asPublicKey(unwindAuthorityPublicKey, 'unwindAuthorityPublicKey')
    if (unwindAuthority.equals(PublicKey.default)) {
      throw new Error('unwindAuthorityPublicKey cannot be the default public key')
    }
    return this._requireMethod('setUnwindAuthority')(unwindAuthority)
      .accounts({
        signer,
        global: this.globalPublicKey,
      })
      .instruction()
  }

  async setUnwindAuthority(unwindAuthorityPublicKey) {
    const ctx = this._snapshotSigningContext()
    const ix = await this.buildSetUnwindAuthorityInstruction(unwindAuthorityPublicKey, {
      signer: ctx.signer,
    })
    return this._sendInstruction(ix, ctx)
  }

  async buildProposeAdminInstruction(newAdminPublicKey = null, opts = {}) {
    const signer = this._resolveAdminSigner(opts)
    const newAdmin =
      newAdminPublicKey === null || newAdminPublicKey === undefined
        ? null
        : asPublicKey(newAdminPublicKey, 'newAdminPublicKey')
    if (newAdmin && newAdmin.equals(PublicKey.default)) {
      throw new Error(
        'newAdminPublicKey cannot be the default public key; pass null or omit to cancel'
      )
    }
    return this._requireMethod('proposeAdmin')(newAdmin)
      .accounts({
        signer,
        global: this.globalPublicKey,
      })
      .instruction()
  }

  async proposeAdmin(newAdminPublicKey = null) {
    const ctx = this._snapshotSigningContext()
    const ix = await this.buildProposeAdminInstruction(newAdminPublicKey, {
      signer: ctx.signer,
    })
    return this._sendInstruction(ix, ctx)
  }

  async buildAcceptAdminInstruction(opts = {}) {
    const signer = this._resolveAdminSigner(opts)
    return this._requireMethod('acceptAdmin')()
      .accounts({
        signer,
        global: this.globalPublicKey,
      })
      .instruction()
  }

  async acceptAdmin() {
    const ctx = this._snapshotSigningContext()
    const ix = await this.buildAcceptAdminInstruction({ signer: ctx.signer })
    return this._sendInstruction(ix, ctx)
  }

  async buildSetManagerInstruction(poolId, newManagerPublicKey, opts = {}) {
    this._validatePoolId(poolId)
    if (opts?.pool) this._assertPoolIdMatches(opts.pool, poolId)
    const signer = this._resolveAdminSigner(opts, { allowManager: true })
    const newManager = asPublicKey(newManagerPublicKey, 'newManagerPublicKey')
    if (newManager.equals(PublicKey.default)) {
      throw new Error('newManagerPublicKey cannot be the default public key')
    }
    return this._requireMethod('setManager')(newManager)
      .accounts({
        signer,
        global: this.globalPublicKey,
        pool: this._getPoolPublicKey(poolId),
      })
      .instruction()
  }

  async setManager(poolId, newManagerPublicKey) {
    const ctx = this._snapshotSigningContext()
    const ix = await this.buildSetManagerInstruction(poolId, newManagerPublicKey, {
      signer: ctx.signer,
    })
    return this._sendInstruction(ix, ctx)
  }

  async buildSetOracleInstruction(poolId, newOraclePublicKey = null, opts = {}) {
    this._validatePoolId(poolId)
    if (opts?.pool) this._assertPoolIdMatches(opts.pool, poolId)
    const signer = this._resolveAdminSigner(opts, { allowManager: true })
    const newOracle =
      newOraclePublicKey === null || newOraclePublicKey === undefined
        ? null
        : asPublicKey(newOraclePublicKey, 'newOraclePublicKey')
    if (newOracle && newOracle.equals(PublicKey.default)) {
      throw new Error(
        'newOraclePublicKey cannot be the default public key; pass null or omit to clear'
      )
    }
    return this._requireMethod('setOracle')(newOracle)
      .accounts({
        signer,
        global: this.globalPublicKey,
        pool: this._getPoolPublicKey(poolId),
      })
      .instruction()
  }

  async setOracle(poolId, newOraclePublicKey = null) {
    const ctx = this._snapshotSigningContext()
    const ix = await this.buildSetOracleInstruction(poolId, newOraclePublicKey, {
      signer: ctx.signer,
    })
    return this._sendInstruction(ix, ctx)
  }

  async buildSetWithdrawerInstruction(poolId, newWithdrawerPublicKey = null, opts = {}) {
    this._validatePoolId(poolId)
    if (opts?.pool) this._assertPoolIdMatches(opts.pool, poolId)
    const signer = this._resolveAdminSigner(opts, { allowManager: true })
    const newWithdrawer =
      newWithdrawerPublicKey === null || newWithdrawerPublicKey === undefined
        ? null
        : asPublicKey(newWithdrawerPublicKey, 'newWithdrawerPublicKey')
    if (newWithdrawer && newWithdrawer.equals(PublicKey.default)) {
      throw new Error(
        'newWithdrawerPublicKey cannot be the default public key; pass null or omit to clear'
      )
    }
    return this._requireMethod('setWithdrawer')(newWithdrawer)
      .accounts({
        signer,
        global: this.globalPublicKey,
        pool: this._getPoolPublicKey(poolId),
      })
      .instruction()
  }

  async setWithdrawer(poolId, newWithdrawerPublicKey = null) {
    const ctx = this._snapshotSigningContext()
    const ix = await this.buildSetWithdrawerInstruction(poolId, newWithdrawerPublicKey, {
      signer: ctx.signer,
    })
    return this._sendInstruction(ix, ctx)
  }

  async buildFreezeInstruction(poolId = null, opts = {}) {
    const hasPool = poolId !== null && poolId !== undefined
    if (hasPool) {
      this._validatePoolId(poolId)
      if (opts?.pool) this._assertPoolIdMatches(opts.pool, poolId)
    }
    const signer = this._resolveAdminSigner(opts, { allowManager: hasPool })
    return this._requireMethod('freeze')()
      .accounts({
        signer,
        global: this.globalPublicKey,
        pool: hasPool ? this._getPoolPublicKey(poolId) : null,
      })
      .instruction()
  }

  async freeze(poolId = null) {
    const ctx = this._snapshotSigningContext()
    const ix = await this.buildFreezeInstruction(poolId, { signer: ctx.signer })
    return this._sendInstruction(ix, ctx)
  }

  async buildUnfreezeInstruction(poolId = null, opts = {}) {
    const hasPool = poolId !== null && poolId !== undefined
    if (hasPool) {
      this._validatePoolId(poolId)
      if (opts?.pool) this._assertPoolIdMatches(opts.pool, poolId)
    }
    const signer = this._resolveAdminSigner(opts)
    return this._requireMethod('unfreeze')()
      .accounts({
        signer,
        global: this.globalPublicKey,
        pool: hasPool ? this._getPoolPublicKey(poolId) : null,
      })
      .instruction()
  }

  async unfreeze(poolId = null) {
    const ctx = this._snapshotSigningContext()
    const ix = await this.buildUnfreezeInstruction(poolId, { signer: ctx.signer })
    return this._sendInstruction(ix, ctx)
  }

  async buildUnwindInstruction(opts = {}) {
    const signer = this._resolveAdminSigner(opts)
    return this._requireMethod('unwind')()
      .accounts({
        signer,
        global: this.globalPublicKey,
      })
      .instruction()
  }

  async unwind() {
    const ctx = this._snapshotSigningContext()
    const ix = await this.buildUnwindInstruction({ signer: ctx.signer })
    return this._sendInstruction(ix, ctx)
  }
}
