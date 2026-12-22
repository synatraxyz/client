#!/usr/bin/env node
// Fail-closed release publish gate for `synatra-client` (ADR-013 / ADR-014).
// Verifies a 2-of-2 hardware-key-signed `release-cert.json` + `release.sig`
// against packed release artifacts (`.tgz`, `.whl`, `.crate`) and enforces npm
// provenance before publishing the verified tarball.
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  REPO,
  collectClientArtifacts,
  sha256Hex,
  verifyReleaseCert,
} from './release-cert.mjs'

const DIST_TAG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/

/**
 * @param {string} targetPath
 * @param {string} label
 */
function assertRegularFile(targetPath, label) {
  if (!fs.existsSync(targetPath)) {
    throw new Error(`Missing required ${label} file: ${targetPath}`)
  }
  const stat = fs.lstatSync(targetPath)
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error(`Expected ${label} to be a regular file (not symlink): ${targetPath}`)
  }
}

/**
 * @param {readonly string[]} argv
 * @param {string} [defaultRoot]
 */
export function parsePublishArgs(
  argv,
  defaultRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
) {
  /** @type {{ root: string; cert: string | null; sig: string | null; authorities: string | null; artifactsDir: string | null; commit: string | null; tag: string | null; registry: string | null; dryRun: boolean }} */
  const opts = {
    root: defaultRoot,
    cert: null,
    sig: null,
    authorities: null,
    artifactsDir: null,
    commit: null,
    tag: null,
    registry: null,
    dryRun: false,
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    const next = argv[i + 1]
    const hasValue = typeof next === 'string' && next.length > 0 && !next.startsWith('--')
    if (arg === '--root' && hasValue) {
      opts.root = path.resolve(next)
      i++
    } else if (arg === '--cert' && hasValue) {
      opts.cert = path.resolve(next)
      i++
    } else if (arg === '--sig' && hasValue) {
      opts.sig = path.resolve(next)
      i++
    } else if (arg === '--authorities' && hasValue) {
      opts.authorities = path.resolve(next)
      i++
    } else if (arg === '--artifacts-dir' && hasValue) {
      opts.artifactsDir = path.resolve(next)
      i++
    } else if (arg === '--commit' && hasValue) {
      opts.commit = next
      i++
    } else if (arg === '--tag' && hasValue) {
      if (!DIST_TAG_RE.test(next)) {
        throw new Error(`Invalid npm dist-tag: ${next}`)
      }
      opts.tag = next
      i++
    } else if (arg === '--registry' && hasValue) {
      let parsed
      try {
        parsed = new URL(next)
      } catch {
        throw new Error(`Invalid registry URL: ${next}`)
      }
      if (parsed.protocol !== 'https:') {
        throw new Error(`Registry URL must use https://: ${next}`)
      }
      opts.registry = next
      i++
    } else if (arg === '--dry-run') {
      opts.dryRun = true
    } else {
      throw new Error(`Unknown or incomplete argument: ${String(arg)}`)
    }
  }
  return opts
}

/**
 * Verifies package.json provenance settings, 2-of-2 release certificate signatures,
 * all packed release artifacts (`.tgz`, `.whl`, `.crate`), version alignment, and
 * the exact npm tarball digest. Throws on any mismatch or policy failure.
 * @param {{ root: string; cert: string | null; sig: string | null; authorities: string | null; artifactsDir: string | null; commit: string | null; tag: string | null; registry: string | null; dryRun: boolean }} opts
 */
