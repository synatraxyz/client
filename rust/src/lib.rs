//! Rust client for the Synatra staking program on Solana.
//!
//! Public surface (crate root): derives program addresses, builds public instructions
//! (`stake_sol`, `stake_token`, `unstake`, `unstake_v2`, `instant_unstake_sol`,
//! `instant_unstake_token`, `fulfill_sol_from_treasury`, `fulfill_token_from_treasury`, `stake`,
//! `instant_unstake`), previews fixed-point rates (`RATE_SCALE`), and decodes accounts (`Pool`
//! including [`PoolLifecycle`], `ClaimRecord`, `Global`).
//!
//! Admin surface ([`admin`]): full-IDL offline/unsigned instruction builders (`initialize`,
//! `create_pool`, `set_rates`, `update_limit`, `fulfill_*`, `withdraw_*`, `update_admin`,
//! `propose_admin`, `accept_admin`, `cancel_admin_proposal`, `update_manager`, `update_oracle`,
//! `update_withdrawer`, `migrate_pool`, `pause`, `restart`, and `trigger_unwind`).
//!
//! Everything comes from the canonical cluster-agnostic IDL pipeline
//! (`idl/{deployed,deployed-public,latest,latest-public}.json`): discriminators, account order
//! and flags, fixed program addresses, and account layouts.
//!
//! Offline: it does not talk to an RPC node or sign. Fetch account data and send transactions
//! with the Solana crates of your choice; `Pubkey::to_bytes` and the `AccountMeta` fields map
//! one to one onto `solana-program`'s types. All amounts are integers in base units.

#![forbid(unsafe_code)]

pub mod admin;

use std::collections::BTreeMap;
use std::fmt;
use std::sync::OnceLock;

use curve25519_dalek::edwards::CompressedEdwardsY;
use serde_json::Value;
use sha2::{Digest, Sha256};

/// Legacy bundled public IDL (with mainnet address), kept for backwards compatibility.
pub const IDL_JSON: &str = include_str!("../synatra-idl.json");

/// Canonical cluster-agnostic full deployed mainnet IDL.
pub const IDL_DEPLOYED_JSON: &str = include_str!("../idl/deployed.json");
/// Canonical cluster-agnostic reduced public deployed mainnet IDL.
pub const IDL_DEPLOYED_PUBLIC_JSON: &str = include_str!("../idl/deployed-public.json");
/// Canonical cluster-agnostic full latest (`main`) IDL.
pub const IDL_LATEST_JSON: &str = include_str!("../idl/latest.json");
/// Canonical cluster-agnostic reduced public latest (`main`) IDL.
pub const IDL_LATEST_PUBLIC_JSON: &str = include_str!("../idl/latest-public.json");

/// Default mainnet `synthetic_staking_2` program address.
pub const DEFAULT_PROGRAM_ID: &str = "synatfE5AvWtbDT9sSvDsF9gmeqR9qeq3FA84bhxWur";

/// The sentinel mint which marks a pool that takes native SOL.
pub const NATIVE_SOL_MINT: &str = "So11111111111111111111111111111111111111111";

/// Fixed-point rate denominator (`100_000`).
pub const RATE_SCALE: u64 = 100_000;

/// Legacy `Global` account byte length (`8`-byte discriminator + `32`-byte `admin` + `8`-byte `count`).
pub const LEGACY_GLOBAL_ACCOUNT_SIZE: usize = 48;
/// Extended `Global` account byte length (`48` + `1`-byte legacy reserved + `32`-byte `pending_admin` + `8`-byte `pending_admin_ready_at`).
pub const GLOBAL_ACCOUNT_SIZE: usize = 89;
/// Legacy un-migrated `Pool` account byte length.
pub const LEGACY_POOL_ACCOUNT_SIZE: usize = 176;
/// Byte offset of the 1-byte [`PoolLifecycle`] discriminant inside extended `Pool` accounts
/// (`176 + 32 (withdrawer) + 58 * 2 (rolling windows)`).
pub const POOL_LIFECYCLE_OFFSET: usize = 324;
/// Minimum extended `Pool` account byte length containing [`PoolLifecycle`].
pub const EXTENDED_POOL_ACCOUNT_SIZE: usize = 325;
/// Full on-chain `Pool` account byte length (`POOL_SPACE = 176 + 32 + 128`).
pub const POOL_ACCOUNT_SIZE: usize = 336;

const MAX_SEEDS: usize = 16;
const MAX_SEED_LEN: usize = 32;
const PDA_MARKER: &[u8] = b"ProgramDerivedAddress";

const PROGRAM_ID: Pubkey =
    Pubkey(bs58::decode(DEFAULT_PROGRAM_ID.as_bytes()).into_array_const_unwrap::<32>());
pub(crate) const NATIVE_SOL_MINT_KEY: Pubkey =
    Pubkey(bs58::decode(NATIVE_SOL_MINT.as_bytes()).into_array_const_unwrap::<32>());
pub(crate) const TOKEN_PROGRAM_ID: Pubkey = Pubkey(
    bs58::decode(b"TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA".as_slice())
        .into_array_const_unwrap::<32>(),
);
pub(crate) const ASSOCIATED_TOKEN_PROGRAM_ID: Pubkey = Pubkey(
    bs58::decode(b"ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL".as_slice())
        .into_array_const_unwrap::<32>(),
);
pub(crate) const SYSTEM_PROGRAM_ID: Pubkey = Pubkey(
    bs58::decode(b"11111111111111111111111111111111".as_slice()).into_array_const_unwrap::<32>(),
);

const STAKE_SOL_DISC: [u8; 8] = [200, 38, 157, 155, 245, 57, 236, 168];
const STAKE_TOKEN_DISC: [u8; 8] = [191, 127, 193, 101, 37, 96, 87, 211];
const UNSTAKE_DISC: [u8; 8] = [90, 95, 107, 42, 205, 124, 50, 225];
const UNSTAKE_V2_DISC: [u8; 8] = [88, 53, 113, 37, 217, 40, 248, 41];
const INSTANT_UNSTAKE_SOL_DISC: [u8; 8] = [155, 248, 91, 59, 203, 27, 239, 45];
const INSTANT_UNSTAKE_TOKEN_DISC: [u8; 8] = [66, 102, 238, 84, 246, 3, 110, 163];
const FULFILL_SOL_FROM_TREASURY_DISC: [u8; 8] = [159, 202, 238, 117, 30, 208, 111, 47];
const FULFILL_TOKEN_FROM_TREASURY_DISC: [u8; 8] = [58, 15, 184, 246, 89, 209, 46, 112];

const GLOBAL_DISCRIMINATOR: [u8; 8] = [167, 232, 232, 177, 200, 108, 114, 127];
const POOL_DISCRIMINATOR: [u8; 8] = [241, 154, 109, 4, 17, 177, 109, 188];
const CLAIM_RECORD_DISCRIMINATOR: [u8; 8] = [57, 229, 0, 9, 65, 62, 96, 7];

/// Program IDL release target.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum IdlTarget {
    /// Deployed mainnet program IDL.
    Deployed,
    /// Undeployed `main` program IDL (devnet / staging / next release).
    Latest,
}

impl fmt::Display for IdlTarget {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Deployed => f.write_str("deployed"),
            Self::Latest => f.write_str("latest"),
        }
    }
}

/// Client IDL surface.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum IdlSurface {
    /// Reduced customer-facing public IDL (`stake_sol`, `stake_token`, `unstake`).
    Public,
    /// Full admin/manager/oracle/withdrawer IDL.
    Admin,
}

/// Configuration for cluster-agnostic PDA derivation and instruction building.
///
/// Intentionally does not implement [`Default`] so callers explicitly pick
/// [`ClientConfig::deployed`], [`ClientConfig::latest`], or [`ClientConfig::new`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ClientConfig {
    pub program_id: Pubkey,
    pub idl_target: IdlTarget,
}

impl ClientConfig {
    /// Create a configuration for a specific `program_id` and [`IdlTarget`].
    #[must_use]
    pub const fn new(program_id: Pubkey, idl_target: IdlTarget) -> Self {
        Self {
            program_id,
            idl_target,
        }
    }

    /// Create a configuration targeting the deployed mainnet program and IDL.
    #[must_use]
    pub const fn deployed() -> Self {
        Self {
            program_id: PROGRAM_ID,
            idl_target: IdlTarget::Deployed,
        }
    }

    /// Create a configuration targeting the latest (`main`) IDL with the default program ID.
    #[must_use]
    pub const fn latest() -> Self {
        Self {
            program_id: PROGRAM_ID,
            idl_target: IdlTarget::Latest,
        }
    }

