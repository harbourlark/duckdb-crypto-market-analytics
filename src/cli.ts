#!/usr/bin/env node
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { CandleInterval } from '@siebly/hyperliquid-api';
import { CryptoDuckDBAnalytics } from './analytics.js';
import { openAnalyticsDb } from './db.js';
import { EXCHANGE_INFOS } from './exchanges.js';
import { ALL_EXCHANGES, EXPORTABLE_TABLES, type ExchangeId } from './types.js';
import {
  ValidationError,
  validateCandleLimit,
  validateCoins,
  validateCsvPath,
  validateDbPath,
  validateDurationSec,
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

/** Thrown for unknown flags, commands or missing flag values. Exits with code 2. */
export class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UsageError';
  }
}

export interface CliOptions {
  readonly dbPath: string;
  readonly exchanges: ReadonlyArray<ExchangeId>;
  readonly timeoutMs: number;
  readonly json: boolean;
  readonly help: boolean;
  readonly version: boolean;
  readonly positional: ReadonlyArray<string>;
}

const COMMANDS = ['exchanges', 'spreads', 'arb', 'perps', 'candles', 'rolling', 'stream', 'export', 'export-csv', 'counts', 'help'] as const;
const VALUE_FLAGS = new Set(['--db', '--exchanges', '--timeout']);

export function readVersion(): string {
  const pkgUrl = new URL('../package.json', import.meta.url);
  const pkg = JSON.parse(readFileSync(pkgUrl, 'utf8')) as { version?: string };
  return pkg.version ?? '0.0.0';
}

export function parseArgs(argv: ReadonlyArray<string>, env: NodeJS.ProcessEnv = process.env): CliOptions {
  let dbPath = env.DUCKDB_PATH ?? ':memory:';
  let exchanges: ReadonlyArray<ExchangeId> = ALL_EXCHANGES;
  let timeoutMs = 10_000;
  let json = false;
  let help = false;
  let version = false;
  const positional: string[] = [];

  for (let i = 0; i < argv.length; i += 1) {
    const raw = argv[i] ?? '';
    if (raw === '--') {
      positional.push(...argv.slice(i + 1));
      break;
    }
    if (!raw.startsWith('-') || raw === '-') {
      positional.push(raw);
      continue;
    }
    const eq = raw.indexOf('=');
    const flag = eq > 0 ? raw.slice(0, eq) : raw;
    let value: string | undefined = eq > 0 ? raw.slice(eq + 1) : undefined;

    if (VALUE_FLAGS.has(flag) && value === undefined) {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) {
        throw new UsageError(`Missing value for ${flag}`);
      }
      value = next;
      i += 1;
    }

    switch (flag) {
      case '--db':
        dbPath = validateDbPath(value);
        break;
      case '--exchanges':
        exchanges = validateExchanges(value);
        break;
      case '--timeout':
        timeoutMs = validateTimeoutMs(value);
        break;
      case '--json':
      case '-h':
      case '--help':
      case '-v':
      case '--version':
        if (value !== undefined) {
          throw new UsageError(`${flag} does not take a value`);
        }
        if (flag === '--json') json = true;
        else if (flag === '-h' || flag === '--help') help = true;
        else version = true;
        break;
      default:
        throw new UsageError(`Unknown flag: ${flag}`);
    }
  }

  return { dbPath: validateDbPath(dbPath), exchanges, timeoutMs, json, help, version, positional };
}

export const HELP_TEXT = `duckdb-crypto-market-analytics

Typed DuckDB OLAP analytics over live Hyperliquid and 10-exchange market data,
powered by the Siebly SDKs (https://siebly.io, docs: https://docs.siebly.com/).

Usage:
  duckdb-crypto-market-analytics [flags] <command> [args]

Commands:
  exchanges                          List all 10 supported exchanges and SDKs
  spreads [SYMBOL]                   Ingest a 10-exchange snapshot and run DuckDB spread SQL (default: BTC)
  arb [SYMBOL] [MIN_SPREAD_BPS]      Ingest a 10-exchange snapshot and rank buy/sell venue pairs (default: BTC 0)
  perps [LIMIT]                      Ingest Hyperliquid perps and rank funding APR and basis (default: 10)
  candles [COIN] [INTERVAL] [LIMIT]  Ingest Hyperliquid OHLCV and compute VWAP and volatility (default: BTC 1h 24)
  rolling [COIN] [INT] [LIM] [WIN]   Ingest Hyperliquid OHLCV and run rolling SMA/VWAP SQL (default: BTC 1h 24 5)
  stream [COINS] [BATCHES] [SECS]    Stream live Hyperliquid allMids ticks into DuckDB (default: BTC,ETH,SOL 2 15)
  export <TABLE> <FILE.parquet>      Export a DuckDB table to Parquet (use --db with a file that has data)
  export-csv <TABLE> <FILE.csv>      Export a DuckDB table to CSV with headers
  counts                             Show row counts for all 4 DuckDB tables

Flags:
  --db <PATH>             DuckDB file path or :memory: (default: $DUCKDB_PATH or :memory:)
  --exchanges <LIST>      Comma-separated exchanges for spreads (default: all 10)
  --timeout <MS>          Per-exchange request timeout in ms, 100 to 120000 (default: 10000)
  --json                  Print compact single-line JSON
  -v, --version           Print the version
  -h, --help              Print this help

Flags also accept --flag=value. Invalid flags, commands or values exit with code 2.
`;

function print(value: unknown, json: boolean): void {
  console.log(json ? JSON.stringify(value) : JSON.stringify(value, null, 2));
}

function assertArgCount(command: string, args: ReadonlyArray<string>, max: number): void {
  if (args.length > max) {
    throw new UsageError(`Too many arguments for ${command}: ${args.slice(max).join(' ')}`);
  }
}

