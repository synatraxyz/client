import { Buffer } from 'buffer'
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
  asPublicKey,
  decodePoolAccountBytes,
  getAta,
  getClaimRecordPda,
  getGlobalPda,
  getPda,
  getPoolPda,
  isMissingTokenAccountError,
  normalizeClaimRecordAccount,
  normalizePoolAccount,
  parseNonNegativeU64,
  parsePositiveU64,
  previewStake,
  previewUnstake,
  toExactU64,
  toSafeU64,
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

// Anchor verifies the discriminator, but can accept a partial trailing u64.
// Require the full IDL layout and expose only this view, including for slices of larger buffers.
function decodeAccount(coder, name, data) {
  if (!ArrayBuffer.isView(data) || Object.prototype.toString.call(data) !== '[object Uint8Array]') {
    throw new TypeError('Expected Uint8Array account data')
  }
  const size = coder.size(name)
  if (data.byteLength < size) {
    throw new RangeError(`${name} account requires at least ${size} bytes, got ${data.byteLength}`)
  }
  return coder.decode(name, Buffer.from(data.buffer, data.byteOffset, size))
}

function normalizeGlobalAccount(global) {
  return { ...global, count: toExactU64(global.count) }
}

/**
 * Full-featured Synatra admin/manager/oracle client (uses full IDL; supports both
 * unsigned instruction building for multisig/Observatory proposals and direct RPC signing).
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
      throw new Error(
        `Instruction "${methodName}" is not available on IDL target "${this.idlTarget}". Pass { idlTarget: "latest" } to target undeployed main instructions.`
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

  _withOptionalGlobalRemaining(builder, opts) {
    if (opts?.includeGlobal === undefined || opts?.includeGlobal === false) {
      return builder
    }
    if (opts.includeGlobal !== true) {
      throw new TypeError('opts.includeGlobal must be a boolean')
    }
    if (this.idlTarget === 'deployed') {
      throw new Error(
        'opts.includeGlobal is not supported on IDL target "deployed". Pass { idlTarget: "latest" } to authorize via trailing Global PDA.'
      )
    }
    return builder.remainingAccounts([
      { pubkey: this.globalPublicKey, isSigner: false, isWritable: false },
    ])
  }

  async buildInitializeInstruction(adminPublicKey, count, allowPublicPoolCreation = false, opts = {}) {
    let resolvedFlag = allowPublicPoolCreation
    let resolvedOpts = opts
    if (
      arguments.length === 3 &&
      allowPublicPoolCreation !== null &&
      typeof allowPublicPoolCreation === 'object' &&
      !Array.isArray(allowPublicPoolCreation)
    ) {
      resolvedFlag = false
      resolvedOpts = allowPublicPoolCreation
    }
    const signer = this._resolveAdminSigner(resolvedOpts)
    const admin = asPublicKey(adminPublicKey, 'adminPublicKey')
    if (admin.equals(PublicKey.default)) {
      throw new Error('adminPublicKey cannot be the default public key')
    }
    const parsedCount = parseNonNegativeU64(count, 'count')
    if (typeof resolvedFlag !== 'boolean') {
      throw new Error('allowPublicPoolCreation must be a boolean')
    }
    const call =
      this.idlTarget === 'deployed'
        ? this._requireMethod('initialize')(admin, this._toBn(parsedCount), resolvedFlag)
        : this._requireMethod('initialize')(admin, this._toBn(parsedCount))
    return call
      .accounts({
        signer,
        global: this.globalPublicKey,
        systemProgram: SystemProgram.programId,
      })
      .instruction()
  }

  async initialize(adminPublicKey, count, allowPublicPoolCreation = false) {
    const ctx = this._snapshotSigningContext()
    const ix = await this.buildInitializeInstruction(adminPublicKey, count, allowPublicPoolCreation, {
      signer: ctx.signer,
    })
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
    const resolvedPoolId = toSafeU64(
      poolId !== undefined ? poolId : (await this.getGlobal()).count,
      'poolId'
    )
    this._validatePoolId(resolvedPoolId)
    const managerKey = asPublicKey(manager, 'manager')
    if (managerKey.equals(PublicKey.default)) {
      throw new Error('manager cannot be the default public key')
    }
    const stakeTokenKey = asPublicKey(stakeToken, 'stakeToken')
    if (stakeTokenKey.equals(PublicKey.default)) {
      throw new Error('stakeToken cannot be the default public key')
    }
    const receiptTokenKey = asPublicKey(receiptToken, 'receiptToken')
    if (receiptTokenKey.equals(PublicKey.default)) {
      throw new Error('receiptToken cannot be the default public key')
    }
    const parsedStakeRate = parsePositiveU64(stakeRate, 'stakeRate')
    const parsedUnstakeRate = parsePositiveU64(unstakeRate, 'unstakeRate')
    const parsedReceiptMaxSupply = parseNonNegativeU64(receiptMaxSupply, 'receiptMaxSupply')
    const parsedNonce = parseNonNegativeU64(nonce, 'nonce')
    const poolPublicKey = this._getPoolPublicKey(resolvedPoolId)

    let builder
    if (this.idlTarget === 'deployed') {
      if (withdrawer !== undefined && withdrawer !== null) {
        throw new Error(
          'params.withdrawer is not supported on IDL target "deployed". Pass { idlTarget: "latest" }.'
        )
      }
      const oracleKey = asPublicKey(oracle, 'oracle')
      if (oracleKey.equals(PublicKey.default)) {
        throw new Error('oracle cannot be the default public key')
      }
      builder = this._requireMethod('createPool')(
        managerKey,
        oracleKey,
        stakeTokenKey,
        this._toBn(parsedStakeRate),
        this._toBn(parsedUnstakeRate),
        this._toBn(parsedReceiptMaxSupply),
        this._toBn(parsedNonce)
      )
    } else {
      if (stakeTokenKey.equals(receiptTokenKey)) {
        throw new Error('stakeToken cannot equal receiptToken')
      }
      if (parsedNonce === U64_MAX) {
        throw new Error('nonce cannot be u64::MAX (claim counter exhausted)')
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
      builder = this._requireMethod('createPool')(
        managerKey,
        stakeTokenKey,
        this._toBn(parsedStakeRate),
        this._toBn(parsedUnstakeRate),
        this._toBn(parsedReceiptMaxSupply),
        this._toBn(parsedNonce),
        oracleKey,
        withdrawerKey
      )
    }

    return builder
      .accounts({
        signer,
        global: this.globalPublicKey,
        pool: poolPublicKey,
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
    const poolPublicKey = this._getPoolPublicKey(poolId)
    const builder = this._requireMethod('setRates')(
      this._toBn(parsedStakeRate),
      this._toBn(parsedUnstakeRate)
    ).accounts({
      signer,
      pool: poolPublicKey,
    })
    return this._withOptionalGlobalRemaining(builder, opts).instruction()
  }

  async setRates(poolId, stakeRate, unstakeRate, opts = {}) {
    const ctx = this._snapshotSigningContext()
    const ix = await this.buildSetRatesInstruction(poolId, stakeRate, unstakeRate, {
      signer: ctx.signer,
      includeGlobal: opts?.includeGlobal,
    })
    return this._sendInstruction(ix, ctx)
  }

  async buildUpdateLimitInstruction(poolId, newLimit, opts = {}) {
    this._validatePoolId(poolId)
    if (opts?.pool) this._assertPoolIdMatches(opts.pool, poolId)
    const manager = this._resolveAdminSigner(opts, { allowManager: true, preferManager: true })
    const parsedLimit = parseNonNegativeU64(newLimit, 'newLimit')
    const poolPublicKey = this._getPoolPublicKey(poolId)
    const builder = this._requireMethod('updateLimit')(this._toBn(parsedLimit)).accounts({
      manager,
      pool: poolPublicKey,
    })
    return this._withOptionalGlobalRemaining(builder, opts).instruction()
  }

  async updateLimit(poolId, newLimit, opts = {}) {
    const ctx = this._snapshotSigningContext()
    const ix = await this.buildUpdateLimitInstruction(poolId, newLimit, {
      manager: ctx.signer,
      includeGlobal: opts?.includeGlobal,
    })
    return this._sendInstruction(ix, ctx)
  }

  async buildFulfillSolInstruction(poolId, nonce, opts = {}) {
    this._validatePoolId(poolId)
    const parsedNonce = parseNonNegativeU64(nonce, 'nonce')
    const signer = this._resolveAdminSigner(opts, { allowManager: true })
    if (opts.pool) {
      this._assertPoolIdMatches(opts.pool, poolId)
      const { isNativeSol } = this._normalizePoolMints(opts.pool, {
        requireStakeToken: true,
        requireReceiptToken: false,
      })
      if (!isNativeSol) {
        throw new Error('Pool type mismatch: fulfillSol requires a native SOL pool')
      }
    }
    const poolPublicKey = this._getPoolPublicKey(poolId)
    const claimRecordPublicKey = this._getClaimRecordPublicKey(poolId, parsedNonce)
    const record = opts.claimRecord || (await this.getClaimRecord(poolId, parsedNonce))
    this._validateClaimRecord(record, poolId, parsedNonce)
    return this._requireMethod('fulfillSol')()
      .accounts({
        signer,
        pool: poolPublicKey,
        claimRecord: claimRecordPublicKey,
        claimer: asPublicKey(record.claimer, 'claimer'),
        systemProgram: SystemProgram.programId,
      })
      .instruction()
  }

  async fulfillSol(poolId, nonce) {
    const ctx = this._snapshotSigningContext()
    const ix = await this.buildFulfillSolInstruction(poolId, nonce, { signer: ctx.signer })
    return this._sendInstruction(ix, ctx)
  }

  async buildFulfillTokenInstruction(poolId, nonce, opts = {}) {
    this._validatePoolId(poolId)
    const parsedNonce = parseNonNegativeU64(nonce, 'nonce')
    const signer = this._resolveAdminSigner(opts, { allowManager: true })
    const [pool, record] = await Promise.all([
      opts.pool ? Promise.resolve(opts.pool) : this.getPool(poolId),
      opts.claimRecord ? Promise.resolve(opts.claimRecord) : this.getClaimRecord(poolId, parsedNonce),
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

    return this._requireMethod('fulfillToken')()
      .accounts({
        signer,
        pool: poolPublicKey,
        claimRecord: claimRecordPublicKey,
        stakeToken,
        claimer,
        fulfillerStakeAta: this._getAta(signer, stakeToken),
        claimerStakeAta: this._getAta(claimer, stakeToken),
        associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
        tokenProgram: TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      })
      .instruction()
  }

  async fulfillToken(poolId, nonce) {
    const ctx = this._snapshotSigningContext()
    const ix = await this.buildFulfillTokenInstruction(poolId, nonce, { signer: ctx.signer })
    return this._sendInstruction(ix, ctx)
  }

  async buildFulfillInstruction(poolId, nonce, opts = {}) {
    this._validatePoolId(poolId)
    const pool = opts.pool || (await this.getPool(poolId))
    if (!pool) throw new Error('Pool not found')
    this._assertPoolIdMatches(pool, poolId)
    const { isNativeSol } = this._normalizePoolMints(pool, {
      requireStakeToken: true,
      requireReceiptToken: false,
    })
    if (isNativeSol) {
      return this.buildFulfillSolInstruction(poolId, nonce, { ...opts, pool })
    }
    return this.buildFulfillTokenInstruction(poolId, nonce, { ...opts, pool })
  }

  async fulfill(poolId, nonce) {
    const ctx = this._snapshotSigningContext()
    const ix = await this.buildFulfillInstruction(poolId, nonce, { signer: ctx.signer })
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
    const accounts =
      this.idlTarget === 'deployed'
        ? {
            manager,
            pool: this._getPoolPublicKey(poolId),
            destination: destinationKey,
            systemProgram: SystemProgram.programId,
          }
        : {
            manager,
            pool: this._getPoolPublicKey(poolId),
            destination: destinationKey,
          }
    const builder = this._requireMethod('withdrawSol')(this._toBn(parsedAmount)).accounts(accounts)
    return this._withOptionalGlobalRemaining(builder, opts).instruction()
  }

  async withdrawSol(poolId, amount, destination, opts = {}) {
    const ctx = this._snapshotSigningContext()
    const ix = await this.buildWithdrawSolInstruction(poolId, amount, destination, {
      manager: ctx.signer,
      includeGlobal: opts?.includeGlobal,
    })
    return this._sendInstruction(ix, ctx)
  }

  async buildWithdrawTokenInstruction(poolId, amount, tokenMint, destination, opts = {}) {
    this._validatePoolId(poolId)
    const parsedAmount = parsePositiveU64(amount, 'amount')
    const manager = this._resolveAdminSigner(opts, { allowManager: true, preferManager: true })
    const poolPublicKey = this._getPoolPublicKey(poolId)
    const tokenPublicKey = asPublicKey(tokenMint, 'tokenMint')
    const destinationPublicKey = asPublicKey(destination, 'destination')
    if (destinationPublicKey.equals(PublicKey.default)) {
      throw new Error('destination cannot be the default public key')
    }
    const builder = this._requireMethod('withdrawToken')(this._toBn(parsedAmount)).accounts({
      manager,
      pool: poolPublicKey,
      token: tokenPublicKey,
      destination: destinationPublicKey,
      poolAta: this._getAta(poolPublicKey, tokenPublicKey),
      destinationAta: this._getAta(destinationPublicKey, tokenPublicKey),
      associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
      tokenProgram: TOKEN_PROGRAM_ID,
      systemProgram: SystemProgram.programId,
    })
    return this._withOptionalGlobalRemaining(builder, opts).instruction()
  }

  async withdrawToken(poolId, amount, tokenMint, destination, opts = {}) {
    const ctx = this._snapshotSigningContext()
    const ix = await this.buildWithdrawTokenInstruction(poolId, amount, tokenMint, destination, {
      manager: ctx.signer,
      includeGlobal: opts?.includeGlobal,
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

  async withdraw(poolId, amount, destination, opts = {}) {
    const ctx = this._snapshotSigningContext()
    const ix = await this.buildWithdrawInstruction(poolId, amount, destination, {
      manager: ctx.signer,
      includeGlobal: opts?.includeGlobal,
    })
    return this._sendInstruction(ix, ctx)
  }

  async buildUpdateAdminInstruction(newAdminPublicKey, opts = {}) {
    const signer = this._resolveAdminSigner(opts)
    const newAdmin = asPublicKey(newAdminPublicKey, 'newAdminPublicKey')
    if (newAdmin.equals(PublicKey.default)) {
      throw new Error('newAdminPublicKey cannot be the default public key')
    }
    return this._requireMethod('updateAdmin')(newAdmin)
      .accounts({
        signer,
        global: this.globalPublicKey,
      })
      .instruction()
  }

  async updateAdmin(newAdminPublicKey) {
    const ctx = this._snapshotSigningContext()
    const ix = await this.buildUpdateAdminInstruction(newAdminPublicKey, {
      signer: ctx.signer,
    })
    return this._sendInstruction(ix, ctx)
  }

  async buildUpdateManagerInstruction(poolId, newManagerPublicKey, opts = {}) {
    this._validatePoolId(poolId)
    if (opts?.pool) this._assertPoolIdMatches(opts.pool, poolId)
    const signer = this._resolveAdminSigner(opts, { allowManager: true })
    const newManager = asPublicKey(newManagerPublicKey, 'newManagerPublicKey')
    if (newManager.equals(PublicKey.default)) {
      throw new Error('newManagerPublicKey cannot be the default public key')
    }
    return this._requireMethod('updateManager')(newManager)
      .accounts({
        signer,
        global: this.globalPublicKey,
        pool: this._getPoolPublicKey(poolId),
      })
      .instruction()
  }

  async updateManager(poolId, newManagerPublicKey) {
    const ctx = this._snapshotSigningContext()
    const ix = await this.buildUpdateManagerInstruction(poolId, newManagerPublicKey, {
      signer: ctx.signer,
    })
    return this._sendInstruction(ix, ctx)
  }

  async buildUpdateOracleInstruction(poolId, newOraclePublicKey = null, opts = {}) {
    this._validatePoolId(poolId)
    if (opts?.pool) this._assertPoolIdMatches(opts.pool, poolId)
    const signer = this._resolveAdminSigner(opts, { allowManager: true })
    const newOracle =
      newOraclePublicKey === null || newOraclePublicKey === undefined
        ? PublicKey.default
        : asPublicKey(newOraclePublicKey, 'newOraclePublicKey')
    return this._requireMethod('updateOracle')(newOracle)
      .accounts({
        signer,
        global: this.globalPublicKey,
        pool: this._getPoolPublicKey(poolId),
      })
      .instruction()
  }

  async updateOracle(poolId, newOraclePublicKey = null) {
    const ctx = this._snapshotSigningContext()
    const ix = await this.buildUpdateOracleInstruction(poolId, newOraclePublicKey, {
      signer: ctx.signer,
    })
    return this._sendInstruction(ix, ctx)
  }

  async buildUpdateWithdrawerInstruction(poolId, newWithdrawerPublicKey = null, opts = {}) {
    this._validatePoolId(poolId)
    if (opts?.pool) this._assertPoolIdMatches(opts.pool, poolId)
    const signer = this._resolveAdminSigner(opts, { allowManager: true })
    const newWithdrawer =
      newWithdrawerPublicKey === null || newWithdrawerPublicKey === undefined
        ? PublicKey.default
        : asPublicKey(newWithdrawerPublicKey, 'newWithdrawerPublicKey')
    return this._requireMethod('updateWithdrawer')(newWithdrawer)
      .accounts({
        signer,
        global: this.globalPublicKey,
        pool: this._getPoolPublicKey(poolId),
        systemProgram: SystemProgram.programId,
      })
      .instruction()
  }

  async updateWithdrawer(poolId, newWithdrawerPublicKey = null) {
    const ctx = this._snapshotSigningContext()
    const ix = await this.buildUpdateWithdrawerInstruction(poolId, newWithdrawerPublicKey, {
      signer: ctx.signer,
    })
    return this._sendInstruction(ix, ctx)
  }

  async buildMigratePoolInstruction(poolId, opts = {}) {
    this._validatePoolId(poolId)
    if (opts?.pool) this._assertPoolIdMatches(opts.pool, poolId)
    const signer = this._resolveAdminSigner(opts, { allowManager: true })
    return this._requireMethod('migratePool')()
      .accounts({
        signer,
        global: this.globalPublicKey,
        pool: this._getPoolPublicKey(poolId),
        systemProgram: SystemProgram.programId,
      })
      .instruction()
  }

  async migratePool(poolId) {
    const ctx = this._snapshotSigningContext()
    const ix = await this.buildMigratePoolInstruction(poolId, {
      signer: ctx.signer,
    })
    return this._sendInstruction(ix, ctx)
  }
}
