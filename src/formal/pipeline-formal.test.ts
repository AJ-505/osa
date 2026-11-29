import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { FormalCheckFailedError, FormalRuleChangedError, StageError } from "../domain/errors.ts";
import { OsaConfig } from "../domain/osa-config.ts";
import type { RunConfig } from "../domain/run.ts";
import type { RunResult } from "../dispatch/run-loop.ts";
import type { TextCall } from "../ports/text-provider.ts";
import { MemoryEventSink } from "../osa/events.ts";
import { fakeModel, researchFetch, tempGitRepo } from "../osa/fixtures.test.ts";
import type { LockIO } from "../osa/lock.ts";
import { renderOsaRunReport, runOsaCommand } from "../osa/pipeline.ts";
import type { OsaDeps } from "../osa/pipeline.ts";
import { MinIntervalLimiter } from "../research/net/http.ts";
import type { CheckResult, Checker } from "./checker.ts";
import { createBuildCheck } from "./build-check.ts";
import { lf } from "./manifest.ts";

const RUN_ID = "f0f0f0f0-f0f0-4f0f-8f0f-f0f0f0f0f0f0";
const io: LockIO = { show: () => undefined, choose: () => Promise.resolve("lock"), edit: () => Promise.resolve() };
const ok: RunResult = { ok: true, exitCode: 0, turns: [], halt: null, problems: [], warnings: [] };
const EXAMPLE = new URL("../../docs/osa/formal-example/", import.meta.url);
const GUARD = "           /\\ Free(target[p])\n";

async function exampleReply(edit: (tla: string) => string = (t) => t): Promise<string> {
  const [json, tla, cfg] = await Promise.all(["formal.json", "Booking.tla", "Booking.cfg"].map((f) => readFile(new URL(f, EXAMPLE), "utf8")));
  return ["```json", lf(json as string).trim(), "```", "```tla", edit(lf(tla as string)).trim(), "```", "```cfg Booking", lf(cfg as string).trim(), "```"].join("\n");
}

const passed = (over: Partial<CheckResult>): CheckResult => ({
  kind: "result",
  status: "success",
  initialStates: 1,
  generatedStates: 30,
  distinctStates: 27,
  queuedStates: 0,
  depth: 6,
  invariants: [],
  properties: [],
  violation: null,
  failure: null,
  ms: 5,
  ...over,
});

function fakeChecker(): Checker & { checks: number } {
  const state = { checks: 0 };
  return {
    get checks() {
      return state.checks;
    },
    check(source) {
      state.checks += 1;
      const main = source.modules[source.main] ?? "";
      const invariants = [...source.cfg.matchAll(/^INVARIANT\s+(\w+)/gm)].map((m) => m[1] as string);
      if (main.includes(GUARD)) return Promise.resolve(passed({ invariants }));
      return Promise.resolve(passed({ invariants, status: "invariant-violation", violation: { name: "NoDoubleBooking", message: null, trace: [{ action: null, state: {} }, { action: "Check(p1,s1)", state: {} }, { action: "Check(p2,s1)", state: {} }, { action: "Book(p1)", state: {} }, { action: "Book(p2)", state: {} }] } }));
    },
    definitions(source, names) {
      const main = source.modules[source.main] ?? "";
      const definitions = Object.fromEntries(names.map((n) => [n, new RegExp(`^${n} ==.*$`, "m").exec(main)?.[0] ?? ""]));
      return Promise.resolve({ kind: "definitions", definitions, missing: names.filter((n) => !main.includes(`${n} ==`)) });
    },
  };
}

function withFormalReplies(writer: readonly string[], review = '{ "ok": true, "problems": [] }'): { call: TextCall; purposes: string[]; prompts: string[] } {
  const base = fakeModel().call;
  const purposes: string[] = [];
  const prompts: string[] = [];
  let round = 0;
  const call: TextCall = (provider, req, purpose) => {
    purposes.push(purpose);
    if (purpose === "formal-model") {
      prompts.push(req.prompt);
      const text = writer[Math.min(round++, writer.length - 1)] ?? "";
      return Promise.resolve({ provider, outcome: { ok: true, text, failure: null }, durationMs: 1 });
    }
    if (purpose === "formal-review") return Promise.resolve({ provider, outcome: { ok: true, text: review, failure: null }, durationMs: 1 });
    return base(provider, req, purpose);
  };
  return { call, purposes, prompts };
}

