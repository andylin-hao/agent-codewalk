import { Script } from "node:vm";

import { beforeEach, describe, expect, it, vi } from "vitest";
import * as vscode from "vscode";

import { messagesFor } from "./i18n.js";
import type { WalkthroughPlayer } from "./player.js";
import type { ViewState } from "./types.js";
import { WalkthroughViewProvider, html, nonceValue, parseMessage } from "./webview.js";
import { mockState, resetVscodeMock } from "./test/vscode-mock.js";

describe("parseMessage", () => {
  it.each([
    ["ready"],
    ["next"],
    ["previous"],
    ["refresh"],
    ["setup"],
    ["delete"],
    ["showDiff"],
    ["explainBranch"],
    ["explainBranchWithBase"],
    ["cancelGeneration"],
    ["showOverview"],
    ["startReading"],
    ["returnToStep"],
    ["copySummary"],
    ["cancelAsk"],
  ])("accepts the %s command", (type) => {
    expect(parseMessage({ type })).toEqual({ type });
  });

  it("accepts openFile, ask, togglePin, and toggleFlag messages", () => {
    expect(parseMessage({ type: "openFile", path: "src/a.ts", startLine: 10, endLine: 14 })).toEqual({
      type: "openFile",
      path: "src/a.ts",
      startLine: 10,
      endLine: 14,
    });
    expect(parseMessage({ type: "ask", targetId: "s1", question: "Why?" })).toEqual({
      type: "ask",
      targetId: "s1",
      question: "Why?",
    });
    expect(parseMessage({ type: "togglePin", targetId: "s1", messageId: "m1" })).toEqual({
      type: "togglePin",
      targetId: "s1",
      messageId: "m1",
    });
    expect(parseMessage({ type: "toggleFlag", targetId: "s1" })).toEqual({
      type: "toggleFlag",
      targetId: "s1",
    });
  });

  it("accepts a session selection", () => {
    expect(parseMessage({ type: "select", sessionId: "abc" })).toEqual({
      type: "select",
      sessionId: "abc",
    });
  });

  it("accepts a topic explanation request", () => {
    expect(parseMessage({ type: "explainTopic", topic: "Overall flow" })).toEqual({
      type: "explainTopic",
      topic: "Overall flow",
    });
  });

  it("accepts a step selection", () => {
    expect(parseMessage({ type: "selectStep", stepId: "step-1" })).toEqual({
      type: "selectStep",
      stepId: "step-1",
    });
  });

  it("accepts an activation", () => {
    expect(parseMessage({ type: "activateStep", stepId: "step-1" })).toEqual({
      type: "activateStep",
      stepId: "step-1",
    });
  });

  it.each([["auto"], ["zh-CN"], ["en"]])("accepts language preference %s", (language) => {
    expect(parseMessage({ type: "setLanguage", language })).toEqual({
      type: "setLanguage",
      language,
    });
  });

  it.each([["file"], ["graph"]])("accepts the %s view", (mode) => {
    expect(parseMessage({ type: "setMode", mode })).toEqual({ type: "setMode", mode });
  });

  it.each([["default"], ["low"], ["medium"], ["high"], ["xhigh"], ["max"]])(
    "accepts reasoning effort %s",
    (effort) => {
      expect(parseMessage({ type: "setReasoningEffort", effort })).toEqual({
        type: "setReasoningEffort",
        effort,
      });
    },
  );

  it.each([["auto"], ["claude-code"], ["codex"], ["opencode"], ["antigravity"]])(
    "accepts preferred agent %s",
    (agent) => {
      expect(parseMessage({ type: "setPreferredAgent", agent })).toEqual({
        type: "setPreferredAgent",
        agent,
      });
    },
  );

  it.each([
    ["a string", "next"],
    ["null", null],
    ["an array", ["next"]],
    ["an object without a type", {}],
  ])("rejects %s", (_name, value) => {
    expect(() => parseMessage(value)).toThrow(/Invalid Agent CodeWalk webview message/u);
  });

  it.each([
    ["an unknown command", { type: "explode" }],
    ["a selection without an identifier", { type: "select" }],
    ["a selection with an empty identifier", { type: "select", sessionId: "" }],
    ["a step selection with a numeric identifier", { type: "selectStep", stepId: 7 }],
    ["an unsupported view", { type: "setMode", mode: "random" }],
    ["the retired flow view", { type: "setMode", mode: "flow" }],
    ["a toggle without an identifier", { type: "toggleStep" }],
    ["an unsupported preferred agent", { type: "setPreferredAgent", agent: "gemini" }],
    ["an unsupported reasoning effort", { type: "setReasoningEffort", effort: "turbo" }],
    ["an unsupported language preference", { type: "setLanguage", language: "fr" }],
    ["a topic explanation without text", { type: "explainTopic" }],
    ["a topic explanation with empty text", { type: "explainTopic", topic: "" }],
  ])("rejects %s", (_name, value) => {
    expect(() => parseMessage(value)).toThrow(/Unsupported Agent CodeWalk webview message/u);
  });
});

