import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  CryptoDuckDBAnalytics,
  ValidationError,
  openAnalyticsDb,
} from '../dist/index.js';

test('price snapshots, cross-exchange spread SQL and arbitrage pair self-join', async () => {
  const db = await openAnalyticsDb(':memory:');
  const analytics = new CryptoDuckDBAnalytics(db);
  try {
    const empty = await analytics.queryCrossExchangeSpreadAnalytics('BTC');
    assert.equal(empty.venueCount, 0);
    assert.equal(empty.batchId, null);

    const emptyArb = await analytics.queryArbitragePairs('BTC', 0);
    assert.equal(emptyArb.pairCount, 0);

    const now = Date.now();
    await analytics.insertPriceQuotes([
      {
        exchange: 'hyperliquid',
        market: 'BTC',
        symbol: 'BTC',
        bestBid: 99990,
        bestAsk: 100000,
        midPrice: 99995,
        spreadBps: 1.0,
        latencyMs: 35,
        capturedAtMs: now,
      },
      {
        exchange: 'binance',
        market: 'BTCUSDT',
        symbol: 'BTC',
        bestBid: 100020,
        bestAsk: 100030,
        midPrice: 100025,
        spreadBps: 1.0,
        latencyMs: 42,
        capturedAtMs: now,
      },
      {
        exchange: 'okx',
        market: 'BTC-USDT',
        symbol: 'BTC',
        bestBid: 100080,
        bestAsk: 100090,
        midPrice: 100085,
        spreadBps: 1.0,
        latencyMs: 55,
        capturedAtMs: now,
      },
    ]);

    const spread = await analytics.queryCrossExchangeSpreadAnalytics('BTC');
    assert.equal(spread.venueCount, 3);
    assert.equal(spread.lowestMidExchange, 'hyperliquid');
    assert.equal(spread.highestMidExchange, 'okx');
    assert.equal(spread.medianMidPrice, 100025);
    assert.ok((spread.crossExchangeSpreadBps ?? 0) > 8.9);

    const arb = await analytics.queryArbitragePairs('BTC', 1);
    assert.ok(arb.pairCount >= 2);
    assert.equal(arb.pairs[0].buyExchange, 'hyperliquid');
    assert.equal(arb.pairs[0].sellExchange, 'okx');
    assert.equal(arb.pairs[0].netSpreadBps, 8);

    await assert.rejects(() => analytics.queryArbitragePairs('BTC', Number.NaN), ValidationError);
  } finally {
    db.close();
  }
});

test('perp funding snapshots compute OI-weighted APR and basis bps', async () => {
  const db = await openAnalyticsDb(':memory:');
  const analytics = new CryptoDuckDBAnalytics(db);
  try {
    await analytics.insertPerpFundingSnapshots([
      {
        coin: 'BTC',
        markPrice: 100100,
        oraclePrice: 100000,
        fundingRateHourly: 0.0000125,
        fundingAprPercent: 10.95,
        openInterestUsd: 3_000_000,
        dayVolumeUsd: 50_000_000,
      },
      {
        coin: 'HYPE',
        markPrice: 25.05,
        oraclePrice: 25.0,
        fundingRateHourly: 0.00005,
        fundingAprPercent: 43.8,
        openInterestUsd: 1_000_000,
        dayVolumeUsd: 12_000_000,
      },
    ]);

    const summary = await analytics.queryFundingRankings(5);
    assert.equal(summary.marketCount, 2);
    assert.equal(summary.totalOpenInterestUsd, 4_000_000);
    // (10.95*3 + 43.8*1) / 4 = 19.1625
    assert.equal(summary.oiWeightedFundingAprPercent, 19.1625);
    assert.equal(summary.topByOpenInterest[0].coin, 'BTC');
    assert.equal(summary.topByOpenInterest[0].basisBps, 10);
    assert.equal(summary.highestFundingApr[0].coin, 'HYPE');
  } finally {
    db.close();
  }
});

