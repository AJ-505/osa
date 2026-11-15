// The intake data model: TL;DR + baby PRD + tagged assumptions (OSA_DIRECTIVE.md WS2). Pure zod schemas.
//
// The research plan lives *inside* the PRD on purpose. The Deep-Research skills OSA adapts stop to ask
// the human about outline confirmation, time range, existing fields, batch size and next-batch approval;
// OSA settles every one of those at the lock (WS3.2), so each is a field here rather than a prompt later.

import { z } from "zod";

/** `safe` = reversible, low-impact, conventional default. `risky` = would change scope/architecture/data/cost/security if wrong. `defaulted` = a recommended-question default the person did not answer. */
export const ASSUMPTION_RISKS = ["safe", "risky", "defaulted"] as const;
export type AssumptionRisk = (typeof ASSUMPTION_RISKS)[number];

/** Scope of the prompt: 'narrow' (specific) or 'broad' (vague). */
export const SCOPES = ["narrow", "broad"] as const;
export type Scope = (typeof SCOPES)[number];

/** Search modules a research item may load (WS3.1). */
export const RESEARCH_MODULES = ["general-web", "github-debug", "stackoverflow", "academic-papers"] as const;
export type ResearchModule = (typeof RESEARCH_MODULES)[number];

const NonEmpty = z.string().trim().min(1);

export const RecommendedQuestionSchema = z.strictObject({
  question: z.string().trim().min(1).max(300),
  default: z.string().trim().min(1).max(500),
});
export type RecommendedQuestion = z.infer<typeof RecommendedQuestionSchema>;

export const AssumptionSchema = z.strictObject({
  text: NonEmpty.max(500),
  risk: z.enum(ASSUMPTION_RISKS),
});
export type Assumption = z.infer<typeof AssumptionSchema>;

export const ResearchItemSchema = z.strictObject({
  /** kebab-case identifier; becomes `research/results/<slug>.json`. */
  slug: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, "slug must be kebab-case").max(60),
  title: NonEmpty.max(120),
  /** The question this item answers for the build. */
  question: NonEmpty.max(400),
  modules: z.array(z.enum(RESEARCH_MODULES)).min(1),
});
export type ResearchItem = z.infer<typeof ResearchItemSchema>;

export const ResearchPlanSchema = z.strictObject({
  topic: NonEmpty.max(200),
  /** Settled at the lock instead of asked mid-run, e.g. "last 3 years". */
  timeRange: NonEmpty.max(80),
  items: z.array(ResearchItemSchema).min(1).max(64),
  /** Libraries / frameworks / APIs named in the PRD; each needs an official-docs source (WS3.2). */
  docsTargets: z.array(NonEmpty.max(120)).max(64),
  academicQueries: z.array(NonEmpty.max(200)).max(16),
  priorArtQueries: z.array(NonEmpty.max(200)).max(16),
});
export type ResearchPlan = z.infer<typeof ResearchPlanSchema>;

/** The most of the person's request kept verbatim in the PRD. */
export const REQUEST_MAX_CHARS = 8000;

/** The structured baby PRD. `tldr` is 3-5 plain-language lines. */
export const BabyPrdSchema = z.strictObject({
  tldr: z.array(NonEmpty.max(300)).min(3).max(5),
  problem: NonEmpty.max(1500),
  users: NonEmpty.max(800),
  inScope: z.array(NonEmpty.max(400)).min(1).max(30),
  outOfScope: z.array(NonEmpty.max(400)).max(30),
  /** Falsifiable, rendered as a numbered list. */
  acceptanceCriteria: z.array(NonEmpty.max(500)).min(1).max(40),
  constraints: z.array(NonEmpty.max(400)).max(30),
  researchPlan: ResearchPlanSchema,
  assumptions: z.array(AssumptionSchema).max(60),
  scope: z.enum(SCOPES).default("narrow"),
  recommendedQuestions: z.array(RecommendedQuestionSchema).max(10).default([]),
  /**
   * The person's own request, verbatim, kept inside the locked PRD and authoritative over every summary above it. Intake rewrites what it was
   * told into scope lines and criteria, and a model summarising a precise request drops or contradicts details of it (found by the live
   * e2e run: an explicit "ASCII letters only" rule became an assumption that words include Unicode letters, and the build followed that).
   */
  request: z.string().max(REQUEST_MAX_CHARS + 100).optional(),
});
export type BabyPrd = z.infer<typeof BabyPrdSchema>;

/** True iff the PRD carries at least one `risky` assumption. */
export function hasRiskyAssumption(prd: Pick<BabyPrd, "assumptions">): boolean {
  return prd.assumptions.some((a) => a.risk === "risky");
}

/** One free-text plan field that was cut to its schema limit. */
export interface PlanClamp {
  readonly field: string;
  readonly originalLength: number;
  readonly limit: number;
}

/** The visible sentinel appended after slicing an over-long plan string; names the planner's original length. */
export const PLAN_TRUNCATION_MARKER = (n: number): string => " [OSA: truncated, the planner wrote " + String(n) + " characters]";

