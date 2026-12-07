import { Keypair, PublicKey, ComputeBudgetProgram, SystemProgram, Transaction, TransactionMessage, VersionedTransaction } from '@solana/web3.js'
import { MintLayout, MINT_SIZE, TOKEN_PROGRAM_ID } from '@solana/spl-token'
import { SynatraClient, RATE_SCALE, SYNATRA_PROGRAM_ADDRESS, getPoolPda, getClaimRecordPda } from '../SynatraClient.js'
import { BN, KeypairWallet } from '../src/core.js'
import { SynatraAdminClient } from '../admin.js'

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
    expect(client.updateConfig).toBeUndefined()
    expect(client.updatePoolRoles).toBeUndefined()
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

  test('SynatraAdminClient loads full deployed IDL and blocks undeployed main instructions cleanly', async () => {
    const admin = new SynatraAdminClient(RPC_URL)
    expect(admin.surface).toBe('admin')
    expect(admin.idlTarget).toBe('deployed')
    expect(admin.idl.instructions.length).toBe(11)

    const signer = Keypair.generate().publicKey
    await expect(admin.buildUpdateConfigInstruction(signer, true, { signer })).rejects.toThrow(
      'idlTarget: "latest"'
    )
    await expect(admin.buildUpdatePoolRolesInstruction(0, signer, null, { signer })).rejects.toThrow(
      'idlTarget: "latest"'
    )
  })

  test('SynatraAdminClient builds unsigned instructions for all admin methods with zero private keys', async () => {
    const admin = new SynatraAdminClient(RPC_URL, null, undefined, 0, false, {
      idlTarget: 'latest',
    })
    expect(admin.idl.instructions.length).toBe(13)

    const signer = Keypair.generate().publicKey
    const manager = Keypair.generate().publicKey
    const oracle = Keypair.generate().publicKey
    const stakeToken = Keypair.generate().publicKey
    const receiptToken = Keypair.generate().publicKey
    const claimer = Keypair.generate().publicKey
    const destination = Keypair.generate().publicKey

    const initIx = await admin.buildInitializeInstruction(signer, 0, false, { signer })
    expect(initIx.programId.equals(admin.programPublicKey)).toBe(true)

    const createIx = await admin.buildCreatePoolInstruction(
      {
        poolId: 2,
        manager,
        oracle,
        stakeToken,
        receiptToken,
        stakeRate: 100_000,
        unstakeRate: 100_000,
        receiptMaxSupply: 1_000_000_000,
        nonce: 0,
      },
      { signer }
    )
    expect(createIx.keys.some((k) => k.pubkey.equals(getPoolPda(admin.programPublicKey, 2)))).toBe(true)

    const ratesIx = await admin.buildSetRatesInstruction(0, 105_000, 104_500, { signer })
    expect(ratesIx.programId.equals(admin.programPublicKey)).toBe(true)

    const limitIx = await admin.buildUpdateLimitInstruction(0, 5_000_000, { manager })
    expect(limitIx.programId.equals(admin.programPublicKey)).toBe(true)

    const fulfillSolIx = await admin.buildFulfillInstruction(0, 4, {
      signer,
      pool: { stakeToken: new PublicKey(SOL_MINT), receiptToken },
      claimRecord: { claimer },
    })
    expect(
      fulfillSolIx.keys.some((k) => k.pubkey.equals(getClaimRecordPda(admin.programPublicKey, 0, 4)))
    ).toBe(true)

    const fulfillTokIx = await admin.buildFulfillInstruction(1, 7, {
      signer,
      pool: { stakeToken, receiptToken },
      claimRecord: { claimer },
    })
    expect(fulfillTokIx.keys.length).toBe(10)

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

    const cfgIx = await admin.buildUpdateConfigInstruction(signer, true, { signer })
    expect(cfgIx.programId.equals(admin.programPublicKey)).toBe(true)

    const rolesIx = await admin.buildUpdatePoolRolesInstruction(0, manager, oracle, { signer })
    expect(rolesIx.programId.equals(admin.programPublicKey)).toBe(true)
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
      return { data, owner: TOKEN_PROGRAM_ID, lamports: 1, executable: false }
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

  test('stake and unstake preserve Anchor txError and signature when /rpc refuses getTransaction with 400 (#27)', async () => {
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
      value: { err: { InstructionError: [1, { Custom: 6001 }] } },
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
      expect(caught?.txError).toEqual({ InstructionError: [1, { Custom: 6001 }] })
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
    const raw = new Uint8Array(48)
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
      expect(budget).toHaveLength(2)
      const view = new DataView(
        budget[1].data.buffer,
        budget[1].data.byteOffset,
        budget[1].data.byteLength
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

    await expect(client.getTransactions('../admin')).rejects.toThrow()
    await expect(client.getTransactions(Keypair.generate().publicKey.toBase58(), -1)).rejects.toThrow()
    await expect(client.getTransactions(Keypair.generate().publicKey.toBase58(), 10, 1.5)).rejects.toThrow()
    await expect(client.getPoolApy('../admin')).rejects.toThrow()
    await expect(client.getPoolApy(undefined)).rejects.toThrow()
    await expect(client.getPoolsHistory('abc')).rejects.toThrow(RangeError)
    await expect(client.getPoolsHistory(NaN)).rejects.toThrow(RangeError)
    await expect(client.getPoolsHistory(1.5)).rejects.toThrow(RangeError)
    await expect(client.getPoolsHistory(-5)).rejects.toThrow(RangeError)
  })
})
