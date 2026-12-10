import { web3 } from '@coral-xyz/anchor'
import { ADMIN_IDLS } from './src/idls-admin.js'
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  RATE_SCALE,
  SOLANA_TOKEN_ADDRESS,
  SYNATRA_API_URL,
  SYNATRA_PROGRAM_ADDRESS,
  SynatraCore,
  TOKEN_PROGRAM_ID,
  asPublicKey,
  getAta,
  getClaimRecordPda,
  getGlobalPda,
  getPda,
  getPoolDelegatesPda,
  getPoolPda,
  isMissingTokenAccountError,
  parseNonNegativeU64,
  parsePositiveU64,
  previewStake,
  previewUnstake,
  toExactU64,
  toSafeU64,
} from './src/core.js'

const { PublicKey, SystemProgram } = web3

export { resolveIdl } from './src/resolve-idl.js'
export {
  RATE_SCALE,
  SOLANA_TOKEN_ADDRESS,
  SYNATRA_API_URL,
  SYNATRA_PROGRAM_ADDRESS,
  getAta,
  getClaimRecordPda,
  getGlobalPda,
  getPda,
  getPoolDelegatesPda,
  getPoolPda,
  previewStake,
  previewUnstake,
  toExactU64,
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

  /**
   * @returns {Promise<Object>}
   */
  async getGlobal() {
    const global = await this.program.account.global.fetch(this.globalPublicKey)
    return {
      ...global,
      count: toExactU64(global.count),
    }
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
    const decoded = this.program.coder.accounts.decode('pool', accountInfo.data)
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

  async buildInitializeInstruction(adminPublicKey, count, allowPublicPoolCreation = false, opts = {}) {
    const signer = this._resolveAdminSigner(opts)
    const admin = asPublicKey(adminPublicKey, 'adminPublicKey')
    const parsedCount = parseNonNegativeU64(count, 'count')
    if (typeof allowPublicPoolCreation !== 'boolean') {
      throw new Error('allowPublicPoolCreation must be a boolean')
    }
    return this._requireMethod('initialize')(admin, this._toBn(parsedCount), allowPublicPoolCreation)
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
    const parsedStakeRate = parsePositiveU64(stakeRate, 'stakeRate')
    const parsedUnstakeRate = parsePositiveU64(unstakeRate, 'unstakeRate')
    const parsedReceiptMaxSupply = parseNonNegativeU64(receiptMaxSupply, 'receiptMaxSupply')
    const parsedNonce = parseNonNegativeU64(nonce, 'nonce')
    const poolPublicKey = this._getPoolPublicKey(resolvedPoolId)
    const isLatest = this.idlTarget === 'latest'
    const accounts = {
      signer,
      global: this.globalPublicKey,
      pool: poolPublicKey,
      receiptToken: asPublicKey(receiptToken, 'receiptToken'),
      tokenProgram: TOKEN_PROGRAM_ID,
      systemProgram: SystemProgram.programId,
    }
    if (isLatest) {
      return this._requireMethod('createPool')(
        asPublicKey(manager, 'manager'),
        asPublicKey(stakeToken, 'stakeToken'),
        this._toBn(parsedStakeRate),
        this._toBn(parsedUnstakeRate),
        this._toBn(parsedReceiptMaxSupply),
        this._toBn(parsedNonce)
      )
        .accounts(accounts)
        .instruction()
    }
    return this._requireMethod('createPool')(
      asPublicKey(manager, 'manager'),
      asPublicKey(oracle, 'oracle'),
      asPublicKey(stakeToken, 'stakeToken'),
      this._toBn(parsedStakeRate),
      this._toBn(parsedUnstakeRate),
      this._toBn(parsedReceiptMaxSupply),
      this._toBn(parsedNonce)
    )
      .accounts(accounts)
      .instruction()
  }

  async createPool(params) {
    const ctx = this._snapshotSigningContext()
    const ix = await this.buildCreatePoolInstruction(params, { signer: ctx.signer })
    return this._sendInstruction(ix, ctx)
  }

  _resolvePoolDelegatesAccount(poolId, opts = {}) {
    const value = opts?.poolDelegates
    if (value === undefined || value === null || value === false) {
      return null
    }
    return value === true
      ? this._getPoolDelegatesPublicKey(poolId)
      : asPublicKey(value, 'poolDelegates')
  }

  async buildSetRatesInstruction(poolId, stakeRate, unstakeRate, opts = {}) {
    this._validatePoolId(poolId)
    if (opts?.pool) this._assertPoolIdMatches(opts.pool, poolId)
    const signer = this._resolveAdminSigner(opts, { allowManager: true })
    const parsedStakeRate = parsePositiveU64(stakeRate, 'stakeRate')
    const parsedUnstakeRate = parsePositiveU64(unstakeRate, 'unstakeRate')
    const poolPublicKey = this._getPoolPublicKey(poolId)
    const accounts =
      this.idlTarget === 'latest'
        ? {
            signer,
            pool: poolPublicKey,
            poolDelegates: this._resolvePoolDelegatesAccount(poolId, opts),
          }
        : {
            signer,
            pool: poolPublicKey,
          }
    return this._requireMethod('setRates')(
      this._toBn(parsedStakeRate),
      this._toBn(parsedUnstakeRate)
    )
      .accounts(accounts)
      .instruction()
  }

  async setRates(poolId, stakeRate, unstakeRate) {
    const ctx = this._snapshotSigningContext()
    const ix = await this.buildSetRatesInstruction(poolId, stakeRate, unstakeRate, {
      signer: ctx.signer,
    })
    return this._sendInstruction(ix, ctx)
  }

  async buildUpdateLimitInstruction(poolId, newLimit, opts = {}) {
    this._validatePoolId(poolId)
    if (opts?.pool) this._assertPoolIdMatches(opts.pool, poolId)
    const manager = this._resolveAdminSigner(opts, { allowManager: true, preferManager: true })
    const parsedLimit = parseNonNegativeU64(newLimit, 'newLimit')
    const poolPublicKey = this._getPoolPublicKey(poolId)
    return this._requireMethod('updateLimit')(this._toBn(parsedLimit))
      .accounts({
        manager,
        pool: poolPublicKey,
      })
      .instruction()
  }

  async updateLimit(poolId, newLimit) {
    const ctx = this._snapshotSigningContext()
    const ix = await this.buildUpdateLimitInstruction(poolId, newLimit, { manager: ctx.signer })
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
    const signer = this._resolveAdminSigner(opts, { allowManager: true, preferManager: true })
    const accounts =
      this.idlTarget === 'latest'
        ? {
            signer,
            pool: this._getPoolPublicKey(poolId),
            destination: asPublicKey(destination, 'destination'),
            poolDelegates: this._resolvePoolDelegatesAccount(poolId, opts),
          }
        : {
            manager: signer,
            pool: this._getPoolPublicKey(poolId),
            destination: asPublicKey(destination, 'destination'),
            systemProgram: SystemProgram.programId,
          }
    return this._requireMethod('withdrawSol')(this._toBn(parsedAmount))
      .accounts(accounts)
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
    const signer = this._resolveAdminSigner(opts, { allowManager: true, preferManager: true })
    const poolPublicKey = this._getPoolPublicKey(poolId)
    const tokenPublicKey = asPublicKey(tokenMint, 'tokenMint')
    const destinationPublicKey = asPublicKey(destination, 'destination')
    const commonAccounts = {
      pool: poolPublicKey,
      token: tokenPublicKey,
      destination: destinationPublicKey,
      poolAta: this._getAta(poolPublicKey, tokenPublicKey),
      destinationAta: this._getAta(destinationPublicKey, tokenPublicKey),
      associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
      tokenProgram: TOKEN_PROGRAM_ID,
      systemProgram: SystemProgram.programId,
    }
    const accounts =
      this.idlTarget === 'latest'
        ? {
            signer,
            ...commonAccounts,
            poolDelegates: this._resolvePoolDelegatesAccount(poolId, opts),
          }
        : {
            manager: signer,
            ...commonAccounts,
          }
    return this._requireMethod('withdrawToken')(this._toBn(parsedAmount))
      .accounts(accounts)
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

  async buildUpdateConfigInstruction(newAdminPublicKey = null, allowPublicPoolCreation = null, opts = {}) {
    const signer = this._resolveAdminSigner(opts)
    const admin =
      newAdminPublicKey === null || newAdminPublicKey === undefined
        ? null
        : asPublicKey(newAdminPublicKey, 'newAdminPublicKey')
    if (admin && admin.equals(PublicKey.default)) {
      throw new Error('newAdminPublicKey cannot be the default public key')
    }
    let flag = null
    if (allowPublicPoolCreation !== null && allowPublicPoolCreation !== undefined) {
      if (typeof allowPublicPoolCreation !== 'boolean') {
        throw new Error('allowPublicPoolCreation must be a boolean')
      }
      flag = allowPublicPoolCreation
    }
    return this._requireMethod('updateConfig')(admin, flag)
      .accounts({
        signer,
        global: this.globalPublicKey,
      })
      .instruction()
  }

  async updateConfig(newAdminPublicKey = null, allowPublicPoolCreation = null) {
    const ctx = this._snapshotSigningContext()
    const ix = await this.buildUpdateConfigInstruction(newAdminPublicKey, allowPublicPoolCreation, {
      signer: ctx.signer,
    })
    return this._sendInstruction(ix, ctx)
  }

  async buildUpdatePoolManagerInstruction(poolId, newManagerPublicKey, opts = {}) {
    this._validatePoolId(poolId)
    const signer = this._resolveAdminSigner(opts, { allowManager: true })
    const manager = asPublicKey(newManagerPublicKey, 'newManagerPublicKey')
    if (manager.equals(PublicKey.default)) {
      throw new Error('newManagerPublicKey cannot be the default public key')
    }
    return this._requireMethod('updatePoolManager')(manager)
      .accounts({
        signer,
        global: this.globalPublicKey,
        pool: this._getPoolPublicKey(poolId),
      })
      .instruction()
  }

  async updatePoolManager(poolId, newManagerPublicKey) {
    const ctx = this._snapshotSigningContext()
    const ix = await this.buildUpdatePoolManagerInstruction(poolId, newManagerPublicKey, {
      signer: ctx.signer,
    })
    return this._sendInstruction(ix, ctx)
  }

  async buildSetPoolDelegatesInstruction(
    poolId,
    withdrawerPublicKey = null,
    oraclePublicKey = null,
    opts = {}
  ) {
    this._validatePoolId(poolId)
    const manager = this._resolveAdminSigner(opts, { allowManager: true, preferManager: true })
    const withdrawer =
      withdrawerPublicKey === null || withdrawerPublicKey === undefined
        ? null
        : asPublicKey(withdrawerPublicKey, 'withdrawerPublicKey')
    const oracle =
      oraclePublicKey === null || oraclePublicKey === undefined
        ? null
        : asPublicKey(oraclePublicKey, 'oraclePublicKey')
    if (withdrawer && withdrawer.equals(PublicKey.default)) {
      throw new Error('withdrawerPublicKey cannot be the default public key')
    }
    if (oracle && oracle.equals(PublicKey.default)) {
      throw new Error('oraclePublicKey cannot be the default public key')
    }
    return this._requireMethod('setPoolDelegates')(withdrawer, oracle)
      .accounts({
        manager,
        pool: this._getPoolPublicKey(poolId),
        poolDelegates: this._getPoolDelegatesPublicKey(poolId),
        systemProgram: SystemProgram.programId,
      })
      .instruction()
  }

  async setPoolDelegates(poolId, withdrawerPublicKey = null, oraclePublicKey = null) {
    const ctx = this._snapshotSigningContext()
    const ix = await this.buildSetPoolDelegatesInstruction(
      poolId,
      withdrawerPublicKey,
      oraclePublicKey,
      { manager: ctx.signer }
    )
    return this._sendInstruction(ix, ctx)
  }
}
