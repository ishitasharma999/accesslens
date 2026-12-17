import { describe, expect, it, vi } from "vitest";
import { retry } from "../src/lib/retry.js";

describe("retry", () => {
  it("doubles the delay between attempts and returns the first success", async () => {
    const sleep = vi.fn(async () => {});
    let calls = 0;
    const result = await retry(
      async () => {
        calls++;
        if (calls < 3) throw new Error("flaky");
        return "ok";
      },
      { attempts: 5, baseDelayMs: 100, sleep },
    );

    expect(result).toBe("ok");
    expect(sleep.mock.calls).toEqual([[100], [200]]);
  });

  it("rethrows the last error after the final attempt", async () => {
    let calls = 0;
    await expect(
      retry(
        async () => {
          calls++;
          throw new Error(`fail ${calls}`);
        },
        { attempts: 3, baseDelayMs: 1, sleep: async () => {} },
      ),
    ).rejects.toThrow("fail 3");
  });
});
