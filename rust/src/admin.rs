//! Full-IDL offline/unsigned admin, manager, oracle, and withdrawer instruction builders.
//!
//! Mirrors `synatra-client/admin` in JS and `synatra_client.admin` in Python.
//! Never holds keys or signs; emits unsigned [`Instruction`] structs for external
//! signers, operator tooling, or localnet/devnet tests.

use crate::{
    associated_token_address, global_address_for, meta, pool_address_for, reject_default_pubkey,
    reject_native_sol_mint, require_latest_target, ClaimRecord, ClientConfig, Error, IdlTarget,
    Instruction, Pool, Pubkey, ASSOCIATED_TOKEN_PROGRAM_ID, NATIVE_SOL_MINT_KEY, SYSTEM_PROGRAM_ID,
    TOKEN_PROGRAM_ID,
};

pub use crate::ClaimTarget;

const INITIALIZE_DISC: [u8; 8] = [175, 175, 109, 31, 13, 152, 155, 237];
const CREATE_POOL_DISC: [u8; 8] = [233, 146, 209, 142, 207, 104, 64, 188];
const SET_RATES_DISC: [u8; 8] = [53, 124, 188, 253, 56, 211, 29, 2];
const UPDATE_LIMIT_DISC: [u8; 8] = [181, 75, 36, 52, 69, 92, 90, 65];
const FULFILL_SOL_DISC: [u8; 8] = [164, 135, 8, 46, 164, 192, 220, 22];
const FULFILL_TOKEN_DISC: [u8; 8] = [218, 198, 12, 160, 224, 222, 129, 123];
const WITHDRAW_SOL_DISC: [u8; 8] = [145, 131, 74, 136, 65, 137, 42, 38];
const WITHDRAW_TOKEN_DISC: [u8; 8] = [136, 235, 181, 5, 101, 109, 57, 81];
const UPDATE_ADMIN_DISC: [u8; 8] = [161, 176, 40, 213, 60, 184, 179, 228];
const UPDATE_MANAGER_DISC: [u8; 8] = [122, 100, 48, 96, 37, 167, 205, 59];
const UPDATE_ORACLE_DISC: [u8; 8] = [112, 41, 209, 18, 248, 226, 252, 188];
const UPDATE_WITHDRAWER_DISC: [u8; 8] = [99, 229, 194, 123, 31, 218, 70, 48];
const MIGRATE_POOL_DISC: [u8; 8] = [55, 170, 171, 123, 210, 69, 39, 172];
const PAUSE_DISC: [u8; 8] = [211, 22, 221, 251, 74, 121, 193, 47];
const RESTART_DISC: [u8; 8] = [29, 35, 207, 34, 51, 201, 132, 40];
const TRIGGER_UNWIND_DISC: [u8; 8] = [88, 133, 250, 224, 116, 80, 144, 110];
const PROPOSE_ADMIN_DISC: [u8; 8] = [121, 214, 199, 212, 87, 39, 117, 234];
const ACCEPT_ADMIN_DISC: [u8; 8] = [112, 42, 45, 90, 116, 181, 13, 170];
const CANCEL_ADMIN_PROPOSAL_DISC: [u8; 8] = [68, 6, 145, 131, 16, 73, 182, 229];

/// Parameters for building a `create_pool` instruction.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CreatePoolParams {
    pub pool_id: u64,
    pub manager: Pubkey,
    pub oracle: Option<Pubkey>,
    pub withdrawer: Option<Pubkey>,
    pub stake_token: Pubkey,
    pub receipt_token: Pubkey,
    pub stake_rate: u64,
    pub unstake_rate: u64,
    pub receipt_max_supply: u64,
    pub nonce: u64,
}

fn push_option_pubkey(buf: &mut Vec<u8>, value: Option<Pubkey>) {
    match value {
        None => buf.push(0),
        Some(pk) => {
            buf.push(1);
            buf.extend_from_slice(&pk.0);
        }
    }
}

/// Build an unsigned `initialize` instruction with explicit config.
///
/// # Errors
///
/// Returns [`Error::DefaultPubkey`] if `admin` is the default pubkey, or
/// [`Error::UnsupportedInstruction`] if `allow_public_pool_creation` is `true`
/// (the field was removed from the on-chain `initialize` instruction).
pub fn initialize_with_config(
    signer: &Pubkey,
    admin: &Pubkey,
    count: u64,
    allow_public_pool_creation: bool,
    config: &ClientConfig,
) -> Result<Instruction, Error> {
    if allow_public_pool_creation {
        return Err(Error::UnsupportedInstruction {
            name: "initialize(allow_public_pool_creation = true)".to_owned(),
            target: config.idl_target,
        });
    }
    reject_default_pubkey(admin, "admin")?;
    let accounts = vec![
        meta(*signer, true, true),
        meta(global_address_for(&config.program_id), false, true),
        meta(SYSTEM_PROGRAM_ID, false, false),
    ];
    let mut data = Vec::with_capacity(48);
    data.extend_from_slice(&INITIALIZE_DISC);
    data.extend_from_slice(&admin.0);
    data.extend_from_slice(&count.to_le_bytes());
    Ok(Instruction {
        program_id: config.program_id,
        accounts,
        data,
    })
}

/// Build an unsigned `initialize` instruction targeting the deployed mainnet program.
///
/// # Errors
///
/// See [`initialize_with_config`].
pub fn initialize(
    signer: &Pubkey,
    admin: &Pubkey,
    count: u64,
    allow_public_pool_creation: bool,
) -> Result<Instruction, Error> {
    initialize_with_config(
        signer,
        admin,
        count,
        allow_public_pool_creation,
        &ClientConfig::deployed(),
    )
}

