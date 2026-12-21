import type { CandleInterval } from '@siebly/hyperliquid-api';
import {
  ALL_EXCHANGES,
  EXPORTABLE_TABLES,
  VALID_CANDLE_INTERVALS,
  type ExchangeId,
  type ExportableTable,
} from './types.js';

/** Thrown for any invalid caller input. The CLI prints its message without a stack trace. */
export class ValidationError extends Error {
  readonly code = 'VALIDATION_ERROR';

  constructor(message: string) {
    super(message);
    this.name = 'ValidationError';
  }
}

const VALID_EXCHANGE_SET = new Set<string>(ALL_EXCHANGES);
const VALID_INTERVAL_SET = new Set<string>(VALID_CANDLE_INTERVALS);
const VALID_TABLE_SET = new Set<string>(EXPORTABLE_TABLES);
const SYMBOL_RE = /^[A-Z0-9]{1,20}$/;
export const MAX_COINS = 50;

export function normalizeBase(symbol: string): string {
  return symbol
    .trim()
    .toUpperCase()
    .replace(/[-/_]?(USDT|USDC|USD|PERP)$/, '');
}

export function isExchangeId(value: string): value is ExchangeId {
  return VALID_EXCHANGE_SET.has(value);
}

export function isCandleInterval(value: string): value is CandleInterval {
  return VALID_INTERVAL_SET.has(value);
}

export function isExportableTable(value: string): value is ExportableTable {
  return VALID_TABLE_SET.has(value);
}

/** Validates and normalises a base symbol such as BTC, ETH, SOL or HYPE (BTCUSDT and BTC-PERP become BTC). */
export function validateSymbol(raw: unknown, field = 'symbol'): string {
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    throw new ValidationError(`${field} is required`);
  }
  const normalized = normalizeBase(raw);
  if (!SYMBOL_RE.test(normalized)) {
    throw new ValidationError(
      `Invalid ${field}: "${raw.trim()}" (expected 1-20 alphanumeric characters, e.g. BTC, ETH, SOL or HYPE)`,
    );
  }
  return normalized;
}

/** Validates a coin list (array or comma-separated string), uppercasing and deduplicating in order. */
export function validateCoins(raw: unknown, field = 'coins', max = MAX_COINS): string[] {
  const items = typeof raw === 'string' ? raw.split(',') : raw;
  if (!Array.isArray(items)) {
    throw new ValidationError(`${field} must be an array or comma-separated list of coin symbols`);
  }
  const deduped = [...new Set(items.map((item) => validateSymbol(item, field)))];
  if (deduped.length === 0) {
    throw new ValidationError(`At least one coin symbol is required in ${field}`);
  }
  if (deduped.length > max) {
    throw new ValidationError(`Too many ${field}: ${deduped.length} (maximum ${max})`);
  }
  return deduped;
}

export function validateExchange(raw: unknown): ExchangeId {
  const value = typeof raw === 'string' ? raw.trim().toLowerCase() : raw;
  if (typeof value !== 'string' || !isExchangeId(value)) {
    throw new ValidationError(
      `Unsupported exchange: ${String(raw)} (expected one of: ${ALL_EXCHANGES.join(', ')})`,
    );
  }
  return value;
}

/** Validates an exchange list (array or comma-separated string), deduplicating while preserving order. */
export function validateExchanges(raw: unknown): ExchangeId[] {
  const items = typeof raw === 'string' ? raw.split(',') : raw;
  if (!Array.isArray(items)) {
    throw new ValidationError('exchanges must be an array or comma-separated list of exchange IDs');
  }
  const deduped = [...new Set(items.map((item) => validateExchange(item)))];
  if (deduped.length === 0) {
    throw new ValidationError('At least one exchange is required');
  }
  return deduped;
}

export function validateInterval(raw: unknown): CandleInterval {
  if (typeof raw !== 'string' || !isCandleInterval(raw)) {
    throw new ValidationError(
      `Unsupported candle interval: ${String(raw)} (expected one of: ${VALID_CANDLE_INTERVALS.join(', ')})`,
    );
  }
  return raw;
}

export function validateInteger(raw: unknown, field: string, min: number, max: number): number {
  const value = typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : raw;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new ValidationError(`Invalid ${field}: ${String(raw)} (expected an integer from ${min} to ${max})`);
  }
  return value;
}

/** Candle limit: 1 to 500 bars. */
export function validateCandleLimit(raw: unknown): number {
  return validateInteger(raw, 'candle limit', 1, 500);
}

/** Top-N ranking limit: 1 to 100 rows. */
export function validateTopLimit(raw: unknown): number {
  return validateInteger(raw, 'limit', 1, 100);
}

/** Request timeout: 100 ms to 120 s. */
export function validateTimeoutMs(raw: unknown): number {
  return validateInteger(raw, 'timeoutMs', 100, 120_000);
}

/** Stream duration in seconds: 1 to 300. */
export function validateDurationSec(raw: unknown): number {
  return validateInteger(raw, 'durationSec', 1, 300);
}

/** Stream duration in milliseconds: 1 s to 300 s. */
export function validateDurationMs(raw: unknown, field = 'durationMs'): number {
  return validateInteger(raw, field, 1_000, 300_000);
}

/** Database path: ":memory:" or a non-empty file path without null bytes. */
export function validateDbPath(raw: unknown): string {
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    throw new ValidationError('Database path must be ":memory:" or a non-empty file path (e.g. ./market.duckdb)');
  }
  const value = raw.trim();
  if (value.includes('\0')) {
    throw new ValidationError('Database path must not contain null bytes');
  }
  return value;
}

export function validateExportTable(raw: unknown): ExportableTable {
  if (typeof raw !== 'string' || !isExportableTable(raw)) {
    throw new ValidationError(
      `Unsupported export table: ${String(raw)} (expected one of: ${EXPORTABLE_TABLES.join(', ')})`,
    );
  }
  return raw;
}

/** Parquet output path: non-empty, no null bytes, quotes or newlines, ending in .parquet. */
export function validateParquetPath(raw: unknown): string {
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    throw new ValidationError('Parquet path must be a non-empty file path ending in .parquet');
  }
  const value = raw.trim();
  if (/[\0\r\n'"]/.test(value)) {
    throw new ValidationError('Parquet path must not contain quotes, newlines or null bytes');
  }
  if (!value.toLowerCase().endsWith('.parquet')) {
    throw new ValidationError(`Parquet path must end in .parquet: ${value}`);
  }
  return value;
}

/** Rolling window size in candles: 2 to 100. */
export function validateRollingWindow(raw: unknown): number {
  return validateInteger(raw, 'windowSize', 2, 100);
}

/** CSV output path: non-empty, no null bytes, quotes or newlines, ending in .csv. */
export function validateCsvPath(raw: unknown): string {
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    throw new ValidationError('CSV path must be a non-empty file path ending in .csv');
  }
  const value = raw.trim();
  if (/[\0\r\n'"]/.test(value)) {
    throw new ValidationError('CSV path must not contain quotes, newlines or null bytes');
  }
  if (!value.toLowerCase().endsWith('.csv')) {
    throw new ValidationError(`CSV path must end in .csv: ${value}`);
  }
  return value;
}