    /// Return a copy of this configuration with an overridden `program_id`.
    #[must_use]
    pub const fn with_program_id(mut self, program_id: Pubkey) -> Self {
        self.program_id = program_id;
        self
    }

    /// Return a copy of this configuration with an overridden [`IdlTarget`].
    #[must_use]
    pub const fn with_idl_target(mut self, idl_target: IdlTarget) -> Self {
        self.idl_target = idl_target;
        self
    }
}

/// Pool lifecycle state stored at byte offset 324 on 336-byte `Pool` accounts.
///
/// Intentionally does not implement [`Default`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum PoolLifecycle {
    Active = 0,
    Paused = 1,
    Unwinding = 2,
}

impl PoolLifecycle {
    /// Decode a wire discriminant byte into [`PoolLifecycle`].
    ///
    /// # Errors
    ///
    /// Returns [`Error::InvalidPoolLifecycle`] for any byte outside `0..=2`.
    pub const fn from_wire(byte: u8) -> Result<Self, Error> {
        match byte {
            0 => Ok(Self::Active),
            1 => Ok(Self::Paused),
            2 => Ok(Self::Unwinding),
            other => Err(Error::InvalidPoolLifecycle(other)),
        }
    }

    /// Encode this lifecycle state to its 1-byte wire discriminant.
    #[must_use]
    pub const fn to_wire(self) -> u8 {
        match self {
            Self::Active => 0,
            Self::Paused => 1,
            Self::Unwinding => 2,
        }
    }

    /// Canonical lowercase string label matching the JS/TS and Python SDKs.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Active => "active",
            Self::Paused => "paused",
            Self::Unwinding => "unwinding",
        }
    }
}

impl fmt::Display for PoolLifecycle {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// Errors returned by offline encoding, decoding, validation, and PDA helpers.
#[non_exhaustive]
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Error {
    InvalidPubkey(String),
    OnCurve,
    NoBump,
    SeedTooLong,
    ZeroAmount,
    ZeroRate,
    WrongDiscriminator(String),
    TooShort(String),
    UnknownAccount(String),
    UnsupportedInstruction { name: String, target: IdlTarget },
    ArithmeticOverflow,
    InvalidBool(u8),
    InvalidPoolLifecycle(u8),
    InvalidAccountData(String),
    ClaimAlreadyFulfilled,
    ClaimPoolMismatch { pool_id: u64, claim_pool_id: u64 },
    ClaimNonceMismatch { expected: u64, claim_nonce: u64 },
    InvalidStakeToken,
    ClaimCounterExhausted,
    DefaultPubkey(&'static str),
    PoolTypeMismatch(&'static str),
    SeparatePayerUnsupported(&'static str),
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidPubkey(s) => write!(f, "invalid public key {s}"),
            Self::OnCurve => f.write_str("address is on the curve"),
            Self::NoBump => f.write_str("no viable bump seed"),
            Self::SeedTooLong => f.write_str("seed exceeds 32 bytes or max 16 seeds"),
            Self::ZeroAmount => f.write_str("amount must be positive"),
            Self::ZeroRate => f.write_str("rate must be positive"),
            Self::WrongDiscriminator(n) => write!(f, "not a {n} account"),
            Self::TooShort(n) => write!(f, "{n} account data is too short"),
            Self::UnknownAccount(n) => write!(f, "unknown account type {n}"),
            Self::UnsupportedInstruction {
                name,
                target: IdlTarget::Deployed,
            } => write!(
                f,
                "instruction \"{name}\" is not available on IDL target \"deployed\"; use IdlTarget::Latest"
            ),
            Self::UnsupportedInstruction { name, target } => {
                write!(f, "instruction \"{name}\" is not available on IDL target \"{target}\"")
            }
            Self::ArithmeticOverflow => f.write_str("arithmetic overflow"),
            Self::InvalidBool(b) => write!(f, "invalid boolean byte {b:#04x}; expected 0 or 1"),
            Self::InvalidPoolLifecycle(b) => {
                write!(f, "unknown PoolLifecycle byte {b}; expected 0, 1, or 2")
            }
            Self::InvalidAccountData(msg) => write!(f, "invalid account data: {msg}"),
            Self::ClaimAlreadyFulfilled => f.write_str("claim has already been fulfilled"),
            Self::ClaimPoolMismatch {
                pool_id,
                claim_pool_id,
            } => write!(
                f,
                "claim record belongs to pool {claim_pool_id}, not pool {pool_id}"
            ),
            Self::ClaimNonceMismatch {
                expected,
                claim_nonce,
            } => write!(
                f,
                "claim record nonce {claim_nonce} does not match expected {expected}"
            ),
            Self::InvalidStakeToken => {
                f.write_str("stake_token cannot equal receipt_token")
            }
            Self::ClaimCounterExhausted => {
                f.write_str("claim counter is exhausted (nonce cannot be u64::MAX)")
            }
            Self::DefaultPubkey(field) => write!(
                f,
                "{field} cannot be the default public key (11111111111111111111111111111111)"
            ),
            Self::PoolTypeMismatch(field) => write!(
                f,
                "{field} cannot be NATIVE_SOL_MINT in a token instruction; use the SOL instruction instead"
            ),
            Self::SeparatePayerUnsupported(name) => {
                write!(f, "{name} does not accept a separate payer account")
            }
        }
    }
}

impl std::error::Error for Error {}

/// A 32-byte Solana public key.
///
/// ```
/// use synatra_client::{program_id, Pubkey};
///
/// let pk: Pubkey = "synatfE5AvWtbDT9sSvDsF9gmeqR9qeq3FA84bhxWur".parse().unwrap();
/// assert_eq!(pk, program_id());
/// assert_eq!(Pubkey::from(pk.to_bytes()), pk);
/// ```
#[repr(transparent)]
#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct Pubkey(pub [u8; 32]);

impl Pubkey {
    /// Return the underlying 32-byte array.
    #[must_use]
    pub const fn to_bytes(&self) -> [u8; 32] {
        self.0
    }

    /// Construct a [`Pubkey`] from a 32-byte slice.
    ///
    /// # Errors
    ///
    /// Returns [`Error::InvalidPubkey`] if `bytes.len() != 32`.
    pub fn from_slice(bytes: &[u8]) -> Result<Self, Error> {
        let raw: [u8; 32] = bytes
            .try_into()
            .map_err(|_| Error::InvalidPubkey(format!("of {} bytes", bytes.len())))?;
        Ok(Self(raw))
    }

    /// True if the bytes decompress to an Ed25519 point.
    #[must_use]
    pub fn is_on_curve(&self) -> bool {
        CompressedEdwardsY(self.0).decompress().is_some()
    }
}

impl From<[u8; 32]> for Pubkey {
    fn from(raw: [u8; 32]) -> Self {
        Self(raw)
    }
}

impl From<Pubkey> for [u8; 32] {
    fn from(pk: Pubkey) -> Self {
        pk.0
    }
}

impl AsRef<[u8]> for Pubkey {
    fn as_ref(&self) -> &[u8] {
        &self.0
    }
}

impl TryFrom<&[u8]> for Pubkey {
    type Error = Error;

    fn try_from(bytes: &[u8]) -> Result<Self, Self::Error> {
        Self::from_slice(bytes)
    }
}

impl std::str::FromStr for Pubkey {
    type Err = Error;

    fn from_str(s: &str) -> Result<Self, Error> {
        if !(32..=44).contains(&s.len()) {
            return Err(Error::InvalidPubkey(format!(
                "length {} out of range 32..=44",
                s.len()
            )));
        }
        let mut raw = [0u8; 32];
        match bs58::decode(s).onto(&mut raw[..]) {
            Ok(32) => Ok(Self(raw)),
            _ => Err(Error::InvalidPubkey(s.to_owned())),
        }
    }
}

impl fmt::Display for Pubkey {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let mut buf = [0u8; 44];
        let len = bs58::encode(self.0)
            .onto(&mut buf[..])
            .map_err(|_| fmt::Error)?;
        let slice = buf.get(..len).ok_or(fmt::Error)?;
        let encoded = std::str::from_utf8(slice).map_err(|_| fmt::Error)?;
        f.write_str(encoded)
    }
}

impl fmt::Debug for Pubkey {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "Pubkey({self})")
    }
}

#[allow(clippy::expect_used)] // Compile-time embedded canonical IDL strings are verified by tests.
fn parse_bundled_idl(raw: &str) -> Value {
    serde_json::from_str(raw).expect("the bundled IDL is valid JSON")
}

/// The parsed legacy bundled public IDL (`synatra-idl.json`).
#[must_use]
pub fn idl() -> &'static Value {
    static IDL: OnceLock<Value> = OnceLock::new();
    IDL.get_or_init(|| parse_bundled_idl(IDL_JSON))
}

