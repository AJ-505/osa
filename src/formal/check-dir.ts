import type { Checker } from "./checker.ts";
import { type ModelVerdict, evaluateModel } from "./evaluate.ts";
import { type FormalManifest, readManifest, readModelSource } from "./manifest.ts";

export interface FormalCheckReport {
  readonly ok: boolean;
  readonly dir: string;
  readonly manifest: FormalManifest["status"] | "invalid";
  readonly reason: string;
  readonly models: readonly ModelVerdict[];
  readonly problems: readonly string[];
}

export async function checkManifest(checker: Checker, dirAbs: string, manifest: FormalManifest): Promise<FormalCheckReport> {
  if (manifest.status === "not-needed") return { ok: true, dir: dirAbs, manifest: "not-needed", reason: manifest.reason, models: [], problems: [] };
  const models: ModelVerdict[] = [];
  const problems: string[] = [];
  for (const model of manifest.models) {
    const source = await readModelSource(dirAbs, model.module);
    if ("problem" in source) {
      problems.push(source.problem);
      continue;
    }
    const verdict = await evaluateModel(checker, model, source);
    models.push(verdict);
    problems.push(...verdict.problems);
  }
  return { ok: problems.length === 0, dir: dirAbs, manifest: "needed", reason: manifest.reason, models, problems };
}

export async function checkModelDir(checker: Checker, dirAbs: string): Promise<FormalCheckReport> {
  const read = await readManifest(dirAbs);
  if ("problem" in read) return { ok: false, dir: dirAbs, manifest: "invalid", reason: "", models: [], problems: [read.problem] };
  return checkManifest(checker, dirAbs, read.manifest);
}
