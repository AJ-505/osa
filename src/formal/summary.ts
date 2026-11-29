import type { FormalFinal, FormalSummary } from "../domain/formal-summary.ts";
import type { FormalCheckReport } from "./check-dir.ts";
import type { FormalManifest } from "./manifest.ts";

export type { FormalSummary };

export interface SummaryExtras {
  readonly writer: string;
  readonly reviewer: string;
  readonly rounds: number;
  readonly fixedSequences: FormalSummary["fixedSequences"];
  readonly designChanges: readonly string[];
  readonly warnings: readonly string[];
}

export function summarizeReport(report: FormalCheckReport, manifest: FormalManifest, extras: SummaryExtras): FormalSummary {
  const models = manifest.status === "needed" ? manifest.models : [];
  return {
    status: "passed",
    reason: manifest.reason,
    writer: extras.writer,
    reviewer: extras.reviewer,
    rounds: extras.rounds,
    models: models.map((m) => {
      const verdict = report.models.find((v) => v.module === m.module);
      return {
        module: m.module,
        bounds: m.bounds,
        omits: [...m.omits],
        describes: [...m.describes],
        rules: m.rules.map((r) => ({ ...r })),
        distinctStates: verdict?.distinctStates ?? 0,
        ms: verdict?.ms ?? 0,
        mutants: (verdict?.mutants ?? []).map((x) => ({ guard: x.guard, caught: x.caught })),
      };
    }),
    fixedSequences: [...extras.fixedSequences],
    designChanges: [...extras.designChanges],
    warnings: [...extras.warnings],
  };
}

export function finalOf(report: FormalCheckReport): FormalFinal {
  return {
    passed: report.ok,
    models: report.models.map((m) => ({ module: m.module, passed: m.passed, distinctStates: m.distinctStates, mutantsCaught: m.mutants.filter((x) => x.caught).length, mutantsTotal: m.mutants.length })),
    problems: [...report.problems],
  };
}
