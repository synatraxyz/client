//! Full-IDL offline/unsigned admin, manager, oracle, and withdrawer instruction builders.
//!
//! Mirrors `synatra-client/admin` in JS and `synatra_client.admin` in Python.
//! Never holds keys or signs; emits unsigned [`Instruction`] structs for external
//! signers, operator tooling, or localnet/devnet tests.

use crate::{
    associated_token_address, claim_address_for, global_address_for, meta, pool_address_for,
    reject_default_pubkey, reject_native_sol_mint, ClaimRecord, ClientConfig, Error, Instruction,
    Pool, Pubkey, ASSOCIATED_TOKEN_PROGRAM_ID, NATIVE_SOL_MINT_KEY, SYSTEM_PROGRAM_ID,
    TOKEN_PROGRAM_ID, WRAPPED_SOL_MINT_KEY,
};

const INITIALIZE_DISC: [u8; 8] = [175, 175, 109, 31, 13, 152, 155, 237];
const CREATE_POOL_DISC: [u8; 8] = [233, 146, 209, 142, 207, 104, 64, 188];
const SET_RATES_DISC: [u8; 8] = [53, 124, 188, 253, 56, 211, 29, 2];
const SET_MAX_SUPPLY_DISC: [u8; 8] = [16, 207, 140, 77, 107, 20, 202, 158];
const FULFILL_SOL_DISC: [u8; 8] = [164, 135, 8, 46, 164, 192, 220, 22];
const FULFILL_TOKEN_DISC: [u8; 8] = [218, 198, 12, 160, 224, 222, 129, 123];
const WITHDRAW_SOL_DISC: [u8; 8] = [145, 131, 74, 136, 65, 137, 42, 38];
const WITHDRAW_TOKEN_DISC: [u8; 8] = [136, 235, 181, 5, 101, 109, 57, 81];
const SET_UNWIND_AUTHORITY_DISC: [u8; 8] = [14, 48, 228, 150, 152, 235, 3, 3];
const PROPOSE_ADMIN_DISC: [u8; 8] = [121, 214, 199, 212, 87, 39, 117, 234];
const ACCEPT_ADMIN_DISC: [u8; 8] = [112, 42, 45, 90, 116, 181, 13, 170];
const SET_MANAGER_DISC: [u8; 8] = [30, 197, 171, 92, 121, 184, 151, 165];
const SET_ORACLE_DISC: [u8; 8] = [186, 128, 81, 104, 74, 79, 18, 224];
const SET_WITHDRAWER_DISC: [u8; 8] = [153, 183, 217, 79, 222, 182, 73, 207];
const FREEZE_DISC: [u8; 8] = [255, 91, 207, 84, 251, 194, 254, 63];
const UNFREEZE_DISC: [u8; 8] = [133, 160, 68, 253, 80, 232, 218, 247];
const UNWIND_DISC: [u8; 8] = [66, 99, 1, 75, 47, 72, 63, 85];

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
/// [`Error::UnsupportedInstruction`] if `allow_public_pool_creation` is `true` or if `count != 0`.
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
    if count != 0 {
        return Err(Error::UnsupportedInstruction {
            name: "initialize(count != 0)".to_owned(),
            target: config.idl_target,
        });
    }
    reject_default_pubkey(admin, "admin")?;
    let accounts = vec![
        meta(*signer, true, true),
        meta(global_address_for(&config.program_id), false, true),
        meta(SYSTEM_PROGRAM_ID, false, false),
    ];
    let mut data = Vec::with_capacity(40);
    data.extend_from_slice(&INITIALIZE_DISC);
    data.extend_from_slice(&admin.0);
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
/// Pass `stake_token: NATIVE_SOL_MINT` for a native SOL pool (serialized as `None` for the
/// optional `stake_token` account).
///
/// # Errors
///
/// Returns [`Error::ZeroRate`] if either rate is zero, [`Error::DefaultPubkey`] if any supplied
/// role or mint is the default pubkey, [`Error::InvalidStakeToken`] if
/// `stake_token == receipt_token` or `stake_token == WRAPPED_SOL_MINT`,
/// [`Error::ClaimCounterExhausted`] if `nonce == u64::MAX`, or
/// [`Error::UnsupportedInstruction`] if `nonce != 0`.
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

    if params.stake_token == params.receipt_token || params.stake_token == WRAPPED_SOL_MINT_KEY {
        return Err(Error::InvalidStakeToken);
    }
    if params.nonce == u64::MAX {
        return Err(Error::ClaimCounterExhausted);
    }
    if params.nonce != 0 {
        return Err(Error::UnsupportedInstruction {
            name: "create_pool(nonce != 0)".to_owned(),
            target: config.idl_target,
        });
    }
    if let Some(oracle) = params.oracle {
        reject_default_pubkey(&oracle, "oracle")?;
    }
    if let Some(withdrawer) = params.withdrawer {
        reject_default_pubkey(&withdrawer, "withdrawer")?;
    }

    let cap = 8
        + 56
        + if params.oracle.is_some() { 33 } else { 1 }
        + if params.withdrawer.is_some() { 33 } else { 1 };
    let mut data = Vec::with_capacity(cap);
    data.extend_from_slice(&CREATE_POOL_DISC);
    data.extend_from_slice(&params.manager.0);
    data.extend_from_slice(&params.stake_rate.to_le_bytes());
    data.extend_from_slice(&params.unstake_rate.to_le_bytes());
    data.extend_from_slice(&params.receipt_max_supply.to_le_bytes());
    push_option_pubkey(&mut data, params.oracle);
    push_option_pubkey(&mut data, params.withdrawer);

    let stake_token_meta = if params.stake_token == NATIVE_SOL_MINT_KEY {
        meta(config.program_id, false, false)
    } else {
        meta(params.stake_token, false, false)
    };
    let accounts = vec![
        meta(*signer, true, true),
        meta(global_address_for(&config.program_id), false, true),
        meta(
            pool_address_for(&config.program_id, params.pool_id),
            false,
            true,
        ),
        stake_token_meta,
        meta(params.receipt_token, false, true),
        meta(TOKEN_PROGRAM_ID, false, false),
        meta(SYSTEM_PROGRAM_ID, false, false),
    ];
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
    let accounts = vec![
        meta(*signer, true, false),
        meta(global_address_for(&config.program_id), false, false),
        meta(pool_address_for(&config.program_id, pool_id), false, true),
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

/// Build an unsigned `set_max_supply` instruction with explicit config.
///
/// # Errors
///
/// Infallible for all valid [`Pubkey`] and `u64` inputs.
pub fn set_max_supply_with_config(
    signer: &Pubkey,
    pool_id: u64,
    new_max_supply: u64,
    config: &ClientConfig,
) -> Result<Instruction, Error> {
    let accounts = vec![
        meta(*signer, true, false),
        meta(global_address_for(&config.program_id), false, false),
        meta(pool_address_for(&config.program_id, pool_id), false, true),
    ];
    let mut data = Vec::with_capacity(16);
    data.extend_from_slice(&SET_MAX_SUPPLY_DISC);
    data.extend_from_slice(&new_max_supply.to_le_bytes());
    Ok(Instruction {
        program_id: config.program_id,
        accounts,
        data,
    })
}

/// Build an unsigned `set_max_supply` instruction targeting the deployed mainnet program.
///
/// # Errors
///
/// See [`set_max_supply_with_config`].
pub fn set_max_supply(
    signer: &Pubkey,
    pool_id: u64,
    new_max_supply: u64,
) -> Result<Instruction, Error> {
    set_max_supply_with_config(signer, pool_id, new_max_supply, &ClientConfig::deployed())
}

/// Build an unsigned `fulfill_sol` instruction with explicit `from_treasury` flag and config.
///
/// # Errors
///
/// Returns [`Error::DefaultPubkey`] if `claimer` is the default pubkey.
pub fn fulfill_sol_from_treasury_with_config(
    signer: &Pubkey,
    pool_id: u64,
    nonce: u64,
    claimer: &Pubkey,
    from_treasury: bool,
    config: &ClientConfig,
) -> Result<Instruction, Error> {
    reject_default_pubkey(claimer, "claimer")?;
    let pool = pool_address_for(&config.program_id, pool_id);
    let claim_record = claim_address_for(&config.program_id, pool_id, nonce);
    let accounts = vec![
        meta(*signer, true, true),
        meta(global_address_for(&config.program_id), false, false),
        meta(pool, false, true),
        meta(claim_record, false, true),
        meta(*claimer, false, true),
        meta(SYSTEM_PROGRAM_ID, false, false),
    ];
    let mut data = Vec::with_capacity(9);
    data.extend_from_slice(&FULFILL_SOL_DISC);
    data.push(u8::from(from_treasury));
    Ok(Instruction {
        program_id: config.program_id,
        accounts,
        data,
    })
}

/// Build an unsigned `fulfill_sol` instruction (`from_treasury = false`) with explicit config.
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
    fulfill_sol_from_treasury_with_config(signer, pool_id, nonce, claimer, false, config)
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

/// Build an unsigned `fulfill_token` instruction with explicit `from_treasury` flag and config.
///
/// # Errors
///
/// Returns [`Error::DefaultPubkey`] if `stake_token` or `claimer` is the default pubkey, or
/// [`Error::PoolTypeMismatch`] if `stake_token` is [`crate::NATIVE_SOL_MINT`].
pub fn fulfill_token_from_treasury_with_config(
    signer: &Pubkey,
    pool_id: u64,
    nonce: u64,
    stake_token: &Pubkey,
    claimer: &Pubkey,
    from_treasury: bool,
    config: &ClientConfig,
) -> Result<Instruction, Error> {
    reject_default_pubkey(stake_token, "stake_token")?;
    reject_native_sol_mint(stake_token, "stake_token")?;
    reject_default_pubkey(claimer, "claimer")?;
    let pool = pool_address_for(&config.program_id, pool_id);
    let claim_record = claim_address_for(&config.program_id, pool_id, nonce);
    let claimer_ata = associated_token_address(claimer, stake_token);
    let source_owner = if from_treasury { &pool } else { signer };
    let accounts = vec![
        meta(*signer, true, true),
        meta(global_address_for(&config.program_id), false, false),
        meta(pool, false, false),
        meta(claim_record, false, true),
        meta(*stake_token, false, false),
        meta(*claimer, false, false),
        meta(
            associated_token_address(source_owner, stake_token),
            false,
            true,
        ),
        meta(claimer_ata, false, true),
        meta(ASSOCIATED_TOKEN_PROGRAM_ID, false, false),
        meta(TOKEN_PROGRAM_ID, false, false),
        meta(SYSTEM_PROGRAM_ID, false, false),
    ];
    let mut data = Vec::with_capacity(9);
    data.extend_from_slice(&FULFILL_TOKEN_DISC);
    data.push(u8::from(from_treasury));
    Ok(Instruction {
        program_id: config.program_id,
        accounts,
        data,
    })
}

/// Build an unsigned `fulfill_token` instruction (`from_treasury = false`) with explicit config.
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
    fulfill_token_from_treasury_with_config(
        signer,
        pool_id,
        nonce,
        stake_token,
        claimer,
        false,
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

/// Build an unsigned fulfill instruction for a decoded [`Pool`] and [`ClaimRecord`] with explicit
/// `from_treasury` flag and config.
///
/// # Errors
///
/// Returns [`Error::ClaimAlreadyFulfilled`] if `claim_record.fulfilled` is `true`,
/// [`Error::ClaimPoolMismatch`] if `claim_record.pool_id != pool.id`, or propagates errors from
/// [`fulfill_sol_from_treasury_with_config`] / [`fulfill_token_from_treasury_with_config`].
pub fn fulfill_from_treasury_with_config(
    signer: &Pubkey,
    pool: &Pool,
    claim_record: &ClaimRecord,
    from_treasury: bool,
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
        fulfill_sol_from_treasury_with_config(
            signer,
            pool.id,
            claim_record.nonce,
            &claim_record.claimer,
            from_treasury,
            config,
        )
    } else {
        fulfill_token_from_treasury_with_config(
            signer,
            pool.id,
            claim_record.nonce,
            &pool.stake_token,
            &claim_record.claimer,
            from_treasury,
            config,
        )
    }
}

/// Build an unsigned fulfill instruction (`from_treasury = false`) for a decoded [`Pool`] and
/// [`ClaimRecord`].
///
/// # Errors
///
/// See [`fulfill_from_treasury_with_config`].
pub fn fulfill_with_config(
    signer: &Pubkey,
    pool: &Pool,
    claim_record: &ClaimRecord,
    config: &ClientConfig,
) -> Result<Instruction, Error> {
    fulfill_from_treasury_with_config(signer, pool, claim_record, false, config)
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
    let accounts = vec![
        meta(*manager, true, false),
        meta(global_address_for(&config.program_id), false, false),
        meta(pool_address_for(&config.program_id, pool_id), false, true),
        meta(*destination, false, true),
    ];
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
    let pool_ata = associated_token_address(&pool, token_mint);
    let destination_ata = associated_token_address(destination, token_mint);
    let accounts = vec![
        meta(*manager, true, true),
        meta(global_address_for(&config.program_id), false, false),
        meta(pool, false, false),
        meta(*token_mint, false, false),
        meta(*destination, false, false),
        meta(pool_ata, false, true),
        meta(destination_ata, false, true),
        meta(ASSOCIATED_TOKEN_PROGRAM_ID, false, false),
        meta(TOKEN_PROGRAM_ID, false, false),
        meta(SYSTEM_PROGRAM_ID, false, false),
    ];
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

/// Build an unsigned `set_unwind_authority` instruction with explicit config.
///
/// # Errors
///
/// Returns [`Error::DefaultPubkey`] if `unwind_authority` is the default pubkey.
pub fn set_unwind_authority_with_config(
    signer: &Pubkey,
    unwind_authority: &Pubkey,
    config: &ClientConfig,
) -> Result<Instruction, Error> {
    reject_default_pubkey(unwind_authority, "unwind_authority")?;
    let accounts = vec![
        meta(*signer, true, false),
        meta(global_address_for(&config.program_id), false, true),
    ];
    let mut data = Vec::with_capacity(40);
    data.extend_from_slice(&SET_UNWIND_AUTHORITY_DISC);
    data.extend_from_slice(&unwind_authority.0);
    Ok(Instruction {
        program_id: config.program_id,
        accounts,
        data,
    })
}

/// Build an unsigned `set_unwind_authority` instruction targeting the deployed mainnet program.
///
/// # Errors
///
/// See [`set_unwind_authority_with_config`].
pub fn set_unwind_authority(
    signer: &Pubkey,
    unwind_authority: &Pubkey,
) -> Result<Instruction, Error> {
    set_unwind_authority_with_config(signer, unwind_authority, &ClientConfig::deployed())
}

/// Build an unsigned `propose_admin` instruction with explicit config.
///
/// Pass `None` to cancel a pending admin handoff.
///
/// # Errors
///
/// Returns [`Error::DefaultPubkey`] if `new_admin` is `Some` with the default pubkey.
pub fn propose_admin_with_config(
    signer: &Pubkey,
    new_admin: Option<&Pubkey>,
    config: &ClientConfig,
) -> Result<Instruction, Error> {
    if let Some(pk) = new_admin {
        reject_default_pubkey(pk, "new_admin")?;
    }
    let accounts = vec![
        meta(*signer, true, false),
        meta(global_address_for(&config.program_id), false, true),
    ];
    let mut data = Vec::with_capacity(if new_admin.is_some() { 41 } else { 9 });
    data.extend_from_slice(&PROPOSE_ADMIN_DISC);
    push_option_pubkey(&mut data, new_admin.copied());
    Ok(Instruction {
        program_id: config.program_id,
        accounts,
        data,
    })
}

/// Build an unsigned `propose_admin` instruction targeting the deployed mainnet program.
///
/// # Errors
///
/// See [`propose_admin_with_config`].
pub fn propose_admin(signer: &Pubkey, new_admin: Option<&Pubkey>) -> Result<Instruction, Error> {
    propose_admin_with_config(signer, new_admin, &ClientConfig::deployed())
}

/// Build an unsigned `accept_admin` instruction with explicit config.
///
/// # Errors
///
/// Infallible for all valid [`Pubkey`] inputs.
pub fn accept_admin_with_config(
    signer: &Pubkey,
    config: &ClientConfig,
) -> Result<Instruction, Error> {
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

/// Build an unsigned `accept_admin` instruction targeting the deployed mainnet program.
///
/// # Errors
///
/// See [`accept_admin_with_config`].
pub fn accept_admin(signer: &Pubkey) -> Result<Instruction, Error> {
    accept_admin_with_config(signer, &ClientConfig::deployed())
}

/// Build an unsigned `set_manager` instruction with explicit config.
///
/// # Errors
///
/// Returns [`Error::DefaultPubkey`] if `new_manager` is the default pubkey.
pub fn set_manager_with_config(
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
    data.extend_from_slice(&SET_MANAGER_DISC);
    data.extend_from_slice(&new_manager.0);
    Ok(Instruction {
        program_id: config.program_id,
        accounts,
        data,
    })
}

/// Build an unsigned `set_manager` instruction targeting the deployed mainnet program.
///
/// # Errors
///
/// See [`set_manager_with_config`].
pub fn set_manager(
    signer: &Pubkey,
    pool_id: u64,
    new_manager: &Pubkey,
) -> Result<Instruction, Error> {
    set_manager_with_config(signer, pool_id, new_manager, &ClientConfig::deployed())
}

/// Build an unsigned `set_oracle` instruction with explicit config.
///
/// Pass `None` to clear the pool's oracle.
///
/// # Errors
///
/// Returns [`Error::DefaultPubkey`] if `new_oracle` is `Some` with the default pubkey.
pub fn set_oracle_with_config(
    signer: &Pubkey,
    pool_id: u64,
    new_oracle: Option<&Pubkey>,
    config: &ClientConfig,
) -> Result<Instruction, Error> {
    if let Some(pk) = new_oracle {
        reject_default_pubkey(pk, "new_oracle")?;
    }
    let accounts = vec![
        meta(*signer, true, false),
        meta(global_address_for(&config.program_id), false, false),
        meta(pool_address_for(&config.program_id, pool_id), false, true),
    ];
    let mut data = Vec::with_capacity(if new_oracle.is_some() { 41 } else { 9 });
    data.extend_from_slice(&SET_ORACLE_DISC);
    push_option_pubkey(&mut data, new_oracle.copied());
    Ok(Instruction {
        program_id: config.program_id,
        accounts,
        data,
    })
}

/// Build an unsigned `set_oracle` instruction targeting the deployed mainnet program.
///
/// # Errors
///
/// See [`set_oracle_with_config`].
pub fn set_oracle(
    signer: &Pubkey,
    pool_id: u64,
    new_oracle: Option<&Pubkey>,
) -> Result<Instruction, Error> {
    set_oracle_with_config(signer, pool_id, new_oracle, &ClientConfig::deployed())
}

/// Build an unsigned `set_withdrawer` instruction with explicit config.
///
/// Pass `None` to clear the pool's withdrawer.
///
/// # Errors
///
/// Returns [`Error::DefaultPubkey`] if `new_withdrawer` is `Some` with the default pubkey.
pub fn set_withdrawer_with_config(
    signer: &Pubkey,
    pool_id: u64,
    new_withdrawer: Option<&Pubkey>,
    config: &ClientConfig,
) -> Result<Instruction, Error> {
    if let Some(pk) = new_withdrawer {
        reject_default_pubkey(pk, "new_withdrawer")?;
    }
    let accounts = vec![
        meta(*signer, true, false),
        meta(global_address_for(&config.program_id), false, false),
        meta(pool_address_for(&config.program_id, pool_id), false, true),
    ];
    let mut data = Vec::with_capacity(if new_withdrawer.is_some() { 41 } else { 9 });
    data.extend_from_slice(&SET_WITHDRAWER_DISC);
    push_option_pubkey(&mut data, new_withdrawer.copied());
    Ok(Instruction {
        program_id: config.program_id,
        accounts,
        data,
    })
}

/// Build an unsigned `set_withdrawer` instruction targeting the deployed mainnet program.
///
/// # Errors
///
/// See [`set_withdrawer_with_config`].
pub fn set_withdrawer(
    signer: &Pubkey,
    pool_id: u64,
    new_withdrawer: Option<&Pubkey>,
) -> Result<Instruction, Error> {
    set_withdrawer_with_config(signer, pool_id, new_withdrawer, &ClientConfig::deployed())
}

fn optional_pool_meta(pool_id: Option<u64>, config: &ClientConfig) -> crate::AccountMeta {
    match pool_id {
        Some(id) => meta(pool_address_for(&config.program_id, id), false, true),
        None => meta(config.program_id, false, false),
    }
}

/// Build an unsigned `freeze` instruction (`Some(pool_id)` for a single pool, `None` for
/// protocol-wide freeze) with explicit config.
///
/// # Errors
///
/// Infallible for all valid [`Pubkey`] and `Option<u64>` inputs.
pub fn freeze_with_config(
    signer: &Pubkey,
    pool_id: Option<u64>,
    config: &ClientConfig,
) -> Result<Instruction, Error> {
    let accounts = vec![
        meta(*signer, true, false),
        meta(global_address_for(&config.program_id), false, true),
        optional_pool_meta(pool_id, config),
    ];
    Ok(Instruction {
        program_id: config.program_id,
        accounts,
        data: FREEZE_DISC.to_vec(),
    })
}

/// Build an unsigned `freeze` instruction targeting the deployed mainnet program.
///
/// # Errors
///
/// See [`freeze_with_config`].
pub fn freeze(signer: &Pubkey, pool_id: Option<u64>) -> Result<Instruction, Error> {
    freeze_with_config(signer, pool_id, &ClientConfig::deployed())
}

/// Build an unsigned `unfreeze` instruction (`Some(pool_id)` for a single pool, `None` for
/// protocol-wide unfreeze) with explicit config.
///
/// # Errors
///
/// Infallible for all valid [`Pubkey`] and `Option<u64>` inputs.
pub fn unfreeze_with_config(
    signer: &Pubkey,
    pool_id: Option<u64>,
    config: &ClientConfig,
) -> Result<Instruction, Error> {
    let accounts = vec![
        meta(*signer, true, false),
        meta(global_address_for(&config.program_id), false, true),
        optional_pool_meta(pool_id, config),
    ];
    Ok(Instruction {
        program_id: config.program_id,
        accounts,
        data: UNFREEZE_DISC.to_vec(),
    })
}

/// Build an unsigned `unfreeze` instruction targeting the deployed mainnet program.
///
/// # Errors
///
/// See [`unfreeze_with_config`].
pub fn unfreeze(signer: &Pubkey, pool_id: Option<u64>) -> Result<Instruction, Error> {
    unfreeze_with_config(signer, pool_id, &ClientConfig::deployed())
}

/// Build an unsigned `unwind` instruction with explicit config.
///
/// # Errors
///
/// Infallible for all valid [`Pubkey`] inputs.
pub fn unwind_with_config(signer: &Pubkey, config: &ClientConfig) -> Result<Instruction, Error> {
    let accounts = vec![
        meta(*signer, true, false),
        meta(global_address_for(&config.program_id), false, true),
    ];
    Ok(Instruction {
        program_id: config.program_id,
        accounts,
        data: UNWIND_DISC.to_vec(),
    })
}

/// Build an unsigned `unwind` instruction targeting the deployed mainnet program.
///
/// # Errors
///
/// See [`unwind_with_config`].
pub fn unwind(signer: &Pubkey) -> Result<Instruction, Error> {
    unwind_with_config(signer, &ClientConfig::deployed())
}
