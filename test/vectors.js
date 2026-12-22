// Reference vectors for the JS, Python, and Rust clients, computed with @solana/web3.js and the
// Anchor coder from the canonical IDLs (`idl/{deployed,deployed-public,latest,latest-public}.json`
// and legacy `synatra-idl.json`): PDAs, public & admin instruction keys and data across deployed
// and latest targets, and account decoding (`Pool`, `ClaimRecord`, `Global`).
// `node test/vectors.js` rewrites test/vectors.json; test/vectors.test.js fails if it is stale.
import { readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import * as anchor from '@coral-xyz/anchor'
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  POOL_ACCOUNT_SIZE,
  POOL_LIFECYCLE_OFFSET,
  SYNATRA_PROGRAM_ADDRESS,
  TOKEN_PROGRAM_ID,
  getClaimRecordV2Pda,
  previewStake,
  previewUnstake,
} from '../src/core.js'
import { resolveIdl } from '../src/resolve-idl.js'

const { BorshAccountsCoder, BorshInstructionCoder, web3 } = anchor
const { BN } = anchor.default
const { PublicKey, SystemProgram } = web3

const PROGRAM_ID = new PublicKey(SYNATRA_PROGRAM_ADDRESS)
const DEVNET_PROGRAM_ID = new PublicKey('G2HTbxYa9XpiZviwnjtTrPCpfRxT8c6L9BvvJFo59ESx')
const USER = new PublicKey('7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU')
const PAYER = new PublicKey('5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d')
const MANAGER = new PublicKey('9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin')
const ORACLE = new PublicKey('MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr')
const DESTINATION = new PublicKey('SysvarRent111111111111111111111111111111111')
const SOL = new PublicKey('So11111111111111111111111111111111111111111')
const USDC = new PublicKey('EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v')
const RECEIPTS = [
  new PublicKey('yso11GJ3cEsFbmLV9XaFNg2rAmH9yN4oNNbGSDUAVq6'),
  new PublicKey('yUSDGaRxJ2Xh4nJdqaR1JRHLxEr7BTCqdnfhSaaETPE'),
]

const pdaFor = (programId, seed) =>
  PublicKey.findProgramAddressSync([Buffer.from(seed)], programId)
const pda = (seed) => pdaFor(PROGRAM_ID, seed)
const ata = (owner, mint) =>
  PublicKey.findProgramAddressSync(
    [owner.toBuffer(), TOKEN_PROGRAM_ID.toBuffer(), mint.toBuffer()],
    ASSOCIATED_TOKEN_PROGRAM_ID
  )[0]

const deployedAdminIdl = resolveIdl({ target: 'deployed', surface: 'admin', programAddress: PROGRAM_ID })
const latestAdminIdl = resolveIdl({ target: 'latest', surface: 'admin', programAddress: PROGRAM_ID })

const deployedIxCoder = new BorshInstructionCoder(deployedAdminIdl)
const latestIxCoder = new BorshInstructionCoder(latestAdminIdl)
const accountsCoder = new BorshAccountsCoder(deployedAdminIdl)
const latestAccountsCoder = new BorshAccountsCoder(latestAdminIdl)

const meta = (pubkey, signer, writable) => ({ pubkey: pubkey.toBase58(), signer, writable })

function buildKeysFromIdl(idl, ixName, map) {
  const ix = idl.instructions.find((i) => i.name === ixName)
  if (!ix) throw new Error(`Missing instruction ${ixName} in IDL`)
  return ix.accounts.map((a) => {
    const pubkey = a.address ? new PublicKey(a.address) : map[a.name]
    if (!pubkey) throw new Error(`Missing account ${a.name} for ${ixName}`)
    return meta(pubkey, Boolean(a.signer), Boolean(a.writable))
  })
}

