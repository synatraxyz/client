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
    fulfill_sol_from_treasury_with_config, fulfill_token_from_treasury_with_config,
    global_address, global_address_for, idl_for, instant_unstake_sol_with_config,
    instant_unstake_token_with_config, instant_unstake_with_config, pool_address,
    pool_address_for, preview_stake, preview_unstake, program_id, stake, stake_sol,
    stake_sol_with_config, stake_token, stake_token_with_config, stake_with_config,
    system_program_id, token_program_id, unstake, unstake_v2_with_config, unstake_with_config,
    AccountMeta, ClaimRecord, ClaimTarget, ClientConfig, Error, Field, Global, IdlSurface,
    IdlTarget, Instruction, Pool, PoolLifecycle, Pubkey, DEFAULT_PROGRAM_ID, GLOBAL_ACCOUNT_SIZE,
    IDL_DEPLOYED_JSON, IDL_LATEST_JSON, LEGACY_GLOBAL_ACCOUNT_SIZE, NATIVE_SOL_MINT,
    POOL_LIFECYCLE_OFFSET, RATE_SCALE,
};

// Compile-time layout and Copy trait guards.
const _: () = {
    assert!(size_of::<Pubkey>() == 32);
    assert!(align_of::<Pubkey>() == 1);
    assert!(size_of::<ClientConfig>() == 33);
    assert!(size_of::<AccountMeta>() == 34);
    assert!(size_of::<Field>() == 40);
    assert!(size_of::<Global>() == 88);
    assert!(size_of::<ClaimRecord>() == 72);
    assert!(size_of::<Pool>() == 208);
    assert!(size_of::<PoolLifecycle>() == 1);
};

