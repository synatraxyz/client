"""Check the Python client (public + admin, deployed + latest) against test/vectors.json."""

import base64
import json
import time
import typing
import unittest
from pathlib import Path
from unittest import mock

import synatra_client as sc
from synatra_client import admin as sc_admin
from synatra_client import client as client_mod

ROOT = Path(__file__).resolve().parents[2]
VECTORS = json.loads((ROOT / 'test' / 'vectors.json').read_text(encoding='utf-8'))
USER = sc.Pubkey(VECTORS['user'])


def metas(ix):
    return [
        {'pubkey': str(m.pubkey), 'signer': m.is_signer, 'writable': m.is_writable}
        for m in ix.accounts
    ]


class IdlTest(unittest.TestCase):
    def test_bundled_idls_match_repo_idls(self):
        root = json.loads((ROOT / 'synatra-idl.json').read_text(encoding='utf-8'))
        self.assertEqual(sc.IDL, root)
        pkg_idl_dir = Path(sc.__file__).parent / 'idl'
        for name in ('deployed.json', 'deployed-public.json', 'latest.json', 'latest-public.json'):
            self.assertEqual(
                json.loads((pkg_idl_dir / name).read_text(encoding='utf-8')),
                json.loads((ROOT / 'idl' / name).read_text(encoding='utf-8')),
                name,
            )

    def test_resolve_idl_and_surface_separation(self):
        self.assertEqual(str(sc.PROGRAM_ID), VECTORS['programId'])
        pub_idl = sc.resolve_idl(target='deployed', surface='public')
        self.assertEqual([ix['name'] for ix in pub_idl['instructions']], ['stake_sol', 'stake_token', 'unstake'])
        self.assertEqual(pub_idl['address'], VECTORS['programId'])

        dev_idl = sc.resolve_idl(target='latest', surface='admin', program_id=VECTORS['devnetProgramId'])
        self.assertEqual(dev_idl['address'], VECTORS['devnetProgramId'])
        self.assertEqual(len(dev_idl['instructions']), 27)
        for admin_fn in (
            'pause_instruction',
            'restart_instruction',
            'trigger_unwind_instruction',
            'propose_admin_instruction',
            'accept_admin_instruction',
            'cancel_admin_proposal_instruction',
        ):
            self.assertFalse(hasattr(sc, admin_fn))

        # Public top-level module must not expose admin mutators
        self.assertFalse(hasattr(sc, 'set_rates_instruction'))
        self.assertFalse(hasattr(sc, 'withdraw_sol_instruction'))
        self.assertFalse(hasattr(sc, 'update_admin_instruction'))

    def test_packaging_and_typing_metadata(self):
        self.assertTrue((Path(sc.__file__).parent / 'py.typed').is_file())
        hints = typing.get_type_hints(sc.Instruction)
        self.assertEqual(hints['accounts'], typing.List[sc.AccountMeta])
        pyproject = (Path(__file__).resolve().parents[1] / 'pyproject.toml').read_text(encoding='utf-8')
        self.assertIn('license = { text = "MIT" }', pyproject)
        self.assertIn('"py.typed"', pyproject)


