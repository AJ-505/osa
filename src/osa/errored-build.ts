// Classifying a build that a phase dispatch error stopped, to decide whether it can be carried on.
//
// When a phase's dispatch fails, the driver returns (it does not throw) with final state `D1_RUN_ERRORED`, and the pipeline records a report with
// `ok: false`, `stage: "build"` and `build.final_state === "D1_RUN_ERRORED"`, which `launchRunJob` writes to `mcp-result.json`. Such a run is NOT
// final when at least one phase finished and committed before the error: the finished phases can be kept and the run carried on from the phase after
// the last finished one, through the EXISTING interrupted-build resume mechanism (`resumeBuild` -> `planBuildResume`, item 1n). A run stopped with
// `osa_cancel` stays final and is never offered, and an errored build with zero finished phases has nothing to carry on from.
//
// This module is pure: it performs no I/O, reads no files, and never throws. It only classifies the facts the tool layer hands it. The tool layer
// (`src/mcp/tools/osa.ts`) gathers the facts and, on `resumable: true`, enters the unchanged resume path.

/** The driver's final-state id for a run a phase dispatch error stopped (`src/domain/driver.ts`, `src/dispatch/driver-state.ts`), matching the value the pipeline records in `report.build.final_state`. */
export const ERRORED_FINAL_STATE = "D1_RUN_ERRORED";

/** The already-read run facts the tool layer gathers; this module performs no I/O of its own. */
export interface ErroredBuildFacts {
  /** The result file's `cancelled` flag: a run stopped with osa_cancel stays final. */
  readonly cancelled: boolean;
  /** The report's `ok` (null when there is no report): a finished-ok run is not an error. */
  readonly reportOk: boolean | null;
  /** The report's `stage` (null when there is no report). */
  readonly stage: string | null;
  /** The report's `build.final_state` (null when there is no build report). */
  readonly finalState: string | null;
  /** Whether the run recorded a `build_started` event (the build had begun). */
  readonly buildStarted: boolean;
  /** The last phase whose closing pass ran ok, counted from 1 without a gap; 0 when none did. */
  readonly lastFinishedPhase: number;
}

/**
 * Whether an errored build can be carried on. Returns `resumable: true` ONLY when every condition below holds, otherwise `resumable: false` with a
 * one-line human reason. The check order is the reason precedence: the first failing condition names the reason.
 */
export function classifyErroredBuild(facts: ErroredBuildFacts): { resumable: true } | { resumable: false; reason: string } {
  if (facts.cancelled) return { resumable: false, reason: "the run was cancelled, so it stays final" };
  if (facts.reportOk === true) return { resumable: false, reason: "the run finished successfully" };
  if (facts.finalState !== ERRORED_FINAL_STATE || facts.stage !== "build") {
    return { resumable: false, reason: "the run did not stop with a phase dispatch error during the build" };
  }
  if (!facts.buildStarted) return { resumable: false, reason: "the build had not begun" };
  if (facts.lastFinishedPhase < 1) return { resumable: false, reason: "no phase finished before the error, so there is nothing to carry on from" };
  return { resumable: true };
}
