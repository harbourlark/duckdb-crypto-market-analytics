# Changelog

## 0.1.1 (2026-12-21)

- Added a lazy per-exchange public Siebly SDK REST client cache (`src/clients.ts`: `getPublicClient`, `getHyperliquidClient`, `clearClientCache`, `publicClientCacheSize`) so all 10 exchanges reuse one public REST client.
- Added `ValidationError` and strict validation (`src/validation.ts`) for symbols, coin lists, exchanges, candle intervals and limits, timeouts, stream durations, top-N limits, database paths, export tables and Parquet paths, with order-preserving deduplication of exchange and coin lists.
- Hardened the CLI with a `#!/usr/bin/env node` shebang, a `realpathSync` entrypoint guard, `--db`, `--exchanges`, `--timeout`, `--json`, `-v/--version`, `-h/--help`, `--flag=value` support and exit code `2` on invalid usage.
- Updated `package.json` with `author`, `bin`, subpath `exports`, `prepublishOnly`, a clean `files` list excluding `dist/smoke.*` and broader keywords.
- Expanded the live zero-key mainnet smoke run to 12 checks and added `SECURITY.md`, `CONTRIBUTING.md` and `CHANGELOG.md`.

## 0.1.0 (2026-12-20)

- Initial release: typed DuckDB OLAP analytics for Hyperliquid perpetuals, live WebSocket mid ticks, idempotent OHLCV candles, 10-exchange price snapshots and Parquet export via the Siebly SDKs.
