import { readFile, readdir } from "node:fs/promises";
import { z } from "zod";
import type { ModelSource } from "./checker.ts";

export const FORMAL_MANIFEST = "formal.json";

const Identifier = z.string().regex(/^[A-Za-z][A-Za-z0-9_]*$/, "a TLA+ name: letters, digits and _ only, starting with a letter");

const Rule = z.strictObject({
  name: Identifier,
  text: z.string().trim().min(1),
  criterion: z.string().trim().min(1),
});

const Mutant = z.strictObject({
  guard: z.string().trim().min(1),
  find: z.string().min(1),
  replace: z.string(),
  breaks: Identifier,
});

const Model = z.strictObject({
  module: Identifier,
  bounds: z.string().trim().min(1),
  omits: z.array(z.string().trim().min(1)),
  describes: z.array(z.string().trim().min(1)).default([]),
  rules: z.array(Rule).min(1),
  mutants: z.array(Mutant).min(1),
});

export const FormalManifest = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("not-needed"), reason: z.string().trim().min(1) }),
  z.strictObject({ status: z.literal("needed"), reason: z.string().trim().min(1), models: z.array(Model).min(1).max(3) }),
]);

export type FormalManifest = z.infer<typeof FormalManifest>;
export type FormalModel = z.infer<typeof Model>;
export type FormalRule = z.infer<typeof Rule>;
export type FormalMutant = z.infer<typeof Mutant>;

export function manifestProblems(manifest: FormalManifest): string[] {
  if (manifest.status === "not-needed") return [];
  const problems: string[] = [];
  const modules = new Set<string>();
  for (const model of manifest.models) {
    if (modules.has(model.module)) problems.push(`The module ${model.module} is listed twice.`);
    modules.add(model.module);
    const ruleNames = new Set(model.rules.map((r) => r.name));
    if (ruleNames.size !== model.rules.length) problems.push(`${model.module}: two rules have the same name.`);
    for (const m of model.mutants) if (!ruleNames.has(m.breaks)) problems.push(`${model.module}: the broken copy "${m.guard}" names ${m.breaks}, which is not one of its rules.`);
  }
  return problems;
}

export async function readManifest(dirAbs: string): Promise<{ readonly manifest: FormalManifest } | { readonly problem: string }> {
  let text: string;
  try {
    text = await readFile(`${dirAbs}/${FORMAL_MANIFEST}`, "utf8");
  } catch {
    return { problem: `There is no ${FORMAL_MANIFEST} in ${dirAbs}.` };
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (err) {
    return { problem: `${FORMAL_MANIFEST} is not valid JSON: ${err instanceof Error ? err.message : String(err)}` };
  }
  const parsed = FormalManifest.safeParse(json);
  if (!parsed.success) return { problem: `${FORMAL_MANIFEST} does not have the expected shape: ${z.prettifyError(parsed.error)}` };
  const problems = manifestProblems(parsed.data);
  return problems.length === 0 ? { manifest: parsed.data } : { problem: problems.join(" ") };
}

export const lf = (text: string): string => text.replace(/\r\n?/g, "\n");

export async function readModelSource(dirAbs: string, module: string): Promise<ModelSource | { readonly problem: string }> {
  const modules: Record<string, string> = {};
  for (const name of await readdir(dirAbs)) {
    if (name.endsWith(".tla")) modules[name.slice(0, -4)] = lf(await readFile(`${dirAbs}/${name}`, "utf8"));
  }
  if (modules[module] === undefined) return { problem: `There is no ${module}.tla in ${dirAbs}.` };
  try {
    return { main: module, modules, cfg: lf(await readFile(`${dirAbs}/${module}.cfg`, "utf8")) };
  } catch {
    return { problem: `There is no ${module}.cfg in ${dirAbs}.` };
  }
}
