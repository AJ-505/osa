import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import type { CheckOutcome, CheckResult, Checker, ModelSource } from "./checker.ts";
import { applyMutant, describeSequence, evaluateModel, judgeBase, judgeMutant } from "./evaluate.ts";
import { type FormalModel, readModelSource } from "./manifest.ts";

const model: FormalModel = {
  module: "Booking",
  bounds: "2 people, 1 seat",
  omits: ["payment"],
  describes: [],
  rules: [{ name: "NoDoubleBooking", text: "Two people never hold the same seat.", criterion: "AC1" }],
  mutants: [{ guard: "re-check", find: "/\\ Free(t)\n", replace: "", breaks: "NoDoubleBooking" }],
};

const result = (over: Partial<CheckResult> = {}): CheckResult => ({
  kind: "result",
  status: "success",
  initialStates: 1,
  generatedStates: 10,
  distinctStates: 8,
  queuedStates: 0,
  depth: 4,
  invariants: ["NoDoubleBooking"],
  properties: [],
  violation: null,
  failure: null,
  ms: 30,
  ...over,
});

const violated = (name: string): CheckResult => result({ status: "invariant-violation", violation: { name, message: null, trace: [{ action: null, state: { x: "0" } }, { action: "Check(p1,s1)", state: { x: "1" } }] } });

test("judgeBase passes only a finished search with a starting state that checks every rule", () => {
  assert.deepEqual(judgeBase(model, result()).problems, []);
  assert.match(judgeBase(model, result({ initialStates: 0 })).problems.join(" "), /no starting state/);
  assert.match(judgeBase(model, result({ queuedStates: 3 })).problems.join(" "), /did not finish/);
  assert.match(judgeBase(model, result({ invariants: [] })).problems.join(" "), /checks no rule[\s\S]*does not check the rule NoDoubleBooking/);
  assert.match(judgeBase(model, result({ invariants: ["Other"] })).problems.join(" "), /does not check the rule NoDoubleBooking/);
  assert.match(judgeBase(model, { kind: "unfinished", reason: "too slow" }).problems.join(" "), /too slow/);
  assert.match(judgeBase(model, { kind: "invalid", errorKind: "syntax", message: "bad token" }).problems.join(" "), /\(syntax\): bad token/);
  assert.match(judgeBase(model, result({ status: "deadlock" })).problems.join(" "), /reported deadlock/);
});

test("judgeBase turns a violation into a failing sequence in plain steps", () => {
  const judged = judgeBase(model, violated("NoDoubleBooking"));
  assert.equal(judged.failingSequence?.rule, "NoDoubleBooking");
  assert.match(judged.problems[0] ?? "", /NoDoubleBooking breaks in this order of events: start -> Check\(p1,s1\)/);
  assert.equal(describeSequence([]), "");
});

test("applyMutant needs the text to appear exactly once", () => {
  assert.equal(applyMutant("a /\\ Free(t)\nb", model.mutants[0] as never), "a b");
  assert.equal(applyMutant("nothing here", model.mutants[0] as never), null);
  assert.equal(applyMutant("/\\ Free(t)\n/\\ Free(t)\n", model.mutants[0] as never), null);
  assert.equal(applyMutant("a /\\ Free(t)\r\nb", model.mutants[0] as never), "a b", "a model checked out with Windows line endings");
  assert.equal(applyMutant("a /\\ Free(t)\nb", { ...(model.mutants[0] as object), find: "/\\ Free(t)\r\n" } as never), "a b", "a mutant written with Windows line endings");
});

test("readModelSource reads Windows line endings as plain newlines", async () => {
  const dir = await mkdtemp(`${tmpdir()}/osa-crlf-`);
  await writeFile(`${dir}/M.tla`, "---- MODULE M ----\r\nX == 1\r\n====\r\n");
  await writeFile(`${dir}/M.cfg`, "INVARIANT X\r\n");
  const source = await readModelSource(dir, "M");
  assert.ok(!("problem" in source));
  assert.equal(source.modules["M"], "---- MODULE M ----\nX == 1\n====\n");
  assert.equal(source.cfg, "INVARIANT X\n");
});

test("judgeMutant counts a broken copy as caught only when the named rule breaks", () => {
  const m = model.mutants[0] as never;
  assert.equal(judgeMutant(m, violated("NoDoubleBooking")).caught, true);
  assert.match(judgeMutant(m, violated("TypeOK")).detail, /different rule breaks \(TypeOK\)/);
  assert.match(judgeMutant(m, result()).detail, /still passes/);
  assert.match(judgeMutant(m, { kind: "invalid", errorKind: "syntax", message: "x" }).detail, /not a usable model/);
  assert.match(judgeMutant(m, { kind: "unfinished", reason: "slow" }).detail, /slow/);
  assert.match(judgeMutant(m, null).detail, /exactly once/);
  assert.match(judgeMutant(m, result({ status: "deadlock" })).detail, /deadlock/);
});

function fakeChecker(answer: (source: ModelSource) => CheckOutcome): Checker & { readonly seen: string[] } {
  const seen: string[] = [];
  return {
    seen,
    check(source) {
      seen.push(source.modules[source.main] ?? "");
      return Promise.resolve(answer(source));
    },
    definitions: () => Promise.resolve({ kind: "definitions", definitions: {}, missing: [] }),
  };
}

const source: ModelSource = { main: "Booking", modules: { Booking: "x\n/\\ Free(t)\ny" }, cfg: "INVARIANT NoDoubleBooking" };

test("evaluateModel runs the model, then each broken copy, and passes only when every copy is caught", async () => {
  const good = fakeChecker((s) => ((s.modules["Booking"] ?? "").includes("Free") ? result() : violated("NoDoubleBooking")));
  const passed = await evaluateModel(good, model, source);
  assert.equal(passed.passed, true);
  assert.deepEqual(good.seen, ["x\n/\\ Free(t)\ny", "x\ny"]);
  assert.equal(passed.mutants[0]?.caught, true);

  const vacuous = await evaluateModel(fakeChecker(() => result()), model, source);
  assert.equal(vacuous.passed, false);
  assert.match(vacuous.problems.join(" "), /was not caught: the model still passes without it/);
});

test("evaluateModel stops at a failing base model and does not run the broken copies", async () => {
  const checker = fakeChecker(() => violated("NoDoubleBooking"));
  const verdict = await evaluateModel(checker, model, source);
  assert.equal(verdict.passed, false);
  assert.equal(checker.seen.length, 1);
  assert.equal(verdict.failingSequence?.rule, "NoDoubleBooking");
});
