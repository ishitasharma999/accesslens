import { Octokit } from "@octokit/rest";

export interface RetryOptions {
  maxAttempts: number; // total tries, including the first
  baseDelayMs: number; // first backoff delay, doubled each retry
  maxWaitMs: number; // never sleep longer than this; fail instead
  sleep: (ms: number) => Promise<void>; // injectable so tests do not really wait
}

export const defaultRetryOptions: RetryOptions = {
  maxAttempts: 4,
  baseDelayMs: 1000,
  maxWaitMs: 60_000,
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

// The parts of an Octokit RequestError we look at. Network failures have no status.
interface HttpError {
  status?: number;
  response?: { headers?: Record<string, string | number | undefined> };
}

// Decide whether a failed request should be retried, and after how long.
// Returns null for "do not retry".
export function retryDelayMs(error: HttpError, attempt: number, opts: RetryOptions, now = Date.now()): number | null {
  const status = error.status;
  const headers = error.response?.headers ?? {};

  // 1. The server told us exactly how long to wait (secondary rate limits, 429).
  const retryAfter = Number(headers["retry-after"]);
  if (retryAfter > 0) {
    return retryAfter * 1000;
  }

  // 2. Primary rate limit used up: wait until the reset time GitHub gives us.
  if ((status === 403 || status === 429) && String(headers["x-ratelimit-remaining"]) === "0") {
    const resetEpochSeconds = Number(headers["x-ratelimit-reset"]);
    return Math.max(0, resetEpochSeconds * 1000 - now) + 1000;
  }

  // 3. Transient failures: network error (no status), 429 or any 5xx.
  //    Exponential backoff with jitter: ~1s, ~2s, ~4s. The random part stops
  //    many clients from retrying at exactly the same moment.
  if (status === undefined || status === 429 || status >= 500) {
    const exponential = opts.baseDelayMs * 2 ** (attempt - 1);
    return exponential + Math.floor(Math.random() * opts.baseDelayMs);
  }

  // Anything else (400, 401, 404, a 403 that is a real permission error) will
  // fail the same way again, so retrying only wastes time and rate limit.
  return null;
}

export function createGithubClient(
  token: string,
  options: { retry?: Partial<RetryOptions>; fetch?: typeof fetch } = {},
): Octokit {
  const retry: RetryOptions = { ...defaultRetryOptions, ...options.retry };
  const octokit = new Octokit({
    auth: token,
    userAgent: "accesslens",
    // Tests pass a fake fetch, so no real network calls are made.
    request: options.fetch ? { fetch: options.fetch } : {},
  });

  // Wrap every request, including each page of a paginated list.
  octokit.hook.wrap("request", async (request, requestOptions) => {
    for (let attempt = 1; ; attempt++) {
      try {
        return await request(requestOptions);
      } catch (err) {
        const delay = retryDelayMs(err as HttpError, attempt, retry);
        const outOfAttempts = attempt >= retry.maxAttempts;
        if (delay === null || outOfAttempts || delay > retry.maxWaitMs) {
          throw err;
        }
        console.warn(
          `github: ${requestOptions.method} ${requestOptions.url} failed (status ${(err as HttpError).status ?? "network"}), ` +
            `retry ${attempt}/${retry.maxAttempts - 1} in ${delay}ms`,
        );
        await retry.sleep(delay);
      }
    }
  });

  return octokit;
}
