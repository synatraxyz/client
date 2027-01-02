import { jest } from '@jest/globals'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { SYNATRA_API_URL, SynatraApiClient } from '../api.js'
import {
  API_ENDPOINTS,
  EXCLUDED_GET_ROUTES,
  generateApiDts,
  resolveRouteQueryParams,
  resolveRouteResponseTs,
  runCheck,
} from '../scripts/generate-api-types.mjs'
import { SynatraClient, resolveIdl } from '../SynatraClient.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')

describe('SynatraApiClient & OpenAPI types', () => {
  test('constructs URLs, query parameters, and headers for read-only endpoints', async () => {
    const calls = []
    const mockFetch = jest.fn(async (url, init) => {
      calls.push({ url, init })
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true }),
      }
    })

    const api = new SynatraApiClient({
      baseUrl: `${SYNATRA_API_URL}/`,
      fetch: mockFetch,
      headers: { 'x-client': 'synatra-test' },
    })

    await api.getPools()
    await api.getPool(4)
    await api.getPoolHistory(0, { window: '30d' })
    await api.getPoolClaims(1, { fulfilled: false, limit: 25 })
    await api.getUserTransactions('Wallet111', { limit: 10, offset: 5 })

    expect(calls.map((c) => c.url)).toEqual([
      'https://api.synatra.xyz/pools',
      'https://api.synatra.xyz/pools/4',
      'https://api.synatra.xyz/pools/0/history?window=30d',
      'https://api.synatra.xyz/claims/pools/1?fulfilled=false&limit=25',
      'https://api.synatra.xyz/transactions/users/Wallet111?limit=10&offset=5',
    ])
    for (const call of calls) {
      expect(call.init.method).toBe('GET')
      expect(call.init.headers['x-client']).toBe('synatra-test')
    }
  })

  test('reads latency, an empty pool page and exact daily flows without extra requests', async () => {
    const latency = { nowMs: 42, pools: [{ poolId: 0, last30d: null, months: [] }] }
    const fetch = jest.fn()
      .mockResolvedValueOnce(Response.json(latency))
      .mockResolvedValueOnce(Response.json([]))
      .mockResolvedValueOnce(new Response('{"deposits":[[42,9007199254740993]],"withdrawals":[[42,0]]}'))
    const api = SynatraApiClient.exact({ fetch, timeoutMs: 0 })
    const { signal } = new AbortController()
    await expect(api.getClaimsLatency({ signal })).resolves.toEqual(latency)
    expect(fetch.mock.calls[0][1].signal).toBe(signal)
    await expect(api.getPoolClaims(0, { fulfilled: false, limit: 0 })).resolves.toEqual([])
    await expect(api.getPoolHistory(0)).resolves.toEqual({
      deposits: [[42, '9007199254740993']], withdrawals: [[42, 0]],
    })
    expect(fetch.mock.calls.map(([url]) => new URL(url).pathname + new URL(url).search)).toEqual([
      '/claims/latency', '/claims/pools/0?fulfilled=false&limit=0', '/pools/0/history',
    ])
  })

  test('reads lifetime wallet and pool activity timestamps across ordinary, exact, older, empty, pool 0, and multi-pool shapes', async () => {
    const holdersPayload = {
      prices: { 'ysol-usdc': 200 },
      users: [
        {
          address: 'WalletMulti111',
          firstSeenAt: 1700000000,
          lastSeenAt: 1770000000,
          totalValueUsd: 350,
          totalProfitUsd: 25,
          pools: [
            {
              poolId: 0,
              tokenBalance: 1,
              valueUsd: 200,
              profitUsd: 20,
              firstSeenAt: 1710000000,
              lastSeenAt: 1760000000,
            },
            {
              poolId: 1,
              tokenBalance: 100,
              valueUsd: 150,
              profitUsd: 5,
              firstSeenAt: 1700000000,
              lastSeenAt: 1770000000,
            },
          ],
        },
        {
          address: 'WalletLegacy111',
          totalValueUsd: 50,
          totalProfitUsd: 1,
          pools: [{ poolId: 0, tokenBalance: 0.25, valueUsd: 50, profitUsd: 1 }],
        },
      ],
    }
    const emptyProfile = {
      address: 'WalletEmpty111',
      firstSeenAt: null,
      lastSeenAt: null,
      activityByPool: {},
      claims: [],
      transfers: [],
      transactions: [],
      portfolio: {},
    }
    const filteredPortfolio = {
      address: 'WalletMulti111',
      firstSeenAt: 1700000000,
      lastSeenAt: 1770000000,
      activityByPool: {
        '0': { firstSeenAt: 1710000000, lastSeenAt: 1760000000 },
        '1': { firstSeenAt: 1700000000, lastSeenAt: 1770000000 },
      },
      ysol: {
        '2026-02-28': { balance: 1, valueUsd: 200, rate: 1.8, pnlTokens: 0.1, pnlUsd: 20, costBasis: 180, date: '2026-02-28' },
      },
    }
    const exactHoldersJson =
      '{"prices":{"ysol-usdc":200},"users":[{"address":"WalletExact111","firstSeenAt":9007199254740993,"lastSeenAt":1770000000,"totalValueUsd":200,"totalProfitUsd":10,"pools":[{"poolId":0,"firstSeenAt":9007199254740993,"lastSeenAt":1770000000,"tokenBalance":1,"valueUsd":200,"profitUsd":10}]}]}'
    const exactUserJson =
      '{"address":"WalletExact111","firstSeenAt":9007199254740993,"lastSeenAt":null,"activityByPool":{"0":{"firstSeenAt":9007199254740993,"lastSeenAt":1770000000}},"claims":[],"transfers":[],"transactions":[],"portfolio":{}}'

    const fetch = jest.fn()
      .mockResolvedValueOnce(Response.json(holdersPayload))
      .mockResolvedValueOnce(Response.json(emptyProfile))
      .mockResolvedValueOnce(Response.json(filteredPortfolio))
      .mockResolvedValueOnce(new Response(exactHoldersJson))
      .mockResolvedValueOnce(new Response(exactUserJson))

    const api = new SynatraApiClient({ fetch, timeoutMs: 0 })
    const exact = SynatraApiClient.exact({ fetch, timeoutMs: 0 })

    const holders = await api.getHolders({ pool: 0 })
    expect(holders).toEqual(holdersPayload)
    expect(holders.users[0].firstSeenAt).toBe(1700000000)
    expect(holders.users[0].pools[0].firstSeenAt).toBe(1710000000)
    expect(holders.users[1].firstSeenAt).toBeUndefined()

    await expect(api.getUser('WalletEmpty111', { from: 1760000000, to: 1760086400 })).resolves.toEqual(emptyProfile)
    await expect(api.getPortfolio('WalletMulti111', { poolId: 0, from: 1760000000, to: 1760086400 })).resolves.toEqual(filteredPortfolio)

    const exactHolders = await exact.getHolders()
    expect(exactHolders.users[0].firstSeenAt).toBe('9007199254740993')
    expect(exactHolders.users[0].pools[0].firstSeenAt).toBe('9007199254740993')

    const exactUser = await exact.getUser('WalletExact111')
    expect(exactUser.firstSeenAt).toBe('9007199254740993')
    expect(exactUser.lastSeenAt).toBeNull()
    expect(exactUser.activityByPool['0']).toEqual({ firstSeenAt: '9007199254740993', lastSeenAt: 1770000000 })

    expect(fetch.mock.calls.map(([url]) => new URL(url).pathname + new URL(url).search)).toEqual([
      '/holders?pool=0',
      '/users/WalletEmpty111?from=1760000000&to=1760086400',
      '/portfolio/WalletMulti111?poolId=0&from=1760000000&to=1760086400',
      '/holders',
      '/users/WalletExact111',
    ])
  })

  test.each([
    ['getTransactions', [], '/transactions'],
    ['getPoolTransactions', [0], '/transactions/pools/0'],
    ['getUserTransactions', ['user'], '/transactions/users/user'],
    ['getClaimTransactions', ['claim'], '/transactions/claims/claim'],
    ['getSignerTransactions', ['signer'], '/transactions/signers/signer'],
  ])('%s fetches only the requested page even when more rows exist', async (method, args, path) => {
    const rows = [{ signature: 'tx', index: 0 }]
    const fetch = jest.fn(async () => Response.json(rows, { headers: { 'X-Total-Count': '9' } }))
    const api = new SynatraApiClient({ fetch, timeoutMs: 0 })
    const { signal } = new AbortController()
    const onResponse = jest.fn()
    const result = await api[method](...args, { from: 0, limit: 1, offset: 2 }, { signal, onResponse })
    expect(result).toEqual(rows)
    expect(fetch).toHaveBeenCalledTimes(1)
    const [url, init] = fetch.mock.calls[0]
    expect(url).toBe(`${SYNATRA_API_URL}${path}?from=0&limit=1&offset=2`)
    expect(init.signal).toBe(signal)
    expect(onResponse).toHaveBeenCalledTimes(1)
    expect(onResponse.mock.calls[0][0].headers.get('X-Total-Count')).toBe('9')
  })

  test('response observers are per-request and never consume error bodies or hide callback errors', async () => {
    const onResponse = jest.fn()
    const api = new SynatraApiClient({
      fetch: async url => new URL(url).pathname === '/pools'
        ? new Response('unavailable', { status: 503 })
        : Response.json([], { headers: { ETag: 'page' } }),
    })
    await expect(api.getApys({ onResponse })).resolves.toEqual([])
    expect(onResponse.mock.calls[0][0].status).toBe(200)
    expect(onResponse.mock.calls[0][0].headers.get('etag')).toBe('page')
    await api.getApys()
    await expect(api.getPools({ onResponse })).rejects.toMatchObject({ status: 503, body: 'unavailable' })
    expect(onResponse).toHaveBeenCalledTimes(1)
    await expect(api.getPrices({ onResponse() { throw new Error('consumer') } })).rejects.toThrow(/^consumer$/)
  })

  test('fails closed on non-OK HTTP responses and unsupported routes', async () => {
    const api = new SynatraApiClient({
      fetch: async () => ({ ok: false, status: 503, json: async () => ({}) }),
    })
    await expect(api.getPools()).rejects.toThrow('status 503')
    await expect(api._get('/unknown/item')).rejects.toThrow('Unsupported API route path')
  })

  test('types/api.d.ts stays deterministically in sync with openapi/synatra-api.json', () => {
    expect(() => runCheck()).not.toThrow()
    const spec = JSON.parse(
      fs.readFileSync(path.join(ROOT, 'openapi', 'synatra-api.json'), 'utf8')
    )
    const generated = generateApiDts(spec)
    expect(generated).toContain('export type PoolSummary =')
    expect(generated).toContain('export type Claim =')
    expect(generated).toContain('export type Portfolio =')
    expect(generated).toContain('export type PartnerView =')
    expect(generated).toContain('export type PartnerPool =')
    expect(generated).toContain('export type PartnerDay =')
    expect(generated).toContain('export type PoolStatsByIdBody =')
    expect(generated).toContain('export type EmptyObject =')
    expect(generated).toContain('export declare class SynatraApiClient')

    expect(
      spec.paths['/pools/{pool}'].get.responses['200'].content['application/json'].schema.oneOf
    ).toEqual(
      expect.arrayContaining([{ type: 'null' }, { $ref: '#/components/schemas/Pool' }])
    )
    expect(
      spec.paths['/claims/{address}'].get.responses['200'].content['application/json'].schema.oneOf
    ).toEqual(
      expect.arrayContaining([{ type: 'null' }, { $ref: '#/components/schemas/Claim' }])
    )
    expect(spec.paths['/transactions'].get.responses['400']).toBeDefined()
    expect(spec.paths['/transactions/pools/{id}'].get.responses['400']).toBeDefined()

    // #96: Pool.frozen and ParsedTxMethod freeze/unfreeze/unwind parity
    expect(spec.components.schemas.Pool.properties.frozen).toEqual({
      type: ['boolean', 'null'],
    })
    expect(spec.components.schemas.ParsedTxMethod.enum).toEqual(
      expect.arrayContaining(['freeze', 'unfreeze', 'unwind'])
    )
    const poolTypeMatch = generated.match(/export type Pool = \{([\s\S]*?)\n\};/)
    expect(poolTypeMatch).not.toBeNull()
    expect(poolTypeMatch[1]).toMatch(/^\s*frozen\?: boolean \| null;$/m)
    const methodTypeMatch = generated.match(/export type ParsedTxMethod = ([^;]+);/)
    expect(methodTypeMatch).not.toBeNull()
    for (const method of ['freeze', 'unfreeze', 'unwind']) {
      expect(methodTypeMatch[1]).toContain(`"${method}"`)
    }
  })

  test('latest-public and deployed-public IDLs include public main errors 6015, 6016, 6018, 6023, and 6024', () => {
    for (const target of ['deployed', 'latest']) {
      const pub = resolveIdl({ target, surface: 'public' })
      const codes = new Map(pub.errors.map((e) => [e.name, e.code]))
      expect(codes.get('ZeroReceiptAmount')).toBe(6015)
      expect(codes.get('ZeroPayoutAmount')).toBe(6016)
      expect(codes.get('PoolTypeMismatch')).toBe(6018)
      expect(codes.get('PoolFrozen')).toBe(6023)
      expect(codes.get('PoolUnwinding')).toBe(6024)
      expect(pub.events.map((e) => e.name)).toEqual(['InstantUnstaked'])
      const typeNames = new Set(pub.types.map((t) => t.name))
      expect(typeNames.has('InstantUnstaked')).toBe(true)
      const eventNames = new Set(pub.events.map((e) => e.name))
      for (const forbidden of [
        'AdminUpdated',
        'ProtocolUnwound',
        'UnwindAuthoritySet',
        'FreezeUpdated',
      ]) {
        expect(eventNames.has(forbidden)).toBe(false)
        expect(typeNames.has(forbidden)).toBe(false)
      }
    }
  })

  test('SynatraClient coalesces concurrent GETs and exposes getApys, getLatestPrices, and getSignatureSlot', async () => {
    const originalFetch = globalThis.fetch
    let fetchCalls = 0
    let resolveFetch
    globalThis.fetch = jest.fn(
      (url) =>
        new Promise((resolve) => {
          fetchCalls += 1
          resolveFetch = () =>
            resolve({
              ok: true,
              status: 200,
              json: async () => ({ url, calls: fetchCalls }),
            })
          if (!String(url).endsWith('/apys')) resolveFetch()
        })
    )
    try {
      const client = new SynatraClient('http://127.0.0.1:8899', null, 'https://api.example')
      const p1 = client.getApys()
      const p2 = client.getApys()
      expect(fetchCalls).toBe(1)
      resolveFetch()
      const [r1, r2] = await Promise.all([p1, p2])
      expect(r1).toEqual(r2)
      expect(r1.url).toBe('https://api.example/apys')

      const latestPrices = await client.getLatestPrices()
      expect(latestPrices.url).toBe('https://api.example/prices')

      const history = await client.getPoolsHistory(90)
      expect(history.url).toMatch(/^https:\/\/api\.example\/pools\/history\?from=\d+$/)

      client.connection.getSignatureStatus = jest.fn(async () => ({ value: { slot: 123456 } }))
      expect(await client.getSignatureSlot('sig1')).toBe(123456)
      client.connection.getSignatureStatus = jest.fn(async () => ({ value: null }))
      expect(await client.getSignatureSlot('sig2')).toBeNull()
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  test('binds globalThis.fetch and invokes custom fetch without Illegal invocation (#29)', async () => {
    const originalFetch = globalThis.fetch
    globalThis.fetch = function (url) {
      if (this !== undefined && this !== globalThis) {
        throw new TypeError("Failed to execute 'fetch' on 'Window': Illegal invocation")
      }
      return Promise.resolve({
        ok: true,
        status: 200,
        json: async () => [{ id: 0, url }],
      })
    }
    try {
      const api = new SynatraApiClient()
      await expect(api.getPools()).resolves.toEqual([{ id: 0, url: 'https://api.synatra.xyz/pools' }])

      const customApi = new SynatraApiClient({
        fetch: function (url) {
          if (this !== undefined && this !== globalThis) {
            throw new TypeError('Illegal invocation on custom fetch')
          }
          return Promise.resolve({
            ok: true,
            status: 200,
            json: async () => [{ id: 1, url }],
          })
        },
      })
      await expect(customApi.getPools()).resolves.toEqual([
        { id: 1, url: 'https://api.synatra.xyz/pools' },
      ])
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  test('blocks route allowlist bypasses, origin-escape SSRF, dot-segment traversal, and bad baseUrl/query (#37)', async () => {
    const api = new SynatraApiClient({
      fetch: async () => ({ ok: true, status: 200, json: async () => ({}) }),
    })

    for (const bypass of [
      '/unknown/item',
      '//unknown/item',
      '/UNKNOWN/item',
      '/%75nknown/item',
      '/%2575nknown/item',
      '/pools/../unknown/item',
      '/pools/%2e%2e/unknown/item',
      '/./unknown/item',
      '/unknown\\item',
    ]) {
      await expect(api._get(bypass)).rejects.toThrow()
    }

    for (const badRoute of [
      '@evil.example/steal',
      '//evil.example/steal',
      'https://evil.example/steal',
      'pools',
      '/pools?foo=1',
      '/pools#frag',
    ]) {
      await expect(api._get(badRoute)).rejects.toThrow()
    }

    expect(() => api.getPool('..')).toThrow(/dot-segment/)
    expect(() => api.getPool('.')).toThrow(/dot-segment/)
    expect(() => api.getPoolApy('..')).toThrow(/dot-segment/)
    expect(() => api.getPool('   ')).toThrow(/Missing pool/)
    expect(() => api.getPool(NaN)).toThrow(/Invalid pool/)
    expect(() => api.getPool({})).toThrow(/Invalid pool/)

    await expect(api._get('/pools', 'foo')).rejects.toThrow(/plain object/)
    await expect(api._get('/pools', { limit: NaN })).rejects.toThrow(/finite number/)
    await expect(api._get('/pools', { nested: { a: 1 } })).rejects.toThrow(/objects/)

    // Valid empty-string fallback stays compatible while malformed non-empty URLs reject
    expect(new SynatraApiClient({ baseUrl: '' }).baseUrl).toBe(SYNATRA_API_URL)
    for (const badBase of [
      '   ',
      'ftp://api.synatra.xyz',
      'not-a-url',
      'https://api.synatra.xyz?foo=1',
      'https://api.synatra.xyz#hash',
      'https://user:pass@api.synatra.xyz',
      'https://api.synatra.xyz/v1',
    ]) {
      expect(() => new SynatraApiClient({ baseUrl: badBase })).toThrow()
    }

    // Subpath proxy baseUrl cannot be escaped via .. traversal
    const proxied = new SynatraApiClient({
      baseUrl: 'https://proxy.example/synatra/',
      fetch: async () => ({ ok: true, status: 200, json: async () => ({}) }),
    })
    await expect(proxied._get('/../escape')).rejects.toThrow(/escaping/)
    await expect(proxied._get('/pools/../unknown/item')).rejects.toThrow(/Unsupported API route path/)
    // Unsupported routes fail closed before issuing a request
    for (const unsupported of [
      '/unknown/route',
      '/other/data',
      '/pools/../other/data',
      '/%6fther/data',
    ]) {
      await expect(api._get(unsupported)).rejects.toThrow(/Unsupported API route path/)
    }
    await expect(proxied._get('/other/data')).rejects.toThrow(/Unsupported API route path/)
    // Literal % in segment encodes safely without tripping double-decode checks
    await expect(proxied.getPartner('100%')).resolves.toEqual({})
  })

  test('enforces default/per-call timeouts, case-insensitive header cloning, body draining, and invalid JSON context (#37)', async () => {
    const initialHeaders = { 'X-Client-Id': 'old', 'X-Trace': '1' }
    let capturedHeaders
    const api = new SynatraApiClient({
      headers: initialHeaders,
      timeoutMs: 25,
      fetch: async (_url, init) => {
        capturedHeaders = init.headers
        return new Promise((_, reject) => {
          init.signal.addEventListener('abort', () => reject(init.signal.reason || new Error('aborted')))
        })
      },
    })
    initialHeaders['X-Client-Id'] = 'mutated-externally'
    await expect(
      api.getPools({ headers: { 'x-client-id': 'fresh' } })
    ).rejects.toThrow()
    expect(capturedHeaders).toEqual({
      'X-Trace': '1',
      'x-client-id': 'fresh',
    })
    expect(api._headers['X-Client-Id']).toBe('old')

    expect(() => new SynatraApiClient({ timeoutMs: -1 })).toThrow(RangeError)
    expect(() => new SynatraApiClient({ timeoutMs: NaN })).toThrow(RangeError)

    // Drains response text and preserves status, retryAfter, body, and ErrorBody.error
    const errApi = new SynatraApiClient({
      fetch: async () => ({
        ok: false,
        status: 429,
        headers: new Headers({ 'retry-after': '12' }),
        text: async () => JSON.stringify({ error: 'rate limit exceeded' }),
      }),
    })
    let caught
    try {
      await errApi.getPools()
    } catch (e) {
      caught = e
    }
    expect(caught?.message).toBe('Synatra API GET /pools failed with status 429: rate limit exceeded')
    expect(caught?.status).toBe(429)
    expect(caught?.retryAfter).toBe('12')
    expect(caught?.body).toEqual({ error: 'rate limit exceeded' })

    // Cancels body if text() is missing
    let cancelled = false
    const cancelApi = new SynatraApiClient({
      fetch: async () => ({
        ok: false,
        status: 502,
        body: {
          cancel: async () => {
            cancelled = true
          },
        },
      }),
    })
    await expect(cancelApi.getPools()).rejects.toThrow('Synatra API GET /pools failed with status 502')
    expect(cancelled).toBe(true)

    // Wraps invalid 200 JSON with route context and cause
    const badJsonApi = new SynatraApiClient({
      fetch: async () => ({
        ok: true,
        status: 200,
        json: async () => {
          throw new SyntaxError('Unexpected token <')
        },
      }),
    })
    await expect(badJsonApi.getPools()).rejects.toThrow(
      /Synatra API GET \/pools returned invalid JSON/
    )
  })

  test('forwards query params across all OpenAPI public GET routes without breaking (options) calls (#45)', async () => {
    const captured = []
    const api = new SynatraApiClient({
      baseUrl: SYNATRA_API_URL,
      fetch: async (url, init) => {
        captured.push({ url, init })
        return { ok: true, status: 200, json: async () => ({}) }
      },
    })

    const table = [
      ['getPools', [], `${SYNATRA_API_URL}/pools`],
      ['getPool', [0], `${SYNATRA_API_URL}/pools/0`],
      ['getPoolApy', [0, { timeframes: '7d,30d' }], `${SYNATRA_API_URL}/pools/0/apy?timeframes=7d%2C30d`],
      ['getPoolHistory', [0, { apy: true, from: 1, to: 2 }], `${SYNATRA_API_URL}/pools/0/history?apy=true&from=1&to=2`],
      ['getPoolsHistory', [{ apy: false, from: 10, to: 20 }], `${SYNATRA_API_URL}/pools/history?apy=false&from=10&to=20`],
      ['getApys', [{ timeframes: '24h' }], `${SYNATRA_API_URL}/apys?timeframes=24h`],
      ['getStatsPools', [{ raw: 'true' }], `${SYNATRA_API_URL}/stats/pools?raw=true`],
      ['getPoolStats', [2, { raw: '1' }], `${SYNATRA_API_URL}/stats/pools/2?raw=1`],
      ['getPrices', [], `${SYNATRA_API_URL}/prices`],
      ['getPoolFloorHistory', [{ from: 100, to: 200 }], `${SYNATRA_API_URL}/history/floors/pools?from=100&to=200`],
      ['getClaim', ['ClaimAddr1'], `${SYNATRA_API_URL}/claims/ClaimAddr1`],
      ['getClaims', [{ fulfilled: true, from: 1, to: 9 }], `${SYNATRA_API_URL}/claims?fulfilled=true&from=1&to=9`],
      ['getClaimsLatency', [], `${SYNATRA_API_URL}/claims/latency`],
      ['getPoolClaims', [0, { fulfilled: true, limit: 20 }], `${SYNATRA_API_URL}/claims/pools/0?fulfilled=true&limit=20`],
      ['getUserClaims', ['UserAddr1', { from: 5 }], `${SYNATRA_API_URL}/claims/users/UserAddr1?from=5`],
      ['getPoolUserClaims', [1, 'UserAddr1', { to: 99 }], `${SYNATRA_API_URL}/claims/pools/1/users/UserAddr1?to=99`],
      ['getRecentClaims', [], `${SYNATRA_API_URL}/claims/recent`],
      ['getHolders', [{ users: 'u1,u2' }], `${SYNATRA_API_URL}/holders?users=u1%2Cu2`],
      ['getHoldersSummary', [], `${SYNATRA_API_URL}/holders/summary`],
      ['getPortfolio', ['UserAddr1', { poolId: 0, from: 1, to: 2 }], `${SYNATRA_API_URL}/portfolio/UserAddr1?poolId=0&from=1&to=2`],
      ['getUser', ['UserAddr1', { from: 10, to: 20 }], `${SYNATRA_API_URL}/users/UserAddr1?from=10&to=20`],
      ['getTransactions', [{ method: 'stakeSol', poolId: 0, limit: 5 }], `${SYNATRA_API_URL}/transactions?method=stakeSol&poolId=0&limit=5`],
      ['getUserTransactions', ['UserAddr1', { limit: 10, offset: 2 }], `${SYNATRA_API_URL}/transactions/users/UserAddr1?limit=10&offset=2`],
      ['getPoolTransactions', [0, { method: 'unstake', from: 1 }], `${SYNATRA_API_URL}/transactions/pools/0?method=unstake&from=1`],
      ['getClaimTransactions', ['ClaimAddr1', { limit: 5, to: 8 }], `${SYNATRA_API_URL}/transactions/claims/ClaimAddr1?limit=5&to=8`],
      ['getSignerTransactions', ['SignerAddr1', { offset: 3, from: 7 }], `${SYNATRA_API_URL}/transactions/signers/SignerAddr1?offset=3&from=7`],
      ['getTransaction', ['Sig111'], `${SYNATRA_API_URL}/transactions/Sig111`],
      ['getStakingTransactions', [], `${SYNATRA_API_URL}/staking/transactions`],
      ['getStakingTransactionsByMethod', ['stakeSol', { limit: 2, offset: 4 }], `${SYNATRA_API_URL}/staking/transactions/stakeSol?limit=2&offset=4`],
      ['getTokenTransfers', ['Mint111', { from: 11, to: 22 }], `${SYNATRA_API_URL}/transfers/tokens/Mint111?from=11&to=22`],
      ['getUserTransfers', ['UserAddr1', { poolId: 1, from: 3, to: 4 }], `${SYNATRA_API_URL}/transfers/users/UserAddr1?poolId=1&from=3&to=4`],
      ['getReportPeriods', [], `${SYNATRA_API_URL}/reports/periods`],
      ['getPoolReports', [{ p: '2026-01', y: 2026 }], `${SYNATRA_API_URL}/reports/pools?p=2026-01&y=2026`],
      ['getPoolReport', [0, { p: '2026-01' }], `${SYNATRA_API_URL}/reports/pools/0?p=2026-01`],
      ['getPartners', [], `${SYNATRA_API_URL}/partners`],
      ['getPartner', ['acme'], `${SYNATRA_API_URL}/partners/acme`],
    ]

    expect(table.map(([method]) => method)).toEqual(API_ENDPOINTS.map((e) => e.method))
    for (const [method, args, expectedUrl] of table) {
      captured.length = 0
      await api[method](...args)
      expect(captured.map((c) => c.url)).toEqual([expectedUrl])
    }

    // Legacy (options) positional calls, options.query, and (query, options) on newly query-enabled methods
    const optionCases = [
      ['getPoolApy', [0], `${SYNATRA_API_URL}/pools/0/apy`, { timeframes: '7d' }, 'timeframes=7d'],
      ['getApys', [], `${SYNATRA_API_URL}/apys`, { timeframes: '30d' }, 'timeframes=30d'],
      ['getStatsPools', [], `${SYNATRA_API_URL}/stats/pools`, { raw: 'true' }, 'raw=true'],
      ['getPoolStats', [1], `${SYNATRA_API_URL}/stats/pools/1`, { raw: 'true' }, 'raw=true'],
      ['getPoolFloorHistory', [], `${SYNATRA_API_URL}/history/floors/pools`, { from: 1, to: 2 }, 'from=1&to=2'],
      ['getPortfolio', ['User1'], `${SYNATRA_API_URL}/portfolio/User1`, { poolId: 0, from: 1 }, 'poolId=0&from=1'],
      ['getUser', ['User1'], `${SYNATRA_API_URL}/users/User1`, { from: 5, to: 6 }, 'from=5&to=6'],
      ['getPoolReports', [], `${SYNATRA_API_URL}/reports/pools`, { p: '2026-01', y: 2026 }, 'p=2026-01&y=2026'],
      ['getPoolReport', [0], `${SYNATRA_API_URL}/reports/pools/0`, { p: '2026-01' }, 'p=2026-01'],
    ]

    for (const [method, prefixArgs, baseEndpointUrl, queryObj, expectedQs] of optionCases) {
      const controller = new AbortController()
      captured.length = 0

      // 1. Legacy single options object: ({ signal, headers })
      await api[method](...prefixArgs, { signal: controller.signal, headers: { 'x-mode': 'legacy' } })
      // 2. Options with explicit query: ({ query, headers, timeoutMs })
      await api[method](...prefixArgs, { query: queryObj, headers: { 'x-mode': 'opt-query' }, timeoutMs: 2500 })
      // 3. New (query, options) signature
      await api[method](...prefixArgs, queryObj, { headers: { 'x-mode': 'two-arg' } })

      expect(captured.map((c) => [c.url, c.init.headers['x-mode']])).toEqual([
        [baseEndpointUrl, 'legacy'],
        [`${baseEndpointUrl}?${expectedQs}`, 'opt-query'],
        [`${baseEndpointUrl}?${expectedQs}`, 'two-arg'],
      ])
    }
  })

  test('types/api.d.ts achieves 100% OpenAPI route, return-type, and query parity (#45)', () => {
    const spec = JSON.parse(
      fs.readFileSync(path.join(ROOT, 'openapi', 'synatra-api.json'), 'utf8')
    )
    const dts = fs.readFileSync(path.join(ROOT, 'types', 'api.d.ts'), 'utf8')

    // Every route in openapi/synatra-api.json is explicitly allowlisted, read-only GET, and security-free
    expect(spec.components?.securitySchemes).toBeUndefined()
    for (const [route, ops] of Object.entries(spec.paths)) {
      expect(Object.keys(ops)).toEqual(['get'])
      expect(ops.get.security).toBeUndefined()
      expect(API_ENDPOINTS.some((e) => e.route === route) || EXCLUDED_GET_ROUTES.has(route)).toBe(true)
    }
    const protoMethods = Object.getOwnPropertyNames(SynatraApiClient.prototype)
      .filter((m) => m !== 'constructor' && !m.startsWith('_'))
      .sort()
    expect(protoMethods).toEqual(API_ENDPOINTS.map((e) => e.method).sort())

    // Every public application/json GET route in openapi/synatra-api.json is covered
    const uncovered = []
    for (const [route, ops] of Object.entries(spec.paths)) {
      if (!ops?.get || EXCLUDED_GET_ROUTES.has(route)) continue
      if (!ops.get.responses?.['200']?.content?.['application/json']?.schema) continue
      if (!API_ENDPOINTS.some((e) => e.route === route)) {
        uncovered.push(route)
      }
    }
    expect(uncovered).toEqual([])

    // Every endpoint exists on SynatraApiClient.prototype and declares its exact OpenAPI return type & query fields
    for (const endpoint of API_ENDPOINTS) {
      expect(typeof SynatraApiClient.prototype[endpoint.method]).toBe('function')
      const expectedReturn = resolveRouteResponseTs(spec, endpoint.route)
      const methodSigRegex = new RegExp(
        `^  ${endpoint.method}\\([^\\n]*\\): Promise<${expectedReturn.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}>;$`,
        'm'
      )
      expect(dts).toMatch(methodSigRegex)

      if (endpoint.queryType) {
        const ifaceMatch = dts.match(
          new RegExp(`export interface ${endpoint.queryType} \\{([\\s\\S]*?)\\n\\}`)
        )
        expect(ifaceMatch).not.toBeNull()
        const body = ifaceMatch[1]
        for (const param of resolveRouteQueryParams(spec, endpoint.route)) {
          expect(body).toMatch(new RegExp(`^\\s*${param.name}\\??:`, 'm'))
        }
      }
    }
  })

  test('validates encodeSegment, merges options.signal/headers, and cleans up SynatraCore._fetchJson errors (#44)', async () => {
    const captured = []
    const api = new SynatraApiClient({
      baseUrl: SYNATRA_API_URL,
      headers: { 'X-Base': 'base-val', 'X-Override': 'from-base' },
      fetch: async (url, init) => {
        captured.push({ url, init })
        return { ok: true, status: 200, json: async () => ({ ok: true }) }
      },
    })

    // encodeSegment encoding & bigint support + error cases
    await api.getPool(2n)
    await api.getTransaction('a/b c?d=1#e')
    expect(captured.map((c) => c.url)).toEqual([
      `${SYNATRA_API_URL}/pools/2`,
      `${SYNATRA_API_URL}/transactions/a%2Fb%20c%3Fd%3D1%23e`,
    ])
    expect(() => api.getPool(undefined)).toThrow(/Missing pool/)
    expect(() => api.getPool('   ')).toThrow(/Missing pool/)
    expect(() => api.getPool(NaN)).toThrow(/Invalid pool/)
    expect(() => api.getPool({})).toThrow(/Invalid pool/)
    expect(() => api.getPartner('..')).toThrow(/dot-segment/)

    // options.signal with timeoutMs: 0 and case-insensitive options.headers merge without mutating base headers
    const controller = new AbortController()
    captured.length = 0
    await api.getPrices({ timeoutMs: 0, signal: controller.signal, headers: { 'x-override': 'per-call', 'X-Extra': 'extra-val' } })
    expect(captured[0].init.signal).toBe(controller.signal)
    expect(captured[0].init.headers).toEqual({
      'X-Base': 'base-val',
      'x-override': 'per-call',
      'X-Extra': 'extra-val',
    })
    await api.getPrices()
    expect(captured[1].init.headers).toEqual({
      'X-Base': 'base-val',
      'X-Override': 'from-base',
    })

    const preAborted = new AbortController()
    preAborted.abort(new Error('cancelled early'))
    const abortCheckApi = new SynatraApiClient({
      baseUrl: SYNATRA_API_URL,
      fetch: async (_url, init) => {
        if (init.signal?.aborted) throw init.signal.reason || new Error('aborted')
        return { ok: true, status: 200, json: async () => ({}) }
      },
    })
    await expect(abortCheckApi.getPrices({ signal: preAborted.signal })).rejects.toThrow(/cancelled early/)

    // SynatraCore._fetchJson cleans up _inflight on network rejection, non-OK HTTP, body.cancel failure, and AbortController timer fallback
    const core = new SynatraClient('http://127.0.0.1:8899', null, 'https://api.example.test', 0, false, {
      apiTimeoutMs: 5000,
    })
    const origFetch = globalThis.fetch
    const origTimeoutFn = AbortSignal.timeout
    let mode = 'reject'
    globalThis.fetch = async () => {
      if (mode === 'reject') throw new TypeError('network down')
      if (mode === 'cancel-throws') {
        return {
          ok: false,
          status: 503,
          body: {
            cancel: async () => {
              throw new Error('stream locked')
            },
          },
        }
      }
      return { ok: true, status: 200, json: async () => [{ id: 0 }] }
    }
    try {
      await expect(core.getApys()).rejects.toThrow('network down')
      expect(core._inflight.size).toBe(0)

      mode = 'cancel-throws'
      await expect(core.getApys()).rejects.toThrow('HTTP error! status: 503')
      expect(core._inflight.size).toBe(0)

      // Exercise AbortController timer fallback path when AbortSignal.timeout is absent
      AbortSignal.timeout = undefined
      mode = 'ok'
      await expect(core.getApys()).resolves.toEqual([{ id: 0 }])
      expect(core._inflight.size).toBe(0)
    } finally {
      globalThis.fetch = origFetch
      AbortSignal.timeout = origTimeoutFn
    }
  })
})
