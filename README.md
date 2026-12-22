# duckdb-crypto-market-analytics

[![CI](https://github.com/harbourlark/duckdb-crypto-market-analytics/actions/workflows/ci.yml/badge.svg)](https://github.com/harbourlark/duckdb-crypto-market-analytics/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/duckdb-crypto-market-analytics.svg)](https://www.npmjs.com/package/duckdb-crypto-market-analytics)
[![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178c6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Node.js](https://img.shields.io/badge/node-%3E%3D20-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![DuckDB](https://img.shields.io/badge/DuckDB-v2%20node--api-fff000?logo=duckdb&logoColor=black)](https://duckdb.org/docs/api/node_neo/overview)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](./LICENSE)

Typed DuckDB OLAP SQL analytics for live crypto market data in Node.js and TypeScript. It pulls Hyperliquid perpetuals, WebSocket mid-price ticks, OHLCV candles and concurrent 10-exchange top-of-book snapshots straight into DuckDB (`:memory:` or a file-backed `.duckdb`) for SQL window-function analytics and native Parquet export. Public market data needs no API keys.

Built on `@duckdb/node-api` (DuckDB v2) and all 10 active [Siebly](https://siebly.io) TypeScript exchange SDKs. SDK docs live at [docs.siebly.com](https://docs.siebly.com/), with a dedicated [Hyperliquid SDK guide](https://docs.siebly.com/hyperliquid/) and more on [siebly.com](https://siebly.com).

## Features

- **In-memory or persistent DuckDB**: no database server; run in `:memory:` or pass `--db ./market.duckdb`.
- **Cross-exchange spread SQL**: fans out across all 10 exchanges and computes venue spread bps, bps above the lowest venue and bps from the median.
- **Hyperliquid perpetuals funding analytics**: OI-weighted funding APR, mark-to-oracle basis bps and top markets by open interest or absolute funding.
- **OHLCV candle analytics**: idempotent `ON CONFLICT DO UPDATE` upserts plus SQL VWAP, period return, high/low range and log-return realised volatility.
- **Live Hyperliquid WebSocket ingestion**: streams `allMids` ticks into `ws_mid_ticks` and closes the socket cleanly.
- **Rolling window & arbitrage SQL**: rolling SMA, rolling VWAP and log returns (`queryRollingCandleMetrics`), cross-exchange buy/sell arbitrage pairs (`queryArbitragePairs`) and WebSocket tick stats (`queryWsTickStats`).
- **Deterministic direct ingestion**: `insertPriceQuotes`, `insertPerpFundingSnapshots`, `insertCandles` and `insertWsMidTicks` for historical backfills, replay and zero-network testing.
- **Native Parquet & CSV export**: `COPY ... TO (FORMAT PARQUET)`, `read_parquet()` queries and `COPY ... TO (FORMAT CSV, HEADER true)`.
- **Shared public client cache**: one lazily created Siebly REST client per exchange, reused across calls.
- **Strict validation**: every public input is checked and rejected with a typed `ValidationError`.

## Architecture

```text
  Siebly SDKs (public REST, no keys)          Hyperliquid WebSocket
  +-------------------------------------+     +--------------------+
  | hyperliquid binance bybit okx       |     | @siebly/           |
  | bitget kucoin gateio coinbase       |     | hyperliquid-api    |
  | kraken htx                          |     | WebsocketClient    |
  +------------------+------------------+     +---------+----------+
                     |                                  |
          src/clients.ts (lazy client cache)            |
                     |                                  |
          src/validation.ts (ValidationError)           |
                     |                                  |
          src/exchanges.ts (normalise books,            |
           perps, candles)                              |
                     |                                  |
                     v                                  v
  +----------------------------------------------------------------+
  |  src/analytics.ts  CryptoDuckDBAnalytics                       |
  |  ingest -> DuckDB tables -> window-function SQL -> reports     |
  +-------------------------------+--------------------------------+
                                  |
              +-------------------+-------------------+
              v                                       v
     DuckDB (:memory: or .duckdb)          Parquet (COPY / read_parquet)
```

## Supported exchanges (all 10 active Siebly SDKs)

| Exchange | Package | Source | Docs |
| --- | --- | --- | --- |
| Hyperliquid | `@siebly/hyperliquid-api` | [sieblyio/hyperliquid-api](https://github.com/sieblyio/hyperliquid-api) | [docs.siebly.com/hyperliquid/](https://docs.siebly.com/hyperliquid/) |
| Binance | `binance` | [sieblyio/binance](https://github.com/sieblyio/binance) | [docs.siebly.com/binance/](https://docs.siebly.com/binance/) |
| Bybit | `bybit-api` | [sieblyio/bybit-api](https://github.com/sieblyio/bybit-api) | [docs.siebly.com/bybit/](https://docs.siebly.com/bybit/) |
| OKX | `okx-api` | [sieblyio/okx-api](https://github.com/sieblyio/okx-api) | [docs.siebly.com/okx/](https://docs.siebly.com/okx/) |
| Bitget | `bitget-api` | [sieblyio/bitget-api](https://github.com/sieblyio/bitget-api) | [docs.siebly.com/bitget/](https://docs.siebly.com/bitget/) |
| KuCoin | `kucoin-api` | [sieblyio/kucoin-api](https://github.com/sieblyio/kucoin-api) | [docs.siebly.com/kucoin/](https://docs.siebly.com/kucoin/) |
| Gate.io | `gateio-api` | [sieblyio/gateio-api](https://github.com/sieblyio/gateio-api) | [docs.siebly.com/gateio/](https://docs.siebly.com/gateio/) |
| Coinbase | `coinbase-api` | [sieblyio/coinbase-api](https://github.com/sieblyio/coinbase-api) | [docs.siebly.com/coinbase/](https://docs.siebly.com/coinbase/) |
| Kraken | `@siebly/kraken-api` | [sieblyio/kraken-api](https://github.com/sieblyio/kraken-api) | [docs.siebly.com/kraken/](https://docs.siebly.com/kraken/) |
| HTX | `@siebly/htx-api` | [sieblyio/htx-api](https://github.com/sieblyio/htx-api) | [docs.siebly.com/htx/](https://docs.siebly.com/htx/) |

Each SDK handles its own base URLs, transport and response types, so this project contains no hardcoded exchange endpoints.

## Quick start

```bash
git clone https://github.com/harbourlark/duckdb-crypto-market-analytics.git
cd duckdb-crypto-market-analytics
npm install
npm run typecheck && npm test && npm run smoke
```

The smoke run hits live mainnet public endpoints with zero API keys and checks the client cache, 10-exchange ingestion, spread, funding and candle SQL, WebSocket teardown, Parquet round-trip, validation and the CLI.

## CLI

```bash
npx duckdb-crypto-market-analytics exchanges
npx duckdb-crypto-market-analytics spreads BTC
npx duckdb-crypto-market-analytics arb BTC 0
npx duckdb-crypto-market-analytics --exchanges=hyperliquid,binance,okx --timeout 5000 spreads ETH
npx duckdb-crypto-market-analytics perps 10
npx duckdb-crypto-market-analytics candles BTC 1h 24
npx duckdb-crypto-market-analytics rolling BTC 1h 24 5
npx duckdb-crypto-market-analytics --db ./market.duckdb stream BTC,ETH,SOL,HYPE 3 20
npx duckdb-crypto-market-analytics --db ./market.duckdb export ohlcv_candles ./btc-1h.parquet
npx duckdb-crypto-market-analytics --db ./market.duckdb export-csv ohlcv_candles ./btc-1h.csv
npx duckdb-crypto-market-analytics --db ./market.duckdb --json counts
```

| Flag | Description | Default |
| --- | --- | --- |
| `--db <PATH>` | DuckDB file path or `:memory:` | `$DUCKDB_PATH` or `:memory:` |
| `--exchanges <LIST>` | Comma-separated exchanges for `spreads` (deduplicated in order) | all 10 |
| `--timeout <MS>` | Per-exchange request timeout, 100 to 120000 ms | `10000` |
| `--json` | Compact single-line JSON output | off |
| `-v`, `--version` | Print the version and exit 0 | |
| `-h`, `--help` | Print help and exit 0 | |

Every flag also accepts `--flag=value`. Unknown flags, unknown commands and invalid values print a short error (no stack trace) and exit with code `2`.

| Command | Arguments | What it does |
| --- | --- | --- |
| `exchanges` | | Lists the 10 exchanges and SDK packages |
| `spreads` | `[SYMBOL]` | Snapshot ingest plus cross-exchange spread SQL |
| `arb` | `[SYMBOL] [MIN_SPREAD_BPS]` | Snapshot ingest plus cross-exchange buy/sell venue pair SQL |
| `perps` | `[LIMIT]` | Hyperliquid funding APR, basis and OI rankings |
| `candles` | `[COIN] [INTERVAL] [LIMIT]` | Hyperliquid OHLCV upsert plus VWAP and volatility |
| `rolling` | `[COIN] [INTERVAL] [LIMIT] [WINDOW]` | Hyperliquid OHLCV upsert plus rolling SMA, VWAP and log-return SQL |
| `stream` | `[COINS] [BATCHES] [SECS]` | Live WebSocket `allMids` ingestion |
| `export` | `<TABLE> <FILE.parquet>` | Parquet export of an allowlisted table |
| `export-csv` | `<TABLE> <FILE.csv>` | CSV export with headers of an allowlisted table |
| `counts` | | Row counts for all 4 tables |

## Programmatic usage

### In-memory analytics

```ts
import { CryptoDuckDBAnalytics, openAnalyticsDb } from 'duckdb-crypto-market-analytics';

const db = await openAnalyticsDb(':memory:');
const analytics = new CryptoDuckDBAnalytics(db);

try {
  await analytics.ingestPriceSnapshot('BTC');
  const spreads = await analytics.queryCrossExchangeSpreadAnalytics('BTC');
  console.log(spreads.crossExchangeSpreadBps, spreads.rows);

  await analytics.ingestHyperliquidPerps();
  const funding = await analytics.queryFundingRankings(5);
  console.log(funding.oiWeightedFundingAprPercent, funding.topByOpenInterest);
} finally {
  db.close();
}
```

### File-backed DuckDB, candles and Parquet

```ts
import { CryptoDuckDBAnalytics, openAnalyticsDb } from 'duckdb-crypto-market-analytics';

const db = await openAnalyticsDb('./market.duckdb');
const analytics = new CryptoDuckDBAnalytics(db);

try {
  await analytics.ingestHyperliquidCandles('BTC', '1h', 48);
  const stats = await analytics.queryCandleAnalytics('BTC', '1h');
  console.log(stats.vwap, stats.logReturnStdDev);

  const exported = await analytics.exportTableToParquet('ohlcv_candles', './btc-1h.parquet');
  const summary = await analytics.queryParquetSummary(exported.outputPath);
  console.log(exported.rowCount, summary.columns);
} finally {
  db.close();
}
```

### Shared Siebly SDK client cache

```ts
import { getHyperliquidClient, getPublicClient, publicClientCacheSize, clearClientCache } from 'duckdb-crypto-market-analytics';

const binance = getPublicClient('binance'); // MainClient from the binance SDK, created once
const hyperliquid = getHyperliquidClient(); // RestClient from @siebly/hyperliquid-api
console.log(getPublicClient('binance') === binance, publicClientCacheSize()); // true 2
clearClientCache();
```

### Validation

```ts
import { ValidationError, validateExchanges } from 'duckdb-crypto-market-analytics';

validateExchanges('okx,BINANCE,okx'); // ['okx', 'binance']

try {
  await analytics.ingestPriceSnapshot('BTC', ['ftx' as never]);
} catch (err) {
  if (err instanceof ValidationError) console.error(err.message);
}
```

Validators cover symbols, coin lists (uppercased, deduplicated, at most 50), exchange IDs, candle intervals and limits, timeouts, stream durations, top-N limits, database paths, export tables (allowlisted) and Parquet paths.

## DuckDB schema

| Table | Key columns | Written by |
| --- | --- | --- |
| `price_snapshots` | `batch_id, exchange, market, symbol, best_bid, best_ask, mid_price, spread_bps, latency_ms, captured_at_ms` | `ingestPriceSnapshot` |
| `perp_funding_snapshots` | `batch_id, coin, mark_price, oracle_price, funding_rate_hourly, funding_apr_percent, open_interest_usd, day_volume_usd` | `ingestHyperliquidPerps` |
| `ohlcv_candles` | PK `(exchange, symbol, interval, open_time_ms)`, `open, high, low, close, volume, trades` | `ingestHyperliquidCandles` |
| `ws_mid_ticks` | `exchange, coin, mid_price, received_at_ms` | `streamHyperliquidMids` |

## Security and API keys

Everything here uses public market data and needs no API keys. If you extend the Siebly SDK clients with private or signed endpoints (balances, fills, order placement):

- Keep keys and secrets server-side, out of git, logs and client bundles.
- Use strict IP whitelists on every exchange API key.
- Grant only the minimum permissions needed for the capabilities you use, and never enable withdrawals for analytics.
- On Hyperliquid, sign with a dedicated API wallet that has no withdrawal rights, never your main wallet private key.

See [SECURITY.md](./SECURITY.md) for reporting vulnerabilities.

## Links

- Siebly: [siebly.io](https://siebly.io) and [siebly.com](https://siebly.com)
- SDK docs: [docs.siebly.com](https://docs.siebly.com/)
- Hyperliquid SDK guide: [docs.siebly.com/hyperliquid](https://docs.siebly.com/hyperliquid/)
- Siebly SDKs on GitHub: [github.com/sieblyio](https://github.com/sieblyio)
- This repo: [harbourlark/duckdb-crypto-market-analytics](https://github.com/harbourlark/duckdb-crypto-market-analytics)
- [CHANGELOG.md](./CHANGELOG.md) and [CONTRIBUTING.md](./CONTRIBUTING.md)

## License

MIT
