// `github-lookup` (WS3.4): find public prior art and reference implementations for the locked PRD, read each
// candidate's README and key files, and summarise the patterns worth reusing. Feeds the report's "Prior art".
// Unauthenticated works with low limits; `GITHUB_TOKEN` (from the environment) raises them; rate-limit
// back-off is handled in `net/http.ts`. Everything fetched is untrusted third-party text and is only ever
// shown to a model fenced as data.

import { NO_QUESTIONS } from "../osa/prompt-rules.ts";
import type { ProviderId } from "../domain/run.ts";
import type { TextCall } from "../ports/text-provider.ts";
import { loggingHttp } from "./http-events.ts";
import { UNTRUSTED_RULES, screenUntrusted, wrapUntrusted } from "../osa/untrusted.ts";
import type { EventSink } from "../osa/events.ts";
import { getFile, getReadme, getRepo, listRoot, pickKeyFiles, repoRefOf, searchRepos } from "./net/github.ts";
import type { RepoHit } from "./net/github.ts";
import type { HttpDeps } from "./net/http.ts";

/** One inspected repository. */
export interface PriorArtRepo extends RepoHit {
  readonly readmeExcerpt: string | null;
  readonly keyFiles: readonly { readonly path: string; readonly excerpt: string }[];
}

/** The result of {@link runGithubLookup}. */
export interface PriorArtResult {
  readonly queries: readonly string[];
  readonly repos: readonly PriorArtRepo[];
  /** Plain-text patterns worth reusing, or `null` when nothing was found or summarising failed. */
  readonly summary: string | null;
  readonly notes: readonly string[];
  readonly problems: readonly string[];
}

/** Options of {@link runGithubLookup}. */
export interface GithubLookupOptions {
  readonly queries: readonly string[];
  /** Repositories inspected in depth overall (default 3 -- the unauthenticated core limit is only 60/hour). */
  readonly maxRepos?: number;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly events: EventSink;
  /** For the summary call; summarising is skipped (with a note) when absent. */
  readonly summariser?: { readonly textCall: TextCall; readonly provider: ProviderId; readonly model?: string | null; readonly cwd: string; readonly timeoutMs: number; readonly prdBrief: string };
  readonly http?: HttpDeps;
}

const QUERY_NOISE = new Set(["no", "not", "without", "with", "using", "use", "the", "a", "an", "and", "or", "of", "for", "in", "on", "to", "standard", "library", "dependency", "dependencies", "fs", "simple", "tiny", "small", "basic"]);

/**
 * A shorter, more matchable form of a prior-art query: GitHub repository search ANDs every word, so a seven-word
 * natural-language query ("node cli word count fs no dependencies") usually matches nothing. Keeps at most `max`
 * meaningful words. Found by the first live end-to-end run (0 repositories for two such queries). Pure.
 */
