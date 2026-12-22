#!/usr/bin/env node
// Builds and verifies 2-of-2 hardware-key-signed release certificates
// (`synatra-release-cert-v1`) covering source-tree JS/Python/Rust artifacts and
// packaged npm tarball, Python wheel, and Rust crate checksum maps.
import { execFileSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const REPO = 'synatraxyz/client'
export const DOMAIN_SEPARATOR = 'synatra-release-cert-v1'
export const SUPPORTED_SIG_ALGS = Object.freeze(
  /** @type {const} */ (['ecdsa-p384-sha384', 'ed25519', 'sk-ssh-ed25519@openssh.com'])
)
export const ALLOWED_ARTIFACT_EXTENSIONS = Object.freeze(
  /** @type {const} */ (['.tgz', '.whl', '.crate', '.tar.gz'])
)
export const CLIENT_SOURCE_FILES = Object.freeze(
  /** @type {const} */ ([
    'package.json',
    'SynatraClient.js',
    'admin.js',
    'api.js',
    'ws.js',
    'synatra-idl.json',
  ])
)
export const CLIENT_SOURCE_DIRS = Object.freeze(
  /** @type {const} */ ([
    'src',
    'types',
    'idl',
    'openapi',
    'mcp',
    'python/synatra_client',
    'rust/src',
    'rust/idl',
  ])
)

/** @typedef {(typeof SUPPORTED_SIG_ALGS)[number]} SigAlg */
/** @typedef {{ schema_version: 1; domain_separator: typeof DOMAIN_SEPARATOR; repo: string; version: string; git_commit_sha: string; issued_at: string; artifact_sha256_map: Record<string, string> }} ReleaseCert */
/** @typedef {{ signer_id: string; sig_alg: string; signature: string }} ReleaseSignatureEntry */
/** @typedef {{ cert_sha256: string; signatures: ReleaseSignatureEntry[] }} ReleaseSigBundle */
/** @typedef {{ id: string; sig_alg: string; public_key: string }} TrustedSigner */
/** @typedef {{ min_signatures: number; signers: TrustedSigner[] }} ReleaseAuthorities */

const EXCLUDED_META_FILES = new Set(['SHA256SUMS.txt', 'release-cert.json', 'release.sig'])
const FORBIDDEN_MAP_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const COMMIT_SHA_RE = /^[0-9a-f]{40}$/i
const SHA256_HEX_RE = /^[0-9a-f]{64}$/
const SHA256SUMS_LINE_RE = /^([0-9a-f]{64})\s+\*?(.+)$/
const BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * @param {unknown} alg
 * @returns {alg is SigAlg}
 */
function isSupportedSigAlg(alg) {
  return (
    typeof alg === 'string' &&
    SUPPORTED_SIG_ALGS.includes(/** @type {SigAlg} */ (alg))
  )
}

/**
 * @param {string} filename
 * @returns {boolean}
 */
function hasAllowedArtifactExtension(filename) {
  const lower = filename.toLowerCase()
  return ALLOWED_ARTIFACT_EXTENSIONS.some((ext) => lower.endsWith(ext))
}

/**
 * @param {Buffer | Uint8Array | string} bytes
 * @returns {string}
 */
export function sha256Hex(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex')
}

/**
 * @param {unknown} value
 * @returns {unknown}
 */
function stableSortValue(value) {
  if (Array.isArray(value)) return value.map(stableSortValue)
  if (isRecord(value)) {
    /** @type {Record<string, unknown>} */
    const out = Object.create(null)
    for (const key of Object.keys(value).sort()) {
      out[key] = stableSortValue(value[key])
    }
    return out
  }
  return value
}

/**
 * Ensures all three SDK package formats (`.tgz`, `.whl`, `.crate`) are present.
 * @param {readonly string[]} keys
 */
export function assertRequiredPackageTypes(keys) {
  const lowerKeys = keys.map((k) => k.toLowerCase())
  const missing = []
  if (!lowerKeys.some((k) => k.endsWith('.tgz'))) missing.push('.tgz (npm tarball)')
  if (!lowerKeys.some((k) => k.endsWith('.whl'))) missing.push('.whl (Python wheel)')
  if (!lowerKeys.some((k) => k.endsWith('.crate'))) missing.push('.crate (Rust crate)')
  if (missing.length > 0) {
    throw new Error(`Missing required package artifact types: ${missing.join(', ')}.`)
  }
}

/**
 * Returns deterministic canonical UTF-8 JSON bytes for `synatra-release-cert-v1`.
 * @param {unknown} cert
 * @returns {Buffer}
 */
export function canonicalizeReleaseCert(cert) {
  if (!isRecord(cert)) {
    throw new Error('Release certificate must be a plain object.')
  }
  const payload = {
    schema_version: cert.schema_version,
    domain_separator: cert.domain_separator,
    repo: cert.repo,
    version: cert.version,
    git_commit_sha: cert.git_commit_sha,
    issued_at: cert.issued_at,
    artifact_sha256_map: cert.artifact_sha256_map,
  }
  return Buffer.from(JSON.stringify(stableSortValue(payload)), 'utf8')
}

/**
 * @param {string} dir
 * @param {string} baseDir
 * @param {{ skipPycache?: boolean }} [options]
 * @returns {string[]}
 */
function walkRegularFilesNoSymlinks(dir, baseDir, { skipPycache = false } = {}) {
  /** @type {string[]} */
  const out = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    const rel = path.relative(baseDir, full).replace(/\\/g, '/')
    if (entry.isSymbolicLink()) {
      throw new Error(`Refusing symlink in artifact tree: ${rel}`)
    }
    if (entry.isDirectory()) {
      if (skipPycache && entry.name === '__pycache__') continue
      out.push(...walkRegularFilesNoSymlinks(full, baseDir, { skipPycache }))
    } else if (entry.isFile()) {
      if (skipPycache && (entry.name.endsWith('.pyc') || entry.name.endsWith('.pyo'))) continue
      out.push(rel)
    } else {
      throw new Error(`Unsupported filesystem entry in artifact tree: ${rel}`)
    }
  }
  return out.sort()
}

