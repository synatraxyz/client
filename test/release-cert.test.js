import crypto from 'node:crypto'
import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  ALLOWED_ARTIFACT_EXTENSIONS,
  CLIENT_SOURCE_DIRS,
  CLIENT_SOURCE_FILES,
  DOMAIN_SEPARATOR,
  REPO,
  SUPPORTED_SIG_ALGS,
  assertRequiredPackageTypes,
  buildReleaseCert,
  canonicalizeReleaseCert,
  collectClientArtifacts,
  collectClientSourceArtifacts,
  parseChecksumMap,
  parseCliArgs,
  sha256Hex,
  verifyReleaseCert,
  verifySignature,
} from '../scripts/release-cert.mjs'
import { parsePublishArgs, verifyAndPreparePublish } from '../scripts/publish-release.mjs'

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)))
const COMMIT_A = 'a'.repeat(40)
const COMMIT_B = 'b'.repeat(40)
const ISSUED_AT = '2026-12-21T20:00:00.000Z'

function makeArtifactsDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'client-release-cert-'))
  fs.writeFileSync(path.join(dir, 'synatra-client-2.3.0.tgz'), 'npm-tarball-bytes\n', 'utf8')
  fs.writeFileSync(path.join(dir, 'synatra_client-0.3.0-py3-none-any.whl'), 'python-wheel-bytes\n', 'utf8')
  fs.writeFileSync(path.join(dir, 'synatra-client-0.3.0.crate'), 'rust-crate-bytes\n', 'utf8')
  return dir
}

function makeSigners() {
  const key1 = crypto.generateKeyPairSync('ec', { namedCurve: 'secp384r1' })
  const key2 = crypto.generateKeyPairSync('ed25519')
  const key3 = crypto.generateKeyPairSync('ed25519')

  const key1Pem = key1.publicKey.export({ type: 'spki', format: 'pem' }).toString()
  const key2Pem = key2.publicKey.export({ type: 'spki', format: 'pem' }).toString()
  const key3Pem = key3.publicKey.export({ type: 'spki', format: 'pem' }).toString()

  const authorities = {
    min_signatures: 2,
    signers: [
      { id: 'release-key-1', sig_alg: 'ecdsa-p384-sha384', public_key: key1Pem },
      { id: 'release-key-2', sig_alg: 'ed25519', public_key: key2Pem },
    ],
  }

  const signCert = (cert, signerId) => {
    const payload = canonicalizeReleaseCert(cert)
    switch (signerId) {
      case 'release-key-1':
        return {
          signer_id: signerId,
          sig_alg: 'ecdsa-p384-sha384',
          signature: crypto.sign('sha384', payload, key1.privateKey).toString('base64'),
        }
      case 'release-key-2':
        return {
          signer_id: signerId,
          sig_alg: 'ed25519',
          signature: crypto.sign(null, payload, key2.privateKey).toString('base64'),
        }
      case 'rogue':
        return {
          signer_id: 'rogue',
          sig_alg: 'ed25519',
          signature: crypto.sign(null, payload, key3.privateKey).toString('base64'),
        }
      default:
        throw new Error(`Unknown signerId: ${signerId}`)
    }
  }

  const certHash = (cert) => sha256Hex(canonicalizeReleaseCert(cert))
  return { authorities, key1Pem, key2Pem, key3Pem, signCert, certHash }
}

