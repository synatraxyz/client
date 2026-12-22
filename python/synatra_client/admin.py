"""Full-IDL offline admin/manager/oracle/withdrawer instruction builders for the Synatra staking program.

Mirrors `synatra-client/admin` in JS: builds unsigned instructions with zero private keys
using `idl/deployed.json` (default) or `idl/latest.json` (for unreleased `main` changes).
"""

from typing import List, Optional, Union

from .client import (
    NATIVE_SOL_MINT,
    PROGRAM_ID,
    _ZERO_PUBKEY,
    AccountMeta,
    Instruction,
    Pubkey,
    _amount,
    _as_pubkey,
    _bool,
    _build_instruction,
    _reject_default,
    _reject_native_sol,
    _uint,
    claim_address,
    claim_v2_address,
    decode_account,
    get_associated_token_address,
    global_address,
    pool_address,
)

_U64_MAX = 2**64 - 1


def _optional_global_remaining(
    include_global: bool, _idl_target: str, program_id: Pubkey
) -> List[AccountMeta]:
    if not isinstance(include_global, bool):
        raise ValueError('include_global must be a bool')
    if not include_global:
        return []
    return [AccountMeta(global_address(program_id), False, False)]


def decode_global(
    data: Union[bytes, bytearray, memoryview], *, idl_target: str = 'deployed'
) -> dict:
    """Decode a Global account's raw bytes."""
    return decode_account('Global', data, idl_target=idl_target, surface='admin')


def initialize_instruction(
    signer: Union[Pubkey, str],
    admin: Union[Pubkey, str],
    count: int,
    allow_public_pool_creation: bool = False,
    *,
    idl_target: str = 'deployed',
    program_id: Pubkey = PROGRAM_ID,
) -> Instruction:
    """Build an unsigned `initialize` instruction."""
    admin_key = _reject_default(_as_pubkey(admin), 'admin')
    if _bool(allow_public_pool_creation):
        raise ValueError(
            'allow_public_pool_creation=True is no longer supported by the on-chain initialize instruction'
        )
    args = {'admin': admin_key, 'count': _uint(count)}
    return _build_instruction(
        'initialize',
        {
            'signer': _as_pubkey(signer),
            'global': global_address(program_id),
        },
        args,
        idl_target=idl_target,
        surface='admin',
        program_id=program_id,
    )


def create_pool_instruction(
    signer: Union[Pubkey, str],
    pool_id: int,
    manager: Union[Pubkey, str],
    oracle: Optional[Union[Pubkey, str]],
    stake_token: Union[Pubkey, str],
    receipt_token: Union[Pubkey, str],
    stake_rate: int,
    unstake_rate: int,
    receipt_max_supply: int,
    nonce: int = 0,
    *,
    withdrawer: Optional[Union[Pubkey, str]] = None,
    idl_target: str = 'deployed',
    program_id: Pubkey = PROGRAM_ID,
) -> Instruction:
    """Build an unsigned `create_pool` instruction."""
    manager_key = _reject_default(_as_pubkey(manager), 'manager')
    stake_key = _reject_default(_as_pubkey(stake_token), 'stake_token')
    receipt_key = _reject_default(_as_pubkey(receipt_token), 'receipt_token')
    parsed_nonce = _uint(nonce)

    if stake_key == receipt_key:
        raise ValueError('stake_token cannot equal receipt_token')
    if parsed_nonce == _U64_MAX:
        raise ValueError('nonce cannot be u64::MAX')
    opt_oracle = (
        _reject_default(_as_pubkey(oracle), 'oracle') if oracle is not None else None
    )
    opt_withdrawer = (
        _reject_default(_as_pubkey(withdrawer), 'withdrawer')
        if withdrawer is not None
        else None
    )
    args = {
        'manager': manager_key,
        'stake_token': stake_key,
        'stake_rate': _amount(stake_rate),
        'unstake_rate': _amount(unstake_rate),
        'receipt_max_supply': _uint(receipt_max_supply),
        'nonce': parsed_nonce,
        'oracle': opt_oracle,
        'withdrawer': opt_withdrawer,
    }

    remaining = (
        [AccountMeta(stake_key, False, False)]
        if idl_target == 'latest' and stake_key != NATIVE_SOL_MINT
        else None
    )

    return _build_instruction(
        'create_pool',
        {
            'signer': _as_pubkey(signer),
            'global': global_address(program_id),
            'pool': pool_address(pool_id, program_id),
            'receipt_token': receipt_key,
        },
        args,
        remaining_accounts=remaining,
        idl_target=idl_target,
        surface='admin',
        program_id=program_id,
    )


