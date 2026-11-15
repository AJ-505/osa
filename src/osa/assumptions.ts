// Resolving which risky assumptions a person has signed off at the post-spec gate, from the ordered risky list and their raw inputs.
//
// At the post-spec gate `osa_build` lets the person accept risky assumptions one at a time -- by their 1-based index in the plan's risky list or by
// their exact text -- and correct an assumption (supply text that replaces or amends it). The pre-existing accept-all boolean still accepts every
// risky item at once. A risky item is satisfied when it is accepted outright OR is the target of a correction; if after applying the boolean, the
// accepted list and the corrections ANY risky item is still neither accepted nor corrected, the lock is blocked (the tool layer refuses). A
// correction never edits the locked PRD: the original assumption text stays recorded and the correction is an additive overlay bound to it.
//
// This module is pure: it performs no I/O, reads no files, and never throws. The tool layer (`src/mcp/tools/osa.ts`, Part B) reads the risky texts
// from the baby PRD exactly as it does today and hands them in; it then uses `satisfied`/`unaccepted` to gate the build and `acceptedTexts`/
// `corrections` for the events, the run report and the authoritative builder context.

/** The person's correction of one assumption: `target` names it by 1-based index in the risky list OR by its exact text; `correction` is the amending text. */
export interface AssumptionCorrection {
  readonly target: number | string;
  readonly correction: string;
}

/** The person's raw inputs, as `startOsaBuild` receives them from `BuildInput`. */
export interface AssumptionDecision {
  /** `accept_risky_assumptions`: when true every risky item is accepted at once (the boolean keeps its accept-all meaning). */
  readonly acceptAll: boolean;
  /** `accepted_assumptions`: risky items accepted by 1-based index or by exact text. */
  readonly accepted: readonly (number | string)[];
  /** `assumption_corrections`: corrections that both amend and satisfy the item they target. */
  readonly corrections: readonly AssumptionCorrection[];
}

/** The resolved outcome, normalized against the real risky texts. */
export interface ResolvedAssumptions {
  /** True only when every risky item is accepted or corrected (`unaccepted.length === 0`). */
  readonly satisfied: boolean;
  /** The exact texts of the risky items still outstanding, in list order, for the refusal message. */
  readonly unaccepted: readonly string[];
  /** The exact texts of the risky items accepted (outright or via a correction), deduped, in list order. */
  readonly acceptedTexts: readonly string[];
  /** Each correction resolved to the real risky text it targets; a correction with no matching item is not included (it is reported in `problems`). */
  readonly corrections: readonly { readonly assumption: string; readonly correction: string }[];
  /**
   * Selectors the person gave that cannot be honoured, in plain words: an index out of range, a text matching no risky item, a text matching more than
   * one identical item (ambiguous), or two different corrections of one item. The tool layer refuses the lock when this is not empty, so nothing the
   * person said is silently dropped.
   */
  readonly problems: readonly string[];
}

/** Resolve a target (1-based index or exact text) to the index in `risky` it names, -1 when it matches no item, -2 when a text matches several items. */
function resolveTargetIndex(risky: readonly string[], target: number | string): number {
  if (typeof target === "number") {
    const i = target - 1; // targets are 1-based over the plan's risky list
    return Number.isInteger(target) && i >= 0 && i < risky.length ? i : -1;
  }
  const first = risky.indexOf(target); // exact string equality only
  if (first < 0) return -1;
  return risky.indexOf(target, first + 1) >= 0 ? -2 : first;
}

/** How a selector reads in a refusal message. */
function describeSelector(target: number | string): string {
  return typeof target === "number" ? String(target) : JSON.stringify(target.length > 80 ? `${target.slice(0, 77)}...` : target);
}

/** Why a selector failed, for the refusal message. */
function whyNoMatch(i: number): string {
  return i === -2 ? "is ambiguous: it matches more than one risky assumption, so name it by its number" : "matches no risky assumption";
}

/**
 * Decide which risky items the person signed off. Pure: an out-of-range index or a non-matching text is ignored (it never throws and never accepts the
 * wrong item, so the targeted item stays unaccepted); an item is satisfied when `acceptAll`, or its index/text is in `accepted`, or it is a correction
 * target; a correction also satisfies its item; duplicate accepts/corrections of one item collapse to one; `corrections` drops any dangling target.
 */
export function resolveAssumptions(risky: readonly string[], decision: AssumptionDecision): ResolvedAssumptions {
  const satisfiedIdx = new Set<number>();
  const problems: string[] = [];

  if (decision.acceptAll) {
    for (let i = 0; i < risky.length; i++) satisfiedIdx.add(i);
  }
  // Every given selector is checked, also when acceptAll already covers the items: a typo is reported, never ignored.
  for (const a of decision.accepted) {
    const i = resolveTargetIndex(risky, a);
    if (i >= 0) satisfiedIdx.add(i);
    else problems.push(`accepted assumption ${describeSelector(a)} ${whyNoMatch(i)}`);
  }

  const corrections: { assumption: string; correction: string }[] = [];
  const correctionByIdx = new Map<number, string>();
  for (const c of decision.corrections) {
    const i = resolveTargetIndex(risky, c.target);
    const assumption = i < 0 ? undefined : risky[i];
    if (i < 0 || assumption === undefined) {
      problems.push(`correction target ${describeSelector(c.target)} ${whyNoMatch(i)}`);
      continue; // a dangling target satisfies nothing and is reported
    }
    satisfiedIdx.add(i);
    const earlier = correctionByIdx.get(i);
    if (earlier === undefined) {
      correctionByIdx.set(i, c.correction);
      corrections.push({ assumption, correction: c.correction });
    } else if (earlier !== c.correction) {
      problems.push(`risky assumption ${String(i + 1)} was given more than one different correction; give one`);
    } // the same correction twice collapses to one
  }

  const unaccepted: string[] = [];
  const acceptedTexts: string[] = [];
  for (let i = 0; i < risky.length; i++) {
    const text = risky[i];
    if (text === undefined) continue;
    if (satisfiedIdx.has(i)) acceptedTexts.push(text);
    else unaccepted.push(text);
  }

  return { satisfied: unaccepted.length === 0, unaccepted, acceptedTexts, corrections, problems };
}
