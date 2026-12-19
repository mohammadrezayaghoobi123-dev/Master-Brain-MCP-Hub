// Auto-Memory Middleware
// Analyses interactions and persists only high-confidence durable knowledge.
//
// Design constraint (MCP stdio): this process cannot silently observe the
// full LLM conversation. Callers (agent hooks, SessionEnd, or the agent
// itself) MUST invoke processInteraction / the brain_observe tool explicitly.

import Anthropic from '@anthropic-ai/sdk';
import { z } from 'zod';
import type {
  AnalysisResult,
  AutoMemoryConfig,
  MemorySource,
  MemoryType,
} from '../types/index.js';
import { MEMORY_TYPES } from '../types/index.js';
import { getBrainClient } from '../brain/client.js';
import { contentHash } from '../lib/hash.js';
import { createDedupStore, type DedupStore } from '../lib/dedup-store.js';
import { AppError } from '../lib/errors.js';
import {
  DEFAULT_ANALYSIS_TIMEOUT_MS,
  DEFAULT_BRAIN_TIMEOUT_MS,
  deriveEffectiveLeaseMs,
  leaseMinutesToMs,
  parsePositiveSafeIntegerEnv,
  assertPositiveSafeIntegerMs,
} from '../lib/time-budget.js';

const analysisSchema = z.object({
  isImportant: z.boolean(),
  type: z.enum(MEMORY_TYPES),
  summary: z.string().min(1).max(200),
  tags: z.array(z.string().trim().min(1).max(64)).min(1).max(5),
  confidence: z.number().min(0).max(1),
  context: z.string().max(500).optional(),
});

function validateTimeConfig(config: AutoMemoryConfig, brainTimeoutMs: number): void {
  assertPositiveSafeIntegerMs(config.analysisTimeoutMs, 'analysisTimeoutMs');
  leaseMinutesToMs(config.claimLeaseMinutes, 'claimLeaseMinutes');
  leaseMinutesToMs(config.deduplicationWindowMinutes, 'deduplicationWindowMinutes');
  deriveEffectiveLeaseMs(config.claimLeaseMinutes, config.analysisTimeoutMs, brainTimeoutMs);
}

const UNKNOWN_ALERT_COUNT_THRESHOLD = 10;
const UNKNOWN_ALERT_AGE_MS = 60 * 60_000;

const DEFAULT_CONFIG: AutoMemoryConfig = {
  enabled: true,
  minConfidence: 0.7,
  excludeTypes: [],
  maxEntriesPerSession: 50,
  deduplicationWindowMinutes: 30,
  claimLeaseMinutes: 2,
  analysisTimeoutMs: DEFAULT_ANALYSIS_TIMEOUT_MS,
  analysisModel: process.env.AUTO_MEMORY_MODEL || 'claude-3-5-haiku-20241022',
};

export class AutoMemoryMiddleware {
  private config: AutoMemoryConfig;
  private readonly brainTimeoutMs: number;
  private anthropic: Anthropic | null = null;
  private readonly sessionEntries = new Map<string, number>();
  // Reserve session capacity before the first await so concurrent interactions
  // cannot all pass the same stale persisted-count check.
  private readonly sessionReservations = new Map<string, number>();
  private readonly dedup: DedupStore;
  private identityReady: Promise<void> | null = null;
  private purgeTimer: ReturnType<typeof setInterval> | null = null;
  private lastUnknownAlertKey: string | null = null;

