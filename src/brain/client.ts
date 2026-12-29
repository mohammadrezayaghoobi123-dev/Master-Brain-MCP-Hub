// Brain Client — HTTP boundary to Master Brain backend.
// Endpoint paths MUST match CONTRACTS/api_contract.md.
import { createHash } from 'node:crypto';
import type {
  BrainEntry,
  BrainStats,
  MemoryType,
  SearchResult,
} from '../types/index.js';
import { MEMORY_TYPES } from '../types/index.js';
import { AppError } from '../lib/errors.js';

export interface BrainIdentity {
  identityVersion: 1;
  orgId: string;
  projectId: string;
  role: 'service';
}

export type OperationResolution =
  | { found: false }
  | { found: true; entry: BrainEntry; status: 200 | 201 };

/** Result of the Backend's atomic operation terminalization endpoint. */
export type OperationTerminalization =
  | { operationId: string; found: true; entry: BrainEntry; status: 200 | 201 }
  | { operationId: string; found: false; terminalized: true; fenceId: string; terminalizedAt: string };

function validateOperationId(operationId: string): void {
  if (!/^[\x21-\x7E]{1,255}$/.test(operationId)) {
    throw new AppError(
      'VALIDATION_ERROR',
      'operationId must contain 1-255 printable non-space ASCII characters',
    );
  }
}
import {
  assertPositiveSafeIntegerMs,
  DEFAULT_BRAIN_TIMEOUT_MS,
  parsePositiveSafeIntegerEnv,
} from '../lib/time-budget.js';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Match the Backend's canonical JSON algorithm so retries reuse one receiver-side receipt. */
function canonicalJson(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).filter((key) => record[key] !== undefined).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

function brainEntryIdempotencyKey(serializedBody: string): string {
  const parsed = JSON.parse(serializedBody) as unknown;
  return createHash('sha256')
    .update('brain-entry-request-v1\n')
    .update(canonicalJson(parsed))
    .digest('hex');
}

// Only a complete error graph whose every leaf is a known pre-dispatch
// transport failure may reopen a durable UNKNOWN claim. Mixed AggregateErrors,
// truncated graphs, and unclassified leaves remain ambiguous and fail closed.
const NETWORK_ERROR_CODES = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ECONNRESET',
  'ETIMEDOUT',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EPIPE',
  'ECONNABORTED',
  'EADDRNOTAVAIL',
  'EAI_FAIL',
  'EAI_NONAME',
  'EAI_NODATA',
  'EHOSTDOWN',
  'EPROTO',
]);
const DEFINITELY_PRE_DISPATCH_CODES = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN']);

const MEMORY_SOURCE_TOOLS = new Set([
  'claude-code',
  'codex',
  'cursor',
  'api',
  'manual',
  'auto-memory',
]);

function isValidIsoTimestamp(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const leapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leapYear ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  const maximumDay = month >= 1 && month <= 12 ? days[month - 1] : 0;
  return day >= 1 && day <= maximumDay && Number.isFinite(Date.parse(value));
}

/** Validate the full documented BrainEntry before treating POST as confirmed. */
function isBrainEntry(value: unknown): value is BrainEntry {
  if (!isRecord(value)) return false;
  if (typeof value.id !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value.id)) return false;
  if (typeof value.type !== 'string' || !MEMORY_TYPES.includes(value.type as MemoryType)) return false;
  if (typeof value.content !== 'string' || value.content.length > 10_000) return false;
  if (
    !Array.isArray(value.tags) ||
    value.tags.length < 1 ||
    value.tags.length > 10 ||
    !value.tags.every((tag) => typeof tag === 'string' && tag.trim().length > 0)
  ) return false;
  if (!isRecord(value.source) || typeof value.source.tool !== 'string') return false;
  if (!MEMORY_SOURCE_TOOLS.has(value.source.tool)) return false;
  for (const key of ['session_id', 'project', 'file', 'user_id']) {
    if (value.source[key] !== undefined && typeof value.source[key] !== 'string') return false;
  }
  if (typeof value.timestamp !== 'string' || !isValidIsoTimestamp(value.timestamp)) return false;
  if (value.summary !== undefined && (typeof value.summary !== 'string' || value.summary.length > 200)) return false;
  if (value.metadata !== undefined && !isRecord(value.metadata)) return false;
  return true;
}

