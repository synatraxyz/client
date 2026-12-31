import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import * as anchor from '@coral-xyz/anchor'
import { Keypair, PublicKey, ComputeBudgetProgram, SystemProgram, Transaction, TransactionMessage, VersionedTransaction } from '@solana/web3.js'
import {
  ASSOCIATED_TOKEN_PROGRAM_ID as SPL_ASSOCIATED_TOKEN_PROGRAM_ID,
  MintLayout,
  MINT_SIZE,
  TOKEN_PROGRAM_ID as SPL_TOKEN_PROGRAM_ID,
  unpackMint,
} from '@solana/spl-token'
import { JUPITER_V6_ALLOWED_PROGRAMS, SynatraClient, RATE_SCALE, SYNATRA_PROGRAM_ADDRESS, getAta, getPda, getPoolPda, getClaimRecordPda, previewStake, previewUnstake, resolveIdl, toExactU64 } from '../SynatraClient.js'
import {
  ASSOCIATED_TOKEN_PROGRAM_ID as CORE_ASSOCIATED_TOKEN_PROGRAM_ID,
  KeypairWallet,
  SPL_MINT_SIZE,
  TOKEN_PROGRAM_ID as CORE_TOKEN_PROGRAM_ID,
  U64_MAX,
  asPublicKey,
  decodePoolAccountBytes,
  fetchSplMint,
  normalizePoolAccount,
  parseSplMintAccount,
} from '../src/core.js'
import { JUPITER_V6_ALLOWED_PROGRAMS as ADMIN_JUPITER_V6_ALLOWED_PROGRAMS, SynatraAdminClient } from '../admin.js'

const { BN } = anchor.default
const ZERO_WINDOW = { headHour: 0n, buckets: Array(25).fill(0) }

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')

const RPC_URL = 'https://api.mainnet-beta.solana.com'
const SOL_MINT = 'So11111111111111111111111111111111111111111'

