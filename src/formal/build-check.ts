import { cp, mkdir, readFile, readdir } from "node:fs/promises";
import { FormalCheckFailedError, FormalRuleChangedError } from "../domain/errors.ts";
import type { FormalFinal } from "../domain/formal-summary.ts";
import type { OsaConfig } from "../domain/osa-config.ts";
import type { EventSink } from "../osa/events.ts";
import { resolveTlaTsDir } from "../research/net/tla-download.ts";
import { sha256String } from "../util/hash.ts";
import { changedPaths, commitPaths, revParse } from "../verify/git.ts";
import { type Checker, processChecker } from "./checker.ts";
import { checkManifest } from "./check-dir.ts";
import { type FormalManifest, lf, readManifest, readModelSource } from "./manifest.ts";
import { finalOf } from "./summary.ts";

export const REPO_FORMAL_DIR = "formal";

export interface BuildCheckOptions {
  readonly repoDir: string;
  readonly approvedDirAbs: string;
  readonly formal: OsaConfig["formal"];
  readonly events: EventSink;
  readonly checker?: Checker;
}

export interface BuildCheck {
  readonly contextNote: string;
  install(runId: string): Promise<void>;
  beforePhase(): Promise<void>;
  afterPhase(phase: number): Promise<{ readonly warnings: readonly string[] }>;
  final(): Promise<FormalFinal>;
}

export function formalContextNote(manifest: FormalManifest): string {
  if (manifest.status !== "needed") return "";
  const rules = manifest.models.flatMap((m) => m.rules.map((r) => `- \`${r.name}\` in ${REPO_FORMAL_DIR}/${m.module}.tla: ${r.text}`));
  const guards = manifest.models.flatMap((m) => m.mutants.map((x) => `- ${m.module}: ${x.guard}`));
  return [
    "",
    "## Formal design models (checked by OSA after every phase)",
    "",
    `The design was checked with TLA+ models in \`${REPO_FORMAL_DIR}/\`. After every phase OSA runs them again with tla-ts. The phase is stopped when:`,
    "- the text of a rule below, or of a definition it uses, changed;",
    "- a model no longer holds every rule;",
    "- a safety check listed below can no longer be found in its model, or removing it no longer breaks its rule.",
    "",
    "Rules (do not change them):",
    ...rules,
    "",
    "Safety checks the code must also have:",
    ...guards,
    "",
    "You may change other parts of a model so it matches the code (for example, a step the code splits in two). Write each safety check in the code, and add a test for it.",
  ].join("\n");
}

async function dirFingerprint(dirAbs: string): Promise<string> {
  let names: string[];
  try {
    names = (await readdir(dirAbs)).sort();
  } catch {
    return "missing";
  }
  const parts: string[] = [];
  for (const name of names) parts.push(`${name}\n${lf(await readFile(`${dirAbs}/${name}`, "utf8"))}`);
  return sha256String(parts.join("\n\u0000\n"));
}

export async function ruleChanges(checker: Checker, manifest: FormalManifest, approvedDirAbs: string, repoDirAbs: string): Promise<string[]> {
  if (manifest.status !== "needed") return [];
  const changes: string[] = [];
  for (const model of manifest.models) {
    const names = model.rules.map((r) => r.name);
    const approved = await readModelSource(approvedDirAbs, model.module);
    const current = await readModelSource(repoDirAbs, model.module);
    if ("problem" in current) {
      changes.push(current.problem);
      continue;
    }
    if ("problem" in approved) throw new FormalCheckFailedError(`The approved model is missing: ${approved.problem}`);
    const [before, after] = [await checker.definitions(approved, names), await checker.definitions(current, names)];
    if (before.kind !== "definitions") throw new FormalCheckFailedError(`The approved model ${model.module} could not be read: ${before.kind === "invalid" ? before.message : before.reason}`);
    if (after.kind !== "definitions") {
      changes.push(`${model.module} can no longer be read: ${after.kind === "invalid" ? after.message : after.reason}`);
      continue;
    }
    for (const name of after.missing) changes.push(`${model.module}: the rule ${name} was removed.`);
    for (const name of names) {
      if (!after.missing.includes(name) && before.definitions[name] !== after.definitions[name]) changes.push(`${model.module}: the rule ${name}, or a definition it uses, was changed.`);
    }
  }
  return changes;
}

