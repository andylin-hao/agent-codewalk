import { describe, expect, it } from "vitest";

import {
  EMPTY_BRANCH_INFO,
  inspectGitBranch,
  inspectWalkthroughUpdates,
  isSafeGitRef,
  listRecentCommits,
  type GitRunner,
} from "./git.js";
import { buildStep, buildWalkthrough } from "./test/fixtures.js";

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
      headCommit: "3333333",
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

describe("inspectWalkthroughUpdates", () => {
  const step = buildStep({
    id: "s1",
    path: "src/lib.rs",
    startLine: 1,
    endLine: 2,
    text: "fn a() {}",
    changeKind: "context",
  });

  it("detects new fast-forward commits on the same branch", async () => {
    const walkthrough = buildWalkthrough("/workspace", [step], {
      id: "wt-1",
      kind: "branch",
      branchScope: {
        branch: "feat/walk",
        baseRef: "main",
        mergeBase: "0000000",
        headCommit: "1111111",
        includeWorkingTree: true,
        commits: [],
        changedFileCount: 1,
        additions: 2,
        deletions: 0,
      },
    });
    const runner = createRunner({
      "rev-parse --abbrev-ref HEAD": "feat/walk\n",
      "rev-parse HEAD": "2222222\n",
      "rev-parse --verify --quiet 1111111^{commit}": "1111111\n",
      "merge-base --is-ancestor 1111111 2222222": "",
      "log -n 20 --format=%h%x1f%s 1111111..2222222":
        "2222222\u001ffeat: add retry\n1a1a1a1\u001ffix: guard nil\n",
      "rev-list --count 1111111..2222222": "2\n",
      "status --porcelain": " M src/lib.rs\n",
    });

    const availability = await inspectWalkthroughUpdates("/workspace", walkthrough, runner);
    expect(availability).toEqual({
      walkthroughId: "wt-1",
      previousHeadCommit: "1111111",
      currentHeadCommit: "2222222",
      newCommitCount: 2,
      commits: [
        { sha: "2222222", subject: "feat: add retry" },
        { sha: "1a1a1a1", subject: "fix: guard nil" },
      ],
      rebased: false,
      dirtyFileCount: 1,
    });
  });

  it("handles rebased/amended explanation walkthroughs via sourceCommit", async () => {
    const walkthrough = buildWalkthrough("/workspace", [step], {
      id: "exp-1",
      kind: "explanation",
      sourceCommit: "aaaaaaa",
    });
    const runner = createRunner({
      "rev-parse --abbrev-ref HEAD": "main\n",
      "rev-parse HEAD": "bbbbbbb\n",
      "rev-parse --verify --quiet aaaaaaa^{commit}": "aaaaaaa\n",
      "merge-base --is-ancestor aaaaaaa bbbbbbb": new Error("not ancestor"),
      "merge-base aaaaaaa bbbbbbb": "0000000\n",
      "log -n 20 --format=%h%x1f%s 0000000..bbbbbbb": "bbbbbbb\u001frefactor: rewrite\n",
      "rev-list --count 0000000..bbbbbbb": "1\n",
      "status --porcelain": "",
    });

    const availability = await inspectWalkthroughUpdates("/workspace", walkthrough, runner);
    expect(availability).toMatchObject({
      walkthroughId: "exp-1",
      previousHeadCommit: "aaaaaaa",
      currentHeadCommit: "bbbbbbb",
      newCommitCount: 1,
      rebased: true,
      dirtyFileCount: 0,
    });
  });

  it("returns undefined when unchanged, switched branch, unsupported kind, or missing sourceCommit", async () => {
    const branchWalk = buildWalkthrough("/workspace", [step], {
      kind: "branch",
      branchScope: {
        branch: "feat/a",
        baseRef: "main",
        mergeBase: "000",
        headCommit: "111",
        includeWorkingTree: true,
        commits: [],
        changedFileCount: 1,
        additions: 1,
        deletions: 0,
      },
    });
    const sameHead = createRunner({
      "rev-parse --abbrev-ref HEAD": "feat/a\n",
      "rev-parse HEAD": "111\n",
    });
    expect(await inspectWalkthroughUpdates("/workspace", branchWalk, sameHead)).toBeUndefined();

    const otherBranch = createRunner({
      "rev-parse --abbrev-ref HEAD": "feat/b\n",
      "rev-parse HEAD": "222\n",
    });
    expect(await inspectWalkthroughUpdates("/workspace", branchWalk, otherBranch)).toBeUndefined();

    const changeWalk = buildWalkthrough("/workspace", [step], { kind: "change" });
    expect(await inspectWalkthroughUpdates("/workspace", changeWalk, sameHead)).toBeUndefined();

    const expWithoutCommit = buildWalkthrough("/workspace", [step], { kind: "explanation" });
    expect(await inspectWalkthroughUpdates("/workspace", expWithoutCommit, sameHead)).toBeUndefined();
  });
});

describe("listRecentCommits", () => {
  it("parses commit SHAs, parent availability, and subjects", async () => {
    const runner = createRunner({
      "log -n 5 --format=%H%x1f%h%x1f%P%x1f%s": [
        "3333333333333333333333333333333333333333\u001f3333333\u001f2222222\u001ffeat: add cancel guard",
        "2222222222222222222222222222222222222222\u001f2222222\u001f1111111 0000000\u001fmerge: sync main",
        "1111111111111111111111111111111111111111\u001f1111111\u001f\u001finitial commit",
      ].join("\n"),
    });
    const commits = await listRecentCommits("/workspace", 5, runner);
    expect(commits).toEqual([
      {
        fullSha: "3333333333333333333333333333333333333333",
        sha: "3333333",
        subject: "feat: add cancel guard",
        hasParent: true,
      },
      {
        fullSha: "2222222222222222222222222222222222222222",
        sha: "2222222",
        subject: "merge: sync main",
        hasParent: true,
      },
      {
        fullSha: "1111111111111111111111111111111111111111",
        sha: "1111111",
        subject: "initial commit",
        hasParent: false,
      },
    ]);
  });

  it("returns empty outside a Git repository", async () => {
    const runner = createRunner({
      "log -n 15 --format=%H%x1f%h%x1f%P%x1f%s": new Error("not a git repo"),
    });
    expect(await listRecentCommits("/workspace", 15, runner)).toEqual([]);
  });
});
