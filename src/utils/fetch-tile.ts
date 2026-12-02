export interface TileFetchOptions {
  maxRetries: number;
  baseDelayMs: number;
  maxDelayMs: number;
  requestTimeoutMs: number;
}

export interface TileFetchResult {
  data: Uint8Array | null;
  status: number | null;
  retries: number;
  httpErrors: number[];
  networkFailures: number;
  error?: string;
}

function retryAfterMs(value: string | null): number | null {
  if (!value) return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const dateMs = Date.parse(value);
  return Number.isFinite(dateMs) ? Math.max(0, dateMs - Date.now()) : null;
}

function backoffMs(retryIndex: number, options: TileFetchOptions): number {
  const base = Math.min(options.maxDelayMs, options.baseDelayMs * 2 ** retryIndex);
  return Math.round(base * (1 + Math.random() * 0.2));
}

function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 425 || status === 429 || status >= 500;
}

/** Retries transient upstream/network failures; a 404 is treated as an empty tile. */
export async function fetchTileWithRetry(
  url: string,
  headers: HeadersInit,
  options: TileFetchOptions,
): Promise<TileFetchResult> {
  const httpErrors: number[] = [];
  let networkFailures = 0;
  for (let attempt = 0; attempt <= options.maxRetries; attempt++) {
    try {
      const response = await fetch(url, {
        headers,
        signal: AbortSignal.timeout(options.requestTimeoutMs),
      });
      if (response.status === 204) {
        httpErrors.push(response.status);
        return { data: null, status: response.status, retries: attempt, httpErrors, networkFailures };
      }
      if (response.ok) {
        return { data: new Uint8Array(await response.arrayBuffer()), status: response.status, retries: attempt, httpErrors, networkFailures };
      }
      httpErrors.push(response.status);

      const retryLimit = response.status === 429 ? Math.min(options.maxRetries, 1) : options.maxRetries;
      if (!isRetryableStatus(response.status) || attempt === retryLimit) {
        return { data: null, status: response.status, retries: attempt, httpErrors, networkFailures };
      }

      const retryAfter = retryAfterMs(response.headers.get("retry-after"));
      const delay = retryAfter === null
        ? backoffMs(attempt, options)
        : Math.max(retryAfter, backoffMs(attempt, options));
      await Bun.sleep(delay);
    } catch (error) {
      networkFailures++;
      if (attempt === options.maxRetries) {
        return {
          data: null,
          status: null,
          retries: attempt,
          httpErrors,
          networkFailures,
          error: error instanceof Error ? error.message : String(error),
        };
      }
      await Bun.sleep(backoffMs(attempt, options));
    }
  }

  return { data: null, status: null, retries: options.maxRetries, httpErrors, networkFailures, error: "Retry loop ended unexpectedly" };
}
