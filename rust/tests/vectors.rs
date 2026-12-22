//! Check the Rust client (public + admin, deployed + latest) against test/vectors.json.

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    clippy::too_many_lines,
    clippy::needless_pass_by_value,
    clippy::format_collect,
    clippy::items_after_statements
)]

use base64::Engine;
use serde_json::Value;
use synatra_client::*;

fn vectors() -> Value {
    let text = include_str!("../../test/vectors.json");
    serde_json::from_str(text).unwrap()
}

fn key(v: &Value) -> Pubkey {
    v.as_str().unwrap().parse().unwrap()
}

fn opt_key(v: &Value) -> Option<Pubkey> {
    v.as_str().map(|s| s.parse().unwrap())
}

fn data(v: &Value) -> Vec<u8> {
    base64::engine::general_purpose::STANDARD
        .decode(v.as_str().unwrap())
        .unwrap()
}

fn check_vec(ix: Instruction, want: &Value, label: &str) {
    assert_eq!(ix.program_id, program_id(), "{label} program_id");
    let keys: Vec<Value> = ix
        .accounts
        .iter()
        .map(|m| {
            serde_json::json!({
                "pubkey": m.pubkey.to_string(),
                "signer": m.is_signer,
                "writable": m.is_writable,
            })
        })
        .collect();
    assert_eq!(Value::Array(keys), want["keys"], "{label} keys");
    let hex: String = ix.data.iter().map(|b| format!("{b:02x}")).collect();
    assert_eq!(hex, want["data"].as_str().unwrap(), "{label} data");
}

#[test]
fn bundled_idls_match_repo_idls() {
    let root: Value = serde_json::from_str(include_str!("../../synatra-idl.json")).unwrap();
    assert_eq!(idl(), &root);
    assert_eq!(
        idl_for(IdlTarget::Deployed, IdlSurface::Admin),
        &serde_json::from_str::<Value>(include_str!("../../idl/deployed.json")).unwrap()
    );
    assert_eq!(
        idl_for(IdlTarget::Deployed, IdlSurface::Public),
        &serde_json::from_str::<Value>(include_str!("../../idl/deployed-public.json")).unwrap()
    );
    assert_eq!(
        idl_for(IdlTarget::Latest, IdlSurface::Admin),
        &serde_json::from_str::<Value>(include_str!("../../idl/latest.json")).unwrap()
    );
    assert_eq!(
        idl_for(IdlTarget::Latest, IdlSurface::Public),
        &serde_json::from_str::<Value>(include_str!("../../idl/latest-public.json")).unwrap()
    );
    assert_eq!(
        program_id().to_string(),
        vectors()["programId"].as_str().unwrap()
    );
}

