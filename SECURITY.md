# Security policy

## Supported versions

| Version | Supported |
| --- | --- |
| 0.1.x | Yes |

## Reporting a vulnerability

Please open a private security advisory on [GitHub](https://github.com/harbourlark/duckdb-crypto-market-analytics/security/advisories/new) rather than a public issue. We aim to acknowledge reports within a few working days.

## API keys and signing

This project only uses public market-data endpoints through the [Siebly SDKs](https://siebly.io) and needs no API keys. If you add authenticated or signed requests (see [docs.siebly.com](https://docs.siebly.com/) and [docs.siebly.com/hyperliquid](https://docs.siebly.com/hyperliquid/)):

- Keep API keys, secrets and private keys out of source control and logs; load them from environment variables or a secret manager.
- Use strict IP whitelists on every exchange API key.
- Grant only the minimum permissions needed for the required capabilities, and never enable withdrawals for market-data or analytics workloads.
- On Hyperliquid, use a dedicated API wallet (agent wallet) with no withdrawal rights for signing, never your main wallet private key.

## Local data

DuckDB files and exported Parquet files contain only public market data, but treat any file that you extend with account data as sensitive. Parquet paths and export table names are validated (allowlisted tables, no quotes, newlines or null bytes) before reaching SQL.