  constructor(config: Partial<AutoMemoryConfig> = {}, dedup?: DedupStore) {
    const candidate = { ...DEFAULT_CONFIG, ...config };
    this.brainTimeoutMs = parsePositiveSafeIntegerEnv('BRAIN_TIMEOUT_MS', DEFAULT_BRAIN_TIMEOUT_MS);
    validateTimeConfig(candidate, this.brainTimeoutMs);
    this.config = candidate;
    this.dedup = dedup ?? createDedupStore();

    this.purgeTimer = setInterval(() => {
      try {
        this.dedup.purgeExpired();
        const unknown = this.dedup.unknownStats();
        if (unknown.count === 0) {
          this.lastUnknownAlertKey = null;
          return;
        }

        const oldestAgeMs =
          unknown.oldestAt === null ? null : Math.max(0, Date.now() - unknown.oldestAt);
        const alertDue =
          unknown.count >= UNKNOWN_ALERT_COUNT_THRESHOLD ||
          oldestAgeMs === null ||
          oldestAgeMs >= UNKNOWN_ALERT_AGE_MS;
        if (!alertDue) return;

        const signature = `${unknown.count}:${unknown.oldestAt}`;
        if (signature === this.lastUnknownAlertKey) return;
        const oldestAge = oldestAgeMs === null ? 'unknown' : `${Math.floor(oldestAgeMs / 60_000)}m`;
        console.error(
          `[AutoMemory] ALERT: ${unknown.count} UNKNOWN write(s) remain quarantined; oldest age ${oldestAge}. Check dedup-admin list and verify backend outcome before resolving.`
        );
        this.lastUnknownAlertKey = signature;
      } catch {
        /* non-fatal: monitoring must never change write-safety behavior */
      }
    }, 5 * 60_000);
    if (typeof this.purgeTimer === 'object' && 'unref' in this.purgeTimer) {
      this.purgeTimer.unref();
    }
  }

  private async ensureDedupIdentity(): Promise<void> {
    // Enforce the binding in production and in the explicit real-Backend integration job.
    // Isolated unit tests that exercise SQLite locking semantics do not configure a Backend
    // identity and must not accidentally perform network I/O before reaching the behavior under test.
    const bindingRequired = process.env.NODE_ENV === 'production' ||
      ['1', 'true'].includes((process.env.DEDUP_IDENTITY_BINDING_REQUIRED ?? '').toLowerCase());
    if (!bindingRequired) return;
    if (this.dedup.backend !== 'sqlite') {
      throw new AppError(
        'CONFIGURATION_ERROR',
        'Authenticated tenant identity binding requires persistent SQLite Dedup; refusing in-memory fallback',
      );
    }
    if (!this.identityReady) {
      this.identityReady = (async () => {
        const identity = await getBrainClient().identity();
        const binding = JSON.stringify({
          identityVersion: identity.identityVersion,
          orgId: identity.orgId,
          projectId: identity.projectId,
          role: identity.role,
        });
        this.dedup.bindIdentity(binding);
      })().catch((error) => {
        this.identityReady = null;
        throw error;
      });
    }
    await this.identityReady;
  }

  private getAnthropic(): Anthropic {
    if (!this.anthropic) {
      if (!process.env.ANTHROPIC_API_KEY) {
        throw new AppError(
          'ANALYSIS_FAILED',
          'ANTHROPIC_API_KEY is not set; cannot run Auto-Memory analysis'
        );
      }
      this.anthropic = new Anthropic();
    }
    return this.anthropic;
  }