#[test]
fn pdas() {
    let v = vectors();
    for p in v["pdas"].as_array().unwrap() {
        let seed = p["seed"].as_str().unwrap();
        let (address, bump) = find_program_address(&[seed.as_bytes()], &program_id()).unwrap();
        assert_eq!(address, key(&p["address"]), "{seed}");
        assert_eq!(u64::from(bump), p["bump"].as_u64().unwrap(), "{seed}");
    }
    let find_seed = |arr: &Value, name: &str| {
        key(&arr
            .as_array()
            .unwrap()
            .iter()
            .find(|p| p["seed"] == name)
            .unwrap()["address"])
    };
    assert_eq!(global_address(), find_seed(&v["pdas"], "global"));
    assert_eq!(pool_address(1), find_seed(&v["pdas"], "pool-1"));
    assert_eq!(pool_address(5), find_seed(&v["pdas"], "pool-5"));
    assert_eq!(claim_address(1, 42), find_seed(&v["pdas"], "claim-1-42"));
    for c in v["claimPdas"].as_array().unwrap() {
        let pool_id: u64 = c["poolId"].as_str().unwrap().parse().unwrap();
        let nonce: u64 = c["nonce"].as_str().unwrap().parse().unwrap();
        let expected = key(&c["address"]);
        assert_eq!(claim_address(pool_id, nonce), expected);
        let p_seed = format!("claim-{pool_id}-");
        let n_seed = format!("{nonce}");
        let (addr, bump) =
            find_program_address(&[p_seed.as_bytes(), n_seed.as_bytes()], &program_id()).unwrap();
        assert_eq!(addr, expected);
        assert_eq!(u64::from(bump), c["bump"].as_u64().unwrap());
    }
    assert_eq!(
        claim_address(u64::MAX, u64::MAX).to_string(),
        "8kCdZAQduwNaKTuHFku53PzPFY1WucZn4wG1oRYBM113"
    );
    for c in v["claimV2Pdas"].as_array().unwrap() {
        let pool_id: u64 = c["poolId"].as_str().unwrap().parse().unwrap();
        let signer = key(&c["signer"]);
        let claim_seed: u64 = c["claimSeed"].as_str().unwrap().parse().unwrap();
        assert_eq!(
            claim_v2_address(pool_id, &signer, claim_seed),
            key(&c["address"])
        );
    }
    assert!(key(&v["user"]).is_on_curve());
    assert!(!pool_address(0).is_on_curve());

    let devnet = key(&v["devnetProgramId"]);
    for p in v["customProgramPdas"].as_array().unwrap() {
        let seed = p["seed"].as_str().unwrap();
        let (address, bump) = find_program_address(&[seed.as_bytes()], &devnet).unwrap();
        assert_eq!(address, key(&p["address"]), "devnet:{seed}");
        assert_eq!(
            u64::from(bump),
            p["bump"].as_u64().unwrap(),
            "devnet:{seed}"
        );
    }
    assert_eq!(
        global_address_for(&devnet),
        find_seed(&v["customProgramPdas"], "global")
    );
    assert_eq!(
        pool_address_for(&devnet, 5),
        find_seed(&v["customProgramPdas"], "pool-5")
    );
    assert_eq!(
        claim_address_for(&devnet, 5, 7),
        find_seed(&v["customProgramPdas"], "claim-5-7")
    );
}

#[test]
fn atas() {
    for a in vectors()["atas"].as_array().unwrap() {
        let ata = associated_token_address(&key(&a["owner"]), &key(&a["mint"]));
        assert_eq!(ata, key(&a["address"]));
    }
}

