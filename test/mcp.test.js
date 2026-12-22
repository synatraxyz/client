import { readFileSync } from 'node:fs'
import { PassThrough } from 'node:stream'
import {
  Keypair,
  PACKET_DATA_SIZE,
  PublicKey,
  SendTransactionError,
  SystemProgram,
  Transaction,
  TransactionMessage,
  VersionedTransaction,
} from '@solana/web3.js'
import {
  SOLANA_TOKEN_ADDRESS,
  SYNATRA_API_URL,
  SYNATRA_PROGRAM_ADDRESS,
  SynatraClient,
  getAta,
  getClaimRecordPda,
  getClaimRecordV2Pda,
  getPoolPda,
} from '../SynatraClient.js'
import {
  POOL_LIFECYCLE_OFFSET,
  TOKEN_PROGRAM_ID,
  decodePoolAccountBytes,
  normalizePoolAccount,
} from '../src/core.js'
import {
  BUILD_TOOL_DEFINITIONS,
  LATEST_BUILD_TOOL_DEFINITIONS,
  McpToolError,
  READ_TOOL_DEFINITIONS,
  createSynatraMcpRuntime,
  decodeIdlProgramError,
  sanitizeErrorMessage,
} from '../mcp/tools.js'
import {
  createJsonRpcHandler,
  parseConfigFromEnvAndArgs,
  startStdioServer,
} from '../mcp/server.js'

const LIVE_POOLS = [
  { id: 0, symbol: 'ySOL', stakeToken: SOLANA_TOKEN_ADDRESS, receiptToken: Keypair.generate().publicKey.toBase58(), stakeRate: 198290, unstakeRate: 198000, receiptMaxSupply: 10_000_000_000_000, nonce: 12, lifecycle: 'active' },
  { id: 1, symbol: 'yUSD', stakeToken: Keypair.generate().publicKey.toBase58(), receiptToken: Keypair.generate().publicKey.toBase58(), stakeRate: 179272, unstakeRate: 179000, receiptMaxSupply: 10_000_000_000_000, nonce: 42, lifecycle: 'active' },
  { id: 2, symbol: 'yBTC', stakeToken: Keypair.generate().publicKey.toBase58(), receiptToken: Keypair.generate().publicKey.toBase58(), stakeRate: 105000, unstakeRate: 104900, receiptMaxSupply: 1_000_000_000_000, nonce: 3, lifecycle: 'active' },
  { id: 3, symbol: 'yETH', stakeToken: Keypair.generate().publicKey.toBase58(), receiptToken: Keypair.generate().publicKey.toBase58(), stakeRate: 103200, unstakeRate: 103000, receiptMaxSupply: 1_000_000_000_000, nonce: 5, lifecycle: 'paused' },
  { id: 4, symbol: 'yHYPE', stakeToken: Keypair.generate().publicKey.toBase58(), receiptToken: Keypair.generate().publicKey.toBase58(), stakeRate: 101500, unstakeRate: 101200, receiptMaxSupply: 1_000_000_000_000, nonce: 7, lifecycle: 'active' },
  { id: 5, symbol: 'yZEC', stakeToken: Keypair.generate().publicKey.toBase58(), receiptToken: Keypair.generate().publicKey.toBase58(), stakeRate: 100500, unstakeRate: 100200, receiptMaxSupply: 1_000_000_000_000, nonce: 9, lifecycle: 'unwinding' },
]

function makeFixtures({
  enableBuild = false,
  simResult = null,
  maxRequestsPerMinute = 120,
  idlTarget = 'deployed',
  cacheTtlMs = 5000,
  nowFn = () => 1_796_300_000_000,
} = {}) {
  const wallet = Keypair.generate().publicKey
  const manager = Keypair.generate().publicKey
  const oracle = Keypair.generate().publicKey
  const withdrawer = Keypair.generate().publicKey
  const fakeBlockhash = '11111111111111111111111111111111'

  const client = new SynatraClient('http://127.0.0.1:8899', null, 'https://api.example.test', 0, false, {
    idlTarget,
  })
  let poolReads = 0
  client.getPool = async (poolId) => {
    poolReads++
    const meta = LIVE_POOLS.find((p) => p.id === poolId)
    if (!meta) return null
    return {
      id: meta.id,
      manager,
      oracle,
      withdrawer,
      stakeToken: new PublicKey(meta.stakeToken),
      receiptToken: new PublicKey(meta.receiptToken),
      stakeRate: meta.stakeRate,
      unstakeRate: meta.unstakeRate,
      receiptMaxSupply: meta.receiptMaxSupply,
      nonce: meta.nonce,
      lifecycle: meta.lifecycle,
    }
  }
  client.getCurrentSupply = async () => 500_000_000
  client.connection = {
    getLatestBlockhash: async () => ({ blockhash: fakeBlockhash, lastValidBlockHeight: 999999 }),
    getTokenAccountBalance: async () => ({ value: { amount: '2000000', decimals: 6 } }),
    simulateTransaction: async () =>
      simResult || { value: { err: null, unitsConsumed: 42000, logs: ['Program log: ok'] } },
  }

  const claims = [
    { poolId: 1, nonce: 41, receiptAmount: '1000000', claimAmount: '1790000', fulfilled: false },
    { poolId: 5, nonce: 8, receiptAmount: '500000', claimAmount: '501000', fulfilled: true },
  ]
  const apiClient = {
    getPools: async () => LIVE_POOLS,
    getUserClaims: async () => claims,
    getPoolUserClaims: async (poolId) => claims.filter((c) => c.poolId === poolId),
  }

  const runtime = createSynatraMcpRuntime({
    enableBuild,
    maxRequestsPerMinute,
    cacheTtlMs,
    client,
    apiClient,
    nowFn,
  })

  return { runtime, client, wallet, manager, oracle, withdrawer, getPoolReads: () => poolReads }
}

