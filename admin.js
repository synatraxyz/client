import { web3 } from '@coral-xyz/anchor'
import { TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID } from '@solana/spl-token'
import {
  RATE_SCALE,
  SOLANA_TOKEN_ADDRESS,
  SYNATRA_API_URL,
  SYNATRA_PROGRAM_ADDRESS,
  SynatraCore,
  asPublicKey,
  getAta,
  getClaimRecordPda,
  getGlobalPda,
  getPda,
  getPoolPda,
  parseNonNegativeU64,
  parsePositiveU64,
  previewStake,
  previewUnstake,
  resolveIdl,
  toExactU64,
  toSafeU64,
} from './src/core.js'

const { PublicKey, SystemProgram } = web3

export {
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
      return this.connection.getBalance(poolPublicKey)
    }
    const poolAta = this._getAta(poolPublicKey, pool.stakeToken)
    try {
      const balance = await this.connection.getTokenAccountBalance(poolAta)
      return toExactU64(balance.value.amount)
    } catch {
      return 0
    }
  }

  /**
   * @param {number} poolId
   * @returns {Promise<number>}
   */
  async getWithdrawableSol(poolId) {
    this._validatePoolId(poolId)
    const poolPublicKey = this._getPoolPublicKey(poolId)
    const accountInfo = await this.connection.getAccountInfo(poolPublicKey)
    if (!accountInfo) throw new Error('Pool account not found')
    const rentExempt = await this.connection.getMinimumBalanceForRentExemption(
      accountInfo.data.length
    )
    return Math.max(0, accountInfo.lamports - rentExempt)
  }

  async _sendWithPriority(builder) {
    return builder.preInstructions([this._addPriorityFee()]).rpc()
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
    const signer = this._validateWallet()
    const admin = asPublicKey(adminPublicKey, 'adminPublicKey')
    const parsedCount = parseNonNegativeU64(count, 'count')
    if (typeof allowPublicPoolCreation !== 'boolean') {
      throw new Error('allowPublicPoolCreation must be a boolean')
    }
    return this._sendWithPriority(
      this._requireMethod('initialize')(admin, this._toBn(parsedCount), allowPublicPoolCreation).accounts({
        signer,
        global: this.globalPublicKey,
        systemProgram: SystemProgram.programId,
      })
    )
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

    return this._requireMethod('createPool')(
      asPublicKey(manager, 'manager'),
      asPublicKey(oracle, 'oracle'),
      asPublicKey(stakeToken, 'stakeToken'),
      this._toBn(parsedStakeRate),
      this._toBn(parsedUnstakeRate),
      this._toBn(parsedReceiptMaxSupply),
      this._toBn(parsedNonce)
    )
      .accounts({
        signer,
        global: this.globalPublicKey,
        pool: poolPublicKey,
        receiptToken: asPublicKey(receiptToken, 'receiptToken'),
        tokenProgram: TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      })
      .instruction()
  }

  async createPool(params) {
    const ix = await this.buildCreatePoolInstruction(params)
    const tx = new web3.Transaction().add(this._addPriorityFee(), ix)
    return this.provider.sendAndConfirm(tx)
  }

  async buildSetRatesInstruction(poolId, stakeRate, unstakeRate, opts = {}) {
    this._validatePoolId(poolId)
    if (opts?.pool) this._assertPoolIdMatches(opts.pool, poolId)
    const signer = this._resolveAdminSigner(opts, { allowManager: true })
    const parsedStakeRate = parsePositiveU64(stakeRate, 'stakeRate')
    const parsedUnstakeRate = parsePositiveU64(unstakeRate, 'unstakeRate')
    const poolPublicKey = this._getPoolPublicKey(poolId)
    return this._requireMethod('setRates')(
      this._toBn(parsedStakeRate),
      this._toBn(parsedUnstakeRate)
    )
      .accounts({
        signer,
        pool: poolPublicKey,
      })
      .instruction()
  }

  async setRates(poolId, stakeRate, unstakeRate) {
    this._validatePoolId(poolId)
    const signer = this._validateWallet()
    const parsedStakeRate = parsePositiveU64(stakeRate, 'stakeRate')
    const parsedUnstakeRate = parsePositiveU64(unstakeRate, 'unstakeRate')
    return this._sendWithPriority(
      this._requireMethod('setRates')(
        this._toBn(parsedStakeRate),
        this._toBn(parsedUnstakeRate)
      ).accounts({
        signer,
        pool: this._getPoolPublicKey(poolId),
      })
    )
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
    this._validatePoolId(poolId)
    const manager = this._validateWallet()
    const parsedLimit = parseNonNegativeU64(newLimit, 'newLimit')
    return this._sendWithPriority(
      this._requireMethod('updateLimit')(this._toBn(parsedLimit)).accounts({
        manager,
        pool: this._getPoolPublicKey(poolId),
      })
    )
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
    this._validatePoolId(poolId)
    const parsedNonce = parseNonNegativeU64(nonce, 'nonce')
    const signer = this._validateWallet()
    const record = await this.getClaimRecord(poolId, parsedNonce)
    this._validateClaimRecord(record, poolId, parsedNonce)
    return this._sendWithPriority(
      this._requireMethod('fulfillSol')().accounts({
        signer,
        pool: this._getPoolPublicKey(poolId),
        claimRecord: this._getClaimRecordPublicKey(poolId, parsedNonce),
        claimer: asPublicKey(record.claimer, 'claimer'),
        systemProgram: SystemProgram.programId,
      })
    )
  }

  async buildFulfillTokenInstruction(poolId, nonce, opts = {}) {
    this._validatePoolId(poolId)
    const parsedNonce = parseNonNegativeU64(nonce, 'nonce')
    const signer = this._resolveAdminSigner(opts, { allowManager: true })
    const pool = opts.pool || (await this.getPool(poolId))
    if (!pool) throw new Error('Pool not found')
    this._assertPoolIdMatches(pool, poolId)
    const { stakeToken, isNativeSol } = this._normalizePoolMints(pool, {
      requireStakeToken: true,
      requireReceiptToken: false,
    })
    if (isNativeSol) {
      throw new Error('Pool type mismatch: fulfillToken requires an SPL token pool')
    }
    const record = opts.claimRecord || (await this.getClaimRecord(poolId, parsedNonce))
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
    this._validatePoolId(poolId)
    const parsedNonce = parseNonNegativeU64(nonce, 'nonce')
    const signer = this._validateWallet()
    const pool = await this.getPool(poolId)
    if (!pool) throw new Error('Pool not found')
    this._assertPoolIdMatches(pool, poolId)
    const { stakeToken, isNativeSol } = this._normalizePoolMints(pool, {
      requireStakeToken: true,
      requireReceiptToken: false,
    })
    if (isNativeSol) {
      throw new Error('Pool type mismatch: fulfillToken requires an SPL token pool')
    }
    const record = await this.getClaimRecord(poolId, parsedNonce)
    this._validateClaimRecord(record, poolId, parsedNonce)
    const claimer = asPublicKey(record.claimer, 'claimer')
    return this._sendWithPriority(
      this._requireMethod('fulfillToken')().accounts({
        signer,
        pool: this._getPoolPublicKey(poolId),
        claimRecord: this._getClaimRecordPublicKey(poolId, parsedNonce),
        stakeToken,
        claimer,
        fulfillerStakeAta: this._getAta(signer, stakeToken),
        claimerStakeAta: this._getAta(claimer, stakeToken),
        associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
        tokenProgram: TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      })
    )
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
    this._validatePoolId(poolId)
    const pool = await this.getPool(poolId)
    if (!pool) throw new Error('Pool not found')
    this._assertPoolIdMatches(pool, poolId)
    const { isNativeSol } = this._normalizePoolMints(pool, {
      requireStakeToken: true,
      requireReceiptToken: false,
    })
    if (isNativeSol) {
      return this.fulfillSol(poolId, nonce)
    }
    return this.fulfillToken(poolId, nonce)
  }

  async buildWithdrawSolInstruction(poolId, amount, destination, opts = {}) {
    this._validatePoolId(poolId)
    const parsedAmount = parsePositiveU64(amount, 'amount')
    const manager = this._resolveAdminSigner(opts, { allowManager: true, preferManager: true })
    return this._requireMethod('withdrawSol')(this._toBn(parsedAmount))
      .accounts({
        manager,
        pool: this._getPoolPublicKey(poolId),
        destination: asPublicKey(destination, 'destination'),
        systemProgram: SystemProgram.programId,
      })
      .instruction()
  }

  async withdrawSol(poolId, amount, destination) {
    this._validatePoolId(poolId)
    const parsedAmount = parsePositiveU64(amount, 'amount')
    const manager = this._validateWallet()
    return this._sendWithPriority(
      this._requireMethod('withdrawSol')(this._toBn(parsedAmount)).accounts({
        manager,
        pool: this._getPoolPublicKey(poolId),
        destination: asPublicKey(destination, 'destination'),
        systemProgram: SystemProgram.programId,
      })
    )
  }

  async buildWithdrawTokenInstruction(poolId, amount, tokenMint, destination, opts = {}) {
    this._validatePoolId(poolId)
    const parsedAmount = parsePositiveU64(amount, 'amount')
    const manager = this._resolveAdminSigner(opts, { allowManager: true, preferManager: true })
    const poolPublicKey = this._getPoolPublicKey(poolId)
    const tokenPublicKey = asPublicKey(tokenMint, 'tokenMint')
    const destinationPublicKey = asPublicKey(destination, 'destination')
    return this._requireMethod('withdrawToken')(this._toBn(parsedAmount))
      .accounts({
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
      .instruction()
  }

  async withdrawToken(poolId, amount, tokenMint, destination) {
    this._validatePoolId(poolId)
    const parsedAmount = parsePositiveU64(amount, 'amount')
    const manager = this._validateWallet()
    const poolPublicKey = this._getPoolPublicKey(poolId)
    const tokenPublicKey = asPublicKey(tokenMint, 'tokenMint')
    const destinationPublicKey = asPublicKey(destination, 'destination')
    return this._sendWithPriority(
      this._requireMethod('withdrawToken')(this._toBn(parsedAmount)).accounts({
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
    )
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
    this._validatePoolId(poolId)
    const pool = await this.getPool(poolId)
    if (!pool) throw new Error('Pool not found')
    this._assertPoolIdMatches(pool, poolId)
    const { stakeToken, isNativeSol } = this._normalizePoolMints(pool, {
      requireStakeToken: true,
      requireReceiptToken: false,
    })
    if (isNativeSol) {
      return this.withdrawSol(poolId, amount, destination)
    }
    return this.withdrawToken(poolId, amount, stakeToken, destination)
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
    const signer = this._validateWallet()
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
    return this._sendWithPriority(
      this._requireMethod('updateConfig')(admin, flag).accounts({
        signer,
        global: this.globalPublicKey,
      })
    )
  }

  async buildUpdatePoolRolesInstruction(
    poolId,
    newManagerPublicKey = null,
    newOraclePublicKey = null,
    opts = {}
  ) {
    this._validatePoolId(poolId)
    const signer = this._resolveAdminSigner(opts, { allowManager: true })
    const manager =
      newManagerPublicKey === null || newManagerPublicKey === undefined
        ? null
        : asPublicKey(newManagerPublicKey, 'newManagerPublicKey')
    const oracle =
      newOraclePublicKey === null || newOraclePublicKey === undefined
        ? null
        : asPublicKey(newOraclePublicKey, 'newOraclePublicKey')
    if (!manager && !oracle) {
      throw new Error(
        'updatePoolRoles requires at least one of newManagerPublicKey or newOraclePublicKey'
      )
    }
    if (manager && manager.equals(PublicKey.default)) {
      throw new Error('newManagerPublicKey cannot be the default public key')
    }
    if (oracle && oracle.equals(PublicKey.default)) {
      throw new Error('newOraclePublicKey cannot be the default public key')
    }
    return this._requireMethod('updatePoolRoles')(manager, oracle)
      .accounts({
        signer,
        global: this.globalPublicKey,
        pool: this._getPoolPublicKey(poolId),
      })
      .instruction()
  }

  async updatePoolRoles(poolId, newManagerPublicKey = null, newOraclePublicKey = null) {
    this._validatePoolId(poolId)
    const signer = this._validateWallet()
    const manager =
      newManagerPublicKey === null || newManagerPublicKey === undefined
        ? null
        : asPublicKey(newManagerPublicKey, 'newManagerPublicKey')
    const oracle =
      newOraclePublicKey === null || newOraclePublicKey === undefined
        ? null
        : asPublicKey(newOraclePublicKey, 'newOraclePublicKey')
    if (!manager && !oracle) {
      throw new Error(
        'updatePoolRoles requires at least one of newManagerPublicKey or newOraclePublicKey'
      )
    }
    if (manager && manager.equals(PublicKey.default)) {
      throw new Error('newManagerPublicKey cannot be the default public key')
    }
    if (oracle && oracle.equals(PublicKey.default)) {
      throw new Error('newOraclePublicKey cannot be the default public key')
    }
    return this._sendWithPriority(
      this._requireMethod('updatePoolRoles')(manager, oracle).accounts({
        signer,
        global: this.globalPublicKey,
        pool: this._getPoolPublicKey(poolId),
      })
    )
  }
}
