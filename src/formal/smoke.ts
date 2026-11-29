import type { Checker, ModelSource } from "./checker.ts";

const SMOKE_TLA = `---- MODULE Smoke ----
EXTENDS Naturals
VARIABLE x
Init == x = 0
Next == x < 3 /\\ x' = x + 1
Small == x <= 3
TooSmall == x <= 2
====
`;

const model = (invariant: string): ModelSource => ({ main: "Smoke", modules: { Smoke: SMOKE_TLA }, cfg: `INIT Init\nNEXT Next\nINVARIANT ${invariant}\nCHECK_DEADLOCK FALSE\n` });

export interface SmokeResult {
  readonly ok: boolean;
  readonly detail: string;
}

export async function smokeTest(checker: Checker): Promise<SmokeResult> {
  const good = await checker.check(model("Small"));
  if (good.kind !== "result" || good.status !== "success" || good.distinctStates !== 4) {
    return { ok: false, detail: `a model that must pass did not (${good.kind === "result" ? `${good.status}, ${String(good.distinctStates)} states` : good.kind === "invalid" ? good.message : good.reason})` };
  }
  const bad = await checker.check(model("TooSmall"));
  if (bad.kind !== "result" || bad.violation?.name !== "TooSmall") {
    return { ok: false, detail: `a model that must fail did not (${bad.kind === "result" ? bad.status : bad.kind === "invalid" ? bad.message : bad.reason})` };
  }
  return { ok: true, detail: `a model that must pass passed (4 states) and a model that must fail failed (${String(bad.violation.trace.length)} steps)` };
}