export const buildVectors = async () => {
  const pdas = ['global', 'pool-0', 'pool-1', 'pool-5', 'claim-0-0', 'claim-1-42'].map((seed) => {
    const [address, bump] = pda(seed)
    return { seed, address: address.toBase58(), bump }
  })
  const customProgramPdas = ['global', 'pool-0', 'pool-5', 'claim-5-7'].map((seed) => {
    const [address, bump] = pdaFor(DEVNET_PROGRAM_ID, seed)
    return { seed, address: address.toBase58(), bump }
  })
  const claimPdas = [
    ['0', '0'],
    ['1', '42'],
    ['100000', '18446744073709551615'],
    ['18446744073709551615', '18446744073709551615'],
  ].map(([poolId, nonce]) => {
    const [address, bump] = PublicKey.findProgramAddressSync(
      [Buffer.from(`claim-${poolId}-`), Buffer.from(nonce)],
      PROGRAM_ID
    )
    return { poolId, nonce, address: address.toBase58(), bump }
  })
  const claimV2Pdas = [
    ['0', USER, '0'],
    ['1', USER, '42'],
    ['5', PAYER, '18446744073709551615'],
  ].map(([poolId, signer, claimSeed]) => {
    const pool = pda(`pool-${poolId}`)[0]
    const seedBytes = Buffer.alloc(8)
    seedBytes.writeBigUInt64LE(BigInt(claimSeed), 0)
    const [address, bump] = PublicKey.findProgramAddressSync(
      [Buffer.from('claim-v2'), pool.toBuffer(), signer.toBuffer(), seedBytes],
      PROGRAM_ID
    )
    if (!address.equals(getClaimRecordV2Pda(PROGRAM_ID, poolId, signer, claimSeed))) {
      throw new Error(`getClaimRecordV2Pda mismatch for pool=${poolId}, seed=${claimSeed}`)
    }
    return { poolId, signer: signer.toBase58(), claimSeed, address: address.toBase58(), bump }
  })
  const atas = [
    [USER, SOL],
    [USER, USDC],
    [pda('pool-1')[0], USDC],
  ].map(([owner, mint]) => ({
    owner: owner.toBase58(),
    mint: mint.toBase58(),
    address: ata(owner, mint).toBase58(),
  }))

  const globalPda = pda('global')[0]
  const pool0 = pda('pool-0')[0]
  const pool1 = pda('pool-1')[0]
  const pool2 = pda('pool-2')[0]
  const claim0_4 = pda('claim-0-4')[0]
  const claim1_42 = pda('claim-1-42')[0]
  const amount = '1000000000'

  // Legacy-compatible `instructions` array (deployed public instructions)
  const instructions = [
    {
      name: 'stake_sol',
      poolId: 0,
      amount,
      keys: buildKeysFromIdl(deployedAdminIdl, 'stake_sol', {
        signer: USER,
        payer: USER,
        pool: pool0,
        receipt_token: RECEIPTS[0],
        user_receipt_ata: ata(USER, RECEIPTS[0]),
      }),
      data: deployedIxCoder.encode('stake_sol', { amount: new BN(amount) }).toString('hex'),
    },
    {
      name: 'stake_token',
      poolId: 1,
      amount,
      keys: buildKeysFromIdl(deployedAdminIdl, 'stake_token', {
        signer: USER,
        payer: USER,
        pool: pool1,
        stake_token: USDC,
        receipt_token: RECEIPTS[1],
        user_stake_ata: ata(USER, USDC),
        user_receipt_ata: ata(USER, RECEIPTS[1]),
        pool_stake_ata: ata(pool1, USDC),
      }),
      data: deployedIxCoder.encode('stake_token', { amount: new BN(amount) }).toString('hex'),
    },
    {
      name: 'unstake',
      poolId: 1,
      nonce: 42,
      amount,
      keys: buildKeysFromIdl(deployedAdminIdl, 'unstake', {
        signer: USER,
        payer: USER,
        pool: pool1,
        receipt_token: RECEIPTS[1],
        user_receipt_ata: ata(USER, RECEIPTS[1]),
        claim_record: claim1_42,
      }),
      data: deployedIxCoder.encode('unstake', { receipt_amount: new BN(amount) }).toString('hex'),
    },
  ]

  // Latest-target public instructions (captures account & writable changes, plus separate payer)
  const latestPublicInstructions = [
    {
      name: 'stake_sol',
      poolId: 0,
      amount,
      payer: PAYER.toBase58(),
      keys: buildKeysFromIdl(latestAdminIdl, 'stake_sol', {
        signer: USER,
        payer: PAYER,
        pool: pool0,
        receipt_token: RECEIPTS[0],
        user_receipt_ata: ata(USER, RECEIPTS[0]),
      }),
      data: latestIxCoder.encode('stake_sol', { amount: new BN(amount) }).toString('hex'),
    },
    {
      name: 'stake_token',
      poolId: 1,
      amount,
      keys: buildKeysFromIdl(latestAdminIdl, 'stake_token', {
        signer: USER,
        payer: USER,
        pool: pool1,
        stake_token: USDC,
        receipt_token: RECEIPTS[1],
        user_stake_ata: ata(USER, USDC),
        user_receipt_ata: ata(USER, RECEIPTS[1]),
        pool_stake_ata: ata(pool1, USDC),
      }),
      data: latestIxCoder.encode('stake_token', { amount: new BN(amount) }).toString('hex'),
    },
    {
      name: 'unstake',
      poolId: 1,
      nonce: 42,
      amount,
      keys: buildKeysFromIdl(latestAdminIdl, 'unstake', {
        signer: USER,
        payer: USER,
        pool: pool1,
        receipt_token: RECEIPTS[1],
        user_receipt_ata: ata(USER, RECEIPTS[1]),
        claim_record: claim1_42,
      }),
      data: latestIxCoder.encode('unstake', { receipt_amount: new BN(amount) }).toString('hex'),
    },
    {
      name: 'unstake_v2',
      poolId: 1,
      claimSeed: '42',
      amount,
      payer: PAYER.toBase58(),
      keys: buildKeysFromIdl(latestAdminIdl, 'unstake_v2', {
        signer: USER,
        payer: PAYER,
        pool: pool1,
        receipt_token: RECEIPTS[1],
        user_receipt_ata: ata(USER, RECEIPTS[1]),
        claim_record: getClaimRecordV2Pda(PROGRAM_ID, 1, USER, '42'),
      }),
      data: latestIxCoder
        .encode('unstake_v2', { receipt_amount: new BN(amount), claim_seed: new BN('42') })
        .toString('hex'),
    },
    {
      name: 'instant_unstake_sol',
      poolId: 0,
      amount,
      minPayoutOut: '999000000',
      keys: buildKeysFromIdl(latestAdminIdl, 'instant_unstake_sol', {
        signer: USER,
        pool: pool0,
        receipt_token: RECEIPTS[0],
        user_receipt_ata: ata(USER, RECEIPTS[0]),
      }),
      data: latestIxCoder
        .encode('instant_unstake_sol', {
          receipt_amount: new BN(amount),
          min_payout_out: new BN('999000000'),
        })
        .toString('hex'),
    },
    {
      name: 'instant_unstake_token',
      poolId: 1,
      amount,
      minPayoutOut: '999000000',
      payer: PAYER.toBase58(),
      keys: buildKeysFromIdl(latestAdminIdl, 'instant_unstake_token', {
        signer: USER,
        payer: PAYER,
        pool: pool1,
        stake_token: USDC,
        receipt_token: RECEIPTS[1],
        user_receipt_ata: ata(USER, RECEIPTS[1]),
        pool_stake_ata: ata(pool1, USDC),
        user_stake_ata: ata(USER, USDC),
      }),
      data: latestIxCoder
        .encode('instant_unstake_token', {
          receipt_amount: new BN(amount),
          min_payout_out: new BN('999000000'),
        })
        .toString('hex'),
    },
    {
      name: 'fulfill_sol_from_treasury',
      poolId: 0,
      nonce: '4',
      signer: PAYER.toBase58(),
      claimer: USER.toBase58(),
      claimRecord: claim0_4.toBase58(),
      keys: buildKeysFromIdl(latestAdminIdl, 'fulfill_sol_from_treasury', {
        signer: PAYER,
        pool: pool0,
        claim_record: claim0_4,
        claimer: USER,
      }),
      data: latestIxCoder.encode('fulfill_sol_from_treasury', {}).toString('hex'),
    },
    {
      name: 'fulfill_token_from_treasury',
      poolId: 1,
      nonce: '42',
      signer: PAYER.toBase58(),
      claimer: USER.toBase58(),
      stakeToken: USDC.toBase58(),
      claimRecord: claim1_42.toBase58(),
      keys: buildKeysFromIdl(latestAdminIdl, 'fulfill_token_from_treasury', {
        signer: PAYER,
        pool: pool1,
        claim_record: claim1_42,
        stake_token: USDC,
        claimer: USER,
        pool_stake_ata: ata(pool1, USDC),
        claimer_stake_ata: ata(USER, USDC),
      }),
      data: latestIxCoder.encode('fulfill_token_from_treasury', {}).toString('hex'),
    },
  ]

  // Admin instructions across both `deployed` and `latest` targets
  const buildAdminCases = (idl, coder, target) => {
    const createPoolUnstakeRate = target === 'latest' ? '99999' : '100000'
    const splCreatePoolKeys = [
      ...buildKeysFromIdl(idl, 'create_pool', {
        signer: USER,
        global: globalPda,
        pool: pool2,
        receipt_token: RECEIPTS[1],
      }),
      ...(target === 'latest' ? [meta(USDC, false, false)] : []),
    ]
    const cases = [
      {
        target,
        name: 'initialize',
        params: {
          signer: USER.toBase58(),
          admin: MANAGER.toBase58(),
          count: '0',
          allow_public_pool_creation: false,
        },
        keys: buildKeysFromIdl(idl, 'initialize', { signer: USER, global: globalPda }),
        data: coder
          .encode('initialize', {
            admin: MANAGER,
            count: new BN(0),
          })
          .toString('hex'),
      },
      {
        target,
        name: 'create_pool',
        params: {
          signer: USER.toBase58(),
          pool_id: 2,
          manager: MANAGER.toBase58(),
          oracle: ORACLE.toBase58(),
          withdrawer: PAYER.toBase58(),
          stake_token: USDC.toBase58(),
          receipt_token: RECEIPTS[1].toBase58(),
          stake_rate: '100000',
          unstake_rate: createPoolUnstakeRate,
          receipt_max_supply: '1000000000000',
          nonce: '0',
        },
        keys: splCreatePoolKeys,
        data: coder
          .encode('create_pool', {
            manager: MANAGER,
            stake_token: USDC,
            stake_rate: new BN(100_000),
            unstake_rate: new BN(createPoolUnstakeRate),
            receipt_max_supply: new BN('1000000000000'),
            nonce: new BN(0),
            oracle: ORACLE,
            withdrawer: PAYER,
          })
          .toString('hex'),
      },
      {
        target,
        name: 'set_rates',
        params: {
          signer: ORACLE.toBase58(),
          pool_id: 0,
          stake_rate: '105000',
          unstake_rate: '104500',
        },
        keys: buildKeysFromIdl(idl, 'set_rates', { signer: ORACLE, pool: pool0 }),
        data: coder
          .encode('set_rates', {
            stake_rate: new BN(105_000),
            unstake_rate: new BN(104_500),
          })
          .toString('hex'),
      },
      {
        target,
        name: 'update_limit',
        params: {
          manager: MANAGER.toBase58(),
          pool_id: 1,
          new_limit: '5000000000',
        },
        keys: buildKeysFromIdl(idl, 'update_limit', { manager: MANAGER, pool: pool1 }),
        data: coder.encode('update_limit', { new_limit: new BN('5000000000') }).toString('hex'),
      },
      {
        target,
        name: 'fulfill_sol',
        params: {
          signer: MANAGER.toBase58(),
          pool_id: 0,
          nonce: 4,
          claimer: USER.toBase58(),
        },
        keys: buildKeysFromIdl(idl, 'fulfill_sol', {
          signer: MANAGER,
          pool: pool0,
          claim_record: claim0_4,
          claimer: USER,
        }),
        data: coder.encode('fulfill_sol', {}).toString('hex'),
      },
      {
        target,
        name: 'fulfill_token',
        params: {
          signer: MANAGER.toBase58(),
          pool_id: 1,
          nonce: 42,
          stake_token: USDC.toBase58(),
          claimer: USER.toBase58(),
        },
        keys: buildKeysFromIdl(idl, 'fulfill_token', {
          signer: MANAGER,
          pool: pool1,
          claim_record: claim1_42,
          stake_token: USDC,
          claimer: USER,
          fulfiller_stake_ata: ata(MANAGER, USDC),
          claimer_stake_ata: ata(USER, USDC),
        }),
        data: coder.encode('fulfill_token', {}).toString('hex'),
      },
      {
        target,
        name: 'withdraw_sol',
        params: {
          manager: MANAGER.toBase58(),
          pool_id: 0,
          amount: '500000000',
          destination: DESTINATION.toBase58(),
        },
        keys: buildKeysFromIdl(idl, 'withdraw_sol', {
          manager: MANAGER,
          pool: pool0,
          destination: DESTINATION,
        }),
        data: coder.encode('withdraw_sol', { amount: new BN(500_000_000) }).toString('hex'),
      },
        {
          target,
          name: 'withdraw_token',
          params: {
            manager: MANAGER.toBase58(),
            pool_id: 1,
            amount: '250000000',
            token_mint: USDC.toBase58(),
            destination: DESTINATION.toBase58(),
          },
          keys: buildKeysFromIdl(idl, 'withdraw_token', {
            manager: MANAGER,
            pool: pool1,
            token: USDC,
            destination: DESTINATION,
            pool_ata: ata(pool1, USDC),
            destination_ata: ata(DESTINATION, USDC),
          }),
          data: coder.encode('withdraw_token', { amount: new BN(250_000_000) }).toString('hex'),
        },
        {
          target,
          name: 'update_limit',
          variant: 'u64_max',
          params: {
            manager: MANAGER.toBase58(),
            pool_id: 1,
            new_limit: '18446744073709551615',
          },
          keys: buildKeysFromIdl(idl, 'update_limit', { manager: MANAGER, pool: pool1 }),
          data: coder.encode('update_limit', { new_limit: new BN('18446744073709551615') }).toString('hex'),
        },
        {
          target,
          name: 'withdraw_sol',
          variant: 'gt_2_53',
          params: {
            manager: MANAGER.toBase58(),
            pool_id: 0,
            amount: '9007199254740993',
            destination: DESTINATION.toBase58(),
          },
          keys: buildKeysFromIdl(idl, 'withdraw_sol', {
            manager: MANAGER,
            pool: pool0,
            destination: DESTINATION,
          }),
          data: coder.encode('withdraw_sol', { amount: new BN('9007199254740993') }).toString('hex'),
        },
    ]

    cases.push(
        {
          target,
          name: 'create_pool',
          variant: 'roles_none',
          params: {
            signer: USER.toBase58(),
            pool_id: 2,
            manager: MANAGER.toBase58(),
            oracle: null,
            withdrawer: null,
            stake_token: USDC.toBase58(),
            receipt_token: RECEIPTS[1].toBase58(),
            stake_rate: '100000',
            unstake_rate: createPoolUnstakeRate,
            receipt_max_supply: '1000000000000',
            nonce: '0',
          },
          keys: splCreatePoolKeys,
          data: coder
            .encode('create_pool', {
              manager: MANAGER,
              stake_token: USDC,
              stake_rate: new BN(100_000),
              unstake_rate: new BN(createPoolUnstakeRate),
              receipt_max_supply: new BN('1000000000000'),
              nonce: new BN(0),
              oracle: null,
              withdrawer: null,
            })
            .toString('hex'),
        },
        {
          target,
          name: 'set_rates',
          variant: 'as_admin',
          params: {
            signer: USER.toBase58(),
            pool_id: 0,
            stake_rate: '105000',
            unstake_rate: '104500',
            include_global: true,
          },
          keys: [
            ...buildKeysFromIdl(idl, 'set_rates', { signer: USER, pool: pool0 }),
            meta(globalPda, false, false),
          ],
          data: coder
            .encode('set_rates', {
              stake_rate: new BN(105_000),
              unstake_rate: new BN(104_500),
            })
            .toString('hex'),
        },
        {
          target,
          name: 'update_limit',
          variant: 'as_admin',
          params: {
            manager: USER.toBase58(),
            pool_id: 1,
            new_limit: '5000000000',
            include_global: true,
          },
          keys: [
            ...buildKeysFromIdl(idl, 'update_limit', { manager: USER, pool: pool1 }),
            meta(globalPda, false, false),
          ],
          data: coder.encode('update_limit', { new_limit: new BN('5000000000') }).toString('hex'),
        },
        {
          target,
          name: 'withdraw_sol',
          variant: 'as_admin',
          params: {
            manager: USER.toBase58(),
            pool_id: 0,
            amount: '500000000',
            destination: DESTINATION.toBase58(),
            include_global: true,
          },
          keys: [
            ...buildKeysFromIdl(idl, 'withdraw_sol', {
              manager: USER,
              pool: pool0,
              destination: DESTINATION,
            }),
            meta(globalPda, false, false),
          ],
          data: coder.encode('withdraw_sol', { amount: new BN(500_000_000) }).toString('hex'),
        },
        {
          target,
          name: 'withdraw_token',
          variant: 'as_admin',
          params: {
            manager: USER.toBase58(),
            pool_id: 1,
            amount: '250000000',
            token_mint: USDC.toBase58(),
            destination: DESTINATION.toBase58(),
            include_global: true,
          },
          keys: [
            ...buildKeysFromIdl(idl, 'withdraw_token', {
              manager: USER,
              pool: pool1,
              token: USDC,
              destination: DESTINATION,
              pool_ata: ata(pool1, USDC),
              destination_ata: ata(DESTINATION, USDC),
            }),
            meta(globalPda, false, false),
          ],
          data: coder.encode('withdraw_token', { amount: new BN(250_000_000) }).toString('hex'),
        },
        {
          target,
          name: 'update_admin',
          params: {
            signer: USER.toBase58(),
            new_admin: MANAGER.toBase58(),
          },
          keys: buildKeysFromIdl(idl, 'update_admin', { signer: USER, global: globalPda }),
          data: coder.encode('update_admin', { new_admin: MANAGER }).toString('hex'),
        },
        {
          target,
          name: 'update_manager',
          params: {
            signer: USER.toBase58(),
            pool_id: 0,
            new_manager: MANAGER.toBase58(),
          },
          keys: buildKeysFromIdl(idl, 'update_manager', {
            signer: USER,
            global: globalPda,
            pool: pool0,
          }),
          data: coder.encode('update_manager', { new_manager: MANAGER }).toString('hex'),
        },
        {
          target,
          name: 'update_oracle',
          variant: 'set',
          params: {
            signer: USER.toBase58(),
            pool_id: 0,
            new_oracle: ORACLE.toBase58(),
          },
          keys: buildKeysFromIdl(idl, 'update_oracle', {
            signer: USER,
            global: globalPda,
            pool: pool0,
          }),
          data: coder.encode('update_oracle', { new_oracle: ORACLE }).toString('hex'),
        },
        {
          target,
          name: 'update_oracle',
          variant: 'unset',
          params: {
            signer: USER.toBase58(),
            pool_id: 0,
            new_oracle: null,
          },
          keys: buildKeysFromIdl(idl, 'update_oracle', {
            signer: USER,
            global: globalPda,
            pool: pool0,
          }),
          data: coder.encode('update_oracle', { new_oracle: PublicKey.default }).toString('hex'),
        },
        {
          target,
          name: 'update_withdrawer',
          variant: 'set',
          params: {
            signer: USER.toBase58(),
            pool_id: 0,
            new_withdrawer: PAYER.toBase58(),
          },
          keys: buildKeysFromIdl(idl, 'update_withdrawer', {
            signer: USER,
            global: globalPda,
            pool: pool0,
          }),
          data: coder.encode('update_withdrawer', { new_withdrawer: PAYER }).toString('hex'),
        },
        {
          target,
          name: 'update_withdrawer',
          variant: 'unset',
          params: {
            signer: USER.toBase58(),
            pool_id: 0,
            new_withdrawer: null,
          },
          keys: buildKeysFromIdl(idl, 'update_withdrawer', {
            signer: USER,
            global: globalPda,
            pool: pool0,
          }),
          data: coder
            .encode('update_withdrawer', { new_withdrawer: PublicKey.default })
            .toString('hex'),
        },
        {
          target,
          name: 'migrate_pool',
          params: {
            signer: USER.toBase58(),
            pool_id: 0,
          },
          keys: buildKeysFromIdl(idl, 'migrate_pool', {
            signer: USER,
            global: globalPda,
            pool: pool0,
          }),
          data: coder.encode('migrate_pool', {}).toString('hex'),
        }
      )

    if (target === 'latest') {
      cases.push(
        {
          target,
          name: 'create_pool',
          variant: 'native_sol',
          params: {
            signer: USER.toBase58(),
            pool_id: 0,
            manager: MANAGER.toBase58(),
            oracle: ORACLE.toBase58(),
            withdrawer: PAYER.toBase58(),
            stake_token: SOL.toBase58(),
            receipt_token: RECEIPTS[0].toBase58(),
            stake_rate: '100000',
            unstake_rate: '99999',
            receipt_max_supply: '1000000000000',
            nonce: '0',
          },
          keys: buildKeysFromIdl(idl, 'create_pool', {
            signer: USER,
            global: globalPda,
            pool: pool0,
            receipt_token: RECEIPTS[0],
          }),
          data: coder
            .encode('create_pool', {
              manager: MANAGER,
              stake_token: SOL,
              stake_rate: new BN(100_000),
              unstake_rate: new BN(99_999),
              receipt_max_supply: new BN('1000000000000'),
              nonce: new BN(0),
              oracle: ORACLE,
              withdrawer: PAYER,
            })
            .toString('hex'),
        },
        {
          target,
          name: 'fulfill_sol',
          variant: 'claim_v2',
          params: {
            signer: MANAGER.toBase58(),
            pool_id: 0,
            claim_seed: '99',
            claimer: USER.toBase58(),
          },
          keys: buildKeysFromIdl(idl, 'fulfill_sol', {
            signer: MANAGER,
            pool: pool0,
            claim_record: getClaimRecordV2Pda(PROGRAM_ID, 0, USER, '99'),
            claimer: USER,
          }),
          data: coder.encode('fulfill_sol', {}).toString('hex'),
        },
        {
          target,
          name: 'fulfill_token',
          variant: 'claim_v2',
          params: {
            signer: MANAGER.toBase58(),
            pool_id: 1,
            claim_seed: '77',
            stake_token: USDC.toBase58(),
            claimer: USER.toBase58(),
          },
          keys: buildKeysFromIdl(idl, 'fulfill_token', {
            signer: MANAGER,
            pool: pool1,
            claim_record: getClaimRecordV2Pda(PROGRAM_ID, 1, USER, '77'),
            stake_token: USDC,
            claimer: USER,
            fulfiller_stake_ata: ata(MANAGER, USDC),
            claimer_stake_ata: ata(USER, USDC),
          }),
          data: coder.encode('fulfill_token', {}).toString('hex'),
        },
        {
          target,
          name: 'pause',
          params: {
            signer: USER.toBase58(),
            pool_id: 0,
          },
          keys: buildKeysFromIdl(idl, 'pause', {
            signer: USER,
            global: globalPda,
            pool: pool0,
          }),
          data: coder.encode('pause', {}).toString('hex'),
        },
        {
          target,
          name: 'restart',
          params: {
            signer: USER.toBase58(),
            pool_id: 0,
          },
          keys: buildKeysFromIdl(idl, 'restart', {
            signer: USER,
            global: globalPda,
            pool: pool0,
          }),
          data: coder.encode('restart', {}).toString('hex'),
        },
        {
          target,
          name: 'trigger_unwind',
          variant: 'manager',
          params: {
            signer: MANAGER.toBase58(),
            pool_id: 0,
            include_global: false,
          },
          keys: buildKeysFromIdl(idl, 'trigger_unwind', {
            signer: MANAGER,
            pool: pool0,
          }),
          data: coder.encode('trigger_unwind', {}).toString('hex'),
        },
        {
          target,
          name: 'trigger_unwind',
          variant: 'as_admin',
          params: {
            signer: USER.toBase58(),
            pool_id: 0,
            include_global: true,
          },
          keys: [
            ...buildKeysFromIdl(idl, 'trigger_unwind', {
              signer: USER,
              pool: pool0,
            }),
            meta(globalPda, false, false),
          ],
          data: coder.encode('trigger_unwind', {}).toString('hex'),
        },
        {
          target,
          name: 'propose_admin',
          params: {
            signer: USER.toBase58(),
            new_admin: MANAGER.toBase58(),
            delay_secs: '86400',
          },
          keys: buildKeysFromIdl(idl, 'propose_admin', {
            signer: USER,
            global: globalPda,
          }),
          data: coder
            .encode('propose_admin', { new_admin: MANAGER, delay_secs: new BN('86400') })
            .toString('hex'),
        },
        {
          target,
          name: 'accept_admin',
          params: {
            signer: MANAGER.toBase58(),
          },
          keys: buildKeysFromIdl(idl, 'accept_admin', {
            signer: MANAGER,
            global: globalPda,
          }),
          data: coder.encode('accept_admin', {}).toString('hex'),
        },
        {
          target,
          name: 'cancel_admin_proposal',
          params: {
            signer: USER.toBase58(),
          },
          keys: buildKeysFromIdl(idl, 'cancel_admin_proposal', {
            signer: USER,
            global: globalPda,
          }),
          data: coder.encode('cancel_admin_proposal', {}).toString('hex'),
        }
      )
    }

    return cases
  }

  const adminInstructions = [
    ...buildAdminCases(deployedAdminIdl, deployedIxCoder, 'deployed'),
    ...buildAdminCases(latestAdminIdl, latestIxCoder, 'latest'),
  ]

  const pool = {
    id: '1',
    manager: USER.toBase58(),
    oracle: SystemProgram.programId.toBase58(),
    stake_token: USDC.toBase58(),
    receipt_token: RECEIPTS[1].toBase58(),
    stake_rate: '104321',
    unstake_rate: '104000',
    receipt_max_supply: '18446744073709551615',
    nonce: '42',
    withdrawer: PAYER.toBase58(),
  }
  const claim = {
    pool_id: '1',
    claimer: USER.toBase58(),
    nonce: '41',
    receipt_amount: '2500000',
    unstake_rate: '104000',
    fulfilled: true,
  }
  const globalAccount = {
    admin: MANAGER.toBase58(),
    count: '6',
  }
  const toBn = (o) =>
    Object.fromEntries(
      Object.entries(o).map(([k, v]) => [
        k,
        typeof v === 'boolean' || typeof v === 'number'
          ? v
          : v.length < 32
            ? new BN(v)
            : new PublicKey(v),
      ])
    )
  const padPool336 = (encoded208, lifecycleByte = 0) => {
    const buf = Buffer.alloc(POOL_ACCOUNT_SIZE)
    buf.set(encoded208, 0)
    buf[POOL_LIFECYCLE_OFFSET] = lifecycleByte
    return buf
  }
  const poolFields = { ...pool, lifecycle: 'active' }
  const accounts = [
    {
      name: 'Pool',
      fields: poolFields,
      data: padPool336(await accountsCoder.encode('Pool', toBn(pool)), 0).toString('base64'),
    },
    {
      name: 'ClaimRecord',
      fields: claim,
      data: (await accountsCoder.encode('ClaimRecord', toBn(claim))).toString('base64'),
    },
    {
      name: 'Global',
      fields: globalAccount,
      data: (await accountsCoder.encode('Global', toBn(globalAccount))).toString('base64'),
    },
  ]

  const latestPool = {
    ...pool,
  }
  const latestPoolFields = { ...latestPool, lifecycle: 'active' }
  const latestGlobalAccount = {
    admin: MANAGER.toBase58(),
    count: '6',
    legacy_reserved: 0,
    pending_admin: ORACLE.toBase58(),
    pending_admin_ready_at: '1760000000',
  }
  const latestAccounts = [
    {
      name: 'Pool',
      fields: latestPoolFields,
      data: padPool336(await latestAccountsCoder.encode('Pool', toBn(latestPool)), 0).toString(
        'base64'
      ),
    },
    {
      name: 'ClaimRecord',
      fields: claim,
      data: (await latestAccountsCoder.encode('ClaimRecord', toBn(claim))).toString('base64'),
    },
    {
      name: 'Global',
      fields: latestGlobalAccount,
      data: (
        await latestAccountsCoder.encode('Global', toBn(latestGlobalAccount))
      ).toString('base64'),
    },
  ]

  const rateMath = [
    {
      kind: 'stake',
      amount: '1000000000',
      rate: '104321',
      expected: previewStake(1_000_000_000n, 104_321n).toString(),
    },
    {
      kind: 'unstake',
      amount: '2500000',
      rate: '104000',
      expected: previewUnstake(2_500_000n, 104_000n).toString(),
    },
    {
      kind: 'stake',
      amount: '9007199254740993',
      rate: '104321',
      expected: previewStake(9_007_199_254_740_993n, 104_321n).toString(),
    },
    {
      kind: 'stake',
      amount: '18446744073709551615',
      rate: '104321',
      expected: previewStake(18_446_744_073_709_551_615n, 104_321n).toString(),
    },
    {
      kind: 'unstake',
      amount: '9007199254740993',
      rate: '104000',
      expected: previewUnstake(9_007_199_254_740_993n, 104_000n).toString(),
    },
    {
      kind: 'unstake',
      amount: '18446744073709551615',
      rate: '99999',
      expected: previewUnstake(18_446_744_073_709_551_615n, 99_999n).toString(),
    },
  ]

  const largeU64ClaimNonce = '9007199254740993'
  const largeU64ClaimPda = PublicKey.findProgramAddressSync(
    [Buffer.from('claim-1-'), Buffer.from(largeU64ClaimNonce)],
    PROGRAM_ID
  )[0]
  const largeU64Instructions = [
    {
      name: 'stake_sol',
      poolId: 0,
      amount: '9007199254740993',
      keys: buildKeysFromIdl(deployedAdminIdl, 'stake_sol', {
        signer: USER,
        payer: USER,
        pool: pool0,
        receipt_token: RECEIPTS[0],
        user_receipt_ata: ata(USER, RECEIPTS[0]),
      }),
      data: deployedIxCoder
        .encode('stake_sol', { amount: new BN('9007199254740993') })
        .toString('hex'),
    },
    {
      name: 'stake_token',
      poolId: 1,
      amount: '18446744073709551615',
      keys: buildKeysFromIdl(deployedAdminIdl, 'stake_token', {
        signer: USER,
        payer: USER,
        pool: pool1,
        stake_token: USDC,
        receipt_token: RECEIPTS[1],
        user_stake_ata: ata(USER, USDC),
        user_receipt_ata: ata(USER, RECEIPTS[1]),
        pool_stake_ata: ata(pool1, USDC),
      }),
      data: deployedIxCoder
        .encode('stake_token', { amount: new BN('18446744073709551615') })
        .toString('hex'),
    },
    {
      name: 'unstake',
      poolId: 1,
      nonce: largeU64ClaimNonce,
      amount: '18446744073709551615',
      keys: buildKeysFromIdl(deployedAdminIdl, 'unstake', {
        signer: USER,
        payer: USER,
        pool: pool1,
        receipt_token: RECEIPTS[1],
        user_receipt_ata: ata(USER, RECEIPTS[1]),
        claim_record: largeU64ClaimPda,
      }),
      data: deployedIxCoder
        .encode('unstake', { receipt_amount: new BN('18446744073709551615') })
        .toString('hex'),
    },
  ]

  return {
    programId: PROGRAM_ID.toBase58(),
    devnetProgramId: DEVNET_PROGRAM_ID.toBase58(),
    user: USER.toBase58(),
    payer: PAYER.toBase58(),
    manager: MANAGER.toBase58(),
    oracle: ORACLE.toBase58(),
    destination: DESTINATION.toBase58(),
    receiptMints: RECEIPTS.map((r) => r.toBase58()),
    pdas,
    customProgramPdas,
    claimPdas,
    claimV2Pdas,
    atas,
    instructions,
    latestPublicInstructions,
    largeU64Instructions,
    adminInstructions,
    accounts,
    latestAccounts,
    rateMath,
  }
}

function isExecutedDirectly(metaUrl) {
  if (!process.argv[1]) return false
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(metaUrl))
  } catch {
    return false
  }
}

if (isExecutedDirectly(import.meta.url)) {
  const args = process.argv.slice(2)
  let check = false
  for (const arg of args) {
    if (arg === '--check') {
      check = true
    } else {
      console.error(`Unknown CLI argument: ${arg}`)
      process.exit(1)
    }
  }
  const vectorsPath = fileURLToPath(new URL('./vectors.json', import.meta.url))
  const expected = JSON.stringify(await buildVectors(), null, 2) + '\n'
  if (check) {
    let actual
    try {
      actual = readFileSync(vectorsPath, 'utf8')
    } catch {
      console.error(`Missing ${vectorsPath}; run \`npm run vectors\``)
      process.exit(1)
    }
    if (actual !== expected) {
      console.error('test/vectors.json is out of date; run `npm run vectors`')
      process.exit(1)
    }
    console.log(`Vectors check passed: ${vectorsPath}`)
  } else {
    writeFileSync(vectorsPath, expected)
    console.log(`wrote ${vectorsPath}`)
  }
}
