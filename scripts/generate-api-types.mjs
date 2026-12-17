import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')
const DEFAULT_SPEC_PATH = path.join(ROOT, 'openapi', 'synatra-api.json')
const DEFAULT_OUT_PATH = path.join(ROOT, 'types', 'api.d.ts')
const VALID_TS_IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/
export const MAX_SCHEMA_DEPTH = 32

function isExecutedDirectly(metaUrl) {
  if (!process.argv[1]) return false
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(metaUrl))
  } catch {
    return false
  }
}

function validateTypeName(name, label = 'type name') {
  if (typeof name !== 'string' || !VALID_TS_IDENTIFIER.test(name)) {
    throw new Error(`Invalid ${label}: "${name}"`)
  }
  return name
}

function refName(ref, knownSchemas) {
  const prefix = '#/components/schemas/'
  if (typeof ref !== 'string' || !ref.startsWith(prefix)) {
    throw new Error(`Unsupported $ref: ${ref}`)
  }
  const name = validateTypeName(ref.slice(prefix.length), '$ref target')
  if (knownSchemas && !knownSchemas.has(name)) {
    throw new Error(`Unresolved $ref target: ${ref}`)
  }
  return name
}

function escapePropKey(key) {
  return VALID_TS_IDENTIFIER.test(key) ? key : JSON.stringify(key)
}

function renderLiteral(value) {
  return JSON.stringify(value)
}

function hasTopLevelUnion(ts) {
  let depth = 0
  let inString = false
  let escaped = false
  for (let i = 0; i < ts.length; i++) {
    const ch = ts[i]
    if (inString) {
      if (escaped) {
        escaped = false
      } else if (ch === '\\') {
        escaped = true
      } else if (ch === '"') {
        inString = false
      }
      continue
    }
    if (ch === '"') {
      inString = true
    } else if (ch === '(' || ch === '[' || ch === '{' || ch === '<') {
      depth++
    } else if (ch === ')' || ch === ']' || ch === '}' || ch === '>') {
      if (depth > 0) depth--
    } else if (ch === '|' && depth === 0) {
      return true
    }
  }
  return false
}

export function schemaToTs(schema, indent = 0, ctx = {}) {
  const depth = ctx.depth ?? 0
  const maxDepth = ctx.maxDepth ?? MAX_SCHEMA_DEPTH
  if (depth > maxDepth) {
    throw new Error(`OpenAPI schema exceeds maximum recursion depth (${maxDepth})`)
  }
  if (!schema || typeof schema !== 'object') return 'unknown'
  if (schema.$ref) return refName(schema.$ref, ctx.knownSchemas)

  const nextCtx = { ...ctx, depth: depth + 1, maxDepth }

  if (Array.isArray(schema.oneOf)) {
    return schema.oneOf.length === 0
      ? 'never'
      : schema.oneOf.map((item) => schemaToTs(item, indent, nextCtx)).join(' | ')
  }
  if (Array.isArray(schema.anyOf)) {
    return schema.anyOf.length === 0
      ? 'never'
      : schema.anyOf.map((item) => schemaToTs(item, indent, nextCtx)).join(' | ')
  }
  if (Array.isArray(schema.allOf)) {
    if (schema.allOf.length === 0) return 'unknown'
    return schema.allOf
      .map((item) => {
        const ts = schemaToTs(item, indent, nextCtx)
        return hasTopLevelUnion(ts) ? `(${ts})` : ts
      })
      .join(' & ')
  }
  if (Array.isArray(schema.enum)) {
    return schema.enum.length === 0 ? 'never' : schema.enum.map(renderLiteral).join(' | ')
  }
  if ('const' in schema) {
    return renderLiteral(schema.const)
  }

  if (Array.isArray(schema.type)) {
    const types = schema.type.map((t) => schemaToTs({ ...schema, type: t }, indent, nextCtx))
    return [...new Set(types)].join(' | ')
  }

  switch (schema.type) {
    case 'null':
      return 'null'
    case 'string':
      return 'string'
    case 'integer':
    case 'number':
      return 'number'
    case 'boolean':
      return 'boolean'
    case 'array': {
      if (Array.isArray(schema.prefixItems)) {
        const elems = schema.prefixItems.map((item) => schemaToTs(item, indent, nextCtx))
        return `[${elems.join(', ')}]`
      }
      const elem = schemaToTs(schema.items, indent, nextCtx)
      return elem.includes(' ') || elem.includes('|') || elem.includes('&')
        ? `Array<${elem}>`
        : `${elem}[]`
    }
    case 'object': {
      const props = schema.properties || {}
      const propKeys = Object.keys(props).sort()
      const required = new Set(schema.required || [])
      if (propKeys.length === 0) {
        if (schema.additionalProperties && typeof schema.additionalProperties === 'object') {
          return `Record<string, ${schemaToTs(schema.additionalProperties, indent, nextCtx)}>`
        }
        return 'Record<string, unknown>'
      }
      const pad = ' '.repeat(indent + 2)
      const closePad = ' '.repeat(indent)
      const lines = propKeys.map((key) => {
        const opt = required.has(key) ? '' : '?'
        const valueType = schemaToTs(props[key], indent + 2, nextCtx)
        return `${pad}${escapePropKey(key)}${opt}: ${valueType};`
      })
      if (schema.additionalProperties && typeof schema.additionalProperties === 'object') {
        const extraType = schemaToTs(schema.additionalProperties, indent + 2, nextCtx)
        const propTypes = propKeys.map((key) => schemaToTs(props[key], indent + 2, nextCtx))
        const hasOptionalProp = propKeys.some((key) => !required.has(key))
        const unionTypes = [...new Set([extraType, ...propTypes])]
        if (hasOptionalProp && !unionTypes.includes('undefined')) {
          unionTypes.push('undefined')
        }
        lines.push(`${pad}[key: string]: ${unionTypes.join(' | ')};`)
      }
      return `{\n${lines.join('\n')}\n${closePad}}`
    }
    default:
      if (schema.properties) {
        return schemaToTs({ ...schema, type: 'object' }, indent, nextCtx)
      }
      return 'unknown'
  }
}

