import type { CandleInterval } from '@siebly/hyperliquid-api';
import { getHyperliquidClient, getPublicClient } from './clients.js';
import {
  type BookLevel,
  type Candle,
  type ExchangeId,
  type ExchangeInfo,
  type HyperliquidPerp,
  type NormalizedOrderBook,
} from './types.js';
import {
  validateCandleLimit,
  validateCoins,
  validateExchange,
  validateInterval,
  validateSymbol,
} from './validation.js';

export const EXCHANGE_INFOS: ReadonlyArray<ExchangeInfo> = [
  { id: 'hyperliquid', name: 'Hyperliquid', sdk: '@siebly/hyperliquid-api', marketFormat: 'BTC-PERP' },
  { id: 'binance', name: 'Binance', sdk: 'binance', marketFormat: 'BTCUSDT' },
  { id: 'bybit', name: 'Bybit', sdk: 'bybit-api', marketFormat: 'BTCUSDT' },
  { id: 'okx', name: 'OKX', sdk: 'okx-api', marketFormat: 'BTC-USDT' },
  { id: 'bitget', name: 'Bitget', sdk: 'bitget-api', marketFormat: 'BTCUSDT' },
  { id: 'kucoin', name: 'KuCoin', sdk: 'kucoin-api', marketFormat: 'BTC-USDT' },
  { id: 'gateio', name: 'Gate.io', sdk: 'gateio-api', marketFormat: 'BTC_USDT' },
  { id: 'coinbase', name: 'Coinbase', sdk: 'coinbase-api', marketFormat: 'BTC-USD' },
  { id: 'kraken', name: 'Kraken', sdk: '@siebly/kraken-api', marketFormat: 'XBTUSD' },
  { id: 'htx', name: 'HTX', sdk: '@siebly/htx-api', marketFormat: 'btcusdt' },
];


const INTERVAL_MS: Record<CandleInterval, number> = {
  '1m': 60_000,
  '3m': 180_000,
  '5m': 300_000,
  '15m': 900_000,
  '30m': 1_800_000,
  '1h': 3_600_000,
  '2h': 7_200_000,
  '4h': 14_400_000,
  '8h': 28_800_000,
  '12h': 43_200_000,
  '1d': 86_400_000,
  '3d': 259_200_000,
  '1w': 604_800_000,
  '1M': 2_592_000_000,
};

export function round(value: number, dp = 2): number {
  const factor = 10 ** dp;
  return Math.round(value * factor) / factor;
}

export { isCandleInterval, isExchangeId, normalizeBase } from './validation.js';

function parseTupleLevels(rows: ReadonlyArray<ReadonlyArray<string | number>>): BookLevel[] {
  const levels: BookLevel[] = [];
  for (const row of rows) {
    const price = Number(row[0]);
    const size = Number(row[1]);
    if (Number.isFinite(price) && Number.isFinite(size) && price > 0 && size > 0) {
      levels.push({ price, size });
    }
  }
  return levels;
}

function finalizeBook(
  exchange: ExchangeId,
  market: string,
  symbol: string,
  bids: ReadonlyArray<BookLevel>,
  asks: ReadonlyArray<BookLevel>,
  started: number,
): NormalizedOrderBook {
  const bestBid = bids[0]?.price;
  const bestAsk = asks[0]?.price;
  const spreadBps =
    bestBid !== undefined && bestAsk !== undefined && bestBid > 0
      ? round(((bestAsk - bestBid) / ((bestAsk + bestBid) / 2)) * 10_000, 3)
      : null;

  return {
    exchange,
    market,
    symbol,
    bids,
    asks,
    spreadBps,
    latencyMs: Math.round(performance.now() - started),
    timestampMs: Date.now(),
  };
}

