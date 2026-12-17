import { afterEach, describe, expect, it, vi } from "vitest";
import { runKeyFor, startScheduler } from "../src/drift/scheduler.js";

afterEach(() => {
  vi.useRealTimers();
});

describe("runKeyFor", () => {
  it("gives the same key for any time inside one window", () => {
    expect(runKeyFor(new Date("2026-12-18T14:05:00Z"), 60)).toBe("drift:60m:2026-12-18T14:00:00.000Z");
    expect(runKeyFor(new Date("2026-12-18T14:59:59Z"), 60)).toBe("drift:60m:2026-12-18T14:00:00.000Z");
    expect(runKeyFor(new Date("2026-12-18T15:00:00Z"), 60)).toBe("drift:60m:2026-12-18T15:00:00.000Z");
    expect(runKeyFor(new Date("2026-12-18T14:20:00Z"), 15)).toBe("drift:15m:2026-12-18T14:15:00.000Z");
  });
});

describe("startScheduler", () => {
  it("runs immediately, then every minute, and survives a failing job", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-18T14:00:30Z"));
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const keys: string[] = [];
    const job = vi.fn(async (key: string) => {
      keys.push(key);
      if (keys.length === 1) throw new Error("boom");
    });

    const scheduler = startScheduler(60, job);
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.advanceTimersByTimeAsync(60_000);
    scheduler.stop();

    expect(job).toHaveBeenCalledTimes(3);
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(new Set(keys)).toEqual(new Set(["drift:60m:2026-12-18T14:00:00.000Z"]));
    errorSpy.mockRestore();
  });

  it("does not start a tick while the previous one is still running", async () => {
    vi.useFakeTimers();
    let finish!: () => void;
    const job = vi.fn(() => new Promise<void>((resolve) => (finish = resolve)));

    const scheduler = startScheduler(60, job);
    await vi.advanceTimersByTimeAsync(180_000);
    expect(job).toHaveBeenCalledTimes(1);

    finish();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(job).toHaveBeenCalledTimes(2);
    scheduler.stop();
  });
});
