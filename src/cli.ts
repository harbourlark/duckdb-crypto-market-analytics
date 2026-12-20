import type { CandleInterval } from '@siebly/hyperliquid-api';
import { CryptoDuckDBAnalytics } from './analytics.js';
import { openAnalyticsDb } from './db.js';
import { EXCHANGE_INFOS } from './exchanges.js';
import { EXPORTABLE_TABLES, VALID_CANDLE_INTERVALS, type ExportableTable } from './types.js';

function parseDbPath(args: string[]): { dbPath: string; positional: string[] } {
  let dbPath = process.env.DUCKDB_PATH ?? ':memory:';
  const positional: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--db' && args[i + 1]) {
      dbPath = args[i + 1] ?? dbPath;
      i += 1;
    } else if (arg !== undefined) {
      positional.push(arg);
    }
  }
  return { dbPath, positional };
}

function isCandleInterval(value: string): value is CandleInterval {
  return (VALID_CANDLE_INTERVALS as ReadonlyArray<string>).includes(value);
}

function isExportableTable(value: string): value is ExportableTable {
  return (EXPORTABLE_TABLES as ReadonlyArray<string>).includes(value);
}

function printHelp(): void {
  console.log(`duckdb-crypto-market-analytics

Usage:
  npm start -- [--db ./market.duckdb] <command> [args]

Commands:
  exchanges                          List all 10 supported exchanges and SDKs
  spreads [SYMBOL]                   Ingest 10-exchange snapshot and run DuckDB spread SQL (default: BTC)
  perps [LIMIT]                      Ingest Hyperliquid perps and rank funding APR & basis (default: 10)
  candles [COIN] [INTERVAL] [LIMIT]  Ingest Hyperliquid OHLCV and compute VWAP & volatility (default: BTC 1h 24)
  stream [COINS] [BATCHES]           Stream live Hyperliquid allMids ticks into DuckDB (default: BTC,ETH,SOL 2)
  export <TABLE> <FILE.parquet>      Export a DuckDB table to Parquet (requires --db file with data)
  counts                             Show row counts for all 4 DuckDB tables
`);
}

async function main(): Promise<void> {
  const { dbPath, positional } = parseDbPath(process.argv.slice(2));
  const command = positional[0];

  if (!command || command === 'help' || command === '--help') {
    printHelp();
    return;
  }

  if (command === 'exchanges') {
    console.table(EXCHANGE_INFOS);
    return;
  }

  const db = await openAnalyticsDb(dbPath);
  const analytics = new CryptoDuckDBAnalytics(db);

  try {
    switch (command) {
      case 'spreads': {
        const symbol = (positional[1] ?? 'BTC').toUpperCase();
        const ingest = await analytics.ingestPriceSnapshot(symbol);
        const report = await analytics.queryCrossExchangeSpreadAnalytics(symbol);
        console.log(
          JSON.stringify(
            {
              symbol: report.symbol,
              venues: report.venueCount,
              errors: ingest.errors,
              lowest: { exchange: report.lowestMidExchange, price: report.lowestMidPrice },
              highest: { exchange: report.highestMidExchange, price: report.highestMidPrice },
              medianMidPrice: report.medianMidPrice,
              crossExchangeSpreadBps: report.crossExchangeSpreadBps,
              rows: report.rows,
            },
            null,
            2,
          ),
        );
        break;
      }

      case 'perps': {
        const limit = Number(positional[1] ?? '10');
        const ingested = await analytics.ingestHyperliquidPerps();
        const summary = await analytics.queryFundingRankings(Number.isFinite(limit) ? limit : 10);
        console.log(JSON.stringify({ ingested: ingested.inserted, summary }, null, 2));
        break;
      }

      case 'candles': {
        const coin = (positional[1] ?? 'BTC').toUpperCase();
        const rawInterval = positional[2] ?? '1h';
        const interval: CandleInterval = isCandleInterval(rawInterval) ? rawInterval : '1h';
        const limit = Number(positional[3] ?? '24');
        await analytics.ingestHyperliquidCandles(coin, interval, Number.isFinite(limit) ? limit : 24);
        const report = await analytics.queryCandleAnalytics(coin, interval);
        console.log(JSON.stringify(report, null, 2));
        break;
      }

      case 'stream': {
        const coins = (positional[1] ?? 'BTC,ETH,SOL')
          .split(',')
          .map((c) => c.trim().toUpperCase())
          .filter(Boolean);
        const maxBatches = Number(positional[2] ?? '2');
        const result = await analytics.streamHyperliquidMids({
          coins,
          maxBatches: Number.isFinite(maxBatches) ? maxBatches : 2,
          durationMs: 15_000,
        });
        console.log(JSON.stringify(result, null, 2));
        break;
      }

      case 'export': {
        const table = positional[1] ?? '';
        const outputPath = positional[2] ?? '';
        if (!isExportableTable(table) || !outputPath) {
          throw new Error(
            `Usage: export <${EXPORTABLE_TABLES.join('|')}> <output.parquet>`,
          );
        }
        const exported = await analytics.exportTableToParquet(table, outputPath);
        console.log(JSON.stringify(exported, null, 2));
        break;
      }

      case 'counts': {
        const counts = await analytics.getTableCounts();
        console.log(JSON.stringify(counts, null, 2));
        break;
      }

      default:
        throw new Error(`Unknown command: ${command}`);
    }
  } finally {
    db.close();
  }
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
