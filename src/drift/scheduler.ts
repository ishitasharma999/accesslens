// A run key names one time window, e.g. "drift:60m:2026-12-18T14:00:00.000Z".
// Every instance computes the same key for the same window, which is what
// makes duplicate runs detectable.
export function runKeyFor(now: Date, intervalMinutes: number): string {
  const windowMs = intervalMinutes * 60_000;
  const windowStart = new Date(Math.floor(now.getTime() / windowMs) * windowMs);
  return `drift:${intervalMinutes}m:${windowStart.toISOString()}`;
}

export interface Scheduler {
  stop: () => void;
}

// Call job(runKey) now and then every intervalMinutes.
// It never throws: a failed tick is logged and the next tick tries again.
export function startScheduler(intervalMinutes: number, job: (runKey: string) => Promise<void>): Scheduler {
  let busy = false;

  const tick = async () => {
    // Do not start a second run in this process while one is still going.
    if (busy) return;
    busy = true;
    try {
      await job(runKeyFor(new Date(), intervalMinutes));
    } catch (err) {
      console.error("scheduler: run failed, will retry next tick", err);
    } finally {
      busy = false;
    }
  };

  void tick();
  // Check every minute; the run key makes extra ticks inside one window no-ops.
  // That way a run that failed early in the window is retried within the window.
  const timer = setInterval(() => void tick(), 60_000);
  timer.unref(); // do not keep the process alive just for the timer

  return { stop: () => clearInterval(timer) };
}
