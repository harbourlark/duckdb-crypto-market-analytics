import type { CandleInterval } from '@siebly/hyperliquid-api';

export const ALL_EXCHANGES = [
  'hyperliquid',
  'binance',
  'bybit',
  'okx',
  'bitget',
  'kucoin',
  'gateio',
  'coinbase',
  'kraken',
  'htx',
] as const;

export type ExchangeId = (typeof ALL_EXCHANGES)[number];

export const VALID_CANDLE_INTERVALS: ReadonlyArray<CandleInterval> = [
  '1m',
  '3m',
  '5m',
  '15m',
  '30m',
  '1h',
  '2h',
  '4h',
  '8h',
  '12h',
  '1d',
  '3d',
  '1w',
  '1M',
];

export const EXPORTABLE_TABLES = [
  'price_snapshots',
  'perp_funding_snapshots',
  'ohlcv_candles',
  'ws_mid_ticks',
] as const;

export type ExportableTable = (typeof EXPORTABLE_TABLES)[number];

export interface ExchangeInfo {
  readonly id: ExchangeId;
  readonly name: string;
  readonly sdk: string;
  readonly marketFormat: string;
}

export interface BookLevel {
  readonly price: number;
  readonly size: number;
}

export interface NormalizedOrderBook {
  readonly exchange: ExchangeId;
  readonly market: string;
  readonly symbol: string;
  readonly bids: ReadonlyArray<BookLevel>;
  readonly asks: ReadonlyArray<BookLevel>;
  readonly spreadBps: number | null;
  readonly latencyMs: number;
  readonly timestampMs: number;
}

export interface ExchangePriceQuote {
  readonly exchange: ExchangeId;
  readonly market: string;
  readonly symbol: string;
  readonly bestBid: number;
  readonly bestAsk: number;
  readonly midPrice: number;
  readonly spreadBps: number;
  readonly latencyMs: number;
  readonly capturedAtMs: number;
}

export interface ExchangeFailure {
  readonly exchange: ExchangeId;
  readonly message: string;
}

export interface HyperliquidPerp {
  readonly coin: string;
  readonly markPrice: number;
  readonly oraclePrice: number;
  readonly fundingRateHourly: number;
  readonly fundingAprPercent: number;
  readonly openInterestUsd: number;
  readonly dayVolumeUsd: number;
}

export interface Candle {
  readonly openTimeMs: number;
  readonly closeTimeMs: number;
  readonly open: number;
  readonly high: number;
  readonly low: number;
  readonly close: number;
  readonly volume: number;
  readonly trades: number;
}

export interface PriceSnapshotIngestResult {
  readonly batchId: string;
  readonly symbol: string;
  readonly inserted: number;
  readonly quotes: ReadonlyArray<ExchangePriceQuote>;
  readonly errors: ReadonlyArray<ExchangeFailure>;
}

export interface SpreadAnalyticsRow {
  readonly exchange: string;
  readonly market: string;
  readonly bestBid: number;
  readonly bestAsk: number;
  readonly midPrice: number;
  readonly spreadBps: number;
  readonly bpsAboveLowest: number;
  readonly bpsFromMedian: number;
  readonly latencyMs: number;
}

export interface CrossExchangeSpreadReport {
  readonly batchId: string | null;
  readonly symbol: string;
  readonly capturedAtMs: number | null;
  readonly venueCount: number;
  readonly lowestMidExchange: string | null;
  readonly lowestMidPrice: number | null;
  readonly highestMidExchange: string | null;
  readonly highestMidPrice: number | null;
  readonly medianMidPrice: number | null;
  readonly crossExchangeSpreadBps: number | null;
  readonly rows: ReadonlyArray<SpreadAnalyticsRow>;
}

export interface FundingAnalyticsRow {
  readonly coin: string;
  readonly markPrice: number;
  readonly oraclePrice: number;
  readonly basisBps: number;
  readonly fundingRateHourly: number;
  readonly fundingAprPercent: number;
  readonly openInterestUsd: number;
  readonly dayVolumeUsd: number;
}

export interface FundingAnalyticsSummary {
  readonly batchId: string | null;
  readonly marketCount: number;
  readonly totalOpenInterestUsd: number;
  readonly totalDayVolumeUsd: number;
  readonly oiWeightedFundingAprPercent: number | null;
  readonly topByOpenInterest: ReadonlyArray<FundingAnalyticsRow>;
  readonly highestFundingApr: ReadonlyArray<FundingAnalyticsRow>;
}

export interface CandleAnalyticsReport {
  readonly exchange: string;
  readonly symbol: string;
  readonly interval: string;
  readonly candleCount: number;
  readonly firstOpenTimeMs: number | null;
  readonly lastCloseTimeMs: number | null;
  readonly openPrice: number | null;
  readonly closePrice: number | null;
  readonly periodHigh: number | null;
  readonly periodLow: number | null;
  readonly totalVolume: number;
  readonly vwap: number | null;
  readonly periodReturnPercent: number | null;
  readonly highLowRangePercent: number | null;
  readonly logReturnStdDev: number | null;
}

export interface StreamMidsOptions {
  readonly coins?: ReadonlyArray<string>;
  readonly maxBatches?: number;
  readonly durationMs?: number;
  readonly onBatch?: (batch: { receivedAtMs: number; inserted: number; prices: Record<string, number> }) => void;
}

export interface StreamMidsResult {
  readonly batches: number;
  readonly ticksInserted: number;
  readonly latestPrices: Record<string, number>;
}

export interface ParquetExportResult {
  readonly table: ExportableTable;
  readonly outputPath: string;
  readonly rowCount: number;
  readonly sizeBytes: number;
}

export interface TableCounts {
  readonly priceSnapshots: number;
  readonly perpFundingSnapshots: number;
  readonly ohlcvCandles: number;
  readonly wsMidTicks: number;
}

export interface WsMidTick {
  readonly exchange: string;
  readonly coin: string;
  readonly midPrice: number;
  readonly receivedAtMs: number;
}

export interface RollingCandleMetricRow {
  readonly openTimeMs: number;
  readonly close: number;
  readonly volume: number;
  readonly rollingSma: number;
  readonly rollingVwap: number | null;
  readonly logReturn: number | null;
}

export interface RollingCandleMetricsReport {
  readonly exchange: string;
  readonly symbol: string;
  readonly interval: string;
  readonly windowSize: number;
  readonly rows: ReadonlyArray<RollingCandleMetricRow>;
}

export interface ArbitragePairRow {
  readonly buyExchange: string;
  readonly buyAsk: number;
  readonly sellExchange: string;
  readonly sellBid: number;
  readonly netSpreadBps: number;
  readonly buyLatencyMs: number;
  readonly sellLatencyMs: number;
}

export interface ArbitragePairsReport {
  readonly batchId: string | null;
  readonly symbol: string;
  readonly minSpreadBps: number;
  readonly pairCount: number;
  readonly pairs: ReadonlyArray<ArbitragePairRow>;
}

export interface WsTickStatsRow {
  readonly coin: string;
  readonly tickCount: number;
  readonly firstMidPrice: number;
  readonly lastMidPrice: number;
  readonly minMidPrice: number;
  readonly maxMidPrice: number;
  readonly avgMidPrice: number;
  readonly changeBps: number;
  readonly spanMs: number;
}

export interface CsvExportResult {
  readonly table: ExportableTable;
  readonly outputPath: string;
  readonly rowCount: number;
  readonly sizeBytes: number;
}