/// Build an unsigned `create_pool` instruction with explicit config.
///
/// # Errors
///
/// Returns [`Error::ZeroRate`] if either rate is zero, [`Error::DefaultPubkey`] if any supplied
/// role or mint is the default pubkey, [`Error::InvalidStakeToken`] if
/// `stake_token == receipt_token`, or [`Error::ClaimCounterExhausted`] if `nonce == u64::MAX`.
pub fn create_pool_with_config(
    signer: &Pubkey,
    params: &CreatePoolParams,
    config: &ClientConfig,
) -> Result<Instruction, Error> {
    if params.stake_rate == 0 || params.unstake_rate == 0 {
        return Err(Error::ZeroRate);
    }
    reject_default_pubkey(&params.manager, "manager")?;
    reject_default_pubkey(&params.stake_token, "stake_token")?;
    reject_default_pubkey(&params.receipt_token, "receipt_token")?;

    if params.stake_token == params.receipt_token {
        return Err(Error::InvalidStakeToken);
    }
    if params.nonce == u64::MAX {
        return Err(Error::ClaimCounterExhausted);
    }
    if let Some(oracle) = params.oracle {
        reject_default_pubkey(&oracle, "oracle")?;
    }
    if let Some(withdrawer) = params.withdrawer {
        reject_default_pubkey(&withdrawer, "withdrawer")?;
    }
    let cap = 8
        + 96
        + if params.oracle.is_some() { 33 } else { 1 }
        + if params.withdrawer.is_some() { 33 } else { 1 };
    let mut data = Vec::with_capacity(cap);
    data.extend_from_slice(&CREATE_POOL_DISC);
    data.extend_from_slice(&params.manager.0);
    data.extend_from_slice(&params.stake_token.0);
    data.extend_from_slice(&params.stake_rate.to_le_bytes());
    data.extend_from_slice(&params.unstake_rate.to_le_bytes());
    data.extend_from_slice(&params.receipt_max_supply.to_le_bytes());
    data.extend_from_slice(&params.nonce.to_le_bytes());
    push_option_pubkey(&mut data, params.oracle);
    push_option_pubkey(&mut data, params.withdrawer);

    let needs_stake_mint =
        config.idl_target == IdlTarget::Latest && params.stake_token != NATIVE_SOL_MINT_KEY;
    let mut accounts = Vec::with_capacity(if needs_stake_mint { 7 } else { 6 });
    accounts.push(meta(*signer, true, true));
    accounts.push(meta(global_address_for(&config.program_id), false, true));
    accounts.push(meta(
        pool_address_for(&config.program_id, params.pool_id),
        false,
        true,
    ));
    accounts.push(meta(params.receipt_token, false, true));
    accounts.push(meta(TOKEN_PROGRAM_ID, false, false));
    accounts.push(meta(SYSTEM_PROGRAM_ID, false, false));
    if needs_stake_mint {
        accounts.push(meta(params.stake_token, false, false));
    }
    Ok(Instruction {
        program_id: config.program_id,
        accounts,
        data,
    })
}

/// Build an unsigned `create_pool` instruction targeting the deployed mainnet program.
///
/// # Errors
///
/// See [`create_pool_with_config`].
pub fn create_pool(signer: &Pubkey, params: &CreatePoolParams) -> Result<Instruction, Error> {
    create_pool_with_config(signer, params, &ClientConfig::deployed())
}

fn build_set_rates(
    signer: &Pubkey,
    pool_id: u64,
    stake_rate: u64,
    unstake_rate: u64,
    include_global: bool,
    config: &ClientConfig,
) -> Result<Instruction, Error> {
    if stake_rate == 0 || unstake_rate == 0 {
        return Err(Error::ZeroRate);
    }
    let mut accounts = Vec::with_capacity(if include_global { 3 } else { 2 });
    accounts.push(meta(*signer, true, false));
    accounts.push(meta(
        pool_address_for(&config.program_id, pool_id),
        false,
        true,
    ));
    if include_global {
        accounts.push(meta(global_address_for(&config.program_id), false, false));
    }
    let mut data = Vec::with_capacity(24);
    data.extend_from_slice(&SET_RATES_DISC);
    data.extend_from_slice(&stake_rate.to_le_bytes());
    data.extend_from_slice(&unstake_rate.to_le_bytes());
    Ok(Instruction {
        program_id: config.program_id,
        accounts,
        data,
    })
}

/// Build an unsigned `set_rates` instruction with explicit config.
///
/// # Errors
///
/// Returns [`Error::ZeroRate`] if `stake_rate == 0` or `unstake_rate == 0`.
pub fn set_rates_with_config(
    signer: &Pubkey,
    pool_id: u64,
    stake_rate: u64,
    unstake_rate: u64,
    config: &ClientConfig,
) -> Result<Instruction, Error> {
    build_set_rates(signer, pool_id, stake_rate, unstake_rate, false, config)
}

/// Build an unsigned `set_rates` instruction authorized via trailing `Global` PDA.
///
/// # Errors
///
/// Returns [`Error::ZeroRate`] if either rate is zero.
pub fn set_rates_as_admin_with_config(
    signer: &Pubkey,
    pool_id: u64,
    stake_rate: u64,
    unstake_rate: u64,
    config: &ClientConfig,
) -> Result<Instruction, Error> {
    build_set_rates(signer, pool_id, stake_rate, unstake_rate, true, config)
}

/// Build an unsigned `set_rates` instruction targeting the deployed mainnet program.
///
/// # Errors
///
/// Returns [`Error::ZeroRate`] if `stake_rate == 0` or `unstake_rate == 0`.
pub fn set_rates(
    signer: &Pubkey,
    pool_id: u64,
    stake_rate: u64,
    unstake_rate: u64,
) -> Result<Instruction, Error> {
    set_rates_with_config(
        signer,
        pool_id,
        stake_rate,
        unstake_rate,
        &ClientConfig::deployed(),
    )
}