#[test]
fn public_instructions() {
    let v = vectors();
    let user = key(&v["user"]);
    let payer = key(&v["payer"]);
    let usdc = key(&v["atas"][1]["mint"]);
    let (ysol, yusd) = (key(&v["receiptMints"][0]), key(&v["receiptMints"][1]));

    fn find<'a>(arr: &'a Value, name: &str) -> &'a Value {
        arr.as_array()
            .unwrap()
            .iter()
            .find(|i| i["name"] == name)
            .unwrap()
    }

    check_vec(
        stake_sol(&user, 0, &ysol, 1_000_000_000).unwrap(),
        find(&v["instructions"], "stake_sol"),
        "deployed:stake_sol",
    );
    check_vec(
        stake_token(&user, 1, &usdc, &yusd, 1_000_000_000).unwrap(),
        find(&v["instructions"], "stake_token"),
        "deployed:stake_token",
    );
    check_vec(
        unstake(&user, 1, &yusd, 42, 1_000_000_000).unwrap(),
        find(&v["instructions"], "unstake"),
        "deployed:unstake",
    );
    let pool = Pool::decode(&data(&v["accounts"][0]["data"])).unwrap();
    check_vec(
        stake(&pool, &user, 1_000_000_000).unwrap(),
        find(&v["instructions"], "stake_token"),
        "deployed:stake",
    );
    assert_eq!(stake_sol(&user, 0, &ysol, 0), Err(Error::ZeroAmount));

    let latest = ClientConfig::latest();
    check_vec(
        stake_sol_with_config(&user, 0, &ysol, 1_000_000_000, Some(&payer), &latest).unwrap(),
        find(&v["latestPublicInstructions"], "stake_sol"),
        "latest:stake_sol",
    );
    check_vec(
        stake_token_with_config(&user, 1, &usdc, &yusd, 1_000_000_000, None, &latest).unwrap(),
        find(&v["latestPublicInstructions"], "stake_token"),
        "latest:stake_token",
    );
    check_vec(
        unstake_with_config(&user, 1, &yusd, 42, 1_000_000_000, None, &latest).unwrap(),
        find(&v["latestPublicInstructions"], "unstake"),
        "latest:unstake",
    );
    let unstake_v2_vec = find(&v["latestPublicInstructions"], "unstake_v2");
    check_vec(
        unstake_v2_with_config(
            &user,
            1,
            &yusd,
            1_000_000_000,
            unstake_v2_vec["claimSeed"].as_str().unwrap().parse().unwrap(),
            Some(&payer),
            &latest,
        )
        .unwrap(),
        unstake_v2_vec,
        "latest:unstake_v2",
    );
    let instant_sol_vec = find(&v["latestPublicInstructions"], "instant_unstake_sol");
    check_vec(
        instant_unstake_sol_with_config(
            &user,
            0,
            &ysol,
            1_000_000_000,
            instant_sol_vec["minPayoutOut"].as_str().unwrap().parse().unwrap(),
            &latest,
        )
        .unwrap(),
        instant_sol_vec,
        "latest:instant_unstake_sol",
    );
    let instant_tok_vec = find(&v["latestPublicInstructions"], "instant_unstake_token");
    check_vec(
        instant_unstake_token_with_config(
            &user,
            1,
            &usdc,
            &yusd,
            1_000_000_000,
            instant_tok_vec["minPayoutOut"].as_str().unwrap().parse().unwrap(),
            Some(&payer),
            &latest,
        )
        .unwrap(),
        instant_tok_vec,
        "latest:instant_unstake_token",
    );
    let fsol_vec = find(&v["latestPublicInstructions"], "fulfill_sol_from_treasury");
    check_vec(
        fulfill_sol_from_treasury_with_config(
            &key(&fsol_vec["signer"]),
            0,
            &key(&fsol_vec["claimRecord"]),
            &key(&fsol_vec["claimer"]),
            &latest,
        )
        .unwrap(),
        fsol_vec,
        "latest:fulfill_sol_from_treasury",
    );
    let ftok_vec = find(&v["latestPublicInstructions"], "fulfill_token_from_treasury");
    check_vec(
        fulfill_token_from_treasury_with_config(
            &key(&ftok_vec["signer"]),
            1,
            &key(&ftok_vec["claimRecord"]),
            &key(&ftok_vec["stakeToken"]),
            &key(&ftok_vec["claimer"]),
            &latest,
        )
        .unwrap(),
        ftok_vec,
        "latest:fulfill_token_from_treasury",
    );

    let large_sol = find(&v["largeU64Instructions"], "stake_sol");
    check_vec(
        stake_sol(
            &user,
            0,
            &ysol,
            large_sol["amount"].as_str().unwrap().parse().unwrap(),
        )
        .unwrap(),
        large_sol,
        "large_u64:stake_sol",
    );
    let large_tok = find(&v["largeU64Instructions"], "stake_token");
    check_vec(
        stake_token(
            &user,
            1,
            &usdc,
            &yusd,
            large_tok["amount"].as_str().unwrap().parse().unwrap(),
        )
        .unwrap(),
        large_tok,
        "large_u64:stake_token",
    );
    let large_unstake = find(&v["largeU64Instructions"], "unstake");
    check_vec(
        unstake(
            &user,
            1,
            &yusd,
            large_unstake["nonce"].as_str().unwrap().parse().unwrap(),
            large_unstake["amount"].as_str().unwrap().parse().unwrap(),
        )
        .unwrap(),
        large_unstake,
        "large_u64:unstake",
    );
}

