import crypto from 'node:crypto'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  ALLOWED_ARTIFACT_EXTENSIONS,
  DOMAIN_SEPARATOR,
  REPO,
  SUPPORTED_SIG_ALGS,
  buildReleaseCert,
  canonicalizeReleaseCert,
  collectClientArtifacts,
  parseCliArgs,
  sha256Hex,
  verifyReleaseCert,
  verifySignature,
} from '../scripts/release-cert.mjs'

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
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
      fs.rmSync(metaDir, { recursive: true, force: true })
    }
  })
})
