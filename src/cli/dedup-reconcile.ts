// Automatic, fail-closed reconciliation of quarantined Auto-Memory writes.
// This is an operator CLI only; it is deliberately not exposed as an MCP tool.
import { userInfo } from 'node:os';
import { createDedupStore, DEFAULT_RESOLVE_TTL_MINUTES, type DedupStore } from '../lib/dedup-store.js';
import { getBrainClient, type BrainClient } from '../brain/client.js';
import { DEFAULT_BRAIN_TIMEOUT_MS, parsePositiveSafeIntegerEnv } from '../lib/time-budget.js';

export interface ReconcileCliIo {
  out: (line: string) => void;
  err: (line: string) => void;
}

export interface ReconcileCliOptions {
  io?: ReconcileCliIo;
  store?: DedupStore;
  brain?: Pick<BrainClient, 'identity' | 'resolveOperation' | 'terminalizeOperation'>;
  operator?: string;
  now?: number;
  minAgeMs?: number;
}

const EXIT_OK = 0;
const EXIT_USAGE = 1;
const EXIT_REFUSED = 2;
const DEFAULT_MIN_AGE_MINUTES = 10;

function minResolveAgeMs(): number {
  const timeoutMs = parsePositiveSafeIntegerEnv('BRAIN_TIMEOUT_MS', DEFAULT_BRAIN_TIMEOUT_MS);
  return Math.max(DEFAULT_MIN_AGE_MINUTES * 60_000, timeoutMs * 2 + 1000);
}

function parseArgs(args: string[]): { limit: number; operationId?: string; confirmed: boolean } | null {
  let limit = 100;
  let operationId: string | undefined;
  let confirmed = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--yes') {
      confirmed = true;
    } else if (arg === '--limit' && args[i + 1]) {
      const parsed = Number(args[++i]);
      if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 1000) return null;
      limit = parsed;
    } else if (arg === '--operation-id' && args[i + 1]) {
      operationId = args[++i];
      if (!/^auto-memory-[0-9a-f]{64}$/.test(operationId)) return null;
    } else {
      return null;
    }
  }
  return { limit, operationId, confirmed };
}

/**
 * Ask the Backend to atomically terminalize the exact operation ID, then reconcile
 * only the matching local UNKNOWN claim. A positive receipt commits the hash;
 * a validated terminalization fence permits a NOT_STORED release.
 */