export async function runCli(argv: ReadonlyArray<string>): Promise<number> {
  const opts = parseArgs(argv);
  if (opts.help) {
    console.log(HELP_TEXT);
    return 0;
  }
  if (opts.version) {
    console.log(readVersion());
    return 0;
  }

  const [command, ...args] = opts.positional;
  if (!command || command === 'help') {
    console.log(HELP_TEXT);
    return 0;
  }
  if (!(COMMANDS as ReadonlyArray<string>).includes(command)) {
    throw new UsageError(`Unknown command: ${command}`);
  }

  if (command === 'exchanges') {
    assertArgCount(command, args, 0);
    if (opts.json) print(EXCHANGE_INFOS, true);
    else console.table(EXCHANGE_INFOS);
    return 0;
  }

  // Validate every argument before opening the database or touching the network.
  let run: (analytics: CryptoDuckDBAnalytics) => Promise<unknown>;
  switch (command) {
    case 'spreads': {
      assertArgCount(command, args, 1);
      const symbol = validateSymbol(args[0] ?? 'BTC');
      run = async (analytics) => {
        const ingest = await analytics.ingestPriceSnapshot(symbol, opts.exchanges, opts.timeoutMs);
        const report = await analytics.queryCrossExchangeSpreadAnalytics(symbol);
        return {
          symbol: report.symbol,
          venues: report.venueCount,
          errors: ingest.errors,
          lowest: { exchange: report.lowestMidExchange, price: report.lowestMidPrice },
          highest: { exchange: report.highestMidExchange, price: report.highestMidPrice },
          medianMidPrice: report.medianMidPrice,
          crossExchangeSpreadBps: report.crossExchangeSpreadBps,
          rows: report.rows,
        };
      };
      break;
    }
    case 'arb': {
      assertArgCount(command, args, 2);
      const symbol = validateSymbol(args[0] ?? 'BTC');
      const rawMin = args[1] ?? '0';
      const minSpreadBps = Number(rawMin);
      if (rawMin.trim() === '' || !Number.isFinite(minSpreadBps)) {
        throw new ValidationError(`Invalid minSpreadBps: ${rawMin} (expected a finite number)`);
      }
      run = async (analytics) => {
        const ingest = await analytics.ingestPriceSnapshot(symbol, opts.exchanges, opts.timeoutMs);
        const report = await analytics.queryArbitragePairs(symbol, minSpreadBps);
        return { ...report, errors: ingest.errors };
      };
      break;
    }
    case 'perps': {
      assertArgCount(command, args, 1);
      const limit = validateTopLimit(args[0] ?? '10');
      run = async (analytics) => {
        const ingested = await analytics.ingestHyperliquidPerps();
        const summary = await analytics.queryFundingRankings(limit);
        return { ingested: ingested.inserted, summary };
      };
      break;
    }
    case 'candles': {
      assertArgCount(command, args, 3);
      const coin = validateSymbol(args[0] ?? 'BTC', 'coin');
      const interval: CandleInterval = validateInterval(args[1] ?? '1h');
      const limit = validateCandleLimit(args[2] ?? '24');
      run = async (analytics) => {
        await analytics.ingestHyperliquidCandles(coin, interval, limit);
        return analytics.queryCandleAnalytics(coin, interval);
      };
      break;
    }
    case 'rolling': {
      assertArgCount(command, args, 4);
      const coin = validateSymbol(args[0] ?? 'BTC', 'coin');
      const interval: CandleInterval = validateInterval(args[1] ?? '1h');
      const limit = validateCandleLimit(args[2] ?? '24');
      const windowSize = validateRollingWindow(args[3] ?? '5');
      run = async (analytics) => {
        await analytics.ingestHyperliquidCandles(coin, interval, limit);
        return analytics.queryRollingCandleMetrics(coin, interval, windowSize);
      };
      break;
    }
    case 'stream': {
      assertArgCount(command, args, 3);
      const coins = validateCoins(args[0] ?? 'BTC,ETH,SOL');
      const maxBatches = validateInteger(args[1] ?? '2', 'batches', 1, 1_000);
      const durationSec = validateDurationSec(args[2] ?? '15');
      run = (analytics) =>
        analytics.streamHyperliquidMids({ coins, maxBatches, durationMs: Math.max(1_000, durationSec * 1_000) });
      break;
    }
    case 'export': {
      assertArgCount(command, args, 2);
      if (args.length < 2) {
        throw new UsageError(`Usage: export <${EXPORTABLE_TABLES.join('|')}> <output.parquet>`);
      }
      const table = validateExportTable(args[0]);
      const outputPath = validateParquetPath(args[1]);
      run = (analytics) => analytics.exportTableToParquet(table, outputPath);
      break;
    }
    case 'export-csv': {
      assertArgCount(command, args, 2);
      if (args.length < 2) {
        throw new UsageError(`Usage: export-csv <${EXPORTABLE_TABLES.join('|')}> <output.csv>`);
      }
      const table = validateExportTable(args[0]);
      const outputPath = validateCsvPath(args[1]);
      run = (analytics) => analytics.exportTableToCsv(table, outputPath);
      break;
    }
    default: {
      assertArgCount(command, args, 0);
      run = (analytics) => analytics.getTableCounts();
    }
  }

  const db = await openAnalyticsDb(opts.dbPath);
  try {
    print(await run(new CryptoDuckDBAnalytics(db)), opts.json);
  } finally {
    db.close();
  }
  return 0;
}

function isEntrypoint(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntrypoint()) {
  runCli(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err: unknown) => {
      if (err instanceof UsageError || err instanceof ValidationError) {
        console.error(`Error: ${err.message}`);
        console.error('Run with --help for usage.');
        process.exitCode = 2;
        return;
      }
      console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 1;
    });
}
