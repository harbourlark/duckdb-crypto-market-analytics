import { randomUUID } from 'node:crypto';
import { stat } from 'node:fs/promises';
import {
  WebsocketClient,
  type CandleInterval,
  type DefaultLogger,
  type WebsocketMessageEvent,
} from '@siebly/hyperliquid-api';
import {
  queryJsonRows,
  toNullableNumber,
  toNullableString,
  toNumber,
  toStringValue,
  type AnalyticsDbHandle,
} from './db.js';
import {
  fetchHyperliquidCandles,
  fetchHyperliquidPerps,
  fetchOrderBook,
  round,
} from './exchanges.js';
import {
  ValidationError,
  validateCandleLimit,
  validateCoins,
  validateCsvPath,
  validateDurationMs,
  validateExchanges,
  validateExportTable,
  validateInteger,
  validateInterval,
  validateParquetPath,
  validateRollingWindow,
  validateSymbol,
  validateTimeoutMs,
  validateTopLimit,
} from './validation.js';
import {
  ALL_EXCHANGES,
  type ArbitragePairRow,
  type ArbitragePairsReport,
  type Candle,
  type CandleAnalyticsReport,
  type CrossExchangeSpreadReport,
  type CsvExportResult,
  type ExchangeFailure,
  type ExchangeId,
  type ExchangePriceQuote,
  type ExportableTable,
  type FundingAnalyticsRow,
  type FundingAnalyticsSummary,
  type HyperliquidPerp,
  type ParquetExportResult,
  type PriceSnapshotIngestResult,
  type RollingCandleMetricRow,
  type RollingCandleMetricsReport,
  type SpreadAnalyticsRow,
  type StreamMidsOptions,
  type StreamMidsResult,
  type TableCounts,
  type WsMidTick,
  type WsTickStatsRow,
} from './types.js';

const quietLogger: DefaultLogger = {
  trace: () => undefined,
  info: () => undefined,
  error: () => undefined,
};