describe('Synatra MCP server (read-only + opt-in unsigned build)', () => {
  test('read-only default exposes 6 read tools across all 6 pools (ySOL..yZEC) and blocks build tools', async () => {
    const { runtime, wallet } = makeFixtures({ enableBuild: false })
    const toolNames = runtime.listTools().map((t) => t.name)
    expect(toolNames).toEqual([
      'list_pools',
      'get_pool',
      'get_rates',
      'get_user_position',
      'get_pending_claims',
      'get_pool_config',
    ])

    const list = await runtime.callTool('list_pools', {})
    expect(list.count).toBe(6)
    expect(list.pools.map((p) => p.symbol)).toEqual(['ySOL', 'yUSD', 'yBTC', 'yETH', 'yHYPE', 'yZEC'])

    const zecPool = await runtime.callTool('get_pool', { pool: 'yZEC' })
    expect(zecPool.poolId).toBe(5)
    expect(zecPool.symbol).toBe('yZEC')
    expect(zecPool.currentSupply).toBe('500000000')

    const rates = await runtime.callTool('get_rates', {
      pool: 'yZEC',
      stakeAmount: '1005000',
      unstakeReceiptAmount: '1000000',
    })
    expect(rates.stakePreview.expectedReceipt).toBe('1000000')
    expect(rates.unstakePreview.expectedOwed).toBe('1002000')

    const pos = await runtime.callTool('get_user_position', { wallet: wallet.toBase58() })
    expect(pos.positions).toHaveLength(6)
    expect(pos.positions[5].symbol).toBe('yZEC')

    const pending = await runtime.callTool('get_pending_claims', { wallet: wallet.toBase58() })
    expect(pending.count).toBe(1)
    expect(pending.claims[0].poolId).toBe(1)

    const allClaims = await runtime.callTool('get_pending_claims', {
      wallet: wallet.toBase58(),
      includeFulfilled: true,
    })
    expect(allClaims.count).toBe(2)

    const cfg = await runtime.callTool('get_pool_config', { pool: 5 })
    expect(cfg.programAddress).toBe(SYNATRA_PROGRAM_ADDRESS)
    expect(cfg.nonce).toBe(9)

    await expect(
      runtime.callTool('build_stake_tx', { pool: 0, wallet: wallet.toBase58(), amount: '1000000' })
    ).rejects.toMatchObject({ code: 'READ_ONLY_MODE' })
  })

  test('opt-in enableBuild returns valid UNSIGNED base64 stake/unstake transactions with simulation', async () => {
    const { runtime, wallet } = makeFixtures({ enableBuild: true })
    expect(runtime.listTools().map((t) => t.name)).toContain('build_stake_tx')
    expect(runtime.listTools().map((t) => t.name)).toContain('build_unstake_tx')
    expect(runtime.listTools().map((t) => t.name)).toContain('simulate_tx')

    const stakeRes = await runtime.callTool('build_stake_tx', {
      pool: 'ySOL',
      wallet: wallet.toBase58(),
      amount: '1000000000',
      priorityFeeMicroLamports: 1500,
    })
    expect(stakeRes.unsigned).toBe(true)
    expect(stakeRes.signed).toBe(false)
    expect(stakeRes.instructionName).toBe('stake_sol')
    expect(stakeRes.simulation.ok).toBe(true)
    const stakeTx = Transaction.from(Buffer.from(stakeRes.unsignedTransactionBase64, 'base64'))
    expect(stakeTx.signatures.every((s) => s.signature === null)).toBe(true)
    expect(stakeTx.instructions).toHaveLength(2) // priority fee + stake_sol

    const unstakeRes = await runtime.callTool('build_unstake_tx', {
      pool: 'yZEC',
      wallet: wallet.toBase58(),
      receiptAmount: '250000',
    })
    expect(unstakeRes.unsigned).toBe(true)
    expect(unstakeRes.instructionName).toBe('unstake')
    expect(unstakeRes.claimRecordAddress).toBe(
      getClaimRecordPda(SYNATRA_PROGRAM_ADDRESS, 5, 9).toBase58()
    )
    const unstakeTx = Transaction.from(Buffer.from(unstakeRes.unsignedTransactionBase64, 'base64'))
    expect(unstakeTx.signatures.every((s) => s.signature === null)).toBe(true)
  })

  test('simulate_tx decodes latest IDL program errors (6015 ZeroReceiptAmount)', async () => {
    const { runtime, client, wallet } = makeFixtures({
      enableBuild: true,
      idlTarget: 'latest',
      simResult: {
        value: {
          err: { InstructionError: [0, { Custom: 6015 }] },
          unitsConsumed: 12000,
          logs: ['Program log: AnchorError occurred. Error Code: ZeroReceiptAmount. Error Number: 6015.'],
        },
      },
    })
    await expect(
      runtime.callTool('build_stake_tx', {
        pool: 0,
        wallet: wallet.toBase58(),
        amount: '1',
        simulate: false,
      })
    ).rejects.toThrow(/rounds down to 0/)
    const built = await runtime.callTool('build_stake_tx', {
      pool: 0,
      wallet: wallet.toBase58(),
      amount: '1000000',
      simulate: false,
    })
    const sim = await runtime.callTool('simulate_tx', {
      unsignedTransactionBase64: built.unsignedTransactionBase64,
    })
    expect(sim.ok).toBe(false)
    expect(sim.decodedProgramError).toMatchObject({ code: 6015, name: 'ZeroReceiptAmount' })
    expect(decodeIdlProgramError(client.idl, null, ['custom program error: 0x1782'])).toMatchObject({
      code: 6018,
      name: 'PoolTypeMismatch',
    })
  })

  test('strict schema validation rejects bad pubkeys, unknown fields, and rate limits excess calls', async () => {
    const { runtime } = makeFixtures({ enableBuild: true, maxRequestsPerMinute: 3 })
    await expect(runtime.callTool('list_pools', { extra: true })).rejects.toBeInstanceOf(McpToolError)
    await expect(
      runtime.callTool('get_user_position', { wallet: 'not-a-pubkey' })
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' })
    await expect(
      runtime.callTool('build_stake_tx', { pool: 0, wallet: Keypair.generate().publicKey.toBase58(), amount: '0' })
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' })
    await expect(runtime.callTool('list_pools', {})).rejects.toMatchObject({ code: 'RATE_LIMITED' })
  })

  test('JSON-RPC stdio handler supports initialize, tools/list, tools/call and sanitizes secrets', async () => {
    const { runtime } = makeFixtures({ enableBuild: false })
    const handle = createJsonRpcHandler(runtime)

    const init = await handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })
    expect(init.result.serverInfo.name).toBe('synatra-client-mcp')

    const listed = await handle({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
    expect(listed.result.tools).toHaveLength(6)

    const called = await handle({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'list_pools', arguments: {} },
    })
    expect(called.result.isError).toBe(false)
    expect(called.result.structuredContent.count).toBe(6)

    expect(sanitizeErrorMessage('RPC failed at https://rpc.helius.xyz/?api-key=supersecret123')).toBe(
      'RPC failed at https://rpc.helius.xyz/?api-key=[REDACTED]'
    )
    expect(parseConfigFromEnvAndArgs(['--enable-build'], {}).enableBuild).toBe(true)
    expect(parseConfigFromEnvAndArgs([], {}).enableBuild).toBe(false)
  })

  test('preserves exact u64 BigInt precision above MAX_SAFE_INTEGER and bounds pool IDs', async () => {
    const { runtime, wallet } = makeFixtures({ enableBuild: true })
    const bigAmount = '9007199254740993'

    const stakeRes = await runtime.callTool('build_stake_tx', {
      pool: 0,
      wallet: wallet.toBase58(),
      amount: bigAmount,
      simulate: false,
    })
    const stakeTx = Transaction.from(Buffer.from(stakeRes.unsignedTransactionBase64, 'base64'))
    expect(stakeTx.instructions[0].data.readBigUInt64LE(8)).toBe(9007199254740993n)

    const unstakeRes = await runtime.callTool('build_unstake_tx', {
      pool: 0,
      wallet: wallet.toBase58(),
      receiptAmount: bigAmount,
      simulate: false,
    })
    const unstakeTx = Transaction.from(Buffer.from(unstakeRes.unsignedTransactionBase64, 'base64'))
    expect(unstakeTx.instructions[0].data.readBigUInt64LE(8)).toBe(9007199254740993n)

    await expect(runtime.callTool('get_pool', { pool: 10001 })).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
    })
  })
})

function makeSplTokenAccountInfo(mint, owner, amount) {
  const data = Buffer.alloc(165)
  mint.toBuffer().copy(data, 0)
  owner.toBuffer().copy(data, 32)
  data.writeBigUInt64LE(BigInt(amount), 64)
  data[108] = 1
  return {
    owner: TOKEN_PROGRAM_ID,
    data,
    executable: false,
    lamports: 2_039_280,
  }
}

function makeSplMintAccountInfo(decimals = 9, supply = 500_000_000n) {
  const data = Buffer.alloc(82)
  data.writeBigUInt64LE(BigInt(supply), 36)
  data[44] = decimals
  data[45] = 1
  return {
    owner: TOKEN_PROGRAM_ID,
    data,
    executable: false,
    lamports: 1_461_600,
  }
}

