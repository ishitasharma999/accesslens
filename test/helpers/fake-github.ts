// A tiny in-memory GitHub API for tests. It is passed to Octokit as its
// `fetch`, so the real Octokit code (URLs, headers, pagination) runs,
// but no network call is made.

type Page = unknown[];
interface Failure {
  status: number;
  headers?: Record<string, string>;
}

export class FakeGithub {
  private routes = new Map<string, Page[]>();
  private failures = new Map<string, Failure[]>();
  readonly calls: string[] = [];

  // Register the pages returned for a path plus query, e.g. "/orgs/acme/members?role=admin".
  // The `page` and `per_page` parameters are handled by the fake itself.
  on(pathAndQuery: string, ...pages: Page[]): this {
    this.routes.set(normalize(pathAndQuery), pages);
    return this;
  }

  // Make the next calls to a route fail, in order, before succeeding.
  failNext(pathAndQuery: string, ...failures: Failure[]): this {
    this.failures.set(normalize(pathAndQuery), failures);
    return this;
  }

  fetch: typeof fetch = async (input) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const key = normalize(url.pathname + url.search);
    const page = Number(url.searchParams.get("page") ?? "1");
    this.calls.push(`${key}#${page}`);

    const queued = this.failures.get(key);
    const failure = queued?.shift();
    if (failure) {
      return json({ message: "simulated failure" }, failure.status, failure.headers);
    }

    const pages = this.routes.get(key);
    if (!pages) {
      return json({ message: "Not Found" }, 404);
    }

    const headers: Record<string, string> = {};
    if (page < pages.length) {
      const next = new URL(url);
      next.searchParams.set("page", String(page + 1));
      headers.link = `<${next.href}>; rel="next"`;
    }
    return json(pages[page - 1] ?? [], 200, headers);
  };
}

function normalize(pathAndQuery: string): string {
  const url = new URL(pathAndQuery, "https://api.github.com");
  url.searchParams.delete("page");
  url.searchParams.delete("per_page");
  url.searchParams.sort();
  return url.pathname + (url.searchParams.size > 0 ? `?${url.searchParams}` : "");
}

function json(body: unknown, status: number, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}
