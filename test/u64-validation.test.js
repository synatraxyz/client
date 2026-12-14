import { Keypair } from '@solana/web3.js'
import { SynatraClient, previewStake, previewUnstake } from '../SynatraClient.js'
import { SynatraAdminClient } from '../admin.js'
import { createSynatraMcpRuntime } from '../mcp/tools.js'
import { parseNonNegativeU64, parsePositiveU64, U64_MAX } from '../src/core.js'

const VALID = [1, 1000000, Number.MAX_SAFE_INTEGER, 1n, '9007199254740993', U64_MAX, U64_MAX.toString()]
const VALID_NON_NEGATIVE = [0, 0n, '0', ...VALID]
const INVALID = [
  0,
  -1,
  1.5,
  NaN,
  Infinity,
  1e21,
  Number.MAX_SAFE_INTEGER + 2,
  0n,
  -1n,
  U64_MAX + 1n,
  (U64_MAX + 1n).toString(),
  '',
  '-5',
  '1.5',
  '1e3',
  ' 1',
  '0x10',
  null,
  undefined,
  true,
  {},
]
const INVALID_NON_NEGATIVE = INVALID.filter((v) => v !== 0 && v !== 0n)

const client = new SynatraClient('http://127.0.0.1:1', Keypair.generate())
const admin = new SynatraAdminClient('http://127.0.0.1:1', Keypair.generate(), '', 0, false, {
  idlTarget: 'latest',
})
const mcp = createSynatraMcpRuntime({
  client: { getPool: async () => ({ stakeRate: 198290, unstakeRate: 198000 }) },
  apiClient: { getPools: async () => [] },
})

const accepts = (fn) => {
  try {
    fn()
    return true
  } catch {
    return false
  }
}

const mcpAccepts = async (field, amount) => {
  try {
    await mcp.callTool('get_rates', { pool: 0, [field]: amount })
    return true
  } catch (err) {
    if (err.code === 'INVALID_ARGUMENT') return false
    throw err
  }
}