fn build_update_limit(
    manager: &Pubkey,
    pool_id: u64,
    new_limit: u64,
    include_global: bool,
    config: &ClientConfig,
) -> Instruction {
    let mut accounts = Vec::with_capacity(if include_global { 3 } else { 2 });
    accounts.push(meta(*manager, true, false));
    accounts.push(meta(
        pool_address_for(&config.program_id, pool_id),
        false,
        true,
    ));
    if include_global {
        accounts.push(meta(global_address_for(&config.program_id), false, false));
    }
    let mut data = Vec::with_capacity(16);
    data.extend_from_slice(&UPDATE_LIMIT_DISC);
    data.extend_from_slice(&new_limit.to_le_bytes());
    Instruction {
        program_id: config.program_id,
        accounts,
        data,
    }
}

/// Build an unsigned `update_limit` instruction with explicit config.
///
/// # Errors
///
/// Currently infallible; returns `Result` for consistency across instruction builders.
pub fn update_limit_with_config(
    manager: &Pubkey,
    pool_id: u64,
    new_limit: u64,
    config: &ClientConfig,
) -> Result<Instruction, Error> {
    Ok(build_update_limit(
        manager, pool_id, new_limit, false, config,
    ))
}

/// Build an unsigned `update_limit` instruction authorized via trailing `Global` PDA.
///
/// # Errors
///
/// Currently infallible; returns `Result` for consistency across instruction builders.
pub fn update_limit_as_admin_with_config(
    signer: &Pubkey,
    pool_id: u64,
    new_limit: u64,
    config: &ClientConfig,
) -> Result<Instruction, Error> {
    Ok(build_update_limit(signer, pool_id, new_limit, true, config))
}

/// Build an unsigned `update_limit` instruction targeting the deployed mainnet program.
///
/// # Errors
///
/// See [`update_limit_with_config`].
pub fn update_limit(manager: &Pubkey, pool_id: u64, new_limit: u64) -> Result<Instruction, Error> {
    update_limit_with_config(manager, pool_id, new_limit, &ClientConfig::deployed())
}

/// Build an unsigned `fulfill_sol` instruction for any [`ClaimTarget`] (legacy nonce, `claim-v2`
/// seed, or explicit address) with explicit config.
///
/// # Errors
///
/// Returns [`Error::DefaultPubkey`] if `claimer` or [`ClaimTarget::Address`] is the default pubkey.
pub fn fulfill_sol_target_with_config(
    signer: &Pubkey,
    pool_id: u64,
    target: ClaimTarget,
    claimer: &Pubkey,
    config: &ClientConfig,
) -> Result<Instruction, Error> {
    reject_default_pubkey(claimer, "claimer")?;
    let claim_record = target.resolve(&config.program_id, pool_id, claimer)?;
    let accounts = vec![
        meta(*signer, true, true),
        meta(pool_address_for(&config.program_id, pool_id), false, false),
        meta(claim_record, false, true),
        meta(*claimer, false, true),
        meta(SYSTEM_PROGRAM_ID, false, false),
    ];
    Ok(Instruction {
        program_id: config.program_id,
        accounts,
        data: FULFILL_SOL_DISC.to_vec(),
    })
}

/// Build an unsigned `fulfill_sol` instruction for any [`ClaimTarget`] targeting the deployed
/// mainnet program.
///
/// # Errors
///
/// See [`fulfill_sol_target_with_config`].
pub fn fulfill_sol_target(
    signer: &Pubkey,
    pool_id: u64,
    target: ClaimTarget,
    claimer: &Pubkey,
) -> Result<Instruction, Error> {
    fulfill_sol_target_with_config(signer, pool_id, target, claimer, &ClientConfig::deployed())
}

/// Build an unsigned `fulfill_sol` instruction with explicit config (legacy nonce PDA).
///
/// # Errors
///
/// Returns [`Error::DefaultPubkey`] if `claimer` is the default pubkey.
pub fn fulfill_sol_with_config(
    signer: &Pubkey,
    pool_id: u64,
    nonce: u64,
    claimer: &Pubkey,
    config: &ClientConfig,
) -> Result<Instruction, Error> {
    fulfill_sol_target_with_config(
        signer,
        pool_id,
        ClaimTarget::LegacyNonce(nonce),
        claimer,
        config,
    )
}

/// Build an unsigned `fulfill_sol` instruction targeting the deployed mainnet program.
///
/// # Errors
///
/// See [`fulfill_sol_with_config`].
pub fn fulfill_sol(
    signer: &Pubkey,
    pool_id: u64,
    nonce: u64,
    claimer: &Pubkey,
) -> Result<Instruction, Error> {
    fulfill_sol_with_config(signer, pool_id, nonce, claimer, &ClientConfig::deployed())
}

/// Build an unsigned `fulfill_token` instruction for any [`ClaimTarget`] (legacy nonce, `claim-v2`
/// seed, or explicit address) with explicit config.
///
/// # Errors
///
/// Returns [`Error::DefaultPubkey`] if `stake_token`, `claimer`, or [`ClaimTarget::Address`] is
/// the default pubkey, or [`Error::PoolTypeMismatch`] if `stake_token` is [`crate::NATIVE_SOL_MINT`].
pub fn fulfill_token_target_with_config(
    signer: &Pubkey,
    pool_id: u64,
    target: ClaimTarget,
    stake_token: &Pubkey,
    claimer: &Pubkey,
    config: &ClientConfig,
) -> Result<Instruction, Error> {
    reject_default_pubkey(stake_token, "stake_token")?;
    reject_native_sol_mint(stake_token, "stake_token")?;
    reject_default_pubkey(claimer, "claimer")?;
    let claim_record = target.resolve(&config.program_id, pool_id, claimer)?;
    let accounts = vec![
        meta(*signer, true, true),
        meta(pool_address_for(&config.program_id, pool_id), false, false),
        meta(claim_record, false, true),
        meta(*stake_token, false, false),
        meta(*claimer, false, false),
        meta(associated_token_address(signer, stake_token), false, true),
        meta(associated_token_address(claimer, stake_token), false, true),
        meta(ASSOCIATED_TOKEN_PROGRAM_ID, false, false),
        meta(TOKEN_PROGRAM_ID, false, false),
        meta(SYSTEM_PROGRAM_ID, false, false),
    ];
    Ok(Instruction {
        program_id: config.program_id,
        accounts,
        data: FULFILL_TOKEN_DISC.to_vec(),
    })
}

