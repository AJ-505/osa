import { mkdir, rm, writeFile } from "node:fs/promises";
import { FormalCheckFailedError } from "../domain/errors.ts";
import type { Seat } from "../domain/independence.ts";
import type { OsaConfig } from "../domain/osa-config.ts";
import type { TextCall } from "../ports/text-provider.ts";
import type { EventSink } from "../osa/events.ts";
import { classifyModel } from "../adapters/model-classes.ts";
import { seatKey } from "../osa/seats.ts";
import { resolveTlaTsDir } from "../research/net/tla-download.ts";
import { type Checker, processChecker } from "./checker.ts";
import { type FormalCheckReport, checkManifest } from "./check-dir.ts";
import { type DesignDocs, type WrittenModel, buildFixPrompt, buildReviewPrompt, buildWriterPrompt, parseReview, parseWriterReply } from "./design-prompt.ts";
import { describeSequence } from "./evaluate.ts";
import { tlaTsInstalled } from "./install.ts";
import { FORMAL_MANIFEST } from "./manifest.ts";
import { type FormalSummary, summarizeReport } from "./summary.ts";

export interface DesignCheckInput extends DesignDocs {
  readonly repoDir: string;
  readonly formalDirAbs: string;
  readonly formalDirRel: string;
  readonly formal: OsaConfig["formal"];
  readonly seats: readonly [Seat, Seat];
  readonly textCall: TextCall;
  readonly events: EventSink;
  readonly timeoutMs: number;
  readonly checker?: Checker;
}

export interface DesignCheckResult {
  readonly summary: FormalSummary;
  readonly specMarkdown: string;
}

const BAND_RANK: Readonly<Record<string, number>> = { high: 3, mid: 2, unknown: 1, low: 0 };

export function chooseWriter(seats: readonly [Seat, Seat]): { readonly writer: Seat; readonly reviewer: Seat } {
  const [a, b] = seats;
  return (BAND_RANK[classifyModel(b).band] ?? 0) > (BAND_RANK[classifyModel(a).band] ?? 0) ? { writer: b, reviewer: a } : { writer: a, reviewer: b };
}

export function weakWriterWarning(writer: Seat): string | null {
  const band = classifyModel(writer).band;
  if (band !== "low") return null;
  return `Only a small AI model (${seatKey(writer)}) was available to write the design model. Small models often write a model that does not match the real design, so treat a passing design check with care.`;
}

export function nextCriterionNumber(specMarkdown: string): number {
  let max = 0;
  for (const m of specMarkdown.matchAll(/^S(\d+)\.\s/gm)) max = Math.max(max, Number(m[1]));
  return max + 1;
}

export function applyDesignCheck(specMarkdown: string, summary: FormalSummary, formalDirRel: string): string {
  if (summary.status === "skipped") return specMarkdown;
  const lines = ["## Design check", ""];
  if (summary.status === "not-needed") {
    lines.push(`No model was written: ${summary.reason}`);
    return `${specMarkdown.trimEnd()}\n\n${lines.join("\n")}\n`;
  }
  lines.push(
    `${summary.reason} The design was described as ${String(summary.models.length)} TLA+ model(s) in \`${formalDirRel}/\` and checked with tla-ts in every order of events inside small limits. These rules are locked with the spec: the build must not change or weaken them.`,
    "",
    "### Rules",
    "",
  );
  for (const m of summary.models) {
    if (summary.models.length > 1) lines.push(`#### ${m.module}`, "");
    lines.push(`Checked with ${m.bounds}.`, "");
    for (const r of m.rules) lines.push(`- \`${r.name}\` (${r.criterion}): ${r.text}`);
    lines.push("");
    if (m.omits.length > 0) lines.push("Not checked by this model:", "", ...m.omits.map((o) => `- ${o}`), "");
  }
  if (summary.designChanges.length > 0) lines.push("### Design changes found by the check", "", ...summary.designChanges.map((d) => d.trim()), "");
  if (summary.fixedSequences.length > 0) {
    let n = nextCriterionNumber(specMarkdown);
    lines.push("### Additional acceptance criteria", "");
    for (const s of summary.fixedSequences) lines.push(`S${String(n++)}. A test runs the order of events "${s.sequence}" against the real code and shows that it cannot break the rule: ${s.text} _(design check: ${s.rule})_`);
  }
  return `${specMarkdown.trimEnd()}\n\n${lines.join("\n").trimEnd()}\n`;
}

