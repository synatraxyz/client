//! Criterion micro-benchmarks for hot-path Pubkey, PDA, decode, and instruction operations.

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing
)]

use std::fmt::Write as _;
use std::hint::black_box;

use base64::Engine as _;
use criterion::{criterion_group, criterion_main, Criterion};
use serde_json::Value;
use synatra_client::{
    admin, associated_token_address, claim_address, pool_address, stake_sol, stake_token, unstake,
    ClaimRecord, Global, Pool, Pubkey,
};

struct StackSink([u8; 64], usize);

impl std::fmt::Write for StackSink {
    fn write_str(&mut self, s: &str) -> std::fmt::Result {
        let end = self.1 + s.len();
        let slot = self.0.get_mut(self.1..end).ok_or(std::fmt::Error)?;
        slot.copy_from_slice(s.as_bytes());
        self.1 = end;
        Ok(())
    }
}

fn bench_codec(c: &mut Criterion) {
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

    let user: Pubkey = vectors["user"].as_str().unwrap().parse().unwrap();
    let claimer: Pubkey = vectors["user"].as_str().unwrap().parse().unwrap();
    let mint: Pubkey = vectors["atas"][1]["mint"]
        .as_str()
        .unwrap()
        .parse()
        .unwrap();
    let receipt: Pubkey = vectors["receiptMints"][1]
        .as_str()
        .unwrap()
        .parse()
        .unwrap();

    c.bench_function("pubkey/from_str", |b| {
        b.iter(|| {
            black_box("synatfE5AvWtbDT9sSvDsF9gmeqR9qeq3FA84bhxWur")
                .parse::<Pubkey>()
                .unwrap()
        });
    });

    c.bench_function("pubkey/display_stack", |b| {
        b.iter(|| {
            let mut sink = StackSink([0u8; 64], 0);
            write!(sink, "{}", black_box(user)).unwrap();
            sink.1
        });
    });

    c.bench_function("pda/pool_address", |b| {
        b.iter(|| pool_address(black_box(5)));
    });

    c.bench_function("pda/claim_address", |b| {
        b.iter(|| claim_address(black_box(1), black_box(42)));
    });

    c.bench_function("pda/associated_token_address", |b| {
        b.iter(|| associated_token_address(black_box(&user), black_box(&mint)));
    });

    c.bench_function("decode/pool", |b| {
        b.iter(|| Pool::decode(black_box(&pool_bytes)).unwrap());
    });

    c.bench_function("decode/claim_record", |b| {
        b.iter(|| ClaimRecord::decode(black_box(&claim_bytes)).unwrap());
    });

    c.bench_function("decode/global", |b| {
        b.iter(|| Global::decode(black_box(&global_bytes)).unwrap());
    });

    c.bench_function("instruction/stake_sol", |b| {
        b.iter(|| stake_sol(black_box(&user), 0, black_box(&receipt), 1_000_000_000).unwrap());
    });

    c.bench_function("instruction/stake_token", |b| {
        b.iter(|| {
            stake_token(
                black_box(&user),
                1,
                black_box(&mint),
                black_box(&receipt),
                1_000_000_000,
            )
            .unwrap()
        });
    });

    c.bench_function("instruction/unstake", |b| {
        b.iter(|| unstake(black_box(&user), 1, black_box(&receipt), 42, 1_000_000_000).unwrap());
    });

    c.bench_function("instruction/admin_fulfill_token", |b| {
        b.iter(|| {
            admin::fulfill_token(
                black_box(&user),
                1,
                42,
                black_box(&mint),
                black_box(&claimer),
            )
            .unwrap()
        });
    });
}

criterion_group!(benches, bench_codec);
criterion_main!(benches);
