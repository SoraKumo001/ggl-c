const RETRYABLE_STATUSES = new Set([429, 500, 502, 503, 504]);
const IDEMPOTENT_METHODS = new Set(["GET", "HEAD", "OPTIONS", "PUT", "DELETE"]);

export interface RetryOptions {
  maxRetries?: number;
  baseDelayMs?: number;
  timeoutMs?: number;
}

function parseRetryAfterMs(header: string | null): number | null {
  if (!header) return null;
  const seconds = Number(header);
  if (!Number.isNaN(seconds) && seconds >= 0) return seconds * 1000;
  const dateMs = Date.parse(header);
  if (!Number.isNaN(dateMs)) return Math.max(0, dateMs - Date.now());
  return null;
}

export async function fetchWithRetry(
  url: string,
  init: RequestInit = {},
  opts: RetryOptions = {},
): Promise<Response> {
  const maxRetries = opts.maxRetries ?? 3;
  const baseDelayMs = opts.baseDelayMs ?? 500;
  const timeoutMs = opts.timeoutMs ?? 60_000;
  const method = (init.method ?? "GET").toUpperCase();

  let lastError: unknown;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const timeoutSignal = timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined;
      const signal =
        init.signal && timeoutSignal
          ? AbortSignal.any([init.signal, timeoutSignal])
          : (init.signal ?? timeoutSignal);

      const res = await fetch(url, { ...init, ...(signal ? { signal } : {}) });
      const canRetryStatus =
        res.status === 429 ||
        (RETRYABLE_STATUSES.has(res.status) && IDEMPOTENT_METHODS.has(method));

      if (!canRetryStatus || attempt === maxRetries) {
        return res;
      }

      const retryAfter = parseRetryAfterMs(res.headers.get("retry-after"));
      await res.body?.cancel().catch(() => {});
      const delayMs = retryAfter ?? Math.min(baseDelayMs * 2 ** attempt, 10_000);
      process.stderr.write(
        `HTTP ${res.status} on ${method} ${url} — retrying in ${Math.round(delayMs)}ms (${attempt + 1}/${maxRetries})...\n`,
      );
      await new Promise((r) => setTimeout(r, delayMs));
    } catch (err) {
      lastError = err;
      if (init.signal?.aborted || !IDEMPOTENT_METHODS.has(method) || attempt === maxRetries) {
        throw err;
      }
      const delayMs = Math.min(baseDelayMs * 2 ** attempt, 10_000);
      process.stderr.write(
        `Network error on ${method} ${url} — retrying in ${Math.round(delayMs)}ms (${attempt + 1}/${maxRetries})...\n`,
      );
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }

  throw lastError;
}
