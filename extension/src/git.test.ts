import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import {
  EMPTY_BRANCH_INFO,
  classifyWorkspaceFile,
  formatNumberedUnifiedDiff,
  inspectGitBranch,
  inspectWalkthroughUpdates,
  isSafeGitRef,
  listRecentCommits,
  prepareBranchDiffContext,
  prepareTopicRepoMap,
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

describe("classifyWorkspaceFile & formatNumberedUnifiedDiff", () => {
  it("distinguishes source, test, docs, config, and generated files", () => {
    expect(classifyWorkspaceFile("src/engine/slab.py")).toBe("source");
    expect(classifyWorkspaceFile("")).toBe("source");
    expect(classifyWorkspaceFile("tests/test_slab.py")).toBe("test");
    expect(classifyWorkspaceFile("extension/src/player.test.ts")).toBe("test");
    expect(classifyWorkspaceFile("pkg/cache_test.go")).toBe("test");
    expect(classifyWorkspaceFile("src/FooTests.java")).toBe("test");
    expect(classifyWorkspaceFile("README.md")).toBe("docs");
    expect(classifyWorkspaceFile("docs/architecture.md")).toBe("docs");
    expect(classifyWorkspaceFile("extension/package.json")).toBe("config");
    expect(classifyWorkspaceFile(".github/workflows/ci.yml")).toBe("config");
    expect(classifyWorkspaceFile("pnpm-lock.yaml")).toBe("generated");
    expect(classifyWorkspaceFile("dist/bundle.min.js")).toBe("generated");
  });

  it("formats unified hunks with 1-based new line numbers and clips long lines/output", () => {
    const chunk = [
      "a/src/app.ts b/src/app.ts",
      "index 111..222 100644",
      "--- a/src/app.ts",
      "+++ b/src/app.ts",
      "@@ -10,3 +10,4 @@",
      " const keep = 1;",
      "-const oldVal = 2;",
      "+const newVal = 3;",
      `+const longLine = "${"x".repeat(260)}";`,
      "\\ No newline at end of file",
    ].join("\n");

    const full = formatNumberedUnifiedDiff(chunk, 4_000);
    expect(full).toContain("@@ L10..L13 @@");
    expect(full).toContain("  L10: const keep = 1;");
    expect(full).toContain("-      const oldVal = 2;");
    expect(full).toContain("+ L11: const newVal = 3;");
    expect(full).toContain("+ L12: const longLine =");
    expect(full).toContain("…");
    expect(full).not.toContain("No newline");

    const truncated = formatNumberedUnifiedDiff(chunk, 60);
    expect(truncated).toContain("truncated");
  });
});

describe("prepareBranchDiffContext & prepareTopicRepoMap", () => {
  it("embeds line-numbered source diffs, untracked files, and summarizes skipped tests", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "codewalk-git-ctx-"));
    try {
      await fs.mkdir(path.join(tmp, "src"), { recursive: true });
      await fs.writeFile(path.join(tmp, "src", "new_mod.ts"), "export const ok = true;\n", "utf8");

      const numstat = [
        "10\t2\tsrc/core.ts",
        "120\t30\ttests/core.test.ts",
        "-\t-\tassets/logo.png",
        "5\t1\t\u0000old/name.ts\u0000src/renamed.ts",
        "1\t0\tpnpm-lock.yaml",
        "",
      ].join("\u0000");

      const unified = [
        "diff --git a/src/core.ts b/src/core.ts",
        "--- a/src/core.ts",
        "+++ b/src/core.ts",
        "@@ -1,2 +1,3 @@",
        " export function run() {",
        "+  return 42;",
        " }",
        "diff --git a/src/renamed.ts b/src/renamed.ts",
        "--- a/old/name.ts",
        "+++ b/src/renamed.ts",
        "@@ -1 +1 @@",
        "-export const a = 1;",
        "+export const a = 2;",
      ].join("\n");

      const runner = createRunner({
        "rev-parse --abbrev-ref HEAD": "feat/fast\n",
        "rev-parse HEAD": "2222222\n",
        "symbolic-ref --quiet --short refs/remotes/origin/HEAD": "origin/main\n",
        "rev-parse --verify --quiet main^{commit}": "1111111\n",
        "rev-parse --verify --quiet origin/main^{commit}": "1111111\n",
        "status --porcelain": " M src/core.ts\n?? src/new_mod.ts\n",
        "merge-base main HEAD": "1111111\n",
        "log -n 20 --format=%h%x1f%s 1111111..2222222": "2222222\u001ffeat: speed up diff\n",
        "diff --numstat -z 1111111 -- .": numstat,
        "ls-files --others --exclude-standard -z -- .": "src/new_mod.ts\u0000pnpm-lock.yaml\u0000",
        "-c core.quotepath=false diff -U2 --no-color 1111111 -- src/core.ts src/renamed.ts": unified,
      });

      const context = await prepareBranchDiffContext(
        tmp,
        { baseRef: "main", includeWorkingTree: true },
        runner,
      );
      expect(context).toBeDefined();
      expect(context).toContain("feat/fast");
      expect(context).toContain("feat: speed up diff");
      expect(context).toContain("src/core.ts");
      expect(context).toContain("src/renamed.ts");
      expect(context).toContain("src/new_mod.ts");
      expect(context).toContain("+ L2:   return 42;");
      expect(context).toContain("+ L1: export const ok = true;");
      expect(context).toContain("Skipped test files (1");
      expect(context).toContain("tests/core.test.ts");
      expect(context).not.toContain("pnpm-lock.yaml");

      // Test-only branch automatically includes test diff previews
      const testOnlyRunner = createRunner({
        "rev-parse --abbrev-ref HEAD": "test/only\n",
        "rev-parse HEAD": "2222222\n",
        "status --porcelain": "",
        "merge-base main HEAD": "1111111\n",
        "log -n 20 --format=%h%x1f%s 1111111..2222222": "2222222\u001ftest: add case\n",
        "diff --numstat -z 1111111 2222222 -- .": "5\t0\ttests/only.test.ts\u0000",
        "-c core.quotepath=false diff -U2 --no-color 1111111 2222222 -- tests/only.test.ts": [
          "diff --git a/tests/only.test.ts b/tests/only.test.ts",
          "--- /dev/null",
          "+++ b/tests/only.test.ts",
          "@@ -0,0 +1 @@",
          "+it('works', () => {});",
        ].join("\n"),
      });
      const testOnlyContext = await prepareBranchDiffContext(
        tmp,
        { baseRef: "main", includeWorkingTree: false },
        testOnlyRunner,
      );
      expect(testOnlyContext).toContain("test-only branch");
      expect(testOnlyContext).toContain("+ L1: it('works', () => {});");

      // Non-git repo returns undefined
      const nonGit = createRunner({
        "rev-parse --abbrev-ref HEAD": new Error("not git"),
      });
      expect(
        await prepareBranchDiffContext(tmp, { includeWorkingTree: true }, nonGit),
      ).toBeUndefined();
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  it("builds a non-test repo map via git ls-files and falls back to filesystem scan", async () => {
    const gitRunner = createRunner({
      "ls-files -z": [
        "src/engine.rs",
        "tests/engine_test.rs",
        "Cargo.toml",
        "Cargo.lock",
        "README.md",
        "",
      ].join("\u0000"),
    });

    const sourceMap = await prepareTopicRepoMap("/repo", "Explain engine flow", gitRunner);
    expect(sourceMap).toContain("src/engine.rs");
    expect(sourceMap).toContain("Cargo.toml");
    expect(sourceMap).not.toContain("tests/engine_test.rs");
    expect(sourceMap).not.toContain("Cargo.lock");

    const testTopicMap = await prepareTopicRepoMap("/repo", "讲解测试框架组织方式", gitRunner);
    expect(testTopicMap).toContain("tests/engine_test.rs");

    // Non-git filesystem scan fallback ignores node_modules and test directories
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "codewalk-topic-map-"));
    try {
      await fs.mkdir(path.join(tmp, "src"), { recursive: true });
      await fs.mkdir(path.join(tmp, "tests"), { recursive: true });
      await fs.mkdir(path.join(tmp, "node_modules", "pkg"), { recursive: true });
      await fs.writeFile(path.join(tmp, "src", "main.py"), "def main(): pass\n", "utf8");
      await fs.writeFile(path.join(tmp, "tests", "test_main.py"), "def test_m(): pass\n", "utf8");
      await fs.writeFile(path.join(tmp, "node_modules", "pkg", "index.js"), "", "utf8");

      const noGit = createRunner({ "ls-files -z": new Error("not a git repo") });
      const fallbackMap = await prepareTopicRepoMap(tmp, "Overall flow", noGit);
      expect(fallbackMap).toContain("src/main.py");
      expect(fallbackMap).not.toContain("test_main.py");
      expect(fallbackMap).not.toContain("node_modules");
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });
});
