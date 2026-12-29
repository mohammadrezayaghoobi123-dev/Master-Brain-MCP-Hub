// Operator CLI for quarantined (UNKNOWN) auto-memory writes.
//
// Deliberately NOT an MCP tool: it needs file-level access to the dedup database, so an
// AI client can never lift the quarantine on its own. Positive STORED resolution requires
// backend verification; manual hash-prefix NOT_STORED remains refused. Only operation-ID-bound
// reconcile may release UNKNOWN after a validated Backend terminalization fence.
//
//   npm run dedup:admin -- list
//   npm run dedup:admin -- resolve <hash-prefix> --outcome stored [--yes]
//   npm run dedup:admin -- audit [--limit N]
import { userInfo } from 'node:os';
import { pathToFileURL } from 'node:url';
import {
  createDedupStore,
  DEFAULT_RESOLVE_TTL_MINUTES,
  type DedupStore,
  type UnknownOutcome,
} from '../lib/dedup-store.js';
import { DEFAULT_BRAIN_TIMEOUT_MS, parsePositiveSafeIntegerEnv } from '../lib/time-budget.js';
import { getBrainClient, type BrainClient } from '../brain/client.js';
import { runReconcileCli } from './dedup-reconcile.js';

export interface CliIo {
  out: (line: string) => void;
  err: (line: string) => void;
}

export interface CliOptions {
  io?: CliIo;
  /** Injected store (tests). When omitted the configured store is opened and closed here. */
  store?: DedupStore;
  now?: number;
  operator?: string;
  /** Authenticated Backend identity provider for tenant-bound manual resolution. */
  brain?: Pick<BrainClient, 'identity'>;
}

export const EXIT_OK = 0;
export const EXIT_USAGE = 1;
export const EXIT_REFUSED = 2;
export const EXIT_CONFIRM = 3;

const DEFAULT_MIN_AGE_MINUTES = 10;

/**
 * For pre-migration UNKNOWN rows without a persisted per-write deadline, require
 * at least the fixed operator delay or twice the configured Brain timeout (+1s).
 */
export function minResolveAgeMs(): number {
  const brainTimeoutMs = parsePositiveSafeIntegerEnv('BRAIN_TIMEOUT_MS', DEFAULT_BRAIN_TIMEOUT_MS);
  return Math.max(DEFAULT_MIN_AGE_MINUTES * 60_000, brainTimeoutMs * 2 + 1000);
}

const USAGE = [
  'Usage:',
  '  dedup-admin list',
  '  dedup-admin resolve <hash-prefix> --outcome stored [--note TEXT]',
  `                      [--ttl-minutes N (stored only, default ${DEFAULT_RESOLVE_TTL_MINUTES})] [--yes]`,
  '  dedup-admin audit [--limit N]',
  '  dedup-admin reconcile --yes [--limit N] [--operation-id ID]',
].join('\n');

function parseFlags(args: string[]): { positional: string[]; flags: Map<string, string | boolean> } {
  const positional: string[] = [];
  const flags = new Map<string, string | boolean>();
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (!arg.startsWith('--')) {
      positional.push(arg);
      continue;
    }
    const name = arg.slice(2);
    const next = args[i + 1];

    // --yes is a boolean flag: support its bare form and explicit true/false values.
    // Never reinterpret an explicit false value as affirmative confirmation.
    if (name === 'yes') {
      if (next === 'true' || next === 'false') {
        flags.set(name, next === 'true');
        i += 1;
      } else {
        flags.set(name, true);
      }
      continue;
    }

    if (next === undefined || next.startsWith('--')) {
      flags.set(name, true);
    } else {
      flags.set(name, next);
      i += 1;
    }
  }
  return { positional, flags };
}

