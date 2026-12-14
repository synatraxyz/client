# Synatra Client SDK

JavaScript SDK for interacting with the Synatra staking protocol on Solana.

It provides three typed entrypoints built on a single shared core, cluster-agnostic IDL pipeline (`synatraxyz/solana#243`), and OpenAPI schema (`synatraxyz/api#106`):

- **`synatra-client`** — Public customer/dapp client (`SynatraClient`) using the reduced public IDL (`stake_sol`, `stake_token`, `unstake`, reads, Jupiter `zap`, and Synatra REST API reads).
- **`synatra-client/admin`** — Full-featured admin/manager/oracle client (`SynatraAdminClient`) using the full IDL (`initialize`, `createPool`, `setRates`, `updateLimit`, `fulfill*`, `withdraw*`, and `latest`-only `updateConfig` / `updatePoolRoles`) with both **unsigned instruction builders** (for multisig / Observatory proposals) and **signer `.rpc()` helpers**.
- **`synatra-client/api`** — Lightweight, zero-dependency read-only REST client (`SynatraApiClient`) with TypeScript definitions generated deterministically from `synatraxyz/api/openapi.json`.

## Installation

```bash
npm install synatra-client
```

## Public Client (`synatra-client`)

```javascript
import { SynatraClient } from 'synatra-client'
import { Keypair } from '@solana/web3.js'

const keypair = Keypair.generate()
const client = new SynatraClient(
  'https://api.mainnet-beta.solana.com',
  keypair,
  'https://api.synatra.xyz', // optional API URL
  1000, // optional priority fee (microlamports)
  false // optional logging
)

// Stake / unstake
await client.stake(0, 1_000_000_000)
await client.unstake(0, 500_000_000)

// Dynamic pool & API reads
const pools = await client.getPools()
const claims = await client.getClaims()
```

### Selecting IDL Target & Program Address (Mainnet Deployed vs. Latest `main`)

By default, both clients load the **deployed mainnet IDL** and `synatfE5AvWtbDT9sSvDsF9gmeqR9qeq3FA84bhxWur`. To target an undeployed `main` build on devnet/localnet:

```javascript
const client = new SynatraClient(rpcUrl, null, apiUrl, 0, false, {
  idlTarget: 'latest', // 'deployed' (default) | 'latest'
  programAddress: 'G2HTbxYa9XpiZviwnjtTrPCpfRxT8c6L9BvvJFo59ESx',
})
```

## Admin Client (`synatra-client/admin`)

### Unsigned Instruction Building (Zero Private Keys — Observatory / Multisig)

```javascript
import { SynatraAdminClient } from 'synatra-client/admin'

const admin = new SynatraAdminClient(rpcUrl, null, apiUrl, 0, false, {
  idlTarget: 'latest',
  programAddress,
})

const ix = await admin.buildSetRatesInstruction(0, 105_000, 104_500, {
  signer: managerPubkey,
})
```

### Signed Operations (Tests / Scripts)

```javascript
const admin = new SynatraAdminClient(rpcUrl, adminKeypair)
await admin.setRates(0, 105_000, 104_500)
await admin.fulfill(0, 42)
await admin.withdraw(1, 1_000_000, destinationPubkey)
```

## Typed Protocol API Client (`synatra-client/api`)

```javascript
import { SynatraApiClient } from 'synatra-client/api'

const api = new SynatraApiClient() // defaults to https://api.synatra.xyz
const pools = await api.getPools()
const claims = await api.getPoolClaims(0, { fulfilled: false })
```

TypeScript declarations (`types/api.d.ts`) are generated deterministically from `openapi/synatra-api.json` (`npm run api:types && npm run api:types:check`).

### Exact integer reads

Use `SynatraApiClient.exact(options)` with the same options and methods to preserve unquoted integer literals outside the JavaScript safe range as decimal strings. Safe integers remain numbers. Check the type before arithmetic or convert an integer amount with `BigInt(value)`. Fractions and exponent notation keep standard JSON number semantics. Exact reads require a Fetch response with `text()`. The normal constructor still uses `response.json()`.

### Transaction pages

Pass `onResponse({ status, headers })` in a request's options for metadata from a successful read. Existing methods still return the decoded body. The optional iterator reads a page at a time for the global, pool, user, claim and signer transaction routes.

```javascript
import { SynatraApiClient, transactionPages } from 'synatra-client/api'

const api = new SynatraApiClient()
const pages = transactionPages(
  (page, options) => api.getTransactions({ ...page, poolId: 0 }, options),
  { limit: 100, maxPages: 20 }
)
for await (const { rows, offset, totalCount } of pages) {
  console.log(offset, rows.length, totalCount)
}
```

Forward the options to carry cancellation and read `X-Total-Count`. When the header is unavailable, a full page needs another request to establish the end. `maxPages` bounds all requests including that probe. Breaking the loop stops it immediately. Changed totals, repeated page boundaries, incomplete pages and budget exhaustion reject the iterator. Use a fixed time range for a stable view. The holders endpoint supports `pool` and `limit` only for ranking, with no offset pagination.

## Python and Rust

Offline Python and Rust clients built on the same canonical cluster-agnostic IDL pipeline live in
[`python/`](python/README.md) and [`rust/`](rust/README.md). Both mirror the JS public/admin
separation (`synatra_client` + `synatra_client.admin` in Python; `synatra_client` +
`synatra_client::admin` in Rust), support `deployed` and `latest` targets plus custom `program_id`
overrides, build all public and admin instructions offline, and decode `Pool`, `ClaimRecord`, and
`Global` accounts. They are not part of the npm package.

## MCP Server (Agents)

A thin, zero-key MCP stdio server wrapping `SynatraClient` + `SynatraApiClient` lives in
[`mcp/`](mcp/README.md). It runs read-only by default across all pools discovered dynamically from
the Synatra API or on-chain `Global.count`, and optionally exposes unsigned transaction building +
simulation with `--enable-build`. It is not part of the npm package.

## Security & Dependency Notes

- **Anchor isolation & `toml@3.0.0` advisory (`#53`)**: `@coral-xyz/anchor` runtime usage is isolated strictly to `src/core.js`. The 6 upstream advisories against transitive `toml@3.0.0` (`GHSA-v5mp-jgw5-2x6j`, `GHSA-h895-cgqg-jf52`, `GHSA-82x6-q7mm-w9cf`, `GHSA-9qmh-m7c6-f92p`, `GHSA-4qx8-w7c3-pj3p`, `GHSA-9j65-hcg3-gc64`) are **not reachable at runtime** because `synatra-client` never invokes `anchor.workspace` (`Anchor.toml` loading). Tracking removal of `@coral-xyz/anchor` for `3.0.0` in [synatraxyz/client#53](https://github.com/synatraxyz/client/issues/53).
- **Router `zap()` hardening**: `zap(poolId, swapInstructions, stakeAmount, opts)` validates instruction structure, canonical Base64 data, and Base58 public keys, rejects instructions targeting `programPublicKey` or foreign signers, and accepts `{ allowedProgramIds: JUPITER_V6_ALLOWED_PROGRAMS }` to strictly allowlist router program IDs.

## Testing

```bash
npm run check:offline  # IDL sync + OpenAPI types + typecheck + JS, Python, and Rust suites
npm run test:offline   # TypeScript check + full Jest suite (100% offline mocked)
npm test               # Jest suite only
```