export const EXCLUDED_GET_ROUTES = new Set([
  '/apy/ysol',
  '/apy/yusd',
  '/supply/ysol',
  '/supply/yusd',
  '/partners/{slug}/logo',
  '/reports/pools/{id}/card.png',
  '/reports/pools/{id}/sheet.png',
  '/ws',
])

export const SUPPORTED_API_ROUTE_PREFIXES = Object.freeze([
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

const NON_GET_HTTP_METHODS = ['put', 'post', 'delete', 'options', 'head', 'patch', 'trace']

function hasSupportedRoutePrefix(route) {
  return SUPPORTED_API_ROUTE_PREFIXES.some(
    (prefix) => route === prefix || route.startsWith(`${prefix}/`)
  )
}

export function assertSupportedOpenApiSpec(spec) {
  const securitySchemes = spec?.components?.securitySchemes
  if (securitySchemes && typeof securitySchemes === 'object' && Object.keys(securitySchemes).length > 0) {
    throw new Error('OpenAPI spec must not declare components.securitySchemes')
  }
  const paths = spec?.paths
  if (!paths || typeof paths !== 'object' || Array.isArray(paths) || Object.keys(paths).length === 0) {
    throw new Error('OpenAPI spec is missing paths')
  }
  const endpointRoutes = new Set(API_ENDPOINTS.map((endpoint) => endpoint.route))
  for (const endpoint of API_ENDPOINTS) {
    if (!hasSupportedRoutePrefix(endpoint.route)) {
      throw new Error(`Endpoint "${endpoint.method}" targets unsupported route: ${endpoint.route}`)
    }
  }
  for (const [route, pathItem] of Object.entries(paths)) {
    if (!endpointRoutes.has(route) && !EXCLUDED_GET_ROUTES.has(route)) {
      throw new Error(`OpenAPI spec includes unsupported route: ${route}`)
    }
    if (!pathItem || typeof pathItem !== 'object') {
      throw new Error(`Invalid OpenAPI path item for "${route}"`)
    }
    for (const method of NON_GET_HTTP_METHODS) {
      if (pathItem[method] !== undefined) {
        throw new Error(`Read-only OpenAPI route "${route}" must not expose ${method.toUpperCase()}`)
      }
    }
    if (!pathItem.get) {
      throw new Error(`OpenAPI route "${route}" is missing GET operation`)
    }
    if (Array.isArray(pathItem.get.security) && pathItem.get.security.length > 0) {
      throw new Error(`Read-only OpenAPI route GET "${route}" must not require security`)
    }
  }
}

export const API_ENDPOINTS = [
  { method: 'getPools', route: '/pools' },
  { method: 'getPool', route: '/pools/{pool}', pathParams: [['pool', 'number | string']] },
  {
    method: 'getPoolApy',
    route: '/pools/{pool}/apy',
    pathParams: [['pool', 'number | string']],
    queryType: 'ApyQuery',
    optionsOverload: true,
  },
  {
    method: 'getPoolHistory',
    route: '/pools/{pool}/history',
    pathParams: [['pool', 'number | string']],
    queryType: 'PoolHistoryQuery',
  },
  { method: 'getPoolsHistory', route: '/pools/history', queryType: 'PoolHistoryQuery' },
  { method: 'getApys', route: '/apys', queryType: 'ApyQuery', optionsOverload: true },
  {
    method: 'getStatsPools',
    route: '/stats/pools',
    queryType: 'PoolStatsQuery',
    optionsOverload: true,
  },
  {
    method: 'getPoolStats',
    route: '/stats/pools/{pool}',
    pathParams: [['pool', 'number | string']],
    queryType: 'PoolStatsQuery',
    optionsOverload: true,
  },
  { method: 'getPrices', route: '/prices' },
  {
    method: 'getPoolFloorHistory',
    route: '/history/floors/pools',
    queryType: 'TimeRangeQuery',
    optionsOverload: true,
  },
  { method: 'getClaim', route: '/claims/{address}', pathParams: [['address', 'string']] },
  { method: 'getClaims', route: '/claims', queryType: 'ClaimsQuery' },
  { method: 'getClaimsLatency', route: '/claims/latency' },
  {
    method: 'getPoolClaims',
    route: '/claims/pools/{pool}',
    pathParams: [['pool', 'number | string']],
    queryType: 'PoolClaimsQuery',
  },
  {
    method: 'getUserClaims',
    route: '/claims/users/{address}',
    pathParams: [['address', 'string']],
    queryType: 'ClaimsQuery',
  },
  {
    method: 'getPoolUserClaims',
    route: '/claims/pools/{pool}/users/{address}',
    pathParams: [
      ['pool', 'number | string'],
      ['address', 'string'],
    ],
    queryType: 'ClaimsQuery',
  },
  { method: 'getRecentClaims', route: '/claims/recent', deprecatedQueryType: 'ClaimsQuery' },
  { method: 'getHolders', route: '/holders', queryType: 'HoldersQuery' },
  { method: 'getHoldersSummary', route: '/holders/summary' },
  {
    method: 'getPortfolio',
    route: '/portfolio/{address}',
    pathParams: [['address', 'string']],
    queryType: 'PortfolioQuery',
    optionsOverload: true,
  },
  {
    method: 'getUser',
    route: '/users/{address}',
    pathParams: [['address', 'string']],
    queryType: 'TimeRangeQuery',
    optionsOverload: true,
  },
  { method: 'getTransactions', route: '/transactions', queryType: 'TransactionsQuery' },
  {
    method: 'getUserTransactions',
    route: '/transactions/users/{address}',
    pathParams: [['address', 'string']],
    queryType: 'ScopedTransactionsQuery',
  },
  {
    method: 'getPoolTransactions',
    route: '/transactions/pools/{id}',
    pathParams: [['poolId', 'number | string']],
    queryType: 'PoolTransactionsQuery',
  },
  {
    method: 'getClaimTransactions',
    route: '/transactions/claims/{address}',
    pathParams: [['address', 'string']],
    queryType: 'ScopedTransactionsQuery',
  },
  {
    method: 'getSignerTransactions',
    route: '/transactions/signers/{address}',
    pathParams: [['address', 'string']],
    queryType: 'ScopedTransactionsQuery',
  },
  {
    method: 'getTransaction',
    route: '/transactions/{signature}',
    pathParams: [['signature', 'string']],
  },
  { method: 'getStakingTransactions', route: '/staking/transactions' },
  {
    method: 'getStakingTransactionsByMethod',
    route: '/staking/transactions/{method}',
    pathParams: [['method', 'string']],
    queryType: 'StakingTransactionsQuery',
  },
  {
    method: 'getTokenTransfers',
    route: '/transfers/tokens/{tokenAddress}',
    pathParams: [['tokenAddress', 'string']],
    queryType: 'TimeRangeQuery',
  },
  {
    method: 'getUserTransfers',
    route: '/transfers/users/{address}',
    pathParams: [['address', 'string']],
    queryType: 'UserTransfersQuery',
  },
  { method: 'getReportPeriods', route: '/reports/periods' },
  {
    method: 'getPoolReports',
    route: '/reports/pools',
    queryType: 'PoolReportsQuery',
    optionsOverload: true,
  },
  {
    method: 'getPoolReport',
    route: '/reports/pools/{id}',
    pathParams: [['poolId', 'number | string']],
    queryType: 'PoolReportQuery',
    optionsOverload: true,
  },
  { method: 'getPartners', route: '/partners' },
  { method: 'getPartner', route: '/partners/{slug}', pathParams: [['slug', 'string']] },
]

const DEPRECATED_QUERY_FIELDS = {
  PoolHistoryQuery: [['window', 'string', 'Not in OpenAPI spec; use `apy`/`from`/`to` instead.']],
  PoolClaimsQuery: [['offset', 'number', 'Pool claims support a limit and date filters only.']],
  ClaimsQuery: [
    ['limit', 'number', 'Not in OpenAPI spec; use `from`/`to` instead.'],
    ['offset', 'number', 'Not in OpenAPI spec; use `from`/`to` instead.'],
  ],
  HoldersQuery: [['offset', 'number', 'The holders endpoint does not support offsets.']],
}

function getKnownSchemas(spec) {
  const schemas = spec?.components?.schemas
  if (!schemas || typeof schemas !== 'object' || Array.isArray(schemas)) {
    return null
  }
  return new Set(Object.keys(schemas))
}

export function resolveRouteQueryParams(spec, route) {
  const op = spec?.paths?.[route]?.get
  if (!op) {
    throw new Error(`OpenAPI spec is missing GET operation for "${route}"`)
  }
  return (op.parameters || []).filter((param) => param.in === 'query')
}

export function resolveRouteResponseTs(spec, route, ctx = null) {
  const op = spec?.paths?.[route]?.get
  if (!op) {
    throw new Error(`OpenAPI spec is missing GET operation for "${route}"`)
  }
  const schema = op.responses?.['200']?.content?.['application/json']?.schema
  if (!schema) {
    throw new Error(`OpenAPI spec GET ${route} is missing 200 application/json response schema`)
  }
  const effectiveCtx = ctx || { knownSchemas: getKnownSchemas(spec), depth: 0, maxDepth: MAX_SCHEMA_DEPTH }
  return schemaToTs(schema, 0, effectiveCtx)
}

function buildQueryInterfaceBlocks(spec, ctx) {
  const byName = new Map()
  for (const endpoint of API_ENDPOINTS) {
    if (!endpoint.queryType) continue
    const params = resolveRouteQueryParams(spec, endpoint.route)
    const fields = params.map((param) => ({
      name: param.name,
      required: Boolean(param.required),
      // Existing callers also pass decimal pool IDs as strings.
      ts: endpoint.queryType === 'HoldersQuery' && param.name === 'pool'
        ? 'number | string'
        : schemaToTs(param.schema, 0, ctx),
    }))
    const signature = fields.map((f) => `${f.name}:${f.required ? '1' : '0'}:${f.ts}`).join('|')
    const existing = byName.get(endpoint.queryType)
    if (existing) {
      if (existing.signature !== signature) {
        throw new Error(
          `Query parameter mismatch for ${endpoint.queryType} between ${existing.route} and ${endpoint.route}`
        )
      }
      continue
    }
    byName.set(endpoint.queryType, { route: endpoint.route, fields, signature })
  }

  const blocks = []
  for (const [name, { fields }] of byName) {
    const fieldLines = fields.map(
      (f) => `  ${escapePropKey(f.name)}${f.required ? '' : '?'}: ${f.ts};`
    )
    const openApiNames = new Set(fields.map((f) => f.name))
    for (const [depName, depType, depNote] of DEPRECATED_QUERY_FIELDS[name] || []) {
      if (openApiNames.has(depName)) continue
      fieldLines.push(`  /** @deprecated ${depNote} */`)
      fieldLines.push(`  ${escapePropKey(depName)}?: ${depType};`)
    }
    blocks.push(`export interface ${name} {\n${fieldLines.join('\n')}\n}`)
  }
  return blocks.join('\n\n')
}

function buildMethodDeclarations(spec, ctx, exact = false) {
  const decls = []
  for (const endpoint of API_ENDPOINTS) {
    const result = resolveRouteResponseTs(spec, endpoint.route, ctx)
    const returnTs = exact ? `ExactJson<${result}>` : result
    const pathArgs = (endpoint.pathParams || []).map(([name, ts]) => `${name}: ${ts}`)
    if (endpoint.optionsOverload && endpoint.queryType) {
      decls.push(
        `  ${endpoint.method}(${[...pathArgs, `options?: ApiRequestOptions<${endpoint.queryType}>`].join(', ')}): Promise<${returnTs}>;`
      )
      decls.push(
        `  ${endpoint.method}(${[...pathArgs, `query?: ${endpoint.queryType}`, 'options?: ApiRequestOptions'].join(', ')}): Promise<${returnTs}>;`
      )
    } else if (endpoint.deprecatedQueryType) {
      decls.push(
        `  ${endpoint.method}(${[...pathArgs, 'options?: ApiRequestOptions'].join(', ')}): Promise<${returnTs}>;`
      )
      decls.push(
        `  /** @deprecated GET ${endpoint.route} takes no query parameters in OpenAPI; pass request options directly. */`
      )
      decls.push(
        `  ${endpoint.method}(${[...pathArgs, `query?: ${endpoint.deprecatedQueryType}`, 'options?: ApiRequestOptions'].join(', ')}): Promise<${returnTs}>;`
      )
    } else if (endpoint.queryType) {
      decls.push(
        `  ${endpoint.method}(${[...pathArgs, `query?: ${endpoint.queryType}`, 'options?: ApiRequestOptions'].join(', ')}): Promise<${returnTs}>;`
      )
    } else {
      decls.push(
        `  ${endpoint.method}(${[...pathArgs, 'options?: ApiRequestOptions'].join(', ')}): Promise<${returnTs}>;`
      )
    }
  }
  return decls.join('\n')
}

const OPTIONAL_LEGACY_FIELDS = {
  PoolHistory: ['holderCount', 'deposits', 'withdrawals'],
  Portfolio: ['firstSeenAt', 'lastSeenAt', 'activityByPool'],
  User: ['firstSeenAt', 'lastSeenAt', 'activityByPool'],
}

function relaxLegacySchema(name, def, schemas) {
  const dropRequired = OPTIONAL_LEGACY_FIELDS[name]
  if (dropRequired && Array.isArray(def.required)) {
    return {
      ...def,
      required: def.required.filter((field) => !dropRequired.includes(field)),
    }
  }
  // Older servers and saved fixtures predate lifetime Seen timestamps on holdings (#73).
  if ((name === 'PoolHolding' || name === 'UserHolding') && Array.isArray(def.allOf)) {
    const seen = schemas?.Seen
    if (seen && seen.properties) {
      return {
        ...def,
        allOf: def.allOf.map((item) =>
          item?.$ref === '#/components/schemas/Seen'
            ? { type: 'object', properties: seen.properties }
            : item
        ),
      }
    }
  }
  return def
}

export function generateApiDts(spec) {
  const schemas = spec?.components?.schemas
  if (!schemas || typeof schemas !== 'object' || Array.isArray(schemas) || Object.keys(schemas).length === 0) {
    throw new Error('OpenAPI spec is missing components.schemas')
  }
  const names = Object.keys(schemas).sort()
  for (const name of names) {
    validateTypeName(name, 'OpenAPI schema name')
  }
  assertSupportedOpenApiSpec(spec)
  const ctx = {
    knownSchemas: new Set(names),
    depth: 0,
    maxDepth: MAX_SCHEMA_DEPTH,
  }

  const lines = [
    '// AUTO-GENERATED from openapi/synatra-api.json (synatraxyz/api).',
    '// Do not edit by hand — run `npm run api:types` to regenerate.',
    '',
  ]

  for (const name of names) {
    const def = schemas[name]
    const schema = relaxLegacySchema(name, def, schemas)
    const ts = schemaToTs(schema, 0, ctx)
    lines.push(`export type ${name} = ${ts};`)
    lines.push('')
  }

  lines.push(`export interface SynatraApiClientOptions {
  baseUrl?: string;
  fetch?: typeof globalThis.fetch;
  headers?: Record<string, string>;
  timeoutMs?: number;
}

export interface ApiRequestOptions<Q = never> {
  onResponse?: (response: { status: number; headers: Headers }) => void;
  signal?: AbortSignal;
  headers?: Record<string, string>;
  timeoutMs?: number;
  query?: Q;
}

${buildQueryInterfaceBlocks(spec, ctx)}

export declare const SYNATRA_API_URL: string;

export type ExactJson<T> = T extends number ? number | string :
  T extends object ? { [K in keyof T]: ExactJson<T[K]> } : T;

export interface ExactSynatraApiClient {
  readonly baseUrl: string;

${buildMethodDeclarations(spec, ctx, true)}
}

export declare class SynatraApiClient {
  static exact(options?: string | SynatraApiClientOptions): ExactSynatraApiClient;
  readonly baseUrl: string;
  constructor(options?: string | SynatraApiClientOptions);

${buildMethodDeclarations(spec, ctx)}
}
`)

  return `${lines.join('\n')}`
}

export function runGenerate({ specPath = DEFAULT_SPEC_PATH, outPath = DEFAULT_OUT_PATH } = {}) {
  const spec = JSON.parse(fs.readFileSync(specPath, 'utf8'))
  const content = generateApiDts(spec)
  fs.mkdirSync(path.dirname(outPath), { recursive: true })
  fs.writeFileSync(outPath, content, 'utf8')
  console.log(`Generated ${path.relative(ROOT, outPath)} from ${path.relative(ROOT, specPath)}`)
}

export function runCheck({ specPath = DEFAULT_SPEC_PATH, outPath = DEFAULT_OUT_PATH } = {}) {
  const spec = JSON.parse(fs.readFileSync(specPath, 'utf8'))
  const expected = generateApiDts(spec)
  if (!fs.existsSync(outPath)) {
    throw new Error(`Missing ${path.relative(ROOT, outPath)}; run "npm run api:types"`)
  }
  const actual = fs.readFileSync(outPath, 'utf8')
  if (actual !== expected) {
    throw new Error(
      `${path.relative(ROOT, outPath)} is out of sync with ${path.relative(ROOT, specPath)}; run "npm run api:types"`
    )
  }
  console.log(`API types check passed: ${path.relative(ROOT, outPath)} matches ${path.relative(ROOT, specPath)}`)
}

export function parseGenerateArgs(argv = process.argv.slice(2), cwd = process.cwd()) {
  let check = false
  let specPath = DEFAULT_SPEC_PATH
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--check') {
      check = true
      continue
    }
    if (arg === '--spec') {
      const value = argv[i + 1]
      if (!value || value.startsWith('--')) {
        throw new Error('Missing value for --spec')
      }
      specPath = path.resolve(cwd, value)
      i++
      continue
    }
    if (arg.startsWith('--spec=')) {
      const value = arg.slice('--spec='.length)
      if (!value || value.startsWith('--')) {
        throw new Error('Missing value for --spec')
      }
      specPath = path.resolve(cwd, value)
      continue
    }
    throw new Error(`Unknown or unexpected argument: ${arg}`)
  }
  return { check, specPath }
}

if (isExecutedDirectly(import.meta.url)) {
  try {
    const { check, specPath } = parseGenerateArgs()
    if (check) {
      runCheck({ specPath })
    } else {
      runGenerate({ specPath })
    }
  } catch (err) {
    console.error(err.message)
    process.exit(1)
  }
}
