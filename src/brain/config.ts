export type BrainRuntimeConfig =
  | {
      mode: 'connected';
      baseUrl: string;
      apiKey: string;
      timeoutMs: number;
    }
  | {
      mode: 'disconnected';
    };

/**
 * Connected mode is the default and requires an explicit endpoint and credential.
 * Disconnected mode must be opted into explicitly and cannot carry stale credentials.
 */
export function readBrainRuntimeConfig(
  env: NodeJS.ProcessEnv = process.env,
): BrainRuntimeConfig {
  const mode = env.BRAIN_MODE?.trim() || 'connected';
  const baseUrl = env.BRAIN_API_URL?.trim();
  const apiKey = env.BRAIN_API_KEY?.trim();

  if (mode !== 'connected' && mode !== 'disconnected') {
    throw new Error('BRAIN_MODE must be either "connected" or "disconnected".');
  }

  if (mode === 'disconnected') {
    if (baseUrl || apiKey) {
      throw new Error(
        'BRAIN_MODE=disconnected requires BRAIN_API_URL and BRAIN_API_KEY to be unset.',
      );
    }
    return { mode: 'disconnected' };
  }

  if (!baseUrl || !apiKey) {
    throw new Error(
      'Connected Brain mode requires both BRAIN_API_URL and BRAIN_API_KEY. Set BRAIN_MODE=disconnected only for an intentional offline configuration.',
    );
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(baseUrl);
  } catch {
    throw new Error('BRAIN_API_URL must be an absolute HTTP(S) URL.');
  }
  if (
    (parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') ||
    parsedUrl.username ||
    parsedUrl.password ||
    parsedUrl.hash
  ) {
    throw new Error('BRAIN_API_URL must be an HTTP(S) URL without embedded credentials or a fragment.');
  }

  const rawTimeout = env.BRAIN_TIMEOUT_MS?.trim();
  const timeoutMs = rawTimeout ? Number(rawTimeout) : 30_000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120_000) {
    throw new Error('BRAIN_TIMEOUT_MS must be an integer between 1 and 120000.');
  }

  return { mode: 'connected', baseUrl: parsedUrl.toString().replace(/\/$/, ''), apiKey, timeoutMs };
}