/// Return the parsed canonical cluster-agnostic IDL for a given target and surface.
#[must_use]
pub fn idl_for(target: IdlTarget, surface: IdlSurface) -> &'static Value {
    match (target, surface) {
        (IdlTarget::Deployed, IdlSurface::Public) => {
            static V: OnceLock<Value> = OnceLock::new();
            V.get_or_init(|| parse_bundled_idl(IDL_DEPLOYED_PUBLIC_JSON))
        }
        (IdlTarget::Deployed, IdlSurface::Admin) => {
            static V: OnceLock<Value> = OnceLock::new();
            V.get_or_init(|| parse_bundled_idl(IDL_DEPLOYED_JSON))
        }
        (IdlTarget::Latest, IdlSurface::Public) => {
            static V: OnceLock<Value> = OnceLock::new();
            V.get_or_init(|| parse_bundled_idl(IDL_LATEST_PUBLIC_JSON))
        }
        (IdlTarget::Latest, IdlSurface::Admin) => {
            static V: OnceLock<Value> = OnceLock::new();
            V.get_or_init(|| parse_bundled_idl(IDL_LATEST_JSON))
        }
    }
}

/// Default mainnet program id (`synatfE5AvWtbDT9sSvDsF9gmeqR9qeq3FA84bhxWur`).
#[must_use]
pub const fn program_id() -> Pubkey {
    PROGRAM_ID
}

/// SPL Token program id (`TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA`).
#[must_use]
pub const fn token_program_id() -> Pubkey {
    TOKEN_PROGRAM_ID
}

/// SPL Associated Token Account program id (`ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL`).
#[must_use]
pub const fn associated_token_program_id() -> Pubkey {
    ASSOCIATED_TOKEN_PROGRAM_ID
}

/// Solana System program id (`11111111111111111111111111111111`).
#[must_use]
pub const fn system_program_id() -> Pubkey {
    SYSTEM_PROGRAM_ID
}

/// Derive a program address from `seeds` and `program`, failing if it lies on the Ed25519 curve.
///
/// # Errors
///
/// Returns [`Error::SeedTooLong`] if `seeds.len() > 16` or any seed exceeds 32 bytes, or
/// [`Error::OnCurve`] if the derived point decompresses onto Ed25519.
pub fn create_program_address(seeds: &[&[u8]], program: &Pubkey) -> Result<Pubkey, Error> {
    if seeds.len() > MAX_SEEDS {
        return Err(Error::SeedTooLong);
    }
    let mut hasher = Sha256::new();
    for seed in seeds {
        if seed.len() > MAX_SEED_LEN {
            return Err(Error::SeedTooLong);
        }
        hasher.update(seed);
    }
    hasher.update(program.0);
    hasher.update(PDA_MARKER);
    let address = Pubkey(hasher.finalize().into());
    if address.is_on_curve() {
        return Err(Error::OnCurve);
    }
    Ok(address)
}

/// Returns `(address, bump)` for the first bump from `255` down that is off the curve.
///
/// # Errors
///
/// Returns [`Error::SeedTooLong`] if `seeds.len() > 15` or any seed exceeds 32 bytes, or
/// [`Error::NoBump`] if all 256 bumps lie on the curve.
pub fn find_program_address(seeds: &[&[u8]], program: &Pubkey) -> Result<(Pubkey, u8), Error> {
    if seeds.len() >= MAX_SEEDS {
        return Err(Error::SeedTooLong);
    }
    let mut prefix = Sha256::new();
    for seed in seeds {
        if seed.len() > MAX_SEED_LEN {
            return Err(Error::SeedTooLong);
        }
        prefix.update(seed);
    }
    for bump in (0..=u8::MAX).rev() {
        let mut hasher = prefix.clone();
        hasher.update([bump]);
        hasher.update(program.0);
        hasher.update(PDA_MARKER);
        let address = Pubkey(hasher.finalize().into());
        if !address.is_on_curve() {
            return Ok((address, bump));
        }
    }
    Err(Error::NoBump)
}

#[allow(clippy::expect_used)] // Internal PDA helpers pass <= 3 short seeds, guaranteed <= 32 bytes and <= 15 seeds.
fn must_find_pda(seeds: &[&[u8]], program: &Pubkey) -> Pubkey {
    find_program_address(seeds, program)
        .expect("short protocol seeds find a valid bump")
        .0
}

fn write_u64_decimal(mut n: u64, buf: &mut [u8; 20]) -> &[u8] {
    let mut idx = buf.len();
    loop {
        idx -= 1;
        if let Some(slot) = buf.get_mut(idx) {
            *slot = match n % 10 {
                0 => b'0',
                1 => b'1',
                2 => b'2',
                3 => b'3',
                4 => b'4',
                5 => b'5',
                6 => b'6',
                7 => b'7',
                8 => b'8',
                _ => b'9',
            };
        }
        n /= 10;
        if n == 0 {
            break;
        }
    }
    buf.split_at(idx).1
}

/// Derive the `global` PDA for a given `program`.
#[must_use]
pub fn global_address_for(program: &Pubkey) -> Pubkey {
    must_find_pda(&[b"global"], program)
}

/// Derive the `global` PDA for [`program_id()`].
#[must_use]
pub fn global_address() -> Pubkey {
    global_address_for(&PROGRAM_ID)
}

/// Derive the `pool-{pool_id}` PDA for a given `program`.
#[must_use]
pub fn pool_address_for(program: &Pubkey, pool_id: u64) -> Pubkey {
    let mut pool_buf = [0u8; 20];
    let digits = write_u64_decimal(pool_id, &mut pool_buf);
    let mut seed = [0u8; 25];
    let (prefix, rest) = seed.split_at_mut(5);
    prefix.copy_from_slice(b"pool-");
    if let Some(dst) = rest.get_mut(..digits.len()) {
        dst.copy_from_slice(digits);
    }
    let total_len = 5 + digits.len();
    must_find_pda(&[seed.split_at(total_len).0], program)
}

/// Derive the `pool-{pool_id}` PDA for [`program_id()`].
#[must_use]
pub fn pool_address(pool_id: u64) -> Pubkey {
    pool_address_for(&PROGRAM_ID, pool_id)
}

/// The claim record an unstake creates; `nonce` is the pool's nonce before the unstake.
#[must_use]
pub fn claim_address_for(program: &Pubkey, pool_id: u64, nonce: u64) -> Pubkey {
    let mut pool_buf = [0u8; 20];
    let pool_digits = write_u64_decimal(pool_id, &mut pool_buf);
    let mut prefix_buf = [0u8; 27];
    let (tag, after_tag) = prefix_buf.split_at_mut(6);
    tag.copy_from_slice(b"claim-");
    if let Some(dst) = after_tag.get_mut(..pool_digits.len()) {
        dst.copy_from_slice(pool_digits);
    }
    if let Some(dash) = after_tag.get_mut(pool_digits.len()) {
        *dash = b'-';
    }
    let prefix_len = 6 + pool_digits.len() + 1;

    let mut nonce_buf = [0u8; 20];
    let nonce_digits = write_u64_decimal(nonce, &mut nonce_buf);

    must_find_pda(&[prefix_buf.split_at(prefix_len).0, nonce_digits], program)
}

/// The claim record an unstake creates; `nonce` is the pool's nonce before the unstake.
#[must_use]
pub fn claim_address(pool_id: u64, nonce: u64) -> Pubkey {
    claim_address_for(&PROGRAM_ID, pool_id, nonce)
}

/// Derive a per-user `ClaimRecord` v2 PDA (`["claim-v2", pool, signer, claim_seed_le]`) for `program`.
#[must_use]
pub fn claim_v2_address_for(
    program: &Pubkey,
    pool_id: u64,
    signer: &Pubkey,
    claim_seed: u64,
) -> Pubkey {
    let pool = pool_address_for(program, pool_id);
    let seed_bytes = claim_seed.to_le_bytes();
    must_find_pda(&[b"claim-v2", &pool.0, &signer.0, &seed_bytes], program)
}

/// Derive a per-user `ClaimRecord` v2 PDA for [`program_id()`].
#[must_use]
pub fn claim_v2_address(pool_id: u64, signer: &Pubkey, claim_seed: u64) -> Pubkey {
    claim_v2_address_for(&PROGRAM_ID, pool_id, signer, claim_seed)
}

/// Target PDA resolution mode for fulfilling a [`ClaimRecord`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ClaimTarget {
    /// Legacy pool-scoped PDA: `["claim-{pool_id}-", "{nonce}"]`.
    LegacyNonce(u64),
    /// Per-user v2 PDA (`unstake_v2`): `["claim-v2", pool, claimer, claim_seed_le]`.
    V2Seed(u64),
    /// Explicit pre-resolved `ClaimRecord` account address.
    Address(Pubkey),
}

