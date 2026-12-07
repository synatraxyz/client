import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { SYNATRA_API_URL as CORE_API_URL, SYNATRA_PROGRAM_ADDRESS } from '../src/core.js'
import { SYNATRA_API_URL as API_URL } from '../api.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8')
const SKIP_DIRS = new Set(['.git', 'node_modules', 'test', 'rust', 'python', 'coverage', '.venv'])

function walkJsSources(dir) {
  const out = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue
      out.push(...walkJsSources(full))
    } else if (entry.isFile() && /\.(?:c|m)?js$/.test(entry.name)) {
      out.push(path.relative(ROOT, full).replace(/\\/g, '/'))
    }
  }
  return out.sort()
}

const JS_SOURCES = walkJsSources(ROOT)

describe('protocol constants have one owner per language', () => {
  test('walks all non-test JS source files in the repository', () => {
    expect(JS_SOURCES.length).toBeGreaterThanOrEqual(8)
    expect(JS_SOURCES).toContain('api.js')
    expect(JS_SOURCES).toContain('src/core.js')
    expect(JS_SOURCES).toContain('SynatraClient.js')
    expect(JS_SOURCES).toContain('admin.js')
    expect(JS_SOURCES).toContain('mcp/server.js')
    expect(JS_SOURCES).toContain('mcp/tools.js')
    expect(JS_SOURCES).toContain('scripts/generate-api-types.mjs')
    expect(JS_SOURCES).toContain('scripts/sync-idls.mjs')
  })

  test('the API URL literal is defined once, in api.js, and the SDK re-exports it', () => {
    expect(CORE_API_URL).toBe(API_URL)
    const owners = JS_SOURCES.filter((rel) => read(rel).includes(API_URL))
    expect(owners).toEqual(['api.js'])
  })

  test('the program address literal is defined once in JS, in src/core.js', () => {
    const owners = JS_SOURCES.filter((rel) => read(rel).includes(SYNATRA_PROGRAM_ADDRESS))
    expect(owners).toEqual(['src/core.js'])
  })

  test('Python, Rust and the README default to the same program address as JS', () => {
    const python = read('python/synatra_client/client.py').match(
      /^DEFAULT_PROGRAM_ID = Pubkey\('([1-9A-HJ-NP-Za-km-z]+)'\)$/m
    )?.[1]
    const rust = read('rust/src/lib.rs').match(
      /^pub const DEFAULT_PROGRAM_ID: &str = "([1-9A-HJ-NP-Za-km-z]+)";$/m
    )?.[1]
    expect(python).toBe(SYNATRA_PROGRAM_ADDRESS)
    expect(rust).toBe(SYNATRA_PROGRAM_ADDRESS)
    expect(read('README.md')).toContain(`\`${SYNATRA_PROGRAM_ADDRESS}\``)
  })
})