#[test]
fn admin_instructions() {
    let v = vectors();
    for item in v["adminInstructions"].as_array().unwrap() {
        let target_str = item["target"].as_str().unwrap();
        let cfg = match target_str {
            "deployed" => ClientConfig::deployed(),
            "latest" => ClientConfig::latest(),
            other => panic!("unexpected target {other}"),
        };
        let name = item["name"].as_str().unwrap();
        let p = &item["params"];
        let ix = match name {
            "initialize" => admin::initialize_with_config(
                &key(&p["signer"]),
                &key(&p["admin"]),
                p["count"].as_str().unwrap().parse().unwrap(),
                p["allow_public_pool_creation"].as_bool().unwrap(),
                &cfg,
            )
            .unwrap(),
            "create_pool" => admin::create_pool_with_config(
                &key(&p["signer"]),
                &admin::CreatePoolParams {
                    pool_id: p["pool_id"].as_u64().unwrap(),
                    manager: key(&p["manager"]),
                    oracle: opt_key(&p["oracle"]),
                    withdrawer: opt_key(&p["withdrawer"]),
                    stake_token: key(&p["stake_token"]),
                    receipt_token: key(&p["receipt_token"]),
                    stake_rate: p["stake_rate"].as_str().unwrap().parse().unwrap(),
                    unstake_rate: p["unstake_rate"].as_str().unwrap().parse().unwrap(),
                    receipt_max_supply: p["receipt_max_supply"].as_str().unwrap().parse().unwrap(),
                    nonce: p["nonce"].as_str().unwrap().parse().unwrap(),
                },
                &cfg,
            )
            .unwrap(),
            "set_rates" => {
                if p.get("include_global").and_then(Value::as_bool) == Some(true) {
                    admin::set_rates_as_admin_with_config(
                        &key(&p["signer"]),
                        p["pool_id"].as_u64().unwrap(),
                        p["stake_rate"].as_str().unwrap().parse().unwrap(),
                        p["unstake_rate"].as_str().unwrap().parse().unwrap(),
                        &cfg,
                    )
                    .unwrap()
                } else {
                    admin::set_rates_with_config(
                        &key(&p["signer"]),
                        p["pool_id"].as_u64().unwrap(),
                        p["stake_rate"].as_str().unwrap().parse().unwrap(),
                        p["unstake_rate"].as_str().unwrap().parse().unwrap(),
                        &cfg,
                    )
                    .unwrap()
                }
            }
            "update_limit" => {
                if p.get("include_global").and_then(Value::as_bool) == Some(true) {
                    admin::update_limit_as_admin_with_config(
                        &key(&p["manager"]),
                        p["pool_id"].as_u64().unwrap(),
                        p["new_limit"].as_str().unwrap().parse().unwrap(),
                        &cfg,
                    )
                    .unwrap()
                } else {
                    admin::update_limit_with_config(
                        &key(&p["manager"]),
                        p["pool_id"].as_u64().unwrap(),
                        p["new_limit"].as_str().unwrap().parse().unwrap(),
                        &cfg,
                    )
                    .unwrap()
                }
            }
            "fulfill_sol" => {
                if let Some(seed) = p.get("claim_seed").and_then(Value::as_str) {
                    admin::fulfill_sol_target_with_config(
                        &key(&p["signer"]),
                        p["pool_id"].as_u64().unwrap(),
                        ClaimTarget::V2Seed(seed.parse().unwrap()),
                        &key(&p["claimer"]),
                        &cfg,
                    )
                    .unwrap()
                } else {
                    admin::fulfill_sol_with_config(
                        &key(&p["signer"]),
                        p["pool_id"].as_u64().unwrap(),
                        p["nonce"].as_u64().unwrap(),
                        &key(&p["claimer"]),
                        &cfg,
                    )
                    .unwrap()
                }
            }
            "fulfill_token" => {
                if let Some(seed) = p.get("claim_seed").and_then(Value::as_str) {
                    admin::fulfill_token_target_with_config(
                        &key(&p["signer"]),
                        p["pool_id"].as_u64().unwrap(),
                        ClaimTarget::V2Seed(seed.parse().unwrap()),
                        &key(&p["stake_token"]),
                        &key(&p["claimer"]),
                        &cfg,
                    )
                    .unwrap()
                } else {
                    admin::fulfill_token_with_config(
                        &key(&p["signer"]),
                        p["pool_id"].as_u64().unwrap(),
                        p["nonce"].as_u64().unwrap(),
                        &key(&p["stake_token"]),
                        &key(&p["claimer"]),
                        &cfg,
                    )
                    .unwrap()
                }
            }
            "withdraw_sol" => {
                if p.get("include_global").and_then(Value::as_bool) == Some(true) {
                    admin::withdraw_sol_as_admin_with_config(
                        &key(&p["manager"]),
                        p["pool_id"].as_u64().unwrap(),
                        p["amount"].as_str().unwrap().parse().unwrap(),
                        &key(&p["destination"]),
                        &cfg,
                    )
                    .unwrap()
                } else {
                    admin::withdraw_sol_with_config(
                        &key(&p["manager"]),
                        p["pool_id"].as_u64().unwrap(),
                        p["amount"].as_str().unwrap().parse().unwrap(),
                        &key(&p["destination"]),
                        &cfg,
                    )
                    .unwrap()
                }
            }
            "withdraw_token" => {
                if p.get("include_global").and_then(Value::as_bool) == Some(true) {
                    admin::withdraw_token_as_admin_with_config(
                        &key(&p["manager"]),
                        p["pool_id"].as_u64().unwrap(),
                        p["amount"].as_str().unwrap().parse().unwrap(),
                        &key(&p["token_mint"]),
                        &key(&p["destination"]),
                        &cfg,
                    )
                    .unwrap()
                } else {
                    admin::withdraw_token_with_config(
                        &key(&p["manager"]),
                        p["pool_id"].as_u64().unwrap(),
                        p["amount"].as_str().unwrap().parse().unwrap(),
                        &key(&p["token_mint"]),
                        &key(&p["destination"]),
                        &cfg,
                    )
                    .unwrap()
                }
            }
            "update_admin" => {
                admin::update_admin_with_config(&key(&p["signer"]), &key(&p["new_admin"]), &cfg)
                    .unwrap()
            }
            "update_manager" => admin::update_manager_with_config(
                &key(&p["signer"]),
                p["pool_id"].as_u64().unwrap(),
                &key(&p["new_manager"]),
                &cfg,
            )
            .unwrap(),
            "update_oracle" => admin::update_oracle_with_config(
                &key(&p["signer"]),
                p["pool_id"].as_u64().unwrap(),
                opt_key(&p["new_oracle"]).as_ref(),
                &cfg,
            )
            .unwrap(),
            "update_withdrawer" => admin::update_withdrawer_with_config(
                &key(&p["signer"]),
                p["pool_id"].as_u64().unwrap(),
                opt_key(&p["new_withdrawer"]).as_ref(),
                &cfg,
            )
            .unwrap(),
            "migrate_pool" => admin::migrate_pool_with_config(
                &key(&p["signer"]),
                p["pool_id"].as_u64().unwrap(),
                &cfg,
            )
            .unwrap(),
            "pause" => admin::pause_with_config(
                &key(&p["signer"]),
                p["pool_id"].as_u64().unwrap(),
                &cfg,
            )
            .unwrap(),
            "restart" => admin::restart_with_config(
                &key(&p["signer"]),
                p["pool_id"].as_u64().unwrap(),
                &cfg,
            )
            .unwrap(),
            "trigger_unwind" => {
                if p.get("include_global").and_then(Value::as_bool) == Some(true) {
                    admin::trigger_unwind_as_admin_with_config(
                        &key(&p["signer"]),
                        p["pool_id"].as_u64().unwrap(),
                        &cfg,
                    )
                    .unwrap()
                } else {
                    admin::trigger_unwind_with_config(
                        &key(&p["signer"]),
                        p["pool_id"].as_u64().unwrap(),
                        &cfg,
                    )
                    .unwrap()
                }
            }
            "propose_admin" => admin::propose_admin_with_config(
                &key(&p["signer"]),
                &key(&p["new_admin"]),
                p["delay_secs"].as_str().unwrap().parse().unwrap(),
                &cfg,
            )
            .unwrap(),
            "accept_admin" => admin::accept_admin_with_config(&key(&p["signer"]), &cfg).unwrap(),
            "cancel_admin_proposal" => {
                admin::cancel_admin_proposal_with_config(&key(&p["signer"]), &cfg).unwrap()
            }
            other => panic!("unhandled admin vector {other}"),
        };
        check_vec(ix, item, &format!("{target_str}:{name}"));
    }

    let user = key(&v["user"]);
    assert_eq!(
        admin::update_admin_with_config(&user, &user, &ClientConfig::deployed()),
        admin::update_admin_with_config(&user, &user, &ClientConfig::latest())
    );
    assert_eq!(
        admin::update_manager_with_config(&user, 0, &user, &ClientConfig::deployed()),
        admin::update_manager_with_config(&user, 0, &user, &ClientConfig::latest())
    );
    assert_eq!(
        admin::update_oracle_with_config(&user, 0, Some(&user), &ClientConfig::deployed()),
        admin::update_oracle_with_config(&user, 0, Some(&user), &ClientConfig::latest())
    );
    assert_eq!(
        admin::update_withdrawer_with_config(&user, 0, Some(&user), &ClientConfig::deployed()),
        admin::update_withdrawer_with_config(&user, 0, Some(&user), &ClientConfig::latest())
    );
    assert_eq!(
        admin::migrate_pool_with_config(&user, 0, &ClientConfig::deployed()),
        admin::migrate_pool_with_config(&user, 0, &ClientConfig::latest())
    );

    let pool_params = admin::CreatePoolParams {
        pool_id: 0,
        manager: user,
        oracle: Some(user),
        withdrawer: None,
        stake_token: user,
        receipt_token: user,
        stake_rate: 0,
        unstake_rate: 100_000,
        receipt_max_supply: 1_000_000,
        nonce: 0,
    };
    assert_eq!(
        admin::create_pool(&user, &pool_params),
        Err(Error::ZeroRate)
    );
    assert_eq!(
        admin::create_pool(
            &user,
            &admin::CreatePoolParams {
                stake_rate: 100_000,
                unstake_rate: 0,
                ..pool_params
            }
        ),
        Err(Error::ZeroRate)
    );
    assert_eq!(admin::set_rates(&user, 0, 0, 100_000), Err(Error::ZeroRate));
    assert_eq!(admin::set_rates(&user, 0, 100_000, 0), Err(Error::ZeroRate));
}