impl ClaimTarget {
    /// Resolve the `ClaimRecord` PDA or explicit address for `(program_id, pool_id, claimer)`.
    ///
    /// # Errors
    ///
    /// Returns [`Error::DefaultPubkey`] if `Self::Address` is the default pubkey.
    pub fn resolve(
        self,
        program_id: &Pubkey,
        pool_id: u64,
        claimer: &Pubkey,
    ) -> Result<Pubkey, Error> {
        match self {
            Self::LegacyNonce(nonce) => Ok(claim_address_for(program_id, pool_id, nonce)),
            Self::V2Seed(claim_seed) => {
                Ok(claim_v2_address_for(program_id, pool_id, claimer, claim_seed))
            }
            Self::Address(address) => {
                reject_default_pubkey(&address, "claim_record")?;
                Ok(address)
            }
        }
    }
}

/// Derive the canonical SPL Associated Token Account for `owner` and `mint`.
#[must_use]
pub fn associated_token_address(owner: &Pubkey, mint: &Pubkey) -> Pubkey {
    let seeds: [&[u8]; 3] = [&owner.0, &TOKEN_PROGRAM_ID.0, &mint.0];
    must_find_pda(&seeds, &ASSOCIATED_TOKEN_PROGRAM_ID)
}

/// Preview minted receipt token base units using exact on-chain integer math:
/// `floor(amount * RATE_SCALE / stake_rate)`.
///
/// ```
/// use synatra_client::{preview_stake, Error};
///
/// assert_eq!(preview_stake(1_000_000, 100_000), Ok(1_000_000));
/// assert_eq!(preview_stake(u64::MAX, 99_999), Err(Error::ArithmeticOverflow));
/// ```
///
/// # Errors
///
/// Returns [`Error::ZeroAmount`] if `amount == 0`, [`Error::ZeroRate`] if `stake_rate == 0`,
/// or [`Error::ArithmeticOverflow`] if the result exceeds `u64::MAX`.
pub fn preview_stake(amount: u64, stake_rate: u64) -> Result<u64, Error> {
    if amount == 0 {
        return Err(Error::ZeroAmount);
    }
    if stake_rate == 0 {
        return Err(Error::ZeroRate);
    }
    let out = (u128::from(amount) * u128::from(RATE_SCALE)) / u128::from(stake_rate);
    u64::try_from(out).map_err(|_| Error::ArithmeticOverflow)
}

/// Preview underlying base units owed for an unstake using exact on-chain integer math:
/// `floor(receipt_amount * unstake_rate / RATE_SCALE)`.
///
/// ```
/// use synatra_client::{preview_unstake, Error};
///
/// assert_eq!(preview_unstake(1_000_000, 104_000), Ok(1_040_000));
/// assert_eq!(preview_unstake(u64::MAX, 104_000), Err(Error::ArithmeticOverflow));
/// ```
///
/// # Errors
///
/// Returns [`Error::ZeroAmount`] if `receipt_amount == 0`, [`Error::ZeroRate`] if
/// `unstake_rate == 0`, or [`Error::ArithmeticOverflow`] if the result exceeds `u64::MAX`.
pub fn preview_unstake(receipt_amount: u64, unstake_rate: u64) -> Result<u64, Error> {
    if receipt_amount == 0 {
        return Err(Error::ZeroAmount);
    }
    if unstake_rate == 0 {
        return Err(Error::ZeroRate);
    }
    let out = (u128::from(receipt_amount) * u128::from(unstake_rate)) / u128::from(RATE_SCALE);
    u64::try_from(out).map_err(|_| Error::ArithmeticOverflow)
}

/// Solana instruction account metadata.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AccountMeta {
    pub pubkey: Pubkey,
    pub is_signer: bool,
    pub is_writable: bool,
}

/// Offline unsigned Solana instruction.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Instruction {
    pub program_id: Pubkey,
    pub accounts: Vec<AccountMeta>,
    pub data: Vec<u8>,
}

pub(crate) const fn meta(pubkey: Pubkey, is_signer: bool, is_writable: bool) -> AccountMeta {
    AccountMeta {
        pubkey,
        is_signer,
        is_writable,
    }
}

pub(crate) fn reject_default_pubkey(key: &Pubkey, field: &'static str) -> Result<(), Error> {
    if *key == SYSTEM_PROGRAM_ID {
        return Err(Error::DefaultPubkey(field));
    }
    Ok(())
}

pub(crate) fn reject_native_sol_mint(mint: &Pubkey, field: &'static str) -> Result<(), Error> {
    if *mint == NATIVE_SOL_MINT_KEY {
        return Err(Error::PoolTypeMismatch(field));
    }
    Ok(())
}

pub(crate) fn require_latest_target(name: &'static str, config: &ClientConfig) -> Result<(), Error> {
    if config.idl_target == IdlTarget::Deployed {
        return Err(Error::UnsupportedInstruction {
            name: name.to_owned(),
            target: IdlTarget::Deployed,
        });
    }
    Ok(())
}

/// Stake `amount` lamports into a SOL pool with explicit config and optional separate fee payer.
///
/// # Errors
///
/// Returns [`Error::ZeroAmount`] if `amount == 0` or [`Error::DefaultPubkey`] if
/// `receipt_mint` is the default pubkey.
pub fn stake_sol_with_config(
    user: &Pubkey,
    pool_id: u64,
    receipt_mint: &Pubkey,
    amount: u64,
    payer: Option<&Pubkey>,
    config: &ClientConfig,
) -> Result<Instruction, Error> {
    if amount == 0 {
        return Err(Error::ZeroAmount);
    }
    reject_default_pubkey(receipt_mint, "receipt_mint")?;
    let fee_payer = match payer {
        Some(p) => *p,
        None => *user,
    };
    let accounts = vec![
        meta(*user, true, true),
        meta(fee_payer, true, true),
        meta(pool_address_for(&config.program_id, pool_id), false, true),
        meta(*receipt_mint, false, true),
        meta(associated_token_address(user, receipt_mint), false, true),
        meta(ASSOCIATED_TOKEN_PROGRAM_ID, false, false),
        meta(TOKEN_PROGRAM_ID, false, false),
        meta(SYSTEM_PROGRAM_ID, false, false),
    ];
    let mut data = Vec::with_capacity(16);
    data.extend_from_slice(&STAKE_SOL_DISC);
    data.extend_from_slice(&amount.to_le_bytes());
    Ok(Instruction {
        program_id: config.program_id,
        accounts,
        data,
    })
}

/// Stake `amount` lamports into a SOL pool; mints the pool's receipt token to `user`.
///
/// # Errors
///
/// Returns [`Error::ZeroAmount`] if `amount == 0` or [`Error::DefaultPubkey`] if
/// `receipt_mint` is the default pubkey.
pub fn stake_sol(
    user: &Pubkey,
    pool_id: u64,
    receipt_mint: &Pubkey,
    amount: u64,
) -> Result<Instruction, Error> {
    stake_sol_with_config(
        user,
        pool_id,
        receipt_mint,
        amount,
        None,
        &ClientConfig::deployed(),
    )
}

/// Stake `amount` base units of an SPL token with explicit config and optional separate fee payer.
///
/// # Errors
///
/// Returns [`Error::ZeroAmount`] if `amount == 0`, [`Error::DefaultPubkey`] if `stake_mint` or
/// `receipt_mint` is the default pubkey, [`Error::PoolTypeMismatch`] if `stake_mint` is
/// [`NATIVE_SOL_MINT`], or [`Error::InvalidStakeToken`] if `stake_mint == receipt_mint`.
pub fn stake_token_with_config(
    user: &Pubkey,
    pool_id: u64,
    stake_mint: &Pubkey,
    receipt_mint: &Pubkey,
    amount: u64,
    payer: Option<&Pubkey>,
    config: &ClientConfig,
) -> Result<Instruction, Error> {
    if amount == 0 {
        return Err(Error::ZeroAmount);
    }
    reject_default_pubkey(stake_mint, "stake_mint")?;
    reject_native_sol_mint(stake_mint, "stake_mint")?;
    reject_default_pubkey(receipt_mint, "receipt_mint")?;
    if stake_mint == receipt_mint {
        return Err(Error::InvalidStakeToken);
    }
    let fee_payer = match payer {
        Some(p) => *p,
        None => *user,
    };
    let pool = pool_address_for(&config.program_id, pool_id);
    let accounts = vec![
        meta(*user, true, false),
        meta(fee_payer, true, true),
        meta(pool, false, false),
        meta(*stake_mint, false, false),
        meta(*receipt_mint, false, true),
        meta(associated_token_address(user, stake_mint), false, true),
        meta(associated_token_address(user, receipt_mint), false, true),
        meta(associated_token_address(&pool, stake_mint), false, true),
        meta(ASSOCIATED_TOKEN_PROGRAM_ID, false, false),
        meta(TOKEN_PROGRAM_ID, false, false),
        meta(SYSTEM_PROGRAM_ID, false, false),
    ];
    let mut data = Vec::with_capacity(16);
    data.extend_from_slice(&STAKE_TOKEN_DISC);
    data.extend_from_slice(&amount.to_le_bytes());
    Ok(Instruction {
        program_id: config.program_id,
        accounts,
        data,
    })
}

