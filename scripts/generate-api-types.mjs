import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')
const DEFAULT_SPEC_PATH = path.join(ROOT, 'openapi', 'synatra-api.json')
const DEFAULT_OUT_PATH = path.join(ROOT, 'types', 'api.d.ts')

function refName(ref) {
  const prefix = '#/components/schemas/'
  if (!ref.startsWith(prefix)) {
    throw new Error(`Unsupported $ref: ${ref}`)
  }
  return ref.slice(prefix.length)
}

function escapePropKey(key) {
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key) ? key : JSON.stringify(key)
}

function renderLiteral(value) {
  return JSON.stringify(value)
}

function schemaToTs(schema, indent = 0) {
  if (!schema || typeof schema !== 'object') return 'unknown'
  if (schema.$ref) return refName(schema.$ref)

  if (Array.isArray(schema.oneOf)) {
    return schema.oneOf.map((item) => schemaToTs(item, indent)).join(' | ')
  }
  if (Array.isArray(schema.anyOf)) {
    return schema.anyOf.map((item) => schemaToTs(item, indent)).join(' | ')
  }
  if (Array.isArray(schema.allOf)) {
    return schema.allOf.map((item) => schemaToTs(item, indent)).join(' & ')
  }
  if (Array.isArray(schema.enum)) {
    return schema.enum.map(renderLiteral).join(' | ')
  }
  if ('const' in schema) {
    return renderLiteral(schema.const)
  }

  if (Array.isArray(schema.type)) {
    const types = schema.type.map((t) => schemaToTs({ ...schema, type: t }, indent))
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
        const elems = schema.prefixItems.map((item) => schemaToTs(item, indent))
        return `[${elems.join(', ')}]`
      }
      const elem = schemaToTs(schema.items, indent)
      return elem.includes(' ') || elem.includes('|') || elem.includes('&')
        ? `Array<${elem}>`
        : `${elem}[]`
    }
    case 'object': {
      const props = schema.properties || {}
      const propKeys = Object.keys(props)
      const required = new Set(schema.required || [])
      if (propKeys.length === 0) {
        if (schema.additionalProperties && typeof schema.additionalProperties === 'object') {
          return `Record<string, ${schemaToTs(schema.additionalProperties, indent)}>`
        }
        return 'Record<string, unknown>'
      }
      const pad = ' '.repeat(indent + 2)
      const closePad = ' '.repeat(indent)
      const lines = propKeys.map((key) => {
        const opt = required.has(key) ? '' : '?'
        const valueType = schemaToTs(props[key], indent + 2)
        return `${pad}${escapePropKey(key)}${opt}: ${valueType};`
      })
      if (schema.additionalProperties && typeof schema.additionalProperties === 'object') {
        const extraType = schemaToTs(schema.additionalProperties, indent + 2)
        const propTypes = propKeys.map((key) => schemaToTs(props[key], indent + 2))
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
        return schemaToTs({ ...schema, type: 'object' }, indent)
      }
      return 'unknown'
  }
}

export const EXCLUDED_GET_ROUTES = new Set([
  '/auth/challenge',
  '/apy/ysol',
  '/apy/yusd',
  '/supply/ysol',
  '/supply/yusd',
  '/partners/{slug}/logo',
  '/reports/pools/{id}/card.png',
  '/rpc',
  '/ws',
])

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
  {
    method: 'getPoolClaims',
    route: '/claims/pools/{pool}',
    pathParams: [['pool', 'number | string']],
    queryType: 'ClaimsQuery',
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
  {
    method: 'getStrategyConfig',
    route: '/strategies/{name}/config',
    pathParams: [['name', 'string']],
    queryType: 'StrategyConfigQuery',
    optionsOverload: true,
  },
  {
    method: 'getStrategyHealth',
    route: '/strategies/{name}/health',
    pathParams: [['name', 'string']],
  },
]

const DEPRECATED_QUERY_FIELDS = {
  PoolHistoryQuery: [['window', 'string', 'Not in OpenAPI spec; use `apy`/`from`/`to` instead.']],
  ClaimsQuery: [
    ['limit', 'number', 'Not in OpenAPI spec; use `from`/`to` instead.'],
    ['offset', 'number', 'Not in OpenAPI spec; use `from`/`to` instead.'],
  ],
  HoldersQuery: [
    ['pool', 'number | string', 'Not in OpenAPI spec; use `users` instead.'],
    ['limit', 'number', 'Not in OpenAPI spec; use `users` instead.'],
    ['offset', 'number', 'Not in OpenAPI spec; use `users` instead.'],
  ],
}

export function resolveRouteQueryParams(spec, route) {
  const op = spec?.paths?.[route]?.get
  if (!op) {
    throw new Error(`OpenAPI spec is missing GET operation for "${route}"`)
  }
  return (op.parameters || []).filter((param) => param.in === 'query')
}

export function resolveRouteResponseTs(spec, route) {
  const op = spec?.paths?.[route]?.get
  if (!op) {
    throw new Error(`OpenAPI spec is missing GET operation for "${route}"`)
  }
  const schema = op.responses?.['200']?.content?.['application/json']?.schema
  if (!schema) {
    throw new Error(`OpenAPI spec GET ${route} is missing 200 application/json response schema`)
  }
  return schemaToTs(schema, 0)
}

function buildQueryInterfaceBlocks(spec) {
  const byName = new Map()
  for (const endpoint of API_ENDPOINTS) {
    if (!endpoint.queryType) continue
    const params = resolveRouteQueryParams(spec, endpoint.route)
    const fields = params.map((param) => ({
      name: param.name,
      required: Boolean(param.required),
      ts: schemaToTs(param.schema, 0),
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

function buildMethodDeclarations(spec) {
  const decls = []
  for (const endpoint of API_ENDPOINTS) {
    const returnTs = resolveRouteResponseTs(spec, endpoint.route)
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

export function generateApiDts(spec) {
  const schemas = spec?.components?.schemas || {}
  const names = Object.keys(schemas).sort()

  const lines = [
    '// AUTO-GENERATED from openapi/synatra-api.json (synatraxyz/api).',
    '// Do not edit by hand — run `npm run api:types` to regenerate.',
    '',
  ]

  for (const name of names) {
    const def = schemas[name]
    const ts = schemaToTs(def, 0)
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
  signal?: AbortSignal;
  headers?: Record<string, string>;
  timeoutMs?: number;
  query?: Q;
}

${buildQueryInterfaceBlocks(spec)}

export declare const SYNATRA_API_URL: string;

export declare class SynatraApiClient {
  readonly baseUrl: string;
  constructor(options?: string | SynatraApiClientOptions);

${buildMethodDeclarations(spec)}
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

const isMain =
  Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)

if (isMain) {
  const args = process.argv.slice(2)
  const specIdx = args.indexOf('--spec')
  const specPath = specIdx !== -1 && args[specIdx + 1] ? path.resolve(process.cwd(), args[specIdx + 1]) : DEFAULT_SPEC_PATH
  if (args.includes('--check')) {
    runCheck({ specPath })
  } else {
    runGenerate({ specPath })
  }
}
