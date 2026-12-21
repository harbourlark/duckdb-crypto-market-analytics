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
  validateCandleLimit,
  validateCoins,
  validateDurationMs,
  validateExchanges,
  validateExportTable,
  validateInteger,
  validateInterval,
  validateParquetPath,
  validateSymbol,
  validateTimeoutMs,
  validateTopLimit,
} from './validation.js';
import {
  ALL_EXCHANGES,
  type CandleAnalyticsReport,
  type CrossExchangeSpreadReport,
  type ExchangeFailure,
  type ExchangeId,
  type ExchangePriceQuote,
  type ExportableTable,
  type FundingAnalyticsRow,
  type FundingAnalyticsSummary,
  type ParquetExportResult,
  type PriceSnapshotIngestResult,
  type SpreadAnalyticsRow,
  type StreamMidsOptions,
  type StreamMidsResult,
  type TableCounts,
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
}
