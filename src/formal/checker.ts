import { fileURLToPath } from "node:url";
import { z } from "zod";
import { runProcess } from "../util/exec.ts";
import { tlaTsEntryPath } from "../research/net/tla-download.ts";

export interface ModelSource {
  readonly main: string;
  readonly modules: Readonly<Record<string, string>>;
  readonly cfg: string;
}

const TraceStep = z.object({ action: z.string().nullable(), state: z.record(z.string(), z.string()) });
export type TraceStep = z.infer<typeof TraceStep>;

const CheckLine = z.object({
  kind: z.literal("check"),
  status: z.string(),
  initialStates: z.number(),
  generatedStates: z.number(),
  distinctStates: z.number(),
  queuedStates: z.number(),
  depth: z.number(),
  invariants: z.array(z.string()),
  properties: z.array(z.string()),
  violation: z.object({ name: z.string(), message: z.string().nullable(), trace: z.array(TraceStep) }).nullable(),
  failure: z.string().nullable(),
});

const DefinitionsLine = z.object({ kind: z.literal("definitions"), definitions: z.record(z.string(), z.string()), missing: z.array(z.string()) });

const ErrorKind = z.enum(["syntax", "config", "evaluation", "unsupported", "other"]);
const ErrorLine = z.object({ kind: z.literal("error"), errorKind: ErrorKind, message: z.string() });

const RunnerLine = z.discriminatedUnion("kind", [CheckLine, DefinitionsLine, ErrorLine]);

export type CheckResult = Omit<z.infer<typeof CheckLine>, "kind"> & { readonly kind: "result"; readonly ms: number };
export interface CheckInvalid {
  readonly kind: "invalid";
  readonly errorKind: z.infer<typeof ErrorKind>;
  readonly message: string;
}
export interface CheckUnfinished {
  readonly kind: "unfinished";
  readonly reason: string;
}
export type CheckOutcome = CheckResult | CheckInvalid | CheckUnfinished;
export type DefinitionsOutcome = { readonly kind: "definitions"; readonly definitions: Readonly<Record<string, string>>; readonly missing: readonly string[] } | CheckInvalid | CheckUnfinished;

export interface Checker {
  check(model: ModelSource): Promise<CheckOutcome>;
  definitions(model: ModelSource, names: readonly string[]): Promise<DefinitionsOutcome>;
}

export interface ProcessCheckerOptions {
  readonly tlaTsDir: string;
  readonly timeoutMs: number;
  readonly maxHeapMb: number;
  readonly workers: number;
  readonly run?: typeof runProcess;
}

const MAX_OUTPUT_BYTES = 8_000_000;

const runnerPath = (): string => fileURLToPath(new URL(import.meta.url.endsWith(".ts") ? "./runner.ts" : "./runner.js", import.meta.url));
const packageRoot = (): string => fileURLToPath(new URL("../..", import.meta.url));

function childEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of ["PATH", "Path", "SystemRoot", "SYSTEMROOT", "TEMP", "TMP"]) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  return env;
}

export function checkerArgs(o: ProcessCheckerOptions): string[] {
  return [
    "--permission",
    `--allow-fs-read=${packageRoot()}`,
    `--allow-fs-read=${o.tlaTsDir}`,
    `--max-old-space-size=${String(o.maxHeapMb)}`,
    ...(o.workers > 1 ? ["--allow-worker"] : []),
    runnerPath(),
    tlaTsEntryPath(o.tlaTsDir),
  ];
}

function unfinishedReason(stderr: string, timedOut: boolean, timeoutMs: number, maxHeapMb: number, exitCode: number | null): string {
  if (timedOut) return `The check did not finish in ${String(Math.round(timeoutMs / 1000))} s. The model is probably too large: use smaller limits.`;
  if (/heap out of memory|Allocation failed/i.test(stderr)) return `The check used more than ${String(maxHeapMb)} MB of memory. The model is probably too large: use smaller limits.`;
  if (/ERR_ACCESS_DENIED/.test(stderr)) return "The model tried to read a file or start a worker, which is not allowed.";
  return `The checker stopped unexpectedly (exit ${String(exitCode)}): ${stderr.trim().slice(-300)}`;
}

export function processChecker(o: ProcessCheckerOptions): Checker {
  const run = o.run ?? runProcess;
  const invoke = async (job: Record<string, unknown>): Promise<{ line: z.infer<typeof RunnerLine>; ms: number } | CheckUnfinished> => {
    const r = await run({ command: process.execPath, args: checkerArgs(o), cwd: o.tlaTsDir, env: childEnv(), stdin: JSON.stringify(job), timeoutMs: o.timeoutMs, maxOutputBytes: MAX_OUTPUT_BYTES, noShellFallback: true });
    const lastLine = r.stdout.trim().split(/\r?\n/).at(-1) ?? "";
    if (r.timedOut || r.exitCode !== 0 || lastLine === "") return { kind: "unfinished", reason: unfinishedReason(r.stderr, r.timedOut, o.timeoutMs, o.maxHeapMb, r.exitCode) };
    let json: unknown;
    try {
      json = JSON.parse(lastLine);
    } catch {
      return { kind: "unfinished", reason: `The checker printed something that is not JSON: ${lastLine.slice(0, 200)}` };
    }
    const parsed = RunnerLine.safeParse(json);
    if (!parsed.success) return { kind: "unfinished", reason: `The checker printed an unexpected result: ${parsed.error.message.slice(0, 200)}` };
    return { line: parsed.data, ms: r.durationMs };
  };
  return {
    async check(model) {
      const got = await invoke({ kind: "check", main: model.main, modules: model.modules, cfg: model.cfg, workers: o.workers });
      if ("reason" in got) return got;
      const { line, ms } = got;
      if (line.kind === "error") return { kind: "invalid", errorKind: line.errorKind, message: line.message };
      if (line.kind !== "check") return { kind: "unfinished", reason: "The checker answered a different question." };
      const { kind: _kind, ...rest } = line;
      return { ...rest, kind: "result", ms };
    },
    async definitions(model, names) {
      const got = await invoke({ kind: "definitions", main: model.main, modules: model.modules, names });
      if ("reason" in got) return got;
      const { line } = got;
      if (line.kind === "error") return { kind: "invalid", errorKind: line.errorKind, message: line.message };
      if (line.kind !== "definitions") return { kind: "unfinished", reason: "The checker answered a different question." };
      return { kind: "definitions", definitions: line.definitions, missing: line.missing };
    },
  };
}