describe("nonceValue", () => {
  it("produces a fresh unpredictable value each time", () => {
    const values = new Set(Array.from({ length: 50 }, () => nonceValue()));
    expect(values.size).toBe(50);
    for (const value of values) {
      expect(value).toMatch(/^[A-Za-z0-9_-]{32}$/u);
    }
  });
});

interface FakeView {
  readonly posted: unknown[];
  readonly received: ((message: unknown) => void)[];
  html: string;
  options: unknown;
  /** Fires the disposal listeners, as VS Code does when a container closes. */
  readonly dispose: () => void;
  readonly view: vscode.WebviewView;
}

function createFakeView(): FakeView {
  const posted: unknown[] = [];
  const received: ((message: unknown) => void)[] = [];
  const disposed: (() => void)[] = [];
  const view = {
    onDidDispose: (listener: () => void) => {
      disposed.push(listener);
      return { dispose: () => undefined };
    },
    webview: {
      set options(value: unknown) {
        fake.options = value;
      },
      set html(value: string) {
        fake.html = value;
      },
      onDidReceiveMessage: (listener: (message: unknown) => void) => {
        received.push(listener);
        return { dispose: () => undefined };
      },
      postMessage: (message: unknown) => {
        posted.push(message);
        return Promise.resolve(true);
      },
    },
  };
  const fake: FakeView = {
    posted,
    received,
    html: "",
    options: undefined,
    dispose: () => {
      for (const listener of disposed) {
        listener();
      }
    },
    view: view as unknown as vscode.WebviewView,
  };
  return fake;
}

/** Records the navigation a webview message triggers. */
function createPlayerStub(): {
  player: WalkthroughPlayer;
  calls: string[];
  emitter: vscode.EventEmitter<ViewState>;
} {
  const calls: string[] = [];
  const emitter = new vscode.EventEmitter<ViewState>();
  const player = {
    onDidChangeState: emitter.event,
    getState: () => ({ stepCount: 0, mode: "file" }) as ViewState,
    next: () => record("next"),
    previous: () => record("previous"),
    refresh: () => record("refresh"),
    refreshBranchInfo: () => record("refreshBranchInfo"),
    refreshAvailableAgents: () => record("refreshAvailableAgents"),
    refreshSetupStatus: () => record("refreshSetupStatus"),
    select: (id: string) => record(`select:${id}`),
    selectStep: (id: string) => record(`selectStep:${id}`),
    toggleStep: (id: string) => record(`toggleStep:${id}`),
    activateStep: (id: string) => record(`activateStep:${id}`),
    setMode: (mode: string) => record(`setMode:${mode}`),
    setPreferredAgent: (agent: string) => record(`setPreferredAgent:${agent}`),
    setReasoningEffort: (effort: string) => record(`setReasoningEffort:${effort}`),
    setLanguagePreference: (language: string) => record(`setLanguage:${language}`),
    showDiff: () => record("showDiff"),
    showOverview: () => record("showOverview"),
    startReading: () => record("startReading"),
    returnToCurrentStep: () => record("returnToStep"),
    explainCurrentBranch: () => record("explainBranch"),
    explainNewCommits: () => record("explainNewCommits"),
    explainTopic: (topic: string) => record(`explainTopic:${topic}`),
    updateActiveWalkthrough: () => record("updateWalkthrough"),
    cancelGeneration: () => {
      calls.push("cancelGeneration");
    },
    openFileAt: (filePath: string, start: number) => record(`openFile:${filePath}:${String(start)}`),
    askQuestion: (targetId: string, question: string) => record(`ask:${targetId}:${question}`),
    cancelAsk: () => {
      calls.push("cancelAsk");
    },
    togglePin: (targetId: string, messageId: string) => record(`pin:${targetId}:${messageId}`),
    toggleFlagQuestion: (targetId: string) => record(`flag:${targetId}`),
  } as unknown as WalkthroughPlayer;
  function record(value: string): Promise<void> {
    calls.push(value);
    return Promise.resolve();
  }
  return { player, calls, emitter };
}