function positiveNumber(value: string | boolean | undefined, fallback: number): number | null {
  if (value === undefined) return fallback;
  if (typeof value === 'boolean') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function age(from: number | null, now: number): string {
  if (from === null) return 'unknown age';
  const minutes = Math.max(0, Math.round((now - from) / 60_000));
  return minutes < 120 ? `${minutes} min` : `${Math.round(minutes / 60)} h`;
}

export function runCli(argv: string[], options: CliOptions = {}): number {
  const io: CliIo = options.io ?? { out: (l) => console.log(l), err: (l) => console.error(l) };
  const now = options.now ?? Date.now();
  const [command, ...rest] = argv;
  if (!command || !['list', 'resolve', 'audit'].includes(command)) {
    io.err(USAGE);
    return EXIT_USAGE;
  }

  let store = options.store;
  const ownsStore = store === undefined;
  try {
    if (!store) {
      store = createDedupStore();
      if (store.backend !== 'sqlite') {
        io.err('No persistent SQLite dedup store is configured; there is nothing to resolve. Set DEDUP_DB_PATH or DATA_DIR.');
        return EXIT_REFUSED;
      }
    }
    const { positional, flags } = parseFlags(rest);
    const allowedFlags =
      command === 'resolve'
        ? new Set(['outcome', 'ttl-minutes', 'min-age-minutes', 'note', 'yes'])
        : command === 'audit'
          ? new Set(['limit'])
          : new Set<string>();
    const expectedPositionals = command === 'resolve' ? 1 : 0;
    if (
      positional.length !== expectedPositionals ||
      [...flags.keys()].some((name) => !allowedFlags.has(name))
    ) {
      io.err(USAGE);
      return EXIT_USAGE;
    }

    if (command === 'list') {
      const rows = store.listUnknown(1000);
      if (rows.length === 0) {
        io.out('No quarantined (UNKNOWN) entries.');
        return EXIT_OK;
      }
      io.out(`${rows.length} quarantined (UNKNOWN) entr${rows.length === 1 ? 'y' : 'ies'} (oldest first):`);
      for (const row of rows) {
        const since = row.unknownSince === null ? 'unknown' : new Date(row.unknownSince).toISOString();
        io.out(`  ${row.hashPrefix}  since ${since}  (${age(row.unknownSince, now)})  operationId ${row.operationId ?? 'unavailable'}`);
      }
      return EXIT_OK;
    }

    if (command === 'audit') {
      const limit = positiveNumber(flags.get('limit'), 50);
      if (limit === null) {
        io.err('--limit must be a positive number');
        return EXIT_USAGE;
      }
      const records = store.listResolutions(limit);
      if (records.length === 0) io.out('No resolutions recorded.');
      for (const r of records) {
        io.out(`${new Date(r.at).toISOString()}  ${r.hashPrefix}  ${r.outcome}  by ${r.operator}${r.note ? `  — ${r.note}` : ''}`);
      }
      return EXIT_OK;
    }

    // resolve
    const prefix = positional[0];
    const outcome = flags.get('outcome');
    if (!prefix || (outcome !== 'not_stored' && outcome !== 'stored')) {
      io.err(USAGE);
      return EXIT_USAGE;
    }
    if (outcome === 'not_stored') {
      io.err('Refused: NOT_STORED requires an atomic Backend terminalization fence; a read-only found:false response and elapsed time are not proof.');
      return EXIT_REFUSED;
    }
    const ttlMinutes = positiveNumber(flags.get('ttl-minutes'), DEFAULT_RESOLVE_TTL_MINUTES);
    if (ttlMinutes === null) {
      io.err('--ttl-minutes must be a positive number');
      return EXIT_USAGE;
    }
    if (flags.has('min-age-minutes')) {
      io.err('--min-age-minutes is controlled by the request-timeout safety floor and cannot be lowered; elapsed time is not proof that a request completed');
      return EXIT_USAGE;
    }
    const note = typeof flags.get('note') === 'string' ? (flags.get('note') as string) : undefined;

    if (flags.get('yes') !== true) {
      io.out(`Dry run only: no state changed. The store will validate that ${prefix} identifies exactly one UNKNOWN entry when applied.`);
      io.out('STORED records the write as committed for the dedup window. Confirm in the backend that the entry exists first.');
      io.out('Re-run with --yes to apply.');
      return EXIT_CONFIRM;
    }

    const operator = options.operator ?? userInfo().username;
    const minAgeMs = minResolveAgeMs();
    const result = store.resolveUnknown(prefix, {
      outcome: outcome as UnknownOutcome,
      operator,
      minAgeMs,
      ttlMinutes,
      note,
      now,
    });
    if (!result.ok) {
      const why: Record<string, string> = {
        invalid_prefix: 'The hash prefix must be 8-64 hexadecimal characters.',
        not_found: 'No UNKNOWN entry matches that prefix (it may already be resolved).',
        ambiguous: 'More than one UNKNOWN entry matches; use a longer prefix.',
        too_recent: `The entry has not passed the minimum ${Math.ceil(minAgeMs / 60_000)}-minute safety age.`,
        in_flight: "The original Brain request's persisted timeout budget has not elapsed; it may still complete.",
        missing_timestamp: 'The UNKNOWN entry has no quarantine timestamp; refusing to resolve corrupted or legacy state.',
        terminalization_required: 'A negative Backend observation cannot release UNKNOWN; an atomic terminalization fence is required.',
      };
      io.err(`Refused: ${why[result.reason]}`);
      return EXIT_REFUSED;
    }
    io.out(`Resolved ${result.hashPrefix} as ${result.outcome} (recorded for audit as ${operator}).`);
    return EXIT_OK;
  } finally {
    if (ownsStore && store) store.close();
  }
}

/**
 * Tenant-scoped operator reads must authenticate the configured Backend before exposing
 * UNKNOWN rows or their resolution audit. The interactive CLI entrypoint uses this wrapper;
 * runCli remains the synchronous command core for injected-store unit tests.
 */
export async function runReadCli(argv: string[], options: CliOptions = {}): Promise<number> {
  const io: CliIo = options.io ?? { out: (line) => console.log(line), err: (line) => console.error(line) };
  const command = argv[0];
  if (command !== 'list' && command !== 'audit') {
    io.err('Usage: dedup-admin list | audit [--limit N]');
    return EXIT_USAGE;
  }

  let store = options.store;
  const ownsStore = store === undefined;
  try {
    if (!store) {
      store = createDedupStore();
      if (store.backend !== 'sqlite') {
        io.err('No persistent SQLite dedup store is configured; refusing tenant-scoped operator reads.');
        return EXIT_REFUSED;
      }
    }
    if (store.backend === 'sqlite') {
      try {
        const identity = await (options.brain ?? getBrainClient()).identity();
        store.bindTenant(identity.orgId, identity.projectId);
      } catch (error) {
        io.err(
          `Refused: Backend tenant identity could not be verified or did not match the persistent dedup scope; no UNKNOWN or audit rows were exposed (${error instanceof Error ? error.message : String(error)}).`
        );
        return EXIT_REFUSED;
      }
    }
    return runCli(argv, { ...options, store });
  } finally {
    if (ownsStore && store) store.close();
  }
}

/**
 * Manual positive STORED resolution is a persistent state mutation. Verify the configured
 * Backend service identity and bind it to the SQLite scope before runCli can transition an
 * UNKNOWN row. Negative NOT_STORED resolution remains refused pending atomic Backend fencing.
 */
export async function runResolveCli(argv: string[], options: CliOptions = {}): Promise<number> {
  const io: CliIo = options.io ?? { out: (line) => console.log(line), err: (line) => console.error(line) };
  let store = options.store;
  const ownsStore = store === undefined;
  try {
    if (!store) {
      store = createDedupStore();
      if (store.backend !== 'sqlite') {
        io.err('No persistent SQLite dedup store is configured; refusing manual UNKNOWN resolution.');
        return EXIT_REFUSED;
      }
    }
    if (store.backend === 'sqlite') {
      try {
        const identity = await (options.brain ?? getBrainClient()).identity();
        store.bindTenant(identity.orgId, identity.projectId);
      } catch (error) {
        io.err(
          `Refused: Backend tenant identity could not be verified or did not match the persistent dedup scope; UNKNOWN state was preserved (${error instanceof Error ? error.message : String(error)}).`
        );
        return EXIT_REFUSED;
      }
    }
    return runCli(argv, { ...options, store });
  } finally {
    if (ownsStore && store) store.close();
  }
}

const invokedDirectly = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  if (process.argv[2] === 'reconcile') {
    void runReconcileCli(process.argv.slice(3)).then((code) => {
      process.exitCode = code;
    }).catch((error: unknown) => {
      console.error(`dedup-admin reconcile failed: ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = EXIT_REFUSED;
    });
  } else if (process.argv[2] === 'resolve') {
    void runResolveCli(process.argv.slice(2)).then((code) => {
      process.exitCode = code;
    }).catch((error: unknown) => {
      console.error(`dedup-admin resolve failed: ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = EXIT_REFUSED;
    });
  } else if (process.argv[2] === 'list' || process.argv[2] === 'audit') {
    void runReadCli(process.argv.slice(2)).then((code) => {
      process.exitCode = code;
    }).catch((error: unknown) => {
      console.error(`dedup-admin read failed: ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = EXIT_REFUSED;
    });
  } else {
    try {
      process.exitCode = runCli(process.argv.slice(2));
    } catch (error) {
      console.error(`dedup-admin failed: ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = EXIT_REFUSED;
    }
  }
}
