import { pathToFileURL } from "node:url";

interface CheckJob {
  readonly kind: "check";
  readonly main: string;
  readonly modules: Readonly<Record<string, string>>;
  readonly cfg: string;
  readonly workers: number;
}

interface DefinitionsJob {
  readonly kind: "definitions";
  readonly main: string;
  readonly modules: Readonly<Record<string, string>>;
  readonly names: readonly string[];
}

type Job = CheckJob | DefinitionsJob;

interface Range {
  readonly start: { readonly line: number; readonly column: number };
  readonly end: { readonly line: number; readonly column: number };
}

interface Definition {
  readonly name: string;
  readonly location?: { readonly range?: Range };
  readonly body?: unknown;
}

interface TlaApi {
  check(options: Record<string, unknown>): Promise<Record<string, unknown>>;
  parseModule(source: string): { readonly definitions: readonly Definition[] };
  parseConfig(source: string): { readonly invariants: readonly string[]; readonly properties: readonly string[] };
  formatValue(value: unknown): string;
  readonly TlaSyntaxError: new (...args: never[]) => Error;
  readonly TlaConfigError: new (...args: never[]) => Error;
  readonly TlaEvaluationError: new (...args: never[]) => Error;
  readonly TlaUnsupportedError: new (...args: never[]) => Error;
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

function errorKind(tla: TlaApi, err: unknown): string {
  if (err instanceof tla.TlaSyntaxError) return "syntax";
  if (err instanceof tla.TlaConfigError) return "config";
  if (err instanceof tla.TlaEvaluationError) return "evaluation";
  if (err instanceof tla.TlaUnsupportedError) return "unsupported";
  return "other";
}

function formatState(tla: TlaApi, state: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(state as Record<string, unknown>)) out[name] = tla.formatValue(value);
  return out;
}

function actionLabel(label: string | undefined): string | null {
  if (label === undefined) return null;
  return label.replace(/\s+line \d+, col \d+ to line \d+, col \d+ of module \S+$/, "").trim();
}

function formatTrace(tla: TlaApi, trace: unknown): { action: string | null; state: Record<string, string> }[] {
  if (!Array.isArray(trace)) return [];
  return trace.map((step: { action?: string; label?: string; state: unknown }) => ({ action: actionLabel(step.label ?? step.action), state: formatState(tla, step.state) }));
}

async function runCheck(tla: TlaApi, job: CheckJob): Promise<Record<string, unknown>> {
  const source = job.modules[job.main];
  if (source === undefined) return { kind: "error", errorKind: "other", message: `The module ${job.main} was not given.` };
  const config = tla.parseConfig(job.cfg);
  const result = await tla.check({ source, config: job.cfg, workers: job.workers, loadModule: (name: string) => job.modules[name] });
  const violation = result["violation"] as { name?: string; trace?: unknown; message?: string } | undefined;
  const failure = result["failure"] as { message?: string } | undefined;
  const initial = result["initialStates"] as { generated: number; distinct: number } | undefined;
  return {
    kind: "check",
    status: result["status"],
    initialStates: initial?.distinct ?? 0,
    generatedStates: result["generatedStates"],
    distinctStates: result["distinctStates"],
    queuedStates: result["queuedStates"],
    depth: result["depth"],
    invariants: config.invariants,
    properties: config.properties,
    violation: violation === undefined ? null : { name: violation.name ?? "", message: violation.message ?? null, trace: formatTrace(tla, violation.trace) },
    failure: failure?.message ?? null,
  };
}

function rangeText(source: string, range: Range): string {
  const lines = source.split(/\r?\n/);
  const picked = lines.slice(range.start.line - 1, range.end.line);
  if (picked.length === 0) return "";
  const lastIndex = picked.length - 1;
  picked[lastIndex] = (picked[lastIndex] ?? "").slice(0, range.end.column);
  picked[0] = (picked[0] ?? "").slice(range.start.column - 1);
  return picked.join("\n");
}

function referencedNames(node: unknown, into: Set<string>): void {
  if (Array.isArray(node)) {
    for (const item of node) referencedNames(item, into);
    return;
  }
  if (node === null || typeof node !== "object") return;
  for (const [key, value] of Object.entries(node)) {
    if ((key === "name" || key === "operator") && typeof value === "string") into.add(value);
    else referencedNames(value, into);
  }
}

function runDefinitions(tla: TlaApi, job: DefinitionsJob): Record<string, unknown> {
  const source = job.modules[job.main];
  if (source === undefined) return { kind: "error", errorKind: "other", message: `The module ${job.main} was not given.` };
  const byName = new Map(tla.parseModule(source).definitions.map((d) => [d.name, d]));
  const definitions: Record<string, string> = {};
  const missing: string[] = [];
  for (const name of job.names) {
    if (!byName.has(name)) {
      missing.push(name);
      continue;
    }
    const closure = new Set<string>();
    const pending = [name];
    while (pending.length > 0) {
      const next = pending.pop() as string;
      if (closure.has(next)) continue;
      closure.add(next);
      const found = new Set<string>();
      referencedNames(byName.get(next)?.body, found);
      for (const ref of found) if (byName.has(ref) && !closure.has(ref)) pending.push(ref);
    }
    definitions[name] = [...closure]
      .sort()
      .map((n) => {
        const range = byName.get(n)?.location?.range;
        return range === undefined ? n : rangeText(source, range);
      })
      .join("\n")
      .replace(/\s+/g, " ")
      .trim();
  }
  return { kind: "definitions", definitions, missing };
}

async function main(): Promise<void> {
  const entry = process.argv[2];
  if (entry === undefined) throw new Error("usage: runner <tla-ts entry file>");
  const tla = (await import(pathToFileURL(entry).href)) as TlaApi;
  const job = JSON.parse(await readStdin()) as Job;
  let out: Record<string, unknown>;
  try {
    out = job.kind === "check" ? await runCheck(tla, job) : runDefinitions(tla, job);
  } catch (err) {
    out = { kind: "error", errorKind: errorKind(tla, err), message: err instanceof Error ? err.message : String(err) };
  }
  process.stdout.write(`${JSON.stringify(out)}\n`);
}

await main();
