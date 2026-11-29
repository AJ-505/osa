import { z } from "zod";
import { NO_QUESTIONS } from "../osa/prompt-rules.ts";
import { extractJsonObject } from "../osa/intake.ts";
import { FormalManifest, lf, manifestProblems } from "./manifest.ts";

export interface DesignDocs {
  readonly prdMarkdown: string;
  readonly contextMarkdown: string;
  readonly specMarkdown: string;
}

export interface WrittenModel {
  readonly manifest: FormalManifest;
  readonly files: Readonly<Record<string, string>>;
  readonly designChange: string | null;
}

const EXAMPLE_TLA = String.raw`---- MODULE Booking ----
EXTENDS Naturals, FiniteSets
CONSTANTS People, Seats
VARIABLES pc, target, booked
vars == <<pc, target, booked>>
Init == /\ pc = [p \in People |-> "idle"]
        /\ target = [p \in People |-> "none"]
        /\ booked = {}
Free(s) == ~\E q \in People : <<q, s>> \in booked
Check(p, s) == /\ pc[p] = "idle"
               /\ Free(s)
               /\ pc' = [pc EXCEPT ![p] = "checked"]
               /\ target' = [target EXCEPT ![p] = s]
               /\ UNCHANGED booked
Book(p) == /\ pc[p] = "checked"
           /\ Free(target[p])
           /\ booked' = booked \cup {<<p, target[p]>>}
           /\ pc' = [pc EXCEPT ![p] = "done"]
           /\ UNCHANGED target
Next == \E p \in People : (\E s \in Seats : Check(p, s)) \/ Book(p)
Spec == Init /\ [][Next]_vars
NoDoubleBooking == \A s \in Seats : Cardinality({q \in People : <<q, s>> \in booked}) <= 1
====`;

const EXAMPLE_CFG = `SPECIFICATION Spec
CONSTANTS People = {p1, p2}
          Seats = {s1}
INVARIANT NoDoubleBooking
CHECK_DEADLOCK FALSE`;

const EXAMPLE_JSON = JSON.stringify(
  {
    status: "needed",
    reason: "Two people can try to book the same seat at the same time.",
    models: [
      {
        module: "Booking",
        bounds: "2 people and 1 seat",
        omits: ["payment", "network failures"],
        describes: ["src/booking"],
        rules: [{ name: "NoDoubleBooking", text: "Two people never hold the same seat.", criterion: "AC1" }],
        mutants: [{ guard: "check again that the seat is free just before booking", find: "           /\\ Free(target[p])\n", replace: "", breaks: "NoDoubleBooking" }],
      },
    ],
  },
  null,
  2,
);

const FORMAT = [
  "Reply with fenced blocks only, in this order:",
  "1. One ```json block with the manifest.",
  "2. For each model: one ```tla block with the whole module, then one ```cfg <Module> block with its configuration.",
  "3. Only when you changed the design to fix a failing order of events: one ```design block, in plain words, that says what the spec must now require and why.",
  "",
  'When no part of the design holds state that changes over time and can be changed by steps that interleave, reply with one ```json block only: { "status": "not-needed", "reason": "<one plain sentence>" }.',
];

const RULES = [
  "How to write the model:",
  "- Plain TLA+ that TLC accepts. EXTENDS only standard modules: Naturals, Integers, Sequences, FiniteSets, TLC. No IOUtils, no files, no Java overrides.",
  "- Small, finite limits: 2 or 3 of each thing, set in the .cfg with CONSTANTS. Every set and every counter must be bounded, or the search never ends.",
  "- Model the steps that the real code will take, one atomic step at a time. Where two users or two processes can interleave, split the step where the code will split it (for example, read then write).",
  "- Each rule is an INVARIANT (or a PROPERTY) in the .cfg. Each rule links to one acceptance criterion of the PRD (AC<n>) or of the spec (S<n>). Use the exact name in the .cfg and in the manifest.",
  "- A rule must be able to fail. Never write a rule that is always true.",
  '- "mutants" lists the safety checks of the design. For each one, "find" is the EXACT text of the module (whole lines, with their spaces and the final newline) that does the check, "replace" is what is left without it (usually ""), and "breaks" is the rule that must then fail. Each "find" must appear exactly once in the module. At least one per model.',
  '- "bounds" says the limits in a few plain words, at most 160 characters (for example "3 people and 2 seats"). "omits" lists, honestly, what the model leaves out. "describes" lists the source folders the model is about, as the spec names them.',
  "- At most 3 models. Fewer is better. Model only the parts where the order of events matters.",
];

export function buildWriterPrompt(docs: DesignDocs): string {
  return [
    NO_QUESTIONS,
    "You check the DESIGN of a software project before any code exists. You write a small TLA+ model of the parts of the spec where the order of events matters",
    "(shared state, concurrent users, retries, queues, sessions, money). The tla-ts model checker then tries every order of events inside small limits.",
    "",
    ...RULES,
    "",
    ...FORMAT,
    "",
    "=== AN EXAMPLE OF A GOOD ANSWER ===",
    "```json",
    EXAMPLE_JSON,
    "```",
    "```tla",
    EXAMPLE_TLA,
    "```",
    "```cfg Booking",
    EXAMPLE_CFG,
    "```",
    "",
    "=== LOCKED PRD ===",
    docs.prdMarkdown.trim(),
    "",
    "=== CONTEXT ===",
    docs.contextMarkdown.trim(),
    "",
    "=== SPEC ===",
    docs.specMarkdown.trim(),
  ].join("\n");
}

