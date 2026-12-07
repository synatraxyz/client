import { jest } from '@jest/globals'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { SYNATRA_API_URL, SynatraApiClient } from '../api.js'
import { generateApiDts, runCheck } from '../scripts/generate-api-types.mjs'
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
    await api.getStrategyHealth('ysol')

    expect(calls.map((c) => c.url)).toEqual([
      'https://api.synatra.xyz/pools',
      'https://api.synatra.xyz/pools/4',
      'https://api.synatra.xyz/pools/0/history?window=30d',
      'https://api.synatra.xyz/claims/pools/1?fulfilled=false&limit=25',
      'https://api.synatra.xyz/transactions/users/Wallet111?limit=10&offset=5',
      'https://api.synatra.xyz/strategies/ysol/health',
    ])
    for (const call of calls) {
      expect(call.init.method).toBe('GET')
      expect(call.init.headers['x-client']).toBe('synatra-test')
    }
  })

  test('fails closed on non-OK HTTP responses and blocks /admin routes', async () => {
    const api = new SynatraApiClient({
      fetch: async () => ({ ok: false, status: 503, json: async () => ({}) }),
    })
    await expect(api.getPools()).rejects.toThrow('status 503')
    await expect(api._get('/admin/secret')).rejects.toThrow('Refusing to call restricted admin path')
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
  })

  test('latest-public IDL includes public main errors 6015, 6016, and 6018', () => {
    const latestPub = resolveIdl({ target: 'latest', surface: 'public' })
    const codes = new Map(latestPub.errors.map((e) => [e.name, e.code]))
    expect(codes.get('ZeroReceiptAmount')).toBe(6015)
    expect(codes.get('ZeroPayoutAmount')).toBe(6016)
    expect(codes.get('PoolTypeMismatch')).toBe(6018)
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

  test('blocks /admin guard bypasses, origin-escape SSRF, dot-segment traversal, and bad baseUrl/query (#37)', async () => {
    const api = new SynatraApiClient({
      fetch: async () => ({ ok: true, status: 200, json: async () => ({}) }),
    })

    for (const bypass of [
      '/admin/secret',
      '//admin/secret',
      '/ADMIN/secret',
      '/%61dmin/secret',
      '/%2561dmin/secret',
      '/pools/../admin/secret',
      '/pools/%2e%2e/admin/secret',
      '/./admin/secret',
      '/admin\\secret',
    ]) {
      await expect(api._get(bypass)).rejects.toThrow()
    }

    for (const badRoute of [
      '@evil.example/steal',
      '//evil.example/steal',
      'https://evil.example/steal',
      'pools',
      '/pools?admin=1',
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
      'https://api.synatra.xyz/admin',
    ]) {
      expect(() => new SynatraApiClient({ baseUrl: badBase })).toThrow()
    }

    // Subpath proxy baseUrl cannot be escaped via .. traversal
    const proxied = new SynatraApiClient({
      baseUrl: 'https://proxy.example/synatra/',
      fetch: async () => ({ ok: true, status: 200, json: async () => ({}) }),
    })
    await expect(proxied._get('/../escape')).rejects.toThrow(/escaping/)
    await expect(proxied._get('/pools/../admin/secret')).rejects.toThrow(/restricted admin/)
    // Literal % in segment encodes safely without tripping double-decode checks
    await expect(proxied.getStrategyConfig('100%')).resolves.toEqual({})
  })

  test('enforces default/per-call timeouts, case-insensitive header cloning, body draining, and invalid JSON context (#37)', async () => {
    const initialHeaders = { Authorization: 'Bearer old', 'X-Trace': '1' }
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
    initialHeaders.Authorization = 'Bearer mutated-externally'
    await expect(
      api.getPools({ headers: { authorization: 'Bearer fresh' } })
    ).rejects.toThrow()
    expect(capturedHeaders).toEqual({
      'X-Trace': '1',
      authorization: 'Bearer fresh',
    })
    expect(api._headers.Authorization).toBe('Bearer old')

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
})
