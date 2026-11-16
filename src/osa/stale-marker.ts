// A completion marker left by an EARLIER build must not stop a new one.
//
// The build driver refuses to start when the completion marker (BUILD_COMPLETE.md) already exists at the repository root: it cannot tell a
// leftover from a build that finished before from a wrong target. A repository that has had one finished build therefore could never take a
// second. When the marker is exactly what the last commit holds, nothing about it is in doubt: the build that wrote it is committed history,
// and moving the file aside loses nothing. Anything else (untracked, edited since the last commit) is left alone for the driver's own halt.

import { mkdir, readFile, rename } from "node:fs/promises";
import { dirname } from "node:path";
import { blobContentAt, commitPaths, revParse } from "../verify/git.ts";
import { repoRelToAbs } from "../util/paths.ts";

export type StaleMarkerOutcome =
  | { readonly kind: "none" }
  | { readonly kind: "archived"; readonly from: string; readonly to: string }
  | { readonly kind: "left"; readonly reason: string };

/** Where an archived marker goes: beside the project's docs, named for the run that made way for it. */
export function archivedMarkerPath(markerRel: string, runId: string): string {
  const stem = markerRel.replace(/\.md$/i, "").replace(/^.*\//, "");
  return `docs/previous-builds/${stem}.before-run-${runId.slice(0, 8)}.md`;
}

const lf = (s: string): string => s.replace(/\r\n/g, "\n");

/**
 * If `markerRel` exists at the repo root and is identical to the copy in HEAD, move it to {@link archivedMarkerPath} and commit the move.
 * Never touches a marker that is untracked or differs from HEAD (that could be the work of a build in progress, or the wrong repository).
 */
export async function archiveStaleBuildMarker(input: { readonly repoDir: string; readonly markerRel: string; readonly runId: string }): Promise<StaleMarkerOutcome> {
  const abs = repoRelToAbs(input.repoDir, input.markerRel);
  let onDisk: string;
  try {
    onDisk = await readFile(abs, "utf8");
  } catch {
    return { kind: "none" };
  }
  const head = await revParse(input.repoDir, "HEAD");
  const committed = await blobContentAt(input.repoDir, head, input.markerRel);
  if (committed === null) {
    return { kind: "left", reason: `"${input.markerRel}" is not in the last commit, so it may belong to a build still in progress or to a different repository` };
  }
  if (lf(committed) !== lf(onDisk)) {
    return { kind: "left", reason: `"${input.markerRel}" has been changed since the last commit, so it may belong to a build still in progress` };
  }
  const to = archivedMarkerPath(input.markerRel, input.runId);
  await mkdir(dirname(repoRelToAbs(input.repoDir, to)), { recursive: true });
  await rename(abs, repoRelToAbs(input.repoDir, to));
  await commitPaths(input.repoDir, `chore: move the finished build's completion marker aside for OSA run ${input.runId}`, [input.markerRel, to]);
  return { kind: "archived", from: input.markerRel, to };
}