def set_rates_instruction(
    signer: Union[Pubkey, str],
    pool_id: int,
    stake_rate: int,
    unstake_rate: int,
    *,
    include_global: bool = False,
    idl_target: str = 'deployed',
    program_id: Pubkey = PROGRAM_ID,
) -> Instruction:
    """Build an unsigned `set_rates` instruction."""
    return _build_instruction(
        'set_rates',
        {
            'signer': _as_pubkey(signer),
            'pool': pool_address(pool_id, program_id),
        },
        {
            'stake_rate': _amount(stake_rate),
            'unstake_rate': _amount(unstake_rate),
        },
        remaining_accounts=_optional_global_remaining(include_global, idl_target, program_id),
        idl_target=idl_target,
        surface='admin',
        program_id=program_id,
    )


def update_limit_instruction(
    manager: Union[Pubkey, str],
    pool_id: int,
    new_limit: int,
    *,
    include_global: bool = False,
    idl_target: str = 'deployed',
    program_id: Pubkey = PROGRAM_ID,
) -> Instruction:
    """Build an unsigned `update_limit` instruction."""
    return _build_instruction(
        'update_limit',
        {
            'manager': _as_pubkey(manager),
            'pool': pool_address(pool_id, program_id),
        },
        {'new_limit': _uint(new_limit)},
        remaining_accounts=_optional_global_remaining(include_global, idl_target, program_id),
        idl_target=idl_target,
        surface='admin',
        program_id=program_id,
    )


def _resolve_claim_record_pubkey(
    pool_id: int,
    nonce: Optional[int],
    claimer: Pubkey,
    *,
    claim_record: Optional[Union[Pubkey, str]] = None,
    claim_seed: Optional[int] = None,
    program_id: Pubkey = PROGRAM_ID,
) -> Pubkey:
    target_count = (
        int(nonce is not None)
        + int(claim_record is not None)
        + int(claim_seed is not None)
    )
    if target_count != 1:
        raise ValueError('Specify exactly one of nonce, claim_seed, or claim_record')
    if claim_record is not None:
        return _reject_default(_as_pubkey(claim_record), 'claim_record')
    if claim_seed is not None:
        return claim_v2_address(pool_id, claimer, claim_seed, program_id)
    assert nonce is not None
    return claim_address(pool_id, nonce, program_id)


def fulfill_sol_instruction(
    signer: Union[Pubkey, str],
    pool_id: int,
    nonce: Optional[int],
    claimer: Union[Pubkey, str],
    *,
    claim_record: Optional[Union[Pubkey, str]] = None,
    claim_seed: Optional[int] = None,
    idl_target: str = 'deployed',
    program_id: Pubkey = PROGRAM_ID,
) -> Instruction:
    """Build an unsigned `fulfill_sol` instruction for a legacy nonce, v2 claim_seed, or explicit claim_record."""
    claimer_key = _reject_default(_as_pubkey(claimer), 'claimer')
    claim_key = _resolve_claim_record_pubkey(
        pool_id,
        nonce,
        claimer_key,
        claim_record=claim_record,
        claim_seed=claim_seed,
        program_id=program_id,
    )
    return _build_instruction(
        'fulfill_sol',
        {
            'signer': _as_pubkey(signer),
            'pool': pool_address(pool_id, program_id),
            'claim_record': claim_key,
            'claimer': claimer_key,
        },
        {},
        idl_target=idl_target,
        surface='admin',
        program_id=program_id,
    )


def fulfill_token_instruction(
    signer: Union[Pubkey, str],
    pool_id: int,
    nonce: Optional[int],
    stake_token: Union[Pubkey, str],
    claimer: Union[Pubkey, str],
    *,
    claim_record: Optional[Union[Pubkey, str]] = None,
    claim_seed: Optional[int] = None,
    idl_target: str = 'deployed',
    program_id: Pubkey = PROGRAM_ID,
) -> Instruction:
    """Build an unsigned `fulfill_token` instruction for a legacy nonce, v2 claim_seed, or explicit claim_record."""
    signer_key = _as_pubkey(signer)
    stake_mint = _reject_native_sol(
        _reject_default(_as_pubkey(stake_token), 'stake_token'),
        'stake_token',
    )
    claimer_key = _reject_default(_as_pubkey(claimer), 'claimer')
    claim_key = _resolve_claim_record_pubkey(
        pool_id,
        nonce,
        claimer_key,
        claim_record=claim_record,
        claim_seed=claim_seed,
        program_id=program_id,
    )
    return _build_instruction(
        'fulfill_token',
        {
            'signer': signer_key,
            'pool': pool_address(pool_id, program_id),
            'claim_record': claim_key,
            'stake_token': stake_mint,
            'claimer': claimer_key,
            'fulfiller_stake_ata': get_associated_token_address(signer_key, stake_mint),
            'claimer_stake_ata': get_associated_token_address(claimer_key, stake_mint),
        },
        {},
        idl_target=idl_target,
        surface='admin',
        program_id=program_id,
    )


