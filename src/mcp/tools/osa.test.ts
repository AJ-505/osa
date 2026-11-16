// The one-shot MCP flow: osa_plan -> osa_spec -> (the person confirms the spec) -> osa_build -> osa_status. Runs the real pipeline against a scripted model.

import assert from "node:assert/strict";
import { appendFile, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { test } from "node:test";
import { RunCancelledError } from "../../domain/errors.ts";
import { OsaConfig } from "../../domain/osa-config.ts";
import { parseBabyPrd, renderBabyPrd } from "../../osa/baby-prd.ts";
import { execFileSync } from "node:child_process";
import { FAKE_SPEC_REPLY, fakeModel, researchFetch, samplePrd, tempGitRepo } from "../../osa/fixtures.test.ts";
import type { OsaDeps, OsaRunReport } from "../../osa/pipeline.ts";
import { MinIntervalLimiter } from "../../research/net/http.ts";
import { NoopTrimmer } from "../../trim/trimmer.ts";
import { sha256String } from "../../util/hash.ts";
import { buildMcpServer } from "../server.ts";
import { runProcess } from "../../util/exec.ts";
import { cancelOsaRun, forgetJobsAsIfRestarted, osaRunStatus, planOsaRun, runningJobs, startOsaBuild, startOsaSpec, waitForJobs } from "./osa.ts";
import type { OsaToolDeps } from "./osa.ts";

/** The real pipeline with a scripted model and fake research HTTP; the config names a pair so no real provider is probed. */
function realDeps(risky = true): OsaToolDeps {
  const pipeline: Partial<OsaDeps> = {
    config: OsaConfig.parse({}),
    textCall: fakeModel({ prd: samplePrd({ risky }) }).call,
    research: { http: { fetchFn: researchFetch, sleepFn: () => Promise.resolve() }, arxivLimiter: new MinIntervalLimiter(0), env: {} },
    trimmer: { trimmer: new NoopTrimmer("noop"), note: null },
  };
  return { pipeline };
}
const eventNames = async (repoDir: string, runId: string): Promise<string[]> =>
  (await readFile(`${repoDir}/.osa/runs/${runId}/events.jsonl`, "utf8")).split("\n").filter((l) => l !== "").map((l) => (JSON.parse(l) as { event: string }).event);

test("osa_plan: returns the plan and its fingerprint, writes the request, and locks, researches and builds NOTHING", async () => {
  const repoDir = await tempGitRepo();
  const head = (await readFile(`${repoDir}/.git/HEAD`, "utf8")).trim();
  const plan = await planOsaRun({ repo_dir: repoDir, prompt: "make a word counter", files: [], answers: {} }, realDeps());
  assert.match(plan.run_id, /^[0-9a-f-]{36}$/);
  const onDisk = await readFile(`${repoDir}/runs/${plan.run_id}/baby-prd.md`, "utf8");
  assert.equal(plan.plan_sha256, sha256String(onDisk), "the fingerprint is the hash of exactly the file on disk");
  assert.equal(plan.plan_markdown, onDisk);
  assert.ok(plan.tldr.length > 0 && plan.tldr.includes("\n"), "the TL;DR is several lines, joined");
  assert.equal(plan.risky_assumptions.length, 1);
  assert.match(plan.risky_assumptions[0] ?? "", /personal data/);
  assert.ok(plan.safe_assumptions.length >= 1);
  assert.match(plan.next_step, /explicit yes/);
  assert.match(plan.next_step, /osa_spec/);
  const names = await eventNames(repoDir, plan.run_id);
  assert.ok(names.includes("assumptions_generated"));
  for (const later of ["prd_locked", "research_item_done", "spec_written"]) assert.ok(!names.includes(later), `${later} must not have happened`);
  await assert.rejects(readFile(`${repoDir}/.osa/runs/${plan.run_id}/prd.lock.json`, "utf8"), "no lock record");
  assert.equal((await readFile(`${repoDir}/.git/HEAD`, "utf8")).trim(), head);
  const st = await osaRunStatus({ repo_dir: repoDir, run_id: plan.run_id });
  assert.ok(!("refusal" in st) && st.state === "awaiting_confirmation");
});

test("osa_plan puts a stale-build warning first, so the person is told the running server is behind the source; no warning when the build is current", async () => {
  const repoDir = await tempGitRepo();
  const stale = await planOsaRun({ repo_dir: repoDir, prompt: "make a word counter", files: [], answers: {} }, { ...realDeps(), buildWarning: () => "OSA's compiled code is out of date: run npm run build" });
  assert.equal(stale.warnings[0], "OSA's compiled code is out of date: run npm run build");
  const current = await planOsaRun({ repo_dir: repoDir, prompt: "make a word counter", files: [], answers: {} }, { ...realDeps(), buildWarning: () => null });
  assert.ok(!current.warnings.some((w) => /out of date/.test(w)));
});

test("osa_plan: a folder that is not a git repository is a plain error, not a crash", async () => {
  const { mkdtemp } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const dir = await mkdtemp(`${tmpdir()}/osa-notgit-`);
  await assert.rejects(planOsaRun({ repo_dir: dir, prompt: "x", files: [], answers: {} }, realDeps()), /not a git repository/);
});

/** Polls osa_status until the run waits at the post-spec gate (the real pipeline with a scripted model reaches it in a few seconds). */
async function awaitingGate(repoDir: string, runId: string): Promise<Extract<Awaited<ReturnType<typeof osaRunStatus>>, { state: string }>> {
  for (let i = 0; i < 600; i++) {
    const st = await osaRunStatus({ repo_dir: repoDir, run_id: runId });
    if (!("refusal" in st) && st.state === "awaiting_confirmation" && st.stage === "spec") return st;
    if (!("refusal" in st) && (st.state === "stopped" || st.state === "finished")) throw new Error(`the run ended before the gate: ${st.message}`);
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("the run never reached the post-spec gate");
}

/** A build that "succeeds" without a provider: each phase writes the next phase's spec, the last writes BUILD_COMPLETE.md (as in lock-hardening.test.ts). */
function withFakeBuild(deps: OsaToolDeps, repoDir: string): OsaToolDeps {
  const runDispatchFn = (async (rc: { spec_path: string; phase: number; is_final_phase: boolean }) => {
    const dir = rc.spec_path.slice(0, rc.spec_path.lastIndexOf("/") + 1);
    await mkdir(`${repoDir}/${dir}`, { recursive: true });
    await writeFile(rc.is_final_phase ? `${repoDir}/BUILD_COMPLETE.md` : `${repoDir}/${dir}PHASE_${String(rc.phase + 1)}_SPEC.md`, "x\n", "utf8");
    return { ok: true, exitCode: 0, turns: [], halt: null, problems: [], warnings: [] };
  }) as never;
  return { ...deps, pipeline: { ...(deps.pipeline ?? {}), drive: { runDispatchFn } } };
}

async function runWholeFlow(repoDir: string): Promise<Awaited<ReturnType<typeof osaRunStatus>>> {
  const deps = withFakeBuild(realDeps(false), repoDir);
  const plan = await planOsaRun({ repo_dir: repoDir, prompt: "make a word counter", files: [], answers: {} }, deps);
  await startOsaSpec({ repo_dir: repoDir, run_id: plan.run_id, plan_sha256: plan.plan_sha256, decision: "go" }, deps);
  const st = await awaitingGate(repoDir, plan.run_id);
  await startOsaBuild({ repo_dir: repoDir, run_id: plan.run_id, spec_sha256: st.spec_sha256 as string, decision: "lock", accept_risky_assumptions: false });
  await waitForJobs();
  return osaRunStatus({ repo_dir: repoDir, run_id: plan.run_id });
}

test("a repository that already holds a FINISHED build's BUILD_COMPLETE.md (committed) can take a new build: the marker is moved aside to docs/previous-builds, committed, the new build runs, and the person is told", async () => {
  const repoDir = await tempGitRepo();
  await writeFile(`${repoDir}/BUILD_COMPLETE.md`, "# the earlier build\n", "utf8");
  execFileSync("git", ["add", "-A"], { cwd: repoDir });
  execFileSync("git", ["commit", "-q", "-m", "an earlier build finished"], { cwd: repoDir });
  const done = await runWholeFlow(repoDir);
  assert.ok(!("refusal" in done));
  assert.equal(done.state, "finished", done.message);
  const report = done.report as OsaRunReport;
  assert.equal(report.ok, true, JSON.stringify(report.problems));
  assert.match(report.warnings.join("\n"), /moved to "docs\/previous-builds\/BUILD_COMPLETE\.before-run-/);
  const archived = (await readdir(`${repoDir}/docs/previous-builds`))[0] ?? "";
  assert.equal(await readFile(`${repoDir}/docs/previous-builds/${archived}`, "utf8"), "# the earlier build\n", "the earlier build's record is kept, whole");
  assert.equal(await readFile(`${repoDir}/BUILD_COMPLETE.md`, "utf8"), "x\n", "the new build wrote its own marker");
  assert.ok((await eventNames(repoDir, report.run_id)).includes("stale_build_marker_archived"));
});

test("a BUILD_COMPLETE.md that is NOT committed is still a halt for a human: nothing is dispatched and the file is untouched; the stopped run is offered for carrying on, and once the person removes the file, it builds from phase 1 on the same approved spec", async () => {
  const repoDir = await tempGitRepo();
  await writeFile(`${repoDir}/BUILD_COMPLETE.md`, "# not committed\n", "utf8");
  const deps = withFakeBuild(realDeps(false), repoDir);
  const plan = await planOsaRun({ repo_dir: repoDir, prompt: "make a word counter", files: [], answers: {} }, deps);
  await startOsaSpec({ repo_dir: repoDir, run_id: plan.run_id, plan_sha256: plan.plan_sha256, decision: "go" }, deps);
  const gate = await awaitingGate(repoDir, plan.run_id);
  await startOsaBuild({ repo_dir: repoDir, run_id: plan.run_id, spec_sha256: gate.spec_sha256 as string, decision: "lock", accept_risky_assumptions: false }, deps);
  await waitForJobs();
  const st = await osaRunStatus({ repo_dir: repoDir, run_id: plan.run_id });
  assert.ok(!("refusal" in st));
  assert.equal(st.state, "stopped", st.message);
  assert.match(st.message, /did not start/);
  assert.match(st.message, /already exists at the target repository root/);
  assert.match(st.message, /calling osa_build/);
  assert.equal(st.spec_sha256, gate.spec_sha256, "offered for carrying on with its approved spec");
  assert.equal(await readFile(`${repoDir}/BUILD_COMPLETE.md`, "utf8"), "# not committed\n", "an uncommitted marker is never touched");

  await rm(`${repoDir}/BUILD_COMPLETE.md`);
  const carried = await startOsaBuild({ repo_dir: repoDir, run_id: plan.run_id, spec_sha256: gate.spec_sha256 as string, decision: "lock", accept_risky_assumptions: false }, deps);
  assert.ok(!("refusal" in carried) && carried.status === "started", JSON.stringify(carried));
  await waitForJobs();
  const done = await osaRunStatus({ repo_dir: repoDir, run_id: plan.run_id });
  assert.ok(!("refusal" in done));
  assert.equal(done.state, "finished", done.message);
});

test("osa_spec runs research and spec in the background and stops at the gate: osa_status shows awaiting_confirmation with the TL;DR, a spec hash and the risky assumptions; no build has started", async () => {
  const repoDir = await tempGitRepo();
  const deps = realDeps();
  const plan = await planOsaRun({ repo_dir: repoDir, prompt: "make a word counter", files: [], answers: {} }, deps);
  const t0 = Date.now();
  const started = await startOsaSpec({ repo_dir: repoDir, run_id: plan.run_id, plan_sha256: plan.plan_sha256, decision: "go" }, deps);
  assert.ok(!("refusal" in started) && started.status === "started");
  assert.ok(Date.now() - t0 < 5000, "returns at once; the work continues in the background");
  assert.deepEqual(runningJobs(), [plan.run_id]);

  const st = await awaitingGate(repoDir, plan.run_id);
  assert.ok(st.tldr !== null && st.tldr.length > 0, "the TL;DR is there");
  assert.match(st.spec_sha256 ?? "", /^[0-9a-f]{64}$/);
  assert.equal(st.risky_assumptions.length, 1);
  assert.match(st.risky_assumptions[0] ?? "", /personal data/);
  const gateFile = JSON.parse(await readFile(`${repoDir}/.osa/runs/${plan.run_id}/mcp-gate.json`, "utf8")) as { tldr: string[] };
  assert.deepEqual(gateFile.tldr, st.tldr);
  const names = await eventNames(repoDir, plan.run_id);
  assert.ok(names.includes("prd_locked") && names.includes("spec_written"), "the PRD was locked automatically and the spec written");
  assert.ok(!names.includes("step14_done"), "no build has started");
  assert.deepEqual(runningJobs(), [plan.run_id], "the run is still alive, waiting for the person");

  // leave nothing hanging: decline at the gate
  const done = await startOsaBuild({ repo_dir: repoDir, run_id: plan.run_id, spec_sha256: st.spec_sha256 as string, decision: "cancel", accept_risky_assumptions: false });
  assert.ok(!("refusal" in done) && done.status === "cancelled");
  await waitForJobs();
});

test("osa_build refuses, and builds nothing, when the confirmation cannot be applied to the spec the person saw", async () => {
  const repoDir = await tempGitRepo();
  const deps = realDeps();
  const plan = await planOsaRun({ repo_dir: repoDir, prompt: "make a word counter", files: [], answers: {} }, deps);

  const nothingWaiting = await startOsaBuild({ repo_dir: repoDir, run_id: plan.run_id, spec_sha256: "0".repeat(64), decision: "lock", accept_risky_assumptions: true });
  assert.ok("refusal" in nothingWaiting && /No spec is waiting/.test(nothingWaiting.refusal), "before osa_spec there is nothing to confirm");

  await startOsaSpec({ repo_dir: repoDir, run_id: plan.run_id, plan_sha256: plan.plan_sha256, decision: "go" }, deps);
  const st = await awaitingGate(repoDir, plan.run_id);
  const sha = st.spec_sha256 as string;
  const base = { repo_dir: repoDir, run_id: plan.run_id, spec_sha256: sha, decision: "lock" as const, accept_risky_assumptions: true };

  const unknown = await startOsaBuild({ ...base, run_id: "11111111-1111-4111-8111-111111111111" });
  assert.ok("refusal" in unknown && /No spec is waiting/.test(unknown.refusal));

  const wrong = await startOsaBuild({ ...base, spec_sha256: "0".repeat(64) });
  assert.ok("refusal" in wrong && /spec_sha256 does not match/.test(wrong.refusal));

  const noAccept = await startOsaBuild({ ...base, accept_risky_assumptions: false });
  assert.ok("refusal" in noAccept && /risky assumption/.test(noAccept.refusal) && /personal data/.test(noAccept.refusal));

  // a spec file is edited after the TL;DR was shown: the hash the person confirmed no longer describes what is on disk
  const specFile = `${repoDir}/runs/${plan.run_id}/spec/PHASE_1_SPEC.md`;
  const original = await readFile(specFile, "utf8");
  await appendFile(specFile, "\n- sneaked in\n", "utf8");
  const tampered = await startOsaBuild(base);
  assert.ok("refusal" in tampered && /spec_sha256 does not match/.test(tampered.refusal));
  assert.deepEqual(runningJobs(), [plan.run_id], "every refusal left the run waiting at the gate");
  assert.ok(!(await eventNames(repoDir, plan.run_id)).includes("step14_done"), "nothing was built by any refusal");

  await writeFile(specFile, original, "utf8");
  const declined = await startOsaBuild({ ...base, decision: "cancel" });
  assert.ok(!("refusal" in declined) && declined.status === "cancelled");
  await waitForJobs();
});

test("osa_build 'cancel' at the gate ends the run without building; the decision is final", async () => {
  const repoDir = await tempGitRepo();
  const deps = realDeps(false);
  const plan = await planOsaRun({ repo_dir: repoDir, prompt: "make a word counter", files: [], answers: {} }, deps);
  await startOsaSpec({ repo_dir: repoDir, run_id: plan.run_id, plan_sha256: plan.plan_sha256, decision: "go" }, deps);
  const st = await awaitingGate(repoDir, plan.run_id);
  const cancelled = await startOsaBuild({ repo_dir: repoDir, run_id: plan.run_id, spec_sha256: st.spec_sha256 as string, decision: "cancel", accept_risky_assumptions: false });
  assert.ok(!("refusal" in cancelled) && cancelled.status === "cancelled");
  await waitForJobs();
  const after = await osaRunStatus({ repo_dir: repoDir, run_id: plan.run_id });
  assert.ok(!("refusal" in after));
  assert.equal(after.state, "stopped");
  assert.equal((after.report as OsaRunReport).build, null, "no build was started");
  assert.equal((after.report as OsaRunReport).exit_code, 22);
  const again = await startOsaBuild({ repo_dir: repoDir, run_id: plan.run_id, spec_sha256: st.spec_sha256 as string, decision: "lock", accept_risky_assumptions: true });
  assert.ok("refusal" in again && /No spec is waiting/.test(again.refusal), "a decided gate cannot be decided again");
});

test("the whole flow: osa_plan -> osa_spec -> osa_status awaiting -> osa_build lock -> osa_status finished, with the locked plan byte-identical to the one shown", async () => {
  const repoDir = await tempGitRepo();
  const deps = withFakeBuild(realDeps(false), repoDir);
  const plan = await planOsaRun({ repo_dir: repoDir, prompt: "make a word counter", files: [], answers: {} }, deps);
  await startOsaSpec({ repo_dir: repoDir, run_id: plan.run_id, plan_sha256: plan.plan_sha256, decision: "go" }, deps);
  const st = await awaitingGate(repoDir, plan.run_id);
  const released = await startOsaBuild({ repo_dir: repoDir, run_id: plan.run_id, spec_sha256: st.spec_sha256 as string, decision: "lock", accept_risky_assumptions: false });
  assert.ok(!("refusal" in released) && released.status === "started");
  await waitForJobs();
  const done = await osaRunStatus({ repo_dir: repoDir, run_id: plan.run_id });
  assert.ok(!("refusal" in done));
  assert.equal(done.state, "finished", done.message);
  const report = done.report as OsaRunReport;
  assert.equal(report.ok, true, JSON.stringify(report.problems));
  assert.equal(report.prd_sha256, plan.plan_sha256, "the locked plan is byte-identical to the one the person was shown");
  assert.equal(report.run_id, plan.run_id);
  assert.notEqual(report.build, null, "the build ran after the confirmation");
  const names = await eventNames(repoDir, plan.run_id);
  assert.equal(names.filter((n) => n === "assumptions_generated").length, 1, "intake ran once, in osa_plan");
  assert.ok(names.indexOf("spec_written") < names.indexOf("step14_done"), "the spec came before the build");
});

test("the seats a run actually resolved are echoed by osa_plan, osa_status and osa_build (provider and model per seat), so a config edit that did not take effect is visible", async () => {
  const repoDir = await tempGitRepo();
  const base = realDeps(false);
  const config = OsaConfig.parse({ providers: { pair: ["claude-code", "codex-cli"], seatModels: ["sonnet-x", "opus-y"], independence: "off" } });
  const deps = withFakeBuild({ pipeline: { ...(base.pipeline ?? {}), config } }, repoDir);
  const expected = [{ provider: "claude-code", model: "sonnet-x" }, { provider: "codex-cli", model: "opus-y" }];

  const plan = await planOsaRun({ repo_dir: repoDir, prompt: "make a word counter", files: [], answers: {} }, deps);
  assert.deepEqual(plan.seats?.seats, expected, "osa_plan shows the seats the planning stage resolved");
  assert.equal(plan.seats?.chosen_automatically, false, "the config named the pair");
  assert.equal(plan.seats?.model_note, null, "both seats name a model");
  assert.deepEqual(plan.seats?.build_author, expected[1], "seat 1 writes the build");
  assert.deepEqual(plan.seats?.build_reviewer, expected[0], "seat 0 reviews it");

  await startOsaSpec({ repo_dir: repoDir, run_id: plan.run_id, plan_sha256: plan.plan_sha256, decision: "go" }, deps);
  const st = await awaitingGate(repoDir, plan.run_id);
  assert.deepEqual(st.seats?.seats, expected, "osa_status shows them for a run waiting at the gate");

  const released = await startOsaBuild({ repo_dir: repoDir, run_id: plan.run_id, spec_sha256: st.spec_sha256 as string, decision: "lock", accept_risky_assumptions: false });
  assert.ok(!("refusal" in released) && released.status === "started");
  assert.deepEqual(released.seats?.seats, expected, "osa_build echoes the seats the build will use");
  await waitForJobs();
  const done = await osaRunStatus({ repo_dir: repoDir, run_id: plan.run_id });
  assert.ok(!("refusal" in done));
  assert.deepEqual(done.seats?.seats, expected, "and they are still shown once the run has ended");
});

test("a seat with no model named is called out: it runs on the provider's own default, which may not be the model the person expects", async () => {
  const repoDir = await tempGitRepo();
  const plan = await planOsaRun({ repo_dir: repoDir, prompt: "make a word counter", files: [], answers: {} }, realDeps());
  assert.ok(plan.seats !== null);
  assert.deepEqual(plan.seats.seats.map((x) => x.model), [null, null]);
  assert.match(plan.seats.model_note ?? "", /own default model/);
  assert.match(plan.seats.model_note ?? "", /providers.seatModels/);
});

test("a run lost to a server restart while it waited for approval is approved and built from its saved spec: research and spec are not repeated", async () => {
  const repoDir = await tempGitRepo();
  const deps = withFakeBuild(realDeps(false), repoDir);
  const plan = await planOsaRun({ repo_dir: repoDir, prompt: "make a word counter", files: [], answers: {} }, deps);
  await startOsaSpec({ repo_dir: repoDir, run_id: plan.run_id, plan_sha256: plan.plan_sha256, decision: "go" }, deps);
  const before = await awaitingGate(repoDir, plan.run_id);
  const researchBefore = (await eventNames(repoDir, plan.run_id)).filter((n) => n === "research_item_done").length;
  assert.ok(researchBefore > 0, "the research ran once");

  forgetJobsAsIfRestarted();

  const after = await osaRunStatus({ repo_dir: repoDir, run_id: plan.run_id });
  assert.ok(!("refusal" in after));
  assert.equal(after.state, "awaiting_confirmation", "a restart at the gate is not 'interrupted': the spec is intact");
  assert.equal(after.stage, "spec");
  assert.match(after.message, /restarted/);
  assert.deepEqual(after.tldr, before.tldr);
  assert.equal(after.spec_sha256, before.spec_sha256);

  const released = await startOsaBuild({ repo_dir: repoDir, run_id: plan.run_id, spec_sha256: before.spec_sha256 as string, decision: "lock", accept_risky_assumptions: false }, deps);
  assert.ok(!("refusal" in released) && released.status === "started");
  assert.match(released.message, /carried on from its saved spec/);
  await waitForJobs();

  const done = await osaRunStatus({ repo_dir: repoDir, run_id: plan.run_id });
  assert.ok(!("refusal" in done));
  assert.equal(done.state, "finished", done.message);
  const report = done.report as OsaRunReport;
  assert.equal(report.ok, true, JSON.stringify(report.problems));
  assert.notEqual(report.build, null, "the build ran after the approval");
  assert.equal(report.prd_sha256, plan.plan_sha256, "the locked plan is still byte-identical to the one shown");
  assert.deepEqual(report.tldr, before.tldr, "the person approved the TL;DR they were shown");
  assert.ok(report.research !== null && report.spec !== null, "the report still describes the research and spec of the first pass");
  assert.ok(report.warnings.some((w) => /carried on from its saved spec/.test(w)));
  const names = await eventNames(repoDir, plan.run_id);
  assert.equal(names.filter((n) => n === "research_item_done").length, researchBefore, "no research was repeated");
  assert.equal(names.filter((n) => n === "spec_written").length, 1, "the spec was not written again");
  assert.equal(names.filter((n) => n === "assumptions_generated").length, 1);
  assert.equal(names.filter((n) => n === "run_resumed").length, 1);
  assert.equal(names.filter((n) => n === "build_started").length, 1);
});

test("a restarted run is NOT carried on when the spec changed since it was shown, when the person declines, or when its build had already begun", async () => {
  const repoDir = await tempGitRepo();
  const deps = withFakeBuild(realDeps(false), repoDir);
  const plan = await planOsaRun({ repo_dir: repoDir, prompt: "make a word counter", files: [], answers: {} }, deps);
  await startOsaSpec({ repo_dir: repoDir, run_id: plan.run_id, plan_sha256: plan.plan_sha256, decision: "go" }, deps);
  const st = await awaitingGate(repoDir, plan.run_id);
  forgetJobsAsIfRestarted();
  const base = { repo_dir: repoDir, run_id: plan.run_id, spec_sha256: st.spec_sha256 as string, decision: "lock" as const, accept_risky_assumptions: true };

  const wrong = await startOsaBuild({ ...base, spec_sha256: "0".repeat(64) }, deps);
  assert.ok("refusal" in wrong && /spec_sha256 does not match/.test(wrong.refusal));
  const specFile = `${repoDir}/runs/${plan.run_id}/spec/PHASE_1_SPEC.md`;
  const original = await readFile(specFile, "utf8");
  await appendFile(specFile, "\n- sneaked in\n", "utf8");
  const tampered = await startOsaBuild(base, deps);
  assert.ok("refusal" in tampered && /spec_sha256 does not match/.test(tampered.refusal));
  assert.ok(!(await eventNames(repoDir, plan.run_id)).includes("build_started"), "nothing was built by a refusal");
  await writeFile(specFile, original, "utf8");

  // the build had already begun when the server stopped: the gate is not offered again (the repository has moved on); with its saved spec the build
  // is carried on from the last finished phase instead (see the build-resume tests), and without one there is nothing to carry on from
  const events = `${repoDir}/.osa/runs/${plan.run_id}/events.jsonl`;
  const saved = await readFile(events, "utf8");
  await appendFile(events, JSON.stringify({ schema_version: 1, at: new Date().toISOString(), run_id: plan.run_id, event: "build_started", data: {} }) + "\n", "utf8");
  const interrupted = await osaRunStatus({ repo_dir: repoDir, run_id: plan.run_id });
  assert.ok(!("refusal" in interrupted) && interrupted.state === "interrupted");
  assert.equal(interrupted.stage, "build");
  assert.match(interrupted.message, /call osa_build/, "a build with a saved spec is offered a carry-on, through osa_build");
  assert.equal(interrupted.spec_sha256, st.spec_sha256, "with the spec hash to confirm");
  assert.doesNotMatch(interrupted.message, /call osa_spec again/);
  const stateFile = `${repoDir}/.osa/runs/${plan.run_id}/resume-state.json`;
  const savedState = await readFile(stateFile, "utf8");
  await rm(stateFile);
  const noState = await osaRunStatus({ repo_dir: repoDir, run_id: plan.run_id });
  assert.ok(!("refusal" in noState) && noState.state === "interrupted");
  assert.match(noState.message, /start again with osa_plan/, "a build with no saved spec cannot be carried on");
  const refused = await startOsaBuild(base, deps);
  assert.ok("refusal" in refused && /No spec is waiting/.test(refused.refusal));
  await writeFile(stateFile, savedState, "utf8");
  await writeFile(events, saved, "utf8");

  const declined = await startOsaBuild({ ...base, decision: "cancel" }, deps);
  assert.ok(!("refusal" in declined) && declined.status === "cancelled");
  const after = await osaRunStatus({ repo_dir: repoDir, run_id: plan.run_id });
  assert.ok(!("refusal" in after) && after.state === "cancelled");
  assert.ok(!(await eventNames(repoDir, plan.run_id)).includes("build_started"), "declining built nothing");
  const again = await startOsaBuild(base, deps);
  assert.ok("refusal" in again, "a declined run cannot be approved afterwards");
});

test("a run lost mid-research (no result, no live job) is carried on by calling osa_spec again with the same plan: finished research items are not redone and the spec is written once", async () => {
  const repoDir = await tempGitRepo();
  const first = realDeps(false);
  const model = fakeModel({ prd: samplePrd({ risky: false }) });
  let researchCalls = 0;
  // the third research call never answers, as a hung provider call would
  const hanging: OsaToolDeps = {
    pipeline: {
      ...(first.pipeline ?? {}),
      textCall: (provider, req, purpose) => {
        if (purpose.startsWith("research:") && ++researchCalls === 3) return new Promise(() => undefined);
        return model.call(provider, req, purpose);
      },
    },
  };
  const plan = await planOsaRun({ repo_dir: repoDir, prompt: "make a word counter", files: [], answers: {} }, hanging);
  const started = await startOsaSpec({ repo_dir: repoDir, run_id: plan.run_id, plan_sha256: plan.plan_sha256, decision: "go" }, hanging);
  assert.ok(!("refusal" in started) && started.status === "started");

  const resultsDir = `${repoDir}/runs/${plan.run_id}/research/results`;
  const finished = async (): Promise<string[]> => {
    try {
      return (await readdir(resultsDir)).filter((f) => f.endsWith(".json") && f !== "academic-papers.json" && f !== "prior-art.json");
    } catch {
      return [];
    }
  };
  for (let i = 0; i < 100 && (await finished()).length < 2; i++) await new Promise((r) => setTimeout(r, 100));
  const survivors = await finished();
  assert.equal(survivors.length, 2, "two research items finished before the hang");

  forgetJobsAsIfRestarted();
  const lost = await osaRunStatus({ repo_dir: repoDir, run_id: plan.run_id });
  assert.ok(!("refusal" in lost) && lost.state === "interrupted");
  assert.match(lost.message, /call osa_spec again/, "the status points at what works, not at starting over");
  assert.ok(lost.message.includes(plan.plan_sha256) && lost.message.includes(plan.run_id), "and gives the exact arguments to use");
  assert.doesNotMatch(lost.message, /start again with osa_plan/);

  const researched: string[] = [];
  const second = realDeps(false);
  const secondModel = fakeModel({ prd: samplePrd({ risky: false }) });
  const again: OsaToolDeps = {
    pipeline: {
      ...(second.pipeline ?? {}),
      textCall: (provider, req, purpose) => {
        if (purpose.startsWith("research:")) researched.push(purpose.slice("research:".length));
        return secondModel.call(provider, req, purpose);
      },
    },
  };
  const restarted = await startOsaSpec({ repo_dir: repoDir, run_id: plan.run_id, plan_sha256: plan.plan_sha256, decision: "go" }, again);
  assert.ok(!("refusal" in restarted), "the second osa_spec is accepted");
  const st = await awaitingGate(repoDir, plan.run_id);
  assert.ok(st.tldr !== null);
  assert.ok(researched.every((slug) => !survivors.includes(`${slug}.json`)), "no finished item was researched again");
  assert.equal(researched.length, 1, "only the item that had not finished reached a model");
  const names = await eventNames(repoDir, plan.run_id);
  assert.equal(names.filter((n) => n === "spec_written").length, 1, "the spec was written once");
  const done = await startOsaBuild({ repo_dir: repoDir, run_id: plan.run_id, spec_sha256: st.spec_sha256 as string, decision: "cancel", accept_risky_assumptions: false }, again);
  assert.ok(!("refusal" in done));
  await waitForJobs();
});

test("a run stopped with osa_cancel before its build began is carried on by osa_spec: finished research is kept, the cancel record is kept, and cancel and status say how", async () => {
  const repoDir = await tempGitRepo();
  const first = realDeps(false);
  const model = fakeModel({ prd: samplePrd({ risky: false }) });
  let researchCalls = 0;
  let cancelled = false;
  // The third research call is a hung agent: a child process that would run for a minute. Once the cancel kills it, every later call fails the way a
  // spawn after the abort does, so the pipeline unwinds.
  const stuck: OsaToolDeps = {
    pipeline: {
      ...(first.pipeline ?? {}),
      textCall: async (provider, req, purpose) => {
        if (cancelled) throw new RunCancelledError("The run was cancelled; no further process was started.");
        if (purpose.startsWith("research:") && ++researchCalls === 3) {
          await runProcess({ command: process.execPath, args: ["-e", "setTimeout(() => undefined, 60000)"], cwd: repoDir, timeoutMs: 120_000 });
          cancelled = true;
          throw new RunCancelledError("The run was cancelled; no further process was started.");
        }
        return model.call(provider, req, purpose);
      },
    },
  };
  const plan = await planOsaRun({ repo_dir: repoDir, prompt: "make a word counter", files: [], answers: {} }, stuck);
  const started = await startOsaSpec({ repo_dir: repoDir, run_id: plan.run_id, plan_sha256: plan.plan_sha256, decision: "go" }, stuck);
  assert.ok(!("refusal" in started) && started.status === "started");

  const resultsDir = `${repoDir}/runs/${plan.run_id}/research/results`;
  const finished = async (): Promise<string[]> => {
    try {
      return (await readdir(resultsDir)).filter((f) => f.endsWith(".json") && f !== "academic-papers.json" && f !== "prior-art.json");
    } catch {
      return [];
    }
  };
  for (let i = 0; i < 100 && (await finished()).length < 2; i++) await new Promise((r) => setTimeout(r, 100));
  const survivors = await finished();
  assert.equal(survivors.length, 2, "two research items finished before the hang");

  const stopped = await cancelOsaRun({ repo_dir: repoDir, run_id: plan.run_id });
  assert.equal(stopped.status, "cancelled");
  assert.match(stopped.message, /call osa_spec again/);
  assert.ok(stopped.message.includes(plan.plan_sha256) && stopped.message.includes(plan.run_id), "osa_cancel gives the exact arguments");
  const after = await osaRunStatus({ repo_dir: repoDir, run_id: plan.run_id });
  assert.ok(!("refusal" in after));
  assert.equal(after.state, "cancelled");
  assert.match(after.message, /call osa_spec again/, "osa_status says the same");

  const researched: string[] = [];
  const second = realDeps(false);
  const secondModel = fakeModel({ prd: samplePrd({ risky: false }) });
  const again: OsaToolDeps = {
    pipeline: {
      ...(second.pipeline ?? {}),
      textCall: (provider, req, purpose) => {
        if (purpose.startsWith("research:")) researched.push(purpose.slice("research:".length));
        return secondModel.call(provider, req, purpose);
      },
    },
  };
  const carried = await startOsaSpec({ repo_dir: repoDir, run_id: plan.run_id, plan_sha256: plan.plan_sha256, decision: "go" }, again);
  assert.ok(!("refusal" in carried) && carried.status === "started", "the cancelled run is accepted again");
  assert.match(carried.message, /carried on/);
  const st = await awaitingGate(repoDir, plan.run_id);
  assert.ok(st.tldr !== null);
  assert.ok(researched.every((slug) => !survivors.includes(`${slug}.json`)), "no finished item was researched again");
  assert.equal(researched.length, 1, "only the item that had not finished reached a model");
  const names = await eventNames(repoDir, plan.run_id);
  assert.equal(names.filter((n) => n === "spec_written").length, 1, "the spec was written once");
  await readFile(`${repoDir}/.osa/runs/${plan.run_id}/mcp-result.cancelled.json`, "utf8");
  const done = await startOsaBuild({ repo_dir: repoDir, run_id: plan.run_id, spec_sha256: st.spec_sha256 as string, decision: "cancel", accept_risky_assumptions: false }, again);
  assert.ok(!("refusal" in done));
  await waitForJobs();
});

test("osa_spec still refuses a run that is final: a discarded plan, a cancel after the build began, a spec declined at the gate, and a 'cancel' decision on a cancelled run", async () => {
  const final = /already decided/;

  // a plan the person discarded
  const repoA = await tempGitRepo();
  const planA = await planOsaRun({ repo_dir: repoA, prompt: "make a word counter", files: [], answers: {} }, realDeps());
  const discarded = await startOsaSpec({ repo_dir: repoA, run_id: planA.run_id, plan_sha256: planA.plan_sha256, decision: "cancel" }, realDeps());
  assert.ok(!("refusal" in discarded) && discarded.status === "cancelled");
  const reuse = await startOsaSpec({ repo_dir: repoA, run_id: planA.run_id, plan_sha256: planA.plan_sha256, decision: "go" }, realDeps());
  assert.ok("refusal" in reuse && final.test(reuse.refusal), "a discarded plan stays discarded");

  // a run cancelled before its build: a 'cancel' decision does not revive it, and one cancelled after its build began is final
  const repoB = await tempGitRepo();
  const id = "88888888-8888-4888-8888-888888888888";
  const md = renderBabyPrd(samplePrd());
  const sha = sha256String(md);
  await mkdir(`${repoB}/runs/${id}`, { recursive: true });
  await mkdir(`${repoB}/.osa/runs/${id}`, { recursive: true });
  await writeFile(`${repoB}/runs/${id}/baby-prd.md`, md, "utf8");
  await writeFile(`${repoB}/.osa/runs/${id}/plan-request.json`, JSON.stringify({ prompt: "p", files: [], plan_sha256: sha, created_at: "t" }), "utf8");
  const line = (event: string): string => JSON.stringify({ schema_version: 1, at: "2026-01-01T00:00:00.000Z", run_id: id, event, data: {} }) + "\n";
  await writeFile(`${repoB}/.osa/runs/${id}/events.jsonl`, line("prd_locked") + line("research_item_done"), "utf8");
  await writeFile(`${repoB}/.osa/runs/${id}/mcp-result.json`, JSON.stringify({ finished_at: "t", report: null, error: null, cancelled: true }), "utf8");
  const reviveByCancel = await startOsaSpec({ repo_dir: repoB, run_id: id, plan_sha256: sha, decision: "cancel" }, realDeps());
  assert.ok("refusal" in reviveByCancel && final.test(reviveByCancel.refusal));
  await appendFile(`${repoB}/.osa/runs/${id}/events.jsonl`, line("build_started"), "utf8");
  const afterBuild = await startOsaSpec({ repo_dir: repoB, run_id: id, plan_sha256: sha, decision: "go" }, realDeps());
  assert.ok("refusal" in afterBuild && final.test(afterBuild.refusal), "a build that began cannot be carried on from the spec");
  const status = await osaRunStatus({ repo_dir: repoB, run_id: id });
  assert.ok(!("refusal" in status) && status.state === "cancelled");
  assert.doesNotMatch(status.message, /call osa_spec again/);

  // a spec the person declined at the gate ends the run with a report, not a cancel
  const repoC = await tempGitRepo();
  const depsC = realDeps(false);
  const planC = await planOsaRun({ repo_dir: repoC, prompt: "make a word counter", files: [], answers: {} }, depsC);
  await startOsaSpec({ repo_dir: repoC, run_id: planC.run_id, plan_sha256: planC.plan_sha256, decision: "go" }, depsC);
  const stC = await awaitingGate(repoC, planC.run_id);
  await startOsaBuild({ repo_dir: repoC, run_id: planC.run_id, spec_sha256: stC.spec_sha256 as string, decision: "cancel", accept_risky_assumptions: false }, depsC);
  await waitForJobs();
  const redo = await startOsaSpec({ repo_dir: repoC, run_id: planC.run_id, plan_sha256: planC.plan_sha256, decision: "go" }, depsC);
  assert.ok("refusal" in redo && final.test(redo.refusal), "a declined spec stays declined");
});

test("osa_cancel on a job stuck on something that is not a child process gives the repository back, and the stuck job cannot disturb a run started afterwards", async () => {
  const repoDir = await tempGitRepo();
  const id = "99999999-9999-4999-8999-999999999999";
  const md = renderBabyPrd(samplePrd());
  const sha = sha256String(md);
  await mkdir(`${repoDir}/runs/${id}`, { recursive: true });
  await mkdir(`${repoDir}/.osa/runs/${id}`, { recursive: true });
  await writeFile(`${repoDir}/runs/${id}/baby-prd.md`, md, "utf8");
  await writeFile(`${repoDir}/.osa/runs/${id}/plan-request.json`, JSON.stringify({ prompt: "p", files: [], plan_sha256: sha, created_at: "t" }), "utf8");
  await writeFile(`${repoDir}/.osa/runs/${id}/events.jsonl`, JSON.stringify({ schema_version: 1, at: "2026-01-01T00:00:00.000Z", run_id: id, event: "prd_locked", data: {} }) + "\n", "utf8");

  // A pipeline waiting on something no abort can interrupt (a hung network request, say): it only ends when released.
  let releaseFirst: () => void = () => undefined;
  const first: OsaToolDeps = { run: (() => new Promise<OsaRunReport>((resolve) => (releaseFirst = () => resolve({} as OsaRunReport)))) as never };
  const started = await startOsaSpec({ repo_dir: repoDir, run_id: id, plan_sha256: sha, decision: "go" }, first);
  assert.ok(!("refusal" in started));

  const began = Date.now();
  const stopped = await cancelOsaRun({ repo_dir: repoDir, run_id: id }, { waitMs: 300 });
  assert.ok(Date.now() - began < 5_000);
  assert.equal(stopped.status, "cancelled");
  assert.match(stopped.message, /repository is free/);
  assert.deepStrictEqual(runningJobs(), [], "the stuck job is off the table");
  const st = await osaRunStatus({ repo_dir: repoDir, run_id: id });
  assert.ok(!("refusal" in st) && st.state === "cancelled", "and the run reads as cancelled, not running");

  // a new job on the same run is accepted at once (the run was cancelled before its build)
  let releaseSecond: () => void = () => undefined;
  const second: OsaToolDeps = { run: (() => new Promise<OsaRunReport>((resolve) => (releaseSecond = () => resolve({} as OsaRunReport)))) as never };
  const carried = await startOsaSpec({ repo_dir: repoDir, run_id: id, plan_sha256: sha, decision: "go" }, second);
  assert.ok(!("refusal" in carried) && carried.status === "started");
  assert.deepStrictEqual(runningJobs(), [id]);

  // the abandoned job finally unwinds: it must not drop the new job, write a result over the new run, or answer its gate
  releaseFirst();
  await new Promise((r) => setTimeout(r, 300));
  assert.deepStrictEqual(runningJobs(), [id], "the new job is still the live one");
  await assert.rejects(readFile(`${repoDir}/.osa/runs/${id}/mcp-result.json`, "utf8"), "no result was written over the new run");

  releaseSecond();
  await waitForJobs();
});

test("a build interrupted inside phase 2 is carried on from phase 2: phase 1 is kept, the half-done phase 2 is folded back and redone, and the run finishes", async () => {
  const repoDir = await tempGitRepo();
  const git = (...args: string[]): string => execFileSync("git", args, { cwd: repoDir, encoding: "utf8" }).trim();
  const base = realDeps(false);
  const three = FAKE_SPEC_REPLY.replace("=== TOTAL_PHASES ===\n2\n", "=== TOTAL_PHASES ===\n3\n");
  assert.notEqual(three, FAKE_SPEC_REPLY, "the scripted spec now plans three phases");
  const model = fakeModel({ prd: samplePrd({ risky: false }), spec: three });
  const dispatched: number[] = [];
  let hangInPhase2 = true;
  // A build that "works" without a provider: each phase commits a file and writes the next phase's spec (the last writes BUILD_COMPLETE.md). The
  // first time phase 2 runs it commits half its work and then hangs, as a run lost to a restart would.
  const runDispatchFn = (async (rc: { spec_path: string; phase: number; is_final_phase: boolean }) => {
    dispatched.push(rc.phase);
    const dir = rc.spec_path.slice(0, rc.spec_path.lastIndexOf("/") + 1);
    await mkdir(`${repoDir}/${dir}`, { recursive: true });
    if (rc.phase === 2 && hangInPhase2) {
      await writeFile(`${repoDir}/work-phase2.txt`, "half of phase 2\n", "utf8");
      git("add", "-A");
      git("commit", "-q", "-m", "phase 2 turn 1 (interrupted)");
      return new Promise(() => undefined);
    }
    await writeFile(`${repoDir}/work-phase${String(rc.phase)}.txt`, `phase ${String(rc.phase)} done\n`, "utf8");
    await writeFile(rc.is_final_phase ? `${repoDir}/BUILD_COMPLETE.md` : `${repoDir}/${dir}PHASE_${String(rc.phase + 1)}_SPEC.md`, "x\n", "utf8");
    git("add", "-A");
    git("commit", "-q", "-m", `phase ${String(rc.phase)} work`);
    return { ok: true, exitCode: 0, turns: [], halt: null, problems: [], warnings: [] };
  }) as never;
  const deps: OsaToolDeps = { pipeline: { ...(base.pipeline ?? {}), textCall: model.call, drive: { runDispatchFn } } };

  const plan = await planOsaRun({ repo_dir: repoDir, prompt: "make a word counter", files: [], answers: {} }, deps);
  await startOsaSpec({ repo_dir: repoDir, run_id: plan.run_id, plan_sha256: plan.plan_sha256, decision: "go" }, deps);
  const gate = await awaitingGate(repoDir, plan.run_id);
  const approved = await startOsaBuild({ repo_dir: repoDir, run_id: plan.run_id, spec_sha256: gate.spec_sha256 as string, decision: "lock", accept_risky_assumptions: false }, deps);
  assert.ok(!("refusal" in approved) && approved.status === "started");
  for (let i = 0; i < 300 && dispatched.length < 2; i++) await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual(dispatched, [1, 2], "phase 1 finished and phase 2 began");
  assert.equal((await eventNames(repoDir, plan.run_id)).filter((n) => n === "step14_done").length, 1, "only phase 1 was closed out");

  forgetJobsAsIfRestarted();

  const lost = await osaRunStatus({ repo_dir: repoDir, run_id: plan.run_id });
  assert.ok(!("refusal" in lost));
  assert.equal(lost.state, "interrupted");
  assert.equal(lost.stage, "build");
  assert.match(lost.message, /after phase 1 of 3/);
  assert.match(lost.message, /call osa_build/);
  assert.equal(lost.spec_sha256, gate.spec_sha256);

  // an approved spec file edited after the approval blocks the carry-on; the later phases' specs the build added beside it do not
  const approvedSpec = `${repoDir}/runs/${plan.run_id}/spec/PHASE_1_SPEC.md`;
  const original = await readFile(approvedSpec, "utf8");
  assert.ok((await readdir(`${repoDir}/runs/${plan.run_id}/spec`)).includes("PHASE_2_SPEC.md"), "the build had added phase 2's spec beside the approved files");
  await appendFile(approvedSpec, "\n- changed after approval\n", "utf8");
  const tampered = await startOsaBuild({ repo_dir: repoDir, run_id: plan.run_id, spec_sha256: gate.spec_sha256 as string, decision: "lock", accept_risky_assumptions: false }, deps);
  assert.ok("refusal" in tampered && /spec_sha256 does not match/.test(tampered.refusal));
  await writeFile(approvedSpec, original, "utf8");

  hangInPhase2 = false;
  dispatched.length = 0;
  const carried = await startOsaBuild({ repo_dir: repoDir, run_id: plan.run_id, spec_sha256: gate.spec_sha256 as string, decision: "lock", accept_risky_assumptions: false }, deps);
  assert.ok(!("refusal" in carried) && carried.status === "started", JSON.stringify(carried));
  assert.match(carried.message, /phases 1 to 1 had finished and are kept/);
  await waitForJobs();

  assert.deepEqual(dispatched, [2, 3], "phase 1 was not built again; phases 2 and 3 were");
  const done = await osaRunStatus({ repo_dir: repoDir, run_id: plan.run_id });
  assert.ok(!("refusal" in done));
  assert.equal(done.state, "finished", done.message);
  const report = done.report as OsaRunReport;
  assert.equal(report.ok, true, JSON.stringify(report.problems));
  assert.ok(report.warnings.some((w) => /carried on from phase 2: phases 1 to 1 were already finished/.test(w) && /1 commit\(s\) from the interrupted attempt were folded back/.test(w)), JSON.stringify(report.warnings));
  assert.equal(report.build?.phases_run, 2, "this pass ran the two remaining phases");
  assert.ok(done.summary_markdown !== null, "the run summary was written");

  const subjects = git("log", "--format=%s").split("\n");
  assert.ok(!subjects.includes("phase 2 turn 1 (interrupted)"), "the interrupted phase's commit was folded into the retry's commit, not kept as it was");
  assert.ok(subjects.includes("phase 2 work") && subjects.includes("phase 3 work"));
  assert.equal(await readFile(`${repoDir}/work-phase2.txt`, "utf8"), "phase 2 done\n", "phase 2 was redone on top of what the interrupted attempt left");
  for (const p of [1, 2, 3]) assert.ok(subjects.some((s) => s.startsWith(`chore: step 14 handoff for phase ${String(p)} of OSA run`)), `phase ${String(p)} was closed out`);
  const names = await eventNames(repoDir, plan.run_id);
  assert.equal(names.filter((n) => n === "step14_done").length, 3, "one closing pass per phase, none repeated for phase 1");
});

test("a build whose phase 2 dispatch errors (D1_RUN_ERRORED) with phase 1 finished is resumable: osa_status offers it with its spec_sha256, osa_build carries it on from phase 2, and the errored result is kept as mcp-result.errored.json", async () => {
  const repoDir = await tempGitRepo();
  const git = (...args: string[]): string => execFileSync("git", args, { cwd: repoDir, encoding: "utf8" }).trim();
  const base = realDeps(false);
  const model = fakeModel({ prd: samplePrd({ risky: false }) });
  const dispatched: number[] = [];
  let errorInPhase2 = true;
  // A build that "works" without a provider, except phase 2's dispatch fails the first time: it returns ok:false, so the driver returns the
  // D1_RUN_ERRORED final state (it does not throw) and the pipeline records a report with ok:false, stage "build" and that final state.
  const runDispatchFn = (async (rc: { spec_path: string; phase: number; is_final_phase: boolean }) => {
    dispatched.push(rc.phase);
    const dir = rc.spec_path.slice(0, rc.spec_path.lastIndexOf("/") + 1);
    await mkdir(`${repoDir}/${dir}`, { recursive: true });
    if (rc.phase === 2 && errorInPhase2) return { ok: false, exitCode: 1, turns: [], halt: null, problems: ["phase 2 dispatch failed"], warnings: [] };
    await writeFile(`${repoDir}/work-phase${String(rc.phase)}.txt`, `phase ${String(rc.phase)} done\n`, "utf8");
    await writeFile(rc.is_final_phase ? `${repoDir}/BUILD_COMPLETE.md` : `${repoDir}/${dir}PHASE_${String(rc.phase + 1)}_SPEC.md`, "x\n", "utf8");
    git("add", "-A");
    git("commit", "-q", "-m", `phase ${String(rc.phase)} work`);
    return { ok: true, exitCode: 0, turns: [], halt: null, problems: [], warnings: [] };
  }) as never;
  const deps: OsaToolDeps = { pipeline: { ...(base.pipeline ?? {}), textCall: model.call, drive: { runDispatchFn } } };

  const plan = await planOsaRun({ repo_dir: repoDir, prompt: "make a word counter", files: [], answers: {} }, deps);
  await startOsaSpec({ repo_dir: repoDir, run_id: plan.run_id, plan_sha256: plan.plan_sha256, decision: "go" }, deps);
  const gate = await awaitingGate(repoDir, plan.run_id);
  const approved = await startOsaBuild({ repo_dir: repoDir, run_id: plan.run_id, spec_sha256: gate.spec_sha256 as string, decision: "lock", accept_risky_assumptions: false }, deps);
  assert.ok(!("refusal" in approved) && approved.status === "started");
  await waitForJobs();
  assert.deepEqual(dispatched, [1, 2], "phase 1 finished and phase 2 was dispatched and errored");

  // The run errored, not interrupted: its mcp-result.json carries a D1_RUN_ERRORED report, not a cancel and not a thrown error.
  const result = JSON.parse(await readFile(`${repoDir}/.osa/runs/${plan.run_id}/mcp-result.json`, "utf8")) as { cancelled: boolean; report: OsaRunReport };
  assert.equal(result.cancelled, false);
  assert.equal(result.report.ok, false);
  assert.equal(result.report.build?.final_state, "D1_RUN_ERRORED");

  // osa_status offers it as resumable: stopped at the build stage, with the spec hash to confirm and the carry-on wording.
  const errored = await osaRunStatus({ repo_dir: repoDir, run_id: plan.run_id });
  assert.ok(!("refusal" in errored));
  assert.equal(errored.state, "stopped");
  assert.equal(errored.stage, "build");
  assert.match(errored.message, /stopped with an error after phase 1 of 2/);
  assert.match(errored.message, /carried on/);
  assert.match(errored.message, /calling osa_build/);
  assert.equal(errored.spec_sha256, gate.spec_sha256, "osa_status gives the spec_sha256 to confirm the carry-on");

  // osa_build with that spec hash carries it on through the existing resume path, from phase 2; phase 1 is kept.
  errorInPhase2 = false;
  dispatched.length = 0;
  const carried = await startOsaBuild({ repo_dir: repoDir, run_id: plan.run_id, spec_sha256: gate.spec_sha256 as string, decision: "lock", accept_risky_assumptions: false }, deps);
  assert.ok(!("refusal" in carried) && carried.status === "started", JSON.stringify(carried));
  assert.match(carried.message, /phases 1 to 1 had finished and are kept/);
  // The consumed errored result is preserved under a new name, so the carried-on run no longer reads as stopped.
  await readFile(`${repoDir}/.osa/runs/${plan.run_id}/mcp-result.errored.json`, "utf8");
  await waitForJobs();

  assert.deepEqual(dispatched, [2], "phase 1 was not built again; only phase 2 was redone");
  const done = await osaRunStatus({ repo_dir: repoDir, run_id: plan.run_id });
  assert.ok(!("refusal" in done));
  assert.equal(done.state, "finished", done.message);
  const report = done.report as OsaRunReport;
  assert.equal(report.ok, true, JSON.stringify(report.problems));
  assert.ok(report.warnings.some((w) => /carried on from phase 2/.test(w)), JSON.stringify(report.warnings));
  assert.equal(await readFile(`${repoDir}/work-phase1.txt`, "utf8"), "phase 1 done\n", "phase 1's work was kept across the errored-build carry-on");
  const names = await eventNames(repoDir, plan.run_id);
  assert.equal(names.filter((n) => n === "run_resumed").length, 1, "the carry-on went through the resume path, once");
});

/** A fake phase dispatcher that commits each phase's work, like the real one; used by the feature E tests. */
function committingDispatcher(repoDir: string, dispatched: number[]): never {
  const git = (...args: string[]): string => execFileSync("git", args, { cwd: repoDir, encoding: "utf8" }).trim();
  return (async (rc: { spec_path: string; phase: number; is_final_phase: boolean }) => {
    dispatched.push(rc.phase);
    const dir = rc.spec_path.slice(0, rc.spec_path.lastIndexOf("/") + 1);
    await mkdir(`${repoDir}/${dir}`, { recursive: true });
    await writeFile(`${repoDir}/work-phase${String(rc.phase)}.txt`, `phase ${String(rc.phase)} done\n`, "utf8");
    await writeFile(rc.is_final_phase ? `${repoDir}/BUILD_COMPLETE.md` : `${repoDir}/${dir}PHASE_${String(rc.phase + 1)}_SPEC.md`, "x\n", "utf8");
    git("add", "-A");
    git("commit", "-q", "-m", `phase ${String(rc.phase)} work`);
    return { ok: true, exitCode: 0, turns: [], halt: null, problems: [], warnings: [] };
  }) as never;
}

test("feature E: stop_after_phase=1 pauses a two-phase build after phase 1: osa_status shows paused with the spec_sha256, and osa_build resumes at phase 2 and finishes", async () => {
  const repoDir = await tempGitRepo();
  const base = realDeps(false);
  const model = fakeModel({ prd: samplePrd({ risky: false }) });
  const dispatched: number[] = [];
  const deps: OsaToolDeps = { pipeline: { ...(base.pipeline ?? {}), textCall: model.call, drive: { runDispatchFn: committingDispatcher(repoDir, dispatched) } } };

  const plan = await planOsaRun({ repo_dir: repoDir, prompt: "make a word counter", files: [], answers: {} }, deps);
  await startOsaSpec({ repo_dir: repoDir, run_id: plan.run_id, plan_sha256: plan.plan_sha256, decision: "go" }, deps);
  const gate = await awaitingGate(repoDir, plan.run_id);
  const approved = await startOsaBuild({ repo_dir: repoDir, run_id: plan.run_id, spec_sha256: gate.spec_sha256 as string, decision: "lock", accept_risky_assumptions: false, stop_after_phase: 1 }, deps);
  assert.ok(!("refusal" in approved) && approved.status === "started", JSON.stringify(approved));
  await waitForJobs();
  assert.deepEqual(dispatched, [1], "only phase 1 was built before the pause");

  const paused = await osaRunStatus({ repo_dir: repoDir, run_id: plan.run_id });
  assert.ok(!("refusal" in paused));
  assert.equal(paused.state, "paused");
  assert.equal(paused.stage, "build");
  assert.match(paused.message, /paused after phase 1 of 2/);
  assert.match(paused.message, /resume at phase 2/);
  assert.equal(paused.spec_sha256, gate.spec_sha256, "osa_status gives the spec_sha256 to approve the next phase");
  assert.equal((paused.report as OsaRunReport).paused_after_phase, 1);
  assert.equal((paused.report as OsaRunReport).agents?.application ?? null, null, "a paused build is not exercised by the application check");
  assert.equal((await eventNames(repoDir, plan.run_id)).filter((n) => n === "build_paused").length, 1);
  assert.equal((paused.report as OsaRunReport).stage, "build", "a paused build's report is at the build stage, not done");
  assert.equal((await eventNames(repoDir, plan.run_id)).filter((n) => n === "step14_done").length, 1, "phase 1's review and notes ran before the pause, and nothing after it");
  await assert.rejects(readFile(`${repoDir}/BUILD_COMPLETE.md`, "utf8"), "a build paused after phase 1 has not completed");
  assert.ok(!(await eventNames(repoDir, plan.run_id)).includes("memory_written"), "a deliberate pause is not written to project memory as a stopped run");

  // Approving again, with no stop_after_phase, resumes at phase 2, keeps phase 1 and runs to the end.
  dispatched.length = 0;
  const resumed = await startOsaBuild({ repo_dir: repoDir, run_id: plan.run_id, spec_sha256: gate.spec_sha256 as string, decision: "lock", accept_risky_assumptions: false }, deps);
  assert.ok(!("refusal" in resumed) && resumed.status === "started", JSON.stringify(resumed));
  assert.match(resumed.message, /paused build is resumed: phases 1 to 1 had finished and are kept, and it carries on from phase 2/);
  assert.doesNotMatch(resumed.message, /folded back|redone/, "nothing is folded back or redone when a paused build is resumed");
  await readFile(`${repoDir}/.osa/runs/${plan.run_id}/mcp-result.paused.json`, "utf8");
  await waitForJobs();
  assert.deepEqual(dispatched, [2], "phase 1 was not built again");
  const done = await osaRunStatus({ repo_dir: repoDir, run_id: plan.run_id });
  assert.ok(!("refusal" in done));
  assert.equal(done.state, "finished", done.message);
  assert.equal(await readFile(`${repoDir}/work-phase1.txt`, "utf8"), "phase 1 done\n");
  assert.ok((await eventNames(repoDir, plan.run_id)).includes("memory_written"), "the finished run IS written to memory (so the absence at the pause means something)");
});

test("feature E: a paused build refuses a wrong spec_sha256 and builds nothing, and a paused result marked cancelled is no longer offered as paused", async () => {
  const repoDir = await tempGitRepo();
  const base = realDeps(false);
  const model = fakeModel({ prd: samplePrd({ risky: false }) });
  const dispatched: number[] = [];
  const deps: OsaToolDeps = { pipeline: { ...(base.pipeline ?? {}), textCall: model.call, drive: { runDispatchFn: committingDispatcher(repoDir, dispatched) } } };
  const plan = await planOsaRun({ repo_dir: repoDir, prompt: "make a word counter", files: [], answers: {} }, deps);
  await startOsaSpec({ repo_dir: repoDir, run_id: plan.run_id, plan_sha256: plan.plan_sha256, decision: "go" }, deps);
  const gate = await awaitingGate(repoDir, plan.run_id);
  await startOsaBuild({ repo_dir: repoDir, run_id: plan.run_id, spec_sha256: gate.spec_sha256 as string, decision: "lock", accept_risky_assumptions: false, stop_after_phase: 1 }, deps);
  await waitForJobs();

  const wrong = await startOsaBuild({ repo_dir: repoDir, run_id: plan.run_id, spec_sha256: "0".repeat(64), decision: "lock", accept_risky_assumptions: false }, deps);
  assert.ok("refusal" in wrong && /spec_sha256 does not match/.test(wrong.refusal));
  assert.deepEqual(dispatched, [1], "the refused call built nothing");

  const resultPath = `${repoDir}/.osa/runs/${plan.run_id}/mcp-result.json`;
  const result = JSON.parse(await readFile(resultPath, "utf8")) as Record<string, unknown>;
  await writeFile(resultPath, JSON.stringify({ ...result, cancelled: true }), "utf8");
  const st = await osaRunStatus({ repo_dir: repoDir, run_id: plan.run_id });
  assert.ok(!("refusal" in st));
  assert.notEqual(st.state, "paused");
  const refused = await startOsaBuild({ repo_dir: repoDir, run_id: plan.run_id, spec_sha256: gate.spec_sha256 as string, decision: "lock", accept_risky_assumptions: false }, deps);
  assert.ok("refusal" in refused && /No spec is waiting/.test(refused.refusal));
});

test("feature C: osa_spec on a run that already has a complete matching spec reuses it: spec_reused is true, research and spec are not written again, and osa_status shows the reuse; a first osa_spec reports spec_reused false", async () => {
  const repoDir = await tempGitRepo();
  const deps = realDeps(true);
  const plan = await planOsaRun({ repo_dir: repoDir, prompt: "make a word counter", files: [], answers: {} }, deps);
  const first = await startOsaSpec({ repo_dir: repoDir, run_id: plan.run_id, plan_sha256: plan.plan_sha256, decision: "go" }, deps);
  assert.ok(!("refusal" in first));
  assert.equal(first.spec_reused, false, "a first spec is written, not reused");
  const gate = await awaitingGate(repoDir, plan.run_id);
  const writtenBefore = (await eventNames(repoDir, plan.run_id)).filter((n) => n === "spec_written").length;
  assert.equal(writtenBefore, 1);

  // The server is lost before the person decides; the person (or the assistant) calls osa_spec again on the same plan.
  forgetJobsAsIfRestarted();
  const again = await startOsaSpec({ repo_dir: repoDir, run_id: plan.run_id, plan_sha256: plan.plan_sha256, decision: "go" }, deps);
  assert.ok(!("refusal" in again), JSON.stringify(again));
  assert.equal(again.spec_reused, true, "the existing matching spec is reused");
  assert.match(again.message, /reused/);
  const regate = await awaitingGate(repoDir, plan.run_id);
  assert.equal(regate.spec_sha256, gate.spec_sha256, "the reused spec is the one the person was shown");
  const names = await eventNames(repoDir, plan.run_id);
  assert.equal(names.filter((n) => n === "spec_written").length, 1, "the spec was not written a second time");
  assert.ok(names.includes("spec_reused"));
  assert.ok(regate.recent_events.some((e) => e.event === "spec_reused") || names.includes("spec_reused"), "the reuse is visible in the run's event stream");

  await startOsaBuild({ repo_dir: repoDir, run_id: plan.run_id, spec_sha256: regate.spec_sha256 as string, decision: "cancel", accept_risky_assumptions: false });
  await waitForJobs();
});

test("a build the pipeline THROWS on during phase 2 (no report, an error message; the AC3 artifacts_read refusal ends a run this way) with phase 1 finished is offered for resume: partial phase 2 work is folded back and kept, phase 2 is redone, and the run finishes", async () => {
  const repoDir = await tempGitRepo();
  const git = (...args: string[]): string => execFileSync("git", args, { cwd: repoDir, encoding: "utf8" }).trim();
  const base = realDeps(false);
  const model = fakeModel({ prd: samplePrd({ risky: false }) });
  const dispatched: number[] = [];
  let throwInPhase2 = true;
  const runDispatchFn = (async (rc: { spec_path: string; phase: number; is_final_phase: boolean }) => {
    dispatched.push(rc.phase);
    const dir = rc.spec_path.slice(0, rc.spec_path.lastIndexOf("/") + 1);
    await mkdir(`${repoDir}/${dir}`, { recursive: true });
    if (rc.phase === 2 && throwInPhase2) {
      await writeFile(`${repoDir}/partial-phase2.txt`, "partial phase 2 work\n", "utf8");
      git("add", "-A");
      git("commit", "-q", "-m", "phase 2 partial work");
      throw new Error("This turn's reconciled artifacts_read never references 1 required loopr artifact path(s)");
    }
    await writeFile(`${repoDir}/work-phase${String(rc.phase)}.txt`, `phase ${String(rc.phase)} done\n`, "utf8");
    await writeFile(rc.is_final_phase ? `${repoDir}/BUILD_COMPLETE.md` : `${repoDir}/${dir}PHASE_${String(rc.phase + 1)}_SPEC.md`, "x\n", "utf8");
    git("add", "-A");
    git("commit", "-q", "-m", `phase ${String(rc.phase)} work`);
    return { ok: true, exitCode: 0, turns: [], halt: null, problems: [], warnings: [] };
  }) as never;
  const deps: OsaToolDeps = { pipeline: { ...(base.pipeline ?? {}), textCall: model.call, drive: { runDispatchFn } } };

  const plan = await planOsaRun({ repo_dir: repoDir, prompt: "make a word counter", files: [], answers: {} }, deps);
  await startOsaSpec({ repo_dir: repoDir, run_id: plan.run_id, plan_sha256: plan.plan_sha256, decision: "go" }, deps);
  const gate = await awaitingGate(repoDir, plan.run_id);
  const approved = await startOsaBuild({ repo_dir: repoDir, run_id: plan.run_id, spec_sha256: gate.spec_sha256 as string, decision: "lock", accept_risky_assumptions: false }, deps);
  assert.ok(!("refusal" in approved) && approved.status === "started");
  await waitForJobs();
  assert.deepEqual(dispatched, [1, 2]);

  // A thrown error leaves a result with an error message and NO report.
  const result = JSON.parse(await readFile(`${repoDir}/.osa/runs/${plan.run_id}/mcp-result.json`, "utf8")) as { cancelled: boolean; report: unknown; error: string | null };
  assert.equal(result.cancelled, false);
  assert.equal(result.report, null);
  assert.match(result.error ?? "", /artifacts_read never references/);

  const st = await osaRunStatus({ repo_dir: repoDir, run_id: plan.run_id });
  assert.ok(!("refusal" in st));
  assert.equal(st.state, "stopped");
  assert.equal(st.stage, "build");
  assert.equal(st.spec_sha256, gate.spec_sha256, "a build that threw after phase 1 is offered for resume with its spec_sha256");
  assert.match(st.message, /stopped with an error after phase 1 of 2/);
  assert.match(st.message, /artifacts_read never references/, "the thrown error is shown, since there is no report to carry it");
  assert.match(st.message, /calling osa_build/);

  throwInPhase2 = false;
  dispatched.length = 0;
  const carried = await startOsaBuild({ repo_dir: repoDir, run_id: plan.run_id, spec_sha256: gate.spec_sha256 as string, decision: "lock", accept_risky_assumptions: false }, deps);
  assert.ok(!("refusal" in carried) && carried.status === "started", JSON.stringify(carried));
  assert.match(carried.message, /phases 1 to 1 had finished and are kept/);
  await readFile(`${repoDir}/.osa/runs/${plan.run_id}/mcp-result.errored.json`, "utf8");
  await waitForJobs();
  assert.deepEqual(dispatched, [2], "phase 1 was not built again; only phase 2 was redone");
  const done = await osaRunStatus({ repo_dir: repoDir, run_id: plan.run_id });
  assert.ok(!("refusal" in done));
  assert.equal(done.state, "finished", done.message);
  assert.equal(await readFile(`${repoDir}/work-phase1.txt`, "utf8"), "phase 1 done\n");
  assert.equal(await readFile(`${repoDir}/partial-phase2.txt`, "utf8"), "partial phase 2 work\n", "the work phase 2 had committed before the throw was kept");
});

test("a spec-stage failure that threw (no build begun) is NOT offered for resume as an errored build", async () => {
  const repoDir = await tempGitRepo();
  const base = realDeps(false);
  const model = fakeModel({ prd: samplePrd({ risky: false }) });
  const runDispatchFn = (async () => ({ ok: true, exitCode: 0, turns: [], halt: null, problems: [], warnings: [] })) as never;
  const deps: OsaToolDeps = { pipeline: { ...(base.pipeline ?? {}), textCall: model.call, drive: { runDispatchFn } } };
  const plan = await planOsaRun({ repo_dir: repoDir, prompt: "make a word counter", files: [], answers: {} }, deps);
  // The result of a run that threw before any build: an error, no report, no build_started event.
  await mkdir(`${repoDir}/.osa/runs/${plan.run_id}`, { recursive: true });
  await writeFile(`${repoDir}/.osa/runs/${plan.run_id}/mcp-result.json`, JSON.stringify({ finished_at: new Date().toISOString(), report: null, error: "research blew up", cancelled: false }) + "\n", "utf8");
  const st = await osaRunStatus({ repo_dir: repoDir, run_id: plan.run_id });
  assert.ok(!("refusal" in st));
  assert.equal(st.spec_sha256, null, "no resume is offered for a run whose build never began");
});

test("an errored build with NO finished phase (phase 1 itself errored) is offered for resume: its committed work is folded back and kept, phase 1 is redone, and the run finishes", async () => {
  const repoDir = await tempGitRepo();
  const git = (...args: string[]): string => execFileSync("git", args, { cwd: repoDir, encoding: "utf8" }).trim();
  const base = realDeps(false);
  const model = fakeModel({ prd: samplePrd({ risky: false }) });
  const dispatched: number[] = [];
  let failPhase1 = true;
  // Phase 1 commits some work and then its dispatch fails (as the real run did): D1_RUN_ERRORED with no phase finished, but work on the branch.
  const runDispatchFn = (async (rc: { spec_path: string; phase: number; is_final_phase: boolean }) => {
    dispatched.push(rc.phase);
    const dir = rc.spec_path.slice(0, rc.spec_path.lastIndexOf("/") + 1);
    await mkdir(`${repoDir}/${dir}`, { recursive: true });
    if (rc.phase === 1 && failPhase1) {
      await writeFile(`${repoDir}/partial-phase1.txt`, "partial phase 1 work\n", "utf8");
      git("add", "-A");
      git("commit", "-q", "-m", "phase 1 partial work");
      return { ok: false, exitCode: 1, turns: [], halt: null, problems: ["phase 1 dispatch failed"], warnings: [] };
    }
    await writeFile(`${repoDir}/work-phase${String(rc.phase)}.txt`, `phase ${String(rc.phase)} done\n`, "utf8");
    await writeFile(rc.is_final_phase ? `${repoDir}/BUILD_COMPLETE.md` : `${repoDir}/${dir}PHASE_${String(rc.phase + 1)}_SPEC.md`, "x\n", "utf8");
    git("add", "-A");
    git("commit", "-q", "-m", `phase ${String(rc.phase)} work`);
    return { ok: true, exitCode: 0, turns: [], halt: null, problems: [], warnings: [] };
  }) as never;
  const deps: OsaToolDeps = { pipeline: { ...(base.pipeline ?? {}), textCall: model.call, drive: { runDispatchFn } } };

  const plan = await planOsaRun({ repo_dir: repoDir, prompt: "make a word counter", files: [], answers: {} }, deps);
  await startOsaSpec({ repo_dir: repoDir, run_id: plan.run_id, plan_sha256: plan.plan_sha256, decision: "go" }, deps);
  const gate = await awaitingGate(repoDir, plan.run_id);
  const approved = await startOsaBuild({ repo_dir: repoDir, run_id: plan.run_id, spec_sha256: gate.spec_sha256 as string, decision: "lock", accept_risky_assumptions: false }, deps);
  assert.ok(!("refusal" in approved) && approved.status === "started");
  await waitForJobs();
  assert.deepEqual(dispatched, [1], "the build errored on phase 1");

  const st = await osaRunStatus({ repo_dir: repoDir, run_id: plan.run_id });
  assert.ok(!("refusal" in st));
  assert.equal(st.state, "stopped");
  assert.equal(st.stage, "build");
  assert.equal(st.spec_sha256, gate.spec_sha256, "a build whose phase 1 errored is offered for resume with its spec_sha256");
  assert.match(st.message, /during phase 1/);
  assert.match(st.message, /no phase had finished/);
  assert.match(st.message, /calling osa_build/);

  failPhase1 = false;
  dispatched.length = 0;
  const carried = await startOsaBuild({ repo_dir: repoDir, run_id: plan.run_id, spec_sha256: gate.spec_sha256 as string, decision: "lock", accept_risky_assumptions: false }, deps);
  assert.ok(!("refusal" in carried) && carried.status === "started", JSON.stringify(carried));
  assert.match(carried.message, /no phase had finished, so it restarts from phase 1/);
  await readFile(`${repoDir}/.osa/runs/${plan.run_id}/mcp-result.errored.json`, "utf8");
  await waitForJobs();
  assert.deepEqual(dispatched, [1, 2], "phase 1 was redone and phase 2 followed");
  const done = await osaRunStatus({ repo_dir: repoDir, run_id: plan.run_id });
  assert.ok(!("refusal" in done));
  assert.equal(done.state, "finished", done.message);
  assert.equal(await readFile(`${repoDir}/partial-phase1.txt`, "utf8"), "partial phase 1 work\n", "the work phase 1 had committed before it errored was kept, not lost");
});

test("a build stopped with osa_cancel stays final and is never offered for errored resume: osa_status reports cancelled and osa_build refuses (AC5)", async () => {
  const repoDir = await tempGitRepo();
  const git = (...args: string[]): string => execFileSync("git", args, { cwd: repoDir, encoding: "utf8" }).trim();
  const base = realDeps(false);
  const model = fakeModel({ prd: samplePrd({ risky: false }) });
  const dispatched: number[] = [];
  // phase 1 finishes and commits; phase 2 hangs as a stuck agent would, so the run can be cancelled mid-build.
  const runDispatchFn = (async (rc: { spec_path: string; phase: number; is_final_phase: boolean }) => {
    dispatched.push(rc.phase);
    const dir = rc.spec_path.slice(0, rc.spec_path.lastIndexOf("/") + 1);
    await mkdir(`${repoDir}/${dir}`, { recursive: true });
    if (rc.phase === 2) return new Promise(() => undefined);
    await writeFile(`${repoDir}/work-phase${String(rc.phase)}.txt`, `phase ${String(rc.phase)} done\n`, "utf8");
    await writeFile(`${repoDir}/${dir}PHASE_${String(rc.phase + 1)}_SPEC.md`, "x\n", "utf8");
    git("add", "-A");
    git("commit", "-q", "-m", `phase ${String(rc.phase)} work`);
    return { ok: true, exitCode: 0, turns: [], halt: null, problems: [], warnings: [] };
  }) as never;
  const deps: OsaToolDeps = { pipeline: { ...(base.pipeline ?? {}), textCall: model.call, drive: { runDispatchFn } } };

  const plan = await planOsaRun({ repo_dir: repoDir, prompt: "make a word counter", files: [], answers: {} }, deps);
  await startOsaSpec({ repo_dir: repoDir, run_id: plan.run_id, plan_sha256: plan.plan_sha256, decision: "go" }, deps);
  const gate = await awaitingGate(repoDir, plan.run_id);
  const approved = await startOsaBuild({ repo_dir: repoDir, run_id: plan.run_id, spec_sha256: gate.spec_sha256 as string, decision: "lock", accept_risky_assumptions: false }, deps);
  assert.ok(!("refusal" in approved) && approved.status === "started");
  for (let i = 0; i < 300 && dispatched.length < 2; i++) await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual(dispatched, [1, 2], "phase 1 finished and phase 2 is running (hung)");

  const stopped = await cancelOsaRun({ repo_dir: repoDir, run_id: plan.run_id }, { waitMs: 300 });
  assert.equal(stopped.status, "cancelled");

  const st = await osaRunStatus({ repo_dir: repoDir, run_id: plan.run_id });
  assert.ok(!("refusal" in st));
  assert.equal(st.state, "cancelled", "a cancelled build stays final; it is never reclassified as errored-resumable");
  assert.equal(st.spec_sha256, null);
  assert.doesNotMatch(st.message, /carried on/);

  const refused = await startOsaBuild({ repo_dir: repoDir, run_id: plan.run_id, spec_sha256: gate.spec_sha256 as string, decision: "lock", accept_risky_assumptions: false }, deps);
  assert.ok("refusal" in refused && /No spec is waiting/.test(refused.refusal), "a cancelled build cannot be carried on through osa_build");
});

test("only one run per repository at a time; a second must wait", async () => {
  const repoDir = await tempGitRepo();
  let release: () => void = () => undefined;
  const gate = new Promise<void>((r) => (release = r));
  // a pipeline that waits on the gate (the plans are written directly below)
  const fakeRun = async (_opts: unknown, d: { runId?: string }): Promise<OsaRunReport> => {
    const runId = d.runId ?? "22222222-2222-4222-8222-222222222222";
    const report = { schema_version: 1, generated_at: "t", run_id: runId, ok: true, exit_code: 0, stage: "spec", lock: "locked", prd_path: null, prd_sha256: null, assumptions: { risky: 0, safe: 1 }, research: null, spec: null, build: null, agents: null, summary_path: null, warnings: [], problems: [] } as unknown as OsaRunReport;
    await gate;
    return report;
  };
  const a = "44444444-4444-4444-8444-444444444444";
  const b = "55555555-5555-4555-8555-555555555555";
  const md = renderBabyPrd(samplePrd());
  const sha = sha256String(md);
  for (const id of [a, b]) {
    await mkdir(`${repoDir}/runs/${id}`, { recursive: true });
    await mkdir(`${repoDir}/.osa/runs/${id}`, { recursive: true });
    await writeFile(`${repoDir}/runs/${id}/baby-prd.md`, md, "utf8");
    await writeFile(`${repoDir}/.osa/runs/${id}/plan-request.json`, JSON.stringify({ prompt: "p", files: [], plan_sha256: sha, created_at: "t" }), "utf8");
  }
  const deps: OsaToolDeps = { run: ((o: never, d: never) => fakeRun(o, d as { runId?: string })) as never };
  const first = await startOsaSpec({ repo_dir: repoDir, run_id: a, plan_sha256: sha, decision: "go" }, deps);
  assert.ok(!("refusal" in first) && first.status === "started");
  const second = await startOsaSpec({ repo_dir: repoDir, run_id: b, plan_sha256: sha, decision: "go" }, deps);
  assert.ok("refusal" in second && /still working in this repository/.test(second.refusal));
  release();
  await waitForJobs();
  const third = await startOsaSpec({ repo_dir: repoDir, run_id: b, plan_sha256: sha, decision: "go" }, deps);
  assert.ok(!("refusal" in third), "once the first has ended, the next may start");
  await waitForJobs();
});

test("osa_status: a run that locked but has no result and no live job (server restarted) is 'interrupted'; no run at all is a clear refusal", async () => {
  const repoDir = await tempGitRepo();
  const none = await osaRunStatus({ repo_dir: repoDir });
  assert.ok("refusal" in none && /No OSA run found/.test(none.refusal));
  const id = "66666666-6666-4666-8666-666666666666";
  await mkdir(`${repoDir}/.osa/runs/${id}`, { recursive: true });
  const line = (event: string) => JSON.stringify({ schema_version: 1, at: "2026-01-01T00:00:00.000Z", run_id: id, event, data: {} }) + "\n";
  await writeFile(`${repoDir}/.osa/runs/${id}/events.jsonl`, line("run_started") + line("assumptions_generated") + line("prd_locked") + line("research_item_done"), "utf8");
  const st = await osaRunStatus({ repo_dir: repoDir, run_id: id });
  assert.ok(!("refusal" in st));
  assert.equal(st.state, "interrupted");
  assert.equal(st.stage, "research");
  assert.match(st.message, /start again with osa_plan/);
  assert.equal(st.recent_events.at(-1)?.event, "research_item_done");
});

test("the tools are registered on the server with the descriptions that tell the assistant to ask the person first", () => {
  const server = buildMcpServer() as unknown as { _registeredTools: Record<string, { description?: string }> };
  const tools = server._registeredTools;
  assert.match(tools["osa_plan"]?.description ?? "", /show the person the plan/i);
  assert.match(tools["osa_plan"]?.description ?? "", /NOTHING is built or locked/);
  assert.match(tools["osa_plan"]?.description ?? "", /recommended questions/);
  assert.match(tools["osa_spec"]?.description ?? "", /start research and spec in the background/);
  assert.match(tools["osa_spec"]?.description ?? "", /after the person has seen the plan/i);
  assert.match(tools["osa_build"]?.description ?? "", /Only after osa_status shows awaiting_confirmation/);
  assert.match(tools["osa_build"]?.description ?? "", /accept_risky_assumptions/);
  assert.match(tools["osa_build"]?.description ?? "", /never set accept_risky_assumptions yourself/i);
  assert.match(tools["osa_build"]?.description ?? "", /spec_sha256/);
  assert.match(tools["osa_status"]?.description ?? "", /awaiting_confirmation/);
});

test("the build and status descriptions tell the assistant about the per-item assumption inputs, stop_after_phase, resuming an errored build and the paused state", () => {
  const server = buildMcpServer() as unknown as { _registeredTools: Record<string, { description?: string }> };
  const build = server._registeredTools["osa_build"]?.description ?? "";
  assert.match(build, /accepted_assumptions/);
  assert.match(build, /assumption_corrections/);
  assert.match(build, /stop_after_phase/);
  assert.match(build, /stopped with an error/i, "errored-build resume is described");
  assert.match(build, /never set accept_risky_assumptions yourself/i, "the safety rule is kept");
  assert.match(server._registeredTools["osa_status"]?.description ?? "", /paused/);
});

test("osa_plan returns scope, recommended_questions, and defaulted_assumptions; safe_assumptions excludes defaulted", async () => {
  const repoDir = await tempGitRepo();
  const plan = await planOsaRun({ repo_dir: repoDir, prompt: "make a word counter", files: [], answers: {} }, realDeps());
  assert.match(plan.scope, /^(narrow|broad)$/);
  assert.ok(Array.isArray(plan.recommended_questions));
  assert.ok(Array.isArray(plan.defaulted_assumptions));
  assert.ok(Array.isArray(plan.safe_assumptions));
  // safe_assumptions should exclude defaulted ones
  const allDefaultedTexts = new Set(plan.defaulted_assumptions);
  for (const safe of plan.safe_assumptions) {
    assert.ok(!allDefaultedTexts.has(safe), `safe assumption should not be a defaulted one: ${safe}`);
  }
  const markdown = await readFile(`${repoDir}/runs/${plan.run_id}/baby-prd.md`, "utf8");
  const prd = parseBabyPrd(markdown);
  assert.equal(prd.scope, plan.scope);
  assert.deepEqual(prd.recommendedQuestions, plan.recommended_questions);
});

test("osa_plan: answers reach run() and are persisted in plan-request.json", async () => {
  const repoDir = await tempGitRepo();
  const answers = { "Why?": "Because", "What?": "Everything" };
  const plan = await planOsaRun({ repo_dir: repoDir, prompt: "make a word counter", files: [], answers }, realDeps());
  const requestFile = await readFile(`${repoDir}/.osa/runs/${plan.run_id}/plan-request.json`, "utf8");
  const request = JSON.parse(requestFile);
  assert.deepEqual(request.answers, answers);
});

test("osa_spec refuses on wrong plan_sha256, on unknown run, and while another job runs", async () => {
  const repoDir = await tempGitRepo();
  const deps = realDeps(false);
  const plan = await planOsaRun({ repo_dir: repoDir, prompt: "make a word counter", files: [], answers: {} }, deps);

  const unknown = await startOsaSpec({ repo_dir: repoDir, run_id: "11111111-1111-4111-8111-111111111111", plan_sha256: plan.plan_sha256, decision: "go" }, deps);
  assert.ok("refusal" in unknown && /no plan/.test(unknown.refusal));

  const wrong = await startOsaSpec({ repo_dir: repoDir, run_id: plan.run_id, plan_sha256: "0".repeat(64), decision: "go" }, deps);
  assert.ok("refusal" in wrong && /does not match/.test(wrong.refusal));

  // Start a job and try to start another
  const first = await startOsaSpec({ repo_dir: repoDir, run_id: plan.run_id, plan_sha256: plan.plan_sha256, decision: "go" }, deps);
  assert.ok(!("refusal" in first) && first.status === "started");
  const second = await startOsaSpec({ repo_dir: repoDir, run_id: plan.run_id, plan_sha256: plan.plan_sha256, decision: "go" }, deps);
  assert.ok("refusal" in second && /already waiting/.test(second.refusal));
  // The job now waits at the post-spec gate for the person; decline there so it can end.
  const st = await awaitingGate(repoDir, plan.run_id);
  const declined = await startOsaBuild({ repo_dir: repoDir, run_id: plan.run_id, spec_sha256: st.spec_sha256 as string, decision: "cancel", accept_risky_assumptions: false });
  assert.ok(!("refusal" in declined) && declined.status === "cancelled");
  await waitForJobs();
});

test("osa_spec 'cancel' discards the plan without building", async () => {
  const repoDir = await tempGitRepo();
  const deps = realDeps(false);
  const plan = await planOsaRun({ repo_dir: repoDir, prompt: "make a word counter", files: [], answers: {} }, deps);
  const cancelled = await startOsaSpec({ repo_dir: repoDir, run_id: plan.run_id, plan_sha256: plan.plan_sha256, decision: "cancel" }, deps);
  assert.ok(!("refusal" in cancelled) && cancelled.status === "cancelled");
  const st = await osaRunStatus({ repo_dir: repoDir, run_id: plan.run_id });
  assert.ok(!("refusal" in st) && st.state === "cancelled");
});

test("osa_cancel: a stuck run's child process is killed, the job ends, and osa_status reports cancelled (not stopped with an error)", async () => {
  const repoDir = await tempGitRepo();
  const id = "77777777-7777-4777-8777-777777777777";
  const md = renderBabyPrd(samplePrd());
  const sha = sha256String(md);
  await mkdir(`${repoDir}/runs/${id}`, { recursive: true });
  await mkdir(`${repoDir}/.osa/runs/${id}`, { recursive: true });
  await writeFile(`${repoDir}/runs/${id}/baby-prd.md`, md, "utf8");
  await writeFile(`${repoDir}/.osa/runs/${id}/plan-request.json`, JSON.stringify({ prompt: "p", files: [], plan_sha256: sha, created_at: "t" }), "utf8");
  await writeFile(`${repoDir}/.osa/runs/${id}/events.jsonl`, JSON.stringify({ schema_version: 1, at: "2026-01-01T00:00:00.000Z", run_id: id, event: "prd_locked", data: {} }) + "\n", "utf8");

  let childResult: { exitCode: number | null } | null = null;
  // A pipeline stuck in a long agent call: it starts a child that would run for a minute, then reports whatever the killed child gave back.
  const stuckRun = async (): Promise<OsaRunReport> => {
    childResult = await runProcess({ command: process.execPath, args: ["-e", "setTimeout(() => undefined, 60000)"], cwd: repoDir, timeoutMs: 120_000 });
    throw new Error("the agent call ended abnormally");
  };
  const deps: OsaToolDeps = { run: stuckRun as never };
  const started = await startOsaSpec({ repo_dir: repoDir, run_id: id, plan_sha256: sha, decision: "go" }, deps);
  assert.ok(!("refusal" in started) && started.status === "started");
  await new Promise((r) => setTimeout(r, 500));
  assert.deepStrictEqual(runningJobs(), [id]);

  const began = Date.now();
  const cancelled = await cancelOsaRun({ repo_dir: repoDir, run_id: id });
  assert.equal(cancelled.status, "cancelled");
  assert.match(cancelled.message, /stopped/);
  assert.ok(Date.now() - began < 14_000, "it did not wait out the 15 s limit");
  assert.deepStrictEqual(runningJobs(), []);
  assert.ok(childResult !== null && (childResult as { exitCode: number | null }).exitCode !== 0, "the child was killed");

  const st = await osaRunStatus({ repo_dir: repoDir, run_id: id });
  assert.ok(!("refusal" in st));
  assert.equal(st.state, "cancelled");
  assert.match(st.message, /cancelled during/);
});

test("osa_cancel: a run parked at the post-spec gate is released and ends; an unknown run is reported as not running", async () => {
  const repoDir = await tempGitRepo();
  const deps = realDeps(false);
  const plan = await planOsaRun({ repo_dir: repoDir, prompt: "make a word counter", files: [], answers: {} }, deps);
  const started = await startOsaSpec({ repo_dir: repoDir, run_id: plan.run_id, plan_sha256: plan.plan_sha256, decision: "go" }, deps);
  assert.ok(!("refusal" in started));
  await awaitingGate(repoDir, plan.run_id);

  const cancelled = await cancelOsaRun({ repo_dir: repoDir, run_id: plan.run_id });
  assert.equal(cancelled.status, "cancelled");
  await waitForJobs();
  assert.deepStrictEqual(runningJobs(), []);
  const st = await osaRunStatus({ repo_dir: repoDir, run_id: plan.run_id });
  assert.ok(!("refusal" in st) && st.state === "cancelled");

  const none = await cancelOsaRun({ repo_dir: repoDir, run_id: "88888888-8888-4888-8888-888888888888" });
  assert.equal(none.status, "not_running");

  // the repository is free again: a new run starts at once, it is not refused as "still working"
  const next = await planOsaRun({ repo_dir: repoDir, prompt: "make a word counter", files: [], answers: {} }, deps);
  const nextStarted = await startOsaSpec({ repo_dir: repoDir, run_id: next.run_id, plan_sha256: next.plan_sha256, decision: "go" }, deps);
  assert.ok(!("refusal" in nextStarted) && nextStarted.status === "started", "a cancel at the gate leaves the repository free");
  const nextGate = await awaitingGate(repoDir, next.run_id);
  await startOsaBuild({ repo_dir: repoDir, run_id: next.run_id, spec_sha256: nextGate.spec_sha256 as string, decision: "cancel", accept_risky_assumptions: false }, deps);
  await waitForJobs();
});

// ---- feature D: per-item risky-assumption acceptance and corrections (Phase 4) ---------------------------------------------------
// The sample plan carries exactly one risky assumption (matched by /personal data/ above); item 1 is that assumption.

test("feature D: osa_build accepts a risky assumption by its 1-based index; the build starts and finishes", async () => {
  const repoDir = await tempGitRepo();
  const deps = withFakeBuild(realDeps(true), repoDir);
  const plan = await planOsaRun({ repo_dir: repoDir, prompt: "make a word counter", files: [], answers: {} }, deps);
  await startOsaSpec({ repo_dir: repoDir, run_id: plan.run_id, plan_sha256: plan.plan_sha256, decision: "go" }, deps);
  const st = await awaitingGate(repoDir, plan.run_id);
  // accept_risky_assumptions stays false: the one risky item is accepted per item, by its index.
  const released = await startOsaBuild({ repo_dir: repoDir, run_id: plan.run_id, spec_sha256: st.spec_sha256 as string, decision: "lock", accept_risky_assumptions: false, accepted_assumptions: [1] }, deps);
  assert.ok(!("refusal" in released) && released.status === "started", "accepting the risky item by index opens the gate");
  await waitForJobs();
  const done = await osaRunStatus({ repo_dir: repoDir, run_id: plan.run_id });
  assert.ok(!("refusal" in done) && done.state === "finished", !("refusal" in done) ? done.message : "");
});

test("feature D: osa_build accepts a risky assumption by its exact text; the build starts and finishes", async () => {
  const repoDir = await tempGitRepo();
  const deps = withFakeBuild(realDeps(true), repoDir);
  const plan = await planOsaRun({ repo_dir: repoDir, prompt: "make a word counter", files: [], answers: {} }, deps);
  const risky = plan.risky_assumptions[0] as string;
  await startOsaSpec({ repo_dir: repoDir, run_id: plan.run_id, plan_sha256: plan.plan_sha256, decision: "go" }, deps);
  const st = await awaitingGate(repoDir, plan.run_id);
  const released = await startOsaBuild({ repo_dir: repoDir, run_id: plan.run_id, spec_sha256: st.spec_sha256 as string, decision: "lock", accept_risky_assumptions: false, accepted_assumptions: [risky] }, deps);
  assert.ok(!("refusal" in released) && released.status === "started", "accepting the risky item by its exact text opens the gate");
  await waitForJobs();
  const done = await osaRunStatus({ repo_dir: repoDir, run_id: plan.run_id });
  assert.ok(!("refusal" in done) && done.state === "finished", !("refusal" in done) ? done.message : "");
});

test("feature D: a risky assumption neither accepted nor corrected blocks the lock and builds nothing (AC10)", async () => {
  const repoDir = await tempGitRepo();
  const deps = realDeps(true);
  const plan = await planOsaRun({ repo_dir: repoDir, prompt: "make a word counter", files: [], answers: {} }, deps);
  await startOsaSpec({ repo_dir: repoDir, run_id: plan.run_id, plan_sha256: plan.plan_sha256, decision: "go" }, deps);
  const st = await awaitingGate(repoDir, plan.run_id);
  const base = { repo_dir: repoDir, run_id: plan.run_id, spec_sha256: st.spec_sha256 as string, decision: "lock" as const, accept_risky_assumptions: false };

  // An empty accepted list leaves the one risky item outstanding: refused, naming the item.
  const none = await startOsaBuild({ ...base, accepted_assumptions: [] });
  assert.ok("refusal" in none && /remain unaccepted/.test(none.refusal) && /personal data/.test(none.refusal));

  // An out-of-range index (there is only item 1) accepts nothing and still blocks: a stale/mistyped index never accepts the wrong item.
  const stale = await startOsaBuild({ ...base, accepted_assumptions: [2] });
  assert.ok("refusal" in stale && /accepted assumption 2 matches no risky assumption/.test(stale.refusal), "a stale index is named in the refusal, never silently ignored");

  assert.deepEqual(runningJobs(), [plan.run_id], "every block left the run waiting at the gate");
  assert.ok(!(await eventNames(repoDir, plan.run_id)).includes("step14_done"), "nothing was built by a blocked lock");

  await startOsaBuild({ ...base, decision: "cancel" });
  await waitForJobs();
});

test("feature D: an assumption_correction is recorded in the events and run report and reaches the builder context (AC9)", async () => {
  // Exercised on the carried-on (post-restart) path, where osa_build threads the resolved texts/corrections into the launched job;
  // the next test covers the normal path, where the pipeline is already waiting at the gate.
  const repoDir = await tempGitRepo();
  // A capturing dispatcher: it records the executor context handed to each phase (step14 overwrites the file per phase, so the
  // first phase's context — the one carrying the correction overlay — must be captured at dispatch time, not read after the build).
  const seenContexts: string[] = [];
  const runDispatchFn = (async (rc: { spec_path: string; phase: number; is_final_phase: boolean }) => {
    const ctxPath = `${repoDir}/${rc.spec_path.replace(/\/spec\/[^/]+$/, "/step14/executor-context.md")}`;
    try { seenContexts.push(await readFile(ctxPath, "utf8")); } catch { /* no context yet */ }
    const dir = rc.spec_path.slice(0, rc.spec_path.lastIndexOf("/") + 1);
    await mkdir(`${repoDir}/${dir}`, { recursive: true });
    await writeFile(rc.is_final_phase ? `${repoDir}/BUILD_COMPLETE.md` : `${repoDir}/${dir}PHASE_${String(rc.phase + 1)}_SPEC.md`, "x\n", "utf8");
    return { ok: true, exitCode: 0, turns: [], halt: null, problems: [], warnings: [] };
  }) as never;
  const realistic = realDeps(true);
  const deps: OsaToolDeps = { ...realistic, pipeline: { ...(realistic.pipeline ?? {}), drive: { runDispatchFn } } };
  const plan = await planOsaRun({ repo_dir: repoDir, prompt: "make a word counter", files: [], answers: {} }, deps);
  const risky = plan.risky_assumptions[0] as string;
  await startOsaSpec({ repo_dir: repoDir, run_id: plan.run_id, plan_sha256: plan.plan_sha256, decision: "go" }, deps);
  const before = await awaitingGate(repoDir, plan.run_id);
  forgetJobsAsIfRestarted();

  const correction = "we only store anonymised aggregates, never personal data";
  const released = await startOsaBuild({ repo_dir: repoDir, run_id: plan.run_id, spec_sha256: before.spec_sha256 as string, decision: "lock", accept_risky_assumptions: false, assumption_corrections: [{ target: 1, correction }] }, deps);
  assert.ok(!("refusal" in released) && released.status === "started", "a correction satisfies the item it targets, so the lock is not blocked");
  await waitForJobs();

  const done = await osaRunStatus({ repo_dir: repoDir, run_id: plan.run_id });
  assert.ok(!("refusal" in done) && done.state === "finished", !("refusal" in done) ? done.message : "");
  const report = done.report as OsaRunReport;
  assert.deepEqual(report.assumptionCorrections, [{ assumption: risky, correction }], "the report carries the correction bound to the real assumption text");
  assert.deepEqual(report.acceptedAssumptions, [risky], "a corrected item also counts as accepted");
  const names = await eventNames(repoDir, plan.run_id);
  assert.ok(names.includes("assumption_accepted") && names.includes("assumption_corrected"), "both decisions are observable in the event stream");
  const withOverlay = seenContexts.find((c) => c.includes("Authoritative assumption corrections"));
  assert.ok(withOverlay !== undefined && withOverlay.includes(correction), "the correction is handed to a build phase as authoritative context");
});

test("feature D: on the normal path (the run is still waiting at the gate, no restart) a correction and an acceptance reach the events, the report and the builder context", async () => {
  const repoDir = await tempGitRepo();
  const seenContexts: string[] = [];
  const contextByPhase = new Map<number, string>();
  const runDispatchFn = (async (rc: { spec_path: string; phase: number; is_final_phase: boolean }) => {
    const ctxPath = `${repoDir}/${rc.spec_path.replace(/\/spec\/[^/]+$/, "/step14/executor-context.md")}`;
    try {
      const ctx = await readFile(ctxPath, "utf8");
      seenContexts.push(ctx);
      contextByPhase.set(rc.phase, ctx);
    } catch { /* no context yet */ }
    const dir = rc.spec_path.slice(0, rc.spec_path.lastIndexOf("/") + 1);
    await mkdir(`${repoDir}/${dir}`, { recursive: true });
    await writeFile(rc.is_final_phase ? `${repoDir}/BUILD_COMPLETE.md` : `${repoDir}/${dir}PHASE_${String(rc.phase + 1)}_SPEC.md`, "x\n", "utf8");
    return { ok: true, exitCode: 0, turns: [], halt: null, problems: [], warnings: [] };
  }) as never;
  const realistic = realDeps(true);
  const deps: OsaToolDeps = { ...realistic, pipeline: { ...(realistic.pipeline ?? {}), drive: { runDispatchFn } } };
  const plan = await planOsaRun({ repo_dir: repoDir, prompt: "make a word counter", files: [], answers: {} }, deps);
  const risky = plan.risky_assumptions[0] as string;
  await startOsaSpec({ repo_dir: repoDir, run_id: plan.run_id, plan_sha256: plan.plan_sha256, decision: "go" }, deps);
  const before = await awaitingGate(repoDir, plan.run_id);
  assert.deepEqual(runningJobs(), [plan.run_id], "the pipeline is already waiting at the gate: this is the fresh in-memory-gate path");

  const correction = "we only store anonymised aggregates, never personal data";
  const released = await startOsaBuild({ repo_dir: repoDir, run_id: plan.run_id, spec_sha256: before.spec_sha256 as string, decision: "lock", accept_risky_assumptions: false, assumption_corrections: [{ target: 1, correction }] }, deps);
  assert.ok(!("refusal" in released) && released.status === "started");
  await waitForJobs();

  const done = await osaRunStatus({ repo_dir: repoDir, run_id: plan.run_id });
  assert.ok(!("refusal" in done) && done.state === "finished", !("refusal" in done) ? done.message : "");
  const report = done.report as OsaRunReport;
  assert.deepEqual(report.assumptionCorrections, [{ assumption: risky, correction }]);
  assert.deepEqual(report.acceptedAssumptions, [risky]);
  const names = await eventNames(repoDir, plan.run_id);
  assert.ok(names.includes("assumption_accepted") && names.includes("assumption_corrected"));
  assert.ok(seenContexts.some((c) => c.includes("Authoritative assumption corrections") && c.includes(correction)), "the correction reached the first build phase's context");
  // step14 rewrites the context after every phase: the correction must survive that rewrite, so every phase is told, not only the first.
  assert.deepEqual([...contextByPhase.keys()].sort(), [1, 2], "both phases of the two-phase build were dispatched with a context");
  for (const [phase, ctx] of contextByPhase) {
    assert.ok(ctx.includes("Authoritative assumption corrections") && ctx.includes(correction), `phase ${String(phase)}'s context carries the correction`);
  }
});

test("feature D: a correction given when a build is carried on (paused resume) reaches the resumed phase's context", async () => {
  const repoDir = await tempGitRepo();
  const contextByPhase = new Map<number, string>();
  const dispatched: number[] = [];
  const inner = committingDispatcher(repoDir, dispatched) as unknown as (rc: { spec_path: string; phase: number; is_final_phase: boolean }) => Promise<unknown>;
  const runDispatchFn = (async (rc: { spec_path: string; phase: number; is_final_phase: boolean }) => {
    const ctxPath = `${repoDir}/${rc.spec_path.replace(/\/spec\/[^/]+$/, "/step14/executor-context.md")}`;
    try { contextByPhase.set(rc.phase, await readFile(ctxPath, "utf8")); } catch { /* no context yet */ }
    return inner(rc);
  }) as never;
  const realistic = realDeps(true);
  const deps: OsaToolDeps = { ...realistic, pipeline: { ...(realistic.pipeline ?? {}), drive: { runDispatchFn } } };
  const plan = await planOsaRun({ repo_dir: repoDir, prompt: "make a word counter", files: [], answers: {} }, deps);
  await startOsaSpec({ repo_dir: repoDir, run_id: plan.run_id, plan_sha256: plan.plan_sha256, decision: "go" }, deps);
  const gate = await awaitingGate(repoDir, plan.run_id);
  // Phase 1 is built with the risky item accepted outright, then the build pauses.
  await startOsaBuild({ repo_dir: repoDir, run_id: plan.run_id, spec_sha256: gate.spec_sha256 as string, decision: "lock", accept_risky_assumptions: true, stop_after_phase: 1 }, deps);
  await waitForJobs();
  assert.deepEqual(dispatched, [1]);
  assert.ok(!(contextByPhase.get(1) ?? "").includes("Authoritative assumption corrections"));

  // On resume the person corrects the assumption: phase 2 must be told, though phase 1's step14 rewrote the context without any correction.
  const correction = "we only store anonymised aggregates, never personal data";
  const resumed = await startOsaBuild({ repo_dir: repoDir, run_id: plan.run_id, spec_sha256: gate.spec_sha256 as string, decision: "lock", accept_risky_assumptions: false, assumption_corrections: [{ target: 1, correction }] }, deps);
  assert.ok(!("refusal" in resumed) && resumed.status === "started", JSON.stringify(resumed));
  await waitForJobs();
  assert.deepEqual(dispatched, [1, 2]);
  const phase2 = contextByPhase.get(2) ?? "";
  assert.ok(phase2.includes("Authoritative assumption corrections") && phase2.includes(correction), "the resumed phase's context carries the correction");
});

test("feature D: a correction given once holds for the whole build: it is kept for later resumes that do not repeat it, so phase 3 of a three-phase build paused twice still carries it, and the final report lists it", async () => {
  const repoDir = await tempGitRepo();
  const contextByPhase = new Map<number, string>();
  const dispatched: number[] = [];
  const inner = committingDispatcher(repoDir, dispatched) as unknown as (rc: { spec_path: string; phase: number; is_final_phase: boolean }) => Promise<unknown>;
  const runDispatchFn = (async (rc: { spec_path: string; phase: number; is_final_phase: boolean }) => {
    const ctxPath = `${repoDir}/${rc.spec_path.replace(/\/spec\/[^/]+$/, "/step14/executor-context.md")}`;
    try { contextByPhase.set(rc.phase, await readFile(ctxPath, "utf8")); } catch { /* no context yet */ }
    return inner(rc);
  }) as never;
  const realistic = realDeps(true);
  const threePhases = FAKE_SPEC_REPLY.replace("=== TOTAL_PHASES ===\n2", "=== TOTAL_PHASES ===\n3");
  assert.notEqual(threePhases, FAKE_SPEC_REPLY, "the fixture really was changed to three phases");
  const deps: OsaToolDeps = { ...realistic, pipeline: { ...(realistic.pipeline ?? {}), textCall: fakeModel({ prd: samplePrd({ risky: true }), spec: threePhases }).call, drive: { runDispatchFn } } };
  const plan = await planOsaRun({ repo_dir: repoDir, prompt: "make a word counter", files: [], answers: {} }, deps);
  const risky = plan.risky_assumptions[0] as string;
  await startOsaSpec({ repo_dir: repoDir, run_id: plan.run_id, plan_sha256: plan.plan_sha256, decision: "go" }, deps);
  const gate = await awaitingGate(repoDir, plan.run_id);
  const base = { repo_dir: repoDir, run_id: plan.run_id, spec_sha256: gate.spec_sha256 as string, decision: "lock" as const };
  const correction = "we only store anonymised aggregates, never personal data";

  // Call 1 gives the correction and pauses after phase 1. Call 2 does NOT repeat it and pauses after phase 2. Call 3 does not repeat it either.
  const c1 = await startOsaBuild({ ...base, accept_risky_assumptions: false, assumption_corrections: [{ target: 1, correction }], stop_after_phase: 1 }, deps);
  assert.ok(!("refusal" in c1), JSON.stringify(c1));
  await waitForJobs();
  const c2 = await startOsaBuild({ ...base, accept_risky_assumptions: true, stop_after_phase: 2 }, deps);
  assert.ok(!("refusal" in c2), JSON.stringify(c2));
  await waitForJobs();
  const c3 = await startOsaBuild({ ...base, accept_risky_assumptions: true }, deps);
  assert.ok(!("refusal" in c3), JSON.stringify(c3));
  await waitForJobs();
  assert.deepEqual(dispatched, [1, 2, 3]);

  for (const phase of [1, 2, 3]) {
    const ctx = contextByPhase.get(phase) ?? "";
    assert.ok(ctx.includes("Authoritative assumption corrections") && ctx.includes(correction), `phase ${String(phase)}'s context carries the correction given in the first call`);
  }
  const done = await osaRunStatus({ repo_dir: repoDir, run_id: plan.run_id });
  assert.ok(!("refusal" in done) && done.state === "finished", !("refusal" in done) ? done.message : "");
  assert.deepEqual((done.report as OsaRunReport).assumptionCorrections, [{ assumption: risky, correction }], "the final report lists the correction though the last call did not repeat it");

  // A later call that corrects the same assumption again replaces the earlier text (the person's latest word wins).
  const stored = JSON.parse(await readFile(`${repoDir}/.osa/runs/${plan.run_id}/assumption-corrections.json`, "utf8")) as { assumption: string; correction: string }[];
  assert.deepEqual(stored, [{ assumption: risky, correction }]);
});

test("feature D: a correction target that matches nothing, or two different corrections of one item, refuse the lock even with accept_risky_assumptions, and build nothing (no silent drop)", async () => {
  const repoDir = await tempGitRepo();
  const deps = realDeps(true);
  const plan = await planOsaRun({ repo_dir: repoDir, prompt: "make a word counter", files: [], answers: {} }, deps);
  await startOsaSpec({ repo_dir: repoDir, run_id: plan.run_id, plan_sha256: plan.plan_sha256, decision: "go" }, deps);
  const gate = await awaitingGate(repoDir, plan.run_id);
  const base = { repo_dir: repoDir, run_id: plan.run_id, spec_sha256: gate.spec_sha256 as string, decision: "lock" as const };

  const dangling = await startOsaBuild({ ...base, accept_risky_assumptions: true, assumption_corrections: [{ target: "a typo'd assumption", correction: "x" }] });
  assert.ok("refusal" in dangling && /correction target .*typo'd assumption.* matches no risky assumption/.test(dangling.refusal), JSON.stringify(dangling));

  const conflicting = await startOsaBuild({ ...base, accept_risky_assumptions: false, assumption_corrections: [{ target: 1, correction: "first" }, { target: 1, correction: "second" }] });
  assert.ok("refusal" in conflicting && /more than one different correction/.test(conflicting.refusal), JSON.stringify(conflicting));

  const mistypedAccept = await startOsaBuild({ ...base, accept_risky_assumptions: true, accepted_assumptions: [7] });
  assert.ok("refusal" in mistypedAccept && /accepted assumption 7 matches no risky assumption/.test(mistypedAccept.refusal), JSON.stringify(mistypedAccept));

  assert.deepEqual(runningJobs(), [plan.run_id], "every refusal left the run waiting at the gate");
  assert.ok(!(await eventNames(repoDir, plan.run_id)).includes("step14_done"), "nothing was built");
  await startOsaBuild({ ...base, decision: "cancel", accept_risky_assumptions: false });
  await waitForJobs();
});
