import { test } from "node:test";
import assert from "node:assert/strict";
import { cp, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { processChecker } from "./checker.ts";
import { checkModelDir } from "./check-dir.ts";
import { lf } from "./manifest.ts";
import { smokeTest } from "./smoke.ts";

const tlaTsDir = process.env["OSA_TLA_TS_DIR"] ?? "";
const skip = tlaTsDir === "" ? "set OSA_TLA_TS_DIR to an `osa formal install` directory to run the live tla-ts tests" : false;
const example = fileURLToPath(new URL("../../docs/osa/formal-example", import.meta.url));
const checker = (over: { timeoutMs?: number; maxHeapMb?: number } = {}) => processChecker({ tlaTsDir, timeoutMs: over.timeoutMs ?? 60_000, maxHeapMb: over.maxHeapMb ?? 256, workers: 1 });

test("live: the self-test passes a good model and fails a bad one", { skip }, async () => {
  const smoke = await smokeTest(checker());
  assert.equal(smoke.ok, true, smoke.detail);
});

test("live: the booking example passes and its broken copy is caught", { skip }, async () => {
  const report = await checkModelDir(checker(), example);
  assert.equal(report.ok, true, report.problems.join("; "));
  assert.equal(report.models[0]?.mutants[0]?.caught, true);
  assert.ok((report.models[0]?.distinctStates ?? 0) > 1);
});

test("live: the booking design without the re-check gives the failing sequence", { skip }, async () => {
  const dir = await mkdtemp(`${tmpdir()}/osa-formal-live-`);
  await cp(example, dir, { recursive: true });
  const tla = lf(await readFile(`${dir}/Booking.tla`, "utf8"));
  await writeFile(`${dir}/Booking.tla`, tla.replace("           /\\ Free(target[p])\n", ""));
  const report = await checkModelDir(checker(), dir);
  assert.equal(report.ok, false);
  assert.equal(report.models[0]?.failingSequence?.rule, "NoDoubleBooking");
  assert.match(report.problems.join(" "), /NoDoubleBooking breaks in this order of events: start -> Check/);
});

test("live: a rule that is always true is caught by the broken copy", { skip }, async () => {
  const dir = await mkdtemp(`${tmpdir()}/osa-formal-live-`);
  await cp(example, dir, { recursive: true });
  const tla = lf(await readFile(`${dir}/Booking.tla`, "utf8"));
  await writeFile(`${dir}/Booking.tla`, tla.replace("NoDoubleBooking ==", "NoDoubleBooking == TRUE \\/"));
  const report = await checkModelDir(checker(), dir);
  assert.equal(report.ok, false);
  assert.match(report.problems.join(" "), /was not caught: the model still passes without it/);
});

test("live: a model that never ends is stopped and reported as not finished", { skip }, async () => {
  const outcome = await checker({ timeoutMs: 4000, maxHeapMb: 128 }).check({ main: "Big", modules: { Big: "---- MODULE Big ----\nEXTENDS Naturals\nVARIABLE x\nInit == x = 0\nNext == x' = x + 1\nAlways == x >= 0\n====\n" }, cfg: "INIT Init\nNEXT Next\nINVARIANT Always\n" });
  assert.equal(outcome.kind, "unfinished");
});

test("live: a syntax error and a missing rule are reported as an unusable model", { skip }, async () => {
  const syntax = await checker().check({ main: "Bad", modules: { Bad: "---- MODULE Bad ----\nVARIABLE x\nInit == x = (\n====\n" }, cfg: "INIT Init\nNEXT Init\n" });
  assert.equal(syntax.kind, "invalid");
  const missing = await checker().check({ main: "M", modules: { M: "---- MODULE M ----\nVARIABLE x\nInit == x = 0\nNext == x' = x\n====\n" }, cfg: "INIT Init\nNEXT Next\nINVARIANT Nope\n" });
  assert.ok(missing.kind === "invalid" && missing.errorKind === "config", JSON.stringify(missing));
});

test("live: a model cannot read files", { skip }, async () => {
  const outcome = await checker().check({ main: "Io", modules: { Io: "---- MODULE Io ----\nEXTENDS IOUtils\nVARIABLE x\nInit == x = 0\nNext == x' = x\n====\n" }, cfg: "INIT Init\nNEXT Next\n" });
  assert.equal(outcome.kind, "invalid");
});

test("live: the rule text is found with the definitions it uses, so a change to a helper is seen", { skip }, async () => {
  const tla = lf(await readFile(`${example}/Booking.tla`, "utf8"));
  const base = { main: "Booking", modules: { Booking: tla }, cfg: "" };
  const before = await checker().definitions(base, ["NoDoubleBooking", "Nope"]);
  assert.ok(before.kind === "definitions", JSON.stringify(before));
  assert.deepEqual(before.missing, ["Nope"]);
  assert.match(before.definitions["NoDoubleBooking"] ?? "", /Cardinality/);
  const edited = await checker().definitions({ ...base, modules: { Booking: tla.replace("Free(target[p])\n           /\\ booked'", "Free(target[p])\n           /\\   booked'") } }, ["NoDoubleBooking"]);
  assert.ok(edited.kind === "definitions");
  assert.equal(edited.definitions["NoDoubleBooking"], before.definitions["NoDoubleBooking"], "a whitespace change elsewhere is not a rule change");
  const weakened = await checker().definitions({ ...base, modules: { Booking: tla.replace("<= 1", "<= 2") } }, ["NoDoubleBooking"]);
  assert.ok(weakened.kind === "definitions");
  assert.notEqual(weakened.definitions["NoDoubleBooking"], before.definitions["NoDoubleBooking"]);
});
