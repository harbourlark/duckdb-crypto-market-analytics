import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CryptoDuckDBAnalytics } from './analytics.js';
import { clearClientCache, getPublicClient, publicClientCacheSize } from './clients.js';
import { openAnalyticsDb } from './db.js';
import { EXCHANGE_INFOS } from './exchanges.js';
import { ALL_EXCHANGES, type ExchangeId } from './types.js';
import {
  ValidationError,
  validateCandleLimit,
  validateCoins,
  validateDbPath,
  validateDurationSec,
  validateExchange,
  validateExchanges,
  validateExportTable,
  validateInterval,
  validateParquetPath,
  validateSymbol,
  validateTimeoutMs,
  validateTopLimit,
} from './validation.js';

const TOTAL = 12;
let passed = 0;

function assert(condition: unknown, message: string): void {
  if (!condition) {
    throw new Error(`Assertion failed: ${message}`);
  }
}

function pass(step: number, message: string): void {
  passed += 1;
  console.log(`[${step}/${TOTAL}] PASS ${message}`);
}

async function expectValidationError(label: string, fn: () => unknown): Promise<void> {
  try {
    await fn();
  } catch (err) {
    assert(err instanceof ValidationError, `${label}: expected ValidationError, got ${String(err)}`);
    return;
  }
  throw new Error(`Assertion failed: ${label} was accepted`);
}