const dispatcher = (repoDir: string, onPhase: (phase: number) => Promise<void> = () => Promise.resolve()) => async (rc: RunConfig): Promise<RunResult> => {
  await onPhase(rc.phase);
  const specDir = rc.spec_path.slice(0, rc.spec_path.lastIndexOf("/") + 1);
  await mkdir(`${repoDir}/${specDir}`, { recursive: true });
  await writeFile(rc.is_final_phase ? `${repoDir}/BUILD_COMPLETE.md` : `${repoDir}/${specDir}PHASE_${String(rc.phase + 1)}_SPEC.md`, "next\n", "utf8");
  return ok;
};

function deps(repoDir: string, over: Partial<OsaDeps>): OsaDeps {
  return {
    events: new MemoryEventSink(RUN_ID),
    io,
    interactive: true,
    runId: RUN_ID,
    research: { http: { fetchFn: researchFetch, sleepFn: () => Promise.resolve() }, arxivLimiter: new MinIntervalLimiter(0), env: {} },
    drive: { runDispatchFn: dispatcher(repoDir) as never },
    formalChecker: fakeChecker(),
    ...over,
  };
}

const opts = (repoDir: string) => ({ prompt: "a seat booking service", files: [], repoDir, yes: true, json: false, build: true });
const formalConfig = (mode: "auto" | "required", tlaTsDir = "") => OsaConfig.parse({ formal: { mode, tlaTsDir } });
const specDir = `runs/${RUN_ID}/spec`;

