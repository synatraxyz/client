import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)))

// Encoded so this regression test carries zero literal restricted substrings (ADR-012).
const FORBIDDEN_PATTERNS_B64 = [
  // Repository terms
  'b2JzZXJ2YXRvcnk=',
  'c3luYXRyYS1vYnNlcnZhdG9yeQ==',
  'c3luYXRyYS1odWI=',
  'c3luYXRyYS1zdHJhdGVneQ==',
  'c3luYXRyYXh5ei9hdXRvbWF0ZQ==',
  'c3luYXRyYXh5ei9tdWx0aXNpZw==',
  'c3luYXRyYXh5ei9vYnNlcnZhdG9yeQ==',
  'bXVsdGlzaWctY2xpZW50',
  'bmVwLTQxMw==',
  'bXVsdGlzaWcgcG9vbCAw',
  'bmVhci1tcGM=',
  'djEuc2lnbmVy',
  'dGVlIHBvbGljeQ==',
  'bmVhciB3YWxsZXQ=',
  'YWxpY2UubmVhcg==',
  'cGNyMA==',
  'cGNyOA==',
  'bml0cm8gZW5jbGF2ZQ==',
  'ZW5jbGF2ZV9zZWVk',
  'bWwtZHNhLTY1',
  'eC13aW5n',
  'cmVwbGFjZV9zaWxlbnRfYWRtaW4=',
  'ZGVrcmVsZWFzZQ==',
  'bXVsdGlzaWc=',
  'YXV0b21hdGU=',
  // Route patterns
  'L2FkbWluLw==',
  'L2FkbWluL3JwYw==',
  'L2V4cGxvcmVyL2FkbWluLWNvZGU=',
  'L2V4cGxvcmVyL2FkbWluLXN0eWxl',
  'L3N0cmF0ZWdpZXMv',
  'L2F1dG9tYXRlLw==',
  'L2F1dGgvbG9naW4=',
  'L2F1dGgvY2hhbGxlbmdl',
  'L3N0YWtpbmctd2ViaG9vaw==',
  'L3RyYW5zZmVycy13ZWJob29r',
  'QVVUT01BVEVfVVJM',
  'QVVUT01BVEVfSFVC',
  'SFVCX1VSTA==',
  'QURNSU5fUlBD',
  // API symbols
  'Z2V0U3RyYXRlZ3lIZWFsdGg=',
  'Z2V0U3RyYXRlZ3lDb25maWc=',
  'U3RyYXRlZ3lDb25maWdRdWVyeQ==',
]

const FORBIDDEN_OPENAPI_PREFIXES_B64 = [
  'L2FkbWlu',
  'L2V4cGxvcmVyL2FkbWlu',
  'L3N0cmF0ZWdpZXM=',
  'L2F1dG9tYXRl',
  'L2h1Yg==',
  'L2F1dGg=',
  'L3N0YWtpbmctd2ViaG9vaw==',
  'L3RyYW5zZmVycy13ZWJob29r',
]

const FORBIDDEN_OPENAPI_SCHEMAS_B64 = [
  'Q2hlY2tCb2R5',
  'Q2hlY2tWaWV3',
  'Q29uZmlnUmVwbHk=',
  'Q29uZmlnVmlldw==',
  'R3JhbnQ=',
  'SGVhbHRoQm9keQ==',
  'SGVhbHRoUmVwbHk=',
  'SGVhbHRoVmlldw==',
  'U2VhdA==',
  'Q2hhbGxlbmdl',
  'TG9naW5Cb2R5',
  'U2Vzc2lvbg==',
]

const decodeB64 = (b64) => Buffer.from(b64, 'base64').toString('utf8')

const DECODED_PATTERNS = FORBIDDEN_PATTERNS_B64.map((b64) => ({
  b64,
  needle: decodeB64(b64).toLowerCase(),
}))
const DECODED_OPENAPI_PREFIXES = FORBIDDEN_OPENAPI_PREFIXES_B64.map(decodeB64)
const DECODED_OPENAPI_SCHEMAS = FORBIDDEN_OPENAPI_SCHEMAS_B64.map(decodeB64)