async function main(): Promise<void> {
  const cliPath = fileURLToPath(new URL('./cli.js', import.meta.url));
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
  const db = await openAnalyticsDb(':memory:');
  const analytics = new CryptoDuckDBAnalytics(db);
  const parquetPath = join(tmpdir(), `duckdb-crypto-candles-${process.pid}-${Date.now()}.parquet`);

  try {
    // 1. Exchange catalogue covers all 10 active Siebly SDKs
    assert(EXCHANGE_INFOS.length === 10 && ALL_EXCHANGES.length === 10, 'Expected 10 exchanges');
    pass(1, `exchanges configured: ${EXCHANGE_INFOS.map((e) => e.sdk).join(', ')}`);

    // 2. Cold vs warm public client cache
    clearClientCache();
    assert(publicClientCacheSize() === 0, 'Cache should start empty');
    const cold = performance.now();
    const first = new Map<ExchangeId, unknown>(ALL_EXCHANGES.map((id) => [id, getPublicClient(id)]));
    const coldMs = performance.now() - cold;
    const warm = performance.now();
    const reused = ALL_EXCHANGES.filter((id) => getPublicClient(id) === first.get(id)).length;
    const warmMs = performance.now() - warm;
    assert(publicClientCacheSize() === 10 && reused === 10, `Expected 10/10 reuse, got ${reused}`);
    pass(2, `client cache: cold 10/10 created in ${coldMs.toFixed(2)}ms, warm ${reused}/10 reused in ${warmMs.toFixed(3)}ms`);

    // 3. Live 10-exchange BTC snapshot into DuckDB, reusing cached clients
    const snapshot = await analytics.ingestPriceSnapshot('BTC');
    const stillReused = ALL_EXCHANGES.filter((id) => getPublicClient(id) === first.get(id)).length;
    assert(snapshot.inserted >= 8, `Expected at least 8 exchanges, got ${snapshot.inserted}`);
    assert(stillReused === 10 && publicClientCacheSize() === 10, 'Live ingest created extra clients');
    const failed = snapshot.errors.map((e) => e.exchange).join(', ') || 'none';
    pass(3, `ingestPriceSnapshot(BTC): ${snapshot.inserted}/10 exchanges live, failed: ${failed}, cache still ${stillReused}/10 reused`);

    // 4. Cross-exchange spread SQL
    const spread = await analytics.queryCrossExchangeSpreadAnalytics('BTC');
    assert(spread.venueCount === snapshot.inserted, 'Spread venue count mismatch');
    assert(spread.medianMidPrice !== null && spread.medianMidPrice > 0, 'Median mid missing');
    assert(spread.crossExchangeSpreadBps !== null, 'Cross-exchange spread missing');
    pass(4, `spread SQL: low=${spread.lowestMidExchange} (${spread.lowestMidPrice}) high=${spread.highestMidExchange} (${spread.highestMidPrice}) median=${spread.medianMidPrice} spread=${spread.crossExchangeSpreadBps} bps`);

    // 5. Order-preserving exchange deduplication
    const deduped = validateExchanges('okx, BINANCE,hyperliquid,okx,binance');
    assert(deduped.join(',') === 'okx,binance,hyperliquid', `Unexpected dedup order: ${deduped.join(',')}`);
    const dupIngest = await analytics.ingestPriceSnapshot('ETH', ['okx', 'binance', 'hyperliquid', 'okx', 'binance']);
    assert(dupIngest.inserted + dupIngest.errors.length === 3, 'Duplicate exchanges were not deduplicated');
    pass(5, `exchange dedup: [okx, BINANCE, hyperliquid, okx, binance] -> [${deduped.join(', ')}], ETH ingest hit ${dupIngest.inserted + dupIngest.errors.length} venues`);

    // 6. Hyperliquid perps funding and OI SQL
    const perps = await analytics.ingestHyperliquidPerps();
    assert(perps.inserted >= 50, `Expected >=50 perps, got ${perps.inserted}`);
    const funding = await analytics.queryFundingRankings(5);
    assert(funding.topByOpenInterest.length === 5, 'Expected top 5 by OI');
    assert(funding.oiWeightedFundingAprPercent !== null, 'OI-weighted APR missing');
    const top = funding.topByOpenInterest.slice(0, 3).map((r) => `${r.coin} ${r.fundingAprPercent.toFixed(2)}% APR`).join(', ');
    pass(6, `Hyperliquid perps SQL: ${funding.marketCount} markets, OI-weighted APR=${funding.oiWeightedFundingAprPercent}%, top OI: ${top}`);

    // 7. Idempotent OHLCV upsert + VWAP and log-return volatility
    const firstCandles = await analytics.ingestHyperliquidCandles('BTC', '1h', 24);
    await analytics.ingestHyperliquidCandles('BTC', '1h', 24);
    const afterReUpsert = await analytics.getTableCounts();
    assert(firstCandles.upserted >= 20, `Expected >=20 candles, got ${firstCandles.upserted}`);
    assert(afterReUpsert.ohlcvCandles === firstCandles.upserted, 'Re-upsert duplicated candles');
    const stats = await analytics.queryCandleAnalytics('BTC', '1h');
    assert(stats.vwap !== null && stats.vwap > 0, 'VWAP missing');
    assert(stats.logReturnStdDev !== null, 'Log-return std dev missing');
    pass(7, `ON CONFLICT DO UPDATE re-upsert kept ${afterReUpsert.ohlcvCandles} unique candles; vwap=${stats.vwap} logRetStd=${stats.logReturnStdDev}`);

    // 8. Live Hyperliquid WebSocket allMids ingestion with socket teardown
    const stream = await analytics.streamHyperliquidMids({ coins: ['BTC', 'ETH', 'SOL', 'HYPE', 'btc'], maxBatches: 2, durationMs: 15_000 });
    assert(stream.ticksInserted >= 2, `Expected WS ticks, got ${stream.ticksInserted}`);
    pass(8, `WebSocket allMids: ${stream.batches} batches, ${stream.ticksInserted} ticks, latest=${JSON.stringify(stream.latestPrices)}, socket closed`);

    // 9. Parquet export and read_parquet() round-trip
    const exported = await analytics.exportTableToParquet('ohlcv_candles', parquetPath);
    const readBack = await analytics.queryParquetSummary(parquetPath);
    assert(exported.rowCount === afterReUpsert.ohlcvCandles && exported.sizeBytes > 0, 'Parquet export mismatch');
    assert(readBack.rowCount === exported.rowCount, 'Parquet read-back mismatch');
    pass(9, `Parquet: exported ${exported.rowCount} rows (${exported.sizeBytes} bytes), read_parquet() returned ${readBack.rowCount} rows x ${readBack.columns.length} columns`);

    // 10. ValidationError rejections
    const cases: Array<[string, () => unknown]> = [
      ['empty symbol', () => validateSymbol('')],
      ['symbol with spaces', () => validateSymbol('BT C')],
      ['empty coin list', () => validateCoins('')],
      ['too many coins', () => validateCoins(Array.from({ length: 60 }, (_, i) => `C${i}`))],
      ['unknown exchange', () => validateExchange('bitmart')],
      ['empty exchange list', () => validateExchanges([])],
      ['bad interval', () => validateInterval('7m')],
      ['candle limit 0', () => validateCandleLimit(0)],
      ['candle limit 501', () => validateCandleLimit(501)],
      ['fractional top limit', () => validateTopLimit('2.5')],
      ['timeout too small', () => validateTimeoutMs(5)],
      ['duration too long', () => validateDurationSec(999)],
      ['empty db path', () => validateDbPath('  ')],
      ['null byte db path', () => validateDbPath('a\0b.duckdb')],
      ['non-allowlisted table', () => validateExportTable('sqlite_master')],
      ['parquet path with quote', () => validateParquetPath("x'; DROP TABLE t; --.parquet")],
      ['parquet path wrong extension', () => validateParquetPath('/tmp/out.csv')],
      ['live API rejects bad symbol', () => analytics.ingestPriceSnapshot('???')],
      ['live API rejects bad exchange', () => analytics.ingestPriceSnapshot('BTC', ['ftx' as ExchangeId])],
      ['openAnalyticsDb rejects empty path', () => openAnalyticsDb('')],
    ];
    for (const [label, fn] of cases) {
      await expectValidationError(label, fn);
    }
    pass(10, `ValidationError rejected ${cases.length}/${cases.length} invalid inputs`);

    // 11. CLI checks
    const runCli = (...args: string[]) => spawnSync(process.execPath, [cliPath, ...args], { encoding: 'utf8' });
    const help = runCli('--help');
    const version = runCli('-v');
    const versionEq = runCli('--json', '--version');
    const badFlag = runCli('--bogus');
    const badCmd = runCli('frobnicate');
    const badValue = runCli('--timeout=5', 'counts');
    const badExchange = runCli('--exchanges', 'binance,ftx', 'spreads');
    const missingValue = runCli('--db');
    const counts = runCli('--json', 'counts');
    const imported = spawnSync(process.execPath, ['-e', `import(${JSON.stringify(cliPath)})`], { encoding: 'utf8' });
    assert(help.status === 0 && help.stdout.includes('Usage:'), 'CLI --help failed');
    assert(version.status === 0 && version.stdout.trim() === pkg.version, 'CLI -v failed');
    assert(versionEq.status === 0 && versionEq.stdout.trim() === pkg.version, 'CLI --version failed');
    for (const [label, res] of [['--bogus', badFlag], ['unknown command', badCmd], ['--timeout=5', badValue], ['bad --exchanges', badExchange], ['--db without value', missingValue]] as const) {
      assert(res.status === 2, `CLI ${label} exited ${res.status}, expected 2`);
      assert(!res.stderr.includes('    at '), `CLI ${label} printed a stack trace`);
    }
    assert(counts.status === 0 && JSON.parse(counts.stdout).priceSnapshots === 0, 'CLI --json counts failed');
    assert(imported.status === 0 && imported.stdout === '', 'Importing dist/cli.js auto-executed');
    pass(11, `CLI: --help 0, -v/--version ${pkg.version}, 5 invalid flag/command/value cases exit 2 without stack traces, --json counts 0, import guard holds`);

    // 12. Final table counts
    const finalCounts = await analytics.getTableCounts();
    assert(finalCounts.priceSnapshots > 0 && finalCounts.perpFundingSnapshots > 0 && finalCounts.ohlcvCandles > 0 && finalCounts.wsMidTicks > 0, 'A table is empty');
    pass(12, `getTableCounts: ${JSON.stringify(finalCounts)}`);
  } finally {
    await unlink(parquetPath).catch(() => undefined);
    db.close();
  }
  console.log(`Smoke complete: ${passed}/${TOTAL} PASS (temp Parquet removed, DuckDB closed, process exits naturally)`);
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.stack ?? err.message : String(err));
  process.exitCode = 1;
});
