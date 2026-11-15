// Durable per-run progress marks plus the reusable-spec predicate.
//
// `progress.json` (beside `resume-state.json` in `.osa/runs/<run-id>/`) records one ISO-8601 timestamp per completed pipeline stage
// (research, spec, agents), or `null` for a stage that has not finished. Each mark is written only AFTER that stage's outputs are durably
// on disk, and marking merges rather than overwrites so a late mark never erases an earlier one. The authoritative integrity signals stay
// the spec-gate hash and the locked-PRD hash; `progress.json` is an observability convenience, so a corrupted or hand-edited marks file can
// at worst cause an unnecessary re-author, never a stale reuse.
//
// `isReusableSpec` answers whether a run's spec on disk may be reused without re-running research and the spec author: it holds only when
// the spec-gate hashes and the locked-PRD hash still verify, the carried resume state is readable, and the spec stage's progress mark is set.

import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { z } from "zod";
import { osaDir } from "../util/paths.ts";
import { readResumeState } from "./resume-state.ts";
import { type SpecGateRecord, specGateRecordPath, verifySpecGate } from "./spec-gate.ts";

/** The pipeline stages that leave a durable progress mark, in order. */
export const PROGRESS_STAGES = ["research", "spec", "agents"] as const;
export type ProgressStage = (typeof PROGRESS_STAGES)[number];

/** Persisted per-run progress marks: one ISO timestamp per completed stage, or null. */
export const ProgressMarks = z.strictObject({
  schema_version: z.literal(1),
  run_id: z.uuid(),
  research: z.string().min(1).nullable(),
  spec: z.string().min(1).nullable(),
  agents: z.string().min(1).nullable(),
  updated_at: z.string().min(1),
});
export type ProgressMarks = z.infer<typeof ProgressMarks>;

/** Where a run's progress marks live. */
export function progressPath(repoDir: string, runId: string): string {
  return `${osaDir(repoDir)}/runs/${runId}/progress.json`;
}

/** The saved marks, or null when there is none for this run or it cannot be read. */
export async function readProgress(repoDir: string, runId: string): Promise<ProgressMarks | null> {
  try {
    const marks = ProgressMarks.parse(JSON.parse(await readFile(progressPath(repoDir, runId), "utf8")));
    return marks.run_id === runId ? marks : null;
  } catch {
    return null;
  }
}

/**
 * Sets `stage`'s mark (and `updated_at`) to `now`, merging over the existing record so earlier marks survive, writes `progress.json`, and
 * returns the written record. `now` is injected (no in-function clock) so tests are deterministic and the pipeline keeps one clock source.
 */
export async function markProgress(repoDir: string, runId: string, stage: ProgressStage, now: string): Promise<ProgressMarks> {
  const current = await readProgress(repoDir, runId);
  const record: ProgressMarks = {
    schema_version: 1,
    run_id: runId,
    research: current?.research ?? null,
    spec: current?.spec ?? null,
    agents: current?.agents ?? null,
    [stage]: now,
    updated_at: now,
  };
  const path = progressPath(repoDir, runId);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(record, null, 2) + "\n", "utf8");
  return record;
}

/**
 * Whether a run's spec on disk may be reused (skip research + spec author and go to the gate). Reuse holds ONLY when all of:
 * - `spec-gate.json` exists and `verifySpecGate` succeeds (re-checks the locked-PRD hash and every spec file byte-for-byte);
 * - `readResumeState` returns non-null (the carried values needed to reach the gate without re-running the stages);
 * - `readProgress`'s `spec` mark is non-null (the spec stage durably completed).
 *
 * Reads only; never mutates run state and never throws out of this function (a thrown StageError becomes `reusable: false` with its message).
 */
export async function isReusableSpec(
  repoDir: string,
  runId: string,
  expectedPrdSha256: string,
): Promise<{ reusable: true; record: SpecGateRecord } | { reusable: false; reason: string }> {
  try {
    try {
      await access(specGateRecordPath(repoDir, runId));
    } catch {
      return { reusable: false, reason: "no spec-gate.json for this run" };
    }
    let record: SpecGateRecord;
    try {
      record = await verifySpecGate(repoDir, runId, expectedPrdSha256);
    } catch (err) {
      return { reusable: false, reason: err instanceof Error ? err.message : String(err) };
    }
    const carried = await readResumeState(repoDir, runId);
    if (carried === null) return { reusable: false, reason: "no readable resume-state.json; the carried spec/research values are missing" };
    const marks = await readProgress(repoDir, runId);
    if (marks === null || marks.spec === null) return { reusable: false, reason: "the spec progress mark is not set; the spec stage did not durably complete" };
    return { reusable: true, record };
  } catch (err) {
    return { reusable: false, reason: err instanceof Error ? err.message : String(err) };
  }
}
