import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { SYNATRA_API_URL as CORE_API_URL, SYNATRA_PROGRAM_ADDRESS } from '../src/core.js'
import { SYNATRA_API_URL as API_URL } from '../api.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8')

const JS_SOURCES = [
  'SynatraClient.js',
  'admin.js',
  'api.js',
  'src/core.js',
  'mcp/server.js',
  'mcp/tools.js',
  'scripts/generate-api-types.mjs',
  'scripts/sync-idls.mjs',
]

describe('protocol constants have one owner per language', () => {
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
