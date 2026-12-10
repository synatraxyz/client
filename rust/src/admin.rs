//! Full-IDL offline/unsigned admin, manager, and oracle instruction builders.
//!
//! Mirrors `synatra-client/admin` in JS and `synatra_client.admin` in Python.
//! Never holds keys or signs; emits unsigned [`Instruction`] structs for multisig
//! proposals, operator tooling, or localnet/devnet tests.

use crate::{
    associated_token_address, claim_address_for, global_address_for, meta, pool_address_for,
    pool_delegates_address_for, reject_default_pubkey, reject_native_sol_mint, ClaimRecord,
    ClientConfig, Error, IdlTarget, Instruction, Pool, Pubkey, ASSOCIATED_TOKEN_PROGRAM_ID,
    NATIVE_SOL_MINT_KEY, SYSTEM_PROGRAM_ID, TOKEN_PROGRAM_ID,
};

const INITIALIZE_DISC: [u8; 8] = [175, 175, 109, 31, 13, 152, 155, 237];
const CREATE_POOL_DISC: [u8; 8] = [233, 146, 209, 142, 207, 104, 64, 188];
const SET_RATES_DISC: [u8; 8] = [53, 124, 188, 253, 56, 211, 29, 2];
const UPDATE_LIMIT_DISC: [u8; 8] = [181, 75, 36, 52, 69, 92, 90, 65];
const FULFILL_SOL_DISC: [u8; 8] = [164, 135, 8, 46, 164, 192, 220, 22];
const FULFILL_TOKEN_DISC: [u8; 8] = [218, 198, 12, 160, 224, 222, 129, 123];
const WITHDRAW_SOL_DISC: [u8; 8] = [145, 131, 74, 136, 65, 137, 42, 38];
const WITHDRAW_TOKEN_DISC: [u8; 8] = [136, 235, 181, 5, 101, 109, 57, 81];
const UPDATE_CONFIG_DISC: [u8; 8] = [29, 158, 252, 191, 10, 83, 219, 99];
const UPDATE_POOL_MANAGER_DISC: [u8; 8] = [49, 214, 121, 235, 177, 200, 48, 241];
const SET_POOL_DELEGATES_DISC: [u8; 8] = [198, 30, 13, 176, 199, 63, 97, 98];

/// Parameters for building a `create_pool` instruction.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CreatePoolParams {
    pub pool_id: u64,
    pub manager: Pubkey,
    pub oracle: Pubkey,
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

fn push_option_bool(buf: &mut Vec<u8>, value: Option<bool>) {
    match value {
        None => buf.push(0),
        Some(flag) => {
            buf.push(1);
            buf.push(u8::from(flag));
        }
    }
}

