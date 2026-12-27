//! Comprehensive unit, IDL-consistency, boundary, and 0.3.0 safety tests.

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    clippy::too_many_lines,
    clippy::similar_names
)]

use std::collections::BTreeSet;
use std::mem::{align_of, size_of};
use std::str::FromStr;

use base64::Engine;
use serde_json::Value;
use synatra_client::{
    admin::{self, CreatePoolParams},
    associated_token_address, associated_token_program_id, claim_address, claim_address_for,
    create_program_address, decode_account, decode_account_for, find_program_address,
    global_address, global_address_for, idl_json_for, pool_address, pool_address_for,
    preview_stake, preview_unstake, program_id, stake, stake_sol, stake_sol_with_config,
    stake_token, stake_token_with_config, stake_with_config, system_program_id, token_program_id,
    unstake, unstake_pool_with_config, unstake_with_config, unstake_with_params, AccountMeta,
    ClaimRecord, ClientConfig, Error, Field, Global, IdlSurface, IdlTarget, Instruction, Pool,
    ProtocolState, Pubkey, RollingRateWindow, UnstakeParams, DEFAULT_PROGRAM_ID, IDL_DEPLOYED_JSON,
    IDL_LATEST_JSON, NATIVE_SOL_MINT, RATE_SCALE, WRAPPED_SOL_MINT,
};

// Compile-time layout and Copy trait guards.
const _: () = {
    assert!(size_of::<Pubkey>() == 32);
    assert!(align_of::<Pubkey>() == 1);
    assert!(size_of::<ClientConfig>() == 33);
    assert!(size_of::<AccountMeta>() == 34);
    assert!(size_of::<ProtocolState>() == 1);
    assert!(size_of::<RollingRateWindow>() == 64);
    assert!(size_of::<Field>() == 72);
    assert!(size_of::<Global>() == 112);
    assert!(size_of::<ClaimRecord>() == 72);
    assert!(size_of::<Pool>() == 336);
    assert!(size_of::<UnstakeParams>() == 96);
};

const fn assert_copy<T: Copy>() {}
const _: () = {
    assert_copy::<Pubkey>();
    assert_copy::<ClientConfig>();
    assert_copy::<AccountMeta>();
    assert_copy::<ProtocolState>();
    assert_copy::<RollingRateWindow>();
    assert_copy::<Field>();
    assert_copy::<Global>();
    assert_copy::<Pool>();
    assert_copy::<ClaimRecord>();
    assert_copy::<UnstakeParams>();
    assert_copy::<IdlTarget>();
    assert_copy::<IdlSurface>();
};

fn vectors() -> Value {
    serde_json::from_str(include_str!("../../test/vectors.json")).unwrap()
}

fn b64(v: &Value) -> Vec<u8> {
    base64::engine::general_purpose::STANDARD
        .decode(v.as_str().unwrap())
        .unwrap()
}

fn non_default_key(seed_byte: u8) -> Pubkey {
    Pubkey([seed_byte; 32])
}

fn sample_pool(stake_token: Pubkey) -> Pool {
    Pool {
        id: 7,
        manager: non_default_key(11),
        oracle: non_default_key(12),
        stake_token,
        receipt_token: non_default_key(14),
        stake_rate: 105_000,
        unstake_rate: 104_500,
        receipt_max_supply: 1_000_000_000,
        nonce: 42,
        withdrawer: non_default_key(13),
        stake_window: RollingRateWindow::ZERO,
        unstake_window: RollingRateWindow::ZERO,
        frozen: false,
    }
}

fn sample_claim(pool_id: u64, fulfilled: bool) -> ClaimRecord {
    ClaimRecord {
        pool_id,
        claimer: non_default_key(15),
        nonce: 42,
        receipt_amount: 500_000,
        unstake_rate: 104_500,
        fulfilled,
    }
}

fn assert_matches_idl_spec(ix: &Instruction, spec: &Value, expected_program: Pubkey) {
    assert_eq!(ix.program_id, expected_program);
    let expected_disc: Vec<u8> = spec["discriminator"]
        .as_array()
        .unwrap()
        .iter()
        .map(|b| u8::try_from(b.as_u64().unwrap()).unwrap())
        .collect();
    assert_eq!(&ix.data[..8], expected_disc.as_slice());

    let idl_accounts = spec["accounts"].as_array().unwrap();
    assert_eq!(
        ix.accounts.len(),
        idl_accounts.len(),
        "account count mismatch for {}",
        spec["name"]
    );
    for (actual, want) in ix.accounts.iter().zip(idl_accounts.iter()) {
        let is_optional_none =
            want["optional"].as_bool().unwrap_or(false) && actual.pubkey == expected_program;
        assert_eq!(
            actual.is_signer,
            if is_optional_none {
                false
            } else {
                want["signer"].as_bool().unwrap_or(false)
            },
            "{}.{}",
            spec["name"],
            want["name"]
        );
        assert_eq!(
            actual.is_writable,
            if is_optional_none {
                false
            } else {
                want["writable"].as_bool().unwrap_or(false)
            },
            "{}.{}",
            spec["name"],
            want["name"]
        );
        if let Some(addr) = want["address"].as_str() {
            assert_eq!(
                actual.pubkey,
                addr.parse::<Pubkey>().unwrap(),
                "{}.{}",
                spec["name"],
                want["name"]
            );
        }
    }
}