/**
 * @param {string} targetPath
 * @param {string} label
 */
function assertRegularDir(targetPath, label) {
  if (!fs.existsSync(targetPath)) {
    throw new Error(`Missing required ${label} directory: ${targetPath}`)
  }
  const stat = fs.lstatSync(targetPath)
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`Expected ${label} to be a real directory (not symlink): ${targetPath}`)
  }
}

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
 * Deterministically collects SHA-256 digests for all JS, Python, and Rust source artifacts
 * under a `synatraxyz/client` checkout (`package.json`, `SynatraClient.js`, `admin.js`,
 * `api.js`, `ws.js`, `synatra-idl.json`, `src/`, `types/`, `idl/`, `openapi/`, `mcp/`,
 * `python/synatra_client/`, `rust/src/`, `rust/idl/`). Fails closed on missing files/dirs
 * or symlinks.
 * @param {string} rootDir
 * @returns {Record<string, string>}
 */
export function collectClientSourceArtifacts(rootDir) {
  if (typeof rootDir !== 'string' || !rootDir.trim()) {
    throw new Error('rootDir must be a non-empty directory path.')
  }
  const resolvedRoot = path.resolve(rootDir)
  assertRegularDir(resolvedRoot, 'client root')

  /** @type {Record<string, string>} */
  const artifacts = {}

  for (const relFile of CLIENT_SOURCE_FILES) {
    const full = path.join(resolvedRoot, relFile)
    assertRegularFile(full, relFile)
    artifacts[relFile] = sha256Hex(fs.readFileSync(full))
  }

  for (const relDir of CLIENT_SOURCE_DIRS) {
    const fullDir = path.join(resolvedRoot, relDir)
    assertRegularDir(fullDir, relDir)
    const skipPycache = relDir === 'python/synatra_client'
    const files = walkRegularFilesNoSymlinks(fullDir, fullDir, { skipPycache })
    if (files.length === 0) {
      throw new Error(`Required artifact directory contains zero files: ${relDir}`)
    }
    for (const rel of files) {
      if (EXCLUDED_META_FILES.has(rel)) continue
      artifacts[`${relDir}/${rel}`] = sha256Hex(fs.readFileSync(path.join(fullDir, rel)))
    }
  }

  /** @type {Record<string, string>} */
  const sorted = {}
  for (const key of Object.keys(artifacts).sort()) {
    const hash = artifacts[key]
    if (hash !== undefined) sorted[key] = hash
  }
  return sorted
}

/**
 * Parses an offline checksum map in either JSON object format (`{ "<artifact>": "<sha256>" }`)
 * or `SHA256SUMS.txt` format (`<sha256>  <artifact>`). Fails closed on malformed entries,
 * duplicate keys, invalid SHA-256 digests, or empty maps.
 * @param {string} raw
 * @returns {Record<string, string>}
 */