class AddressTest(unittest.TestCase):
    def test_pdas(self):
        for v in VECTORS['pdas']:
            address, bump = sc.find_program_address([v['seed'].encode()])
            self.assertEqual((str(address), bump), (v['address'], v['bump']), v['seed'])
        by_seed = {v['seed']: v['address'] for v in VECTORS['pdas']}
        self.assertEqual(str(sc.global_address()), by_seed['global'])
        self.assertEqual(str(sc.pool_address(1)), by_seed['pool-1'])
        self.assertEqual(str(sc.pool_address(5)), by_seed['pool-5'])
        self.assertEqual(str(sc.claim_address(1, 42)), by_seed['claim-1-42'])
        for v in VECTORS['claimPdas']:
            pool_id, nonce = int(v['poolId']), int(v['nonce'])
            self.assertEqual(str(sc.claim_address(pool_id, nonce)), v['address'])
            addr, bump = sc.find_program_address([f'claim-{pool_id}-'.encode(), str(nonce).encode()])
            self.assertEqual((str(addr), bump), (v['address'], v['bump']))

    def test_custom_program_pdas(self):
        devnet = sc.Pubkey(VECTORS['devnetProgramId'])
        for v in VECTORS['customProgramPdas']:
            address, bump = sc.find_program_address([v['seed'].encode()], devnet)
            self.assertEqual((str(address), bump), (v['address'], v['bump']), v['seed'])
        by_seed = {v['seed']: v['address'] for v in VECTORS['customProgramPdas']}
        self.assertEqual(str(sc.global_address(devnet)), by_seed['global'])
        self.assertEqual(str(sc.pool_address(5, devnet)), by_seed['pool-5'])
        self.assertEqual(str(sc.claim_address(5, 7, devnet)), by_seed['claim-5-7'])

    def test_atas(self):
        for v in VECTORS['atas']:
            ata = sc.get_associated_token_address(sc.Pubkey(v['owner']), sc.Pubkey(v['mint']))
            self.assertEqual(str(ata), v['address'])

    def test_on_curve(self):
        self.assertTrue(sc.is_on_curve(bytes(USER)))
        self.assertFalse(sc.is_on_curve(bytes(sc.pool_address(0))))

    def test_base58_round_trip(self):
        for text in [VECTORS['user'], '11111111111111111111111111111111']:
            self.assertEqual(str(sc.Pubkey(text)), text)

    def test_pubkey_validation_and_base58_dos(self):
        for bad in [32, 0, True, False, None, range(32), [0] * 32, {i: i for i in range(32)}]:
            with self.assertRaises(TypeError):
                sc.Pubkey(bad)

        with self.assertRaises(TypeError):
            sc.stake_sol_instruction(USER, 0, 32, 1_000)
        with self.assertRaises(TypeError):
            sc_admin.withdraw_sol_instruction(USER, 0, 1_000, 32)

        buf = bytearray(range(32))
        pk_from_ba = sc.Pubkey(buf)
        buf[0] = 255
        self.assertEqual(bytes(pk_from_ba), bytes(range(32)))

        mv = memoryview(b'\xab' * 40)[4:36]
        self.assertEqual(bytes(sc.Pubkey(mv)), b'\xab' * 32)
        self.assertEqual(sc.Pubkey(pk_from_ba), pk_from_ba)

        min_b58 = '1' * 32
        max_b58 = str(sc.Pubkey(b'\xff' * 32))
        self.assertEqual(len(max_b58), 44)
        self.assertEqual(str(sc.Pubkey(min_b58)), min_b58)
        self.assertEqual(str(sc.Pubkey(max_b58)), max_b58)

        for bad_bytes in [b'', b'\x00' * 31, b'\x00' * 33, bytearray(31), memoryview(b'\x00' * 31)]:
            with self.assertRaises(ValueError):
                sc.Pubkey(bad_bytes)

        for bad_str in [
            '',
            '1' * 31,
            '1' * 45,
            'z' * 45,
            '1' * 44,
            'z' * 44,
            '0' + '1' * 31,
            'O' * 32,
            'I' * 32,
            'l' * 32,
        ]:
            with self.assertRaises(ValueError):
                sc.Pubkey(bad_str)

        t0 = time.monotonic()
        with self.assertRaises(ValueError):
            sc.Pubkey('z' * 50_000)
        self.assertLess(time.monotonic() - t0, 0.1)

    def test_is_on_curve_validation(self):
        for bad_type in [str(USER), USER, 32, None, [0] * 32]:
            with self.assertRaises(TypeError):
                sc.is_on_curve(bad_type)

        for bad_len in [b'', b'\x01', b'\x00' * 31, b'\x00' * 33, bytearray(16), memoryview(b'\x00' * 16)]:
            with self.assertRaises(ValueError):
                sc.is_on_curve(bad_len)

        self.assertTrue(sc.is_on_curve(bytearray(bytes(USER))))
        self.assertFalse(sc.is_on_curve(memoryview(bytes(sc.pool_address(0)))))

    def test_pda_seed_limits_and_error_propagation(self):
        addr15, bump15 = sc.find_program_address([b'a'] * 15)
        self.assertEqual(sc.create_program_address([b'a'] * 15 + [bytes([bump15])]), addr15)
        self.assertEqual(sc.create_program_address([bytearray(b'a')] * 15 + [memoryview(bytes([bump15]))]), addr15)

        addr32, bump32 = sc.find_program_address([b'x' * 32])
        self.assertEqual(sc.create_program_address([b'x' * 32, bytes([bump32])]), addr32)

        with self.assertRaisesRegex(ValueError, 'at most 16 seeds'):
            sc.create_program_address([b'a'] * 17)
        with self.assertRaisesRegex(ValueError, 'at most 32 bytes'):
            sc.create_program_address([b'a' * 33])
        for bad_seed in [['global'], [123]]:
            with self.assertRaises(TypeError):
                sc.create_program_address(bad_seed)

        # Find a seed whose bump is < 255 so bump=255 deterministically hits the curve.
        on_curve_seed = None
        for i in range(512):
            candidate = f'on-curve-{i}'.encode()
            _, bump = sc.find_program_address([candidate])
            if bump < 255:
                on_curve_seed = candidate
                break
        self.assertIsNotNone(on_curve_seed)
        with self.assertRaisesRegex(ValueError, 'on the curve'):
            sc.create_program_address([on_curve_seed, bytes([255])])

        with mock.patch.object(client_mod, 'create_program_address', wraps=client_mod.create_program_address) as spy:
            with self.assertRaisesRegex(ValueError, 'at most 16 seeds'):
                sc.find_program_address([b'a'] * 16)
            self.assertEqual(spy.call_count, 1)

        with mock.patch.object(client_mod, 'create_program_address', wraps=client_mod.create_program_address) as spy:
            with self.assertRaisesRegex(ValueError, 'at most 32 bytes'):
                sc.find_program_address([b'a' * 33])
            self.assertEqual(spy.call_count, 1)


