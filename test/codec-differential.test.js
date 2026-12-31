import * as anchor from '@coral-xyz/anchor'
import { Keypair, PublicKey, SystemProgram } from '@solana/web3.js'
import { createIdlCoder, createIdlProgram } from '../src/codec.js'
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  SYNATRA_PROGRAM_ADDRESS,
  TOKEN_PROGRAM_ID,
  U64_MAX,
  getGlobalPda,
  getPoolPda,
  toExactU64,
} from '../src/core.js'
import { resolveIdl } from '../src/resolve-idl.js'

const { AnchorProvider, BorshInstructionCoder, Program } = anchor
const { BN } = anchor.default

const PROGRAM_ID = new PublicKey(SYNATRA_PROGRAM_ADDRESS)
const U64_ABOVE_MAX_SAFE = 9_007_199_254_740_993n // 2^53 + 1

function toCamelCase(name) {
  return name.replace(/_([a-z0-9])/g, (_, ch) => ch.toUpperCase())
}

function toAnchorArg(typeSpec, value) {
  if (typeSpec === 'u64') return new BN(BigInt(value).toString(10))
  return value
}

function normalizeDecoded(value) {
  if (value instanceof PublicKey) return value.toBase58()
  if (typeof value === 'bigint') return value.toString(10)
  if (value && typeof value === 'object' && BN.isBN(value)) return value.toString(10)
  if (Array.isArray(value)) return value.map(normalizeDecoded)
  if (value && typeof value === 'object') {
    const out = {}
    for (const [k, v] of Object.entries(value)) {
      out[k] = normalizeDecoded(v)
    }
    return out
  }
  return value
}