export function parseChecksumMap(raw) {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new Error('Checksum map input must be a non-empty string.')
  }
  const trimmed = raw.trim()
  /** @type {Record<string, string>} */
  const map = {}

  if (trimmed.startsWith('{')) {
    /** @type {unknown} */
    const parsed = JSON.parse(trimmed)
    if (!isRecord(parsed)) {
      throw new Error('JSON checksum map must be a plain object.')
    }
    for (const [key, val] of Object.entries(parsed)) {
      if (!key || FORBIDDEN_MAP_KEYS.has(key)) {
        throw new Error(`Invalid artifact name in checksum map: ${String(key)}`)
      }
      if (typeof val !== 'string' || !SHA256_HEX_RE.test(val)) {
        throw new Error(`Invalid SHA-256 hex digest in checksum map for ${key}: ${String(val)}`)
      }
      map[key] = val
    }
  } else {
    for (const rawLine of trimmed.split(/\r?\n/)) {
      const line = rawLine.trim()
      if (!line) continue
      const match = SHA256SUMS_LINE_RE.exec(line)
      if (!match) {
        throw new Error(`Malformed SHA256SUMS line: ${line}`)
      }
      const digest = match[1]
      const name = match[2].trim()
      if (!name || FORBIDDEN_MAP_KEYS.has(name)) {
        throw new Error(`Invalid artifact filename in SHA256SUMS: ${name}`)
      }
      if (Object.hasOwn(map, name)) {
        throw new Error(`Duplicate artifact filename in SHA256SUMS: ${name}`)
      }
      map[name] = digest
    }
  }

  const keys = Object.keys(map).sort()
  if (keys.length === 0) {
    throw new Error('Checksum map must contain at least one artifact entry.')
  }
  /** @type {Record<string, string>} */
  const sorted = {}
  for (const key of keys) {
    sorted[key] = map[key]
  }
  return sorted
}

/**
 * Collects SHA-256 digests for release artifacts from a package directory, explicit file list,
 * or repository source root (`rootDir`). Fails closed on missing inputs, symlinks, duplicate
 * names, disallowed extensions, or missing package types when `requireAllPackages` is true.
 * @param {{ rootDir?: string; artifactsDir?: string; artifactFiles?: string[]; strictExtensions?: boolean; requireAllPackages?: boolean }} input
 * @returns {Record<string, string>}
 */
export function collectClientArtifacts({
  rootDir,
  artifactsDir,
  artifactFiles,
  strictExtensions = false,
  requireAllPackages = false,
} = {}) {
  const hasRoot = typeof rootDir === 'string' && rootDir.length > 0
  const hasDir = typeof artifactsDir === 'string' && artifactsDir.length > 0
  const hasFiles = Array.isArray(artifactFiles) && artifactFiles.length > 0
  const sourceCount = Number(hasRoot) + Number(hasDir) + Number(hasFiles)
  if (sourceCount !== 1) {
    throw new Error('Specify either artifactsDir, artifactFiles, or rootDir (exactly one).')
  }
  if (hasRoot) {
    if (requireAllPackages) {
      throw new Error('requireAllPackages cannot be combined with rootDir source-tree collection.')
    }
    return collectClientSourceArtifacts(/** @type {string} */ (rootDir))
  }

  /** @type {Record<string, string>} */
  const artifacts = {}

  if (hasDir) {
    const resolvedDir = path.resolve(artifactsDir)
    assertRegularDir(resolvedDir, 'artifacts')
    for (const rel of walkRegularFilesNoSymlinks(resolvedDir, resolvedDir)) {
      if (EXCLUDED_META_FILES.has(rel)) continue
      if (strictExtensions && !hasAllowedArtifactExtension(rel)) {
        throw new Error(
          `Disallowed release artifact extension for ${rel}; expected one of ${ALLOWED_ARTIFACT_EXTENSIONS.join(', ')}.`
        )
      }
      artifacts[rel] = sha256Hex(fs.readFileSync(path.join(resolvedDir, rel)))
    }
  } else {
    for (const rawFile of /** @type {string[]} */ (artifactFiles)) {
      if (typeof rawFile !== 'string' || !rawFile.trim()) {
        throw new Error('Artifact file path must be a non-empty string.')
      }
      const full = path.resolve(rawFile)
      if (!fs.existsSync(full)) {
        throw new Error(`Missing artifact file: ${full}`)
      }
      const stat = fs.lstatSync(full)
      if (stat.isSymbolicLink() || !stat.isFile()) {
        throw new Error(`Refusing symlink or non-regular artifact file: ${full}`)
      }
      const key = path.basename(full)
      if (!key || FORBIDDEN_MAP_KEYS.has(key)) {
        throw new Error(`Invalid artifact filename: ${key}`)
      }
      if (Object.hasOwn(artifacts, key)) {
        throw new Error(`Duplicate artifact filename: ${key}`)
      }
      if (strictExtensions && !hasAllowedArtifactExtension(key)) {
        throw new Error(
          `Disallowed release artifact extension for ${key}; expected one of ${ALLOWED_ARTIFACT_EXTENSIONS.join(', ')}.`
        )
      }
      artifacts[key] = sha256Hex(fs.readFileSync(full))
    }
  }

  const keys = Object.keys(artifacts).sort()
  if (keys.length === 0) {
    throw new Error('Cannot collect release certificate with zero artifacts.')
  }
  if (requireAllPackages) {
    assertRequiredPackageTypes(keys)
  }

  /** @type {Record<string, string>} */
  const sorted = {}
  for (const key of keys) {
    const hash = artifacts[key]
    if (hash !== undefined) sorted[key] = hash
  }
  return sorted
}