class PublicInstructionTest(unittest.TestCase):
    def check(self, ix, vector):
        self.assertEqual(ix.program_id, sc.PROGRAM_ID)
        self.assertEqual(metas(ix), vector['keys'], vector['name'])
        self.assertEqual(ix.data.hex(), vector['data'], vector['name'])

    def test_deployed_public_instructions(self):
        usdc = sc.Pubkey(VECTORS['atas'][1]['mint'])
        ysol, yusd = (sc.Pubkey(m) for m in VECTORS['receiptMints'])
        by_name = {i['name']: i for i in VECTORS['instructions']}
        self.check(sc.stake_sol_instruction(USER, 0, ysol, 1_000_000_000), by_name['stake_sol'])
        self.check(sc.stake_token_instruction(USER, 1, usdc, yusd, 1_000_000_000), by_name['stake_token'])
        self.check(sc.unstake_instruction(USER, 1, yusd, 42, 1_000_000_000), by_name['unstake'])

        pool = sc.decode_account('Pool', base64.b64decode(VECTORS['accounts'][0]['data']))
        self.check(sc.stake_instruction(pool, USER, 1_000_000_000), by_name['stake_token'])

    def test_latest_public_instructions(self):
        usdc = sc.Pubkey(VECTORS['atas'][1]['mint'])
        ysol, yusd = (sc.Pubkey(m) for m in VECTORS['receiptMints'])
        payer = sc.Pubkey(VECTORS['payer'])
        by_name = {i['name']: i for i in VECTORS['latestPublicInstructions']}
        self.check(
            sc.stake_sol_instruction(USER, 0, ysol, 1_000_000_000, payer=payer, idl_target='latest'),
            by_name['stake_sol'],
        )
        self.check(
            sc.stake_token_instruction(USER, 1, usdc, yusd, 1_000_000_000, idl_target='latest'),
            by_name['stake_token'],
        )
        self.check(
            sc.unstake_instruction(USER, 1, yusd, 42, 1_000_000_000, idl_target='latest'),
            by_name['unstake'],
        )
        self.check(
            sc.unstake_v2_instruction(
                USER,
                1,
                yusd,
                1_000_000_000,
                int(by_name['unstake_v2']['claimSeed']),
                payer=payer,
                idl_target='latest',
            ),
            by_name['unstake_v2'],
        )
        self.check(
            sc.instant_unstake_sol_instruction(
                USER,
                0,
                ysol,
                1_000_000_000,
                int(by_name['instant_unstake_sol']['minPayoutOut']),
                idl_target='latest',
            ),
            by_name['instant_unstake_sol'],
        )
        self.check(
            sc.instant_unstake_token_instruction(
                USER,
                1,
                usdc,
                yusd,
                1_000_000_000,
                int(by_name['instant_unstake_token']['minPayoutOut']),
                payer=payer,
                idl_target='latest',
            ),
            by_name['instant_unstake_token'],
        )
        self.check(
            sc.fulfill_sol_from_treasury_instruction(
                by_name['fulfill_sol_from_treasury']['signer'],
                0,
                by_name['fulfill_sol_from_treasury']['claimRecord'],
                by_name['fulfill_sol_from_treasury']['claimer'],
                idl_target='latest',
            ),
            by_name['fulfill_sol_from_treasury'],
        )
        self.check(
            sc.fulfill_token_from_treasury_instruction(
                by_name['fulfill_token_from_treasury']['signer'],
                1,
                by_name['fulfill_token_from_treasury']['claimRecord'],
                by_name['fulfill_token_from_treasury']['stakeToken'],
                by_name['fulfill_token_from_treasury']['claimer'],
                idl_target='latest',
            ),
            by_name['fulfill_token_from_treasury'],
        )
        # All new public instructions reject idl_target='deployed'.
        for fn, args in [
            (sc.unstake_v2_instruction, (USER, 1, yusd, 1_000, 42)),
            (sc.instant_unstake_sol_instruction, (USER, 0, ysol, 1_000, 900)),
            (sc.instant_unstake_token_instruction, (USER, 1, usdc, yusd, 1_000, 900)),
            (sc.fulfill_sol_from_treasury_instruction, (USER, 0, ysol, USER)),
            (sc.fulfill_token_from_treasury_instruction, (USER, 1, yusd, usdc, USER)),
        ]:
            with self.assertRaisesRegex(ValueError, 'latest'):
                fn(*args, idl_target='deployed')

        # claim_v2_address matches vectors.
        for c in VECTORS['claimV2Pdas']:
            self.assertEqual(
                str(sc.claim_v2_address(int(c['poolId']), c['signer'], int(c['claimSeed']))),
                c['address'],
            )

    def test_large_u64_public_instructions(self):
        usdc = sc.Pubkey(VECTORS['atas'][1]['mint'])
        ysol, yusd = (sc.Pubkey(m) for m in VECTORS['receiptMints'])
        by_name = {i['name']: i for i in VECTORS['largeU64Instructions']}
        self.check(
            sc.stake_sol_instruction(USER, 0, ysol, int(by_name['stake_sol']['amount'])),
            by_name['stake_sol'],
        )
        self.check(
            sc.stake_token_instruction(USER, 1, usdc, yusd, int(by_name['stake_token']['amount'])),
            by_name['stake_token'],
        )
        self.check(
            sc.unstake_instruction(
                USER,
                1,
                yusd,
                int(by_name['unstake']['nonce']),
                int(by_name['unstake']['amount']),
            ),
            by_name['unstake'],
        )

    def test_rejects_bad_amounts(self):
        receipt = sc.Pubkey(VECTORS['receiptMints'][0])
        for bad in [0, -1, 1.5, 2**64, True]:
            with self.assertRaises(ValueError):
                sc.stake_sol_instruction(USER, 0, receipt, bad)

    def test_stake_instruction_sol_branch(self):
        ysol = sc.Pubkey(VECTORS['receiptMints'][0])
        by_name = {i['name']: i for i in VECTORS['instructions']}
        sol_pool = {'id': 0, 'stake_token': sc.NATIVE_SOL_MINT, 'receipt_token': ysol}
        self.check(sc.stake_instruction(sol_pool, USER, 1_000_000_000), by_name['stake_sol'])

        payer = sc.Pubkey(VECTORS['payer'])
        devnet = sc.Pubkey(VECTORS['devnetProgramId'])
        self.assertEqual(
            sc.stake_instruction(sol_pool, USER, 1_000_000_000, payer=payer, idl_target='latest', program_id=devnet),
            sc.stake_sol_instruction(USER, 0, ysol, 1_000_000_000, payer=payer, idl_target='latest', program_id=devnet),
        )

    def test_public_instruction_program_id_overrides(self):
        devnet = sc.Pubkey(VECTORS['devnetProgramId'])
        usdc = sc.Pubkey(VECTORS['atas'][1]['mint'])
        ysol, yusd = (sc.Pubkey(m) for m in VECTORS['receiptMints'])
        dev_pool_0 = sc.pool_address(0, devnet)
        dev_pool_1 = sc.pool_address(1, devnet)
        dev_claim = sc.claim_address(1, 42, devnet)

        for pid in (devnet, str(devnet)):
            ix_sol = sc.stake_sol_instruction(USER, 0, ysol, 1_000_000_000, program_id=pid)
            self.assertEqual(ix_sol.program_id, devnet)
            self.assertEqual(ix_sol.accounts[2].pubkey, dev_pool_0)

            ix_tok = sc.stake_token_instruction(USER, 1, usdc, yusd, 1_000_000_000, program_id=pid)
            self.assertEqual(ix_tok.program_id, devnet)
            self.assertEqual(ix_tok.accounts[2].pubkey, dev_pool_1)
            self.assertEqual(ix_tok.accounts[7].pubkey, sc.get_associated_token_address(dev_pool_1, usdc))

            ix_unstake = sc.unstake_instruction(USER, 1, yusd, 42, 1_000_000_000, program_id=pid)
            self.assertEqual(ix_unstake.program_id, devnet)
            self.assertEqual(ix_unstake.accounts[2].pubkey, dev_pool_1)
            self.assertEqual(ix_unstake.accounts[5].pubkey, dev_claim)

            ix_dispatch_sol = sc.stake_instruction(
                {'id': 0, 'stake_token': sc.NATIVE_SOL_MINT, 'receipt_token': ysol},
                USER,
                1_000_000_000,
                program_id=pid,
            )
            self.assertEqual(ix_dispatch_sol, ix_sol)

            ix_dispatch_tok = sc.stake_instruction(
                {'id': 1, 'stake_token': usdc, 'receipt_token': yusd},
                USER,
                1_000_000_000,
                program_id=pid,
            )
            self.assertEqual(ix_dispatch_tok, ix_tok)


