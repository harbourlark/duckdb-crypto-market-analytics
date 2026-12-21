import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { parseArgs, readVersion, UsageError } from '../dist/cli.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const cliBin = join(__dirname, '..', 'dist', 'cli.js');

function runCliProc(args) {
  try {
    const stdout = execFileSync(process.execPath, [cliBin, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { status: 0, stdout, stderr: '' };
  } catch (err) {
    return {
      status: err.status ?? 1,
      stdout: err.stdout?.toString() ?? '',
      stderr: err.stderr?.toString() ?? '',
    };
  }
}

test('parseArgs handles flags, --flag=value and rejects unknown flags', () => {
  const opts = parseArgs(['--db=./test.duckdb', '--exchanges=hyperliquid,binance', '--timeout', '3000', '--json', 'spreads', 'ETH']);
  assert.equal(opts.dbPath, './test.duckdb');
  assert.deepEqual(opts.exchanges, ['hyperliquid', 'binance']);
  assert.equal(opts.timeoutMs, 3000);
  assert.equal(opts.json, true);
  assert.deepEqual(opts.positional, ['spreads', 'ETH']);

  assert.throws(() => parseArgs(['--unknown-flag']), UsageError);
  assert.throws(() => parseArgs(['--db']), UsageError);
});

test('CLI --version, --help, exchanges --json and counts --json exit 0', () => {
  const ver = runCliProc(['--version']);
  assert.equal(ver.status, 0);
  assert.equal(ver.stdout.trim(), readVersion());

  const help = runCliProc(['--help']);
  assert.equal(help.status, 0);
  assert.ok(help.stdout.includes('rolling'));
  assert.ok(help.stdout.includes('arb'));
  assert.ok(help.stdout.includes('export-csv'));

  const ex = runCliProc(['--json', 'exchanges']);
  assert.equal(ex.status, 0);
  const parsedEx = JSON.parse(ex.stdout);
  assert.equal(parsedEx.length, 10);

  const counts = runCliProc(['--json', 'counts']);
  assert.equal(counts.status, 0);
  assert.deepEqual(JSON.parse(counts.stdout), {
    priceSnapshots: 0,
    perpFundingSnapshots: 0,
    ohlcvCandles: 0,
    wsMidTicks: 0,
  });
});

test('CLI exits with code 2 on unknown command or invalid arguments', () => {
  const badCmd = runCliProc(['not-a-command']);
  assert.equal(badCmd.status, 2);
  assert.ok(badCmd.stderr.includes('Unknown command'));

  const badCsv = runCliProc(['export-csv', 'ohlcv_candles', './wrong.parquet']);
  assert.equal(badCsv.status, 2);
  assert.ok(badCsv.stderr.includes('.csv'));

  const badWindow = runCliProc(['rolling', 'BTC', '1h', '24', '1']);
  assert.equal(badWindow.status, 2);
  assert.ok(badWindow.stderr.includes('windowSize'));
});
