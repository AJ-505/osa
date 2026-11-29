// The `osa "<prompt>"` pipeline. Stages run in a fixed order; the lock is the only human touchpoint:
//
//   intake -> [lock] -> commit locked artifacts -> (spec -> build -> verify -> summarise: later workstreams)
//
// Every collaborator that touches the outside world (model calls, terminal, clock) is injected, so the
// whole pipeline is testable with fakes and no provider CLI.

import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { ExitCode, PrdLockViolationError, UsageError } from "../domain/errors.ts";
import type { BabyPrd } from "../domain/intake.ts";
import type { OsaConfig } from "../domain/osa-config.ts";
import type { TextCall } from "../ports/text-provider.ts";
import { makeTextCall } from "../dispatch/text-call.ts";
import { commitPaths, revParse } from "../verify/git.ts";
import { loadOsaConfig } from "../util/config-file.ts";
import { NO_EXPLICIT_KEYS, applyFeatureFlags, describeFeatures } from "../features/features.ts";
import type { FeatureFlags } from "../features/features.ts";
import { repoRelToAbs } from "../util/paths.ts";
import { parseBabyPrd, renderBabyPrd } from "./baby-prd.ts";
import { FileEventSink } from "./events.ts";
import type { EventSink } from "./events.ts";
import { InjectionTracker } from "./untrusted.ts";
import { runProcess } from "../util/exec.ts";
import { TOKEN_CATEGORIES, TokenAccountant, accountedRunProcess, accountedTextCall } from "./tokens.ts";
import { screenHits } from "../code-index/guard.ts";
import { runIntake } from "./intake.ts";
import type { IntakeFile } from "./intake.ts";
import { assertPrdUnchanged, autoLockBabyPrd, exitCodeForLockOutcome, gateIoFromLockIo, runGate, exitCodeForGateOutcome } from "./lock.ts";
import type { LockIO, LockOutcome, GateIO, GateMode } from "./lock.ts";
import { makeTerminalGateIO, makeTerminalNudgeIO, NUDGE_TEXT } from "./terminal.ts";
import type { NudgeIO } from "./terminal.ts";
import { writeSpecGate, verifyApprovedSpecIntact, verifySpecGate } from "./spec-gate.ts";
import type { SpecGateRecord } from "./spec-gate.ts";
import { planBuildResume } from "./build-resume.ts";
import { archiveStaleBuildMarker } from "./stale-marker.ts";
import { readResumeState, writeResumeState } from "./resume-state.ts";
import type { ResumeState } from "./resume-state.ts";
import { buildApprovalTldr } from "./tldr.ts";
import { runDrive } from "../dispatch/driver-loop.ts";
import type { DriveDispatchDeps, DrivePhaseHooks } from "../dispatch/driver-loop.ts";
import { DriveConfig } from "../domain/driver.ts";
import { trimText } from "../trim/handoff.ts";
import type { HandoffDeps } from "../trim/handoff.ts";
import { resolveTrimmerLazily } from "../trim/resolve.ts";
import type { ResolvedTrimmer } from "../trim/resolve.ts";
import { briefOf, runResearchStage } from "../research/stage.ts";
import { chooseLateralProvider, renderAlternatives, runLateralArchitectureAgent } from "../agents/lateral-architecture.ts";
import { runImplicationAgent } from "../agents/implication.ts";
import { applicationNotes, chooseApplicationProvider, runApplicationAgent, writeApplicationReport } from "../agents/application.ts";
import type { ApplicationVerdict, Sandbox } from "../agents/application.ts";
import { ADAPTER_REGISTRY } from "../adapters/registry.ts";
import { isTextCapable } from "../ports/text-provider.ts";
import type { ProviderId } from "../domain/run.ts";
import type { ResearchStageInput, ResearchStageResult } from "../research/stage.ts";
import { runArchitectureDecision, runSpecStage, specDirRel } from "./spec.ts";
import type { SpecStageResult } from "./spec.ts";
import { assumptionCorrectionBlock, executorContextRel, initialExecutorContext, runStep14, step14DirRel } from "./step14.ts";
import { writeRunSummary } from "./summary.ts";
import { plainChoices } from "./plain-choices.ts";
import { caveatFor, createCodeSearcher } from "../code-index/searcher.ts";
import { rewriteSeatFor } from "../code-index/rewrite-seat.ts";
import type { CodeSearchEngine } from "../code-index/engine.ts";
import { writeRunMemory } from "../memory/derive.ts";
import type { PhaseRecord, RunRecord } from "../memory/derive.ts";
import { readMemoryForPrompt } from "../memory/store.ts";
import { renderIndexContext } from "../code-index/search.ts";
import { nextPhaseSpecPath } from "../dispatch/artifacts.ts";
import type { StageNote } from "./summary.ts";
import { applySeatPlan, healthyProviders, liveProbe, modelFor, planSeats, probeProviders, seatKey } from "./seats.ts";
import type { ProviderProbe } from "./seats.ts";
import { describeIndependence } from "../domain/independence.ts";
import type { Seat } from "../domain/independence.ts";
import { runPreflight } from "../verify/preflight.ts";
import type { PreflightSummary } from "../verify/preflight.ts";
import { isReusableSpec, markProgress } from "./progress.ts";
import { type FormalFinal, type FormalSummary, designCheckSummary, designCheckTldr } from "../domain/formal-summary.ts";
import type { BuildCheck } from "../formal/build-check.ts";
import type { Checker } from "../formal/checker.ts";

/** Flags of `osa "<prompt>"`. */
export interface OsaCommandOptions {
  readonly prompt: string;
  /** `--file`: paths (absolute or relative to `repoDir`) inlined into intake. */
  readonly files: readonly string[];
  readonly repoDir: string;
  /** `--yes`: unattended; auto-lock only with zero risky assumptions. */
  readonly yes: boolean;
  readonly json: boolean;
  /** `false` (`--spec-only`) stops after the spec; default is to build. */
  readonly build?: boolean;
  /** Per-run overrides of the optional plug-ins (`--index-engine`, `--trim` / `--no-trim`, `--quote-stated-rules`); they win over `osa.config.json`. */
  readonly features?: FeatureFlags;
  /**
   * Stop right after intake: the draft plan is written to `runs/<id>/baby-prd.md` and the report says stage "intake", lock "not-reached". Nothing is
   * locked or run. This is the first half of the two-step flow the MCP tools use (`osa_plan`), where the person confirms in their own chat.
   */
  readonly stopAfterPlan?: boolean;
  /**
   * Continue from the draft plan already at `runs/<id>/baby-prd.md` (the run id comes from `deps.runId`) instead of running intake again, so the
   * plan that is locked is exactly the plan the person was shown. The second half of the two-step flow (`osa_build`).
   */
  readonly fromDraft?: boolean;
  /**
   * Stop right after the spec is written and spec-gate.json is committed. The report says stage "spec" with `spec_gate` populated.
   * No build, no gate. The deterministic TL;DR is assembled and returned in the report.
   */
  readonly stopAfterSpec?: boolean;
  /**
   * Skip intake/research/spec and carry on from the post-spec gate: verify the spec-gate hashes, load the state saved when the run reached the gate
   * (`.osa/runs/<id>/resume-state.json`), then gate and build as usual. Used with `fromDraft` and the run id in `deps.runId`, by `osa_build` for a
   * run whose server was restarted while it waited for approval. Requires `prd.lock.json`, `spec-gate.json` and `resume-state.json` for the run.
   */
  readonly fromSpec?: boolean;
  /**
   * With `fromSpec`: the build had already begun when the run was lost. Carry it on from the phase after the last one that finished (see
   * build-resume.ts) instead of from phase 1: the phases already built are kept, and the interrupted phase is folded back and redone.
   */
  readonly resumeBuild?: boolean;
  /**
   * For the post-spec gate: proceed only if zero risky assumptions (default --yes behaviour); with this flag, proceed regardless
   * of risky items and record them in the report/summary. `--accept-risky` without `--yes` is a usage error (exit 2).
   */
  readonly acceptRisky?: boolean;
  /** Answers to intake's recommended questions, keyed by the question text. */
  readonly answers?: Readonly<Record<string, string>>;
  readonly acceptedAssumptions?: readonly string[];
  readonly assumptionCorrections?: readonly { readonly assumption: string; readonly correction: string }[];
  readonly stopAfterPhase?: number;
}

