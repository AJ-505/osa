// GitHub REST client for public-repo prior-art lookup (Nia-style, WS3.4). Unauthenticated use works with
// low limits (verified live: 60 core requests/hour, 10 searches/minute; code search needs auth); an optional
// `GITHUB_TOKEN` from the environment raises them. Rate-limit headers are honoured by `httpGet` (back off,
// bounded, then report). READMEs and files are untrusted third-party text -- callers must present them to a
// model strictly as data.

import { httpGet } from "./http.ts";
import type { HttpDeps, SourceResult } from "./http.ts";

/** One repository search hit. */
export interface RepoHit {
  readonly fullName: string;
  readonly description: string;
  readonly stars: number;
  readonly language: string | null;
  readonly url: string;
  readonly updatedAt: string;
  readonly license: string | null;
}

/** Options shared by the GitHub calls. */
export interface GithubOptions {
  /** `GITHUB_TOKEN` from the environment, if any. */
  readonly token?: string;
}

function headers(opts: GithubOptions, raw = false): Record<string, string> {
  const h: Record<string, string> = {
    Accept: raw ? "application/vnd.github.raw+json" : "application/vnd.github+json",
    "User-Agent": "osa-research",
    "X-GitHub-Api-Version": "2022-11-28",
  };
  if (opts.token !== undefined && opts.token !== "") h["Authorization"] = `Bearer ${opts.token}`;
  return h;
}

/** One repository object from the REST API as a {@link RepoHit}, or `null` when it lacks a name or URL. Pure. */
function toRepoHit(it: unknown): RepoHit | null {
  if (typeof it !== "object" || it === null) return null;
  const r = it as Record<string, unknown>;
  if (typeof r["full_name"] !== "string" || typeof r["html_url"] !== "string") return null;
  const lic = typeof r["license"] === "object" && r["license"] !== null ? (r["license"] as Record<string, unknown>)["spdx_id"] : null;
  return {
    fullName: r["full_name"],
    description: typeof r["description"] === "string" ? r["description"] : "",
    stars: typeof r["stargazers_count"] === "number" ? r["stargazers_count"] : 0,
    language: typeof r["language"] === "string" ? r["language"] : null,
    url: r["html_url"],
    updatedAt: typeof r["updated_at"] === "string" ? r["updated_at"] : "",
    license: typeof lic === "string" ? lic : null,
  };
}

/** Parses a `/search/repositories` response. Pure. */
export function parseRepoSearch(text: string): RepoHit[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return [];
  }
  const items = typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>)["items"] : undefined;
  if (!Array.isArray(items)) return [];
  return (items as unknown[]).map(toRepoHit).filter((h): h is RepoHit => h !== null);
}

/** Parses a `/repos/{owner}/{repo}` response. Pure. */
export function parseRepo(text: string): RepoHit | null {
  try {
    return toRepoHit(JSON.parse(text));
  } catch {
    return null;
  }
}

/**
 * The `owner/repo` a query names directly (`owner/repo`, `github.com/owner/repo` or a full https URL, optional `.git`),
 * or `null` for an ordinary search phrase. A named repository is fetched directly instead of searched for: search cannot
 * find a renamed repository by its old name (found live: `affaan-m/everything-claude-code` is now `affaan-m/ECC`), while
 * the REST API resolves the old name. Pure.
 */
