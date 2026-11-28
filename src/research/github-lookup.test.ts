import { test } from "node:test";
import assert from "node:assert/strict";
import { MemoryEventSink } from "../osa/events.ts";
import { isWeakResult, runGithubLookup, simplifyQuery } from "./github-lookup.ts";
import { repoRefOf, stripReadmeNoise } from "./net/github.ts";

test("stripReadmeNoise drops banner and badge markup and keeps the prose, headings and code (found live: 6,000-char excerpts of all badges)", () => {
  const readme = [
    '<p align="center">',
    '  <img src="assets/hero.png" alt="hero" width="100%" />',
    "</p>",
    '<p align="center"><a href="x"><img src="https://img.shields.io/badge/a-b" alt="badge"/></a></p>',
    "[![stars](https://img.shields.io/github/stars/o/r)](https://github.com/o/r)",
    "<!-- comment -->",
    "",
    "",
    "## Install",
    "",
    "Run `npx thing` then **read** the docs.",
    "",
    "```sh",
    "npx thing --flag",
    "```",
  ].join("\n");
  const out = stripReadmeNoise(readme);
  assert.equal(out, "## Install\n\nRun `npx thing` then **read** the docs.\n\n```sh\nnpx thing --flag\n```");
  assert.doesNotMatch(out, /shields\.io|<img|<p /);
});
import type { FetchFn } from "./net/http.ts";

const REPO = JSON.stringify({ items: [{ full_name: "o/wc", html_url: "https://github.com/o/wc", description: "word count", stargazers_count: 100, language: "JavaScript", updated_at: "2026-01-01T00:00:00Z", license: { spdx_id: "MIT" } }] });

test("simplifyQuery keeps at most three meaningful words and drops filler", () => {
  assert.equal(simplifyQuery("node cli word count fs no dependencies"), "node cli word");
  assert.equal(simplifyQuery("nodejs wc clone standard library"), "nodejs wc clone");
  assert.equal(simplifyQuery("the and of"), "");
  assert.equal(simplifyQuery("C++ parser"), "c++ parser");
});

test("a query that matches nothing is retried once in simplified form (found live: two long queries found 0 repositories)", async () => {
  const seen: string[] = [];
  const fetchFn: FetchFn = (url) => {
    const u = new URL(url);
    if (u.pathname === "/search/repositories") {
      const q = u.searchParams.get("q") ?? "";
      seen.push(q);
      return Promise.resolve(new Response(q === "node cli word" ? REPO : JSON.stringify({ items: [] })));
    }
    if (u.pathname.endsWith("/readme")) return Promise.resolve(new Response("# wc"));
    return Promise.resolve(new Response("[]"));
  };
  const events = new MemoryEventSink();
  const r = await runGithubLookup({ queries: ["node cli word count fs no dependencies"], events, env: {}, http: { fetchFn, sleepFn: () => Promise.resolve() } });
  assert.deepEqual(seen, ["node cli word count fs no dependencies", "node cli word"]);
  assert.equal(r.repos.length, 1);
  assert.ok(r.notes.some((n) => /retried as "node cli word"/.test(n)));
  assert.equal(events.events.find((e) => e.event === "github_lookup")?.data["reposInspected"], 1);
});

test("no retry when the first query already matched, or when simplifying changes nothing, or on an HTTP problem", async () => {
  const seen: string[] = [];
  const hit: FetchFn = (url) => {
    const u = new URL(url);
    if (u.pathname === "/search/repositories") seen.push(u.searchParams.get("q") ?? "");
    return Promise.resolve(new Response(u.pathname === "/search/repositories" ? REPO : "[]"));
  };
  await runGithubLookup({ queries: ["node cli word count fs no dependencies"], events: new MemoryEventSink(), env: {}, http: { fetchFn: hit, sleepFn: () => Promise.resolve() } });
  assert.equal(seen.length, 1);

  const empty: FetchFn = (url) => {
    if (new URL(url).pathname === "/search/repositories") seen.push("x");
    return Promise.resolve(new Response(JSON.stringify({ items: [] })));
  };
  seen.length = 0;
  await runGithubLookup({ queries: ["node cli"], events: new MemoryEventSink(), env: {}, http: { fetchFn: empty, sleepFn: () => Promise.resolve() } });
  assert.equal(seen.length, 1, "a query that is already simple is not retried");

  seen.length = 0;
  const down: FetchFn = () => {
    seen.push("x");
    return Promise.resolve(new Response("nope", { status: 500 }));
  };
  const r = await runGithubLookup({ queries: ["node cli word count fs no dependencies"], events: new MemoryEventSink(), env: {}, http: { fetchFn: down, sleepFn: () => Promise.resolve() } });
  assert.equal(seen.length, 1, "an HTTP failure is reported, not retried with a different query");
  assert.ok(r.problems.length > 0);
});

