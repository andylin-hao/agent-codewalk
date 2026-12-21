import { execFile } from "node:child_process";
import { promisify } from "node:util";

import type { BranchInfo } from "./types.js";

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
    ...(candidates[0] === undefined ? {} : { defaultBaseRef: candidates[0] }),
    baseCandidates: candidates,
    dirtyFileCount,
  };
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
