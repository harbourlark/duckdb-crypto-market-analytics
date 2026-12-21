import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ALL_EXCHANGES,
  ValidationError,
  normalizeBase,
  validateCandleLimit,
  validateCoins,
  validateCsvPath,
  validateDbPath,
  validateDurationMs,
  validateDurationSec,
  validateExchange,
  validateExchanges,
  validateExportTable,
  validateInterval,
  validateParquetPath,
  validateRollingWindow,
  validateSymbol,
  validateTimeoutMs,
  validateTopLimit,
} from '../dist/index.js';

test('normalizeBase and validateSymbol strip quote suffixes cleanly', () => {
  assert.equal(normalizeBase('btcusdt'), 'BTC');
  assert.equal(validateSymbol('ETH-PERP'), 'ETH');
  assert.equal(validateSymbol('sol_usdc'), 'SOL');
  assert.equal(validateSymbol('HYPE'), 'HYPE');
  assert.throws(() => validateSymbol(''), ValidationError);
  assert.throws(() => validateSymbol('BTC; DROP TABLE'), ValidationError);
});

test('validateExchanges and validateCoins deduplicate preserving order', () => {
  assert.deepEqual(validateExchanges('okx,BINANCE,okx,hyperliquid'), ['okx', 'binance', 'hyperliquid']);
  assert.equal(validateExchange('HTX'), 'htx');
  assert.equal(ALL_EXCHANGES.length, 10);
  assert.throws(() => validateExchange('ftx'), ValidationError);
  assert.throws(() => validateExchanges([]), ValidationError);

  assert.deepEqual(validateCoins('btc,ETHUSDT,btc,hype'), ['BTC', 'ETH', 'HYPE']);
  assert.throws(() => validateCoins([]), ValidationError);
});

test('interval, integer bounds and window validators enforce ranges', () => {
  assert.equal(validateInterval('1h'), '1h');
  assert.throws(() => validateInterval('7m'), ValidationError);

  assert.equal(validateCandleLimit('24'), 24);
  assert.throws(() => validateCandleLimit(0), ValidationError);
  assert.throws(() => validateCandleLimit(501), ValidationError);

  assert.equal(validateTopLimit(10), 10);
  assert.throws(() => validateTopLimit(101), ValidationError);

  assert.equal(validateTimeoutMs(5000), 5000);
  assert.throws(() => validateTimeoutMs(50), ValidationError);

  assert.equal(validateDurationSec(15), 15);
  assert.equal(validateDurationMs(5000), 5000);
  assert.throws(() => validateDurationMs(500), ValidationError);

  assert.equal(validateRollingWindow(5), 5);
  assert.equal(validateRollingWindow('20'), 20);
  assert.throws(() => validateRollingWindow(1), ValidationError);
  assert.throws(() => validateRollingWindow(101), ValidationError);
});

test('db, export table, parquet and csv path validators reject unsafe inputs', () => {
  assert.equal(validateDbPath(':memory:'), ':memory:');
  assert.equal(validateDbPath('./market.duckdb'), './market.duckdb');
  assert.throws(() => validateDbPath(''), ValidationError);
  assert.throws(() => validateDbPath('bad\0path.duckdb'), ValidationError);

  assert.equal(validateExportTable('ohlcv_candles'), 'ohlcv_candles');
  assert.throws(() => validateExportTable('users'), ValidationError);

  assert.equal(validateParquetPath('/tmp/out.parquet'), '/tmp/out.parquet');
  assert.throws(() => validateParquetPath('/tmp/out.csv'), ValidationError);
  assert.throws(() => validateParquetPath("/tmp/a'b.parquet"), ValidationError);

  assert.equal(validateCsvPath('/tmp/out.csv'), '/tmp/out.csv');
  assert.throws(() => validateCsvPath('/tmp/out.parquet'), ValidationError);
  assert.throws(() => validateCsvPath("/tmp/a'b.csv"), ValidationError);
});
