import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')
const TSC_BIN = path.join(ROOT, 'node_modules', '.bin', 'tsc')

function runTsc(args, cwd = ROOT) {
  execFileSync(TSC_BIN, args, { cwd, stdio: 'inherit' })
}

export function runTypecheck() {
  if (!fs.existsSync(TSC_BIN)) {
    throw new Error(`Missing TypeScript binary at ${TSC_BIN}; run "npm ci"`)
  }

  // 1. Direct strict check of shipped declaration files
  runTsc([
    '--noEmit',
    '--strict',
    '--target',
    'es2022',
    '--module',
    'nodenext',
    '--moduleResolution',
    'nodenext',
    '--skipLibCheck',
    'types/index.d.ts',
    'types/admin.d.ts',
    'types/api.d.ts',
    'types/ws.d.ts',
  ])

  // 2. Consumer compile checks across nodenext, bundler, and legacy node module resolution
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'synatra-typecheck-'))
  try {
    const nmDir = path.join(tmpDir, 'node_modules')
    fs.mkdirSync(nmDir, { recursive: true })
    fs.symlinkSync(ROOT, path.join(nmDir, 'synatra-client'), 'dir')
    fs.symlinkSync(path.join(ROOT, 'node_modules', '@solana'), path.join(nmDir, '@solana'), 'dir')
    fs.symlinkSync(path.join(ROOT, 'node_modules', '@coral-xyz'), path.join(nmDir, '@coral-xyz'), 'dir')

    const fixture = `import type { Wallet } from '@coral-xyz/anchor';
import { PublicKey, Transaction, VersionedTransaction } from '@solana/web3.js';
import {
  JUPITER_V6_ALLOWED_PROGRAMS,
  POOL_LIFECYCLES,
  SynatraClient,
  type PoolAccount,
  type PoolLifecycle,
  type PoolLike,
  type U64,
  type WalletLike,
  type ZapOptions,
  decodePoolLifecycleByte,
  getClaimRecordV2Pda,
  getPoolPda,
} from 'synatra-client';
import { SynatraAdminClient, type AdminFulfillOptions } from 'synatra-client/admin';
import {
  SynatraApiClient,
  type Claim,
  type ClaimsLatency,
  type PartnerView,
  type Pool,
  type PoolDetail,
  type PoolHistory,
  type PoolHolding,
  type PoolStatsBody,
  type Portfolio,
  type Price,
  type PriceHistory,
  type ParsedTx,
  type Seen,
  type Transfer,
  type User,
  type UserHolding,
} from 'synatra-client/api';
import { SynatraWsClient, type WsMessage, type WsStatus } from 'synatra-client/api/ws';

async function checkConsumer(
  anchorWallet: Wallet,
  pk: PublicKey,
  partialPool: PoolLike,
  controller: AbortController
) {
  const client = new SynatraClient('https://api.devnet.solana.com', null, null, 0, false, {
    apiTimeoutMs: 5000,
    confirmTimeoutMs: 60000,
    commitment: 'confirmed',
  });
  const timeout: number = client.apiTimeoutMs;
  void timeout;

  // Browser wallet adapter (no Node payer, no signAllTransactions)
  const minimalBrowserWallet: WalletLike = {
    publicKey: pk,
    signTransaction: async (tx: Transaction | VersionedTransaction) => tx,
  };
  client.setWallet(minimalBrowserWallet);
  client.setWallet({
    publicKey: pk,
    signTransaction: async <T extends Transaction | VersionedTransaction>(tx: T) => tx,
  });
  client.setWallet(anchorWallet);
  client.setWallet(null);

  const pool = await client.getPool('0');
  if (pool) {
    const cr = await client.getClaimRecord(0, pool.nonce);
    const fullPoolCheck: PoolLike = pool;
    void cr;
    void fullPoolCheck;
  }
  await client.buildStakeInstruction(0n, '1000000', { pool: partialPool });
  const zapOpts: ZapOptions = { allowedProgramIds: JUPITER_V6_ALLOWED_PROGRAMS };
  void zapOpts;
  await client.zap(0, {}, 1000);
  await client.zap(0, {}, 1000, { allowedProgramIds: JUPITER_V6_ALLOWED_PROGRAMS });
  await client.zap(0, {}, 1000, { allowedProgramIds: new Set([pk, JUPITER_V6_ALLOWED_PROGRAMS[0]]) });
  await client.getTransactions(pk);
  await client.getSignatureSlot('sig', { searchTransactionHistory: true });
  getPoolPda(pk, 1n);

  const admin = new SynatraAdminClient('https://api.devnet.solana.com', null, null);
  const asPublicClient: SynatraClient = admin;
  void asPublicClient;

  const bytes = new Uint8Array(0);
  const allowPublic: boolean | undefined = admin.decodeGlobalAccount(bytes).allowPublicPoolCreation;
  const decodedPool: PoolAccount = admin.decodePoolAccount(bytes);
  const withdrawer: PublicKey = decodedPool.withdrawer;
  const lifecycle: PoolLifecycle = decodedPool.lifecycle;
  const parsedLifecycle: PoolLifecycle = decodePoolLifecycleByte(0);
  const claimAmount: U64 = admin.decodeClaimRecordAccount(bytes).receiptAmount;
  const claimV2: PublicKey = getClaimRecordV2Pda(pk, 0, pk, 42n);
  void [allowPublic, withdrawer, lifecycle, parsedLifecycle, POOL_LIFECYCLES, claimAmount, claimV2];
  // @ts-expect-error Raw account bytes are required, not encoded text.
  admin.decodePoolAccount('unparsed');
  // @ts-expect-error The public client does not expose admin decoders.
  client.decodeGlobalAccount(bytes);
  // @ts-expect-error The public client does not expose admin lifecycle mutators.
  client.buildPauseInstruction(0, { signer: pk });

  await client.buildUnstakeV2Instruction(0, 1000n, 7n, { userPublicKey: pk, pool: partialPool });
  await client.buildInstantUnstakeSolInstruction(0, 1000n, 900n, { userPublicKey: pk, pool: partialPool });
  await client.buildInstantUnstakeTokenInstruction(0, 1000n, 900n, { userPublicKey: pk, pool: partialPool });
  await client.buildFulfillSolFromTreasuryInstruction(0, 1, { userPublicKey: pk, claimRecord: { claimer: pk } });
  await client.buildFulfillTokenFromTreasuryInstruction(0, null, {
    userPublicKey: pk,
    pool: { stakeToken: pk },
    claimSeed: 7n,
    claimRecord: { claimer: pk },
  });

  const stakeOnly = { stakeToken: pk };
  const claimRecord = { claimer: pk };
  const v2FulfillOpts: AdminFulfillOptions = {
    signer: pk,
    pool: stakeOnly,
    claimSeed: 99n,
    claimRecord,
  };
  await admin.buildFulfillInstruction(0, 1, { signer: pk, pool: stakeOnly, claimRecord });
  await admin.buildFulfillSolInstruction(0, null, { signer: pk, claimSeed: 99n, claimRecord });
  await admin.buildFulfillTokenInstruction(0, 1, { signer: pk, pool: { stakeToken: pk.toBase58() }, claimRecord });
  await admin.buildFulfillTokenInstruction(1, null, v2FulfillOpts);
  await admin.buildFulfillInstruction(1, null, { signer: pk, pool: stakeOnly, claimRecordAddress: pk, claimRecord });
  await admin.fulfillSol(0, null, { claimSeed: 99n, claimer: pk });
  await admin.fulfillToken(1, null, { claimRecordAddress: pk });
  await admin.fulfill(1, null, { claimSeed: 99n, claimer: pk });
  await admin.buildWithdrawInstruction(0, 1n, pk, { manager: pk, pool: stakeOnly });
  await admin.buildWithdrawInstruction(0, 1n, pk, { manager: pk, pool: partialPool, includeGlobal: true });
  await admin.buildSetRatesInstruction(0, 100000, 100000, { signer: pk, includeGlobal: true });
  await admin.buildUpdateLimitInstruction(0, 1000n, { manager: pk, includeGlobal: true });
  await admin.buildCreatePoolInstruction(
    {
      manager: pk,
      stakeToken: pk,
      receiptToken: pk,
      stakeRate: 100000,
      unstakeRate: 100000,
      receiptMaxSupply: 1000n,
      oracle: null,
      withdrawer: pk,
    },
    { signer: pk }
  );
  await admin.buildUpdateAdminInstruction(pk, { signer: pk });
  await admin.buildUpdateManagerInstruction(0, pk, { signer: pk });
  await admin.buildUpdateOracleInstruction(0, null, { signer: pk });
  await admin.buildUpdateWithdrawerInstruction(0, pk, { signer: pk });
  await admin.buildMigratePoolInstruction(0, { signer: pk });
  await admin.buildPauseInstruction(0, { signer: pk });
  await admin.buildRestartInstruction(0, { signer: pk });
  await admin.buildTriggerUnwindInstruction(0, { signer: pk, includeGlobal: true });
  await admin.buildProposeAdminInstruction(pk, 86400n, { signer: pk });
  await admin.buildAcceptAdminInstruction({ signer: pk });
  await admin.buildCancelAdminProposalInstruction({ signer: pk });
  // @ts-expect-error A supplied pool must identify its stake token.
  await admin.buildFulfillInstruction(0, 1, { pool: { receiptToken: pk }, claimRecord });
  // @ts-expect-error Public stake still needs the receipt token.
  await client.buildStakeInstruction(0, 1n, { pool: stakeOnly });

  const bal: U64 = await admin.getPoolBalance('0');
  const sol: U64 = await admin.getWithdrawableSol(0n);
  await admin.withdraw(0n, bal, pk);
  void sol;

  const feed = new SynatraWsClient({
    onMessage(message: WsMessage) {
      if (message.type === 'snapshot' || message.type === 'update') {
        const amount: number | string | undefined = message.data.claims?.[0]?.receiptAmount;
        const pos = message.data.positions?.[0];
        const wsFirst: number | string | undefined = pos?.firstSeenAt;
        const wsPoolLast: number | string | undefined = pos?.pools[0]?.lastSeenAt;
        void [amount, wsFirst, wsPoolLast];
      }
    },
    onStatus(state: WsStatus) {},
    onError(error: Error) {},
    createSocket: url => new WebSocket(url),
  });
  feed.connect([{ channels: ['staking', 'prices'] }, { channels: ['positions'], user: pk.toBase58() }]);
  // @ts-expect-error Prices are a public channel only.
  feed.connect([{ channels: ['prices'], user: pk.toBase58() }]);
  const healthy: boolean = feed.isHealthy();
  feed.resync();
  feed.close();
  const exact = SynatraApiClient.exact();
  const raw: string | number = (await exact.getClaims())[0].receiptAmount;
  await exact.getApys({ signal: controller.signal });
  await exact.getApys({ timeframes: '7d' }, { signal: controller.signal });
  // @ts-expect-error Exact responses must be narrowed before numeric operations.
  const rounded: number = raw;
  const api = new SynatraApiClient({ baseUrl: '' });
  const legacy: PoolHistory = { stakeRate: [], unstakeRate: [], maxSupply: [], currentSupply: [] };
  const daily: Array<[number, number]> | undefined = (await api.getPoolHistory(0, { apy: false })).holderCount;
  const count: number | undefined = (await api.getPoolsHistory())['0'].holderCount?.[0]?.[1];
  await api.getHolders({ pool: '0', limit: 10, offset: 0 });
  await api.getHolders({ pool: 0, limit: 0 });
  const holders = await api.getHolders({ pool: 0 });
  const restHolding: UserHolding | undefined = holders.users[0];
  const restPoolHolding: PoolHolding | undefined = restHolding?.pools[0];
  const restSeenAt: number | undefined = restHolding?.firstSeenAt ?? restPoolHolding?.lastSeenAt;
  const exactHolders = await exact.getHolders();
  const exactSeenAt: number | string | undefined = exactHolders.users[0]?.firstSeenAt;
  const olderPoolHolding: PoolHolding = { poolId: 0, tokenBalance: 1, valueUsd: 2, profitUsd: 0.5 };
  const olderUserHolding: UserHolding = {
    address: pk.toBase58(),
    totalValueUsd: 2,
    totalProfitUsd: 0.5,
    pools: [olderPoolHolding],
  };
  const emptyPortfolio: Portfolio = { address: pk.toBase58(), firstSeenAt: null, lastSeenAt: null, activityByPool: {} };
  const olderPortfolio: Portfolio = { address: pk.toBase58(), ysol: { '2026-02-28': { balance: 1 } } };
  const portfolio = await api.getPortfolio(pk.toBase58(), { poolId: 0, from: 100, to: 200 });
  const portfolioSpan: Seen | undefined = portfolio.activityByPool?.['0'];
  const exactPortfolio = await exact.getPortfolio(pk.toBase58());
  const exactPortfolioFirst: number | string | null | undefined = exactPortfolio.firstSeenAt;
  const user: User = await api.getUser(pk.toBase58(), { from: 100, to: 200 });
  const userLast: number | null | undefined = user.lastSeenAt;
  const userPoolSpan: Seen | undefined = user.activityByPool?.['0'];
  const exactUser = await exact.getUser(pk.toBase58());
  const exactUserFirst: number | string | null | undefined = exactUser.activityByPool?.['0']?.firstSeenAt;
  void [
    restSeenAt,
    exactSeenAt,
    olderUserHolding,
    emptyPortfolio,
    olderPortfolio,
    portfolioSpan,
    exactPortfolioFirst,
    userLast,
    userPoolSpan,
    exactUserFirst,
  ];
  const latency: ClaimsLatency = await api.getClaimsLatency({ signal: controller.signal });
  const within: number | undefined = latency.pools[0]?.last30d?.within5m;
  const monthly: number = latency.pools[0].months[0].within24h;
  const paid: number | string = (await exact.getClaimsLatency()).pools[0].pending.amount;
  const recent: Claim[] = await api.getPoolClaims(0, { fulfilled: true, limit: 20 });
  await exact.getPoolClaims('0', { from: 0, to: 42, limit: 0 });
  const deposits: Array<[number, number]> | undefined = (await api.getPoolHistory(0)).deposits;
  const rawOut: number | string | undefined = (await exact.getPoolsHistory())['0'].withdrawals?.[0][1];
  const pools: Pool[] = await api.getPools();
  const onePool: null | Pool = await api.getPool(0, { onResponse: ({ headers }) => headers.get('etag') });
  const transactions: ParsedTx[] = await api.getTransactions(
    { poolId: 0, limit: 50, offset: 100 },
    { signal: controller.signal, onResponse: ({ headers }) => headers.get('X-Total-Count') }
  );
  const oneClaim: null | Claim = await api.getClaim(pk.toBase58());
  const stats: PoolStatsBody[] = await api.getStatsPools({ raw: '1' });
  await api.getStatsPools({ signal: controller.signal });
  await api.getApys({ query: { timeframes: '7d' }, signal: controller.signal });
  await api.getApys({ timeframes: '7d' }, { signal: controller.signal });
  const prices: Price[] = await api.getPrices();
  const floors: PriceHistory = await api.getPoolFloorHistory({ from: 1, to: 2 });
  const tx: ParsedTx[] = await api.getTransaction('sig');
  const report: PoolDetail = await api.getPoolReport(0, { p: '2026-01' });
  const partners: PartnerView[] = await api.getPartners();
  const partner: PartnerView = await api.getPartner('slug');
  const claimTxs: ParsedTx[] = await api.getClaimTransactions(pk.toBase58(), { limit: 10 });
  const signerTxs: ParsedTx[] = await api.getSignerTransactions(pk.toBase58(), { from: 0 });
  const tokenXfers: Transfer[] = await api.getTokenTransfers(pk.toBase58(), { to: 100 });
  const userXfers: Transfer[] = await api.getUserTransfers(pk.toBase58(), { poolId: 0 });
  void [
    pools,
    onePool,
    transactions,
    oneClaim,
    stats,
    prices,
    floors,
    tx,
    report,
    partners,
    partner,
    claimTxs,
    signerTxs,
    tokenXfers,
    userXfers,
  ];
}
void checkConsumer;
`
    const fixturePath = path.join(tmpDir, 'consumer.ts')
    fs.writeFileSync(fixturePath, fixture, 'utf8')

    runTsc(
      [
        '--noEmit',
        '--strict',
        '--target',
        'es2022',
        '--module',
        'nodenext',
        '--moduleResolution',
        'nodenext',
        '--skipLibCheck',
        fixturePath,
      ],
      tmpDir
    )

    runTsc(
      [
        '--noEmit',
        '--strict',
        '--target',
        'es2022',
        '--module',
        'esnext',
        '--moduleResolution',
        'bundler',
        '--skipLibCheck',
        fixturePath,
      ],
      tmpDir
    )

    runTsc(
      [
        '--noEmit',
        '--strict',
        '--target',
        'es2022',
        '--module',
        'commonjs',
        '--moduleResolution',
        'node',
        '--esModuleInterop',
        '--skipLibCheck',
        fixturePath,
      ],
      tmpDir
    )
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }

  console.log('Typecheck passed across types/*.d.ts and nodenext/bundler/node consumers')
}

function isExecutedDirectly(metaUrl) {
  if (!process.argv[1]) return false
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(metaUrl))
  } catch {
    return false
  }
}

if (isExecutedDirectly(import.meta.url)) {
  runTypecheck()
}
