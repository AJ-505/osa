import { test } from "node:test";
import assert from "node:assert/strict";
import { PLAN_TRUNCATION_MARKER, clampOversizePlanStrings } from "./intake.ts";

test("clampOversizePlanStrings clamps each over-long free-text field to its limit with a marker naming the original length, leaving short values untouched", () => {
  const input = {
    inScope: ["x".repeat(600), "ok"],
    researchPlan: { topic: "y".repeat(300) },
  };
  const { value, clamps } = clampOversizePlanStrings(input);
  const out = value as { inScope: string[]; researchPlan: { topic: string } };

  assert.ok((out.inScope[0] ?? "").length <= 400);
  assert.ok((out.inScope[0] ?? "").endsWith(PLAN_TRUNCATION_MARKER(600)));
  assert.equal(out.inScope[1], "ok", "the in-limit item is untouched");
  assert.ok(out.researchPlan.topic.length <= 200);
  assert.ok(out.researchPlan.topic.endsWith(PLAN_TRUNCATION_MARKER(300)));

  assert.equal(clamps.length, 2);
  const inScope = clamps.find((c) => c.field === "inScope[0]");
  assert.deepEqual(inScope, { field: "inScope[0]", originalLength: 600, limit: 400 });
  const topic = clamps.find((c) => c.field === "researchPlan.topic");
  assert.deepEqual(topic, { field: "researchPlan.topic", originalLength: 300, limit: 200 });

  // raw input not mutated
  assert.equal((input.inScope[0] ?? "").length, 600);
});

test("clampOversizePlanStrings leaves an all-within-limit object unchanged with no clamps", () => {
  const input = {
    tldr: ["a", "b", "c"],
    problem: "short",
    inScope: ["one", "two"],
    researchPlan: { topic: "t", timeRange: "now", items: [{ slug: "s", title: "T", question: "q", modules: ["general-web"] }], docsTargets: ["Node.js"], academicQueries: [], priorArtQueries: [] },
    assumptions: [{ text: "a thing", risk: "safe" }],
    recommendedQuestions: [{ question: "q?", default: "d" }],
  };
  const { value, clamps } = clampOversizePlanStrings(input);
  assert.equal(clamps.length, 0);
  assert.deepEqual(value, input);
});

test("clampOversizePlanStrings leaves non-string values and non-object input untouched with no clamps", () => {
  const withNumber = clampOversizePlanStrings({ problem: 123 });
  assert.deepEqual(withNumber.clamps, []);
  assert.deepEqual((withNumber.value as { problem: unknown }).problem, 123);

  for (const nonObject of [null, undefined, 42, "string", ["an", "array"]]) {
    const r = clampOversizePlanStrings(nonObject);
    assert.deepEqual(r, { value: nonObject, clamps: [] });
  }
});

test("clampOversizePlanStrings: a clamped string is exactly at most its limit (boundary)", () => {
  // limit - 1 and limit stay untouched; limit + 1 is clamped to exactly <= limit.
  const atLimit = clampOversizePlanStrings({ problem: "p".repeat(1500) });
  assert.equal(atLimit.clamps.length, 0, "a string exactly at the limit is not clamped");

  const over = clampOversizePlanStrings({ problem: "p".repeat(1501) });
  const clampedProblem = (over.value as { problem: string }).problem;
  assert.equal(over.clamps.length, 1);
  assert.ok(clampedProblem.length <= 1500);
  assert.ok(clampedProblem.endsWith(PLAN_TRUNCATION_MARKER(1501)));
});

test("clampOversizePlanStrings does not throw on malformed sub-structure and never touches structural fields", () => {
  const input = {
    researchPlan: { items: "not-an-array", topic: "t" },
    assumptions: [42, { text: "ok", risk: "safe" }],
    recommendedQuestions: "nope",
  };
  const { value, clamps } = clampOversizePlanStrings(input);
  assert.equal(clamps.length, 0);
  // malformed shapes are passed through for the schema to reject
  assert.equal((value as { researchPlan: { items: unknown } }).researchPlan.items, "not-an-array");
});

test("clampOversizePlanStrings clamps nested research items and never touches slug/modules", () => {
  const input = {
    researchPlan: { items: [{ slug: "keep-me", title: "T", question: "q".repeat(500), modules: ["general-web"] }] },
  };
  const { value, clamps } = clampOversizePlanStrings(input);
  const items = (value as { researchPlan: { items: { slug: string; question: string; modules: string[] }[] } }).researchPlan.items;
  const item = items[0];
  assert.ok(item);
  assert.equal(item.slug, "keep-me");
  assert.deepEqual(item.modules, ["general-web"]);
  assert.ok(item.question.length <= 400);
  assert.equal(clamps[0]?.field, "researchPlan.items[0].question");
});

test("an over-long 'safe' assumption that gets clamped is upgraded to 'risky': the cut-off tail was never seen, so it cannot be judged safe (a dangerous clause past the limit must not skip the person's approval)", () => {
  const tail = " We will delete production data.";
  const long = { text: "a".repeat(540) + tail, risk: "safe" };
  const { value, clamps } = clampOversizePlanStrings({
    assumptions: [long, { text: "short and fine", risk: "safe" }, { text: "b".repeat(700), risk: "defaulted" }, { text: "c".repeat(700), risk: "risky" }],
  });
  const out = value as { assumptions: { text: string; risk: string }[] };
  assert.equal(clamps.length, 3);
  assert.ok(!(out.assumptions[0]?.text ?? "").includes("delete production data"), "the dangerous clause really was cut off");
  assert.equal(out.assumptions[0]?.risk, "risky", "a clamped safe assumption is upgraded to risky");
  assert.equal(out.assumptions[1]?.risk, "safe", "an in-limit safe assumption is left alone");
  assert.equal(out.assumptions[2]?.risk, "defaulted", "a clamped defaulted assumption is not touched");
  assert.equal(out.assumptions[3]?.risk, "risky");
});