test("the GitHub token is OSA_GITHUB_TOKEN first and GITHUB_TOKEN second, sent as a bearer token; with neither the note says which names to use", async () => {
  const auth: (string | null)[] = [];
  const fetchFn = ((url: string, init?: RequestInit) => {
    auth.push(new Headers(init?.headers).get("authorization"));
    return Promise.resolve(new Response(JSON.stringify({ total_count: 0, items: [] }), { status: 200, headers: { "content-type": "application/json" } }));
  }) as never;
  const http = { fetchFn, sleepFn: () => Promise.resolve() };
  const allAre = (v: string): boolean => auth.length > 0 && auth.every((a) => (a as string | null) === v);
  await runGithubLookup({ queries: ["node cli"], events: new MemoryEventSink(), env: { OSA_GITHUB_TOKEN: "osa-token", GITHUB_TOKEN: "global-token" }, http });
  assert.ok(allAre("Bearer osa-token"), `OSA_GITHUB_TOKEN wins: ${JSON.stringify(auth)}`);
  auth.length = 0;
  await runGithubLookup({ queries: ["node cli"], events: new MemoryEventSink(), env: { GITHUB_TOKEN: "global-token" }, http });
  assert.ok(allAre("Bearer global-token"), "the global name still works");
  const none = await runGithubLookup({ queries: ["node cli"], events: new MemoryEventSink(), env: {}, http });
  assert.match(none.notes.join(" "), /OSA_GITHUB_TOKEN or GITHUB_TOKEN/);
});

const ok = (body: string, status = 200): Promise<Response> => Promise.resolve(new Response(body, { status, headers: { "content-type": "application/json" } }));
const repoJson = (fullName: string, stars: number): Record<string, unknown> => ({ full_name: fullName, html_url: `https://github.com/${fullName}`, description: "d", stargazers_count: stars, language: "TypeScript", updated_at: "2026-11-01T00:00:00Z", license: { spdx_id: "MIT" } });
const noSleep = (): Promise<void> => Promise.resolve();