/**
 * Builds an unsigned `synatra-release-cert-v1` object for `synatraxyz/client`.
 * Requires explicit `issuedAt` to keep certificate construction deterministic.
 * @param {{ rootDir?: string; artifactsDir?: string; artifactFiles?: string[]; repo?: string; version: string; gitCommitSha: string; issuedAt: string; requireAllPackages?: boolean }} input
 * @returns {ReleaseCert}
 */
export function buildReleaseCert({
  rootDir,
  artifactsDir,
  artifactFiles,
  repo = REPO,
  version,
  gitCommitSha,
  issuedAt,
  requireAllPackages = false,
}) {
  if (typeof repo !== 'string' || !repo.trim()) {
    throw new Error('Release certificate requires a non-empty repo string.')
  }
  if (typeof version !== 'string' || !version.trim()) {
    throw new Error('Release certificate requires a non-empty version string.')
  }
  if (typeof gitCommitSha !== 'string' || !COMMIT_SHA_RE.test(gitCommitSha)) {
    throw new Error('Release certificate requires a full 40-char git_commit_sha.')
  }
  if (typeof issuedAt !== 'string' || !Number.isFinite(Date.parse(issuedAt))) {
    throw new Error('Release certificate requires a valid ISO issued_at timestamp.')
  }
  const artifact_sha256_map = collectClientArtifacts({
    rootDir,
    artifactsDir,
    artifactFiles,
    strictExtensions: !rootDir,
    requireAllPackages,
  })
  return {
    schema_version: 1,
    domain_separator: DOMAIN_SEPARATOR,
    repo,
    version,
    git_commit_sha: gitCommitSha.toLowerCase(),
    issued_at: issuedAt,
    artifact_sha256_map,
  }
}

/**
 * @param {string} raw
 * @returns {Buffer | null}
 */
function decodeStrictBase64(raw) {
  const trimmed = raw.trim()
  if (!trimmed || !BASE64_RE.test(trimmed)) return null
  const buf = Buffer.from(trimmed, 'base64')
  return buf.length > 0 ? buf : null
}

/**
 * @param {SigAlg} alg
 * @param {string} publicKey
 * @returns {string}
 */
function normalizePublicKey(alg, publicKey) {
  const trimmed = publicKey.trim()
  switch (alg) {
    case 'ecdsa-p384-sha384':
    case 'ed25519': {
      try {
        return `${alg}:${crypto.createPublicKey(trimmed).export({ type: 'spki', format: 'der' }).toString('hex')}`
      } catch {
        return `${alg}:${trimmed}`
      }
    }
    case 'sk-ssh-ed25519@openssh.com': {
      const parts = trimmed.split(/\s+/)
      if (parts.length < 2) return trimmed
      return `${parts[0]} ${parts[1]}`
    }
  }
}

/**
 * Verifies a single hardware-key signature over `payloadBytes`.
 * @param {{ alg: string; publicKey: string; signature: string; payloadBytes: Buffer; signerId?: string; namespace?: string }} input
 * @returns {boolean}
 */
