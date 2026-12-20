import { unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CryptoDuckDBAnalytics } from './analytics.js';
import { openAnalyticsDb } from './db.js';
import { EXCHANGE_INFOS } from './exchanges.js';
import { ALL_EXCHANGES } from './types.js';

function assert(condition: unknown, message: string): void {
  if (!condition) {
    throw new Error(`Assertion failed: ${message}`);
  }
}

async function main(): Promise<void> {
  const db = await openAnalyticsDb(':memory:');
  const analytics = new CryptoDuckDBAnalytics(db);
  const parquetPath = join(tmpdir(), `duckdb-crypto-candles-${Date.now()}.parquet`);

  try {
    // 1. Exchange catalogue covers all 10 active Siebly SDKs
    assert(EXCHANGE_INFOS.length === 10, `Expected 10 exchanges, got ${EXCHANGE_INFOS.length}`);
    console.log(`[1/9] PASS exchanges configured: ${ALL_EXCHANGES.join(', ')}`);

    // 2. Live 10-exchange BTC price snapshot ingested into DuckDB
    const snapshot = await analytics.ingestPriceSnapshot('BTC');
    assert(snapshot.inserted >= 8, `Expected at least 8 exchanges to respond, got ${snapshot.inserted}`);
    console.log(
      `[2/9] PASS ingestPriceSnapshot(BTC): ${snapshot.inserted}/10 inserted, ${snapshot.errors.length} errors`,
    );

    // 3. DuckDB SQL window-function cross-exchange spread analytics
    const spreadReport = await analytics.queryCrossExchangeSpreadAnalytics('BTC');
    assert(spreadReport.venueCount === snapshot.inserted, 'Spread analytics venue count mismatch');
    assert(spreadReport.medianMidPrice !== null && spreadReport.medianMidPrice > 0, 'Median mid price missing');
    assert(spreadReport.crossExchangeSpreadBps !== null, 'Cross-exchange spread bps missing');
    console.log(
      `[3/9] PASS queryCrossExchangeSpreadAnalytics(BTC): low=${spreadReport.lowestMidExchange} (${spreadReport.lowestMidPrice}) high=${spreadReport.highestMidExchange} (${spreadReport.highestMidPrice}) median=${spreadReport.medianMidPrice} spread=${spreadReport.crossExchangeSpreadBps} bps`,
    );

    // 4. Live Hyperliquid perpetuals funding & OI analytics
    const perpsIngest = await analytics.ingestHyperliquidPerps();
    assert(perpsIngest.inserted >= 50, `Expected >=50 Hyperliquid perps, got ${perpsIngest.inserted}`);
    const funding = await analytics.queryFundingRankings(5);
    assert(funding.topByOpenInterest.length === 5, 'Expected top 5 markets by OI');
    assert(funding.oiWeightedFundingAprPercent !== null, 'OI-weighted funding APR missing');
    const topPreview = funding.topByOpenInterest
      .slice(0, 4)
      .map((r) => `${r.coin} ${r.markPrice} (${r.fundingAprPercent.toFixed(2)}% APR, basis ${r.basisBps} bps)`)
      .join(', ');
    console.log(
      `[4/9] PASS Hyperliquid perps SQL analytics: ${funding.marketCount} markets, OI-weighted APR=${funding.oiWeightedFundingAprPercent}%, top: ${topPreview}`,
    );

    // 5. Hyperliquid OHLCV candles upsert + idempotency check
    const candlesFirst = await analytics.ingestHyperliquidCandles('BTC', '1h', 24);
    assert(candlesFirst.upserted >= 20, `Expected >=20 candles, got ${candlesFirst.upserted}`);
    await analytics.ingestHyperliquidCandles('BTC', '1h', 24);
    const countsAfterReUpsert = await analytics.getTableCounts();
    assert(
      countsAfterReUpsert.ohlcvCandles === candlesFirst.upserted,
      `Expected idempotent candle count ${candlesFirst.upserted}, got ${countsAfterReUpsert.ohlcvCandles}`,
    );
    console.log(
      `[5/9] PASS ingestHyperliquidCandles(BTC, 1h, 24) idempotent upsert: ${countsAfterReUpsert.ohlcvCandles} unique rows`,
    );

    // 6. DuckDB SQL VWAP, period return & log-return volatility
    const candleStats = await analytics.queryCandleAnalytics('BTC', '1h');
    assert(candleStats.vwap !== null && candleStats.vwap > 0, 'VWAP missing');
    assert(candleStats.logReturnStdDev !== null, 'Log-return std dev missing');
    console.log(
      `[6/9] PASS queryCandleAnalytics(BTC, 1h): close=${candleStats.closePrice}, vwap=${candleStats.vwap}, return=${candleStats.periodReturnPercent}%, range=${candleStats.highLowRangePercent}%, logRetStd=${candleStats.logReturnStdDev}`,
    );

    // 7. Live Hyperliquid WebSocket allMids stream into DuckDB
    const streamRes = await analytics.streamHyperliquidMids({
      coins: ['BTC', 'ETH', 'SOL', 'HYPE'],
      maxBatches: 2,
      durationMs: 15_000,
    });
    assert(streamRes.ticksInserted >= 2, `Expected live WS ticks, got ${streamRes.ticksInserted}`);
    console.log(
      `[7/9] PASS streamHyperliquidMids: ${streamRes.batches} batches, ${streamRes.ticksInserted} ticks, latest=${JSON.stringify(streamRes.latestPrices)}`,
    );

    // 8. Native DuckDB Parquet export & zero-import SQL read-back
    const exported = await analytics.exportTableToParquet('ohlcv_candles', parquetPath);
    assert(exported.rowCount === countsAfterReUpsert.ohlcvCandles, 'Parquet row count mismatch');
    assert(exported.sizeBytes > 0, 'Parquet file empty');
    const parquetSummary = await analytics.queryParquetSummary(parquetPath);
    assert(parquetSummary.rowCount === exported.rowCount, 'Parquet read-back row count mismatch');
    console.log(
      `[8/9] PASS Parquet round-trip: exported ${exported.rowCount} rows (${exported.sizeBytes} bytes), read back ${parquetSummary.rowCount} rows across ${parquetSummary.columns.length} columns`,
    );

    // 9. Final DuckDB table counts
    const finalCounts = await analytics.getTableCounts();
    assert(finalCounts.priceSnapshots > 0, 'price_snapshots empty');
    assert(finalCounts.perpFundingSnapshots > 0, 'perp_funding_snapshots empty');
    assert(finalCounts.ohlcvCandles > 0, 'ohlcv_candles empty');
    assert(finalCounts.wsMidTicks > 0, 'ws_mid_ticks empty');
    console.log(`[9/9] PASS getTableCounts: ${JSON.stringify(finalCounts)}`);
  } finally {
    await unlink(parquetPath).catch(() => undefined);
    db.close();
  }
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.stack ?? err.message : String(err));
  process.exit(1);
});