test("formal auto: the model is written, checked, reviewed, locked with the spec, copied to formal/, re-checked at the end, and reported", async () => {
  const repoDir = await tempGitRepo();
  const events = new MemoryEventSink(RUN_ID);
  const model = withFormalReplies([await exampleReply()]);
  const report = await runOsaCommand(opts(repoDir), deps(repoDir, { events, config: formalConfig("auto"), textCall: model.call }));
  assert.equal(report.ok, true, report.problems.join("; "));
  assert.equal(report.formal?.design?.status, "passed");
  assert.equal(report.formal?.final?.passed, true);
  assert.deepEqual(model.purposes.filter((p) => p.startsWith("formal")), ["formal-model", "formal-review"]);
  const spec = await readFile(`${repoDir}/${specDir}/PHASE_1_SPEC.md`, "utf8");
  assert.match(spec, /## Design check[\s\S]*`NoDoubleBooking` \(AC1\): Two people never hold the same seat\./);
  const committed = execFileSync("git", ["ls-files", specDir + "/formal", "formal"], { cwd: repoDir, encoding: "utf8" });
  assert.match(committed, new RegExp(`${specDir}/formal/Booking.tla`));
  assert.match(committed, /^formal\/Booking\.tla$/m);
  assert.ok((report.tldr ?? []).some((l) => /^\*\*Design check:\*\* 2 rules hold in every order of events \(2 people and 2 seats\)\. 1 safety check in the design is shown to be needed\./.test(l)), (report.tldr ?? []).join("\n"));
  assert.ok((report.tldr ?? []).some((l) => /Not checked: payment; cancelling a booking; network failures\./.test(l)));
  const contextCommits = execFileSync("git", ["log", "-S", "Formal design models (checked by OSA after every phase)", "--format=%s"], { cwd: repoDir, encoding: "utf8" });
  assert.match(contextCommits, /initial phase context/, "the build agents are told about the models");
  const summary = await readFile(`${repoDir}/${report.summary_path as string}`, "utf8");
  assert.match(summary, /## How the design was checked[\s\S]*After the build: the models in formal\/ still hold every rule[\s\S]*This checks a model of the design, not every line of the code\./);
  const names = events.events.map((e) => e.event);
  assert.ok(names.includes("formal_round") && names.includes("formal_review") && names.includes("formal_check_done") && names.includes("formal_final_check"));
  assert.ok(events.events.filter((e) => e.event === "formal_phase_check").every((e) => e.data["rerun"] === false), "unchanged models are not re-run after each phase");
});

test("formal: a failing order of events goes back to the writer as a design bug, and the fix adds a required test to the spec", async () => {
  const repoDir = await tempGitRepo();
  const model = withFormalReplies([await exampleReply((t) => t.replace(GUARD, "")), await exampleReply()]);
  const report = await runOsaCommand(opts(repoDir), deps(repoDir, { config: formalConfig("auto"), textCall: model.call }));
  assert.equal(report.ok, true, report.problems.join("; "));
  assert.equal(model.prompts.length, 2);
  assert.match(model.prompts[1] ?? "", /NoDoubleBooking breaks in this order of events: start -> Check\(p1,s1\) -> Check\(p2,s1\) -> Book\(p1\) -> Book\(p2\)/);
  assert.match(model.prompts[1] ?? "", /bug in the DESIGN, not in the rule/);
  const spec = await readFile(`${repoDir}/${specDir}/PHASE_1_SPEC.md`, "utf8");
  assert.match(spec, /^S\d+\. A test runs the order of events "start -> Check\(p1,s1\) -> Check\(p2,s1\) -> Book\(p1\) -> Book\(p2\)" against the real code/m);
  assert.equal(report.formal?.design?.fixedSequences.length, 1);
});

test("formal: a 'not needed' answer is recorded with its reason, and nothing is copied or checked during the build", async () => {
  const repoDir = await tempGitRepo();
  const checker = fakeChecker();
  const model = withFormalReplies(['```json\n{ "status": "not-needed", "reason": "A word counter holds no shared state." }\n```']);
  const report = await runOsaCommand(opts(repoDir), deps(repoDir, { config: formalConfig("auto"), textCall: model.call, formalChecker: checker }));
  assert.equal(report.ok, true, report.problems.join("; "));
  assert.equal(report.formal?.design?.status, "not-needed");
  assert.equal(report.formal?.final, null);
  assert.equal(checker.checks, 0);
  assert.equal(existsSync(`${repoDir}/formal`), false);
  assert.match(await readFile(`${repoDir}/${specDir}/PHASE_1_SPEC.md`, "utf8"), /No model was written: A word counter holds no shared state\./);
  assert.ok((report.tldr ?? []).some((l) => l === "**Design check:** no model needed. A word counter holds no shared state."));
});

test("formal: a build phase that weakens an approved rule stops the run with exit 27", async () => {
  const repoDir = await tempGitRepo();
  const model = withFormalReplies([await exampleReply()]);
  const weaken = async () => {
    const path = `${repoDir}/formal/Booking.tla`;
    await writeFile(path, (await readFile(path, "utf8")).replace("<= 1\nOneSeatEach", "<= 2\nOneSeatEach"));
  };
  await assert.rejects(
    runOsaCommand(opts(repoDir), deps(repoDir, { config: formalConfig("auto"), textCall: model.call, drive: { runDispatchFn: dispatcher(repoDir, weaken) as never } })),
    (err: unknown) => err instanceof FormalRuleChangedError && err.exitCode === 27 && /NoDoubleBooking/.test(err.message),
  );
});

test("formal: a build phase that removes a safety check from the model stops the run with exit 26", async () => {
  const repoDir = await tempGitRepo();
  const model = withFormalReplies([await exampleReply()]);
  const unguard = async () => {
    const path = `${repoDir}/formal/Booking.tla`;
    await writeFile(path, (await readFile(path, "utf8")).replace(GUARD, ""));
  };
  await assert.rejects(
    runOsaCommand(opts(repoDir), deps(repoDir, { config: formalConfig("auto"), textCall: model.call, drive: { runDispatchFn: dispatcher(repoDir, unguard) as never } })),
    (err: unknown) => err instanceof FormalCheckFailedError && err.exitCode === 26 && /no longer pass/.test(err.message),
  );
});

test("formal: a model that never passes stops the run before approval with exit 26", async () => {
  const repoDir = await tempGitRepo();
  const model = withFormalReplies(["I cannot write TLA+."]);
  await assert.rejects(
    runOsaCommand(opts(repoDir), deps(repoDir, { config: OsaConfig.parse({ formal: { mode: "auto", rounds: 2 } }), textCall: model.call })),
    (err: unknown) => err instanceof FormalCheckFailedError && /did not pass after 2 round/.test(err.message),
  );
  assert.equal(model.prompts.length, 2);
});

test("formal: when the AI provider never answers, auto skips the check with a warning and required stops", async () => {
  const base = fakeModel().call;
  const down: TextCall = (provider, req, purpose) =>
    purpose === "formal-model" ? Promise.resolve({ provider, outcome: { ok: false, text: null, failure: new StageError("API Error: Can't reach the API server (EAI_AGAIN)") }, durationMs: 1 }) : base(provider, req, purpose);
  const repoDir = await tempGitRepo();
  const checker = fakeChecker();
  const report = await runOsaCommand(opts(repoDir), deps(repoDir, { config: OsaConfig.parse({ formal: { mode: "auto", rounds: 2 } }), textCall: down, formalChecker: checker }));
  assert.equal(report.ok, true, report.problems.join("; "));
  assert.equal(report.formal?.design?.status, "skipped");
  assert.equal(checker.checks, 0);
  assert.ok(report.warnings.some((w) => /design check was skipped: The AI \(claude-code.*did not answer in any of the 2 round/.test(w)), report.warnings.join("\n"));
  const repo2 = await tempGitRepo();
  await assert.rejects(
    runOsaCommand(opts(repo2), deps(repo2, { config: OsaConfig.parse({ formal: { mode: "required", rounds: 2 } }), textCall: down })),
    (err: unknown) => err instanceof FormalCheckFailedError && /The AI did not answer/.test(err.message),
  );
});

test("formal without tla-ts: auto skips with a warning, required stops", async () => {
  const empty = await mkdtemp(`${tmpdir()}/osa-no-tla-`);
  const repoDir = await tempGitRepo();
  const model = withFormalReplies([await exampleReply()]);
  const { formalChecker: _unused, ...noChecker } = deps(repoDir, { config: formalConfig("auto", empty), textCall: model.call });
  const report = await runOsaCommand(opts(repoDir), noChecker);
  assert.equal(report.ok, true, report.problems.join("; "));
  assert.equal(report.formal?.design?.status, "skipped");
  assert.ok(report.warnings.some((w) => /design check was skipped: tla-ts is not installed/.test(w)));
  assert.equal(model.purposes.includes("formal-model"), false);

  const repo2 = await tempGitRepo();
  const { formalChecker: _unused2, ...required } = deps(repo2, { config: formalConfig("required", empty), textCall: withFormalReplies([""]).call });
  await assert.rejects(runOsaCommand(opts(repo2), required), (err: unknown) => err instanceof FormalCheckFailedError && /required/.test(err.message));
});

test("formal off: no formal prompt is sent and no formal event is logged", async () => {
  const repoDir = await tempGitRepo();
  const events = new MemoryEventSink(RUN_ID);
  const model = withFormalReplies([await exampleReply()]);
  const report = await runOsaCommand(opts(repoDir), deps(repoDir, { events, config: OsaConfig.parse({}), textCall: model.call }));
  assert.equal(report.ok, true);
  assert.equal(model.purposes.some((p) => p.startsWith("formal")), false);
  assert.equal(events.events.some((e) => e.event.startsWith("formal_")), false);
  assert.equal(report.formal?.design ?? null, null);
});

test("build check: code under a path the model describes changes but the model does not, so a drift warning is given and nothing is re-run", async () => {
  const repoDir = await tempGitRepo();
  const approved = `${repoDir}/approved`;
  await mkdir(approved, { recursive: true });
  for (const f of ["Booking.tla", "Booking.cfg"]) await writeFile(`${approved}/${f}`, await readFile(new URL(f, EXAMPLE), "utf8"));
  const json = JSON.parse(await readFile(new URL("formal.json", EXAMPLE), "utf8")) as { models: { describes?: string[] }[] };
  json.models[0] = { ...json.models[0], describes: ["src/booking"] };
  await writeFile(`${approved}/formal.json`, JSON.stringify(json));
  const checker = fakeChecker();
  const check = await createBuildCheck({ repoDir, approvedDirAbs: approved, formal: OsaConfig.parse({}).formal, events: new MemoryEventSink(RUN_ID), checker });
  assert.ok(check !== null);
  await check.install(RUN_ID);
  await check.beforePhase();
  await mkdir(`${repoDir}/src/booking`, { recursive: true });
  await writeFile(`${repoDir}/src/booking/book.ts`, "export const book = 1;\n");
  execFileSync("git", ["add", "-A"], { cwd: repoDir });
  execFileSync("git", ["commit", "-qm", "phase 1"], { cwd: repoDir });
  const before = checker.checks;
  const { warnings } = await check.afterPhase(1);
  assert.equal(checker.checks, before);
  assert.match(warnings[0] ?? "", /Phase 1 changed code that a design model describes \(src\/booking\/book\.ts\) but did not change the model in formal\//);
  assert.equal((await check.final()).passed, true);
});

test("formal with --spec-only: the report still carries the design check and prints it", async () => {
  const repoDir = await tempGitRepo();
  const model = withFormalReplies(['```json\n{ "status": "not-needed", "reason": "A word counter holds no shared state." }\n```']);
  const report = await runOsaCommand({ ...opts(repoDir), build: false }, deps(repoDir, { config: formalConfig("auto"), textCall: model.call }));
  assert.equal(report.stage, "spec");
  assert.equal(report.formal?.design?.status, "not-needed");
  assert.match(renderOsaRunReport(report), /^Design check: no model needed \(A word counter holds no shared state\.\)$/m);
});
