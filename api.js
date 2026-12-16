import { parseExactJson } from './src/parse-json.js'

export const SYNATRA_API_URL = 'https://api.synatra.xyz'

const DEFAULT_API_TIMEOUT_MS = 10_000
const MAX_ERROR_BODY_CHARS = 4096

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

const REQUEST_OPTION_KEYS = new Set(['signal', 'headers', 'timeoutMs', 'query', 'onResponse'])

function splitQueryAndOptions(queryOrOptions, options) {
  if (options !== undefined) {
    return { query: queryOrOptions, options }
  }
  if (queryOrOptions !== undefined && queryOrOptions !== null && isPlainObject(queryOrOptions)) {
    const keys = Object.keys(queryOrOptions)
    if (keys.length > 0 && keys.every((k) => REQUEST_OPTION_KEYS.has(k))) {
      const { query = null, ...rest } = queryOrOptions
      return { query, options: rest }
    }
  }
  return { query: queryOrOptions, options: undefined }
}

function validateTimeoutMs(value, label = 'timeoutMs') {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new RangeError(`${label} must be a non-negative finite integer`)
  }
  return value
}

const ALLOWED_PUBLIC_ROUTE_PREFIXES = Object.freeze([
  '/pools',
  '/apys',
  '/stats',
  '/prices',
  '/history',
  '/claims',
  '/holders',
  '/portfolio',
  '/users',
  '/transactions',
  '/staking',
  '/transfers',
  '/reports',
  '/partners',
])

function hasRestrictedAdminSegment(pathname, basePath = '') {
  const check = (candidate) => {
    const normalized = candidate.replace(/\\/g, '/').replace(/\/+/g, '/').toLowerCase()
    return normalized === '/admin' || normalized.startsWith('/admin/')
  }
  if (check(pathname)) return true
  if (basePath) {
    const lowerBase = basePath.toLowerCase()
    const lowerPath = pathname.toLowerCase()
    if (lowerPath === lowerBase || lowerPath.startsWith(`${lowerBase}/`)) {
      const relative = pathname.slice(basePath.length) || '/'
      if (check(relative)) return true
    }
  }
  return false
}

function matchesAllowedPublicPrefix(candidate, basePath = '') {
  const normalized = candidate.replace(/\\/g, '/').replace(/\/+/g, '/').toLowerCase()
  let rel = normalized
  if (basePath) {
    const normBase = basePath.replace(/\\/g, '/').replace(/\/+/g, '/').toLowerCase()
    if (normalized === normBase) {
      rel = '/'
    } else if (normalized.startsWith(`${normBase}/`)) {
      rel = normalized.slice(normBase.length) || '/'
    } else {
      return false
    }
  }
  return ALLOWED_PUBLIC_ROUTE_PREFIXES.some(
    (prefix) => rel === prefix || rel.startsWith(`${prefix}/`)
  )
}

function walkDecodedPaths(pathname, visitor) {
  if (visitor(pathname)) return true
  let current = pathname
  for (let i = 0; i < 3; i++) {
    let decoded
    try {
      decoded = decodeURIComponent(current)
    } catch {
      if (i === 0) {
        throw new Error('Invalid percent-encoding in route path')
      }
      break
    }
    const slashed = decoded.replace(/\\/g, '/')
    const resolved = new URL(
      slashed.startsWith('/') ? slashed : `/${slashed}`,
      'https://placeholder.invalid'
    ).pathname
    if (visitor(resolved)) return true
    if (decoded === current || !/%[0-9a-fA-F]{2}/.test(decoded)) break
    current = decoded
  }
  return false
}

function isRestrictedAdminPath(pathname, basePath = '') {
  return walkDecodedPaths(pathname, (candidate) => hasRestrictedAdminSegment(candidate, basePath))
}

function isAllowedPublicApiPath(pathname, basePath = '') {
  return !walkDecodedPaths(
    pathname,
    (candidate) => !matchesAllowedPublicPrefix(candidate, basePath)
  )
}

