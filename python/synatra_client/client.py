"""Addresses, instructions, rate math, and account decoding for the Synatra program, from its IDLs."""

import copy
import hashlib
import json
import struct
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Tuple, Union

_PKG_DIR = Path(__file__).parent
_IDL_DIR = _PKG_DIR / 'idl'

IDL = json.loads((_PKG_DIR / 'synatra-idl.json').read_text(encoding='utf-8'))

_IDL_MATRIX: Dict[str, Dict[str, dict]] = {
    'deployed': {
        'public': json.loads((_IDL_DIR / 'deployed-public.json').read_text(encoding='utf-8')),
        'admin': json.loads((_IDL_DIR / 'deployed.json').read_text(encoding='utf-8')),
    },
    'latest': {
        'public': json.loads((_IDL_DIR / 'latest-public.json').read_text(encoding='utf-8')),
        'admin': json.loads((_IDL_DIR / 'latest.json').read_text(encoding='utf-8')),
    },
}

IDL_TARGETS = ('deployed', 'latest')
IDL_SURFACES = ('public', 'admin')
RATE_SCALE = 100_000
POOL_LEGACY_SIZE = 176
POOL_LIFECYCLE_OFFSET = 324  # 176 + 32 (withdrawer) + 58 * 2 (rolling windows)
POOL_EXTENDED_SIZE = 325  # POOL_LIFECYCLE_OFFSET + 1
POOL_ACCOUNT_SIZE = 336  # on-chain POOL_SPACE (176 + 32 + 128)
POOL_LIFECYCLES = ('active', 'paused', 'unwinding')


def decode_pool_lifecycle(byte: int) -> str:
    """Decode the 1-byte PoolLifecycle wire discriminant at offset 324."""
    if byte == 0:
        return 'active'
    if byte == 1:
        return 'paused'
    if byte == 2:
        return 'unwinding'
    raise ValueError(f'unknown PoolLifecycle byte {byte} (expected 0, 1, or 2)')

_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'
_INDEX = {c: i for i, c in enumerate(_ALPHABET)}


def b58encode(data: bytes) -> str:
    n = int.from_bytes(data, 'big')
    out = ''
    while n:
        n, r = divmod(n, 58)
        out = _ALPHABET[r] + out
    pad = len(data) - len(data.lstrip(b'\0'))
    return '1' * pad + out