  async processInteraction(
    request: string,
    response: string,
    source: MemorySource,
    operationId?: string,
  ): Promise<{ saved: boolean; entry?: AnalysisResult; reason?: string; retryable?: boolean }> {
    if (!this.config.enabled) {
      return { saved: false, reason: 'disabled' };
    }

    // Never touch shared Dedup state until the authenticated Backend scope is verified.
    await this.ensureDedupIdentity();

    const hash = contentHash(request + '\n---\n' + response);
    if (operationId !== undefined &&
      (operationId.length < 1 || operationId.length > 255 || operationId.trim().length === 0 || !/^[\x21-\x7E]+$/.test(operationId))) {
      throw new AppError('VALIDATION_ERROR', 'operationId must contain 1-255 printable ASCII characters and cannot be blank');
    }
    const sessionKey = source.session_id || 'default';
    const count = this.sessionEntries.get(sessionKey) || 0;
    const reserved = this.sessionReservations.get(sessionKey) || 0;
    if (count + reserved >= this.config.maxEntriesPerSession) {
      return { saved: false, reason: 'session_rate_limit' };
    }

    // This reservation is synchronous and therefore atomic within this
    // middleware instance, including across async analysis/save boundaries.
    this.sessionReservations.set(sessionKey, reserved + 1);
    let reservationToken: string | null = null;
    let persisted = false;
    // Once dispatch may begin, the claim is durably quarantined as UNKNOWN and
    // is never released or expired automatically.
    let keepClaim = false;

    try {
      reservationToken = this.dedup.claim(hash, this.effectiveLeaseMinutes());
      if (reservationToken === null) {
        const state = this.dedup.status(hash);
        if (state === 'committed') return { saved: false, reason: 'duplicate' };
        if (state === 'unknown') {
          const storedOperationId = this.dedup.unknownOperationId(hash);
          const storedSourceTool = this.dedup.unknownSourceTool(hash);
          if (storedOperationId && storedSourceTool) {
            try {
              const receipt = await getBrainClient().resolveOperation(storedOperationId);
              const receiptHash = receipt.found ? receipt.entry.metadata?.contentHash : undefined;
              if (receipt.found && receiptHash === hash && receipt.entry.source.tool === storedSourceTool) {
                const reconciled = this.dedup.reconcileUnknown(hash, storedOperationId, this.config.deduplicationWindowMinutes);
                if (reconciled) return { saved: false, reason: 'duplicate_reconciled' };
              }
            } catch (error) {
              // Missing, malformed, tombstoned, or unreachable receipts never release UNKNOWN.
              this.logDedupError('receipt-reconciliation', error);
            }
          }
          return { saved: false, reason: 'outcome_unknown', retryable: false };
        }
        return { saved: false, reason: 'duplicate_in_flight', retryable: true };
      }

      let analysis: AnalysisResult;
      try {
        analysis = await this.analyzeImportance(request, response);
      } catch (error) {
        if (error instanceof AppError) throw error;
        throw new AppError(
          'ANALYSIS_FAILED',
          error instanceof Error ? error.message : 'Analysis failed'
        );
      }

      if (!analysis.isImportant || analysis.confidence < this.config.minConfidence) {
        return { saved: false, reason: 'below_threshold', entry: analysis };
      }

      if (this.config.excludeTypes.includes(analysis.type)) {
        return { saved: false, reason: 'excluded_type', entry: analysis };
      }

      // The receiver idempotency key is scoped to this durable claim, not to
      // the content hash. UNKNOWN reconciliation reuses this persisted key;
      // a later claim after the local dedup window gets a fresh key.
      const stableOperationId = operationId ?? reservationToken;
      const normalizedSourceTool = source.tool === 'manual' ? 'manual' : 'auto-memory';
      const brain = getBrainClient();
      // Persist the original normalized source together with the UNKNOWN receipt
      // key before dispatch; retries must not substitute their own caller tool.
      if (!this.dedup.markUnknown(
        hash,
        reservationToken,
        this.brainTimeoutMs * 2 + 1000,
        stableOperationId,
        normalizedSourceTool,
      )) {
        return { saved: false, reason: 'claim_lost', retryable: false };
      }
      keepClaim = true;
      try {
        await brain.save({
          type: analysis.type,
          content: analysis.summary,
          tags: analysis.tags,
          source: { ...source, tool: normalizedSourceTool },
          metadata: {
            confidence: analysis.confidence,
            originalRequest: request.substring(0, 500),
            context: analysis.context,
            contentHash: hash,
          },
        }, stableOperationId);
      } catch (error) {
        // Re-open the retry path only when the HTTP client can prove no connection
        // was established. Timeouts, resets, HTTP errors and malformed 2xx bodies
        // remain quarantined because the backend may already have committed.
        const details = error instanceof AppError ? error.details : undefined;
        if (details?.requestDisposition === 'not_dispatched') {
          try {
            const reverted = this.dedup.revertUnknown(hash, reservationToken);
            if (reverted) {
              keepClaim = false;
            } else {
              this.logDedupError(
                'revert-unknown',
                new Error('Pre-dispatch failure could not revert the matching UNKNOWN owner row')
              );
            }
          } catch (revertError) {
            // Preserve the original network failure and retain UNKNOWN on local-store failure.
            this.logDedupError('revert-unknown', revertError);
          }
        }
        if (keepClaim) {
          // Operators reconcile quarantined writes by hash prefix (never the full hash or token).
          console.error(
            `[AutoMemory] write left in UNKNOWN quarantine (hash ${hash.slice(0, 12)}); ` +
              'verify against the backend, then resolve with: npm run dedup:admin -- list'
          );
        }
        throw error;
      }

      // The brain save is durable at this point: promote the claim to committed
      // and account for the entry even if the dedup store misbehaves.
      persisted = true;
      const currentCount = this.sessionEntries.get(sessionKey) || 0;
      this.sessionEntries.set(sessionKey, currentCount + 1);
      try {
        const committed = this.dedup.commit(
          hash,
          reservationToken,
          this.config.deduplicationWindowMinutes
        );
        if (!committed) {
          this.logDedupError(
            'commit',
            new Error('Confirmed Brain save could not commit the matching UNKNOWN owner row')
          );
        }
      } catch (err) {
        // Keep UNKNOWN if local durable finalization fails. Never use an
        // owner-blind UPSERT to overwrite another claim or erase quarantine.
        this.logDedupError('commit', err);
      }
      return { saved: true, entry: analysis };
    } finally {
      const currentReserved = this.sessionReservations.get(sessionKey) || 0;
      if (currentReserved <= 1) this.sessionReservations.delete(sessionKey);
      else this.sessionReservations.set(sessionKey, currentReserved - 1);

      if (reservationToken !== null && !persisted && !keepClaim) {
        try {
          this.dedup.release(hash, reservationToken);
        } catch (err) {
          // Preserve the original analysis/save outcome; the reservation expires with its lease.
          this.logDedupError('release', err);
        }
      }
    }
  }