export function verifySignature({
  alg,
  publicKey,
  signature,
  payloadBytes,
  signerId,
  namespace = DOMAIN_SEPARATOR,
}) {
  if (!isSupportedSigAlg(alg)) return false
  if (typeof publicKey !== 'string' || !publicKey.trim()) return false
  if (typeof signature !== 'string' || !signature.trim()) return false

  try {
    switch (alg) {
      case 'ecdsa-p384-sha384': {
        const keyObj = crypto.createPublicKey(publicKey)
        if (keyObj.asymmetricKeyType !== 'ec') return false
        if (keyObj.asymmetricKeyDetails?.namedCurve !== 'secp384r1') return false
        const sigBuf = decodeStrictBase64(signature)
        if (!sigBuf) return false
        return crypto.verify('sha384', payloadBytes, keyObj, sigBuf)
      }
      case 'ed25519': {
        const keyObj = crypto.createPublicKey(publicKey)
        if (keyObj.asymmetricKeyType !== 'ed25519') return false
        const sigBuf = decodeStrictBase64(signature)
        if (!sigBuf) return false
        return crypto.verify(null, payloadBytes, keyObj, sigBuf)
      }
      case 'sk-ssh-ed25519@openssh.com': {
        if (typeof signerId !== 'string' || !signerId || /\s/.test(signerId)) return false
        const trimmedKey = publicKey.trim()
        if (!trimmedKey.startsWith('sk-ssh-ed25519@openssh.com ') || /[\r\n]/.test(trimmedKey)) {
          return false
        }
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'client-ssh-verify-'))
        try {
          const allowedPath = path.join(tmpDir, 'allowed_signers')
          const sigPath = path.join(tmpDir, 'payload.sig')
          fs.writeFileSync(allowedPath, `${signerId} ${trimmedKey}\n`, 'utf8')
          fs.writeFileSync(sigPath, signature, 'utf8')
          execFileSync(
            'ssh-keygen',
            ['-Y', 'verify', '-f', allowedPath, '-I', signerId, '-n', namespace, '-s', sigPath],
            { input: payloadBytes, stdio: ['pipe', 'ignore', 'ignore'] }
          )
          return true
        } finally {
          fs.rmSync(tmpDir, { recursive: true, force: true })
        }
      }
    }
  } catch {
    return false
  }
}

/**
 * Verifies a `synatra-release-cert-v1` certificate, signature bundle, signer policy,
 * and optional on-disk artifact map. Enforces at least 2 distinct trusted keys (ADR-013).
 * @param {{ cert: unknown; sig: unknown; authorities: unknown; expectedRepo?: string; expectedCommit?: string; actualArtifacts?: Record<string, string>; requireAllPackages?: boolean }} input
 * @returns {{ ok: boolean; errors: string[]; validSigners: string[]; certSha256: string | null }}
 */