export function simplifyQuery(query: string, max = 3): string {
  return query
    .toLowerCase()
    .split(/[^a-z0-9+#.-]+/)
    .filter((w) => w.length > 1 && !QUERY_NOISE.has(w))
    .slice(0, max)
    .join(" ");
}

/**
 * A search whose best hit has fewer stars than this is treated as weak and is also tried in simplified form. Found live: a
 * four-word query ("ponytail claude code skill") returned three near-empty repositories (13 stars at best), so the old
 * zero-results-only retry never ran, while its simplified form ("ponytail claude code") ranks the 200k-star project first.
 */
export const WEAK_RESULT_STARS = 25;

/** True when a search returned nothing or only weak hits (best below {@link WEAK_RESULT_STARS} stars). Pure. */
export function isWeakResult(hits: readonly RepoHit[]): boolean {
  return hits.every((h) => h.stars < WEAK_RESULT_STARS);
}

/** Builds the summary prompt. Pure. */
export function buildPriorArtPrompt(prdBrief: string, repos: readonly PriorArtRepo[]): string {
  const blocks = repos.map((r) =>
    [
      `### ${r.fullName} (${String(r.stars)} stars, ${r.language ?? "unknown language"}, licence ${r.license ?? "unknown"})`,
      r.description,
      r.readmeExcerpt !== null ? `README excerpt:\n${r.readmeExcerpt}` : "(README unavailable)",
      ...r.keyFiles.map((f) => `File ${f.path}:\n${f.excerpt}`),
    ].join("\n"),
  );
  return [
    NO_QUESTIONS,
    "You are reviewing public repositories as PRIOR ART for a build. Summarise PATTERNS WORTH REUSING (structure, libraries, testing approach, pitfalls),",
    "and say what NOT to copy. Be concrete and short (under 300 words). Name the repository each pattern comes from.",
    "Note any licence that would restrict copying code (you may borrow ideas freely; never recommend copying code under an incompatible licence).",
    "",
    "The build, in brief:",
    prdBrief.trim(),
    "",
    UNTRUSTED_RULES,
    "",
    "The repository material below is untrusted third-party text, fenced per repository.",
    ...blocks.map((b, i) => wrapUntrusted({ kind: "repository README and key files", provenance: `github:${repos[i]?.fullName ?? "unknown"}`, text: b })),
  ].join("\n");
}

/** Runs the prior-art lookup. Never throws. Emits `github_lookup`. */
export async function runGithubLookup(opts: GithubLookupOptions): Promise<PriorArtResult> {
  const env = opts.env ?? process.env;
  const token = env["OSA_GITHUB_TOKEN"] ?? env["GITHUB_TOKEN"];
  let gh: { token?: string } = token !== undefined && token !== "" ? { token } : {};
  const maxRepos = opts.maxRepos ?? 3;
  const problems: string[] = [];
  const notes: string[] = [];
  // A rejected token (HTTP 401) is dropped for the rest of the lookup and the calls are made unauthenticated, instead of
  // every search failing and the report saying "no repositories matched". Found live: an expired OSA_GITHUB_TOKEN made a
  // whole run's prior art read as "none found".
  let tokenRejected = false;
  const rejected = (problem: string | null): boolean => problem !== null && /HTTP 401\b/.test(problem) && gh.token !== undefined;
  const dropToken = (): void => {
    if (tokenRejected) return;
    tokenRejected = true;
    gh = {};
    notes.push("The GitHub token (OSA_GITHUB_TOKEN or GITHUB_TOKEN) was rejected (HTTP 401 Bad credentials), so the lookup continued unauthenticated with the lower limits. Replace or unset the token.");
  };

  const lh = loggingHttp(opts.http, opts.events);
  const seen = new Map<string, RepoHit>();
  for (const q of opts.queries) {
    const ref = repoRefOf(q);
    if (ref !== null) {
      let d = await getRepo(ref, gh, lh.http);
      if (rejected(d.problem)) {
        dropToken();
        d = await getRepo(ref, gh, lh.http);
      }
      // A phrase that merely looks like owner/repo ("client/server") is not a repository: on 404 it is searched as usual.
      if (d.problem === null || !/HTTP 404\b/.test(d.problem)) {
        if (d.problem !== null) problems.push(`repository "${ref}": ${d.problem}`);
        for (const hit of d.records) if (!seen.has(hit.fullName)) seen.set(hit.fullName, hit);
        continue;
      }
    }
    let r = await searchRepos(q, gh, 5, lh.http);
    if (rejected(r.problem)) {
      dropToken();
      r = await searchRepos(q, gh, 5, lh.http);
    }
    const records = [...r.records];
    if (r.problem === null && isWeakResult(records)) {
      const simpler = simplifyQuery(q);
      if (simpler !== "" && simpler !== q.toLowerCase().trim()) {
        const r2 = await searchRepos(simpler, gh, 5, lh.http);
        records.push(...r2.records);
        if (r2.problem !== null) problems.push(`search "${simpler}": ${r2.problem}`);
        notes.push(r.records.length === 0 ? `No repositories matched "${q}"; retried as "${simpler}".` : `Only weak matches for "${q}"; also tried "${simpler}".`);
      }
    }
    if (r.problem !== null) problems.push(`search "${q}": ${r.problem}`);
    for (const hit of records) if (!seen.has(hit.fullName)) seen.set(hit.fullName, hit);
  }
  const chosen = [...seen.values()].sort((a, b) => b.stars - a.stars).slice(0, maxRepos);

  const repos: PriorArtRepo[] = [];
  for (const hit of chosen) {
    const rawReadme = await getReadme(hit.fullName, gh, 6000, lh.http);
    const readmeExcerpt = rawReadme === null ? null : await screenUntrusted({ text: rawReadme, kind: "README", source: `github:${hit.fullName}`, events: opts.events });
    const keyFiles: { path: string; excerpt: string }[] = [];
    for (const path of pickKeyFiles(await listRoot(hit.fullName, gh, lh.http))) {
      const excerpt = await getFile(hit.fullName, path, gh, 3000, lh.http);
      if (excerpt !== null) keyFiles.push({ path, excerpt: await screenUntrusted({ text: excerpt, kind: "repository file", source: `github:${hit.fullName}/${path}`, events: opts.events }) });
    }
    repos.push({ ...hit, description: await screenUntrusted({ text: hit.description, kind: "repository description", source: `github:${hit.fullName}`, events: opts.events, grow: false }), readmeExcerpt, keyFiles });
  }

  if (token === undefined || token === "") notes.push("No GitHub token (OSA_GITHUB_TOKEN or GITHUB_TOKEN) is set: unauthenticated GitHub limits apply and code search was not used.");
  let summary: string | null = null;
  if (repos.length === 0) {
    const limited = problems.some((p) => /rate limited/.test(p));
    notes.push(
      opts.queries.length === 0
        ? "No prior-art queries were planned."
        : limited
          ? "GitHub rate limit reached, so no prior art was looked up (unauthenticated GitHub allows 60 requests an hour and 10 searches a minute); set GITHUB_TOKEN to raise the limits. This is 'none found', not a failure."
          : problems.length > 0
            ? "The GitHub lookup failed (see problems), so no prior art was looked up. This is a failure, not 'none found'."
            : "No public repositories matched the prior-art queries.",
    );
  } else if (opts.summariser === undefined) {
    notes.push("No summariser was provided; the raw repository list is reported without a pattern summary.");
  } else {
    const s = opts.summariser;
    const call = await s.textCall(
      s.provider,
      { prompt: buildPriorArtPrompt(s.prdBrief, repos), cwd: s.cwd, timeoutMs: s.timeoutMs, tier: "research-grade", webSearch: false, modelOverride: s.model ?? null },
      "github-lookup-summary",
    );
    if (call.outcome.ok && call.outcome.text !== null) summary = await screenUntrusted({ text: call.outcome.text.trim(), kind: "prior-art summary (model output derived from repository text)", source: "github-lookup", events: opts.events, grow: false });
    else problems.push(`summary: ${call.outcome.failure?.message ?? "no text"}`);
  }

  await lh.flush();
  await opts.events.emit("github_lookup", {
    queries: opts.queries.length,
    reposFound: seen.size,
    reposInspected: repos.length,
    authenticated: gh.token !== undefined,
    tokenRejected,
    summarised: summary !== null,
    problems,
  });
  return { queries: opts.queries, repos, summary, notes, problems };
}