#[allow(dead_code)]
const fn assert_copy<T: Copy>() {}
const _: () = {
    assert_copy::<Pubkey>();
    assert_copy::<ClientConfig>();
    assert_copy::<AccountMeta>();
    assert_copy::<Field>();
    assert_copy::<Global>();
    assert_copy::<Pool>();
    assert_copy::<PoolLifecycle>();
    assert_copy::<ClaimRecord>();
    assert_copy::<ClaimTarget>();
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
        lifecycle: PoolLifecycle::Active,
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
        assert_eq!(
            actual.is_signer,
            want["signer"].as_bool().unwrap_or(false),
            "{}.{}",
            spec["name"],
            want["name"]
        );
        assert_eq!(
            actual.is_writable,
            want["writable"].as_bool().unwrap_or(false),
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
    let sol_mint: Pubkey = NATIVE_SOL_MINT.parse().unwrap();

    for (target, surface) in [
        (IdlTarget::Deployed, IdlSurface::Admin),
        (IdlTarget::Deployed, IdlSurface::Public),
        (IdlTarget::Latest, IdlSurface::Admin),
        (IdlTarget::Latest, IdlSurface::Public),
    ] {
        let cfg = ClientConfig::new(custom_program, target);
        let idl = idl_for(target, surface);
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
                        stake_token: sol_mint,
                        receipt_token: receipt_mint,
                        stake_rate: RATE_SCALE,
                        unstake_rate: 99_999,
                        receipt_max_supply: 1_000_000,
                        nonce: 0,
                    },
                    &cfg,
                )
                .unwrap(),
                "set_rates" => {
                    admin::set_rates_with_config(&signer, 0, 105_000, 104_500, &cfg).unwrap()
                }
                "update_limit" => {
                    admin::update_limit_with_config(&manager, 1, 5_000, &cfg).unwrap()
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
                "update_admin" => admin::update_admin_with_config(&signer, &admin, &cfg).unwrap(),
                "update_manager" => {
                    admin::update_manager_with_config(&signer, 0, &manager, &cfg).unwrap()
                }
                "update_oracle" => {
                    admin::update_oracle_with_config(&signer, 0, Some(&oracle), &cfg).unwrap()
                }
                "update_withdrawer" => {
                    admin::update_withdrawer_with_config(&signer, 0, Some(&destination), &cfg)
                        .unwrap()
                }
                "migrate_pool" => admin::migrate_pool_with_config(&signer, 0, &cfg).unwrap(),
                "unstake_v2" => unstake_v2_with_config(
                    &signer,
                    1,
                    &receipt_mint,
                    1_000,
                    42,
                    Some(&payer),
                    &cfg,
                )
                .unwrap(),
                "instant_unstake_sol" => {
                    instant_unstake_sol_with_config(&signer, 0, &receipt_mint, 1_000, 900, &cfg)
                        .unwrap()
                }
                "instant_unstake_token" => instant_unstake_token_with_config(
                    &signer,
                    1,
                    &stake_mint,
                    &receipt_mint,
                    1_000,
                    900,
                    Some(&payer),
                    &cfg,
                )
                .unwrap(),
                "fulfill_sol_from_treasury" => {
                    fulfill_sol_from_treasury_with_config(&signer, 0, &destination, &claimer, &cfg)
                        .unwrap()
                }
                "fulfill_token_from_treasury" => fulfill_token_from_treasury_with_config(
                    &signer,
                    1,
                    &destination,
                    &stake_mint,
                    &claimer,
                    &cfg,
                )
                .unwrap(),
                "pause" => admin::pause_with_config(&signer, 0, &cfg).unwrap(),
                "restart" => admin::restart_with_config(&signer, 0, &cfg).unwrap(),
                "trigger_unwind" => admin::trigger_unwind_with_config(&signer, 0, &cfg).unwrap(),
                "propose_admin" => {
                    admin::propose_admin_with_config(&signer, &admin, 86_400, &cfg).unwrap()
                }
                "accept_admin" => admin::accept_admin_with_config(&signer, &cfg).unwrap(),
                "cancel_admin_proposal" => {
                    admin::cancel_admin_proposal_with_config(&signer, &cfg).unwrap()
                }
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
                        assert_eq!(Field::PoolLifecycle(got.lifecycle), map["lifecycle"]);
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
                        if target == IdlTarget::Deployed && payload.len() != LEGACY_GLOBAL_ACCOUNT_SIZE {
                            assert!(matches!(
                                Global::decode_for(payload, target),
                                Err(Error::TooShort(_))
                            ));
                            continue;
                        }
                        let got = Global::decode_for(payload, target).unwrap();
                        let map = decode_account_for("Global", payload, target, IdlSurface::Admin)
                            .unwrap();
                        assert_eq!(Field::Pubkey(got.admin), map["admin"]);
                        assert_eq!(Field::U64(got.count), map["count"]);
                        assert!(!got.allow_public_pool_creation);
                        match target {
                            IdlTarget::Deployed => {
                                assert_eq!(got.pending_admin, system_program_id());
                                assert_eq!(got.pending_admin_ready_at, 0);
                            }
                            IdlTarget::Latest => {
                                assert_eq!(Field::Pubkey(got.pending_admin), map["pending_admin"]);
                                assert_eq!(
                                    Field::I64(got.pending_admin_ready_at),
                                    map["pending_admin_ready_at"]
                                );
                            }
                        }
                    }
                    other => panic!("unexpected account {other}"),
                }
            }
        }
    }

    // Legacy 176-byte Pool decodes on both Deployed and Latest with withdrawer = system_program_id()
    // and lifecycle = Active, while partial-extension lengths 177..=324 fail closed with Error::TooShort
    // and unknown lifecycle bytes >= 3 fail closed with Error::InvalidPoolLifecycle.
    let full_pool = b64(&v["accounts"][0]["data"]);
    assert_eq!(full_pool.len(), 336);
    let legacy_pool = &full_pool[..176];
    let legacy_decoded = Pool::decode(legacy_pool).unwrap();
    assert_eq!(legacy_decoded.withdrawer, system_program_id());
    assert_eq!(legacy_decoded.lifecycle, PoolLifecycle::Active);
    for target in [IdlTarget::Deployed, IdlTarget::Latest] {
        let legacy_map =
            decode_account_for("Pool", legacy_pool, target, IdlSurface::Public).unwrap();
        assert_eq!(legacy_map["withdrawer"], Field::Pubkey(system_program_id()));
        assert_eq!(
            legacy_map["lifecycle"],
            Field::PoolLifecycle(PoolLifecycle::Active)
        );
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
        for (byte, expected) in [
            (0u8, PoolLifecycle::Active),
            (1u8, PoolLifecycle::Paused),
            (2u8, PoolLifecycle::Unwinding),
        ] {
            let mut mutated = full_pool.clone();
            mutated[POOL_LIFECYCLE_OFFSET] = byte;
            assert_eq!(Pool::decode_for(&mutated, target).unwrap().lifecycle, expected);
            assert_eq!(
                decode_account_for("Pool", &mutated, target, IdlSurface::Public).unwrap()["lifecycle"],
                Field::PoolLifecycle(expected)
            );
        }
        for bad_byte in [3u8, 42, 255] {
            let mut mutated = full_pool.clone();
            mutated[POOL_LIFECYCLE_OFFSET] = bad_byte;
            assert_eq!(
                Pool::decode_for(&mutated, target),
                Err(Error::InvalidPoolLifecycle(bad_byte))
            );
            assert_eq!(
                decode_account_for("Pool", &mutated, target, IdlSurface::Public),
                Err(Error::InvalidPoolLifecycle(bad_byte))
            );
        }
    }

    // Global layout checks: 48-byte legacy defaults to (SYSTEM_PROGRAM_ID, 0), >= 89-byte decodes
    // pending_admin (49..81) and pending_admin_ready_at (81..89), and partial 49..=88 fail closed.
    let legacy_global = b64(&v["accounts"][2]["data"]);
    let latest_global = b64(&v["latestAccounts"][2]["data"]);
    assert_eq!(legacy_global.len(), LEGACY_GLOBAL_ACCOUNT_SIZE);
    assert_eq!(latest_global.len(), GLOBAL_ACCOUNT_SIZE);

    for target in [IdlTarget::Deployed, IdlTarget::Latest] {
        let dec_legacy = Global::decode_for(&legacy_global, target).unwrap();
        assert_eq!(dec_legacy.pending_admin, system_program_id());
        assert_eq!(dec_legacy.pending_admin_ready_at, 0);

        let dec_latest = Global::decode_for(&latest_global, target).unwrap();
        assert_eq!(dec_latest.pending_admin, v["oracle"].as_str().unwrap().parse().unwrap());
        assert_eq!(dec_latest.pending_admin_ready_at, 1_760_000_000);

        let mut padded_latest = latest_global.clone();
        padded_latest.extend_from_slice(&[0xAA, 0xBB, 0xCC, 0xDD]);
        assert_eq!(Global::decode_for(&padded_latest, target).unwrap(), dec_latest);

        for bad_len in [47usize, 49, 50, 80, 81, 88] {
            assert!(
                matches!(
                    Global::decode_for(&latest_global[..bad_len], target),
                    Err(Error::TooShort(_))
                ),
                "expected TooShort for Global len {bad_len} on {target}"
            );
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
        lifecycle: PoolLifecycle::Active,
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
        admin::initialize(&signer, &admin_pk, 1, false).unwrap(),
        admin::initialize_with_config(&signer, &admin_pk, 1, false, &ClientConfig::deployed())
            .unwrap()
    );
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
        admin::update_limit(&manager, 0, 999).unwrap(),
        admin::update_limit_with_config(&manager, 0, 999, &ClientConfig::deployed()).unwrap()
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
        admin::update_admin(&signer, &admin_pk).unwrap(),
        admin::update_admin_with_config(&signer, &admin_pk, &ClientConfig::latest()).unwrap()
    );
    assert_eq!(
        admin::update_manager(&signer, 0, &manager).unwrap(),
        admin::update_manager_with_config(&signer, 0, &manager, &ClientConfig::latest()).unwrap()
    );
    assert_eq!(
        admin::update_oracle(&signer, 0, Some(&oracle)).unwrap(),
        admin::update_oracle_with_config(&signer, 0, Some(&oracle), &ClientConfig::latest())
            .unwrap()
    );
    assert_eq!(
        admin::update_withdrawer(&signer, 0, Some(&destination)).unwrap(),
        admin::update_withdrawer_with_config(
            &signer,
            0,
            Some(&destination),
            &ClientConfig::latest()
        )
        .unwrap()
    );
    assert_eq!(
        admin::migrate_pool(&signer, 0).unwrap(),
        admin::migrate_pool_with_config(&signer, 0, &ClientConfig::latest()).unwrap()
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

    // update_admin / update_manager / update_oracle / update_withdrawer / migrate_pool guards
    assert_eq!(
        admin::update_admin(&signer, &default),
        Err(Error::DefaultPubkey("new_admin"))
    );
    assert_eq!(
        admin::update_manager(&signer, 0, &default),
        Err(Error::DefaultPubkey("new_manager"))
    );
    assert!(admin::update_oracle(&signer, 0, None).is_ok());
    assert!(admin::update_withdrawer(&signer, 0, None).is_ok());
    assert!(admin::migrate_pool(&signer, 0).is_ok());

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
        Error::InvalidPoolLifecycle(3),
        Error::InvalidAccountData("bad".to_owned()),
        Error::ClaimAlreadyFulfilled,
        Error::ClaimPoolMismatch {
            pool_id: 1,
            claim_pool_id: 2,
        },
        Error::ClaimNonceMismatch {
            expected: 1,
            claim_nonce: 2,
        },
        Error::InvalidStakeToken,
        Error::ClaimCounterExhausted,
        Error::DefaultPubkey("admin"),
        Error::PoolTypeMismatch("stake_mint"),
        Error::SeparatePayerUnsupported("instant_unstake_sol"),
    ];
    for err in samples {
        assert_ne!(err.to_string(), "");
    }
    assert_eq!(IdlTarget::Deployed.to_string(), "deployed");
    assert_eq!(IdlTarget::Latest.to_string(), "latest");
}