export function verifyReleaseCert({
  cert,
  sig,
  authorities,
  expectedRepo = REPO,
  expectedCommit,
  actualArtifacts,
  requireAllPackages = false,
}) {
  /** @type {string[]} */
  const errors = []

  if (!isRecord(cert)) {
    return {
      ok: false,
      errors: ['Missing or invalid release certificate object.'],
      validSigners: [],
      certSha256: null,
    }
  }
  if (cert.schema_version !== 1) {
    errors.push(`Unsupported schema_version: ${String(cert.schema_version)} (expected 1).`)
  }
  if (cert.domain_separator !== DOMAIN_SEPARATOR) {
    errors.push(
      `Invalid domain_separator: ${String(cert.domain_separator)} (expected ${DOMAIN_SEPARATOR}).`
    )
  }
  if (cert.repo !== expectedRepo) {
    errors.push(`Repository mismatch: expected ${expectedRepo}, got ${String(cert.repo)}.`)
  }
  if (typeof cert.version !== 'string' || !cert.version.trim()) {
    errors.push('Missing release certificate version.')
  }
  if (expectedCommit !== undefined && !COMMIT_SHA_RE.test(expectedCommit)) {
    errors.push(`Invalid expectedCommit: ${String(expectedCommit)}.`)
  }
  if (typeof cert.git_commit_sha !== 'string' || !COMMIT_SHA_RE.test(cert.git_commit_sha)) {
    errors.push(`Invalid git_commit_sha: ${String(cert.git_commit_sha)}.`)
  } else if (
    expectedCommit !== undefined &&
    COMMIT_SHA_RE.test(expectedCommit) &&
    cert.git_commit_sha.toLowerCase() !== expectedCommit.toLowerCase()
  ) {
    errors.push(`Commit mismatch: expected ${expectedCommit}, cert has ${cert.git_commit_sha}.`)
  }
  if (typeof cert.issued_at !== 'string' || !Number.isFinite(Date.parse(cert.issued_at))) {
    errors.push(`Invalid issued_at timestamp: ${String(cert.issued_at)}.`)
  }
  if (!isRecord(cert.artifact_sha256_map)) {
    errors.push('Missing or invalid artifact_sha256_map.')
    return { ok: false, errors, validSigners: [], certSha256: null }
  }
  /** @type {Record<string, string>} */
  const artifactMap = Object.create(null)
  const certKeys = Object.keys(cert.artifact_sha256_map).sort()
  if (certKeys.length === 0) {
    errors.push('artifact_sha256_map must contain at least one artifact.')
  }
  for (const key of certKeys) {
    if (!key || FORBIDDEN_MAP_KEYS.has(key)) {
      errors.push(`Forbidden artifact key in certificate: ${String(key)}.`)
      continue
    }
    const val = cert.artifact_sha256_map[key]
    if (typeof val !== 'string' || !SHA256_HEX_RE.test(val)) {
      errors.push(`Invalid SHA-256 hex digest for artifact ${key}: ${String(val)}.`)
    } else {
      artifactMap[key] = val
    }
  }
  if (requireAllPackages) {
    try {
      assertRequiredPackageTypes(certKeys)
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err))
    }
  }

  const canonicalBytes = canonicalizeReleaseCert(cert)
  const certSha256 = sha256Hex(canonicalBytes)

  let sigMatchesCert = false
  if (!isRecord(sig)) {
    errors.push('Missing or invalid release.sig object.')
  } else if (sig.cert_sha256 !== certSha256) {
    errors.push(
      `Signature cert_sha256 mismatch: expected ${certSha256}, got ${String(sig.cert_sha256)}.`
    )
  } else {
    sigMatchesCert = true
  }

  let minSigs = NaN
  /** @type {Map<string, { id: string; sig_alg: SigAlg; public_key: string; normalizedKey: string }>} */
  const trustedById = new Map()
  if (!isRecord(authorities)) {
    errors.push('Missing or invalid trusted authorities object.')
  } else {
    minSigs = Number(authorities.min_signatures)
    if (!Number.isInteger(minSigs) || minSigs < 2) {
      errors.push(
        `Invalid min_signatures (${String(authorities.min_signatures)}): ADR-013 requires >= 2.`
      )
    }
    if (!Array.isArray(authorities.signers)) {
      errors.push('Trusted authorities missing signers array.')
    } else {
      for (const entry of authorities.signers) {
        if (
          !isRecord(entry) ||
          typeof entry.id !== 'string' ||
          !entry.id.trim() ||
          typeof entry.public_key !== 'string' ||
          !entry.public_key.trim() ||
          !isSupportedSigAlg(entry.sig_alg)
        ) {
          errors.push('Invalid trusted signer entry in authorities.')
          continue
        }
        if (trustedById.has(entry.id)) {
          errors.push(`Duplicate trusted signer id in authorities: ${entry.id}.`)
          continue
        }
        trustedById.set(entry.id, {
          id: entry.id,
          sig_alg: entry.sig_alg,
          public_key: entry.public_key,
          normalizedKey: normalizePublicKey(entry.sig_alg, entry.public_key),
        })
      }
    }
  }

  /** @type {string[]} */
  const validSigners = []
  /** @type {Set<string>} */
  const seenSigners = new Set()
  /** @type {Set<string>} */
  const seenKeys = new Set()

  if (sigMatchesCert && isRecord(sig)) {
    if (!Array.isArray(sig.signatures)) {
      errors.push('release.sig missing signatures array.')
    } else {
      for (const entry of sig.signatures) {
        if (!isRecord(entry) || typeof entry.signer_id !== 'string' || !entry.signer_id.trim()) {
          errors.push('Signature entry missing signer_id.')
          continue
        }
        if (seenSigners.has(entry.signer_id)) {
          errors.push(`Duplicate signature from signer ${entry.signer_id}.`)
          continue
        }
        const trusted = trustedById.get(entry.signer_id)
        if (!trusted) {
          errors.push(`Untrusted signer: ${entry.signer_id}.`)
          continue
        }
        if (entry.sig_alg !== trusted.sig_alg) {
          errors.push(
            `Algorithm mismatch for ${entry.signer_id}: expected ${trusted.sig_alg}, got ${String(entry.sig_alg)}.`
          )
          continue
        }
        if (seenKeys.has(trusted.normalizedKey)) {
          errors.push(`Duplicate public key reused across distinct signer id: ${entry.signer_id}.`)
          continue
        }
        if (typeof entry.signature !== 'string' || !entry.signature.trim()) {
          errors.push(`Missing signature payload from ${entry.signer_id}.`)
          continue
        }
        const verified = verifySignature({
          alg: trusted.sig_alg,
          publicKey: trusted.public_key,
          signature: entry.signature,
          payloadBytes: canonicalBytes,
          signerId: trusted.id,
          namespace: DOMAIN_SEPARATOR,
        })
        if (!verified) {
          errors.push(`Invalid cryptographic signature from ${entry.signer_id}.`)
          continue
        }
        seenSigners.add(entry.signer_id)
        seenKeys.add(trusted.normalizedKey)
        validSigners.push(entry.signer_id)
      }
    }
  }

  const requiredCount = Number.isInteger(minSigs) && minSigs >= 2 ? minSigs : 2
  if (validSigners.length < requiredCount) {
    errors.push(
      `Insufficient valid signatures: got ${validSigners.length}, require at least ${requiredCount}.`
    )
  }

  if (actualArtifacts) {
    const actualKeys = Object.keys(actualArtifacts).sort()
    for (const key of actualKeys) {
      if (!key || FORBIDDEN_MAP_KEYS.has(key)) {
        errors.push(`Forbidden artifact key in actualArtifacts: ${String(key)}.`)
      }
    }
    for (const key of certKeys) {
      if (!key || FORBIDDEN_MAP_KEYS.has(key)) continue
      if (!Object.hasOwn(actualArtifacts, key)) {
        errors.push(`Missing artifact on disk: ${key}.`)
      } else if (actualArtifacts[key] !== artifactMap[key]) {
        errors.push(
          `Artifact SHA-256 mismatch for ${key}: expected ${String(cert.artifact_sha256_map[key])}, got ${String(actualArtifacts[key])}.`
        )
      }
    }
    for (const key of actualKeys) {
      if (!key || FORBIDDEN_MAP_KEYS.has(key)) continue
      if (!Object.hasOwn(cert.artifact_sha256_map, key)) {
        errors.push(`Unexpected extra artifact not in certificate: ${key}.`)
      }
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    validSigners,
    certSha256,
  }
}

