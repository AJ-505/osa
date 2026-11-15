import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveAssumptions, type AssumptionDecision } from "./assumptions.ts";

/** Two risky items in the plan's own order; indices are 1-based (item 1 = RISKY[0]). */
const RISKY = ["uses Alembic migrations", "stores sessions in Redis"] as const;

/** The default no-acceptance decision; tests override only what they exercise. */
const NONE: AssumptionDecision = { acceptAll: false, accepted: [], corrections: [] };

test("acceptAll satisfies every item regardless of the lists", () => {
  const r = resolveAssumptions(RISKY, { ...NONE, acceptAll: true });
  assert.equal(r.satisfied, true);
  assert.deepEqual(r.unaccepted, []);
  assert.deepEqual(r.acceptedTexts, [...RISKY]);
});

test("accept item 1 by index and item 2 by exact text satisfies both", () => {
  const r = resolveAssumptions(RISKY, { ...NONE, accepted: [1, RISKY[1]] });
  assert.equal(r.satisfied, true);
  assert.deepEqual(r.unaccepted, []);
  assert.deepEqual(r.acceptedTexts, [...RISKY]);
});

test("accepting only one of two items leaves the other unaccepted", () => {
  const r = resolveAssumptions(RISKY, { ...NONE, accepted: [1] });
  assert.equal(r.satisfied, false);
  assert.deepEqual(r.unaccepted, [RISKY[1]]);
  assert.deepEqual(r.acceptedTexts, [RISKY[0]]);
});

test("a correction by index satisfies its item and carries the resolved pair", () => {
  const r = resolveAssumptions(RISKY, { ...NONE, corrections: [{ target: 1, correction: "plain SQL migrations" }] });
  assert.equal(r.satisfied, false); // item 2 still outstanding
  assert.deepEqual(r.unaccepted, [RISKY[1]]);
  assert.deepEqual(r.corrections, [{ assumption: RISKY[0], correction: "plain SQL migrations" }]);
  assert.deepEqual(r.acceptedTexts, [RISKY[0]]);
});

test("a correction by exact text satisfies its item without being in accepted", () => {
  const r = resolveAssumptions(RISKY, {
    acceptAll: false,
    accepted: [1],
    corrections: [{ target: RISKY[1], correction: "sessions live in Postgres" }],
  });
  assert.equal(r.satisfied, true);
  assert.deepEqual(r.corrections, [{ assumption: RISKY[1], correction: "sessions live in Postgres" }]);
});

test("an out-of-range index and a non-matching text are ignored, not thrown", () => {
  const r = resolveAssumptions(RISKY, { ...NONE, accepted: [3, "no such assumption"] });
  assert.equal(r.satisfied, false);
  assert.deepEqual(r.unaccepted, [...RISKY]);
  assert.deepEqual(r.acceptedTexts, []);
});

test("a correction whose target resolves to no item is dropped and satisfies nothing", () => {
  const r = resolveAssumptions(RISKY, { ...NONE, corrections: [{ target: 9, correction: "irrelevant" }] });
  assert.equal(r.satisfied, false);
  assert.deepEqual(r.unaccepted, [...RISKY]);
  assert.deepEqual(r.corrections, []);
});

test("an item both accepted and corrected appears once and is satisfied", () => {
  const r = resolveAssumptions(RISKY, {
    acceptAll: false,
    accepted: [1, 1, RISKY[1]],
    corrections: [{ target: 1, correction: "plain SQL migrations" }, { target: 1, correction: "ignored duplicate" }],
  });
  assert.equal(r.satisfied, true);
  assert.deepEqual(r.acceptedTexts, [...RISKY]);
  assert.deepEqual(r.corrections, [{ assumption: RISKY[0], correction: "plain SQL migrations" }]);
});

test("an empty risky list is satisfied with empty outputs", () => {
  const r = resolveAssumptions([], { ...NONE, accepted: [1], corrections: [{ target: 1, correction: "x" }] });
  assert.equal(r.satisfied, true);
  assert.deepEqual(r.unaccepted, []);
  assert.deepEqual(r.acceptedTexts, []);
  assert.deepEqual(r.corrections, []);
});

test("a correction whose target matches nothing is reported in `problems` (not silently dropped), even when acceptAll satisfies every item", () => {
  const r = resolveAssumptions(RISKY, { acceptAll: true, accepted: [], corrections: [{ target: "typo'd text", correction: "x" }, { target: 9, correction: "y" }] });
  assert.equal(r.satisfied, true);
  assert.equal(r.problems.length, 2);
  assert.match(r.problems[0] ?? "", /correction target .*typo'd text.* matches no risky assumption/);
  assert.match(r.problems[1] ?? "", /correction target 9 matches no risky assumption/);
  assert.deepEqual(r.corrections, []);
});

test("an accept selector that matches nothing is reported in `problems`; a valid one is not", () => {
  const r = resolveAssumptions(RISKY, { ...NONE, accepted: [1, 5, "nope"] });
  assert.equal(r.problems.length, 2);
  assert.match(r.problems.join("\n"), /accepted assumption 5 matches no risky assumption/);
  assert.match(r.problems.join("\n"), /accepted assumption .*nope.* matches no risky assumption/);
});

test("two different corrections on the same item are a problem (the second would be lost); the same correction twice collapses without a problem", () => {
  const conflict = resolveAssumptions(RISKY, { ...NONE, corrections: [{ target: 1, correction: "first" }, { target: RISKY[0], correction: "second" }, { target: 2, correction: "ok" }] });
  assert.equal(conflict.satisfied, true);
  assert.equal(conflict.problems.length, 1);
  assert.match(conflict.problems[0] ?? "", /more than one different correction/);
  assert.deepEqual(conflict.corrections.map((c) => c.correction), ["first", "ok"]);

  const same = resolveAssumptions(RISKY, { ...NONE, corrections: [{ target: 1, correction: "same" }, { target: 1, correction: "same" }, { target: 2, correction: "ok" }] });
  assert.deepEqual(same.problems, []);
});

test("a text that matches two identical risky items is ambiguous: reported, and it accepts nothing", () => {
  const dup = ["same text", "same text"];
  const r = resolveAssumptions(dup, { ...NONE, accepted: ["same text"] });
  assert.equal(r.satisfied, false);
  assert.match(r.problems.join("\n"), /ambiguous/);
  assert.deepEqual(r.acceptedTexts, []);
});

test("a clean decision has no problems", () => {
  const r = resolveAssumptions(RISKY, { ...NONE, accepted: [1], corrections: [{ target: 2, correction: "c" }] });
  assert.deepEqual(r.problems, []);
});
