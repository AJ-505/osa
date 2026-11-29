import { homedir } from "node:os";
import { join } from "node:path";
import { type DownloadDeps, type PinnedFile, downloadPinned } from "./pinned-download.ts";

export const TLA_TS_VERSION = "0.0.10";

export const TLA_TS_TARBALL: PinnedFile = {
  url: `https://registry.npmjs.org/tla-ts/-/tla-ts-${TLA_TS_VERSION}.tgz`,
  hosts: ["registry.npmjs.org"],
  hostLabel: "the npm registry",
  digest: { algorithm: "sha512", encoding: "base64", value: "Ki4mbMjn3Gq8BjxlRVUISDQJCwZlPUsj3cSgg365eckHpoZMbqi3v0vRZ1ZPNcWfcRMzvC8S9lERtOQlNTD30A==" },
  maxBytes: 12_000_000,
  accept: "application/octet-stream",
};

export async function downloadTlaTs(destFile: string, deps: DownloadDeps = {}): Promise<{ readonly bytes: number; readonly digest: string }> {
  return downloadPinned(TLA_TS_TARBALL, destFile, deps);
}

export function tlaTsEntryPath(tlaTsDir: string): string {
  return `${tlaTsDir}/${TLA_TS_VERSION}/package/dist/index.js`;
}

const toPosix = (p: string): string => p.split(String.fromCharCode(92)).join("/");

export const defaultTlaTsDir = (): string => toPosix(join(homedir(), ".osa", "tla-ts"));

export function resolveTlaTsDir(configured: string): string {
  return configured === "" ? defaultTlaTsDir() : toPosix(configured);
}