/**
 * Resolves a deterministic ISO-8601 `issued_at` timestamp from `SOURCE_DATE_EPOCH` or git HEAD.
 * @param {string} rootDir
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
function resolveDeterministicIssuedAt(rootDir, env = process.env) {
  const epochRaw = env.SOURCE_DATE_EPOCH !== undefined ? String(env.SOURCE_DATE_EPOCH).trim() : ''
  if (epochRaw !== '') {
    if (!/^\d+$/.test(epochRaw)) {
      throw new Error('Invalid SOURCE_DATE_EPOCH: expected non-negative integer seconds.')
    }
    const sec = Number(epochRaw)
    if (!Number.isSafeInteger(sec)) {
      throw new Error('Invalid SOURCE_DATE_EPOCH: value exceeds safe integer range.')
    }
    const dt = new Date(sec * 1000)
    if (!Number.isFinite(dt.getTime())) {
      throw new Error('Invalid SOURCE_DATE_EPOCH: timestamp out of range.')
    }
    return dt.toISOString()
  }
  const gitIso = execFileSync('git', ['show', '-s', '--format=%cI', 'HEAD'], {
    cwd: rootDir,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  }).trim()
  const ms = Date.parse(gitIso)
  if (!Number.isFinite(ms)) {
    throw new Error(
      'Unable to determine deterministic issued_at timestamp: pass --issued-at or set SOURCE_DATE_EPOCH.'
    )
  }
  return new Date(ms).toISOString()
}

/**
 * @param {readonly string[]} argv
 */
export function parseCliArgs(argv) {
  const cmd = argv[0]
  /** @type {{ cmd: string | undefined; root: string; sourceRoot: string | null; artifactsDir: string | null; artifactFiles: string[]; checksums: string | null; version: string | null; commit: string | null; issuedAt: string | null; out: string | null; cert: string | null; sig: string | null; authorities: string | null; checkArtifacts: boolean; requireAllPackages: boolean }} */
  const opts = {
    cmd,
    root: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'),
    sourceRoot: null,
    artifactsDir: null,
    artifactFiles: [],
    checksums: null,
    version: null,
    commit: null,
    issuedAt: null,
    out: null,
    cert: null,
    sig: null,
    authorities: null,
    checkArtifacts: true,
    requireAllPackages: false,
  }
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i]
    const next = argv[i + 1]
    const hasValue = typeof next === 'string' && next.length > 0 && !next.startsWith('--')
    if (arg === '--root' && hasValue) {
      opts.sourceRoot = path.resolve(next)
      i++
    } else if (arg === '--artifacts-dir' && hasValue) {
      opts.artifactsDir = path.resolve(next)
      i++
    } else if (arg === '--artifact' && hasValue) {
      opts.artifactFiles.push(path.resolve(next))
      i++
    } else if (arg === '--checksums' && hasValue) {
      opts.checksums = path.resolve(next)
      i++
    } else if (arg === '--version' && hasValue) {
      opts.version = next
      i++
    } else if (arg === '--commit' && hasValue) {
      opts.commit = next
      i++
    } else if (arg === '--issued-at' && hasValue) {
      opts.issuedAt = next
      i++
    } else if (arg === '--out' && hasValue) {
      opts.out = path.resolve(next)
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
    } else if (arg === '--no-artifact-check') {
      opts.checkArtifacts = false
    } else if (arg === '--require-all-packages') {
      opts.requireAllPackages = true
    } else {
      throw new Error(`Unknown or incomplete argument: ${String(arg)}`)
    }
  }
  return opts
}

