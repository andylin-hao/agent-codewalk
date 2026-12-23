import { promises as fs } from "node:fs";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as vscode from "vscode";

import { EMPTY_BRANCH_INFO } from "./git.js";
import { EMPTY_GRAPH } from "./graph.js";
import { UNKNOWN_SETUP_STATUS } from "./installer.js";
import {
  SETUP_PROMPT_DISMISSED_KEY,
  activate,
  askAboutSelection,
  copyReviewSummary,
  explainBranchWithBase,
  explainCommitsPrompt,
  explainTopicPrompt,
  jumpToStep,
  promptFirstTimeSetup,
  updateStatusBar,
} from "./extension.js";
import type { WalkthroughPlayer } from "./player.js";
import type { StepSummary, ViewState } from "./types.js";
import {
  buildStep,
  buildWalkthrough,
  createTemporaryWorkspace,
  writeSession,
  writeWorkspaceFile,
} from "./test/fixtures.js";
import {
  fireConfigurationChange,
  mockState,
  resetVscodeMock,
  setConfiguration,
  setWorkspaceFolders,
} from "./test/vscode-mock.js";

let workspace: Awaited<ReturnType<typeof createTemporaryWorkspace>>;
const disposables: vscode.Disposable[] = [];

beforeEach(async () => {
  resetVscodeMock();
  workspace = await createTemporaryWorkspace();
  vi.stubEnv("AGENT_CODEWALK_HOME", workspace.dataDirectory);
  setWorkspaceFolders([workspace.workspaceRoot]);
});

afterEach(async () => {
  for (const disposable of disposables.splice(0)) {
    disposable.dispose();
  }
  vi.unstubAllEnvs();
  await workspace.cleanup();
});

function activateExtension(): void {
  const context = {
    subscriptions: disposables,
    extensionPath: workspace.workspaceRoot,
    extensionUri: vscode.Uri.file(workspace.workspaceRoot),
  } as unknown as vscode.ExtensionContext;
  activate(context);
}

function emptyState(overrides: Partial<ViewState> = {}): ViewState {
  return {
    sessions: [],
    kind: "change",
    panel: "step",
    mode: "file",
    stepNumber: 0,
    stepCount: 0,
    breadcrumbs: [],
    chapterChildren: [],
    inlineDiff: [],
    steps: [],
    groups: [],
    graph: EMPTY_GRAPH,
    stale: false,
    relocated: false,
    canShowDiff: false,
    degradedBaseline: false,
    uncoveredHunks: [],
    uncoveredFiles: [],
    excludedChanges: [],
    branchInfo: EMPTY_BRANCH_INFO,
    preferredAgent: "auto",
    reasoningEffort: "default",
    languagePreference: "auto",
    availableAgents: [],
    setupStatus: UNKNOWN_SETUP_STATUS,
    generation: { running: false },
    ask: { running: false },
    threads: {},
    ...overrides,
  };
}

function summary(id: string, position: number, active: boolean): StepSummary {
  return {
    id,
    position,
    title: `Step ${id}`,
    path: "src/lib.rs",
    startLine: position * 10,
    conceptual: false,
    changeKind: "modify",
    hasDiff: false,
    flowAfter: [],
    depth: 0,
    hasChildren: false,
    expanded: false,
    active,
    messageCount: 0,
    reviewState: "unread",
  };
}