class AdminInstructionTest(unittest.TestCase):
    def test_all_admin_instructions_deployed_and_latest(self):
        for v in VECTORS['adminInstructions']:
            p = v['params']
            target = v['target']
            name = v['name']
            if name == 'initialize':
                ix = sc_admin.initialize_instruction(
                    p['signer'], p['admin'], int(p['count']), p['allow_public_pool_creation'], idl_target=target
                )
            elif name == 'create_pool':
                ix = sc_admin.create_pool_instruction(
                    p['signer'],
                    p['pool_id'],
                    p['manager'],
                    p['oracle'],
                    p['stake_token'],
                    p['receipt_token'],
                    int(p['stake_rate']),
                    int(p['unstake_rate']),
                    int(p['receipt_max_supply']),
                    int(p['nonce']),
                    withdrawer=p.get('withdrawer'),
                    idl_target=target,
                )
            elif name == 'set_rates':
                ix = sc_admin.set_rates_instruction(
                    p['signer'],
                    p['pool_id'],
                    int(p['stake_rate']),
                    int(p['unstake_rate']),
                    include_global=bool(p.get('include_global', False)),
                    idl_target=target,
                )
            elif name == 'update_limit':
                ix = sc_admin.update_limit_instruction(
                    p['manager'],
                    p['pool_id'],
                    int(p['new_limit']),
                    include_global=bool(p.get('include_global', False)),
                    idl_target=target,
                )
            elif name == 'fulfill_sol':
                if 'claim_seed' in p:
                    ix = sc_admin.fulfill_sol_instruction(
                        p['signer'],
                        p['pool_id'],
                        None,
                        p['claimer'],
                        claim_seed=int(p['claim_seed']),
                        idl_target=target,
                    )
                else:
                    ix = sc_admin.fulfill_sol_instruction(
                        p['signer'], p['pool_id'], p['nonce'], p['claimer'], idl_target=target
                    )
            elif name == 'fulfill_token':
                if 'claim_seed' in p:
                    ix = sc_admin.fulfill_token_instruction(
                        p['signer'],
                        p['pool_id'],
                        None,
                        p['stake_token'],
                        p['claimer'],
                        claim_seed=int(p['claim_seed']),
                        idl_target=target,
                    )
                else:
                    ix = sc_admin.fulfill_token_instruction(
                        p['signer'], p['pool_id'], p['nonce'], p['stake_token'], p['claimer'], idl_target=target
                    )
            elif name == 'withdraw_sol':
                ix = sc_admin.withdraw_sol_instruction(
                    p['manager'],
                    p['pool_id'],
                    int(p['amount']),
                    p['destination'],
                    include_global=bool(p.get('include_global', False)),
                    idl_target=target,
                )
            elif name == 'withdraw_token':
                ix = sc_admin.withdraw_token_instruction(
                    p['manager'],
                    p['pool_id'],
                    int(p['amount']),
                    p['token_mint'],
                    p['destination'],
                    include_global=bool(p.get('include_global', False)),
                    idl_target=target,
                )
            elif name == 'update_admin':
                ix = sc_admin.update_admin_instruction(p['signer'], p['new_admin'], idl_target=target)
            elif name == 'update_manager':
                ix = sc_admin.update_manager_instruction(
                    p['signer'], p['pool_id'], p['new_manager'], idl_target=target
                )
            elif name == 'update_oracle':
                ix = sc_admin.update_oracle_instruction(
                    p['signer'], p['pool_id'], p['new_oracle'], idl_target=target
                )
            elif name == 'pause':
                ix = sc_admin.pause_instruction(p['signer'], p['pool_id'], idl_target=target)
            elif name == 'restart':
                ix = sc_admin.restart_instruction(p['signer'], p['pool_id'], idl_target=target)
            elif name == 'trigger_unwind':
                ix = sc_admin.trigger_unwind_instruction(
                    p['signer'],
                    p['pool_id'],
                    include_global=bool(p.get('include_global', False)),
                    idl_target=target,
                )
            elif name == 'propose_admin':
                ix = sc_admin.propose_admin_instruction(
                    p['signer'], p['new_admin'], int(p['delay_secs']), idl_target=target
                )
            elif name == 'accept_admin':
                ix = sc_admin.accept_admin_instruction(p['signer'], idl_target=target)
            elif name == 'cancel_admin_proposal':
                ix = sc_admin.cancel_admin_proposal_instruction(p['signer'], idl_target=target)
            elif name == 'update_withdrawer':
                ix = sc_admin.update_withdrawer_instruction(
                    p['signer'], p['pool_id'], p['new_withdrawer'], idl_target=target
                )
            elif name == 'migrate_pool':
                ix = sc_admin.migrate_pool_instruction(p['signer'], p['pool_id'], idl_target=target)
            else:
                self.fail(f'unhandled admin instruction {name}')

            self.assertEqual(ix.program_id, sc.PROGRAM_ID, f'{target}:{name}')
            self.assertEqual(metas(ix), v['keys'], f'{target}:{name} keys')
            self.assertEqual(ix.data.hex(), v['data'], f'{target}:{name} data')

    def test_promoted_instructions_match_between_deployed_and_latest(self):
        self.assertEqual(
            sc_admin.update_admin_instruction(USER, USER, idl_target='deployed'),
            sc_admin.update_admin_instruction(USER, USER, idl_target='latest'),
        )
        self.assertEqual(
            sc_admin.update_manager_instruction(USER, 0, USER, idl_target='deployed'),
            sc_admin.update_manager_instruction(USER, 0, USER, idl_target='latest'),
        )
        self.assertEqual(
            sc_admin.update_oracle_instruction(USER, 0, USER, idl_target='deployed'),
            sc_admin.update_oracle_instruction(USER, 0, USER, idl_target='latest'),
        )
        self.assertEqual(
            sc_admin.update_withdrawer_instruction(USER, 0, USER, idl_target='deployed'),
            sc_admin.update_withdrawer_instruction(USER, 0, USER, idl_target='latest'),
        )
        self.assertEqual(
            sc_admin.migrate_pool_instruction(USER, 0, idl_target='deployed'),
            sc_admin.migrate_pool_instruction(USER, 0, idl_target='latest'),
        )
        self.assertEqual(
            sc_admin.set_rates_instruction(USER, 0, 100_000, 100_000, include_global=True, idl_target='deployed'),
            sc_admin.set_rates_instruction(USER, 0, 100_000, 100_000, include_global=True, idl_target='latest'),
        )

    def test_rejects_zero_rates_replay_mismatches_and_invalid_roles(self):
        usdc = sc.Pubkey(VECTORS['atas'][1]['mint'])
        ysol, yusd = (sc.Pubkey(m) for m in VECTORS['receiptMints'])
        zero = sc.Pubkey(b'\x00' * 32)

        with self.assertRaises(ValueError):
            sc_admin.create_pool_instruction(USER, 0, USER, USER, usdc, yusd, 0, 100_000, 1000)
        with self.assertRaises(ValueError):
            sc_admin.create_pool_instruction(USER, 0, USER, USER, usdc, yusd, 100_000, 0, 1000)
        with self.assertRaises(ValueError):
            sc_admin.set_rates_instruction(USER, 0, 0, 100_000)
        with self.assertRaises(ValueError):
            sc_admin.set_rates_instruction(USER, 0, 100_000, 0)

        pool_0 = {'id': 0, 'stake_token': sc.NATIVE_SOL_MINT}
        with self.assertRaises(ValueError):
            sc_admin.fulfill_instruction(
                USER, pool_0, {'pool_id': 0, 'nonce': 1, 'claimer': USER, 'fulfilled': True}
            )
        with self.assertRaises(ValueError):
            sc_admin.fulfill_instruction(
                USER, pool_0, {'pool_id': 1, 'nonce': 1, 'claimer': USER, 'fulfilled': False}
            )
        # Valid partial claim_record omitting pool_id / fulfilled remains accepted
        ix = sc_admin.fulfill_instruction(USER, {'id': 0, 'stake_token': sc.NATIVE_SOL_MINT}, {'nonce': 1, 'claimer': USER})
        self.assertEqual(ix.accounts[2].pubkey, sc.claim_address(0, 1))

        with self.assertRaises(ValueError):
            sc_admin.update_admin_instruction(USER, zero)
        with self.assertRaises(ValueError):
            sc_admin.update_manager_instruction(USER, 0, zero)
        with self.assertRaises(ValueError):
            sc_admin.create_pool_instruction(
                USER, 0, USER, zero, usdc, yusd, 100_000, 100_000, 1000, idl_target='latest'
            )
        with self.assertRaises(ValueError):
            sc_admin.create_pool_instruction(
                USER, 0, USER, None, usdc, yusd, 100_000, 100_000, 1000, withdrawer=zero, idl_target='latest'
            )

    def test_fulfill_and_withdraw_dispatchers(self):
        usdc = sc.Pubkey(VECTORS['atas'][1]['mint'])
        sol_pool = {'id': 0, 'stake_token': sc.NATIVE_SOL_MINT}
        tok_pool = {'id': 1, 'stake_token': usdc}
        claim = {'pool_id': 1, 'nonce': 42, 'claimer': USER, 'fulfilled': False}
        sol_claim = {'pool_id': 0, 'nonce': 7, 'claimer': USER, 'fulfilled': False}

        for target in ('deployed', 'latest'):
            self.assertEqual(
                sc_admin.fulfill_instruction(USER, sol_pool, sol_claim, idl_target=target),
                sc_admin.fulfill_sol_instruction(USER, 0, 7, USER, idl_target=target),
            )
            self.assertEqual(
                sc_admin.fulfill_instruction(USER, tok_pool, claim, idl_target=target),
                sc_admin.fulfill_token_instruction(USER, 1, 42, usdc, USER, idl_target=target),
            )
            self.assertEqual(
                sc_admin.withdraw_instruction(USER, sol_pool, 500_000, USER, idl_target=target),
                sc_admin.withdraw_sol_instruction(USER, 0, 500_000, USER, idl_target=target),
            )
            self.assertEqual(
                sc_admin.withdraw_instruction(USER, tok_pool, 500_000, USER, idl_target=target),
                sc_admin.withdraw_token_instruction(USER, 1, 500_000, usdc, USER, idl_target=target),
            )

    def test_create_pool_remaining_stake_mint_and_claim_v2_fulfill(self):
        usdc = sc.Pubkey(VECTORS['atas'][1]['mint'])
        ysol, yusd = (sc.Pubkey(m) for m in VECTORS['receiptMints'])
        zero = sc.Pubkey(b'\x00' * 32)
        explicit_claim = sc.Pubkey(VECTORS['destination'])

        # create_pool: 6 accounts for SOL/deployed, SPL/deployed, SOL/latest; 7 accounts for SPL/latest
        dep_sol = sc_admin.create_pool_instruction(
            USER, 0, USER, None, sc.NATIVE_SOL_MINT, ysol, 100_000, 99_999, 1_000_000, idl_target='deployed'
        )
        dep_spl = sc_admin.create_pool_instruction(
            USER, 1, USER, None, usdc, yusd, 100_000, 99_999, 1_000_000, idl_target='deployed'
        )
        lat_sol = sc_admin.create_pool_instruction(
            USER, 0, USER, None, sc.NATIVE_SOL_MINT, ysol, 100_000, 99_999, 1_000_000, idl_target='latest'
        )
        lat_spl = sc_admin.create_pool_instruction(
            USER, 1, USER, None, usdc, yusd, 100_000, 99_999, 1_000_000, idl_target='latest'
        )
        self.assertEqual(len(dep_sol.accounts), 6)
        self.assertEqual(len(dep_spl.accounts), 6)
        self.assertEqual(len(lat_sol.accounts), 6)
        self.assertEqual(len(lat_spl.accounts), 7)
        self.assertEqual(lat_spl.accounts[6], sc.AccountMeta(usdc, False, False))

        # Active-mode fulfill_sol / fulfill_token / fulfill for claim-v2 and explicit claim_record
        sol_pool = {'id': 0, 'stake_token': sc.NATIVE_SOL_MINT}
        tok_pool = {'id': 1, 'stake_token': usdc}
        v2_sol_pda = sc.claim_v2_address(0, USER, 99)
        v2_tok_pda = sc.claim_v2_address(1, USER, 77)

        ix_sol_v2 = sc_admin.fulfill_sol_instruction(USER, 0, None, USER, claim_seed=99, idl_target='latest')
        self.assertEqual(ix_sol_v2.accounts[2].pubkey, v2_sol_pda)
        self.assertEqual(
            sc_admin.fulfill_instruction(
                USER,
                sol_pool,
                {'pool_id': 0, 'nonce': 99, 'claimer': USER, 'fulfilled': False},
                claim_seed=99,
                idl_target='latest',
            ),
            ix_sol_v2,
        )

        ix_tok_v2 = sc_admin.fulfill_token_instruction(
            USER, 1, None, usdc, USER, claim_seed=77, idl_target='latest'
        )
        self.assertEqual(ix_tok_v2.accounts[2].pubkey, v2_tok_pda)
        self.assertEqual(
            sc_admin.fulfill_instruction(
                USER,
                tok_pool,
                {'pool_id': 1, 'nonce': 77, 'claimer': USER, 'fulfilled': False},
                claim_seed=77,
                idl_target='latest',
            ),
            ix_tok_v2,
        )

        ix_sol_explicit = sc_admin.fulfill_sol_instruction(
            USER, 0, None, USER, claim_record=explicit_claim, idl_target='latest'
        )
        self.assertEqual(ix_sol_explicit.accounts[2].pubkey, explicit_claim)
        self.assertEqual(
            sc_admin.fulfill_instruction(
                USER,
                sol_pool,
                {'pool_id': 0, 'nonce': 99, 'claimer': USER, 'fulfilled': False},
                claim_record_address=explicit_claim,
                idl_target='latest',
            ),
            ix_sol_explicit,
        )

        # Reject ambiguous, missing, default, or mismatched targets
        with self.assertRaises(ValueError):
            sc_admin.fulfill_sol_instruction(USER, 0, None, USER)
        with self.assertRaises(ValueError):
            sc_admin.fulfill_sol_instruction(USER, 0, 1, USER, claim_seed=99)
        with self.assertRaises(ValueError):
            sc_admin.fulfill_sol_instruction(USER, 0, None, USER, claim_seed=99, claim_record=explicit_claim)
        with self.assertRaises(ValueError):
            sc_admin.fulfill_sol_instruction(USER, 0, None, USER, claim_record=zero)
        with self.assertRaises(ValueError):
            sc_admin.fulfill_instruction(
                USER,
                sol_pool,
                {'pool_id': 0, 'nonce': 98, 'claimer': USER, 'fulfilled': False},
                claim_seed=99,
            )
        with self.assertRaises(ValueError):
            sc_admin.fulfill_instruction(
                USER,
                sol_pool,
                {'pool_id': 0, 'nonce': 99, 'claimer': USER, 'fulfilled': False},
                claim_seed=99,
                claim_record_address=explicit_claim,
            )

    def test_admin_instruction_program_id_overrides(self):
        devnet = sc.Pubkey(VECTORS['devnetProgramId'])
        usdc = sc.Pubkey(VECTORS['atas'][1]['mint'])
        ysol, yusd = (sc.Pubkey(m) for m in VECTORS['receiptMints'])
        dev_global = sc.global_address(devnet)
        dev_pool_1 = sc.pool_address(1, devnet)
        dev_claim = sc.claim_address(1, 42, devnet)
        sol_pool = {'id': 1, 'stake_token': sc.NATIVE_SOL_MINT}
        tok_pool = {'id': 1, 'stake_token': usdc}
        claim = {'pool_id': 1, 'nonce': 42, 'claimer': USER, 'fulfilled': False}

        for pid in (devnet, str(devnet)):
            ix_init = sc_admin.initialize_instruction(USER, USER, 0, False, program_id=pid)
            self.assertEqual(ix_init.program_id, devnet)
            self.assertEqual(ix_init.accounts[1].pubkey, dev_global)

            ix_create = sc_admin.create_pool_instruction(
                USER, 1, USER, USER, usdc, yusd, 100_000, 100_000, 1_000_000, program_id=pid
            )
            self.assertEqual(ix_create.program_id, devnet)
            self.assertEqual(ix_create.accounts[1].pubkey, dev_global)
            self.assertEqual(ix_create.accounts[2].pubkey, dev_pool_1)

            ix_rates = sc_admin.set_rates_instruction(USER, 1, 101_000, 100_500, program_id=pid)
            self.assertEqual(ix_rates.program_id, devnet)
            self.assertEqual(ix_rates.accounts[1].pubkey, dev_pool_1)

            ix_limit = sc_admin.update_limit_instruction(USER, 1, 2_000_000, program_id=pid)
            self.assertEqual(ix_limit.program_id, devnet)
            self.assertEqual(ix_limit.accounts[1].pubkey, dev_pool_1)

            ix_fsol = sc_admin.fulfill_sol_instruction(USER, 1, 42, USER, program_id=pid)
            self.assertEqual(ix_fsol.program_id, devnet)
            self.assertEqual(ix_fsol.accounts[1].pubkey, dev_pool_1)
            self.assertEqual(ix_fsol.accounts[2].pubkey, dev_claim)
            self.assertEqual(sc_admin.fulfill_instruction(USER, sol_pool, claim, program_id=pid), ix_fsol)

            ix_ftok = sc_admin.fulfill_token_instruction(USER, 1, 42, usdc, USER, program_id=pid)
            self.assertEqual(ix_ftok.program_id, devnet)
            self.assertEqual(ix_ftok.accounts[1].pubkey, dev_pool_1)
            self.assertEqual(ix_ftok.accounts[2].pubkey, dev_claim)
            self.assertEqual(sc_admin.fulfill_instruction(USER, tok_pool, claim, program_id=pid), ix_ftok)

            ix_wsol = sc_admin.withdraw_sol_instruction(USER, 1, 10_000, USER, program_id=pid)
            self.assertEqual(ix_wsol.program_id, devnet)
            self.assertEqual(ix_wsol.accounts[1].pubkey, dev_pool_1)
            self.assertEqual(sc_admin.withdraw_instruction(USER, sol_pool, 10_000, USER, program_id=pid), ix_wsol)

            ix_wtok = sc_admin.withdraw_token_instruction(USER, 1, 10_000, usdc, USER, program_id=pid)
            self.assertEqual(ix_wtok.program_id, devnet)
            self.assertEqual(ix_wtok.accounts[1].pubkey, dev_pool_1)
            self.assertEqual(ix_wtok.accounts[4].pubkey, sc.get_associated_token_address(dev_pool_1, usdc))
            self.assertEqual(sc_admin.withdraw_instruction(USER, tok_pool, 10_000, USER, program_id=pid), ix_wtok)

            ix_admin = sc_admin.update_admin_instruction(USER, USER, program_id=pid)
            self.assertEqual(ix_admin.program_id, devnet)
            self.assertEqual(ix_admin.accounts[1].pubkey, dev_global)

            ix_mgr = sc_admin.update_manager_instruction(USER, 1, ysol, program_id=pid)
            self.assertEqual(ix_mgr.program_id, devnet)
            self.assertEqual(ix_mgr.accounts[1].pubkey, dev_global)
            self.assertEqual(ix_mgr.accounts[2].pubkey, dev_pool_1)

            ix_ora = sc_admin.update_oracle_instruction(USER, 1, None, program_id=pid)
            self.assertEqual(ix_ora.program_id, devnet)
            self.assertEqual(ix_ora.accounts[2].pubkey, dev_pool_1)

            ix_wdr = sc_admin.update_withdrawer_instruction(USER, 1, ysol, program_id=pid)
            self.assertEqual(ix_wdr.program_id, devnet)
            self.assertEqual(ix_wdr.accounts[2].pubkey, dev_pool_1)

            ix_mig = sc_admin.migrate_pool_instruction(USER, 1, program_id=pid)
            self.assertEqual(ix_mig.program_id, devnet)
            self.assertEqual(ix_mig.accounts[2].pubkey, dev_pool_1)