#[test]
fn fixed_program_ids_match_bundled_idls() {
    assert_eq!(program_id(), DEFAULT_PROGRAM_ID.parse().unwrap());
    assert_eq!(system_program_id(), Pubkey([0u8; 32]));
    assert_eq!(
        system_program_id().to_string(),
        "11111111111111111111111111111111"
    );

    for raw_idl in [IDL_DEPLOYED_JSON, IDL_LATEST_JSON] {
        let idl: Value = serde_json::from_str(raw_idl).unwrap();
        let find_addr = |name: &str| -> Pubkey {
            idl["instructions"]
                .as_array()
                .unwrap()
                .iter()
                .flat_map(|ix| ix["accounts"].as_array().unwrap())
                .find(|a| a["name"] == name && a["address"].is_string())
                .unwrap()["address"]
                .as_str()
                .unwrap()
                .parse()
                .unwrap()
        };
        assert_eq!(token_program_id(), find_addr("token_program"));
        assert_eq!(
            associated_token_program_id(),
            find_addr("associated_token_program")
        );
        assert_eq!(system_program_id(), find_addr("system_program"));
    }
}

#[test]
fn static_builders_match_all_canonical_idl_instructions() {
    let custom_program = non_default_key(99);
    let signer = non_default_key(1);
    let payer = non_default_key(2);
    let admin = non_default_key(3);
    let manager = non_default_key(4);
    let oracle = non_default_key(5);
    let stake_mint = non_default_key(6);
    let receipt_mint = non_default_key(7);
    let claimer = non_default_key(8);
    let destination = non_default_key(9);

    for (target, surface) in [
        (IdlTarget::Deployed, IdlSurface::Admin),
        (IdlTarget::Deployed, IdlSurface::Public),
        (IdlTarget::Latest, IdlSurface::Admin),
        (IdlTarget::Latest, IdlSurface::Public),
    ] {
        let cfg = ClientConfig::new(custom_program, target);
        let idl: Value = serde_json::from_str(idl_json_for(target, surface)).unwrap();
        for spec in idl["instructions"].as_array().unwrap() {
            let name = spec["name"].as_str().unwrap();
            let ix = match name {
                "stake_sol" => {
                    stake_sol_with_config(&signer, 0, &receipt_mint, 1_000, Some(&payer), &cfg)
                        .unwrap()
                }
                "stake_token" => stake_token_with_config(
                    &signer,
                    1,
                    &stake_mint,
                    &receipt_mint,
                    1_000,
                    Some(&payer),
                    &cfg,
                )
                .unwrap(),
                "unstake" => {
                    unstake_with_config(&signer, 1, &receipt_mint, 42, 1_000, Some(&payer), &cfg)
                        .unwrap()
                }
                "initialize" => {
                    admin::initialize_with_config(&signer, &admin, 0, false, &cfg).unwrap()
                }
                "create_pool" => admin::create_pool_with_config(
                    &signer,
                    &CreatePoolParams {
                        pool_id: 2,
                        manager,
                        oracle: Some(oracle),
                        withdrawer: Some(destination),
                        stake_token: stake_mint,
                        receipt_token: receipt_mint,
                        stake_rate: RATE_SCALE,
                        unstake_rate: RATE_SCALE,
                        receipt_max_supply: 1_000_000,
                        nonce: 0,
                    },
                    &cfg,
                )
                .unwrap(),
                "set_rates" => {
                    admin::set_rates_with_config(&signer, 0, 105_000, 104_500, &cfg).unwrap()
                }
                "set_max_supply" => {
                    admin::set_max_supply_with_config(&manager, 1, 5_000, &cfg).unwrap()
                }
                "fulfill_sol" => {
                    admin::fulfill_sol_with_config(&signer, 0, 4, &claimer, &cfg).unwrap()
                }
                "fulfill_token" => {
                    admin::fulfill_token_with_config(&signer, 1, 42, &stake_mint, &claimer, &cfg)
                        .unwrap()
                }
                "withdraw_sol" => {
                    admin::withdraw_sol_with_config(&manager, 0, 500, &destination, &cfg).unwrap()
                }
                "withdraw_token" => admin::withdraw_token_with_config(
                    &manager,
                    1,
                    250,
                    &stake_mint,
                    &destination,
                    &cfg,
                )
                .unwrap(),
                "set_unwind_authority" => {
                    admin::set_unwind_authority_with_config(&signer, &oracle, &cfg).unwrap()
                }
                "propose_admin" => {
                    admin::propose_admin_with_config(&signer, Some(&admin), &cfg).unwrap()
                }
                "accept_admin" => admin::accept_admin_with_config(&admin, &cfg).unwrap(),
                "set_manager" => {
                    admin::set_manager_with_config(&signer, 0, &manager, &cfg).unwrap()
                }
                "set_oracle" => {
                    admin::set_oracle_with_config(&signer, 0, Some(&oracle), &cfg).unwrap()
                }
                "set_withdrawer" => {
                    admin::set_withdrawer_with_config(&signer, 0, Some(&destination), &cfg).unwrap()
                }
                "freeze" => admin::freeze_with_config(&signer, Some(0), &cfg).unwrap(),
                "unfreeze" => admin::unfreeze_with_config(&signer, Some(0), &cfg).unwrap(),
                "unwind" => admin::unwind_with_config(&oracle, &cfg).unwrap(),
                other => panic!("unexpected instruction {other} in IDL"),
            };
            assert_matches_idl_spec(&ix, spec, custom_program);
        }
    }
}