def fulfill_instruction(
    signer: Union[Pubkey, str],
    pool: dict,
    claim_record: dict,
    *,
    claim_record_address: Optional[Union[Pubkey, str]] = None,
    claim_seed: Optional[int] = None,
    idl_target: str = 'deployed',
    program_id: Pubkey = PROGRAM_ID,
) -> Instruction:
    """Build an unsigned fulfill instruction, picking `fulfill_sol` or `fulfill_token`."""
    if claim_record_address is not None and claim_seed is not None:
        raise ValueError('Specify either claim_record_address or claim_seed, not both')
    if claim_record.get('fulfilled') is True:
        raise ValueError('claim record is already fulfilled')
    if 'pool_id' in claim_record and claim_record['pool_id'] is not None:
        if _uint(claim_record['pool_id']) != _uint(pool['id']):
            raise ValueError('claim record pool_id does not match pool id')
    if claim_seed is not None and 'nonce' in claim_record and claim_record['nonce'] is not None:
        if _uint(claim_record['nonce']) != _uint(claim_seed):
            raise ValueError('claim record nonce does not match claim_seed')
    nonce_arg = (
        None
        if (claim_record_address is not None or claim_seed is not None)
        else claim_record['nonce']
    )
    if _as_pubkey(pool['stake_token']) == NATIVE_SOL_MINT:
        return fulfill_sol_instruction(
            signer,
            pool['id'],
            nonce_arg,
            claim_record['claimer'],
            claim_record=claim_record_address,
            claim_seed=claim_seed,
            idl_target=idl_target,
            program_id=program_id,
        )
    return fulfill_token_instruction(
        signer,
        pool['id'],
        nonce_arg,
        pool['stake_token'],
        claim_record['claimer'],
        claim_record=claim_record_address,
        claim_seed=claim_seed,
        idl_target=idl_target,
        program_id=program_id,
    )


def withdraw_sol_instruction(
    manager: Union[Pubkey, str],
    pool_id: int,
    amount: int,
    destination: Union[Pubkey, str],
    *,
    include_global: bool = False,
    idl_target: str = 'deployed',
    program_id: Pubkey = PROGRAM_ID,
) -> Instruction:
    """Build an unsigned `withdraw_sol` instruction."""
    return _build_instruction(
        'withdraw_sol',
        {
            'manager': _as_pubkey(manager),
            'pool': pool_address(pool_id, program_id),
            'destination': _reject_default(_as_pubkey(destination), 'destination'),
        },
        {'amount': _amount(amount)},
        remaining_accounts=_optional_global_remaining(include_global, idl_target, program_id),
        idl_target=idl_target,
        surface='admin',
        program_id=program_id,
    )


def withdraw_token_instruction(
    manager: Union[Pubkey, str],
    pool_id: int,
    amount: int,
    token_mint: Union[Pubkey, str],
    destination: Union[Pubkey, str],
    *,
    include_global: bool = False,
    idl_target: str = 'deployed',
    program_id: Pubkey = PROGRAM_ID,
) -> Instruction:
    """Build an unsigned `withdraw_token` instruction."""
    pool = pool_address(pool_id, program_id)
    token = _reject_native_sol(
        _reject_default(_as_pubkey(token_mint), 'token_mint'),
        'token_mint',
    )
    dest = _reject_default(_as_pubkey(destination), 'destination')
    return _build_instruction(
        'withdraw_token',
        {
            'manager': _as_pubkey(manager),
            'pool': pool,
            'token': token,
            'destination': dest,
            'pool_ata': get_associated_token_address(pool, token),
            'destination_ata': get_associated_token_address(dest, token),
        },
        {'amount': _amount(amount)},
        remaining_accounts=_optional_global_remaining(include_global, idl_target, program_id),
        idl_target=idl_target,
        surface='admin',
        program_id=program_id,
    )


