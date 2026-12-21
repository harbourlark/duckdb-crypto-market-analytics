# Contributing

Thanks for helping improve duckdb-crypto-market-analytics.

## Setup

```bash
npm install
npm run typecheck && npm run build && npm run smoke
```

The smoke run hits live mainnet public endpoints with zero API keys against an in-memory DuckDB database and must exit on its own with all checks passing.

## Guidelines

- Use UK English in docs and messages.
- Keep TypeScript strict and idiomatic, reusing types exported by the Siebly SDKs.
- Route every exchange call through the Siebly SDKs and the shared client cache in `src/clients.ts`; never hardcode exchange URLs or add raw `fetch` calls.
- Validate public inputs in `src/validation.ts` and throw `ValidationError` for bad input.
- Keep verification in `src/smoke.ts` rather than adding many small test files.
- Keep all 10 active Siebly SDKs supported: `@siebly/hyperliquid-api`, `binance`, `bybit-api`, `okx-api`, `bitget-api`, `kucoin-api`, `gateio-api`, `coinbase-api`, `@siebly/kraken-api`, `@siebly/htx-api`.
- Add a line to `CHANGELOG.md` for user-facing changes.

Useful links: [siebly.io](https://siebly.io), [siebly.com](https://siebly.com), [docs.siebly.com](https://docs.siebly.com/), [Siebly on GitHub](https://github.com/sieblyio).