#[test]
fn typed_decoders_match_decode_account_for_including_trailing_bytes() {
    let v = vectors();
    for (target, vec_key) in [
        (IdlTarget::Deployed, "accounts"),
        (IdlTarget::Latest, "latestAccounts"),
    ] {
        for idx in 0..3 {
            let raw = b64(&v[vec_key][idx]["data"]);
            let mut extended = raw.clone();
            extended.extend_from_slice(&[0xDE, 0xAD, 0xBE, 0xEF]);

            for payload in [&raw, &extended] {
                match v[vec_key][idx]["name"].as_str().unwrap() {
                    "Pool" => {
                        let got = Pool::decode_for(payload, target).unwrap();
                        let map = decode_account_for("Pool", payload, target, IdlSurface::Public)
                            .unwrap();
                        assert_eq!(Field::U64(got.id), map["id"]);
                        assert_eq!(Field::Pubkey(got.manager), map["manager"]);
                        assert_eq!(Field::Pubkey(got.oracle), map["oracle"]);
                        assert_eq!(Field::Pubkey(got.stake_token), map["stake_token"]);
                        assert_eq!(Field::Pubkey(got.receipt_token), map["receipt_token"]);
                        assert_eq!(Field::U64(got.stake_rate), map["stake_rate"]);
                        assert_eq!(Field::U64(got.unstake_rate), map["unstake_rate"]);
                        assert_eq!(
                            Field::U64(got.receipt_max_supply),
                            map["receipt_max_supply"]
                        );
                        assert_eq!(Field::U64(got.nonce), map["nonce"]);
                        assert_eq!(Field::Pubkey(got.withdrawer), map["withdrawer"]);
                        assert_eq!(
                            Field::RollingRateWindow(got.stake_window),
                            map["stake_window"]
                        );
                        assert_eq!(
                            Field::RollingRateWindow(got.unstake_window),
                            map["unstake_window"]
                        );
                        assert_eq!(Field::Bool(got.frozen), map["frozen"]);
                    }
                    "ClaimRecord" => {
                        let got = ClaimRecord::decode(payload).unwrap();
                        let map =
                            decode_account_for("ClaimRecord", payload, target, IdlSurface::Public)
                                .unwrap();
                        assert_eq!(Field::U64(got.pool_id), map["pool_id"]);
                        assert_eq!(Field::Pubkey(got.claimer), map["claimer"]);
                        assert_eq!(Field::U64(got.nonce), map["nonce"]);
                        assert_eq!(Field::U64(got.receipt_amount), map["receipt_amount"]);
                        assert_eq!(Field::U64(got.unstake_rate), map["unstake_rate"]);
                        assert_eq!(Field::Bool(got.fulfilled), map["fulfilled"]);
                    }
                    "Global" => {
                        let got = Global::decode_for(payload, target).unwrap();
                        let map = decode_account_for("Global", payload, target, IdlSurface::Admin)
                            .unwrap();
                        assert_eq!(Field::Pubkey(got.admin), map["admin"]);
                        assert_eq!(Field::U64(got.count), map["count"]);
                        assert_eq!(Field::Pubkey(got.pending_admin), map["pending_admin"]);
                        assert_eq!(Field::Pubkey(got.unwind_authority), map["unwind_authority"]);
                        assert_eq!(Field::ProtocolState(got.state), map["state"]);
                        assert!(!got.allow_public_pool_creation);
                    }
                    other => panic!("unexpected account {other}"),
                }
            }
        }
    }

    // Legacy 176-byte Pool decodes on both Deployed and Latest with withdrawer = system_program_id(),
    // while partial-extension lengths fail closed with Error::TooShort.
    let deployed_pool = b64(&v["accounts"][0]["data"]);
    let latest_pool = b64(&v["latestAccounts"][0]["data"]);
    assert_eq!(deployed_pool.len(), 325);
    assert_eq!(latest_pool.len(), 325);
    let legacy_pool = &deployed_pool[..176];
    let legacy_decoded = Pool::decode(legacy_pool).unwrap();
    assert_eq!(legacy_decoded.withdrawer, system_program_id());
    for (target, full_pool) in [
        (IdlTarget::Deployed, &deployed_pool),
        (IdlTarget::Latest, &latest_pool),
    ] {
        let legacy_map =
            decode_account_for("Pool", legacy_pool, target, IdlSurface::Public).unwrap();
        assert_eq!(legacy_map["withdrawer"], Field::Pubkey(system_program_id()));
        for bad_len in [175usize, 177, 190, 207, 208, 324] {
            let mut buf = vec![0u8; bad_len];
            let copy_len = bad_len.min(full_pool.len());
            buf[..copy_len].copy_from_slice(&full_pool[..copy_len]);
            assert!(matches!(
                Pool::decode_for(&buf, target),
                Err(Error::TooShort(_))
            ));
            assert!(matches!(
                decode_account_for("Pool", &buf, target, IdlSurface::Public),
                Err(Error::TooShort(_))
            ));
        }
    }
}

