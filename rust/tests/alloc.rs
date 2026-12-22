//! Isolated heap-allocation budget tests for hot-path operations.

#![allow(
    unsafe_code,
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing
)]

use std::alloc::{GlobalAlloc, Layout, System};
use std::fmt::Write as _;
use std::sync::atomic::{AtomicUsize, Ordering};

use base64::Engine as _;
use serde_json::Value;
use synatra_client::{
    admin::{self, CreatePoolParams},
    associated_token_address, claim_address, claim_v2_address, create_program_address,
    find_program_address, global_address, pool_address, preview_stake, preview_unstake,
    program_id, stake_sol, stake_token, unstake, ClaimRecord, ClaimTarget, ClientConfig, Global,
    Pool, Pubkey, RATE_SCALE,
};

struct CountingAlloc;

static ALLOC_COUNT: AtomicUsize = AtomicUsize::new(0);

unsafe impl GlobalAlloc for CountingAlloc {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        ALLOC_COUNT.fetch_add(1, Ordering::Relaxed);
        unsafe { System.alloc(layout) }
    }

    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        unsafe { System.dealloc(ptr, layout) }
    }
}

#[global_allocator]
static GLOBAL: CountingAlloc = CountingAlloc;

struct StackFmt<'a> {
    buf: &'a mut [u8],
    len: usize,
}

impl<'a> StackFmt<'a> {
    fn new(buf: &'a mut [u8]) -> Self {
        Self { buf, len: 0 }
    }

    fn as_str(&self) -> &str {
        std::str::from_utf8(&self.buf[..self.len]).unwrap()
    }
}

impl std::fmt::Write for StackFmt<'_> {
    fn write_str(&mut self, s: &str) -> std::fmt::Result {
        let end = self.len + s.len();
        let slot = self.buf.get_mut(self.len..end).ok_or(std::fmt::Error)?;
        slot.copy_from_slice(s.as_bytes());
        self.len = end;
        Ok(())
    }
}

fn measure<T>(f: impl FnOnce() -> T) -> (T, usize) {
    let before = ALLOC_COUNT.load(Ordering::SeqCst);
    let out = std::hint::black_box(f());
    let after = ALLOC_COUNT.load(Ordering::SeqCst);
    (out, after - before)
}

fn check_zero_allocation_hot_paths() {
    let vectors: Value = serde_json::from_str(include_str!("../../test/vectors.json")).unwrap();
    let pool_bytes = base64::engine::general_purpose::STANDARD
        .decode(vectors["accounts"][0]["data"].as_str().unwrap())
        .unwrap();
    let claim_bytes = base64::engine::general_purpose::STANDARD
        .decode(vectors["accounts"][1]["data"].as_str().unwrap())
        .unwrap();
    let global_bytes = base64::engine::general_purpose::STANDARD
        .decode(vectors["accounts"][2]["data"].as_str().unwrap())
        .unwrap();
    let latest_global_bytes = base64::engine::general_purpose::STANDARD
        .decode(vectors["latestAccounts"][2]["data"].as_str().unwrap())
        .unwrap();

    let prog = program_id();
    let user = Pubkey([3u8; 32]);
    let mint = Pubkey([5u8; 32]);

    let (parsed, allocs) =
        measure(|| "synatfE5AvWtbDT9sSvDsF9gmeqR9qeq3FA84bhxWur".parse::<Pubkey>());
    assert!(parsed.is_ok());
    assert_eq!(allocs, 0, "Pubkey::from_str must be 0 allocs");

    let mut fmt_buf = [0u8; 64];
    let (fmt_res, allocs) = measure(|| {
        let mut sink = StackFmt::new(&mut fmt_buf);
        write!(sink, "{prog}").unwrap();
        sink.len
    });
    assert!(fmt_res > 0);
    assert_eq!(
        StackFmt {
            buf: &mut fmt_buf,
            len: fmt_res
        }
        .as_str(),
        "synatfE5AvWtbDT9sSvDsF9gmeqR9qeq3FA84bhxWur"
    );
    assert_eq!(allocs, 0, "Pubkey::Display must be 0 allocs");

    let (_, allocs) = measure(|| find_program_address(&[b"global"], &prog));
    assert_eq!(allocs, 0, "find_program_address must be 0 allocs");

    let (_, bump) = find_program_address(&[b"global"], &prog).unwrap();
    let (_, allocs) = measure(|| create_program_address(&[b"global", &[bump]], &prog));
    assert_eq!(allocs, 0, "create_program_address must be 0 allocs");

    let (_, allocs) = measure(global_address);
    assert_eq!(allocs, 0, "global_address must be 0 allocs");

    let (_, allocs) = measure(|| pool_address(1));
    assert_eq!(allocs, 0, "pool_address must be 0 allocs");

    let (_, allocs) = measure(|| claim_address(1, 42));
    assert_eq!(allocs, 0, "claim_address must be 0 allocs");

    let (_, allocs) = measure(|| claim_v2_address(1, &user, 42));
    assert_eq!(allocs, 0, "claim_v2_address must be 0 allocs");

    let (_, allocs) = measure(|| associated_token_address(&user, &mint));
    assert_eq!(allocs, 0, "associated_token_address must be 0 allocs");

    let (_, allocs) = measure(|| Pool::decode(&pool_bytes));
    assert_eq!(allocs, 0, "Pool::decode must be 0 allocs");

    let (_, allocs) = measure(|| ClaimRecord::decode(&claim_bytes));
    assert_eq!(allocs, 0, "ClaimRecord::decode must be 0 allocs");

    let (_, allocs) = measure(|| Global::decode(&global_bytes));
    assert_eq!(allocs, 0, "Global::decode (legacy 48B) must be 0 allocs");

    let (_, allocs) = measure(|| Global::decode(&latest_global_bytes));
    assert_eq!(allocs, 0, "Global::decode (extended 89B) must be 0 allocs");

    let (_, allocs) = measure(|| preview_stake(1_000_000_000, RATE_SCALE));
    assert_eq!(allocs, 0, "preview_stake must be 0 allocs");

    let (_, allocs) = measure(|| preview_unstake(1_000_000_000, 104_500));
    assert_eq!(allocs, 0, "preview_unstake must be 0 allocs");
}

