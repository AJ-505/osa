import { createHash } from "node:crypto";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { FetchFn } from "./http.ts";

export interface PinnedFile {
  readonly url: string;
  readonly hosts: readonly string[];
  readonly hostLabel: string;
  readonly digest: { readonly algorithm: "sha256" | "sha512"; readonly encoding: "hex" | "base64"; readonly value: string };
  readonly maxBytes: number;
  readonly accept: string;
}

export interface DownloadDeps {
  readonly fetchFn?: FetchFn;
  readonly maxBytes?: number;
}

const MAX_REDIRECTS = 4;

export class PinnedDownloadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PinnedDownloadError";
  }
}

export function isAllowedUrl(url: string, hosts: readonly string[]): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  return u.protocol === "https:" && u.username === "" && u.password === "" && u.port === "" && hosts.includes(u.hostname.toLowerCase());
}

async function readCapped(res: Response, cap: number): Promise<Buffer> {
  const declared = Number(res.headers.get("content-length") ?? "0");
  if (declared > cap) throw new PinnedDownloadError(`The download announces ${String(declared)} bytes, more than the ${String(cap)} allowed.`);
  if (res.body === null) throw new PinnedDownloadError("The download has no body.");
  const chunks: Buffer[] = [];
  let total = 0;
  const reader = res.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > cap) {
      await reader.cancel();
      throw new PinnedDownloadError(`The download is larger than the ${String(cap)} bytes allowed.`);
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}

async function fetchFollowingAllowedRedirects(file: PinnedFile, fetchFn: FetchFn): Promise<Response> {
  let url = file.url;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    if (!isAllowedUrl(url, file.hosts)) throw new PinnedDownloadError(`Refusing to contact ${new URL(url).hostname}: only ${file.hostLabel} are allowed, over https.`);
    let res: Response;
    try {
      res = await fetchFn(url, { redirect: "manual", headers: { accept: file.accept } });
    } catch (err) {
      throw new PinnedDownloadError(`The download could not be started (${err instanceof Error ? err.message : "request failed"}).`);
    }
    if (res.status < 300 || res.status >= 400) return res;
    const next = res.headers.get("location");
    if (next === null) throw new PinnedDownloadError("The server redirected without saying where.");
    url = new URL(next, url).href;
  }
  throw new PinnedDownloadError("Too many redirects.");
}

async function writeAtomically(destFile: string, body: Buffer): Promise<void> {
  await mkdir(dirname(destFile), { recursive: true });
  const tmp = `${destFile}.${String(process.pid)}.part`;
  await writeFile(tmp, body);
  try {
    await rename(tmp, destFile);
  } catch (err) {
    await rm(tmp, { force: true });
    throw err;
  }
}

export async function downloadPinned(file: PinnedFile, destFile: string, deps: DownloadDeps = {}): Promise<{ readonly bytes: number; readonly digest: string }> {
  const res = await fetchFollowingAllowedRedirects(file, deps.fetchFn ?? ((u, i) => globalThis.fetch(u, i)));
  if (res.status !== 200) throw new PinnedDownloadError(`The server answered ${String(res.status)}.`);
  const body = await readCapped(res, deps.maxBytes ?? file.maxBytes);
  const digest = createHash(file.digest.algorithm).update(body).digest(file.digest.encoding);
  if (digest !== file.digest.value) {
    throw new PinnedDownloadError(`The downloaded file does not match the pinned checksum (got ${digest.slice(0, 16)}..., expected ${file.digest.value.slice(0, 16)}...). It was discarded and nothing was installed.`);
  }
  await writeAtomically(destFile, body);
  return { bytes: body.length, digest };
}
