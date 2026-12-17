import { describe, expect, it, vi } from "vitest";
import { createGithubClient, defaultRetryOptions, retryDelayMs } from "../src/github/client.js";
import { FakeGithub } from "./helpers/fake-github.js";

const opts = { ...defaultRetryOptions, baseDelayMs: 100 };

describe("retryDelayMs", () => {
  it("uses Retry-After when GitHub sends it", () => {
    expect(retryDelayMs({ status: 403, response: { headers: { "retry-after": "7" } } }, 1, opts)).toBe(7000);
  });

  it("waits until x-ratelimit-reset when the primary rate limit is used up", () => {
    const now = 1_000_000_000_000;
    const reset = String(now / 1000 + 30); // 30 seconds from now
    const delay = retryDelayMs(
      { status: 403, response: { headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": reset } } },
      1,
      opts,
      now,
    );
    expect(delay).toBe(31_000);
  });

  it("backs off exponentially for 5xx and network errors", () => {
    const first = retryDelayMs({ status: 502 }, 1, opts)!;
    const third = retryDelayMs({}, 3, opts)!;
    expect(first).toBeGreaterThanOrEqual(100);
    expect(first).toBeLessThan(200);
    expect(third).toBeGreaterThanOrEqual(400);
    expect(third).toBeLessThan(500);
  });

  it("does not retry errors that will not go away", () => {
    expect(retryDelayMs({ status: 404 }, 1, opts)).toBeNull();
    expect(retryDelayMs({ status: 401 }, 1, opts)).toBeNull();
    // A 403 without rate-limit headers is a real permission problem.
    expect(retryDelayMs({ status: 403, response: { headers: { "x-ratelimit-remaining": "4999" } } }, 1, opts)).toBeNull();
  });
});

describe("createGithubClient", () => {
  it("retries a 502 and then succeeds", async () => {
    const gh = new FakeGithub().on("/orgs/acme/members", [{ login: "a", id: 1 }]).failNext("/orgs/acme/members", { status: 502 });
    const sleep = vi.fn(async () => {});
    const octokit = createGithubClient("t", { fetch: gh.fetch, retry: { sleep } });

    const members = await octokit.paginate(octokit.rest.orgs.listMembers, { org: "acme" });

    expect(members.map((m) => m.login)).toEqual(["a"]);
    expect(sleep).toHaveBeenCalledTimes(1);
    expect(gh.calls).toEqual(["/orgs/acme/members#1", "/orgs/acme/members#1"]);
  });

  it("gives up after maxAttempts", async () => {
    const gh = new FakeGithub()
      .on("/orgs/acme/members", [])
      .failNext("/orgs/acme/members", { status: 500 }, { status: 500 }, { status: 500 });
    const octokit = createGithubClient("t", { fetch: gh.fetch, retry: { sleep: async () => {}, maxAttempts: 3 } });

    await expect(octokit.rest.orgs.listMembers({ org: "acme" })).rejects.toMatchObject({ status: 500 });
    expect(gh.calls).toHaveLength(3);
  });

  it("does not retry a 404", async () => {
    const gh = new FakeGithub();
    const sleep = vi.fn(async () => {});
    const octokit = createGithubClient("t", { fetch: gh.fetch, retry: { sleep } });

    await expect(octokit.rest.orgs.listMembers({ org: "missing" })).rejects.toMatchObject({ status: 404 });
    expect(sleep).not.toHaveBeenCalled();
  });

  it("fails instead of sleeping longer than maxWaitMs", async () => {
    const gh = new FakeGithub().on("/orgs/acme/members", []).failNext("/orgs/acme/members", {
      status: 429,
      headers: { "retry-after": "3600" },
    });
    const sleep = vi.fn(async () => {});
    const octokit = createGithubClient("t", { fetch: gh.fetch, retry: { sleep } });

    await expect(octokit.rest.orgs.listMembers({ org: "acme" })).rejects.toMatchObject({ status: 429 });
    expect(sleep).not.toHaveBeenCalled();
  });
});