/// Stake `amount` base units of an SPL token (USDC, BTC, ETH, HYPE, ZEC, etc.) into its pool.
///
/// # Errors
///
/// Returns [`Error::ZeroAmount`] if `amount == 0`, [`Error::DefaultPubkey`] if `stake_mint` or
/// `receipt_mint` is the default pubkey, [`Error::PoolTypeMismatch`] if `stake_mint` is
/// [`NATIVE_SOL_MINT`], or [`Error::InvalidStakeToken`] if `stake_mint == receipt_mint`.
pub fn stake_token(
    user: &Pubkey,
    pool_id: u64,
    stake_mint: &Pubkey,
    receipt_mint: &Pubkey,
    amount: u64,
) -> Result<Instruction, Error> {
    stake_token_with_config(
        user,
        pool_id,
        stake_mint,
        receipt_mint,
        amount,
        None,
        &ClientConfig::deployed(),
    )
}

/// Burn `receipt_amount` receipt tokens and open a claim with explicit config and optional payer.
///
/// # Errors
///
/// Returns [`Error::ZeroAmount`] if `receipt_amount == 0` or [`Error::DefaultPubkey`] if
/// `receipt_mint` is the default pubkey.
pub fn unstake_with_config(
    user: &Pubkey,
    pool_id: u64,
    receipt_mint: &Pubkey,
    nonce: u64,
    receipt_amount: u64,
    payer: Option<&Pubkey>,
    config: &ClientConfig,
) -> Result<Instruction, Error> {
    if receipt_amount == 0 {
        return Err(Error::ZeroAmount);
    }
    reject_default_pubkey(receipt_mint, "receipt_mint")?;
    let fee_payer = match payer {
        Some(p) => *p,
        None => *user,
    };
    let pool = pool_address_for(&config.program_id, pool_id);
    let user_receipt_ata = associated_token_address(user, receipt_mint);
    let claim_record = claim_address_for(&config.program_id, pool_id, nonce);
    let accounts = vec![
        meta(*user, true, false),
        meta(fee_payer, true, true),
        meta(pool, false, true),
        meta(*receipt_mint, false, true),
        meta(user_receipt_ata, false, true),
        meta(claim_record, false, true),
        meta(ASSOCIATED_TOKEN_PROGRAM_ID, false, false),
        meta(TOKEN_PROGRAM_ID, false, false),
        meta(SYSTEM_PROGRAM_ID, false, false),
    ];
    let mut data = Vec::with_capacity(16);
    data.extend_from_slice(&UNSTAKE_DISC);
    data.extend_from_slice(&receipt_amount.to_le_bytes());
    Ok(Instruction {
        program_id: config.program_id,
        accounts,
        data,
    })
}

/// Burn `receipt_amount` receipt tokens and open a claim; `nonce` is the pool's nonce now.
///
/// # Errors
///
/// Returns [`Error::ZeroAmount`] if `receipt_amount == 0` or [`Error::DefaultPubkey`] if
/// `receipt_mint` is the default pubkey.
pub fn unstake(
    user: &Pubkey,
    pool_id: u64,
    receipt_mint: &Pubkey,
    nonce: u64,
    receipt_amount: u64,
) -> Result<Instruction, Error> {
    unstake_with_config(
        user,
        pool_id,
        receipt_mint,
        nonce,
        receipt_amount,
        None,
        &ClientConfig::deployed(),
    )
}

/// Stake into a decoded pool with explicit config and optional separate fee payer.
///
/// # Errors
///
/// Propagates validation errors from [`stake_sol_with_config`] or [`stake_token_with_config`].
pub fn stake_with_config(
    pool: &Pool,
    user: &Pubkey,
    amount: u64,
    payer: Option<&Pubkey>,
    config: &ClientConfig,
) -> Result<Instruction, Error> {
    if pool.stake_token == NATIVE_SOL_MINT_KEY {
        stake_sol_with_config(user, pool.id, &pool.receipt_token, amount, payer, config)
    } else {
        stake_token_with_config(
            user,
            pool.id,
            &pool.stake_token,
            &pool.receipt_token,
            amount,
            payer,
            config,
        )
    }
}

/// Stake into a decoded pool, choosing `stake_sol` or `stake_token` like the JS client.
///
/// # Errors
///
/// Propagates validation errors from [`stake_with_config`].
pub fn stake(pool: &Pool, user: &Pubkey, amount: u64) -> Result<Instruction, Error> {
    stake_with_config(pool, user, amount, None, &ClientConfig::deployed())
}

/// Build an unsigned `unstake_v2` instruction targeting a per-user `claim-v2` PDA (`IdlTarget::Latest`).
///
/// # Errors
///
/// Returns [`Error::UnsupportedInstruction`] on [`IdlTarget::Deployed`], [`Error::ZeroAmount`]
/// if `receipt_amount == 0`, or [`Error::DefaultPubkey`] if `receipt_mint` is the default pubkey.
pub fn unstake_v2_with_config(
    user: &Pubkey,
    pool_id: u64,
    receipt_mint: &Pubkey,
    receipt_amount: u64,
    claim_seed: u64,
    payer: Option<&Pubkey>,
    config: &ClientConfig,
) -> Result<Instruction, Error> {
    require_latest_target("unstake_v2", config)?;
    if receipt_amount == 0 {
        return Err(Error::ZeroAmount);
    }
    reject_default_pubkey(receipt_mint, "receipt_mint")?;
    let fee_payer = match payer {
        Some(p) => *p,
        None => *user,
    };
    let pool = pool_address_for(&config.program_id, pool_id);
    let user_receipt_ata = associated_token_address(user, receipt_mint);
    let claim_record = claim_v2_address_for(&config.program_id, pool_id, user, claim_seed);
    let accounts = vec![
        meta(*user, true, false),
        meta(fee_payer, true, true),
        meta(pool, false, false),
        meta(*receipt_mint, false, true),
        meta(user_receipt_ata, false, true),
        meta(claim_record, false, true),
        meta(TOKEN_PROGRAM_ID, false, false),
        meta(SYSTEM_PROGRAM_ID, false, false),
    ];
    let mut data = Vec::with_capacity(24);
    data.extend_from_slice(&UNSTAKE_V2_DISC);
    data.extend_from_slice(&receipt_amount.to_le_bytes());
    data.extend_from_slice(&claim_seed.to_le_bytes());
    Ok(Instruction {
        program_id: config.program_id,
        accounts,
        data,
    })
}

/// Build an unsigned `unstake_v2` instruction targeting [`IdlTarget::Latest`].
///
/// # Errors
///
/// See [`unstake_v2_with_config`].
pub fn unstake_v2(
    user: &Pubkey,
    pool_id: u64,
    receipt_mint: &Pubkey,
    receipt_amount: u64,
    claim_seed: u64,
) -> Result<Instruction, Error> {
    unstake_v2_with_config(
        user,
        pool_id,
        receipt_mint,
        receipt_amount,
        claim_seed,
        None,
        &ClientConfig::latest(),
    )
}

/// Build an unsigned `instant_unstake_sol` instruction (`Unwinding`-only, `IdlTarget::Latest`).
///
/// # Errors
///
/// Returns [`Error::UnsupportedInstruction`] on [`IdlTarget::Deployed`], [`Error::ZeroAmount`]
/// if `receipt_amount == 0`, or [`Error::DefaultPubkey`] if `receipt_mint` is the default pubkey.
pub fn instant_unstake_sol_with_config(
    user: &Pubkey,
    pool_id: u64,
    receipt_mint: &Pubkey,
    receipt_amount: u64,
    min_payout_out: u64,
    config: &ClientConfig,
) -> Result<Instruction, Error> {
    require_latest_target("instant_unstake_sol", config)?;
    if receipt_amount == 0 {
        return Err(Error::ZeroAmount);
    }
    reject_default_pubkey(receipt_mint, "receipt_mint")?;
    let accounts = vec![
        meta(*user, true, true),
        meta(pool_address_for(&config.program_id, pool_id), false, true),
        meta(*receipt_mint, false, true),
        meta(associated_token_address(user, receipt_mint), false, true),
        meta(TOKEN_PROGRAM_ID, false, false),
    ];
    let mut data = Vec::with_capacity(24);
    data.extend_from_slice(&INSTANT_UNSTAKE_SOL_DISC);
    data.extend_from_slice(&receipt_amount.to_le_bytes());
    data.extend_from_slice(&min_payout_out.to_le_bytes());
    Ok(Instruction {
        program_id: config.program_id,
        accounts,
        data,
    })
}

