import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import * as anchor from '@coral-xyz/anchor'
import { Keypair, PublicKey } from '@solana/web3.js'
import { MintLayout, MINT_SIZE, TOKEN_PROGRAM_ID } from '@solana/spl-token'
import { SynatraClient, toExactU64 } from '../SynatraClient.js'
import { U64_MAX } from '../src/core.js'
import { SynatraAdminClient } from '../admin.js'
import { createSynatraMcpRuntime } from '../mcp/tools.js'

const { BN } = anchor.default
const ZERO_WINDOW = { headHour: 0n, buckets: Array(25).fill(0) }

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')
const RPC_URL = 'http://127.0.0.1:8899'
const LARGE_U64_BIGINT = 9007199254740993n // 2^53 + 1; Number() silently rounds to 9007199254740992
const LARGE_U64_STR = LARGE_U64_BIGINT.toString(10)

function makeMintAccountInfo(supply) {
  const data = Buffer.alloc(MINT_SIZE)
  MintLayout.encode(
    {
      mintAuthorityOption: 0,
      mintAuthority: PublicKey.default,
      supply: BigInt(supply),
      decimals: 9,
      isInitialized: true,
      freezeAuthorityOption: 0,
      freezeAuthority: PublicKey.default,
    },
    data
  )
  return { data, owner: TOKEN_PROGRAM_ID, lamports: 1, executable: false }
}

async function makePoolAccountInfo(client, values, stakeToken, receiptToken) {
  return {
    data: await client.program.coder.accounts.encode('pool', {
      id: new BN(values.id),
      manager: PublicKey.default,
      oracle: PublicKey.default,
      stakeToken,
      receiptToken,
      stakeRate: new BN(values.stakeRate),
      unstakeRate: new BN(values.unstakeRate),
      receiptMaxSupply: new BN(values.receiptMaxSupply),
      nonce: new BN(values.nonce),
      withdrawer: values.withdrawer ?? PublicKey.default,
      stakeWindow: ZERO_WINDOW,
      unstakeWindow: ZERO_WINDOW,
      frozen: false,
    }),
    owner: client.programPublicKey,
    lamports: 1,
    executable: false,
  }
}

const ALLOWED_CONVERSION_FUNCS = {
  'src/core.js': [/^export function toExactU64\b/],
  'mcp/tools.js': [/^function parseStrictPoolId\b/, /^export function decodeIdlProgramError\b/],
}