function escapeSqlLiteral(value: string): string {
  return value.replace(/'/g, "''");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function extractAllMidsMap(event: WebsocketMessageEvent): Record<string, number> | null {
  if (event.channel !== 'allMids' || !isRecord(event.data)) {
    return null;
  }
  const mids = event.data.mids;
  if (!isRecord(mids)) {
    return null;
  }

  const parsed: Record<string, number> = {};
  for (const [coin, raw] of Object.entries(mids)) {
    const num = Number(raw);
    if (Number.isFinite(num) && num > 0) {
      parsed[coin] = num;
    }
  }
  return Object.keys(parsed).length > 0 ? parsed : null;
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

export class CryptoDuckDBAnalytics {
  private readonly handle: AnalyticsDbHandle;

  constructor(handle: AnalyticsDbHandle) {
    this.handle = handle;
  }

  async ingestPriceSnapshot(
    symbol: string,
    exchanges: ReadonlyArray<ExchangeId> = ALL_EXCHANGES,
    timeoutMs = 10_000,
  ): Promise<PriceSnapshotIngestResult> {
    const cleanSymbol = validateSymbol(symbol);
    exchanges = validateExchanges([...exchanges]);
    timeoutMs = validateTimeoutMs(timeoutMs);
    const batchId = randomUUID();
    const quotes: ExchangePriceQuote[] = [];
    const errors: ExchangeFailure[] = [];

    const settled = await Promise.allSettled(
      exchanges.map(async (exchange) => {
        const book = await withTimeout(fetchOrderBook(exchange, cleanSymbol, 1), timeoutMs, exchange);
        const bestBid = book.bids[0]?.price;
        const bestAsk = book.asks[0]?.price;
        if (bestBid === undefined || bestAsk === undefined) {
          throw new Error(`Empty top-of-book on ${exchange} for ${cleanSymbol}`);
        }
        const midPrice = round((bestBid + bestAsk) / 2, 6);
        const spreadBps =
          bestBid > 0 ? round(((bestAsk - bestBid) / bestBid) * 10_000, 3) : 0;
        const quote: ExchangePriceQuote = {
          exchange,
          market: book.market,
          symbol: cleanSymbol,
          bestBid,
          bestAsk,
          midPrice,
          spreadBps,
          latencyMs: book.latencyMs,
          capturedAtMs: book.timestampMs,
        };
        return quote;
      }),
    );

    settled.forEach((result, idx) => {
      const exchange = exchanges[idx];
      if (!exchange) {
        return;
      }
      if (result.status === 'fulfilled') {
        quotes.push(result.value);
      } else {
        const message =
          result.reason instanceof Error ? result.reason.message : String(result.reason);
        errors.push({ exchange, message });
      }
    });

    const conn = this.handle.connection;
    for (const q of quotes) {
      await conn.run(
        `INSERT INTO price_snapshots (
          batch_id, exchange, market, symbol,
          best_bid, best_ask, mid_price, spread_bps, latency_ms, captured_at_ms
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [
          batchId,
          q.exchange,
          q.market,
          q.symbol,
          q.bestBid,
          q.bestAsk,
          q.midPrice,
          q.spreadBps,
          q.latencyMs,
          q.capturedAtMs,
        ],
      );
    }

    return {
      batchId,
      symbol: cleanSymbol,
      inserted: quotes.length,
      quotes,
      errors,
    };
  }

  async queryCrossExchangeSpreadAnalytics(symbol: string): Promise<CrossExchangeSpreadReport> {
    const cleanSymbol = validateSymbol(symbol);
    const conn = this.handle.connection;

    const latestRows = await queryJsonRows(
      conn,
      `SELECT batch_id, MAX(captured_at_ms) AS captured_at_ms
       FROM price_snapshots
       WHERE symbol = $1
       GROUP BY batch_id
       ORDER BY captured_at_ms DESC
       LIMIT 1`,
      [cleanSymbol],
    );

    const latest = latestRows[0];
    if (!latest) {
      return {
        batchId: null,
        symbol: cleanSymbol,
        capturedAtMs: null,
        venueCount: 0,
        lowestMidExchange: null,
        lowestMidPrice: null,
        highestMidExchange: null,
        highestMidPrice: null,
        medianMidPrice: null,
        crossExchangeSpreadBps: null,
        rows: [],
      };
    }

    const batchId = toStringValue(latest.batch_id);
    const capturedAtMs = toNullableNumber(latest.captured_at_ms);

    const analyticsRows = await queryJsonRows(
      conn,
      `WITH batch AS (
         SELECT
           exchange,
           market,
           best_bid,
           best_ask,
           mid_price,
           spread_bps,
           latency_ms
         FROM price_snapshots
         WHERE batch_id = $1 AND symbol = $2
       ),
       stats AS (
         SELECT
           MIN(mid_price) AS min_mid,
           MAX(mid_price) AS max_mid,
           MEDIAN(mid_price) AS med_mid
         FROM batch
       )
       SELECT
         b.exchange,
         b.market,
         b.best_bid,
         b.best_ask,
         b.mid_price,
         b.spread_bps,
         ROUND(((b.mid_price - s.min_mid) / NULLIF(s.min_mid, 0)) * 10000, 3) AS bps_above_lowest,
         ROUND(((b.mid_price - s.med_mid) / NULLIF(s.med_mid, 0)) * 10000, 3) AS bps_from_median,
         b.latency_ms,
         s.min_mid,
         s.max_mid,
         s.med_mid
       FROM batch b
       CROSS JOIN stats s
       ORDER BY b.mid_price ASC`,
      [batchId, cleanSymbol],
    );

    const rows: SpreadAnalyticsRow[] = analyticsRows.map((r) => ({
      exchange: toStringValue(r.exchange),
      market: toStringValue(r.market),
      bestBid: toNumber(r.best_bid),
      bestAsk: toNumber(r.best_ask),
      midPrice: toNumber(r.mid_price),
      spreadBps: toNumber(r.spread_bps),
      bpsAboveLowest: toNumber(r.bps_above_lowest),
      bpsFromMedian: toNumber(r.bps_from_median),
      latencyMs: Math.round(toNumber(r.latency_ms)),
    }));

    const first = rows[0];
    const last = rows[rows.length - 1];
    const firstRaw = analyticsRows[0];
    const medianMidPrice = firstRaw ? toNullableNumber(firstRaw.med_mid) : null;
    const crossExchangeSpreadBps =
      first && last && first.midPrice > 0
        ? Number((((last.midPrice - first.midPrice) / first.midPrice) * 10_000).toFixed(3))
        : null;

    return {
      batchId,
      symbol: cleanSymbol,
      capturedAtMs,
      venueCount: rows.length,
      lowestMidExchange: first ? first.exchange : null,
      lowestMidPrice: first ? first.midPrice : null,
      highestMidExchange: last ? last.exchange : null,
      highestMidPrice: last ? last.midPrice : null,
      medianMidPrice: medianMidPrice !== null ? Number(medianMidPrice.toFixed(4)) : null,
      crossExchangeSpreadBps,
      rows,
    };
  }

  async ingestHyperliquidPerps(coins: ReadonlyArray<string> = []): Promise<{ batchId: string; inserted: number }> {
    const perps = await fetchHyperliquidPerps(coins.length > 0 ? validateCoins([...coins], 'coins', 500) : []);
    const batchId = randomUUID();
    const capturedAtMs = Date.now();
    const conn = this.handle.connection;

    for (const p of perps) {
      await conn.run(
        `INSERT INTO perp_funding_snapshots (
          batch_id, coin, mark_price, oracle_price,
          funding_rate_hourly, funding_apr_percent, open_interest_usd, day_volume_usd, captured_at_ms
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [
          batchId,
          p.coin,
          p.markPrice,
          p.oraclePrice,
          p.fundingRateHourly,
          p.fundingAprPercent,
          p.openInterestUsd,
          p.dayVolumeUsd,
          capturedAtMs,
        ],
      );
    }

    return { batchId, inserted: perps.length };
  }

  async queryFundingRankings(limit = 10): Promise<FundingAnalyticsSummary> {
    const safeLimit = validateTopLimit(limit);
    const conn = this.handle.connection;

    const latestRows = await queryJsonRows(
      conn,
      `SELECT batch_id
       FROM perp_funding_snapshots
       GROUP BY batch_id
       ORDER BY MAX(captured_at_ms) DESC
       LIMIT 1`,
    );

    const latest = latestRows[0];
    if (!latest) {
      return {
        batchId: null,
        marketCount: 0,
        totalOpenInterestUsd: 0,
        totalDayVolumeUsd: 0,
        oiWeightedFundingAprPercent: null,
        topByOpenInterest: [],
        highestFundingApr: [],
      };
    }

    const batchId = toStringValue(latest.batch_id);

    const [aggRows, topOiRows, topFundingRows] = await Promise.all([
      queryJsonRows(
        conn,
        `SELECT
           COUNT(*) AS market_count,
           SUM(open_interest_usd) AS total_oi_usd,
           SUM(day_volume_usd) AS total_vol_usd,
           SUM(funding_apr_percent * open_interest_usd) / NULLIF(SUM(open_interest_usd), 0) AS oi_weighted_apr
         FROM perp_funding_snapshots
         WHERE batch_id = $1`,
        [batchId],
      ),
      queryJsonRows(
        conn,
        `SELECT
           coin,
           mark_price,
           oracle_price,
           ROUND(((mark_price - oracle_price) / NULLIF(oracle_price, 0)) * 10000, 3) AS basis_bps,
           funding_rate_hourly,
           funding_apr_percent,
           open_interest_usd,
           day_volume_usd
         FROM perp_funding_snapshots
         WHERE batch_id = $1
         ORDER BY open_interest_usd DESC
         LIMIT $2`,
        [batchId, safeLimit],
      ),
      queryJsonRows(
        conn,
        `SELECT
           coin,
           mark_price,
           oracle_price,
           ROUND(((mark_price - oracle_price) / NULLIF(oracle_price, 0)) * 10000, 3) AS basis_bps,
           funding_rate_hourly,
           funding_apr_percent,
           open_interest_usd,
           day_volume_usd
         FROM perp_funding_snapshots
         WHERE batch_id = $1 AND open_interest_usd >= 1000000
         ORDER BY ABS(funding_apr_percent) DESC
         LIMIT $2`,
        [batchId, safeLimit],
      ),
    ]);

    const mapRow = (r: Record<string, import('@duckdb/node-api').Json>): FundingAnalyticsRow => ({
      coin: toStringValue(r.coin),
      markPrice: toNumber(r.mark_price),
      oraclePrice: toNumber(r.oracle_price),
      basisBps: toNumber(r.basis_bps),
      fundingRateHourly: toNumber(r.funding_rate_hourly),
      fundingAprPercent: toNumber(r.funding_apr_percent),
      openInterestUsd: toNumber(r.open_interest_usd),
      dayVolumeUsd: toNumber(r.day_volume_usd),
    });

    const agg = aggRows[0];
    const weightedApr = agg ? toNullableNumber(agg.oi_weighted_apr) : null;

    return {
      batchId,
      marketCount: agg ? Math.round(toNumber(agg.market_count)) : 0,
      totalOpenInterestUsd: agg ? Number(toNumber(agg.total_oi_usd).toFixed(2)) : 0,
      totalDayVolumeUsd: agg ? Number(toNumber(agg.total_vol_usd).toFixed(2)) : 0,
      oiWeightedFundingAprPercent: weightedApr !== null ? Number(weightedApr.toFixed(4)) : null,
      topByOpenInterest: topOiRows.map(mapRow),
      highestFundingApr: topFundingRows.map(mapRow),
    };
  }

  async ingestHyperliquidCandles(
    coin: string,
    interval: CandleInterval = '1h',
    limit = 24,
  ): Promise<{ symbol: string; interval: CandleInterval; upserted: number }> {
    const cleanCoin = validateSymbol(coin, 'coin');
    interval = validateInterval(interval);
    const candles = await fetchHyperliquidCandles(cleanCoin, interval, validateCandleLimit(limit));
    const conn = this.handle.connection;

    for (const c of candles) {
      await conn.run(
        `INSERT INTO ohlcv_candles (
          exchange, symbol, interval, open_time_ms, close_time_ms,
          open, high, low, close, volume, trades
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
        ON CONFLICT (exchange, symbol, interval, open_time_ms) DO UPDATE SET
          close_time_ms = excluded.close_time_ms,
          open = excluded.open,
          high = excluded.high,
          low = excluded.low,
          close = excluded.close,
          volume = excluded.volume,
          trades = excluded.trades`,
        [
          'hyperliquid',
          cleanCoin,
          interval,
          c.openTimeMs,
          c.closeTimeMs,
          c.open,
          c.high,
          c.low,
          c.close,
          c.volume,
          c.trades,
        ],
      );
    }

    return { symbol: cleanCoin, interval, upserted: candles.length };
  }

  async queryCandleAnalytics(
    coin: string,
    interval: CandleInterval = '1h',
    exchange = 'hyperliquid',
  ): Promise<CandleAnalyticsReport> {
    const cleanCoin = validateSymbol(coin, 'coin');
    interval = validateInterval(interval);
    const conn = this.handle.connection;

    const rows = await queryJsonRows(
      conn,
      `WITH ordered AS (
         SELECT
           open_time_ms,
           close_time_ms,
           open,
           high,
           low,
           close,
           volume,
           LAG(close) OVER (ORDER BY open_time_ms ASC) AS prev_close,
           FIRST_VALUE(open) OVER (ORDER BY open_time_ms ASC) AS first_open,
           LAST_VALUE(close) OVER (
             ORDER BY open_time_ms ASC
             ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING
           ) AS last_close
         FROM ohlcv_candles
         WHERE exchange = $1 AND symbol = $2 AND interval = $3
       )
       SELECT
         COUNT(*) AS candle_count,
         MIN(open_time_ms) AS first_open_time_ms,
         MAX(close_time_ms) AS last_close_time_ms,
         MAX(first_open) AS open_price,
         MAX(last_close) AS close_price,
         MAX(high) AS period_high,
         MIN(low) AS period_low,
         SUM(volume) AS total_volume,
         SUM(((high + low + close) / 3.0) * volume) / NULLIF(SUM(volume), 0) AS vwap,
         STDDEV_SAMP(CASE WHEN prev_close > 0 AND close > 0 THEN LN(close / prev_close) END) AS log_ret_std
       FROM ordered`,
      [exchange, cleanCoin, interval],
    );

    const r = rows[0];
    const candleCount = r ? Math.round(toNumber(r.candle_count)) : 0;
    if (!r || candleCount === 0) {
      return {
        exchange,
        symbol: cleanCoin,
        interval,
        candleCount: 0,
        firstOpenTimeMs: null,
        lastCloseTimeMs: null,
        openPrice: null,
        closePrice: null,
        periodHigh: null,
        periodLow: null,
        totalVolume: 0,
        vwap: null,
        periodReturnPercent: null,
        highLowRangePercent: null,
        logReturnStdDev: null,
      };
    }

    const openPrice = toNullableNumber(r.open_price);
    const closePrice = toNullableNumber(r.close_price);
    const periodHigh = toNullableNumber(r.period_high);
    const periodLow = toNullableNumber(r.period_low);
    const vwap = toNullableNumber(r.vwap);
    const logReturnStdDev = toNullableNumber(r.log_ret_std);

    const periodReturnPercent =
      openPrice !== null && closePrice !== null && openPrice > 0
        ? Number((((closePrice - openPrice) / openPrice) * 100).toFixed(4))
        : null;
    const highLowRangePercent =
      periodHigh !== null && periodLow !== null && periodLow > 0
        ? Number((((periodHigh - periodLow) / periodLow) * 100).toFixed(4))
        : null;

    return {
      exchange,
      symbol: cleanCoin,
      interval,
      candleCount,
      firstOpenTimeMs: toNullableNumber(r.first_open_time_ms),
      lastCloseTimeMs: toNullableNumber(r.last_close_time_ms),
      openPrice,
      closePrice,
      periodHigh,
      periodLow,
      totalVolume: Number(toNumber(r.total_volume).toFixed(4)),
      vwap: vwap !== null ? Number(vwap.toFixed(4)) : null,
      periodReturnPercent,
      highLowRangePercent,
      logReturnStdDev: logReturnStdDev !== null ? Number(logReturnStdDev.toFixed(6)) : null,
    };
  }

  async streamHyperliquidMids(options: StreamMidsOptions = {}): Promise<StreamMidsResult> {
    const filterCoins =
      options.coins && options.coins.length > 0
        ? new Set(validateCoins([...options.coins]))
        : null;
    const maxBatches = validateInteger(options.maxBatches ?? 3, 'maxBatches', 1, 1_000);
    const durationMs = validateDurationMs(options.durationMs ?? 15_000);
    const conn = this.handle.connection;

    const ws = new WebsocketClient({ connectionTimeout: 10_000 }, quietLogger);
    let batches = 0;
    let ticksInserted = 0;
    const latestPrices: Record<string, number> = {};

    return new Promise<StreamMidsResult>((resolve, reject) => {
      let settled = false;
      let writeChain = Promise.resolve();

      const finish = (err?: unknown) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        try {
          ws.closeAll();
        } catch {
          // ignore close errors during shutdown
        }
        void writeChain.finally(() => {
          if (err) {
            reject(err instanceof Error ? err : new Error(String(err)));
          } else {
            resolve({ batches, ticksInserted, latestPrices });
          }
        });
      };

      const timer = setTimeout(() => finish(), durationMs);

      ws.on('exception', (err: unknown) => {
        finish(err);
      });

      ws.on('message', (event: WebsocketMessageEvent) => {
        if (settled) {
          return;
        }
        const mids = extractAllMidsMap(event);
        if (!mids) {
          return;
        }

        const filtered: Record<string, number> = {};
        for (const [coin, price] of Object.entries(mids)) {
          if (!filterCoins || filterCoins.has(coin.toUpperCase())) {
            filtered[coin] = price;
          }
        }
        const entries = Object.entries(filtered);
        if (entries.length === 0) {
          return;
        }

        const receivedAtMs = Date.now();
        batches += 1;
        const currentBatch = batches;

        writeChain = writeChain.then(async () => {
          for (const [coin, midPrice] of entries) {
            await conn.run(
              `INSERT INTO ws_mid_ticks (exchange, coin, mid_price, received_at_ms)
               VALUES ($1, $2, $3, $4)`,
              ['hyperliquid', coin, midPrice, receivedAtMs],
            );
            latestPrices[coin] = midPrice;
            ticksInserted += 1;
          }
          options.onBatch?.({
            receivedAtMs,
            inserted: entries.length,
            prices: filtered,
          });
          if (currentBatch >= maxBatches) {
            finish();
          }
        });
      });

      ws.subscribe({ type: 'allMids' }).catch((err: unknown) => finish(err));
    });
  }

  async exportTableToParquet(
    table: ExportableTable,
    outputPath: string,
  ): Promise<ParquetExportResult> {
    table = validateExportTable(table);
    outputPath = validateParquetPath(outputPath);
    const conn = this.handle.connection;
    const escapedPath = escapeSqlLiteral(outputPath);

    await conn.run(`COPY ${table} TO '${escapedPath}' (FORMAT PARQUET)`);
    const countRows = await queryJsonRows(conn, `SELECT COUNT(*) AS cnt FROM ${table}`);
    const rowCount = countRows[0] ? Math.round(toNumber(countRows[0].cnt)) : 0;
    const fileInfo = await stat(outputPath);

    return {
      table,
      outputPath,
      rowCount,
      sizeBytes: fileInfo.size,
    };
  }

  async queryParquetSummary(
    parquetPath: string,
  ): Promise<{ rowCount: number; columns: ReadonlyArray<string> }> {
    parquetPath = validateParquetPath(parquetPath);
    const conn = this.handle.connection;
    const escapedPath = escapeSqlLiteral(parquetPath);

    const [countRows, descRows] = await Promise.all([
      queryJsonRows(conn, `SELECT COUNT(*) AS cnt FROM read_parquet('${escapedPath}')`),
      queryJsonRows(conn, `DESCRIBE SELECT * FROM read_parquet('${escapedPath}')`),
    ]);

    const rowCount = countRows[0] ? Math.round(toNumber(countRows[0].cnt)) : 0;
    const columns = descRows
      .map((r) => toNullableString(r.column_name))
      .filter((c): c is string => c !== null);

    return { rowCount, columns };
  }

  async getTableCounts(): Promise<TableCounts> {
    const conn = this.handle.connection;
    const [p, f, c, w] = await Promise.all([
      queryJsonRows(conn, 'SELECT COUNT(*) AS cnt FROM price_snapshots'),
      queryJsonRows(conn, 'SELECT COUNT(*) AS cnt FROM perp_funding_snapshots'),
      queryJsonRows(conn, 'SELECT COUNT(*) AS cnt FROM ohlcv_candles'),
      queryJsonRows(conn, 'SELECT COUNT(*) AS cnt FROM ws_mid_ticks'),
    ]);

    return {
      priceSnapshots: p[0] ? Math.round(toNumber(p[0].cnt)) : 0,
      perpFundingSnapshots: f[0] ? Math.round(toNumber(f[0].cnt)) : 0,
      ohlcvCandles: c[0] ? Math.round(toNumber(c[0].cnt)) : 0,
      wsMidTicks: w[0] ? Math.round(toNumber(w[0].cnt)) : 0,
    };
  }

  /**
   * Insert pre-fetched or historical top-of-book quotes directly into price_snapshots
   * without making network requests. Useful for backfills, replay and unit tests.
   */
  async insertPriceQuotes(
    quotes: ReadonlyArray<ExchangePriceQuote>,
    batchId: string = randomUUID(),
  ): Promise<{ batchId: string; inserted: number }> {
    const conn = this.handle.connection;
    for (const q of quotes) {
      await conn.run(
        `INSERT INTO price_snapshots (
          batch_id, exchange, market, symbol,
          best_bid, best_ask, mid_price, spread_bps, latency_ms, captured_at_ms
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [
          batchId,
          q.exchange,
          q.market,
          validateSymbol(q.symbol),
          q.bestBid,
          q.bestAsk,
          q.midPrice,
          q.spreadBps,
          q.latencyMs,
          q.capturedAtMs,
        ],
      );
    }
    return { batchId, inserted: quotes.length };
  }

  /**
   * Insert Hyperliquid perpetual funding rows directly into perp_funding_snapshots
   * without making network requests.
   */
  async insertPerpFundingSnapshots(
    perps: ReadonlyArray<HyperliquidPerp>,
    batchId: string = randomUUID(),
    capturedAtMs: number = Date.now(),
  ): Promise<{ batchId: string; inserted: number }> {
    const conn = this.handle.connection;
    for (const p of perps) {
      await conn.run(
        `INSERT INTO perp_funding_snapshots (
          batch_id, coin, mark_price, oracle_price,
          funding_rate_hourly, funding_apr_percent, open_interest_usd, day_volume_usd, captured_at_ms
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [
          batchId,
          validateSymbol(p.coin, 'coin'),
          p.markPrice,
          p.oraclePrice,
          p.fundingRateHourly,
          p.fundingAprPercent,
          p.openInterestUsd,
          p.dayVolumeUsd,
          capturedAtMs,
        ],
      );
    }
    return { batchId, inserted: perps.length };
  }

  /**
   * Upsert OHLCV candles directly into ohlcv_candles (idempotent on exchange, symbol, interval, open_time_ms).
   */
  async insertCandles(
    coin: string,
    interval: CandleInterval,
    candles: ReadonlyArray<Candle>,
    exchange = 'hyperliquid',
  ): Promise<{ symbol: string; interval: CandleInterval; upserted: number }> {
    const cleanCoin = validateSymbol(coin, 'coin');
    const cleanInterval = validateInterval(interval);
    const conn = this.handle.connection;

    for (const c of candles) {
      await conn.run(
        `INSERT INTO ohlcv_candles (
          exchange, symbol, interval, open_time_ms, close_time_ms,
          open, high, low, close, volume, trades
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
        ON CONFLICT (exchange, symbol, interval, open_time_ms) DO UPDATE SET
          close_time_ms = excluded.close_time_ms,
          open = excluded.open,
          high = excluded.high,
          low = excluded.low,
          close = excluded.close,
          volume = excluded.volume,
          trades = excluded.trades`,
        [
          exchange,
          cleanCoin,
          cleanInterval,
          c.openTimeMs,
          c.closeTimeMs,
          c.open,
          c.high,
          c.low,
          c.close,
          c.volume,
          c.trades,
        ],
      );
    }

    return { symbol: cleanCoin, interval: cleanInterval, upserted: candles.length };
  }

  /**
   * Insert WebSocket mid-price ticks directly into ws_mid_ticks.
   */
  async insertWsMidTicks(ticks: ReadonlyArray<WsMidTick>): Promise<{ inserted: number }> {
    const conn = this.handle.connection;
    for (const t of ticks) {
      await conn.run(
        `INSERT INTO ws_mid_ticks (exchange, coin, mid_price, received_at_ms)
         VALUES ($1, $2, $3, $4)`,
        [t.exchange, validateSymbol(t.coin, 'coin'), t.midPrice, t.receivedAtMs],
      );
    }
    return { inserted: ticks.length };
  }

  /**
   * Compute rolling SMA, rolling typical-price VWAP and period-over-period log returns
   * over stored OHLCV candles using DuckDB SQL window functions.
   */
  async queryRollingCandleMetrics(
    coin: string,
    interval: CandleInterval = '1h',
    windowSize = 5,
    exchange = 'hyperliquid',
  ): Promise<RollingCandleMetricsReport> {
    const cleanCoin = validateSymbol(coin, 'coin');
    const cleanInterval = validateInterval(interval);
    const safeWindow = validateRollingWindow(windowSize);
    const preceding = safeWindow - 1;
    const conn = this.handle.connection;

    const rows = await queryJsonRows(
      conn,
      `WITH ordered AS (
         SELECT
           open_time_ms,
           close,
           volume,
           ((high + low + close) / 3.0) * volume AS tp_vol,
           LAG(close) OVER (ORDER BY open_time_ms ASC) AS prev_close
         FROM ohlcv_candles
         WHERE exchange = $1 AND symbol = $2 AND interval = $3
       )
       SELECT
         open_time_ms,
         close,
         volume,
         AVG(close) OVER (
           ORDER BY open_time_ms ASC
           ROWS BETWEEN ${preceding} PRECEDING AND CURRENT ROW
         ) AS rolling_sma,
         SUM(tp_vol) OVER (
           ORDER BY open_time_ms ASC
           ROWS BETWEEN ${preceding} PRECEDING AND CURRENT ROW
         ) / NULLIF(
           SUM(volume) OVER (
             ORDER BY open_time_ms ASC
             ROWS BETWEEN ${preceding} PRECEDING AND CURRENT ROW
           ),
           0
         ) AS rolling_vwap,
         CASE
           WHEN prev_close > 0 AND close > 0 THEN LN(close / prev_close)
           ELSE NULL
         END AS log_return
       FROM ordered
       ORDER BY open_time_ms ASC`,
      [exchange, cleanCoin, cleanInterval],
    );

    const mapped: RollingCandleMetricRow[] = rows.map((r) => {
      const vwap = toNullableNumber(r.rolling_vwap);
      const logRet = toNullableNumber(r.log_return);
      return {
        openTimeMs: Math.round(toNumber(r.open_time_ms)),
        close: toNumber(r.close),
        volume: Number(toNumber(r.volume).toFixed(4)),
        rollingSma: Number(toNumber(r.rolling_sma).toFixed(4)),
        rollingVwap: vwap !== null ? Number(vwap.toFixed(4)) : null,
        logReturn: logRet !== null ? Number(logRet.toFixed(6)) : null,
      };
    });

    return {
      exchange,
      symbol: cleanCoin,
      interval: cleanInterval,
      windowSize: safeWindow,
      rows: mapped,
    };
  }

  /**
   * Self-join the latest cross-exchange price snapshot batch in DuckDB SQL to find
   * buy-venue (ask) versus sell-venue (bid) pairs at or above minSpreadBps.
   */
  async queryArbitragePairs(
    symbol: string,
    minSpreadBps = 0,
  ): Promise<ArbitragePairsReport> {
    const cleanSymbol = validateSymbol(symbol);
    if (typeof minSpreadBps !== 'number' || !Number.isFinite(minSpreadBps)) {
      throw new ValidationError(`Invalid minSpreadBps: ${String(minSpreadBps)} (expected a finite number)`);
    }
    const conn = this.handle.connection;

    const latestRows = await queryJsonRows(
      conn,
      `SELECT batch_id
       FROM price_snapshots
       WHERE symbol = $1
       GROUP BY batch_id
       ORDER BY MAX(captured_at_ms) DESC
       LIMIT 1`,
      [cleanSymbol],
    );

    const latest = latestRows[0];
    if (!latest) {
      return {
        batchId: null,
        symbol: cleanSymbol,
        minSpreadBps,
        pairCount: 0,
        pairs: [],
      };
    }

    const batchId = toStringValue(latest.batch_id);
    const pairRows = await queryJsonRows(
      conn,
      `WITH batch AS (
         SELECT exchange, best_bid, best_ask, latency_ms
         FROM price_snapshots
         WHERE batch_id = $1 AND symbol = $2 AND best_ask > 0 AND best_bid > 0
       )
       SELECT
         b.exchange AS buy_exchange,
         b.best_ask AS buy_ask,
         s.exchange AS sell_exchange,
         s.best_bid AS sell_bid,
         ROUND(((s.best_bid - b.best_ask) / b.best_ask) * 10000, 3) AS net_spread_bps,
         b.latency_ms AS buy_latency_ms,
         s.latency_ms AS sell_latency_ms
       FROM batch b
       JOIN batch s ON b.exchange <> s.exchange
       WHERE ((s.best_bid - b.best_ask) / b.best_ask) * 10000 >= $3
       ORDER BY net_spread_bps DESC, b.exchange ASC, s.exchange ASC`,
      [batchId, cleanSymbol, minSpreadBps],
    );

    const pairs: ArbitragePairRow[] = pairRows.map((r) => ({
      buyExchange: toStringValue(r.buy_exchange),
      buyAsk: toNumber(r.buy_ask),
      sellExchange: toStringValue(r.sell_exchange),
      sellBid: toNumber(r.sell_bid),
      netSpreadBps: toNumber(r.net_spread_bps),
      buyLatencyMs: Math.round(toNumber(r.buy_latency_ms)),
      sellLatencyMs: Math.round(toNumber(r.sell_latency_ms)),
    }));

    return {
      batchId,
      symbol: cleanSymbol,
      minSpreadBps,
      pairCount: pairs.length,
      pairs,
    };
  }

  /**
   * Aggregate stored WebSocket mid-price ticks per coin using DuckDB ARG_MIN/ARG_MAX SQL.
   */
  async queryWsTickStats(coins?: ReadonlyArray<string>): Promise<ReadonlyArray<WsTickStatsRow>> {
    const conn = this.handle.connection;
    const filterCoins = coins && coins.length > 0 ? validateCoins([...coins]) : null;

    let sql = `SELECT
         coin,
         COUNT(*) AS tick_count,
         ARG_MIN(mid_price, received_at_ms) AS first_mid,
         ARG_MAX(mid_price, received_at_ms) AS last_mid,
         MIN(mid_price) AS min_mid,
         MAX(mid_price) AS max_mid,
         AVG(mid_price) AS avg_mid,
         MAX(received_at_ms) - MIN(received_at_ms) AS span_ms
       FROM ws_mid_ticks`;

    const params: string[] = [];
    if (filterCoins) {
      const placeholders = filterCoins.map((_, idx) => `$${idx + 1}`).join(', ');
      sql += ` WHERE coin IN (${placeholders})`;
      params.push(...filterCoins);
    }
    sql += ' GROUP BY coin ORDER BY coin ASC';

    const rows = await queryJsonRows(conn, sql, params);
    return rows.map((r) => {
      const firstMidPrice = toNumber(r.first_mid);
      const lastMidPrice = toNumber(r.last_mid);
      const changeBps =
        firstMidPrice > 0
          ? Number((((lastMidPrice - firstMidPrice) / firstMidPrice) * 10_000).toFixed(3))
          : 0;
      return {
        coin: toStringValue(r.coin),
        tickCount: Math.round(toNumber(r.tick_count)),
        firstMidPrice,
        lastMidPrice,
        minMidPrice: toNumber(r.min_mid),
        maxMidPrice: toNumber(r.max_mid),
        avgMidPrice: Number(toNumber(r.avg_mid).toFixed(6)),
        changeBps,
        spanMs: Math.round(toNumber(r.span_ms)),
      };
    });
  }

  /**
   * Export any of the 4 DuckDB tables to CSV with a header row using native COPY TO.
   */
  async exportTableToCsv(
    table: ExportableTable,
    outputPath: string,
  ): Promise<CsvExportResult> {
    table = validateExportTable(table);
    outputPath = validateCsvPath(outputPath);
    const conn = this.handle.connection;
    const escapedPath = escapeSqlLiteral(outputPath);

    await conn.run(`COPY ${table} TO '${escapedPath}' (FORMAT CSV, HEADER true)`);
    const countRows = await queryJsonRows(conn, `SELECT COUNT(*) AS cnt FROM ${table}`);
    const rowCount = countRows[0] ? Math.round(toNumber(countRows[0].cnt)) : 0;
    const fileInfo = await stat(outputPath);

    return {
      table,
      outputPath,
      rowCount,
      sizeBytes: fileInfo.size,
    };
  }
}