/** Collaborators; every field defaults to the real thing. */
export interface OsaDeps {
  /** Test seam: which providers are usable (default: a real preflight of every provider). Only consulted when the config file sets no `providers.pair`. */
  readonly preflightFn?: () => Promise<Pick<PreflightSummary, "providers">>;
  /**
   * Test seam: asks one provider a tiny question; null = it answered. When OSA chooses the providers itself it probes each candidate first (a provider can
   * be installed and signed in yet fail every call). Default: a real call; skipped when a fake `textCall` is injected and no probe is.
   */
  readonly probeProvider?: ProviderProbe;
  readonly textCall?: TextCall;
  readonly io?: LockIO;
  readonly gateIo?: GateIO;
  readonly events?: EventSink;
  /** Whether a human can answer the lock prompt. Default: both stdin and stdout are TTYs. */
  readonly interactive?: boolean;
  /** The terminal side of the intake nudge (tests supply a fake). Absent = the real terminal when OSA itself decides the run is interactive. */
  readonly nudgeIo?: NudgeIO;
  readonly runId?: string;
  /** Project memory block for intake (WS8). */
  readonly readMemory?: (repoDir: string) => Promise<string | null>;
  /** Config override (tests); default: loaded from `osa.config.json`. */
  readonly config?: OsaConfig;
  /** Test seams for the research stage (fake HTTP, limiter, environment, capability table). */
  readonly research?: Partial<Pick<ResearchStageInput, "http" | "arxivLimiter" | "env" | "hasWebSearch" | "nowIso">>;
  /** Trimmer override (tests); default: resolved from `trim` config (trim-1 if installed, else no-op). */
  readonly trimmer?: ResolvedTrimmer;
  /** Test seams for the build driver (fake dispatch, adapters, preflight). */
  readonly drive?: Omit<DriveDispatchDeps, "hooks">;
  /** Whether a provider can run commands in a text call (default: the adapter registry's declared capability). */
  readonly canExecute?: (p: ProviderId) => boolean;
  /** Test seam: replaces the git-clone sandbox of the application check. */
  readonly sandboxFactory?: (repoDir: string) => Promise<Sandbox>;
  /** Test seam: replaces opening the codebase-memory-mcp engine (only ever called when `index.engine` is "cbm"). */
  readonly openCbm?: () => Promise<CodeSearchEngine>;
  /** Test seam: the process runner trim-1 is probed and run with (only ever called when `trim.enabled` is true). */
  readonly trimSpawn?: typeof runProcess;
  readonly formalChecker?: Checker;
}

/** Shown to the person when the locked PRD changed mid-build; the raw message (path, hashes) goes under "For engineers" via the run's problems. */
const PRD_CHANGED_PLAIN = "The locked PRD file changed after it was locked, so the build was stopped to protect what you approved.";

function defaultCanExecute(p: ProviderId): boolean {
  const a = ADAPTER_REGISTRY[p];
  return isTextCapable(a) && a.textCapabilities.execute;
}

/** How far the pipeline got. */
export type OsaStage = "intake" | "lock" | "research" | "spec" | "build" | "verify" | "done";

/** The result of {@link runOsaCommand}. */
export interface OsaRunReport {
  readonly schema_version: 1;
  readonly generated_at: string;
  readonly run_id: string;
  readonly ok: boolean;
  readonly exit_code: number;
  readonly stage: OsaStage;
  readonly lock: "locked" | "cancelled" | "refused" | "not-reached";
  readonly prd_path: string | null;
  readonly prd_sha256: string | null;
  readonly assumptions: { readonly risky: number; readonly safe: number; readonly defaulted: number };
  readonly acceptedAssumptions?: readonly string[];
  readonly assumptionCorrections?: readonly { readonly assumption: string; readonly correction: string }[];
  /** Research summary, `null` until the research stage has run. */
  readonly research: { readonly skipped: boolean; readonly items: number; readonly docSources: number; readonly papers: number; readonly repos: number; readonly crossChecked: boolean } | null;
  /** Spec artifacts, `null` until the spec stage has run. */
  readonly spec: { readonly spec_path: string; readonly context_path: string; readonly total_phases: number; readonly assumptions: number } | null;
  /** Spec gate record: holds prd_sha256 and spec_gate_sha256, null until the spec gate is written. */
  readonly spec_gate: { readonly spec_gate_sha256: string; readonly prd_sha256: string } | null;
  /** Deterministic TL;DR assembled for the post-spec approval gate, null until assembled. */
  readonly tldr: readonly string[] | null;
  /** Build summary, `null` until the build stage has run (or when `--spec-only`). */
  readonly build: { readonly ok: boolean; readonly exit_code: number; readonly phases_run: number; readonly final_state: string } | null;
  readonly paused_after_phase?: number | null;
  /** What the agents between spec and build, and the application check, did; `null` until they have run. */
  readonly agents: {
    readonly architecture: { readonly chosen: string; readonly why: string; readonly provider: string } | null;
    readonly implications: { readonly acceptanceAdded: number; readonly outOfScopeAdded: number } | null;
    readonly application: { readonly passed: boolean; readonly met: number; readonly unmet: number; readonly could_not_run: string | null } | null;
  } | null;
  readonly formal?: { readonly design: FormalSummary | null; readonly final: FormalFinal | null };
  /** Who wrote and who reviewed, and how independent the review was (the person can act on a weak one). */
  readonly review?: { readonly author: string; readonly reviewer: string; readonly level: string; readonly text: string };
  /** Repo-relative path of the plain-language run summary, or `null`. */
  readonly summary_path: string | null;
  readonly warnings: readonly string[];
  readonly problems: readonly string[];
}

/** Repo-relative directory holding one run's tracked artifacts. */
export function runDirRel(runId: string): string {
  return `runs/${runId}`;
}

/** Repo-relative path of the baby PRD for `runId`. */
export function babyPrdRelPath(runId: string): string {
  return `${runDirRel(runId)}/baby-prd.md`;
}

async function readAttachments(repoDir: string, files: readonly string[]): Promise<IntakeFile[]> {
  const out: IntakeFile[] = [];
  for (const f of files) {
    const abs = /^([a-zA-Z]:[\\/]|\/)/.test(f) ? f : `${repoDir}/${f}`;
    try {
      out.push({ path: f, content: await readFile(abs, "utf8") });
    } catch (err) {
      throw new UsageError(`Cannot read --file "${f}": ${err instanceof Error ? err.message : String(err)}`, { file: f });
    }
  }
  return out;
}

function counts(prd: BabyPrd): { risky: number; safe: number; defaulted: number } {
  const risky = prd.assumptions.filter((a) => a.risk === "risky").length;
  const defaulted = prd.assumptions.filter((a) => a.risk === "defaulted").length;
  const safe = prd.assumptions.length - risky - defaulted;
  return { risky, safe, defaulted };
}

function lockLabel(outcome: LockOutcome): OsaRunReport["lock"] {
  return outcome.kind;
}

/**
 * Runs intake and the lock (and, in later workstreams, everything after). Returns a report; a modelled
 * stop (cancel, refused auto-lock) is a normal return with a non-zero `exit_code`, while a broken
 * invariant (provider failure at intake, PRD tampering) throws a `OsaError`.
 */
export async function runOsaCommand(opts: OsaCommandOptions, deps: OsaDeps = {}): Promise<OsaRunReport> {
  const track: StopTracker = { config: null, events: null, runId: null, prdGenerated: null, prdLocked: null, stage: "research", recorded: false };
  try {
    return await runOsaCommandInner(opts, deps, track);
  } catch (err) {
    // A run that stops by an exception after the lock (a tampered PRD, a failed research or spec stage) is the most useful thing to remember,
    // so it is captured too -- fail-soft, and the original error is what the caller sees.
    await captureThrownStop(opts.repoDir, track, err).catch(() => undefined);
    throw err;
  }
}

/** What the wrapper needs to remember a run that ended by exception: filled in as the run passes each point. */
interface StopTracker {
  config: OsaConfig | null;
  events: EventSink | null;
  runId: string | null;
  prdGenerated: BabyPrd | null;
  prdLocked: BabyPrd | null;
  stage: "research" | "spec" | "build";
  /** True once the normal end-of-run memory write has been reached (so the wrapper never records the same run twice). */
  recorded: boolean;
}

/** Saves a run's record to the global store and reports it as one event. Fail-soft: a failure becomes `global_memory_failed` with a class, nothing else. */
async function captureGlobally(repoDir: string, record: RunRecord, events: EventSink): Promise<void> {
  let classify: (e: unknown) => string = () => "other";
  try {
    const capture = await import("../memory/global/capture.ts"); // dynamic: the feature-off static import graph never reaches node:sqlite
    classify = capture.classifyFailure;
    const res = await capture.captureRun(record, repoDir);
    await events.emit("global_memory_written", { saved: res.saved, deduped: res.deduped, refused: res.refused, redacted: res.redacted, reasons: res.reasons, truncated: res.truncated });
  } catch (err) {
    await events.emit("global_memory_failed", { reason: classify(err) });
  }
}