function findRestrictedHits(text) {
  const lower = text.toLowerCase()
  const hits = []
  for (const { b64, needle } of DECODED_PATTERNS) {
    if (lower.includes(needle)) hits.push(b64)
  }
  return hits
}

describe('ADR-012 public-surface secrecy and supply-chain controls', () => {
  test('zero restricted internal terms, routes, or symbols appear across tracked and untracked repo files', () => {
    const files = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard'], {
      cwd: ROOT,
      encoding: 'utf8',
    })
      .split(/\r?\n/)
      .filter(Boolean)

    for (const required of [
      'scripts/release-cert.mjs',
      'openapi/synatra-api.json',
      'idl/deployed-public.json',
      'idl/latest-public.json',
    ]) {
      expect(files).toContain(required)
    }

    const violations = []
    for (const rel of files) {
      if (rel === 'package-lock.json' || rel === 'rust/Cargo.lock') continue
      const full = path.join(ROOT, rel)
      if (!fs.existsSync(full) || !fs.statSync(full).isFile()) continue
      const buf = fs.readFileSync(full)
      if (buf.includes(0)) continue
      const hits = findRestrictedHits(buf.toString('utf8'))
      if (hits.length > 0) violations.push({ file: rel, hits })
    }
    expect(violations).toEqual([])

    // Negative self-test: every encoded pattern is detected case-insensitively.
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'client-surface-test-'))
    try {
      const sampleFile = path.join(tmp, 'sample.txt')
      for (const { b64, needle } of DECODED_PATTERNS) {
        fs.writeFileSync(sampleFile, `prefix ${needle.toUpperCase()} suffix\n`, 'utf8')
        const hits = findRestrictedHits(fs.readFileSync(sampleFile, 'utf8'))
        expect(hits).toContain(b64)
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  test('openapi/synatra-api.json exposes only read-only public routes and zero restricted schemas', () => {
    const spec = JSON.parse(fs.readFileSync(path.join(ROOT, 'openapi', 'synatra-api.json'), 'utf8'))
    const routes = Object.keys(spec.paths ?? {})
    expect(routes.length).toBeGreaterThan(0)

    for (const route of routes) {
      for (const prefix of DECODED_OPENAPI_PREFIXES) {
        expect(route === prefix || route.startsWith(`${prefix}/`)).toBe(false)
      }
      const methods = Object.keys(spec.paths[route]).filter((k) =>
        ['get', 'post', 'put', 'patch', 'delete', 'head', 'options'].includes(k)
      )
      expect(methods).toEqual(['get'])
    }

    const schemas = Object.keys(spec.components?.schemas ?? {})
    expect(schemas.length).toBeGreaterThan(0)
    for (const forbidden of DECODED_OPENAPI_SCHEMAS) {
      expect(schemas).not.toContain(forbidden)
    }
  })

  test('public IDLs are cluster-agnostic and expose only allowlisted public instructions', () => {
    const expectedSets = {
      'deployed-public.json': ['stake_sol', 'stake_token', 'unstake'],
      'latest-public.json': [
        'fulfill_sol_from_treasury',
        'fulfill_token_from_treasury',
        'instant_unstake_sol',
        'instant_unstake_token',
        'stake_sol',
        'stake_token',
        'unstake',
        'unstake_v2',
      ],
    }

    for (const baseDir of ['idl', 'python/synatra_client/idl', 'rust/idl']) {
      for (const [name, expectedIxs] of Object.entries(expectedSets)) {
        const idl = JSON.parse(fs.readFileSync(path.join(ROOT, baseDir, name), 'utf8'))
        expect(idl.address).toBeUndefined()
        expect(idl.instructions.map((ix) => ix.name).sort()).toEqual(expectedIxs)
      }
    }
  })

  test('root .npmrc enforces ignore-scripts=true and .github/workflows is absent (ADR-014, ADR-017)', () => {
    const npmrcPath = path.join(ROOT, '.npmrc')
    expect(fs.existsSync(npmrcPath)).toBe(true)
    const lines = fs
      .readFileSync(npmrcPath, 'utf8')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith('#') && !line.startsWith(';'))
    expect(lines).toContain('ignore-scripts=true')
    expect(lines).not.toContain('ignore-scripts=false')
    expect(fs.existsSync(path.join(ROOT, '.github', 'workflows'))).toBe(false)
  })
})
