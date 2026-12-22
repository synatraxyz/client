# synatra-client MCP Server

Thin, zero-key MCP stdio server wrapping `synatra-client` and `synatra-client/api` (excluded from
the published npm tarball).

## Safety Guarantees

- **Zero private keys.** Never signs, never holds keys, never broadcasts, never reads keypair files.
- **Read-only by default.** Only read tools (`list_pools`, `get_pool`, `get_rates`,
  `get_user_position`, `get_pending_claims`, `get_pool_config`) are exposed unless `--enable-build`
  (or `SYNATRA_MCP_ENABLE_BUILD=1`) is explicitly set. Pool read responses include decoded on-chain
  `lifecycle` (`active`, `paused`, or `unwinding`).
- **Unsigned public transactions only.** With `--enable-build`, `build_stake_tx`, `build_unstake_tx`,
  and `simulate_tx` return/inspect unsigned base64 transactions for handoff to an external wallet or
  signer. Combining `--enable-build` with `--idl-target latest` (or `SYNATRA_IDL_TARGET=latest`)
  additionally exposes the latest public Solana IDL builders: `build_unstake_v2_tx`,
  `build_instant_unstake_sol_tx`, `build_instant_unstake_token_tx`,
  `build_fulfill_sol_from_treasury_tx`, and `build_fulfill_token_from_treasury_tx`. Admin
  instructions are never exposed.
- **Dynamic pools.** Discovers all pools dynamically from the Synatra REST API or on-chain
  `Global.count` without hardcoding pool IDs or symbols.

## Run Locally

```bash
# Read-only (defaults to devnet RPC unless SYNATRA_RPC_URL / --rpc-url is set)
npm run mcp
node mcp/server.js

# Opt-in unsigned transaction building + simulation on mainnet (deployed IDL)
node mcp/server.js --rpc-url https://api.mainnet-beta.solana.com --enable-build

# Opt-in latest-IDL public builders (unstake_v2, instant_unstake_*, fulfill_*_from_treasury)
node mcp/server.js --rpc-url https://api.devnet.solana.com --enable-build --idl-target latest
```

Note on API defaults: when `rpc-url` targets a non-mainnet cluster (`devnet`, `testnet`,
`localhost`, `127.0.0.1`, or `::1`), the server disables the default mainnet `https://api.synatra.xyz`
API fallback (`apiUrl = ""`) unless `--api-url` or `SYNATRA_API_URL` is explicitly set, preventing
split-brain devnet RPC + mainnet API reads.

## CLI Flags

- `--enable-build` (`=true|false|1|0`) — Expose unsigned public build tools (`build_stake_tx`, `build_unstake_tx`, `simulate_tx`, plus the 5 latest-IDL public builders when `--idl-target latest` is set).
- `--rpc-url <url>` — Solana HTTP(S) RPC endpoint (defaults to `https://api.devnet.solana.com`).
- `--api-url <url>` — Synatra REST API endpoint (pass `""` to disable API reads and force RPC-only).
- `--program-address <pubkey>` — Optional canonical base58 program address override.
- `--idl-target <deployed|latest>` — IDL release target (`deployed` default; `latest` unlocks `build_unstake_v2_tx`, `build_instant_unstake_sol_tx`, `build_instant_unstake_token_tx`, `build_fulfill_sol_from_treasury_tx`, and `build_fulfill_token_from_treasury_tx` when `--enable-build` is enabled).
- `--cache-ttl-ms <ms>` — Short read cache TTL in ms (`0` to `3600000`, default `5000`).
- `--rate-limit-per-min <n>` — Sliding-window request limit (`1` to `100000`, default `120`).
- `--api-timeout-ms <ms>` — REST API request timeout in ms (`1` to `300000`, default `10000`).

## Environment Variables (names only)

- `SYNATRA_RPC_URL` — Solana RPC endpoint (defaults to devnet).
- `SYNATRA_API_URL` — Synatra REST API endpoint (`https://api.synatra.xyz` on mainnet RPCs).
- `SYNATRA_PROGRAM_ADDRESS` — Optional program address override.
- `SYNATRA_IDL_TARGET` — `deployed` (default) or `latest`.
- `SYNATRA_MCP_ENABLE_BUILD` — `1` or `true` to enable unsigned build/simulate tools.
- `SYNATRA_MCP_CACHE_TTL_MS` — Short read cache TTL in ms (default `5000`).
- `SYNATRA_MCP_RATE_LIMIT_PER_MIN` — Sliding-window request limit (default `120`).
- `SYNATRA_MCP_API_TIMEOUT_MS` — REST API request timeout in ms (default `10000`).
