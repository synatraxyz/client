#!/usr/bin/env node
/**
 * Sync canonical cluster-agnostic IDL artifacts (`idl/{deployed,deployed-public,latest,latest-public}.json`)
 * and legacy `synatra-idl.json` into `python/synatra_client/` and `rust/`.
 *
 * Usage:
 *   node scripts/sync-idls.mjs          # copy canonical IDLs into python/ and rust/
 *   node scripts/sync-idls.mjs --check  # fail with non-zero exit code if any copy drifted
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { realpathSync } from 'node:fs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
export const CANONICAL_IDLS = [
  'deployed.json',
  'deployed-public.json',
  'latest.json',
  'latest-public.json',
]

function targetsFor(rootDir) {
  return [
    {
      label: 'python',
      idlDir: resolve(rootDir, 'python/synatra_client/idl'),
      legacy: resolve(rootDir, 'python/synatra_client/synatra-idl.json'),
    },
    {
      label: 'rust',
      idlDir: resolve(rootDir, 'rust/idl'),
      legacy: resolve(rootDir, 'rust/synatra-idl.json'),
    },
  ]
}

function isExecutedDirectly(metaUrl) {
  if (!process.argv[1]) return false
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(metaUrl))
  } catch {
    return false
  }
}

export function parseSyncArgs(argv = process.argv.slice(2)) {
  let check = false
  for (const arg of argv) {
    if (arg === '--check') {
      check = true
    } else {
      throw new Error(`Unknown CLI argument: ${arg}`)
    }
  }
  return { check }
}

export function syncIdls({ check = false, rootDir = ROOT } = {}) {
  const targets = targetsFor(rootDir)
  const drifted = []
  const pairs = []
  const sources = new Map()

  for (const name of CANONICAL_IDLS) {
    const src = resolve(rootDir, 'idl', name)
    for (const target of targets) {
      pairs.push({ src, dst: resolve(target.idlDir, name), label: `${target.label}/idl/${name}` })
    }
  }
  const legacySrc = resolve(rootDir, 'synatra-idl.json')
  for (const target of targets) {
    pairs.push({ src: legacySrc, dst: target.legacy, label: `${target.label}/synatra-idl.json` })
  }

  // Phase 1: read all unique source IDLs before modifying any destination file.
  for (const { src } of pairs) {
    if (!sources.has(src)) {
      sources.set(src, readFileSync(src))
    }
  }

  // Phase 2: check or write destinations once all sources are verified readable.
  for (const { src, dst, label } of pairs) {
    const srcBuf = sources.get(src)
    const dstBuf = existsSync(dst) ? readFileSync(dst) : null
    const matches = dstBuf !== null && srcBuf.equals(dstBuf)
    if (check) {
      if (!matches) drifted.push(label)
    } else if (!matches) {
      mkdirSync(dirname(dst), { recursive: true })
      writeFileSync(dst, srcBuf)
    }
  }

  if (check && drifted.length > 0) {
    throw new Error(
      `IDL copies drifted (${drifted.join(', ')}). Run \`npm run idl:sync\` to update.`
    )
  }
  return { count: pairs.length, drifted }
}

if (isExecutedDirectly(import.meta.url)) {
  try {
    const { check } = parseSyncArgs()
    const { count } = syncIdls({ check })
    console.log(
      check
        ? `IDL sync check passed: ${count} Python/Rust IDL copies match canonical sources`
        : `Synced ${count} IDL copies into python/synatra_client/ and rust/`
    )
  } catch (err) {
    console.error(err.message)
    process.exit(1)
  }
}
