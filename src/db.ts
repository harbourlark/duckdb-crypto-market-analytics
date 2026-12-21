import { DuckDBConnection, DuckDBInstance, type DuckDBValue, type Json } from '@duckdb/node-api';

import { validateDbPath } from './validation.js';

export interface AnalyticsDbHandle {
  readonly instance: DuckDBInstance;
  readonly connection: DuckDBConnection;
  readonly dbPath: string;
  readonly close: () => void;
}

const SCHEMA_STATEMENTS: ReadonlyArray<string> = [
  `CREATE TABLE IF NOT EXISTS price_snapshots (
    batch_id VARCHAR NOT NULL,
    exchange VARCHAR NOT NULL,
    market VARCHAR NOT NULL,
    symbol VARCHAR NOT NULL,
    best_bid DOUBLE NOT NULL,
    best_ask DOUBLE NOT NULL,
    mid_price DOUBLE NOT NULL,
    spread_bps DOUBLE NOT NULL,
    latency_ms INTEGER NOT NULL,
    captured_at_ms BIGINT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS perp_funding_snapshots (
    batch_id VARCHAR NOT NULL,
    coin VARCHAR NOT NULL,
    mark_price DOUBLE NOT NULL,
    oracle_price DOUBLE NOT NULL,
    funding_rate_hourly DOUBLE NOT NULL,
    funding_apr_percent DOUBLE NOT NULL,
    open_interest_usd DOUBLE NOT NULL,
    day_volume_usd DOUBLE NOT NULL,
    captured_at_ms BIGINT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS ohlcv_candles (
    exchange VARCHAR NOT NULL,
    symbol VARCHAR NOT NULL,
    interval VARCHAR NOT NULL,
    open_time_ms BIGINT NOT NULL,
    close_time_ms BIGINT NOT NULL,
    open DOUBLE NOT NULL,
    high DOUBLE NOT NULL,
    low DOUBLE NOT NULL,
    close DOUBLE NOT NULL,
    volume DOUBLE NOT NULL,
    trades INTEGER NOT NULL,
    PRIMARY KEY (exchange, symbol, interval, open_time_ms)
  )`,
  `CREATE TABLE IF NOT EXISTS ws_mid_ticks (
    exchange VARCHAR NOT NULL,
    coin VARCHAR NOT NULL,
    mid_price DOUBLE NOT NULL,
    received_at_ms BIGINT NOT NULL
  )`,
];

export async function openAnalyticsDb(rawDbPath = ':memory:'): Promise<AnalyticsDbHandle> {
  const dbPath = validateDbPath(rawDbPath);
  const instance = await DuckDBInstance.create(dbPath);
  const connection = await instance.connect();

  for (const stmt of SCHEMA_STATEMENTS) {
    await connection.run(stmt);
  }

  return {
    instance,
    connection,
    dbPath,
    close: () => {
      connection.closeSync();
      instance.closeSync();
    },
  };
}

export async function queryJsonRows(
  connection: DuckDBConnection,
  sql: string,
  values?: DuckDBValue[],
): Promise<Array<Record<string, Json>>> {
  const reader = values && values.length > 0
    ? await connection.runAndReadAll(sql, values)
    : await connection.runAndReadAll(sql);
  return reader.getRowObjectsJson();
}

export function toNumber(value: Json | undefined): number {
  if (typeof value === 'number') {
    return value;
  }
  if (typeof value === 'string') {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  return 0;
}

export function toNullableNumber(value: Json | undefined): number | null {
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === 'string') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

export function toStringValue(value: Json | undefined): string {
  if (typeof value === 'string') {
    return value;
  }
  if (value === null || value === undefined) {
    return '';
  }
  return String(value);
}

export function toNullableString(value: Json | undefined): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  return typeof value === 'string' ? value : String(value);
}