/** Records a run that ended by exception. Only the fixed words below ever describe why: no error message, so no user text or path reaches memory. */
async function captureThrownStop(repoDir: string, t: StopTracker, err: unknown): Promise<void> {
  if (t.recorded || t.prdLocked === null || t.config === null || t.events === null || t.runId === null) return;
  if (!t.config.memory.enabled || !t.config.memory.global.capture) return;
  const because = err instanceof PrdLockViolationError ? "The run was stopped because the locked PRD was changed after the lock." : `The run stopped during ${t.stage} (an error ended it before it finished).`;
  const record: RunRecord = {
    runId: t.runId,
    date: new Date().toISOString().slice(0, 10),
    prdGenerated: t.prdGenerated ?? t.prdLocked,
    prdLocked: t.prdLocked,
    outcome: "stopped",
    stoppedBecause: because,
    specAssumptions: [],
    architecture: null,
    flaggedClaims: [],
    failedResearchItems: [],
    phases: [],
    applicationUnmet: [],
    applicationCouldNotRun: null,
    built: false,
  };
  await captureGlobally(repoDir, record, t.events);
}

async function runOsaCommandInner(opts: OsaCommandOptions, deps: OsaDeps, track: StopTracker): Promise<OsaRunReport> {
  const runId = deps.runId ?? randomUUID();
  const loaded = deps.config === undefined ? await loadOsaConfig(opts.repoDir) : { config: deps.config, source: null, warnings: [] as string[], explicit: NO_EXPLICIT_KEYS, pairSet: true };
  // The optional plug-ins (CBM, trim-1, quoted stated rules): config < flag. Each is off unless switched on; nothing of an off feature runs.
  const baseConfig = applyFeatureFlags(loaded.config, opts.features ?? {});
  const featureStates = describeFeatures(baseConfig, loaded.explicit, opts.features ?? {});
  // Who sits where (src/osa/seats.ts): the providers are chosen from what is installed unless the config names a pair, and two seats on
  // one provider get different models. Nothing here refuses a configuration.
  let healthy = loaded.pairSet ? [] : healthyProviders(await (deps.preflightFn ?? (() => runPreflight(opts.repoDir)))());
  let skipped: { provider: ProviderId; reason: string }[] = [];
  if (!loaded.pairSet && healthy.length > 0) {
    const probe = deps.probeProvider ?? (deps.textCall === undefined ? liveProbe({ cwd: opts.repoDir, ...(baseConfig.providers.modelOverrides !== undefined ? { modelOverrides: baseConfig.providers.modelOverrides } : {}) }) : null);
    if (probe !== null) {
      const probed = await probeProviders(healthy, probe);
      healthy = probed.live;
      skipped = probed.skipped;
    }
  }
  const seatPlan = planSeats({ config: baseConfig, pairSet: loaded.pairSet, healthy, skipped });
  const config = applySeatPlan(baseConfig, seatPlan);
  const seatCandidates = seatPlan.candidates;
  // Every stage logs through a tracker so planted-instruction evidence (`injection_flagged`) reaches the cross-check and the summary.
  const events: EventSink = new InjectionTracker(deps.events ?? new FileEventSink(opts.repoDir, runId));
  track.events = events;
  track.runId = runId;
  track.config = config;
  const warnings: string[] = [...loaded.warnings];
  const interactive = deps.interactive ?? (process.stdin.isTTY && process.stdout.isTTY);

  if (!opts.yes && !interactive) {
    throw new UsageError(
      "osa needs an interactive terminal to confirm the lock. Re-run in a terminal, or pass --yes for an " +
        "unattended run (it locks automatically only when there are no risky assumptions).",
    );
  }
  try {
    await revParse(opts.repoDir, "HEAD");
  } catch {
    throw new UsageError(
      `"${opts.repoDir}" is not a git repository with at least one commit. osa builds inside git (it verifies every ` +
        "phase through git history): run `git init` and make an initial commit, then try again.",
      { repoDir: opts.repoDir },
    );
  }

  await events.emit("run_started", { prompt_chars: opts.prompt.length, files: opts.files.length, unattended: opts.yes });
  await events.emit("config_loaded", { source: loaded.source, warnings: loaded.warnings });
  await events.emit("seats_resolved", { pair: seatPlan.pair, seatModels: seatPlan.seatModels, auto: seatPlan.auto, notes: seatPlan.notes });
  await events.emit("review_independence", { role: "build", author: seatPlan.review.author, reviewer: seatPlan.review.reviewer, level: seatPlan.review.level });
  const reviewText = describeIndependence(seatPlan.review.level, seatPlan.review.author, seatPlan.review.reviewer);
  if (seatPlan.review.level === "same-model" || seatPlan.review.level === "unverified" || seatPlan.auto) warnings.push(...seatPlan.notes);
  for (const f of featureStates) await events.emit("feature_state", { feature: f.id, state: f.enabled ? "enabled" : "disabled", value: f.value, source: f.source });

  // Token accounting (Suite 7a): every text exchange and every provider process is recorded by category, per phase and per run.
  const acct = new TokenAccountant();
  const rawTextCall = deps.textCall ?? makeTextCall({ events, runProcessFn: accountedRunProcess(runProcess, acct), ...(config.providers.modelOverrides !== undefined ? { modelOverrides: config.providers.modelOverrides } : {}) });
  const textCall = accountedTextCall(rawTextCall, acct);
  const files = await readAttachments(opts.repoDir, opts.files);
  // Project memory (WS8): read at intake so assumptions follow what this project has already decided.
  const readMemory = deps.readMemory ?? ((dir: string) => readMemoryForPrompt(dir, config.memory.readBudgetChars));
  const memory = config.memory.enabled ? await readMemory(opts.repoDir) : null;

  // ---- intake (or, when continuing a confirmed plan, the draft the person was shown) ----
  const prdPath = babyPrdRelPath(runId);
  const prdAbs = repoRelToAbs(opts.repoDir, prdPath);
  let prd: BabyPrd;
  if (opts.fromDraft === true) {
    prd = parseBabyPrd(await readFile(prdAbs, "utf8"));
  } else {
    const intakeWith = async (answers: Readonly<Record<string, string>> | undefined): Promise<BabyPrd> =>
      (
        await runIntake(
          { prompt: opts.prompt, files, memory, maxItems: config.research.maxItems, quoteStatedRules: config.intake.quoteStatedRules, ...(answers !== undefined && Object.keys(answers).length > 0 ? { answers } : {}) },
          { textCall, provider: config.providers.pair[0], model: modelFor(config, config.providers.pair[0], 0), cwd: opts.repoDir, timeoutMs: config.providers.textTimeoutMs, events },
        )
      ).prd;
    prd = await intakeWith(opts.answers);
    // The nudge (S-11): for a broad request in a real terminal, offer the recommended questions. Never blocking: Enter accepts the suggested answer, and
    // when nothing was answered the plan stands (the suggestions stay as `defaulted` assumptions). Answered questions cost one more intake call.
    const nudge = opts.yes ? undefined : (deps.nudgeIo ?? (deps.interactive === undefined && deps.io === undefined && deps.gateIo === undefined && interactive ? makeTerminalNudgeIO() : undefined)); // --yes never asks
    if (nudge !== undefined && opts.answers === undefined && opts.stopAfterPlan !== true && prd.scope === "broad" && prd.recommendedQuestions.length > 0) {
      nudge.show(NUDGE_TEXT);
      const answers: Record<string, string> = {};
      for (const q of prd.recommendedQuestions) {
        const answer = (await nudge.ask(q.question, q.default)).trim();
        if (answer !== "") answers[q.question] = answer;
      }
      if (Object.keys(answers).length > 0) prd = await intakeWith(answers);
    }
    await mkdir(dirname(prdAbs), { recursive: true });
    await writeFile(prdAbs, renderBabyPrd(prd), "utf8");
  }
  track.prdGenerated = prd;
  if (opts.stopAfterPlan === true) {
    return {
      schema_version: 1,
      generated_at: new Date().toISOString(),
      run_id: runId,
      ok: true,
      exit_code: ExitCode.OK,
      stage: "intake",
      lock: "not-reached",
      prd_path: prdPath,
      prd_sha256: null,
      assumptions: counts(prd),
      research: null,
      spec: null,
      spec_gate: null,
      tldr: null,
      build: null,
      agents: null,
      review: { author: seatKey(seatPlan.review.author), reviewer: seatKey(seatPlan.review.reviewer), level: seatPlan.review.level, text: reviewText },
      summary_path: null,
      warnings,
      problems: [],
    };
  }

  // ---- lock (now auto-lock before research, no prompt; risky gate moves to post-spec) ----
  // Auto-lock the PRD with no prompt; the gate moved the risky-refusal to the post-spec gate.
  const outcome = await autoLockBabyPrd({ repoDir: opts.repoDir, runId, prdPath, events, unattended: opts.yes });

  if (outcome.kind !== "locked") {
    // This should never happen in auto-lock mode (unattended always locks), but handle it for safety.
    return {
      schema_version: 1,
      generated_at: new Date().toISOString(),
      run_id: runId,
      ok: false,
      exit_code: exitCodeForLockOutcome(outcome),
      stage: "lock",
      lock: lockLabel(outcome),
      prd_path: prdPath,
      prd_sha256: null,
      assumptions: counts(prd),
      research: null,
      spec: null,
      spec_gate: null,
      tldr: null,
      build: null,
      agents: null,
      summary_path: null,
      warnings,
      problems: outcome.kind === "refused" ? [outcome.message] : ["Cancelled at the lock; nothing was run."],
    };
  }

  // Pin the locked hash in THIS process's memory. The on-disk lock record sits in the repository beside the PRD, so an agent that
  // rewrites the PRD could rewrite the record to match; only this copy is out of its reach (Suite 4).
  const pinned = { sha256: outcome.record.sha256, prd_path: outcome.record.prd_path };
  track.prdLocked = outcome.prd; // from here on a stop by exception is worth remembering

  // The harness hashes artifacts_read at head_before, so the locked PRD must be committed before dispatch.
  await commitPaths(opts.repoDir, `chore: lock baby PRD for OSA run ${runId}`, [prdPath]);

  // ---- trimming engine, resolved once: used for every handoff from here on ----
  const resolved = deps.trimmer ?? (await resolveTrimmerLazily(config.trim, { cwd: opts.repoDir, ...(deps.trimSpawn !== undefined ? { runProcessFn: deps.trimSpawn } : {}) }));
  const trimDeps: HandoffDeps = { trimmer: resolved.trimmer, events, defaultBudgetTokens: config.trim.budgetTokens, engineNote: resolved.note };

  // ---- research, spec and the agents between them -- or, for a run carried on from its gate, what was saved there ----
  const agentTimeout = config.providers.textTimeoutMs;
  const planner = config.providers.pair[0];
  const stoppedAtSpec = (problems: readonly string[]): OsaRunReport => ({
    schema_version: 1,
    generated_at: new Date().toISOString(),
    run_id: runId,
    ok: false,
    exit_code: ExitCode.STAGE_FAILED,
    stage: "spec",
    lock: "locked",
    prd_path: prdPath,
    prd_sha256: outcome.record.sha256,
    assumptions: counts(prd),
    research: null,
    spec: null,
    spec_gate: null,
    tldr: null,
    build: null,
    paused_after_phase: null,
    agents: null,
    review: { author: seatKey(seatPlan.review.author), reviewer: seatKey(seatPlan.review.reviewer), level: seatPlan.review.level, text: reviewText },
    summary_path: null,
    warnings,
    problems,
  });
  let carried: Pick<ResumeState, "spec" | "research" | "architecture" | "implications" | "formal" | "tldr">;
  let specGateRecord: SpecGateRecord;
  const reusable = opts.fromSpec === true ? null : await isReusableSpec(opts.repoDir, runId, outcome.record.sha256);
  if (opts.fromSpec === true || reusable?.reusable === true) {
    const saved = await readResumeState(opts.repoDir, runId);
    if (saved === null) {
      return stoppedAtSpec(["There is no saved state for this run to carry on from (resume-state.json is missing or unreadable), so it cannot continue without redoing the research and spec."]);
    }
    try {
      // A build that had begun has added later phases' specs beside the approved ones, so what must still hold is that the approved files are intact.
      specGateRecord = reusable?.reusable === true ? reusable.record : (opts.resumeBuild === true ? await verifyApprovedSpecIntact(opts.repoDir, runId, outcome.record.sha256) : await verifySpecGate(opts.repoDir, runId, outcome.record.sha256));
    } catch (err) {
      return stoppedAtSpec([err instanceof Error ? err.message : String(err)]);
    }
    carried = { spec: saved.spec, research: saved.research, architecture: saved.architecture, implications: saved.implications, formal: saved.formal, tldr: saved.tldr };
    track.stage = "spec";
    warnings.push("This run was carried on from its saved spec: intake, research and spec were not repeated.");
    await events.emit("run_resumed", { spec_gate_sha256: specGateRecord.spec_gate_sha256 });
    if (reusable?.reusable === true) await events.emit("spec_reused", { spec_gate_sha256: specGateRecord.spec_gate_sha256, totalPhases: saved.spec.totalPhases });
  } else {
    // ---- research (unattended from here on; the locked PRD is re-verified between every stage) ----
    await assertPrdUnchanged(opts.repoDir, runId, "before research", events, pinned);
    const research: ResearchStageResult = await runResearchStage({
      repoDir: opts.repoDir,
      runId,
      prd: outcome.prd,
      config,
      textCall,
      events,
      ...(deps.research ?? {}),
    });
    warnings.push(...research.warnings);
    await assertPrdUnchanged(opts.repoDir, runId, "after research", events, pinned);
    try { await markProgress(opts.repoDir, runId, "research", new Date().toISOString()); await events.emit("progress_marked", { stage: "research" }); } catch (err) { warnings.push(`Could not persist research progress: ${err instanceof Error ? err.message : String(err)}`); }

    // ---- spec (research output -> spec input is a trimmed handoff; the PRD itself is passed verbatim) ----
    track.stage = "spec";
    const prdMarkdown = await readFile(prdAbs, "utf8");
    const reportForSpec = await trimText("research-report", research.reportMd, briefOf(outcome.prd), trimDeps);
    const spec: SpecStageResult = await runSpecStage({
      repoDir: opts.repoDir,
      runId,
      prdMarkdown,
      reportMarkdown: reportForSpec,
      docs: research.docs,
      flaggedClaims: (research.crosscheck?.flagged ?? []).map((c) => c.claim),
      ...(memory !== null ? { extraSections: [{ title: "Project memory (earlier runs on this project)", body: memory }] } : {}),
      config,
      textCall,
      events,
    });
    let architecture: { chosen: string; why: string; provider: string } | null = null;
    let implications: { acceptanceAdded: number; outOfScopeAdded: number } | null = null;
    // ---- agents between spec and build (each config-gated; a failure of an ADVISORY agent is warned, never silent) ----
    const specAbs = repoRelToAbs(opts.repoDir, spec.specPath);
    const contextAbs = repoRelToAbs(opts.repoDir, spec.contextPath);
    const plannerSeat: Seat = { provider: planner, model: modelFor(config, planner, 0) };

    if (config.agents.lateralArchitecture) {
      const choice = chooseLateralProvider(config.agents, plannerSeat, seatCandidates);
      if (choice.warning !== null) warnings.push(choice.warning);
      const lateral = await runLateralArchitectureAgent({
        prdMarkdown,
        contextMarkdown: await readFile(contextAbs, "utf8"),
        researchDigest: reportForSpec,
        choice,
        textCall,
        events,
        cwd: opts.repoDir,
        timeoutMs: agentTimeout,
        modelOverride: choice.model ?? config.providers.modelOverrides?.[choice.provider] ?? null,
      });
      if (lateral.report !== null) {
        const decision = await runArchitectureDecision({
          repoDir: opts.repoDir,
          runId,
          prdMarkdown,
          contextMarkdown: await readFile(contextAbs, "utf8"),
          specMarkdown: await readFile(specAbs, "utf8"),
          alternativesText: renderAlternatives(lateral.report),
          alternativeNames: lateral.report.alternatives.map((a) => a.name),
          docs: research.docs,
          config,
          textCall,
          events,
          specPath: spec.specPath,
          contextPath: spec.contextPath,
        });
        architecture = { chosen: decision.chosen, why: decision.why, provider: seatKey({ provider: choice.provider, model: choice.model }) };
      } else {
        warnings.push(`The independent architecture review (${choice.provider}) could not be completed (${lateral.failure ?? "unknown reason"}); ${planner}'s plan was not challenged.`);
      }
    }

    if (config.agents.implication) {
      const provider = config.agents.implicationProvider ?? config.providers.pair[1];
      const implication = await runImplicationAgent({
        prdMarkdown,
        contextMarkdown: await readFile(contextAbs, "utf8"),
        specMarkdown: await readFile(specAbs, "utf8"),
        provider,
        textCall,
        events,
        cwd: opts.repoDir,
        timeoutMs: agentTimeout,
        modelOverride: modelFor(config, provider, 1),
      });
      if (implication.ok) {
        await writeFile(specAbs, implication.specMarkdown, "utf8");
        implications = { acceptanceAdded: implication.acceptanceAdded, outOfScopeAdded: implication.outOfScopeAdded };
      } else {
        warnings.push(`The implication review (${provider}) could not be completed (${implication.failure ?? "unknown reason"}); the spec was built without it.`);
      }
    }

    let formal: FormalSummary | null = null;
    if (config.formal.mode !== "off") {
      const { runDesignCheck } = await import("../formal/design-check.ts");
      const checked = await runDesignCheck({
        repoDir: opts.repoDir,
        formalDirAbs: repoRelToAbs(opts.repoDir, `${specDirRel(runId)}/formal`),
        formalDirRel: `${specDirRel(runId)}/formal`,
        prdMarkdown,
        contextMarkdown: await readFile(contextAbs, "utf8"),
        specMarkdown: await readFile(specAbs, "utf8"),
        formal: config.formal,
        seats: [
          { provider: config.providers.pair[0], model: modelFor(config, config.providers.pair[0], 0) },
          { provider: config.providers.pair[1], model: modelFor(config, config.providers.pair[1], 1) },
        ],
        textCall,
        events,
        timeoutMs: agentTimeout,
        ...(deps.formalChecker !== undefined ? { checker: deps.formalChecker } : {}),
      });
      await writeFile(specAbs, checked.specMarkdown, "utf8");
      formal = checked.summary;
      warnings.push(...checked.summary.warnings);
    }

    await commitPaths(opts.repoDir, `chore: spec for OSA run ${runId}`, [specDirRel(runId)]);
    await assertPrdUnchanged(opts.repoDir, runId, "after spec", events, pinned);
    try { await markProgress(opts.repoDir, runId, "spec", new Date().toISOString()); await events.emit("progress_marked", { stage: "spec" }); } catch (err) { warnings.push(`Could not persist spec progress: ${err instanceof Error ? err.message : String(err)}`); }

    // Write spec-gate.json after the spec is finalized (not committed, per AC 15).
    specGateRecord = await writeSpecGate(opts.repoDir, runId, outcome.record.sha256);

    const researchSummary: NonNullable<OsaRunReport["research"]> = {
      skipped: research.skipped,
      items: research.outcomes.length,
      docSources: research.docs.sources.length,
      papers: research.academic?.papers.length ?? 0,
      repos: research.priorArt?.repos.length ?? 0,
      crossChecked: research.crosscheck !== null,
    };
    const specSummary: NonNullable<OsaRunReport["spec"]> = {
      spec_path: spec.specPath,
      context_path: spec.contextPath,
      total_phases: spec.totalPhases,
      assumptions: spec.specAssumptions.length,
    };

    // Build the deterministic approval TL;DR from existing artifacts.
    const tldrResult = buildApprovalTldr({
      prd: outcome.prd,
      specAssumptions: spec.specAssumptions,
      totalPhases: spec.totalPhases,
      risky: outcome.prd.assumptions.filter((a) => a.risk === "risky"),
      defaulted: outcome.prd.assumptions.filter((a) => a.risk === "defaulted"),
      researchSkipped: research.skipped,
      flaggedClaims: (research.crosscheck?.flagged ?? []).map((c) => c.claim),
      reviewText,
      ...(formal !== null ? { designCheck: designCheckTldr(formal) } : {}),
    });

    if ("stop" in tldrResult) {
      // Cannot assemble a readable TL;DR: report the failure and stop.
      // (recordMemory not called for this early failure; it's a critical pipeline error)
      return {
        schema_version: 1,
        generated_at: new Date().toISOString(),
        run_id: runId,
        ok: false,
        exit_code: ExitCode.STAGE_FAILED,
        stage: "spec",
        lock: "locked",
        prd_path: prdPath,
        prd_sha256: outcome.record.sha256,
        assumptions: counts(outcome.prd),
        research: researchSummary,
        spec: specSummary,
        spec_gate: { spec_gate_sha256: specGateRecord.spec_gate_sha256, prd_sha256: specGateRecord.prd_sha256 },
        tldr: null,
        build: null,
        agents: { architecture, implications, application: null },
        review: { author: seatKey(seatPlan.review.author), reviewer: seatKey(seatPlan.review.reviewer), level: seatPlan.review.level, text: reviewText },
        summary_path: null,
        warnings,
        problems: [tldrResult.stop],
      };
    }

    const tldrLines = tldrResult.lines;

    carried = {
      spec: { specPath: spec.specPath, contextPath: spec.contextPath, totalPhases: spec.totalPhases, specAssumptions: [...spec.specAssumptions] },
      research: {
        ...researchSummary,
        degradedCheck: research.crosscheck?.degraded ?? false,
        flaggedClaims: (research.crosscheck?.flagged ?? []).map((c) => c.claim),
        failedItems: research.outcomes.filter((o) => o.status === "failed").map((o) => ({ slug: o.slug, problem: o.problems[0] ?? "unknown" })),
      },
      architecture,
      implications,
      formal,
      tldr: [...tldrLines],
    };
    // Saved now, at the gate, so a server restart while the person decides does not cost the research and spec (see resume-state.ts).
    await writeResumeState(opts.repoDir, { schema_version: 1, run_id: runId, ...carried, created_at: new Date().toISOString() });
  }
  try { await markProgress(opts.repoDir, runId, "agents", new Date().toISOString()); await events.emit("progress_marked", { stage: "agents" }); } catch (err) { warnings.push(`Could not persist agents progress: ${err instanceof Error ? err.message : String(err)}`); }
  const { architecture, implications } = carried;
  const tldrLines = carried.tldr;
  const specAbs = repoRelToAbs(opts.repoDir, carried.spec.specPath);
  const researchSummary: NonNullable<OsaRunReport["research"]> = {
    skipped: carried.research.skipped,
    items: carried.research.items,
    docSources: carried.research.docSources,
    papers: carried.research.papers,
    repos: carried.research.repos,
    crossChecked: carried.research.crossChecked,
  };
  const specSummary: NonNullable<OsaRunReport["spec"]> = {
    spec_path: carried.spec.specPath,
    context_path: carried.spec.contextPath,
    total_phases: carried.spec.totalPhases,
    assumptions: carried.spec.specAssumptions.length,
  };

  const base = {
    review: { author: seatKey(seatPlan.review.author), reviewer: seatKey(seatPlan.review.reviewer), level: seatPlan.review.level, text: reviewText },
    schema_version: 1 as const,
    run_id: runId,
    lock: "locked" as const,
    prd_path: prdPath,
    prd_sha256: outcome.record.sha256,
    assumptions: counts(outcome.prd),
    research: researchSummary,
    spec: specSummary,
    formal: { design: carried.formal, final: null },
  };

  // ---- project memory: written from the run's record (never mid-run chatter) at EVERY run end ----
  const phaseRecords: PhaseRecord[] = [];
  const recordMemory = async (end: { outcome: "finished" | "stopped"; stoppedBecause: string | null; application: ApplicationVerdict | null }): Promise<void> => {
    track.recorded = true;
    if (!config.memory.enabled) return;
    const record: RunRecord = {
      runId,
      date: new Date().toISOString().slice(0, 10),
      prdGenerated: prd,
      prdLocked: outcome.prd,
      outcome: end.outcome,
      stoppedBecause: end.stoppedBecause,
      specAssumptions: carried.spec.specAssumptions,
      architecture: architecture !== null ? { chosen: architecture.chosen, why: architecture.why } : null,
      flaggedClaims: carried.research.flaggedClaims,
      failedResearchItems: carried.research.failedItems,
      phases: phaseRecords,
      applicationUnmet: end.application?.unmet.map((u) => ({ text: u.text, reason: u.reason })) ?? [],
      applicationCouldNotRun: end.application?.couldNotRun ?? null,
      built: opts.build !== false,
      applicationChecked: end.application !== null,
    };
    try {
      await writeRunMemory(opts.repoDir, record, { maxFacts: config.memory.maxFactsPerFile, events });
    } catch (err) {
      warnings.push(`Project memory could not be written (${err instanceof Error ? err.message : String(err)}); the run itself is unaffected.`);
    }
    // Global memory capture: dynamic import() only (so the feature-off static import graph never reaches node:sqlite),
    // and fail-soft -- an unreachable, locked or corrupt database becomes a single global_memory_failed event and nothing
    // else. It runs after the project write, sees the same record, and can never change the run's outcome or timing.
    if (config.memory.global.capture) await captureGlobally(opts.repoDir, record, events);
  };

  // stopAfterSpec returns early with the spec-gate written but no gate/build.
  if (opts.stopAfterSpec === true) {
    await recordMemory({ outcome: "finished", stoppedBecause: null, application: null });
    return {
      ...base,
      generated_at: new Date().toISOString(),
      ok: true,
      exit_code: ExitCode.OK,
      stage: "spec",
      spec_gate: { spec_gate_sha256: specGateRecord.spec_gate_sha256, prd_sha256: specGateRecord.prd_sha256 },
      tldr: tldrLines,
      build: null,
      agents: { architecture, implications, application: null },
      summary_path: null,
      warnings,
      problems: [],
    };
  }

  if (opts.build === false) {
    await recordMemory({ outcome: "finished", stoppedBecause: null, application: null });
    return {
      ...base,
      generated_at: new Date().toISOString(),
      ok: true,
      exit_code: ExitCode.OK,
      stage: "spec",
      spec_gate: { spec_gate_sha256: specGateRecord.spec_gate_sha256, prd_sha256: specGateRecord.prd_sha256 },
      tldr: tldrLines,
      build: null,
      agents: { architecture, implications, application: null },
      summary_path: null,
      warnings,
      problems: [],
    };
  }

  // ---- post-spec gate: confirm before build ----
  // Map CLI intent to GateMode.
  const gateMode: GateMode = opts.yes
    ? { kind: "unattended", acceptRisky: opts.acceptRisky ?? false }
    : { kind: "interactive" };

  // Prepare the gate IO (real terminal, or test fake injected via deps).
  // A caller that supplies only the older lock IO (tests, scripted runs): its "lock" choice is the approval, "cancel" the refusal.
  const gateIo: GateIO = deps.gateIo ?? (deps.io !== undefined ? gateIoFromLockIo(deps.io) : makeTerminalGateIO());

  // Show the TL;DR to the person first.
  gateIo.show(tldrLines.join("\n"));

  // Run the gate (confirms in interactive mode, or decides unattended).
  const gateOutcome = await runGate({
    repoDir: opts.repoDir,
    runId,
    artifactPath: prdPath,
    risky: outcome.prd.assumptions.filter((a) => a.risk === "risky"),
    io: gateIo,
    events,
    mode: gateMode,
  });

  if (gateOutcome.kind === "refused") {
    await recordMemory({ outcome: "stopped", stoppedBecause: "Build not approved: risky assumptions need a human decision.", application: null });
    return {
      ...base,
      generated_at: new Date().toISOString(),
      ok: false,
      exit_code: exitCodeForGateOutcome(gateOutcome),
      stage: "spec",
      spec_gate: { spec_gate_sha256: specGateRecord.spec_gate_sha256, prd_sha256: specGateRecord.prd_sha256 },
      tldr: tldrLines,
      build: null,
      agents: { architecture, implications, application: null },
      summary_path: null,
      warnings,
      problems: [gateOutcome.message],
    };
  }

  if (gateOutcome.kind === "cancelled") {
    await recordMemory({ outcome: "stopped", stoppedBecause: "Build cancelled at approval.", application: null });
    const redirect = "To change direction, refine your prompt or supply answers to the recommended questions, then run again.";
    return {
      ...base,
      generated_at: new Date().toISOString(),
      ok: false,
      exit_code: exitCodeForGateOutcome(gateOutcome),
      stage: "spec",
      spec_gate: { spec_gate_sha256: specGateRecord.spec_gate_sha256, prd_sha256: specGateRecord.prd_sha256 },
      tldr: tldrLines,
      build: null,
      agents: { architecture, implications, application: null },
      summary_path: null,
      warnings,
      problems: [redirect],
    };
  }

  // ---- build: the existing cross-provider driver, with PRD-integrity and step-14 hooks around every phase ----
  await events.emit("build_started", {});
  if (opts.acceptedAssumptions !== undefined) await events.emit("assumption_accepted", { count: opts.acceptedAssumptions.length, assumptions: [...opts.acceptedAssumptions] });
  if (opts.assumptionCorrections !== undefined) for (const c of opts.assumptionCorrections) await events.emit("assumption_corrected", { assumption: c.assumption, correction: c.correction });
  track.stage = "build";
  const stageNotes: StageNote[] = [];
  const oneLiners: string[] = [];
  const ctxRel = executorContextRel(runId);
  await mkdir(repoRelToAbs(opts.repoDir, step14DirRel(runId)), { recursive: true });
  // The semantic code index (WS7): refresh it and hand the build agents a ranked "where to look first" list.
  const searcher = createCodeSearcher({ repoDir: opts.repoDir, index: config.index, events, rewriteSeat: rewriteSeatFor(config), textCall, ...(deps.openCbm !== undefined ? { openCbm: deps.openCbm } : {}) });
  const indexContextFor = async (queryText: string): Promise<string> => {
    if (!config.index.enabled) return "";
    try {
      const answer = await searcher.search(queryText.slice(0, 1500), { k: config.index.topK, purpose: "agent-context" });
      const hits = answer.hits;
      const screened = screenHits(hits);
      if (screened.flags.length > 0) {
        await events.emit("injection_flagged", {
          kind: "code snippet",
          source: "code index (auto-inserted agent context)",
          removedLines: screened.flags.length,
          hiddenItems: 0,
          scrubbed: [],
          rules: [...new Set(screened.flags.map((f) => f.rule))],
          flags: screened.flags.slice(0, 5),
        });
      }
      return renderIndexContext(hits, 4, caveatFor(answer));
    } catch (err) {
      warnings.push(`The code index could not be updated (${err instanceof Error ? err.message : String(err)}); agents fall back to grep.`);
      return "";
    }
  };
  // A build carried on after an interruption keeps the context the finished phases already handed on; only a new build starts it.
  let formalCheck: BuildCheck | null = null;
  if (carried.formal?.status === "passed") {
    const { createBuildCheck } = await import("../formal/build-check.ts");
    formalCheck = await createBuildCheck({ repoDir: opts.repoDir, approvedDirAbs: repoRelToAbs(opts.repoDir, `${specDirRel(runId)}/formal`), formal: config.formal, events, ...(deps.formalChecker !== undefined ? { checker: deps.formalChecker } : {}) });
  }
  const buildResume = opts.resumeBuild === true ? await planBuildResume({ repoDir: opts.repoDir, runId, specPath: carried.spec.specPath, totalPhases: carried.spec.totalPhases }) : null;
  if (buildResume === null) {
    try {
      const firstQuery = `${outcome.prd.tldr.join(" ")} ${await readFile(specAbs, "utf8")}`;
      if (formalCheck !== null) await formalCheck.install(runId);
      await writeFile(repoRelToAbs(opts.repoDir, ctxRel), initialExecutorContext(await indexContextFor(firstQuery)) + assumptionCorrectionBlock(opts.assumptionCorrections) + (formalCheck?.contextNote ?? ""), "utf8");
      await commitPaths(opts.repoDir, `chore: initial phase context for OSA run ${runId}`, [step14DirRel(runId)]);
    } catch (err) {
      await searcher.close();
      throw err;
    }
  } else if (buildResume.kind === "refused") {
    await searcher.close();
    return {
      ...base,
      generated_at: new Date().toISOString(),
      ok: false,
      exit_code: ExitCode.STAGE_FAILED,
      stage: "build",
      spec_gate: { spec_gate_sha256: specGateRecord.spec_gate_sha256, prd_sha256: specGateRecord.prd_sha256 },
      tldr: tldrLines,
      build: null,
      agents: { architecture, implications, application: null },
      summary_path: null,
      warnings,
      problems: [buildResume.reason],
    };
  } else {
    // Corrections given now, when the build is carried on, must reach the phases still to be built: the context file the finished phases left was
    // written without them, so they are added to it (once) before the next phase is dispatched.
    const carriedCorrections = assumptionCorrectionBlock(opts.assumptionCorrections);
    if (carriedCorrections !== "" && buildResume.kind === "drive") {
      try {
        const existing = await readFile(repoRelToAbs(opts.repoDir, ctxRel), "utf8");
        if (!existing.includes(carriedCorrections.trim())) {
          await writeFile(repoRelToAbs(opts.repoDir, ctxRel), existing.trimEnd() + carriedCorrections, "utf8");
          await commitPaths(opts.repoDir, `chore: assumption corrections added to the phase context for OSA run ${runId}`, [step14DirRel(runId)]);
        }
      } catch (err) {
        warnings.push(`The assumption corrections could not be added to the phase context (${err instanceof Error ? err.message : String(err)}); the builder may not see them.`);
      }
    }
    // The phases already built: their notes feed the summary and the recap each later phase is given, and the project memory.
    for (let p = 1; p <= buildResume.lastFinishedPhase; p++) {
      let text = "";
      try {
        text = await readFile(repoRelToAbs(opts.repoDir, `${step14DirRel(runId)}/phase-${String(p)}-summary.md`), "utf8");
      } catch {
        text = "";
      }
      const summary = text.replace(/^# Stage[^\n]*\n+/, "").trim();
      stageNotes.push({ phase: p, ok: true, summary: summary === "" ? "(this phase finished before the build was interrupted; its note was not kept)" : summary });
      oneLiners.push(`phase ${String(p)}: ${firstBullet(summary)}`);
      phaseRecords.push({ phase: p, ok: true, retriedTurns: 0, problems: [] });
    }
    warnings.push(
      buildResume.kind === "finished"
        ? `The build was carried on after it had finished all ${String(carried.spec.totalPhases)} phases: only the final check and the summary were still to do.`
        : `The build was carried on from phase ${String(buildResume.startingPhase)}: phases 1 to ${String(buildResume.lastFinishedPhase)} were already finished and kept.${buildResume.foldedCommits > 0 ? ` ${String(buildResume.foldedCommits)} commit(s) from the interrupted attempt were folded back into the working tree so the reviewer still sees that work.` : ""}`,
    );
  }

  // A finished build's completion marker, already committed, would stop the driver before phase 1: before the first phase is dispatched (a new build, or one
  // carried on with no phase finished) it is moved aside and kept in docs/previous-builds. Once any phase has finished, a marker is not a leftover.
  if (buildResume === null || (buildResume.kind === "drive" && buildResume.lastFinishedPhase === 0)) {
    try {
      const marker = await archiveStaleBuildMarker({ repoDir: opts.repoDir, markerRel: "BUILD_COMPLETE.md", runId });
      if (marker.kind === "archived") {
        await events.emit("stale_build_marker_archived", { from: marker.from, to: marker.to });
        warnings.push(`An earlier build had left "${marker.from}" in the repository; it was moved to "${marker.to}" (and committed) so this build could start.`);
      }
    } catch (err) {
      warnings.push(`An earlier build's completion marker could not be moved aside (${err instanceof Error ? err.message : String(err)}); the build may stop at the start.`);
    }
  }

  const driveConfig = DriveConfig.parse({
    repo_dir: opts.repoDir,
    driver_run_id: randomUUID(),
    starting_phase: buildResume?.kind === "drive" ? buildResume.startingPhase : 1,
    starting_spec_path: buildResume?.kind === "drive" ? buildResume.startingSpecPath : carried.spec.specPath,
    baby_prd_path: prdPath,
    context_path: carried.spec.contextPath,
    target_total_phases: carried.spec.totalPhases,
    executor_providers: config.providers.pair,
    seat_models: config.providers.seatModels,
    turn_timeout_ms: config.providers.turnTimeoutMs,
    executor_prompt_path: ctxRel,
    reviewer_prompt_path: ctxRel,
    ...(config.providers.rolePins !== undefined ? { role_pins: config.providers.rolePins } : {}),
    ...(config.providers.modelOverrides !== undefined ? { model_overrides: config.providers.modelOverrides } : {}),
    ...(opts.stopAfterPhase !== undefined ? { stop_after_phase: opts.stopAfterPhase } : {}),
  });

  const hooks: DrivePhaseHooks = {
    beforePhase: async (ctx) => {
      acct.setPhase(ctx.phase);
      await assertPrdUnchanged(opts.repoDir, runId, `before phase ${String(ctx.phase)}`, events, pinned);
      await formalCheck?.beforePhase();
    },
    afterPhase: async (ctx, result) => {
      // A tampered PRD is a hard failure -- but step 14 still reports the phase first, so the person is told.
      let violation: unknown = null;
      try {
        await assertPrdUnchanged(opts.repoDir, runId, `after phase ${String(ctx.phase)}`, events, pinned);
      } catch (err) {
        violation = err;
      }
      let nextSpecText = "";
      try {
        nextSpecText = await readFile(repoRelToAbs(opts.repoDir, nextPhaseSpecPath(ctx.specPath, ctx.phase, false)), "utf8");
      } catch {
        // final phase, or the reviewer wrote no next spec: query by the PRD alone
      }
      const indexContext = await indexContextFor(`${outcome.prd.tldr.join(" ")} ${nextSpecText}`);
      const s14 = await runStep14({
        indexContext,
        repoDir: opts.repoDir,
        runId,
        phaseRunId: ctx.runConfig.run_id,
        phase: ctx.phase,
        isFinalPhase: ctx.isFinalPhase,
        result,
        prd: outcome.prd,
        config,
        textCall,
        events,
        trim: trimDeps,
        earlier: oneLiners,
        ...(opts.assumptionCorrections !== undefined ? { assumptionCorrections: opts.assumptionCorrections } : {}),
        ...(violation !== null ? { extraProblems: [PRD_CHANGED_PLAIN] } : {}),
      });
      stageNotes.push({ phase: ctx.phase, ok: result.ok, summary: s14.summary });
      phaseRecords.push({ phase: ctx.phase, ok: result.ok, retriedTurns: result.turns.filter((t) => t.retried).length, problems: [...result.problems] });
      oneLiners.push(`phase ${String(ctx.phase)}: ${firstBullet(s14.summary)}`);
      await acct.emit(events, ctx.phase);
      acct.setPhase(null);
      if (violation !== null) throw violation;
      if (formalCheck !== null) warnings.push(...(await formalCheck.afterPhase(ctx.phase)).warnings);
    },
  };

  let driven: Awaited<ReturnType<typeof runDrive>>;
  try {
    driven =
      buildResume?.kind === "finished"
        ? { ok: true, exitCode: ExitCode.OK, finalStateId: "D3_BUILD_COMPLETE_PRESENT", phases: [], problems: [], warnings: [], pausedAfterPhase: null }
        : await runDrive(driveConfig, { ...(deps.drive ?? {}), runProcessFn: accountedRunProcess(deps.drive?.runProcessFn ?? runProcess, acct), hooks });
  } finally {
    // The semantic index (when index.engine is "cbm") holds a child process; it never outlives the build.
    await searcher.close();
  }
  warnings.push(...driven.warnings);

  // ---- application check: only a build that finished can be exercised; unmet criteria FAIL the run ----
  let application: ApplicationVerdict | null = null;
  if (driven.pausedAfterPhase !== null) {
    await events.emit("build_paused", { phase: driven.pausedAfterPhase, totalPhases: carried.spec.totalPhases });
  }
  if (driven.ok && driven.pausedAfterPhase === null && config.agents.application) {
    const canExecute = deps.canExecute ?? defaultCanExecute;
    const provider = chooseApplicationProvider(config.agents, config.providers.pair, canExecute);
    application = await runApplicationAgent({
      repoDir: opts.repoDir,
      prd: outcome.prd,
      specMarkdown: await readFile(specAbs, "utf8"),
      prdPath,
      specPath: carried.spec.specPath,
      contextPath: carried.spec.contextPath,
      provider,
      textCall,
      events,
      timeoutMs: agentTimeout,
      modelOverride: modelFor(config, provider, 1),
      ...(deps.sandboxFactory !== undefined ? { sandboxFactory: deps.sandboxFactory } : {}),
    });
    const appDir = await writeApplicationReport(opts.repoDir, runId, application);
    await commitPaths(opts.repoDir, `chore: application check for OSA run ${runId}`, [appDir]);
  } else if (driven.ok && driven.pausedAfterPhase === null) {
    warnings.push("The application check is switched off (agents.application is false): nobody ran the finished project against the acceptance criteria.");
  }
  const applicationFailed = application !== null && !application.passed;
  const formalFinal = formalCheck !== null && driven.ok && driven.pausedAfterPhase === null ? await formalCheck.final() : null;
  const formalFailed = formalFinal !== null && !formalFinal.passed;
  const verifyFailed = applicationFailed || formalFailed;
  const verifyStop = applicationFailed ? "The finished project did not pass the final check against the requirements." : "The design models in formal/ no longer hold their rules after the build.";

  // The spec's decisions are engineering text: rewrite the ones that matter to the person in plain words, and keep the raw
  // list for the summary's "For engineers" section only.
  const rawDecisions = [
    ...carried.spec.specAssumptions,
    ...(architecture !== null ? [`Architecture: ${architecture.chosen === "planned" ? "kept the original plan" : `switched to "${architecture.chosen}"`} after an independent review -- ${architecture.why}`] : []),
  ];
  const plain = await plainChoices({
    decisions: rawDecisions,
    textCall,
    provider: planner,
    cwd: opts.repoDir,
    timeoutMs: agentTimeout,
    modelOverride: modelFor(config, planner, 0),
  });

  await acct.emit(events, null);
  const tb = acct.breakdown(null);
  const summaryPath = await writeRunSummary(opts.repoDir, runId, {
    prd: outcome.prd,
    outcome: driven.ok && driven.pausedAfterPhase === null && !verifyFailed ? "finished" : "stopped",
    stoppedBecause: driven.pausedAfterPhase !== null ? `The build paused after phase ${String(driven.pausedAfterPhase)}.` : !driven.ok ? plainStop(driven.problems, driven.exitCode) : verifyFailed ? verifyStop : null,
    stages: stageNotes,
    lockedRiskyAssumptions: outcome.prd.assumptions.filter((a) => a.risk === "risky").map((a) => a.text),
    ...(opts.acceptRisky === true ? { lockedDefaultedAssumptions: outcome.prd.assumptions.filter((a) => a.risk === "defaulted").map((a) => a.text) } : {}),
    specDecisions: plain.rewritten ? plain.bullets : [`${String(rawDecisions.length)} technical decision(s) were made while writing the spec; they are listed under "For engineers" at the end.`],
    research: { ...researchSummary, degradedCheck: carried.research.degradedCheck },
    warnings,
    technicalDetail: [...driven.problems, ...rawDecisions.map((d) => `decision: ${d}`), `tokens (estimated): ${String(tb.total)} total -- ${TOKEN_CATEGORIES.map((c) => `${c} ${String(Math.round(tb.shares[c] * 100))}%`).join(", ")}`],
    ...(application !== null ? { applicationNotes: applicationNotes(application) } : {}),
    designCheck: designCheckSummary(carried.formal, formalFinal),
  });
  await commitPaths(opts.repoDir, `chore: run summary for OSA run ${runId}`, [summaryPath]);
  await assertPrdUnchanged(opts.repoDir, runId, "end of run", events, pinned);

  // A deliberate pause is not an outcome: recording it as "stopped" would put a planned stop into the project and global memory as a failure.
  if (driven.pausedAfterPhase === null) await recordMemory({
    outcome: driven.ok && !verifyFailed ? "finished" : "stopped",
    stoppedBecause: driven.pausedAfterPhase !== null ? `The build paused after phase ${String(driven.pausedAfterPhase)}.` : !driven.ok ? plainStop(driven.problems, driven.exitCode) : verifyFailed ? verifyStop : null,
    application,
  });

  const exitCode = !driven.ok ? driven.exitCode : applicationFailed ? ExitCode.APPLICATION_CHECK_FAILED : formalFailed ? ExitCode.FORMAL_CHECK_FAILED : ExitCode.OK;
  return {
    ...base,
    generated_at: new Date().toISOString(),
    ok: driven.ok && driven.pausedAfterPhase === null && !verifyFailed,
    exit_code: exitCode,
    stage: !driven.ok || driven.pausedAfterPhase !== null ? "build" : verifyFailed ? "verify" : "done",
    spec_gate: { spec_gate_sha256: specGateRecord.spec_gate_sha256, prd_sha256: specGateRecord.prd_sha256 },
    acceptedAssumptions: opts.acceptedAssumptions ?? [],
    assumptionCorrections: opts.assumptionCorrections ?? [],
    tldr: tldrLines,
    build: { ok: driven.ok, exit_code: driven.exitCode, phases_run: new Set(driven.phases.map((p) => p.dispatched_run_id).filter((id): id is string => id !== null)).size, final_state: driven.finalStateId },
    paused_after_phase: driven.pausedAfterPhase,
    agents: {
      architecture,
      implications,
      application:
        application === null
          ? null
          : { passed: application.passed, met: application.results.filter((r) => r.status === "met").length, unmet: application.unmet.length, could_not_run: application.couldNotRun },
    },
    formal: { design: carried.formal, final: formalFinal },
    summary_path: summaryPath,
    warnings,
    problems: !driven.ok ? driven.problems : [...(applicationFailed ? applicationNotes(application as ApplicationVerdict) : []), ...(formalFailed ? (formalFinal as FormalFinal).problems : [])],
  };
}

/** First bullet of a summary's "What was built" section, trimmed, for one-line phase recaps. Pure. */
export function firstBullet(summary: string): string {
  const m = summary.match(/^##\s+What was built\s*\r?\n+\s*(?:[-*]\s*)?(.+)$/m);
  return (m?.[1] ?? "see the stage summary").trim().slice(0, 200);
}

/**
 * A plain-language reason for a stopped build, chosen by what KIND of failure it was (the exit code), never by pasting
 * the raw error: paths, JSON fragments and stack text belong in the summary's "For engineers" section. Pure.
 */
export function plainStop(_problems: readonly string[], exitCode: number): string {
  switch (exitCode) {
    case ExitCode.PREFLIGHT_FAILED:
      return "One of the AI tools needed for the build was not ready (missing, out of date, or not signed in), so nothing could be built.";
    case ExitCode.RELAY_SCHEMA_INVALID:
      return "One AI tool's hand-over note to the next could not be read, so the build was stopped rather than carry on from a possibly wrong state.";
    case ExitCode.ISOLATION_LEAK:
      return "One AI tool passed along its private reasoning instead of just its results, which the build forbids, so it was stopped.";
    case ExitCode.CONTINUITY_FAILED:
      return "The second AI tool could not confirm that the first one's work had been carried on correctly, even after a second try.";
    case ExitCode.BOUNDARY_VIOLATION:
      return "A change broke one of the project's hard safety rules, so the build was stopped.";
    case ExitCode.LOCK_HELD:
      return "Another build was already running in this folder.";
    case ExitCode.TURN_TIMEOUT:
      return "An AI tool took too long on a step and was stopped.";
    case ExitCode.RUN_HALTED:
      return "One of the AI tools stopped the build on purpose and said it should not continue.";
    case ExitCode.LOOPR_ARTIFACT_BYPASSED:
      return "An AI tool did not actually read the plan it was given, or did not produce the next plan, so the stage was rejected.";
    case ExitCode.DRIVER_HALTED_AMBIGUOUS:
    case ExitCode.DRIVER_HALTED_INCOHERENT:
      return "After a stage finished, the project folder was in a state the build could not interpret, so it stopped instead of guessing.";
    case ExitCode.DRIVER_HALTED_MAX_PHASES:
      return "The build used up its allowed number of stages without finishing.";
    case ExitCode.DRIVER_START_INCOHERENT:
      return "This folder already looks like a finished build, so a new one was not started on top of it.";
    default:
      return "The build stopped before it was finished.";
  }
}

/** Plain-language rendering of an {@link OsaRunReport}. */
export function renderOsaRunReport(report: OsaRunReport): string {
  const lines: string[] = [];
  const state =
    report.lock === "locked"
      ? "locked"
      : report.lock === "cancelled"
        ? "cancelled at the lock"
        : report.lock === "refused"
          ? "stopped at the lock (risky assumptions need a human)"
          : "not started";
  lines.push(`osa run -- ${report.ok ? "OK" : "STOPPED"} (${state}, run ${report.run_id})`);
  if (report.prd_path !== null) lines.push(`PRD: ${report.prd_path}${report.prd_sha256 !== null ? ` (sha256 ${report.prd_sha256.slice(0, 12)}...)` : ""}`);
  lines.push(`Assumptions: ${String(report.assumptions.risky)} risky, ${String(report.assumptions.safe)} safe${report.assumptions.defaulted > 0 ? `, ${String(report.assumptions.defaulted)} defaulted` : ""}`);
  if (report.research !== null) {
    const r = report.research;
    lines.push(
      r.skipped
        ? "Research: skipped (disabled in the configuration)"
        : `Research: ${String(r.items)} topic(s) investigated, ${String(r.docSources)} documentation source(s), ${String(r.papers)} academic paper(s), ${String(r.repos)} prior-art repo(s)${r.crossChecked ? ", independently checked by a second AI" : ", NOT independently checked"}`,
    );
  }
  if (report.review !== undefined) lines.push(`Review: ${report.review.text}`);
  if (report.spec !== null) lines.push(`Spec: ${report.spec.spec_path} (${String(report.spec.total_phases)} build phase(s) planned, ${String(report.spec.assumptions)} spec decision(s) logged)`);
  if (report.agents?.architecture != null) {
    const a = report.agents.architecture;
    lines.push(`Architecture: ${a.chosen === "planned" ? "kept the original plan" : `switched to "${a.chosen}"`} after an independent review by ${a.provider}`);
  }
  if (report.agents?.implications != null) {
    const m = report.agents.implications;
    lines.push(`Spec review: ${String(m.acceptanceAdded)} extra requirement(s) and ${String(m.outOfScopeAdded)} out-of-scope line(s) added to the spec`);
  }
  if (report.build !== null) lines.push(`Build: ${report.build.ok ? "finished" : "STOPPED"} after ${String(report.build.phases_run)} phase(s) (${report.build.final_state})`);
  if (report.agents?.application != null) {
    const a = report.agents.application;
    lines.push(a.could_not_run !== null ? `Final check: COULD NOT RUN (${a.could_not_run})` : a.passed ? `Final check: passed (${String(a.met)} requirement(s) seen working)` : `Final check: FAILED (${String(a.unmet)} requirement(s) not met)`);
  }
  const design = report.formal?.design ?? null;
  if (design !== null) {
    const rules = design.models.reduce((n, m) => n + m.rules.length, 0);
    lines.push(design.status === "passed" ? `Design check: ${String(rules)} rule(s) held in every order of events (${design.models.map((m) => m.bounds).join("; ")})` : `Design check: ${design.status === "skipped" ? "skipped" : "no model needed"} (${design.reason})`);
  }
  const final = report.formal?.final ?? null;
  if (final !== null) lines.push(final.passed ? "Design models after the build: still hold every rule" : "Design models after the build: FAILED");
  if (report.summary_path !== null) lines.push(`Summary for you: ${report.summary_path}`);
  if (report.warnings.length > 0) lines.push("", "Warnings:", ...report.warnings.map((w) => `  - ${w}`));
  if (report.problems.length > 0) lines.push("", "Problems:", ...report.problems.map((p) => `  - ${p}`));
  return lines.join("\n") + "\n";
}
