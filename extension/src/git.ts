import { execFile } from "node:child_process";
import { promisify } from "node:util";

import type {
  BranchCommit,
  BranchInfo,
  RecentCommit,
  Walkthrough,
  WalkthroughUpdateAvailability,
} from "./types.js";

const execFileAsync = promisify(execFile);

const GIT_TIMEOUT_MILLISECONDS = 10_000;

export type GitRunner = (
  args: readonly string[],
  cwd: string,
) => Promise<{ readonly stdout: string; readonly stderr: string }>;

export const EMPTY_BRANCH_INFO: BranchInfo = {
  isGitRepo: false,
  baseCandidates: [],
  dirtyFileCount: 0,
};

/** Validates that a user-chosen Git ref cannot be parsed as a CLI option or range. */
export function isSafeGitRef(reference: string): boolean {
  const trimmed = reference.trim();
  return (
    trimmed.length > 0 &&
    trimmed === reference &&
    !reference.startsWith("-") &&
    !reference.includes("..") &&
    !Array.from(reference).some((character) => {
      const code = character.charCodeAt(0);
      return code <= 0x20 || code === 0x7f;
    })
  );
}

/**
 * Inspects the current Git branch, available comparison base refs, and working-tree status.
 *
 * @param workspaceRoot Canonical workspace directory.
 * @param run Injectable command runner for tests.
 */