async function writeModelFiles(dirAbs: string, written: WrittenModel): Promise<void> {
  await rm(dirAbs, { recursive: true, force: true });
  await mkdir(dirAbs, { recursive: true });
  await writeFile(`${dirAbs}/${FORMAL_MANIFEST}`, `${JSON.stringify(written.manifest, null, 2)}\n`, "utf8");
  for (const [name, text] of Object.entries(written.files)) await writeFile(`${dirAbs}/${name}`, text, "utf8");
}

export function checkerLines(report: FormalCheckReport): string[] {
  return report.models.map((m) => `${m.module}: ${m.passed ? "passed" : "failed"}, ${String(m.distinctStates)} distinct states; broken copies caught: ${String(m.mutants.filter((x) => x.caught).length)} of ${String(m.mutants.length)}`);
}

async function skipped(i: DesignCheckInput, reason: string, rounds: number): Promise<DesignCheckResult> {
  const summary: FormalSummary = { status: "skipped", reason, writer: null, reviewer: null, rounds, models: [], fixedSequences: [], designChanges: [], warnings: [`The design check was skipped: ${reason}`] };
  await i.events.emit("formal_check_done", { status: "skipped", reason, rounds });
  return { summary, specMarkdown: i.specMarkdown };
}

export async function runDesignCheck(i: DesignCheckInput): Promise<DesignCheckResult> {
  const { writer, reviewer } = chooseWriter(i.seats);
  const warnings = [weakWriterWarning(writer)].filter((w): w is string => w !== null);
  const tlaTsDir = resolveTlaTsDir(i.formal.tlaTsDir);
  if (i.checker === undefined && !(await tlaTsInstalled(tlaTsDir))) {
    const reason = `tla-ts is not installed in ${tlaTsDir}. Run \`osa formal install\`.`;
    if (i.formal.mode === "required") throw new FormalCheckFailedError(`The design check is required, but ${reason}`, { tlaTsDir });
    return skipped(i, reason, 0);
  }
  const checker = i.checker ?? processChecker({ tlaTsDir, timeoutMs: i.formal.timeoutMs, maxHeapMb: i.formal.maxHeapMb, workers: i.formal.workers });
  const call = async (seat: Seat, prompt: string, purpose: string): Promise<string | null> => {
    const r = await i.textCall(seat.provider, { prompt, cwd: i.repoDir, timeoutMs: i.timeoutMs, tier: "verification-grade", webSearch: false, modelOverride: seat.model }, purpose);
    return r.outcome.ok ? r.outcome.text : null;
  };

  const fixedSequences: { rule: string; text: string; sequence: string }[] = [];
  const designChanges: string[] = [];
  let previous: WrittenModel | null = null;
  let previousReply = "";
  let problems: string[] = [];
  let failingOrder = false;
  let answered = false;
  for (let round = 1; round <= i.formal.rounds; round++) {
    const prompt = round === 1 ? buildWriterPrompt(i) : buildFixPrompt(i, previous, previousReply, problems, failingOrder);
    const reply = await call(writer, prompt, "formal-model");
    if (reply === null) {
      problems = ["The AI did not answer."];
      failingOrder = false;
      await i.events.emit("formal_round", { round, writer: seatKey(writer), outcome: "no-answer" });
      continue;
    }
    answered = true;
    previousReply = reply;
    const parsed = parseWriterReply(reply);
    if ("problem" in parsed) {
      problems = [parsed.problem];
      failingOrder = false;
      await i.events.emit("formal_round", { round, writer: seatKey(writer), outcome: "unreadable", problem: parsed.problem });
      continue;
    }
    const written = parsed.written;
    previous = written;
    if (written.designChange !== null && !designChanges.includes(written.designChange)) designChanges.push(written.designChange);
    if (written.manifest.status === "not-needed") {
      await i.events.emit("formal_round", { round, writer: seatKey(writer), outcome: "not-needed" });
      const summary: FormalSummary = { status: "not-needed", reason: written.manifest.reason, writer: seatKey(writer), reviewer: null, rounds: round, models: [], fixedSequences: [], designChanges: [], warnings };
      await i.events.emit("formal_check_done", { status: "not-needed", reason: written.manifest.reason, rounds: round });
      return { summary, specMarkdown: applyDesignCheck(i.specMarkdown, summary, i.formalDirRel) };
    }
    await writeModelFiles(i.formalDirAbs, written);
    const report = await checkManifest(checker, i.formalDirAbs, written.manifest);
    const sequence = report.models.find((m) => m.failingSequence !== null)?.failingSequence ?? null;
    await i.events.emit("formal_round", { round, writer: seatKey(writer), outcome: report.ok ? "passed" : "failed", problems: report.problems.slice(0, 10), failingRule: sequence?.rule ?? null });
    if (sequence !== null) {
      const rule = written.manifest.models.flatMap((m) => m.rules).find((r) => r.name === sequence.rule);
      const found = { rule: sequence.rule, text: rule?.text ?? sequence.rule, sequence: describeSequence(sequence.trace) };
      if (!fixedSequences.some((f) => f.rule === found.rule && f.sequence === found.sequence)) fixedSequences.push(found);
    }
    if (!report.ok) {
      problems = [...report.problems];
      failingOrder = sequence !== null;
      continue;
    }
    const reviewText = await call(reviewer, buildReviewPrompt(i, written, checkerLines(report)), "formal-review");
    const review = reviewText === null ? null : parseReview(reviewText);
    await i.events.emit("formal_review", { round, reviewer: seatKey(reviewer), ok: review?.ok ?? null, problems: review?.problems ?? [] });
    if (review === null) warnings.push(`The second AI (${seatKey(reviewer)}) could not review the design model, so only the checker's result stands.`);
    if (review !== null && !review.ok && review.problems.length > 0 && round < i.formal.rounds) {
      problems = review.problems.map((p) => `Reviewer: ${p}`);
      failingOrder = false;
      continue;
    }
    if (review !== null && !review.ok) warnings.push(`The second AI (${seatKey(reviewer)}) still had doubts about the design model: ${review.problems.join(" ")}`);
    const summary = summarizeReport(report, written.manifest, { writer: seatKey(writer), reviewer: seatKey(reviewer), rounds: round, fixedSequences, designChanges, warnings });
    await i.events.emit("formal_check_done", { status: "passed", rounds: round, models: summary.models.length, rules: summary.models.reduce((n, m) => n + m.rules.length, 0), fixedSequences: fixedSequences.length });
    return { summary, specMarkdown: applyDesignCheck(i.specMarkdown, summary, i.formalDirRel) };
  }
  if (!answered && i.formal.mode === "auto") return skipped(i, `The AI (${seatKey(writer)}) did not answer in any of the ${String(i.formal.rounds)} round(s), so no model was written.`, i.formal.rounds);
  await i.events.emit("formal_check_done", { status: "failed", rounds: i.formal.rounds, problems: problems.slice(0, 10) });
  throw new FormalCheckFailedError(`The design check did not pass after ${String(i.formal.rounds)} round(s): ${problems.join(" ")}`, { problems, formalDir: i.formalDirRel });
}