describe('ADR-013 client release certificates (synatra-release-cert-v1)', () => {
  test('canonicalizeReleaseCert is key-order invariant, strips extra fields, and tracks every canonical field', () => {
    const c1 = {
      schema_version: 1,
      domain_separator: DOMAIN_SEPARATOR,
      repo: REPO,
      version: 'v2.3.0',
      git_commit_sha: COMMIT_A,
      issued_at: ISSUED_AT,
      artifact_sha256_map: {
        'synatra-client-0.3.0.crate': '1'.repeat(64),
        'synatra-client-2.3.0.tgz': '2'.repeat(64),
      },
      extra_non_canonical: 'ignored',
    }
    const c2 = {
      artifact_sha256_map: {
        'synatra-client-2.3.0.tgz': '2'.repeat(64),
        'synatra-client-0.3.0.crate': '1'.repeat(64),
      },
      issued_at: ISSUED_AT,
      git_commit_sha: COMMIT_A,
      version: 'v2.3.0',
      repo: REPO,
      domain_separator: DOMAIN_SEPARATOR,
      schema_version: 1,
    }
    expect(canonicalizeReleaseCert(c1).equals(canonicalizeReleaseCert(c2))).toBe(true)
    expect(() => canonicalizeReleaseCert(null)).toThrow(/plain object/)

    for (const mutation of [
      { ...c2, schema_version: 2 },
      { ...c2, domain_separator: 'other-domain' },
      { ...c2, repo: 'synatraxyz/other' },
      { ...c2, version: 'v2.4.0' },
      { ...c2, git_commit_sha: COMMIT_B },
      { ...c2, issued_at: '2026-12-22T00:00:00.000Z' },
      {
        ...c2,
        artifact_sha256_map: {
          ...c2.artifact_sha256_map,
          'synatra-client-2.3.0.tgz': '3'.repeat(64),
        },
      },
    ]) {
      expect(canonicalizeReleaseCert(mutation).equals(canonicalizeReleaseCert(c2))).toBe(false)
    }
  })

  test('collectClientArtifacts covers npm/Python/Rust packages and fails closed on symlinks, missing files, and invalid extensions', () => {
    expect(ALLOWED_ARTIFACT_EXTENSIONS).toEqual(['.tgz', '.whl', '.crate', '.tar.gz'])
    const dir = makeArtifactsDir()
    try {
      fs.writeFileSync(path.join(dir, 'SHA256SUMS.txt'), 'skip\n')
      fs.writeFileSync(path.join(dir, 'release-cert.json'), '{}\n')
      fs.writeFileSync(path.join(dir, 'release.sig'), '{}\n')

      const collected = collectClientArtifacts({
        artifactsDir: dir,
        strictExtensions: true,
        requireAllPackages: true,
      })
      expect(Object.keys(collected)).toEqual([
        'synatra-client-0.3.0.crate',
        'synatra-client-2.3.0.tgz',
        'synatra_client-0.3.0-py3-none-any.whl',
      ])
      for (const digest of Object.values(collected)) {
        expect(digest).toMatch(/^[0-9a-f]{64}$/)
      }

      // Explicit file list mode produces identical hashes.
      const files = [
        path.join(dir, 'synatra-client-2.3.0.tgz'),
        path.join(dir, 'synatra_client-0.3.0-py3-none-any.whl'),
        path.join(dir, 'synatra-client-0.3.0.crate'),
      ]
      expect(
        collectClientArtifacts({
          artifactFiles: files,
          strictExtensions: true,
          requireAllPackages: true,
        })
      ).toEqual(collected)

      // Both or neither inputs fail closed.
      expect(() => collectClientArtifacts({})).toThrow(/either artifactsDir/i)
      expect(() => collectClientArtifacts({ artifactsDir: dir, artifactFiles: files })).toThrow(
        /either artifactsDir/i
      )

      // Duplicate filename in explicit list fails closed.
      expect(() =>
        collectClientArtifacts({ artifactFiles: [files[0], files[0]] })
      ).toThrow(/Duplicate artifact filename/)

      // Missing package type fails when requireAllPackages is set.
      expect(() =>
        collectClientArtifacts({ artifactFiles: [files[0]], requireAllPackages: true })
      ).toThrow(/Missing required package artifact types/)

      // Disallowed extension fails when strictExtensions is set.
      const badFile = path.join(dir, 'notes.txt')
      fs.writeFileSync(badFile, 'nope\n')
      expect(() =>
        collectClientArtifacts({ artifactsDir: dir, strictExtensions: true })
      ).toThrow(/Disallowed release artifact extension/)
      fs.rmSync(badFile)

      // Symlink fails closed.
      const linkPath = path.join(dir, 'evil.tgz')
      fs.symlinkSync(files[0], linkPath)
      expect(() => collectClientArtifacts({ artifactsDir: dir })).toThrow(/symlink/i)
      fs.rmSync(linkPath)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  test('verifyReleaseCert enforces 2-of-2 distinct trusted keys and rejects tampering or mismatches', () => {
    expect(SUPPORTED_SIG_ALGS).toEqual([
      'ecdsa-p384-sha384',
      'ed25519',
      'sk-ssh-ed25519@openssh.com',
    ])

    const dir = makeArtifactsDir()
    try {
      const cert = buildReleaseCert({
        artifactsDir: dir,
        version: 'v2.3.0',
        gitCommitSha: COMMIT_A,
        issuedAt: ISSUED_AT,
        requireAllPackages: true,
      })
      expect(cert.repo).toBe(REPO)
      expect(cert.domain_separator).toBe(DOMAIN_SEPARATOR)

      expect(() =>
        buildReleaseCert({
          artifactsDir: dir,
          version: 'v2.3.0',
          gitCommitSha: 'bad',
          issuedAt: ISSUED_AT,
        })
      ).toThrow(/40-char/)
      expect(() =>
        buildReleaseCert({
          artifactsDir: dir,
          version: 'v2.3.0',
          gitCommitSha: COMMIT_A,
          issuedAt: 'not-a-date',
        })
      ).toThrow(/issued_at/)

      const { authorities, key1Pem, signCert, certHash } = makeSigners()
      const actualArtifacts = collectClientArtifacts({ artifactsDir: dir })
      const validSig = {
        cert_sha256: certHash(cert),
        signatures: [signCert(cert, 'release-key-1'), signCert(cert, 'release-key-2')],
      }

      const ok = verifyReleaseCert({
        cert,
        sig: validSig,
        authorities,
        expectedCommit: COMMIT_A,
        actualArtifacts,
      })
      expect(ok.ok).toBe(true)
      expect(ok.validSigners).toEqual(['release-key-1', 'release-key-2'])
      expect(ok.errors).toEqual([])

      // 0-of-2 and 1-of-2 fail.
      expect(
        verifyReleaseCert({ cert, sig: { cert_sha256: certHash(cert), signatures: [] }, authorities }).ok
      ).toBe(false)
      expect(
        verifyReleaseCert({
          cert,
          sig: { cert_sha256: certHash(cert), signatures: [signCert(cert, 'release-key-1')] },
          authorities,
        }).ok
      ).toBe(false)

      // Duplicate signer_id fails.
      expect(
        verifyReleaseCert({
          cert,
          sig: {
            cert_sha256: certHash(cert),
            signatures: [signCert(cert, 'release-key-1'), signCert(cert, 'release-key-1')],
          },
          authorities,
        }).ok
      ).toBe(false)

      // Distinct signer_ids reusing the same public key fail.
      const aliasAuthorities = {
        min_signatures: 2,
        signers: [
          { id: 'release-key-1', sig_alg: 'ecdsa-p384-sha384', public_key: key1Pem },
          { id: 'release-key-1-alias', sig_alg: 'ecdsa-p384-sha384', public_key: `\n${key1Pem}\n` },
        ],
      }
      const sig1 = signCert(cert, 'release-key-1')
      const dupKeyRes = verifyReleaseCert({
        cert,
        sig: {
          cert_sha256: certHash(cert),
          signatures: [sig1, { ...sig1, signer_id: 'release-key-1-alias' }],
        },
        authorities: aliasAuthorities,
      })
      expect(dupKeyRes.ok).toBe(false)
      expect(dupKeyRes.errors.some((e) => e.includes('Duplicate public key'))).toBe(true)

      // Untrusted signer, bad alg, min_signatures < 2, bad metadata, and commit mismatch fail.
      expect(
        verifyReleaseCert({
          cert,
          sig: {
            cert_sha256: certHash(cert),
            signatures: [signCert(cert, 'release-key-1'), signCert(cert, 'rogue')],
          },
          authorities,
        }).ok
      ).toBe(false)
      expect(
        verifyReleaseCert({
          cert,
          sig: {
            cert_sha256: certHash(cert),
            signatures: [
              signCert(cert, 'release-key-1'),
              { ...signCert(cert, 'release-key-2'), sig_alg: 'rsa-pss' },
            ],
          },
          authorities,
        }).ok
      ).toBe(false)
      expect(
        verifyReleaseCert({
          cert,
          sig: validSig,
          authorities: { ...authorities, min_signatures: 1 },
        }).ok
      ).toBe(false)
      for (const badCert of [
        { ...cert, schema_version: 2 },
        { ...cert, domain_separator: 'wrong-domain' },
        { ...cert, repo: 'synatraxyz/other' },
        { ...cert, issued_at: 'invalid' },
      ]) {
        expect(
          verifyReleaseCert({
            cert: badCert,
            sig: {
              cert_sha256: certHash(badCert),
              signatures: [signCert(badCert, 'release-key-1'), signCert(badCert, 'release-key-2')],
            },
            authorities,
          }).ok
        ).toBe(false)
      }
      expect(
        verifyReleaseCert({ cert, sig: { ...validSig, cert_sha256: '0'.repeat(64) }, authorities }).ok
      ).toBe(false)
      expect(
        verifyReleaseCert({ cert, sig: validSig, authorities, expectedCommit: COMMIT_B }).ok
      ).toBe(false)

      // 1-byte tamper on each package type fails.
      for (const rel of [
        'synatra-client-2.3.0.tgz',
        'synatra_client-0.3.0-py3-none-any.whl',
        'synatra-client-0.3.0.crate',
      ]) {
        const full = path.join(dir, rel)
        const original = fs.readFileSync(full)
        fs.writeFileSync(full, `${original.toString('utf8')} `)
        const tampered = verifyReleaseCert({
          cert,
          sig: validSig,
          authorities,
          actualArtifacts: collectClientArtifacts({ artifactsDir: dir }),
        })
        fs.writeFileSync(full, original)
        expect(tampered.ok).toBe(false)
        expect(tampered.errors.some((e) => e.includes(rel))).toBe(true)
      }

      // Missing and extra artifacts fail.
      const missingMap = { ...actualArtifacts }
      delete missingMap['synatra-client-0.3.0.crate']
      expect(
        verifyReleaseCert({ cert, sig: validSig, authorities, actualArtifacts: missingMap }).ok
      ).toBe(false)
      expect(
        verifyReleaseCert({
          cert,
          sig: validSig,
          authorities,
          actualArtifacts: { ...actualArtifacts, 'extra.tgz': '0'.repeat(64) },
        }).ok
      ).toBe(false)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  test('verifySignature rejects unsupported algorithms, wrong EC curve, empty inputs, and malformed SSH keys', () => {
    const payload = Buffer.from('test-payload', 'utf8')
    const p256 = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
    const p256Pem = p256.publicKey.export({ type: 'spki', format: 'pem' }).toString()
    const p256Sig = crypto.sign('sha384', payload, p256.privateKey).toString('base64')

    expect(
      verifySignature({
        alg: 'ecdsa-p384-sha384',
        publicKey: p256Pem,
        signature: p256Sig,
        payloadBytes: payload,
      })
    ).toBe(false)
    expect(
      verifySignature({ alg: 'rsa-pss', publicKey: p256Pem, signature: p256Sig, payloadBytes: payload })
    ).toBe(false)
    expect(
      verifySignature({ alg: 'ed25519', publicKey: '', signature: 'AAAA', payloadBytes: payload })
    ).toBe(false)
    expect(
      verifySignature({ alg: 'ed25519', publicKey: p256Pem, signature: '', payloadBytes: payload })
    ).toBe(false)
    expect(
      verifySignature({
        alg: 'sk-ssh-ed25519@openssh.com',
        publicKey: 'sk-ssh-ed25519@openssh.com AAAAGnNrLXNzaA==',
        signature: '-----BEGIN SSH SIGNATURE-----',
        payloadBytes: payload,
        signerId: 'bad id',
      })
    ).toBe(false)
    expect(
      verifySignature({
        alg: 'sk-ssh-ed25519@openssh.com',
        publicKey: 'ssh-ed25519 AAAAGnNrLXNzaA==',
        signature: '-----BEGIN SSH SIGNATURE-----',
        payloadBytes: payload,
        signerId: 'release-key-1',
      })
    ).toBe(false)
    expect(
      verifySignature({
        alg: 'sk-ssh-ed25519@openssh.com',
        publicKey: 'sk-ssh-ed25519@openssh.com AAAAGnNrLXNzaA==\nextra',
        signature: '-----BEGIN SSH SIGNATURE-----',
        payloadBytes: payload,
        signerId: 'release-key-1',
      })
    ).toBe(false)
  })

  test('CLI build and verify succeed end-to-end for valid 2-of-2 certs and parseCliArgs rejects bad flags', () => {
    expect(() => parseCliArgs(['build', '--bogus'])).toThrow(/Unknown or incomplete/)
    const dir = makeArtifactsDir()
    const metaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'client-release-meta-'))
    try {
      const certPath = path.join(dir, 'release-cert.json')
      const sigPath = path.join(dir, 'release.sig')
      const authPath = path.join(metaDir, 'authorities.json')
      const script = path.join(ROOT, 'scripts', 'release-cert.mjs')

      const buildOut = execFileSync(
        process.execPath,
        [
          script,
          'build',
          '--version',
          'v2.3.0',
          '--commit',
          COMMIT_A,
          '--issued-at',
          ISSUED_AT,
          '--artifacts-dir',
          dir,
          '--require-all-packages',
          '--out',
          certPath,
        ],
        { encoding: 'utf8' }
      )
      expect(buildOut).toContain('3 artifacts')

      const cert = JSON.parse(fs.readFileSync(certPath, 'utf8'))
      const { authorities, signCert, certHash } = makeSigners()
      fs.writeFileSync(
        sigPath,
        JSON.stringify({
          cert_sha256: certHash(cert),
          signatures: [signCert(cert, 'release-key-1'), signCert(cert, 'release-key-2')],
        })
      )
      fs.writeFileSync(authPath, JSON.stringify(authorities))

      const verifyOut = execFileSync(
        process.execPath,
        [
          script,
          'verify',
          '--cert',
          certPath,
          '--sig',
          sigPath,
          '--authorities',
          authPath,
          '--artifacts-dir',
          dir,
          '--commit',
          COMMIT_A,
        ],
        { encoding: 'utf8' }
      )
      expect(verifyOut).toContain('OK: verified 2 signatures')

      // Offline checksum map verification (both SHA256SUMS.txt and JSON map) without raw artifact dir
      const sumsPath = path.join(metaDir, 'SHA256SUMS.txt')
      const sumsLines = Object.entries(cert.artifact_sha256_map)
        .map(([name, digest]) => `${digest}  ${name}`)
        .join('\n')
      fs.writeFileSync(sumsPath, `${sumsLines}\n`, 'utf8')
      const verifySumsOut = execFileSync(
        process.execPath,
        [
          script,
          'verify',
          '--cert',
          certPath,
          '--sig',
          sigPath,
          '--authorities',
          authPath,
          '--checksums',
          sumsPath,
          '--commit',
          COMMIT_A,
        ],
        { encoding: 'utf8' }
      )
      expect(verifySumsOut).toContain('OK: verified 2 signatures')

      const jsonMapPath = path.join(metaDir, 'checksums.json')
      fs.writeFileSync(jsonMapPath, JSON.stringify(cert.artifact_sha256_map, null, 2), 'utf8')
      const verifyJsonOut = execFileSync(
        process.execPath,
        [
          script,
          'verify',
          '--cert',
          certPath,
          '--sig',
          sigPath,
          '--authorities',
          authPath,
          '--checksums',
          jsonMapPath,
        ],
        { encoding: 'utf8' }
      )
      expect(verifyJsonOut).toContain('OK: verified 2 signatures')

      // Conflicting verify flags or omitted artifact source fail closed
      const conflictRes = spawnSync(
        process.execPath,
        [
          script,
          'verify',
          '--cert',
          certPath,
          '--sig',
          sigPath,
          '--authorities',
          authPath,
          '--checksums',
          sumsPath,
          '--no-artifact-check',
        ],
        { encoding: 'utf8' }
      )
      expect(conflictRes.status).not.toBe(0)
      expect(conflictRes.stderr).toContain('--no-artifact-check')

      const missingSourceRes = spawnSync(
        process.execPath,
        [script, 'verify', '--cert', certPath, '--sig', sigPath, '--authorities', authPath],
        { encoding: 'utf8' }
      )
      expect(missingSourceRes.status).not.toBe(0)
      expect(missingSourceRes.stderr).toContain('Specify exactly one artifact verification source')
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
      fs.rmSync(metaDir, { recursive: true, force: true })
    }
  })

  test('collectClientSourceArtifacts covers JS, Python, and Rust repo trees deterministically and fails closed on missing files or symlinks', () => {
    expect(CLIENT_SOURCE_FILES).toEqual([
      'package.json',
      'SynatraClient.js',
      'admin.js',
      'api.js',
      'ws.js',
      'synatra-idl.json',
    ])
    expect(CLIENT_SOURCE_DIRS).toEqual([
      'src',
      'types',
      'idl',
      'openapi',
      'mcp',
      'python/synatra_client',
      'rust/src',
      'rust/idl',
    ])

    const map1 = collectClientSourceArtifacts(ROOT)
    const map2 = collectClientSourceArtifacts(ROOT)
    expect(map1).toEqual(map2)

    // Key representative files across JS, Python, and Rust must be covered
    for (const requiredKey of [
      'package.json',
      'SynatraClient.js',
      'admin.js',
      'api.js',
      'ws.js',
      'synatra-idl.json',
      'src/core.js',
      'types/index.d.ts',
      'idl/deployed-public.json',
      'idl/latest-public.json',
      'openapi/synatra-api.json',
      'mcp/tools.js',
      'mcp/server.js',
      'python/synatra_client/client.py',
      'python/synatra_client/admin.py',
      'rust/src/lib.rs',
      'rust/src/admin.rs',
      'rust/idl/latest-public.json',
    ]) {
      expect(map1[requiredKey]).toMatch(/^[0-9a-f]{64}$/)
    }
    expect(Object.keys(map1).some((k) => k.includes('__pycache__') || k.endsWith('.pyc'))).toBe(
      false
    )

    // Source-tree release cert builds and verifies end-to-end via CLI --root and SOURCE_DATE_EPOCH
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'client-source-cert-'))
    try {
      const certPath = path.join(tmpDir, 'source-cert.json')
      const sigPath = path.join(tmpDir, 'source.sig')
      const authPath = path.join(tmpDir, 'authorities.json')
      const script = path.join(ROOT, 'scripts', 'release-cert.mjs')

      execFileSync(
        process.execPath,
        [
          script,
          'build',
          '--root',
          ROOT,
          '--version',
          'v2.3.0',
          '--commit',
          COMMIT_A,
          '--out',
          certPath,
        ],
        {
          encoding: 'utf8',
          env: { ...process.env, SOURCE_DATE_EPOCH: '1797883200' },
        }
      )
      const cert = JSON.parse(fs.readFileSync(certPath, 'utf8'))
      expect(cert.issued_at).toBe('2026-12-21T20:00:00.000Z')
      expect(cert.artifact_sha256_map).toEqual(map1)

      const { authorities, signCert, certHash } = makeSigners()
      fs.writeFileSync(
        sigPath,
        JSON.stringify({
          cert_sha256: certHash(cert),
          signatures: [signCert(cert, 'release-key-1'), signCert(cert, 'release-key-2')],
        })
      )
      fs.writeFileSync(authPath, JSON.stringify(authorities))

      const out = execFileSync(
        process.execPath,
        [
          script,
          'verify',
          '--root',
          ROOT,
          '--cert',
          certPath,
          '--sig',
          sigPath,
          '--authorities',
          authPath,
          '--commit',
          COMMIT_A,
        ],
        { encoding: 'utf8' }
      )
      expect(out).toContain('OK: verified 2 signatures')

      // Missing required file or symlink inside temp source root fails closed
      const badRoot = path.join(tmpDir, 'incomplete-root')
      fs.mkdirSync(badRoot)
      expect(() => collectClientSourceArtifacts(badRoot)).toThrow(/Missing required package\.json/)
      expect(() =>
        collectClientArtifacts({ rootDir: ROOT, requireAllPackages: true })
      ).toThrow(/requireAllPackages cannot be combined with rootDir/)
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  test('parseChecksumMap handles SHA256SUMS.txt and JSON formats and fails closed on malformed or unsafe input', () => {
    const h1 = '1'.repeat(64)
    const h2 = '2'.repeat(64)
    const h3 = '3'.repeat(64)
    const sums = [
      `${h3}  synatra-client-0.3.0.crate`,
      `${h1} *synatra-client-2.3.0.tgz`,
      `${h2}  synatra_client-0.3.0-py3-none-any.whl`,
    ].join('\n')
    const parsedSums = parseChecksumMap(sums)
    expect(Object.keys(parsedSums)).toEqual([
      'synatra-client-0.3.0.crate',
      'synatra-client-2.3.0.tgz',
      'synatra_client-0.3.0-py3-none-any.whl',
    ])
    expect(parseChecksumMap(JSON.stringify(parsedSums))).toEqual(parsedSums)

    expect(() => parseChecksumMap('')).toThrow(/non-empty/)
    expect(() => parseChecksumMap('{}')).toThrow(/at least one/)
    expect(() => parseChecksumMap('not-a-valid-line')).toThrow(/Malformed SHA256SUMS/)
    expect(() => parseChecksumMap(`${h1}  dup.tgz\n${h2}  dup.tgz\n`)).toThrow(/Duplicate/)
    expect(() => parseChecksumMap(JSON.stringify({ 'bad.tgz': 'short' }))).toThrow(/Invalid SHA-256/)
    expect(() => parseChecksumMap(`{"__proto__":"${h1}"}`)).toThrow(/Invalid artifact name/)
  })

  test('verify --require-all-packages fails closed across --artifacts-dir and --checksums, and verifyReleaseCert blocks prototype/forbidden keys', () => {
    const dir = makeArtifactsDir()
    const metaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'client-release-req-'))
    const script = path.join(ROOT, 'scripts', 'release-cert.mjs')
    try {
      // Remove .crate so only .tgz and .whl remain
      fs.rmSync(path.join(dir, 'synatra-client-0.3.0.crate'))
      const cert = buildReleaseCert({
        artifactsDir: dir,
        version: 'v2.3.0',
        gitCommitSha: COMMIT_A,
        issuedAt: ISSUED_AT,
        requireAllPackages: false,
      })
      const { authorities, signCert, certHash } = makeSigners()
      const sig = {
        cert_sha256: certHash(cert),
        signatures: [signCert(cert, 'release-key-1'), signCert(cert, 'release-key-2')],
      }
      const certPath = path.join(metaDir, 'release-cert.json')
      const sigPath = path.join(metaDir, 'release.sig')
      const authPath = path.join(metaDir, 'authorities.json')
      const sumsPath = path.join(metaDir, 'SHA256SUMS.txt')
      fs.writeFileSync(certPath, JSON.stringify(cert, null, 2))
      fs.writeFileSync(sigPath, JSON.stringify(sig, null, 2))
      fs.writeFileSync(authPath, JSON.stringify(authorities, null, 2))
      fs.writeFileSync(
        sumsPath,
        Object.entries(cert.artifact_sha256_map)
          .map(([name, digest]) => `${digest}  ${name}`)
          .join('\n') + '\n'
      )

      // Without --require-all-packages, verify succeeds
      const okWithoutFlag = spawnSync(
        process.execPath,
        [
          script,
          'verify',
          '--cert',
          certPath,
          '--sig',
          sigPath,
          '--authorities',
          authPath,
          '--artifacts-dir',
          dir,
        ],
        { encoding: 'utf8' }
      )
      expect(okWithoutFlag.status).toBe(0)

      // With --require-all-packages, both --artifacts-dir and --checksums fail closed!
      for (const flagPair of [
        ['--artifacts-dir', dir],
        ['--checksums', sumsPath],
      ]) {
        const res = spawnSync(
          process.execPath,
          [
            script,
            'verify',
            '--cert',
            certPath,
            '--sig',
            sigPath,
            '--authorities',
            authPath,
            ...flagPair,
            '--require-all-packages',
          ],
          { encoding: 'utf8' }
        )
        expect(res.status).not.toBe(0)
        expect(res.stderr).toContain('.crate')
      }

      // --require-all-packages + --no-artifact-check fails closed
      const noArtConflict = spawnSync(
        process.execPath,
        [
          script,
          'verify',
          '--cert',
          certPath,
          '--sig',
          sigPath,
          '--authorities',
          authPath,
          '--no-artifact-check',
          '--require-all-packages',
        ],
        { encoding: 'utf8' }
      )
      expect(noArtConflict.status).not.toBe(0)
      expect(noArtConflict.stderr).toContain('--require-all-packages')

      // Direct verifyReleaseCert with requireAllPackages=true fails closed
      const missingRes = verifyReleaseCert({
        cert,
        sig,
        authorities,
        actualArtifacts: cert.artifact_sha256_map,
        requireAllPackages: true,
      })
      expect(missingRes.ok).toBe(false)
      expect(missingRes.errors.some((e) => e.includes('.crate'))).toBe(true)

      expect(() => assertRequiredPackageTypes(['a.tgz', 'b.whl'])).toThrow(/\.crate/)

      // Forbidden keys (__proto__, constructor, prototype) are rejected in cert and actualArtifacts
      const h = '1'.repeat(64)
      for (const badKey of ['__proto__', 'constructor', 'prototype']) {
        const craftedCert = JSON.parse(
          JSON.stringify({
            ...cert,
            artifact_sha256_map: { 'synatra-client-2.3.0.tgz': h },
          }).replace('"synatra-client-2.3.0.tgz"', `"${badKey}"`)
        )
        const craftedSig = {
          cert_sha256: certHash(craftedCert),
          signatures: [signCert(craftedCert, 'release-key-1'), signCert(craftedCert, 'release-key-2')],
        }
        const badCertRes = verifyReleaseCert({
          cert: craftedCert,
          sig: craftedSig,
          authorities,
        })
        expect(badCertRes.ok).toBe(false)
        expect(badCertRes.errors.some((e) => e.includes('Forbidden artifact key'))).toBe(true)

        const craftedActual = JSON.parse(
          `{"synatra-client-2.3.0.tgz":"${cert.artifact_sha256_map['synatra-client-2.3.0.tgz']}","synatra_client-0.3.0-py3-none-any.whl":"${cert.artifact_sha256_map['synatra_client-0.3.0-py3-none-any.whl']}","${badKey}":"${h}"}`
        )
        const badActualRes = verifyReleaseCert({
          cert,
          sig,
          authorities,
          actualArtifacts: craftedActual,
        })
        expect(badActualRes.ok).toBe(false)
        expect(badActualRes.errors.some((e) => e.includes('Forbidden artifact key'))).toBe(true)
      }

      // Inherited Object.prototype property names (e.g. toString) are never treated as present artifacts
      const protoCert = {
        ...cert,
        artifact_sha256_map: { ...cert.artifact_sha256_map, toString: h },
      }
      const protoSig = {
        cert_sha256: certHash(protoCert),
        signatures: [signCert(protoCert, 'release-key-1'), signCert(protoCert, 'release-key-2')],
      }
      const protoRes = verifyReleaseCert({
        cert: protoCert,
        sig: protoSig,
        authorities,
        actualArtifacts: { ...cert.artifact_sha256_map },
      })
      expect(protoRes.ok).toBe(false)
      expect(protoRes.errors.some((e) => e.includes('Missing artifact on disk: toString'))).toBe(true)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
      fs.rmSync(metaDir, { recursive: true, force: true })
    }
  })

  test('package.json enables npm provenance and scripts/publish-release.mjs enforces 2-of-2 cert gate (ADR-013/014)', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
    expect(pkg.publishConfig).toEqual({ access: 'public', provenance: true })
    expect(pkg.scripts['release:publish']).toBe('node scripts/publish-release.mjs')

    expect(() => parsePublishArgs(['--bogus'])).toThrow(/Unknown or incomplete/)
    expect(() => parsePublishArgs(['--registry', 'http://registry.npmjs.org'])).toThrow(/https:\/\//)
    expect(() => parsePublishArgs(['--tag', 'bad tag!'])).toThrow(/Invalid npm dist-tag/)

    const dir = makeArtifactsDir()
    const metaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'client-publish-gate-'))
    const script = path.join(ROOT, 'scripts', 'publish-release.mjs')
    try {
      const cert = buildReleaseCert({
        artifactsDir: dir,
        version: `v${pkg.version}`,
        gitCommitSha: COMMIT_A,
        issuedAt: ISSUED_AT,
        requireAllPackages: true,
      })
      const { authorities, signCert, certHash } = makeSigners()
      const sig = {
        cert_sha256: certHash(cert),
        signatures: [signCert(cert, 'release-key-1'), signCert(cert, 'release-key-2')],
      }
      const certPath = path.join(metaDir, 'release-cert.json')
      const sigPath = path.join(metaDir, 'release.sig')
      const authPath = path.join(metaDir, 'authorities.json')
      fs.writeFileSync(certPath, JSON.stringify(cert, null, 2))
      fs.writeFileSync(sigPath, JSON.stringify(sig, null, 2))
      fs.writeFileSync(authPath, JSON.stringify(authorities, null, 2))

      // Programmatic check + CLI --dry-run pass end-to-end
      const plan = verifyAndPreparePublish(
        parsePublishArgs([
          '--root',
          ROOT,
          '--cert',
          certPath,
          '--sig',
          sigPath,
          '--authorities',
          authPath,
          '--artifacts-dir',
          dir,
          '--commit',
          COMMIT_A,
          '--tag',
          'latest',
          '--registry',
          'https://registry.npmjs.org',
          '--dry-run',
        ])
      )
      expect(plan.version).toBe(pkg.version)
      expect(plan.tarballName).toBe(`synatra-client-${pkg.version}.tgz`)
      expect(plan.validSigners).toEqual(['release-key-1', 'release-key-2'])
      expect(plan.npmArgs).toEqual([
        'publish',
        path.join(dir, `synatra-client-${pkg.version}.tgz`),
        '--access',
        'public',
        '--provenance',
        '--tag',
        'latest',
        '--registry',
        'https://registry.npmjs.org',
      ])

      const cliOut = execFileSync(
        process.execPath,
        [
          script,
          '--cert',
          certPath,
          '--sig',
          sigPath,
          '--authorities',
          authPath,
          '--artifacts-dir',
          dir,
          '--commit',
          COMMIT_A,
          '--dry-run',
        ],
        { encoding: 'utf8' }
      )
      expect(cliOut).toContain('DRY-RUN OK: verified 2 signatures')
      expect(cliOut).toContain('--provenance')

      // 1-of-2 signature fails closed
      const oneSigPath = path.join(metaDir, 'one.sig')
      fs.writeFileSync(
        oneSigPath,
        JSON.stringify({ cert_sha256: certHash(cert), signatures: [signCert(cert, 'release-key-1')] })
      )
      const oneSigRes = spawnSync(
        process.execPath,
        [
          script,
          '--cert',
          certPath,
          '--sig',
          oneSigPath,
          '--authorities',
          authPath,
          '--artifacts-dir',
          dir,
          '--dry-run',
        ],
        { encoding: 'utf8' }
      )
      expect(oneSigRes.status).not.toBe(0)
      expect(oneSigRes.stderr).toContain('Insufficient valid signatures')

      // Version mismatch fails closed
      const wrongVerCert = buildReleaseCert({
        artifactsDir: dir,
        version: 'v9.9.9',
        gitCommitSha: COMMIT_A,
        issuedAt: ISSUED_AT,
        requireAllPackages: true,
      })
      const wrongVerCertPath = path.join(metaDir, 'wrong-ver-cert.json')
      const wrongVerSigPath = path.join(metaDir, 'wrong-ver.sig')
      fs.writeFileSync(wrongVerCertPath, JSON.stringify(wrongVerCert, null, 2))
      fs.writeFileSync(
        wrongVerSigPath,
        JSON.stringify({
          cert_sha256: certHash(wrongVerCert),
          signatures: [signCert(wrongVerCert, 'release-key-1'), signCert(wrongVerCert, 'release-key-2')],
        })
      )
      expect(() =>
        verifyAndPreparePublish(
          parsePublishArgs([
            '--root',
            ROOT,
            '--cert',
            wrongVerCertPath,
            '--sig',
            wrongVerSigPath,
            '--authorities',
            authPath,
            '--artifacts-dir',
            dir,
            '--dry-run',
          ])
        )
      ).toThrow(/version mismatch/i)

      // Tampered tarball fails closed
      const tgzPath = path.join(dir, `synatra-client-${pkg.version}.tgz`)
      const origTgz = fs.readFileSync(tgzPath)
      fs.writeFileSync(tgzPath, `${origTgz.toString('utf8')}tamper`)
      expect(() =>
        verifyAndPreparePublish(
          parsePublishArgs([
            '--root',
            ROOT,
            '--cert',
            certPath,
            '--sig',
            sigPath,
            '--authorities',
            authPath,
            '--artifacts-dir',
            dir,
            '--dry-run',
          ])
        )
      ).toThrow(/SHA-256 mismatch/)
      fs.writeFileSync(tgzPath, origTgz)

      // Missing provenance in package.json fails closed
      const badPkgRoot = path.join(metaDir, 'no-prov-root')
      fs.mkdirSync(badPkgRoot)
      fs.writeFileSync(
        path.join(badPkgRoot, 'package.json'),
        JSON.stringify({ name: 'synatra-client', version: pkg.version, publishConfig: { access: 'public' } })
      )
      expect(() =>
        verifyAndPreparePublish(
          parsePublishArgs([
            '--root',
            badPkgRoot,
            '--cert',
            certPath,
            '--sig',
            sigPath,
            '--authorities',
            authPath,
            '--artifacts-dir',
            dir,
            '--dry-run',
          ])
        )
      ).toThrow(/provenance must be true/)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
      fs.rmSync(metaDir, { recursive: true, force: true })
    }
  })
})