#[test]
fn public_and_admin_wrappers_and_config_builders() {
    let custom_prog = non_default_key(42);
    let cfg = ClientConfig::deployed()
        .with_program_id(custom_prog)
        .with_idl_target(IdlTarget::Latest);
    assert_eq!(cfg, ClientConfig::new(custom_prog, IdlTarget::Latest));
    assert_eq!(ClientConfig::deployed().idl_target, IdlTarget::Deployed);
    assert_eq!(ClientConfig::latest().idl_target, IdlTarget::Latest);
    assert_eq!(ClientConfig::deployed().program_id, program_id());

    let signer = non_default_key(1);
    let payer = non_default_key(2);
    let admin_pk = non_default_key(3);
    let manager = non_default_key(4);
    let oracle = non_default_key(5);
    let spl_mint = non_default_key(6);
    let receipt_mint = non_default_key(7);
    let claimer = non_default_key(8);
    let destination = non_default_key(9);
    let sol_mint: Pubkey = NATIVE_SOL_MINT.parse().unwrap();

    // Public stake / stake_with_config SOL and SPL branches
    let sol_pool = Pool {
        id: 0,
        manager,
        oracle,
        stake_token: sol_mint,
        receipt_token: receipt_mint,
        stake_rate: RATE_SCALE,
        unstake_rate: RATE_SCALE,
        receipt_max_supply: 1_000_000,
        nonce: 0,
        withdrawer: destination,
        stake_window: RollingRateWindow::ZERO,
        unstake_window: RollingRateWindow::ZERO,
        frozen: false,
    };
    let spl_pool = sample_pool(spl_mint);
    assert_eq!(
        stake(&sol_pool, &signer, 500).unwrap(),
        stake_sol(&signer, 0, &receipt_mint, 500).unwrap()
    );
    assert_eq!(
        stake_with_config(&sol_pool, &signer, 500, Some(&payer), &cfg).unwrap(),
        stake_sol_with_config(&signer, 0, &receipt_mint, 500, Some(&payer), &cfg).unwrap()
    );
    assert_eq!(
        stake_with_config(&spl_pool, &signer, 500, Some(&payer), &cfg).unwrap(),
        stake_token_with_config(
            &signer,
            spl_pool.id,
            &spl_pool.stake_token,
            &spl_pool.receipt_token,
            500,
            Some(&payer),
            &cfg
        )
        .unwrap()
    );

    // Non-_with_config admin wrappers
    assert_eq!(
        admin::initialize(&signer, &admin_pk, 0, false).unwrap(),
        admin::initialize_with_config(&signer, &admin_pk, 0, false, &ClientConfig::deployed())
            .unwrap()
    );
    assert!(matches!(
        admin::initialize(&signer, &admin_pk, 1, false),
        Err(Error::UnsupportedInstruction {
            target: IdlTarget::Deployed,
            ..
        })
    ));
    let params = CreatePoolParams {
        pool_id: 0,
        manager,
        oracle: Some(oracle),
        withdrawer: None,
        stake_token: sol_mint,
        receipt_token: receipt_mint,
        stake_rate: RATE_SCALE,
        unstake_rate: RATE_SCALE,
        receipt_max_supply: 1_000_000,
        nonce: 0,
    };
    assert_eq!(
        admin::create_pool(&signer, &params).unwrap(),
        admin::create_pool_with_config(&signer, &params, &ClientConfig::deployed()).unwrap()
    );
    assert_eq!(
        admin::set_rates(&signer, 0, 101_000, 100_000).unwrap(),
        admin::set_rates_with_config(&signer, 0, 101_000, 100_000, &ClientConfig::deployed())
            .unwrap()
    );
    assert_eq!(
        admin::set_max_supply(&manager, 0, 999).unwrap(),
        admin::set_max_supply_with_config(&manager, 0, 999, &ClientConfig::deployed()).unwrap()
    );
    assert_eq!(
        admin::fulfill_sol(&signer, 0, 4, &claimer).unwrap(),
        admin::fulfill_sol_with_config(&signer, 0, 4, &claimer, &ClientConfig::deployed()).unwrap()
    );
    assert_eq!(
        admin::fulfill_token(&signer, 7, 42, &spl_mint, &claimer).unwrap(),
        admin::fulfill_token_with_config(
            &signer,
            7,
            42,
            &spl_mint,
            &claimer,
            &ClientConfig::deployed()
        )
        .unwrap()
    );
    assert_eq!(
        admin::withdraw_sol(&manager, 0, 500, &destination).unwrap(),
        admin::withdraw_sol_with_config(&manager, 0, 500, &destination, &ClientConfig::deployed())
            .unwrap()
    );
    assert_eq!(
        admin::withdraw_token(&manager, 7, 500, &spl_mint, &destination).unwrap(),
        admin::withdraw_token_with_config(
            &manager,
            7,
            500,
            &spl_mint,
            &destination,
            &ClientConfig::deployed()
        )
        .unwrap()
    );
    assert_eq!(
        admin::set_unwind_authority(&signer, &oracle).unwrap(),
        admin::set_unwind_authority_with_config(&signer, &oracle, &ClientConfig::deployed())
            .unwrap()
    );
    assert_eq!(
        admin::propose_admin(&signer, Some(&admin_pk)).unwrap(),
        admin::propose_admin_with_config(&signer, Some(&admin_pk), &ClientConfig::deployed())
            .unwrap()
    );
    assert_eq!(
        admin::accept_admin(&admin_pk).unwrap(),
        admin::accept_admin_with_config(&admin_pk, &ClientConfig::deployed()).unwrap()
    );
    assert_eq!(
        admin::set_max_supply(&manager, 0, 999).unwrap(),
        admin::set_max_supply_with_config(&manager, 0, 999, &ClientConfig::latest()).unwrap()
    );
    assert_eq!(
        admin::set_manager(&signer, 0, &manager).unwrap(),
        admin::set_manager_with_config(&signer, 0, &manager, &ClientConfig::latest()).unwrap()
    );
    assert_eq!(
        admin::set_oracle(&signer, 0, Some(&oracle)).unwrap(),
        admin::set_oracle_with_config(&signer, 0, Some(&oracle), &ClientConfig::latest()).unwrap()
    );
    assert_eq!(
        admin::set_withdrawer(&signer, 0, Some(&destination)).unwrap(),
        admin::set_withdrawer_with_config(&signer, 0, Some(&destination), &ClientConfig::latest())
            .unwrap()
    );
    assert_eq!(
        admin::freeze(&manager, Some(0)).unwrap(),
        admin::freeze_with_config(&manager, Some(0), &ClientConfig::latest()).unwrap()
    );
    assert_eq!(
        admin::unfreeze(&signer, None).unwrap(),
        admin::unfreeze_with_config(&signer, None, &ClientConfig::latest()).unwrap()
    );
    assert_eq!(
        admin::unwind(&oracle).unwrap(),
        admin::unwind_with_config(&oracle, &ClientConfig::latest()).unwrap()
    );
    assert_eq!(
        unstake_pool_with_config(&spl_pool, &signer, 500, true, Some(&payer), &cfg).unwrap(),
        unstake_with_params(
            &signer,
            &UnstakeParams {
                pool_id: spl_pool.id,
                stake_mint: Some(spl_pool.stake_token),
                receipt_mint: spl_pool.receipt_token,
                nonce: spl_pool.nonce,
                receipt_amount: 500,
            },
            Some(&payer),
            &cfg
        )
        .unwrap()
    );

    // fulfill / fulfill_with_config & withdraw / withdraw_with_config (SOL + SPL)
    let sol_claim = ClaimRecord {
        pool_id: sol_pool.id,
        claimer,
        nonce: 9,
        receipt_amount: 100,
        unstake_rate: RATE_SCALE,
        fulfilled: false,
    };
    let spl_claim = ClaimRecord {
        pool_id: spl_pool.id,
        claimer,
        nonce: 42,
        receipt_amount: 100,
        unstake_rate: RATE_SCALE,
        fulfilled: false,
    };
    assert_eq!(
        admin::fulfill(&signer, &sol_pool, &sol_claim).unwrap(),
        admin::fulfill_sol(&signer, sol_pool.id, sol_claim.nonce, &claimer).unwrap()
    );
    assert_eq!(
        admin::fulfill_with_config(&signer, &sol_pool, &sol_claim, &cfg).unwrap(),
        admin::fulfill_sol_with_config(&signer, sol_pool.id, sol_claim.nonce, &claimer, &cfg)
            .unwrap()
    );
    assert_eq!(
        admin::fulfill(&signer, &spl_pool, &spl_claim).unwrap(),
        admin::fulfill_token(&signer, spl_pool.id, spl_claim.nonce, &spl_mint, &claimer).unwrap()
    );
    assert_eq!(
        admin::fulfill_with_config(&signer, &spl_pool, &spl_claim, &cfg).unwrap(),
        admin::fulfill_token_with_config(
            &signer,
            spl_pool.id,
            spl_claim.nonce,
            &spl_mint,
            &claimer,
            &cfg
        )
        .unwrap()
    );

    assert_eq!(
        admin::withdraw(&manager, &sol_pool, 500, &destination).unwrap(),
        admin::withdraw_sol(&manager, sol_pool.id, 500, &destination).unwrap()
    );
    assert_eq!(
        admin::withdraw_with_config(&manager, &sol_pool, 500, &destination, &cfg).unwrap(),
        admin::withdraw_sol_with_config(&manager, sol_pool.id, 500, &destination, &cfg).unwrap()
    );
    assert_eq!(
        admin::withdraw(&manager, &spl_pool, 500, &destination).unwrap(),
        admin::withdraw_token(&manager, spl_pool.id, 500, &spl_mint, &destination).unwrap()
    );
    assert_eq!(
        admin::withdraw_with_config(&manager, &spl_pool, 500, &destination, &cfg).unwrap(),
        admin::withdraw_token_with_config(
            &manager,
            spl_pool.id,
            500,
            &spl_mint,
            &destination,
            &cfg
        )
        .unwrap()
    );

    // Custom program PDA helpers
    assert_ne!(global_address_for(&custom_prog), global_address());
    assert_ne!(pool_address_for(&custom_prog, 0), pool_address(0));
    assert_ne!(claim_address_for(&custom_prog, 0, 0), claim_address(0, 0));
    assert_ne!(
        associated_token_address(&signer, &spl_mint),
        associated_token_address(&payer, &spl_mint)
    );
}