function normalizeBaseUrl(raw) {
  const candidate = raw === undefined || raw === null || raw === '' ? SYNATRA_API_URL : raw
  if (typeof candidate !== 'string' || candidate.trim().length === 0) {
    throw new Error('Invalid baseUrl: expected a non-empty http(s) URL')
  }
  let parsed
  try {
    parsed = new URL(candidate)
  } catch {
    throw new Error(`Invalid baseUrl: ${candidate}`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Invalid baseUrl protocol: ${parsed.protocol}`)
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new Error('Invalid baseUrl: embedded credentials are not allowed')
  }
  if (parsed.search !== '' || parsed.hash !== '') {
    throw new Error('Invalid baseUrl: query strings and hashes are not allowed')
  }
  if (isRestrictedAdminPath(parsed.pathname)) {
    throw new Error(`Refusing to configure restricted admin baseUrl: ${candidate}`)
  }
  const basePath = parsed.pathname.replace(/\/+$/, '')
  return {
    baseUrl: `${parsed.origin}${basePath}`,
    origin: parsed.origin,
    basePath,
  }
}

function mergeHeaders(base = {}, override = {}) {
  if (base !== undefined && base !== null && !isPlainObject(base)) {
    throw new TypeError('headers must be a plain object')
  }
  if (override !== undefined && override !== null && !isPlainObject(override)) {
    throw new TypeError('headers must be a plain object')
  }
  const merged = {}
  const keyMap = new Map()
  for (const source of [base, override]) {
    if (!source) continue
    for (const [key, value] of Object.entries(source)) {
      if (value === undefined) continue
      const lower = key.toLowerCase()
      const existing = keyMap.get(lower)
      if (existing && existing !== key) {
        delete merged[existing]
      }
      keyMap.set(lower, key)
      merged[key] = value
    }
  }
  return merged
}

function createRequestSignal(timeoutMs, externalSignal) {
  if (timeoutMs === 0) {
    return { signal: externalSignal, cleanup: () => {} }
  }
  if (typeof AbortSignal?.timeout === 'function') {
    const timeoutSignal = AbortSignal.timeout(timeoutMs)
    if (!externalSignal) {
      return { signal: timeoutSignal, cleanup: () => {} }
    }
    if (typeof AbortSignal.any === 'function') {
      return { signal: AbortSignal.any([externalSignal, timeoutSignal]), cleanup: () => {} }
    }
  }
  const controller = new AbortController()
  let timer = null
  const onExternalAbort = () => {
    controller.abort(externalSignal?.reason)
  }
  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort(externalSignal.reason)
      return { signal: controller.signal, cleanup: () => {} }
    }
    externalSignal.addEventListener('abort', onExternalAbort, { once: true })
  }
  timer = setTimeout(() => {
    const err = new Error(`Synatra API request timed out after ${timeoutMs}ms`)
    err.name = 'TimeoutError'
    controller.abort(err)
  }, timeoutMs)
  if (typeof timer.unref === 'function') timer.unref()
  return {
    signal: controller.signal,
    cleanup: () => {
      if (timer !== null) clearTimeout(timer)
      if (externalSignal) externalSignal.removeEventListener('abort', onExternalAbort)
    },
  }
}

function buildQuery(params = {}) {
  if (params === undefined || params === null) return ''
  if (!isPlainObject(params)) {
    throw new TypeError('Query parameters must be a plain object')
  }
  const search = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null) continue
    if (typeof value === 'object') {
      throw new TypeError(`Invalid query parameter "${key}": objects are not supported`)
    }
    if (typeof value === 'number' && !Number.isFinite(value)) {
      throw new RangeError(`Invalid query parameter "${key}": expected finite number`)
    }
    search.set(key, String(value))
  }
  const qs = search.toString()
  return qs ? `?${qs}` : ''
}

function encodeSegment(value, label) {
  if (value === undefined || value === null) {
    throw new Error(`Missing ${label}`)
  }
  if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'bigint') {
    throw new Error(`Invalid ${label}`)
  }
  if (typeof value === 'number' && !Number.isFinite(value)) {
    throw new Error(`Invalid ${label}`)
  }
  const str = String(value)
  if (str.length === 0 || str.trim().length === 0) {
    throw new Error(`Missing ${label}`)
  }
  if (str === '.' || str === '..') {
    throw new Error(`Invalid ${label}: dot-segment traversal is not allowed`)
  }
  return encodeURIComponent(str)
}

/**
 * Lightweight, zero-dependency read-only REST client for the Synatra protocol API (api.synatra.xyz).
 * Types are generated deterministically from synatraxyz/api openapi.json (`types/api.d.ts`).
 */
export class SynatraApiClient {
  /** Opt into decimal strings for integer literals outside the safe number range. */
  static exact(options) {
    const client = new SynatraApiClient(options)
    client._exactIntegers = true
    return client
  }

  /**
   * @param {string | { baseUrl?: string, fetch?: typeof globalThis.fetch, headers?: Record<string, string>, timeoutMs?: number }} [options]
   */
  constructor(options = {}) {
    const normalized = typeof options === 'string' ? { baseUrl: options } : options || {}
    const { baseUrl, origin, basePath } = normalizeBaseUrl(normalized.baseUrl)
    this.baseUrl = baseUrl
    this._baseOrigin = origin
    this._basePath = basePath
    if (normalized.fetch !== undefined) {
      this._fetch = normalized.fetch
    } else {
      this._fetch =
        typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : undefined
    }
    this._headers = mergeHeaders({}, normalized.headers || {})
    this.timeoutMs = validateTimeoutMs(normalized.timeoutMs ?? DEFAULT_API_TIMEOUT_MS, 'timeoutMs')
  }

  async _get(routePath, query, options = {}) {
    if (
      typeof routePath !== 'string' ||
      !routePath.startsWith('/') ||
      routePath.startsWith('//') ||
      routePath.includes('\\')
    ) {
      throw new Error(`Invalid route path: ${String(routePath)}`)
    }
    const target = new URL(`${this.baseUrl}${routePath}`)
    if (target.origin !== this._baseOrigin || target.username !== '' || target.password !== '') {
      throw new Error(`Refusing cross-origin or credentialed request path: ${routePath}`)
    }
    if (
      this._basePath &&
      target.pathname !== this._basePath &&
      !target.pathname.startsWith(`${this._basePath}/`)
    ) {
      throw new Error(`Refusing path escaping baseUrl path: ${routePath}`)
    }
    if (target.search !== '' || target.hash !== '') {
      throw new Error(`Invalid route path (embedded query or hash not allowed): ${routePath}`)
    }
    if (isRestrictedAdminPath(target.pathname, this._basePath)) {
      throw new Error(`Refusing to call restricted admin path: ${routePath}`)
    }
    if (!isAllowedPublicApiPath(target.pathname, this._basePath)) {
      throw new Error(`Refusing to call non-public route path: ${routePath}`)
    }
    const fetchFn = this._fetch
    if (typeof fetchFn !== 'function') {
      throw new Error('No fetch implementation available')
    }
    const timeoutMs =
      options?.timeoutMs !== undefined
        ? validateTimeoutMs(options.timeoutMs, 'timeoutMs')
        : this.timeoutMs
    const url = `${target.origin}${target.pathname}${buildQuery(query)}`
    const headers = mergeHeaders(this._headers, options?.headers || {})
    const init = { method: 'GET', headers }
    const { signal, cleanup } = createRequestSignal(timeoutMs, options?.signal)
    if (signal) init.signal = signal
    let response
    try {
      response = await fetchFn(url, init)
    } finally {
      cleanup()
    }
    if (!response.ok) {
      let errorText = ''
      let parsedBody = null
      if (typeof response.text === 'function') {
        try {
          const rawText = await response.text()
          if (typeof rawText === 'string' && rawText.length > 0) {
            errorText =
              rawText.length > MAX_ERROR_BODY_CHARS
                ? rawText.slice(0, MAX_ERROR_BODY_CHARS)
                : rawText
            try {
              parsedBody = JSON.parse(rawText)
            } catch {
              // Non-JSON error body
            }
          }
        } catch {
          // Ignore error body read failure
        }
      } else if (typeof response.body?.cancel === 'function') {
        try {
          await response.body.cancel()
        } catch {
          // Ignore body cancel failure
        }
      }
      const detail =
        parsedBody && typeof parsedBody.error === 'string' && parsedBody.error
          ? `: ${parsedBody.error}`
          : ''
      const err = new Error(
        `Synatra API GET ${routePath} failed with status ${response.status}${detail}`
      )
      err.status = response.status
      err.retryAfter =
        typeof response.headers?.get === 'function'
          ? (response.headers.get('retry-after') ?? null)
          : null
      err.body = parsedBody ?? (errorText || null)
      throw err
    }
    let data
    try {
      data = this._exactIntegers === true ? parseExactJson(await response.text()) : await response.json()
    } catch (cause) {
      throw new Error(
        `Synatra API GET ${routePath} returned invalid JSON: ${cause?.message ?? cause}`,
        { cause }
      )
    }
    options?.onResponse?.({ status: response.status, headers: response.headers })
    return data
  }

  getPools(options) {
    return this._get('/pools', null, options)
  }

  getPool(pool, options) {
    return this._get(`/pools/${encodeSegment(pool, 'pool')}`, null, options)
  }

  getPoolApy(pool, queryOrOptions, options) {
    const { query, options: reqOpts } = splitQueryAndOptions(queryOrOptions, options)
    return this._get(`/pools/${encodeSegment(pool, 'pool')}/apy`, query, reqOpts)
  }

  getPoolHistory(pool, query, options) {
    return this._get(`/pools/${encodeSegment(pool, 'pool')}/history`, query, options)
  }

  getPoolsHistory(query, options) {
    return this._get('/pools/history', query, options)
  }

  getApys(queryOrOptions, options) {
    const { query, options: reqOpts } = splitQueryAndOptions(queryOrOptions, options)
    return this._get('/apys', query, reqOpts)
  }

  getStatsPools(queryOrOptions, options) {
    const { query, options: reqOpts } = splitQueryAndOptions(queryOrOptions, options)
    return this._get('/stats/pools', query, reqOpts)
  }

  getPoolStats(pool, queryOrOptions, options) {
    const { query, options: reqOpts } = splitQueryAndOptions(queryOrOptions, options)
    return this._get(`/stats/pools/${encodeSegment(pool, 'pool')}`, query, reqOpts)
  }

  getPrices(options) {
    return this._get('/prices', null, options)
  }

  getPoolFloorHistory(queryOrOptions, options) {
    const { query, options: reqOpts } = splitQueryAndOptions(queryOrOptions, options)
    return this._get('/history/floors/pools', query, reqOpts)
  }

  getClaim(address, options) {
    return this._get(`/claims/${encodeSegment(address, 'address')}`, null, options)
  }

  getClaims(query, options) {
    return this._get('/claims', query, options)
  }

  getClaimsLatency(options) {
    return this._get('/claims/latency', null, options)
  }

  getPoolClaims(pool, query, options) {
    return this._get(`/claims/pools/${encodeSegment(pool, 'pool')}`, query, options)
  }

  getUserClaims(address, query, options) {
    return this._get(`/claims/users/${encodeSegment(address, 'address')}`, query, options)
  }

  getPoolUserClaims(pool, address, query, options) {
    return this._get(
      `/claims/pools/${encodeSegment(pool, 'pool')}/users/${encodeSegment(address, 'address')}`,
      query,
      options
    )
  }

  getRecentClaims(queryOrOptions, options) {
    const { query, options: reqOpts } = splitQueryAndOptions(queryOrOptions, options)
    return this._get('/claims/recent', query, reqOpts)
  }

  getHolders(query, options) {
    return this._get('/holders', query, options)
  }

  getHoldersSummary(options) {
    return this._get('/holders/summary', null, options)
  }

  getPortfolio(address, queryOrOptions, options) {
    const { query, options: reqOpts } = splitQueryAndOptions(queryOrOptions, options)
    return this._get(`/portfolio/${encodeSegment(address, 'address')}`, query, reqOpts)
  }

  getUser(address, queryOrOptions, options) {
    const { query, options: reqOpts } = splitQueryAndOptions(queryOrOptions, options)
    return this._get(`/users/${encodeSegment(address, 'address')}`, query, reqOpts)
  }

  getTransactions(query, options) {
    return this._get('/transactions', query, options)
  }

  getUserTransactions(address, query, options) {
    return this._get(`/transactions/users/${encodeSegment(address, 'address')}`, query, options)
  }

  getPoolTransactions(poolId, query, options) {
    return this._get(`/transactions/pools/${encodeSegment(poolId, 'poolId')}`, query, options)
  }

  getClaimTransactions(address, query, options) {
    return this._get(`/transactions/claims/${encodeSegment(address, 'address')}`, query, options)
  }

  getSignerTransactions(address, query, options) {
    return this._get(`/transactions/signers/${encodeSegment(address, 'address')}`, query, options)
  }

  getTransaction(signature, options) {
    return this._get(`/transactions/${encodeSegment(signature, 'signature')}`, null, options)
  }

  getStakingTransactions(options) {
    return this._get('/staking/transactions', null, options)
  }

  getStakingTransactionsByMethod(method, query, options) {
    return this._get(`/staking/transactions/${encodeSegment(method, 'method')}`, query, options)
  }

  getTokenTransfers(tokenAddress, query, options) {
    return this._get(`/transfers/tokens/${encodeSegment(tokenAddress, 'tokenAddress')}`, query, options)
  }

  getUserTransfers(address, query, options) {
    return this._get(`/transfers/users/${encodeSegment(address, 'address')}`, query, options)
  }

  getReportPeriods(options) {
    return this._get('/reports/periods', null, options)
  }

  getPoolReports(queryOrOptions, options) {
    const { query, options: reqOpts } = splitQueryAndOptions(queryOrOptions, options)
    return this._get('/reports/pools', query, reqOpts)
  }

  getPoolReport(poolId, queryOrOptions, options) {
    const { query, options: reqOpts } = splitQueryAndOptions(queryOrOptions, options)
    return this._get(`/reports/pools/${encodeSegment(poolId, 'poolId')}`, query, reqOpts)
  }

  getPartners(options) {
    return this._get('/partners', null, options)
  }

  getPartner(slug, options) {
    return this._get(`/partners/${encodeSegment(slug, 'slug')}`, null, options)
  }
}
