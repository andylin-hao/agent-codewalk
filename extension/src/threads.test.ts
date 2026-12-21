import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { buildStep, buildWalkthrough, createTemporaryWorkspace } from "./test/fixtures.js";
import {
  OVERVIEW_TARGET_ID,
  appendThreadMessage,
  buildReviewMarkdown,
  computeInlineDiff,
  deleteThreads,
  loadThreads,
  parseWalkthroughThreads,
  saveThreads,
  toggleMessagePin,
  withReviewState,
} from "./threads.js";

let workspace: Awaited<ReturnType<typeof createTemporaryWorkspace>>;

beforeEach(async () => {
  workspace = await createTemporaryWorkspace();
  vi.stubEnv("AGENT_CODEWALK_HOME", workspace.dataDirectory);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await workspace.cleanup();
});

describe("thread storage and validation", () => {
  it("persists, reloads, pins, flags, and deletes walkthrough threads", async () => {
    const initial = await loadThreads(workspace.workspaceRoot, "session-1");
    expect(initial).toEqual({ walkthroughId: "session-1", targets: {} });

    let threads = appendThreadMessage(initial, "s1", {
      id: "m1",
      role: "user",
      text: "Why check here?",
      createdAt: "2026-01-01T00:00:00Z",
    });
    threads = appendThreadMessage(threads, "s1", {
      id: "m2",
      role: "assistant",
      text: "To fail fast before business logic.",
      createdAt: "2026-01-01T00:00:01Z",
      agent: "claude-code",
    });
    threads = appendThreadMessage(threads, "s1", {
      id: "m3",
      role: "assistant",
      text: "Confirmed against downstream callers.",
      createdAt: "2026-01-01T00:00:02Z",
      agent: "antigravity",
    });
    threads = toggleMessagePin(threads, "s1", "m2");
    threads = withReviewState(threads, "s1", "question");
    await saveThreads(workspace.workspaceRoot, threads);

    const loaded = await loadThreads(workspace.workspaceRoot, "session-1");
    expect(loaded.targets.s1?.reviewState).toBe("question");
    expect(loaded.targets.s1?.messages[1]?.pinned).toBe(true);
    expect(loaded.targets.s1?.messages[1]?.agent).toBe("claude-code");
    expect(loaded.targets.s1?.messages[2]?.agent).toBe("antigravity");

    const unpinned = toggleMessagePin(loaded, "s1", "m2");
    expect(unpinned.targets.s1?.messages[1]?.pinned).toBe(false);
    expect(toggleMessagePin(loaded, "missing", "m2")).toBe(loaded);

    await deleteThreads(workspace.workspaceRoot, "session-1");
    expect(await loadThreads(workspace.workspaceRoot, "session-1")).toEqual({
      walkthroughId: "session-1",
      targets: {},
    });
  });

  it("ignores malformed thread records safely", () => {
    expect(parseWalkthroughThreads(null, "fallback")).toEqual({
      walkthroughId: "fallback",
      targets: {},
    });
    const parsed = parseWalkthroughThreads(
      {
        walkthroughId: "w1",
        targets: {
          bad: "not-an-object",
          s1: {
            reviewState: "unknown",
            messages: [
              { id: "", role: "user", text: "bad", createdAt: "t" },
              { id: "ok", role: "user", text: "good", createdAt: "t" },
            ],
          },
        },
      },
      "fallback",
    );
    expect(parsed.targets.s1?.reviewState).toBe("unread");
    expect(parsed.targets.s1?.messages).toHaveLength(1);
  });
});

describe("computeInlineDiff", () => {
  it("returns empty when either side is missing", () => {
    expect(computeInlineDiff(undefined, "a")).toEqual([]);
    expect(computeInlineDiff("a", undefined)).toEqual([]);
  });

  it("produces compact context, remove, and add lines and truncates long diffs", () => {
    const diff = computeInlineDiff("a\nb\nc\nd", "a\nx\ny\nd");
    expect(diff).toEqual([
      { kind: "context", text: "a" },
      { kind: "remove", text: "b" },
      { kind: "remove", text: "c" },
      { kind: "add", text: "x" },
      { kind: "add", text: "y" },
      { kind: "context", text: "d" },
    ]);

    const huge = computeInlineDiff("1\n2\n3\n4\n5", "a\nb\nc\nd\ne", 4);
    expect(huge).toHaveLength(4);
    expect(huge.at(-1)).toEqual({ kind: "context", text: "…" });
  });
});

describe("buildReviewMarkdown", () => {
  it("formats overview Q&A, step threads, pinned answers, and empty state in English and Chinese", () => {
    const step = buildStep({
      id: "s1",
      path: "src/lib.rs",
      startLine: 1,
      endLine: 3,
      text: "fn a() {}",
      title: "Check readiness",
    });
    const walkthrough = buildWalkthrough(workspace.workspaceRoot, [step], {
      kind: "branch",
      branchScope: {
        branch: "feat/x",
        baseRef: "main",
        mergeBase: "1",
        headCommit: "2",
        includeWorkingTree: true,
        commits: [],
        changedFileCount: 1,
        additions: 5,
        deletions: 1,
      },
    });
    const empty = buildReviewMarkdown(walkthrough, { walkthroughId: "session-1", targets: {} }, "zh-cn");
    expect(empty).toContain("当前还没有标记疑问或追问记录");

    let threads = appendThreadMessage({ walkthroughId: "session-1", targets: {} }, OVERVIEW_TARGET_ID, {
      id: "m0",
      role: "user",
      text: "Overall risk?",
      createdAt: "2026-01-01T00:00:00Z",
    });
    threads = appendThreadMessage(threads, "s1", {
      id: "m1",
      role: "user",
      text: "Edge case?",
      createdAt: "2026-01-01T00:00:01Z",
    });
    threads = appendThreadMessage(threads, "s1", {
      id: "m2",
      role: "assistant",
      text: "Handled cleanly.",
      createdAt: "2026-01-01T00:00:02Z",
      pinned: true,
    });
    threads = withReviewState(threads, "s1", "question");

    const zh = buildReviewMarkdown(walkthrough, threads, "zh-cn");
    expect(zh).toContain("## 总体设计追问");
    expect(zh).toContain("[待确认]");
    expect(zh).toContain("已钉选");

    const en = buildReviewMarkdown(walkthrough, threads, "en");
    expect(en).toContain("## Overview Q&A");
    expect(en).toContain("[Needs follow-up]");
    expect(en).toContain("(pinned)");
  });
});