  /**
   * The lease must outlive the worst-case processing time (analysis + brain save);
   * otherwise a claim could expire mid-flight and let a second interaction duplicate it.
   */
  private effectiveLeaseMinutes(): number {
    return deriveEffectiveLeaseMs(
      this.config.claimLeaseMinutes,
      this.config.analysisTimeoutMs,
      this.brainTimeoutMs
    ) / 60_000;
  }

  private logDedupError(op: string, err: unknown): void {
    console.error(
      `[AutoMemory] dedup ${op} failed (non-fatal):`,
      err instanceof Error ? err.message : err
    );
  }

  private async analyzeImportance(request: string, response: string): Promise<AnalysisResult> {
    const prompt = `Analysiere diese AI-Interaktion und bestimme ob sie fuer langfristiges Wissen gespeichert werden sollte.\n\nREQUEST:\n${request.substring(0, 2000)}\n\nRESPONSE:\n${response.substring(0, 3000)}\n\nAntworte NUR mit validem JSON in diesem Format:\n{\n  "isImportant": boolean,\n  "type": "decision" | "fix" | "learning" | "pattern" | "preference" | "config" | "error" | "context" | "conversation",\n  "summary": "Kurze Zusammenfassung (max 200 Zeichen)",\n  "tags": ["tag1", "tag2", "tag3"],\n  "confidence": 0.0-1.0,\n  "context": "Optional: Warum ist das wichtig?"\n}\n\nRegeln:\n- isImportant=true NUR wenn: Entscheidung, Bug-Fix, Learning, Pattern, Preference, Config\n- isImportant=false fuer Smalltalk und einfache Fragen\n- confidence: 0.9+ sehr wichtig, 0.7-0.9 wichtig, <0.7 nicht speichern\n- tags: max 5, lowercase`;

    const message = await this.getAnthropic().messages.create(
      {
        model: this.config.analysisModel,
        max_tokens: 500,
        messages: [{ role: 'user', content: prompt }],
      },
      { timeout: this.config.analysisTimeoutMs, maxRetries: 0 }
    );

    const block = message.content[0];
    if (!block || block.type !== 'text') {
      return this.defaultResult();
    }

    const jsonMatch = block.text.match(/\{[\s\S]*\}/);
    if (!jsonMatch) {
      return this.defaultResult();
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(jsonMatch[0]);
    } catch {
      return this.defaultResult();
    }

    const result = analysisSchema.safeParse(parsed);
    if (!result.success) {
      return this.defaultResult();
    }

    return {
      isImportant: result.data.isImportant,
      type: result.data.type as MemoryType,
      summary: result.data.summary.substring(0, 200),
      tags: result.data.tags.slice(0, 5).map((t) => t.toLowerCase().trim()),
      confidence: result.data.confidence,
      context: result.data.context,
    };
  }