export async function runReconcileCli(args: string[], options: ReconcileCliOptions = {}): Promise<number> {
  const io = options.io ?? { out: (line: string) => console.log(line), err: (line: string) => console.error(line) };
  const parsed = parseArgs(args);
  if (!parsed) {
    io.err('Usage: dedup-admin reconcile --yes [--limit N] [--operation-id ID]');
    return EXIT_USAGE;
  }
  if (!parsed.confirmed) {
    io.err('Refused: reconciliation changes persistent quarantine state; re-run with --yes after reviewing the operation scope.');
    return EXIT_REFUSED;
  }

  let store = options.store;
  const ownsStore = store === undefined;
  try {
    if (!store) {
      store = createDedupStore();
      if (store.backend !== 'sqlite') {
        io.err('No persistent SQLite dedup store is configured; refusing reconciliation.');
        return EXIT_REFUSED;
      }
    }
    const brain = options.brain ?? getBrainClient();

    // Persistent dedup state is tenant-scoped. The operator CLI is a separate
    // process from Auto-Memory middleware, so it must independently authenticate
    // the configured Backend and bind/verify the exact same scope before reading
    // or reconciling any UNKNOWN row. A wrong or unavailable identity must never
    // be interpreted as an absent operation receipt.
    if (store.backend === 'sqlite') {
      try {
        const identity = await brain.identity();
        store.bindTenant(identity.orgId, identity.projectId);
      } catch (error) {
        io.err(
          `Refused: Backend tenant identity could not be verified or did not match the persistent dedup scope; UNKNOWN state was preserved (${error instanceof Error ? error.message : String(error)}).`
        );
        return EXIT_REFUSED;
      }
    }

    // A targeted operation ID is already a unique selector; do not make it
    // depend on its position in the bounded UNKNOWN listing page.
    const rows = parsed.operationId
      ? [{ hashPrefix: 'target operation', operationId: parsed.operationId }]
      : store.listUnknown(parsed.limit);
    if (rows.length === 0) {
      io.out('No matching quarantined UNKNOWN entries with a resolvable operation ID.');
      return EXIT_OK;
    }
    const operator = options.operator ?? userInfo().username;
    const minAgeMs = options.minAgeMs ?? minResolveAgeMs();
    const now = options.now ?? Date.now();
    let refused = 0;

    for (const row of rows) {
      if (!row.operationId) {
        io.err(`Preserved ${row.hashPrefix}: no stable operation ID is available.`);
        refused += 1;
        continue;
      }
      try {
        // A positive receipt is safe to consume immediately. Only an absent
        // read-only result may lead to the irreversible negative terminalization path.
        const observed = await brain.resolveOperation(row.operationId);
        let reconciliationReceipt: Parameters<DedupStore['reconcileUnknown']>[1];
        if (observed.found) {
          reconciliationReceipt = {
            operationId: row.operationId,
            found: true,
            contentHash: typeof observed.entry.metadata?.contentHash === 'string' ? observed.entry.metadata.contentHash : '',
          };
        } else {
          const eligibility = store.checkReconcileEligibility(row.operationId, {
            operator,
            minAgeMs,
            now,
          });
          if (!eligibility.ok) {
            const reason = eligibility.reason === 'in_flight'
              ? 'original request deadline has not elapsed'
              : eligibility.reason === 'too_recent'
                ? 'minimum safety age has not elapsed'
                : eligibility.reason;
            io.err(`Preserved ${row.hashPrefix}: ${reason}; Backend terminalization was not requested.`);
            refused += 1;
            continue;
          }
          const terminalization = await brain.terminalizeOperation(row.operationId);
          reconciliationReceipt = terminalization.found
            ? {
                operationId: row.operationId,
                found: true,
                contentHash: typeof terminalization.entry.metadata?.contentHash === 'string' ? terminalization.entry.metadata.contentHash : '',
              }
            : terminalization;
        }
        const result = store.reconcileUnknown(
          row.operationId,
          reconciliationReceipt,
          {
            operator,
            minAgeMs,
            ttlMinutes: DEFAULT_RESOLVE_TTL_MINUTES,
            note: 'Backend operation terminalization/receipt reconciliation',
            now,
          }
        );
        if (!result.ok) {
          const reason = result.reason === 'receipt_mismatch'
            ? 'Backend receipt contentHash does not match local quarantined content'
            : result.reason === 'in_flight'
              ? 'original request deadline has not elapsed'
              : result.reason === 'too_recent'
                ? 'minimum safety age has not elapsed'
                : result.reason === 'terminalization_required'
                  ? 'Backend found:false is observational only; atomic terminalization is required'
                  : result.reason;
          io.err(`Preserved ${row.hashPrefix}: ${reason}.`);
          refused += 1;
        } else if (result.outcome === 'not_stored' && 'fenceId' in reconciliationReceipt) {
          io.out(`Reconciled ${result.hashPrefix} as not_stored using Backend fence ${reconciliationReceipt.fenceId} at ${reconciliationReceipt.terminalizedAt}.`);
        } else {
          io.out(`Reconciled ${result.hashPrefix} as ${result.outcome} from verified Backend receipt.`);
        }
      } catch (error) {
        io.err(`Preserved ${row.hashPrefix}: Backend terminalization unavailable or invalid (${error instanceof Error ? error.message : String(error)}).`);
        refused += 1;
      }
    }
    io.out(`Reconciliation complete: ${rows.length - refused} resolved, ${refused} preserved in UNKNOWN.`);
    return refused === 0 ? EXIT_OK : EXIT_REFUSED;
  } finally {
    if (ownsStore && store) store.close();
  }
}
