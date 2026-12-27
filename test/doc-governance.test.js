import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseConfigFromEnvAndArgs } from '../mcp/server.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')
const FORBIDDEN_TAG = 'sushicounter' + '/'
const SKIP_DIRS = new Set(['.git', 'node_modules', 'target', '.cargo-home', '.venv', '__pycache__', 'dist', 'build'])

function readUtf8(relPath) {
  return fs.readFileSync(path.join(ROOT, relPath), 'utf8')
}

function walkFiles(dir, { stopAtSubmodules = false } = {}) {
  if (!fs.existsSync(dir)) return []
  const out = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue
      if (stopAtSubmodules) {
        const dotGit = path.join(full, '.git')
        if (fs.existsSync(dotGit) && fs.lstatSync(dotGit).isFile()) continue
      }
      out.push(...walkFiles(full, { stopAtSubmodules }))
    } else if (entry.isFile()) {
      out.push(path.relative(ROOT, full).replace(/\\/g, '/'))
    }
  }
  return out.sort()
}

describe('Doc governance & repo invariants', () => {
  test('CLAUDE.md points strictly to @AGENTS.md and AGENTS.md is pruned within cap', () => {
    const claude = readUtf8('CLAUDE.md')
    expect(claude.trim()).toBe('@AGENTS.md')

    const agents = readUtf8('AGENTS.md')
    expect(agents).toMatch(/^Leader:\s*@counter$/m)
    expect(agents).toContain('synatraxyz/agents')
    expect(Buffer.byteLength(agents, 'utf8')).toBeLessThanOrEqual(1200)

    for (const banned of ['Lead agent:', 'MERGE_AUTHORITY:', FORBIDDEN_TAG]) {
      expect(agents).not.toContain(banned)
    }
  })

  test('forbidden governance docs and GitHub Actions workflows are absent', () => {
    for (const rel of [
      'ARCHITECTURE.md',
      'PROJECTS.md',
      'COMMUNICATION.md',
      'docs/AGENT_RULES.md',
      'docs/MCP-DESIGN.md',
      '.claude/skills',
      '.github/workflows',
    ]) {
      expect(fs.existsSync(path.join(ROOT, rel))).toBe(false)
    }
  })

  test('every relative link and cited skill/doc path across all *.md files exists', () => {
    const mdFiles = walkFiles(ROOT, { stopAtSubmodules: true }).filter((rel) => rel.endsWith('.md'))
    expect(mdFiles.length).toBeGreaterThan(0)

    let checkedLinks = 0
    for (const relMd of mdFiles) {
      const content = readUtf8(relMd)
      const mdDir = path.dirname(path.join(ROOT, relMd))

      for (const match of content.matchAll(/\[[^\]]+\]\(([^)#?\s]+)(?:[?#][^)\s]*)?\)/g)) {
        const target = match[1]
        if (/^(?:https?:\/\/|mailto:)/.test(target)) continue
        checkedLinks++
        const resolved = path.resolve(mdDir, target)
        expect(fs.existsSync(resolved)).toBe(true)
      }

      for (const match of content.matchAll(/`((?:\.claude\/skills|docs)\/[^`\s]+?\.md)`/g)) {
        checkedLinks++
        expect(fs.existsSync(path.join(ROOT, match[1]))).toBe(true)
      }
    }
    expect(checkedLinks).toBeGreaterThan(0)
  })

  test('.gitignore blocks local secrets/keypairs and npm package files isolate JS/TS artifacts', () => {
    const gitignoreLines = readUtf8('.gitignore')
      .split(/\r?\n/)
      .map((line) => line.trim())
    for (const pattern of [
      '.env',
      '.env.*',
      '!.env.example',
      '*.pem',
      'id.json',
      '*-keypair.json',
      'wallet*.json',
      '*.keypair',
      '*.key',
      'devnet-wallet.json',
      '*.tgz',
      'python/.venv/',
    ]) {
      expect(gitignoreLines).toContain(pattern)
    }

    const pkg = JSON.parse(readUtf8('package.json'))
    expect(Array.isArray(pkg.files)).toBe(true)
    for (const entry of pkg.files) {
      const clean = entry.replace(/\/+$/, '')
      expect(['python', 'rust', 'mcp', 'docs']).not.toContain(clean)
      expect(fs.existsSync(path.join(ROOT, entry))).toBe(true)
    }
  })

  test('Python files stay strictly confined to python/', () => {
    const pyFiles = walkFiles(ROOT, { stopAtSubmodules: true }).filter((rel) => rel.endsWith('.py'))
    expect(pyFiles.length).toBeGreaterThan(0)
    for (const rel of pyFiles) {
      expect(rel.startsWith('python/')).toBe(true)
    }
  })

  test('MCP server defaults to devnet + read-only and never imports/calls signing or broadcast APIs', () => {
    const defaults = parseConfigFromEnvAndArgs([], {})
    expect(defaults.rpcUrl).toBe('https://api.devnet.solana.com')
    expect(defaults.enableBuild).toBe(false)

    const mcpFiles = walkFiles(path.join(ROOT, 'mcp')).filter((rel) =>
      /\.(?:[cm]?js|ts)$/.test(rel)
    )
    expect(mcpFiles.length).toBeGreaterThanOrEqual(2)
    for (const rel of mcpFiles) {
      const src = readUtf8(rel)
      for (const forbidden of [
        'sendTransaction',
        'sendRawTransaction',
        'sendAndConfirm',
        'Keypair.fromSecretKey',
        'signTransaction',
        'signAllTransactions',
        'SynatraAdminClient',
        '.stake(',
        '.unstake(',
        '.zap(',
        'readFile',
      ]) {
        expect(src).not.toContain(forbidden)
      }
    }
  })

  test('offline Python and Rust codecs contain zero network, RPC, or signing imports', () => {
    const pyCodecFiles = walkFiles(path.join(ROOT, 'python', 'synatra_client')).filter((rel) =>
      rel.endsWith('.py')
    )
    const rsCodecFiles = walkFiles(path.join(ROOT, 'rust', 'src')).filter((rel) =>
      rel.endsWith('.rs')
    )
    expect(pyCodecFiles.length).toBeGreaterThan(0)
    expect(rsCodecFiles.length).toBeGreaterThan(0)

    const forbiddenPattern =
      /\b(urllib\d*|requests|httpx|aiohttp|http\.client|socket|reqwest|solana_client|std::net|tokio::net|hyper|ureq)\b/
    for (const rel of [...pyCodecFiles, ...rsCodecFiles]) {
      expect(readUtf8(rel)).not.toMatch(forbiddenPattern)
    }
  })

  test('zero @coral-xyz/anchor or buffer runtime imports exist in shipped JS/TS and prod dependencies (#53)', () => {
    const jsAndTypesFiles = walkFiles(ROOT, { stopAtSubmodules: true }).filter(
      (rel) =>
        (/\.(?:[cm]?js|d\.ts)$/.test(rel)) &&
        !rel.startsWith('test/') &&
        !rel.startsWith('python/') &&
        !rel.startsWith('rust/')
    )
    const anchorImportRe = /['"]@coral-xyz\/anchor['"]/
    const bufferImportRe = /(?:^|\n)\s*import\s+[^;\n]*['"]buffer['"]|require\(\s*['"]buffer['"]\s*\)/
    expect(jsAndTypesFiles.filter((rel) => anchorImportRe.test(readUtf8(rel)))).toEqual([])
    expect(jsAndTypesFiles.filter((rel) => bufferImportRe.test(readUtf8(rel)))).toEqual([])

    const pkg = JSON.parse(readUtf8('package.json'))
    expect(pkg.dependencies).not.toHaveProperty('@coral-xyz/anchor')
    expect(pkg.dependencies).not.toHaveProperty('buffer')
  })

  test('no non-test JS outside decodePoolAccountBytes calls account.pool.fetch or coder.accounts.decode("pool") (#83)', () => {
    const jsFiles = walkFiles(ROOT, { stopAtSubmodules: true }).filter(
      (rel) =>
        /\.(?:[cm]?js)$/.test(rel) &&
        !rel.startsWith('test/') &&
        !rel.startsWith('python/') &&
        !rel.startsWith('rust/')
    )
    expect(jsFiles.length).toBeGreaterThan(0)

    const forbiddenRe =
      /account\.pool\??\.fetch\s*\(|coder(?:\??\.accounts)?\??\.decode\s*\(\s*['"]pool['"]/
    const hits = []
    for (const rel of jsFiles) {
      let src = readUtf8(rel)
      if (rel === 'src/core.js') {
        // Strip the body of decodePoolAccountBytes so only outside code is scanned.
        const stripped = src.replace(
          /export function decodePoolAccountBytes\b[\s\S]*?\n\}/,
          'export function decodePoolAccountBytes() {}'
        )
        expect(stripped).not.toBe(src)
        src = stripped
      }
      if (forbiddenRe.test(src)) {
        hits.push(rel)
      }
    }
    expect(hits).toEqual([])
  })

  test('canonical deployed/latest IDLs and rust/src/ rustdoc have accurate target claims (#86)', () => {
    const deployedIdl = JSON.parse(readUtf8('idl/deployed.json'))
    const latestIdl = JSON.parse(readUtf8('idl/latest.json'))
    const deployedPublicIdl = JSON.parse(readUtf8('idl/deployed-public.json'))
    const latestPublicIdl = JSON.parse(readUtf8('idl/latest-public.json'))

    expect((deployedPublicIdl.instructions || []).map((ix) => ix.name)).toEqual([
      'stake_sol',
      'stake_token',
      'unstake',
    ])
    expect((latestPublicIdl.instructions || []).map((ix) => ix.name)).toEqual([
      'stake_sol',
      'stake_token',
      'unstake',
    ])

    const deployedInstructions = new Set(
      (deployedIdl.instructions || []).map((ix) => ix.name).filter(Boolean)
    )
    const latestInstructions = new Set(
      (latestIdl.instructions || []).map((ix) => ix.name).filter(Boolean)
    )
    expect(deployedInstructions.size).toBe(20)
    expect(latestInstructions.size).toBe(20)

    const sharedInstructions = [...deployedInstructions].filter((name) =>
      latestInstructions.has(name)
    )
    const deployedOnlyInstructions = [...deployedInstructions].filter(
      (name) => !latestInstructions.has(name)
    )
    const latestOnlyInstructions = [...latestInstructions].filter(
      (name) => !deployedInstructions.has(name)
    )

    const rustFiles = walkFiles(path.join(ROOT, 'rust', 'src')).filter((rel) => rel.endsWith('.rs'))
    expect(rustFiles.length).toBeGreaterThan(0)

    const offending = []

    for (const rel of rustFiles) {
      const lines = readUtf8(rel).split(/\r?\n/)
      let block = []
      let targetFn = ''
      const flush = () => {
        if (block.length === 0) return
        const text = block.join('\n')
        // Match the function signature immediately following the doc block so option-specific
        // sub-variants (like `*_from_treasury_*` or `*_as_admin_*`) are distinguished from base instructions.
        const exactDeployedOnly = deployedOnlyInstructions.some(
          (name) => targetFn === name || targetFn === `${name}_with_config`
        )
        const exactLatestOnly = latestOnlyInstructions.some(
          (name) => targetFn === name || targetFn === `${name}_with_config`
        )
        const exactSharedBase = sharedInstructions.some(
          (name) => targetFn === name || targetFn === `${name}_with_config`
        )
        if (
          exactDeployedOnly &&
          text.includes('UnsupportedInstruction') &&
          /IdlTarget::Deployed/.test(text)
        ) {
          offending.push(
            `${rel}:${targetFn}: deployed-only instruction wrongly claims UnsupportedInstruction on Deployed`
          )
        }
        if (
          exactLatestOnly &&
          text.includes('UnsupportedInstruction') &&
          /IdlTarget::Latest/.test(text)
        ) {
          offending.push(
            `${rel}:${targetFn}: latest-only instruction wrongly claims UnsupportedInstruction on Latest`
          )
        }
        if (
          exactSharedBase &&
          !text.includes('allow_public_pool_creation') &&
          !text.includes('nonce != 0') &&
          !text.includes('count != 0') &&
          text.includes('UnsupportedInstruction')
        ) {
          offending.push(
            `${rel}:${targetFn}: shared base instruction wrongly claims unconditional UnsupportedInstruction`
          )
        }
        block = []
        targetFn = ''
      }
      for (const line of lines) {
        const trimmed = line.trimStart()
        if (trimmed.startsWith('///') || trimmed.startsWith('//!')) {
          block.push(trimmed.slice(3))
        } else if (trimmed.startsWith('#[')) {
          continue
        } else {
          const fnMatch = /^(?:pub(?:\([^)]*\))?\s+)?(?:const\s+)?fn\s+([a-z0-9_]+)/.exec(trimmed)
          if (fnMatch) targetFn = fnMatch[1]
          flush()
        }
      }
      flush()
    }
    expect(offending).toEqual([])
  })
})