test('idempotent OHLCV upserts, candle summary SQL and rolling window SMA/VWAP', async () => {
  const db = await openAnalyticsDb(':memory:');
  const analytics = new CryptoDuckDBAnalytics(db);
  try {
    const baseTime = 1_700_000_000_000;
    const candles = [
      { openTimeMs: baseTime, closeTimeMs: baseTime + 3_600_000, open: 100, high: 105, low: 98, close: 102, volume: 10, trades: 20 },
      { openTimeMs: baseTime + 3_600_000, closeTimeMs: baseTime + 7_200_000, open: 102, high: 108, low: 101, close: 106, volume: 20, trades: 35 },
      { openTimeMs: baseTime + 7_200_000, closeTimeMs: baseTime + 10_800_000, open: 106, high: 112, low: 104, close: 110, volume: 30, trades: 50 },
      { openTimeMs: baseTime + 10_800_000, closeTimeMs: baseTime + 14_400_000, open: 110, high: 115, low: 108, close: 114, volume: 40, trades: 60 },
    ];

    await analytics.insertCandles('BTC', '1h', candles);
    // Upsert same timestamps again with updated last candle close
    await analytics.insertCandles('BTC', '1h', [
      { ...candles[3], close: 116 },
    ]);

    const counts = await analytics.getTableCounts();
    assert.equal(counts.ohlcvCandles, 4);

    const summary = await analytics.queryCandleAnalytics('BTC', '1h');
    assert.equal(summary.candleCount, 4);
    assert.equal(summary.openPrice, 100);
    assert.equal(summary.closePrice, 116);
    assert.equal(summary.periodReturnPercent, 16);
    assert.ok((summary.vwap ?? 0) > 105 && (summary.vwap ?? 0) < 115);
    assert.ok((summary.logReturnStdDev ?? 0) >= 0);

    const rolling = await analytics.queryRollingCandleMetrics('BTC', '1h', 3);
    assert.equal(rolling.windowSize, 3);
    assert.equal(rolling.rows.length, 4);
    assert.equal(rolling.rows[0].logReturn, null);
    assert.equal(rolling.rows[0].rollingSma, 102);
    // Window of 3 at index 2: (102 + 106 + 110) / 3 = 106
    assert.equal(rolling.rows[2].rollingSma, 106);
    // Window of 3 at index 3: (106 + 110 + 116) / 3 = 110.6667
    assert.equal(rolling.rows[3].rollingSma, 110.6667);
    assert.ok((rolling.rows[3].logReturn ?? 0) > 0);
  } finally {
    db.close();
  }
});

test('WebSocket mid tick stats and Parquet/CSV round-trip exports', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'duckdb-crypto-test-'));
  const db = await openAnalyticsDb(':memory:');
  const analytics = new CryptoDuckDBAnalytics(db);
  try {
    await analytics.insertWsMidTicks([
      { exchange: 'hyperliquid', coin: 'BTC', midPrice: 100000, receivedAtMs: 1000 },
      { exchange: 'hyperliquid', coin: 'BTC', midPrice: 100050, receivedAtMs: 2000 },
      { exchange: 'hyperliquid', coin: 'BTC', midPrice: 100100, receivedAtMs: 3000 },
      { exchange: 'hyperliquid', coin: 'ETH', midPrice: 3000, receivedAtMs: 1500 },
      { exchange: 'hyperliquid', coin: 'ETH', midPrice: 2997, receivedAtMs: 2500 },
    ]);

    const stats = await analytics.queryWsTickStats(['BTC', 'ETH']);
    assert.equal(stats.length, 2);
    assert.equal(stats[0].coin, 'BTC');
    assert.equal(stats[0].tickCount, 3);
    assert.equal(stats[0].firstMidPrice, 100000);
    assert.equal(stats[0].lastMidPrice, 100100);
    assert.equal(stats[0].changeBps, 10);
    assert.equal(stats[0].spanMs, 2000);

    assert.equal(stats[1].coin, 'ETH');
    assert.equal(stats[1].changeBps, -10);

    const parquetPath = join(dir, 'ws_ticks.parquet');
    const parquet = await analytics.exportTableToParquet('ws_mid_ticks', parquetPath);
    assert.equal(parquet.rowCount, 5);
    assert.ok(parquet.sizeBytes > 0);

    const pqSummary = await analytics.queryParquetSummary(parquetPath);
    assert.equal(pqSummary.rowCount, 5);
    assert.deepEqual(pqSummary.columns, ['exchange', 'coin', 'mid_price', 'received_at_ms']);

    const csvPath = join(dir, 'ws_ticks.csv');
    const csv = await analytics.exportTableToCsv('ws_mid_ticks', csvPath);
    assert.equal(csv.rowCount, 5);
    assert.ok(csv.sizeBytes > 0);
    const csvText = readFileSync(csvPath, 'utf8');
    assert.ok(csvText.startsWith('exchange,coin,mid_price,received_at_ms'));
    assert.match(csvText, /hyperliquid,BTC,100100(\.0)?,3000/);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