function findDisallowedNumberCalls(relPath) {
  const lines = fs.readFileSync(path.join(ROOT, relPath), 'utf8').split(/\r?\n/)
  const patterns = ALLOWED_CONVERSION_FUNCS[relPath] || []
  const hits = []
  let allowedBraceDepth = 0
  let inAllowed = false
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (!inAllowed && patterns.some((re) => re.test(line))) {
      inAllowed = true
      allowedBraceDepth = 0
    }
    if (inAllowed) {
      for (const ch of line) {
        if (ch === '{') allowedBraceDepth++
        else if (ch === '}') allowedBraceDepth--
      }
      if (allowedBraceDepth <= 0 && line.includes('}')) {
        inAllowed = false
      }
      continue
    }
    if (/\bNumber\(|\.toNumber\(|\bparseInt\(/.test(line)) {
      hits.push(`${relPath}:${i + 1}: ${line.trim()}`)
    }
  }
  return hits
}

describe('Lossless u64 reads', () => {
  test('SDK and MCP runtime contain no disallowed Number(...)/.toNumber(...)/parseInt(...) calls', () => {
    const hits = [
      ...findDisallowedNumberCalls('src/core.js'),
      ...findDisallowedNumberCalls('src/codec.js'),
      ...findDisallowedNumberCalls('admin.js'),
      ...findDisallowedNumberCalls('SynatraClient.js'),
      ...findDisallowedNumberCalls('mcp/tools.js'),
    ]
    if (hits.length > 0) {
      throw new Error(
        `Lossy Number/.toNumber/parseInt calls found (use toExactU64 instead):\n${hits.join('\n')}`
      )
    }
  })

  test('toExactU64 handles 0n, MAX_SAFE_INTEGER, MAX_SAFE_INTEGER + 1, MAX_SAFE_INTEGER + 2, and U64_MAX boundaries', () => {
    const maxSafe = BigInt(Number.MAX_SAFE_INTEGER)
    const boundaryCases = [
      [0n, 0],
      [maxSafe, Number.MAX_SAFE_INTEGER],
      [maxSafe + 1n, '9007199254740992'],
      [maxSafe + 2n, '9007199254740993'],
      [U64_MAX, '18446744073709551615'],
    ]

    for (const [bigVal, expected] of boundaryCases) {
      expect(toExactU64(bigVal)).toBe(expected)
      expect(toExactU64(bigVal.toString(10))).toBe(expected)
      expect(toExactU64(new BN(bigVal.toString(10)))).toBe(expected)
    }
    expect(toExactU64(0)).toBe(0)
    expect(toExactU64(Number.MAX_SAFE_INTEGER)).toBe(Number.MAX_SAFE_INTEGER)
  })

  test('getPool preserves u64 values above MAX_SAFE_INTEGER and returns numbers for small values', async () => {
    const client = new SynatraClient(RPC_URL, null, '')
    const stakeToken = Keypair.generate().publicKey
    const receiptToken = Keypair.generate().publicKey

    const largePoolInfo = await makePoolAccountInfo(
      client,
      {
        id: LARGE_U64_STR,
        stakeRate: LARGE_U64_STR,
        unstakeRate: LARGE_U64_STR,
        receiptMaxSupply: LARGE_U64_STR,
        nonce: LARGE_U64_STR,
      },
      stakeToken,
      receiptToken
    )
    client.connection.getAccountInfo = async () => largePoolInfo

    const large = await client.getPool(0)
    expect(large.id).toBe(LARGE_U64_STR)
    expect(large.stakeRate).toBe(LARGE_U64_STR)
    expect(large.unstakeRate).toBe(LARGE_U64_STR)
    expect(large.receiptMaxSupply).toBe(LARGE_U64_STR)
    expect(large.nonce).toBe(LARGE_U64_STR)

    const smallPoolInfo = await makePoolAccountInfo(
      client,
      {
        id: 2,
        stakeRate: 105_000,
        unstakeRate: 104_500,
        receiptMaxSupply: 5_000_000,
        nonce: 9,
      },
      stakeToken,
      receiptToken
    )
    client.connection.getAccountInfo = async () => smallPoolInfo

    const small = await client.getPool(2)
    expect(small.id).toBe(2)
    expect(small.stakeRate).toBe(105_000)
    expect(small.unstakeRate).toBe(104_500)
    expect(small.receiptMaxSupply).toBe(5_000_000)
    expect(small.nonce).toBe(9)
  })

  test('getClaimRecord preserves u64 values above MAX_SAFE_INTEGER and returns numbers for small values', async () => {
    const client = new SynatraClient(RPC_URL, null, '')
    const claimer = Keypair.generate().publicKey

    client.program.account.claimRecord.fetch = async () => ({
      poolId: new BN(LARGE_U64_STR),
      claimer,
      nonce: new BN(LARGE_U64_STR),
      receiptAmount: new BN(LARGE_U64_STR),
      unstakeRate: new BN(LARGE_U64_STR),
      fulfilled: false,
    })

    const large = await client.getClaimRecord(0, 1)
    expect(large.poolId).toBe(LARGE_U64_STR)
    expect(large.nonce).toBe(LARGE_U64_STR)
    expect(large.receiptAmount).toBe(LARGE_U64_STR)
    expect(large.unstakeRate).toBe(LARGE_U64_STR)

    client.program.account.claimRecord.fetch = async () => ({
      poolId: new BN(1),
      claimer,
      nonce: new BN(4),
      receiptAmount: new BN(250_000),
      unstakeRate: new BN(102_000),
      fulfilled: true,
    })

    const small = await client.getClaimRecord(1, 4)
    expect(small.poolId).toBe(1)
    expect(small.nonce).toBe(4)
    expect(small.receiptAmount).toBe(250_000)
    expect(small.unstakeRate).toBe(102_000)
  })

  test('getCurrentSupply preserves u64 supply above MAX_SAFE_INTEGER and returns number for small supply', async () => {
    const client = new SynatraClient(RPC_URL, null, '')
    const mint = Keypair.generate().publicKey

    client.connection.getAccountInfo = async () => makeMintAccountInfo(LARGE_U64_BIGINT)
    expect(await client.getCurrentSupply(mint)).toBe(LARGE_U64_STR)

    client.connection.getAccountInfo = async () => makeMintAccountInfo(12345n)
    expect(await client.getCurrentSupply(mint)).toBe(12345)
  })

  test('getPools on-chain path preserves u64 pool fields and mint supplies across known and extra mints', async () => {
    const client = new SynatraClient(RPC_URL, null, '')
    const stakeToken = Keypair.generate().publicKey
    const receipt0 = Keypair.generate().publicKey
    const receipt1 = Keypair.generate().publicKey

    const makePoolInfo = async (values, receiptToken) => ({
      data: await client.program.coder.accounts.encode('pool', {
        id: new BN(values.id),
        manager: PublicKey.default,
        oracle: PublicKey.default,
        stakeToken,
        receiptToken,
        stakeRate: new BN(values.stakeRate),
        unstakeRate: new BN(values.unstakeRate),
        receiptMaxSupply: new BN(values.receiptMaxSupply),
        nonce: new BN(values.nonce),
        withdrawer: PublicKey.default,
        stakeWindow: ZERO_WINDOW,
        unstakeWindow: ZERO_WINDOW,
        frozen: false,
      }),
      owner: client.programPublicKey,
      lamports: 1,
      executable: false,
    })

    const accounts = new Map([
      [
        client._getPoolPublicKey(0).toBase58(),
        await makePoolInfo(
          {
            id: LARGE_U64_STR,
            stakeRate: LARGE_U64_STR,
            unstakeRate: LARGE_U64_STR,
            receiptMaxSupply: LARGE_U64_STR,
            nonce: LARGE_U64_STR,
          },
          receipt0
        ),
      ],
      [
        client._getPoolPublicKey(1).toBase58(),
        await makePoolInfo(
          {
            id: 1,
            stakeRate: 105_000,
            unstakeRate: 104_000,
            receiptMaxSupply: 5_000_000,
            nonce: 3,
          },
          receipt1
        ),
      ],
      [receipt0.toBase58(), makeMintAccountInfo(LARGE_U64_BIGINT)],
      [receipt1.toBase58(), makeMintAccountInfo(LARGE_U64_BIGINT)],
    ])

    client.connection.getMultipleAccountsInfo = async (keys) =>
      keys.map((k) => accounts.get(k.toBase58()) ?? null)

    const pools = await client.getPools([0, 1], {
      knownReceiptMints: [receipt0.toBase58()],
    })
    expect(pools).toHaveLength(2)
    expect(pools[0]).toMatchObject({
      id: LARGE_U64_STR,
      stakeRate: LARGE_U64_STR,
      unstakeRate: LARGE_U64_STR,
      nonce: LARGE_U64_STR,
      maxSupply: LARGE_U64_STR,
      currentSupply: LARGE_U64_STR,
    })
    expect(pools[1]).toMatchObject({
      id: 1,
      stakeRate: 105_000,
      unstakeRate: 104_000,
      nonce: 3,
      maxSupply: 5_000_000,
      currentSupply: LARGE_U64_STR,
    })
  })

  test('_fetchPoolCountFromChain rejects counts above MAX_SAFE_INTEGER and returns small counts as numbers', async () => {
    const client = new SynatraClient(RPC_URL, null, '')
    const makeGlobal = (count) => {
      const data = Buffer.alloc(49)
      Buffer.from([167, 232, 232, 177, 200, 108, 114, 127]).copy(data, 0)
      data.writeBigUInt64LE(count, 40)
      return { data, owner: client.programPublicKey, lamports: 1, executable: false }
    }

    client.connection.getAccountInfo = async () => makeGlobal(6n)
    expect(await client._fetchPoolCountFromChain()).toBe(6)

    client.connection.getAccountInfo = async () => makeGlobal(LARGE_U64_BIGINT)
    await expect(client._fetchPoolCountFromChain()).rejects.toThrow(/MAX_SAFE_INTEGER/)
  })

  test('SynatraAdminClient.getPoolBalance preserves u64 balances above MAX_SAFE_INTEGER and returns numbers for small values', async () => {
    const admin = new SynatraAdminClient(RPC_URL, null, '')
    const stakeToken = Keypair.generate().publicKey
    const receiptToken = Keypair.generate().publicKey

    const poolInfo = await makePoolAccountInfo(
      admin,
      {
        id: 1,
        stakeRate: 100_000,
        unstakeRate: 100_000,
        receiptMaxSupply: 1_000_000,
        nonce: 0,
      },
      stakeToken,
      receiptToken
    )
    admin.connection.getAccountInfo = async () => poolInfo

    admin.connection.getTokenAccountBalance = async () => ({
      value: { amount: LARGE_U64_STR, decimals: 9 },
    })
    expect(await admin.getPoolBalance(1)).toBe(LARGE_U64_STR)

    admin.connection.getTokenAccountBalance = async () => ({
      value: { amount: '42000', decimals: 9 },
    })
    expect(await admin.getPoolBalance(1)).toBe(42000)
  })

  test('SynatraAdminClient.buildCreatePoolInstruction accepts full-u64 poolId and global.count above MAX_SAFE_INTEGER (#85)', async () => {
    const admin = new SynatraAdminClient(RPC_URL, null, '')
    const key = Keypair.generate().publicKey
    const receiptToken = Keypair.generate().publicKey
    const baseParams = {
      manager: key,
      oracle: key,
      stakeToken: key,
      receiptToken,
      stakeRate: 100_000,
      unstakeRate: 100_000,
      receiptMaxSupply: 1_000_000,
    }

    for (const fullU64 of [LARGE_U64_STR, U64_MAX, U64_MAX.toString(10)]) {
      const ix = await admin.buildCreatePoolInstruction(
        { ...baseParams, poolId: fullU64 },
        { signer: key }
      )
      expect(ix.keys[2].pubkey.equals(admin._getPoolPublicKey(fullU64))).toBe(true)
    }

    admin.program.account.global.fetch = async () => ({
      admin: key,
      count: new BN(U64_MAX.toString(10)),
    })
    const fromGlobalIx = await admin.buildCreatePoolInstruction(baseParams, { signer: key })
    expect(fromGlobalIx.keys[2].pubkey.equals(admin._getPoolPublicKey(U64_MAX))).toBe(true)
  })

  test('mcp tools handle exact string u64 values from getPool and getCurrentSupply', async () => {
    const client = new SynatraClient(RPC_URL, null, '')
    const stakeToken = Keypair.generate().publicKey
    const receiptToken = Keypair.generate().publicKey
    const pool0Pda = client._getPoolPublicKey(0)
    const poolInfo = await makePoolAccountInfo(
      client,
      {
        id: 0,
        stakeRate: LARGE_U64_STR,
        unstakeRate: LARGE_U64_STR,
        receiptMaxSupply: LARGE_U64_STR,
        nonce: LARGE_U64_STR,
      },
      stakeToken,
      receiptToken
    )
    const mintInfo = makeMintAccountInfo(LARGE_U64_BIGINT - 1n)

    client.connection.getAccountInfo = async (key) => {
      if (key.equals(pool0Pda)) return poolInfo
      if (key.equals(receiptToken)) return mintInfo
      return null
    }

    const runtime = createSynatraMcpRuntime({
      client,
      apiClient: { getPools: async () => [] },
    })

    const pool = await runtime.callTool('get_pool', { pool: 0 })
    expect(pool.receiptMaxSupply).toBe(LARGE_U64_STR)
    expect(pool.currentSupply).toBe((LARGE_U64_BIGINT - 1n).toString(10))
    expect(pool.remainingCapacity).toBe('1')

    const rates = await runtime.callTool('get_rates', {
      pool: 0,
      stakeAmount: LARGE_U64_STR,
      unstakeReceiptAmount: '100000',
    })
    expect(rates.stakeRate).toBe(LARGE_U64_STR)
    expect(rates.stakePreview.expectedReceipt).toBe('100000')
    expect(rates.unstakePreview.expectedOwed).toBe(LARGE_U64_STR)
  })
})