describe('every u64 amount entry point shares parsePositiveU64', () => {
  test.each(VALID)('accepts %p everywhere', async (value) => {
    expect(accepts(() => parsePositiveU64(value))).toBe(true)
    expect(accepts(() => client._validateAmount(value))).toBe(true)
    expect(accepts(() => previewStake(value, 100000))).toBe(true)
    expect(accepts(() => previewUnstake(value, 100000))).toBe(true)
  })

  test.each(INVALID)('rejects %p everywhere', (value) => {
    expect(accepts(() => parsePositiveU64(value))).toBe(false)
    expect(accepts(() => client._validateAmount(value))).toBe(false)
    expect(accepts(() => previewStake(value, 100000))).toBe(false)
    expect(accepts(() => previewUnstake(value, 100000))).toBe(false)
  })

  test.each(['stakeAmount', 'unstakeReceiptAmount'])('MCP get_rates %s accepts and rejects the same values', async (field) => {
    for (const value of VALID) {
      expect(await mcpAccepts(field, value)).toBe(true)
    }
    for (const value of INVALID) {
      if (value === undefined) continue
      expect(await mcpAccepts(field, value)).toBe(false)
    }
  })

  test('SynatraAdminClient enforces canonical u64, boolean, pubkey, nonce, and signer validation (#31)', async () => {
    const key = Keypair.generate().publicKey
    const manager = Keypair.generate().publicKey
    const payer = Keypair.generate().publicKey
    const receiptKey = Keypair.generate().publicKey

    for (const bad of INVALID) {
      await expect(admin.buildSetRatesInstruction(0, bad, 100_000, { signer: key })).rejects.toThrow()
      await expect(admin.buildSetRatesInstruction(0, 100_000, bad, { signer: key })).rejects.toThrow()
      await expect(admin.buildWithdrawSolInstruction(0, bad, key, { manager })).rejects.toThrow()
      await expect(
        admin.buildCreatePoolInstruction(
          {
            poolId: 0,
            manager: key,
            oracle: key,
            stakeToken: key,
            receiptToken: receiptKey,
            stakeRate: bad,
            unstakeRate: 100_000,
            receiptMaxSupply: 1_000_000,
          },
          { signer: key }
        )
      ).rejects.toThrow()
    }

    for (const badNonNeg of INVALID_NON_NEGATIVE) {
      await expect(admin.buildInitializeInstruction(key, badNonNeg, false, { signer: key })).rejects.toThrow()
      await expect(admin.buildUpdateLimitInstruction(0, badNonNeg, { manager })).rejects.toThrow()
      await expect(
        admin.buildFulfillSolInstruction(0, badNonNeg, {
          signer: key,
          claimRecord: { claimer: key },
        })
      ).rejects.toThrow()
      await expect(
        admin.buildCreatePoolInstruction(
          {
            poolId: 0,
            manager: key,
            oracle: key,
            stakeToken: key,
            receiptToken: receiptKey,
            stakeRate: 100_000,
            unstakeRate: 100_000,
            receiptMaxSupply: badNonNeg,
          },
          { signer: key }
        )
      ).rejects.toThrow()
      if (badNonNeg !== undefined) {
        await expect(
          admin.buildCreatePoolInstruction(
            {
              poolId: 0,
              manager: key,
              oracle: key,
              stakeToken: key,
              receiptToken: receiptKey,
              stakeRate: 100_000,
              unstakeRate: 100_000,
              receiptMaxSupply: 1_000_000,
              nonce: badNonNeg,
            },
            { signer: key }
          )
        ).rejects.toThrow()
      }
    }

    for (const goodNonNeg of VALID_NON_NEGATIVE) {
      expect(accepts(() => parseNonNegativeU64(goodNonNeg))).toBe(true)
      const ix = await admin.buildUpdateLimitInstruction(0, goodNonNeg, { manager })
      expect(ix.keys[0].pubkey.equals(manager)).toBe(true)
    }

    // createPool defaults nonce=0 when omitted (undefined) and rejects stakeToken === receiptToken & nonce === U64_MAX
    const defaultNonceIx = await admin.buildCreatePoolInstruction(
      {
        poolId: 0,
        manager: key,
        oracle: key,
        stakeToken: key,
        receiptToken: receiptKey,
        stakeRate: 100_000,
        unstakeRate: 100_000,
        receiptMaxSupply: 1_000_000,
      },
      { signer: key }
    )
    expect(Buffer.from(defaultNonceIx.data).readBigUInt64LE(8 + 32 + 32 + 24)).toBe(0n)
    await expect(
      admin.buildCreatePoolInstruction(
        {
          poolId: 0,
          manager: key,
          stakeToken: key,
          receiptToken: key,
          stakeRate: 100_000,
          unstakeRate: 100_000,
          receiptMaxSupply: 1_000_000,
        },
        { signer: key }
      )
    ).rejects.toThrow(/stakeToken cannot equal receiptToken/)
    await expect(
      admin.buildCreatePoolInstruction(
        {
          poolId: 0,
          manager: key,
          stakeToken: key,
          receiptToken: receiptKey,
          stakeRate: 100_000,
          unstakeRate: 100_000,
          receiptMaxSupply: 1_000_000,
          nonce: '18446744073709551615',
        },
        { signer: key }
      )
    ).rejects.toThrow(/u64::MAX/)

    // Strict boolean and non-empty pubkey checks
    await expect(admin.buildInitializeInstruction(key, 0, 'false', { signer: key })).rejects.toThrow(
      /boolean/
    )
    await expect(
      admin.buildSetRatesInstruction(0, 100_000, 100_000, { signer: key, includeGlobal: 'true' })
    ).rejects.toThrow(/boolean/)
    await expect(admin.buildUpdateAdminInstruction('', { signer: key })).rejects.toThrow()
    await expect(admin.buildUpdateManagerInstruction(0, '', { signer: key })).rejects.toThrow()
    await expect(admin.buildUpdateOracleInstruction(0, '', { signer: key })).rejects.toThrow()
    await expect(admin.buildUpdateWithdrawerInstruction(0, '', { signer: key })).rejects.toThrow()

    // Honors opts.manager on manager-callable instructions and rejects unsupported opts.payer
    const setRatesIx = await admin.buildSetRatesInstruction(0, 100_000, 100_000, { manager })
    expect(setRatesIx.keys[0].pubkey.equals(manager)).toBe(true)
    const fulfillSolIx = await admin.buildFulfillSolInstruction(0, 0, {
      manager,
      claimRecord: { claimer: key },
    })
    expect(fulfillSolIx.keys[0].pubkey.equals(manager)).toBe(true)
    const rolesIx = await admin.buildUpdateManagerInstruction(0, key, { manager })
    expect(rolesIx.keys[0].pubkey.equals(manager)).toBe(true)
    const migrateIx = await admin.buildMigratePoolInstruction(0, { manager })
    expect(migrateIx.keys[0].pubkey.equals(manager)).toBe(true)

    await expect(
      admin.buildSetRatesInstruction(0, 100_000, 100_000, { signer: key, payer })
    ).rejects.toThrow(/opts\.payer/)
  })
})