describe("activate", () => {
  it("records the trigger for the companion, and again when it changes", async () => {
    const settings = path.join(workspace.dataDirectory, "settings.json");
    activateExtension();
    await vi.waitFor(async () => {
      expect(JSON.parse(await fs.readFile(settings, "utf8"))).toEqual({ trigger: "manual" });
    });

    mockState.configuration.set("agentCodeWalk.trigger", "auto");
    fireConfigurationChange("agentCodeWalk.trigger");
    await vi.waitFor(async () => {
      expect(JSON.parse(await fs.readFile(settings, "utf8"))).toEqual({ trigger: "auto" });
    });

    mockState.configuration.set("agentCodeWalk.preferredAgent", "antigravity");
    fireConfigurationChange("agentCodeWalk.preferredAgent");

    mockState.configuration.set("agentCodeWalk.reasoningEffort", "high");
    fireConfigurationChange("agentCodeWalk.reasoningEffort");

    mockState.configuration.set("agentCodeWalk.language", "zh-CN");
    fireConfigurationChange("agentCodeWalk.language");
  });

  it("ignores a change to an unrelated setting", async () => {
    const settings = path.join(workspace.dataDirectory, "settings.json");
    activateExtension();
    await vi.waitFor(async () => {
      expect(JSON.parse(await fs.readFile(settings, "utf8"))).toEqual({ trigger: "manual" });
    });

    mockState.configuration.set("agentCodeWalk.trigger", "auto");
    fireConfigurationChange("agentCodeWalk.initialDepth");

    expect(JSON.parse(await fs.readFile(settings, "utf8"))).toEqual({ trigger: "manual" });
  });

  it("registers every command the manifest contributes", () => {
    activateExtension();

    for (const identifier of [
      "agentCodeWalk.setup",
      "agentCodeWalk.openLatest",
      "agentCodeWalk.explainBranch",
      "agentCodeWalk.explainBranchWithBase",
      "agentCodeWalk.explainTopic",
      "agentCodeWalk.cancelGeneration",
      "agentCodeWalk.showOverview",
      "agentCodeWalk.askStep",
      "agentCodeWalk.askSelection",
      "agentCodeWalk.copyReviewSummary",
      "agentCodeWalk.previous",
      "agentCodeWalk.next",
      "agentCodeWalk.switchMode",
      "agentCodeWalk.jumpToStep",
      "agentCodeWalk.showDiff",
      "agentCodeWalk.goToStep",
      "agentCodeWalk.showStepDiff",
      "agentCodeWalk.diagnose",
      "agentCodeWalk.delete",
      "agentCodeWalk.uninstall",
    ]) {
      expect(mockState.registeredCommands.has(identifier), identifier).toBe(true);
    }
  });

  it("registers the view, the lenses, and a status bar entry", () => {
    activateExtension();

    expect(mockState.webviewProviders.has("agentCodeWalk.walkthrough")).toBe(true);
    expect(mockState.codeLensProviders).toHaveLength(1);
    expect(mockState.statusBarItems).toHaveLength(1);
    expect(mockState.statusBarItems[0]?.command).toBe("agentCodeWalk.jumpToStep");
  });

  it("rejects a step command called without an identifier", async () => {
    activateExtension();
    const handler = mockState.registeredCommands.get("agentCodeWalk.goToStep");
    await expect(handler?.(undefined)).rejects.toThrow(/requires a step identifier/u);
  });

  it("keeps every registration disposable", () => {
    activateExtension();
    expect(disposables.length).toBeGreaterThan(10);
    expect(() => {
      for (const disposable of disposables.splice(0)) {
        disposable.dispose();
      }
    }).not.toThrow();
  });
});