describe('Differential proof: src/codec.js vs @coral-xyz/anchor', () => {
  const k1 = Keypair.generate().publicKey
  const k2 = Keypair.generate().publicKey
  const k3 = Keypair.generate().publicKey
  const k4 = Keypair.generate().publicKey
  const k5 = Keypair.generate().publicKey
  const k6 = Keypair.generate().publicKey
  const k7 = Keypair.generate().publicKey
  const k8 = Keypair.generate().publicKey
  const globalPda = getGlobalPda(PROGRAM_ID)
  const poolPda = getPoolPda(PROGRAM_ID, 0)

  const instructionCases = [
    {
      name: 'accept_admin',
      args: [],
      accounts: { signer: k1, global: globalPda },
    },
    {
      name: 'create_pool',
      args: [k2, 100_000n, 99_999n, U64_MAX, null, null],
      accounts: {
        signer: k1,
        global: globalPda,
        pool: poolPda,
        stakeToken: null,
        receiptToken: k3,
        tokenProgram: TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      },
    },
    {
      name: 'create_pool',
      args: [k2, U64_ABOVE_MAX_SAFE, 1n, 0n, k4, k5],
      accounts: {
        signer: k1,
        global: globalPda,
        pool: poolPda,
        stakeToken: k6,
        receiptToken: k3,
        tokenProgram: TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      },
    },
    {
      name: 'freeze',
      args: [],
      accounts: { signer: k1, global: globalPda, pool: null },
    },
    {
      name: 'freeze',
      args: [],
      accounts: { signer: k1, global: globalPda, pool: poolPda },
    },
    {
      name: 'fulfill_sol',
      args: [false],
      accounts: {
        signer: k1,
        global: globalPda,
        pool: poolPda,
        claimRecord: k2,
        claimer: k3,
        systemProgram: SystemProgram.programId,
      },
    },
    {
      name: 'fulfill_sol',
      args: [true],
      accounts: {
        signer: k1,
        global: globalPda,
        pool: poolPda,
        claimRecord: k2,
        claimer: k3,
        systemProgram: SystemProgram.programId,
      },
    },
    {
      name: 'fulfill_token',
      args: [false],
      accounts: {
        signer: k1,
        global: globalPda,
        pool: poolPda,
        claimRecord: k2,
        stakeToken: k3,
        claimer: k4,
        sourceStakeAta: k5,
        claimerStakeAta: k6,
        associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
        tokenProgram: TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      },
    },
    {
      name: 'fulfill_token',
      args: [true],
      accounts: {
        signer: k1,
        global: globalPda,
        pool: poolPda,
        claimRecord: k2,
        stakeToken: k3,
        claimer: k4,
        sourceStakeAta: k5,
        claimerStakeAta: k6,
        associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
        tokenProgram: TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      },
    },
    {
      name: 'initialize',
      args: [k2],
      accounts: { signer: k1, global: globalPda, systemProgram: SystemProgram.programId },
    },
    {
      name: 'propose_admin',
      args: [null],
      accounts: { signer: k1, global: globalPda },
    },
    {
      name: 'propose_admin',
      args: [k2],
      accounts: { signer: k1, global: globalPda },
    },
    {
      name: 'set_manager',
      args: [k2],
      accounts: { signer: k1, global: globalPda, pool: poolPda },
    },
    {
      name: 'set_max_supply',
      args: [0n],
      accounts: { signer: k1, global: globalPda, pool: poolPda },
    },
    {
      name: 'set_max_supply',
      args: [U64_MAX],
      accounts: { signer: k1, global: globalPda, pool: poolPda },
    },
    {
      name: 'set_oracle',
      args: [null],
      accounts: { signer: k1, global: globalPda, pool: poolPda },
    },
    {
      name: 'set_oracle',
      args: [k2],
      accounts: { signer: k1, global: globalPda, pool: poolPda },
    },
    {
      name: 'set_rates',
      args: [105_000n, 104_500n],
      accounts: { signer: k1, global: globalPda, pool: poolPda },
    },
    {
      name: 'set_unwind_authority',
      args: [k2],
      accounts: { signer: k1, global: globalPda },
    },
    {
      name: 'set_withdrawer',
      args: [null],
      accounts: { signer: k1, global: globalPda, pool: poolPda },
    },
    {
      name: 'set_withdrawer',
      args: [k2],
      accounts: { signer: k1, global: globalPda, pool: poolPda },
    },
    {
      name: 'stake_sol',
      args: [U64_ABOVE_MAX_SAFE],
      accounts: {
        signer: k1,
        payer: k2,
        global: globalPda,
        pool: poolPda,
        receiptToken: k3,
        userReceiptAta: k4,
        associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
        tokenProgram: TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      },
    },
    {
      name: 'stake_token',
      args: [U64_MAX],
      accounts: {
        signer: k1,
        payer: k2,
        global: globalPda,
        pool: poolPda,
        stakeToken: k3,
        receiptToken: k4,
        userStakeAta: k5,
        userReceiptAta: k6,
        poolStakeAta: k7,
        associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
        tokenProgram: TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      },
    },
    {
      name: 'unfreeze',
      args: [],
      accounts: { signer: k1, global: globalPda, pool: null },
    },
    {
      name: 'unfreeze',
      args: [],
      accounts: { signer: k1, global: globalPda, pool: poolPda },
    },
    {
      name: 'unstake',
      args: [1_000_000n],
      accounts: {
        signer: k1,
        payer: k2,
        global: globalPda,
        pool: poolPda,
        receiptToken: k3,
        userReceiptAta: k4,
        claimRecord: k5,
        poolStakeAta: null,
        userStakeAta: null,
        tokenProgram: TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      },
    },
    {
      name: 'unstake',
      args: [U64_ABOVE_MAX_SAFE],
      accounts: {
        signer: k1,
        payer: k2,
        global: globalPda,
        pool: poolPda,
        receiptToken: k3,
        userReceiptAta: k4,
        claimRecord: k5,
        poolStakeAta: k6,
        userStakeAta: k7,
        tokenProgram: TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      },
    },
    {
      name: 'unwind',
      args: [],
      accounts: { signer: k1, global: globalPda },
    },
    {
      name: 'withdraw_sol',
      args: [500_000_000n],
      accounts: { signer: k1, global: globalPda, pool: poolPda, destination: k2 },
    },
    {
      name: 'withdraw_token',
      args: [U64_ABOVE_MAX_SAFE],
      accounts: {
        signer: k1,
        global: globalPda,
        pool: poolPda,
        token: k2,
        destination: k3,
        poolAta: k4,
        destinationAta: k5,
        associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
        tokenProgram: TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      },
    },
  ]

  for (const target of ['deployed', 'latest']) {
    test(`all 20 ${target} instructions match @coral-xyz/anchor byte-for-byte (data + account metas)`, async () => {
      const idl = resolveIdl({ target, surface: 'admin', programAddress: PROGRAM_ID })
      const coveredNames = new Set(instructionCases.map((c) => c.name))
      expect(coveredNames).toEqual(new Set(idl.instructions.map((ix) => ix.name)))

      const fakeProvider = new AnchorProvider({}, {}, {})
      const anchorProgram = new Program(idl, fakeProvider)
      const anchorIxCoder = new BorshInstructionCoder(idl)
      const pureProgram = createIdlProgram(idl, PROGRAM_ID, { connection: {}, wallet: {}, opts: {} })

      for (const tc of instructionCases) {
        const ixDef = idl.instructions.find((ix) => ix.name === tc.name)
        const camel = toCamelCase(tc.name)
        const anchorArgs = tc.args.map((v, i) => toAnchorArg(ixDef.args[i].type, v))

        const anchorIx = await anchorProgram.methods[camel](...anchorArgs)
          .accounts(tc.accounts)
          .instruction()
        const pureIx = await pureProgram.methods[camel](...tc.args)
          .accounts(tc.accounts)
          .instruction()

        expect(pureIx.programId.toBase58()).toBe(anchorIx.programId.toBase58())
        expect(Buffer.from(pureIx.data).toString('hex')).toBe(
          Buffer.from(anchorIx.data).toString('hex')
        )
        expect(
          pureIx.keys.map((k) => ({
            pubkey: k.pubkey.toBase58(),
            isSigner: k.isSigner,
            isWritable: k.isWritable,
          }))
        ).toEqual(
          anchorIx.keys.map((k) => ({
            pubkey: k.pubkey.toBase58(),
            isSigner: k.isSigner,
            isWritable: k.isWritable,
          }))
        )

        const namedArgs = Object.fromEntries(
          ixDef.args.map((arg, i) => [arg.name, toAnchorArg(arg.type, tc.args[i])])
        )
        const anchorCoded = anchorIxCoder.encode(tc.name, namedArgs)
        const pureCoded = pureProgram.coder.instruction.encode(tc.name, namedArgs)
        expect(Buffer.from(pureCoded).toString('hex')).toBe(anchorCoded.toString('hex'))
      }
    })

    test(`all 3 ${target} accounts match @coral-xyz/anchor size, encode, and decode byte-for-byte`, async () => {
      const idl = resolveIdl({ target, surface: 'admin', programAddress: PROGRAM_ID })
      const anchorCoder = new Program(idl, new AnchorProvider({}, {}, {})).coder.accounts
      const pureCoder = createIdlCoder(idl).accounts

      for (const accName of ['global', 'pool', 'claimRecord']) {
        expect(pureCoder.size(accName)).toBe(anchorCoder.size(accName))
      }

      const globalCases = [
        { admin: k1, count: 0n, pendingAdmin: PublicKey.default, unwindAuthority: PublicKey.default, state: { active: {} } },
        { admin: k2, count: U64_ABOVE_MAX_SAFE, pendingAdmin: k3, unwindAuthority: k4, state: { frozen: {} } },
        { admin: k5, count: U64_MAX, pendingAdmin: k6, unwindAuthority: k7, state: { unwind: {} } },
      ]
      for (const obj of globalCases) {
        const anchorObj = { ...obj, count: new BN(obj.count.toString(10)) }
        const anchorBytes = await anchorCoder.encode('global', anchorObj)
        const pureBytes = await pureCoder.encode('global', obj)
        expect(Buffer.from(pureBytes).toString('hex')).toBe(anchorBytes.toString('hex'))
        expect(normalizeDecoded(pureCoder.decode('global', anchorBytes))).toEqual(
          normalizeDecoded(anchorCoder.decode('global', anchorBytes))
        )
      }

      const bucketsA = Array.from({ length: 25 }, (_, i) => i * 257)
      const bucketsB = Array.from({ length: 25 }, (_, i) => (i === 24 ? 65535 : i * 100))
      const poolObj = {
        id: U64_ABOVE_MAX_SAFE,
        manager: k1,
        oracle: k2,
        stakeToken: k3,
        receiptToken: k4,
        stakeRate: 105_000n,
        unstakeRate: 104_500n,
        receiptMaxSupply: U64_MAX,
        nonce: 42n,
        withdrawer: k5,
        stakeWindow: { headHour: 500_000n, buckets: bucketsA },
        unstakeWindow: { headHour: U64_MAX, buckets: bucketsB },
        frozen: true,
      }
      const anchorPoolObj = {
        ...poolObj,
        id: new BN(poolObj.id.toString(10)),
        stakeRate: new BN(poolObj.stakeRate.toString(10)),
        unstakeRate: new BN(poolObj.unstakeRate.toString(10)),
        receiptMaxSupply: new BN(poolObj.receiptMaxSupply.toString(10)),
        nonce: new BN(poolObj.nonce.toString(10)),
        stakeWindow: { headHour: new BN(poolObj.stakeWindow.headHour.toString(10)), buckets: bucketsA },
        unstakeWindow: { headHour: new BN(poolObj.unstakeWindow.headHour.toString(10)), buckets: bucketsB },
      }
      const anchorPoolBytes = await anchorCoder.encode('pool', anchorPoolObj)
      const purePoolBytes = await pureCoder.encode('pool', poolObj)
      expect(Buffer.from(purePoolBytes).toString('hex')).toBe(anchorPoolBytes.toString('hex'))
      expect(normalizeDecoded(pureCoder.decode('pool', anchorPoolBytes))).toEqual(
        normalizeDecoded(anchorCoder.decode('pool', anchorPoolBytes))
      )

      for (const fulfilled of [false, true]) {
        const claimObj = {
          poolId: 5n,
          claimer: k8,
          nonce: U64_MAX,
          receiptAmount: U64_ABOVE_MAX_SAFE,
          unstakeRate: 100_000n,
          fulfilled,
        }
        const anchorClaimObj = {
          ...claimObj,
          poolId: new BN(claimObj.poolId.toString(10)),
          nonce: new BN(claimObj.nonce.toString(10)),
          receiptAmount: new BN(claimObj.receiptAmount.toString(10)),
          unstakeRate: new BN(claimObj.unstakeRate.toString(10)),
        }
        const anchorClaimBytes = await anchorCoder.encode('claimRecord', anchorClaimObj)
        const pureClaimBytes = await pureCoder.encode('claimRecord', claimObj)
        expect(Buffer.from(pureClaimBytes).toString('hex')).toBe(anchorClaimBytes.toString('hex'))
        expect(normalizeDecoded(pureCoder.decode('claimRecord', anchorClaimBytes))).toEqual(
          normalizeDecoded(anchorCoder.decode('claimRecord', anchorClaimBytes))
        )
      }
    })
  }

  test('codec works identically with globalThis.Buffer === undefined (pure browser environment)', async () => {
    const idl = resolveIdl({ target: 'deployed', surface: 'admin', programAddress: PROGRAM_ID })
    const anchorCoder = new Program(idl, new AnchorProvider({}, {}, {})).coder.accounts
    const claimObj = {
      poolId: 1n,
      claimer: k1,
      nonce: 9n,
      receiptAmount: 1_000_000n,
      unstakeRate: 100_000n,
      fulfilled: true,
    }
    const expectedClaimBytes = Uint8Array.from(
      await anchorCoder.encode('claimRecord', {
        ...claimObj,
        poolId: new BN('1'),
        nonce: new BN('9'),
        receiptAmount: new BN('1000000'),
        unstakeRate: new BN('100000'),
      })
    )

    const originalBuffer = globalThis.Buffer
    globalThis.Buffer = undefined
    try {
      const pureProgram = createIdlProgram(idl, PROGRAM_ID, { connection: {}, wallet: {}, opts: {} })
      const encoded = await pureProgram.coder.accounts.encode('claimRecord', claimObj)
      expect(encoded instanceof Uint8Array).toBe(true)
      expect(Array.from(encoded)).toEqual(Array.from(expectedClaimBytes))

      const decoded = pureProgram.coder.accounts.decode('claimRecord', encoded)
      expect(toExactU64(decoded.receiptAmount)).toBe(1_000_000)
      expect(decoded.fulfilled).toBe(true)

      const ix = await pureProgram.methods
        .createPool(k2, 100_000n, 100_000n, 0n, k3, null)
        .accounts({
          signer: k1,
          global: globalPda,
          pool: poolPda,
          stakeToken: null,
          receiptToken: k4,
          tokenProgram: TOKEN_PROGRAM_ID,
          systemProgram: SystemProgram.programId,
        })
        .instruction()
      expect(ix.data instanceof Uint8Array).toBe(true)
      expect(ix.data.byteLength).toBe(8 + 32 + 8 + 8 + 8 + 33 + 1)
    } finally {
      globalThis.Buffer = originalBuffer
    }
  })

  test('codec fails closed on malformed discriminators, truncated buffers, non-canonical bools, bad enums, and missing fields', async () => {
    const idl = resolveIdl({ target: 'deployed', surface: 'admin', programAddress: PROGRAM_ID })
    const pureProgram = createIdlProgram(idl, PROGRAM_ID, { connection: {}, wallet: {}, opts: {} })

    const validClaim = Uint8Array.from(
      await pureProgram.coder.accounts.encode('claimRecord', {
        poolId: 0n,
        claimer: k1,
        nonce: 0n,
        receiptAmount: 1n,
        unstakeRate: 100_000n,
        fulfilled: false,
      })
    )
    const badDisc = Uint8Array.from(validClaim)
    badDisc[0] ^= 0xff
    expect(() => pureProgram.coder.accounts.decode('claimRecord', badDisc)).toThrow(/discriminator/i)

    expect(() =>
      pureProgram.coder.accounts.decode('claimRecord', validClaim.subarray(0, validClaim.length - 1))
    ).toThrow(RangeError)

    const badBool = Uint8Array.from(validClaim)
    badBool[badBool.length - 1] = 2
    expect(() => pureProgram.coder.accounts.decode('claimRecord', badBool)).toThrow(/boolean/i)

    const validGlobal = Uint8Array.from(
      await pureProgram.coder.accounts.encode('global', {
        admin: k1,
        count: 0n,
        pendingAdmin: PublicKey.default,
        unwindAuthority: PublicKey.default,
        state: { active: {} },
      })
    )
    const badEnum = Uint8Array.from(validGlobal)
    badEnum[badEnum.length - 1] = 3
    expect(() => pureProgram.coder.accounts.decode('global', badEnum)).toThrow(/discriminant/i)

    await expect(
      pureProgram.coder.accounts.encode('claimRecord', {
        poolId: 0n,
        claimer: k1,
      })
    ).rejects.toThrow(/Missing required field/)

    await expect(
      pureProgram.methods.setRates(100_000n).accounts({ signer: k1, global: globalPda, pool: poolPda }).instruction()
    ).rejects.toThrow(/expects 2 argument/)

    await expect(
      pureProgram.methods.setRates(-1n, 100_000n).accounts({ signer: k1, global: globalPda, pool: poolPda }).instruction()
    ).rejects.toThrow(RangeError)

    await expect(
      pureProgram.methods.setRates(100_000n, U64_MAX + 1n).accounts({ signer: k1, global: globalPda, pool: poolPda }).instruction()
    ).rejects.toThrow(RangeError)

    await expect(
      pureProgram.methods.fulfillSol('yes').accounts({
        signer: k1,
        global: globalPda,
        pool: poolPda,
        claimRecord: k2,
        claimer: k3,
        systemProgram: SystemProgram.programId,
      }).instruction()
    ).rejects.toThrow(TypeError)

    // #97: reject non-plain-object, missing, undefined, and unknown named args
    expect(() => pureProgram.coder.instruction.encode('set_oracle', k1)).toThrow(TypeError)
    expect(() => pureProgram.coder.instruction.encode('propose_admin', k1.toBase58())).toThrow(TypeError)
    expect(() => pureProgram.coder.instruction.encode('propose_admin', null)).toThrow(TypeError)
    expect(() => pureProgram.coder.instruction.encode('propose_admin', { admin: k1 })).toThrow(
      /Unknown argument/
    )
    expect(() => pureProgram.coder.instruction.encode('propose_admin', {})).toThrow(
      /Missing required argument/
    )
    expect(() => pureProgram.coder.instruction.encode('propose_admin', { newAdmin: undefined })).toThrow(
      TypeError
    )
    expect(() =>
      pureProgram.coder.instruction.encode('propose_admin', Object.create({ new_admin: k1 }))
    ).toThrow(TypeError)
    expect(() =>
      pureProgram.coder.instruction.encode('set_oracle', new Uint8Array(32))
    ).toThrow(TypeError)

    const proposeNoneCamel = pureProgram.coder.instruction.encode('propose_admin', { newAdmin: null })
    const proposeNoneSnake = pureProgram.coder.instruction.encode('propose_admin', { new_admin: null })
    expect(Buffer.from(proposeNoneCamel)).toEqual(Buffer.from(proposeNoneSnake))
    expect(proposeNoneCamel.byteLength).toBe(9)
    expect(proposeNoneCamel[8]).toBe(0)

    // #97: accountsStrict disables acc.address / const-PDA auto-resolution and rejects unknown keys
    await expect(
      pureProgram.methods.initialize(k1).accountsStrict({ signer: k1 }).instruction()
    ).rejects.toThrow(/Account `global` not provided/)
    await expect(
      pureProgram.methods.initialize(k1).accountsStrict({ signer: k1, global: globalPda }).instruction()
    ).rejects.toThrow(/Account `systemProgram` not provided/)
    await expect(
      pureProgram.methods
        .unstake(1n)
        .accountsStrict({
          signer: k1,
          payer: k1,
          global: globalPda,
          pool: poolPda,
          receiptToken: k2,
          userReceiptAta: k3,
          claimRecord: k4,
          poolStakeATA: k5,
          userStakeAta: null,
          tokenProgram: TOKEN_PROGRAM_ID,
          systemProgram: SystemProgram.programId,
        })
        .instruction()
    ).rejects.toThrow(/Unknown account `poolStakeATA`/)
    const strictUnstake = await pureProgram.methods
      .unstake(1n)
      .accountsStrict({
        signer: k1,
        payer: k1,
        global: globalPda,
        pool: poolPda,
        receiptToken: k2,
        userReceiptAta: k3,
        claimRecord: k4,
        poolStakeAta: null,
        userStakeAta: null,
        tokenProgram: TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      })
      .instruction()
    expect(strictUnstake.keys[7].pubkey.equals(PROGRAM_ID)).toBe(true)
    expect(strictUnstake.keys[8].pubkey.equals(PROGRAM_ID)).toBe(true)
  })
})
