import { z } from "zod";

const RuleSummary = z.object({ name: z.string(), text: z.string(), criterion: z.string() });

const ModelSummary = z.object({
  module: z.string(),
  bounds: z.string(),
  omits: z.array(z.string()),
  describes: z.array(z.string()),
  rules: z.array(RuleSummary),
  distinctStates: z.number(),
  ms: z.number(),
  mutants: z.array(z.object({ guard: z.string(), caught: z.boolean() })),
});

export const FormalSummary = z.object({
  status: z.enum(["skipped", "not-needed", "passed"]),
  reason: z.string(),
  writer: z.string().nullable(),
  reviewer: z.string().nullable(),
  rounds: z.number(),
  models: z.array(ModelSummary),
  fixedSequences: z.array(z.object({ rule: z.string(), text: z.string(), sequence: z.string() })),
  designChanges: z.array(z.string()),
  warnings: z.array(z.string()),
});

export type FormalSummary = z.infer<typeof FormalSummary>;
export type FormalModelSummary = z.infer<typeof ModelSummary>;

export interface FormalFinal {
  readonly passed: boolean;
  readonly models: readonly { readonly module: string; readonly passed: boolean; readonly distinctStates: number; readonly mutantsCaught: number; readonly mutantsTotal: number }[];
  readonly problems: readonly string[];
}

export const DESIGN_NOT_CODE = "This checks a model of the design, not every line of the code.";

const OMITS_SHOWN = 3;

const plural = (n: number, one: string, many: string): string => `${String(n)} ${n === 1 ? one : many}`;

export function designCheckTldr(s: FormalSummary): string[] {
  if (s.status === "skipped") return [`**Design check:** skipped. ${s.reason}`];
  if (s.status === "not-needed") return [`**Design check:** no model needed. ${s.reason}`];
  const rules = s.models.reduce((n, m) => n + m.rules.length, 0);
  const caught = s.models.reduce((n, m) => n + m.mutants.filter((x) => x.caught).length, 0);
  const omits = [...new Set(s.models.flatMap((m) => m.omits))];
  const lines = [
    `**Design check:** ${plural(rules, "rule holds", "rules hold")} in every order of events (${s.models.map((m) => m.bounds).join("; ")}). ${plural(caught, "safety check in the design is", "safety checks in the design are")} shown to be needed.`,
  ];
  for (const m of s.models) for (const r of m.rules) lines.push(`- ${r.text} (${r.criterion})`);
  if (s.fixedSequences.length > 0) lines.push(`- The check found ${plural(s.fixedSequences.length, "order of events", "orders of events")} that broke a rule; the design was changed and a test for each is now required.`);
  if (omits.length > 0) lines.push(`- Not checked: ${omits.slice(0, OMITS_SHOWN).join("; ")}${omits.length > OMITS_SHOWN ? `; and ${plural(omits.length - OMITS_SHOWN, "more thing", "more things")} listed in the spec` : ""}.`);
  for (const w of s.warnings) lines.push(`- ${w}`);
  return lines;
}

export function designCheckSummary(s: FormalSummary | null, final: FormalFinal | null): string[] {
  if (s === null) return [];
  if (s.status !== "passed") return designCheckTldr(s).map((l) => l.replace(/^\*\*Design check:\*\* /, "Design check: "));
  const lines = designCheckTldr(s).map((l) => l.replace(/^\*\*Design check:\*\* /, "Before the build: "));
  if (final !== null) {
    lines.push(
      final.passed
        ? `After the build: the models in formal/ still hold every rule (${final.models.map((m) => `${m.module}: ${String(m.distinctStates)} states, ${String(m.mutantsCaught)} of ${String(m.mutantsTotal)} broken copies caught`).join("; ")}).`
        : `After the build: the models in formal/ FAILED. ${final.problems.join(" ")}`,
    );
  }
  lines.push(DESIGN_NOT_CODE);
  return lines;
}