describe("activated commands", () => {
  async function publishSession(identifier: string): Promise<void> {
    await writeWorkspaceFile(workspace.workspaceRoot, "src/lib.rs", "fn ready() {}\n");
    await writeSession(
      workspace.dataDirectory,
      workspace.workspaceRoot,
      buildWalkthrough(
        workspace.workspaceRoot,
        [
          buildStep({
            id: "ready",
            path: "src/lib.rs",
            startLine: 1,
            endLine: 1,
            text: "fn ready() {}",
          }),
        ],
        { id: identifier },
      ),
    );
  }

  it("opens the newest walkthrough and focuses the view", async () => {
    await publishSession("session-1");
    activateExtension();

    await mockState.registeredCommands.get("agentCodeWalk.openLatest")?.();

    expect(mockState.executedCommands.map((entry) => entry.command)).toContain(
      "agentCodeWalk.walkthrough.focus",
    );
    expect(mockState.visibleTextEditors).toHaveLength(1);
  });

  it("publishes a context key so the keybindings only apply with a walkthrough", async () => {
    await publishSession("session-1");
    activateExtension();
    await mockState.registeredCommands.get("agentCodeWalk.openLatest")?.();

    const contexts = mockState.executedCommands.filter((entry) => entry.command === "setContext");
    expect(contexts.at(-1)?.args).toEqual(["agentCodeWalk.hasSession", true]);
  });

  it("keeps the session when a deletion is declined", async () => {
    await publishSession("session-1");
    activateExtension();
    await mockState.registeredCommands.get("agentCodeWalk.openLatest")?.();
    mockState.warningResponses.push(undefined);

    await mockState.registeredCommands.get("agentCodeWalk.delete")?.();

    await mockState.registeredCommands.get("agentCodeWalk.openLatest")?.();
    expect(mockState.visibleTextEditors).toHaveLength(1);
  });

  it("steps forward and back through the registered commands", async () => {
    await publishSession("session-1");
    activateExtension();
    await mockState.registeredCommands.get("agentCodeWalk.openLatest")?.();

    await expect(
      mockState.registeredCommands.get("agentCodeWalk.next")?.(),
    ).resolves.not.toThrow();
    await expect(
      mockState.registeredCommands.get("agentCodeWalk.previous")?.(),
    ).resolves.not.toThrow();
    await expect(
      mockState.registeredCommands.get("agentCodeWalk.switchMode")?.(),
    ).resolves.not.toThrow();
  });

  it("offers to open a walkthrough published while the editor is running", async () => {
    activateExtension();
    await vi.waitFor(() => {
      expect(mockState.executedCommands.some((entry) => entry.command === "setContext")).toBe(true);
    });

    await publishSession("session-published");
    await vi.waitFor(
      () => {
        expect(mockState.shownMessages.join("\n")).toContain("is ready with 1 step(s)");
      },
      { timeout: 8_000 },
    );
  }, 12_000);

  it("says an explanation is ready rather than a change", async () => {
    activateExtension();
    await vi.waitFor(() => {
      expect(mockState.executedCommands.some((entry) => entry.command === "setContext")).toBe(true);
    });

    await writeWorkspaceFile(workspace.workspaceRoot, "src/lib.rs", "fn ready() {}\n");
    await writeSession(
      workspace.dataDirectory,
      workspace.workspaceRoot,
      buildWalkthrough(
        workspace.workspaceRoot,
        [
          buildStep({
            id: "ready",
            path: "src/lib.rs",
            startLine: 1,
            endLine: 1,
            text: "fn ready() {}",
            changeKind: "context",
          }),
        ],
        { id: "explained", kind: "explanation", title: "How readiness is decided" },
      ),
    );

    await vi.waitFor(
      () => {
        expect(mockState.shownMessages.join("\n")).toContain(
          "an explanation of “How readiness is decided” is ready",
        );
      },
      { timeout: 8_000 },
    );
  }, 12_000);

  it("stays quiet when notifications are turned off", async () => {
    setConfiguration("agentCodeWalk.notifyOnPublish", false);
    activateExtension();
    await vi.waitFor(() => {
      expect(mockState.executedCommands.some((entry) => entry.command === "setContext")).toBe(true);
    });

    await publishSession("session-published");
    await vi.waitFor(() => {
      expect(mockState.registeredCommands.size).toBeGreaterThan(0);
    });
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(mockState.shownMessages.join("\n")).not.toContain("is ready with");
  }, 12_000);
});

describe("updateStatusBar", () => {
  it("stays out of the way when nothing is playing", () => {
    const item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
    updateStatusBar(item, emptyState());
    expect(mockState.statusBarItems[0]?.visible).toBe(false);
  });

  it("shows the position within the walkthrough", () => {
    const item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
    updateStatusBar(item, emptyState({ stepNumber: 3, stepCount: 12 }));
    expect(mockState.statusBarItems[0]?.text).toBe("$(list-ordered) CodeWalk 3/12");
    expect(mockState.statusBarItems[0]?.visible).toBe(true);
  });
});