describe('Synatra MCP hardening (#41)', () => {
  test('pool ID resolution rejects coercive empty/null/false/out-of-range API metadata and ambiguous symbols', async () => {
    const wallet = Keypair.generate().publicKey
    const client = new SynatraClient('http://127.0.0.1:8899', null, null, 0, false)
    client.getPool = async (poolId) => ({
      id: poolId,
      manager: Keypair.generate().publicKey,
      oracle: Keypair.generate().publicKey,
      withdrawer: Keypair.generate().publicKey,
      stakeToken: new PublicKey(SOLANA_TOKEN_ADDRESS),
      receiptToken: Keypair.generate().publicKey,
      stakeRate: 100_000,
      unstakeRate: 100_000,
      receiptMaxSupply: 1_000_000_000,
      nonce: 1,
    })
    client.connection = {
      getLatestBlockhash: async () => ({ blockhash: '11111111111111111111111111111111', lastValidBlockHeight: 100 }),
      simulateTransaction: async () => ({ value: { err: null, unitsConsumed: 1000, logs: [] } }),
    }

    for (const badId of ['', null, false, -1, 10001, '1.5', '0x1']) {
      const runtime = createSynatraMcpRuntime({
        enableBuild: true,
        client,
        apiClient: { getPools: async () => [{ id: badId, name: 'yUSD' }] },
      })
      await expect(
        runtime.callTool('build_stake_tx', {
          pool: 'yUSD',
          wallet: wallet.toBase58(),
          amount: '1000000',
          simulate: false,
        })
      ).rejects.toMatchObject({ code: 'POOL_NOT_FOUND' })
    }

    const ambiguousRuntime = createSynatraMcpRuntime({
      enableBuild: true,
      client,
      apiClient: {
        getPools: async () => [
          { id: 1, name: 'yUSD' },
          { id: 2, receiptToken: 'yUSD' },
        ],
      },
    })
    await expect(
      ambiguousRuntime.callTool('build_stake_tx', {
        pool: 'yUSD',
        wallet: wallet.toBase58(),
        amount: '1000000',
        simulate: false,
      })
    ).rejects.toMatchObject({ code: 'UPSTREAM_ERROR', retryable: false })
  })

  test('extracts OpenAPI receiptToken/name symbols case-insensitively, verifies address/mint, and includes additive build metadata + dust guard', async () => {
    const wallet = Keypair.generate().publicKey
    const manager = Keypair.generate().publicKey
    const oracle = Keypair.generate().publicKey
    const withdrawer = Keypair.generate().publicKey
    const stakeToken = Keypair.generate().publicKey
    const receiptToken = Keypair.generate().publicKey
    const poolAddress = getPoolPda(SYNATRA_PROGRAM_ADDRESS, 1).toBase58()

    const openApiPools = [
      {
        id: 1,
        address: poolAddress,
        name: 'yUSD',
        receiptToken: 'yUSD',
        stakeToken: 'USDC',
        stakeTokenMint: stakeToken.toBase58(),
        receiptTokenMint: receiptToken.toBase58(),
        manager: manager.toBase58(),
        oracle: oracle.toBase58(),
        stakeRate: 200_000,
        unstakeRate: 200_000,
        currentSupply: 0,
        maxSupply: 1_000_000_000,
        nonce: 42,
        treasury: 0,
      },
    ]

    const client = new SynatraClient('http://127.0.0.1:8899', null, null, 0, false)
    client.getPool = async (poolId) =>
      poolId === 1
        ? {
            id: 1,
            manager,
            oracle,
            withdrawer,
            stakeToken,
            receiptToken,
            stakeRate: 200_000,
            unstakeRate: 50_000,
            receiptMaxSupply: 1_000_000_000,
            nonce: 42,
          }
        : null
    client.getCurrentSupply = async () => 123_456
    client.connection = {
      getLatestBlockhash: async () => ({ blockhash: '11111111111111111111111111111111', lastValidBlockHeight: 100 }),
      getMultipleAccountsInfo: async (keys) =>
        keys.map((k) => {
          if (k.equals(receiptToken)) return makeSplMintAccountInfo(6, 123_456n)
          return makeSplTokenAccountInfo(receiptToken, wallet, 500_000n)
        }),
      simulateTransaction: async () => ({ value: { err: null, unitsConsumed: 5000, logs: [] } }),
    }

    const runtime = createSynatraMcpRuntime({
      enableBuild: true,
      idlTarget: 'deployed',
      client,
      apiClient: {
        getPools: async () => openApiPools,
        getUserClaims: async () => [],
      },
    })

    const poolRes = await runtime.callTool('get_pool', { pool: 'YUSD' })
    expect(poolRes.symbol).toBe('yUSD')
    expect(poolRes.source).toBe('rpc+api')

    const cfgRes = await runtime.callTool('get_pool_config', { pool: 'yusd' })
    expect(cfgRes.symbol).toBe('yUSD')

    const posRes = await runtime.callTool('get_user_position', { wallet: wallet.toBase58() })
    expect(posRes.positions[0].symbol).toBe('yUSD')
    expect(posRes.positions[0].balance).toBe('500000')
    expect(posRes.positions[0].decimals).toBe(6)

    // Additive metadata on build_stake_tx & build_unstake_tx
    const stakeRes = await runtime.callTool('build_stake_tx', {
      pool: 'YUSD',
      wallet: wallet.toBase58(),
      amount: '1000',
      simulate: false,
    })
    expect(stakeRes.poolAddress).toBe(poolAddress)
    expect(stakeRes.stakeToken).toBe(stakeToken.toBase58())
    expect(stakeRes.receiptToken).toBe(receiptToken.toBase58())
    expect(stakeRes.manager).toBe(manager.toBase58())
    expect(stakeRes.oracle).toBe(oracle.toBase58())
    expect(stakeRes.withdrawer).toBe(withdrawer.toBase58())

    const unstakeRes = await runtime.callTool('build_unstake_tx', {
      pool: 'yUSD',
      wallet: wallet.toBase58(),
      receiptAmount: '1000',
      simulate: false,
    })
    expect(unstakeRes.poolAddress).toBe(poolAddress)
    expect(unstakeRes.stakeToken).toBe(stakeToken.toBase58())
    expect(unstakeRes.receiptToken).toBe(receiptToken.toBase58())
    expect(unstakeRes.manager).toBe(manager.toBase58())
    expect(unstakeRes.oracle).toBe(oracle.toBase58())
    expect(unstakeRes.withdrawer).toBe(withdrawer.toBase58())
    expect(typeof unstakeRes.nonceWarning).toBe('string')
    expect(unstakeRes.nonceWarning).toMatch(/nonce/i)

    // Dust rejection on deployed IDL (stake: floor(1 * 100000 / 200000) == 0; unstake: floor(1 * 50000 / 100000) == 0)
    await expect(
      runtime.callTool('build_stake_tx', {
        pool: 1,
        wallet: wallet.toBase58(),
        amount: '1',
        simulate: false,
      })
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' })

    await expect(
      runtime.callTool('build_unstake_tx', {
        pool: 1,
        wallet: wallet.toBase58(),
        receiptAmount: '1',
        simulate: false,
      })
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' })

    // Poisoned address / receiptTokenMint mismatch rejected
    const poisonedRuntime = createSynatraMcpRuntime({
      enableBuild: true,
      client,
      apiClient: {
        getPools: async () => [
          {
            ...openApiPools[0],
            receiptTokenMint: Keypair.generate().publicKey.toBase58(),
          },
        ],
      },
    })
    await expect(
      poisonedRuntime.callTool('build_stake_tx', {
        pool: 'yUSD',
        wallet: wallet.toBase58(),
        amount: '1000',
        simulate: false,
      })
    ).rejects.toMatchObject({ code: 'UPSTREAM_ERROR', retryable: false })
  })

  test('simulation uses 2-arg VersionedTransaction config, supports v0, rejects signed/oversized/non-Synatra/bad-base64, catches SendTransactionError, and scopes Anchor errors', async () => {
    const payer = Keypair.generate()
    const bh = '11111111111111111111111111111111'
    const { runtime, client, wallet } = makeFixtures({
      enableBuild: true,
      idlTarget: 'deployed',
    })

    let simCalls = []
    client.connection.simulateTransaction = async (tx, config, extra) => {
      simCalls.push({ tx, config, extra })
      return { value: { err: null, unitsConsumed: 15000, logs: ['Program log: ok'] } }
    }

    // Build a v0 VersionedTransaction targeting Synatra
    const ix = await client.buildStakeInstruction(0, 1_000_000n, { userPublicKey: wallet })
    const v0Msg = new TransactionMessage({
      payerKey: payer.publicKey,
      recentBlockhash: bh,
      instructions: [ix],
    }).compileToV0Message()
    const v0Tx = new VersionedTransaction(v0Msg)
    const v0B64 = Buffer.from(v0Tx.serialize()).toString('base64')

    const v0Sim = await runtime.callTool('simulate_tx', { unsignedTransactionBase64: v0B64 })
    expect(v0Sim.ok).toBe(true)
    expect(simCalls).toHaveLength(1)
    expect(simCalls[0].tx).toBeInstanceOf(VersionedTransaction)
    expect(simCalls[0].config).toEqual({
      sigVerify: false,
      replaceRecentBlockhash: false,
      commitment: 'confirmed',
    })
    expect(simCalls[0].extra).toBeUndefined()

    // Reject invalid base64 padding, oversized wire payload, signed tx, and non-Synatra tx
    await expect(
      runtime.callTool('simulate_tx', { unsignedTransactionBase64: '====' })
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' })

    const oversized = Buffer.alloc(PACKET_DATA_SIZE + 1, 1).toString('base64')
    await expect(
      runtime.callTool('simulate_tx', { unsignedTransactionBase64: oversized })
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' })

    const signedV0 = VersionedTransaction.deserialize(v0Tx.serialize())
    signedV0.sign([payer])
    await expect(
      runtime.callTool('simulate_tx', {
        unsignedTransactionBase64: Buffer.from(signedV0.serialize()).toString('base64'),
      })
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' })

    const nonSynatraV0 = new VersionedTransaction(
      new TransactionMessage({
        payerKey: payer.publicKey,
        recentBlockhash: bh,
        instructions: [
          SystemProgram.transfer({
            fromPubkey: payer.publicKey,
            toPubkey: wallet,
            lamports: 1000,
          }),
        ],
      }).compileToV0Message()
    )
    await expect(
      runtime.callTool('simulate_tx', {
        unsignedTransactionBase64: Buffer.from(nonSynatraV0.serialize()).toString('base64'),
      })
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' })

    // Foreign program 6001 (e.g. Jupiter) must NOT map to Synatra MaxSupplyExceeded
    const foreignProgram = Keypair.generate().publicKey.toBase58()
    client.connection.simulateTransaction = async () => ({
      value: {
        err: { InstructionError: [0, { Custom: 6001 }] },
        unitsConsumed: 9000,
        logs: [
          `Program ${foreignProgram} invoke [1]`,
          'Program log: AnchorError occurred. Error Code: SlippageToleranceExceeded. Error Number: 6001.',
          `Program ${foreignProgram} failed: custom program error: 0x1771`,
        ],
      },
    })
    const foreignRes = await runtime.callTool('simulate_tx', { unsignedTransactionBase64: v0B64 })
    expect(foreignRes.ok).toBe(false)
    expect(foreignRes.decodedProgramError).toBeNull()

    // Synatra 6017 decodes even when idlTarget === 'deployed', and SendTransactionError is caught & redacted
    client.connection.simulateTransaction = async () => {
      throw new SendTransactionError({
        action: 'simulate',
        signature: '',
        transactionMessage: 'failed at https://rpc.helius.xyz/?api-key=leak999',
        logs: [
          `Program ${SYNATRA_PROGRAM_ADDRESS} invoke [1]`,
          'Program log: Bearer topsecretToken12345',
          ...Array.from({ length: 80 }, (_, idx) => `Program log: line ${idx}`),
          `Program ${SYNATRA_PROGRAM_ADDRESS} failed: custom program error: 0x1781`,
        ],
      })
    }
    const errRes = await runtime.callTool('simulate_tx', { unsignedTransactionBase64: v0B64 })
    expect(errRes.ok).toBe(false)
    expect(errRes.decodedProgramError).toMatchObject({
      code: 6017,
      name: 'ClaimAlreadyFulfilled',
    })
    expect(String(errRes.err)).not.toContain('leak999')
    expect(String(errRes.err)).toContain('[REDACTED]')
    expect(errRes.logs.length).toBeLessThanOrEqual(64)
    expect(errRes.logs.some((l) => l.includes('topsecretToken12345'))).toBe(false)
    expect(errRes.logs.some((l) => l.includes('Bearer [REDACTED]'))).toBe(true)
  })

  test('strict env/CLI parsing, split-brain devnet/mainnet API handling, and expanded secret redaction', async () => {
    expect(() =>
      parseConfigFromEnvAndArgs([], { SYNATRA_MCP_RATE_LIMIT_PER_MIN: 'abc' })
    ).toThrow(/SYNATRA_MCP_RATE_LIMIT_PER_MIN/)
    expect(() =>
      parseConfigFromEnvAndArgs([], { SYNATRA_MCP_CACHE_TTL_MS: 'abc' })
    ).toThrow(/SYNATRA_MCP_CACHE_TTL_MS/)
    expect(() =>
      parseConfigFromEnvAndArgs([], { SYNATRA_MCP_ENABLE_BUILD: 'yes' })
    ).toThrow(/SYNATRA_MCP_ENABLE_BUILD/)
    expect(() => parseConfigFromEnvAndArgs(['--bogus'], {})).toThrow(/Unknown CLI flag/)
    expect(() => parseConfigFromEnvAndArgs(['--rpc-url', '--enable-build'], {})).toThrow(
      /Missing value/
    )

    const eqParsed = parseConfigFromEnvAndArgs(
      ['--rpc-url=https://api.mainnet-beta.solana.com', '--enable-build'],
      {}
    )
    expect(eqParsed.rpcUrl).toBe('https://api.mainnet-beta.solana.com')
    expect(eqParsed.enableBuild).toBe(true)
    expect(eqParsed.apiUrl).toBe(SYNATRA_API_URL)

    const disabledByDevnet = parseConfigFromEnvAndArgs([], {})
    expect(disabledByDevnet.apiUrl).toBe('')

    const disabledOnMainnetEnv = parseConfigFromEnvAndArgs(
      ['--rpc-url=https://api.mainnet-beta.solana.com'],
      { SYNATRA_API_URL: '' }
    )
    expect(disabledOnMainnetEnv.apiUrl).toBe('')

    const disabledByCliEq = parseConfigFromEnvAndArgs(
      ['--rpc-url=https://api.mainnet-beta.solana.com', '--api-url='],
      {}
    )
    expect(disabledByCliEq.apiUrl).toBe('')

    expect(() =>
      createSynatraMcpRuntime({ enableBuild: 'false' })
    ).toThrow(/enableBuild/)
    expect(() =>
      createSynatraMcpRuntime({ maxRequestsPerMinute: Number.NaN })
    ).toThrow(/maxRequestsPerMinute/)

    const devnetRuntime = createSynatraMcpRuntime({
      rpcUrl: 'https://api.devnet.solana.com',
      apiUrl: '',
      client: {
        programPublicKey: new PublicKey(SYNATRA_PROGRAM_ADDRESS),
        globalPublicKey: new PublicKey(SYNATRA_PROGRAM_ADDRESS),
        idlTarget: 'deployed',
        idl: { errors: [] },
        _getPoolsFromChain: async () => [],
      },
    })
    const devnetList = await devnetRuntime.callTool('list_pools', {})
    expect(devnetList.source).toBe('rpc')
    await expect(
      devnetRuntime.callTool('get_pending_claims', { wallet: Keypair.generate().publicKey.toBase58() })
    ).rejects.toMatchObject({ code: 'API_DISABLED' })

    const keypairBytes = JSON.stringify(Array.from({ length: 64 }, (_, i) => i))
    const rawMsg =
      `https://alice:s3cr3t@eth-mainnet.g.alchemy.com/v2/alchemySecret12345 ` +
      `https://cool.solana-mainnet.quiknode.pro/qnToken998877/ ` +
      `Authorization: Bearer jwtTokenValue99 X-API-Key: headerKeyVal1 ` +
      `?key=qkey1&auth=qauth2&password=qpass3 keypair=${keypairBytes}`
    const redacted = sanitizeErrorMessage(rawMsg)
    for (const secret of [
      'alice:s3cr3t',
      'alchemySecret12345',
      'qnToken998877',
      'jwtTokenValue99',
      'headerKeyVal1',
      'qkey1',
      'qauth2',
      'qpass3',
      keypairBytes,
    ]) {
      expect(redacted).not.toContain(secret)
    }
    expect(redacted).toContain('[REDACTED_KEYPAIR]')

    const errPayload = new McpToolError(
      'UPSTREAM_ERROR',
      'RPC failed at https://bob:pass@host/v2/secretKey1234',
      { details: { header: 'Bearer secretBearerToken' } }
    ).toPayload()
    expect(errPayload.message).not.toContain('bob:pass')
    expect(errPayload.message).not.toContain('secretKey1234')
    expect(errPayload.details.header).toBe('Bearer [REDACTED]')
  })

  test('JSON-RPC 2.0 notifications & id validation plus bounded StringDecoder stdio transport', async () => {
    const { runtime } = makeFixtures({ enableBuild: false })
    const handle = createJsonRpcHandler(runtime)

    // Notifications without id must suppress responses across all methods
    expect(await handle({ jsonrpc: '2.0', method: 'initialize', params: {} })).toBeNull()
    expect(await handle({ jsonrpc: '2.0', method: 'tools/list' })).toBeNull()
    expect(
      await handle({
        jsonrpc: '2.0',
        method: 'tools/call',
        params: { name: 'list_pools', arguments: {} },
      })
    ).toBeNull()

    // Non-primitive id rejected
    const badIdRes = await handle({ jsonrpc: '2.0', id: { nested: 1 }, method: 'ping' })
    expect(badIdRes.error.code).toBe(-32600)
    expect(badIdRes.id).toBeNull()

    // Bounded line transport, backpressure, concurrency cap, rejection safety, and EPIPE survival
    let releaseSlow
    let slowCount = 0
    const fakeRuntime = {
      listTools: () => [],
      callTool: async (name) => {
        if (name === 'slow') {
          slowCount++
          if (slowCount === 1) {
            await new Promise((resolve) => {
              releaseSlow = resolve
            })
          }
          return { ok: true }
        }
        if (name === 'boom') {
          throw new Error('https://user:pass@rpc.example/?api-key=topsecret')
        }
        return { ok: true }
      },
    }

    const input = new PassThrough()
    const written = []
    let forceBackpressure = false
    const output = new PassThrough()
    const origWrite = output.write.bind(output)
    output.write = (chunk, ...rest) => {
      written.push(chunk.toString())
      if (forceBackpressure) {
        origWrite(chunk, ...rest)
        return false
      }
      return origWrite(chunk, ...rest)
    }

    const srv = startStdioServer(fakeRuntime, {
      input,
      output,
      maxLineBytes: 256,
      maxInFlight: 1,
    })

    // Oversized line emits -32600 without OOM and recovers for the next request
    input.write('x'.repeat(300) + '\n')
    input.write(JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'ping' }) + '\n')
    await new Promise((r) => setTimeout(r, 20))
    expect(written.map((l) => JSON.parse(l))).toEqual([
      { jsonrpc: '2.0', id: null, error: { code: -32600, message: expect.stringMatching(/256 bytes/) } },
      { jsonrpc: '2.0', id: 10, result: {} },
    ])

    // Concurrency cap (maxInFlight = 1): second request queues while first is in flight
    written.length = 0
    input.write(
      JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'tools/call', params: { name: 'slow', arguments: {} } }) +
        '\n' +
        JSON.stringify({ jsonrpc: '2.0', id: 12, method: 'ping' }) +
        '\n'
    )
    await new Promise((r) => setTimeout(r, 20))
    expect(written).toHaveLength(0)
    releaseSlow()
    await new Promise((r) => setTimeout(r, 20))
    expect(written.map((l) => JSON.parse(l).id)).toEqual([11, 12])

    // Backpressure + drain + EPIPE safety + rejection safety
    written.length = 0
    input.write(
      JSON.stringify({ jsonrpc: '2.0', id: 15, method: 'tools/call', params: { name: 'boom', arguments: {} } }) +
        '\n'
    )
    await new Promise((r) => setTimeout(r, 20))
    const boomRes = JSON.parse(written[0])
    expect(boomRes.result.isError).toBe(true)
    expect(boomRes.result.structuredContent.message).not.toContain('user:pass')
    expect(boomRes.result.structuredContent.message).not.toContain('topsecret')

    written.length = 0
    forceBackpressure = true
    input.write(
      JSON.stringify({ jsonrpc: '2.0', id: 13, method: 'ping' }) +
        '\n' +
        JSON.stringify({ jsonrpc: '2.0', id: 14, method: 'ping' }) +
        '\n'
    )
    await new Promise((r) => setTimeout(r, 20))
    expect(written).toHaveLength(1)
    forceBackpressure = false
    output.emit('drain')
    await new Promise((r) => setTimeout(r, 20))
    expect(written).toHaveLength(2)

    expect(() => {
      output.emit('error', Object.assign(new Error('broken pipe'), { code: 'EPIPE' }))
    }).not.toThrow()
    srv.close()
  })

  test('batches get_user_position, fails loudly on RPC outages, caps pools at 128, handles zero unstakeRate, dedups cache, forwards ?fulfilled=false, validates args pre-IO, and slides rate window', async () => {
    const wallet = Keypair.generate().publicKey
    const mintA = Keypair.generate().publicKey
    const mintB = Keypair.generate().publicKey

    // 200 API pools with duplicates + bad IDs -> capped at 128, pool 1 has unstakeRate: 0
    const manyPools = [
      { id: '', name: 'yBAD' },
      { id: 0, symbol: 'ySOL' },
      { id: 0, symbol: 'ySOL' },
      ...Array.from({ length: 198 }, (_, i) => ({ id: i + 1, symbol: `yP${i + 1}` })),
    ]

    let getPoolsCalls = 0
    let claimsQueries = []
    let multiCalls = 0
    let clock = 1_796_300_000_000

    const makeClient = (mode) => {
      const c = new SynatraClient('http://127.0.0.1:8899', null, null, 0, false)
      c.getPool = async (poolId) => ({
        id: poolId,
        manager: Keypair.generate().publicKey,
        oracle: Keypair.generate().publicKey,
        withdrawer: Keypair.generate().publicKey,
        stakeToken: poolId === 0 ? new PublicKey(SOLANA_TOKEN_ADDRESS) : mintA,
        receiptToken: poolId === 0 ? mintA : mintB,
        stakeRate: 100_000,
        unstakeRate: poolId === 1 ? 0 : 120_000,
        receiptMaxSupply: 1_000_000_000,
        nonce: 1,
      })
      c.connection = {
        getLatestBlockhash: async () => ({ blockhash: '11111111111111111111111111111111', lastValidBlockHeight: 1 }),
        getAccountInfo: async () => makeSplMintAccountInfo(6, 500_000_000n),
        ...(mode === 'batch'
          ? {
              getMultipleAccountsInfo: async (keys) => {
                multiCalls++
                return keys.map((k) => {
                  if (k.equals(mintA) || k.equals(mintB)) return makeSplMintAccountInfo(6, 100n)
                  if (k.equals(getAta(wallet, mintA))) return makeSplTokenAccountInfo(mintA, wallet, 5_000n)
                  if (k.equals(getAta(wallet, mintB))) return makeSplTokenAccountInfo(mintB, wallet, 2_000n)
                  return null
                })
              },
            }
          : {
              getTokenAccountBalance: async () => {
                throw new Error('429 Too Many Requests')
              },
            }),
      }
      return c
    }

    const runtimeBatch = createSynatraMcpRuntime({
      enableBuild: true,
      maxRequestsPerMinute: 20,
      maxCacheEntries: 3,
      client: makeClient('batch'),
      apiClient: {
        getPools: async () => {
          getPoolsCalls++
          return manyPools
        },
        getUserClaims: async (_addr, query) => {
          claimsQueries.push(query)
          throw new Error('API 503')
        },
        getPoolUserClaims: async (_poolId, _addr, query) => {
          claimsQueries.push(query)
          return []
        },
      },
      nowFn: () => clock,
    })

    // Local arg validation happens BEFORE network I/O
    await expect(
      runtimeBatch.callTool('build_stake_tx', {
        pool: 'ySOL',
        wallet: 'not-a-pubkey',
        amount: '100',
      })
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' })
    expect(getPoolsCalls).toBe(0)

    // Strict booleans reject string "false"
    await expect(
      runtimeBatch.callTool('get_pending_claims', {
        wallet: wallet.toBase58(),
        includeFulfilled: 'false',
      })
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' })
    await expect(
      runtimeBatch.callTool('build_stake_tx', {
        pool: 0,
        wallet: wallet.toBase58(),
        amount: '100',
        simulate: 'false',
      })
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' })

    // Position batching + cap at 128 + claimsUnavailable + zero unstakeRate per-pool
    const pos = await runtimeBatch.callTool('get_user_position', { wallet: wallet.toBase58() })
    expect(pos.positions).toHaveLength(128)
    expect(pos.source).toBe('rpc')
    expect(pos.claimsUnavailable).toBe(true)
    expect(pos.positions[0].redeemableUnderlying).toBe('6000')
    expect(pos.positions[1].redeemableUnderlying).toBeNull()
    expect(pos.positions[0].openClaimsCount).toBeNull()
    expect(multiCalls).toBeLessThanOrEqual(2) // chunked at 100 for 128 ATAs + 2 mints

    // RPC 429 on fallback getTokenAccountBalance throws UPSTREAM_ERROR instead of fabricating "0"
    const runtimeOutage = createSynatraMcpRuntime({
      client: makeClient('outage'),
      apiClient: {
        getPools: async () => [{ id: 0, symbol: 'ySOL' }],
        getUserClaims: async () => [],
      },
    })
    await expect(
      runtimeOutage.callTool('get_user_position', { wallet: wallet.toBase58() })
    ).rejects.toMatchObject({ code: 'UPSTREAM_ERROR' })

    // get_pending_claims forwards { fulfilled: false } and passes timeout options
    let capturedReqOpts = null
    const runtimeClaims = createSynatraMcpRuntime({
      apiTimeoutMs: 4321,
      client: makeClient('batch'),
      apiClient: {
        getPools: async () => [{ id: 0, symbol: 'ySOL' }],
        getUserClaims: async (_addr, query, opts) => {
          claimsQueries.push(query)
          capturedReqOpts = opts
          return []
        },
      },
    })
    await runtimeClaims.callTool('get_pending_claims', { wallet: wallet.toBase58() })
    expect(claimsQueries[claimsQueries.length - 1]).toEqual({ fulfilled: false })
    expect(capturedReqOpts.timeoutMs).toBe(4321)
    await runtimeClaims.callTool('get_pending_claims', {
      wallet: wallet.toBase58(),
      includeFulfilled: true,
    })
    expect(claimsQueries[claimsQueries.length - 1]).toBeUndefined()

    // RPC fallback does NOT double-call failing API and reports source: 'rpc' (not 'rpc+api')
    let apiFailCalls = 0
    let chainPoolCalls = 0
    const fallbackClient = makeClient('batch')
    fallbackClient._getPoolsFromChain = async () => {
      chainPoolCalls++
      return [{ id: 0 }]
    }
    const runtimeFallback = createSynatraMcpRuntime({
      client: fallbackClient,
      apiClient: {
        getPools: async () => {
          apiFailCalls++
          throw new Error('api down')
        },
      },
    })
    const poolFallbackRes = await runtimeFallback.callTool('get_pool', { pool: 0 })
    const cfgFallbackRes = await runtimeFallback.callTool('get_pool_config', { pool: 0 })
    expect(apiFailCalls).toBe(1)
    expect(chainPoolCalls).toBe(1)
    expect(poolFallbackRes.source).toBe('rpc')
    expect(cfgFallbackRes.source).toBe('rpc')

    // Bounded cache LRU eviction (maxCacheEntries: 2)
    const cacheReadCounts = new Map()
    const lruClient = makeClient('batch')
    const baseGetPool = lruClient.getPool
    lruClient.getPool = async (poolId) => {
      cacheReadCounts.set(poolId, (cacheReadCounts.get(poolId) || 0) + 1)
      return baseGetPool(poolId)
    }
    const runtimeLru = createSynatraMcpRuntime({
      maxCacheEntries: 2,
      client: lruClient,
      apiClient: { getPools: async () => [] },
    })
    await runtimeLru.callTool('get_rates', { pool: 0 })
    await runtimeLru.callTool('get_rates', { pool: 1 })
    await runtimeLru.callTool('get_rates', { pool: 2 }) // evicts pool:0
    await runtimeLru.callTool('get_rates', { pool: 2 }) // cache hit
    await runtimeLru.callTool('get_rates', { pool: 0 }) // cache miss -> re-reads
    expect(cacheReadCounts.get(2)).toBe(1)
    expect(cacheReadCounts.get(0)).toBe(2)

    // Cache does NOT negative-cache null and deduplicates concurrent in-flight calls
    let nullCalls = 0
    const dedupClient = makeClient('batch')
    dedupClient.getPool = async (poolId) => {
      nullCalls++
      await new Promise((r) => setTimeout(r, 15))
      return poolId === 999 ? null : makeClient('batch').getPool(poolId)
    }
    const runtimeDedup = createSynatraMcpRuntime({
      client: dedupClient,
      apiClient: { getPools: async () => [] },
    })
    await Promise.all([
      expect(runtimeDedup.callTool('get_rates', { pool: 999 })).rejects.toMatchObject({
        code: 'POOL_NOT_FOUND',
      }),
      expect(runtimeDedup.callTool('get_rates', { pool: 999 })).rejects.toMatchObject({
        code: 'POOL_NOT_FOUND',
      }),
    ])
    expect(nullCalls).toBe(1)
    await expect(runtimeDedup.callTool('get_rates', { pool: 999 })).rejects.toMatchObject({
      code: 'POOL_NOT_FOUND',
    })
    expect(nullCalls).toBe(2)

    // Rate-limiter ring buffer slides cleanly past 60s
    let rateClock = 1_000_000
    const runtimeRate = createSynatraMcpRuntime({
      maxRequestsPerMinute: 2,
      client: makeClient('batch'),
      apiClient: { getPools: async () => [] },
      nowFn: () => rateClock,
    })
    await runtimeRate.callTool('list_pools', {})
    await runtimeRate.callTool('list_pools', {})
    await expect(runtimeRate.callTool('list_pools', {})).rejects.toMatchObject({
      code: 'RATE_LIMITED',
    })
    rateClock += 60_001
    await expect(runtimeRate.callTool('list_pools', {})).resolves.toMatchObject({ count: 0 })
  })

  test('uses short read cache via getPoolReads() and enforces full JSON-RPC error/notification matrix (#44)', async () => {
    let clock = 1_796_300_000_000
    const { runtime, getPoolReads } = makeFixtures({
      cacheTtlMs: 1_000,
      nowFn: () => clock,
    })

    await runtime.callTool('get_pool', { pool: 0 })
    expect(getPoolReads()).toBe(1)
    await runtime.callTool('get_pool', { pool: 0 })
    expect(getPoolReads()).toBe(1) // served from cache within TTL
    await runtime.callTool('get_pool', { pool: 1 })
    expect(getPoolReads()).toBe(2) // separate cache key per pool
    clock += 1_001
    await runtime.callTool('get_pool', { pool: 0 })
    expect(getPoolReads()).toBe(3) // re-reads after TTL expiry

    const handle = createJsonRpcHandler(runtime)
    // -32600 Invalid Request variants
    expect(await handle(null)).toEqual({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32600, message: 'Invalid Request' },
    })
    expect(await handle([])).toEqual({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32600, message: 'Invalid Request' },
    })
    expect(await handle({ jsonrpc: '1.0', id: 'req-1', method: 'ping' })).toEqual({
      jsonrpc: '2.0',
      id: 'req-1',
      error: { code: -32600, message: 'Invalid Request' },
    })

    // -32601 Method not found (request returns error; notification returns null)
    expect(await handle({ jsonrpc: '2.0', id: 7, method: 'unknown/method' })).toEqual({
      jsonrpc: '2.0',
      id: 7,
      error: { code: -32601, message: 'Method not found: unknown/method' },
    })
    expect(await handle({ jsonrpc: '2.0', method: 'unknown/method' })).toBeNull()

    // -32602 Invalid params on tools/call
    expect(await handle({ jsonrpc: '2.0', id: 8, method: 'tools/call', params: {} })).toEqual({
      jsonrpc: '2.0',
      id: 8,
      error: { code: -32602, message: 'Missing params.name' },
    })
    expect(await handle({ jsonrpc: '2.0', method: 'tools/call', params: {} })).toBeNull()

    // -32700 Parse error, -32603 internal error redaction, and silent notifications over startStdioServer
    const input = new PassThrough()
    const output = new PassThrough()
    const lines = []
    output.on('data', (chunk) => {
      for (const line of chunk.toString().split('\n')) {
        if (line.trim()) lines.push(JSON.parse(line))
      }
    })
    const throwingRuntime = {
      listTools: () => {
        throw new Error('boom at https://bob:secretpass@rpc.example/?api-key=secret999')
      },
      callTool: async () => ({}),
    }
    const srv = startStdioServer(throwingRuntime, { input, output })
    input.write('{bad json\n')
    input.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n')
    input.write(JSON.stringify({ jsonrpc: '2.0', method: 'ping' }) + '\n')
    input.write(JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'tools/list' }) + '\n')
    await new Promise((r) => setTimeout(r, 30))
    srv.close()

    expect(lines).toEqual([
      { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } },
      {
        jsonrpc: '2.0',
        id: 9,
        error: {
          code: -32603,
          message: 'boom at https://[REDACTED]@rpc.example/?api-key=[REDACTED]',
        },
      },
    ])
  })

  test('get_user_position batch pool decoder routes through decodePoolAccountBytes for 176/177/207/336-byte buffers (#83)', async () => {
    const vectors = JSON.parse(
      readFileSync(new URL('./vectors.json', import.meta.url), 'utf8')
    )
    const fullPool336 = Buffer.from(
      vectors.accounts.find((a) => a.name === 'Pool').data,
      'base64'
    )
    expect(fullPool336.length).toBe(336)

    const buf176 = new Uint8Array(fullPool336.subarray(0, 176))
    const buf177 = new Uint8Array(fullPool336.subarray(0, 177))
    const buf208 = new Uint8Array(fullPool336.subarray(0, 208))
    const buf324 = new Uint8Array(fullPool336.subarray(0, 324))
    const buf336 = new Uint8Array(fullPool336)

    const wallet = Keypair.generate().publicKey
    const pool1Pda = getPoolPda(SYNATRA_PROGRAM_ADDRESS, 1)

    for (const buf of [buf176, buf336]) {
      const client = new SynatraClient('http://127.0.0.1:8899', null, null, 0, false)
      client.program.account.pool.fetch = async () => {
        throw new Error('get_user_position batch decoder must not call program.account.pool.fetch')
      }
      const expected = normalizePoolAccount(
        decodePoolAccountBytes(client.program.coder.accounts, client.idlTarget, buf),
        client.idlTarget
      )
      const receiptMint = expected.receiptToken
      const receiptAta = getAta(wallet, receiptMint)

      client.connection = {
        getMultipleAccountsInfo: async (keys) =>
          keys.map((k) => {
            if (k.equals(pool1Pda)) {
              return { data: buf, owner: client.programPublicKey, lamports: 1, executable: false }
            }
            if (k.equals(receiptAta)) return makeSplTokenAccountInfo(receiptMint, wallet, 250_000n)
            if (k.equals(receiptMint)) return makeSplMintAccountInfo(6, 1_000_000n)
            return null
          }),
      }

      const runtime = createSynatraMcpRuntime({
        client,
        apiClient: {
          getPools: async () => [{ id: 1, symbol: 'yUSD' }],
          getUserClaims: async () => [],
        },
      })
      const pos = await runtime.callTool('get_user_position', { wallet: wallet.toBase58() })
      expect(pos.positions).toHaveLength(1)
      expect(pos.positions[0].receiptToken).toBe(receiptMint.toBase58())
      expect(pos.positions[0].unstakeRate).toBe(expected.unstakeRate)
      expect(pos.positions[0].balance).toBe('250000')
    }

    for (const badBuf of [buf177, buf208, buf324]) {
      const client = new SynatraClient('http://127.0.0.1:8899', null, null, 0, false)
      client.program.account.pool.fetch = async () => {
        throw new Error('get_user_position batch decoder must not call program.account.pool.fetch')
      }
      client.connection = {
        getMultipleAccountsInfo: async (keys) =>
          keys.map((k) =>
            k.equals(pool1Pda)
              ? { data: badBuf, owner: client.programPublicKey, lamports: 1, executable: false }
              : null
          ),
      }

      const runtime = createSynatraMcpRuntime({
        client,
        apiClient: {
          getPools: async () => [{ id: 1, symbol: 'yUSD' }],
          getUserClaims: async () => [],
        },
      })
      await expect(
        runtime.callTool('get_user_position', { wallet: wallet.toBase58() })
      ).rejects.toMatchObject({ code: 'UPSTREAM_ERROR' })
    }
  })

  test('every IDL Pool pubkey role field appears in MCP outputs and is required in PoolAccount types (#84)', async () => {
    const deployedPublicIdl = JSON.parse(
      readFileSync(new URL('../idl/deployed-public.json', import.meta.url), 'utf8')
    )
    const poolType = deployedPublicIdl.types.find((t) => t.name === 'Pool')
    const mintFields = new Set(['stake_token', 'receipt_token'])
    const roleFields = poolType.type.fields
      .filter((f) => f.type === 'pubkey' && !mintFields.has(f.name))
      .map((f) => f.name)
    expect(roleFields).toEqual(['manager', 'oracle', 'withdrawer'])

    const { runtime, wallet, manager, oracle, withdrawer } = makeFixtures({ enableBuild: true })
    const expectedRoles = {
      manager: manager.toBase58(),
      oracle: oracle.toBase58(),
      withdrawer: withdrawer.toBase58(),
    }

    const cfgTool = runtime.listTools().find((t) => t.name === 'get_pool_config')
    for (const role of roleFields) {
      expect(cfgTool.description).toContain(role)
    }

    const poolOut = await runtime.callTool('get_pool', { pool: 0 })
    const cfgOut = await runtime.callTool('get_pool_config', { pool: 0 })
    const stakeOut = await runtime.callTool('build_stake_tx', {
      pool: 0,
      wallet: wallet.toBase58(),
      amount: '1000000',
      simulate: false,
    })
    const unstakeOut = await runtime.callTool('build_unstake_tx', {
      pool: 0,
      wallet: wallet.toBase58(),
      receiptAmount: '1000000',
      simulate: false,
    })

    for (const out of [poolOut, cfgOut, stakeOut, unstakeOut]) {
      for (const role of roleFields) {
        expect(out[role]).toBe(expectedRoles[role])
      }
    }

    const indexDts = readFileSync(new URL('../types/index.d.ts', import.meta.url), 'utf8')
    const poolInterfaceMatch = indexDts.match(/export interface PoolAccount \{([\s\S]*?)\n\}/)
    expect(poolInterfaceMatch).not.toBeNull()
    const poolInterfaceBody = poolInterfaceMatch[1]
    for (const role of roleFields) {
      expect(poolInterfaceBody).toMatch(new RegExp(`^\\s*${role}:\\s*PublicKey;$`, 'm'))
      expect(poolInterfaceBody).not.toMatch(new RegExp(`^\\s*${role}\\?:`, 'm'))
    }
  })

  test('pool read tools expose lifecycle (active/paused/unwinding), enrich API pools without lifecycle, and reject invalid API lifecycle', async () => {
    const { runtime, wallet } = makeFixtures({ enableBuild: false })

    const list = await runtime.callTool('list_pools', {})
    expect(list.pools.map((p) => p.lifecycle)).toEqual([
      'active',
      'active',
      'active',
      'paused',
      'active',
      'unwinding',
    ])

    const solPool = await runtime.callTool('get_pool', { pool: 'ySOL' })
    const ethPool = await runtime.callTool('get_pool', { pool: 'yETH' })
    const zecPool = await runtime.callTool('get_pool', { pool: 'yZEC' })
    expect(solPool.lifecycle).toBe('active')
    expect(ethPool.lifecycle).toBe('paused')
    expect(zecPool.lifecycle).toBe('unwinding')

    const ethCfg = await runtime.callTool('get_pool_config', { pool: 'yETH' })
    expect(ethCfg.lifecycle).toBe('paused')
    const zecRates = await runtime.callTool('get_rates', { pool: 'yZEC' })
    expect(zecRates.lifecycle).toBe('unwinding')

    const pos = await runtime.callTool('get_user_position', { wallet: wallet.toBase58() })
    expect(pos.positions.map((p) => p.lifecycle)).toEqual([
      'active',
      'active',
      'active',
      'paused',
      'active',
      'unwinding',
    ])

    // When API omits lifecycle, list_pools enriches each pool from on-chain state
    const apiWithoutLifecycle = LIVE_POOLS.map(({ lifecycle: _omitted, ...rest }) => rest)
    const { client: enrichClient } = makeFixtures({ enableBuild: false })
    const enrichRuntime = createSynatraMcpRuntime({
      client: enrichClient,
      apiClient: { getPools: async () => apiWithoutLifecycle },
    })
    const enriched = await enrichRuntime.callTool('list_pools', {})
    expect(enriched.source).toBe('rpc+api')
    expect(enriched.pools.map((p) => p.lifecycle)).toEqual([
      'active',
      'active',
      'active',
      'paused',
      'active',
      'unwinding',
    ])

    // Invalid lifecycle in API payload fails closed
    const badApiRuntime = createSynatraMcpRuntime({
      client: enrichClient,
      apiClient: {
        getPools: async () => [{ ...apiWithoutLifecycle[0], lifecycle: 'frozen' }],
      },
    })
    await expect(badApiRuntime.callTool('list_pools', {})).rejects.toMatchObject({
      code: 'UPSTREAM_ERROR',
      retryable: false,
    })

    // Raw 336-byte pool buffers decode active (0), paused (1), and unwinding (2) via batch decoder
    const vectors = JSON.parse(readFileSync(new URL('./vectors.json', import.meta.url), 'utf8'))
    const basePool336 = Buffer.from(vectors.accounts.find((a) => a.name === 'Pool').data, 'base64')
    const pool1Pda = getPoolPda(SYNATRA_PROGRAM_ADDRESS, 1)
    for (const [byte, expectedLifecycle] of [
      [0, 'active'],
      [1, 'paused'],
      [2, 'unwinding'],
    ]) {
      const buf = new Uint8Array(basePool336)
      buf[POOL_LIFECYCLE_OFFSET] = byte
      const c = new SynatraClient('http://127.0.0.1:8899', null, null, 0, false, {
        idlTarget: 'latest',
      })
      const decoded = normalizePoolAccount(
        decodePoolAccountBytes(c.program.coder.accounts, 'latest', buf)
      )
      const receiptMint = decoded.receiptToken
      const receiptAta = getAta(wallet, receiptMint)
      c.connection = {
        getMultipleAccountsInfo: async (keys) =>
          keys.map((k) => {
            if (k.equals(pool1Pda)) {
              return { data: buf, owner: c.programPublicKey, lamports: 1, executable: false }
            }
            if (k.equals(receiptAta)) return makeSplTokenAccountInfo(receiptMint, wallet, 100_000n)
            if (k.equals(receiptMint)) return makeSplMintAccountInfo(6, 500_000n)
            return null
          }),
      }
      const rt = createSynatraMcpRuntime({
        client: c,
        apiClient: {
          getPools: async () => [{ id: 1, symbol: 'yUSD' }],
          getUserClaims: async () => [],
        },
      })
      const listed = await rt.callTool('list_pools', {})
      expect(listed.pools[0].lifecycle).toBe(expectedLifecycle)
      const position = await rt.callTool('get_user_position', { wallet: wallet.toBase58() })
      expect(position.positions[0].lifecycle).toBe(expectedLifecycle)
    }
  })

  test('gates latest public unsigned builders behind enableBuild + idlTarget="latest" and exposes zero admin tools', async () => {
    const latestToolNames = LATEST_BUILD_TOOL_DEFINITIONS.map((t) => t.name)
    expect(latestToolNames).toEqual([
      'build_unstake_v2_tx',
      'build_instant_unstake_sol_tx',
      'build_instant_unstake_token_tx',
      'build_fulfill_sol_from_treasury_tx',
      'build_fulfill_token_from_treasury_tx',
    ])

    // Read-only + latest: still exposes only the 6 read tools
    const readOnlyLatest = makeFixtures({ enableBuild: false, idlTarget: 'latest' })
    expect(readOnlyLatest.runtime.listTools().map((t) => t.name)).toEqual(
      READ_TOOL_DEFINITIONS.map((t) => t.name)
    )
    for (const tool of latestToolNames) {
      await expect(readOnlyLatest.runtime.callTool(tool, {})).rejects.toMatchObject({
        code: 'READ_ONLY_MODE',
      })
    }

    // enableBuild + deployed: exposes 6 read + 3 deployed build tools, blocks latest-only builders
    const deployedBuild = makeFixtures({ enableBuild: true, idlTarget: 'deployed' })
    expect(deployedBuild.runtime.listTools().map((t) => t.name)).toEqual([
      ...READ_TOOL_DEFINITIONS.map((t) => t.name),
      ...BUILD_TOOL_DEFINITIONS.map((t) => t.name),
    ])
    for (const tool of latestToolNames) {
      await expect(deployedBuild.runtime.callTool(tool, {})).rejects.toMatchObject({
        code: 'UNSUPPORTED_IDL_TARGET',
      })
    }

    // enableBuild + latest: exposes all 14 public tools and ZERO admin instructions
    const latestBuild = makeFixtures({ enableBuild: true, idlTarget: 'latest' })
    const allNames = latestBuild.runtime.listTools().map((t) => t.name)
    expect(allNames).toEqual([
      ...READ_TOOL_DEFINITIONS.map((t) => t.name),
      ...BUILD_TOOL_DEFINITIONS.map((t) => t.name),
      ...latestToolNames,
    ])
    for (const forbiddenAdmin of [
      'pause',
      'restart',
      'trigger_unwind',
      'propose_admin',
      'accept_admin',
      'cancel_admin_proposal',
      'create_pool',
      'set_rates',
      'withdraw',
      'update_admin',
      'update_limit',
      'update_manager',
      'update_oracle',
      'update_withdrawer',
      'migrate_pool',
      'initialize',
    ]) {
      expect(allNames.some((n) => n.includes(forbiddenAdmin))).toBe(false)
    }

    // JSON-RPC tools/list reflects latest public tools when configured with --enable-build --idl-target latest
    const cliCfg = parseConfigFromEnvAndArgs(['--enable-build', '--idl-target=latest'], {})
    expect(cliCfg.enableBuild).toBe(true)
    expect(cliCfg.idlTarget).toBe('latest')
    const rpcHandler = createJsonRpcHandler(latestBuild.runtime)
    const listed = await rpcHandler({ jsonrpc: '2.0', id: 42, method: 'tools/list' })
    expect(listed.result.tools.map((t) => t.name)).toEqual(allNames)
  })

  test('latest public unsigned tx builders produce byte-exact unsigned transactions and enforce strict validation', async () => {
    const { runtime, client, wallet } = makeFixtures({ enableBuild: true, idlTarget: 'latest' })
    const payer = Keypair.generate().publicKey
    const claimer = Keypair.generate().publicKey
    const solPool = await client.getPool(0)
    const tokenPool = await client.getPool(5)

    const claimRecordMap = new Map()
    const solV1Pda = getClaimRecordPda(SYNATRA_PROGRAM_ADDRESS, 0, 11)
    const solV2Pda = getClaimRecordV2Pda(SYNATRA_PROGRAM_ADDRESS, 0, claimer, 77n)
    const tokenV1Pda = getClaimRecordPda(SYNATRA_PROGRAM_ADDRESS, 5, 4)
    const tokenV2Pda = getClaimRecordV2Pda(SYNATRA_PROGRAM_ADDRESS, 5, claimer, 88n)
    claimRecordMap.set(solV1Pda.toBase58(), {
      poolId: 0,
      claimer,
      nonce: 11,
      receiptAmount: 1_000_000,
      unstakeRate: 198_000,
      fulfilled: false,
    })
    claimRecordMap.set(solV2Pda.toBase58(), {
      poolId: 0,
      claimer,
      nonce: 77,
      receiptAmount: 2_000_000,
      unstakeRate: 198_000,
      fulfilled: false,
    })
    claimRecordMap.set(tokenV1Pda.toBase58(), {
      poolId: 5,
      claimer,
      nonce: 4,
      receiptAmount: 500_000,
      unstakeRate: 100_200,
      fulfilled: false,
    })
    claimRecordMap.set(tokenV2Pda.toBase58(), {
      poolId: 5,
      claimer,
      nonce: 88,
      receiptAmount: 600_000,
      unstakeRate: 100_200,
      fulfilled: false,
    })
    client._fetchClaimRecordByKey = async (key) => {
      const rec = claimRecordMap.get(key.toBase58())
      if (!rec) throw new Error(`Claim record not found: ${key.toBase58()}`)
      return rec
    }

    // 1. build_unstake_v2_tx (exact u64 BigInt precision > MAX_SAFE_INTEGER + separate payer)
    const bigSeed = '9007199254740995'
    const unstakeV2Res = await runtime.callTool('build_unstake_v2_tx', {
      pool: 'yZEC',
      wallet: wallet.toBase58(),
      payer: payer.toBase58(),
      receiptAmount: '250000',
      claimSeed: bigSeed,
      priorityFeeMicroLamports: 1000,
    })
    expect(unstakeV2Res.unsigned).toBe(true)
    expect(unstakeV2Res.signed).toBe(false)
    expect(unstakeV2Res.instructionName).toBe('unstake_v2')
    expect(unstakeV2Res.lifecycle).toBe('unwinding')
    expect(unstakeV2Res.claimSeed).toBe(bigSeed)
    expect(unstakeV2Res.claimRecordAddress).toBe(
      getClaimRecordV2Pda(SYNATRA_PROGRAM_ADDRESS, 5, wallet, bigSeed).toBase58()
    )
    expect(unstakeV2Res.simulation.ok).toBe(true)
    const unstakeV2Tx = Transaction.from(
      Buffer.from(unstakeV2Res.unsignedTransactionBase64, 'base64')
    )
    expect(unstakeV2Tx.signatures.every((s) => s.signature === null)).toBe(true)
    const expectedUnstakeV2Ix = await client.buildUnstakeV2Instruction(5, '250000', bigSeed, {
      userPublicKey: wallet,
      payerPublicKey: payer,
      pool: tokenPool,
    })
    expect(unstakeV2Tx.instructions[1].data.equals(expectedUnstakeV2Ix.data)).toBe(true)
    expect(unstakeV2Tx.instructions[1].keys.map((k) => k.pubkey.toBase58())).toEqual(
      expectedUnstakeV2Ix.keys.map((k) => k.pubkey.toBase58())
    )

    // 2. build_instant_unstake_sol_tx
    const instantSolRes = await runtime.callTool('build_instant_unstake_sol_tx', {
      pool: 'ySOL',
      wallet: wallet.toBase58(),
      receiptAmount: '1000000',
      minPayoutOut: '1900000',
      simulate: false,
    })
    expect(instantSolRes.unsigned).toBe(true)
    expect(instantSolRes.instructionName).toBe('instant_unstake_sol')
    expect(instantSolRes.minPayoutOut).toBe('1900000')
    expect(instantSolRes.expectedPayout).toBe('1980000')
    expect(instantSolRes.lifecycle).toBe('active')
    const instantSolTx = Transaction.from(
      Buffer.from(instantSolRes.unsignedTransactionBase64, 'base64')
    )
    const expectedInstantSolIx = await client.buildInstantUnstakeSolInstruction(
      0,
      '1000000',
      '1900000',
      { userPublicKey: wallet, pool: solPool }
    )
    expect(instantSolTx.instructions[0].data.equals(expectedInstantSolIx.data)).toBe(true)
    expect(instantSolTx.instructions[0].keys.map((k) => k.pubkey.toBase58())).toEqual(
      expectedInstantSolIx.keys.map((k) => k.pubkey.toBase58())
    )
    // Rejects SPL token pool and unknown separate payer arg
    await expect(
      runtime.callTool('build_instant_unstake_sol_tx', {
        pool: 'yZEC',
        wallet: wallet.toBase58(),
        receiptAmount: '1000000',
        minPayoutOut: '0',
        simulate: false,
      })
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' })
    await expect(
      runtime.callTool('build_instant_unstake_sol_tx', {
        pool: 'ySOL',
        wallet: wallet.toBase58(),
        payer: payer.toBase58(),
        receiptAmount: '1000000',
        minPayoutOut: '0',
        simulate: false,
      })
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' })

    // 3. build_instant_unstake_token_tx
    const instantTokRes = await runtime.callTool('build_instant_unstake_token_tx', {
      pool: 'yZEC',
      wallet: wallet.toBase58(),
      payer: payer.toBase58(),
      receiptAmount: '1000000',
      minPayoutOut: '1000000',
      simulate: false,
    })
    expect(instantTokRes.unsigned).toBe(true)
    expect(instantTokRes.instructionName).toBe('instant_unstake_token')
    expect(instantTokRes.payer).toBe(payer.toBase58())
    expect(instantTokRes.lifecycle).toBe('unwinding')
    const instantTokTx = Transaction.from(
      Buffer.from(instantTokRes.unsignedTransactionBase64, 'base64')
    )
    const expectedInstantTokIx = await client.buildInstantUnstakeTokenInstruction(
      5,
      '1000000',
      '1000000',
      { userPublicKey: wallet, payerPublicKey: payer, pool: tokenPool }
    )
    expect(instantTokTx.instructions[0].data.equals(expectedInstantTokIx.data)).toBe(true)
    expect(instantTokTx.instructions[0].keys.map((k) => k.pubkey.toBase58())).toEqual(
      expectedInstantTokIx.keys.map((k) => k.pubkey.toBase58())
    )
    // Rejects native SOL pool
    await expect(
      runtime.callTool('build_instant_unstake_token_tx', {
        pool: 'ySOL',
        wallet: wallet.toBase58(),
        receiptAmount: '1000000',
        minPayoutOut: '0',
        simulate: false,
      })
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' })

    // 4. build_fulfill_sol_from_treasury_tx (nonce, claimSeed+claimer, and claimRecordAddress)
    const fulfillSolNonce = await runtime.callTool('build_fulfill_sol_from_treasury_tx', {
      pool: 'ySOL',
      wallet: wallet.toBase58(),
      nonce: 11,
      simulate: false,
    })
    expect(fulfillSolNonce.instructionName).toBe('fulfill_sol_from_treasury')
    expect(fulfillSolNonce.claimRecordAddress).toBe(solV1Pda.toBase58())
    expect(fulfillSolNonce.claimer).toBe(claimer.toBase58())
    expect(fulfillSolNonce.nonce).toBe('11')
    const expectedFulfillSolIx = await client.buildFulfillSolFromTreasuryInstruction(0, 11, {
      userPublicKey: wallet,
      pool: solPool,
      claimRecord: claimRecordMap.get(solV1Pda.toBase58()),
    })
    const fulfillSolTx = Transaction.from(
      Buffer.from(fulfillSolNonce.unsignedTransactionBase64, 'base64')
    )
    expect(fulfillSolTx.instructions[0].data.equals(expectedFulfillSolIx.data)).toBe(true)
    expect(fulfillSolTx.instructions[0].keys.map((k) => k.pubkey.toBase58())).toEqual(
      expectedFulfillSolIx.keys.map((k) => k.pubkey.toBase58())
    )

    const fulfillSolSeed = await runtime.callTool('build_fulfill_sol_from_treasury_tx', {
      pool: 0,
      wallet: wallet.toBase58(),
      claimSeed: '77',
      claimer: claimer.toBase58(),
      simulate: false,
    })
    expect(fulfillSolSeed.claimRecordAddress).toBe(solV2Pda.toBase58())
    expect(fulfillSolSeed.claimSeed).toBe('77')

    const fulfillSolAddr = await runtime.callTool('build_fulfill_sol_from_treasury_tx', {
      pool: 0,
      wallet: wallet.toBase58(),
      claimRecordAddress: solV2Pda.toBase58(),
      simulate: false,
    })
    expect(fulfillSolAddr.claimRecordAddress).toBe(solV2Pda.toBase58())

    // 5. build_fulfill_token_from_treasury_tx (nonce and claimSeed+claimer)
    const fulfillTokNonce = await runtime.callTool('build_fulfill_token_from_treasury_tx', {
      pool: 'yZEC',
      wallet: wallet.toBase58(),
      nonce: 4,
      simulate: false,
    })
    expect(fulfillTokNonce.instructionName).toBe('fulfill_token_from_treasury')
    expect(fulfillTokNonce.claimRecordAddress).toBe(tokenV1Pda.toBase58())
    expect(fulfillTokNonce.claimer).toBe(claimer.toBase58())
    expect(fulfillTokNonce.lifecycle).toBe('unwinding')
    const expectedFulfillTokIx = await client.buildFulfillTokenFromTreasuryInstruction(5, 4, {
      userPublicKey: wallet,
      pool: tokenPool,
      claimRecord: claimRecordMap.get(tokenV1Pda.toBase58()),
    })
    const fulfillTokTx = Transaction.from(
      Buffer.from(fulfillTokNonce.unsignedTransactionBase64, 'base64')
    )
    expect(fulfillTokTx.instructions[0].data.equals(expectedFulfillTokIx.data)).toBe(true)
    expect(fulfillTokTx.instructions[0].keys.map((k) => k.pubkey.toBase58())).toEqual(
      expectedFulfillTokIx.keys.map((k) => k.pubkey.toBase58())
    )

    const fulfillTokSeed = await runtime.callTool('build_fulfill_token_from_treasury_tx', {
      pool: 'yZEC',
      wallet: wallet.toBase58(),
      claimSeed: 88,
      claimer: claimer.toBase58(),
      simulate: false,
    })
    expect(fulfillTokSeed.claimRecordAddress).toBe(tokenV2Pda.toBase58())

    // Pool-type mismatches and invalid target combinations fail closed with INVALID_ARGUMENT
    for (const [tool, badArgs] of [
      [
        'build_fulfill_sol_from_treasury_tx',
        { pool: 'yZEC', wallet: wallet.toBase58(), nonce: 4, simulate: false },
      ],
      [
        'build_fulfill_token_from_treasury_tx',
        { pool: 'ySOL', wallet: wallet.toBase58(), nonce: 11, simulate: false },
      ],
      ['build_fulfill_sol_from_treasury_tx', { pool: 0, wallet: wallet.toBase58() }],
      [
        'build_fulfill_sol_from_treasury_tx',
        { pool: 0, wallet: wallet.toBase58(), nonce: 1, claimSeed: 2, claimer: claimer.toBase58() },
      ],
      ['build_fulfill_sol_from_treasury_tx', { pool: 0, wallet: wallet.toBase58(), claimSeed: 2 }],
      [
        'build_fulfill_sol_from_treasury_tx',
        { pool: 0, wallet: wallet.toBase58(), nonce: 1, claimer: claimer.toBase58() },
      ],
      [
        'build_fulfill_sol_from_treasury_tx',
        {
          pool: 0,
          wallet: wallet.toBase58(),
          claimRecordAddress: PublicKey.default.toBase58(),
        },
      ],
    ]) {
      await expect(runtime.callTool(tool, badArgs)).rejects.toMatchObject({
        code: 'INVALID_ARGUMENT',
      })
    }
  })
})
