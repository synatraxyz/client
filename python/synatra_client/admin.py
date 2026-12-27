"""Full-IDL offline admin/manager/oracle/withdrawer instruction builders for the Synatra staking program.

Mirrors `synatra-client/admin` in JS: builds unsigned instructions with zero private keys
using `idl/deployed.json` (default) or `idl/latest.json`.
"""

from typing import Optional, Union

from .client import (
    NATIVE_SOL_MINT,
    PROGRAM_ID,
    WRAPPED_SOL_MINT,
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
    decode_account,
    get_associated_token_address,
    global_address,
    pool_address,
)

_U64_MAX = 2**64 - 1


def decode_global(
    data: Union[bytes, bytearray, memoryview], *, idl_target: str = 'deployed'
) -> dict:
    """Decode a Global account's raw bytes."""
    return decode_account('Global', data, idl_target=idl_target, surface='admin')


def initialize_instruction(
    signer: Union[Pubkey, str],
    admin: Union[Pubkey, str],
    count: int = 0,
    allow_public_pool_creation: bool = False,
    *,
    idl_target: str = 'deployed',
    program_id: Pubkey = PROGRAM_ID,
) -> Instruction:
    """Build an unsigned `initialize` instruction."""
    admin_key = _reject_default(_as_pubkey(admin), 'admin')
    parsed_count = _uint(count)
    if _bool(allow_public_pool_creation):
        raise ValueError(
            'allow_public_pool_creation=True is no longer supported by the on-chain initialize instruction'
        )
    if parsed_count != 0:
        raise ValueError('count is not supported (on-chain count starts at 0)')
    return _build_instruction(
        'initialize',
        {
            'signer': _as_pubkey(signer),
            'global': global_address(program_id),
        },
        {'admin': admin_key},
        idl_target=idl_target,
        surface='admin',
        program_id=program_id,
    )