describe("WalkthroughViewProvider", () => {
  beforeEach(() => {
    resetVscodeMock();
  });

  it("keeps both entry points on the same step", () => {
    // The Secondary Side Bar and the Activity Bar share one provider, so a state change
    // has to reach every open view or the two would show different steps.
    const { player, emitter } = createPlayerStub();
    const provider = new WalkthroughViewProvider(vscode.Uri.file("/extension"), player);
    const secondary = createFakeView();
    const primary = createFakeView();

    provider.resolveWebviewView(secondary.view);
    provider.resolveWebviewView(primary.view);
    emitter.fire({ stepCount: 1, mode: "graph" } as ViewState);

    expect(secondary.posted).toHaveLength(2);
    expect(primary.posted).toHaveLength(2);
    provider.dispose();
  });

  it("stops posting into a view that was closed", () => {
    const { player, emitter } = createPlayerStub();
    const provider = new WalkthroughViewProvider(vscode.Uri.file("/extension"), player);
    const closed = createFakeView();
    const open = createFakeView();

    provider.resolveWebviewView(closed.view);
    provider.resolveWebviewView(open.view);
    closed.dispose();
    emitter.fire({ stepCount: 1, mode: "graph" } as ViewState);

    expect(closed.posted).toHaveLength(1);
    expect(open.posted).toHaveLength(2);
    provider.dispose();
  });

  it("renders the page and sends the current state on first resolve", () => {
    const { player } = createPlayerStub();
    const provider = new WalkthroughViewProvider(vscode.Uri.file("/extension"), player);
    const fake = createFakeView();

    provider.resolveWebviewView(fake.view);

    expect(fake.html).toContain("Explain current branch");
    expect(fake.options).toMatchObject({ enableScripts: true });
    expect(fake.posted).toHaveLength(1);
    provider.dispose();
  });

  it.each([
    [{ type: "next" }, ["next"]],
    [{ type: "previous" }, ["previous"]],
    [
      { type: "refresh" },
      ["refresh", "refreshBranchInfo", "refreshAvailableAgents", "refreshSetupStatus"],
    ],
    [{ type: "showDiff" }, ["showDiff"]],
    [{ type: "showOverview" }, ["showOverview"]],
    [{ type: "startReading" }, ["startReading"]],
    [{ type: "returnToStep" }, ["returnToStep"]],
    [{ type: "explainBranch" }, ["explainBranch"]],
    [{ type: "explainNewCommits" }, ["explainNewCommits"]],
    [{ type: "explainTopic", topic: "scheduler flow" }, ["explainTopic:scheduler flow"]],
    [{ type: "updateWalkthrough" }, ["updateWalkthrough"]],
    [{ type: "cancelGeneration" }, ["cancelGeneration"]],
    [{ type: "cancelAsk" }, ["cancelAsk"]],
    [{ type: "select", sessionId: "s1" }, ["select:s1"]],
    [{ type: "selectStep", stepId: "step" }, ["selectStep:step"]],
    [{ type: "toggleStep", stepId: "step" }, ["toggleStep:step"]],
    [{ type: "activateStep", stepId: "step" }, ["activateStep:step"]],
    [{ type: "setMode", mode: "graph" }, ["setMode:graph"]],
    [{ type: "setPreferredAgent", agent: "antigravity" }, ["setPreferredAgent:antigravity"]],
    [{ type: "setReasoningEffort", effort: "xhigh" }, ["setReasoningEffort:xhigh"]],
    [{ type: "setLanguage", language: "zh-CN" }, ["setLanguage:zh-CN"]],
    [{ type: "openFile", path: "src/a.ts", startLine: 5 }, ["openFile:src/a.ts:5"]],
    [{ type: "ask", targetId: "s1", question: "Why?" }, ["ask:s1:Why?"]],
    [{ type: "togglePin", targetId: "s1", messageId: "m1" }, ["pin:s1:m1"]],
    [{ type: "toggleFlag", targetId: "s1" }, ["flag:s1"]],
  ])("routes %j to the player", async (message, expected) => {
    const { player, calls } = createPlayerStub();
    const provider = new WalkthroughViewProvider(vscode.Uri.file("/extension"), player);
    const fake = createFakeView();
    provider.resolveWebviewView(fake.view);

    fake.received[0]?.(message);
    await vi.waitFor(() => {
      expect(calls).toEqual(expected);
    });
    provider.dispose();
  });

  it.each([
    [{ type: "setup" }, "agentCodeWalk.setup"],
    [{ type: "delete" }, "agentCodeWalk.delete"],
    [{ type: "explainBranchWithBase" }, "agentCodeWalk.explainBranchWithBase"],
    [{ type: "explainCommits" }, "agentCodeWalk.explainCommits"],
    [{ type: "copySummary" }, "agentCodeWalk.copyReviewSummary"],
  ])("forwards %j to its command", async (message, expected) => {
    const { player } = createPlayerStub();
    const provider = new WalkthroughViewProvider(vscode.Uri.file("/extension"), player);
    const fake = createFakeView();
    provider.resolveWebviewView(fake.view);

    fake.received[0]?.(message);
    await vi.waitFor(() => {
      expect(mockState.executedCommands.map((entry) => entry.command)).toContain(expected);
    });
    provider.dispose();
  });

  it("re-renders webview HTML immediately when language preference changes and handles ready", async () => {
    const { player, emitter } = createPlayerStub();
    const provider = new WalkthroughViewProvider(vscode.Uri.file("/extension"), player);
    const fake = createFakeView();
    provider.resolveWebviewView(fake.view);
    expect(fake.html).toContain("Explain current branch");

    emitter.fire({ stepCount: 0, mode: "graph", languagePreference: "zh-CN" } as ViewState);
    expect(fake.html).toContain("讲解当前分支");
    expect(fake.html).toContain("架构与流转图");

    const beforeReady = fake.posted.length;
    fake.received[0]?.({ type: "ready" });
    await vi.waitFor(() => {
      expect(fake.posted.length).toBeGreaterThan(beforeReady);
    });
    provider.dispose();
  });

  it("stops listening for state once disposed", () => {
    const { player } = createPlayerStub();
    const provider = new WalkthroughViewProvider(vscode.Uri.file("/extension"), player);
    const fake = createFakeView();
    provider.resolveWebviewView(fake.view);
    provider.dispose();
    expect(fake.posted).toHaveLength(1);
  });
});

