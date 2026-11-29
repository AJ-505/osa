import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { tempGitRepo } from "./fixtures.test.ts";
import { isReusableSpec, markProgress, progressPath, readProgress } from "./progress.ts";
import { writeSpecGate } from "./spec-gate.ts";
import { type ResumeState, writeResumeState } from "./resume-state.ts";

function sampleResumeState(runId: string): ResumeState {
  return {
    schema_version: 1,
    run_id: runId,
    spec: { specPath: "runs/x/spec/PHASE_1_SPEC.md", contextPath: "runs/x/spec/context.md", totalPhases: 2, specAssumptions: [] },
    research: { skipped: true, items: 0, docSources: 0, papers: 0, repos: 0, crossChecked: false, degradedCheck: false, flaggedClaims: [], failedItems: [] },
    architecture: null,
    implications: null,
    formal: null,
    tldr: ["ok"],
    created_at: "2026-01-01T00:00:00Z",
  };
}

/** A run with a spec folder, a written spec-gate, a resume-state, and a spec progress mark — i.e. a reusable spec. */
async function setupReusable(): Promise<{ repoDir: string; runId: string; specDir: string; prdSha256: string }> {
  const repoDir = await tempGitRepo();
  const runId = randomUUID();
  const specDir = `${repoDir}/runs/${runId}/spec`;
  await mkdir(specDir, { recursive: true });
  await writeFile(`${specDir}/context.md`, "# Context\n", "utf8");
  await writeFile(`${specDir}/PHASE_1_SPEC.md`, "# Phase 1\n", "utf8");
  const prdSha256 = "a".repeat(64);
  await writeSpecGate(repoDir, runId, prdSha256);
  await writeResumeState(repoDir, sampleResumeState(runId));
  await markProgress(repoDir, runId, "spec", "2026-01-01T00:00:01Z");
  return { repoDir, runId, specDir, prdSha256 };
}

test("progressPath is formatted under .osa/runs/<id>", () => {
  const path = progressPath("/repo", "12345678-1234-5678-1234-567812345678");
  assert.match(path, /\.osa\/runs\/[\da-f-]+\/progress\.json$/);
});

test("markProgress writes then merges, readProgress round-trips, updated_at is the last now", async () => {
  const repoDir = await tempGitRepo();
  const runId = randomUUID();

  const afterResearch = await markProgress(repoDir, runId, "research", "2026-01-01T00:00:00Z");
  assert.equal(afterResearch.research, "2026-01-01T00:00:00Z");
  assert.equal(afterResearch.spec, null);
  assert.equal(afterResearch.agents, null);

  const afterSpec = await markProgress(repoDir, runId, "spec", "2026-01-01T00:05:00Z");
  assert.equal(afterSpec.research, "2026-01-01T00:00:00Z", "the earlier research mark survives the merge");
  assert.equal(afterSpec.spec, "2026-01-01T00:05:00Z");
  assert.equal(afterSpec.agents, null);
  assert.equal(afterSpec.updated_at, "2026-01-01T00:05:00Z");

  const read = await readProgress(repoDir, runId);
  assert.deepEqual(read, afterSpec);
});

test("readProgress returns null for a missing file and for a run_id mismatch", async () => {
  const repoDir = await tempGitRepo();
  const runId = randomUUID();
  assert.equal(await readProgress(repoDir, runId), null);

  await markProgress(repoDir, runId, "research", "2026-01-01T00:00:00Z");
  // A different run id asking for this run's file gets null (readProgress reads by the asked-for run's path, so write a cross file).
  const otherId = randomUUID();
  await mkdir(`${repoDir}/.osa/runs/${otherId}`, { recursive: true });
  await writeFile(progressPath(repoDir, otherId), JSON.stringify({ schema_version: 1, run_id: runId, research: "x", spec: null, agents: null, updated_at: "x" }), "utf8");
  assert.equal(await readProgress(repoDir, otherId), null);
});

test("isReusableSpec returns reusable:true when gate, resume-state and spec mark are all present and the PRD matches", async () => {
  const s = await setupReusable();
  const result = await isReusableSpec(s.repoDir, s.runId, s.prdSha256);
  assert.equal(result.reusable, true);
  if (result.reusable) assert.equal(result.record.run_id, s.runId);
});

test("isReusableSpec returns reusable:false with a distinct reason for each failing condition", async () => {
  // no spec-gate.json
  {
    const repoDir = await tempGitRepo();
    const runId = randomUUID();
    const r = await isReusableSpec(repoDir, runId, "a".repeat(64));
    assert.equal(r.reusable, false);
    if (!r.reusable) assert.match(r.reason, /spec-gate/);
  }
  // PRD sha256 does not match the gate's prd_sha256
  {
    const s = await setupReusable();
    const r = await isReusableSpec(s.repoDir, s.runId, "b".repeat(64));
    assert.equal(r.reusable, false);
    if (!r.reusable) assert.match(r.reason, /PRD|prd/);
  }
  // a spec file mutated after the gate was written
  {
    const s = await setupReusable();
    await writeFile(`${s.specDir}/context.md`, "# Context\n\nmutated", "utf8");
    const r = await isReusableSpec(s.repoDir, s.runId, s.prdSha256);
    assert.equal(r.reusable, false);
    if (!r.reusable) assert.match(r.reason, /spec-gate hash/);
  }
  // missing resume-state.json
  {
    const repoDir = await tempGitRepo();
    const runId = randomUUID();
    const specDir = `${repoDir}/runs/${runId}/spec`;
    await mkdir(specDir, { recursive: true });
    await writeFile(`${specDir}/context.md`, "# Context\n", "utf8");
    const prdSha256 = "a".repeat(64);
    await writeSpecGate(repoDir, runId, prdSha256);
    await markProgress(repoDir, runId, "spec", "2026-01-01T00:00:01Z");
    const r = await isReusableSpec(repoDir, runId, prdSha256);
    assert.equal(r.reusable, false);
    if (!r.reusable) assert.match(r.reason, /resume-state/);
  }
  // a progress.json with a null spec mark
  {
    const repoDir = await tempGitRepo();
    const runId = randomUUID();
    const specDir = `${repoDir}/runs/${runId}/spec`;
    await mkdir(specDir, { recursive: true });
    await writeFile(`${specDir}/context.md`, "# Context\n", "utf8");
    const prdSha256 = "a".repeat(64);
    await writeSpecGate(repoDir, runId, prdSha256);
    await writeResumeState(repoDir, sampleResumeState(runId));
    await markProgress(repoDir, runId, "research", "2026-01-01T00:00:01Z");
    const r = await isReusableSpec(repoDir, runId, prdSha256);
    assert.equal(r.reusable, false);
    if (!r.reusable) assert.match(r.reason, /spec progress mark/);
  }
});
