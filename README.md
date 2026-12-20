# duckdb-crypto-market-analytics

Typed DuckDB OLAP SQL analytics engine for live crypto market data in Node.js and TypeScript. Pulls live Hyperliquid perpetuals, WebSocket mid-price ticks, OHLCV candles, and concurrent 10-exchange top-of-book snapshots straight into DuckDB (`:memory:` or file-backed) for SQL window-function analytics and native Parquet export, with zero API keys required for public market data.

Built on `@duckdb/node-api` (DuckDB v2) and all 10 active [Siebly](https://siebly.io) TypeScript exchange SDKs (docs at [docs.siebly.com](https://docs.siebly.com/) and [siebly.com](https://siebly.com)).

## Features

- **In-memory or persistent DuckDB**: Zero external database server required; run in `:memory:` or pass `--db ./market-data.duckdb`.
- **Cross-exchange spread SQL**: Fans out concurrently across all 10 exchanges and computes venue spread bps, bps above lowest venue, and bps from median in DuckDB SQL.
- **Hyperliquid perpetuals funding analytics**: Stores all Hyperliquid perp markets and calculates OI-weighted funding APR, mark-to-oracle basis bps, and top markets by open interest or absolute funding rate ([Hyperliquid SDK docs](https://docs.siebly.com/hyperliquid/)).
- **OHLCV candle window analytics**: Idempotent `ON CONFLICT DO UPDATE` candle upserts plus SQL VWAP, period return %, high/low range %, and log-return realised volatility (`STDDEV_SAMP(LN(close / LAG(close)))`).
- **Live Hyperliquid WebSocket ingestion**: Streams `allMids` ticks from `@siebly/hyperliquid-api` `WebsocketClient` directly into DuckDB `ws_mid_ticks`.
- **Native Parquet export and read-back**: Exports any table with DuckDB `COPY ... TO '*.parquet' (FORMAT PARQUET)` and queries Parquet files directly via `read_parquet()`.

## Supported Exchanges (All 10 Active Siebly SDKs)

| Exchange | Package | GitHub Repository |
| --- | --- | --- |
| Hyperliquid | `@siebly/hyperliquid-api` | [sieblyio/hyperliquid-api](https://github.com/sieblyio/hyperliquid-api) |
| Binance | `binance` | [sieblyio/binance](https://github.com/sieblyio/binance) |
| Bybit | `bybit-api` | [sieblyio/bybit-api](https://github.com/sieblyio/bybit-api) |
| OKX | `okx-api` | [sieblyio/okx-api](https://github.com/sieblyio/okx-api) |
| Bitget | `bitget-api` | [sieblyio/bitget-api](https://github.com/sieblyio/bitget-api) |
| KuCoin | `kucoin-api` | [sieblyio/kucoin-api](https://github.com/sieblyio/kucoin-api) |
| Gate.io | `gateio-api` | [sieblyio/gateio-api](https://github.com/sieblyio/gateio-api) |
| Coinbase | `coinbase-api` | [sieblyio/coinbase-api](https://github.com/sieblyio/coinbase-api) |
| Kraken | `@siebly/kraken-api` | [sieblyio/kraken-api](https://github.com/sieblyio/kraken-api) |
| HTX | `@siebly/htx-api` | [sieblyio/htx-api](https://github.com/sieblyio/htx-api) |

## Quick Start

```bash
npm install
npm run build
npm run smoke
```

## CLI Usage

```bash
# List all 10 configured exchanges and SDK packages
npm start -- exchanges

# Compare live BTC prices across all 10 exchanges with DuckDB spread SQL
npm start -- spreads BTC

# Rank Hyperliquid perpetuals by open interest, basis bps and funding APR
npm start -- perps 10

# Ingest 24x 1h BTC candles from Hyperliquid and compute VWAP + volatility
npm start -- candles BTC 1h 24

# Stream live Hyperliquid WebSocket mid prices into a persistent DuckDB file
npm start -- --db ./market.duckdb stream BTC,ETH,SOL,HYPE 3

# Export stored candles to Parquet
npm start -- --db ./market.duckdb export ohlcv_candles ./btc-1h.parquet
```

## Programmatic Usage

```ts
import { CryptoDuckDBAnalytics, openAnalyticsDb } from 'duckdb-crypto-market-analytics';

const db = await openAnalyticsDb(':memory:');
const analytics = new CryptoDuckDBAnalytics(db);

try {
  await analytics.ingestPriceSnapshot('BTC');
  const spreads = await analytics.queryCrossExchangeSpreadAnalytics('BTC');
  console.log(spreads.crossExchangeSpreadBps, spreads.rows);

  await analytics.ingestHyperliquidCandles('BTC', '1h', 24);
  const candleStats = await analytics.queryCandleAnalytics('BTC', '1h');
  console.log(candleStats.vwap, candleStats.logReturnStdDev);

  await analytics.exportTableToParquet('ohlcv_candles', './btc-1h.parquet');
} finally {
  db.close();
}
```

## Security Notes for Authenticated Extensions

All public market-data commands in this repository run without API keys. If you extend the SDK clients with private endpoints (account balances, fills, or order placement):

- Keep exchange API keys and secrets on the server side only (never expose them in client bundles or commit them to git).
- Configure strict IP whitelists on every exchange API key.
- Grant only the minimum permissions required for your workload (read-only for analytics, and never enable withdrawal permissions).
- On Hyperliquid, use a dedicated API/agent wallet for automated workflows rather than your main wallet private key.

## Documentation & Links

- SDK Documentation: [https://docs.siebly.com/](https://docs.siebly.com/)
- Hyperliquid SDK Guide: [https://docs.siebly.com/hyperliquid/](https://docs.siebly.com/hyperliquid/)
- Siebly Website: [https://siebly.io](https://siebly.io) / [https://siebly.com](https://siebly.com)

## License

MIT