describe("html", () => {
  it("locks the page down to its own nonce", () => {
    const page = html();
    const nonce = /<style nonce="([^"]+)">/u.exec(page)?.[1];
    expect(nonce).toBeDefined();
    expect(page).toContain(`script-src 'nonce-${String(nonce)}'`);
    expect(page).toContain("default-src 'none'");
    expect(page).not.toContain("unsafe-inline");
  });

  it("renders every region the state update addresses", () => {
    const page = html();
    for (const id of [
      "setup-banner",
      "setup-banner-tag",
      "setup-banner-title",
      "setup-banner-body",
      "setup-banner-action",
      "branch-bar",
      "language-select",
      "agent-select",
      "effort-select",
      "explain-branch",
      "explain-commits",
      "choose-base",
      "topic-form",
      "topic-input",
      "explain-topic",
      "topic-presets",
      "generation-box",
      "generation-elapsed",
      "generation-meta",
      "generation-log",
      "empty",
      "content",
      "title",
      "update-banner",
      "update-banner-text",
      "explain-new-commits",
      "update-walkthrough",
      "overview-panel",
      "update-summary-card",
      "update-summary-heading",
      "update-rebased-tag",
      "update-commit-range",
      "update-summary-text",
      "update-stats-chips",
      "update-commits-box",
      "overview-stats",
      "design-card",
      "overview-design-points",
      "design-more",
      "step-panel",
      "diagram-canvas",
      "diagram-hint",
      "overview-qa",
      "step-qa",
      "breadcrumbs",
      "step-bridge",
      "step-bridge-tag",
      "step-bridge-body",
      "next-preview",
      "next-preview-title",
      "next-preview-meta",
      "role-badge",
      "inline-diff-box",
      "summary",
      "bar",
      "progress-label",
      "previous",
      "next",
      "mode-file",
      "mode-graph",
      "kind",
      "step-update-badge",
      "step-title",
      "path",
      "step-visual",
      "explanation",
      "diff",
      "flow-after",
      "notices",
      "steps",
      "sessions",
    ]) {
      expect(page, `missing element: ${id}`).toContain(`id="${id}"`);
    }
  });

  it("gives a first-time reader something to do", () => {
    const page = html();
    expect(page).toContain("Explain current branch");
    expect(page).toContain("Set up agent integrations");
    expect(page).toContain("Alt+] reads on, expanding chapters as you go.");
  });

  it("renders in the editor's language", () => {
    const page = html(messagesFor("zh-cn"));
    expect(page).toContain("配置 Agent 集成");
    expect(page).toContain("第 1 步 · 首次配置");
    expect(page).toContain("一键配置 Agent 集成");
    expect(page).toContain("流程图");
    expect(page).toContain("整体架构与流程");
    expect(page).toContain("流水线");
    expect(page).toContain("分支决策");
    expect(page).toContain("结构布局");
    expect(page).toContain("交互时序");
    expect(page).toContain("讲提交…");
    expect(page).toContain("只讲新提交");
    expect(page).toContain("合并更新");
    expect(page).toContain('"stepCounter":"第 {0} 步，共 {1} 步"');
  });

  it("escapes a message rather than letting it close a tag", () => {
    const page = html({ ...messagesFor("en"), next: '"><script>alert(1)</script>' });
    expect(page).not.toContain("<script>alert(1)</script>");
    expect(page).toContain("&quot;&gt;&lt;script&gt;");
  });

  it("embeds a client script that parses", () => {
    const page = html();
    const script = /<script nonce="[^"]+">([\s\S]*?)<\/script>/u.exec(page)?.[1];
    expect(script).toBeDefined();
    // Compiling without running proves the hand-written client script is valid
    // JavaScript, which nothing else in this suite would catch.
    expect(() => new Script(script ?? "")).not.toThrow();
  });

  it("offers the graph as a third view", () => {
    const page = html();
    expect(page).toContain('id="mode-graph"');
    expect(page).toContain("send('setMode', { mode: 'graph' })");
    expect(page).toContain("state.graph.nodes");
  });

  it("shows the graph instead of the flat list, never both", () => {
    const page = html();
    expect(page).toContain("byId('graph').hidden = !isGraph");
    expect(page).toContain("byId('steps').hidden = isGraph");
  });

  it("puts the current step above the walkthrough summary", () => {
    // The block being read is what the reader came for; the overview is reference.
    const page = html();
    expect(page.indexOf('id="step-title"')).toBeLessThan(page.indexOf('id="overview"'));
    expect(page.indexOf('id="overview"')).toBeLessThan(page.indexOf('id="summary"'));
  });

  it("leaves the overview collapsed until it is clicked", () => {
    const page = html();
    expect(page).toMatch(/<details id="overview"[^>]*>/u);
    expect(page).not.toMatch(/<details id="overview"[^>]*\sopen/u);
  });

  it("offers the same disclosure control in both views", () => {
    // The by-file list hides a collapsed subtree too, so it needs a way to open one.
    const page = html();
    expect(page).toContain("function twistyFor(node)");
    expect(page).toContain("wrapper.appendChild(twistyFor(step))");
    expect(page).toContain("const twisty = twistyFor(node)");
  });

  it("shows one chevron that turns, rather than two glyphs that swap", () => {
    const page = html();
    expect(page).toContain("chevron.className = 'chevron'");
    // The rotation is driven by the accessible state, so the two cannot disagree.
    expect(page).toContain('.twisty[aria-expanded="true"] .chevron { transform: rotate(90deg); }');
    expect(page).toContain("twisty.setAttribute('aria-expanded'");
  });

  it("leaves the arrow out of a step that has no detail", () => {
    const page = html();
    expect(page).toContain(".twisty:disabled { opacity: 0; cursor: default; }");
  });

  it("sends a click on a row as an activation, in both views", () => {
    const page = html();
    expect(page).toContain("send('activateStep', { stepId: step.id })");
    expect(page).toContain("send('activateStep', { stepId: node.id })");
  });

  it("keeps the twisty from also selecting the row beneath it", () => {
    const page = html();
    expect(page).toContain("event.stopPropagation()");
  });

  it("warns about a stale companion and names both versions", () => {
    const page = html();
    expect(page).toContain("state.staleCompanion");
    expect(page).toContain("MESSAGES.staleCompanionNotice");
    expect(page).toContain("const EXTENSION_VERSION =");
  });

  it("carries a pill that marks an explanation", () => {
    const page = html();
    expect(page).toContain('id="kind-pill"');
    expect(page).toContain("state.kind === 'explanation'");
    expect(page).toContain("MESSAGES.explanationLabel");
  });

  it("labels a step badge from the message table rather than the raw kind", () => {
    const page = html();
    expect(page).toContain("MESSAGES.kinds[step.changeKind]");
    expect(page).toContain('"context":"context"');
  });

  it("styles a context highlight apart from a diff", () => {
    expect(html()).toContain(".badge.context");
  });

  it("keeps the message table addressable from the client script", () => {
    const page = html();
    expect(page).toContain("const MESSAGES = {");
    expect(page).toContain("MESSAGES.stepCounter");
    expect(page).toContain("MESSAGES.staleNotice");
  });

  it("prevents buttons and narrow sidebar rows from clipping or overflowing", () => {
    const page = html();
    // Respect [hidden] even on flex/grid containers and prevent horizontal page bleed.
    expect(page).toContain("[hidden] { display: none !important; }");
    expect(page).toContain("overflow-x: clip;");
    // Top branch actions stack cleanly on narrow sidebars before expanding to one row.
    expect(page).toContain("container-type: inline-size;");
    expect(page).toContain(".branch-actions #explain-branch { grid-column: 1 / -1; }");
    // Q&A textarea shrinks properly so the submit button is never pushed off-screen.
    expect(page).toContain(".qa-input {\n      flex: 1 1 0; min-width: 0;");
    expect(page).toContain(".qa-form button { flex: none; white-space: nowrap; }");
    // Step header badges, update banner actions, and previews wrap instead of clipping buttons.
    expect(page).toContain(".card-top { display: flex; flex-wrap: wrap;");
    expect(page).toContain(".update-banner-actions { display: flex; flex-wrap: wrap; gap: 5px; flex: 1 1 auto;");
    expect(page).toContain(".next-preview {\n      display: flex; flex-wrap: wrap;");
    expect(page).toContain(".panel-tabs { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);");
    expect(page).toContain(".controls { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);");
  });
});
