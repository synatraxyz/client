# Synatra Client SDK

JavaScript SDK for interacting with the Synatra staking protocol on Solana.

The package exposes four typed entry points.

- **`synatra-client`** — Public customer/dapp client (`SynatraClient`) using the reduced public IDL (`stake_sol`, `stake_token`, `unstake`, reads, Jupiter `zap`, and Synatra REST API reads).
- **`synatra-client/admin`** — Full-featured admin/manager/oracle/withdrawer client (`SynatraAdminClient`) using the full IDL (`initialize`, `createPool`, `setRates`, `updateLimit`, `fulfill*`, `withdraw*`, and `latest`-only `updateAdmin`, `updateManager`, `updateOracle`, `updateWithdrawer`, and `migratePool`) with both **unsigned instruction builders** (for multisig / Observatory proposals) and **signer `.rpc()` helpers**.
- **`synatra-client/api`** — Lightweight, zero-dependency read-only REST client (`SynatraApiClient`) with TypeScript definitions generated deterministically from `synatraxyz/api/openapi.json`.
- **`synatra-client/api/ws`** — Optional public WebSocket feed (`SynatraWsClient`) with shared subscriptions and automatic recovery.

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

When supplying a pool to `buildFulfillInstruction`, `buildFulfillTokenInstruction` or `buildWithdrawInstruction`, the only required pool field is `stakeToken`. Full pool objects remain valid.

### Decoding raw accounts

Use `admin.decodeGlobalAccount(data)`, `admin.decodePoolAccount(data)` and `admin.decodeClaimRecordAccount(data)` on a `Uint8Array` or `Buffer` from an existing read. These synchronous methods use the selected IDL and make no RPC calls. They check the account discriminator and minimum layout size, allow trailing allocation padding, and reject invalid Borsh booleans. As with the existing readers, u64 fields are safe numbers or exact decimal strings.

The caller still verifies the account address, owner and slot. The decoder only receives bytes.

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
const latest = await api.getPoolClaims(0, { fulfilled: true, limit: 20 })
const { nowMs, pools: latency } = await api.getClaimsLatency()
const { deposits, withdrawals } = await SynatraApiClient.exact().getPoolHistory(0)
```

Pool claims apply `limit` after filtering, newest unstake first. `getRecentClaims()` remains the fixed global feed of ten. Latency groups fulfilled claims by unstake date. Divide each inclusive `within5m`, `within1h` or `within24h` count by `n` for its share. A pool can have no `last30d` sample.

Both history methods return aligned daily `[timestampMs, amount]` pairs in underlying token base units. Withdrawals represent requested unstakes. Days without activity are omitted. Older servers can omit the two series.

TypeScript declarations (`types/api.d.ts`) are generated deterministically from `openapi/synatra-api.json` (`npm run api:types && npm run api:types:check`).

### Exact integer reads

Use `SynatraApiClient.exact(options)` with the same options and methods to preserve unquoted integer literals outside the JavaScript safe range as decimal strings. Safe integers remain numbers. Check the type before arithmetic or convert an integer amount with `BigInt(value)`. Fractions and exponent notation keep standard JSON number semantics. Exact reads require a Fetch response with `text()`. The normal constructor still uses `response.json()`.

### Response metadata

Pass `onResponse` to inspect the status and headers of a successful request. The method still returns the decoded body. Each transaction query makes one request. Your application chooses the filters, page size, offset and refresh schedule.

```javascript
import { SynatraApiClient } from 'synatra-client/api'

const api = new SynatraApiClient()
const rows = await api.getTransactions(
  { poolId: 0, limit: 50, offset: 100 },
  { onResponse: ({ headers }) => console.log(headers.get('X-Total-Count')) }
)
```

The holders endpoint supports `pool` and `limit` for ranking and has no offset pagination. `getHolders` (and WebSocket `positions`) include optional lifetime `firstSeenAt` and `lastSeenAt` Unix-second timestamps on both the wallet and each pool entry, while `getUser` and `getPortfolio` include nullable `firstSeenAt`/`lastSeenAt` and `activityByPool` keyed by pool ID; `from`/`to` time filters only affect daily history and do not limit these lifetime dates.

## Public live feed (`synatra-client/api/ws`)

```javascript
import { SynatraWsClient } from 'synatra-client/api/ws'

const feed = new SynatraWsClient({
  onMessage(message) {
    if (message.type === 'snapshot' || message.type === 'update') {
      console.log(message.channel, Object.keys(message.data))
    }
  },
  onStatus: state => console.log(state),
  onError: error => console.warn(error.message),
})

const publicFeed = { channels: ['staking', 'prices'] }
feed.connect([publicFeed])

// Call on wallet change. Passing null returns to the public channels.
function setWallet(user) {
  feed.connect(user
    ? [publicFeed, { user, channels: ['staking', 'transfers', 'positions'] }]
    : [publicFeed])
}

// Call feed.close() when the owner is disposed.
```

Import and construction are inert. Each instance owns one connection to `/ws`. Pass an HTTP(S) `baseUrl` to select the API. Runtimes without a global WebSocket can inject `createSocket: url => new WebSocketImpl(url)`. No Solana provider, signing key or token is involved.

- `connect(groups)` replaces the desired subscriptions. Repeated groups are combined. A connection supports 32 channel and wallet pairs. Prices are public only. Pass `[]` or call `close()` to stop all work.
- `isHealthy()` requires all requested subscriptions to be acknowledged and traffic within the last 60 seconds. Status moves from `connecting` through `syncing` to `live`. Connection failures use `retrying` with jittered backoff capped at 30 seconds. Policy rejection or a permanent command error enters `paused` until another explicit `connect`. Shutdown enters `closed`.
- `onMessage` receives typed feed messages. Snapshots are released just before their matching acknowledgement. Reconnects and `lagged` request fresh snapshots automatically. `resync()` requests them manually. Both use the server's per-snapshot budget. Command errors carry a code in the message. Transport failures are reported through `onError`.
- Public snapshots contain pools and prices. Wallet snapshots contain claims and positions. Acknowledgements do not guarantee full history. Reconcile transfers, transaction history and all-wallet holdings over REST after gaps. Only snapshots name their wallet. Filter updates by row ownership even on wallet subscriptions.
- As with `SynatraApiClient.exact()`, unsafe integer literals arrive as decimal strings. The caller owns row validation, caches and UI refreshes.

See the [public API contract](https://api.synatra.xyz/docs.json) for the channel and row definitions.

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