class AccountAndMathTest(unittest.TestCase):
    def test_decode_all_accounts(self):
        def expected_field(key, val):
            if isinstance(val, (bool, int)) or key == 'lifecycle':
                return val
            return int(val) if len(val) < 32 else sc.Pubkey(val)

        for v in VECTORS['accounts']:
            decoded = sc.decode_account(v['name'], base64.b64decode(v['data']))
            expected = {k: expected_field(k, val) for k, val in v['fields'].items()}
            self.assertEqual(decoded, expected, v['name'])
        global_vec = next(a for a in VECTORS['accounts'] if a['name'] == 'Global')
        self.assertEqual(sc_admin.decode_global(base64.b64decode(global_vec['data']))['count'], 6)

        for v in VECTORS['latestAccounts']:
            decoded = sc.decode_account(v['name'], base64.b64decode(v['data']), idl_target='latest')
            expected = {k: expected_field(k, val) for k, val in v['fields'].items()}
            self.assertEqual(decoded, expected, f'latest:{v["name"]}')

        # 176-byte legacy Pool decodes on both `deployed` and `latest` with withdrawer = 11111111...
        # and lifecycle = 'active'; 177..324 and unknown lifecycle bytes >= 3 fail closed.
        full_pool_bytes = base64.b64decode(VECTORS['accounts'][0]['data'])
        self.assertEqual(len(full_pool_bytes), 336)
        legacy_pool_bytes = full_pool_bytes[:176]
        for target in ('deployed', 'latest'):
            decoded_legacy = sc.decode_account('Pool', legacy_pool_bytes, idl_target=target)
            self.assertEqual(decoded_legacy['withdrawer'], sc.Pubkey(b'\x00' * 32))
            self.assertEqual(decoded_legacy['lifecycle'], 'active')
            for bad_len in (175, 177, 195, 207, 208, 324):
                with self.assertRaises(ValueError):
                    sc.decode_account('Pool', full_pool_bytes[:bad_len], idl_target=target)
            for wire_byte, expected_lifecycle in ((0, 'active'), (1, 'paused'), (2, 'unwinding')):
                mutated = bytearray(full_pool_bytes)
                mutated[324] = wire_byte
                self.assertEqual(
                    sc.decode_account('Pool', bytes(mutated), idl_target=target)['lifecycle'],
                    expected_lifecycle,
                )
            for bad_byte in (3, 0x7F, 0xFF):
                mutated = bytearray(full_pool_bytes)
                mutated[324] = bad_byte
                with self.assertRaisesRegex(ValueError, 'PoolLifecycle'):
                    sc.decode_account('Pool', bytes(mutated), idl_target=target)

        # New admin builders reject idl_target='deployed'.
        for fn, args in [
            (sc_admin.pause_instruction, (USER, 0)),
            (sc_admin.restart_instruction, (USER, 0)),
            (sc_admin.trigger_unwind_instruction, (USER, 0)),
            (sc_admin.propose_admin_instruction, (USER, VECTORS['manager'], 86400)),
            (sc_admin.accept_admin_instruction, (USER,)),
            (sc_admin.cancel_admin_proposal_instruction, (USER,)),
        ]:
            with self.assertRaisesRegex(ValueError, 'latest'):
                fn(*args, idl_target='deployed')

    def test_rate_math(self):
        for v in VECTORS['rateMath']:
            fn = sc.preview_stake if v['kind'] == 'stake' else sc.preview_unstake
            self.assertEqual(str(fn(int(v['amount']), int(v['rate']))), v['expected'])

    def test_rejects_wrong_discriminator(self):
        data = base64.b64decode(VECTORS['accounts'][1]['data'])
        with self.assertRaises(ValueError):
            sc.decode_account('Pool', data)

    def test_rejects_short_data(self):
        data = base64.b64decode(VECTORS['accounts'][0]['data'])
        for cut in [12, 40, 175, 177, 208, 324]:
            with self.assertRaises(ValueError):
                sc.decode_account('Pool', data[:cut])

    def test_preview_rate_math_rejects_invalid_inputs(self):
        for fn in (sc.preview_stake, sc.preview_unstake):
            for bad in [0, -1, 1.5, 2**64, True, False, '100']:
                with self.assertRaises(ValueError):
                    fn(bad, sc.RATE_SCALE)
                with self.assertRaises(ValueError):
                    fn(1_000, bad)

    def test_decode_account_and_global_type_and_buffer_validation(self):
        for bad in ['abc', 123, None, [0] * 80]:
            with self.assertRaises(TypeError):
                sc.decode_account('Pool', bad)
            with self.assertRaises(TypeError):
                sc_admin.decode_global(bad)

        pool_bytes = base64.b64decode(VECTORS['accounts'][0]['data'])
        expected_pool = sc.decode_account('Pool', pool_bytes)
        self.assertEqual(sc.decode_account('Pool', bytearray(pool_bytes)), expected_pool)
        self.assertEqual(sc.decode_account('Pool', memoryview(pool_bytes)), expected_pool)

        global_bytes = base64.b64decode(next(a for a in VECTORS['accounts'] if a['name'] == 'Global')['data'])
        expected_global = sc_admin.decode_global(global_bytes)
        self.assertEqual(sc_admin.decode_global(bytearray(global_bytes)), expected_global)
        self.assertEqual(sc_admin.decode_global(memoryview(global_bytes)), expected_global)

        with self.assertRaises(ValueError):
            sc.decode_account('NonExistent', pool_bytes)

    def test_decode_rejects_non_canonical_borsh_bools(self):
        claim_bytes = bytearray(base64.b64decode(next(a for a in VECTORS['accounts'] if a['name'] == 'ClaimRecord')['data']))

        claim_false = bytearray(claim_bytes)
        claim_false[72] = 0
        self.assertIs(sc.decode_account('ClaimRecord', bytes(claim_false))['fulfilled'], False)
        claim_true = bytearray(claim_bytes)
        claim_true[72] = 1
        self.assertIs(sc.decode_account('ClaimRecord', bytes(claim_true))['fulfilled'], True)

        for bad_byte in (0x02, 0x7F, 0xFF):
            bad_claim = bytearray(claim_bytes)
            bad_claim[72] = bad_byte
            with self.assertRaisesRegex(ValueError, 'Borsh bool'):
                sc.decode_account('ClaimRecord', bytes(bad_claim))

    def test_decode_rejects_composite_idl_dict_type(self):
        fake_idl = {
            'accounts': [{'name': 'CompositeAccount', 'discriminator': [1, 2, 3, 4, 5, 6, 7, 8]}],
            'types': [
                {
                    'name': 'CompositeAccount',
                    'type': {'kind': 'struct', 'fields': [{'name': 'maybe', 'type': {'option': 'u64'}}]},
                }
            ],
        }
        payload = bytes([1, 2, 3, 4, 5, 6, 7, 8]) + b'\x00' * 16
        with mock.patch.object(client_mod, '_get_idl', return_value=fake_idl):
            with self.assertRaisesRegex(ValueError, 'unsupported IDL type'):
                sc.decode_account('CompositeAccount', payload)

    def test_shared_negative_validation_matrix_and_u64_max_create_pool(self):
        matrix = json.loads((ROOT / 'test' / 'negative_vectors.json').read_text(encoding='utf-8'))
        signer = matrix['actors']['signer']

        for target in ('deployed', 'latest'):
            for item in matrix['rejects']:
                name = item['instruction']
                p = item['params']
                with self.subTest(target=target, case=item['id']):
                    with self.assertRaises(ValueError):
                        if name == 'stake_sol':
                            sc.stake_sol_instruction(
                                signer, int(p['pool_id']), p['receipt_mint'], int(p['amount']), idl_target=target
                            )
                        elif name == 'stake_token':
                            sc.stake_token_instruction(
                                signer,
                                int(p['pool_id']),
                                p['stake_mint'],
                                p['receipt_mint'],
                                int(p['amount']),
                                idl_target=target,
                            )
                        elif name == 'unstake':
                            sc.unstake_instruction(
                                signer,
                                int(p['pool_id']),
                                p['receipt_mint'],
                                int(p['nonce']),
                                int(p['receipt_amount']),
                                idl_target=target,
                            )
                        elif name == 'initialize':
                            sc_admin.initialize_instruction(
                                signer,
                                p['admin'],
                                int(p['count']),
                                p['allow_public_pool_creation'],
                                idl_target=target,
                            )
                        elif name == 'create_pool':
                            sc_admin.create_pool_instruction(
                                signer,
                                int(p['pool_id']),
                                p['manager'],
                                p['oracle'],
                                p['stake_token'],
                                p['receipt_token'],
                                int(p['stake_rate']),
                                int(p['unstake_rate']),
                                int(p['receipt_max_supply']),
                                int(p['nonce']),
                                withdrawer=p['withdrawer'],
                                idl_target=target,
                            )
                        elif name == 'set_rates':
                            sc_admin.set_rates_instruction(
                                signer,
                                int(p['pool_id']),
                                int(p['stake_rate']),
                                int(p['unstake_rate']),
                                idl_target=target,
                            )
                        elif name == 'fulfill_sol':
                            sc_admin.fulfill_sol_instruction(
                                signer, int(p['pool_id']), int(p['nonce']), p['claimer'], idl_target=target
                            )
                        elif name == 'fulfill_token':
                            sc_admin.fulfill_token_instruction(
                                signer,
                                int(p['pool_id']),
                                int(p['nonce']),
                                p['stake_token'],
                                p['claimer'],
                                idl_target=target,
                            )
                        elif name == 'withdraw_sol':
                            sc_admin.withdraw_sol_instruction(
                                signer,
                                int(p['pool_id']),
                                int(p['amount']),
                                p['destination'],
                                idl_target=target,
                            )
                        elif name == 'withdraw_token':
                            sc_admin.withdraw_token_instruction(
                                signer,
                                int(p['pool_id']),
                                int(p['amount']),
                                p['token_mint'],
                                p['destination'],
                                idl_target=target,
                            )
                        elif name == 'update_admin':
                            sc_admin.update_admin_instruction(signer, p['new_admin'], idl_target=target)
                        elif name == 'update_manager':
                            sc_admin.update_manager_instruction(
                                signer, int(p['pool_id']), p['new_manager'], idl_target=target
                            )
                        else:
                            self.fail(f'unhandled negative matrix instruction {name}')

            for item in matrix['accepts']:
                self.assertEqual(item['instruction'], 'create_pool')
                p = item['params']
                ix = sc_admin.create_pool_instruction(
                    signer,
                    int(p['pool_id']),
                    p['manager'],
                    p['oracle'],
                    p['stake_token'],
                    p['receipt_token'],
                    int(p['stake_rate']),
                    int(p['unstake_rate']),
                    int(p['receipt_max_supply']),
                    int(p['nonce']),
                    withdrawer=p['withdrawer'],
                    idl_target=target,
                )
                self.assertEqual(str(ix.accounts[2].pubkey), item['expectedPoolPda'])


if __name__ == '__main__':
    unittest.main()