#[test]
fn latest_idl_is_superset_of_deployed_and_new_builders_reject_deployed() {
    let deployed = idl_for(IdlTarget::Deployed, IdlSurface::Admin);
    let latest = idl_for(IdlTarget::Latest, IdlSurface::Admin);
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
    assert_eq!(deployed_names.len(), 16);
    assert_eq!(latest_names.len(), 27);
    assert!(deployed_names.is_subset(&latest_names));

    let signer = non_default_key(1);
    let mint = non_default_key(2);
    let receipt = non_default_key(3);
    let claim = non_default_key(4);
    let claimer = non_default_key(5);
    let dep = ClientConfig::deployed();
    let latest_only_results = [
        unstake_v2_with_config(&signer, 0, &receipt, 100, 1, None, &dep),
        instant_unstake_sol_with_config(&signer, 0, &receipt, 100, 90, &dep),
        instant_unstake_token_with_config(&signer, 1, &mint, &receipt, 100, 90, None, &dep),
        fulfill_sol_from_treasury_with_config(&signer, 0, &claim, &claimer, &dep),
        fulfill_token_from_treasury_with_config(&signer, 1, &claim, &mint, &claimer, &dep),
        admin::pause_with_config(&signer, 0, &dep),
        admin::restart_with_config(&signer, 0, &dep),
        admin::trigger_unwind_with_config(&signer, 0, &dep),
        admin::propose_admin_with_config(&signer, &claimer, 60, &dep),
        admin::accept_admin_with_config(&signer, &dep),
        admin::cancel_admin_proposal_with_config(&signer, &dep),
    ];
    for res in latest_only_results {
        assert!(matches!(
            res,
            Err(Error::UnsupportedInstruction {
                target: IdlTarget::Deployed,
                ..
            })
        ));
    }

    let sol_pool = sample_pool(NATIVE_SOL_MINT.parse().unwrap());
    assert_eq!(
        instant_unstake_with_config(
            &sol_pool,
            &signer,
            100,
            90,
            Some(&claimer),
            &ClientConfig::latest()
        ),
        Err(Error::SeparatePayerUnsupported("instant_unstake_sol"))
    );
    assert_eq!(
        PoolLifecycle::Active.to_string(),
        "active"
    );
    assert_eq!(
        PoolLifecycle::Paused.to_string(),
        "paused"
    );
    assert_eq!(
        PoolLifecycle::Unwinding.to_string(),
        "unwinding"
    );
}