interface NetworkCauseSummary {
  codes: string[];
  complete: boolean;
}

function getNetworkCauseSummary(error: unknown): NetworkCauseSummary {
  const pending: Array<{ value: unknown; depth: number }> = [{ value: error, depth: 0 }];
  const seen = new Set<object>();
  const codes: string[] = [];
  let complete = true;
  let visited = 0;

  while (pending.length > 0) {
    if (visited >= 32) {
      complete = false;
      break;
    }
    const current = pending.shift()!;
    if (current.depth > 8 || !isRecord(current.value) || seen.has(current.value)) {
      complete = false;
      continue;
    }
    seen.add(current.value);
    visited += 1;

    const code = current.value.code;
    const knownCode = typeof code === 'string' && NETWORK_ERROR_CODES.has(code);
    if (code !== undefined) {
      if (knownCode) codes.push(code);
      else complete = false;
    }

    const children: unknown[] = [];
    if (current.value.cause !== undefined) children.push(current.value.cause);
    const nestedErrors = current.value.errors;
    if (nestedErrors !== undefined) {
      if (!Array.isArray(nestedErrors)) {
        complete = false;
      } else {
        if (nestedErrors.length > 16) complete = false;
        children.push(...nestedErrors.slice(0, 16));
      }
    }

    if (children.length > 0) {
      for (const child of children) {
        pending.push({ value: child, depth: current.depth + 1 });
      }
      continue;
    }

    if (!knownCode) {
      // An unclassified leaf could represent an ambiguous transport outcome.
      complete = false;
    }
  }

  return { codes, complete };
}

function validateOperationId(operationId: string): void {
  if (!/^[\x21-\x7E]{1,255}$/.test(operationId)) {
    throw new AppError(
      'VALIDATION_ERROR',
      'operationId must contain 1-255 printable non-space ASCII characters',
    );
  }
}

export interface BrainClientConfig {
  baseUrl: string;
  apiKey?: string;
  timeoutMs?: number;
}

export class BrainClient {
  private readonly baseUrl: string;
  private readonly apiKey?: string;
  private readonly timeoutMs: number;

  constructor(config: BrainClientConfig) {
    this.baseUrl = config.baseUrl.replace(/\/$/, '');
    this.apiKey = config.apiKey;
    this.timeoutMs = assertPositiveSafeIntegerMs(
      config.timeoutMs ?? DEFAULT_BRAIN_TIMEOUT_MS,
      'timeoutMs'
    );
  }

  private async request<T>(endpoint: string, options: RequestInit = {}, acceptedStatuses?: readonly number[]): Promise<T> {
    const url = `${this.baseUrl}${endpoint}`;
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      ...(options.headers as Record<string, string> | undefined),
    };
    if (this.apiKey) {
      headers.Authorization = `Bearer ${this.apiKey}`;
    }

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      // Never follow redirects for writes: the first hop may already have
      // received the request body, so retrying the redirected request can
      // duplicate a non-idempotent operation at a second origin.
      const isReadOnly = (options.method ?? 'GET').toUpperCase() === 'GET';
      const response = await fetch(url, {
        ...options,
        headers,
        redirect: isReadOnly ? 'follow' : 'error',
        signal: controller.signal,
      });

      const method = (options.method ?? 'GET').toUpperCase();
      // The published API contract documents 200 for reads/deletes and
      // 200/201 for creates. Fetch's response.ok is intentionally broader
      // (202/204/206), which must not be interpreted as a committed Brain write.
      const acceptedStatus = acceptedStatuses
        ? acceptedStatuses.includes(response.status)
        : method === 'POST'
          ? response.status === 200 || response.status === 201
          : method === 'GET' || method === 'DELETE'
            ? response.status === 200
            : response.ok;

