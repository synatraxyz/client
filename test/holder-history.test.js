import { readFileSync } from 'node:fs'
import { SynatraApiClient } from '../api.js'
import { generateApiDts, resolveRouteQueryParams } from '../scripts/generate-api-types.mjs'

const spec = JSON.parse(readFileSync(new URL('../openapi/synatra-api.json', import.meta.url), 'utf8'))

test('holder history stays optional for older responses and only the offset filter is deprecated', () => {
  const declarations = generateApiDts(spec)
  expect(spec.components.schemas.PoolHistory.required).toContain('holderCount')
  expect(declarations).toContain('holderCount?: Array<[number, number]>;')
  expect(resolveRouteQueryParams(spec, '/holders').map(({ name }) => name)).toEqual(
    expect.arrayContaining(['pool', 'limit'])
  )
  const query = declarations.match(/export interface HoldersQuery \{([^}]+)\}/)[1]
  expect(query).toContain('pool?: number | string;')
  expect(query).toContain('limit?: number;')
  expect(query.match(/@deprecated/g)).toHaveLength(1)
  expect(query).toMatch(/@deprecated.*\n\s*offset\?: number;/)
})

test('pool zero and a zero holder limit reach the API unchanged', async () => {
  const api = new SynatraApiClient({
    fetch: async (url) => {
      expect(Object.fromEntries(new URL(url).searchParams)).toEqual({ pool: '0', limit: '0' })
      return Response.json({ users: [], prices: {} })
    },
  })
  await expect(api.getHolders({ pool: 0, limit: 0 })).resolves.toEqual({ users: [], prices: {} })
})