def create_pool_instruction(
    signer: Union[Pubkey, str],
    pool_id: int,
    manager: Union[Pubkey, str],
    oracle: Optional[Union[Pubkey, str]],
    stake_token: Optional[Union[Pubkey, str]],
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
    receipt_key = _reject_default(_as_pubkey(receipt_token), 'receipt_token')
    parsed_nonce = _uint(nonce)

    if stake_token is None:
        stake_key = NATIVE_SOL_MINT
        stake_account: Optional[Pubkey] = None
    else:
        stake_key = _reject_default(_as_pubkey(stake_token), 'stake_token')
        if stake_key == WRAPPED_SOL_MINT:
            raise ValueError(
                'stake_token cannot be WRAPPED_SOL_MINT; pass NATIVE_SOL_MINT or None for native SOL pools'
            )
        stake_account = None if stake_key == NATIVE_SOL_MINT else stake_key

    if stake_key == receipt_key:
        raise ValueError('stake_token cannot equal receipt_token')
    if parsed_nonce == _U64_MAX:
        raise ValueError('nonce cannot be u64::MAX')
    if parsed_nonce != 0:
        raise ValueError('nonce is not supported (new pools always start at nonce 0)')
    opt_oracle = (
        _reject_default(_as_pubkey(oracle), 'oracle') if oracle is not None else None
    )
    opt_withdrawer = (
        _reject_default(_as_pubkey(withdrawer), 'withdrawer')
        if withdrawer is not None
        else None
    )

    return _build_instruction(
        'create_pool',
        {
            'signer': _as_pubkey(signer),
            'global': global_address(program_id),
            'pool': pool_address(pool_id, program_id),
            'stake_token': stake_account,
            'receipt_token': receipt_key,
        },
        {
            'manager': manager_key,
            'stake_rate': _amount(stake_rate),
            'unstake_rate': _amount(unstake_rate),
            'receipt_max_supply': _uint(receipt_max_supply),
            'oracle': opt_oracle,
            'withdrawer': opt_withdrawer,
        },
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
    idl_target: str = 'deployed',
    program_id: Pubkey = PROGRAM_ID,
) -> Instruction:
    """Build an unsigned `set_rates` instruction."""
    return _build_instruction(
        'set_rates',
        {
            'signer': _as_pubkey(signer),
            'global': global_address(program_id),
            'pool': pool_address(pool_id, program_id),
        },
        {
            'stake_rate': _amount(stake_rate),
            'unstake_rate': _amount(unstake_rate),
        },
        idl_target=idl_target,
        surface='admin',
        program_id=program_id,
    )


def set_max_supply_instruction(
    signer: Union[Pubkey, str],
    pool_id: int,
    new_max_supply: int,
    *,
    idl_target: str = 'deployed',
    program_id: Pubkey = PROGRAM_ID,
) -> Instruction:
    """Build an unsigned `set_max_supply` instruction."""
    return _build_instruction(
        'set_max_supply',
        {
            'signer': _as_pubkey(signer),
            'global': global_address(program_id),
            'pool': pool_address(pool_id, program_id),
        },
        {'new_max_supply': _uint(new_max_supply)},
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
    from_treasury: bool = False,
    idl_target: str = 'deployed',
    program_id: Pubkey = PROGRAM_ID,
) -> Instruction:
    """Build an unsigned `fulfill_sol` instruction."""
    use_treasury = _bool(from_treasury)
    return _build_instruction(
        'fulfill_sol',
        {
            'signer': _as_pubkey(signer),
            'global': global_address(program_id),
            'pool': pool_address(pool_id, program_id),
            'claim_record': claim_address(pool_id, nonce, program_id),
            'claimer': _reject_default(_as_pubkey(claimer), 'claimer'),
        },
        {'from_treasury': use_treasury},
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
    from_treasury: bool = False,
    idl_target: str = 'deployed',
    program_id: Pubkey = PROGRAM_ID,
) -> Instruction:
    """Build an unsigned `fulfill_token` instruction."""
    use_treasury = _bool(from_treasury)
    signer_key = _as_pubkey(signer)
    stake_mint = _reject_native_sol(
        _reject_default(_as_pubkey(stake_token), 'stake_token'),
        'stake_token',
    )
    claimer_key = _reject_default(_as_pubkey(claimer), 'claimer')
    pool_key = pool_address(pool_id, program_id)
    source_owner = pool_key if use_treasury else signer_key
    return _build_instruction(
        'fulfill_token',
        {
            'signer': signer_key,
            'global': global_address(program_id),
            'pool': pool_key,
            'claim_record': claim_address(pool_id, nonce, program_id),
            'stake_token': stake_mint,
            'claimer': claimer_key,
            'source_stake_ata': get_associated_token_address(source_owner, stake_mint),
            'claimer_stake_ata': get_associated_token_address(claimer_key, stake_mint),
        },
        {'from_treasury': use_treasury},
        idl_target=idl_target,
        surface='admin',
        program_id=program_id,
    )


def fulfill_instruction(
    signer: Union[Pubkey, str],
    pool: dict,
    claim_record: dict,
    *,
    from_treasury: bool = False,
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
            from_treasury=from_treasury,
            idl_target=idl_target,
            program_id=program_id,
        )
    return fulfill_token_instruction(
        signer,
        pool['id'],
        claim_record['nonce'],
        pool['stake_token'],
        claim_record['claimer'],
        from_treasury=from_treasury,
        idl_target=idl_target,
        program_id=program_id,
    )


def withdraw_sol_instruction(
    manager: Union[Pubkey, str],
    pool_id: int,
    amount: int,
    destination: Union[Pubkey, str],
    *,
    idl_target: str = 'deployed',
    program_id: Pubkey = PROGRAM_ID,
) -> Instruction:
    """Build an unsigned `withdraw_sol` instruction."""
    manager_key = _as_pubkey(manager)
    return _build_instruction(
        'withdraw_sol',
        {
            'signer': manager_key,
            'global': global_address(program_id),
            'pool': pool_address(pool_id, program_id),
            'destination': _reject_default(_as_pubkey(destination), 'destination'),
        },
        {'amount': _amount(amount)},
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
    idl_target: str = 'deployed',
    program_id: Pubkey = PROGRAM_ID,
) -> Instruction:
    """Build an unsigned `withdraw_token` instruction."""
    manager_key = _as_pubkey(manager)
    pool = pool_address(pool_id, program_id)
    token = _reject_native_sol(
        _reject_default(_as_pubkey(token_mint), 'token_mint'),
        'token_mint',
    )
    dest = _reject_default(_as_pubkey(destination), 'destination')
    return _build_instruction(
        'withdraw_token',
        {
            'signer': manager_key,
            'global': global_address(program_id),
            'pool': pool,
            'token': token,
            'destination': dest,
            'pool_ata': get_associated_token_address(pool, token),
            'destination_ata': get_associated_token_address(dest, token),
        },
        {'amount': _amount(amount)},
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
            idl_target=idl_target,
            program_id=program_id,
        )
    return withdraw_token_instruction(
        manager,
        pool['id'],
        amount,
        pool['stake_token'],
        destination,
        idl_target=idl_target,
        program_id=program_id,
    )


def set_unwind_authority_instruction(
    signer: Union[Pubkey, str],
    unwind_authority: Union[Pubkey, str],
    *,
    idl_target: str = 'deployed',
    program_id: Pubkey = PROGRAM_ID,
) -> Instruction:
    """Build an unsigned `set_unwind_authority` instruction."""
    authority_key = _reject_default(_as_pubkey(unwind_authority), 'unwind_authority')
    return _build_instruction(
        'set_unwind_authority',
        {
            'signer': _as_pubkey(signer),
            'global': global_address(program_id),
        },
        {'unwind_authority': authority_key},
        idl_target=idl_target,
        surface='admin',
        program_id=program_id,
    )


def propose_admin_instruction(
    signer: Union[Pubkey, str],
    new_admin: Optional[Union[Pubkey, str]] = None,
    *,
    idl_target: str = 'deployed',
    program_id: Pubkey = PROGRAM_ID,
) -> Instruction:
    """Build an unsigned `propose_admin` instruction. Pass `None` to cancel."""
    opt_admin = (
        _reject_default(_as_pubkey(new_admin), 'new_admin') if new_admin is not None else None
    )
    return _build_instruction(
        'propose_admin',
        {
            'signer': _as_pubkey(signer),
            'global': global_address(program_id),
        },
        {'new_admin': opt_admin},
        idl_target=idl_target,
        surface='admin',
        program_id=program_id,
    )


def accept_admin_instruction(
    signer: Union[Pubkey, str],
    *,
    idl_target: str = 'deployed',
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


def set_manager_instruction(
    signer: Union[Pubkey, str],
    pool_id: int,
    new_manager: Union[Pubkey, str],
    *,
    idl_target: str = 'deployed',
    program_id: Pubkey = PROGRAM_ID,
) -> Instruction:
    """Build an unsigned `set_manager` instruction."""
    manager_key = _reject_default(_as_pubkey(new_manager), 'new_manager')
    return _build_instruction(
        'set_manager',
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


def set_oracle_instruction(
    signer: Union[Pubkey, str],
    pool_id: int,
    new_oracle: Optional[Union[Pubkey, str]] = None,
    *,
    idl_target: str = 'deployed',
    program_id: Pubkey = PROGRAM_ID,
) -> Instruction:
    """Build an unsigned `set_oracle` instruction. Pass `None` to clear."""
    opt_oracle = (
        _reject_default(_as_pubkey(new_oracle), 'new_oracle') if new_oracle is not None else None
    )
    return _build_instruction(
        'set_oracle',
        {
            'signer': _as_pubkey(signer),
            'global': global_address(program_id),
            'pool': pool_address(pool_id, program_id),
        },
        {'new_oracle': opt_oracle},
        idl_target=idl_target,
        surface='admin',
        program_id=program_id,
    )


def set_withdrawer_instruction(
    signer: Union[Pubkey, str],
    pool_id: int,
    new_withdrawer: Optional[Union[Pubkey, str]] = None,
    *,
    idl_target: str = 'deployed',
    program_id: Pubkey = PROGRAM_ID,
) -> Instruction:
    """Build an unsigned `set_withdrawer` instruction. Pass `None` to clear."""
    opt_withdrawer = (
        _reject_default(_as_pubkey(new_withdrawer), 'new_withdrawer')
        if new_withdrawer is not None
        else None
    )
    return _build_instruction(
        'set_withdrawer',
        {
            'signer': _as_pubkey(signer),
            'global': global_address(program_id),
            'pool': pool_address(pool_id, program_id),
        },
        {'new_withdrawer': opt_withdrawer},
        idl_target=idl_target,
        surface='admin',
        program_id=program_id,
    )


def freeze_instruction(
    signer: Union[Pubkey, str],
    pool_id: Optional[int] = None,
    *,
    idl_target: str = 'deployed',
    program_id: Pubkey = PROGRAM_ID,
) -> Instruction:
    """Build an unsigned `freeze` instruction (`pool_id=None` freezes protocol-wide)."""
    return _build_instruction(
        'freeze',
        {
            'signer': _as_pubkey(signer),
            'global': global_address(program_id),
            'pool': pool_address(pool_id, program_id) if pool_id is not None else None,
        },
        {},
        idl_target=idl_target,
        surface='admin',
        program_id=program_id,
    )


def unfreeze_instruction(
    signer: Union[Pubkey, str],
    pool_id: Optional[int] = None,
    *,
    idl_target: str = 'deployed',
    program_id: Pubkey = PROGRAM_ID,
) -> Instruction:
    """Build an unsigned `unfreeze` instruction (`pool_id=None` unfreezes protocol-wide)."""
    return _build_instruction(
        'unfreeze',
        {
            'signer': _as_pubkey(signer),
            'global': global_address(program_id),
            'pool': pool_address(pool_id, program_id) if pool_id is not None else None,
        },
        {},
        idl_target=idl_target,
        surface='admin',
        program_id=program_id,
    )


def unwind_instruction(
    signer: Union[Pubkey, str],
    *,
    idl_target: str = 'deployed',
    program_id: Pubkey = PROGRAM_ID,
) -> Instruction:
    """Build an unsigned `unwind` instruction."""
    return _build_instruction(
        'unwind',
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
    'create_pool_instruction',
    'decode_global',
    'freeze_instruction',
    'fulfill_instruction',
    'fulfill_sol_instruction',
    'fulfill_token_instruction',
    'initialize_instruction',
    'propose_admin_instruction',
    'set_manager_instruction',
    'set_max_supply_instruction',
    'set_oracle_instruction',
    'set_rates_instruction',
    'set_unwind_authority_instruction',
    'set_withdrawer_instruction',
    'unfreeze_instruction',
    'unwind_instruction',
    'withdraw_instruction',
    'withdraw_sol_instruction',
    'withdraw_token_instruction',
]
