// Brain Client — HTTP boundary to Master Brain backend.
// Endpoint paths MUST match CONTRACTS/api_contract.md.
import type {
  BrainEntry,
  BrainStats,
  MemoryType,
  SearchResult,
} from '../types/index.js';
import { MEMORY_TYPES } from '../types/index.js';
import { AppError } from '../lib/errors.js';
import {
  assertPositiveSafeIntegerMs,
  DEFAULT_BRAIN_TIMEOUT_MS,
  parsePositiveSafeIntegerEnv,
} from '../lib/time-budget.js';


const MEMORY_SOURCE_TOOLS = new Set([
  'claude-code',
  'codex',
  'cursor',
  'api',
  'manual',
  'auto-memory',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// Only these transport failures prove that Fetch never established a connection
// and therefore could not have dispatched the HTTP request body.
const DEFINITELY_PRE_DISPATCH_CODES = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN']);

function getNetworkCauseCode(error: unknown): string | undefined {
  // Node/Undici may wrap the resolver error in one or more TypeError causes.
  // Inspect a bounded cause chain, but stop at the first explicit code: an
  // outer timeout/reset must not be reclassified from a nested incidental cause.
  const seen = new Set<object>();
  let current: unknown = error;
  for (let depth = 0; depth < 8 && isRecord(current); depth += 1) {
    if (seen.has(current)) return undefined;
    seen.add(current);
    if (typeof current.code === 'string') return current.code;
    current = current.cause;
  }
  return undefined;
}

function isValidIsoTimestamp(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.exec(value);
  if (!match) return false;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const leapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const daysPerMonth = [31, leapYear ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  const maximumDay = month >= 1 && month <= 12 ? daysPerMonth[month - 1] : 0;

  // Date.parse alone normalizes impossible dates such as February 31 into March.
  return day >= 1 && day <= maximumDay && Number.isFinite(Date.parse(value));
}

/** The API contract requires a complete BrainEntry before a save is treated as confirmed. */
function isBrainEntry(value: unknown): value is BrainEntry {
  if (!isRecord(value)) return false;
  // Match the documented BrainEntry domain constraints before treating a POST as confirmed.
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

  const source = value.source as Record<string, unknown>;
  for (const key of ['session_id', 'project', 'file', 'user_id'] as const) {
    if (source[key] !== undefined && typeof source[key] !== 'string') return false;
  }
  if (typeof value.timestamp !== 'string') return false;
  if (!isValidIsoTimestamp(value.timestamp)) return false;
  if (value.summary !== undefined && (typeof value.summary !== 'string' || value.summary.length > 200)) return false;
  if (value.metadata !== undefined && !isRecord(value.metadata)) return false;
  return true;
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
    this.timeoutMs =
      config.timeoutMs === undefined
        ? DEFAULT_BRAIN_TIMEOUT_MS
        : assertPositiveSafeIntegerMs(config.timeoutMs, 'BrainClient timeoutMs');
  }

  private async request<T>(endpoint: string, options: RequestInit = {}): Promise<T> {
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
      // A followed redirect would let a transport error on the *redirect target*
      // (ECONNREFUSED/ENOTFOUND) be misread as "the request was never dispatched"
      // although the first hop already received the body. Non-GET requests
      // therefore never follow redirects; a 3xx surfaces as an ambiguous failure.
      const isReadOnly = (options.method ?? 'GET').toUpperCase() === 'GET';
      const response = await fetch(url, {
        ...options,
        headers,
        redirect: isReadOnly ? 'follow' : 'error',
        signal: controller.signal,
      });

      // POST /entries is contractually successful only for 200 or 201.
      // A generic Fetch response.ok check also accepts 202 (accepted, not
      // necessarily persisted) and 204 (no representation to validate).
      const method = (options.method ?? 'GET').toUpperCase();
      const acceptedStatus =
        method === 'POST'
          ? response.status === 200 || response.status === 201
          : method === 'DELETE' || method === 'GET'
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

        if (response.status === 429) {
          throw new AppError('RATE_LIMITED', message, { status: response.status });
        }
        throw new AppError('BRAIN_HTTP_ERROR', message, {
          status: response.status,
          endpoint,
        });
      }

      if (method === 'DELETE') {
        // The API contract permits an empty 200 body for DELETE. Consume it
        // without JSON parsing; when a representation is supplied, require
        // the documented { ok: true } acknowledgement.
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
        if (!isRecord(acknowledgement) || acknowledgement.ok !== true) {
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
      const networkCode = getNetworkCauseCode(error);
      const definitelyNotDispatched =
        networkCode !== undefined && DEFINITELY_PRE_DISPATCH_CODES.has(networkCode);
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

  async save(entry: Omit<BrainEntry, 'id' | 'timestamp'>): Promise<BrainEntry> {
    // Lets an idempotency-aware backend collapse retries of an ambiguous save
    // (timeout / lost response). Ignored by backends that do not support it.
    const key = entry.metadata?.contentHash;
    const result = await this.request<unknown>('/api/brain/entries', {
      method: 'POST',
      headers: typeof key === 'string' ? { 'Idempotency-Key': key } : undefined,
      body: JSON.stringify(entry),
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
