// A completion marker left by an earlier, committed build is moved aside; any other marker is left for the driver's own halt.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile, stat, writeFile } from "node:fs/promises";
import { test } from "node:test";
import { tempGitRepo } from "./fixtures.test.ts";
import { archiveStaleBuildMarker, archivedMarkerPath } from "./stale-marker.ts";

const RUN = "3ff2966e-8c21-440b-a280-d5ac616e9196";
const git = (repo: string, ...args: string[]): string => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
const exists = (p: string): Promise<boolean> => stat(p).then(() => true, () => false);

async function repoWithMarker(committed: boolean): Promise<string> {
  const repo = await tempGitRepo();
  await writeFile(`${repo}/BUILD_COMPLETE.md`, "# Build complete\n\nAll phases done.\n", "utf8");
  if (committed) {
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "an earlier build finished");
  }
  return repo;
}

test("the archive path names the run that made way for the marker", () => {
  assert.equal(archivedMarkerPath("BUILD_COMPLETE.md", RUN), "docs/previous-builds/BUILD_COMPLETE.before-run-3ff2966e.md");
});

test("no marker: nothing is done", async () => {
  const repo = await tempGitRepo();
  assert.deepEqual(await archiveStaleBuildMarker({ repoDir: repo, markerRel: "BUILD_COMPLETE.md", runId: RUN }), { kind: "none" });
});

test("a marker identical to the last commit is moved aside and the move is committed; its text is kept", async () => {
  const repo = await repoWithMarker(true);
  const before = git(repo, "rev-parse", "HEAD");
  const out = await archiveStaleBuildMarker({ repoDir: repo, markerRel: "BUILD_COMPLETE.md", runId: RUN });
  assert.equal(out.kind, "archived");
  assert.equal(await exists(`${repo}/BUILD_COMPLETE.md`), false, "the marker is gone from the root, so the driver can start");
  assert.equal(await readFile(`${repo}/docs/previous-builds/BUILD_COMPLETE.before-run-3ff2966e.md`, "utf8"), "# Build complete\n\nAll phases done.\n");
  assert.notEqual(git(repo, "rev-parse", "HEAD"), before, "the move is its own commit");
  assert.equal(git(repo, "status", "--porcelain"), "", "nothing is left uncommitted");
});

test("a marker differing only in line endings still counts as the committed one", async () => {
  const repo = await repoWithMarker(true);
  await writeFile(`${repo}/BUILD_COMPLETE.md`, "# Build complete\r\n\r\nAll phases done.\r\n", "utf8");
  assert.equal((await archiveStaleBuildMarker({ repoDir: repo, markerRel: "BUILD_COMPLETE.md", runId: RUN })).kind, "archived");
});

test("a marker that is not committed is left alone (it may belong to a build in progress or another repository)", async () => {
  const repo = await repoWithMarker(false);
  git(repo, "commit", "-q", "--allow-empty", "-m", "head");
  const out = await archiveStaleBuildMarker({ repoDir: repo, markerRel: "BUILD_COMPLETE.md", runId: RUN });
  assert.equal(out.kind, "left");
  assert.equal(await exists(`${repo}/BUILD_COMPLETE.md`), true);
});

test("a marker edited since the last commit is left alone", async () => {
  const repo = await repoWithMarker(true);
  await writeFile(`${repo}/BUILD_COMPLETE.md`, "# Build complete\n\nEdited by hand.\n", "utf8");
  const out = await archiveStaleBuildMarker({ repoDir: repo, markerRel: "BUILD_COMPLETE.md", runId: RUN });
  assert.equal(out.kind, "left");
  assert.equal(await exists(`${repo}/BUILD_COMPLETE.md`), true);
});