/// Build an unsigned `instant_unstake_sol` instruction targeting [`IdlTarget::Latest`].
///
/// # Errors
///
/// See [`instant_unstake_sol_with_config`].
pub fn instant_unstake_sol(
    user: &Pubkey,
    pool_id: u64,
    receipt_mint: &Pubkey,
    receipt_amount: u64,
    min_payout_out: u64,
) -> Result<Instruction, Error> {
    instant_unstake_sol_with_config(
        user,
        pool_id,
        receipt_mint,
        receipt_amount,
        min_payout_out,
        &ClientConfig::latest(),
    )
}

/// Build an unsigned `instant_unstake_token` instruction (`Unwinding`-only, `IdlTarget::Latest`).
///
/// # Errors
///
/// Returns [`Error::UnsupportedInstruction`] on [`IdlTarget::Deployed`], [`Error::ZeroAmount`]
/// if `receipt_amount == 0`, [`Error::DefaultPubkey`] if either mint is the default pubkey,
/// [`Error::PoolTypeMismatch`] if `stake_mint` is [`NATIVE_SOL_MINT`], or
/// [`Error::InvalidStakeToken`] if `stake_mint == receipt_mint`.
// Mirrors the 7-parameter Solana instruction signature alongside explicit ClientConfig.
#[allow(clippy::too_many_arguments)]
pub fn instant_unstake_token_with_config(
    user: &Pubkey,
    pool_id: u64,
    stake_mint: &Pubkey,
    receipt_mint: &Pubkey,
    receipt_amount: u64,
    min_payout_out: u64,
    payer: Option<&Pubkey>,
    config: &ClientConfig,
) -> Result<Instruction, Error> {
    require_latest_target("instant_unstake_token", config)?;
    if receipt_amount == 0 {
        return Err(Error::ZeroAmount);
    }
    reject_default_pubkey(stake_mint, "stake_mint")?;
    reject_native_sol_mint(stake_mint, "stake_mint")?;
    reject_default_pubkey(receipt_mint, "receipt_mint")?;
    if stake_mint == receipt_mint {
        return Err(Error::InvalidStakeToken);
    }
    let fee_payer = match payer {
        Some(p) => *p,
        None => *user,
    };
    let pool = pool_address_for(&config.program_id, pool_id);
    let accounts = vec![
        meta(*user, true, false),
        meta(fee_payer, true, true),
        meta(pool, false, false),
        meta(*stake_mint, false, false),
        meta(*receipt_mint, false, true),
        meta(associated_token_address(user, receipt_mint), false, true),
        meta(associated_token_address(&pool, stake_mint), false, true),
        meta(associated_token_address(user, stake_mint), false, true),
        meta(ASSOCIATED_TOKEN_PROGRAM_ID, false, false),
        meta(TOKEN_PROGRAM_ID, false, false),
        meta(SYSTEM_PROGRAM_ID, false, false),
    ];
    let mut data = Vec::with_capacity(24);
    data.extend_from_slice(&INSTANT_UNSTAKE_TOKEN_DISC);
    data.extend_from_slice(&receipt_amount.to_le_bytes());
    data.extend_from_slice(&min_payout_out.to_le_bytes());
    Ok(Instruction {
        program_id: config.program_id,
        accounts,
        data,
    })
}

/// Build an unsigned `instant_unstake_token` instruction targeting [`IdlTarget::Latest`].
///
/// # Errors
///
/// See [`instant_unstake_token_with_config`].
pub fn instant_unstake_token(
    user: &Pubkey,
    pool_id: u64,
    stake_mint: &Pubkey,
    receipt_mint: &Pubkey,
    receipt_amount: u64,
    min_payout_out: u64,
) -> Result<Instruction, Error> {
    instant_unstake_token_with_config(
        user,
        pool_id,
        stake_mint,
        receipt_mint,
        receipt_amount,
        min_payout_out,
        None,
        &ClientConfig::latest(),
    )
}

/// Build an unsigned instant unstake instruction for a decoded [`Pool`].
///
/// # Errors
///
/// Returns [`Error::SeparatePayerUnsupported`] if a different `payer` is passed for a native SOL
/// pool, or propagates validation errors from [`instant_unstake_sol_with_config`] /
/// [`instant_unstake_token_with_config`].
pub fn instant_unstake_with_config(
    pool: &Pool,
    user: &Pubkey,
    receipt_amount: u64,
    min_payout_out: u64,
    payer: Option<&Pubkey>,
    config: &ClientConfig,
) -> Result<Instruction, Error> {
    if pool.stake_token == NATIVE_SOL_MINT_KEY {
        if let Some(fee_payer) = payer {
            if fee_payer != user {
                return Err(Error::SeparatePayerUnsupported("instant_unstake_sol"));
            }
        }
        instant_unstake_sol_with_config(
            user,
            pool.id,
            &pool.receipt_token,
            receipt_amount,
            min_payout_out,
            config,
        )
    } else {
        instant_unstake_token_with_config(
            user,
            pool.id,
            &pool.stake_token,
            &pool.receipt_token,
            receipt_amount,
            min_payout_out,
            payer,
            config,
        )
    }
}

/// Build an unsigned instant unstake instruction targeting [`IdlTarget::Latest`].
///
/// # Errors
///
/// See [`instant_unstake_with_config`].
pub fn instant_unstake(
    pool: &Pool,
    user: &Pubkey,
    receipt_amount: u64,
    min_payout_out: u64,
) -> Result<Instruction, Error> {
    instant_unstake_with_config(
        pool,
        user,
        receipt_amount,
        min_payout_out,
        None,
        &ClientConfig::latest(),
    )
}

/// Build an unsigned permissionless `fulfill_sol_from_treasury` instruction (`IdlTarget::Latest`).
///
/// # Errors
///
/// Returns [`Error::UnsupportedInstruction`] on [`IdlTarget::Deployed`] or [`Error::DefaultPubkey`]
/// if `claim_record` or `claimer` is the default pubkey.
pub fn fulfill_sol_from_treasury_with_config(
    signer: &Pubkey,
    pool_id: u64,
    claim_record: &Pubkey,
    claimer: &Pubkey,
    config: &ClientConfig,
) -> Result<Instruction, Error> {
    require_latest_target("fulfill_sol_from_treasury", config)?;
    reject_default_pubkey(claim_record, "claim_record")?;
    reject_default_pubkey(claimer, "claimer")?;
    let accounts = vec![
        meta(*signer, true, false),
        meta(pool_address_for(&config.program_id, pool_id), false, true),
        meta(*claim_record, false, true),
        meta(*claimer, false, true),
    ];
    Ok(Instruction {
        program_id: config.program_id,
        accounts,
        data: FULFILL_SOL_FROM_TREASURY_DISC.to_vec(),
    })
}

/// Build an unsigned permissionless `fulfill_sol_from_treasury` instruction targeting [`IdlTarget::Latest`].
///
/// # Errors
///
/// See [`fulfill_sol_from_treasury_with_config`].
pub fn fulfill_sol_from_treasury(
    signer: &Pubkey,
    pool_id: u64,
    claim_record: &Pubkey,
    claimer: &Pubkey,
) -> Result<Instruction, Error> {
    fulfill_sol_from_treasury_with_config(
        signer,
        pool_id,
        claim_record,
        claimer,
        &ClientConfig::latest(),
    )
}

