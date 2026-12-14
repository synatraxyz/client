"""Full-IDL offline admin/manager/oracle/withdrawer instruction builders for the Synatra staking program.

Mirrors `synatra-client/admin` in JS: builds unsigned instructions with zero private keys
using `idl/deployed.json` (default) or `idl/latest.json` (for undeployed `main` instructions
such as `update_admin`, `update_manager`, `update_oracle`, `update_withdrawer`, and `migrate_pool`).
"""

from typing import List, Optional, Union

from .client import (
    NATIVE_SOL_MINT,
    PROGRAM_ID,
    AccountMeta,
    Instruction,
    Pubkey,
    _amount,
    _as_pubkey,
    _bool,
    _build_instruction,
    _uint,
    claim_address,
    decode_account,
    get_associated_token_address,
    global_address,
    pool_address,
)

_ZERO_PUBKEY = Pubkey(b'\x00' * 32)
_U64_MAX = 2**64 - 1


def _reject_default(key: Pubkey, field: str) -> Pubkey:
    if key == _ZERO_PUBKEY:
        raise ValueError(f'{field} cannot be the default public key')
    return key


def _optional_global_remaining(
    include_global: bool, idl_target: str, program_id: Pubkey
) -> List[AccountMeta]:
    if not isinstance(include_global, bool):
        raise ValueError('include_global must be a bool')
    if not include_global:
        return []
    if idl_target == 'deployed':
        raise ValueError(
            'include_global is not supported on IDL target "deployed"; pass idl_target="latest"'
        )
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
    flag = _bool(allow_public_pool_creation)
    args = {'admin': admin_key, 'count': _uint(count)}
    if idl_target == 'deployed':
        args['allow_public_pool_creation'] = flag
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

    if idl_target == 'deployed':
        if withdrawer is not None:
            raise ValueError(
                'withdrawer is not supported on IDL target "deployed"; pass idl_target="latest"'
            )
        if oracle is None:
            raise ValueError('oracle is required on IDL target "deployed"')
        oracle_key = _reject_default(_as_pubkey(oracle), 'oracle')
        args = {
            'manager': manager_key,
            'oracle': oracle_key,
            'stake_token': stake_key,
            'stake_rate': _amount(stake_rate),
            'unstake_rate': _amount(unstake_rate),
            'receipt_max_supply': _uint(receipt_max_supply),
            'nonce': parsed_nonce,
        }
    else:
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

    return _build_instruction(
        'create_pool',
        {
            'signer': _as_pubkey(signer),
            'global': global_address(program_id),
            'pool': pool_address(pool_id, program_id),
            'receipt_token': receipt_key,
        },
        args,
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


def fulfill_sol_instruction(
    signer: Union[Pubkey, str],
    pool_id: int,
    nonce: int,
    claimer: Union[Pubkey, str],
    *,
    idl_target: str = 'deployed',
    program_id: Pubkey = PROGRAM_ID,
) -> Instruction:
    """Build an unsigned `fulfill_sol` instruction."""
    return _build_instruction(
        'fulfill_sol',
        {
            'signer': _as_pubkey(signer),
            'pool': pool_address(pool_id, program_id),
            'claim_record': claim_address(pool_id, nonce, program_id),
            'claimer': _reject_default(_as_pubkey(claimer), 'claimer'),
        },
        {},
        idl_target=idl_target,
        surface='admin',
        program_id=program_id,
    )


def fulfill_token_instruction(
    signer: Union[Pubkey, str],
    pool_id: int,
    nonce: int,
    stake_token: Union[Pubkey, str],
    claimer: Union[Pubkey, str],
    *,
    idl_target: str = 'deployed',
    program_id: Pubkey = PROGRAM_ID,
) -> Instruction:
    """Build an unsigned `fulfill_token` instruction."""
    signer_key = _as_pubkey(signer)
    stake_mint = _reject_default(_as_pubkey(stake_token), 'stake_token')
    claimer_key = _reject_default(_as_pubkey(claimer), 'claimer')
    return _build_instruction(
        'fulfill_token',
        {
            'signer': signer_key,
            'pool': pool_address(pool_id, program_id),
            'claim_record': claim_address(pool_id, nonce, program_id),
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
    idl_target: str = 'deployed',
    program_id: Pubkey = PROGRAM_ID,
) -> Instruction:
    """Build an unsigned fulfill instruction, picking `fulfill_sol` or `fulfill_token`."""
    if claim_record.get('fulfilled') is True:
        raise ValueError('claim record is already fulfilled')
    if 'pool_id' in claim_record and claim_record['pool_id'] is not None:
        if _uint(claim_record['pool_id']) != _uint(pool['id']):
            raise ValueError('claim record pool_id does not match pool id')
    if _as_pubkey(pool['stake_token']) == NATIVE_SOL_MINT:
        return fulfill_sol_instruction(
            signer,
            pool['id'],
            claim_record['nonce'],
            claim_record['claimer'],
            idl_target=idl_target,
            program_id=program_id,
        )
    return fulfill_token_instruction(
        signer,
        pool['id'],
        claim_record['nonce'],
        pool['stake_token'],
        claim_record['claimer'],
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
    token = _reject_default(_as_pubkey(token_mint), 'token_mint')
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
    idl_target: str = 'latest',
    program_id: Pubkey = PROGRAM_ID,
) -> Instruction:
    """Build an unsigned `update_admin` instruction (`latest` IDL target only)."""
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
    idl_target: str = 'latest',
    program_id: Pubkey = PROGRAM_ID,
) -> Instruction:
    """Build an unsigned `update_manager` instruction (`latest` IDL target only)."""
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
    idl_target: str = 'latest',
    program_id: Pubkey = PROGRAM_ID,
) -> Instruction:
    """Build an unsigned `update_oracle` instruction (`latest` IDL target only). Pass `None` to remove."""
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
    idl_target: str = 'latest',
    program_id: Pubkey = PROGRAM_ID,
) -> Instruction:
    """Build an unsigned `update_withdrawer` instruction (`latest` IDL target only). Pass `None` to remove."""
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
    idl_target: str = 'latest',
    program_id: Pubkey = PROGRAM_ID,
) -> Instruction:
    """Build an unsigned `migrate_pool` instruction (`latest` IDL target only)."""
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


__all__ = [
    'create_pool_instruction',
    'decode_global',
    'fulfill_instruction',
    'fulfill_sol_instruction',
    'fulfill_token_instruction',
    'initialize_instruction',
    'migrate_pool_instruction',
    'set_rates_instruction',
    'update_admin_instruction',
    'update_limit_instruction',
    'update_manager_instruction',
    'update_oracle_instruction',
    'update_withdrawer_instruction',
    'withdraw_instruction',
    'withdraw_sol_instruction',
    'withdraw_token_instruction',
]