#[test]
fn pubkey_traits_and_dos_bounds() {
    let zeros = Pubkey([0u8; 32]);
    let ones = Pubkey([0xFFu8; 32]);
    assert_eq!(zeros.to_string(), "11111111111111111111111111111111");
    assert_eq!(
        ones.to_string(),
        "JEKNVnkbo3jma5nREBBJCDoXFVeKkD56V3xKrvRmWxFG"
    );
    assert_eq!(zeros.to_string().parse::<Pubkey>(), Ok(zeros));
    assert_eq!(ones.to_string().parse::<Pubkey>(), Ok(ones));

    // Trait impls: From, Into, AsRef, TryFrom, Ord, Hash, Debug
    let raw: [u8; 32] = program_id().into();
    assert_eq!(raw, program_id().to_bytes());
    assert_eq!(Pubkey::from(raw), program_id());
    assert_eq!(program_id().as_ref(), &raw);
    assert_eq!(Pubkey::try_from(raw.as_slice()), Ok(program_id()));
    assert!(Pubkey::try_from([0u8; 31].as_slice()).is_err());
    assert!(zeros < ones);
    assert_eq!(
        format!("{zeros:?}"),
        "Pubkey(11111111111111111111111111111111)"
    );
    let mut set = BTreeSet::new();
    set.insert(ones);
    set.insert(zeros);
    assert_eq!(set.len(), 2);

    // Length bounds & non-32-byte decodes
    assert!("".parse::<Pubkey>().is_err());
    assert!("1".repeat(31).parse::<Pubkey>().is_err());
    assert!("1".repeat(45).parse::<Pubkey>().is_err());
    assert!("2".repeat(32).parse::<Pubkey>().is_err()); // decodes to < 32 bytes
    assert!("z".repeat(44).parse::<Pubkey>().is_err()); // decodes to > 32 bytes
    for bad_char in ['0', 'O', 'I', 'l'] {
        let mut s = "1".repeat(31);
        s.push(bad_char);
        assert!(s.parse::<Pubkey>().is_err());
    }

    // Large Base58 DoS input must reject without cloning the huge string into Error
    let huge = "1".repeat(100_000);
    let err = Pubkey::from_str(&huge).unwrap_err();
    assert!(matches!(err, Error::InvalidPubkey(_)));
    assert!(err.to_string().len() < 128);
}