  private defaultResult(): AnalysisResult {
    return {
      isImportant: false,
      type: 'context',
      summary: '',
      tags: [],
      confidence: 0,
    };
  }

  async saveDirectly(
    content: string,
    type: MemoryType,
    tags: string[],
    source: MemorySource,
    operationId?: string,
  ): Promise<void> {
    const brain = getBrainClient();
    await brain.save({ type, content, tags, source }, operationId);
  }

  updateConfig(config: Partial<AutoMemoryConfig>): void {
    const candidate = { ...this.config, ...config };
    if (config.minConfidence !== undefined) {
      candidate.minConfidence = Math.min(1, Math.max(0, Number(config.minConfidence)));
    }
    if (config.maxEntriesPerSession !== undefined) {
      candidate.maxEntriesPerSession = Math.max(1, Math.floor(Number(config.maxEntriesPerSession)));
    }
    // Validate the complete candidate before replacing live configuration.
    // A rejected update leaves both the current config and caller object intact.
    validateTimeConfig(candidate, this.brainTimeoutMs);
    this.config = candidate;
  }

  getStatus(): {
    config: AutoMemoryConfig;
    sessionCounts: Record<string, number>;
    dedupSize: number;
    dedupBackend: 'sqlite' | 'memory';
    unknownClaims: { count: number; oldestAt: number | null };
    effectiveLeaseMs: number;
  } {
    return {
      config: { ...this.config },
      sessionCounts: Object.fromEntries(this.sessionEntries),
      dedupSize: this.dedup.size(),
      dedupBackend: this.dedup.backend,
      unknownClaims: this.dedup.unknownStats(),
      effectiveLeaseMs: deriveEffectiveLeaseMs(
        this.config.claimLeaseMinutes,
        this.config.analysisTimeoutMs,
        this.brainTimeoutMs
      ),
    };
  }

  close(): void {
    if (this.purgeTimer) {
      clearInterval(this.purgeTimer);
      this.purgeTimer = null;
    }
    this.dedup.close();
  }
}

let middleware: AutoMemoryMiddleware | null = null;

export function getAutoMemory(): AutoMemoryMiddleware {
  if (!middleware) {
    middleware = new AutoMemoryMiddleware({
      enabled: process.env.AUTO_MEMORY_ENABLED !== 'false',
      minConfidence: Number(process.env.AUTO_MEMORY_MIN_CONFIDENCE) || 0.7,
      analysisModel: process.env.AUTO_MEMORY_MODEL || 'claude-3-5-haiku-20241022',
    });
  }
  return middleware;
}

/** Test-only */
export function _resetAutoMemoryForTests(): void {
  if (middleware) middleware.close();
  middleware = null;
}
