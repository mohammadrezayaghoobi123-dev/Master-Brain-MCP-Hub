import { createRequire } from 'node:module';
import { createHash, randomUUID } from 'node:crypto';
import { autoMemoryOperationId } from '../src/lib/hash.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDedupStore } from '../src/lib/dedup-store.js';

const require = createRequire(import.meta.url);
const Database = require('better-sqlite3') as new (path: string) => {
  prepare(sql: string): { get(): { version: string } };
  close(): void;
};

function parseRows(args: string[]): number {
  const value = args.find((arg) => arg.startsWith('--rows='))?.slice('--rows='.length);
  const rows = value === undefined ? 10_000 : Number(value);
  if (!Number.isSafeInteger(rows) || rows < 2 || rows > 250_000) {
    throw new RangeError('--rows must be a positive safe integer between 2 and 250000');
  }
  return rows;
}

function percentile(sorted: number[], p: number): number {
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1))];
}

function measure(name: string, count: number, action: (index: number) => void) {
  const samples = new Array<number>(count);
  const batchStart = process.hrtime.bigint();
  for (let i = 0; i < count; i += 1) {
    const start = process.hrtime.bigint();
    action(i);
    samples[i] = Number(process.hrtime.bigint() - start) / 1_000;
  }
  const elapsedMs = Number(process.hrtime.bigint() - batchStart) / 1_000_000;
  samples.sort((a, b) => a - b);
  return {
    operation: name,
    operations: count,
    elapsedMs: Number(elapsedMs.toFixed(2)),
    opsPerSecond: Math.round(count / (elapsedMs / 1_000)),
    p50Microseconds: Number(percentile(samples, 0.50).toFixed(2)),
    p95Microseconds: Number(percentile(samples, 0.95).toFixed(2)),
    p99Microseconds: Number(percentile(samples, 0.99).toFixed(2)),
  };
}

const rows = parseRows(process.argv.slice(2));
const probe = new Database(':memory:');
let sqliteVersion: string;
try {
  sqliteVersion = probe.prepare('SELECT sqlite_version() AS version').get().version;
} finally {
  probe.close();
}

const dir = mkdtempSync(join(tmpdir(), 'master-brain-dedup-benchmark-'));
const dbPath = join(dir, 'dedup.sqlite');
let closeStore: (() => void) | undefined;

try {
  const store = createDedupStore(dbPath, { requireSqlite: true });
  closeStore = () => store.close();
  if (store.backend !== 'sqlite') throw new Error('Benchmark requires the native SQLite backend');
  const hashes = Array.from({ length: rows }, (_, index) =>
    createHash('sha256').update(`dedup-benchmark-v1:${index}`).digest('hex')
  );
  const tokens = new Array<string>(rows);
  const results = [];

  results.push(measure('claim', rows, (index) => {
    const token = store.claim(hashes[index], 10);
    if (token === null) throw new Error(`claim unexpectedly blocked at row ${index}`);
    tokens[index] = token;
  }));

  results.push(measure('markUnknown', rows, (index) => {
    if (!store.markUnknown(hashes[index], tokens[index])) {
      throw new Error(`markUnknown failed at row ${index}`);
    }
  }));

  const split = Math.floor(rows / 2);
  results.push(measure('commit', split, (index) => {
    if (!store.commit(hashes[index], tokens[index], 30)) {
      throw new Error(`commit failed at row ${index}`);
    }
  }));

  const listLimit = Math.min(rows - split, 1_000);
  results.push(measure('unknownStats+listUnknown(limit=1000)', 20, () => {
    const stats = store.unknownStats();
    if (stats.count !== rows - split) throw new Error(`expected ${rows - split} UNKNOWN rows, found ${stats.count}`);
    const listed = store.listUnknown(1_000);
    if (listed.length !== listLimit) throw new Error(`expected ${listLimit} listed UNKNOWN rows, found ${listed.length}`);
  }));

  results.push(measure('reconcileUnknown(terminalization proof)', rows - split, (index) => {
    const row = split + index;
    const operationId = autoMemoryOperationId(tokens[row]);
    const resolution = store.reconcileUnknown(operationId, {
      operationId,
      found: false,
      terminalized: true,
      fenceId: randomUUID(),
      terminalizedAt: new Date().toISOString(),
    }, {
      operator: 'benchmark',
      minAgeMs: 0,
      now: Date.now() + 1,
    });
    if (!resolution.ok) throw new Error(`reconcileUnknown failed at row ${row}: ${resolution.reason}`);
  }));

  results.push(measure('status', rows, (index) => {
    const expected = index < split ? 'committed' : null;
    if (store.status(hashes[index]) !== expected) {
      throw new Error(`unexpected final state at row ${index}`);
    }
  }));

  const finalStats = store.unknownStats();
  if (finalStats.count !== 0 || store.size() !== split) {
    throw new Error(`final invariant failed: unknown=${finalStats.count}, size=${store.size()}, expectedSize=${split}`);
  }

  process.stdout.write(`${JSON.stringify({
    benchmark: 'master-brain-sqlite-dedup-v1',
    environment: { node: process.version, platform: process.platform, arch: process.arch, sqlite: sqliteVersion },
    dataset: { rows, committed: split, resolvedNotStored: rows - split },
    note: 'Observational benchmark only; synthetic valid terminalization evidence measures the local SQLite transaction and no absolute performance threshold is asserted.',
    results,
  }, null, 2)}\n`);
} finally {
  closeStore?.();
  rmSync(dir, { recursive: true, force: true });
}