      if (!acceptedStatus) {
        let body: Record<string, unknown> = {};
        try {
          body = (await response.json()) as Record<string, unknown>;
        } catch {
          /* non-JSON body */
        }
        const message =
          (typeof body.message === 'string' && body.message) ||
          (typeof body.error === 'string' && body.error) ||
          `HTTP ${response.status}`;

        const backendCode =
          (typeof body.code === 'string' && body.code) ||
          (typeof body.error === 'string' && body.error) ||
          undefined;
        if (backendCode === 'SEMANTIC_SEARCH_UNAVAILABLE') {
          throw new AppError('SEMANTIC_SEARCH_UNAVAILABLE', message, {
            status: response.status,
            endpoint,
            backendCode,
          });
        }
        if (response.status === 429) {
          throw new AppError('RATE_LIMITED', message, { status: response.status });
        }
        throw new AppError('BRAIN_HTTP_ERROR', message, {
          status: response.status,
          endpoint,
        });
      }

      if (method === 'DELETE') {
        // Contract: HTTP 200 with either an empty body or { ok: true }.
        const body = await response.text();
        if (body.trim().length === 0) return undefined as T;

        let acknowledgement: unknown;
        try {
          acknowledgement = JSON.parse(body);
        } catch {
          throw new AppError('BRAIN_HTTP_ERROR', 'Brain returned a malformed DELETE response', {
            endpoint,
          });
        }
        if (
          typeof acknowledgement !== 'object' ||
          acknowledgement === null ||
          Array.isArray(acknowledgement) ||
          (acknowledgement as Record<string, unknown>).ok !== true
        ) {
          throw new AppError('BRAIN_HTTP_ERROR', 'Brain returned an invalid DELETE response', {
            endpoint,
          });
        }
        return undefined as T;
      }