function main() {
  const opts = parseCliArgs(process.argv.slice(2))
  if (opts.cmd === 'build') {
    const sourceInputs =
      Number(opts.sourceRoot !== null) +
      Number(opts.artifactsDir !== null) +
      Number(opts.artifactFiles.length > 0)
    if (!opts.out || !opts.version || sourceInputs !== 1) {
      throw new Error(
        'Usage: release-cert.mjs build --version <v> --out <path> (--root <dir> | --artifacts-dir <dir> | --artifact <file>...) [--commit <sha>] [--issued-at <iso>] [--require-all-packages]'
      )
    }
    const gitCwd = opts.sourceRoot ?? opts.root
    const gitCommit =
      opts.commit ??
      execFileSync('git', ['rev-parse', 'HEAD'], { cwd: gitCwd, encoding: 'utf8' }).trim()
    const issuedAt = opts.issuedAt ?? resolveDeterministicIssuedAt(gitCwd)
    const cert = buildReleaseCert({
      rootDir: opts.sourceRoot ?? undefined,
      artifactsDir: opts.artifactsDir ?? undefined,
      artifactFiles: opts.artifactFiles.length > 0 ? opts.artifactFiles : undefined,
      version: opts.version,
      gitCommitSha: gitCommit,
      issuedAt,
      requireAllPackages: opts.requireAllPackages,
    })
    fs.writeFileSync(opts.out, `${JSON.stringify(cert, null, 2)}\n`, 'utf8')
    const certHash = sha256Hex(canonicalizeReleaseCert(cert))
    console.log(
      `Wrote ${opts.out} (${Object.keys(cert.artifact_sha256_map).length} artifacts, sha256=${certHash}).`
    )
    return
  }
  if (opts.cmd === 'verify') {
    if (!opts.cert || !opts.sig || !opts.authorities) {
      throw new Error(
        'Usage: release-cert.mjs verify --cert <path> --sig <path> --authorities <path> [--root <dir> | --artifacts-dir <dir> | --artifact <file>... | --checksums <path> | --no-artifact-check] [--commit <sha>] [--require-all-packages]'
      )
    }
    /** @type {unknown} */
    const cert = JSON.parse(fs.readFileSync(opts.cert, 'utf8'))
    /** @type {unknown} */
    const sig = JSON.parse(fs.readFileSync(opts.sig, 'utf8'))
    /** @type {unknown} */
    const authorities = JSON.parse(fs.readFileSync(opts.authorities, 'utf8'))

    const verifySources =
      Number(opts.sourceRoot !== null) +
      Number(opts.artifactsDir !== null) +
      Number(opts.artifactFiles.length > 0) +
      Number(opts.checksums !== null)
    if (!opts.checkArtifacts && verifySources > 0) {
      throw new Error(
        '--no-artifact-check cannot be combined with --root, --artifacts-dir, --artifact, or --checksums.'
      )
    }
    if (!opts.checkArtifacts && opts.requireAllPackages) {
      throw new Error('--require-all-packages cannot be combined with --no-artifact-check.')
    }
    if (opts.checkArtifacts && verifySources !== 1) {
      throw new Error(
        'Specify exactly one artifact verification source (--root, --artifacts-dir, --artifact, or --checksums), or pass --no-artifact-check.'
      )
    }

    let actualArtifacts
    if (opts.checkArtifacts) {
      if (opts.checksums !== null) {
        assertRegularFile(opts.checksums, 'checksums')
        actualArtifacts = parseChecksumMap(fs.readFileSync(opts.checksums, 'utf8'))
        if (opts.requireAllPackages) {
          assertRequiredPackageTypes(Object.keys(actualArtifacts))
        }
      } else {
        actualArtifacts = collectClientArtifacts({
          rootDir: opts.sourceRoot ?? undefined,
          artifactsDir: opts.artifactsDir ?? undefined,
          artifactFiles: opts.artifactFiles.length > 0 ? opts.artifactFiles : undefined,
          requireAllPackages: opts.requireAllPackages,
        })
      }
    }
    const res = verifyReleaseCert({
      cert,
      sig,
      authorities,
      expectedCommit: opts.commit ?? undefined,
      actualArtifacts,
      requireAllPackages: opts.requireAllPackages,
    })
    if (!res.ok) {
      console.error('RELEASE CERTIFICATE VERIFICATION FAILED:')
      for (const err of res.errors) console.error(`  - ${err}`)
      process.exitCode = 1
      return
    }
    console.log(
      `OK: verified ${res.validSigners.length} signatures (${res.validSigners.join(', ')}) for cert ${String(res.certSha256)}.`
    )
    return
  }
  throw new Error('Usage: release-cert.mjs <build|verify> [options]')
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
    main()
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err))
    process.exitCode = 1
  }
}