export function repoRefOf(query: string): string | null {
  const m = /^(?:(?:https?:\/\/)?(?:www\.)?github\.com\/)?([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\/([A-Za-z0-9._-]{1,100}?)(?:\.git)?\/?$/.exec(query.trim());
  if (m === null) return null;
  const [, owner, repo] = m;
  return owner !== undefined && repo !== undefined && repo !== "." && repo !== ".." ? `${owner}/${repo}` : null;
}

/** Searches public repositories by stars. Never throws. */
export async function searchRepos(query: string, opts: GithubOptions = {}, perPage = 5, deps: HttpDeps = {}): Promise<SourceResult<RepoHit>> {
  const params = new URLSearchParams({ q: query, sort: "stars", order: "desc", per_page: String(perPage) });
  const res = await httpGet(`https://api.github.com/search/repositories?${params.toString()}`, { headers: headers(opts) }, deps);
  if (res.kind !== "ok") return { source: "github", query, records: [], problem: res.message };
  return { source: "github", query, records: parseRepoSearch(res.text), problem: null };
}

/** Fetches one repository by `owner/repo` (the API resolves a renamed repository's old name). Never throws. */
export async function getRepo(fullName: string, opts: GithubOptions = {}, deps: HttpDeps = {}): Promise<SourceResult<RepoHit>> {
  const res = await httpGet(`https://api.github.com/repos/${fullName}`, { headers: headers(opts) }, deps);
  if (res.kind !== "ok") return { source: "github", query: fullName, records: [], problem: res.message };
  const hit = parseRepo(res.text);
  return { source: "github", query: fullName, records: hit === null ? [] : [hit], problem: null };
}

/**
 * Strips the presentation noise a popular README opens with (HTML banner blocks, badge and image links, language bars),
 * keeping the prose, headings, lists and code. Found live: the first 6,000 characters of two 200k-star READMEs were
 * almost all `<p align>` badge blocks, so the excerpt a model read held no substance. Pure.
 */
export function stripReadmeNoise(text: string): string {
  return text
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(picture|table)\b[\s\S]*?<\/\1>/gi, "")
    .replace(/<p\b[^>]*align=["']?center["']?[^>]*>[\s\S]*?<\/p>/gi, "")
    .replace(/\[!\[[^\]]*\]\([^)]*\)\]\([^)]*\)/g, "")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/<\/?(img|a|source|picture|div|sub|sup|br|hr|p|span|strong|em)\b[^>]*>/gi, "")
    .split("\n")
    .map((l) => l.trimEnd())
    .filter((l, i, all) => l !== "" || (all[i - 1] ?? "") !== "")
    .join("\n")
    .trim();
}

/** Fetches a repository's README as raw text with banner and badge noise stripped (then truncated to `maxChars`), or `null`. */
export async function getReadme(fullName: string, opts: GithubOptions = {}, maxChars = 6000, deps: HttpDeps = {}): Promise<string | null> {
  const res = await httpGet(`https://api.github.com/repos/${fullName}/readme`, { headers: headers(opts, true) }, deps);
  return res.kind === "ok" ? stripReadmeNoise(res.text).slice(0, maxChars) : null;
}

/** Lists the names in a repository's root directory, or `[]`. */
export async function listRoot(fullName: string, opts: GithubOptions = {}, deps: HttpDeps = {}): Promise<string[]> {
  const res = await httpGet(`https://api.github.com/repos/${fullName}/contents/`, { headers: headers(opts) }, deps);
  if (res.kind !== "ok") return [];
  try {
    const parsed = JSON.parse(res.text) as unknown;
    return Array.isArray(parsed) ? (parsed as unknown[]).map((e) => (typeof e === "object" && e !== null ? String((e as Record<string, unknown>)["name"] ?? "") : "")).filter((n) => n !== "") : [];
  } catch {
    return [];
  }
}

/** Fetches one file's raw text (truncated), or `null`. */
export async function getFile(fullName: string, path: string, opts: GithubOptions = {}, maxChars = 4000, deps: HttpDeps = {}): Promise<string | null> {
  const encoded = path.split("/").map(encodeURIComponent).join("/");
  const res = await httpGet(`https://api.github.com/repos/${fullName}/contents/${encoded}`, { headers: headers(opts, true) }, deps);
  return res.kind === "ok" ? res.text.slice(0, maxChars) : null;
}

/** Files that usually reveal how a project is structured, in preference order. */
export const KEY_FILE_CANDIDATES: readonly string[] = ["package.json", "pyproject.toml", "Cargo.toml", "go.mod", "pom.xml", "setup.py", "Makefile", "tsconfig.json"];

/** Picks up to `limit` key files present in `rootNames`. Pure. */
export function pickKeyFiles(rootNames: readonly string[], limit = 2): string[] {
  const present = new Set(rootNames);
  return KEY_FILE_CANDIDATES.filter((f) => present.has(f)).slice(0, limit);
}