describe('Public vs Admin Surface Separation', () => {
  test('public SynatraClient uses reduced public IDL and exposes no admin mutators', () => {
    const client = new SynatraClient(RPC_URL)
    expect(client.surface).toBe('public')
    expect(client.idlTarget).toBe('deployed')
    expect(client.programPublicKey.toBase58()).toBe(SYNATRA_PROGRAM_ADDRESS)
    expect(client.idl.instructions.map((i) => i.name)).toEqual(['stake_sol', 'stake_token', 'unstake'])
    expect(client.setRates).toBeUndefined()
    expect(client.updateLimit).toBeUndefined()
    expect(client.fulfill).toBeUndefined()
    expect(client.withdraw).toBeUndefined()
    expect(client.updateAdmin).toBeUndefined()
    expect(client.updateManager).toBeUndefined()
    expect(client.updateOracle).toBeUndefined()
    expect(client.updateWithdrawer).toBeUndefined()
    expect(client.migratePool).toBeUndefined()
    expect(RATE_SCALE).toBe(100_000)
  })

  test('SynatraClient supports latest IDL target and cluster override', () => {
    const devProgram = Keypair.generate().publicKey.toBase58()
    const client = new SynatraClient(RPC_URL, null, undefined, 0, false, {
      idlTarget: 'latest',
      programAddress: devProgram,
    })
    expect(client.idlTarget).toBe('latest')
    expect(client.programPublicKey.toBase58()).toBe(devProgram)
    expect(client.idl.address).toBe(devProgram)
    expect(client.idl.instructions.map((i) => i.name)).toEqual(['stake_sol', 'stake_token', 'unstake'])
  })

  test('SynatraAdminClient exposes identical 20-instruction v3 ABI on deployed and latest IDL targets', async () => {
    const admin = new SynatraAdminClient(RPC_URL)
    const latestAdmin = new SynatraAdminClient(RPC_URL, null, undefined, 0, false, {
      idlTarget: 'latest',
    })
    expect(admin.surface).toBe('admin')
    expect(admin.idlTarget).toBe('deployed')
    expect(admin.idl.instructions.length).toBe(20)
    expect(latestAdmin.idl.instructions.length).toBe(20)
    expect(admin.idl.instructions.map((i) => i.name)).toEqual(
      latestAdmin.idl.instructions.map((i) => i.name)
    )
    expect(() => admin._requireMethod('nonexistentMethod')).toThrow(
      /not available on IDL target "deployed"/
    )
    expect(() => latestAdmin._requireMethod('nonexistentMethod')).toThrow(
      /not available on IDL target "latest"/
    )
  })

  test('SynatraAdminClient builds unsigned instructions for all 20-ABI admin methods on both targets with zero private keys', async () => {
    const deployedAdmin = new SynatraAdminClient(RPC_URL)
    const admin = new SynatraAdminClient(RPC_URL, null, undefined, 0, false, {
      idlTarget: 'latest',
    })
    expect(deployedAdmin.idl.instructions.length).toBe(20)
    expect(admin.idl.instructions.length).toBe(20)

    const signer = Keypair.generate().publicKey
    const manager = Keypair.generate().publicKey
    const oracle = Keypair.generate().publicKey
    const stakeToken = Keypair.generate().publicKey
    const receiptToken = Keypair.generate().publicKey
    const claimer = Keypair.generate().publicKey
    const destination = Keypair.generate().publicKey

    const initIx = await admin.buildInitializeInstruction(signer, { signer })
    expect(initIx.programId.equals(admin.programPublicKey)).toBe(true)

    const createSplIx = await admin.buildCreatePoolInstruction(
      {
        poolId: 2,
        manager,
        oracle,
        stakeToken,
        receiptToken,
        stakeRate: 100_000,
        unstakeRate: 100_000,
        receiptMaxSupply: 1_000_000_000,
      },
      { signer }
    )
    expect(createSplIx.keys.some((k) => k.pubkey.equals(getPoolPda(admin.programPublicKey, 2)))).toBe(true)
    expect(createSplIx.keys[3].pubkey.equals(stakeToken)).toBe(true)

    const createSolIx = await admin.buildCreatePoolInstruction(
      {
        poolId: 0,
        manager,
        stakeToken: null,
        receiptToken,
        stakeRate: 100_000,
        unstakeRate: 100_000,
        receiptMaxSupply: 1_000_000_000,
      },
      { signer }
    )
    expect(createSolIx.keys[3].pubkey.equals(admin.programPublicKey)).toBe(true)

    const ratesIx = await admin.buildSetRatesInstruction(0, 105_000, 104_500, { signer })
    expect(ratesIx.programId.equals(admin.programPublicKey)).toBe(true)

    const maxSupplyIx = await admin.buildSetMaxSupplyInstruction(0, 5_000_000, { signer: manager })
    expect(maxSupplyIx.programId.equals(admin.programPublicKey)).toBe(true)

    const fulfillSolIx = await admin.buildFulfillInstruction(0, 4, {
      signer,
      fromTreasury: true,
      pool: { stakeToken: new PublicKey(SOL_MINT), receiptToken },
      claimRecord: { claimer },
    })
    expect(
      fulfillSolIx.keys.some((k) => k.pubkey.equals(getClaimRecordPda(admin.programPublicKey, 0, 4)))
    ).toBe(true)

    const fulfillTokIx = await admin.buildFulfillInstruction(1, 7, {
      signer,
      fromTreasury: true,
      pool: { stakeToken, receiptToken },
      claimRecord: { claimer },
    })
    expect(fulfillTokIx.keys.length).toBe(11)
    expect(
      fulfillTokIx.keys[6].pubkey.equals(getAta(getPoolPda(admin.programPublicKey, 1), stakeToken))
    ).toBe(true)

    const withdrawSolIx = await admin.buildWithdrawInstruction(0, 500_000, destination, {
      manager,
      pool: { stakeToken: new PublicKey(SOL_MINT), receiptToken },
    })
    expect(withdrawSolIx.keys.some((k) => k.pubkey.equals(destination))).toBe(true)

    const withdrawTokIx = await admin.buildWithdrawInstruction(1, 500_000, destination, {
      manager,
      pool: { stakeToken, receiptToken },
    })
    expect(withdrawTokIx.keys.some((k) => k.pubkey.equals(destination))).toBe(true)

    expect((await admin.buildSetUnwindAuthorityInstruction(oracle, { signer })).keys).toHaveLength(2)
    expect((await admin.buildProposeAdminInstruction(manager, { signer })).keys).toHaveLength(2)
    expect((await admin.buildProposeAdminInstruction(null, { signer })).keys).toHaveLength(2)
    expect((await admin.buildAcceptAdminInstruction({ signer: manager })).keys).toHaveLength(2)
    expect((await admin.buildSetManagerInstruction(0, manager, { signer })).keys).toHaveLength(3)
    expect((await admin.buildSetOracleInstruction(0, oracle, { signer })).keys).toHaveLength(3)
    expect((await admin.buildSetWithdrawerInstruction(0, destination, { signer })).keys).toHaveLength(3)
    expect((await admin.buildFreezeInstruction(0, { signer: manager })).keys).toHaveLength(3)
    expect((await admin.buildFreezeInstruction(null, { signer })).keys[2].pubkey.equals(admin.programPublicKey)).toBe(true)
    expect((await admin.buildUnfreezeInstruction(0, { signer })).keys).toHaveLength(3)
    expect((await admin.buildUnwindInstruction({ signer: oracle })).keys).toHaveLength(2)

    expect((await deployedAdmin.buildUnwindInstruction({ signer: oracle })).keys).toHaveLength(2)
    expect((await deployedAdmin.buildSetMaxSupplyInstruction(0, 5_000_000, { signer: manager })).keys).toHaveLength(3)
  })

  test('public client builds unsigned stake/unstake instructions and composes Jupiter compute budget', async () => {
    const client = new SynatraClient(RPC_URL, null, undefined, 2500)
    const user = Keypair.generate().publicKey
    const receiptToken = Keypair.generate().publicKey

    const stakeIx = await client.buildStakeInstruction(0, 1_000_000, {
      userPublicKey: user,
      pool: { stakeToken: new PublicKey(SOL_MINT), receiptToken, nonce: 0 },
    })
    expect(stakeIx.programId.equals(client.programPublicKey)).toBe(true)

    const unstakeIx = await client.buildUnstakeInstruction(0, 500_000, {
      userPublicKey: user,
      pool: { stakeToken: new PublicKey(SOL_MINT), receiptToken, nonce: 3 },
    })
    expect(
      unstakeIx.keys.some((k) => k.pubkey.equals(getClaimRecordPda(client.programPublicKey, 0, 3)))
    ).toBe(true)

    const limitIx = ComputeBudgetProgram.setComputeUnitLimit({ units: 200_000 })
    const priceIx = ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 999 })
    const encoded = [limitIx, priceIx].map((ix) => ({
      programId: ix.programId.toBase58(),
      accounts: ix.keys.map((k) => ({
        pubkey: k.pubkey.toBase58(),
        isSigner: k.isSigner,
        isWritable: k.isWritable,
      })),
      data: Buffer.from(ix.data).toString('base64'),
    }))
    const composed = client._composeComputeBudget(encoded)
    expect(composed.length).toBe(2)
    const priceDecoded = composed.find((ix) => ix.data[0] === 3)
    const limitDecoded = composed.find((ix) => ix.data[0] === 2)
    expect(priceDecoded).toBeDefined()
    expect(limitDecoded).toBeDefined()
    expect(Buffer.from(priceDecoded.data).readBigUInt64LE(1)).toBe(2500n)
    expect(Buffer.from(limitDecoded.data).readUInt32LE(1)).toBe(200_000 + 120_000)
  })

  test('getPools reads dynamically from API without hardcoded [0, 1] filter', async () => {
    const client = new SynatraClient(RPC_URL, null, 'https://api.example.test')
    const origFetch = globalThis.fetch
    const mockPools = [0, 1, 2, 3, 4, 5].map((id) => ({ id }))
    globalThis.fetch = async (url) => {
      expect(url).toBe('https://api.example.test/pools')
      return { ok: true, json: async () => mockPools }
    }
    try {
      const pools = await client.getPools()
      expect(pools).toHaveLength(6)
    } finally {
      globalThis.fetch = origFetch
    }
  })

  test('getPools on-chain fallback batches pools and known receipt mints in one getMultipleAccountsInfo call', async () => {
    const client = new SynatraClient(RPC_URL, null, '')
    const receipt0 = Keypair.generate().publicKey
    const receipt1 = Keypair.generate().publicKey
    const makePool = async (id, receiptToken) => ({
      data: await client.program.coder.accounts.encode('pool', {
        id: new BN(id),
        manager: PublicKey.default,
        oracle: PublicKey.default,
        stakeToken: new PublicKey(SOL_MINT),
        receiptToken,
        stakeRate: new BN(105_000),
        unstakeRate: new BN(104_500),
        receiptMaxSupply: new BN(5_000_000),
        nonce: new BN(id),
        withdrawer: PublicKey.default,
        stakeWindow: ZERO_WINDOW,
        unstakeWindow: ZERO_WINDOW,
        frozen: false,
      }),
      owner: client.programPublicKey,
      lamports: 1,
      executable: false,
    })
    const makeMint = (supply) => {
      const data = Buffer.alloc(MINT_SIZE)
      MintLayout.encode(
        {
          mintAuthorityOption: 0,
          mintAuthority: PublicKey.default,
          supply: BigInt(supply),
          decimals: 6,
          isInitialized: true,
          freezeAuthorityOption: 0,
          freezeAuthority: PublicKey.default,
        },
        data
      )
      return { data, owner: SPL_TOKEN_PROGRAM_ID, lamports: 1, executable: false }
    }
    const accounts = new Map([
      [client._getPoolPublicKey(0).toBase58(), await makePool(0, receipt0)],
      [client._getPoolPublicKey(1).toBase58(), await makePool(1, receipt1)],
      [receipt0.toBase58(), makeMint(1234)],
      [receipt1.toBase58(), makeMint(5678)],
    ])
    const rpcCalls = []
    client.connection.getMultipleAccountsInfo = async (keys) => {
      rpcCalls.push(keys.length)
      return keys.map((k) => accounts.get(k.toBase58()) ?? null)
    }
    const pools = await client.getPools([0, 1], {
      knownReceiptMints: [receipt0.toBase58(), receipt1.toBase58()],
    })
    expect(rpcCalls).toEqual([4])
    expect(pools.map((p) => [p.id, p.currentSupply])).toEqual([
      [0, 1234],
      [1, 5678],
    ])
  })

  test('zap accepts string stakeAmount and rejects with signature/txError/failedProgramId/logs on on-chain failure', async () => {
    const user = Keypair.generate()
    const receiptToken = Keypair.generate().publicKey
    const client = new SynatraClient(RPC_URL, user, '')
    client.getPool = async () => ({
      stakeToken: new PublicKey(SOL_MINT),
      receiptToken,
      nonce: 0,
    })
    client.provider.wallet = { signTransaction: async (tx) => tx }
    const swapIx = SystemProgram.transfer({ fromPubkey: user.publicKey, toPubkey: user.publicKey, lamports: 1 })
    const swapInstructions = {
      swapInstruction: {
        programId: swapIx.programId.toBase58(),
        accounts: swapIx.keys.map((k) => ({ ...k, pubkey: k.pubkey.toBase58() })),
        data: Buffer.from(swapIx.data).toString('base64'),
      },
      addressLookupTableAddresses: [],
    }
    const sig = '5j7s8K9wQ2nR4tY6uV8xZ1aB3cD5eF7gH9iJ1kL3mN5oP7qR9sT2uV4wX6yZ8aB'
    const err = { InstructionError: [1, { Custom: 6001 }] }
    client.connection.getLatestBlockhash = async () => ({
      blockhash: Keypair.generate().publicKey.toBase58(),
      lastValidBlockHeight: 100,
    })
    client.connection.sendRawTransaction = async () => sig
    client.connection.confirmTransaction = async () => ({ value: { err } })
    client.connection.getTransaction = async () => ({ meta: { logMessages: ['Program failed'] } })

    let caught
    try {
      await client.zap(0, swapInstructions, '1000000')
    } catch (e) {
      caught = e
    }
    expect(caught).toBeDefined()
    expect(caught.signature).toBe(sig)
    expect(caught.txError).toEqual(err)
    expect(caught.failedProgramId).toBe(SystemProgram.programId.toBase58())
    expect(caught.logs).toEqual(['Program failed'])
  })

  test('_composeComputeBudget clamps CU limit to 1_400_000 and rejects <5-byte SetComputeUnitLimit (#26)', () => {
    const client = new SynatraClient(RPC_URL, null, '', 2500)
    const maxIx = ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 })
    const composed = client._composeComputeBudget([
      {
        programId: maxIx.programId.toBase58(),
        accounts: [],
        data: Buffer.from(maxIx.data).toString('base64'),
      },
    ])
    expect(composed).toHaveLength(2)
    expect(Buffer.from(composed[1].data).readUInt32LE(1)).toBe(1_400_000)

    expect(() =>
      client._composeComputeBudget([
        {
          programId: maxIx.programId.toBase58(),
          accounts: [],
          data: Buffer.from([2, 1]).toString('base64'),
        },
      ])
    ).toThrow(/Malformed SetComputeUnitLimit/)
  })

  test('_getAddressLookupTables chunks >16 keys and throws on missing/null ALT (#26)', async () => {
    const client = new SynatraClient(RPC_URL, null, '')
    const missing = Keypair.generate().publicKey.toBase58()
    client.connection.getMultipleAccountsInfo = async () => [null]
    await expect(client._getAddressLookupTables([missing])).rejects.toThrow(
      `Address lookup table not found: ${missing}`
    )

    const keys = Array.from({ length: 17 }, () => Keypair.generate().publicKey)
    const batches = []
    client.connection.getMultipleAccountsInfo = async (batch) => {
      batches.push(batch.length)
      return batch.map(() => null)
    }
    await expect(client._getAddressLookupTables(keys.map((k) => k.toBase58()))).rejects.toThrow(
      /Address lookup table not found/
    )
    expect(batches).toEqual([16, 1])
  })

  test('zap rejects unsupported tokenLedgerInstruction and includes otherInstructions (#26)', async () => {
    const user = Keypair.generate()
    const receiptToken = Keypair.generate().publicKey
    const client = new SynatraClient(RPC_URL, user, '')
    client.getPool = async () => ({
      stakeToken: new PublicKey(SOL_MINT),
      receiptToken,
      nonce: 0,
    })
    const swapIx = SystemProgram.transfer({
      fromPubkey: user.publicKey,
      toPubkey: user.publicKey,
      lamports: 1,
    })
    const encode = (ix) => ({
      programId: ix.programId.toBase58(),
      accounts: ix.keys.map((k) => ({ ...k, pubkey: k.pubkey.toBase58() })),
      data: Buffer.from(ix.data).toString('base64'),
    })
    await expect(
      client.zap(
        0,
        { swapInstruction: encode(swapIx), tokenLedgerInstruction: encode(swapIx) },
        '1000'
      )
    ).rejects.toThrow(/tokenLedgerInstruction/)

    client.provider.wallet = { signTransaction: async (tx) => tx }
    client.connection.getLatestBlockhash = async () => ({
      blockhash: Keypair.generate().publicKey.toBase58(),
      lastValidBlockHeight: 100,
    })
    client.connection.sendRawTransaction = async () => 'sig-other-ix'
    client.connection.confirmTransaction = async () => ({ value: { err: null } })
    const sig = await client.zap(
      0,
      {
        swapInstruction: encode(swapIx),
        otherInstructions: [encode(swapIx)],
        addressLookupTableAddresses: [],
      },
      '1000'
    )
    expect(sig).toBe('sig-other-ix')
  })

  test('confirmTransaction bounds hangs via abortSignal and checks getSignatureStatuses before timeout (#27)', async () => {
    const user = Keypair.generate()
    const receiptToken = Keypair.generate().publicKey
    const client = new SynatraClient(RPC_URL, user, '', 0, false, { confirmTimeoutMs: 25 })
    client.getPool = async () => ({
      stakeToken: new PublicKey(SOL_MINT),
      receiptToken,
      nonce: 0,
    })
    client.connection.getBalance = async () => 10_000_000
    client.connection.getLatestBlockhash = async () => ({
      blockhash: Keypair.generate().publicKey.toBase58(),
      lastValidBlockHeight: 100,
    })
    client.connection.sendRawTransaction = async () => 'sig-timeout'

    let capturedSignal
    client.connection.confirmTransaction = async (strategy) => {
      capturedSignal = strategy.abortSignal
      return new Promise(() => {})
    }
    client.connection.getSignatureStatuses = async () => ({ value: [null] })

    let caught
    try {
      await client.stake(0, 1000)
    } catch (e) {
      caught = e
    }
    expect(capturedSignal?.aborted).toBe(true)
    expect(caught?.timedOut).toBe(true)
    expect(caught?.signature).toBe('sig-timeout')

    // If the final getSignatureStatuses shows confirmed, avoid false timeout / double-submit.
    client.connection.getSignatureStatuses = async () => ({
      value: [{ confirmationStatus: 'confirmed', err: null }],
    })
    expect(await client.stake(0, 1000)).toBe('sig-timeout')
  })

  test('stake and unstake preserve Anchor txError and signature when the RPC node refuses getTransaction with 400 (#27)', async () => {
    const user = Keypair.generate()
    const receiptToken = Keypair.generate().publicKey
    const client = new SynatraClient(RPC_URL, user, '')
    client.getPool = async () => ({
      stakeToken: new PublicKey(SOL_MINT),
      receiptToken,
      nonce: 2,
    })
    client.connection.getBalance = async () => 10_000_000
    client.connection.getTokenAccountBalance = async () => ({ value: { amount: '10000000' } })
    client.connection.getLatestBlockhash = async () => ({
      blockhash: Keypair.generate().publicKey.toBase58(),
      lastValidBlockHeight: 100,
    })
    client.connection.sendRawTransaction = async () => 'sig-failed-6001'
    client.connection.confirmTransaction = async () => ({
      value: { err: { InstructionError: [0, { Custom: 6001 }] } },
    })
    client.connection.getTransaction = async () => {
      throw new Error("400 Bad Request: Method 'getTransaction' not allowed")
    }

    for (const run of [() => client.stake(0, 1000), () => client.unstake(0, 1000)]) {
      let caught
      try {
        await run()
      } catch (e) {
        caught = e
      }
      expect(caught?.signature).toBe('sig-failed-6001')
      expect(caught?.txError).toEqual({ InstructionError: [0, { Custom: 6001 }] })
      expect(caught?.failedProgramId).toBe(client.programPublicKey.toBase58())
    }
  })

  test('_validateTokenBalance rethrows RPC 429/500 verbatim while preserving missing-account message (#27)', async () => {
    const user = Keypair.generate()
    const mint = Keypair.generate().publicKey
    const client = new SynatraClient(RPC_URL, user, '')

    client.connection.getTokenAccountBalance = async () => {
      throw new Error('429 Too Many Requests')
    }
    await expect(client._validateTokenBalance(mint, 100)).rejects.toThrow('429 Too Many Requests')

    client.connection.getTokenAccountBalance = async () => {
      throw new Error('failed to get token account balance: Invalid param: could not find account')
    }
    await expect(client._validateTokenBalance(mint, 100)).rejects.toThrow(
      'Token account not found or insufficient balance'
    )
  })

  test('_getPoolsFromChain rethrows RPC errors, chunks >16 keys, and _fetchPoolCountFromChain uses DataView (#27)', async () => {
    const client = new SynatraClient(RPC_URL, null, '')
    client.connection.getMultipleAccountsInfo = async () => {
      throw new Error('RPC 429 rate limited')
    }
    await expect(client.getPools([0, 1])).rejects.toThrow('RPC 429 rate limited')

    const batches = []
    client.connection.getMultipleAccountsInfo = async (keys) => {
      batches.push(keys.length)
      return keys.map(() => null)
    }
    const mints = Array.from({ length: 9 }, () => Keypair.generate().publicKey.toBase58())
    const pools = await client.getPools([0, 1, 2, 3, 4, 5, 6, 7, 8], {
      knownReceiptMints: mints,
    })
    expect(pools).toEqual([])
    expect(batches).toEqual([16, 2])

    // Plain Uint8Array without Buffer.prototype.readBigUInt64LE
    const raw = new Uint8Array(49)
    raw.set([167, 232, 232, 177, 200, 108, 114, 127], 0)
    new DataView(raw.buffer).setBigUint64(40, 7n, true)
    client.connection.getAccountInfo = async () => ({
      data: raw,
      owner: client.programPublicKey,
      lamports: 1,
      executable: false,
    })
    expect(await client._fetchPoolCountFromChain()).toBe(7)
  })

  test('KeypairWallet signs legacy Transaction and VersionedTransaction and zap helpers run without global Buffer (#29)', async () => {
    const user = Keypair.generate()
    const wallet = new KeypairWallet(user)
    expect(wallet.publicKey.equals(user.publicKey)).toBe(true)

    const blockhash = Keypair.generate().publicKey.toBase58()
    const ix = SystemProgram.transfer({
      fromPubkey: user.publicKey,
      toPubkey: user.publicKey,
      lamports: 1,
    })
    const legacyTx = new Transaction({ feePayer: user.publicKey, recentBlockhash: blockhash }).add(ix)
    const v0Tx = new VersionedTransaction(
      new TransactionMessage({
        payerKey: user.publicKey,
        recentBlockhash: blockhash,
        instructions: [ix],
      }).compileToV0Message()
    )
    const [signedLegacy, signedV0] = await wallet.signAllTransactions([legacyTx, v0Tx])
    expect(signedLegacy.signatures[0].signature).not.toBeNull()
    expect(signedV0.signatures[0].some((b) => b !== 0)).toBe(true)

    const limitIx = ComputeBudgetProgram.setComputeUnitLimit({ units: 200_000 })
    const encodedLimit = {
      programId: limitIx.programId.toBase58(),
      accounts: [],
      data: Buffer.from(limitIx.data).toString('base64'),
    }
    const encodedSwap = {
      programId: ix.programId.toBase58(),
      accounts: ix.keys.map((k) => ({
        pubkey: k.pubkey.toBase58(),
        isSigner: k.isSigner,
        isWritable: k.isWritable,
      })),
      data: Buffer.from(ix.data).toString('base64'),
    }

    const client = new SynatraClient(RPC_URL, user, '')
    const originalBuffer = globalThis.Buffer
    globalThis.Buffer = undefined
    try {
      const deserialized = client._deserializeInstruction(encodedSwap)
      expect(deserialized.data).toEqual(new Uint8Array(ix.data))
      const budget = client._composeComputeBudget([encodedLimit])
      expect(budget).toHaveLength(1)
      const view = new DataView(
        budget[0].data.buffer,
        budget[0].data.byteOffset,
        budget[0].data.byteLength
      )
      expect(view.getUint32(1, true)).toBe(320_000)
    } finally {
      globalThis.Buffer = originalBuffer
    }
  })

  test('SynatraCore validates apiTimeoutMs, clones shared _inflight responses, drains errors, and validates URL params (#37)', async () => {
    for (const badTimeout of [-1, 1.5, NaN, Infinity, '100']) {
      expect(
        () => new SynatraClient(RPC_URL, null, 'https://api.example', 0, false, { apiTimeoutMs: badTimeout })
      ).toThrow(RangeError)
    }

    const client = new SynatraClient(RPC_URL, null, 'https://api.example', 0, false, {
      apiTimeoutMs: 50,
    })

    // Fallback AbortController path when AbortSignal.timeout is absent + _inflight clone isolation
    const originalFetch = globalThis.fetch
    const originalAbortSignalTimeout = AbortSignal.timeout
    let resolvePending
    globalThis.fetch = () =>
      new Promise((resolve) => {
        resolvePending = () =>
          resolve({
            ok: true,
            status: 200,
            json: async () => [{ id: 1 }, { id: 0 }],
          })
      })
    try {
      AbortSignal.timeout = undefined
      const p1 = client._fetchJson('/pools')
      const p2 = client._fetchJson('/pools')
      resolvePending()
      const [a, b] = await Promise.all([p1, p2])
      expect(a).not.toBe(b)
      a.push({ id: 99 })
      expect(b).toHaveLength(2)

      // Cancel response.body on !response.ok
      let cancelled = false
      globalThis.fetch = async () => ({
        ok: false,
        status: 500,
        body: {
          cancel: async () => {
            cancelled = true
          },
        },
      })
      await expect(client._fetchJson('/apys')).rejects.toThrow('HTTP error! status: 500')
      expect(cancelled).toBe(true)

      // getClaims wraps TypeError with cause
      const causeErr = new TypeError('fetch failed')
      globalThis.fetch = async () => {
        throw causeErr
      }
      let claimsErr
      try {
        await client.getClaims(Keypair.generate().publicKey)
      } catch (e) {
        claimsErr = e
      }
      expect(claimsErr?.message).toBe('Network error: Unable to fetch claims')
      expect(claimsErr?.cause).toBe(causeErr)
    } finally {
      AbortSignal.timeout = originalAbortSignalTimeout
      globalThis.fetch = originalFetch
    }

    await expect(client.getTransactions('../pools')).rejects.toThrow()
    await expect(client.getTransactions(Keypair.generate().publicKey.toBase58(), -1)).rejects.toThrow()
    await expect(client.getTransactions(Keypair.generate().publicKey.toBase58(), 10, 1.5)).rejects.toThrow()
    await expect(client.getPoolApy('../pools')).rejects.toThrow()
    await expect(client.getPoolApy(undefined)).rejects.toThrow()
    await expect(client.getPoolsHistory('abc')).rejects.toThrow(RangeError)
    await expect(client.getPoolsHistory(NaN)).rejects.toThrow(RangeError)
    await expect(client.getPoolsHistory(1.5)).rejects.toThrow(RangeError)
    await expect(client.getPoolsHistory(-5)).rejects.toThrow(RangeError)
  })

  test('2-seed ClaimRecord PDA handles >25 digits up to (u64::MAX, u64::MAX) and validates PDA inputs (#34)', async () => {
    const client = new SynatraClient(RPC_URL, null, '')
    expect(getClaimRecordPda(client.programPublicKey, '100000', '18446744073709551615').toBase58()).toBe(
      '95DpHtg9gExYkYsdYFViHLy3H5V8utF4Zy7F7cyHNpnK'
    )
    expect(
      getClaimRecordPda(client.programPublicKey, 18446744073709551615n, 18446744073709551615n).toBase58()
    ).toBe('8kCdZAQduwNaKTuHFku53PzPFY1WucZn4wG1oRYBM113')

    // Reject delimiter injection, undefined, negative, and unsafe values
    expect(() => getPoolPda(client.programPublicKey, undefined)).toThrow()
    expect(() => getPoolPda(client.programPublicKey, -1)).toThrow()
    expect(() => getPoolPda(client.programPublicKey, '1-2')).toThrow()
    expect(() => getClaimRecordPda(client.programPublicKey, '1-2', '3')).toThrow()
    expect(() => getClaimRecordPda(client.programPublicKey, '1', '2-3')).toThrow()
    expect(() => getClaimRecordPda(client.programPublicKey, 0, undefined)).toThrow()
    await expect(client.getClaimRecord(0, undefined)).rejects.toThrow()
    await expect(
      client.buildUnstakeInstruction(0, 100, {
        userPublicKey: Keypair.generate().publicKey,
        pool: { stakeToken: new PublicKey(SOL_MINT), receiptToken: Keypair.generate().publicKey },
      })
    ).rejects.toThrow(/pool\.nonce/)
  })

  test('normalizes API, chain-fallback, and getPool() shapes for SOL and SPL across all builders (#32)', async () => {
    const client = new SynatraClient(RPC_URL, null, '')
    const admin = new SynatraAdminClient(RPC_URL, null, '')
    const user = Keypair.generate().publicKey
    const signer = Keypair.generate().publicKey
    const destination = Keypair.generate().publicKey
    const claimer = Keypair.generate().publicKey
    const usdc = Keypair.generate().publicKey
    const ysol = Keypair.generate().publicKey
    const yusd = Keypair.generate().publicKey
    const wsol = 'So11111111111111111111111111111111111111112'

    const solShapes = [
      { id: 0, stakeToken: new PublicKey(SOL_MINT), receiptToken: ysol, nonce: 4 },
      { id: 0, stakeToken: 'SOL', receiptToken: 'ySOL', stakeTokenMint: wsol, receiptTokenMint: ysol.toBase58(), nonce: 4 },
      { id: 0, stakeTokenMint: SOL_MINT, receiptTokenMint: ysol.toBase58(), nonce: 4 },
    ]
    const splShapes = [
      { id: 1, stakeToken: usdc, receiptToken: yusd, nonce: 7 },
      { id: 1, stakeToken: 'USDC', receiptToken: 'yUSD', stakeTokenMint: usdc.toBase58(), receiptTokenMint: yusd.toBase58(), nonce: 7 },
      { id: 1, stakeTokenMint: usdc.toBase58(), receiptTokenMint: yusd.toBase58(), nonce: 7 },
    ]

    const solStakeIxs = []
    const splStakeIxs = []
    const solUnstakeIxs = []
    const splUnstakeIxs = []
    const solFulfillIxs = []
    const splFulfillIxs = []
    const solWithdrawIxs = []
    const splWithdrawIxs = []

    for (const pool of solShapes) {
      solStakeIxs.push(await client.buildStakeInstruction(0, 1000, { userPublicKey: user, pool }))
      solUnstakeIxs.push(await client.buildUnstakeInstruction(0, 1000, { userPublicKey: user, pool }))
      solFulfillIxs.push(await admin.buildFulfillInstruction(0, 4, { signer, pool, claimRecord: { claimer } }))
      solWithdrawIxs.push(await admin.buildWithdrawInstruction(0, 1000, destination, { manager: signer, pool }))
    }
    for (const pool of splShapes) {
      splStakeIxs.push(await client.buildStakeInstruction(1, 1000, { userPublicKey: user, pool }))
      splUnstakeIxs.push(await client.buildUnstakeInstruction(1, 1000, { userPublicKey: user, pool }))
      splFulfillIxs.push(await admin.buildFulfillInstruction(1, 7, { signer, pool, claimRecord: { claimer } }))
      splWithdrawIxs.push(await admin.buildWithdrawInstruction(1, 1000, destination, { manager: signer, pool }))
    }

    for (const group of [solStakeIxs, splStakeIxs, solUnstakeIxs, splUnstakeIxs, solFulfillIxs, splFulfillIxs, solWithdrawIxs, splWithdrawIxs]) {
      for (let i = 1; i < group.length; i++) {
        expect(Buffer.from(group[i].data)).toEqual(Buffer.from(group[0].data))
        expect(group[i].keys.map((k) => k.pubkey.toBase58())).toEqual(group[0].keys.map((k) => k.pubkey.toBase58()))
      }
    }
    expect(solStakeIxs[0].keys).toHaveLength(9) // stake_sol
    expect(splStakeIxs[0].keys).toHaveLength(12) // stake_token
    expect(solFulfillIxs[0].keys).toHaveLength(6) // fulfill_sol
    expect(splFulfillIxs[0].keys).toHaveLength(11) // fulfill_token
    expect(solWithdrawIxs[0].keys).toHaveLength(4) // withdraw_sol
    expect(splWithdrawIxs[0].keys).toHaveLength(10) // withdraw_token

    // Ambiguous raw Wrapped SOL mint without native SOL marker is rejected loudly
    await expect(
      client.buildStakeInstruction(0, 1000, {
        userPublicKey: user,
        pool: { stakeToken: wsol, receiptToken: ysol },
      })
    ).rejects.toThrow(/Wrapped SOL/)

    // _getPoolsFromChain includes address, manager, and oracle
    const managerKey = Keypair.generate().publicKey
    const oracleKey = Keypair.generate().publicKey
    const pool0Pda = client._getPoolPublicKey(0)
    const encodedPool = await client.program.coder.accounts.encode('pool', {
      id: new BN(0),
      manager: managerKey,
      oracle: oracleKey,
      stakeToken: new PublicKey(SOL_MINT),
      receiptToken: ysol,
      stakeRate: new BN(100_000),
      unstakeRate: new BN(100_000),
      receiptMaxSupply: new BN(1_000_000),
      nonce: new BN(1),
      withdrawer: PublicKey.default,
      stakeWindow: ZERO_WINDOW,
      unstakeWindow: ZERO_WINDOW,
      frozen: false,
    })
    client.connection.getMultipleAccountsInfo = async (keys) =>
      keys.map((k) =>
        k.equals(pool0Pda)
          ? { data: encodedPool, owner: client.programPublicKey, lamports: 1, executable: false }
          : null
      )
    const [chainPool] = await client._getPoolsFromChain([0])
    expect(chainPool.address).toBe(pool0Pda.toBase58())
    expect(chainPool.manager).toBe(managerKey.toBase58())
    expect(chainPool.oracle).toBe(oracleKey.toBase58())
  })

  test('blocks claim replay, pool/nonce/type mismatches, and invalid admin/role pubkeys (#33)', async () => {
    const client = new SynatraClient(RPC_URL, null, '')
    const admin = new SynatraAdminClient(RPC_URL, null, '', 0, false, { idlTarget: 'latest' })
    const user = Keypair.generate().publicKey
    const signer = Keypair.generate().publicKey
    const claimer = Keypair.generate().publicKey
    const usdc = Keypair.generate().publicKey
    const yusd = Keypair.generate().publicKey

    await expect(
      client.buildStakeInstruction(1, 1000, {
        userPublicKey: user,
        pool: { id: 0, stakeToken: usdc, receiptToken: yusd },
      })
    ).rejects.toThrow(/Pool ID mismatch/)
    await expect(
      client.buildUnstakeInstruction(1, 1000, {
        userPublicKey: user,
        pool: { id: 0, stakeToken: usdc, receiptToken: yusd, nonce: 0 },
      })
    ).rejects.toThrow(/Pool ID mismatch/)

    await expect(
      admin.buildFulfillSolInstruction(0, 4, {
        signer,
        claimRecord: { poolId: 0, nonce: 4, claimer, fulfilled: true },
      })
    ).rejects.toThrow(/already fulfilled/)
    await expect(
      admin.buildFulfillSolInstruction(1, 5, {
        signer,
        claimRecord: { poolId: 0, nonce: 5, claimer, fulfilled: false },
      })
    ).rejects.toThrow(/pool mismatch/)
    await expect(
      admin.buildFulfillSolInstruction(1, 5, {
        signer,
        claimRecord: { poolId: 1, nonce: 99, claimer, fulfilled: false },
      })
    ).rejects.toThrow(/nonce mismatch/)
    await expect(
      admin.buildFulfillSolInstruction(1, 5, {
        signer,
        pool: { id: 1, stakeToken: usdc },
        claimRecord: { claimer },
      })
    ).rejects.toThrow(/Pool type mismatch/)
    await expect(
      admin.buildFulfillTokenInstruction(0, 5, {
        signer,
        pool: { id: 0, stakeToken: new PublicKey(SOL_MINT) },
        claimRecord: { claimer },
      })
    ).rejects.toThrow(/Pool type mismatch/)

    const deployedAdmin = new SynatraAdminClient(RPC_URL, null, '')
    await expect(
      deployedAdmin.buildProposeAdminInstruction(PublicKey.default, { signer })
    ).rejects.toThrow(/default public key/)
    await expect(
      deployedAdmin.buildSetManagerInstruction(0, PublicKey.default, { signer })
    ).rejects.toThrow(/default public key/)
    await expect(
      admin.buildSetUnwindAuthorityInstruction(PublicKey.default, { signer })
    ).rejects.toThrow(/default public key/)
    await expect(
      admin.buildProposeAdminInstruction(PublicKey.default, { signer })
    ).rejects.toThrow(/default public key/)
    await expect(
      admin.buildSetManagerInstruction(0, PublicKey.default, { signer })
    ).rejects.toThrow(/default public key/)
    await expect(
      admin.buildSetOracleInstruction(0, PublicKey.default, { signer })
    ).rejects.toThrow(/default public key/)
    await expect(
      admin.buildSetWithdrawerInstruction(0, PublicKey.default, { signer })
    ).rejects.toThrow(/default public key/)
    await expect(
      admin.buildCreatePoolInstruction(
        {
          poolId: 0,
          manager: signer,
          oracle: PublicKey.default,
          stakeToken: usdc,
          receiptToken: yusd,
          stakeRate: 100_000,
          unstakeRate: 100_000,
          receiptMaxSupply: 1_000,
        },
        { signer }
      )
    ).rejects.toThrow(/default public key/)
    await expect(
      admin.buildCreatePoolInstruction(
        {
          poolId: 0,
          manager: signer,
          withdrawer: PublicKey.default,
          stakeToken: usdc,
          receiptToken: yusd,
          stakeRate: 100_000,
          unstakeRate: 100_000,
          receiptMaxSupply: 1_000,
        },
        { signer }
      )
    ).rejects.toThrow(/default public key/)
  })

  test('avoids global setProvider pollution, syncs/snapshots wallets, rethrows RPC errors, and blocks dust loss (#36)', async () => {
    const anchorNs = { ...anchor }
    const anchorMod = anchorNs.default || anchorNs
    const sentinel = { sentinel: true }
    anchorMod.setProvider(sentinel)

    const kp1 = Keypair.generate()
    const kp2 = Keypair.generate()
    const c1 = new SynatraClient(RPC_URL, kp1, '')
    const c2 = new SynatraClient(RPC_URL, kp2, '')
    expect(anchorMod.getProvider()).toBe(sentinel)

    // setWallet / removeWallet / setProvider synchronization
    c1.setWallet(new KeypairWallet(kp2))
    expect(c1.provider.publicKey.equals(kp2.publicKey)).toBe(true)
    expect(c1.userPublicKey.equals(kp2.publicKey)).toBe(true)
    c1.setWallet(null)
    expect(c1.provider.publicKey).toBeUndefined()
    expect(c1.userPublicKey).toBeUndefined()
    c1.setWallet(new KeypairWallet(kp1))
    expect(() => c1.setProvider(null)).toThrow(TypeError)
    c1.setProvider({ connection: c1.connection, wallet: {} })
    expect(c1.userPublicKey).toBeUndefined()

    // Wallet-switch race protection: snapshot signer+wallet before awaits
    const receiptToken = Keypair.generate().publicKey
    const raceClient = new SynatraClient(RPC_URL, kp1, '')
    const signedWith = []
    raceClient.setWallet({
      publicKey: kp1.publicKey,
      signTransaction: async (tx) => {
        signedWith.push('kp1')
        tx.sign([kp1])
        return tx
      },
    })
    raceClient.getPool = async () => {
      raceClient.setWallet(new KeypairWallet(kp2))
      return {
        id: 0,
        stakeToken: new PublicKey(SOL_MINT),
        receiptToken,
        stakeRate: 100_000,
        unstakeRate: 100_000,
        nonce: 0,
      }
    }
    raceClient.connection.getBalance = async () => 10_000_000
    raceClient.connection.getLatestBlockhash = async () => ({
      blockhash: Keypair.generate().publicKey.toBase58(),
      lastValidBlockHeight: 100,
    })
    raceClient.connection.sendRawTransaction = async () => 'sig-race-ok'
    raceClient.connection.confirmTransaction = async () => ({ value: { err: null } })
    expect(await raceClient.stake(0, 1000)).toBe('sig-race-ok')
    expect(signedWith).toEqual(['kp1'])

    // RPC error propagation vs missing account, plus non-mutating getPool via getAccountInfo
    const rawPool = {
      id: new BN(0),
      manager: PublicKey.default,
      oracle: PublicKey.default,
      stakeToken: new PublicKey(SOL_MINT),
      receiptToken,
      stakeRate: new BN(198_290),
      unstakeRate: new BN(100_000),
      receiptMaxSupply: new BN(1_000_000),
      nonce: new BN(0),
      withdrawer: PublicKey.default,
      stakeWindow: ZERO_WINDOW,
      unstakeWindow: ZERO_WINDOW,
      frozen: false,
    }
    const encodedPoolBytes = await c2.program.coder.accounts.encode('pool', rawPool)
    const encodedSnapshot = Buffer.from(encodedPoolBytes)
    c2.program.account.pool.fetch = async () => {
      throw new Error('getPool must not call program.account.pool.fetch')
    }
    c2.connection.getAccountInfo = async () => ({
      data: encodedPoolBytes,
      owner: c2.programPublicKey,
      lamports: 1,
      executable: false,
    })
    const fetched = await c2.getPool(0)
    expect(fetched.id).toBe(0)
    expect(BN.isBN(rawPool.id)).toBe(true)
    expect(Buffer.compare(encodedPoolBytes, encodedSnapshot)).toBe(0)

    c2.connection.getAccountInfo = async () => ({
      data: encodedPoolBytes,
      owner: SystemProgram.programId,
      lamports: 1,
      executable: false,
    })
    await expect(c2.getPool(0)).rejects.toThrow('Invalid Pool account owner')

    c2.connection.getAccountInfo = async () => null
    expect(await c2.getPool(0)).toBeNull()
    c2.connection.getAccountInfo = async () => {
      throw new Error('429 Too Many Requests')
    }
    await expect(c2.getPool(0)).rejects.toThrow('429 Too Many Requests')

    c2.program.account.claimRecord.fetch = async () => {
      throw new Error('Account does not exist or has no data abc')
    }
    expect(await c2.getClaimRecord(0, 0)).toBeNull()
    c2.program.account.claimRecord.fetch = async () => {
      throw new Error('503 Service Unavailable')
    }
    await expect(c2.getClaimRecord(0, 0)).rejects.toThrow('503 Service Unavailable')

    const admin = new SynatraAdminClient(RPC_URL, null, '')
    admin.getPool = async () => ({ stakeToken: Keypair.generate().publicKey, receiptToken })
    admin.connection.getTokenAccountBalance = async () => {
      throw new Error('429 Too Many Requests')
    }
    await expect(admin.getPoolBalance(1)).rejects.toThrow('429 Too Many Requests')
    admin.connection.getTokenAccountBalance = async () => {
      throw new Error('could not find account')
    }
    expect(await admin.getPoolBalance(1)).toBe(0)

    // Dust zero-mint & zero-payout rejection while preview helpers still return 0n
    expect(previewStake(1, 100_001)).toBe(0n)
    expect(previewUnstake(1, 50_000)).toBe(0n)
    await expect(
      c2.buildStakeInstruction(0, 1, {
        userPublicKey: kp1.publicKey,
        pool: { stakeToken: new PublicKey(SOL_MINT), receiptToken, stakeRate: 198_290 },
      })
    ).rejects.toThrow(/rounds down to 0/)
    await expect(
      c2.buildUnstakeInstruction(0, 1, {
        userPublicKey: kp1.publicKey,
        pool: { stakeToken: new PublicKey(SOL_MINT), receiptToken, unstakeRate: 50_000, nonce: 0 },
      })
    ).rejects.toThrow(/rounds down to 0/)
  })

  test('SynatraAdminClient uses blockheight confirmation, custom providers, single-read fulfill, and parallel token fulfill (#38)', async () => {
    const admin = new SynatraAdminClient(RPC_URL, null, '')
    const signer = Keypair.generate()
    const stakeToken = Keypair.generate().publicKey
    const receiptToken = Keypair.generate().publicKey
    const claimer = Keypair.generate().publicKey

    let confirmedWithStrategy = false
    admin.setProvider({
      connection: {
        commitment: 'confirmed',
        getLatestBlockhash: async () => ({
          blockhash: Keypair.generate().publicKey.toBase58(),
          lastValidBlockHeight: 777,
        }),
        sendRawTransaction: async () => 'sig-admin-create',
        confirmTransaction: async (strategy) => {
          confirmedWithStrategy = strategy.lastValidBlockHeight === 777
          return { value: { err: null } }
        },
        getTransaction: async () => {
          throw new Error('400 Bad Request')
        },
      },
      publicKey: signer.publicKey,
      wallet: new KeypairWallet(signer),
    })

    const createSig = await admin.createPool({
      poolId: 2,
      manager: signer.publicKey,
      oracle: signer.publicKey,
      stakeToken,
      receiptToken,
      stakeRate: 100_000,
      unstakeRate: 100_000,
      receiptMaxSupply: 1_000_000,
    })
    expect(createSig).toBe('sig-admin-create')
    expect(confirmedWithStrategy).toBe(true)

    // fulfill() fetches getPool only once for SPL pool
    let poolCalls = 0
    admin.getPool = async () => {
      poolCalls += 1
      return { id: 1, stakeToken, receiptToken, nonce: 5 }
    }
    admin.getClaimRecord = async () => ({ poolId: 1, nonce: 5, claimer, fulfilled: false })
    admin.connection.sendRawTransaction = async () => 'sig-admin-fulfill'
    expect(await admin.fulfill(1, 5)).toBe('sig-admin-fulfill')
    expect(poolCalls).toBe(1)

    // buildFulfillTokenInstruction resolves missing pool and claimRecord concurrently
    const order = []
    let releasePool
    admin.getPool = () =>
      new Promise((resolve) => {
        order.push('pool:start')
        releasePool = () => resolve({ id: 1, stakeToken, receiptToken })
      })
    admin.getClaimRecord = async () => {
      order.push('claim:start')
      return { poolId: 1, nonce: 5, claimer, fulfilled: false }
    }
    const ixPromise = admin.buildFulfillTokenInstruction(1, 5, { signer: signer.publicKey })
    await Promise.resolve()
    expect(order).toEqual(['pool:start', 'claim:start'])
    releasePool()
    const ix = await ixPromise
    expect(ix.keys).toHaveLength(11)
  })

  test('hardens zap() parallelism/CU/ALT, pool discovery, Global check, validation, and getWithdrawableSol (#40)', async () => {
    const user = Keypair.generate()
    const receiptToken = Keypair.generate().publicKey
    const client = new SynatraClient(RPC_URL, user, '', 0)

    // Non-ComputeBudget instruction starting with byte 3 passes through untouched; Jupiter CU price preserved when priorityFee === 0; default CU limit added
    const swapIx = SystemProgram.transfer({ fromPubkey: user.publicKey, toPubkey: user.publicKey, lamports: 1 })
    const customByte3Ix = {
      programId: SystemProgram.programId.toBase58(),
      accounts: [{ pubkey: user.publicKey.toBase58(), isSigner: false, isWritable: false }],
      data: Buffer.from([3, 1, 2, 3, 4]).toString('base64'),
    }
    const jupPriceIx = ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 4321 })
    const composed = client._composeComputeBudget([
      customByte3Ix,
      {
        programId: jupPriceIx.programId.toBase58(),
        accounts: [],
        data: Buffer.from(jupPriceIx.data).toString('base64'),
      },
    ])
    expect(composed.some((ix) => ix.programId.equals(SystemProgram.programId) && ix.data[0] === 3)).toBe(true)
    expect(composed.some((ix) => ix.programId.equals(ComputeBudgetProgram.programId) && ix.data[0] === 3)).toBe(true)
    expect(composed.some((ix) => ix.programId.equals(ComputeBudgetProgram.programId) && ix.data[0] === 2)).toBe(true)

    // Rejects non-ALT owner
    const altKey = Keypair.generate().publicKey.toBase58()
    client.connection.getMultipleAccountsInfo = async () => [
      { data: Buffer.alloc(64), owner: SystemProgram.programId, lamports: 1, executable: false },
    ]
    await expect(client._getAddressLookupTables([altKey])).rejects.toThrow(/owner/)

    // zap validates swapInstruction up front before RPC and executes 3 independent calls in parallel
    await expect(client.zap(0, {}, 1000)).rejects.toThrow(/missing swapInstruction/)
    const started = []
    let releaseStake
    client.getPool = () =>
      new Promise((resolve) => {
        started.push('pool')
        releaseStake = () =>
          resolve({ id: 0, stakeToken: new PublicKey(SOL_MINT), receiptToken, nonce: 0 })
      })
    client.connection.getMultipleAccountsInfo = async () => {
      started.push('alt')
      return []
    }
    client.connection.getLatestBlockhash = async () => {
      started.push('blockhash')
      return { blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 100 }
    }
    let sentTxCount = 0
    client.connection.sendRawTransaction = async (raw) => {
      sentTxCount += 1
      return `sig-zap-${raw.length > 0}`
    }
    client.connection.confirmTransaction = async () => ({ value: { err: null } })
    const zapPromise = client.zap(
      0,
      {
        swapInstruction: {
          programId: swapIx.programId.toBase58(),
          accounts: swapIx.keys.map((k) => ({ ...k, pubkey: k.pubkey.toBase58() })),
          data: Buffer.from(swapIx.data).toString('base64'),
        },
        addressLookupTableAddresses: [],
      },
      1000
    )
    await Promise.resolve()
    expect(started).toContain('pool')
    expect(started).toContain('blockhash')
    releaseStake()
    expect(await zapPromise).toBe('sig-zap-true')
    expect(sentTxCount).toBe(1)

    // stake() skips no-op priority fee when 0 and adds it when > 0
    let seenIxCounts = []
    client.getPool = async () => ({
      id: 0,
      stakeToken: new PublicKey(SOL_MINT),
      receiptToken,
      nonce: 0,
    })
    client.connection.getBalance = async () => 10_000_000
    client._sendAndConfirmInstructions = async (ixs) => {
      seenIxCounts.push(ixs.length)
      return 'sig-ok'
    }
    await client.stake(0, 1000)
    client.setPriorityFee(500)
    await client.stake(0, 1000)
    expect(seenIxCounts).toEqual([1, 2])

    // getPools filters API response when poolIds is specified
    const apiClient = new SynatraClient(RPC_URL, null, 'https://api.example')
    const origFetch = globalThis.fetch
    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      json: async () => [{ id: 0 }, { id: 1 }, { id: 5 }],
    })
    try {
      expect(await apiClient.getPools([5, 0])).toEqual([{ id: 0 }, { id: 5 }])
    } finally {
      globalThis.fetch = origFetch
    }

    // _fetchPoolCountFromChain rejects wrong owner, <49B, and wrong discriminator
    const badGlobalClient = new SynatraClient(RPC_URL, null, '')
    badGlobalClient.connection.getAccountInfo = async () => ({
      data: new Uint8Array(49),
      owner: SystemProgram.programId,
      lamports: 1,
      executable: false,
    })
    await expect(badGlobalClient._fetchPoolCountFromChain()).rejects.toThrow(/owner/)
    badGlobalClient.connection.getAccountInfo = async () => ({
      data: new Uint8Array(47),
      owner: badGlobalClient.programPublicKey,
      lamports: 1,
      executable: false,
    })
    await expect(badGlobalClient._fetchPoolCountFromChain()).rejects.toThrow(/Truncated/)
    badGlobalClient.connection.getAccountInfo = async () => ({
      data: new Uint8Array(48),
      owner: badGlobalClient.programPublicKey,
      lamports: 1,
      executable: false,
    })
    await expect(badGlobalClient._fetchPoolCountFromChain()).rejects.toThrow(/discriminator/)

    // toExactU64, _validatePoolId lossless u64 round-trip, resolveIdl, getPda, priorityFee, getSignatureSlot opts
    expect(() => toExactU64(-1)).toThrow(RangeError)
    expect(() => toExactU64(1n << 64n)).toThrow(RangeError)
    expect(() => toExactU64('0x10')).toThrow(RangeError)
    expect(() => toExactU64(1e21)).toThrow(RangeError)
    expect(() => toExactU64(NaN)).toThrow(RangeError)
    expect(() => client._validatePoolId(1e21)).toThrow(/Invalid pool ID/)
    expect(() => client._validatePoolId('9007199254740993')).not.toThrow()
    expect(() => getPoolPda(client.programPublicKey, '9007199254740993')).not.toThrow()
    expect(() => getPda(client.programPublicKey, undefined)).toThrow(TypeError)
    expect(() => resolveIdl({ surface: 'toString' })).toThrow(/Invalid IDL surface/)
    expect(() => resolveIdl({ programAddress: '' })).toThrow(/Missing programAddress/)
    expect(() => client.setPriorityFee(-1)).toThrow(RangeError)

    let capturedStatusOpts
    client.connection.getSignatureStatus = async (_sig, opts) => {
      capturedStatusOpts = opts
      return { value: { slot: 99 } }
    }
    expect(await client.getSignatureSlot('sig', { searchTransactionHistory: true })).toBe(99)
    expect(capturedStatusOpts).toEqual({ searchTransactionHistory: true })

    // admin.getWithdrawableSol rejects non-program owner, non-SOL pool, and uses exact BigInt math
    const admin = new SynatraAdminClient(RPC_URL, null, '')
    admin.connection.getAccountInfo = async () => ({
      data: Buffer.alloc(0),
      owner: SystemProgram.programId,
      lamports: 1_000_000_000,
      executable: false,
    })
    await expect(admin.getWithdrawableSol(999)).rejects.toThrow(/owner/)

    const splPoolData = await admin.program.coder.accounts.encode('pool', {
      id: new BN(1),
      manager: PublicKey.default,
      oracle: PublicKey.default,
      stakeToken: Keypair.generate().publicKey,
      receiptToken,
      stakeRate: new BN(100_000),
      unstakeRate: new BN(100_000),
      receiptMaxSupply: new BN(1_000_000),
      nonce: new BN(0),
      withdrawer: PublicKey.default,
      stakeWindow: ZERO_WINDOW,
      unstakeWindow: ZERO_WINDOW,
      frozen: false,
    })
    admin.connection.getAccountInfo = async () => ({
      data: splPoolData,
      owner: admin.programPublicKey,
      lamports: 1_000_000_000,
      executable: false,
    })
    await expect(admin.getWithdrawableSol(1)).rejects.toThrow(/native SOL/)

    const solPoolData = await admin.program.coder.accounts.encode('pool', {
      id: new BN(0),
      manager: PublicKey.default,
      oracle: PublicKey.default,
      stakeToken: new PublicKey(SOL_MINT),
      receiptToken,
      stakeRate: new BN(100_000),
      unstakeRate: new BN(100_000),
      receiptMaxSupply: new BN(1_000_000),
      nonce: new BN(0),
      withdrawer: PublicKey.default,
      stakeWindow: ZERO_WINDOW,
      unstakeWindow: ZERO_WINDOW,
      frozen: false,
    })
    admin.connection.getAccountInfo = async () => ({
      data: solPoolData,
      owner: admin.programPublicKey,
      lamports: 9_007_199_254_741_993n,
      executable: false,
    })
    admin.connection.getMinimumBalanceForRentExemption = async () => 1000
    expect(await admin.getWithdrawableSol(0)).toBe('9007199254740993')
  })

  test('parseSplMintAccount matches @solana/spl-token without Buffer and separates admin IDLs (#39)', async () => {
    expect(CORE_TOKEN_PROGRAM_ID.equals(SPL_TOKEN_PROGRAM_ID)).toBe(true)
    expect(CORE_ASSOCIATED_TOKEN_PROGRAM_ID.equals(SPL_ASSOCIATED_TOKEN_PROGRAM_ID)).toBe(true)
    expect(SPL_MINT_SIZE).toBe(MINT_SIZE)

    const mintPubkey = Keypair.generate().publicKey
    const mintAuth = Keypair.generate().publicKey
    const freezeAuth = Keypair.generate().publicKey
    const encodeMint = ({ supply, decimals, isInitialized = true, withAuth = false }) => {
      const buf = Buffer.alloc(MINT_SIZE)
      MintLayout.encode(
        {
          mintAuthorityOption: withAuth ? 1 : 0,
          mintAuthority: withAuth ? mintAuth : PublicKey.default,
          supply,
          decimals,
          isInitialized,
          freezeAuthorityOption: withAuth ? 1 : 0,
          freezeAuthority: withAuth ? freezeAuth : PublicKey.default,
        },
        buf
      )
      return { data: new Uint8Array(buf), owner: SPL_TOKEN_PROGRAM_ID, lamports: 1, executable: false }
    }

    for (const sample of [
      { supply: 0n, decimals: 0, withAuth: false },
      { supply: 1_234_567n, decimals: 6, withAuth: true },
      { supply: 9_007_199_254_740_993n, decimals: 9, withAuth: false },
      { supply: 18_446_744_073_709_551_615n, decimals: 9, withAuth: true },
    ]) {
      const accountInfo = encodeMint(sample)
      const originalBuffer = globalThis.Buffer
      globalThis.Buffer = undefined
      let parsed
      try {
        parsed = parseSplMintAccount(accountInfo)
      } finally {
        globalThis.Buffer = originalBuffer
      }
      const spl = unpackMint(mintPubkey, {
        ...accountInfo,
        data: Buffer.from(accountInfo.data),
      })
      expect(parsed.supply).toBe(spl.supply)
      expect(parsed.decimals).toBe(spl.decimals)
      expect(parsed.isInitialized).toBe(spl.isInitialized)
      expect(parsed.mintAuthority?.toBase58() ?? null).toBe(spl.mintAuthority?.toBase58() ?? null)
      expect(parsed.freezeAuthority?.toBase58() ?? null).toBe(
        spl.freezeAuthority?.toBase58() ?? null
      )
    }

    expect(() => parseSplMintAccount(null)).toThrow(/not found/)
    expect(() =>
      parseSplMintAccount({ data: new Uint8Array(82), owner: SystemProgram.programId })
    ).toThrow(/owner/)
    expect(() =>
      parseSplMintAccount({ data: new Uint8Array(81), owner: SPL_TOKEN_PROGRAM_ID })
    ).toThrow(/size/)
    expect(() =>
      parseSplMintAccount({ data: new Uint8Array(83), owner: SPL_TOKEN_PROGRAM_ID })
    ).toThrow(/size/)
    expect(() =>
      parseSplMintAccount(encodeMint({ supply: 10n, decimals: 6, isInitialized: false }))
    ).toThrow(/not initialized/)

    const mockConn = {
      getAccountInfo: async () => encodeMint({ supply: 42n, decimals: 9 }),
    }
    const fetched = await fetchSplMint(mockConn, mintPubkey)
    expect(fetched.address.equals(mintPubkey)).toBe(true)
    expect(fetched.supply).toBe(42n)
    expect(fetched.decimals).toBe(9)

    // Public core/SynatraClient modules must never import admin IDLs or @solana/spl-token
    const coreSrc = fs.readFileSync(path.join(ROOT, 'src', 'core.js'), 'utf8')
    const publicIdlsSrc = fs.readFileSync(path.join(ROOT, 'src', 'idls-public.js'), 'utf8')
    const clientSrc = fs.readFileSync(path.join(ROOT, 'SynatraClient.js'), 'utf8')
    for (const forbidden of [
      '@solana/spl-token',
      'deployed.json',
      'latest.json',
      'idls-admin',
      'resolve-idl',
    ]) {
      expect(coreSrc).not.toContain(forbidden)
      expect(publicIdlsSrc).not.toContain(forbidden)
    }
    expect(clientSrc).not.toContain('idls-admin')
    expect(clientSrc).toMatch(/^export \{ resolveIdl \} from '\.\/src\/resolve-idl\.js'$/m)
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
    expect(pkg.sideEffects).toBe(false)
    expect(pkg.dependencies['@solana/spl-token']).toBeUndefined()
    expect(pkg.devDependencies['@solana/spl-token']).toBeDefined()

    const pubClient = new SynatraClient(RPC_URL)
    const pubNames = pubClient.idl.instructions.map((ix) => ix.name)
    expect(pubNames).not.toContain('update_admin')
    expect(pubNames).not.toContain('withdraw_sol')
    expect(pubNames).not.toContain('create_pool')
    expect(pubNames).not.toContain('set_rates')
    const fullAdminIdl = resolveIdl({ surface: 'admin' })
    expect(fullAdminIdl.instructions.map((ix) => ix.name)).toContain('withdraw_sol')
  })

  test('offline mutators: all 12 SynatraAdminClient .rpc() methods, setProvider/removeWallet, getPool errors, and stake/unstake/zap happy paths (#44)', async () => {
    const signer = Keypair.generate()
    const manager = Keypair.generate().publicKey
    const oracle = Keypair.generate().publicKey
    const stakeToken = Keypair.generate().publicKey
    const receiptToken = Keypair.generate().publicKey
    const claimer = Keypair.generate().publicKey
    const destination = Keypair.generate().publicKey

    // 1. All signed admin mutators (deployed + latest Case 2)
    const sentPayloads = []
    const deployedMutAdmin = new SynatraAdminClient(RPC_URL, signer, '', 1500, false)
    const admin = new SynatraAdminClient(RPC_URL, signer, '', 1500, false, {
      idlTarget: 'latest',
    })
    for (const inst of [deployedMutAdmin, admin]) {
      inst.connection.getLatestBlockhash = async () => ({
        blockhash: Keypair.generate().publicKey.toBase58(),
        lastValidBlockHeight: 500,
      })
      inst.connection.sendRawTransaction = async (raw) => {
        const tx = VersionedTransaction.deserialize(raw)
        sentPayloads.push(tx)
        return `sig-admin-${sentPayloads.length}`
      }
      inst.connection.confirmTransaction = async () => ({ value: { err: null } })
    }

    const solPool = {
      id: 0,
      manager: signer.publicKey,
      oracle,
      stakeToken: new PublicKey(SOL_MINT),
      receiptToken,
      stakeRate: 100_000,
      unstakeRate: 100_000,
      receiptMaxSupply: 1_000_000,
      nonce: 1,
    }
    const splPool = {
      id: 1,
      manager: signer.publicKey,
      oracle,
      stakeToken,
      receiptToken,
      stakeRate: 100_000,
      unstakeRate: 100_000,
      receiptMaxSupply: 1_000_000,
      nonce: 2,
    }
    for (const inst of [deployedMutAdmin, admin]) {
      inst.getPool = async (poolId) => (Number(poolId) === 0 ? solPool : splPool)
      inst.getClaimRecord = async (poolId, nonce) => ({
        poolId: Number(poolId),
        nonce: Number(nonce),
        claimer,
        fulfilled: false,
      })
    }

    expect(await admin.initialize(signer.publicKey)).toBe('sig-admin-1')
    expect(
      await admin.createPool({
        poolId: 2,
        manager,
        oracle,
        stakeToken,
        receiptToken,
        stakeRate: 100_000,
        unstakeRate: 100_000,
        receiptMaxSupply: 1_000_000,
      })
    ).toBe('sig-admin-2')
    expect(await admin.setRates(0, 105_000, 104_500)).toBe('sig-admin-3')
    expect(await admin.setMaxSupply(1, 5_000_000)).toBe('sig-admin-4')
    expect(await admin.fulfillSol(0, 1, { fromTreasury: true })).toBe('sig-admin-5')
    expect(await admin.fulfillToken(1, 2, { fromTreasury: true })).toBe('sig-admin-6')
    expect(await admin.fulfill(0, 1)).toBe('sig-admin-7')
    expect(await admin.fulfill(1, 2, { fromTreasury: true })).toBe('sig-admin-8')
    expect(await admin.withdrawSol(0, 1_000, destination)).toBe('sig-admin-9')
    expect(await admin.withdrawToken(1, 1_000, stakeToken, destination)).toBe('sig-admin-10')
    expect(await admin.withdraw(0, 1_000, destination)).toBe('sig-admin-11')
    expect(await admin.withdraw(1, 1_000, destination)).toBe('sig-admin-12')
    expect(await admin.setUnwindAuthority(oracle)).toBe('sig-admin-13')
    expect(await admin.proposeAdmin(manager)).toBe('sig-admin-14')
    expect(await admin.acceptAdmin()).toBe('sig-admin-15')
    expect(await admin.setManager(0, manager)).toBe('sig-admin-16')
    expect(await admin.setOracle(0, oracle)).toBe('sig-admin-17')
    expect(await admin.setWithdrawer(0, destination)).toBe('sig-admin-18')
    expect(await admin.freeze(0)).toBe('sig-admin-19')
    expect(await admin.unfreeze(0)).toBe('sig-admin-20')
    expect(await admin.unwind()).toBe('sig-admin-21')

    expect(await deployedMutAdmin.setMaxSupply(1, 5_000_000)).toBe('sig-admin-22')
    expect(await deployedMutAdmin.unwind()).toBe('sig-admin-23')

    expect(sentPayloads).toHaveLength(23)
    for (const tx of sentPayloads) {
      // Every signed admin tx includes priority fee + instruction and valid signature
      expect(tx.message.compiledInstructions.length).toBe(2)
      expect(tx.signatures[0].some((b) => b !== 0)).toBe(true)
    }

    // 2. setProvider & removeWallet
    const client = new SynatraClient(RPC_URL, signer, '')
    expect(() => client.setProvider(null)).toThrow('provider must be an object')
    expect(() => client.setProvider('invalid')).toThrow('provider must be an object')

    const customConn = {
      commitment: 'confirmed',
      getLatestBlockhash: async () => ({
        blockhash: Keypair.generate().publicKey.toBase58(),
        lastValidBlockHeight: 777,
      }),
      sendRawTransaction: async () => 'sig-pub-ok',
      confirmTransaction: async () => ({ value: { err: null } }),
      getBalance: async () => 5_000_000,
      getTokenAccountBalance: async () => ({ value: { amount: '5000000', decimals: 6 } }),
      getMultipleAccountsInfo: async () => [],
    }
    const providerKey = Keypair.generate()
    client.setProvider({
      connection: customConn,
      publicKey: providerKey.publicKey,
    })
    expect(client.connection).toBe(customConn)
    expect(client.userPublicKey.equals(providerKey.publicKey)).toBe(true)

    client.setProvider({
      connection: customConn,
      wallet: new KeypairWallet(signer),
    })
    expect(client.userPublicKey.equals(signer.publicKey)).toBe(true)

    client.removeWallet()
    expect(client.userPublicKey).toBeUndefined()
    expect(client.provider.publicKey).toBeUndefined()
    expect(() => client._validateWallet()).toThrow('No wallet set')
    await expect(client.stake(0, 1_000)).rejects.toThrow('No wallet set')

    // 3. getPool errors & 176/177/207/336-byte decodePoolAccountBytes routing (#83)
    await expect(client.getPool(-1)).rejects.toThrow('Invalid pool ID')
    client.program.account.pool.fetch = async () => {
      throw new Error('getPool must not call program.account.pool.fetch')
    }
    client.connection.getAccountInfo = async () => null
    await expect(client.getPool(0)).resolves.toBeNull()
    client.connection.getAccountInfo = async () => {
      throw new Error('429 Too Many Requests')
    }
    await expect(client.getPool(0)).rejects.toThrow('429 Too Many Requests')
    client.connection.getAccountInfo = async () => ({
      data: new Uint8Array(208),
      owner: SystemProgram.programId,
      lamports: 1,
      executable: false,
    })
    await expect(client.getPool(0)).rejects.toThrow('Invalid Pool account owner')

    const vectors = JSON.parse(fs.readFileSync(path.join(ROOT, 'test', 'vectors.json'), 'utf8'))
    const fullPool325 = Buffer.from(vectors.accounts.find((a) => a.name === 'Pool').data, 'base64')
    expect(fullPool325.length).toBe(325)
    const buf176 = new Uint8Array(fullPool325.subarray(0, 176))
    const buf177 = new Uint8Array(fullPool325.subarray(0, 177))
    const buf208 = new Uint8Array(fullPool325.subarray(0, 208))
    const buf324 = new Uint8Array(fullPool325.subarray(0, 324))
    const buf336 = new Uint8Array(336).fill(0xa5)
    buf336.set(fullPool325, 0)

    for (const buf of [buf176, buf336]) {
      client.connection.getAccountInfo = async () => ({
        data: buf,
        owner: client.programPublicKey,
        lamports: 1,
        executable: false,
      })
      const expected = normalizePoolAccount(
        decodePoolAccountBytes(client.program.coder.accounts, client.idlTarget, buf),
        client.idlTarget
      )
      await expect(client.getPool(1)).resolves.toEqual(expected)
    }
    for (const badBuf of [buf177, buf208, buf324]) {
      client.connection.getAccountInfo = async () => ({
        data: badBuf,
        owner: client.programPublicKey,
        lamports: 1,
        executable: false,
      })
      await expect(client.getPool(1)).rejects.toThrow(RangeError)
    }

    // 4. stake, unstake, zap happy paths
    client.setWallet(new KeypairWallet(signer))
    client.setPriorityFee(1000)
    client.getPool = async (poolId) => (Number(poolId) === 0 ? solPool : splPool)

    expect(await client.stake(0, 50_000)).toBe('sig-pub-ok')
    expect(await client.stake(1, 50_000)).toBe('sig-pub-ok')
    expect(await client.unstake(1, 25_000)).toBe('sig-pub-ok')

    const swapIx = SystemProgram.transfer({
      fromPubkey: signer.publicKey,
      toPubkey: signer.publicKey,
      lamports: 1,
    })
    const encodeIx = (ix) => ({
      programId: ix.programId.toBase58(),
      accounts: ix.keys.map((k) => ({ ...k, pubkey: k.pubkey.toBase58() })),
      data: Buffer.from(ix.data).toString('base64'),
    })
    const zapSig = await client.zap(
      0,
      {
        computeBudgetInstructions: [
          encodeIx(ComputeBudgetProgram.setComputeUnitLimit({ units: 150_000 })),
          encodeIx(ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 100 })),
        ],
        setupInstructions: [encodeIx(swapIx)],
        swapInstruction: encodeIx(swapIx),
        cleanupInstruction: encodeIx(swapIx),
        otherInstructions: [encodeIx(swapIx)],
        addressLookupTableAddresses: [],
      },
      100_000
    )
    expect(zapSig).toBe('sig-pub-ok')
  })
})

