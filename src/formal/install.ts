import { mkdir, readFile, rm, stat } from "node:fs/promises";
import { PinnedDownloadError, type DownloadDeps } from "../research/net/pinned-download.ts";
import { TLA_TS_VERSION, defaultTlaTsDir, downloadTlaTs, resolveTlaTsDir, tlaTsEntryPath } from "../research/net/tla-download.ts";
import { runProcess } from "../util/exec.ts";
import { type Checker, processChecker } from "./checker.ts";
import { smokeTest } from "./smoke.ts";

export interface TlaInstallOptions {
  readonly dir?: string;
  readonly force?: boolean;
  readonly download?: DownloadDeps;
  readonly run?: typeof runProcess;
  readonly checker?: (dir: string) => Checker;
}

export interface TlaInstallReport {
  readonly ok: boolean;
  readonly version: string;
  readonly dir: string;
  readonly alreadyInstalled: boolean;
  readonly steps: readonly string[];
  readonly problems: readonly string[];
}

const toPosix = (p: string): string => p.split(String.fromCharCode(92)).join("/");

export { defaultTlaTsDir, resolveTlaTsDir };

async function installedVersion(dir: string): Promise<string | null> {
  try {
    const pkg = JSON.parse(await readFile(`${dir}/${TLA_TS_VERSION}/package/package.json`, "utf8")) as { version?: unknown };
    await stat(tlaTsEntryPath(dir));
    return typeof pkg.version === "string" ? pkg.version : null;
  } catch {
    return null;
  }
}

export async function tlaTsInstalled(dir: string): Promise<boolean> {
  return (await installedVersion(dir)) === TLA_TS_VERSION;
}

const defaultChecker = (dir: string): Checker => processChecker({ tlaTsDir: dir, timeoutMs: 60_000, maxHeapMb: 256, workers: 1 });

export async function installTlaTs(o: TlaInstallOptions = {}): Promise<TlaInstallReport> {
  const dir = toPosix(o.dir ?? defaultTlaTsDir());
  const steps: string[] = [];
  const fail = (problem: string): TlaInstallReport => ({ ok: false, version: TLA_TS_VERSION, dir, alreadyInstalled: false, steps, problems: [problem] });
  const alreadyInstalled = o.force !== true && (await tlaTsInstalled(dir));
  if (alreadyInstalled) steps.push(`Found tla-ts ${TLA_TS_VERSION} already installed in ${dir}.`);
  else {
    const archive = `${dir}/download/tla-ts-${TLA_TS_VERSION}.tgz`;
    try {
      const got = await downloadTlaTs(archive, o.download ?? {});
      steps.push(`Downloaded tla-ts ${TLA_TS_VERSION} (${(got.bytes / 1_000_000).toFixed(1)} MB) from the npm registry and verified its SHA-512 against the pinned value.`);
    } catch (err) {
      return fail(err instanceof PinnedDownloadError ? err.message : `The download failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    await rm(`${dir}/${TLA_TS_VERSION}`, { recursive: true, force: true });
    await mkdir(`${dir}/${TLA_TS_VERSION}`, { recursive: true });
    const tar = await (o.run ?? runProcess)({ command: "tar", args: ["-xzf", `download/tla-ts-${TLA_TS_VERSION}.tgz`, "-C", TLA_TS_VERSION], cwd: dir, timeoutMs: 120_000, noShellFallback: true });
    if (tar.exitCode !== 0) return fail(`Unpacking the archive with tar failed (exit ${String(tar.exitCode)}): ${(tar.stderr || tar.stdout).trim().slice(0, 200)}`);
    await rm(`${dir}/download`, { recursive: true, force: true });
    const version = await installedVersion(dir);
    if (version !== TLA_TS_VERSION) return fail(`The unpacked package is version ${version ?? "unknown"}, not ${TLA_TS_VERSION}.`);
    steps.push(`Unpacked it into ${dir}/${TLA_TS_VERSION}.`);
  }
  const smoke = await smokeTest((o.checker ?? defaultChecker)(dir));
  if (!smoke.ok) return { ok: false, version: TLA_TS_VERSION, dir, alreadyInstalled, steps, problems: [`tla-ts is installed but its self-test failed: ${smoke.detail}.`] };
  steps.push(`Self-test: ${smoke.detail}.`);
  return { ok: true, version: TLA_TS_VERSION, dir, alreadyInstalled, steps, problems: [] };
}