/// Build an unsigned permissionless `fulfill_token_from_treasury` instruction (`IdlTarget::Latest`).
///
/// # Errors
///
/// Returns [`Error::UnsupportedInstruction`] on [`IdlTarget::Deployed`], [`Error::DefaultPubkey`]
/// if `claim_record`, `stake_token`, or `claimer` is the default pubkey, or
/// [`Error::PoolTypeMismatch`] if `stake_token` is [`NATIVE_SOL_MINT`].
pub fn fulfill_token_from_treasury_with_config(
    signer: &Pubkey,
    pool_id: u64,
    claim_record: &Pubkey,
    stake_token: &Pubkey,
    claimer: &Pubkey,
    config: &ClientConfig,
) -> Result<Instruction, Error> {
    require_latest_target("fulfill_token_from_treasury", config)?;
    reject_default_pubkey(claim_record, "claim_record")?;
    reject_default_pubkey(stake_token, "stake_token")?;
    reject_native_sol_mint(stake_token, "stake_token")?;
    reject_default_pubkey(claimer, "claimer")?;
    let pool = pool_address_for(&config.program_id, pool_id);
    let accounts = vec![
        meta(*signer, true, true),
        meta(pool, false, false),
        meta(*claim_record, false, true),
        meta(*stake_token, false, false),
        meta(*claimer, false, false),
        meta(associated_token_address(&pool, stake_token), false, true),
        meta(associated_token_address(claimer, stake_token), false, true),
        meta(ASSOCIATED_TOKEN_PROGRAM_ID, false, false),
        meta(TOKEN_PROGRAM_ID, false, false),
        meta(SYSTEM_PROGRAM_ID, false, false),
    ];
    Ok(Instruction {
        program_id: config.program_id,
        accounts,
        data: FULFILL_TOKEN_FROM_TREASURY_DISC.to_vec(),
    })
}

/// Build an unsigned permissionless `fulfill_token_from_treasury` instruction targeting [`IdlTarget::Latest`].
///
/// # Errors
///
/// See [`fulfill_token_from_treasury_with_config`].
pub fn fulfill_token_from_treasury(
    signer: &Pubkey,
    pool_id: u64,
    claim_record: &Pubkey,
    stake_token: &Pubkey,
    claimer: &Pubkey,
) -> Result<Instruction, Error> {
    fulfill_token_from_treasury_with_config(
        signer,
        pool_id,
        claim_record,
        stake_token,
        claimer,
        &ClientConfig::latest(),
    )
}

/// A decoded account field.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Field {
    U8(u8),
    U64(u64),
    I64(i64),
    Pubkey(Pubkey),
    Bool(bool),
    PoolLifecycle(PoolLifecycle),
}

const fn decode_bool(byte: u8) -> Result<bool, Error> {
    match byte {
        0 => Ok(false),
        1 => Ok(true),
        other => Err(Error::InvalidBool(other)),
    }
}

struct Cursor<'a> {
    bytes: &'a [u8],
}

impl<'a> Cursor<'a> {
    const fn new(bytes: &'a [u8]) -> Self {
        Self { bytes }
    }

    fn take<const N: usize>(&mut self, account: &str) -> Result<[u8; N], Error> {
        let Some(head) = self.bytes.get(..N) else {
            return Err(Error::TooShort(account.to_owned()));
        };
        let Some(tail) = self.bytes.get(N..) else {
            return Err(Error::TooShort(account.to_owned()));
        };
        self.bytes = tail;
        head.try_into()
            .map_err(|_| Error::TooShort(account.to_owned()))
    }

    fn read_u8(&mut self, account: &str) -> Result<u8, Error> {
        let [byte] = self.take::<1>(account)?;
        Ok(byte)
    }

    fn read_u64(&mut self, account: &str) -> Result<u64, Error> {
        Ok(u64::from_le_bytes(self.take::<8>(account)?))
    }

    fn read_i64(&mut self, account: &str) -> Result<i64, Error> {
        Ok(i64::from_le_bytes(self.take::<8>(account)?))
    }

    fn read_pubkey(&mut self, account: &str) -> Result<Pubkey, Error> {
        Ok(Pubkey(self.take::<32>(account)?))
    }

    fn read_bool(&mut self, account: &str) -> Result<bool, Error> {
        let [byte] = self.take::<1>(account)?;
        decode_bool(byte)
    }
}

fn parse_discriminator(value: &Value, name: &str) -> Result<[u8; 8], Error> {
    let arr = value
        .as_array()
        .ok_or_else(|| Error::InvalidAccountData(format!("{name}: missing discriminator array")))?;
    if arr.len() != 8 {
        return Err(Error::InvalidAccountData(format!(
            "{name}: expected 8-byte discriminator, got {}",
            arr.len()
        )));
    }
    let mut disc = [0u8; 8];
    for (slot, byte_val) in disc.iter_mut().zip(arr.iter()) {
        let raw = byte_val.as_u64().ok_or_else(|| {
            Error::InvalidAccountData(format!("{name}: non-integer discriminator byte"))
        })?;
        *slot = u8::try_from(raw).map_err(|_| {
            Error::InvalidAccountData(format!("{name}: discriminator byte {raw} out of u8 range"))
        })?;
    }
    Ok(disc)
}

/// Decode an account's raw data using a specific IDL target and surface.
///
/// # Errors
///
/// Returns [`Error::UnknownAccount`] if `name` is missing from the IDL,
/// [`Error::WrongDiscriminator`] if `data` is shorter than 8 bytes or has the wrong
/// discriminator, [`Error::TooShort`] if `data` is truncated, [`Error::InvalidBool`] if a
/// Borsh boolean byte is outside `0..=1`, or [`Error::InvalidAccountData`] if the IDL schema
/// contains an unexpected field definition.
pub fn decode_account_for(
    name: &str,
    data: &[u8],
    target: IdlTarget,
    surface: IdlSurface,
) -> Result<BTreeMap<String, Field>, Error> {
    let idl = idl_for(target, surface);
    let acc_entry = idl
        .get("accounts")
        .and_then(Value::as_array)
        .and_then(|all| {
            all.iter()
                .find(|a| a.get("name").and_then(Value::as_str) == Some(name))
        })
        .ok_or_else(|| Error::UnknownAccount(name.to_owned()))?;
    let disc_val = acc_entry
        .get("discriminator")
        .ok_or_else(|| Error::InvalidAccountData(format!("{name}: missing discriminator")))?;
    let discriminator = parse_discriminator(disc_val, name)?;
    let fields = idl
        .get("types")
        .and_then(Value::as_array)
        .and_then(|all| {
            all.iter()
                .find(|t| t.get("name").and_then(Value::as_str) == Some(name))
        })
        .and_then(|t| t.get("type"))
        .and_then(|t| t.get("fields"))
        .and_then(Value::as_array)
        .ok_or_else(|| Error::UnknownAccount(name.to_owned()))?;
    let Some((disc, rest)) = data.split_at_checked(8) else {
        return Err(Error::WrongDiscriminator(name.to_owned()));
    };
    if disc != discriminator {
        return Err(Error::WrongDiscriminator(name.to_owned()));
    }
    if name == "Pool"
        && data.len() != LEGACY_POOL_ACCOUNT_SIZE
        && data.len() < EXTENDED_POOL_ACCOUNT_SIZE
    {
        return Err(Error::TooShort("Pool".to_owned()));
    }
    let mut cursor = Cursor::new(rest);
    let mut out = BTreeMap::new();
    for field in fields {
        let field_name = field
            .get("name")
            .and_then(Value::as_str)
            .ok_or_else(|| Error::InvalidAccountData(format!("{name}: missing field name")))?;
        if name == "Pool" && field_name == "withdrawer" && data.len() == LEGACY_POOL_ACCOUNT_SIZE {
            out.insert(field_name.to_owned(), Field::Pubkey(SYSTEM_PROGRAM_ID));
            continue;
        }
        let kind = field.get("type").and_then(Value::as_str).ok_or_else(|| {
            Error::InvalidAccountData(format!("{name}.{field_name}: missing field type"))
        })?;
        let value = match kind {
            "u8" => Field::U8(cursor.read_u8(name)?),
            "u64" => Field::U64(cursor.read_u64(name)?),
            "i64" => Field::I64(cursor.read_i64(name)?),
            "pubkey" => Field::Pubkey(cursor.read_pubkey(name)?),
            "bool" => Field::Bool(cursor.read_bool(name)?),
            other => {
                return Err(Error::InvalidAccountData(format!(
                    "{name}.{field_name}: unsupported IDL type {other}"
                )));
            }
        };
        out.insert(field_name.to_owned(), value);
    }
    if name == "Pool" {
        let lifecycle = if data.len() == LEGACY_POOL_ACCOUNT_SIZE {
            PoolLifecycle::Active
        } else {
            let Some(&lifecycle_byte) = data.get(POOL_LIFECYCLE_OFFSET) else {
                return Err(Error::TooShort("Pool".to_owned()));
            };
            PoolLifecycle::from_wire(lifecycle_byte)?
        };
        out.insert("lifecycle".to_owned(), Field::PoolLifecycle(lifecycle));
    }
    Ok(out)
}

/// Decode a `Pool`, `ClaimRecord`, or `Global` account's raw data into its IDL fields.
///
/// # Errors
///
/// See [`decode_account_for`].
pub fn decode_account(name: &str, data: &[u8]) -> Result<BTreeMap<String, Field>, Error> {
    decode_account_for(name, data, IdlTarget::Deployed, IdlSurface::Admin)
}

