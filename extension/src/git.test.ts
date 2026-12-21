import { describe, expect, it } from "vitest";

import { EMPTY_BRANCH_INFO, inspectGitBranch, isSafeGitRef, type GitRunner } from "./git.js";

function createRunner(responses: Readonly<Record<string, string | Error>>): GitRunner {
  return (args) => {
    const key = args.join(" ");
    const response = responses[key];
    if (response instanceof Error) {
      return Promise.reject(response);
    }
    if (response === undefined) {
      return Promise.reject(new Error(`unexpected git call: ${key}`));
    }
    return Promise.resolve({ stdout: response, stderr: "" });
  };
}

describe("isSafeGitRef", () => {
  it("accepts normal branch names, tags, and commit expressions", () => {
    for (const ref of ["main", "origin/main", "feat/branch-walk", "HEAD~2", "@{u}", "v0.8.0"]) {
      expect(isSafeGitRef(ref), ref).toBe(true);
    }
  });

  it("rejects flag-like strings, ranges, empty values, and whitespace", () => {
    for (const ref of ["", "  ", " main", "--exec=x", "-n", "main..HEAD", "a b", "main\nfoo"]) {
      expect(isSafeGitRef(ref), ref).toBe(false);
    }
  });
});

describe("inspectGitBranch", () => {
  it("returns empty info outside a Git repository", async () => {
    const runner = createRunner({
      "rev-parse --abbrev-ref HEAD": new Error("not a git repository"),
    });
    expect(await inspectGitBranch("/workspace", runner)).toEqual(EMPTY_BRANCH_INFO);
  });

  it("detects branch, default base ref from origin/HEAD, candidates, and dirty count", async () => {
    const runner = createRunner({
      "rev-parse --abbrev-ref HEAD": "feat/walkthrough\n",
      "symbolic-ref --quiet --short refs/remotes/origin/HEAD": "origin/main\n",
      "rev-parse --verify --quiet main^{commit}": "1111111\n",
      "rev-parse --verify --quiet origin/main^{commit}": "1111111\n",
      "rev-parse --verify --quiet @{u}^{commit}": "2222222\n",
      "rev-parse HEAD": "3333333\n",
      "rev-parse @{u}": "2222222\n",
      "rev-parse --verify --quiet HEAD~1^{commit}": "4444444\n",
      "status --porcelain": " M src/a.ts\n?? src/b.ts\n",
    });

    const info = await inspectGitBranch("/workspace", runner);
    expect(info).toEqual({
      isGitRepo: true,
      branch: "feat/walkthrough",
      defaultBaseRef: "main",
      baseCandidates: ["main", "origin/main", "@{u}", "HEAD~1", "HEAD"],
      dirtyFileCount: 2,
    });
  });

  it("falls back cleanly to HEAD when on main with a single commit and clean tree", async () => {
    const runner = createRunner({
      "rev-parse --abbrev-ref HEAD": "main\n",
      "status --porcelain": "",
    });
    const info = await inspectGitBranch("/workspace", runner);
    expect(info).toEqual({
      isGitRepo: true,
      branch: "main",
      defaultBaseRef: "HEAD",
      baseCandidates: ["HEAD"],
      dirtyFileCount: 0,
    });
  });
});