export async function inspectGitBranch(
  workspaceRoot: string,
  run: GitRunner = defaultGitRunner,
): Promise<BranchInfo> {
  const branch = await gitText(run, ["rev-parse", "--abbrev-ref", "HEAD"], workspaceRoot);
  if (branch === undefined) {
    return EMPTY_BRANCH_INFO;
  }
  const headCommit = await gitText(run, ["rev-parse", "HEAD"], workspaceRoot);

  const candidates: string[] = [];
  const addCandidate = (value: string | undefined): void => {
    if (value !== undefined && value.length > 0 && !candidates.includes(value)) {
      candidates.push(value);
    }
  };

  const remoteHead = await gitText(
    run,
    ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"],
    workspaceRoot,
  );
  if (remoteHead !== undefined) {
    const shortName = remoteHead.replace(/^origin\//u, "");
    if (shortName !== branch && (await commitExists(run, shortName, workspaceRoot))) {
      addCandidate(shortName);
    }
    if (shortName !== branch && (await commitExists(run, remoteHead, workspaceRoot))) {
      addCandidate(remoteHead);
    }
  }

  for (const name of ["main", "master", "origin/main", "origin/master", "develop", "trunk"]) {
    const shortName = name.replace(/^origin\//u, "");
    if (shortName !== branch && name !== branch && (await commitExists(run, name, workspaceRoot))) {
      addCandidate(name);
    }
  }

  if (await commitExists(run, "@{u}", workspaceRoot)) {
    const head = await gitText(run, ["rev-parse", "HEAD"], workspaceRoot);
    const upstream = await gitText(run, ["rev-parse", "@{u}"], workspaceRoot);
    if (head !== upstream) {
      addCandidate("@{u}");
    }
  }

  if (await commitExists(run, "HEAD~1", workspaceRoot)) {
    addCandidate("HEAD~1");
  }

  addCandidate("HEAD");

  const statusText = await gitText(run, ["status", "--porcelain"], workspaceRoot);
  const dirtyFileCount =
    statusText === undefined || statusText.length === 0
      ? 0
      : statusText.split("\n").filter((line) => line.trim().length > 0).length;

  return {
    isGitRepo: true,
    branch,
    ...(headCommit === undefined ? {} : { headCommit }),
    ...(candidates[0] === undefined ? {} : { defaultBaseRef: candidates[0] }),
    baseCandidates: candidates,
    dirtyFileCount,
  };
}

/**
 * Checks whether new commits have landed since a branch or explanation walkthrough was
 * published, so the sidebar can offer a one-click incremental update.
 */
export async function inspectWalkthroughUpdates(
  workspaceRoot: string,
  walkthrough: Walkthrough,
  run: GitRunner = defaultGitRunner,
): Promise<WalkthroughUpdateAvailability | undefined> {
  if (walkthrough.kind !== "branch" && walkthrough.kind !== "explanation") {
    return undefined;
  }
  const previousHead =
    walkthrough.kind === "branch" ? walkthrough.branchScope?.headCommit : walkthrough.sourceCommit;
  if (previousHead === undefined || !isSafeGitRef(previousHead)) {
    return undefined;
  }

  const branch = await gitText(run, ["rev-parse", "--abbrev-ref", "HEAD"], workspaceRoot);
  const currentHead = await gitText(run, ["rev-parse", "HEAD"], workspaceRoot);
  if (branch === undefined || currentHead === undefined) {
    return undefined;
  }
  if (
    walkthrough.kind === "branch" &&
    walkthrough.branchScope !== undefined &&
    walkthrough.branchScope.branch !== branch
  ) {
    return undefined;
  }
  if (currentHead === previousHead) {
    return undefined;
  }
  if (!(await commitExists(run, previousHead, workspaceRoot))) {
    return undefined;
  }

  const isAncestor = await isCommitAncestor(run, previousHead, currentHead, workspaceRoot);
  const rebased = !isAncestor;
  const rangeBase = isAncestor
    ? previousHead
    : await gitText(run, ["merge-base", previousHead, currentHead], workspaceRoot);

  const commits =
    rangeBase === undefined ? [] : await listCommitRange(run, rangeBase, currentHead, workspaceRoot);
  const countText =
    rangeBase === undefined
      ? undefined
      : await gitText(run, ["rev-list", "--count", `${rangeBase}..${currentHead}`], workspaceRoot);
  const parsedCount = countText === undefined ? Number.NaN : Number.parseInt(countText, 10);
  const newCommitCount = Number.isFinite(parsedCount) && parsedCount >= 0 ? parsedCount : commits.length;

  const statusText = await gitText(run, ["status", "--porcelain"], workspaceRoot);
  const dirtyFileCount =
    statusText === undefined || statusText.length === 0
      ? 0
      : statusText.split("\n").filter((line) => line.trim().length > 0).length;

  return {
    walkthroughId: walkthrough.id,
    previousHeadCommit: previousHead,
    currentHeadCommit: currentHead,
    newCommitCount,
    commits,
    rebased,
    dirtyFileCount,
  };
}

/**
 * Lists recent commits on the current branch so the user can choose a single latest
 * commit or a commit range ending at `HEAD` to explain standalone.
 */
export async function listRecentCommits(
  workspaceRoot: string,
  limit = 15,
  run: GitRunner = defaultGitRunner,
): Promise<RecentCommit[]> {
  const capped = Math.max(1, Math.min(50, Math.floor(limit)));
  const output = await gitText(
    run,
    ["log", "-n", String(capped), "--format=%H%x1f%h%x1f%P%x1f%s"],
    workspaceRoot,
  );
  if (output === undefined) {
    return [];
  }
  const commits: RecentCommit[] = [];
  for (const line of output.split("\n")) {
    const parts = line.split("\u001f");
    const fullSha = parts[0]?.trim() ?? "";
    const sha = parts[1]?.trim() ?? "";
    const parents = parts[2]?.trim() ?? "";
    const subject = parts.slice(3).join("\u001f").trim();
    if (fullSha.length > 0 && sha.length > 0 && subject.length > 0) {
      commits.push({
        fullSha,
        sha,
        subject,
        hasParent: parents.length > 0,
      });
    }
  }
  return commits;
}

async function isCommitAncestor(
  run: GitRunner,
  older: string,
  newer: string,
  cwd: string,
): Promise<boolean> {
  try {
    await run(["merge-base", "--is-ancestor", older, newer], cwd);
    return true;
  } catch {
    return false;
  }
}

async function listCommitRange(
  run: GitRunner,
  from: string,
  to: string,
  cwd: string,
): Promise<BranchCommit[]> {
  if (from === to) {
    return [];
  }
  const output = await gitText(
    run,
    ["log", "-n", "20", "--format=%h%x1f%s", `${from}..${to}`],
    cwd,
  );
  if (output === undefined) {
    return [];
  }
  const commits: BranchCommit[] = [];
  for (const line of output.split("\n")) {
    const separator = line.indexOf("\u001f");
    if (separator <= 0) {
      continue;
    }
    const sha = line.slice(0, separator).trim();
    const subject = line.slice(separator + 1).trim();
    if (sha.length > 0 && subject.length > 0) {
      commits.push({ sha, subject });
    }
  }
  return commits;
}

async function commitExists(run: GitRunner, ref: string, cwd: string): Promise<boolean> {
  return (await gitText(run, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], cwd)) !==
    undefined;
}

async function gitText(
  run: GitRunner,
  args: readonly string[],
  cwd: string,
): Promise<string | undefined> {
  try {
    const { stdout } = await run(args, cwd);
    const trimmed = stdout.trim();
    return trimmed.length === 0 ? undefined : trimmed;
  } catch {
    return undefined;
  }
}

async function defaultGitRunner(
  args: readonly string[],
  cwd: string,
): Promise<{ stdout: string; stderr: string }> {
  return execFileAsync("git", [...args], { cwd, timeout: GIT_TIMEOUT_MILLISECONDS });
}