#[test]
fn create_pool_remaining_stake_mint_and_claim_target_fulfill() {
    let signer = non_default_key(1);
    let manager = non_default_key(2);
    let stake_mint = non_default_key(3);
    let receipt_mint = non_default_key(4);
    let claimer = non_default_key(5);
    let explicit_claim = non_default_key(6);
    let sol_mint: Pubkey = NATIVE_SOL_MINT.parse().unwrap();

    // ADR-010 M2/L3: 6 accounts for SOL/deployed, SPL/deployed, SOL/latest; 7 accounts for SPL/latest
    let sol_params = CreatePoolParams {
        pool_id: 0,
        manager,
        oracle: None,
        withdrawer: None,
        stake_token: sol_mint,
        receipt_token: receipt_mint,
        stake_rate: RATE_SCALE,
        unstake_rate: 99_999,
        receipt_max_supply: 1_000_000,
        nonce: 0,
    };
    let spl_params = CreatePoolParams {
        pool_id: 1,
        stake_token: stake_mint,
        ..sol_params
    };

    assert_eq!(
        admin::create_pool_with_config(&signer, &sol_params, &ClientConfig::deployed())
            .unwrap()
            .accounts
            .len(),
        6
    );
    assert_eq!(
        admin::create_pool_with_config(&signer, &spl_params, &ClientConfig::deployed())
            .unwrap()
            .accounts
            .len(),
        6
    );
    assert_eq!(
        admin::create_pool_with_config(&signer, &sol_params, &ClientConfig::latest())
            .unwrap()
            .accounts
            .len(),
        6
    );
    let latest_spl =
        admin::create_pool_with_config(&signer, &spl_params, &ClientConfig::latest()).unwrap();
    assert_eq!(latest_spl.accounts.len(), 7);
    assert_eq!(
        latest_spl.accounts[6],
        AccountMeta {
            pubkey: stake_mint,
            is_signer: false,
            is_writable: false,
        }
    );

    // ADR-010 M1: ClaimTarget (LegacyNonce, V2Seed, Address) for fulfill_sol / fulfill_token / fulfill
    let latest_cfg = ClientConfig::latest();
    let v2_sol_pda = synatra_client::claim_v2_address(0, &claimer, 99);
    let v2_spl_pda = synatra_client::claim_v2_address(1, &claimer, 77);

    let sol_v2 = admin::fulfill_sol_target_with_config(
        &signer,
        0,
        ClaimTarget::V2Seed(99),
        &claimer,
        &latest_cfg,
    )
    .unwrap();
    assert_eq!(sol_v2.accounts[2].pubkey, v2_sol_pda);
    assert_eq!(
        admin::fulfill_sol_target(&signer, 0, ClaimTarget::V2Seed(99), &claimer).unwrap(),
        sol_v2
    );

    let spl_v2 = admin::fulfill_token_target_with_config(
        &signer,
        1,
        ClaimTarget::V2Seed(77),
        &stake_mint,
        &claimer,
        &latest_cfg,
    )
    .unwrap();
    assert_eq!(spl_v2.accounts[2].pubkey, v2_spl_pda);
    assert_eq!(
        admin::fulfill_token_target(&signer, 1, ClaimTarget::V2Seed(77), &stake_mint, &claimer)
            .unwrap(),
        spl_v2
    );

    let sol_explicit = admin::fulfill_sol_target_with_config(
        &signer,
        0,
        ClaimTarget::Address(explicit_claim),
        &claimer,
        &latest_cfg,
    )
    .unwrap();
    assert_eq!(sol_explicit.accounts[2].pubkey, explicit_claim);

    let sol_pool = Pool {
        id: 0,
        ..sample_pool(sol_mint)
    };
    let spl_pool = Pool {
        id: 1,
        ..sample_pool(stake_mint)
    };
    let sol_claim = ClaimRecord {
        pool_id: 0,
        claimer,
        nonce: 99,
        receipt_amount: 100,
        unstake_rate: 99_999,
        fulfilled: false,
    };
    let spl_claim = ClaimRecord {
        pool_id: 1,
        claimer,
        nonce: 77,
        receipt_amount: 100,
        unstake_rate: 99_999,
        fulfilled: false,
    };

    assert_eq!(
        admin::fulfill_target_with_config(
            &signer,
            &sol_pool,
            &sol_claim,
            ClaimTarget::V2Seed(99),
            &latest_cfg
        )
        .unwrap(),
        sol_v2
    );
    assert_eq!(
        admin::fulfill_target(&signer, &spl_pool, &spl_claim, ClaimTarget::V2Seed(77)).unwrap(),
        spl_v2
    );
    assert_eq!(
        admin::fulfill_target_with_config(
            &signer,
            &sol_pool,
            &sol_claim,
            ClaimTarget::Address(explicit_claim),
            &latest_cfg
        )
        .unwrap(),
        sol_explicit
    );

    // Fail-closed guards: default claim_record address & mismatched seed/nonce
    assert_eq!(
        admin::fulfill_sol_target_with_config(
            &signer,
            0,
            ClaimTarget::Address(system_program_id()),
            &claimer,
            &latest_cfg
        ),
        Err(Error::DefaultPubkey("claim_record"))
    );
    assert_eq!(
        admin::fulfill_target_with_config(
            &signer,
            &sol_pool,
            &sol_claim,
            ClaimTarget::V2Seed(100),
            &latest_cfg
        ),
        Err(Error::ClaimNonceMismatch {
            expected: 100,
            claim_nonce: 99,
        })
    );
}