const PLAN_STRING_LIMITS = { problem: 1500, users: 800 } as const;
const PLAN_STRING_ARRAY_LIMITS = { tldr: 300, inScope: 400, outOfScope: 400, acceptanceCriteria: 500, constraints: 400 } as const;
const RESEARCH_PLAN_STRING_LIMITS = { topic: 200, timeRange: 80 } as const;
const RESEARCH_PLAN_ARRAY_LIMITS = { docsTargets: 120, academicQueries: 200, priorArtQueries: 200 } as const;
const RESEARCH_ITEM_LIMITS = { title: 120, question: 400 } as const;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Cuts `value` to `limit` with the visible marker (final length ≤ limit) and records a {@link PlanClamp}, if it is an over-long string. */
function clampString(value: unknown, limit: number, field: string, clamps: PlanClamp[]): unknown {
  if (typeof value !== "string" || value.length <= limit) return value;
  const marker = PLAN_TRUNCATION_MARKER(value.length);
  clamps.push({ field, originalLength: value.length, limit });
  return value.slice(0, Math.max(0, limit - marker.length)) + marker;
}

/** Maps `value` (if an array) clamping each string element at `limit`, recording clamps as `base[i]`. Non-array / non-string entries are left as-is. */
function clampStringArray(value: unknown, limit: number, base: string, clamps: PlanClamp[]): unknown {
  if (!Array.isArray(value)) return value;
  return value.map((el, i) => clampString(el, limit, `${base}[${String(i)}]`, clamps));
}

/**
 * Cuts every over-long free-text, length-capped field of a raw plan candidate to its own `BabyPrdSchema`/`ResearchPlanSchema` limit with a
 * visible marker, returning the rewritten value and a record of what was cut. A value that is absent, not a string, or within its limit is left
 * exactly as-is for the schema to accept or reject; structural / enumerated / pattern fields (`slug`, `modules`, `scope`, `risk`, `request`) are
 * never touched. Does not throw on malformed sub-structure: what cannot be safely walked is skipped. Pure -- no I/O, no mutation of `raw`.
 */
export function clampOversizePlanStrings(raw: unknown): { value: unknown; clamps: PlanClamp[] } {
  if (!isPlainObject(raw)) return { value: raw, clamps: [] };
  const clamps: PlanClamp[] = [];
  const out: Record<string, unknown> = { ...raw };

  for (const [field, limit] of Object.entries(PLAN_STRING_LIMITS)) {
    if (field in raw) out[field] = clampString(raw[field], limit, field, clamps);
  }
  for (const [field, limit] of Object.entries(PLAN_STRING_ARRAY_LIMITS)) {
    if (field in raw) out[field] = clampStringArray(raw[field], limit, field, clamps);
  }

  if (Array.isArray(raw["assumptions"])) {
    out["assumptions"] = raw["assumptions"].map((a, i) => {
      if (!isPlainObject(a)) return a;
      const text = clampString(a["text"], 500, `assumptions[${String(i)}].text`, clamps);
      // The risk backstop classifies by reading the text, and the cut-off tail was never read: a clamped "safe" assumption cannot be judged safe, so it
      // is upgraded to "risky" (the person then accepts it at the gate). Upgrade only, never the reverse; "defaulted" and "risky" are left as they are.
      const upgrade = text !== a["text"] && a["risk"] === "safe";
      return { ...a, text, ...(upgrade ? { risk: "risky" } : {}) };
    });
  }
  if (Array.isArray(raw["recommendedQuestions"])) {
    out["recommendedQuestions"] = raw["recommendedQuestions"].map((q, i) =>
      isPlainObject(q)
        ? {
            ...q,
            question: clampString(q["question"], 300, `recommendedQuestions[${String(i)}].question`, clamps),
            default: clampString(q["default"], 500, `recommendedQuestions[${String(i)}].default`, clamps),
          }
        : q,
    );
  }

  const rp = raw["researchPlan"];
  if (isPlainObject(rp)) {
    const rpOut: Record<string, unknown> = { ...rp };
    for (const [field, limit] of Object.entries(RESEARCH_PLAN_STRING_LIMITS)) {
      if (field in rp) rpOut[field] = clampString(rp[field], limit, `researchPlan.${field}`, clamps);
    }
    for (const [field, limit] of Object.entries(RESEARCH_PLAN_ARRAY_LIMITS)) {
      if (field in rp) rpOut[field] = clampStringArray(rp[field], limit, `researchPlan.${field}`, clamps);
    }
    if (Array.isArray(rp["items"])) {
      rpOut["items"] = rp["items"].map((it, i) => {
        if (!isPlainObject(it)) return it;
        const itOut: Record<string, unknown> = { ...it };
        for (const [field, limit] of Object.entries(RESEARCH_ITEM_LIMITS)) {
          if (field in it) itOut[field] = clampString(it[field], limit, `researchPlan.items[${String(i)}].${field}`, clamps);
        }
        return itOut;
      });
    }
    out["researchPlan"] = rpOut;
  }

  return { value: out, clamps };
}
