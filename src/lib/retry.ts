export interface RetryConfig {
  attempts: number; // total tries, including the first
  baseDelayMs: number; // doubled after each failure
  sleep?: (ms: number) => Promise<void>;
  onRetry?: (err: unknown, attempt: number, delayMs: number) => void;
}

const realSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

// Run fn until it succeeds or we run out of attempts, waiting longer each time:
// baseDelayMs, then 2x, then 4x... The last error is rethrown.
export async function retry<T>(fn: (attempt: number) => Promise<T>, config: RetryConfig): Promise<T> {
  const sleep = config.sleep ?? realSleep;
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn(attempt);
    } catch (err) {
      if (attempt >= config.attempts) throw err;
      const delayMs = config.baseDelayMs * 2 ** (attempt - 1);
      config.onRetry?.(err, attempt, delayMs);
      await sleep(delayMs);
    }
  }
}