#[test]
fn pda_seed_limits_and_on_curve() {
    let prog = program_id();
    let max_seed = [7u8; 32];
    let over_seed = [7u8; 33];

    assert_eq!(
        create_program_address(&[&over_seed], &prog),
        Err(Error::SeedTooLong)
    );
    assert_eq!(
        find_program_address(&[&over_seed], &prog),
        Err(Error::SeedTooLong)
    );

    let sixteen: [&[u8]; 16] = [b"s"; 16];
    let seventeen: [&[u8]; 17] = [b"s"; 17];
    assert_eq!(
        create_program_address(&seventeen, &prog),
        Err(Error::SeedTooLong)
    );
    assert_eq!(
        find_program_address(&sixteen, &prog),
        Err(Error::SeedTooLong)
    );
    // 15 seeds is valid for find_program_address (plus 1 bump seed = 16)
    let fifteen: [&[u8]; 15] = [&max_seed; 15];
    assert!(find_program_address(&fifteen, &prog).is_ok());
    // 16 seeds is valid for create_program_address (as long as off-curve; may return Ok or OnCurve)
    assert!(!matches!(
        create_program_address(&sixteen, &prog),
        Err(Error::SeedTooLong)
    ));

    // Verify OnCurve error using a known bump that falls on the curve
    let (_, best_bump) = find_program_address(&[b"global"], &prog).unwrap();
    let mut found_on_curve = false;
    if best_bump < u8::MAX {
        for bump in (best_bump + 1)..=u8::MAX {
            if matches!(
                create_program_address(&[b"global", &[bump]], &prog),
                Err(Error::OnCurve)
            ) {
                found_on_curve = true;
                break;
            }
        }
    }
    if !found_on_curve {
        // Construct a brute-force on-curve check on pool-{i}
        for i in 0..100u64 {
            let s = format!("pool-{i}");
            let (_, b) = find_program_address(&[s.as_bytes()], &prog).unwrap();
            if b < u8::MAX {
                assert_eq!(
                    create_program_address(&[s.as_bytes(), &[u8::MAX]], &prog),
                    Err(Error::OnCurve)
                );
                found_on_curve = true;
                break;
            }
        }
    }
    assert!(found_on_curve);
}

#[test]
fn preview_math_overflow_and_boundaries() {
    assert_eq!(preview_stake(0, 100_000), Err(Error::ZeroAmount));
    assert_eq!(preview_stake(1_000, 0), Err(Error::ZeroRate));
    assert_eq!(preview_unstake(0, 100_000), Err(Error::ZeroAmount));
    assert_eq!(preview_unstake(1_000, 0), Err(Error::ZeroRate));

    assert_eq!(preview_stake(u64::MAX, RATE_SCALE), Ok(u64::MAX));
    assert_eq!(preview_unstake(u64::MAX, RATE_SCALE), Ok(u64::MAX));

    assert_eq!(
        preview_stake(u64::MAX, 99_999),
        Err(Error::ArithmeticOverflow)
    );
    assert_eq!(
        preview_stake(184_467_440_737_096, 1),
        Err(Error::ArithmeticOverflow)
    );
    assert_eq!(
        preview_unstake(u64::MAX, 104_000),
        Err(Error::ArithmeticOverflow)
    );
}

#[test]
fn rejects_non_canonical_bools_and_bad_account_inputs() {
    let v = vectors();
    let mut claim = b64(&v["accounts"][1]["data"]);
    let global = b64(&v["accounts"][2]["data"]);

    let claim_bool_idx = claim.len() - 1;

    for bad in [2u8, 42u8, 255u8] {
        claim[claim_bool_idx] = bad;

        assert_eq!(ClaimRecord::decode(&claim), Err(Error::InvalidBool(bad)));
        assert_eq!(
            decode_account("ClaimRecord", &claim),
            Err(Error::InvalidBool(bad))
        );
    }

    assert!(matches!(
        decode_account("NoSuchAccount", &global),
        Err(Error::UnknownAccount(_))
    ));
    assert!(matches!(
        decode_account("Global", &[0u8; 7]),
        Err(Error::WrongDiscriminator(_))
    ));
    assert!(matches!(
        Global::decode(&global[..global.len() - 1]),
        Err(Error::TooShort(_))
    ));
    assert!(matches!(
        ClaimRecord::decode(&claim[..claim.len() - 1]),
        Err(Error::TooShort(_))
    ));
}

