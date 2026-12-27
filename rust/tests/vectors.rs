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
    assert_eq!(IDL_JSON, include_str!("../../synatra-idl.json"));
    assert_eq!(
        idl_json_for(IdlTarget::Deployed, IdlSurface::Admin),
        include_str!("../../idl/deployed.json")
    );
    assert_eq!(
        idl_json_for(IdlTarget::Deployed, IdlSurface::Public),
        include_str!("../../idl/deployed-public.json")
    );
    assert_eq!(
        idl_json_for(IdlTarget::Latest, IdlSurface::Admin),
        include_str!("../../idl/latest.json")
    );
    assert_eq!(
        idl_json_for(IdlTarget::Latest, IdlSurface::Public),
        include_str!("../../idl/latest-public.json")
    );
    #[cfg(feature = "idl-json")]
    {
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
    }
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
    for item in v["latestPublicInstructions"].as_array().unwrap() {
        let name = item["name"].as_str().unwrap();
        let variant = item["variant"].as_str().unwrap_or("default");
        let ix = match name {
            "stake_sol" => {
                stake_sol_with_config(&user, 0, &ysol, 1_000_000_000, Some(&payer), &latest)
                    .unwrap()
            }
            "stake_token" => {
                stake_token_with_config(&user, 1, &usdc, &yusd, 1_000_000_000, None, &latest)
                    .unwrap()
            }
            "unstake" => {
                let is_sol = item["isSol"].as_bool().unwrap_or(false);
                let from_treasury = item["fromTreasury"].as_bool().unwrap_or(false);
                let sol_mint: Pubkey = NATIVE_SOL_MINT.parse().unwrap();
                unstake_with_params(
                    &user,
                    &UnstakeParams {
                        pool_id: item["poolId"].as_u64().unwrap(),
                        stake_mint: if from_treasury {
                            Some(if is_sol { sol_mint } else { usdc })
                        } else {
                            None
                        },
                        receipt_mint: if is_sol { ysol } else { yusd },
                        nonce: item["nonce"].as_u64().unwrap(),
                        receipt_amount: 1_000_000_000,
                    },
                    None,
                    &latest,
                )
                .unwrap()
            }
            other => panic!("unexpected latest public instruction {other}"),
        };
        check_vec(ix, item, &format!("latest:{name}:{variant}"));
    }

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
            "set_rates" => admin::set_rates_with_config(
                &key(&p["signer"]),
                p["pool_id"].as_u64().unwrap(),
                p["stake_rate"].as_str().unwrap().parse().unwrap(),
                p["unstake_rate"].as_str().unwrap().parse().unwrap(),
                &cfg,
            )
            .unwrap(),
            "set_max_supply" => admin::set_max_supply_with_config(
                &key(&p["signer"]),
                p["pool_id"].as_u64().unwrap(),
                p["new_max_supply"].as_str().unwrap().parse().unwrap(),
                &cfg,
            )
            .unwrap(),
            "fulfill_sol" => admin::fulfill_sol_from_treasury_with_config(
                &key(&p["signer"]),
                p["pool_id"].as_u64().unwrap(),
                p["nonce"].as_u64().unwrap(),
                &key(&p["claimer"]),
                p["from_treasury"].as_bool().unwrap_or(false),
                &cfg,
            )
            .unwrap(),
            "fulfill_token" => admin::fulfill_token_from_treasury_with_config(
                &key(&p["signer"]),
                p["pool_id"].as_u64().unwrap(),
                p["nonce"].as_u64().unwrap(),
                &key(&p["stake_token"]),
                &key(&p["claimer"]),
                p["from_treasury"].as_bool().unwrap_or(false),
                &cfg,
            )
            .unwrap(),
            "withdraw_sol" => admin::withdraw_sol_with_config(
                &key(&p["manager"]),
                p["pool_id"].as_u64().unwrap(),
                p["amount"].as_str().unwrap().parse().unwrap(),
                &key(&p["destination"]),
                &cfg,
            )
            .unwrap(),
            "withdraw_token" => admin::withdraw_token_with_config(
                &key(&p["manager"]),
                p["pool_id"].as_u64().unwrap(),
                p["amount"].as_str().unwrap().parse().unwrap(),
                &key(&p["token_mint"]),
                &key(&p["destination"]),
                &cfg,
            )
            .unwrap(),
            "set_unwind_authority" => admin::set_unwind_authority_with_config(
                &key(&p["signer"]),
                &key(&p["unwind_authority"]),
                &cfg,
            )
            .unwrap(),
            "propose_admin" => admin::propose_admin_with_config(
                &key(&p["signer"]),
                opt_key(&p["new_admin"]).as_ref(),
                &cfg,
            )
            .unwrap(),
            "accept_admin" => {
                admin::accept_admin_with_config(&key(&p["signer"]), &cfg).unwrap()
            }
            "set_manager" => admin::set_manager_with_config(
                &key(&p["signer"]),
                p["pool_id"].as_u64().unwrap(),
                &key(&p["new_manager"]),
                &cfg,
            )
            .unwrap(),
            "set_oracle" => admin::set_oracle_with_config(
                &key(&p["signer"]),
                p["pool_id"].as_u64().unwrap(),
                opt_key(&p["new_oracle"]).as_ref(),
                &cfg,
            )
            .unwrap(),
            "set_withdrawer" => admin::set_withdrawer_with_config(
                &key(&p["signer"]),
                p["pool_id"].as_u64().unwrap(),
                opt_key(&p["new_withdrawer"]).as_ref(),
                &cfg,
            )
            .unwrap(),
            "freeze" => admin::freeze_with_config(
                &key(&p["signer"]),
                p["pool_id"].as_u64(),
                &cfg,
            )
            .unwrap(),
            "unfreeze" => admin::unfreeze_with_config(
                &key(&p["signer"]),
                p["pool_id"].as_u64(),
                &cfg,
            )
            .unwrap(),
            "unwind" => admin::unwind_with_config(&key(&p["signer"]), &cfg).unwrap(),
            other => panic!("unhandled admin vector {other}"),
        };
        check_vec(ix, item, &format!("{target_str}:{name}"));
    }

    let user = key(&v["user"]);
    assert_eq!(
        admin::set_unwind_authority_with_config(&user, &user, &ClientConfig::deployed()).unwrap(),
        admin::set_unwind_authority_with_config(&user, &user, &ClientConfig::latest()).unwrap()
    );
    assert_eq!(
        admin::unwind_with_config(&user, &ClientConfig::deployed()).unwrap(),
        admin::unwind_with_config(&user, &ClientConfig::latest()).unwrap()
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
    for (target, vec_key) in [
        (IdlTarget::Deployed, "accounts"),
        (IdlTarget::Latest, "latestAccounts"),
    ] {
        for a in v[vec_key].as_array().unwrap() {
            let name = a["name"].as_str().unwrap();
            let decoded =
                decode_account_for(name, &data(&a["data"]), target, IdlSurface::Admin).unwrap();
            let fields = a["fields"].as_object().unwrap();
            assert_eq!(decoded.len(), fields.len(), "{target}:{name}");
            for (k, want) in fields {
                let got = &decoded[k];
                let expected = match (k.as_str(), want) {
                    (_, Value::Bool(b)) => Field::Bool(*b),
                    ("state", Value::String(s)) => match s.as_str() {
                        "Active" => Field::ProtocolState(ProtocolState::Active),
                        "Frozen" => Field::ProtocolState(ProtocolState::Frozen),
                        "Unwind" => Field::ProtocolState(ProtocolState::Unwind),
                        other => panic!("unexpected ProtocolState {other}"),
                    },
                    (_, Value::Object(obj)) => {
                        let head_hour: u64 = obj["head_hour"].as_str().unwrap().parse().unwrap();
                        let raw_buckets = obj["buckets"].as_array().unwrap();
                        let mut buckets = [0u16; 25];
                        for (slot, val) in buckets.iter_mut().zip(raw_buckets.iter()) {
                            *slot = u16::try_from(val.as_u64().unwrap()).unwrap();
                        }
                        Field::RollingRateWindow(RollingRateWindow { head_hour, buckets })
                    }
                    (_, Value::String(s)) if s.len() < 32 => Field::U64(s.parse().unwrap()),
                    (_, Value::String(s)) => Field::Pubkey(s.parse().unwrap()),
                    _ => unreachable!(),
                };
                assert_eq!(got, &expected, "{target}:{name}.{k}");
            }
        }
    }
    let full_pool_bytes = data(&v["accounts"][0]["data"]);
    let pool = Pool::decode(&full_pool_bytes).unwrap();
    assert_eq!(pool.receipt_max_supply, u64::MAX);
    assert_eq!(pool.withdrawer, key(&v["payer"]));
    assert!(pool.frozen);
    assert_eq!(pool.stake_window.head_hour, 492_500);
    let legacy_pool = Pool::decode(&full_pool_bytes[..176]).unwrap();
    assert_eq!(legacy_pool.withdrawer, system_program_id());
    assert!(!legacy_pool.frozen);
    let latest_pool =
        Pool::decode_for(&data(&v["latestAccounts"][0]["data"]), IdlTarget::Latest).unwrap();
    assert_eq!(latest_pool, pool);
    let claim = ClaimRecord::decode(&data(&v["accounts"][1]["data"])).unwrap();
    assert!(claim.fulfilled);
    assert_eq!(claim.receipt_amount, 2_500_000);
    let global = Global::decode(&data(&v["accounts"][2]["data"])).unwrap();
    assert_eq!(global.count, 6);
    assert!(!global.allow_public_pool_creation);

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
    for cut in [4, 12, 40, pool.len() - 1] {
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
                "set_unwind_authority" => admin::set_unwind_authority_with_config(
                    &signer,
                    &key(&p["unwind_authority"]),
                    &cfg,
                ),
                "propose_admin" => admin::propose_admin_with_config(
                    &signer,
                    opt_key(&p["new_admin"]).as_ref(),
                    &cfg,
                ),
                "set_manager" => admin::set_manager_with_config(
                    &signer,
                    u64_arg(&p["pool_id"]),
                    &key(&p["new_manager"]),
                    &cfg,
                ),
                "set_oracle" => admin::set_oracle_with_config(
                    &signer,
                    u64_arg(&p["pool_id"]),
                    opt_key(&p["new_oracle"]).as_ref(),
                    &cfg,
                ),
                "set_withdrawer" => admin::set_withdrawer_with_config(
                    &signer,
                    u64_arg(&p["pool_id"]),
                    opt_key(&p["new_withdrawer"]).as_ref(),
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
