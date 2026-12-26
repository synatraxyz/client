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
WRAPPED_SOL_MINT = Pubkey('So11111111111111111111111111111111111111112')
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
    accounts: Dict[str, Optional[Pubkey]],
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
        hint = (
            'Pass idl_target="latest" to target undeployed main instructions.'
            if idl_target == 'deployed'
            else 'Pass idl_target="deployed" to target deployed mainnet instructions.'
        )
        raise ValueError(
            f'Instruction "{name}" is not available on IDL target "{idl_target}" (surface "{surface}"). {hint}'
        )
    program_key = _as_pubkey(program_id)
    metas: List[AccountMeta] = []
    for a in ix['accounts']:
        if 'address' in a:
            metas.append(AccountMeta(Pubkey(a['address']), bool(a.get('signer')), bool(a.get('writable'))))
        elif a.get('optional') and accounts.get(a['name']) is None:
            metas.append(AccountMeta(program_key, False, False))
        else:
            metas.append(
                AccountMeta(_as_pubkey(accounts[a['name']]), bool(a.get('signer')), bool(a.get('writable')))
            )
    if remaining_accounts:
        metas.extend(remaining_accounts)
    data = bytearray(ix['discriminator'])
    for arg in ix['args']:
        arg_name = arg['name']
        if arg_name not in args:
            raise ValueError(f'missing argument {arg_name!r} for instruction {name!r}')
        data.extend(_encode_arg(arg['type'], args[arg_name]))
    return Instruction(program_key, metas, bytes(data))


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
            'global': global_address(program_id),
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
            'global': global_address(program_id),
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
    stake_mint: Optional[Pubkey] = None,
    idl_target: str = 'deployed',
    program_id: Pubkey = PROGRAM_ID,
) -> Instruction:
    """Burn `receipt_amount` receipt tokens and open a claim; `nonce` is the pool's nonce now.

    Pass `stake_mint` on SPL pools to populate `pool_stake_ata` and `user_stake_ata` for instant
    treasury payout during protocol unwind.
    """
    signer = _as_pubkey(user)
    fee_payer = _as_pubkey(payer) if payer is not None else signer
    receipt = _reject_default(_as_pubkey(receipt_mint), 'receipt_mint')
    pool = pool_address(pool_id, program_id)
    pool_stake_ata: Optional[Pubkey] = None
    user_stake_ata: Optional[Pubkey] = None
    if stake_mint is not None:
        stake_key = _reject_default(_as_pubkey(stake_mint), 'stake_mint')
        if stake_key == receipt:
            raise ValueError('stake_mint cannot equal receipt_mint')
        if stake_key != NATIVE_SOL_MINT:
            pool_stake_ata = get_associated_token_address(pool, stake_key)
            user_stake_ata = get_associated_token_address(signer, stake_key)
    return _build_instruction(
        'unstake',
        {
            'signer': signer,
            'payer': fee_payer,
            'global': global_address(program_id),
            'pool': pool,
            'receipt_token': receipt,
            'user_receipt_ata': get_associated_token_address(signer, receipt),
            'claim_record': claim_address(pool_id, nonce, program_id),
            'pool_stake_ata': pool_stake_ata,
            'user_stake_ata': user_stake_ata,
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


_SIZES = {'u64': 8, 'u16': 2, 'pubkey': 32, 'bool': 1}


def _decode_idl_value(
    idl: dict,
    kind: Any,
    raw: bytes,
    offset: int,
    account_name: str,
    field_label: str,
) -> Tuple[Any, int]:
    if isinstance(kind, str):
        size = _SIZES.get(kind)
        if size is None:
            raise ValueError(f'unsupported IDL type {kind!r}')
        if offset + size > len(raw):
            raise ValueError(f'{account_name} account data is too short')
        chunk = raw[offset : offset + size]
        if kind == 'u64':
            return struct.unpack('<Q', chunk)[0], offset + size
        if kind == 'u16':
            return struct.unpack('<H', chunk)[0], offset + size
        if kind == 'pubkey':
            return Pubkey(chunk), offset + size
        val = chunk[0]
        if val not in (0, 1):
            raise ValueError(f'invalid Borsh bool byte 0x{val:02x} for {account_name}.{field_label}')
        return val == 1, offset + size

    if isinstance(kind, dict):
        if 'array' in kind and isinstance(kind['array'], list) and len(kind['array']) == 2:
            elem_kind, count = kind['array']
            if not isinstance(count, int) or count < 0:
                raise ValueError(f'unsupported IDL type {kind!r}')
            items = []
            for idx in range(count):
                item, offset = _decode_idl_value(
                    idl, elem_kind, raw, offset, account_name, f'{field_label}[{idx}]'
                )
                items.append(item)
            return items, offset

        if 'defined' in kind:
            defined = kind['defined']
            type_name = defined.get('name') if isinstance(defined, dict) else defined
            if not isinstance(type_name, str):
                raise ValueError(f'unsupported IDL type {kind!r}')
            ref_def = next((t for t in idl.get('types', ()) if t.get('name') == type_name), None)
            if ref_def is None:
                raise ValueError(f'unknown defined IDL type {type_name!r}')
            ref_body = ref_def.get('type', {})
            ref_kind = ref_body.get('kind')
            if ref_kind == 'struct':
                struct_out = {}
                for sub in ref_body.get('fields', ()):
                    sub_name = sub['name']
                    struct_out[sub_name], offset = _decode_idl_value(
                        idl,
                        sub['type'],
                        raw,
                        offset,
                        account_name,
                        f'{field_label}.{sub_name}',
                    )
                return struct_out, offset
            if ref_kind == 'enum':
                variants = ref_body.get('variants', ())
                if offset + 1 > len(raw):
                    raise ValueError(f'{account_name} account data is too short')
                tag = raw[offset]
                if tag >= len(variants):
                    raise ValueError(
                        f'invalid enum variant byte 0x{tag:02x} for {account_name}.{field_label}'
                    )
                variant = variants[tag]
                if 'fields' in variant:
                    raise ValueError(f'unsupported IDL type {kind!r}')
                return variant['name'], offset + 1

    raise ValueError(f'unsupported IDL type {kind!r}')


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
    matched_idl = None
    account_def = None
    type_def = None
    for s in surfaces:
        idl = _get_idl(idl_target, s)
        acc = next((a for a in idl['accounts'] if a['name'] == name), None)
        typ = next((t for t in idl['types'] if t['name'] == name), None)
        if acc is not None and typ is not None:
            matched_idl, account_def, type_def = idl, acc, typ
            break
    if matched_idl is None or account_def is None or type_def is None:
        raise ValueError(f'unknown account type {name!r}')

    discriminator = bytes(account_def['discriminator'])
    if raw[:8] != discriminator:
        raise ValueError(f'not a {name} account')
    out, offset = {}, 8
    for field in type_def['type']['fields']:
        fname = field['name']
        if name == 'Pool' and len(raw) == 176:
            if fname == 'withdrawer':
                out['withdrawer'] = Pubkey(b'\x00' * 32)
                continue
            if fname in ('stake_window', 'unstake_window'):
                out[fname] = {'head_hour': 0, 'buckets': [0] * 25}
                continue
            if fname == 'frozen':
                out['frozen'] = False
                continue
        out[fname], offset = _decode_idl_value(
            matched_idl, field['type'], raw, offset, name, fname
        )
    return out