/// Global protocol configuration account.
///
/// Legacy `48`-byte accounts decode with `pending_admin` set to the default pubkey
/// (`11111111111111111111111111111111`) and `pending_admin_ready_at` set to `0`.
/// Extended `>= 89`-byte accounts decode `pending_admin` at bytes `49..81` and
/// `pending_admin_ready_at` at bytes `81..89` (skipping the retired byte at offset `48`).
/// Partial `49..=88`-byte buffers fail closed with [`Error::TooShort`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Global {
    pub admin: Pubkey,
    pub count: u64,
    /// Deprecated: removed from the on-chain `Global` layout; always decodes as `false`.
    pub allow_public_pool_creation: bool,
    pub pending_admin: Pubkey,
    pub pending_admin_ready_at: i64,
}

/// A Synatra pool account. Rates are integers scaled by 100000 (`RATE_SCALE`).
///
/// Legacy un-migrated `176`-byte pools decode with `withdrawer` set to the default pubkey
/// (`11111111111111111111111111111111`) and `lifecycle` set to [`PoolLifecycle::Active`],
/// matching on-chain semantics. Extended `>= 325`-byte accounts decode `lifecycle` at byte
/// offset `324` (`176 + 32 + 58 * 2`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Pool {
    pub id: u64,
    pub manager: Pubkey,
    pub oracle: Pubkey,
    pub stake_token: Pubkey,
    pub receipt_token: Pubkey,
    pub stake_rate: u64,
    pub unstake_rate: u64,
    pub receipt_max_supply: u64,
    pub nonce: u64,
    pub withdrawer: Pubkey,
    pub lifecycle: PoolLifecycle,
}

/// A claim opened by an unstake; `fulfilled` means it has been paid.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ClaimRecord {
    pub pool_id: u64,
    pub claimer: Pubkey,
    pub nonce: u64,
    pub receipt_amount: u64,
    pub unstake_rate: u64,
    pub fulfilled: bool,
}

impl Global {
    /// Decode a [`Global`] account (`48`-byte legacy or `>= 89`-byte extended layout) directly
    /// from raw Borsh account bytes for [`IdlTarget::Deployed`] or [`IdlTarget::Latest`] without
    /// heap allocation.
    ///
    /// Legacy `48`-byte accounts decode with `pending_admin = 11111111111111111111111111111111`
    /// and `pending_admin_ready_at = 0`. Extended `>= 89`-byte accounts decode bytes `49..81`
    /// (`pending_admin`) and `81..89` (`pending_admin_ready_at`). Partial `49..=88`-byte buffers
    /// fail closed with [`Error::TooShort`].
    ///
    /// # Errors
    ///
    /// Returns [`Error::WrongDiscriminator`] or [`Error::TooShort`].
    pub fn decode_for(data: &[u8], _target: IdlTarget) -> Result<Self, Error> {
        let Some((disc, rest)) = data.split_at_checked(8) else {
            return Err(Error::WrongDiscriminator("Global".to_owned()));
        };
        if disc != GLOBAL_DISCRIMINATOR {
            return Err(Error::WrongDiscriminator("Global".to_owned()));
        }
        if data.len() > LEGACY_GLOBAL_ACCOUNT_SIZE && data.len() < GLOBAL_ACCOUNT_SIZE {
            return Err(Error::TooShort("Global".to_owned()));
        }
        let mut cursor = Cursor::new(rest);
        let admin = cursor.read_pubkey("Global")?;
        let count = cursor.read_u64("Global")?;
        let (pending_admin, pending_admin_ready_at) = if data.len() == LEGACY_GLOBAL_ACCOUNT_SIZE {
            (SYSTEM_PROGRAM_ID, 0)
        } else {
            let _legacy_reserved = cursor.read_u8("Global")?;
            let pending_admin = cursor.read_pubkey("Global")?;
            let pending_admin_ready_at = cursor.read_i64("Global")?;
            (pending_admin, pending_admin_ready_at)
        };
        Ok(Self {
            admin,
            count,
            allow_public_pool_creation: false,
            pending_admin,
            pending_admin_ready_at,
        })
    }

    /// Decode a [`Global`] account directly from raw Borsh account bytes without heap allocation.
    ///
    /// # Errors
    ///
    /// Returns [`Error::WrongDiscriminator`] or [`Error::TooShort`].
    pub fn decode(data: &[u8]) -> Result<Self, Error> {
        Self::decode_for(data, IdlTarget::Deployed)
    }
}

impl Pool {
    /// Decode a [`Pool`] account directly from raw Borsh account bytes for a specific
    /// [`IdlTarget`] without heap allocation.
    ///
    /// Both [`IdlTarget::Deployed`] and [`IdlTarget::Latest`] accept `176`-byte legacy pools
    /// (`withdrawer` = `11111111111111111111111111111111`, `lifecycle` = [`PoolLifecycle::Active`])
    /// and `>= 325`-byte migrated/new pools (decoding `withdrawer` and 1-byte `lifecycle` at
    /// offset `324`), while rejecting truncated `< 176` or partial `177..=324` buffers and unknown
    /// lifecycle bytes `>= 3`.
    ///
    /// # Errors
    ///
    /// Returns [`Error::WrongDiscriminator`], [`Error::TooShort`], or
    /// [`Error::InvalidPoolLifecycle`].
    pub fn decode_for(data: &[u8], _target: IdlTarget) -> Result<Self, Error> {
        let Some((disc, rest)) = data.split_at_checked(8) else {
            return Err(Error::WrongDiscriminator("Pool".to_owned()));
        };
        if disc != POOL_DISCRIMINATOR {
            return Err(Error::WrongDiscriminator("Pool".to_owned()));
        }
        let mut cursor = Cursor::new(rest);
        let id = cursor.read_u64("Pool")?;
        let manager = cursor.read_pubkey("Pool")?;
        let oracle = cursor.read_pubkey("Pool")?;
        let stake_token = cursor.read_pubkey("Pool")?;
        let receipt_token = cursor.read_pubkey("Pool")?;
        let stake_rate = cursor.read_u64("Pool")?;
        let unstake_rate = cursor.read_u64("Pool")?;
        let receipt_max_supply = cursor.read_u64("Pool")?;
        let nonce = cursor.read_u64("Pool")?;
        let (withdrawer, lifecycle) = if data.len() == LEGACY_POOL_ACCOUNT_SIZE {
            (SYSTEM_PROGRAM_ID, PoolLifecycle::Active)
        } else {
            let Some(&lifecycle_byte) = data.get(POOL_LIFECYCLE_OFFSET) else {
                return Err(Error::TooShort("Pool".to_owned()));
            };
            let withdrawer = cursor.read_pubkey("Pool")?;
            let lifecycle = PoolLifecycle::from_wire(lifecycle_byte)?;
            (withdrawer, lifecycle)
        };
        Ok(Self {
            id,
            manager,
            oracle,
            stake_token,
            receipt_token,
            stake_rate,
            unstake_rate,
            receipt_max_supply,
            nonce,
            withdrawer,
            lifecycle,
        })
    }

    /// Decode a [`Pool`] account directly from raw Borsh account bytes without heap allocation
    /// (accepts `176`-byte legacy and `>= 325`-byte migrated pools, rejects partial `177..=324`
    /// buffers and unknown lifecycle bytes).
    ///
    /// # Errors
    ///
    /// Returns [`Error::WrongDiscriminator`], [`Error::TooShort`], or
    /// [`Error::InvalidPoolLifecycle`].
    pub fn decode(data: &[u8]) -> Result<Self, Error> {
        Self::decode_for(data, IdlTarget::Latest)
    }
}

impl ClaimRecord {
    /// Decode a [`ClaimRecord`] account directly from raw Borsh account bytes without heap allocation.
    ///
    /// # Errors
    ///
    /// Returns [`Error::WrongDiscriminator`], [`Error::TooShort`], or [`Error::InvalidBool`].
    pub fn decode(data: &[u8]) -> Result<Self, Error> {
        let Some((disc, rest)) = data.split_at_checked(8) else {
            return Err(Error::WrongDiscriminator("ClaimRecord".to_owned()));
        };
        if disc != CLAIM_RECORD_DISCRIMINATOR {
            return Err(Error::WrongDiscriminator("ClaimRecord".to_owned()));
        }
        let mut cursor = Cursor::new(rest);
        Ok(Self {
            pool_id: cursor.read_u64("ClaimRecord")?,
            claimer: cursor.read_pubkey("ClaimRecord")?,
            nonce: cursor.read_u64("ClaimRecord")?,
            receipt_amount: cursor.read_u64("ClaimRecord")?,
            unstake_rate: cursor.read_u64("ClaimRecord")?,
            fulfilled: cursor.read_bool("ClaimRecord")?,
        })
    }
}
