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
  SYNATRA_PROGRAM_ADDRESS,
  TOKEN_PROGRAM_ID,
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

function buildKeysFromIdl(idl, ixName, map, programId = PROGRAM_ID) {
  const ix = idl.instructions.find((i) => i.name === ixName)
  if (!ix) throw new Error(`Missing instruction ${ixName} in IDL`)
  return ix.accounts.map((a) => {
    if (a.address) {
      return meta(new PublicKey(a.address), Boolean(a.signer), Boolean(a.writable))
    }
    let pubkey = map[a.name]
    if (pubkey === undefined && a.name === 'global') {
      pubkey = pdaFor(programId, 'global')[0]
    }
    if (a.optional && (pubkey === null || pubkey === undefined)) {
      return meta(programId, false, false)
    }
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

  // Deployed public instructions (v3.0.0)
  const instructions = [
    {
      name: 'stake_sol',
      poolId: 0,
      amount,
      keys: buildKeysFromIdl(deployedAdminIdl, 'stake_sol', {
        signer: USER,
        payer: USER,
        global: globalPda,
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
        global: globalPda,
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
        global: globalPda,
        pool: pool1,
        receipt_token: RECEIPTS[1],
        user_receipt_ata: ata(USER, RECEIPTS[1]),
        claim_record: claim1_42,
        pool_stake_ata: null,
        user_stake_ata: null,
      }),
      data: deployedIxCoder.encode('unstake', { receipt_amount: new BN(amount) }).toString('hex'),
    },
  ]

  // Latest-target (Case 2) public instructions
  const latestPublicInstructions = [
    {
      name: 'stake_sol',
      variant: 'default',
      poolId: 0,
      amount,
      payer: PAYER.toBase58(),
      keys: buildKeysFromIdl(latestAdminIdl, 'stake_sol', {
        signer: USER,
        payer: PAYER,
        global: globalPda,
        pool: pool0,
        receipt_token: RECEIPTS[0],
        user_receipt_ata: ata(USER, RECEIPTS[0]),
      }),
      data: latestIxCoder.encode('stake_sol', { amount: new BN(amount) }).toString('hex'),
    },
    {
      name: 'stake_token',
      variant: 'default',
      poolId: 1,
      amount,
      keys: buildKeysFromIdl(latestAdminIdl, 'stake_token', {
        signer: USER,
        payer: USER,
        global: globalPda,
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
      variant: 'claim',
      poolId: 1,
      nonce: 42,
      amount,
      fromTreasury: false,
      isSol: false,
      keys: buildKeysFromIdl(latestAdminIdl, 'unstake', {
        signer: USER,
        payer: USER,
        global: globalPda,
        pool: pool1,
        receipt_token: RECEIPTS[1],
        user_receipt_ata: ata(USER, RECEIPTS[1]),
        claim_record: claim1_42,
        pool_stake_ata: null,
        user_stake_ata: null,
      }),
      data: latestIxCoder.encode('unstake', { receipt_amount: new BN(amount) }).toString('hex'),
    },
    {
      name: 'unstake',
      variant: 'from_treasury_spl',
      poolId: 1,
      nonce: 42,
      amount,
      fromTreasury: true,
      isSol: false,
      keys: buildKeysFromIdl(latestAdminIdl, 'unstake', {
        signer: USER,
        payer: USER,
        global: globalPda,
        pool: pool1,
        receipt_token: RECEIPTS[1],
        user_receipt_ata: ata(USER, RECEIPTS[1]),
        claim_record: claim1_42,
        pool_stake_ata: ata(pool1, USDC),
        user_stake_ata: ata(USER, USDC),
      }),
      data: latestIxCoder.encode('unstake', { receipt_amount: new BN(amount) }).toString('hex'),
    },
    {
      name: 'unstake',
      variant: 'from_treasury_sol',
      poolId: 0,
      nonce: 4,
      amount,
      fromTreasury: true,
      isSol: true,
      keys: buildKeysFromIdl(latestAdminIdl, 'unstake', {
        signer: USER,
        payer: USER,
        global: globalPda,
        pool: pool0,
        receipt_token: RECEIPTS[0],
        user_receipt_ata: ata(USER, RECEIPTS[0]),
        claim_record: claim0_4,
        pool_stake_ata: null,
        user_stake_ata: null,
      }),
      data: latestIxCoder.encode('unstake', { receipt_amount: new BN(amount) }).toString('hex'),
    },
  ]

  const buildAdminCases = (target, adminIdl, ixCoder) => [
    {
      target,
      name: 'initialize',
      params: {
        signer: USER.toBase58(),
        admin: MANAGER.toBase58(),
        count: '0',
        allow_public_pool_creation: false,
      },
      keys: buildKeysFromIdl(adminIdl, 'initialize', { signer: USER, global: globalPda }),
      data: ixCoder.encode('initialize', { admin: MANAGER }).toString('hex'),
    },
    {
      target,
      name: 'set_unwind_authority',
      params: {
        signer: USER.toBase58(),
        unwind_authority: ORACLE.toBase58(),
      },
      keys: buildKeysFromIdl(adminIdl, 'set_unwind_authority', {
        signer: USER,
        global: globalPda,
      }),
      data: ixCoder.encode('set_unwind_authority', { unwind_authority: ORACLE }).toString('hex'),
    },
    {
      target,
      name: 'propose_admin',
      variant: 'propose',
      params: {
        signer: USER.toBase58(),
        new_admin: MANAGER.toBase58(),
      },
      keys: buildKeysFromIdl(adminIdl, 'propose_admin', {
        signer: USER,
        global: globalPda,
      }),
      data: ixCoder.encode('propose_admin', { new_admin: MANAGER }).toString('hex'),
    },
    {
      target,
      name: 'propose_admin',
      variant: 'cancel',
      params: {
        signer: USER.toBase58(),
        new_admin: null,
      },
      keys: buildKeysFromIdl(adminIdl, 'propose_admin', {
        signer: USER,
        global: globalPda,
      }),
      data: ixCoder.encode('propose_admin', { new_admin: null }).toString('hex'),
    },
    {
      target,
      name: 'accept_admin',
      params: {
        signer: MANAGER.toBase58(),
      },
      keys: buildKeysFromIdl(adminIdl, 'accept_admin', {
        signer: MANAGER,
        global: globalPda,
      }),
      data: ixCoder.encode('accept_admin', {}).toString('hex'),
    },
    {
      target,
      name: 'create_pool',
      variant: 'spl_roles_some',
      params: {
        signer: USER.toBase58(),
        pool_id: 2,
        manager: MANAGER.toBase58(),
        oracle: ORACLE.toBase58(),
        withdrawer: PAYER.toBase58(),
        stake_token: USDC.toBase58(),
        receipt_token: RECEIPTS[1].toBase58(),
        stake_rate: '100000',
        unstake_rate: '99999',
        receipt_max_supply: '1000000000000',
        nonce: '0',
      },
      keys: buildKeysFromIdl(adminIdl, 'create_pool', {
        signer: USER,
        global: globalPda,
        pool: pool2,
        stake_token: USDC,
        receipt_token: RECEIPTS[1],
      }),
      data: ixCoder
        .encode('create_pool', {
          manager: MANAGER,
          stake_rate: new BN(100_000),
          unstake_rate: new BN(99_999),
          receipt_max_supply: new BN('1000000000000'),
          oracle: ORACLE,
          withdrawer: PAYER,
        })
        .toString('hex'),
    },
    {
      target,
      name: 'create_pool',
      variant: 'sol_roles_none',
      params: {
        signer: USER.toBase58(),
        pool_id: 0,
        manager: MANAGER.toBase58(),
        oracle: null,
        withdrawer: null,
        stake_token: SOL.toBase58(),
        receipt_token: RECEIPTS[0].toBase58(),
        stake_rate: '100000',
        unstake_rate: '100000',
        receipt_max_supply: '1000000000000',
        nonce: '0',
      },
      keys: buildKeysFromIdl(adminIdl, 'create_pool', {
        signer: USER,
        global: globalPda,
        pool: pool0,
        stake_token: null,
        receipt_token: RECEIPTS[0],
      }),
      data: ixCoder
        .encode('create_pool', {
          manager: MANAGER,
          stake_rate: new BN(100_000),
          unstake_rate: new BN(100_000),
          receipt_max_supply: new BN('1000000000000'),
          oracle: null,
          withdrawer: null,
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
      keys: buildKeysFromIdl(adminIdl, 'set_rates', {
        signer: ORACLE,
        global: globalPda,
        pool: pool0,
      }),
      data: ixCoder
        .encode('set_rates', {
          stake_rate: new BN(105_000),
          unstake_rate: new BN(104_500),
        })
        .toString('hex'),
    },
    {
      target,
      name: 'set_max_supply',
      params: {
        signer: MANAGER.toBase58(),
        pool_id: 1,
        new_max_supply: '5000000000',
      },
      keys: buildKeysFromIdl(adminIdl, 'set_max_supply', {
        signer: MANAGER,
        global: globalPda,
        pool: pool1,
      }),
      data: ixCoder
        .encode('set_max_supply', { new_max_supply: new BN('5000000000') })
        .toString('hex'),
    },
    {
      target,
      name: 'set_max_supply',
      variant: 'u64_max',
      params: {
        signer: MANAGER.toBase58(),
        pool_id: 1,
        new_max_supply: '18446744073709551615',
      },
      keys: buildKeysFromIdl(adminIdl, 'set_max_supply', {
        signer: MANAGER,
        global: globalPda,
        pool: pool1,
      }),
      data: ixCoder
        .encode('set_max_supply', { new_max_supply: new BN('18446744073709551615') })
        .toString('hex'),
    },
    {
      target,
      name: 'fulfill_sol',
      variant: 'caller',
      params: {
        signer: MANAGER.toBase58(),
        pool_id: 0,
        nonce: 4,
        claimer: USER.toBase58(),
        from_treasury: false,
      },
      keys: buildKeysFromIdl(adminIdl, 'fulfill_sol', {
        signer: MANAGER,
        global: globalPda,
        pool: pool0,
        claim_record: claim0_4,
        claimer: USER,
      }),
      data: ixCoder.encode('fulfill_sol', { from_treasury: false }).toString('hex'),
    },
    {
      target,
      name: 'fulfill_sol',
      variant: 'treasury',
      params: {
        signer: MANAGER.toBase58(),
        pool_id: 0,
        nonce: 4,
        claimer: USER.toBase58(),
        from_treasury: true,
      },
      keys: buildKeysFromIdl(adminIdl, 'fulfill_sol', {
        signer: MANAGER,
        global: globalPda,
        pool: pool0,
        claim_record: claim0_4,
        claimer: USER,
      }),
      data: ixCoder.encode('fulfill_sol', { from_treasury: true }).toString('hex'),
    },
    {
      target,
      name: 'fulfill_token',
      variant: 'caller',
      params: {
        signer: MANAGER.toBase58(),
        pool_id: 1,
        nonce: 42,
        stake_token: USDC.toBase58(),
        claimer: USER.toBase58(),
        from_treasury: false,
      },
      keys: buildKeysFromIdl(adminIdl, 'fulfill_token', {
        signer: MANAGER,
        global: globalPda,
        pool: pool1,
        claim_record: claim1_42,
        stake_token: USDC,
        claimer: USER,
        source_stake_ata: ata(MANAGER, USDC),
        claimer_stake_ata: ata(USER, USDC),
      }),
      data: ixCoder.encode('fulfill_token', { from_treasury: false }).toString('hex'),
    },
    {
      target,
      name: 'fulfill_token',
      variant: 'treasury',
      params: {
        signer: MANAGER.toBase58(),
        pool_id: 1,
        nonce: 42,
        stake_token: USDC.toBase58(),
        claimer: USER.toBase58(),
        from_treasury: true,
      },
      keys: buildKeysFromIdl(adminIdl, 'fulfill_token', {
        signer: MANAGER,
        global: globalPda,
        pool: pool1,
        claim_record: claim1_42,
        stake_token: USDC,
        claimer: USER,
        source_stake_ata: ata(pool1, USDC),
        claimer_stake_ata: ata(USER, USDC),
      }),
      data: ixCoder.encode('fulfill_token', { from_treasury: true }).toString('hex'),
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
      keys: buildKeysFromIdl(adminIdl, 'withdraw_sol', {
        signer: MANAGER,
        global: globalPda,
        pool: pool0,
        destination: DESTINATION,
      }),
      data: ixCoder.encode('withdraw_sol', { amount: new BN(500_000_000) }).toString('hex'),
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
      keys: buildKeysFromIdl(adminIdl, 'withdraw_sol', {
        signer: MANAGER,
        global: globalPda,
        pool: pool0,
        destination: DESTINATION,
      }),
      data: ixCoder
        .encode('withdraw_sol', { amount: new BN('9007199254740993') })
        .toString('hex'),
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
      keys: buildKeysFromIdl(adminIdl, 'withdraw_token', {
        signer: MANAGER,
        global: globalPda,
        pool: pool1,
        token: USDC,
        destination: DESTINATION,
        pool_ata: ata(pool1, USDC),
        destination_ata: ata(DESTINATION, USDC),
      }),
      data: ixCoder.encode('withdraw_token', { amount: new BN(250_000_000) }).toString('hex'),
    },
    {
      target,
      name: 'set_manager',
      params: {
        signer: USER.toBase58(),
        pool_id: 0,
        new_manager: MANAGER.toBase58(),
      },
      keys: buildKeysFromIdl(adminIdl, 'set_manager', {
        signer: USER,
        global: globalPda,
        pool: pool0,
      }),
      data: ixCoder.encode('set_manager', { new_manager: MANAGER }).toString('hex'),
    },
    {
      target,
      name: 'set_oracle',
      variant: 'set',
      params: {
        signer: USER.toBase58(),
        pool_id: 0,
        new_oracle: ORACLE.toBase58(),
      },
      keys: buildKeysFromIdl(adminIdl, 'set_oracle', {
        signer: USER,
        global: globalPda,
        pool: pool0,
      }),
      data: ixCoder.encode('set_oracle', { new_oracle: ORACLE }).toString('hex'),
    },
    {
      target,
      name: 'set_oracle',
      variant: 'clear',
      params: {
        signer: USER.toBase58(),
        pool_id: 0,
        new_oracle: null,
      },
      keys: buildKeysFromIdl(adminIdl, 'set_oracle', {
        signer: USER,
        global: globalPda,
        pool: pool0,
      }),
      data: ixCoder.encode('set_oracle', { new_oracle: null }).toString('hex'),
    },
    {
      target,
      name: 'set_withdrawer',
      variant: 'set',
      params: {
        signer: USER.toBase58(),
        pool_id: 0,
        new_withdrawer: PAYER.toBase58(),
      },
      keys: buildKeysFromIdl(adminIdl, 'set_withdrawer', {
        signer: USER,
        global: globalPda,
        pool: pool0,
      }),
      data: ixCoder.encode('set_withdrawer', { new_withdrawer: PAYER }).toString('hex'),
    },
    {
      target,
      name: 'set_withdrawer',
      variant: 'clear',
      params: {
        signer: USER.toBase58(),
        pool_id: 0,
        new_withdrawer: null,
      },
      keys: buildKeysFromIdl(adminIdl, 'set_withdrawer', {
        signer: USER,
        global: globalPda,
        pool: pool0,
      }),
      data: ixCoder.encode('set_withdrawer', { new_withdrawer: null }).toString('hex'),
    },
    {
      target,
      name: 'freeze',
      variant: 'pool',
      params: {
        signer: MANAGER.toBase58(),
        pool_id: 0,
      },
      keys: buildKeysFromIdl(adminIdl, 'freeze', {
        signer: MANAGER,
        global: globalPda,
        pool: pool0,
      }),
      data: ixCoder.encode('freeze', {}).toString('hex'),
    },
    {
      target,
      name: 'freeze',
      variant: 'global',
      params: {
        signer: USER.toBase58(),
        pool_id: null,
      },
      keys: buildKeysFromIdl(adminIdl, 'freeze', {
        signer: USER,
        global: globalPda,
        pool: null,
      }),
      data: ixCoder.encode('freeze', {}).toString('hex'),
    },
    {
      target,
      name: 'unfreeze',
      variant: 'pool',
      params: {
        signer: USER.toBase58(),
        pool_id: 0,
      },
      keys: buildKeysFromIdl(adminIdl, 'unfreeze', {
        signer: USER,
        global: globalPda,
        pool: pool0,
      }),
      data: ixCoder.encode('unfreeze', {}).toString('hex'),
    },
    {
      target,
      name: 'unfreeze',
      variant: 'global',
      params: {
        signer: USER.toBase58(),
        pool_id: null,
      },
      keys: buildKeysFromIdl(adminIdl, 'unfreeze', {
        signer: USER,
        global: globalPda,
        pool: null,
      }),
      data: ixCoder.encode('unfreeze', {}).toString('hex'),
    },
    {
      target,
      name: 'unwind',
      params: {
        signer: ORACLE.toBase58(),
      },
      keys: buildKeysFromIdl(adminIdl, 'unwind', {
        signer: ORACLE,
        global: globalPda,
      }),
      data: ixCoder.encode('unwind', {}).toString('hex'),
    },
  ]

  const adminInstructions = [
    ...buildAdminCases('deployed', deployedAdminIdl, deployedIxCoder),
    ...buildAdminCases('latest', latestAdminIdl, latestIxCoder),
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
    stake_window: {
      head_hour: '492500',
      buckets: [
        25, 0, 10, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 5,
      ],
    },
    unstake_window: {
      head_hour: '492500',
      buckets: [
        15, 0, 0, 40, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
      ],
    },
    frozen: true,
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
    pending_admin: PAYER.toBase58(),
    unwind_authority: ORACLE.toBase58(),
    state: 'Unwind',
  }
  const toBn = (o) =>
    Object.fromEntries(
      Object.entries(o).map(([k, v]) => {
        if (typeof v === 'boolean') return [k, v]
        if (k === 'state') return [k, { [v]: {} }]
        if (v && typeof v === 'object' && 'head_hour' in v) {
          return [k, { head_hour: new BN(v.head_hour), buckets: v.buckets }]
        }
        return [k, v.length < 32 ? new BN(v) : new PublicKey(v)]
      })
    )
  const accounts = [
    {
      name: 'Pool',
      fields: pool,
      data: (await accountsCoder.encode('Pool', toBn(pool))).toString('base64'),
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

  const latestAccounts = [
    {
      name: 'Pool',
      fields: pool,
      data: (await latestAccountsCoder.encode('Pool', toBn(pool))).toString('base64'),
    },
    {
      name: 'ClaimRecord',
      fields: claim,
      data: (await latestAccountsCoder.encode('ClaimRecord', toBn(claim))).toString('base64'),
    },
    {
      name: 'Global',
      fields: globalAccount,
      data: (await latestAccountsCoder.encode('Global', toBn(globalAccount))).toString('base64'),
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
        global: globalPda,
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
        global: globalPda,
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
        global: globalPda,
        pool: pool1,
        receipt_token: RECEIPTS[1],
        user_receipt_ata: ata(USER, RECEIPTS[1]),
        claim_record: largeU64ClaimPda,
        pool_stake_ata: null,
        user_stake_ata: null,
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
