// Operator CLI for quarantined (UNKNOWN) auto-memory writes.
//
// Deliberately NOT an MCP tool: it needs file-level access to the dedup database, so an
// AI client can never lift quarantine directly. `reconcile` uses Backend receipt proof; `resolve` is
// still an explicit manual operator assertion about whether the write was persisted.
//
//   npm run dedup:admin -- list
//   npm run dedup:admin -- resolve <hash-prefix> --outcome not_stored|stored [--yes]
//   npm run dedup:admin -- audit [--limit N]
//   npm run dedup:admin -- reconcile <hash-prefix> [--yes]
import { userInfo } from 'node:os';
import { pathToFileURL } from 'node:url';
import { getBrainClient, type OperationResolution } from '../brain/client.js';
import {
  createDedupStore,
  DEFAULT_RESOLVE_TTL_MINUTES,
  type DedupStore,
  type UnknownOutcome,
} from '../lib/dedup-store.js';
import { DEFAULT_BRAIN_TIMEOUT_MS, parsePositiveSafeIntegerEnv } from '../lib/time-budget.js';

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
  brainResolver?: (operationId: string) => Promise<OperationResolution>;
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
  '  dedup-admin resolve <hash-prefix> --outcome not_stored|stored [--note TEXT]',
  `                      [--ttl-minutes N (stored only, default ${DEFAULT_RESOLVE_TTL_MINUTES})] [--yes]`,
  '  dedup-admin audit [--limit N]',
  '  dedup-admin reconcile <hash-prefix> [--yes]  (Backend receipt proof; apply only with --yes)',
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
      io.out(
        outcome === 'not_stored'
          ? 'NOT_STORED makes this content claimable again: a retry will write it. Confirm in the backend that no entry with this contentHash exists first.'
          : 'STORED records the write as committed for the dedup window. Confirm in the backend that the entry exists first.'
      );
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

const invokedDirectly = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  try {
    void runCliAsync(process.argv.slice(2)).then((code) => { process.exitCode = code; }).catch((error: unknown) => { console.error(`dedup-admin failed: ${error instanceof Error ? error.message : String(error)}`); process.exitCode = EXIT_REFUSED; });
  } catch (error) {
    console.error(`dedup-admin failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = EXIT_REFUSED;
  }
}


/**
 * Proof-backed Backend reconciliation. The Backend resolver is read-only; only
 * this local operator CLI may change UNKNOWN state, and only after --yes.
 */
export async function runCliAsync(argv: string[], options: CliOptions = {}): Promise<number> {
  if (argv[0] !== 'reconcile') return runCli(argv, options);

  const io: CliIo = options.io ?? { out: (line) => console.log(line), err: (line) => console.error(line) };
  const { positional, flags } = parseFlags(argv.slice(1));
  if (
    positional.length !== 1 ||
    [...flags.keys()].some((name) => name !== 'yes')
  ) {
    io.err(USAGE);
    return EXIT_USAGE;
  }

  const prefix = positional[0].trim().toLowerCase();
  if (!/^[0-9a-f]{8,12}$/.test(prefix)) {
    io.err('The reconciliation prefix must be 8-12 hexadecimal characters because the operator index exposes 12-character prefixes only.');
    return EXIT_USAGE;
  }

  let store = options.store;
  const ownsStore = store === undefined;
  try {
    if (!store) {
      store = createDedupStore();
      if (store.backend !== 'sqlite') {
        io.err('No persistent SQLite dedup store is configured; refusing Backend reconciliation.');
        return EXIT_REFUSED;
      }
    }

    const matches = store.listUnknown(1000).filter((row) => row.hashPrefix.startsWith(prefix));
    if (matches.length === 0) {
      io.err('No UNKNOWN entry matches this prefix.');
      return EXIT_REFUSED;
    }
    if (matches.length > 1) {
      io.err('The prefix is ambiguous; use a longer prefix up to 12 hexadecimal characters.');
      return EXIT_REFUSED;
    }

    const candidate = matches[0];
    if (!candidate.operationId) {
      io.err('The UNKNOWN row has no recoverable Backend operation ID; quarantine remains unchanged.');
      return EXIT_REFUSED;
    }

    let resolution: OperationResolution;
    try {
      const resolver = options.brainResolver ?? ((operationId: string) => getBrainClient().resolveOperation(operationId));
      resolution = await resolver(candidate.operationId);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      io.err(`Backend receipt lookup failed or was ambiguous; UNKNOWN remains quarantined. ${message}`);
      return EXIT_REFUSED;
    }

    const outcome: UnknownOutcome = resolution.found ? 'stored' : 'not_stored';
    let receiptContentHash: string | undefined;
    if (resolution.found) {
      const value = resolution.entry.metadata?.contentHash;
      if (typeof value !== 'string' || !/^[0-9a-f]{64}$/.test(value)) {
        io.err('Backend returned a positive receipt without a valid metadata.contentHash; UNKNOWN remains quarantined.');
        return EXIT_REFUSED;
      }
      receiptContentHash = value;
    }

    if (flags.get('yes') !== true) {
      io.out(`Dry run only: Backend resolver reports ${outcome} for operationId ${candidate.operationId}.`);
      if (resolution.found) {
        io.out('Apply will atomically verify operationId and receipt metadata.contentHash against the current UNKNOWN row before marking it stored.');
      } else {
        io.out('Apply will release UNKNOWN only if the persisted resolve_not_before deadline and the minimum safety age have both elapsed.');
      }
      io.out('No local state changed. Re-run with --yes to apply the proof-backed resolution.');
      return EXIT_CONFIRM;
    }

    const operator = options.operator ?? userInfo().username;
    const minAgeMs = minResolveAgeMs();
    const result = store.resolveUnknown(prefix, {
      outcome,
      operator,
      minAgeMs,
      ttlMinutes: DEFAULT_RESOLVE_TTL_MINUTES,
      note: resolution.found
        ? 'Backend operation receipt verified; metadata.contentHash matched local claim.'
        : 'Backend operation resolver returned found:false; local safety deadlines enforced.',
      now: options.now,
      expectedOperationId: candidate.operationId,
      ...(receiptContentHash ? { receiptContentHash } : {}),
    });
    if (!result.ok) {
      const why: Record<string, string> = {
        invalid_prefix: 'invalid hash prefix',
        not_found: 'UNKNOWN row no longer exists',
        ambiguous: 'hash prefix is ambiguous',
        too_recent: `minimum ${Math.ceil(minAgeMs / 60_000)}-minute safety age has not elapsed`,
        in_flight: 'persisted resolve_not_before deadline has not elapsed; the original request may still complete',
        missing_timestamp: 'UNKNOWN row has no quarantine timestamp',
        operation_mismatch: 'UNKNOWN claim changed after receipt lookup; operation ID no longer matches',
        receipt_hash_mismatch: 'Backend receipt metadata.contentHash does not match the local content hash',
      };
      io.err(`Refused: ${why[result.reason]}; UNKNOWN remains quarantined.`);
      return EXIT_REFUSED;
    }

    io.out(`Reconciled ${result.hashPrefix} as ${result.outcome}; operator audit recorded for ${operator}.`);
    return EXIT_OK;
  } finally {
    if (ownsStore && store) store.close();
  }
}