#[test]
fn accounts_and_math() {
    let v = vectors();
    for a in v["accounts"].as_array().unwrap() {
        let name = a["name"].as_str().unwrap();
        let decoded = decode_account(name, &data(&a["data"])).unwrap();
        let fields = a["fields"].as_object().unwrap();
        assert_eq!(decoded.len(), fields.len(), "{name}");
        for (k, want) in fields {
            let got = &decoded[k];
            let expected = match want {
                Value::Bool(b) => Field::Bool(*b),
                Value::Number(n) => Field::U8(u8::try_from(n.as_u64().unwrap()).unwrap()),
                Value::String(s) if k == "lifecycle" => match s.as_str() {
                    "active" => Field::PoolLifecycle(PoolLifecycle::Active),
                    "paused" => Field::PoolLifecycle(PoolLifecycle::Paused),
                    "unwinding" => Field::PoolLifecycle(PoolLifecycle::Unwinding),
                    other => panic!("unexpected lifecycle {other}"),
                },
                Value::String(s) if k == "pending_admin_ready_at" => {
                    Field::I64(s.parse().unwrap())
                }
                Value::String(s) if s.len() < 32 => Field::U64(s.parse().unwrap()),
                Value::String(s) => Field::Pubkey(s.parse().unwrap()),
                _ => unreachable!(),
            };
            assert_eq!(got, &expected, "{name}.{k}");
        }
    }
    let full_pool_bytes = data(&v["accounts"][0]["data"]);
    let pool = Pool::decode(&full_pool_bytes).unwrap();
    assert_eq!(pool.receipt_max_supply, u64::MAX);
    assert_eq!(pool.withdrawer, key(&v["payer"]));
    let legacy_pool = Pool::decode(&full_pool_bytes[..176]).unwrap();
    assert_eq!(legacy_pool.withdrawer, system_program_id());
    let latest_pool = Pool::decode(&data(&v["latestAccounts"][0]["data"])).unwrap();
    assert_eq!(latest_pool.withdrawer, key(&v["payer"]));
    for a in v["latestAccounts"].as_array().unwrap() {
        let name = a["name"].as_str().unwrap();
        let decoded = decode_account_for(
            name,
            &data(&a["data"]),
            IdlTarget::Latest,
            IdlSurface::Admin,
        )
        .unwrap();
        let fields = a["fields"].as_object().unwrap();
        assert_eq!(decoded.len(), fields.len(), "latest:{name}");
        for (k, want) in fields {
            let got = &decoded[k];
            let expected = match want {
                Value::Bool(b) => Field::Bool(*b),
                Value::Number(n) => Field::U8(u8::try_from(n.as_u64().unwrap()).unwrap()),
                Value::String(s) if k == "lifecycle" => match s.as_str() {
                    "active" => Field::PoolLifecycle(PoolLifecycle::Active),
                    "paused" => Field::PoolLifecycle(PoolLifecycle::Paused),
                    "unwinding" => Field::PoolLifecycle(PoolLifecycle::Unwinding),
                    other => panic!("unexpected lifecycle {other}"),
                },
                Value::String(s) if k == "pending_admin_ready_at" => {
                    Field::I64(s.parse().unwrap())
                }
                Value::String(s) if s.len() < 32 => Field::U64(s.parse().unwrap()),
                Value::String(s) => Field::Pubkey(s.parse().unwrap()),
                _ => unreachable!(),
            };
            assert_eq!(got, &expected, "latest:{name}.{k}");
        }
    }
    let claim = ClaimRecord::decode(&data(&v["accounts"][1]["data"])).unwrap();
    assert!(claim.fulfilled);
    assert_eq!(claim.receipt_amount, 2_500_000);
    let global = Global::decode(&data(&v["accounts"][2]["data"])).unwrap();
    assert_eq!(global.count, 6);
    assert!(!global.allow_public_pool_creation);
    assert_eq!(global.pending_admin, system_program_id());
    assert_eq!(global.pending_admin_ready_at, 0);

    let latest_global = Global::decode_for(
        &data(&v["latestAccounts"][2]["data"]),
        IdlTarget::Latest,
    )
    .unwrap();
    assert_eq!(latest_global.admin, key(&v["manager"]));
    assert_eq!(latest_global.count, 6);
    assert!(!latest_global.allow_public_pool_creation);
    assert_eq!(latest_global.pending_admin, key(&v["oracle"]));
    assert_eq!(latest_global.pending_admin_ready_at, 1_760_000_000);

    for m in v["rateMath"].as_array().unwrap() {
        let amount: u64 = m["amount"].as_str().unwrap().parse().unwrap();
        let rate: u64 = m["rate"].as_str().unwrap().parse().unwrap();
        let expected: u64 = m["expected"].as_str().unwrap().parse().unwrap();
        let got = match m["kind"].as_str().unwrap() {
            "stake" => preview_stake(amount, rate).unwrap(),
            "unstake" => preview_unstake(amount, rate).unwrap(),
            other => panic!("unexpected math kind {other}"),
        };
        assert_eq!(got, expected);
    }
}