describe("jumpToStep", () => {
  function stubPlayer(state: ViewState): { player: WalkthroughPlayer; selected: string[] } {
    const selected: string[] = [];
    const player = {
      getState: () => state,
      selectStep: (stepId: string) => {
        selected.push(stepId);
        return Promise.resolve();
      },
    } as unknown as WalkthroughPlayer;
    return { player, selected };
  }

  it("says so when there is nothing to jump to", async () => {
    const { player, selected } = stubPlayer(emptyState());
    await jumpToStep(player);
    expect(mockState.shownMessages.at(-1)).toContain("no active Agent CodeWalk walkthrough");
    expect(selected).toEqual([]);
  });

  it("offers every step and marks the current one", async () => {
    const state = emptyState({
      title: "Add readiness helper",
      steps: [summary("a", 1, false), summary("b", 2, true)],
      stepNumber: 2,
      stepCount: 2,
    });
    const { player, selected } = stubPlayer(state);
    mockState.quickPickResponses.push({ stepId: "a" });

    await jumpToStep(player);

    const offered = mockState.quickPickRequests[0] as {
      label: string;
      description: string;
      detail?: string;
    }[];
    expect(offered.map((item) => item.label)).toEqual(["1. Step a", "2. Step b"]);
    expect(offered[0]?.description).toBe("src/lib.rs:10");
    expect(offered[1]?.detail).toBe("Current step");
    expect(selected).toEqual(["a"]);
  });

  it("does nothing when the picker is dismissed", async () => {
    const { player, selected } = stubPlayer(emptyState({ steps: [summary("a", 1, true)] }));
    mockState.quickPickResponses.push(undefined);
    await jumpToStep(player);
    expect(selected).toEqual([]);
  });
});