/// Build an unsigned `fulfill_token` instruction for any [`ClaimTarget`] targeting the deployed
/// mainnet program.
///
/// # Errors
///
/// See [`fulfill_token_target_with_config`].
pub fn fulfill_token_target(
    signer: &Pubkey,
    pool_id: u64,
    target: ClaimTarget,
    stake_token: &Pubkey,
    claimer: &Pubkey,
) -> Result<Instruction, Error> {
    fulfill_token_target_with_config(
        signer,
        pool_id,
        target,
        stake_token,
        claimer,
        &ClientConfig::deployed(),
    )
}

/// Build an unsigned `fulfill_token` instruction with explicit config (legacy nonce PDA).
///
/// # Errors
///
/// Returns [`Error::DefaultPubkey`] if `stake_token` or `claimer` is the default pubkey, or
/// [`Error::PoolTypeMismatch`] if `stake_token` is [`crate::NATIVE_SOL_MINT`].
pub fn fulfill_token_with_config(
    signer: &Pubkey,
    pool_id: u64,
    nonce: u64,
    stake_token: &Pubkey,
    claimer: &Pubkey,
    config: &ClientConfig,
) -> Result<Instruction, Error> {
    fulfill_token_target_with_config(
        signer,
        pool_id,
        ClaimTarget::LegacyNonce(nonce),
        stake_token,
        claimer,
        config,
    )
}

/// Build an unsigned `fulfill_token` instruction targeting the deployed mainnet program.
///
/// # Errors
///
/// See [`fulfill_token_with_config`].
pub fn fulfill_token(
    signer: &Pubkey,
    pool_id: u64,
    nonce: u64,
    stake_token: &Pubkey,
    claimer: &Pubkey,
) -> Result<Instruction, Error> {
    fulfill_token_with_config(
        signer,
        pool_id,
        nonce,
        stake_token,
        claimer,
        &ClientConfig::deployed(),
    )
}

/// Build an unsigned fulfill instruction for a decoded [`Pool`], [`ClaimRecord`], and
/// [`ClaimTarget`].
///
/// # Errors
///
/// Returns [`Error::ClaimAlreadyFulfilled`] if `claim_record.fulfilled` is `true`,
/// [`Error::ClaimPoolMismatch`] if `claim_record.pool_id != pool.id`,
/// [`Error::ClaimNonceMismatch`] if a nonce/seed target does not match `claim_record.nonce`, or
/// propagates errors from [`fulfill_sol_target_with_config`] / [`fulfill_token_target_with_config`].
pub fn fulfill_target_with_config(
    signer: &Pubkey,
    pool: &Pool,
    claim_record: &ClaimRecord,
    target: ClaimTarget,
    config: &ClientConfig,
) -> Result<Instruction, Error> {
    if claim_record.fulfilled {
        return Err(Error::ClaimAlreadyFulfilled);
    }
    if claim_record.pool_id != pool.id {
        return Err(Error::ClaimPoolMismatch {
            pool_id: pool.id,
            claim_pool_id: claim_record.pool_id,
        });
    }
    match target {
        ClaimTarget::LegacyNonce(expected) | ClaimTarget::V2Seed(expected) => {
            if claim_record.nonce != expected {
                return Err(Error::ClaimNonceMismatch {
                    expected,
                    claim_nonce: claim_record.nonce,
                });
            }
        }
        ClaimTarget::Address(_) => {}
    }
    if pool.stake_token == NATIVE_SOL_MINT_KEY {
        fulfill_sol_target_with_config(signer, pool.id, target, &claim_record.claimer, config)
    } else {
        fulfill_token_target_with_config(
            signer,
            pool.id,
            target,
            &pool.stake_token,
            &claim_record.claimer,
            config,
        )
    }
}

/// Build an unsigned fulfill instruction for a decoded [`Pool`], [`ClaimRecord`], and
/// [`ClaimTarget`] targeting the deployed mainnet program.
///
/// # Errors
///
/// See [`fulfill_target_with_config`].
pub fn fulfill_target(
    signer: &Pubkey,
    pool: &Pool,
    claim_record: &ClaimRecord,
    target: ClaimTarget,
) -> Result<Instruction, Error> {
    fulfill_target_with_config(signer, pool, claim_record, target, &ClientConfig::deployed())
}

/// Build an unsigned fulfill instruction for a decoded [`Pool`] and [`ClaimRecord`] (legacy nonce PDA).
///
/// # Errors
///
/// See [`fulfill_target_with_config`].
pub fn fulfill_with_config(
    signer: &Pubkey,
    pool: &Pool,
    claim_record: &ClaimRecord,
    config: &ClientConfig,
) -> Result<Instruction, Error> {
    fulfill_target_with_config(
        signer,
        pool,
        claim_record,
        ClaimTarget::LegacyNonce(claim_record.nonce),
        config,
    )
}