test("a rejected token (HTTP 401) is dropped and the lookup carries on unauthenticated, saying so (found live: an expired OSA_GITHUB_TOKEN read as 'no repositories matched')", async () => {
  const auth: (string | null)[] = [];
  const fetchFn = ((url: string, init?: RequestInit) => {
    const a = new Headers(init?.headers).get("authorization");
    auth.push(a);
    if (a !== null) return ok(JSON.stringify({ message: "Bad credentials", status: "401" }), 401);
    const u = new URL(url);
    if (u.pathname === "/search/repositories") return ok(JSON.stringify({ items: [repoJson("o/found", 500)] }));
    if (u.pathname.endsWith("/readme")) return Promise.resolve(new Response("# found"));
    return ok("[]");
  }) as never;
  const events = new MemoryEventSink();
  const r = await runGithubLookup({ queries: ["first query", "second query"], events, env: { OSA_GITHUB_TOKEN: "expired" }, http: { fetchFn, sleepFn: noSleep } });
  assert.equal(r.repos[0]?.fullName, "o/found");
  assert.equal(auth.filter((a) => a !== null).length, 1, "the bad token is sent once, then never again");
  assert.equal(r.notes.filter((n) => /rejected \(HTTP 401/.test(n)).length, 1);
  assert.deepEqual(r.problems, [], "the retried call succeeded, so nothing is left as a problem");
  const ev = events.events.find((e) => e.event === "github_lookup")?.data;
  assert.equal(ev?.["tokenRejected"], true);
  assert.equal(ev?.["authenticated"], false);
});

test("when every call fails the note says the lookup failed, never 'none found'", async () => {
  const down: FetchFn = () => Promise.resolve(new Response("nope", { status: 500 }));
  const r = await runGithubLookup({ queries: ["node cli"], events: new MemoryEventSink(), env: {}, http: { fetchFn: down, sleepFn: noSleep } });
  assert.match(r.notes.join(" "), /failure, not 'none found'/);
  assert.doesNotMatch(r.notes.join(" "), /No public repositories matched/);
});

test("weak hits (best below the star floor) also try the simplified query and keep both result sets (found live: 'ponytail claude code skill' missed the 200k-star repo)", async () => {
  const seen: string[] = [];
  const fetchFn: FetchFn = (url) => {
    const u = new URL(url);
    if (u.pathname === "/search/repositories") {
      const q = u.searchParams.get("q") ?? "";
      seen.push(q);
      return ok(JSON.stringify({ items: q === "ponytail claude code" ? [repoJson("big/ponytail", 200000)] : [repoJson("small/noise", 13)] }));
    }
    if (u.pathname.endsWith("/readme")) return Promise.resolve(new Response("# r"));
    return ok("[]");
  };
  const r = await runGithubLookup({ queries: ["ponytail claude code skill"], events: new MemoryEventSink(), env: {}, http: { fetchFn, sleepFn: noSleep } });
  assert.deepEqual(seen, ["ponytail claude code skill", "ponytail claude code"]);
  assert.deepEqual(r.repos.map((x) => x.fullName), ["big/ponytail", "small/noise"]);
  assert.ok(r.notes.some((n) => /Only weak matches/.test(n)));
  assert.equal(isWeakResult([]), true);
  assert.equal(isWeakResult([{ fullName: "a/b", description: "", stars: 25, language: null, url: "", updatedAt: "", license: null }]), false);
});

test("a query naming a repository is fetched directly, not searched (found live: a renamed repo cannot be searched by its old name)", async () => {
  const paths: string[] = [];
  const fetchFn: FetchFn = (url) => {
    const u = new URL(url);
    paths.push(u.pathname);
    if (u.pathname === "/repos/affaan-m/everything-claude-code") return ok(JSON.stringify(repoJson("affaan-m/ECC", 312237)));
    if (u.pathname.endsWith("/readme")) return Promise.resolve(new Response("# ECC"));
    return ok("[]");
  };
  const r = await runGithubLookup({ queries: ["https://github.com/affaan-m/everything-claude-code"], events: new MemoryEventSink(), env: {}, http: { fetchFn, sleepFn: noSleep } });
  assert.equal(r.repos[0]?.fullName, "affaan-m/ECC");
  assert.ok(!paths.includes("/search/repositories"), "no search call for a named repository");
});

test("a phrase that only looks like owner/repo and 404s is searched as usual, with no problem reported", async () => {
  const paths: string[] = [];
  const fetchFn: FetchFn = (url) => {
    const u = new URL(url);
    paths.push(u.pathname);
    if (u.pathname === "/repos/client/server") return ok(JSON.stringify({ message: "Not Found" }), 404);
    if (u.pathname === "/search/repositories") return ok(JSON.stringify({ items: [repoJson("o/cs", 300)] }));
    if (u.pathname.endsWith("/readme")) return Promise.resolve(new Response("# cs"));
    return ok("[]");
  };
  const r = await runGithubLookup({ queries: ["client/server"], events: new MemoryEventSink(), env: {}, http: { fetchFn, sleepFn: noSleep } });
  assert.equal(r.repos[0]?.fullName, "o/cs");
  assert.ok(paths.includes("/search/repositories"));
  assert.deepEqual(r.problems, []);
});

test("repoRefOf recognises owner/repo, github.com paths and URLs, and leaves search phrases alone", () => {
  assert.equal(repoRefOf("DietrichGebert/ponytail"), "DietrichGebert/ponytail");
  assert.equal(repoRefOf("github.com/affaan-m/everything-claude-code"), "affaan-m/everything-claude-code");
  assert.equal(repoRefOf("https://github.com/JuliusBrussee/caveman.git"), "JuliusBrussee/caveman");
  assert.equal(repoRefOf("https://github.com/o/r/"), "o/r");
  assert.equal(repoRefOf("ponytail claude code"), null);
  assert.equal(repoRefOf("input/output streams"), null);
  assert.equal(repoRefOf("https://gitlab.com/o/r"), null);
  assert.equal(repoRefOf("o/.."), null);
});
