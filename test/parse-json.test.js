import { jest } from '@jest/globals'
import { parseExactJson } from '../src/parse-json.js'

const u64 = '18446744073709551615'

describe('parseExactJson', () => {
  test('preserves both sides of the safe integer boundary, including signed zero', () => {
    const values = parseExactJson(
      '[-9007199254740993,-9007199254740992,-9007199254740991,-0,0,9007199254740991,9007199254740992,9007199254740993]'
    )
    expect(values).toEqual([
      '-9007199254740993', '-9007199254740992', Number.MIN_SAFE_INTEGER, -0, 0,
      Number.MAX_SAFE_INTEGER, '9007199254740992', '9007199254740993',
    ])
    expect(parseExactJson(u64)).toBe(u64)
    expect(parseExactJson('123')).toBe(123)
  })

  test('u64 round-trips exactly without reviver source support', () => {
    const native = JSON.parse
    const parse = jest.spyOn(JSON, 'parse').mockImplementation((text, revive) =>
      native(text, revive && ((key, value) => revive(key, value))))
    let rows
    try {
      rows = parseExactJson(`[{"raw":${u64},"other":[null,true,false,42]}]`)
    } finally {
      parse.mockRestore()
    }
    expect(rows[0].raw).toBe(u64)
    expect(BigInt(rows[0].raw)).toBe((1n << 64n) - 1n)
    expect(parseExactJson(JSON.stringify(rows))).toEqual(rows)
  })

  test('leaves escaped strings, keys, decimal and exponent tokens to the native parser', () => {
    const label = `"amount":${u64}\\`
    const text = `{"${u64}":${JSON.stringify(label)},"values":["000${u64}",-0.12345678901234567,${u64}.5,${u64}e-12,1E+17,1e-12345678901234567]}`
    expect(parseExactJson(text)).toEqual(JSON.parse(text))
    expect(parseExactJson(`[${JSON.stringify(label)},${u64}]`)).toEqual([label, u64])
  })

  test('long integer tokens and deep arrays require neither recursion nor BigInt conversion', () => {
    const large = '9'.repeat(100_000)
    const depth = 10_000
    let value = parseExactJson('['.repeat(depth) + large + ']'.repeat(depth))
    for (let i = 0; i < depth; i++) value = value[0]
    expect(value).toBe(large)
  })

  test.each([
    `{${u64} \n\t:0}`, `{-${u64}:0}`, `0${u64}`, `-00${u64}`, `[+${u64}]`, `[${u64},]`,
    `[${u64} ${u64}]`, `[${u64}.]`, `${u64}e+`, `{"n":${u64},"s":"unterminated`,
  ])('does not repair invalid JSON %s', text => {
    expect(() => parseExactJson(text)).toThrow(SyntaxError)
  })
})

describe('SynatraApiClient.exact()', () => {
  test('keeps ordinary clients unchanged and reads exact amounts once with response metadata', async () => {
    const { SynatraApiClient } = await import('synatra-client/api')
    const body = '[{"signature":"tx","index":0,"amount":18446744073709551615}]'
    const fetch = async () => new Response(body, { headers: { 'X-Total-Count': '1' } })
    const normal = new SynatraApiClient({ fetch })
    const exact = SynatraApiClient.exact({ fetch })
    const onResponse = jest.fn()
    const rows = await exact.getTransactions({ limit: 1 }, { onResponse })
    expect(onResponse).toHaveBeenCalledTimes(1)
    expect(onResponse.mock.calls[0][0].headers.get('X-Total-Count')).toBe('1')
    expect(rows[0]).toEqual({ signature: 'tx', index: 0, amount: u64 })
    expect((await normal.getTransactions())[0].amount).toBe(JSON.parse(body)[0].amount)
  })

  test('retains route validation and HTTP errors and rejects malformed JSON', async () => {
    const { SynatraApiClient } = await import('synatra-client/api')
    expect(() => SynatraApiClient.exact('https://api.synatra.xyz/v1')).toThrow(/Invalid baseUrl/)
    const exact = SynatraApiClient.exact({
      fetch: async url => url.endsWith('/pools') ? new Response('{') : new Response('', { status: 429 }),
    })
    await expect(exact._get('/unknown')).rejects.toThrow(/Unsupported API route path/)
    await expect(exact.getPools()).rejects.toThrow(/invalid JSON/)
    await expect(exact.getPrices()).rejects.toMatchObject({ status: 429 })
  })
})