/// Build an unsigned fulfill instruction targeting the deployed mainnet program.
///
/// # Errors
///
/// See [`fulfill_with_config`].
pub fn fulfill(
    signer: &Pubkey,
    pool: &Pool,
    claim_record: &ClaimRecord,
) -> Result<Instruction, Error> {
    fulfill_with_config(signer, pool, claim_record, &ClientConfig::deployed())
}

fn build_withdraw_sol(
    manager: &Pubkey,
    pool_id: u64,
    amount: u64,
    destination: &Pubkey,
    include_global: bool,
    config: &ClientConfig,
) -> Result<Instruction, Error> {
    if amount == 0 {
        return Err(Error::ZeroAmount);
    }
    reject_default_pubkey(destination, "destination")?;
    let pool = pool_address_for(&config.program_id, pool_id);
    let mut accounts = Vec::with_capacity(if include_global { 4 } else { 3 });
    accounts.push(meta(*manager, true, false));
    accounts.push(meta(pool, false, true));
    accounts.push(meta(*destination, false, true));
    if include_global {
        accounts.push(meta(global_address_for(&config.program_id), false, false));
    }
    let mut data = Vec::with_capacity(16);
    data.extend_from_slice(&WITHDRAW_SOL_DISC);
    data.extend_from_slice(&amount.to_le_bytes());
    Ok(Instruction {
        program_id: config.program_id,
        accounts,
        data,
    })
}

/// Build an unsigned `withdraw_sol` instruction with explicit config.
///
/// # Errors
///
/// Returns [`Error::ZeroAmount`] if `amount == 0` or [`Error::DefaultPubkey`] if
/// `destination` is the default pubkey.
pub fn withdraw_sol_with_config(
    manager: &Pubkey,
    pool_id: u64,
    amount: u64,
    destination: &Pubkey,
    config: &ClientConfig,
) -> Result<Instruction, Error> {
    build_withdraw_sol(manager, pool_id, amount, destination, false, config)
}

/// Build an unsigned `withdraw_sol` instruction authorized via trailing `Global` PDA.
///
/// # Errors
///
/// Returns [`Error::ZeroAmount`] or [`Error::DefaultPubkey`].
pub fn withdraw_sol_as_admin_with_config(
    signer: &Pubkey,
    pool_id: u64,
    amount: u64,
    destination: &Pubkey,
    config: &ClientConfig,
) -> Result<Instruction, Error> {
    build_withdraw_sol(signer, pool_id, amount, destination, true, config)
}

/// Build an unsigned `withdraw_sol` instruction targeting the deployed mainnet program.
///
/// # Errors
///
/// See [`withdraw_sol_with_config`].
pub fn withdraw_sol(
    manager: &Pubkey,
    pool_id: u64,
    amount: u64,
    destination: &Pubkey,
) -> Result<Instruction, Error> {
    withdraw_sol_with_config(
        manager,
        pool_id,
        amount,
        destination,
        &ClientConfig::deployed(),
    )
}

fn build_withdraw_token(
    manager: &Pubkey,
    pool_id: u64,
    amount: u64,
    token_mint: &Pubkey,
    destination: &Pubkey,
    include_global: bool,
    config: &ClientConfig,
) -> Result<Instruction, Error> {
    if amount == 0 {
        return Err(Error::ZeroAmount);
    }
    reject_default_pubkey(token_mint, "token_mint")?;
    reject_native_sol_mint(token_mint, "token_mint")?;
    reject_default_pubkey(destination, "destination")?;
    let pool = pool_address_for(&config.program_id, pool_id);
    let mut accounts = Vec::with_capacity(if include_global { 10 } else { 9 });
    accounts.push(meta(*manager, true, true));
    accounts.push(meta(pool, false, false));
    accounts.push(meta(*token_mint, false, false));
    accounts.push(meta(*destination, false, false));
    accounts.push(meta(
        associated_token_address(&pool, token_mint),
        false,
        true,
    ));
    accounts.push(meta(
        associated_token_address(destination, token_mint),
        false,
        true,
    ));
    accounts.push(meta(ASSOCIATED_TOKEN_PROGRAM_ID, false, false));
    accounts.push(meta(TOKEN_PROGRAM_ID, false, false));
    accounts.push(meta(SYSTEM_PROGRAM_ID, false, false));
    if include_global {
        accounts.push(meta(global_address_for(&config.program_id), false, false));
    }
    let mut data = Vec::with_capacity(16);
    data.extend_from_slice(&WITHDRAW_TOKEN_DISC);
    data.extend_from_slice(&amount.to_le_bytes());
    Ok(Instruction {
        program_id: config.program_id,
        accounts,
        data,
    })
}

/// Build an unsigned `withdraw_token` instruction with explicit config.
///
/// # Errors
///
/// Returns [`Error::ZeroAmount`] if `amount == 0`, [`Error::DefaultPubkey`] if `token_mint`
/// or `destination` is the default pubkey, or [`Error::PoolTypeMismatch`] if `token_mint` is
/// [`crate::NATIVE_SOL_MINT`].
pub fn withdraw_token_with_config(
    manager: &Pubkey,
    pool_id: u64,
    amount: u64,
    token_mint: &Pubkey,
    destination: &Pubkey,
    config: &ClientConfig,
) -> Result<Instruction, Error> {
    build_withdraw_token(
        manager,
        pool_id,
        amount,
        token_mint,
        destination,
        false,
        config,
    )
}

/// Build an unsigned `withdraw_token` instruction authorized via trailing `Global` PDA.
///
/// # Errors
///
/// Returns [`Error::ZeroAmount`], [`Error::DefaultPubkey`], or [`Error::PoolTypeMismatch`].
pub fn withdraw_token_as_admin_with_config(
    signer: &Pubkey,
    pool_id: u64,
    amount: u64,
    token_mint: &Pubkey,
    destination: &Pubkey,
    config: &ClientConfig,
) -> Result<Instruction, Error> {
    build_withdraw_token(
        signer,
        pool_id,
        amount,
        token_mint,
        destination,
        true,
        config,
    )
}