def b58decode(text: str) -> bytes:
    n = 0
    for c in text:
        if c not in _INDEX:
            raise ValueError(f'invalid base58 character {c!r}')
        n = n * 58 + _INDEX[c]
    pad = len(text) - len(text.lstrip('1'))
    body = n.to_bytes((n.bit_length() + 7) // 8, 'big') if n else b''
    return b'\0' * pad + body


_PUBKEY_B58_MIN_LEN = 32
_PUBKEY_B58_MAX_LEN = 44


class Pubkey:
    """A 32-byte Solana public key. Build it from base58 text or raw bytes."""

    __slots__ = ('_bytes',)

    def __init__(self, value: Union['Pubkey', str, bytes, bytearray, memoryview]):
        if isinstance(value, Pubkey):
            raw = value._bytes
        elif isinstance(value, str):
            if not (_PUBKEY_B58_MIN_LEN <= len(value) <= _PUBKEY_B58_MAX_LEN):
                raise ValueError('a public key is 32 bytes')
            raw = b58decode(value)
        elif isinstance(value, (bytes, bytearray, memoryview)):
            raw = bytes(value)
        else:
            raise TypeError(f'expected Pubkey, base58 str, or bytes-like object, got {type(value).__name__}')
        if len(raw) != 32:
            raise ValueError('a public key is 32 bytes')
        self._bytes = raw

    def __bytes__(self) -> bytes:
        return self._bytes

    def __str__(self) -> str:
        return b58encode(self._bytes)

    def __repr__(self) -> str:
        return f'Pubkey({str(self)!r})'

    def __eq__(self, other: object) -> bool:
        return isinstance(other, Pubkey) and self._bytes == other._bytes

    def __hash__(self) -> int:
        return hash(self._bytes)


def _as_pubkey(value: Union[Pubkey, str, bytes, bytearray, memoryview]) -> Pubkey:
    return value if isinstance(value, Pubkey) else Pubkey(value)


DEFAULT_PROGRAM_ID = Pubkey('synatfE5AvWtbDT9sSvDsF9gmeqR9qeq3FA84bhxWur')
PROGRAM_ID = DEFAULT_PROGRAM_ID
NATIVE_SOL_MINT = Pubkey('So11111111111111111111111111111111111111111')
_ZERO_PUBKEY = Pubkey(b'\x00' * 32)

_FIXED = {
    a['name']: Pubkey(a['address'])
    for group in _IDL_MATRIX.values()
    for idl in group.values()
    for ix in idl['instructions']
    for a in ix['accounts']
    if 'address' in a
}
ASSOCIATED_TOKEN_PROGRAM_ID = _FIXED['associated_token_program']
TOKEN_PROGRAM_ID = _FIXED['token_program']
SYSTEM_PROGRAM_ID = _FIXED['system_program']


def resolve_idl(
    target: str = 'deployed',
    surface: str = 'public',
    program_id: Optional[Union[Pubkey, str]] = None,
) -> dict:
    """Resolve a cluster-agnostic IDL artifact for a target release and client surface."""
    group = _IDL_MATRIX.get(target)
    if group is None:
        raise ValueError(f'Invalid IDL target "{target}". Expected "deployed" or "latest".')
    base = group.get(surface)
    if base is None:
        raise ValueError(f'Invalid IDL surface "{surface}". Expected "public" or "admin".')
    resolved = copy.deepcopy(base)
    resolved['address'] = str(_as_pubkey(program_id) if program_id is not None else DEFAULT_PROGRAM_ID)
    return resolved


# Ed25519 field prime and curve constant d, for the off-curve check that PDAs need.
_P = 2**255 - 19
_D = (-121665 * pow(121666, _P - 2, _P)) % _P


_MAX_SEEDS = 16
_MAX_SEED_LEN = 32


class _OnCurveError(ValueError):
    """Internal error raised when a candidate PDA lands on the Ed25519 curve."""


def is_on_curve(key: Union[bytes, bytearray, memoryview]) -> bool:
    """True if the 32 bytes decompress to an Ed25519 point (as curve25519-dalek decides)."""
    if not isinstance(key, (bytes, bytearray, memoryview)):
        raise TypeError(f'expected a 32-byte bytes-like object, got {type(key).__name__}')
    raw = bytes(key)
    if len(raw) != 32:
        raise ValueError('a public key is 32 bytes')
    y = int.from_bytes(raw, 'little') & ((1 << 255) - 1)
    y2 = y * y % _P
    u = (y2 - 1) % _P
    v = (_D * y2 + 1) % _P
    if v == 0:
        return u == 0
    x2 = u * pow(v, _P - 2, _P) % _P
    return x2 == 0 or pow(x2, (_P - 1) // 2, _P) == 1


def create_program_address(
    seeds: Sequence[Union[bytes, bytearray, memoryview]], program_id: Pubkey = PROGRAM_ID
) -> Pubkey:
    program = _as_pubkey(program_id)
    if len(seeds) > _MAX_SEEDS:
        raise ValueError(f'at most {_MAX_SEEDS} seeds are allowed')
    h = hashlib.sha256()
    for seed in seeds:
        if not isinstance(seed, (bytes, bytearray, memoryview)):
            raise TypeError(f'seed must be bytes-like, got {type(seed).__name__}')
        seed_bytes = bytes(seed)
        if len(seed_bytes) > _MAX_SEED_LEN:
            raise ValueError('a seed is at most 32 bytes')
        h.update(seed_bytes)
    h.update(bytes(program))
    h.update(b'ProgramDerivedAddress')
    digest = h.digest()
    if is_on_curve(digest):
        raise _OnCurveError('address is on the curve')
    return Pubkey(digest)


def find_program_address(
    seeds: Sequence[Union[bytes, bytearray, memoryview]], program_id: Pubkey = PROGRAM_ID
) -> Tuple[Pubkey, int]:
    """Return (address, bump) for the first bump from 255 down that is off the curve."""
    program = _as_pubkey(program_id)
    seed_list = list(seeds)
    for bump in range(255, -1, -1):
        try:
            return create_program_address([*seed_list, bytes([bump])], program), bump
        except _OnCurveError:
            continue
    raise ValueError('no viable bump seed')


def _seed_pda(seed: str, program_id: Pubkey = PROGRAM_ID) -> Pubkey:
    return find_program_address([seed.encode()], program_id)[0]


def global_address(program_id: Pubkey = PROGRAM_ID) -> Pubkey:
    return _seed_pda('global', program_id)


def pool_address(pool_id: int, program_id: Pubkey = PROGRAM_ID) -> Pubkey:
    return _seed_pda(f'pool-{_uint(pool_id)}', program_id)


def claim_address(pool_id: int, nonce: int, program_id: Pubkey = PROGRAM_ID) -> Pubkey:
    """The claim record an unstake creates; `nonce` is the pool's nonce before the unstake."""
    return find_program_address(
        [f'claim-{_uint(pool_id)}-'.encode(), str(_uint(nonce)).encode()],
        program_id,
    )[0]


def claim_v2_address(
    pool_id: int,
    signer: Union[Pubkey, str],
    claim_seed: int,
    program_id: Pubkey = PROGRAM_ID,
) -> Pubkey:
    """Derive a per-user ClaimRecord v2 PDA (`["claim-v2", pool, signer, claim_seed_le]`)."""
    pool = pool_address(pool_id, program_id)
    signer_key = _as_pubkey(signer)
    seed_bytes = struct.pack('<Q', _uint(claim_seed))
    return find_program_address(
        [b'claim-v2', bytes(pool), bytes(signer_key), seed_bytes],
        program_id,
    )[0]


def get_associated_token_address(owner: Pubkey, mint: Pubkey) -> Pubkey:
    seeds = [bytes(_as_pubkey(owner)), bytes(TOKEN_PROGRAM_ID), bytes(_as_pubkey(mint))]
    return find_program_address(seeds, ASSOCIATED_TOKEN_PROGRAM_ID)[0]


@dataclass(frozen=True)
class AccountMeta:
    pubkey: Pubkey
    is_signer: bool
    is_writable: bool


@dataclass(frozen=True)
class Instruction:
    program_id: Pubkey
    accounts: List[AccountMeta]
    data: bytes


_U64_MAX = 2**64 - 1


def _uint(value: int) -> int:
    if not isinstance(value, int) or isinstance(value, bool) or value < 0 or value > _U64_MAX:
        raise ValueError('expected an integer from 0 to 2^64 - 1')
    return value


def _amount(value: int) -> int:
    if _uint(value) == 0:
        raise ValueError('amount must be positive')
    return value


def _bool(value: bool) -> bool:
    if not isinstance(value, bool):
        raise ValueError('expected a bool')
    return value


def _reject_default(key: Pubkey, field: str) -> Pubkey:
    if key == _ZERO_PUBKEY:
        raise ValueError(f'{field} cannot be the default public key')
    return key


def _reject_native_sol(mint: Pubkey, field: str) -> Pubkey:
    if mint == NATIVE_SOL_MINT:
        raise ValueError(f'{field} cannot be NATIVE_SOL_MINT in a token instruction; use the SOL instruction instead')
    return mint


def preview_stake(amount: int, stake_rate: int) -> int:
    """Preview minted receipt base units using on-chain integer math: amount * 100000 // stake_rate."""
    return (_amount(amount) * RATE_SCALE) // _amount(stake_rate)


def preview_unstake(receipt_amount: int, unstake_rate: int) -> int:
    """Preview owed underlying base units using on-chain integer math: receipt_amount * unstake_rate // 100000."""
    return (_amount(receipt_amount) * _amount(unstake_rate)) // RATE_SCALE


def _encode_arg(kind: Any, value: Any) -> bytes:
    if kind == 'u64':
        return struct.pack('<Q', _uint(value))
    if kind == 'pubkey':
        return bytes(_as_pubkey(value))
    if kind == 'bool':
        return b'\x01' if _bool(value) else b'\x00'
    if isinstance(kind, dict) and 'option' in kind:
        if value is None:
            return b'\x00'
        return b'\x01' + _encode_arg(kind['option'], value)
    raise ValueError(f'unsupported IDL arg type {kind!r}')


def _get_idl(target: str, surface: str) -> dict:
    group = _IDL_MATRIX.get(target)
    if group is None:
        raise ValueError(f'Invalid IDL target "{target}". Expected "deployed" or "latest".')
    idl = group.get(surface)
    if idl is None:
        raise ValueError(f'Invalid IDL surface "{surface}". Expected "public" or "admin".')
    return idl


def _build_instruction(
    name: str,
    accounts: Dict[str, Pubkey],
    args: Dict[str, Any],
    *,
    remaining_accounts: Optional[Sequence[AccountMeta]] = None,
    idl_target: str = 'deployed',
    surface: str = 'public',
    program_id: Pubkey = PROGRAM_ID,
) -> Instruction:
    idl = _get_idl(idl_target, surface)
    ix = next((item for item in idl['instructions'] if item['name'] == name), None)
    if ix is None:
        raise ValueError(
            f'Instruction "{name}" is not available on IDL target "{idl_target}" (surface "{surface}"). '
            'Pass idl_target="latest" to target undeployed main instructions.'
        )
    metas = [
        AccountMeta(
            Pubkey(a['address']) if 'address' in a else _as_pubkey(accounts[a['name']]),
            bool(a.get('signer')),
            bool(a.get('writable')),
        )
        for a in ix['accounts']
    ]
    if remaining_accounts:
        metas.extend(remaining_accounts)
    data = bytearray(ix['discriminator'])
    for arg in ix['args']:
        arg_name = arg['name']
        if arg_name not in args:
            raise ValueError(f'missing argument {arg_name!r} for instruction {name!r}')
        data.extend(_encode_arg(arg['type'], args[arg_name]))
    return Instruction(_as_pubkey(program_id), metas, bytes(data))


def stake_sol_instruction(
    user: Pubkey,
    pool_id: int,
    receipt_mint: Pubkey,
    amount: int,
    *,
    payer: Optional[Pubkey] = None,
    idl_target: str = 'deployed',
    program_id: Pubkey = PROGRAM_ID,
) -> Instruction:
    """Stake `amount` lamports into a SOL pool; mints the pool's receipt token to `user`."""
    signer = _as_pubkey(user)
    fee_payer = _as_pubkey(payer) if payer is not None else signer
    receipt = _reject_default(_as_pubkey(receipt_mint), 'receipt_mint')
    return _build_instruction(
        'stake_sol',
        {
            'signer': signer,
            'payer': fee_payer,
            'pool': pool_address(pool_id, program_id),
            'receipt_token': receipt,
            'user_receipt_ata': get_associated_token_address(signer, receipt),
        },
        {'amount': _amount(amount)},
        idl_target=idl_target,
        surface='public',
        program_id=program_id,
    )


def stake_token_instruction(
    user: Pubkey,
    pool_id: int,
    stake_mint: Pubkey,
    receipt_mint: Pubkey,
    amount: int,
    *,
    payer: Optional[Pubkey] = None,
    idl_target: str = 'deployed',
    program_id: Pubkey = PROGRAM_ID,
) -> Instruction:
    """Stake `amount` base units of an SPL token (USDC, BTC, ETH, HYPE, ZEC, etc.) into its pool."""
    parsed_amount = _amount(amount)
    signer = _as_pubkey(user)
    fee_payer = _as_pubkey(payer) if payer is not None else signer
    stake_token = _reject_native_sol(
        _reject_default(_as_pubkey(stake_mint), 'stake_mint'),
        'stake_mint',
    )
    receipt = _reject_default(_as_pubkey(receipt_mint), 'receipt_mint')
    if stake_token == receipt:
        raise ValueError('stake_mint cannot equal receipt_mint')
    pool = pool_address(pool_id, program_id)
    return _build_instruction(
        'stake_token',
        {
            'signer': signer,
            'payer': fee_payer,
            'pool': pool,
            'stake_token': stake_token,
            'receipt_token': receipt,
            'user_stake_ata': get_associated_token_address(signer, stake_token),
            'user_receipt_ata': get_associated_token_address(signer, receipt),
            'pool_stake_ata': get_associated_token_address(pool, stake_token),
        },
        {'amount': parsed_amount},
        idl_target=idl_target,
        surface='public',
        program_id=program_id,
    )


def unstake_instruction(
    user: Pubkey,
    pool_id: int,
    receipt_mint: Pubkey,
    nonce: int,
    receipt_amount: int,
    *,
    payer: Optional[Pubkey] = None,
    idl_target: str = 'deployed',
    program_id: Pubkey = PROGRAM_ID,
) -> Instruction:
    """Burn `receipt_amount` receipt tokens and open a claim; `nonce` is the pool's nonce now."""
    signer = _as_pubkey(user)
    fee_payer = _as_pubkey(payer) if payer is not None else signer
    receipt = _reject_default(_as_pubkey(receipt_mint), 'receipt_mint')
    return _build_instruction(
        'unstake',
        {
            'signer': signer,
            'payer': fee_payer,
            'pool': pool_address(pool_id, program_id),
            'receipt_token': receipt,
            'user_receipt_ata': get_associated_token_address(signer, receipt),
            'claim_record': claim_address(pool_id, nonce, program_id),
        },
        {'receipt_amount': _amount(receipt_amount)},
        idl_target=idl_target,
        surface='public',
        program_id=program_id,
    )


def stake_instruction(
    pool: dict,
    user: Pubkey,
    amount: int,
    *,
    payer: Optional[Pubkey] = None,
    idl_target: str = 'deployed',
    program_id: Pubkey = PROGRAM_ID,
) -> Instruction:
    """Stake into a decoded Pool account, picking stake_sol or stake_token as the JS client does."""
    if _as_pubkey(pool['stake_token']) == NATIVE_SOL_MINT:
        return stake_sol_instruction(
            user,
            pool['id'],
            pool['receipt_token'],
            amount,
            payer=payer,
            idl_target=idl_target,
            program_id=program_id,
        )
    return stake_token_instruction(
        user,
        pool['id'],
        pool['stake_token'],
        pool['receipt_token'],
        amount,
        payer=payer,
        idl_target=idl_target,
        program_id=program_id,
    )


def unstake_v2_instruction(
    user: Union[Pubkey, str],
    pool_id: int,
    receipt_mint: Union[Pubkey, str],
    receipt_amount: int,
    claim_seed: int,
    *,
    payer: Optional[Union[Pubkey, str]] = None,
    idl_target: str = 'latest',
    program_id: Pubkey = PROGRAM_ID,
) -> Instruction:
    """Burn `receipt_amount` receipt tokens and open a per-user ClaimRecord v2 PDA (`claim-v2`)."""
    signer = _as_pubkey(user)
    fee_payer = _as_pubkey(payer) if payer is not None else signer
    receipt = _reject_default(_as_pubkey(receipt_mint), 'receipt_mint')
    parsed_seed = _uint(claim_seed)
    return _build_instruction(
        'unstake_v2',
        {
            'signer': signer,
            'payer': fee_payer,
            'pool': pool_address(pool_id, program_id),
            'receipt_token': receipt,
            'user_receipt_ata': get_associated_token_address(signer, receipt),
            'claim_record': claim_v2_address(pool_id, signer, parsed_seed, program_id),
        },
        {
            'receipt_amount': _amount(receipt_amount),
            'claim_seed': parsed_seed,
        },
        idl_target=idl_target,
        surface='public',
        program_id=program_id,
    )


def instant_unstake_sol_instruction(
    user: Union[Pubkey, str],
    pool_id: int,
    receipt_mint: Union[Pubkey, str],
    receipt_amount: int,
    min_payout_out: int,
    *,
    idl_target: str = 'latest',
    program_id: Pubkey = PROGRAM_ID,
) -> Instruction:
    """Build an unsigned `instant_unstake_sol` instruction (`Unwinding`-only)."""
    signer = _as_pubkey(user)
    receipt = _reject_default(_as_pubkey(receipt_mint), 'receipt_mint')
    return _build_instruction(
        'instant_unstake_sol',
        {
            'signer': signer,
            'pool': pool_address(pool_id, program_id),
            'receipt_token': receipt,
            'user_receipt_ata': get_associated_token_address(signer, receipt),
        },
        {
            'receipt_amount': _amount(receipt_amount),
            'min_payout_out': _uint(min_payout_out),
        },
        idl_target=idl_target,
        surface='public',
        program_id=program_id,
    )


def instant_unstake_token_instruction(
    user: Union[Pubkey, str],
    pool_id: int,
    stake_mint: Union[Pubkey, str],
    receipt_mint: Union[Pubkey, str],
    receipt_amount: int,
    min_payout_out: int,
    *,
    payer: Optional[Union[Pubkey, str]] = None,
    idl_target: str = 'latest',
    program_id: Pubkey = PROGRAM_ID,
) -> Instruction:
    """Build an unsigned `instant_unstake_token` instruction (`Unwinding`-only)."""
    signer = _as_pubkey(user)
    fee_payer = _as_pubkey(payer) if payer is not None else signer
    stake_token = _reject_native_sol(
        _reject_default(_as_pubkey(stake_mint), 'stake_mint'),
        'stake_mint',
    )
    receipt = _reject_default(_as_pubkey(receipt_mint), 'receipt_mint')
    if stake_token == receipt:
        raise ValueError('stake_mint cannot equal receipt_mint')
    pool = pool_address(pool_id, program_id)
    return _build_instruction(
        'instant_unstake_token',
        {
            'signer': signer,
            'payer': fee_payer,
            'pool': pool,
            'stake_token': stake_token,
            'receipt_token': receipt,
            'user_receipt_ata': get_associated_token_address(signer, receipt),
            'pool_stake_ata': get_associated_token_address(pool, stake_token),
            'user_stake_ata': get_associated_token_address(signer, stake_token),
        },
        {
            'receipt_amount': _amount(receipt_amount),
            'min_payout_out': _uint(min_payout_out),
        },
        idl_target=idl_target,
        surface='public',
        program_id=program_id,
    )


def instant_unstake_instruction(
    pool: dict,
    user: Union[Pubkey, str],
    receipt_amount: int,
    min_payout_out: int,
    *,
    payer: Optional[Union[Pubkey, str]] = None,
    idl_target: str = 'latest',
    program_id: Pubkey = PROGRAM_ID,
) -> Instruction:
    """Build an unsigned instant unstake instruction, picking SOL or token based on `pool['stake_token']`."""
    signer = _as_pubkey(user)
    if _as_pubkey(pool['stake_token']) == NATIVE_SOL_MINT:
        if payer is not None and _as_pubkey(payer) != signer:
            raise ValueError('instant_unstake_sol does not accept a separate payer account')
        return instant_unstake_sol_instruction(
            signer,
            pool['id'],
            pool['receipt_token'],
            receipt_amount,
            min_payout_out,
            idl_target=idl_target,
            program_id=program_id,
        )
    return instant_unstake_token_instruction(
        signer,
        pool['id'],
        pool['stake_token'],
        pool['receipt_token'],
        receipt_amount,
        min_payout_out,
        payer=payer,
        idl_target=idl_target,
        program_id=program_id,
    )


def fulfill_sol_from_treasury_instruction(
    signer: Union[Pubkey, str],
    pool_id: int,
    claim_record: Union[Pubkey, str],
    claimer: Union[Pubkey, str],
    *,
    idl_target: str = 'latest',
    program_id: Pubkey = PROGRAM_ID,
) -> Instruction:
    """Build an unsigned permissionless `fulfill_sol_from_treasury` instruction (`Unwinding`-only)."""
    return _build_instruction(
        'fulfill_sol_from_treasury',
        {
            'signer': _as_pubkey(signer),
            'pool': pool_address(pool_id, program_id),
            'claim_record': _reject_default(_as_pubkey(claim_record), 'claim_record'),
            'claimer': _reject_default(_as_pubkey(claimer), 'claimer'),
        },
        {},
        idl_target=idl_target,
        surface='public',
        program_id=program_id,
    )


def fulfill_token_from_treasury_instruction(
    signer: Union[Pubkey, str],
    pool_id: int,
    claim_record: Union[Pubkey, str],
    stake_token: Union[Pubkey, str],
    claimer: Union[Pubkey, str],
    *,
    idl_target: str = 'latest',
    program_id: Pubkey = PROGRAM_ID,
) -> Instruction:
    """Build an unsigned permissionless `fulfill_token_from_treasury` instruction (`Unwinding`-only)."""
    stake_mint = _reject_native_sol(
        _reject_default(_as_pubkey(stake_token), 'stake_token'),
        'stake_token',
    )
    claimer_key = _reject_default(_as_pubkey(claimer), 'claimer')
    pool = pool_address(pool_id, program_id)
    return _build_instruction(
        'fulfill_token_from_treasury',
        {
            'signer': _as_pubkey(signer),
            'pool': pool,
            'claim_record': _reject_default(_as_pubkey(claim_record), 'claim_record'),
            'stake_token': stake_mint,
            'claimer': claimer_key,
            'pool_stake_ata': get_associated_token_address(pool, stake_mint),
            'claimer_stake_ata': get_associated_token_address(claimer_key, stake_mint),
        },
        {},
        idl_target=idl_target,
        surface='public',
        program_id=program_id,
    )


_SIZES = {'u8': 1, 'u64': 8, 'i64': 8, 'pubkey': 32, 'bool': 1}


def decode_account(
    name: str,
    data: Union[bytes, bytearray, memoryview],
    *,
    idl_target: str = 'deployed',
    surface: Optional[str] = None,
) -> dict:
    """Decode a Pool, ClaimRecord, or Global account's raw data; keys are the IDL's snake_case names."""
    if not isinstance(data, (bytes, bytearray, memoryview)):
        raise TypeError(f'account data must be bytes-like, got {type(data).__name__}')
    raw = bytes(data)

    surfaces = (surface,) if surface is not None else ('public', 'admin')
    account_def = None
    type_def = None
    for s in surfaces:
        idl = _get_idl(idl_target, s)
        acc = next((a for a in idl['accounts'] if a['name'] == name), None)
        typ = next((t for t in idl['types'] if t['name'] == name), None)
        if acc is not None and typ is not None:
            account_def, type_def = acc, typ
            break
    if account_def is None or type_def is None:
        raise ValueError(f'unknown account type {name!r}')

    discriminator = bytes(account_def['discriminator'])
    if raw[:8] != discriminator:
        raise ValueError(f'not a {name} account')
    if name == 'Pool' and len(raw) != POOL_LEGACY_SIZE and len(raw) < POOL_EXTENDED_SIZE:
        raise ValueError(
            f'Pool account data must be {POOL_LEGACY_SIZE} bytes (legacy) or at least '
            f'{POOL_EXTENDED_SIZE} bytes, got {len(raw)}'
        )
    out, offset = {}, 8
    for field in type_def['type']['fields']:
        if name == 'Pool' and field['name'] == 'withdrawer' and len(raw) == POOL_LEGACY_SIZE:
            out['withdrawer'] = Pubkey(b'\x00' * 32)
            continue
        kind = field['type']
        size = _SIZES.get(kind) if isinstance(kind, str) else None
        if size is None:
            raise ValueError(f'unsupported IDL type {kind!r}')
        if offset + size > len(raw):
            raise ValueError(f'{name} account data is too short')
        chunk = raw[offset : offset + size]
        if kind == 'u8':
            out[field['name']] = struct.unpack('<B', chunk)[0]
        elif kind == 'u64':
            out[field['name']] = struct.unpack('<Q', chunk)[0]
        elif kind == 'i64':
            out[field['name']] = struct.unpack('<q', chunk)[0]
        elif kind == 'pubkey':
            out[field['name']] = Pubkey(chunk)
        else:
            val = chunk[0]
            if val not in (0, 1):
                raise ValueError(f'invalid Borsh bool byte 0x{val:02x} for {name}.{field["name"]}')
            out[field['name']] = val == 1
        offset += size
    if name == 'Pool':
        if len(raw) == POOL_LEGACY_SIZE:
            out['lifecycle'] = 'active'
        else:
            out['lifecycle'] = decode_pool_lifecycle(raw[POOL_LIFECYCLE_OFFSET])
    return out