#[test]
fn admin_and_public_safety_guards() {
    let signer = non_default_key(1);
    let valid = non_default_key(2);
    let default = system_program_id();
    let sol_mint: Pubkey = NATIVE_SOL_MINT.parse().unwrap();

    // fulfill_with_config guards
    let spl_pool = sample_pool(non_default_key(6));
    let fulfilled_claim = sample_claim(spl_pool.id, true);
    assert_eq!(
        admin::fulfill(&signer, &spl_pool, &fulfilled_claim),
        Err(Error::ClaimAlreadyFulfilled)
    );

    let mismatched_claim = sample_claim(spl_pool.id + 1, false);
    assert_eq!(
        admin::fulfill(&signer, &spl_pool, &mismatched_claim),
        Err(Error::ClaimPoolMismatch {
            pool_id: spl_pool.id,
            claim_pool_id: spl_pool.id + 1,
        })
    );

    // propose_admin / set_manager / set_oracle / set_withdrawer guards
    assert_eq!(
        admin::propose_admin(&signer, Some(&default)),
        Err(Error::DefaultPubkey("new_admin"))
    );
    assert_eq!(
        admin::set_manager(&signer, 0, &default),
        Err(Error::DefaultPubkey("new_manager"))
    );
    assert!(admin::set_oracle(&signer, 0, None).is_ok());
    assert!(admin::set_withdrawer(&signer, 0, None).is_ok());

    // Default burn address rejection across admin & public builders
    assert_eq!(
        admin::initialize(&signer, &default, 0, false),
        Err(Error::DefaultPubkey("admin"))
    );
    assert!(matches!(
        admin::initialize(&signer, &valid, 0, true),
        Err(Error::UnsupportedInstruction {
            target: IdlTarget::Deployed,
            ..
        })
    ));
    assert!(matches!(
        admin::initialize_with_config(&signer, &valid, 0, true, &ClientConfig::latest()),
        Err(Error::UnsupportedInstruction {
            target: IdlTarget::Latest,
            ..
        })
    ));
    let base_pool = CreatePoolParams {
        pool_id: 0,
        manager: valid,
        oracle: Some(valid),
        withdrawer: None,
        stake_token: sol_mint, // NATIVE_SOL_MINT must be allowed in create_pool!
        receipt_token: valid,
        stake_rate: RATE_SCALE,
        unstake_rate: RATE_SCALE,
        receipt_max_supply: 1_000,
        nonce: 0,
    };
    assert!(admin::create_pool(&signer, &base_pool).is_ok());
    assert_eq!(
        admin::create_pool(
            &signer,
            &CreatePoolParams {
                manager: default,
                ..base_pool
            }
        ),
        Err(Error::DefaultPubkey("manager"))
    );
    assert_eq!(
        admin::create_pool(
            &signer,
            &CreatePoolParams {
                oracle: Some(default),
                ..base_pool
            }
        ),
        Err(Error::DefaultPubkey("oracle"))
    );
    assert!(admin::create_pool(
        &signer,
        &CreatePoolParams {
            oracle: None,
            ..base_pool
        }
    )
    .is_ok());
    assert_eq!(
        admin::create_pool_with_config(
            &signer,
            &CreatePoolParams {
                oracle: Some(default),
                ..base_pool
            },
            &ClientConfig::latest(),
        ),
        Err(Error::DefaultPubkey("oracle"))
    );
    assert_eq!(
        admin::create_pool_with_config(
            &signer,
            &CreatePoolParams {
                withdrawer: Some(default),
                ..base_pool
            },
            &ClientConfig::latest(),
        ),
        Err(Error::DefaultPubkey("withdrawer"))
    );
    assert_eq!(
        admin::create_pool_with_config(
            &signer,
            &CreatePoolParams {
                stake_token: valid,
                receipt_token: valid,
                ..base_pool
            },
            &ClientConfig::latest(),
        ),
        Err(Error::InvalidStakeToken)
    );
    assert_eq!(
        admin::create_pool_with_config(
            &signer,
            &CreatePoolParams {
                nonce: u64::MAX,
                ..base_pool
            },
            &ClientConfig::latest(),
        ),
        Err(Error::ClaimCounterExhausted)
    );
    assert_eq!(
        admin::create_pool(
            &signer,
            &CreatePoolParams {
                stake_token: default,
                ..base_pool
            }
        ),
        Err(Error::DefaultPubkey("stake_token"))
    );
    let wsol_mint: Pubkey = WRAPPED_SOL_MINT.parse().unwrap();
    assert_eq!(
        admin::create_pool(
            &signer,
            &CreatePoolParams {
                stake_token: wsol_mint,
                ..base_pool
            }
        ),
        Err(Error::InvalidStakeToken)
    );
    assert_eq!(
        admin::set_unwind_authority(&signer, &default),
        Err(Error::DefaultPubkey("unwind_authority"))
    );
    assert_eq!(
        admin::propose_admin(&signer, Some(&default)),
        Err(Error::DefaultPubkey("new_admin"))
    );
    assert_eq!(
        admin::set_manager(&signer, 0, &default),
        Err(Error::DefaultPubkey("new_manager"))
    );
    assert_eq!(
        admin::set_oracle(&signer, 0, Some(&default)),
        Err(Error::DefaultPubkey("new_oracle"))
    );
    assert_eq!(
        admin::set_withdrawer(&signer, 0, Some(&default)),
        Err(Error::DefaultPubkey("new_withdrawer"))
    );
    assert_eq!(ProtocolState::Active.as_str(), "Active");
    assert_eq!(ProtocolState::Frozen.as_str(), "Frozen");
    assert_eq!(ProtocolState::Unwind.as_str(), "Unwind");
    assert_eq!(
        admin::create_pool(
            &signer,
            &CreatePoolParams {
                receipt_token: default,
                ..base_pool
            }
        ),
        Err(Error::DefaultPubkey("receipt_token"))
    );

    assert_eq!(
        admin::withdraw_sol(&signer, 0, 100, &default),
        Err(Error::DefaultPubkey("destination"))
    );
    assert_eq!(
        admin::withdraw_sol(&signer, 0, 0, &valid),
        Err(Error::ZeroAmount)
    );
    assert_eq!(
        admin::withdraw_token(&signer, 0, 100, &default, &valid),
        Err(Error::DefaultPubkey("token_mint"))
    );
    assert_eq!(
        admin::withdraw_token(&signer, 0, 100, &valid, &default),
        Err(Error::DefaultPubkey("destination"))
    );
    assert_eq!(
        admin::withdraw_token(&signer, 0, 0, &valid, &valid),
        Err(Error::ZeroAmount)
    );
    assert_eq!(
        admin::fulfill_sol(&signer, 0, 0, &default),
        Err(Error::DefaultPubkey("claimer"))
    );
    assert_eq!(
        admin::fulfill_token(&signer, 0, 0, &default, &valid),
        Err(Error::DefaultPubkey("stake_token"))
    );
    assert_eq!(
        admin::fulfill_token(&signer, 0, 0, &valid, &default),
        Err(Error::DefaultPubkey("claimer"))
    );

    assert_eq!(
        stake_sol(&signer, 0, &default, 100),
        Err(Error::DefaultPubkey("receipt_mint"))
    );
    assert_eq!(
        stake_token(&signer, 0, &default, &valid, 100),
        Err(Error::DefaultPubkey("stake_mint"))
    );
    assert_eq!(
        stake_token(&signer, 0, &valid, &default, 100),
        Err(Error::DefaultPubkey("receipt_mint"))
    );
    assert_eq!(
        stake_token(&signer, 0, &valid, &valid, 0),
        Err(Error::ZeroAmount)
    );
    assert_eq!(
        stake_token(&signer, 0, &valid, &valid, 100),
        Err(Error::InvalidStakeToken)
    );
    assert_eq!(
        unstake(&signer, 0, &default, 0, 100),
        Err(Error::DefaultPubkey("receipt_mint"))
    );
    assert_eq!(unstake(&signer, 0, &valid, 0, 0), Err(Error::ZeroAmount));

    // NATIVE_SOL_MINT rejected in *_token builders
    assert_eq!(
        stake_token(&signer, 0, &sol_mint, &valid, 100),
        Err(Error::PoolTypeMismatch("stake_mint"))
    );
    assert_eq!(
        admin::fulfill_token(&signer, 0, 0, &sol_mint, &valid),
        Err(Error::PoolTypeMismatch("stake_token"))
    );
    assert_eq!(
        admin::withdraw_token(&signer, 0, 100, &sol_mint, &valid),
        Err(Error::PoolTypeMismatch("token_mint"))
    );
}