/// Build an unsigned `withdraw_token` instruction targeting the deployed mainnet program.
///
/// # Errors
///
/// See [`withdraw_token_with_config`].
pub fn withdraw_token(
    manager: &Pubkey,
    pool_id: u64,
    amount: u64,
    token_mint: &Pubkey,
    destination: &Pubkey,
) -> Result<Instruction, Error> {
    withdraw_token_with_config(
        manager,
        pool_id,
        amount,
        token_mint,
        destination,
        &ClientConfig::deployed(),
    )
}

/// Build an unsigned withdraw instruction for a decoded [`Pool`].
///
/// # Errors
///
/// Propagates validation errors from [`withdraw_sol_with_config`] or [`withdraw_token_with_config`].
pub fn withdraw_with_config(
    manager: &Pubkey,
    pool: &Pool,
    amount: u64,
    destination: &Pubkey,
    config: &ClientConfig,
) -> Result<Instruction, Error> {
    if pool.stake_token == NATIVE_SOL_MINT_KEY {
        withdraw_sol_with_config(manager, pool.id, amount, destination, config)
    } else {
        withdraw_token_with_config(
            manager,
            pool.id,
            amount,
            &pool.stake_token,
            destination,
            config,
        )
    }
}

/// Build an unsigned withdraw instruction authorized via trailing `Global` PDA.
///
/// # Errors
///
/// Propagates validation errors from [`withdraw_sol_as_admin_with_config`] or [`withdraw_token_as_admin_with_config`].
pub fn withdraw_as_admin_with_config(
    signer: &Pubkey,
    pool: &Pool,
    amount: u64,
    destination: &Pubkey,
    config: &ClientConfig,
) -> Result<Instruction, Error> {
    if pool.stake_token == NATIVE_SOL_MINT_KEY {
        withdraw_sol_as_admin_with_config(signer, pool.id, amount, destination, config)
    } else {
        withdraw_token_as_admin_with_config(
            signer,
            pool.id,
            amount,
            &pool.stake_token,
            destination,
            config,
        )
    }
}

/// Build an unsigned withdraw instruction targeting the deployed mainnet program.
///
/// # Errors
///
/// See [`withdraw_with_config`].
pub fn withdraw(
    manager: &Pubkey,
    pool: &Pool,
    amount: u64,
    destination: &Pubkey,
) -> Result<Instruction, Error> {
    withdraw_with_config(
        manager,
        pool,
        amount,
        destination,
        &ClientConfig::deployed(),
    )
}

/// Build an unsigned `update_admin` instruction with explicit config.
///
/// # Errors
///
/// Returns [`Error::DefaultPubkey`] if `new_admin` is the default pubkey.
pub fn update_admin_with_config(
    signer: &Pubkey,
    new_admin: &Pubkey,
    config: &ClientConfig,
) -> Result<Instruction, Error> {
    reject_default_pubkey(new_admin, "new_admin")?;
    let accounts = vec![
        meta(*signer, true, false),
        meta(global_address_for(&config.program_id), false, true),
    ];
    let mut data = Vec::with_capacity(40);
    data.extend_from_slice(&UPDATE_ADMIN_DISC);
    data.extend_from_slice(&new_admin.0);
    Ok(Instruction {
        program_id: config.program_id,
        accounts,
        data,
    })
}

/// Build an unsigned `update_admin` instruction targeting [`IdlTarget::Latest`].
///
/// # Errors
///
/// See [`update_admin_with_config`].
pub fn update_admin(signer: &Pubkey, new_admin: &Pubkey) -> Result<Instruction, Error> {
    update_admin_with_config(signer, new_admin, &ClientConfig::latest())
}

/// Build an unsigned `update_manager` instruction with explicit config.
///
/// # Errors
///
/// Returns [`Error::DefaultPubkey`] if `new_manager` is the default pubkey.
pub fn update_manager_with_config(
    signer: &Pubkey,
    pool_id: u64,
    new_manager: &Pubkey,
    config: &ClientConfig,
) -> Result<Instruction, Error> {
    reject_default_pubkey(new_manager, "new_manager")?;
    let accounts = vec![
        meta(*signer, true, false),
        meta(global_address_for(&config.program_id), false, false),
        meta(pool_address_for(&config.program_id, pool_id), false, true),
    ];
    let mut data = Vec::with_capacity(40);
    data.extend_from_slice(&UPDATE_MANAGER_DISC);
    data.extend_from_slice(&new_manager.0);
    Ok(Instruction {
        program_id: config.program_id,
        accounts,
        data,
    })
}

/// Build an unsigned `update_manager` instruction targeting [`IdlTarget::Latest`].
///
/// # Errors
///
/// See [`update_manager_with_config`].
pub fn update_manager(
    signer: &Pubkey,
    pool_id: u64,
    new_manager: &Pubkey,
) -> Result<Instruction, Error> {
    update_manager_with_config(signer, pool_id, new_manager, &ClientConfig::latest())
}

/// Build an unsigned `update_oracle` instruction with explicit config.
///
/// Pass `None` (or `Some(&system_program_id())`) to remove the pool's oracle.
///
/// # Errors
///
/// Currently infallible; returns `Result` for consistency across instruction builders.
pub fn update_oracle_with_config(
    signer: &Pubkey,
    pool_id: u64,
    new_oracle: Option<&Pubkey>,
    config: &ClientConfig,
) -> Result<Instruction, Error> {
    let accounts = vec![
        meta(*signer, true, false),
        meta(global_address_for(&config.program_id), false, false),
        meta(pool_address_for(&config.program_id, pool_id), false, true),
    ];
    let mut data = Vec::with_capacity(40);
    data.extend_from_slice(&UPDATE_ORACLE_DISC);
    let raw = match new_oracle {
        Some(pk) => pk.0,
        None => SYSTEM_PROGRAM_ID.0,
    };
    data.extend_from_slice(&raw);
    Ok(Instruction {
        program_id: config.program_id,
        accounts,
        data,
    })
}