export async function createBuildCheck(o: BuildCheckOptions): Promise<BuildCheck | null> {
  const read = await readManifest(o.approvedDirAbs);
  if ("problem" in read) throw new FormalCheckFailedError(`The approved design models could not be read: ${read.problem}`);
  const manifest = read.manifest;
  if (manifest.status !== "needed") return null;
  const checker = o.checker ?? processChecker({ tlaTsDir: resolveTlaTsDir(o.formal.tlaTsDir), timeoutMs: o.formal.timeoutMs, maxHeapMb: o.formal.maxHeapMb, workers: o.formal.workers });
  const repoFormalAbs = `${o.repoDir}/${REPO_FORMAL_DIR}`;
  const describes = manifest.models.flatMap((m) => m.describes.map((d) => d.replace(/^\.?\//, "").replace(/\/?$/, "/")));
  let verified = "";
  let phaseStart: string | null = null;

  const fullCheck = () => checkManifest(checker, repoFormalAbs, manifest);

  return {
    contextNote: formalContextNote(manifest),
    async install(runId) {
      await mkdir(repoFormalAbs, { recursive: true });
      await cp(o.approvedDirAbs, repoFormalAbs, { recursive: true, force: true });
      await commitPaths(o.repoDir, `chore: design models for OSA run ${runId}`, [REPO_FORMAL_DIR]);
      verified = await dirFingerprint(repoFormalAbs);
    },
    async beforePhase() {
      phaseStart = await revParse(o.repoDir, "HEAD").catch(() => null);
    },
    async afterPhase(phase) {
      const warnings: string[] = [];
      const now = await dirFingerprint(repoFormalAbs);
      if (now === verified) {
        const changed = phaseStart === null ? [] : await changedPaths(o.repoDir, phaseStart, "HEAD").catch(() => [] as readonly string[]);
        const touched = changed.filter((p) => describes.some((d) => p.startsWith(d)));
        if (touched.length > 0) warnings.push(`Phase ${String(phase)} changed code that a design model describes (${touched.slice(0, 3).join(", ")}) but did not change the model in ${REPO_FORMAL_DIR}/. Check that the model still matches the code.`);
        await o.events.emit("formal_phase_check", { phase, rerun: false, drift: touched.length });
        return { warnings };
      }
      const changes = await ruleChanges(checker, manifest, o.approvedDirAbs, repoFormalAbs);
      if (changes.length > 0) {
        await o.events.emit("formal_phase_check", { phase, rerun: true, ruleChanged: true, problems: changes.slice(0, 10) });
        throw new FormalRuleChangedError(`Phase ${String(phase)} changed an approved design rule: ${changes.join(" ")}`, { phase, changes });
      }
      const report = await fullCheck();
      await o.events.emit("formal_phase_check", { phase, rerun: true, ruleChanged: false, passed: report.ok, problems: report.problems.slice(0, 10) });
      if (!report.ok) throw new FormalCheckFailedError(`After phase ${String(phase)} the design models no longer pass: ${report.problems.join(" ")}`, { phase, problems: report.problems });
      verified = now;
      return { warnings };
    },
    async final() {
      const changes = await ruleChanges(checker, manifest, o.approvedDirAbs, repoFormalAbs);
      const report = await fullCheck();
      const final = finalOf(report);
      const result: FormalFinal = changes.length === 0 ? final : { ...final, passed: false, problems: [...changes, ...final.problems] };
      await o.events.emit("formal_final_check", { passed: result.passed, models: result.models, problems: result.problems.slice(0, 10) });
      return result;
    },
  };
}