#[test]
fn rejects_bad_account_data() {
    let v = vectors();
    let pool = data(&v["accounts"][0]["data"]);
    let claim = data(&v["accounts"][1]["data"]);
    assert!(matches!(
        Pool::decode(&claim),
        Err(Error::WrongDiscriminator(_))
    ));
    for cut in [4, 12, 40, 175, 177, 208, 324] {
        assert!(Pool::decode(&pool[..cut]).is_err(), "cut at {cut}");
    }
}

#[test]
fn shared_negative_validation_matrix_and_u64_max_create_pool() {
    let matrix: Value =
        serde_json::from_str(include_str!("../../test/negative_vectors.json")).unwrap();
    let signer = key(&matrix["actors"]["signer"]);
    let u64_arg = |v: &Value| -> u64 {
        v.as_str()
            .map_or_else(|| v.as_u64().unwrap(), |s| s.parse().unwrap())
    };

    for cfg in [ClientConfig::deployed(), ClientConfig::latest()] {
        for item in matrix["rejects"].as_array().unwrap() {
            let id = item["id"].as_str().unwrap();
            let name = item["instruction"].as_str().unwrap();
            let p = &item["params"];
            let res = match name {
                "stake_sol" => stake_sol_with_config(
                    &signer,
                    u64_arg(&p["pool_id"]),
                    &key(&p["receipt_mint"]),
                    u64_arg(&p["amount"]),
                    None,
                    &cfg,
                ),
                "stake_token" => stake_token_with_config(
                    &signer,
                    u64_arg(&p["pool_id"]),
                    &key(&p["stake_mint"]),
                    &key(&p["receipt_mint"]),
                    u64_arg(&p["amount"]),
                    None,
                    &cfg,
                ),
                "unstake" => unstake_with_config(
                    &signer,
                    u64_arg(&p["pool_id"]),
                    &key(&p["receipt_mint"]),
                    u64_arg(&p["nonce"]),
                    u64_arg(&p["receipt_amount"]),
                    None,
                    &cfg,
                ),
                "initialize" => admin::initialize_with_config(
                    &signer,
                    &key(&p["admin"]),
                    u64_arg(&p["count"]),
                    p["allow_public_pool_creation"].as_bool().unwrap(),
                    &cfg,
                ),
                "create_pool" => admin::create_pool_with_config(
                    &signer,
                    &admin::CreatePoolParams {
                        pool_id: u64_arg(&p["pool_id"]),
                        manager: key(&p["manager"]),
                        oracle: opt_key(&p["oracle"]),
                        withdrawer: opt_key(&p["withdrawer"]),
                        stake_token: key(&p["stake_token"]),
                        receipt_token: key(&p["receipt_token"]),
                        stake_rate: u64_arg(&p["stake_rate"]),
                        unstake_rate: u64_arg(&p["unstake_rate"]),
                        receipt_max_supply: u64_arg(&p["receipt_max_supply"]),
                        nonce: u64_arg(&p["nonce"]),
                    },
                    &cfg,
                ),
                "set_rates" => admin::set_rates_with_config(
                    &signer,
                    u64_arg(&p["pool_id"]),
                    u64_arg(&p["stake_rate"]),
                    u64_arg(&p["unstake_rate"]),
                    &cfg,
                ),
                "fulfill_sol" => admin::fulfill_sol_with_config(
                    &signer,
                    u64_arg(&p["pool_id"]),
                    u64_arg(&p["nonce"]),
                    &key(&p["claimer"]),
                    &cfg,
                ),
                "fulfill_token" => admin::fulfill_token_with_config(
                    &signer,
                    u64_arg(&p["pool_id"]),
                    u64_arg(&p["nonce"]),
                    &key(&p["stake_token"]),
                    &key(&p["claimer"]),
                    &cfg,
                ),
                "withdraw_sol" => admin::withdraw_sol_with_config(
                    &signer,
                    u64_arg(&p["pool_id"]),
                    u64_arg(&p["amount"]),
                    &key(&p["destination"]),
                    &cfg,
                ),
                "withdraw_token" => admin::withdraw_token_with_config(
                    &signer,
                    u64_arg(&p["pool_id"]),
                    u64_arg(&p["amount"]),
                    &key(&p["token_mint"]),
                    &key(&p["destination"]),
                    &cfg,
                ),
                "update_admin" => {
                    admin::update_admin_with_config(&signer, &key(&p["new_admin"]), &cfg)
                }
                "update_manager" => admin::update_manager_with_config(
                    &signer,
                    u64_arg(&p["pool_id"]),
                    &key(&p["new_manager"]),
                    &cfg,
                ),
                other => panic!("unhandled negative matrix instruction {other}"),
            };
            assert!(
                res.is_err(),
                "{}: expected Err for {id}, got Ok",
                cfg.idl_target
            );
        }

        for item in matrix["accepts"].as_array().unwrap() {
            assert_eq!(item["instruction"].as_str().unwrap(), "create_pool");
            let p = &item["params"];
            let ix = admin::create_pool_with_config(
                &signer,
                &admin::CreatePoolParams {
                    pool_id: u64_arg(&p["pool_id"]),
                    manager: key(&p["manager"]),
                    oracle: opt_key(&p["oracle"]),
                    withdrawer: opt_key(&p["withdrawer"]),
                    stake_token: key(&p["stake_token"]),
                    receipt_token: key(&p["receipt_token"]),
                    stake_rate: u64_arg(&p["stake_rate"]),
                    unstake_rate: u64_arg(&p["unstake_rate"]),
                    receipt_max_supply: u64_arg(&p["receipt_max_supply"]),
                    nonce: u64_arg(&p["nonce"]),
                },
                &cfg,
            )
            .unwrap();
            assert_eq!(
                ix.accounts[2].pubkey.to_string(),
                item["expectedPoolPda"].as_str().unwrap()
            );
        }
    }
}