#[test]
fn error_display_messages_are_accurate() {
    let deployed_err = Error::UnsupportedInstruction {
        name: "update_admin".to_owned(),
        target: IdlTarget::Deployed,
    };
    assert!(deployed_err.to_string().contains("use IdlTarget::Latest"));

    let latest_err = Error::UnsupportedInstruction {
        name: "future_ix".to_owned(),
        target: IdlTarget::Latest,
    };
    assert!(latest_err.to_string().contains("latest"));
    assert!(!latest_err.to_string().contains("use IdlTarget::Latest"));

    let samples = [
        Error::InvalidPubkey("bad".to_owned()),
        Error::OnCurve,
        Error::NoBump,
        Error::SeedTooLong,
        Error::ZeroAmount,
        Error::ZeroRate,
        Error::WrongDiscriminator("Pool".to_owned()),
        Error::TooShort("Pool".to_owned()),
        Error::UnknownAccount("Foo".to_owned()),
        deployed_err,
        latest_err,
        Error::ArithmeticOverflow,
        Error::InvalidBool(0xff),
        Error::InvalidAccountData("bad".to_owned()),
        Error::ClaimAlreadyFulfilled,
        Error::ClaimPoolMismatch {
            pool_id: 1,
            claim_pool_id: 2,
        },
        Error::InvalidStakeToken,
        Error::ClaimCounterExhausted,
        Error::DefaultPubkey("admin"),
        Error::PoolTypeMismatch("stake_mint"),
    ];
    for err in samples {
        assert_ne!(err.to_string(), "");
    }
    assert_eq!(IdlTarget::Deployed.to_string(), "deployed");
    assert_eq!(IdlTarget::Latest.to_string(), "latest");
}

#[test]
fn canonical_idls_and_rustdoc_target_claims_are_accurate() {
    let deployed: Value =
        serde_json::from_str(idl_json_for(IdlTarget::Deployed, IdlSurface::Admin)).unwrap();
    let latest: Value =
        serde_json::from_str(idl_json_for(IdlTarget::Latest, IdlSurface::Admin)).unwrap();

    let deployed_names: BTreeSet<&str> = deployed["instructions"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|ix| ix["name"].as_str())
        .collect();
    let latest_names: BTreeSet<&str> = latest["instructions"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|ix| ix["name"].as_str())
        .collect();
    assert_eq!(deployed_names.len(), 20);
    assert_eq!(latest_names.len(), 20);

    let deployed_only: BTreeSet<&str> = deployed_names.difference(&latest_names).copied().collect();
    let latest_only: BTreeSet<&str> = latest_names.difference(&deployed_names).copied().collect();
    let shared: BTreeSet<&str> = deployed_names
        .intersection(&latest_names)
        .copied()
        .collect();

    let rust_sources = [
        ("rust/src/lib.rs", include_str!("../src/lib.rs")),
        ("rust/src/admin.rs", include_str!("../src/admin.rs")),
    ];
    for (file, src) in rust_sources {
        let mut doc_block = String::new();
        for line in src.lines() {
            let trimmed = line.trim_start();
            if let Some(doc) = trimmed
                .strip_prefix("///")
                .or_else(|| trimmed.strip_prefix("//!"))
            {
                doc_block.push_str(doc);
                doc_block.push('\n');
            } else if trimmed.starts_with("#[") {
                // Skip outer attributes between rustdoc and fn signature.
            } else if !doc_block.is_empty() {
                let fn_name = trimmed
                    .split("fn ")
                    .nth(1)
                    .and_then(|rest| rest.split('(').next())
                    .unwrap_or("");
                let is_deployed_only = deployed_only
                    .iter()
                    .any(|n| fn_name == *n || fn_name == format!("{n}_with_config"));
                let is_latest_only = latest_only
                    .iter()
                    .any(|n| fn_name == *n || fn_name == format!("{n}_with_config"));
                let is_shared_base = shared
                    .iter()
                    .any(|n| fn_name == *n || fn_name == format!("{n}_with_config"));

                if is_deployed_only && doc_block.contains("UnsupportedInstruction") {
                    assert!(
                        !doc_block.contains("IdlTarget::Deployed"),
                        "{file}:{fn_name}: deployed-only fn claims UnsupportedInstruction on Deployed"
                    );
                }
                if is_latest_only && doc_block.contains("UnsupportedInstruction") {
                    assert!(
                        !doc_block.contains("IdlTarget::Latest"),
                        "{file}:{fn_name}: latest-only fn claims UnsupportedInstruction on Latest"
                    );
                }
                if is_shared_base
                    && !doc_block.contains("allow_public_pool_creation")
                    && !doc_block.contains("nonce != 0")
                    && !doc_block.contains("count != 0")
                {
                    assert!(
                        !doc_block.contains("UnsupportedInstruction"),
                        "{file}:{fn_name}: shared base fn claims unconditional UnsupportedInstruction"
                    );
                }
                doc_block.clear();
            }
        }
    }
}