def withdraw_instruction(
    manager: Union[Pubkey, str],
    pool: dict,
    amount: int,
    destination: Union[Pubkey, str],
    *,
    include_global: bool = False,
    idl_target: str = 'deployed',
    program_id: Pubkey = PROGRAM_ID,
) -> Instruction:
    """Build an unsigned withdraw instruction, picking `withdraw_sol` or `withdraw_token`."""
    if _as_pubkey(pool['stake_token']) == NATIVE_SOL_MINT:
        return withdraw_sol_instruction(
            manager,
            pool['id'],
            amount,
            destination,
            include_global=include_global,
            idl_target=idl_target,
            program_id=program_id,
        )
    return withdraw_token_instruction(
        manager,
        pool['id'],
        amount,
        pool['stake_token'],
        destination,
        include_global=include_global,
        idl_target=idl_target,
        program_id=program_id,
    )


def update_admin_instruction(
    signer: Union[Pubkey, str],
    new_admin: Union[Pubkey, str],
    *,
    idl_target: str = 'deployed',
    program_id: Pubkey = PROGRAM_ID,
) -> Instruction:
    """Build an unsigned `update_admin` instruction."""
    admin_key = _reject_default(_as_pubkey(new_admin), 'new_admin')
    return _build_instruction(
        'update_admin',
        {
            'signer': _as_pubkey(signer),
            'global': global_address(program_id),
        },
        {'new_admin': admin_key},
        idl_target=idl_target,
        surface='admin',
        program_id=program_id,
    )


def update_manager_instruction(
    signer: Union[Pubkey, str],
    pool_id: int,
    new_manager: Union[Pubkey, str],
    *,
    idl_target: str = 'deployed',
    program_id: Pubkey = PROGRAM_ID,
) -> Instruction:
    """Build an unsigned `update_manager` instruction."""
    manager_key = _reject_default(_as_pubkey(new_manager), 'new_manager')
    return _build_instruction(
        'update_manager',
        {
            'signer': _as_pubkey(signer),
            'global': global_address(program_id),
            'pool': pool_address(pool_id, program_id),
        },
        {'new_manager': manager_key},
        idl_target=idl_target,
        surface='admin',
        program_id=program_id,
    )


def update_oracle_instruction(
    signer: Union[Pubkey, str],
    pool_id: int,
    new_oracle: Optional[Union[Pubkey, str]] = None,
    *,
    idl_target: str = 'deployed',
    program_id: Pubkey = PROGRAM_ID,
) -> Instruction:
    """Build an unsigned `update_oracle` instruction. Pass `None` to remove."""
    oracle_key = _as_pubkey(new_oracle) if new_oracle is not None else _ZERO_PUBKEY
    return _build_instruction(
        'update_oracle',
        {
            'signer': _as_pubkey(signer),
            'global': global_address(program_id),
            'pool': pool_address(pool_id, program_id),
        },
        {'new_oracle': oracle_key},
        idl_target=idl_target,
        surface='admin',
        program_id=program_id,
    )


def update_withdrawer_instruction(
    signer: Union[Pubkey, str],
    pool_id: int,
    new_withdrawer: Optional[Union[Pubkey, str]] = None,
    *,
    idl_target: str = 'deployed',
    program_id: Pubkey = PROGRAM_ID,
) -> Instruction:
    """Build an unsigned `update_withdrawer` instruction. Pass `None` to remove."""
    withdrawer_key = _as_pubkey(new_withdrawer) if new_withdrawer is not None else _ZERO_PUBKEY
    return _build_instruction(
        'update_withdrawer',
        {
            'signer': _as_pubkey(signer),
            'global': global_address(program_id),
            'pool': pool_address(pool_id, program_id),
        },
        {'new_withdrawer': withdrawer_key},
        idl_target=idl_target,
        surface='admin',
        program_id=program_id,
    )


def migrate_pool_instruction(
    signer: Union[Pubkey, str],
    pool_id: int,
    *,
    idl_target: str = 'deployed',
    program_id: Pubkey = PROGRAM_ID,
) -> Instruction:
    """Build an unsigned `migrate_pool` instruction."""
    return _build_instruction(
        'migrate_pool',
        {
            'signer': _as_pubkey(signer),
            'global': global_address(program_id),
            'pool': pool_address(pool_id, program_id),
        },
        {},
        idl_target=idl_target,
        surface='admin',
        program_id=program_id,
    )