/// Build an unsigned `initialize` instruction with explicit config.
///
/// # Errors
///
/// Returns [`Error::DefaultPubkey`] if `admin` is the default pubkey.
pub fn initialize_with_config(
    signer: &Pubkey,
    admin: &Pubkey,
    count: u64,
    allow_public_pool_creation: bool,
    config: &ClientConfig,
) -> Result<Instruction, Error> {
    reject_default_pubkey(admin, "admin")?;
    let accounts = vec![
        meta(*signer, true, true),
        meta(global_address_for(&config.program_id), false, true),
        meta(SYSTEM_PROGRAM_ID, false, false),
    ];
    let mut data = Vec::with_capacity(49);
    data.extend_from_slice(&INITIALIZE_DISC);
    data.extend_from_slice(&admin.0);
    data.extend_from_slice(&count.to_le_bytes());
    data.push(u8::from(allow_public_pool_creation));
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
/// Returns [`Error::ZeroRate`] if either rate is zero, or [`Error::DefaultPubkey`] if
/// `manager`, `oracle`, `stake_token`, or `receipt_token` is the default pubkey.
pub fn create_pool_with_config(
    signer: &Pubkey,
    params: &CreatePoolParams,
    config: &ClientConfig,
) -> Result<Instruction, Error> {
    if params.stake_rate == 0 || params.unstake_rate == 0 {
        return Err(Error::ZeroRate);
    }
    reject_default_pubkey(&params.manager, "manager")?;
    if config.idl_target == IdlTarget::Deployed {
        reject_default_pubkey(&params.oracle, "oracle")?;
    }
    reject_default_pubkey(&params.stake_token, "stake_token")?;
    reject_default_pubkey(&params.receipt_token, "receipt_token")?;
    let accounts = vec![
        meta(*signer, true, true),
        meta(global_address_for(&config.program_id), false, true),
        meta(
            pool_address_for(&config.program_id, params.pool_id),
            false,
            true,
        ),
        meta(params.receipt_token, false, true),
        meta(TOKEN_PROGRAM_ID, false, false),
        meta(SYSTEM_PROGRAM_ID, false, false),
    ];
    let capacity = match config.idl_target {
        IdlTarget::Deployed => 136,
        IdlTarget::Latest => 104,
    };
    let mut data = Vec::with_capacity(capacity);
    data.extend_from_slice(&CREATE_POOL_DISC);
    data.extend_from_slice(&params.manager.0);
    if config.idl_target == IdlTarget::Deployed {
        data.extend_from_slice(&params.oracle.0);
    }
    data.extend_from_slice(&params.stake_token.0);
    data.extend_from_slice(&params.stake_rate.to_le_bytes());
    data.extend_from_slice(&params.unstake_rate.to_le_bytes());
    data.extend_from_slice(&params.receipt_max_supply.to_le_bytes());
    data.extend_from_slice(&params.nonce.to_le_bytes());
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
    if stake_rate == 0 || unstake_rate == 0 {
        return Err(Error::ZeroRate);
    }
    let pool = pool_address_for(&config.program_id, pool_id);
    let accounts = match config.idl_target {
        IdlTarget::Deployed => vec![meta(*signer, true, false), meta(pool, false, true)],
        IdlTarget::Latest => vec![
            meta(*signer, true, false),
            meta(pool, false, true),
            meta(config.program_id, false, false),
        ],
    };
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

/// Build an unsigned `set_rates` instruction with the pool's `PoolDelegates` PDA (`IdlTarget::Latest` only).
///
/// # Errors
///
/// Returns [`Error::UnsupportedInstruction`] on [`IdlTarget::Deployed`] or [`Error::ZeroRate`]
/// if either rate is zero.
pub fn set_rates_delegated_with_config(
    signer: &Pubkey,
    pool_id: u64,
    stake_rate: u64,
    unstake_rate: u64,
    config: &ClientConfig,
) -> Result<Instruction, Error> {
    if config.idl_target == IdlTarget::Deployed {
        return Err(Error::UnsupportedInstruction {
            name: "set_rates(pool_delegates)".to_owned(),
            target: IdlTarget::Deployed,
        });
    }
    if stake_rate == 0 || unstake_rate == 0 {
        return Err(Error::ZeroRate);
    }
    let pool = pool_address_for(&config.program_id, pool_id);
    let delegates = pool_delegates_address_for(&config.program_id, pool_id);
    let accounts = vec![
        meta(*signer, true, false),
        meta(pool, false, true),
        meta(delegates, false, true),
    ];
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
    let accounts = vec![
        meta(*manager, true, false),
        meta(pool_address_for(&config.program_id, pool_id), false, true),
    ];
    let mut data = Vec::with_capacity(16);
    data.extend_from_slice(&UPDATE_LIMIT_DISC);
    data.extend_from_slice(&new_limit.to_le_bytes());
    Ok(Instruction {
        program_id: config.program_id,
        accounts,
        data,
    })
}

/// Build an unsigned `update_limit` instruction targeting the deployed mainnet program.
///
/// # Errors
///
/// See [`update_limit_with_config`].
pub fn update_limit(manager: &Pubkey, pool_id: u64, new_limit: u64) -> Result<Instruction, Error> {
    update_limit_with_config(manager, pool_id, new_limit, &ClientConfig::deployed())
}

/// Build an unsigned `fulfill_sol` instruction with explicit config.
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
    reject_default_pubkey(claimer, "claimer")?;
    let deployed = matches!(config.idl_target, IdlTarget::Deployed);
    let accounts = vec![
        meta(*signer, true, true),
        meta(
            pool_address_for(&config.program_id, pool_id),
            false,
            deployed,
        ),
        meta(
            claim_address_for(&config.program_id, pool_id, nonce),
            false,
            true,
        ),
        meta(*claimer, false, true),
        meta(SYSTEM_PROGRAM_ID, false, false),
    ];
    Ok(Instruction {
        program_id: config.program_id,
        accounts,
        data: FULFILL_SOL_DISC.to_vec(),
    })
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

/// Build an unsigned `fulfill_token` instruction with explicit config.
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
    reject_default_pubkey(stake_token, "stake_token")?;
    reject_native_sol_mint(stake_token, "stake_token")?;
    reject_default_pubkey(claimer, "claimer")?;
    let deployed = matches!(config.idl_target, IdlTarget::Deployed);
    let accounts = vec![
        meta(*signer, true, true),
        meta(
            pool_address_for(&config.program_id, pool_id),
            false,
            deployed,
        ),
        meta(
            claim_address_for(&config.program_id, pool_id, nonce),
            false,
            true,
        ),
        meta(*stake_token, false, deployed),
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

/// Build an unsigned fulfill instruction for a decoded [`Pool`] and [`ClaimRecord`].
///
/// # Errors
///
/// Returns [`Error::ClaimAlreadyFulfilled`] if `claim_record.fulfilled` is `true`,
/// [`Error::ClaimPoolMismatch`] if `claim_record.pool_id != pool.id`, or propagates
/// errors from [`fulfill_sol_with_config`] / [`fulfill_token_with_config`].
pub fn fulfill_with_config(
    signer: &Pubkey,
    pool: &Pool,
    claim_record: &ClaimRecord,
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
    if pool.stake_token == NATIVE_SOL_MINT_KEY {
        fulfill_sol_with_config(
            signer,
            pool.id,
            claim_record.nonce,
            &claim_record.claimer,
            config,
        )
    } else {
        fulfill_token_with_config(
            signer,
            pool.id,
            claim_record.nonce,
            &pool.stake_token,
            &claim_record.claimer,
            config,
        )
    }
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
    if amount == 0 {
        return Err(Error::ZeroAmount);
    }
    reject_default_pubkey(destination, "destination")?;
    let pool = pool_address_for(&config.program_id, pool_id);
    let accounts = match config.idl_target {
        IdlTarget::Deployed => vec![
            meta(*manager, true, true),
            meta(pool, false, true),
            meta(*destination, false, true),
            meta(SYSTEM_PROGRAM_ID, false, false),
        ],
        IdlTarget::Latest => vec![
            meta(*manager, true, false),
            meta(pool, false, true),
            meta(*destination, false, true),
            meta(config.program_id, false, false),
        ],
    };
    let mut data = Vec::with_capacity(16);
    data.extend_from_slice(&WITHDRAW_SOL_DISC);
    data.extend_from_slice(&amount.to_le_bytes());
    Ok(Instruction {
        program_id: config.program_id,
        accounts,
        data,
    })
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
    if amount == 0 {
        return Err(Error::ZeroAmount);
    }
    reject_default_pubkey(token_mint, "token_mint")?;
    reject_native_sol_mint(token_mint, "token_mint")?;
    reject_default_pubkey(destination, "destination")?;
    let pool = pool_address_for(&config.program_id, pool_id);
    let deployed = matches!(config.idl_target, IdlTarget::Deployed);
    let mut accounts = Vec::with_capacity(if deployed { 9 } else { 10 });
    accounts.extend_from_slice(&[
        meta(*manager, true, true),
        meta(pool, false, false),
        meta(*token_mint, false, deployed),
        meta(*destination, false, false),
        meta(associated_token_address(&pool, token_mint), false, true),
        meta(
            associated_token_address(destination, token_mint),
            false,
            true,
        ),
        meta(ASSOCIATED_TOKEN_PROGRAM_ID, false, false),
        meta(TOKEN_PROGRAM_ID, false, false),
        meta(SYSTEM_PROGRAM_ID, false, false),
    ]);
    if !deployed {
        accounts.push(meta(config.program_id, false, false));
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

/// Build an unsigned `update_config` instruction (`IdlTarget::Latest` only).
///
/// # Errors
///
/// Returns [`Error::UnsupportedInstruction`] if `config.idl_target` is [`IdlTarget::Deployed`],
/// or [`Error::DefaultPubkey`] if `new_admin` is `Some(default_pubkey)`.
pub fn update_config_with_config(
    signer: &Pubkey,
    new_admin: Option<Pubkey>,
    allow_public_pool_creation: Option<bool>,
    config: &ClientConfig,
) -> Result<Instruction, Error> {
    if config.idl_target == IdlTarget::Deployed {
        return Err(Error::UnsupportedInstruction {
            name: "update_config".to_owned(),
            target: IdlTarget::Deployed,
        });
    }
    if let Some(admin) = new_admin {
        reject_default_pubkey(&admin, "new_admin")?;
    }
    let accounts = vec![
        meta(*signer, true, false),
        meta(global_address_for(&config.program_id), false, true),
    ];
    let capacity = 8
        + if new_admin.is_some() { 33 } else { 1 }
        + if allow_public_pool_creation.is_some() {
            2
        } else {
            1
        };
    let mut data = Vec::with_capacity(capacity);
    data.extend_from_slice(&UPDATE_CONFIG_DISC);
    push_option_pubkey(&mut data, new_admin);
    push_option_bool(&mut data, allow_public_pool_creation);
    Ok(Instruction {
        program_id: config.program_id,
        accounts,
        data,
    })
}

/// Build an unsigned `update_config` instruction targeting `IdlTarget::Latest`.
///
/// # Errors
///
/// See [`update_config_with_config`].
pub fn update_config(
    signer: &Pubkey,
    new_admin: Option<Pubkey>,
    allow_public_pool_creation: Option<bool>,
) -> Result<Instruction, Error> {
    update_config_with_config(
        signer,
        new_admin,
        allow_public_pool_creation,
        &ClientConfig::latest(),
    )
}

/// Build an unsigned `update_pool_manager` instruction (`IdlTarget::Latest` only).
///
/// # Errors
///
/// Returns [`Error::UnsupportedInstruction`] if `config.idl_target` is [`IdlTarget::Deployed`],
/// or [`Error::DefaultPubkey`] if `new_manager` is the default pubkey.
pub fn update_pool_manager_with_config(
    signer: &Pubkey,
    pool_id: u64,
    new_manager: &Pubkey,
    config: &ClientConfig,
) -> Result<Instruction, Error> {
    if config.idl_target == IdlTarget::Deployed {
        return Err(Error::UnsupportedInstruction {
            name: "update_pool_manager".to_owned(),
            target: IdlTarget::Deployed,
        });
    }
    reject_default_pubkey(new_manager, "new_manager")?;
    let accounts = vec![
        meta(*signer, true, false),
        meta(global_address_for(&config.program_id), false, false),
        meta(pool_address_for(&config.program_id, pool_id), false, true),
    ];
    let mut data = Vec::with_capacity(40);
    data.extend_from_slice(&UPDATE_POOL_MANAGER_DISC);
    data.extend_from_slice(&new_manager.0);
    Ok(Instruction {
        program_id: config.program_id,
        accounts,
        data,
    })
}

/// Build an unsigned `update_pool_manager` instruction targeting `IdlTarget::Latest`.
///
/// # Errors
///
/// See [`update_pool_manager_with_config`].
pub fn update_pool_manager(
    signer: &Pubkey,
    pool_id: u64,
    new_manager: &Pubkey,
) -> Result<Instruction, Error> {
    update_pool_manager_with_config(signer, pool_id, new_manager, &ClientConfig::latest())
}

/// Build an unsigned `set_pool_delegates` instruction (`IdlTarget::Latest` only).
///
/// # Errors
///
/// Returns [`Error::UnsupportedInstruction`] if `config.idl_target` is [`IdlTarget::Deployed`],
/// or [`Error::DefaultPubkey`] if `withdrawer` or `oracle` is `Some(default_pubkey)`.
pub fn set_pool_delegates_with_config(
    manager: &Pubkey,
    pool_id: u64,
    withdrawer: Option<Pubkey>,
    oracle: Option<Pubkey>,
    config: &ClientConfig,
) -> Result<Instruction, Error> {
    if config.idl_target == IdlTarget::Deployed {
        return Err(Error::UnsupportedInstruction {
            name: "set_pool_delegates".to_owned(),
            target: IdlTarget::Deployed,
        });
    }
    if let Some(w) = withdrawer {
        reject_default_pubkey(&w, "withdrawer")?;
    }
    if let Some(o) = oracle {
        reject_default_pubkey(&o, "oracle")?;
    }
    let accounts = vec![
        meta(*manager, true, true),
        meta(pool_address_for(&config.program_id, pool_id), false, false),
        meta(
            pool_delegates_address_for(&config.program_id, pool_id),
            false,
            true,
        ),
        meta(SYSTEM_PROGRAM_ID, false, false),
    ];
    let capacity =
        8 + if withdrawer.is_some() { 33 } else { 1 } + if oracle.is_some() { 33 } else { 1 };
    let mut data = Vec::with_capacity(capacity);
    data.extend_from_slice(&SET_POOL_DELEGATES_DISC);
    push_option_pubkey(&mut data, withdrawer);
    push_option_pubkey(&mut data, oracle);
    Ok(Instruction {
        program_id: config.program_id,
        accounts,
        data,
    })
}

/// Build an unsigned `set_pool_delegates` instruction targeting `IdlTarget::Latest`.
///
/// # Errors
///
/// See [`set_pool_delegates_with_config`].
pub fn set_pool_delegates(
    manager: &Pubkey,
    pool_id: u64,
    withdrawer: Option<Pubkey>,
    oracle: Option<Pubkey>,
) -> Result<Instruction, Error> {
    set_pool_delegates_with_config(manager, pool_id, withdrawer, oracle, &ClientConfig::latest())
}
