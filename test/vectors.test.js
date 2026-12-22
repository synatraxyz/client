// The Python and Rust clients are checked against test/vectors.json. This keeps that file in step
// with the JS stack and the JS client, keeps all canonical IDL copies synced, and keeps the npm
// package JS/TS-only.
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Keypair, PublicKey } from '@solana/web3.js'
import { SynatraClient, getAta, getClaimRecordV2Pda, previewStake, previewUnstake } from '../SynatraClient.js'
import { SOLANA_TOKEN_ADDRESS, SynatraAdminClient } from '../admin.js'
import { syncIdls } from '../scripts/sync-idls.mjs'
import { buildVectors } from './vectors.js'

const read = (path) => JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8'))

const normalizeKeys = (ix) =>
  ix.keys.map((k) => ({
    pubkey: k.pubkey.toBase58(),
    signer: k.isSigner,
    writable: k.isWritable,
  }))

describe('cross-language vectors', () => {
  test('test/vectors.json is current (run `node test/vectors.js` to refresh)', async () => {
    expect(await buildVectors()).toEqual(read('./vectors.json'))
  })

  test('the JS client derives the same pool and claim addresses (default and custom programId)', () => {
    const vectors = read('./vectors.json')
    const client = new SynatraClient('http://127.0.0.1:8899', Keypair.generate())
    const pdas = Object.fromEntries(vectors.pdas.map((p) => [p.seed, p.address]))
    expect(client.globalPublicKey.toBase58()).toBe(pdas.global)
    expect(client._getPoolPublicKey(0).toBase58()).toBe(pdas['pool-0'])
    expect(client._getPoolPublicKey(1).toBase58()).toBe(pdas['pool-1'])
    expect(client._getPoolPublicKey(5).toBase58()).toBe(pdas['pool-5'])
    expect(client._getPda('claim-1-42').toBase58()).toBe(pdas['claim-1-42'])

    const custom = new SynatraClient('http://127.0.0.1:8899', null, undefined, 0, false, {
      programAddress: vectors.devnetProgramId,
    })
    const customPdas = Object.fromEntries(vectors.customProgramPdas.map((p) => [p.seed, p.address]))
    expect(custom.globalPublicKey.toBase58()).toBe(customPdas.global)
    expect(custom._getPoolPublicKey(5).toBase58()).toBe(customPdas['pool-5'])
    expect(custom._getClaimRecordPublicKey(5, 7).toBase58()).toBe(customPdas['claim-5-7'])

    for (const c of vectors.claimPdas) {
      expect(client._getClaimRecordPublicKey(c.poolId, c.nonce).toBase58()).toBe(c.address)
    }
    for (const c of vectors.claimV2Pdas) {
      expect(
        getClaimRecordV2Pda(vectors.programId, c.poolId, c.signer, c.claimSeed).toBase58()
      ).toBe(c.address)
      expect(client._getClaimRecordV2PublicKey(c.poolId, c.signer, c.claimSeed).toBase58()).toBe(
        c.address
      )
    }
    expect(
      client._getClaimRecordPublicKey('18446744073709551615', '18446744073709551615').toBase58()
    ).toBe('8kCdZAQduwNaKTuHFku53PzPFY1WucZn4wG1oRYBM113')
    expect(client._getClaimRecordPublicKey(0, 0).toBase58()).toBe(pdas['claim-0-0'])
    expect(client._getClaimRecordPublicKey(1, 42).toBase58()).toBe(pdas['claim-1-42'])
  })

  test('JS public & admin instruction builders match Anchor vectors on deployed and latest targets', async () => {
    const vectors = read('./vectors.json')
    const user = new PublicKey(vectors.user)
    const payer = new PublicKey(vectors.payer)
    const usdc = new PublicKey(vectors.atas[1].mint)
    const [ysol, yusd] = vectors.receiptMints.map((m) => new PublicKey(m))
    const sol = new PublicKey('So11111111111111111111111111111111111111111')

    for (const [target, list] of [
      ['deployed', vectors.instructions],
      ['latest', vectors.latestPublicInstructions],
      ['deployed', vectors.largeU64Instructions],
    ]) {
      const pub = new SynatraClient('http://127.0.0.1:8899', null, undefined, 0, false, {
        idlTarget: target,
      })
      for (const v of list) {
        let ix
        if (v.name === 'stake_sol') {
          ix = await pub.buildStakeInstruction(v.poolId, v.amount, {
            userPublicKey: user,
            payerPublicKey: v.payer ? payer : user,
            pool: { stakeToken: sol, receiptToken: ysol, nonce: 0 },
          })
        } else if (v.name === 'stake_token') {
          ix = await pub.buildStakeInstruction(v.poolId, v.amount, {
            userPublicKey: user,
            pool: { stakeToken: usdc, receiptToken: yusd, nonce: 0 },
          })
        } else if (v.name === 'unstake') {
          ix = await pub.buildUnstakeInstruction(v.poolId, v.amount, {
            userPublicKey: user,
            pool: { stakeToken: usdc, receiptToken: yusd, nonce: v.nonce },
          })
        } else if (v.name === 'unstake_v2') {
          ix = await pub.buildUnstakeV2Instruction(v.poolId, v.amount, v.claimSeed, {
            userPublicKey: user,
            payerPublicKey: v.payer ? payer : user,
            pool: { stakeToken: usdc, receiptToken: yusd },
          })
        } else if (v.name === 'instant_unstake_sol') {
          ix = await pub.buildInstantUnstakeSolInstruction(v.poolId, v.amount, v.minPayoutOut, {
            userPublicKey: user,
            pool: { stakeToken: sol, receiptToken: ysol },
          })
        } else if (v.name === 'instant_unstake_token') {
          ix = await pub.buildInstantUnstakeTokenInstruction(v.poolId, v.amount, v.minPayoutOut, {
            userPublicKey: user,
            payerPublicKey: v.payer ? payer : user,
            pool: { stakeToken: usdc, receiptToken: yusd },
          })
        } else if (v.name === 'fulfill_sol_from_treasury') {
          ix = await pub.buildFulfillSolFromTreasuryInstruction(v.poolId, v.nonce, {
            userPublicKey: v.signer,
            pool: { stakeToken: sol },
            claimRecord: { poolId: v.poolId, nonce: v.nonce, claimer: v.claimer, fulfilled: false },
          })
        } else if (v.name === 'fulfill_token_from_treasury') {
          ix = await pub.buildFulfillTokenFromTreasuryInstruction(v.poolId, v.nonce, {
            userPublicKey: v.signer,
            pool: { stakeToken: v.stakeToken },
            claimRecord: { poolId: v.poolId, nonce: v.nonce, claimer: v.claimer, fulfilled: false },
          })
        } else {
          throw new Error(`Unhandled public vector: ${v.name}`)
        }
        expect(normalizeKeys(ix)).toEqual(v.keys)
        expect(Buffer.from(ix.data).toString('hex')).toBe(v.data)
      }
    }

    for (const target of ['deployed', 'latest']) {
      const admin = new SynatraAdminClient('http://127.0.0.1:8899', null, undefined, 0, false, {
        idlTarget: target,
      })
      for (const v of vectors.adminInstructions.filter((c) => c.target === target)) {
        const p = v.params
        let ix
        switch (v.name) {
          case 'initialize':
            ix = await admin.buildInitializeInstruction(p.admin, p.count, p.allow_public_pool_creation, {
              signer: p.signer,
            })
            break
          case 'create_pool':
            ix = await admin.buildCreatePoolInstruction(
              {
                poolId: p.pool_id,
                manager: p.manager,
                oracle: p.oracle,
                withdrawer: p.withdrawer,
                stakeToken: p.stake_token,
                receiptToken: p.receipt_token,
                stakeRate: p.stake_rate,
                unstakeRate: p.unstake_rate,
                receiptMaxSupply: p.receipt_max_supply,
                nonce: p.nonce,
              },
              { signer: p.signer }
            )
            break
          case 'set_rates':
            ix = await admin.buildSetRatesInstruction(p.pool_id, p.stake_rate, p.unstake_rate, {
              signer: p.signer,
              includeGlobal: p.include_global,
            })
            break
          case 'update_limit':
            ix = await admin.buildUpdateLimitInstruction(p.pool_id, p.new_limit, {
              manager: p.manager,
              includeGlobal: p.include_global,
            })
            break
          case 'fulfill_sol':
            ix =
              p.claim_seed !== undefined
                ? await admin.buildFulfillSolInstruction(p.pool_id, null, {
                    signer: p.signer,
                    claimSeed: p.claim_seed,
                    claimRecord: {
                      poolId: p.pool_id,
                      nonce: p.claim_seed,
                      claimer: p.claimer,
                      fulfilled: false,
                    },
                  })
                : await admin.buildFulfillSolInstruction(p.pool_id, p.nonce, {
                    signer: p.signer,
                    claimRecord: { claimer: p.claimer },
                  })
            break
          case 'fulfill_token':
            ix =
              p.claim_seed !== undefined
                ? await admin.buildFulfillTokenInstruction(p.pool_id, null, {
                    signer: p.signer,
                    pool: { stakeToken: p.stake_token },
                    claimSeed: p.claim_seed,
                    claimRecord: {
                      poolId: p.pool_id,
                      nonce: p.claim_seed,
                      claimer: p.claimer,
                      fulfilled: false,
                    },
                  })
                : await admin.buildFulfillTokenInstruction(p.pool_id, p.nonce, {
                    signer: p.signer,
                    pool: { stakeToken: p.stake_token },
                    claimRecord: { claimer: p.claimer },
                  })
            break
          case 'withdraw_sol':
            ix = await admin.buildWithdrawSolInstruction(p.pool_id, p.amount, p.destination, {
              manager: p.manager,
              includeGlobal: p.include_global,
            })
            break
          case 'withdraw_token':
            ix = await admin.buildWithdrawTokenInstruction(
              p.pool_id,
              p.amount,
              p.token_mint,
              p.destination,
              { manager: p.manager, includeGlobal: p.include_global }
            )
            break
          case 'update_admin':
            ix = await admin.buildUpdateAdminInstruction(p.new_admin, {
              signer: p.signer,
            })
            break
          case 'update_manager':
            ix = await admin.buildUpdateManagerInstruction(p.pool_id, p.new_manager, {
              signer: p.signer,
            })
            break
          case 'update_oracle':
            ix = await admin.buildUpdateOracleInstruction(p.pool_id, p.new_oracle, {
              signer: p.signer,
            })
            break
          case 'update_withdrawer':
            ix = await admin.buildUpdateWithdrawerInstruction(p.pool_id, p.new_withdrawer, {
              signer: p.signer,
            })
            break
          case 'migrate_pool':
            ix = await admin.buildMigratePoolInstruction(p.pool_id, {
              signer: p.signer,
            })
            break
          case 'pause':
            ix = await admin.buildPauseInstruction(p.pool_id, {
              signer: p.signer,
            })
            break
          case 'restart':
            ix = await admin.buildRestartInstruction(p.pool_id, {
              signer: p.signer,
            })
            break
          case 'trigger_unwind':
            ix = await admin.buildTriggerUnwindInstruction(p.pool_id, {
              signer: p.signer,
              includeGlobal: p.include_global,
            })
            break
          case 'propose_admin':
            ix = await admin.buildProposeAdminInstruction(p.new_admin, p.delay_secs, {
              signer: p.signer,
            })
            break
          case 'accept_admin':
            ix = await admin.buildAcceptAdminInstruction({
              signer: p.signer,
            })
            break
          case 'cancel_admin_proposal':
            ix = await admin.buildCancelAdminProposalInstruction({
              signer: p.signer,
            })
            break
          default:
            throw new Error(`Unhandled admin vector: ${v.name}`)
        }
        expect(normalizeKeys(ix)).toEqual(v.keys)
        expect(Buffer.from(ix.data).toString('hex')).toBe(v.data)
      }
    }
  })

  test('minimal and complete pools produce identical unsigned fulfill and withdrawal instructions', async () => {
    const { user, manager, payer, receiptMints, atas } = read('./vectors.json')
    const admin = new SynatraAdminClient('https://offline.invalid')
    for (const stakeToken of [SOLANA_TOKEN_ADDRESS, atas[1].mint]) {
      const minimal = { stakeToken }
      const full = { ...minimal, receiptToken: receiptMints[0] }
      const build = async pool => {
        const opts = { signer: manager, pool, claimRecord: { claimer: user } }
        const instructions = [
          await admin.buildFulfillInstruction(1, 7, opts),
          await admin.buildWithdrawInstruction(1, '9007199254740993', payer, { manager, pool }),
        ]
        if (stakeToken !== SOLANA_TOKEN_ADDRESS) {
          instructions.push(await admin.buildFulfillTokenInstruction(1, 7, opts))
        }
        return instructions.map(ix => ({
          program: ix.programId.toBase58(), keys: normalizeKeys(ix), data: ix.data.toString('hex'),
        }))
      }
      expect(await build(minimal)).toEqual(await build(full))
    }
  })

  test('vectors.atas match getAta and client._getAta', () => {
    const vectors = read('./vectors.json')
    const client = new SynatraClient('http://127.0.0.1:8899', null, '')
    expect(vectors.atas.length).toBeGreaterThan(0)
    for (const a of vectors.atas) {
      expect(getAta(a.owner, a.mint).toBase58()).toBe(a.address)
      expect(client._getAta(new PublicKey(a.owner), new PublicKey(a.mint)).toBase58()).toBe(a.address)
    }
  })

  test.each([
    ['deployed', 'accounts'],
    ['latest', 'latestAccounts'],
  ])('decodes canonical account vectors exactly on %s', (idlTarget, vectorKey) => {
    const vectors = read('./vectors.json')
    const accountVectors = vectors[vectorKey]
    const admin = new SynatraAdminClient('https://offline.invalid', null, undefined, 0, false, { idlTarget })
    expect(accountVectors).toHaveLength(3)

    const fieldMap = {
      Pool: {
        id: 'id',
        manager: 'manager',
        oracle: 'oracle',
        stake_token: 'stakeToken',
        receipt_token: 'receiptToken',
        stake_rate: 'stakeRate',
        unstake_rate: 'unstakeRate',
        receipt_max_supply: 'receiptMaxSupply',
        nonce: 'nonce',
        withdrawer: 'withdrawer',
        lifecycle: 'lifecycle',
      },
      ClaimRecord: {
        pool_id: 'poolId',
        claimer: 'claimer',
        nonce: 'nonce',
        receipt_amount: 'receiptAmount',
        unstake_rate: 'unstakeRate',
        fulfilled: 'fulfilled',
      },
      Global: {
        admin: 'admin',
        count: 'count',
        ...(idlTarget === 'latest'
          ? {
              legacy_reserved: 'legacyReserved',
              pending_admin: 'pendingAdmin',
              pending_admin_ready_at: 'pendingAdminReadyAt',
            }
          : {}),
      },
    }

    for (const { name, data, fields } of accountVectors) {
      const decode = bytes => admin[`decode${name}Account`](bytes)
      const bytes = Buffer.from(data, 'base64')
      const decoded = decode(bytes)
      const mapping = fieldMap[name]
      expect(Object.keys(fields).sort()).toEqual(Object.keys(mapping).sort())
      for (const [vecKey, jsKey] of Object.entries(mapping)) {
        const value = decoded[jsKey]
        if (value instanceof PublicKey) expect(value.toBase58()).toBe(fields[vecKey])
        else if (
          typeof value === 'boolean' ||
          typeof fields[vecKey] === 'number' ||
          vecKey === 'lifecycle'
        )
          expect(value).toBe(fields[vecKey])
        else {
          const n = Number(fields[vecKey])
          expect(value).toBe(Number.isSafeInteger(n) ? n : fields[vecKey])
        }
      }

      // Sliced views must not read the preceding bytes or depend on a Node Buffer input.
      const padded = new Uint8Array(bytes.length + 10).fill(255)
      padded.set(bytes, 3)
      expect(decode(padded.subarray(3))).toEqual(decoded)
      const minLen = name === 'Pool' ? 325 : bytes.length
      expect(() => decode(padded.subarray(3, 3 + minLen - 1))).toThrow(/at least|requires/)
      const wrongType = Buffer.from(bytes)
      wrongType[0] ^= 1
      expect(() => decode(wrongType)).toThrow(/discriminator/i)
      if (name === 'ClaimRecord') {
        bytes[bytes.length - 1] = 2
        expect(() => decode(bytes)).toThrow(/bool/i)
      }
    }

    // Legacy 176-byte Pool decodes with withdrawer = PublicKey.default and lifecycle = 'active'
    // on both targets, while 177..324 partial lengths and unknown lifecycle bytes >= 3 fail closed.
    const fullPoolBytes = Buffer.from(
      accountVectors.find(a => a.name === 'Pool').data,
      'base64'
    )
    expect(fullPoolBytes.length).toBe(336)
    const legacyBytes = fullPoolBytes.subarray(0, 176)
    const decodedLegacy = admin.decodePoolAccount(legacyBytes)
    expect(decodedLegacy.withdrawer.equals(PublicKey.default)).toBe(true)
    expect(decodedLegacy.lifecycle).toBe('active')

    for (const badLen of [175, 177, 190, 207, 208, 324]) {
      const buf = new Uint8Array(badLen)
      buf.set(fullPoolBytes.subarray(0, Math.min(badLen, fullPoolBytes.length)), 0)
      expect(() => admin.decodePoolAccount(buf)).toThrow(RangeError)
    }

    for (const [wireByte, expectedLifecycle] of [
      [0, 'active'],
      [1, 'paused'],
      [2, 'unwinding'],
    ]) {
      const migrated336 = new Uint8Array(336)
      migrated336.set(fullPoolBytes, 0)
      migrated336[324] = wireByte
      expect(admin.decodePoolAccount(migrated336).lifecycle).toBe(expectedLifecycle)
    }

    for (const invalidByte of [3, 42, 255]) {
      const badLifecycle = new Uint8Array(336)
      badLifecycle.set(fullPoolBytes, 0)
      badLifecycle[324] = invalidByte
      expect(() => admin.decodePoolAccount(badLifecycle)).toThrow(RangeError)
    }
  })

  test('a truncated pool cannot silently change its trailing nonce', () => {
    const admin = new SynatraAdminClient('https://offline.invalid')
    const pool = read('./vectors.json').accounts.find(x => x.name === 'Pool')
    const bytes = Buffer.from(pool.data, 'base64')
    bytes.writeBigUInt64LE(4294967297n, 168)
    expect(admin.decodePoolAccount(bytes).nonce).toBe(4294967297)
    expect(() => admin.decodePoolAccount(bytes.subarray(0, 172))).toThrow(RangeError)
    expect(() => admin.decodePoolAccount(bytes.subarray(0, 324))).toThrow(RangeError)
    expect(() => admin.decodePoolAccount(bytes.subarray(0, 204))).toThrow(RangeError)
    expect(() => admin.decodePoolAccount(bytes.buffer)).toThrow(TypeError)
    expect(() => admin.decodePoolAccount(new Uint16Array(bytes.length))).toThrow(TypeError)
  })

  test('rate math helpers match vectors', () => {
    for (const v of read('./vectors.json').rateMath) {
      const got =
        v.kind === 'stake'
          ? previewStake(v.amount, v.rate)
          : previewUnstake(v.amount, v.rate)
      expect(got.toString()).toBe(v.expected)
    }
  })

  test('all canonical Python and Rust IDL copies match root artifacts', () => {
    expect(() => syncIdls({ check: true })).not.toThrow()
  })

  test('no IDL pda.seeds const byte array decodes to a format! literal (#35)', () => {
    const idlFiles = [
      '../idl/deployed.json',
      '../idl/deployed-public.json',
      '../idl/latest.json',
      '../idl/latest-public.json',
      '../synatra-idl.json',
    ]
    const collectFormatSeeds = (accounts, ixName, file, out) => {
      for (const acc of accounts || []) {
        for (const seed of acc?.pda?.seeds || []) {
          if (seed?.kind === 'const' && Array.isArray(seed.value)) {
            const decoded = Buffer.from(seed.value).toString('utf8')
            if (decoded.includes('format!')) {
              out.push(`${file}:${ixName}.${acc.name}:${decoded}`)
            }
          }
        }
        if (Array.isArray(acc?.accounts)) {
          collectFormatSeeds(acc.accounts, ixName, file, out)
        }
      }
    }

    const offending = []
    for (const file of idlFiles) {
      const idl = read(file)
      for (const ix of idl.instructions || []) {
        collectFormatSeeds(ix.accounts, ix.name, file, offending)
      }
    }
    expect(offending).toEqual([])
  })

  test('Anchor auto-PDA requires explicit pool on deployed IDL instead of bogus format! PDA (#35)', async () => {
    const kp = Keypair.generate()
    const client = new SynatraClient('http://127.0.0.1:8899', kp, '', 0, false, {
      idlTarget: 'deployed',
    })
    await expect(
      client.program.methods
        .stakeSol(client._toBn(1000))
        .accounts({
          signer: kp.publicKey,
          payer: kp.publicKey,
          receiptToken: Keypair.generate().publicKey,
        })
        .instruction()
    ).rejects.toThrow(/Account `pool` not provided/)
  })

  test('npm pack ships no Python, Rust, MCP, or docs files', () => {
    const cacheDir = mkdtempSync(path.join(tmpdir(), 'synatra-npm-cache-'))
    try {
      const out = execFileSync('npm', ['pack', '--dry-run', '--json'], {
        cwd: new URL('..', import.meta.url),
        encoding: 'utf8',
        env: { ...process.env, npm_config_cache: cacheDir },
      })
      const parsed = JSON.parse(out)
      const pack = Array.isArray(parsed) ? parsed[0] : Object.values(parsed)[0]
      const files = pack.files.map((f) => f.path)
      expect(files.filter((f) => /^(python|rust|mcp|docs)\//.test(f))).toEqual([])
      expect(files).toContain('SynatraClient.js')
      expect(files).toContain('admin.js')
      expect(files).toContain('api.js')
      expect(files).toEqual(expect.arrayContaining([
        'ws.js', 'types/ws.d.ts', 'src/parse-json.js',
      ]))
    } finally {
      rmSync(cacheDir, { recursive: true, force: true })
    }
  })

  test('shared negative-validation matrix and u64::MAX create_pool across deployed and latest targets (#85)', async () => {
    const matrix = read('./negative_vectors.json')
    const signer = matrix.actors.signer

    for (const target of ['deployed', 'latest']) {
      const pub = new SynatraClient('http://127.0.0.1:8899', null, undefined, 0, false, {
        idlTarget: target,
      })
      const admin = new SynatraAdminClient('http://127.0.0.1:8899', null, undefined, 0, false, {
        idlTarget: target,
      })

      for (const item of matrix.rejects) {
        if (item.jsSkip) continue
        const p = item.params
        let promise
        switch (item.instruction) {
          case 'stake_sol':
            promise = pub.buildStakeInstruction(p.pool_id, p.amount, {
              userPublicKey: signer,
              pool: { stakeToken: SOLANA_TOKEN_ADDRESS, receiptToken: p.receipt_mint, nonce: 0 },
            })
            break
          case 'stake_token':
            promise = pub.buildStakeInstruction(p.pool_id, p.amount, {
              userPublicKey: signer,
              pool: { stakeToken: p.stake_mint, receiptToken: p.receipt_mint, nonce: 0 },
            })
            break
          case 'unstake':
            promise = pub.buildUnstakeInstruction(p.pool_id, p.receipt_amount, {
              userPublicKey: signer,
              pool: { stakeToken: matrix.actors.validA, receiptToken: p.receipt_mint, nonce: p.nonce },
            })
            break
          case 'initialize':
            promise = admin.buildInitializeInstruction(p.admin, p.count, p.allow_public_pool_creation, {
              signer,
            })
            break
          case 'create_pool':
            promise = admin.buildCreatePoolInstruction(
              {
                poolId: p.pool_id,
                manager: p.manager,
                oracle: p.oracle,
                withdrawer: p.withdrawer,
                stakeToken: p.stake_token,
                receiptToken: p.receipt_token,
                stakeRate: p.stake_rate,
                unstakeRate: p.unstake_rate,
                receiptMaxSupply: p.receipt_max_supply,
                nonce: p.nonce,
              },
              { signer }
            )
            break
          case 'set_rates':
            promise = admin.buildSetRatesInstruction(p.pool_id, p.stake_rate, p.unstake_rate, {
              signer,
            })
            break
          case 'fulfill_sol':
            promise = admin.buildFulfillSolInstruction(p.pool_id, p.nonce, {
              signer,
              claimRecord: { claimer: p.claimer },
            })
            break
          case 'fulfill_token':
            promise = admin.buildFulfillTokenInstruction(p.pool_id, p.nonce, {
              signer,
              pool: { stakeToken: p.stake_token },
              claimRecord: { claimer: p.claimer },
            })
            break
          case 'withdraw_sol':
            promise = admin.buildWithdrawSolInstruction(p.pool_id, p.amount, p.destination, {
              manager: signer,
            })
            break
          case 'withdraw_token':
            promise = admin.buildWithdrawTokenInstruction(
              p.pool_id,
              p.amount,
              p.token_mint,
              p.destination,
              { manager: signer }
            )
            break
          case 'update_admin':
            promise = admin.buildUpdateAdminInstruction(p.new_admin, { signer })
            break
          case 'update_manager':
            promise = admin.buildUpdateManagerInstruction(p.pool_id, p.new_manager, { signer })
            break
          default:
            throw new Error(`Unhandled negative matrix instruction: ${item.instruction}`)
        }
        await expect(promise).rejects.toThrow()
      }

      for (const item of matrix.accepts) {
        expect(item.instruction).toBe('create_pool')
        const p = item.params
        const ix = await admin.buildCreatePoolInstruction(
          {
            poolId: p.pool_id,
            manager: p.manager,
            oracle: p.oracle,
            withdrawer: p.withdrawer,
            stakeToken: p.stake_token,
            receiptToken: p.receipt_token,
            stakeRate: p.stake_rate,
            unstakeRate: p.unstake_rate,
            receiptMaxSupply: p.receipt_max_supply,
            nonce: p.nonce,
          },
          { signer }
        )
        expect(ix.keys[2].pubkey.toBase58()).toBe(item.expectedPoolPda)
      }
    }
  })
})