def pause_instruction(
    signer: Union[Pubkey, str],
    pool_id: int,
    *,
    idl_target: str = 'latest',
    program_id: Pubkey = PROGRAM_ID,
) -> Instruction:
    """Build an unsigned `pause` instruction (`Active -> Paused`)."""
    return _build_instruction(
        'pause',
        {
            'signer': _as_pubkey(signer),
            'global': global_address(program_id),
            'pool': pool_address(pool_id, program_id),
        },
        {},
        idl_target=idl_target,
        surface='admin',
        program_id=program_id,
    )


def restart_instruction(
    signer: Union[Pubkey, str],
    pool_id: int,
    *,
    idl_target: str = 'latest',
    program_id: Pubkey = PROGRAM_ID,
) -> Instruction:
    """Build an unsigned `restart` instruction (`Paused -> Active`)."""
    return _build_instruction(
        'restart',
        {
            'signer': _as_pubkey(signer),
            'global': global_address(program_id),
            'pool': pool_address(pool_id, program_id),
        },
        {},
        idl_target=idl_target,
        surface='admin',
        program_id=program_id,
    )


def trigger_unwind_instruction(
    signer: Union[Pubkey, str],
    pool_id: int,
    *,
    include_global: bool = False,
    idl_target: str = 'latest',
    program_id: Pubkey = PROGRAM_ID,
) -> Instruction:
    """Build an unsigned `trigger_unwind` instruction (`Active|Paused -> Unwinding`)."""
    return _build_instruction(
        'trigger_unwind',
        {
            'signer': _as_pubkey(signer),
            'pool': pool_address(pool_id, program_id),
        },
        {},
        remaining_accounts=_optional_global_remaining(include_global, idl_target, program_id),
        idl_target=idl_target,
        surface='admin',
        program_id=program_id,
    )


def propose_admin_instruction(
    signer: Union[Pubkey, str],
    new_admin: Union[Pubkey, str],
    delay_secs: int,
    *,
    idl_target: str = 'latest',
    program_id: Pubkey = PROGRAM_ID,
) -> Instruction:
    """Build an unsigned `propose_admin` instruction."""
    admin_key = _reject_default(_as_pubkey(new_admin), 'new_admin')
    return _build_instruction(
        'propose_admin',
        {
            'signer': _as_pubkey(signer),
            'global': global_address(program_id),
        },
        {
            'new_admin': admin_key,
            'delay_secs': _uint(delay_secs),
        },
        idl_target=idl_target,
        surface='admin',
        program_id=program_id,
    )


def accept_admin_instruction(
    signer: Union[Pubkey, str],
    *,
    idl_target: str = 'latest',
    program_id: Pubkey = PROGRAM_ID,
) -> Instruction:
    """Build an unsigned `accept_admin` instruction."""
    return _build_instruction(
        'accept_admin',
        {
            'signer': _as_pubkey(signer),
            'global': global_address(program_id),
        },
        {},
        idl_target=idl_target,
        surface='admin',
        program_id=program_id,
    )


def cancel_admin_proposal_instruction(
    signer: Union[Pubkey, str],
    *,
    idl_target: str = 'latest',
    program_id: Pubkey = PROGRAM_ID,
) -> Instruction:
    """Build an unsigned `cancel_admin_proposal` instruction."""
    return _build_instruction(
        'cancel_admin_proposal',
        {
            'signer': _as_pubkey(signer),
            'global': global_address(program_id),
        },
        {},
        idl_target=idl_target,
        surface='admin',
        program_id=program_id,
    )


__all__ = [
    'accept_admin_instruction',
    'cancel_admin_proposal_instruction',
    'create_pool_instruction',
    'decode_global',
    'fulfill_instruction',
    'fulfill_sol_instruction',
    'fulfill_token_instruction',
    'initialize_instruction',
    'migrate_pool_instruction',
    'pause_instruction',
    'propose_admin_instruction',
    'restart_instruction',
    'set_rates_instruction',
    'trigger_unwind_instruction',
    'update_admin_instruction',
    'update_limit_instruction',
    'update_manager_instruction',
    'update_oracle_instruction',
    'update_withdrawer_instruction',
    'withdraw_instruction',
    'withdraw_sol_instruction',
    'withdraw_token_instruction',
]