export function renderFiles(written: WrittenModel): string {
  const out = ["```json", JSON.stringify(written.manifest, null, 2), "```"];
  for (const [name, text] of Object.entries(written.files)) out.push(name.endsWith(".cfg") ? `\`\`\`cfg ${name.slice(0, -4)}` : "```tla", text.trim(), "```");
  if (written.designChange !== null) out.push("```design", written.designChange.trim(), "```");
  return out.join("\n");
}

export function buildFixPrompt(docs: DesignDocs, previous: WrittenModel | null, previousReply: string, problems: readonly string[], failingOrder: boolean): string {
  return [
    buildWriterPrompt(docs),
    "",
    "=== YOUR PREVIOUS ANSWER ===",
    previous === null ? previousReply.slice(0, 20_000) : renderFiles(previous),
    "",
    "=== WHAT WAS WRONG WITH IT ===",
    ...problems.map((p) => `- ${p}`),
    "",
    failingOrder
      ? "A rule broke in a real order of events. That is a bug in the DESIGN, not in the rule: never weaken or remove the rule. Change the design so that order cannot happen, change the model to match, and explain the change in a ```design block."
      : "Fix the problems. Keep every rule that is still right.",
    "Reply again with the complete answer in the same format.",
  ].join("\n");
}

const FENCE = /```([a-z]+)[ \t]*([A-Za-z0-9_]*)[^\n]*\n([\s\S]*?)\n?```/g;

const MAX_BOUNDS = 160;

function boundsProblems(manifest: FormalManifest): string[] {
  if (manifest.status !== "needed") return [];
  return manifest.models.filter((m) => m.bounds.length > MAX_BOUNDS).map((m) => `The "bounds" of ${m.module} has ${String(m.bounds.length)} characters; keep it to ${String(MAX_BOUNDS)} or fewer, and move the rest to "omits".`);
}

export function parseWriterReply(reply: string): { readonly written: WrittenModel } | { readonly problem: string } {
  const text = lf(reply);
  const blocks = [...text.matchAll(FENCE)].map((m) => ({ lang: m[1] ?? "", name: m[2] ?? "", body: m[3] ?? "" }));
  const jsonBlock = blocks.find((b) => b.lang === "json");
  let json: unknown;
  try {
    json = jsonBlock === undefined ? extractJsonObject(text) : JSON.parse(jsonBlock.body);
  } catch (err) {
    return { problem: `The manifest is not valid JSON: ${err instanceof Error ? err.message : String(err)}` };
  }
  const parsed = FormalManifest.safeParse(json);
  if (!parsed.success) return { problem: `The manifest does not have the expected shape: ${z.prettifyError(parsed.error)}` };
  const manifest = parsed.data;
  const shape = [...manifestProblems(manifest), ...boundsProblems(manifest)];
  if (shape.length > 0) return { problem: shape.join(" ") };
  const designBlock = blocks.find((b) => b.lang === "design");
  if (manifest.status === "not-needed") return { written: { manifest, files: {}, designChange: null } };
  const files: Record<string, string> = {};
  for (const block of blocks.filter((b) => b.lang === "tla")) {
    const module = /----\s*MODULE\s+([A-Za-z][A-Za-z0-9_]*)/.exec(block.body)?.[1];
    if (module === undefined) return { problem: "A ```tla block does not start with ---- MODULE <Name> ----." };
    files[`${module}.tla`] = `${block.body.trim()}\n`;
  }
  const cfgBlocks = blocks.filter((b) => b.lang === "cfg");
  for (const block of cfgBlocks) {
    const name = block.name !== "" ? block.name : manifest.models.length === 1 ? (manifest.models[0]?.module ?? "") : "";
    if (name === "") return { problem: "A ```cfg block does not name its module (write ```cfg <Module>)." };
    files[`${name}.cfg`] = `${block.body.trim()}\n`;
  }
  for (const model of manifest.models) {
    if (files[`${model.module}.tla`] === undefined) return { problem: `There is no \`\`\`tla block for the module ${model.module}.` };
    if (files[`${model.module}.cfg`] === undefined) return { problem: `There is no \`\`\`cfg ${model.module} block.` };
  }
  return { written: { manifest, files, designChange: designBlock === undefined || designBlock.body.trim() === "" ? null : designBlock.body.trim() } };
}

export const ReviewSchema = z.strictObject({ ok: z.boolean(), problems: z.array(z.string().trim().min(1)).max(20) });
export type Review = z.infer<typeof ReviewSchema>;

export function buildReviewPrompt(docs: DesignDocs, written: WrittenModel, checkerLines: readonly string[]): string {
  return [
    NO_QUESTIONS,
    "You review a TLA+ model of a software design that another AI wrote. The tla-ts model checker already ran it; its result is below.",
    "You do not judge the TLA+ syntax. You judge if the model is honest about the design. Check these four things, and nothing else:",
    "1. Each rule says the same thing as the acceptance criterion it names, and is not weaker than it.",
    "2. The model has the same steps as the spec, split where the real code can be interrupted. A model that does in one step what the code does in two hides bugs.",
    '3. The "bounds" are big enough to show the problem (at least 2 of the things that compete) and the "omits" list is honest.',
    '4. Each broken copy in "mutants" removes a real safety check of the design.',
    "Report only problems that matter. A problem must say what to change.",
    "",
    'Reply with ONE JSON object and nothing else: { "ok": true, "problems": [] } or { "ok": false, "problems": ["..."] }',
    "",
    "=== THE CHECKER'S RESULT ===",
    ...checkerLines,
    "",
    "=== THE MODEL ===",
    renderFiles(written),
    "",
    "=== LOCKED PRD ===",
    docs.prdMarkdown.trim(),
    "",
    "=== SPEC ===",
    docs.specMarkdown.trim(),
  ].join("\n");
}

export function parseReview(text: string): Review | null {
  try {
    const parsed = ReviewSchema.safeParse(extractJsonObject(text));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}