/// Build an unsigned `update_oracle` instruction targeting [`IdlTarget::Latest`].
///
/// # Errors
///
/// See [`update_oracle_with_config`].
pub fn update_oracle(
    signer: &Pubkey,
    pool_id: u64,
    new_oracle: Option<&Pubkey>,
) -> Result<Instruction, Error> {
    update_oracle_with_config(signer, pool_id, new_oracle, &ClientConfig::latest())
}

/// Build an unsigned `update_withdrawer` instruction with explicit config.
///
/// Pass `None` (or `Some(&system_program_id())`) to remove the pool's withdrawer.
///
/// # Errors
///
/// Currently infallible; returns `Result` for consistency across instruction builders.
pub fn update_withdrawer_with_config(
    signer: &Pubkey,
    pool_id: u64,
    new_withdrawer: Option<&Pubkey>,
    config: &ClientConfig,
) -> Result<Instruction, Error> {
    let accounts = vec![
        meta(*signer, true, true),
        meta(global_address_for(&config.program_id), false, false),
        meta(pool_address_for(&config.program_id, pool_id), false, true),
        meta(SYSTEM_PROGRAM_ID, false, false),
    ];
    let mut data = Vec::with_capacity(40);
    data.extend_from_slice(&UPDATE_WITHDRAWER_DISC);
    let raw = match new_withdrawer {
        Some(pk) => pk.0,
        None => SYSTEM_PROGRAM_ID.0,
    };
    data.extend_from_slice(&raw);
    Ok(Instruction {
        program_id: config.program_id,
        accounts,
        data,
    })
}

/// Build an unsigned `update_withdrawer` instruction targeting [`IdlTarget::Latest`].
///
/// # Errors
///
/// See [`update_withdrawer_with_config`].
pub fn update_withdrawer(
    signer: &Pubkey,
    pool_id: u64,
    new_withdrawer: Option<&Pubkey>,
) -> Result<Instruction, Error> {
    update_withdrawer_with_config(signer, pool_id, new_withdrawer, &ClientConfig::latest())
}

/// Build an unsigned `migrate_pool` instruction with explicit config.
///
/// # Errors
///
/// Currently infallible; returns `Result` for consistency across instruction builders.
pub fn migrate_pool_with_config(
    signer: &Pubkey,
    pool_id: u64,
    config: &ClientConfig,
) -> Result<Instruction, Error> {
    let accounts = vec![
        meta(*signer, true, true),
        meta(global_address_for(&config.program_id), false, false),
        meta(pool_address_for(&config.program_id, pool_id), false, true),
        meta(SYSTEM_PROGRAM_ID, false, false),
    ];
    Ok(Instruction {
        program_id: config.program_id,
        accounts,
        data: MIGRATE_POOL_DISC.to_vec(),
    })
}

/// Build an unsigned `migrate_pool` instruction targeting [`IdlTarget::Latest`].
///
/// # Errors
///
/// See [`migrate_pool_with_config`].
pub fn migrate_pool(signer: &Pubkey, pool_id: u64) -> Result<Instruction, Error> {
    migrate_pool_with_config(signer, pool_id, &ClientConfig::latest())
}

/// Build an unsigned `pause` instruction (`Active -> Paused`) with explicit config.
///
/// # Errors
///
/// Returns [`Error::UnsupportedInstruction`] on [`crate::IdlTarget::Deployed`].
pub fn pause_with_config(
    signer: &Pubkey,
    pool_id: u64,
    config: &ClientConfig,
) -> Result<Instruction, Error> {
    require_latest_target("pause", config)?;
    let accounts = vec![
        meta(*signer, true, true),
        meta(global_address_for(&config.program_id), false, false),
        meta(pool_address_for(&config.program_id, pool_id), false, true),
        meta(SYSTEM_PROGRAM_ID, false, false),
    ];
    Ok(Instruction {
        program_id: config.program_id,
        accounts,
        data: PAUSE_DISC.to_vec(),
    })
}

/// Build an unsigned `pause` instruction targeting [`crate::IdlTarget::Latest`].
///
/// # Errors
///
/// See [`pause_with_config`].
pub fn pause(signer: &Pubkey, pool_id: u64) -> Result<Instruction, Error> {
    pause_with_config(signer, pool_id, &ClientConfig::latest())
}

/// Build an unsigned `restart` instruction (`Paused -> Active`) with explicit config.
///
/// # Errors
///
/// Returns [`Error::UnsupportedInstruction`] on [`crate::IdlTarget::Deployed`].
pub fn restart_with_config(
    signer: &Pubkey,
    pool_id: u64,
    config: &ClientConfig,
) -> Result<Instruction, Error> {
    require_latest_target("restart", config)?;
    let accounts = vec![
        meta(*signer, true, false),
        meta(global_address_for(&config.program_id), false, false),
        meta(pool_address_for(&config.program_id, pool_id), false, true),
    ];
    Ok(Instruction {
        program_id: config.program_id,
        accounts,
        data: RESTART_DISC.to_vec(),
    })
}

/// Build an unsigned `restart` instruction targeting [`crate::IdlTarget::Latest`].
///
/// # Errors
///
/// See [`restart_with_config`].
pub fn restart(signer: &Pubkey, pool_id: u64) -> Result<Instruction, Error> {
    restart_with_config(signer, pool_id, &ClientConfig::latest())
}

