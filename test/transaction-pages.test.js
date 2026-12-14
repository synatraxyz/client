import { jest } from '@jest/globals'
import { SynatraApiClient, transactionPages } from '../api.js'

const request = { limit: 2, maxPages: 3 }
const row = index => ({ signature: 'sig', index, amount: '18446744073709551615' })
const page = (...indices) => indices.map(row)

function source(...responses) {
  return jest.fn(async (_query, { onResponse }) => {
    const [rows, count] = responses.shift()
    const headers = new Headers()
    if (count !== undefined) headers.set('X-Total-Count', count)
    onResponse({ headers, status: 200 })
    return rows
  })
}

async function collect(fetchPage, options = request) {
  const pages = []
  for await (const result of transactionPages(fetchPage, options)) pages.push(result)
  return pages
}

test.each([
  ['getTransactions', [], '/transactions'],
  ['getPoolTransactions', [0], '/transactions/pools/0'],
  ['getUserTransactions', ['user'], '/transactions/users/user'],
  ['getClaimTransactions', ['claim'], '/transactions/claims/claim'],
  ['getSignerTransactions', ['signer'], '/transactions/signers/signer'],
])('%s carries filters and uses the response count to avoid a terminal probe', async (method, args, path) => {
  const fetch = jest.fn(async url => {
    const { pathname, searchParams } = new URL(url)
    expect(pathname).toBe(path)
    expect(Object.fromEntries(searchParams)).toEqual({ from: '0', limit: '2', offset: '0' })
    return Response.json(page(0, 1), { headers: { 'X-Total-Count': '2' } })
  })
  const api = new SynatraApiClient({ fetch })
  const result = await collect((query, options) => api[method](...args, { from: 0, ...query }, options))
  expect(result).toEqual([{ rows: page(0, 1), offset: 0, totalCount: 2 }])
  expect(fetch).toHaveBeenCalledTimes(1)
})

test('preserves exact rows, resumes at the requested offset and stops at the known total', async () => {
  const fetchPage = source([page(2, '3'), 6], [page(4, 5)])
  await expect(collect(fetchPage, { ...request, offset: 2 })).resolves.toEqual([
    { rows: page(2, '3'), offset: 2, totalCount: 6 },
    { rows: page(4, 5), offset: 4, totalCount: 6 },
  ])
  expect(fetchPage.mock.calls.map(([q]) => q)).toEqual([{ limit: 2, offset: 2 }, { limit: 2, offset: 4 }])
})

test('an absent count needs a short or empty page but never yields empty pages', async () => {
  await expect(collect(source([page(0, 1)], [page(2)]))).resolves.toEqual([
    { rows: page(0, 1), offset: 0 }, { rows: page(2), offset: 2 },
  ])
  await expect(collect(source([page(0, 1)], [[]]))).resolves.toHaveLength(1)
  await expect(collect(source([[], 0]))).resolves.toEqual([])
  await expect(collect(source([[], 1]), { ...request, offset: 2 })).resolves.toEqual([])
})

test('early return or an exhausted page budget never sends another request', async () => {
  const fetchPage = source([page(0, 1), 7])
  const iterator = transactionPages(fetchPage, request)
  expect(fetchPage).not.toHaveBeenCalled()
  await iterator.next()
  await iterator.return()
  expect(fetchPage).toHaveBeenCalledTimes(1)
  const unknown = source([page(0, 1)])
  await expect(collect(unknown, { ...request, maxPages: 1 })).rejects.toThrow(/maxPages/)
  expect(unknown).toHaveBeenCalledTimes(1)
})

test('checks cancellation before and after the request and forwards the same signal', async () => {
  const controller = new AbortController()
  const options = { ...request, signal: controller.signal }
  const fetchPage = jest.fn(async (_query, { signal }) => {
    expect(signal).toBe(options.signal)
    controller.abort(new Error('cancelled'))
    return page(1)
  })
  await expect(transactionPages(fetchPage, options).next()).rejects.toThrow('cancelled')
  await expect(collect(fetchPage, options)).rejects.toThrow('cancelled')
  expect(fetchPage).toHaveBeenCalledTimes(1)
})

test('cancellation between pages and offset overflow cannot send another request', async () => {
  const controller = new AbortController()
  const fetchPage = source([page(0, 1)], [page(2)])
  const iterator = transactionPages(fetchPage, { ...request, signal: controller.signal })
  await iterator.next()
  controller.abort()
  await expect(iterator.next()).rejects.toMatchObject({ name: 'AbortError' })
  expect(fetchPage).toHaveBeenCalledTimes(1)
  await expect(collect(fetchPage, { ...request, offset: Number.MAX_SAFE_INTEGER })).rejects.toThrow(/offset/)
})

test.each([
  [{ limit: 1 }], [{ maxPages: 1 }], [{ ...request, limit: 0 }], [{ ...request, limit: 1_000_001 }],
  [{ ...request, offset: -1 }], [{ ...request, maxPages: 1.5 }], [{ ...request, maxPages: 0 }],
])('rejects invalid bounds %j before fetching', async options => {
  const fetchPage = jest.fn()
  await expect(collect(fetchPage, options)).rejects.toThrow(RangeError)
  expect(fetchPage).not.toHaveBeenCalled()
})

test.each([
  ['changed count', [[page(0, 1), 3], [page(2), 4]], /count changed/],
  ['invalid count', [[page(0), '1e0']], /X-Total-Count/],
  ['unsafe count', [[[], '9007199254740992']], /X-Total-Count/],
  ['short read', [[page(0), 2]], /Incomplete/],
  ['late conflicting count', [[page(0, 1)], [[], 1]], /Incomplete/],
  ['wrong shape', [[{}]], /Invalid transaction page/],
  ['oversized page', [[page(0, 1, 2)]], /Invalid transaction page/],
  ['missing signature', [[[{ index: 0 }]]], /signature/],
  ['noncanonical index', [[page('01')]], /index/],
  ['negative index', [[page(-1)]], /index/],
  ['unsafe decimal index', [[page('9007199254740992')]], /index/],
  ['unsafe index', [[page(2 ** 53)]], /index/],
  ['repeated page', [[page(0, 1)], [page('0', 1)]], /Repeated/],
  ['overlapping results', [[page(0, 1)], [page(1, 2)]], /Repeated/],
  ['repeated row', [[page(1, '1')]], /Repeated/],
])('rejects %s', async (_label, responses, reason) => {
  await expect(collect(source(...responses))).rejects.toThrow(reason)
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
  await expect(api.getPools({ onResponse })).rejects.toMatchObject({ status: 503 })
  expect(onResponse).toHaveBeenCalledTimes(1)
  await expect(api.getPrices({ onResponse() { throw new Error('consumer') } })).rejects.toThrow(/^consumer$/)
})