export async function fetchOrderBook(
  exchange: ExchangeId,
  rawSymbol: string,
  rawDepth = 5,
): Promise<NormalizedOrderBook> {
  validateExchange(exchange);
  const base = validateSymbol(rawSymbol);
  const depth = Math.max(1, Math.min(Math.floor(rawDepth), 50));
  const started = performance.now();

  switch (exchange) {
    case 'hyperliquid': {
      const book = await getHyperliquidClient().getOrderBook({ coin: base });
      if (!book?.levels) {
        throw new Error(`No order book returned for ${base} on Hyperliquid`);
      }
      const [rawBids, rawAsks] = book.levels;
      return finalizeBook(
        exchange,
        `${base}-PERP`,
        base,
        rawBids.slice(0, depth).map((l) => ({ price: Number(l.px), size: Number(l.sz) })),
        rawAsks.slice(0, depth).map((l) => ({ price: Number(l.px), size: Number(l.sz) })),
        started,
      );
    }

    case 'binance': {
      const client = getPublicClient('binance');
      const market = `${base}USDT`;
      const book = await client.getOrderBook({ symbol: market, limit: Math.min(depth, 100) });
      return finalizeBook(
        exchange,
        market,
        base,
        parseTupleLevels(book.bids).slice(0, depth),
        parseTupleLevels(book.asks).slice(0, depth),
        started,
      );
    }

    case 'bybit': {
      const client = getPublicClient('bybit');
      const market = `${base}USDT`;
      const res = await client.getOrderbook({
        category: 'spot',
        symbol: market,
        limit: Math.min(depth, 100),
      });
      return finalizeBook(
        exchange,
        market,
        base,
        parseTupleLevels(res.result.b).slice(0, depth),
        parseTupleLevels(res.result.a).slice(0, depth),
        started,
      );
    }

    case 'okx': {
      const client = getPublicClient('okx');
      const market = `${base}-USDT`;
      const books = await client.getOrderBook({ instId: market, sz: String(Math.min(depth, 100)) });
      const first = books[0];
      if (!first) {
        throw new Error(`No order book returned for ${market} on OKX`);
      }
      return finalizeBook(
        exchange,
        market,
        base,
        parseTupleLevels(first.bids).slice(0, depth),
        parseTupleLevels(first.asks).slice(0, depth),
        started,
      );
    }

    case 'bitget': {
      const client = getPublicClient('bitget');
      const market = `${base}USDT`;
      const res = await client.getSpotOrderBookDepth({
        symbol: market,
        type: 'step0',
        limit: String(Math.min(depth, 100)),
      });
      return finalizeBook(
        exchange,
        market,
        base,
        parseTupleLevels(res.data.bids).slice(0, depth),
        parseTupleLevels(res.data.asks).slice(0, depth),
        started,
      );
    }

    case 'kucoin': {
      const client = getPublicClient('kucoin');
      const market = `${base}-USDT`;
      const res = await client.getOrderBookLevel100({ symbol: market });
      return finalizeBook(
        exchange,
        market,
        base,
        parseTupleLevels(res.data.bids).slice(0, depth),
        parseTupleLevels(res.data.asks).slice(0, depth),
        started,
      );
    }

    case 'gateio': {
      const client = getPublicClient('gateio');
      const market = `${base}_USDT`;
      const book = await client.getSpotOrderBook({
        currency_pair: market,
        limit: Math.min(depth, 100),
      });
      return finalizeBook(
        exchange,
        market,
        base,
        parseTupleLevels(book.bids).slice(0, depth),
        parseTupleLevels(book.asks).slice(0, depth),
        started,
      );
    }

    case 'coinbase': {
      const client = getPublicClient('coinbase');
      const market = `${base}-USD`;
      const res = await client.getPublicProductBook({
        product_id: market,
        limit: Math.min(depth, 100),
      });
      return finalizeBook(
        exchange,
        market,
        base,
        res.pricebook.bids
          .slice(0, depth)
          .map((l) => ({ price: Number(l.price), size: Number(l.size) })),
        res.pricebook.asks
          .slice(0, depth)
          .map((l) => ({ price: Number(l.price), size: Number(l.size) })),
        started,
      );
    }

    case 'kraken': {
      const client = getPublicClient('kraken');
      const krakenBase = base === 'BTC' ? 'XBT' : base;
      const market = `${krakenBase}USD`;
      const res = await client.getOrderBook({ pair: market, count: Math.min(depth, 100) });
      const pairKey = Object.keys(res.result)[0];
      if (!pairKey) {
        throw new Error(`No order book returned for ${market} on Kraken`);
      }
      const book = res.result[pairKey];
      if (!book) {
        throw new Error(`No order book data for ${pairKey} on Kraken`);
      }
      return finalizeBook(
        exchange,
        pairKey,
        base,
        parseTupleLevels(book.bids).slice(0, depth),
        parseTupleLevels(book.asks).slice(0, depth),
        started,
      );
    }

    case 'htx': {
      const client = getPublicClient('htx');
      const market = `${base.toLowerCase()}usdt`;
      const res = await client.getMarketDepth({ symbol: market, type: 'step0', depth: 20 });
      return finalizeBook(
        exchange,
        market.toUpperCase(),
        base,
        parseTupleLevels(res.tick.bids).slice(0, depth),
        parseTupleLevels(res.tick.asks).slice(0, depth),
        started,
      );
    }
  }
}

export async function fetchHyperliquidPerps(
  coins: ReadonlyArray<string> = ['BTC', 'ETH', 'SOL', 'HYPE'],
): Promise<HyperliquidPerp[]> {
  const normalized = coins.length > 0 ? validateCoins([...coins], 'coins', 500) : [];
  const wanted = new Set(normalized);
  const [meta, contexts] = await getHyperliquidClient().getPerpAssetContexts();
  const rows: HyperliquidPerp[] = [];

  meta.universe.forEach((asset, index) => {
    const ctx = contexts[index];
    if (!ctx || (wanted.size > 0 && !wanted.has(asset.name))) return;
    const markPrice = Number(ctx.markPx);
    const fundingRateHourly = Number(ctx.funding);
    rows.push({
      coin: asset.name,
      markPrice,
      oraclePrice: Number(ctx.oraclePx),
      fundingRateHourly,
      fundingAprPercent: round(fundingRateHourly * 24 * 365 * 100, 4),
      openInterestUsd: round(Number(ctx.openInterest) * markPrice, 2),
      dayVolumeUsd: round(Number(ctx.dayNtlVlm), 2),
    });
  });

  if (normalized.length > 0) {
    rows.sort((a, b) => normalized.indexOf(a.coin) - normalized.indexOf(b.coin));
  } else {
    rows.sort((a, b) => b.openInterestUsd - a.openInterestUsd);
  }
  return rows;
}

export async function fetchHyperliquidCandles(
  rawCoin: string,
  interval: CandleInterval = '1h',
  rawLimit = 24,
): Promise<Candle[]> {
  const coin = validateSymbol(rawCoin, 'coin');
  validateInterval(interval);
  const limit = validateCandleLimit(rawLimit);
  const endTime = Date.now();
  const startTime = endTime - INTERVAL_MS[interval] * (limit + 2);
  const rows = await getHyperliquidClient().getCandles({ coin, interval, startTime, endTime });

  return rows.slice(-limit).map((bar) => ({
    openTimeMs: bar.t,
    closeTimeMs: bar.T,
    open: Number(bar.o),
    high: Number(bar.h),
    low: Number(bar.l),
    close: Number(bar.c),
    volume: Number(bar.v),
    trades: bar.n,
  }));
}
