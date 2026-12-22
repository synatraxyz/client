import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  MAX_SCHEMA_DEPTH,
  generateApiDts,
  parseGenerateArgs,
  schemaToTs,
} from '../scripts/generate-api-types.mjs'
import { parseSyncArgs, syncIdls } from '../scripts/sync-idls.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')

function makeTempSymlinkDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'synatra-symlink-'))
  const linkPath = path.join(dir, 'client-link')
  fs.symlinkSync(ROOT, linkPath, 'dir')
  return { dir, linkPath }
}

describe('CLI symlinks and build script hardening (#44)', () => {
  test('all 5 CLI entrypoints execute when invoked via directory and file symlinks', () => {
    const { dir, linkPath } = makeTempSymlinkDir()
    try {
      const syncOut = execFileSync(
        process.execPath,
        [path.join(linkPath, 'scripts/sync-idls.mjs'), '--check'],
        { encoding: 'utf8' }
      )
      expect(syncOut).toContain('IDL sync check passed')

      const apiOut = execFileSync(
        process.execPath,
        [path.join(linkPath, 'scripts/generate-api-types.mjs'), '--check'],
        { encoding: 'utf8' }
      )
      expect(apiOut).toContain('API types check passed')

      const typecheckOut = execFileSync(
        process.execPath,
        [path.join(linkPath, 'scripts/typecheck.mjs')],
        { encoding: 'utf8' }
      )
      expect(typecheckOut).toContain('Typecheck passed')

      const vectorsOut = execFileSync(
        process.execPath,
        [path.join(linkPath, 'test/vectors.js'), '--check'],
        { encoding: 'utf8' }
      )
      expect(vectorsOut).toContain('Vectors check passed')

      const releaseCertRes = spawnSync(
        process.execPath,
        [path.join(linkPath, 'scripts/release-cert.mjs'), 'build', '--unknown-flag'],
        { encoding: 'utf8' }
      )
      expect(releaseCertRes.status).not.toBe(0)
      expect(releaseCertRes.stderr).toContain('Unknown or incomplete argument')

      // Direct symlink to mcp/server.js handles JSON-RPC initialize over stdio
      const mcpBinLink = path.join(dir, 'synatra-mcp.js')
      fs.symlinkSync(path.join(ROOT, 'mcp/server.js'), mcpBinLink)
      const mcpRes = spawnSync(process.execPath, [mcpBinLink], {
        input: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\n',
        encoding: 'utf8',
      })
      expect(mcpRes.status).toBe(0)
      expect(mcpRes.stderr).toContain('[synatra-client-mcp] ready')
      const reply = JSON.parse(mcpRes.stdout.trim())
      expect(reply.id).toBe(1)
      expect(reply.result.serverInfo.name).toBe('synatra-client-mcp')
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  test('CLI scripts reject unknown flags and malformed --spec arguments without modifying files', () => {
    const beforeDts = fs.readFileSync(path.join(ROOT, 'types/api.d.ts'), 'utf8')

    for (const [script, args] of [
      ['scripts/sync-idls.mjs', ['--chek']],
      ['scripts/sync-idls.mjs', ['extra-pos']],
      ['scripts/generate-api-types.mjs', ['--chek']],
      ['scripts/generate-api-types.mjs', ['--spec']],
      ['scripts/generate-api-types.mjs', ['--spec', '--check']],
      ['scripts/generate-api-types.mjs', ['--spec=']],
      ['test/vectors.js', ['--chek']],
      ['mcp/server.js', ['--unknown-flag']],
    ]) {
      const res = spawnSync(process.execPath, [path.join(ROOT, script), ...args], {
        encoding: 'utf8',
      })
      expect(res.status).not.toBe(0)
      expect(res.stderr.length).toBeGreaterThan(0)
    }

    expect(fs.readFileSync(path.join(ROOT, 'types/api.d.ts'), 'utf8')).toBe(beforeDts)
    expect(() => parseSyncArgs(['--chek'])).toThrow(/Unknown CLI argument/)
    expect(() => parseGenerateArgs(['--spec'])).toThrow(/Missing value for --spec/)
    expect(() => parseGenerateArgs(['--chek'])).toThrow(/Unknown or unexpected argument/)
  })

  test('generate-api-types.mjs validates $ref, schema names, allOf unions, key sorting, depth, and missing schemas', () => {
    const baseSpec = JSON.parse(
      fs.readFileSync(path.join(ROOT, 'openapi/synatra-api.json'), 'utf8')
    )

    // Missing or empty components.schemas throws instead of wiping types
    expect(() => generateApiDts({ ...baseSpec, components: {} })).toThrow(/components\.schemas/)
    expect(() => generateApiDts({ ...baseSpec, components: { schemas: {} } })).toThrow(
      /components\.schemas/
    )

    // Invalid schema name or $ref identifier rejected before interpolation
    expect(() =>
      generateApiDts({
        ...baseSpec,
        components: { schemas: { 'Bad-Name': { type: 'string' } } },
      })
    ).toThrow(/Invalid OpenAPI schema name/)
    expect(() =>
      schemaToTs({ $ref: '#/components/schemas/Foo; process.exit(1)' }, 0, {
        knownSchemas: new Set(['Foo']),
      })
    ).toThrow(/Invalid \$ref target/)

    // Unresolved $ref rejected
    expect(() =>
      schemaToTs({ $ref: '#/components/schemas/MissingType' }, 0, {
        knownSchemas: new Set(['Pool']),
      })
    ).toThrow(/Unresolved \$ref target/)

    // Union operands inside allOf are parenthesized, while object properties are sorted deterministically
    const renderedAllOf = schemaToTs({
      allOf: [
        { oneOf: [{ type: 'string' }, { type: 'number' }] },
        {
          type: 'object',
          required: ['z', 'a'],
          properties: {
            z: { oneOf: [{ type: 'string' }, { type: 'null' }] },
            a: { type: 'boolean' },
          },
        },
      ],
    })
    expect(renderedAllOf).toBe('(string | number) & {\n  a: boolean;\n  z: string | null;\n}')

    // Cyclic schema / depth > MAX_SCHEMA_DEPTH throws cleanly
    const cyclic = { type: 'array' }
    cyclic.items = cyclic
    expect(() => schemaToTs(cyclic)).toThrow(
      new RegExp(`maximum recursion depth \\(${MAX_SCHEMA_DEPTH}\\)`)
    )

    // Unsupported routes, non-GET operations, and security schemes fail closed
    const withUnlistedPath = structuredClone(baseSpec)
    withUnlistedPath.paths['/unsupported/data'] = {
      get: { responses: { 200: { description: 'ok', content: { 'application/json': { schema: { type: 'object' } } } } } },
    }
    expect(() => generateApiDts(withUnlistedPath)).toThrow(/unsupported route/)

    const withPostMethod = structuredClone(baseSpec)
    withPostMethod.paths['/pools'] = { ...withPostMethod.paths['/pools'], post: { responses: { 200: { description: 'ok' } } } }
    expect(() => generateApiDts(withPostMethod)).toThrow(/must not expose POST/)

    const withSecurityScheme = structuredClone(baseSpec)
    withSecurityScheme.components.securitySchemes = { apiKeyAuth: { type: 'apiKey', in: 'header', name: 'X-Key' } }
    expect(() => generateApiDts(withSecurityScheme)).toThrow(/securitySchemes/)

    const withRouteSecurity = structuredClone(baseSpec)
    withRouteSecurity.paths['/pools'] = {
      ...withRouteSecurity.paths['/pools'],
      get: { ...withRouteSecurity.paths['/pools'].get, security: [{ apiKeyAuth: [] }] },
    }
    expect(() => generateApiDts(withRouteSecurity)).toThrow(/must not require security/)
  })

  test('syncIdls reads all canonical sources before writing any destination (no partial writes)', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'synatra-sync-atomic-'))
    try {
      fs.mkdirSync(path.join(tmp, 'idl'), { recursive: true })
      fs.mkdirSync(path.join(tmp, 'python/synatra_client/idl'), { recursive: true })
      fs.mkdirSync(path.join(tmp, 'rust/idl'), { recursive: true })

      // Write 3 of 4 canonical IDLs and omit latest-public.json + synatra-idl.json
      fs.writeFileSync(path.join(tmp, 'idl/deployed.json'), '{"new":true}\n')
      fs.writeFileSync(path.join(tmp, 'idl/deployed-public.json'), '{"new":true}\n')
      fs.writeFileSync(path.join(tmp, 'idl/latest.json'), '{"new":true}\n')

      const sentinel = '{"existing":"untouched"}\n'
      const pyDeployed = path.join(tmp, 'python/synatra_client/idl/deployed.json')
      fs.writeFileSync(pyDeployed, sentinel)

      expect(() => syncIdls({ check: false, rootDir: tmp })).toThrow()
      expect(fs.readFileSync(pyDeployed, 'utf8')).toBe(sentinel)
      expect(fs.existsSync(path.join(tmp, 'rust/idl/deployed.json'))).toBe(false)
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })
})