fn check_instruction_builder_allocation_budgets() {
    let user = Pubkey([3u8; 32]);
    let admin_pk = Pubkey([4u8; 32]);
    let mint = Pubkey([5u8; 32]);
    let receipt = Pubkey([6u8; 32]);
    let claimer = Pubkey([7u8; 32]);
    let dest = Pubkey([8u8; 32]);

    // 2-allocation instruction builders (1 Vec<AccountMeta> + 1 Vec<u8>)
    let (_, allocs) = measure(|| stake_sol(&user, 0, &receipt, 1_000));
    assert_eq!(allocs, 2, "stake_sol must be 2 allocs");

    let (_, allocs) = measure(|| stake_token(&user, 1, &mint, &receipt, 1_000));
    assert_eq!(allocs, 2, "stake_token must be 2 allocs");

    let (_, allocs) = measure(|| unstake(&user, 1, &receipt, 42, 1_000));
    assert_eq!(allocs, 2, "unstake must be 2 allocs");

    let (_, allocs) = measure(|| admin::initialize(&user, &admin_pk, 0, false));
    assert_eq!(allocs, 2, "admin::initialize must be 2 allocs");

    let params = CreatePoolParams {
        pool_id: 2,
        manager: admin_pk,
        oracle: Some(admin_pk),
        withdrawer: None,
        stake_token: mint,
        receipt_token: receipt,
        stake_rate: RATE_SCALE,
        unstake_rate: RATE_SCALE,
        receipt_max_supply: 1_000_000,
        nonce: 0,
    };
    let (_, allocs) = measure(|| admin::create_pool(&user, &params));
    assert_eq!(allocs, 2, "admin::create_pool must be 2 allocs");

    let latest_cfg = ClientConfig::latest();
    let (_, allocs) = measure(|| admin::create_pool_with_config(&user, &params, &latest_cfg));
    assert_eq!(allocs, 2, "admin::create_pool_with_config (latest SPL) must be 2 allocs");

    let (_, allocs) = measure(|| admin::fulfill_sol_target(&user, 0, ClaimTarget::V2Seed(99), &claimer));
    assert_eq!(allocs, 2, "admin::fulfill_sol_target (v2) must be 2 allocs");

    let (_, allocs) = measure(|| admin::set_rates(&user, 0, 105_000, 104_500));
    assert_eq!(allocs, 2, "admin::set_rates must be 2 allocs");

    let (_, allocs) = measure(|| admin::update_limit(&user, 1, 5_000));
    assert_eq!(allocs, 2, "admin::update_limit must be 2 allocs");

    let (_, allocs) = measure(|| admin::fulfill_sol(&user, 0, 4, &claimer));
    assert_eq!(allocs, 2, "admin::fulfill_sol must be 2 allocs");

    let (_, allocs) = measure(|| admin::fulfill_token(&user, 1, 42, &mint, &claimer));
    assert_eq!(allocs, 2, "admin::fulfill_token must be 2 allocs");

    let (_, allocs) = measure(|| admin::withdraw_sol(&user, 0, 500, &dest));
    assert_eq!(allocs, 2, "admin::withdraw_sol must be 2 allocs");

    let (_, allocs) = measure(|| admin::withdraw_token(&user, 1, 250, &mint, &dest));
    assert_eq!(allocs, 2, "admin::withdraw_token must be 2 allocs");

    let (_, allocs) = measure(|| admin::update_admin(&user, &admin_pk));
    assert_eq!(allocs, 2, "admin::update_admin must be 2 allocs");

    let (_, allocs) = measure(|| admin::update_manager(&user, 0, &admin_pk));
    assert_eq!(allocs, 2, "admin::update_manager must be 2 allocs");

    let (_, allocs) = measure(|| admin::update_oracle(&user, 0, Some(&admin_pk)));
    assert_eq!(allocs, 2, "admin::update_oracle must be 2 allocs");

    let (_, allocs) = measure(|| admin::update_withdrawer(&user, 0, Some(&admin_pk)));
    assert_eq!(allocs, 2, "admin::update_withdrawer must be 2 allocs");

    let (_, allocs) = measure(|| admin::migrate_pool(&user, 0));
    assert_eq!(allocs, 2, "admin::migrate_pool must be 2 allocs");
}

#[test]
fn hot_path_allocation_budgets() {
    check_zero_allocation_hot_paths();
    check_instruction_builder_allocation_budgets();
}
