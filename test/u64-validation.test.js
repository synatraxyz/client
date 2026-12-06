import { Keypair } from '@solana/web3.js'
import { SynatraClient, previewStake, previewUnstake } from '../SynatraClient.js'
import { createSynatraMcpRuntime } from '../mcp/tools.js'
import { parsePositiveU64, U64_MAX } from '../src/core.js'

const VALID = [1, 1000000, Number.MAX_SAFE_INTEGER, 1n, '9007199254740993', U64_MAX, U64_MAX.toString()]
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

const client = new SynatraClient('http://127.0.0.1:1', Keypair.generate())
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
})