export function verifyAndPreparePublish(opts) {
  if (!opts.cert || !opts.sig || !opts.authorities || !opts.artifactsDir) {
    throw new Error(
      'Usage: publish-release.mjs --cert <path> --sig <path> --authorities <path> --artifacts-dir <dir> [--commit <sha>] [--tag <dist-tag>] [--registry <https-url>] [--root <dir>] [--dry-run]'
    )
  }

  const pkgPath = path.join(opts.root, 'package.json')
  assertRegularFile(pkgPath, 'package.json')
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'))
  if (pkg?.name !== 'synatra-client') {
    throw new Error(`Unexpected package name in package.json: ${String(pkg?.name)}`)
  }
  if (typeof pkg?.version !== 'string' || !pkg.version.trim()) {
    throw new Error('Missing package version in package.json.')
  }
  if (pkg?.publishConfig?.access !== 'public') {
    throw new Error('package.json publishConfig.access must be "public".')
  }
  if (pkg?.publishConfig?.provenance !== true) {
    throw new Error('package.json publishConfig.provenance must be true (ADR-014).')
  }

  assertRegularFile(opts.cert, 'release certificate')
  assertRegularFile(opts.sig, 'release signature bundle')
  assertRegularFile(opts.authorities, 'trusted authorities')

  const cert = JSON.parse(fs.readFileSync(opts.cert, 'utf8'))
  const sig = JSON.parse(fs.readFileSync(opts.sig, 'utf8'))
  const authorities = JSON.parse(fs.readFileSync(opts.authorities, 'utf8'))

  const actualArtifacts = collectClientArtifacts({
    artifactsDir: opts.artifactsDir,
    strictExtensions: true,
    requireAllPackages: true,
  })

  const res = verifyReleaseCert({
    cert,
    sig,
    authorities,
    expectedRepo: REPO,
    expectedCommit: opts.commit ?? undefined,
    actualArtifacts,
    requireAllPackages: true,
  })
  if (!res.ok) {
    throw new Error(`Release certificate verification failed:\n  - ${res.errors.join('\n  - ')}`)
  }

  const expectedVersion = pkg.version.trim()
  const certVersion = typeof cert.version === 'string' ? cert.version.trim() : ''
  if (certVersion !== expectedVersion && certVersion !== `v${expectedVersion}`) {
    throw new Error(
      `Release certificate version mismatch: package.json has ${expectedVersion}, cert has ${certVersion}.`
    )
  }

  const expectedTarballName = `${pkg.name}-${expectedVersion}.tgz`
  const tgzEntries = Object.keys(actualArtifacts).filter((k) => k.toLowerCase().endsWith('.tgz'))
  if (tgzEntries.length !== 1 || tgzEntries[0] !== expectedTarballName) {
    throw new Error(
      `Expected exactly one npm tarball named ${expectedTarballName} in artifacts dir, found: ${tgzEntries.join(', ') || '(none)'}.`
    )
  }

  const tarballPath = path.join(opts.artifactsDir, expectedTarballName)
  assertRegularFile(tarballPath, 'npm tarball')
  const tarballSha256 = sha256Hex(fs.readFileSync(tarballPath))
  if (tarballSha256 !== cert.artifact_sha256_map[expectedTarballName]) {
    throw new Error(`Tarball SHA-256 mismatch for ${expectedTarballName}.`)
  }

  const npmArgs = ['publish', tarballPath, '--access', 'public', '--provenance']
  if (opts.tag) {
    npmArgs.push('--tag', opts.tag)
  }
  if (opts.registry) {
    npmArgs.push('--registry', opts.registry)
  }

  return {
    version: expectedVersion,
    certSha256: res.certSha256,
    validSigners: res.validSigners,
    tarballName: expectedTarballName,
    tarballPath,
    tarballSha256,
    artifactCount: Object.keys(actualArtifacts).length,
    npmArgs,
  }
}

/**
 * @param {readonly string[]} argv
 */
export function runPublish(argv) {
  const opts = parsePublishArgs(argv)
  const plan = verifyAndPreparePublish(opts)
  if (opts.dryRun) {
    console.log(
      `DRY-RUN OK: verified ${plan.validSigners.length} signatures (${plan.validSigners.join(', ')}) for cert ${String(plan.certSha256)}; ready to run npm ${plan.npmArgs.join(' ')}`
    )
    return plan
  }
  execFileSync('npm', plan.npmArgs, { cwd: opts.root, stdio: 'inherit' })
  console.log(
    `PUBLISHED: ${plan.tarballName} (sha256=${plan.tarballSha256}, cert=${String(plan.certSha256)}).`
  )
  return plan
}

function isExecutedDirectly(metaUrl) {
  if (!process.argv[1]) return false
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(metaUrl))
  } catch {
    return false
  }
}

if (isExecutedDirectly(import.meta.url)) {
  try {
    runPublish(process.argv.slice(2))
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err))
    process.exitCode = 1
  }
}
