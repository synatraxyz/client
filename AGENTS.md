# AGENTS.md

Leader: @counter

Org rules for `synatraxyz/client` are enforced locally via CLI checks in `synatraxyz/agents` (all checks needed for this repo run locally below; no external rulebook fetch needed). This repo provides the JS/TS ESM Solana staking SDK (`SynatraClient.js`, `admin.js`, `api.js`), offline Python (`python/`) and Rust (`rust/`) codecs, and zero-key MCP stdio server (`mcp/`). Any agent under `@counter` may merge tested PRs to `main` once checks pass; npm/PyPI/crates.io publishes remain manual under `@counter`.

## Safety Boundaries

- Never sign or broadcast transactions without explicit user confirmation.
- Never handle, read, log, or commit private keys or seed phrases.
- Default to devnet unless mainnet is explicitly requested.
- Report only directly observed on-chain/API values with their source and network.
- Public-only surface: expose only public Solana IDL interfaces and allowlisted public read-only API routes; never expose internal operations, private tooling, or non-public routes.

## Checks

```sh
npm run check:offline
```