      return (await response.json()) as T;
    } catch (error) {
      if (error instanceof AppError) throw error;
      if (error instanceof Error && error.name === 'AbortError') {
        throw new AppError('TIMEOUT', `Brain request timed out after ${this.timeoutMs}ms`, {
          endpoint,
        });
      }
      const networkSummary = getNetworkCauseSummary(error);
      const networkCode = networkSummary.codes[0];
      const definitelyNotDispatched =
        networkSummary.complete &&
        networkSummary.codes.length > 0 &&
        networkSummary.codes.every((code) => DEFINITELY_PRE_DISPATCH_CODES.has(code));
      throw new AppError(
        'BRAIN_UNREACHABLE',
        error instanceof Error ? error.message : 'Brain unreachable',
        {
          endpoint,
          ...(networkCode ? { networkCode } : {}),
          ...(definitelyNotDispatched ? { requestDisposition: 'not_dispatched' } : {}),
        }
      );
    } finally {
      clearTimeout(timeoutId);
    }
  }

  async save(entry: Omit<BrainEntry, 'id' | 'timestamp'>, operationId?: string): Promise<BrainEntry> {
    const body = JSON.stringify(entry);
    if (body === undefined) {
      throw new AppError('VALIDATION_ERROR', 'Brain entry cannot be serialized');
    }
    if (operationId !== undefined) validateOperationId(operationId);
    const idempotencyKey = operationId ?? brainEntryIdempotencyKey(body);
    const result = await this.request<unknown>('/api/brain/entries', {
      method: 'POST',
      headers: { 'Idempotency-Key': idempotencyKey },
      body,
    });
    if (!isBrainEntry(result)) {
      throw new AppError('BRAIN_HTTP_ERROR', 'Brain returned an invalid BrainEntry response', {
        endpoint: '/api/brain/entries',
      });
    }
    return result;
  }

  async search(
    query: string,
    options?: {
      mode?: 'semantic' | 'keyword' | 'hybrid';
      type?: MemoryType;
      tags?: string[];
      limit?: number;
    }
  ): Promise<SearchResult> {
    const params = new URLSearchParams({
      q: query,
      mode: options?.mode ?? 'hybrid',
      limit: String(options?.limit ?? 10),
    });
    if (options?.type) params.set('type', options.type);
    if (options?.tags?.length) params.set('tags', options.tags.join(','));

    return this.request<SearchResult>(`/api/brain/search?${params}`);
  }

  async identity(): Promise<BrainIdentity> {
      const result = await this.request<unknown>('/api/brain/identity');
      if (
        !isRecord(result) ||
        result.identityVersion !== 1 ||
        typeof result.orgId !== 'string' || result.orgId.length === 0 ||
        typeof result.projectId !== 'string' || result.projectId.length === 0 ||
        result.role !== 'service'
      ) {
        throw new AppError('BRAIN_HTTP_ERROR', 'Brain returned an invalid service identity', {
          endpoint: '/api/brain/identity',
        });
      }
      return result as unknown as BrainIdentity;
    }
  
    async resolveOperation(operationId: string): Promise<OperationResolution> {
      validateOperationId(operationId);
      const result = await this.request<unknown>('/api/brain/operations/resolve', {
        method: 'POST',
        body: JSON.stringify({ operationId }),
      }, [200]);
      if (!isRecord(result) || typeof result.found !== 'boolean') {
        throw new AppError('BRAIN_HTTP_ERROR', 'Brain returned an invalid operation resolution response', {
          endpoint: '/api/brain/operations/resolve',
        });
      }
      if (result.found === false) return { found: false };
      if ((result.status !== 200 && result.status !== 201) || !isBrainEntry(result.entry)) {
        throw new AppError('BRAIN_HTTP_ERROR', 'Brain returned an invalid verified operation receipt', {
          endpoint: '/api/brain/operations/resolve',
        });
      }
      return { found: true, entry: result.entry, status: result.status };
    }
  
    /**
     * Atomically fence an operation that has no committed receipt, or return its
     * verified positive receipt. A bare found:false is never accepted here.
     */
    async terminalizeOperation(operationId: string): Promise<OperationTerminalization> {
      validateOperationId(operationId);
      const endpoint = '/api/brain/operations/terminalize';
      const result = await this.request<unknown>(endpoint, {
        method: 'POST',
        body: JSON.stringify({ operationId }),
      }, [200]);
  
      if (
        !isRecord(result) ||
        typeof result.operationId !== 'string' ||
        result.operationId !== operationId ||
        typeof result.found !== 'boolean'
      ) {
        throw new AppError('BRAIN_HTTP_ERROR', 'Brain returned terminalization evidence for a different or invalid operation ID', {
          endpoint,
        });
      }
  
      if (result.found === true) {
        if ((result.status !== 200 && result.status !== 201) || !isBrainEntry(result.entry)) {
          throw new AppError('BRAIN_HTTP_ERROR', 'Brain returned an invalid verified operation receipt', {
            endpoint,
          });
        }
        return { operationId, found: true, entry: result.entry, status: result.status };
      }
  
      if (
        result.terminalized !== true ||
        typeof result.fenceId !== 'string' ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(result.fenceId) ||
        typeof result.terminalizedAt !== 'string' ||
        !isValidIsoTimestamp(result.terminalizedAt)
      ) {
        throw new AppError('BRAIN_HTTP_ERROR', 'Brain returned incomplete or malformed terminalization evidence', {
          endpoint,
        });
      }
  
      return {
        operationId,
        found: false,
        terminalized: true,
        fenceId: result.fenceId,
        terminalizedAt: result.terminalizedAt,
      };
    }

  async stats(): Promise<BrainStats> {
    return this.request<BrainStats>('/api/brain/stats');
  }

  async recent(limit = 10, type?: MemoryType): Promise<BrainEntry[]> {
    const params = new URLSearchParams({ limit: String(limit) });
    if (type) params.set('type', type);
    return this.request<BrainEntry[]>(`/api/brain/recent?${params}`);
  }

  async delete(id: string): Promise<void> {
    await this.request(`/api/brain/entries/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  }

  async health(): Promise<{ ok: boolean; version?: string }> {
    try {
      const result = await this.request<{ status: string; version?: string }>(
        '/api/brain/health'
      );
      return { ok: result.status === 'ok', version: result.version };
    } catch {
      return { ok: false };
    }
  }
}

let brainClient: BrainClient | null = null;

export function getBrainClient(): BrainClient {
  if (!brainClient) {
    const baseUrl = process.env.BRAIN_API_URL || 'http://localhost:3001';
    const apiKey = process.env.BRAIN_API_KEY || undefined;
    const timeoutMs = parsePositiveSafeIntegerEnv('BRAIN_TIMEOUT_MS', DEFAULT_BRAIN_TIMEOUT_MS);
    brainClient = new BrainClient({ baseUrl, apiKey, timeoutMs });
  }
  return brainClient;
}

/** Test-only: reset singleton. */
export function _resetBrainClientForTests(): void {
  brainClient = null;
}