fn build_trigger_unwind(
    signer: &Pubkey,
    pool_id: u64,
    include_global: bool,
    config: &ClientConfig,
) -> Result<Instruction, Error> {
    require_latest_target("trigger_unwind", config)?;
    let mut accounts = Vec::with_capacity(if include_global { 4 } else { 3 });
    accounts.push(meta(*signer, true, true));
    accounts.push(meta(
        pool_address_for(&config.program_id, pool_id),
        false,
        true,
    ));
    accounts.push(meta(SYSTEM_PROGRAM_ID, false, false));
    if include_global {
        accounts.push(meta(global_address_for(&config.program_id), false, false));
    }
    Ok(Instruction {
        program_id: config.program_id,
        accounts,
        data: TRIGGER_UNWIND_DISC.to_vec(),
    })
}

/// Build an unsigned `trigger_unwind` instruction (`Active|Paused -> Unwinding`) with explicit config.
///
/// # Errors
///
/// Returns [`Error::UnsupportedInstruction`] on [`crate::IdlTarget::Deployed`].
pub fn trigger_unwind_with_config(
    signer: &Pubkey,
    pool_id: u64,
    config: &ClientConfig,
) -> Result<Instruction, Error> {
    build_trigger_unwind(signer, pool_id, false, config)
}

/// Build an unsigned `trigger_unwind` instruction authorized via trailing `Global` PDA.
///
/// # Errors
///
/// Returns [`Error::UnsupportedInstruction`] on [`crate::IdlTarget::Deployed`].
pub fn trigger_unwind_as_admin_with_config(
    signer: &Pubkey,
    pool_id: u64,
    config: &ClientConfig,
) -> Result<Instruction, Error> {
    build_trigger_unwind(signer, pool_id, true, config)
}

/// Build an unsigned `trigger_unwind` instruction targeting [`crate::IdlTarget::Latest`].
///
/// # Errors
///
/// See [`trigger_unwind_with_config`].
pub fn trigger_unwind(signer: &Pubkey, pool_id: u64) -> Result<Instruction, Error> {
    trigger_unwind_with_config(signer, pool_id, &ClientConfig::latest())
}

/// Build an unsigned `propose_admin` instruction with explicit config.
///
/// # Errors
///
/// Returns [`Error::UnsupportedInstruction`] on [`crate::IdlTarget::Deployed`] or
/// [`Error::DefaultPubkey`] if `new_admin` is the default pubkey.
pub fn propose_admin_with_config(
    signer: &Pubkey,
    new_admin: &Pubkey,
    delay_secs: u64,
    config: &ClientConfig,
) -> Result<Instruction, Error> {
    require_latest_target("propose_admin", config)?;
    reject_default_pubkey(new_admin, "new_admin")?;
    let accounts = vec![
        meta(*signer, true, false),
        meta(global_address_for(&config.program_id), false, true),
    ];
    let mut data = Vec::with_capacity(48);
    data.extend_from_slice(&PROPOSE_ADMIN_DISC);
    data.extend_from_slice(&new_admin.0);
    data.extend_from_slice(&delay_secs.to_le_bytes());
    Ok(Instruction {
        program_id: config.program_id,
        accounts,
        data,
    })
}

/// Build an unsigned `propose_admin` instruction targeting [`crate::IdlTarget::Latest`].
///
/// # Errors
///
/// See [`propose_admin_with_config`].
pub fn propose_admin(
    signer: &Pubkey,
    new_admin: &Pubkey,
    delay_secs: u64,
) -> Result<Instruction, Error> {
    propose_admin_with_config(signer, new_admin, delay_secs, &ClientConfig::latest())
}

/// Build an unsigned `accept_admin` instruction with explicit config.
///
/// # Errors
///
/// Returns [`Error::UnsupportedInstruction`] on [`crate::IdlTarget::Deployed`].
pub fn accept_admin_with_config(
    signer: &Pubkey,
    config: &ClientConfig,
) -> Result<Instruction, Error> {
    require_latest_target("accept_admin", config)?;
    let accounts = vec![
        meta(*signer, true, false),
        meta(global_address_for(&config.program_id), false, true),
    ];
    Ok(Instruction {
        program_id: config.program_id,
        accounts,
        data: ACCEPT_ADMIN_DISC.to_vec(),
    })
}

/// Build an unsigned `accept_admin` instruction targeting [`crate::IdlTarget::Latest`].
///
/// # Errors
///
/// See [`accept_admin_with_config`].
pub fn accept_admin(signer: &Pubkey) -> Result<Instruction, Error> {
    accept_admin_with_config(signer, &ClientConfig::latest())
}

/// Build an unsigned `cancel_admin_proposal` instruction with explicit config.
///
/// # Errors
///
/// Returns [`Error::UnsupportedInstruction`] on [`crate::IdlTarget::Deployed`].
pub fn cancel_admin_proposal_with_config(
    signer: &Pubkey,
    config: &ClientConfig,
) -> Result<Instruction, Error> {
    require_latest_target("cancel_admin_proposal", config)?;
    let accounts = vec![
        meta(*signer, true, false),
        meta(global_address_for(&config.program_id), false, true),
    ];
    Ok(Instruction {
        program_id: config.program_id,
        accounts,
        data: CANCEL_ADMIN_PROPOSAL_DISC.to_vec(),
    })
}

/// Build an unsigned `cancel_admin_proposal` instruction targeting [`crate::IdlTarget::Latest`].
///
/// # Errors
///
/// See [`cancel_admin_proposal_with_config`].
pub fn cancel_admin_proposal(signer: &Pubkey) -> Result<Instruction, Error> {
    cancel_admin_proposal_with_config(signer, &ClientConfig::latest())
}