describe('Security Hardening: asPublicKey (#51) and zap() (#52)', () => {
  test('asPublicKey, getPda, getAta, and _getAddressLookupTables reject numbers, non-string types, and invalid Base58 (#51)', async () => {
    const valid = Keypair.generate().publicKey
    const minLenKey = '1'.repeat(32)
    const maxLenKey = 'JEKNVnkbo3jma5nREBBJCDoXFVeKkD56V3xKrvRmWxFG' // 44 chars (all 0xff bytes)
    expect(maxLenKey).toHaveLength(44)

    expect(asPublicKey(valid)).toBe(valid)
    expect(asPublicKey(valid.toBase58()).equals(valid)).toBe(true)
    expect(asPublicKey(minLenKey).equals(PublicKey.default)).toBe(true)
    expect(asPublicKey(maxLenKey).toBase58()).toBe(maxLenKey)

    for (const missing of [null, undefined, '']) {
      expect(() => asPublicKey(missing, 'destination')).toThrow(/Missing destination/)
    }

    for (const nonKey of [
      0,
      1_000_000,
      -1,
      1.5,
      NaN,
      Infinity,
      true,
      false,
      0n,
      1n,
      [],
      new Array(32).fill(1),
      new Uint8Array(32),
      Buffer.alloc(32),
      {},
      { pubkey: valid.toBase58() },
      { toBytes: () => new Uint8Array(31) },
      { toBytes: () => Array.from(valid.toBytes()) },
    ]) {
      expect(() => asPublicKey(nonKey, 'destination')).toThrow(TypeError)
    }

    expect(() =>
      asPublicKey(
        {
          toBytes: () => valid.toBytes(),
          toBase58: () => Keypair.generate().publicKey.toBase58(),
        },
        'destination'
      )
    ).toThrow(/does not match toBytes/)

    const dualBundleWithBase58 = {
      toBytes: () => new Uint8Array(valid.toBytes()),
      toBase58: () => valid.toBase58(),
    }
    const dualBundleBytesOnly = {
      toBytes: () => new Uint8Array(valid.toBytes()),
    }
    expect(asPublicKey(dualBundleWithBase58, 'dual').equals(valid)).toBe(true)
    expect(asPublicKey(dualBundleBytesOnly, 'dual').equals(valid)).toBe(true)
    expect(getPda(dualBundleBytesOnly, 'global').equals(getPda(valid, 'global'))).toBe(true)
    expect(getAta(dualBundleBytesOnly, valid).equals(getAta(valid, valid))).toBe(true)

    for (const badStr of [
      '1'.repeat(31),
      '1'.repeat(45),
      '0' + '1'.repeat(32),
      'O' + '1'.repeat(32),
      'I' + '1'.repeat(32),
      'l' + '1'.repeat(32),
      ` ${valid.toBase58()}`,
      `${valid.toBase58()} `,
    ]) {
      expect(() => asPublicKey(badStr, 'destination')).toThrow(/Invalid destination/)
    }
    expect(() => asPublicKey('z'.repeat(44), 'destination')).toThrow(/Invalid public key input/)

    const huge = '1'.repeat(100_000)
    const t0 = Date.now()
    expect(() => asPublicKey(huge, 'destination')).toThrow(/32-44/)
    expect(Date.now() - t0).toBeLessThan(100)

    expect(() => getPda(1_000_000, 'global')).toThrow(TypeError)
    expect(() => getAta(1_000_000, valid)).toThrow(TypeError)
    expect(() => getAta(valid, 1_000_000)).toThrow(TypeError)
    expect(() => getAta('1'.repeat(45), valid)).toThrow(/32-44/)

    const admin = new SynatraAdminClient(RPC_URL, null, '')
    await expect(admin.buildWithdrawSolInstruction(0, 1000, 1_000_000, { signer: valid })).rejects.toThrow(
      TypeError
    )

    const client = new SynatraClient(RPC_URL, null, '')
    await expect(client._getAddressLookupTables([1_000_000])).rejects.toThrow(TypeError)
    await expect(client._getAddressLookupTables('not-an-array')).rejects.toThrow(TypeError)
    await expect(client.getPools([0], { knownReceiptMints: [0] })).rejects.toThrow(TypeError)
    await expect(client.getPools([0], { knownReceiptMints: ['1'.repeat(45)] })).rejects.toThrow(/32-44/)

    client.connection.getAccountInfo = async () => null
    await expect(client.getCurrentSupply(dualBundleBytesOnly)).rejects.toThrow(/Mint account not found/)
  })

  test('_deserializeInstruction and zap() enforce structural, canonical base64, self-program, foreign-signer, and allowedProgramIds checks (#52)', async () => {
    const user = Keypair.generate()
    const foreign = Keypair.generate()
    const receiptToken = Keypair.generate().publicKey
    const routerProgram = Keypair.generate().publicKey
    const client = new SynatraClient(RPC_URL, user, '')
    client.getPool = async () => ({
      id: 0,
      stakeToken: new PublicKey(SOL_MINT),
      receiptToken,
      nonce: 0,
    })
    client.connection.getLatestBlockhash = async () => ({
      blockhash: Keypair.generate().publicKey.toBase58(),
      lastValidBlockHeight: 100,
    })
    let sentCount = 0
    client.connection.sendRawTransaction = async () => {
      sentCount += 1
      return 'sig-hardened-zap'
    }
    client.connection.confirmTransaction = async () => ({ value: { err: null } })

    const encodeIx = (ix) => ({
      programId: ix.programId.toBase58(),
      accounts: ix.keys.map((k) => ({
        pubkey: k.pubkey.toBase58(),
        isSigner: k.isSigner,
        isWritable: k.isWritable,
      })),
      data: Buffer.from(ix.data).toString('base64'),
    })

    const validSwapIx = {
      programId: SystemProgram.programId.toBase58(),
      accounts: [{ pubkey: user.publicKey.toBase58(), isSigner: true, isWritable: true }],
      data: Buffer.from([1, 2, 3, 4]).toString('base64'),
    }

    // 1. Structural & canonical base64 checks in _deserializeInstruction
    for (const badIx of [null, undefined, 'ix', 123, []]) {
      expect(() => client._deserializeInstruction(badIx)).toThrow(TypeError)
    }
    expect(() =>
      client._deserializeInstruction({ programId: 123, accounts: [], data: '' })
    ).toThrow(TypeError)
    expect(() =>
      client._deserializeInstruction({ programId: SystemProgram.programId.toBase58(), accounts: 'bad', data: '' })
    ).toThrow(TypeError)
    expect(() =>
      client._deserializeInstruction({
        programId: SystemProgram.programId.toBase58(),
        accounts: [null],
        data: '',
      })
    ).toThrow(TypeError)
    expect(() =>
      client._deserializeInstruction({
        programId: SystemProgram.programId.toBase58(),
        accounts: [{ pubkey: user.publicKey.toBase58(), isSigner: 'false', isWritable: true }],
        data: '',
      })
    ).toThrow(TypeError)
    expect(() =>
      client._deserializeInstruction({
        programId: SystemProgram.programId.toBase58(),
        accounts: [{ pubkey: user.publicKey.toBase58(), isSigner: false, isWritable: 1 }],
        data: '',
      })
    ).toThrow(TypeError)
    expect(() =>
      client._deserializeInstruction({
        programId: SystemProgram.programId.toBase58(),
        accounts: [{ pubkey: 1_000_000, isSigner: false, isWritable: false }],
        data: '',
      })
    ).toThrow(TypeError)

    for (const badBase64 of ['!!!', 'AA', 'AB==', 'AAB=', 'AAAA\n', 'AAAA ']) {
      expect(() =>
        client._deserializeInstruction({
          programId: SystemProgram.programId.toBase58(),
          accounts: [],
          data: badBase64,
        })
      ).toThrow(/canonical base64/)
    }

    const emptyDataIx = client._deserializeInstruction({
      programId: SystemProgram.programId.toBase58(),
      accounts: [],
      data: '',
    })
    expect(emptyDataIx.data).toEqual(new Uint8Array(0))

    // Without global Buffer: canonical valid succeeds and non-canonical rejects
    const originalBuffer = globalThis.Buffer
    globalThis.Buffer = undefined
    try {
      expect(client._deserializeInstruction(validSwapIx).data).toEqual(new Uint8Array([1, 2, 3, 4]))
      expect(() =>
        client._deserializeInstruction({
          programId: SystemProgram.programId.toBase58(),
          accounts: [],
          data: 'AB==',
        })
      ).toThrow(/canonical base64/)
    } finally {
      globalThis.Buffer = originalBuffer
    }

    // 2. Payload shape validation before RPC calls
    let getPoolCalled = false
    const origGetPool = client.getPool
    client.getPool = async (...args) => {
      getPoolCalled = true
      return origGetPool(...args)
    }
    await expect(
      client.zap(
        0,
        {
          swapInstruction: validSwapIx,
          addressLookupTableAddresses: [1_000_000],
        },
        1000
      )
    ).rejects.toThrow(TypeError)
    expect(getPoolCalled).toBe(false)
    await expect(client.zap(0, [], 1000)).rejects.toThrow(/missing swapInstruction/)
    await expect(client.zap(0, validSwapIx, 1000)).rejects.toThrow(/missing swapInstruction/)
    await expect(
      client.zap(0, { swapInstruction: validSwapIx, setupInstructions: 'bad' }, 1000)
    ).rejects.toThrow(TypeError)
    await expect(
      client.zap(0, { swapInstruction: validSwapIx, otherInstructions: 'bad' }, 1000)
    ).rejects.toThrow(TypeError)
    await expect(
      client.zap(0, { swapInstruction: validSwapIx, computeBudgetInstructions: 'bad' }, 1000)
    ).rejects.toThrow(TypeError)
    await expect(client.zap(0, { swapInstruction: validSwapIx }, 1000, 'bad-opts')).rejects.toThrow(TypeError)
    await expect(
      client.zap(0, { swapInstruction: validSwapIx }, 1000, { allowedProgramIds: null })
    ).rejects.toThrow(TypeError)

    // 3. Reject self-program (this.programPublicKey) across all 5 instruction slots even if listed in allowedProgramIds
    const selfIx = {
      programId: client.programPublicKey.toBase58(),
      accounts: [{ pubkey: user.publicKey.toBase58(), isSigner: true, isWritable: false }],
      data: 'AA==',
    }
    for (const payload of [
      { computeBudgetInstructions: [selfIx], swapInstruction: validSwapIx },
      { setupInstructions: [selfIx], swapInstruction: validSwapIx },
      { swapInstruction: selfIx },
      { swapInstruction: validSwapIx, cleanupInstruction: selfIx },
      { swapInstruction: validSwapIx, otherInstructions: [selfIx] },
    ]) {
      await expect(
        client.zap(0, payload, 1000, {
          allowedProgramIds: [client.programPublicKey, SystemProgram.programId],
        })
      ).rejects.toThrow(/cannot target Synatra program/)
    }

    // 4. Reject foreign-signer instructions across all 5 slots (including overridden ComputeBudget price ix)
    const foreignSignerIx = {
      programId: SystemProgram.programId.toBase58(),
      accounts: [{ pubkey: foreign.publicKey.toBase58(), isSigner: true, isWritable: false }],
      data: 'AA==',
    }
    const foreignPriceIx = {
      programId: ComputeBudgetProgram.programId.toBase58(),
      accounts: [{ pubkey: foreign.publicKey.toBase58(), isSigner: true, isWritable: false }],
      data: Buffer.from(ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 1 }).data).toString('base64'),
    }
    client.setPriorityFee(1000)
    for (const payload of [
      { computeBudgetInstructions: [foreignPriceIx], swapInstruction: validSwapIx },
      { setupInstructions: [foreignSignerIx], swapInstruction: validSwapIx },
      { swapInstruction: foreignSignerIx },
      { swapInstruction: validSwapIx, cleanupInstruction: foreignSignerIx },
      { swapInstruction: validSwapIx, otherInstructions: [foreignSignerIx] },
    ]) {
      await expect(client.zap(0, payload, 1000)).rejects.toThrow(/foreign signer/)
    }
    client.setPriorityFee(0)

    // 5. JUPITER_V6_ALLOWED_PROGRAMS constant & opt-in allowedProgramIds enforcement
    expect(Object.isFrozen(JUPITER_V6_ALLOWED_PROGRAMS)).toBe(true)
    expect(ADMIN_JUPITER_V6_ALLOWED_PROGRAMS).toEqual(JUPITER_V6_ALLOWED_PROGRAMS)
    expect(JUPITER_V6_ALLOWED_PROGRAMS).toContain('JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4')
    expect(JUPITER_V6_ALLOWED_PROGRAMS).toContain(CORE_TOKEN_PROGRAM_ID.toBase58())
    expect(JUPITER_V6_ALLOWED_PROGRAMS).toContain('TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb')
    expect(JUPITER_V6_ALLOWED_PROGRAMS).toContain(CORE_ASSOCIATED_TOKEN_PROGRAM_ID.toBase58())
    expect(JUPITER_V6_ALLOWED_PROGRAMS).toContain(ComputeBudgetProgram.programId.toBase58())
    expect(JUPITER_V6_ALLOWED_PROGRAMS).toContain(SystemProgram.programId.toBase58())
    expect(JUPITER_V6_ALLOWED_PROGRAMS).not.toContain(SYNATRA_PROGRAM_ADDRESS)

    const customRouterIx = {
      programId: routerProgram.toBase58(),
      accounts: [{ pubkey: user.publicKey.toBase58(), isSigner: true, isWritable: false }],
      data: 'AQID',
    }
    const jupiterSwapIx = {
      programId: 'JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4',
      accounts: [{ pubkey: user.publicKey.toBase58(), isSigner: true, isWritable: false }],
      data: 'AQID',
    }

    // Default (no opts) allows custom router programs (2.x non-breaking)
    await expect(client.zap(0, { swapInstruction: customRouterIx }, 1000)).resolves.toBe(
      'sig-hardened-zap'
    )

    // With JUPITER_V6_ALLOWED_PROGRAMS, custom router fails while Jupiter v6 passes
    await expect(
      client.zap(0, { swapInstruction: customRouterIx }, 1000, {
        allowedProgramIds: JUPITER_V6_ALLOWED_PROGRAMS,
      })
    ).rejects.toThrow(/allowedProgramIds/)
    await expect(
      client.zap(
        0,
        {
          computeBudgetInstructions: [encodeIx(ComputeBudgetProgram.setComputeUnitLimit({ units: 120_000 }))],
          setupInstructions: [validSwapIx],
          swapInstruction: jupiterSwapIx,
        },
        1000,
        { allowedProgramIds: JUPITER_V6_ALLOWED_PROGRAMS }
      )
    ).resolves.toBe('sig-hardened-zap')

    // Custom allowlist without ComputeBudgetProgram still allows SDK-synthesized default CU limit,
    // while blocking unapproved router instructions inside computeBudgetInstructions
    await expect(
      client.zap(0, { swapInstruction: customRouterIx }, 1000, {
        allowedProgramIds: new Set([routerProgram]),
      })
    ).resolves.toBe('sig-hardened-zap')
    await expect(
      client.zap(
        0,
        {
          computeBudgetInstructions: [validSwapIx],
          swapInstruction: customRouterIx,
        },
        1000,
        { allowedProgramIds: [routerProgram] }
      )
    ).rejects.toThrow(/allowedProgramIds/)
    expect(sentCount).toBe(3)
  })

  test('fulfill and unstake reject invalid opts pre-RPC/broadcast and normalize null/undefined to {} (#97)', async () => {
    const user = Keypair.generate()
    const claimer = Keypair.generate().publicKey
    const stakeToken = Keypair.generate().publicKey
    const receiptToken = Keypair.generate().publicKey
    const solPool = { id: 0, stakeToken: new PublicKey(SOL_MINT), receiptToken, nonce: 1 }
    const splPool = { id: 1, stakeToken, receiptToken, nonce: 2 }

    const admin = new SynatraAdminClient(RPC_URL, user, '')
    const client = new SynatraClient(RPC_URL, user, '')

    let rpcAndSendCalls = 0
    const bump = async (ret) => {
      rpcAndSendCalls += 1
      return ret
    }

    for (const instance of [admin, client]) {
      instance.getPool = async (poolId) => bump(poolId === 0 ? solPool : splPool)
      instance.getClaimRecord = async (poolId, nonce) =>
        bump({ claimer, poolId, nonce, fulfilled: false })
      instance.connection.getTokenAccountBalance = async () =>
        bump({ value: { amount: '10000000' } })
      instance.connection.getAccountInfo = async () => bump(null)
      instance.connection.getLatestBlockhash = async () =>
        bump({
          blockhash: Keypair.generate().publicKey.toBase58(),
          lastValidBlockHeight: 100,
        })
      instance.connection.sendRawTransaction = async () => bump('sig-ok')
      instance.connection.confirmTransaction = async () => bump({ value: { err: null } })
    }

    const badOpts = [true, false, 'true', 1, []]
    for (const bad of badOpts) {
      await expect(admin.buildFulfillSolInstruction(0, 1, bad)).rejects.toThrow(TypeError)
      await expect(admin.buildFulfillTokenInstruction(1, 2, bad)).rejects.toThrow(TypeError)
      await expect(admin.buildFulfillInstruction(0, 1, bad)).rejects.toThrow(TypeError)
      await expect(admin.fulfillSol(0, 1, bad)).rejects.toThrow(TypeError)
      await expect(admin.fulfillToken(1, 2, bad)).rejects.toThrow(TypeError)
      await expect(admin.fulfill(0, 1, bad)).rejects.toThrow(TypeError)
      await expect(client.buildUnstakeInstruction(0, 1000, bad)).rejects.toThrow(TypeError)
      await expect(client.unstake(0, 1000, bad)).rejects.toThrow(TypeError)
    }

    // Non-plain objects also rejected on admin fulfill methods
    for (const nonPlain of [new Date(), user.publicKey, new Uint8Array(4)]) {
      await expect(admin.buildFulfillSolInstruction(0, 1, nonPlain)).rejects.toThrow(TypeError)
      await expect(admin.buildFulfillTokenInstruction(1, 2, nonPlain)).rejects.toThrow(TypeError)
      await expect(admin.buildFulfillInstruction(0, 1, nonPlain)).rejects.toThrow(TypeError)
      await expect(admin.fulfillSol(0, 1, nonPlain)).rejects.toThrow(TypeError)
      await expect(admin.fulfillToken(1, 2, nonPlain)).rejects.toThrow(TypeError)
      await expect(admin.fulfill(0, 1, nonPlain)).rejects.toThrow(TypeError)
    }
    expect(rpcAndSendCalls).toBe(0)

    // Invalid opts.fromTreasury also rejects pre-snapshot/RPC
    await expect(admin.fulfillSol(0, 1, { fromTreasury: 'true' })).rejects.toThrow(TypeError)
    await expect(admin.fulfillToken(1, 2, { fromTreasury: 1 })).rejects.toThrow(TypeError)
    await expect(admin.fulfill(0, 1, { fromTreasury: 'false' })).rejects.toThrow(TypeError)
    expect(rpcAndSendCalls).toBe(0)

    // null and undefined normalize safely to {}
    for (const emptyOpt of [undefined, null]) {
      const fSolIx = await admin.buildFulfillSolInstruction(0, 1, emptyOpt)
      expect(fSolIx.data[fSolIx.data.length - 1]).toBe(0)
      const fTokIx = await admin.buildFulfillTokenInstruction(1, 2, emptyOpt)
      expect(fTokIx.data[fTokIx.data.length - 1]).toBe(0)
      const fAnyIx = await admin.buildFulfillInstruction(0, 1, emptyOpt)
      expect(fAnyIx.data[fAnyIx.data.length - 1]).toBe(0)
      expect(await admin.fulfillSol(0, 1, emptyOpt)).toBe('sig-ok')
      expect(await admin.fulfillToken(1, 2, emptyOpt)).toBe('sig-ok')
      expect(await admin.fulfill(0, 1, emptyOpt)).toBe('sig-ok')
      const uIx = await client.buildUnstakeInstruction(0, 1000, emptyOpt)
      expect(uIx.programId.equals(client.programPublicKey)).toBe(true)
      expect(await client.unstake(0, 1000, emptyOpt)).toBe('sig-ok')
    }
  })

  test('SynatraCore.unstake prepends idempotent create-ATA iff fromTreasury && SPL && userStakeAta missing (app#303)', async () => {
    const user = Keypair.generate()
    const stakeToken = Keypair.generate().publicKey
    const receiptToken = Keypair.generate().publicKey
    const userStakeAta = getAta(user.publicKey, stakeToken)
    const solPool = { id: 0, stakeToken: new PublicKey(SOL_MINT), receiptToken, nonce: 1 }
    const splPool = { id: 1, stakeToken, receiptToken, nonce: 2 }

    const makeClient = ({ pool, ataInfo, priorityFee = 0 }) => {
      const c = new SynatraClient(RPC_URL, user, '', priorityFee)
      let getAccountInfoCalls = 0
      let capturedInstructions = null
      c.getPool = async () => pool
      c.connection.getTokenAccountBalance = async () => ({ value: { amount: '10000000' } })
      c.connection.getAccountInfo = async (pk) => {
        getAccountInfoCalls += 1
        expect(pk.equals(userStakeAta)).toBe(true)
        return ataInfo
      }
      c._sendAndConfirmInstructions = async (instructions) => {
        capturedInstructions = instructions
        return 'sig-unstake'
      }
      return {
        client: c,
        getAccountInfoCalls: () => getAccountInfoCalls,
        getInstructions: () => capturedInstructions,
      }
    }

    // 1. fromTreasury: true + SPL + missing ATA -> [createAtaIdempotent, unstake]
    const missing = makeClient({ pool: splPool, ataInfo: null })
    expect(await missing.client.unstake(1, 5000, { fromTreasury: true })).toBe('sig-unstake')
    expect(missing.getAccountInfoCalls()).toBe(1)
    const missingIxs = missing.getInstructions()
    expect(missingIxs).toHaveLength(2)
    expect(missingIxs[0].programId.equals(CORE_ASSOCIATED_TOKEN_PROGRAM_ID)).toBe(true)
    expect(Array.from(missingIxs[0].data)).toEqual([1])
    expect(
      missingIxs[0].keys.map((k) => ({
        pubkey: k.pubkey.toBase58(),
        isSigner: k.isSigner,
        isWritable: k.isWritable,
      }))
    ).toEqual([
      { pubkey: user.publicKey.toBase58(), isSigner: true, isWritable: true },
      { pubkey: userStakeAta.toBase58(), isSigner: false, isWritable: true },
      { pubkey: user.publicKey.toBase58(), isSigner: false, isWritable: false },
      { pubkey: stakeToken.toBase58(), isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId.toBase58(), isSigner: false, isWritable: false },
      { pubkey: CORE_TOKEN_PROGRAM_ID.toBase58(), isSigner: false, isWritable: false },
    ])
    expect(missingIxs[1].programId.equals(missing.client.programPublicKey)).toBe(true)

    // 2. With priority fee -> [priorityFee, createAtaIdempotent, unstake]
    const withFee = makeClient({ pool: splPool, ataInfo: null, priorityFee: 1500 })
    await withFee.client.unstake(1, 5000, { fromTreasury: true })
    expect(withFee.getInstructions()).toHaveLength(3)
    expect(withFee.getInstructions()[0].programId.equals(ComputeBudgetProgram.programId)).toBe(true)
    expect(withFee.getInstructions()[1].programId.equals(CORE_ASSOCIATED_TOKEN_PROGRAM_ID)).toBe(true)
    expect(withFee.getInstructions()[2].programId.equals(withFee.client.programPublicKey)).toBe(true)

    // 3. fromTreasury: true + SPL + existing ATA -> [unstake]
    const existing = makeClient({
      pool: splPool,
      ataInfo: { data: new Uint8Array(165), owner: CORE_TOKEN_PROGRAM_ID, lamports: 1 },
    })
    await existing.client.unstake(1, 5000, { fromTreasury: true })
    expect(existing.getAccountInfoCalls()).toBe(1)
    expect(existing.getInstructions()).toHaveLength(1)
    expect(existing.getInstructions()[0].programId.equals(existing.client.programPublicKey)).toBe(true)

    // 4. fromTreasury: true + native SOL -> zero getAccountInfo calls, [unstake]
    const sol = makeClient({ pool: solPool, ataInfo: null })
    await sol.client.unstake(0, 5000, { fromTreasury: true })
    expect(sol.getAccountInfoCalls()).toBe(0)
    expect(sol.getInstructions()).toHaveLength(1)

    // 5. fromTreasury: false / omitted + SPL -> zero getAccountInfo calls, [unstake]
    for (const opts of [{ fromTreasury: false }, {}, undefined]) {
      const claim = makeClient({ pool: splPool, ataInfo: null })
      await claim.client.unstake(1, 5000, opts)
      expect(claim.getAccountInfoCalls()).toBe(0)
      expect(claim.getInstructions()).toHaveLength(1)
    }
  })
})
