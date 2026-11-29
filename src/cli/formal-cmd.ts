import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { TlaInstallOptions, TlaInstallReport } from "../formal/install.ts";
import type { FormalCheckReport } from "../formal/check-dir.ts";
import { ExitCode } from "../domain/errors.ts";
import { loadOsaConfig } from "../util/config-file.ts";

export type FormalCommandOptions =
  | { readonly action: "install"; readonly dir: string | null; readonly force: boolean; readonly writeConfig: boolean; readonly repoDir: string; readonly json: boolean }
  | { readonly action: "status"; readonly repoDir: string; readonly json: boolean }
  | { readonly action: "check"; readonly modelDir: string; readonly repoDir: string; readonly json: boolean };

export interface FormalCommandResult {
  readonly text: string;
  readonly exitCode: number;
}

export function renderTlaInstallReport(r: TlaInstallReport, wroteConfig: string | null): string {
  const lines = [`osa formal install -- ${r.ok ? (r.alreadyInstalled ? "ALREADY INSTALLED" : "OK") : "FAILED"} (tla-ts ${r.version})`, "", ...r.steps.map((s) => `  - ${s}`)];
  if (r.problems.length > 0) lines.push("", "Problems:", ...r.problems.map((p) => `  - ${p}`));
  if (r.ok) lines.push("", wroteConfig !== null ? `Wrote formal.tlaTsDir into ${wroteConfig}.` : `To use it, set "formal": { "mode": "auto" } in osa.config.json, or pass --formal.`);
  return `${lines.join("\n")}\n`;
}

export function renderFormalCheckReport(r: FormalCheckReport): string {
  const lines = [`osa formal check -- ${r.ok ? "PASSED" : "FAILED"} (${r.dir})`, ""];
  if (r.manifest === "not-needed") lines.push(`  No model: ${r.reason}`);
  for (const m of r.models) {
    lines.push(`  ${m.module}: ${m.passed ? "passed" : "FAILED"}, ${String(m.distinctStates)} distinct states in ${String(m.ms)} ms`);
    for (const mutant of m.mutants) lines.push(`    - without "${mutant.guard}": ${mutant.caught ? "caught" : "NOT caught"} (${mutant.detail})`);
  }
  if (r.problems.length > 0) lines.push("", "Problems:", ...r.problems.map((p) => `  - ${p}`));
  return `${lines.join("\n")}\n`;
}

async function writeTlaConfig(repoDir: string, dir: string): Promise<string> {
  const path = `${repoDir}/osa.config.json`;
  let current: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(await readFile(path, "utf8"));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("not a JSON object");
    current = parsed as Record<string, unknown>;
  } catch (err) {
    if (!(err instanceof Error && "code" in err && (err as NodeJS.ErrnoException).code === "ENOENT")) throw new Error(`${path} exists but is not valid JSON (${err instanceof Error ? err.message : String(err)}); fix it or add the setting by hand.`);
  }
  const formal = typeof current["formal"] === "object" && current["formal"] !== null && !Array.isArray(current["formal"]) ? (current["formal"] as Record<string, unknown>) : {};
  await writeFile(path, `${JSON.stringify({ ...current, formal: { ...formal, tlaTsDir: dir } }, null, 2)}\n`, "utf8");
  return path;
}

export async function runFormalCommand(o: FormalCommandOptions, deps: { readonly install?: TlaInstallOptions } = {}): Promise<FormalCommandResult> {
  const install = await import("../formal/install.ts");
  if (o.action === "install") {
    const report = await install.installTlaTs({ dir: o.dir ?? install.defaultTlaTsDir(), ...(o.force ? { force: true } : {}), ...(deps.install ?? {}) });
    let wrote: string | null = null;
    let extra = "";
    if (report.ok && o.writeConfig) {
      try {
        wrote = await writeTlaConfig(o.repoDir, report.dir);
      } catch (err) {
        extra = `\nCould not write the setting: ${err instanceof Error ? err.message : String(err)}\n`;
      }
    }
    return { text: o.json ? `${JSON.stringify({ ...report, wrote_config: wrote }, null, 2)}\n` : renderTlaInstallReport(report, wrote) + extra, exitCode: report.ok ? ExitCode.OK : ExitCode.PREFLIGHT_FAILED };
  }
  const { config } = await loadOsaConfig(o.repoDir);
  const dir = install.resolveTlaTsDir(config.formal.tlaTsDir);
  if (o.action === "status") {
    const installed = await install.tlaTsInstalled(dir);
    const { processChecker } = await import("../formal/checker.ts");
    const { smokeTest } = await import("../formal/smoke.ts");
    const smoke = installed ? await smokeTest(processChecker({ tlaTsDir: dir, timeoutMs: 60_000, maxHeapMb: config.formal.maxHeapMb, workers: 1 })) : null;
    const out = { mode: config.formal.mode, dir, installed, selfTest: smoke, problems: installed ? (smoke?.ok === true ? [] : [`The self-test failed: ${smoke?.detail ?? ""}`]) : [`tla-ts is not installed in ${dir}. Run \`osa formal install\`.`] };
    const text = o.json
      ? `${JSON.stringify(out, null, 2)}\n`
      : `osa formal status -- ${out.problems.length === 0 ? "READY" : "NOT READY"}\n\n  mode: ${out.mode}\n  tla-ts: ${dir} (${installed ? "installed" : "missing"})\n${smoke === null ? "" : `  self-test: ${smoke.detail}\n`}${out.problems.map((p) => `  problem: ${p}\n`).join("")}`;
    return { text, exitCode: out.problems.length === 0 ? ExitCode.OK : ExitCode.PREFLIGHT_FAILED };
  }
  if (!(await install.tlaTsInstalled(dir))) return { text: `tla-ts is not installed in ${dir}. Run \`osa formal install\`.\n`, exitCode: ExitCode.PREFLIGHT_FAILED };
  const { checkModelDir } = await import("../formal/check-dir.ts");
  const { processChecker } = await import("../formal/checker.ts");
  const report = await checkModelDir(processChecker({ tlaTsDir: dir, timeoutMs: config.formal.timeoutMs, maxHeapMb: config.formal.maxHeapMb, workers: config.formal.workers }), resolve(o.modelDir));
  return { text: o.json ? `${JSON.stringify(report, null, 2)}\n` : renderFormalCheckReport(report), exitCode: report.ok ? ExitCode.OK : ExitCode.FORMAL_CHECK_FAILED };
}
