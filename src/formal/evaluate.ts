import type { CheckOutcome, Checker, ModelSource, TraceStep } from "./checker.ts";
import { type FormalModel, type FormalMutant, lf } from "./manifest.ts";

export interface MutantVerdict {
  readonly guard: string;
  readonly breaks: string;
  readonly caught: boolean;
  readonly detail: string;
}

export interface FailingSequence {
  readonly rule: string;
  readonly trace: readonly TraceStep[];
}

export interface ModelVerdict {
  readonly module: string;
  readonly passed: boolean;
  readonly problems: readonly string[];
  readonly distinctStates: number;
  readonly ms: number;
  readonly failingSequence: FailingSequence | null;
  readonly mutants: readonly MutantVerdict[];
}

export function describeSequence(trace: readonly TraceStep[]): string {
  return trace.map((step, i) => (i === 0 ? "start" : (step.action ?? "step"))).join(" -> ");
}

export function judgeBase(model: FormalModel, outcome: CheckOutcome): { readonly problems: string[]; readonly failingSequence: FailingSequence | null } {
  if (outcome.kind === "unfinished") return { problems: [`${model.module}: ${outcome.reason}`], failingSequence: null };
  if (outcome.kind === "invalid") return { problems: [`${model.module}: tla-ts could not use the model (${outcome.errorKind}): ${outcome.message}`], failingSequence: null };
  const problems: string[] = [];
  const failingSequence = outcome.violation === null ? null : { rule: outcome.violation.name, trace: outcome.violation.trace };
  if (failingSequence !== null) problems.push(`${model.module}: the rule ${failingSequence.rule} breaks in this order of events: ${describeSequence(failingSequence.trace)}.`);
  else if (outcome.status !== "success") problems.push(`${model.module}: tla-ts reported ${outcome.status}${outcome.failure === null ? "" : `: ${outcome.failure}`}.`);
  if (outcome.initialStates < 1) problems.push(`${model.module}: the model has no starting state, so every rule passes without checking anything.`);
  if (outcome.queuedStates !== 0) problems.push(`${model.module}: the search did not finish (${String(outcome.queuedStates)} states were left).`);
  const checked = new Set([...outcome.invariants, ...outcome.properties]);
  if (checked.size === 0) problems.push(`${model.module}: the .cfg file checks no rule.`);
  for (const rule of model.rules) if (!checked.has(rule.name)) problems.push(`${model.module}: the .cfg file does not check the rule ${rule.name}.`);
  return { problems, failingSequence };
}

export function applyMutant(source: string, mutant: FormalMutant): string | null {
  const [text, find] = [lf(source), lf(mutant.find)];
  const at = text.indexOf(find);
  if (at < 0 || text.indexOf(find, at + 1) >= 0) return null;
  return `${text.slice(0, at)}${lf(mutant.replace)}${text.slice(at + find.length)}`;
}

export function judgeMutant(mutant: FormalMutant, outcome: CheckOutcome | null): MutantVerdict {
  const verdict = (caught: boolean, detail: string): MutantVerdict => ({ guard: mutant.guard, breaks: mutant.breaks, caught, detail });
  if (outcome === null) return verdict(false, "the text to remove does not appear exactly once in the model");
  if (outcome.kind === "unfinished") return verdict(false, outcome.reason);
  if (outcome.kind === "invalid") return verdict(false, `the broken copy is not a usable model (${outcome.errorKind}): ${outcome.message}`);
  if (outcome.violation?.name === mutant.breaks) return verdict(true, `${mutant.breaks} breaks without it`);
  if (outcome.violation !== null) return verdict(false, `without it a different rule breaks (${outcome.violation.name}), not ${mutant.breaks}`);
  if (outcome.status === "success") return verdict(false, `the model still passes without it, so ${mutant.breaks} does not test it`);
  return verdict(false, `tla-ts reported ${outcome.status}, not a broken ${mutant.breaks}`);
}

export async function evaluateModel(checker: Checker, model: FormalModel, source: ModelSource): Promise<ModelVerdict> {
  const base = await checker.check(source);
  const { problems, failingSequence } = judgeBase(model, base);
  const stats = base.kind === "result" ? { distinctStates: base.distinctStates, ms: base.ms } : { distinctStates: 0, ms: 0 };
  if (problems.length > 0) return { module: model.module, passed: false, problems, failingSequence, mutants: [], ...stats };
  const main = source.modules[source.main] ?? "";
  const mutants: MutantVerdict[] = [];
  for (const mutant of model.mutants) {
    const broken = applyMutant(main, mutant);
    const outcome = broken === null ? null : await checker.check({ ...source, modules: { ...source.modules, [source.main]: broken } });
    mutants.push(judgeMutant(mutant, outcome));
  }
  const missed = mutants.filter((m) => !m.caught).map((m) => `${model.module}: the broken copy without "${m.guard}" was not caught: ${m.detail}.`);
  return { module: model.module, passed: missed.length === 0, problems: missed, failingSequence: null, mutants, ...stats };
}