describe("branch and Q&A commands", () => {
  it("explains a branch with chosen base and style", async () => {
    const calls: unknown[] = [];
    const player = {
      refreshBranchInfo: () =>
        Promise.resolve({
          isGitRepo: true,
          branch: "feat/demo",
          defaultBaseRef: "main",
          baseCandidates: ["main", "HEAD"],
          dirtyFileCount: 1,
        }),
      explainCurrentBranch: (options: unknown) => {
        calls.push(options);
        return Promise.resolve();
      },
    } as unknown as WalkthroughPlayer;
    const output = vscode.window.createOutputChannel("test", { log: true });

    mockState.quickPickResponses.push(
      { label: "feat/demo vs main", baseRef: "main", includeWorkingTree: true },
      { label: "Deep review", style: "review" },
    );
    await explainBranchWithBase(player, output);
    expect(calls).toEqual([{ baseRef: "main", includeWorkingTree: true, style: "review" }]);
  });

  it("handles non-Git repos, cancellations, and custom refs in both languages", async () => {
    const calls: unknown[] = [];
    const nonGitPlayer = {
      refreshBranchInfo: () => Promise.resolve(EMPTY_BRANCH_INFO),
      explainCurrentBranch: () => Promise.resolve(),
    } as unknown as WalkthroughPlayer;
    const output = vscode.window.createOutputChannel("test", { log: true });

    await explainBranchWithBase(nonGitPlayer, output);
    expect(mockState.shownMessages.at(-1)).toContain("Git repository");

    mockState.language = "zh-cn";
    const gitPlayer = {
      refreshBranchInfo: () =>
        Promise.resolve({
          isGitRepo: true,
          branch: "feat/demo",
          defaultBaseRef: "main",
          baseCandidates: ["main", "HEAD"],
          dirtyFileCount: 0,
        }),
      explainCurrentBranch: (options: unknown) => {
        calls.push(options);
        return Promise.resolve();
      },
    } as unknown as WalkthroughPlayer;

    // Dismiss base picker
    mockState.quickPickResponses.push(undefined);
    await explainBranchWithBase(gitPlayer, output);

    // Invalid custom ref in Chinese
    mockState.quickPickResponses.push({ label: "Custom", includeWorkingTree: true, custom: true });
    mockState.inputBoxResponses.push("--evil");
    await explainBranchWithBase(gitPlayer, output);
    expect(mockState.shownMessages.at(-1)).toContain("无效的 Git ref");

    // Empty custom ref
    mockState.quickPickResponses.push({ label: "Custom", includeWorkingTree: true, custom: true });
    mockState.inputBoxResponses.push("   ");
    await explainBranchWithBase(gitPlayer, output);

    // Dismiss style picker
    mockState.quickPickResponses.push(
      { label: "Custom", includeWorkingTree: true, custom: true },
      undefined,
    );
    mockState.inputBoxResponses.push("origin/main");
    await explainBranchWithBase(gitPlayer, output);

    // Valid custom ref + onboarding style in Chinese
    mockState.quickPickResponses.push(
      { label: "Custom", includeWorkingTree: false, custom: true },
      { label: "新人导读", style: "onboarding" },
    );
    mockState.inputBoxResponses.push("origin/main");
    await explainBranchWithBase(gitPlayer, output);
    expect(calls).toEqual([
      { baseRef: "origin/main", includeWorkingTree: false, style: "onboarding" },
    ]);
  });

  it("asks about the active editor selection and handles missing session or editor", async () => {
    const asked: unknown[] = [];
    const focused: unknown[] = [];
    const output = vscode.window.createOutputChannel("test", { log: true });

    const emptyPlayer = {
      getState: () => emptyState(),
      askQuestion: () => Promise.resolve(),
      focusAsk: () => Promise.resolve(),
    } as unknown as WalkthroughPlayer;
    await askAboutSelection(emptyPlayer, output);
    expect(mockState.shownMessages.at(-1)).toContain("no active Agent CodeWalk walkthrough");

    const player = {
      getState: () =>
        emptyState({
          stepCount: 1,
          stepNumber: 1,
          panel: "step",
          step: buildStep({ id: "s1", path: "src/lib.rs", startLine: 1, endLine: 2, text: "a\nb" }),
        }),
      askQuestion: (...args: unknown[]) => {
        asked.push(args);
        return Promise.resolve();
      },
      focusAsk: (id: string) => {
        focused.push(id);
        return Promise.resolve();
      },
    } as unknown as WalkthroughPlayer;

    // No active editor falls back to focusing the ask box
    await askAboutSelection(player, output);
    expect(focused).toEqual(["s1"]);

    await writeWorkspaceFile(workspace.workspaceRoot, "src/lib.rs", "fn alpha() {}\nfn beta() {}\n");
    const doc = await vscode.workspace.openTextDocument(
      vscode.Uri.file(path.join(workspace.workspaceRoot, "src/lib.rs")),
    );
    const editor = await vscode.window.showTextDocument(doc);
    editor.selection = new vscode.Selection(0, 0, 1, 5);

    // Dismissed question input
    mockState.inputBoxResponses.push(undefined);
    await askAboutSelection(player, output);
    expect(asked).toHaveLength(0);

    // Submitted question in Chinese
    mockState.language = "zh-cn";
    mockState.inputBoxResponses.push("Why two functions?");
    await askAboutSelection(player, output);
    expect(asked).toHaveLength(1);
    expect(asked[0]).toEqual([
      "s1",
      "Why two functions?",
      { selectionPath: "src/lib.rs", selectionRange: "1-2", selectionCode: "fn alpha() {}\nfn beta() {}" },
    ]);
  });

  it("copies exported review markdown and handles empty sessions in both languages", async () => {
    const emptyPlayer = { exportReviewMarkdown: () => undefined } as unknown as WalkthroughPlayer;
    await copyReviewSummary(emptyPlayer);
    expect(mockState.clipboardText).toBe("");

    const player = { exportReviewMarkdown: () => "# Review\n" } as unknown as WalkthroughPlayer;
    await copyReviewSummary(player);
    expect(mockState.clipboardText).toBe("# Review\n");

    mockState.language = "zh-cn";
    await copyReviewSummary(player);
    expect(mockState.shownMessages.at(-1)).toContain("剪贴板");
  });

  it("announces branch walkthroughs and executes overview/cancel/askStep commands", async () => {
    activateExtension();
    await vi.waitFor(() => {
      expect(mockState.executedCommands.some((entry) => entry.command === "setContext")).toBe(true);
    });
    await writeWorkspaceFile(workspace.workspaceRoot, "src/lib.rs", "fn ready() {}\n");
    await writeSession(
      workspace.dataDirectory,
      workspace.workspaceRoot,
      buildWalkthrough(
        workspace.workspaceRoot,
        [
          buildStep({
            id: "ready",
            path: "src/lib.rs",
            startLine: 1,
            endLine: 1,
            text: "fn ready() {}",
          }),
        ],
        { id: "branch-announced", kind: "branch", title: "Branch overview" },
      ),
    );
    await vi.waitFor(
      () => {
        expect(mockState.shownMessages.join("\n")).toContain(
          "branch walkthrough “Branch overview” is ready",
        );
      },
      { timeout: 8_000 },
    );

    await mockState.registeredCommands.get("agentCodeWalk.showOverview")?.();
    await mockState.registeredCommands.get("agentCodeWalk.askStep")?.("ready");
    mockState.registeredCommands.get("agentCodeWalk.cancelGeneration")?.();
  }, 12_000);

  it("prompts for a codebase or module topic in both languages", async () => {
    const topics: string[] = [];
    const player = {
      explainTopic: (topic: string) => {
        topics.push(topic);
        return Promise.resolve();
      },
    } as unknown as WalkthroughPlayer;
    const output = vscode.window.createOutputChannel("test", { log: true });

    // Dismissed and blank inputs are ignored
    mockState.inputBoxResponses.push(undefined, "   ");
    await explainTopicPrompt(player, output);
    await explainTopicPrompt(player, output);
    expect(topics).toEqual([]);

    // English submission
    mockState.inputBoxResponses.push("  Explain the overall request lifecycle  ");
    await explainTopicPrompt(player, output);
    expect(topics).toEqual(["Explain the overall request lifecycle"]);

    // Chinese submission
    mockState.language = "zh-cn";
    mockState.inputBoxResponses.push("讲解 KV cache slab 分配流程");
    await explainTopicPrompt(player, output);
    expect(topics).toEqual([
      "Explain the overall request lifecycle",
      "讲解 KV cache slab 分配流程",
    ]);
  });

  it("lets the user pick new commits or recent commits to explain standalone", async () => {
    const calls: unknown[] = [];
    const output = vscode.window.createOutputChannel("test", { log: true });

    const nonGitPlayer = {
      refreshBranchInfo: () => Promise.resolve(EMPTY_BRANCH_INFO),
    } as unknown as WalkthroughPlayer;
    await explainCommitsPrompt(nonGitPlayer, output);
    expect(mockState.shownMessages.at(-1)).toContain("Git repository");

    const singleRootPlayer = {
      refreshBranchInfo: () =>
        Promise.resolve({
          isGitRepo: true,
          branch: "main",
          baseCandidates: ["HEAD"],
          dirtyFileCount: 0,
        }),
      listRecentCommits: () =>
        Promise.resolve([
          {
            fullSha: "1111111111111111111111111111111111111111",
            sha: "1111111",
            subject: "initial",
            hasParent: false,
          },
        ]),
      getState: () => emptyState(),
    } as unknown as WalkthroughPlayer;
    await explainCommitsPrompt(singleRootPlayer, output);
    expect(mockState.shownMessages.at(-1)).toContain("no comparable commits");

    mockState.language = "zh-cn";
    const commitPlayer = {
      refreshBranchInfo: () =>
        Promise.resolve({
          isGitRepo: true,
          branch: "feat/env",
          baseCandidates: ["main", "HEAD~1", "HEAD"],
          dirtyFileCount: 2,
        }),
      listRecentCommits: () =>
        Promise.resolve([
          {
            fullSha: "4444444444444444444444444444444444444444",
            sha: "4444444",
            subject: "fix: cancel stuck env op",
            hasParent: true,
          },
          {
            fullSha: "3333333333333333333333333333333333333333",
            sha: "3333333",
            subject: "feat: explicit env state",
            hasParent: true,
          },
          {
            fullSha: "2222222222222222222222222222222222222222",
            sha: "2222222",
            subject: "refactor: unify slot cleanup",
            hasParent: true,
          },
          {
            fullSha: "1111111111111111111111111111111111111111",
            sha: "1111111",
            subject: "feat: fork staging",
            hasParent: true,
          },
        ]),
      getState: () =>
        emptyState({
          updateAvailable: {
            walkthroughId: "wt-1",
            previousHeadCommit: "2222222222222222222222222222222222222222",
            currentHeadCommit: "4444444444444444444444444444444444444444",
            newCommitCount: 2,
            commits: [{ sha: "4444444", subject: "fix: cancel stuck env op" }],
            rebased: false,
            dirtyFileCount: 2,
          },
        }),
      explainNewCommits: (baseRef: string, includeWorkingTree: boolean) => {
        calls.push({ baseRef, includeWorkingTree });
        return Promise.resolve();
      },
    } as unknown as WalkthroughPlayer;

    // Pick the first item ("仅讲解上次讲解之后的 2 个新提交")
    mockState.quickPickResponses.push({
      label: "仅讲解上次讲解之后的 2 个新提交",
      baseRef: "2222222222222222222222222222222222222222",
      includeWorkingTree: false,
    });
    await explainCommitsPrompt(commitPlayer, output);
    expect(calls).toEqual([
      { baseRef: "2222222222222222222222222222222222222222", includeWorkingTree: false },
    ]);
  });

  it("prompts first-time users once on startup and respects setup, sidebar, and dismiss choices", async () => {
    const store = new Map<string, unknown>();
    const globalState: Pick<vscode.Memento, "get" | "update"> = {
      get: <T>(key: string, defaultValue?: T): T =>
        (store.has(key) ? store.get(key) : defaultValue) as T,
      update: (key: string, value: unknown): Thenable<void> => {
        store.set(key, value);
        return Promise.resolve();
      },
    };
    const output = vscode.window.createOutputChannel("test", { log: true });

    let setupCalls = 0;
    let refreshCalls = 0;
    let statusResult = {
      installed: false,
      configuredAgents: [] as const,
      unconfiguredAgents: ["antigravity", "claude-code"] as ("antigravity" | "claude-code")[],
    };
    const installerStub = {
      status: () => Promise.resolve(statusResult),
      setup: () => {
        setupCalls += 1;
        return Promise.resolve(true);
      },
    };
    const playerStub = {
      refreshSetupStatus: () => {
        refreshCalls += 1;
        return Promise.resolve(statusResult);
      },
    };

    // Skips when already installed or when autoUpgrade status is not "not-installed"
    await promptFirstTimeSetup({ globalState }, installerStub, playerStub, output, "up-to-date");
    expect(mockState.shownMessages).toHaveLength(0);

    await promptFirstTimeSetup({}, installerStub, playerStub, output, "not-installed");
    expect(mockState.shownMessages).toHaveLength(0);

    statusResult = { installed: true, configuredAgents: [], unconfiguredAgents: [] };
    await promptFirstTimeSetup({ globalState }, installerStub, playerStub, output, "not-installed");
    expect(mockState.shownMessages).toHaveLength(0);

    // 1. English with detected agents -> "Set up now" runs setup, refreshes status, reveals sidebar
    statusResult = {
      installed: false,
      configuredAgents: [],
      unconfiguredAgents: ["antigravity", "claude-code"],
    };
    mockState.informationResponses.push("Set up now");
    await promptFirstTimeSetup({ globalState }, installerStub, playerStub, output, "not-installed");
    expect(mockState.shownMessages.at(-1)).toContain("Antigravity, Claude Code");
    expect(setupCalls).toBe(1);
    expect(refreshCalls).toBe(1);
    expect(mockState.executedCommands.map((entry) => entry.command)).toContain(
      "agentCodeWalk.walkthrough.focus",
    );

    // 2. English with no detected agents -> "Open sidebar" reveals sidebar without calling setup
    statusResult = { installed: false, configuredAgents: [], unconfiguredAgents: [] };
    mockState.informationResponses.push("Open sidebar");
    await promptFirstTimeSetup({ globalState }, installerStub, playerStub, output, "not-installed");
    expect(mockState.shownMessages.at(-1)).toContain("MCP server");
    expect(setupCalls).toBe(1);

    // 3. Chinese with no detected agents -> dismissed without saving flag
    mockState.language = "zh-cn";
    mockState.informationResponses.push(undefined);
    await promptFirstTimeSetup({ globalState }, installerStub, playerStub, output, "not-installed");
    expect(mockState.shownMessages.at(-1)).toContain("首次使用需完成一次本地 Agent 集成配置");
    expect(store.get(SETUP_PROMPT_DISMISSED_KEY)).toBeUndefined();

    // 4. Chinese with detected agents -> "不再提示" persists dismissed state and silences future prompts
    statusResult = { installed: false, configuredAgents: [], unconfiguredAgents: ["antigravity"] };
    mockState.informationResponses.push("不再提示");
    await promptFirstTimeSetup({ globalState }, installerStub, playerStub, output, "not-installed");
    expect(mockState.shownMessages.at(-1)).toContain("已检测到：Antigravity");
    expect(store.get(SETUP_PROMPT_DISMISSED_KEY)).toBe(true);

    const countAfterDismiss = mockState.shownMessages.length;
    await promptFirstTimeSetup({ globalState }, installerStub, playerStub, output, "not-installed");
    expect(mockState.shownMessages).toHaveLength(countAfterDismiss);
  });
});
