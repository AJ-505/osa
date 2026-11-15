import { test } from "node:test";
import assert from "node:assert/strict";
import { ERRORED_FINAL_STATE, classifyErroredBuild, type ErroredBuildFacts } from "./errored-build.ts";

/** The canonical errored-but-resumable facts: a phase-dispatch error during the build after phase 2 finished. */
const RESUMABLE: ErroredBuildFacts = {
  cancelled: false,
  reportOk: false,
  stage: "build",
  finalState: ERRORED_FINAL_STATE,
  buildStarted: true,
  lastFinishedPhase: 2,
};

test("classifyErroredBuild returns resumable for an errored build with a finished phase", () => {
  assert.deepEqual(classifyErroredBuild(RESUMABLE), { resumable: true });
});

test("classifyErroredBuild refuses a cancelled run (stays final)", () => {
  const r = classifyErroredBuild({ ...RESUMABLE, cancelled: true });
  assert.equal(r.resumable, false);
  assert.match((r as { reason: string }).reason, /cancelled/);
});

test("classifyErroredBuild refuses a finished-ok run", () => {
  const r = classifyErroredBuild({ ...RESUMABLE, reportOk: true });
  assert.equal(r.resumable, false);
  assert.match((r as { reason: string }).reason, /finished successfully/);
});

test("classifyErroredBuild refuses a final_state that is not D1_RUN_ERRORED", () => {
  const r = classifyErroredBuild({ ...RESUMABLE, finalState: "D3_BUILD_COMPLETE_PRESENT" });
  assert.equal(r.resumable, false);
  assert.match((r as { reason: string }).reason, /phase dispatch error during the build/);
});

test("classifyErroredBuild refuses a spec-stage failure (not a build error)", () => {
  const r = classifyErroredBuild({ ...RESUMABLE, stage: "spec" });
  assert.equal(r.resumable, false);
  assert.match((r as { reason: string }).reason, /phase dispatch error during the build/);
});

test("classifyErroredBuild refuses a run whose build had not begun", () => {
  const r = classifyErroredBuild({ ...RESUMABLE, buildStarted: false });
  assert.equal(r.resumable, false);
  assert.match((r as { reason: string }).reason, /build had not begun/);
});

test("classifyErroredBuild refuses an errored build with zero finished phases", () => {
  const r = classifyErroredBuild({ ...RESUMABLE, lastFinishedPhase: 0 });
  assert.equal(r.resumable, false);
  assert.match((r as { reason: string }).reason, /nothing to carry on from/);
});

test("reason precedence: cancelled AND zero finished phases reports the cancelled reason", () => {
  const r = classifyErroredBuild({ ...RESUMABLE, cancelled: true, lastFinishedPhase: 0 });
  assert.equal(r.resumable, false);
  assert.match((r as { reason: string }).reason, /cancelled/);
});
