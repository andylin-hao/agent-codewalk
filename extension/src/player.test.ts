import { promises as fs } from "node:fs";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as vscode from "vscode";

import { StepDiffProvider } from "./diff.js";
import { WalkthroughPlayer, changedRangesWithin, groupByFile } from "./player.js";
import { SessionStore } from "./storage.js";
import type { ChangeKind, StepSummary } from "./types.js";
import {
  buildStep,
  buildWalkthrough,
  createTemporaryWorkspace,
  writeSession,
  writeWorkspaceFile,
} from "./test/fixtures.js";
import {
  mockState,
  resetVscodeMock,
  setWorkspaceFolders,
  type MockDecorationType,
  type MockTextEditor,
} from "./test/vscode-mock.js";

const LIB_SOURCE = ["pub fn ready() -> bool {", "    true", "}", ""].join("\n");
const MAIN_SOURCE = ["fn main() {", "    start(ready());", "}", ""].join("\n");

let workspace: Awaited<ReturnType<typeof createTemporaryWorkspace>>;
let player: WalkthroughPlayer;
let diffs: StepDiffProvider;
let decorations: Record<ChangeKind, MockDecorationType>;
let contextDecoration: MockDecorationType;

beforeEach(async () => {
  resetVscodeMock();
  workspace = await createTemporaryWorkspace();
  vi.stubEnv("AGENT_CODEWALK_HOME", workspace.dataDirectory);
  setWorkspaceFolders([workspace.workspaceRoot]);
  await writeWorkspaceFile(workspace.workspaceRoot, "src/lib.rs", LIB_SOURCE);
  await writeWorkspaceFile(workspace.workspaceRoot, "src/main.rs", MAIN_SOURCE);
  decorations = {
    add: createDecoration(),
    modify: createDecoration(),
    delete: createDecoration(),
    rename: createDecoration(),
    context: createDecoration(),
  };
  contextDecoration = createDecoration();
  diffs = new StepDiffProvider();
  player = new WalkthroughPlayer(
    new SessionStore(vscode.window.createOutputChannel("test", { log: true })),
    decorations as unknown as Record<ChangeKind, vscode.TextEditorDecorationType>,
    contextDecoration as unknown as vscode.TextEditorDecorationType,
    diffs,
    vscode.window.createOutputChannel("test", { log: true }),
  );
});

afterEach(async () => {
  player.dispose();
  diffs.dispose();
  vi.unstubAllEnvs();
  await workspace.cleanup();
});

function createDecoration(): MockDecorationType {
  return vscode.window.createTextEditorDecorationType({}) as unknown as MockDecorationType;
}

/** The ranges most recently applied with one decoration type. */
function lastRanges(editor: MockTextEditor, decoration: MockDecorationType): [number, number][] {
  const call = [...editor.decorations].reverse().find((entry) => entry.decoration === decoration);
  return (call?.ranges ?? []).map((entry) => [entry.range.start.line, entry.range.end.line]);
}

function editorFor(relativePath: string): MockTextEditor {
  const target = path.join(workspace.workspaceRoot, ...relativePath.split("/"));
  const editor = mockState.visibleTextEditors.find(
    (candidate) => candidate.document.uri.fsPath === target,
  );
  if (editor === undefined) {
    throw new Error(`no editor was opened for ${relativePath}`);
  }
  return editor;
}

async function publishTwoStepSession(): Promise<void> {
  const walkthrough = buildWalkthrough(
    workspace.workspaceRoot,
    [
      buildStep({
        id: "ready",
        path: "src/lib.rs",
        startLine: 1,
        endLine: 3,
        text: "pub fn ready() -> bool {\n    true\n}",
        title: "Expose readiness",
        changeKind: "add",
      }),
      buildStep({
        id: "caller",
        path: "src/main.rs",
        startLine: 2,
        endLine: 2,
        text: "    start(ready());",
        title: "Consult the helper",
        flowAfter: ["ready"],
        previousText: "    start();",
      }),
    ],
    { fileOrder: ["ready", "caller"], flowOrder: ["ready", "caller"] },
  );
  await writeSession(workspace.dataDirectory, workspace.workspaceRoot, walkthrough);
}

describe("changedRangesWithin", () => {
  const hunks = [
    { path: "src/lib.rs", startLine: 12, endLine: 13, kind: "modify" as const },
    { path: "src/main.rs", startLine: 12, endLine: 13, kind: "add" as const },
  ];

  it("keeps only the hunks of this file, clipped to the block", () => {
    expect(changedRangesWithin(hunks, "src/lib.rs", { startLine: 10 }, { startLine: 10, endLine: 12 })).toEqual([
      { startLine: 12, endLine: 12 },
    ]);
  });

  it("shifts a hunk by however far the block moved", () => {
    // Published at 10, found at 14: everything inside it slid down four lines.
    expect(changedRangesWithin(hunks, "src/lib.rs", { startLine: 10 }, { startLine: 14, endLine: 20 })).toEqual([
      { startLine: 16, endLine: 17 },
    ]);
  });

  it("merges runs that touch so the editor draws one band", () => {
    const adjacent = [
      { path: "a.ts", startLine: 2, endLine: 3, kind: "modify" as const },
      { path: "a.ts", startLine: 4, endLine: 5, kind: "modify" as const },
      { path: "a.ts", startLine: 9, endLine: 9, kind: "modify" as const },
    ];
    expect(changedRangesWithin(adjacent, "a.ts", { startLine: 1 }, { startLine: 1, endLine: 10 })).toEqual([
      { startLine: 2, endLine: 5 },
      { startLine: 9, endLine: 9 },
    ]);
  });

  it("returns nothing when no hunk reaches the block", () => {
    expect(changedRangesWithin(hunks, "src/lib.rs", { startLine: 1 }, { startLine: 1, endLine: 5 })).toEqual([]);
  });
});

/** A walkthrough with one step detailing another, for the nesting tests. */
async function publishNestedSession(): Promise<void> {
  const walkthrough = buildWalkthrough(workspace.workspaceRoot, [
    buildStep({
      id: "ready",
      path: "src/lib.rs",
      startLine: 1,
      endLine: 3,
      text: "pub fn ready() -> bool {\n    true\n}",
      title: "Expose readiness",
    }),
    buildStep({
      id: "ready-body",
      parentId: "ready",
      depth: 1,
      path: "src/lib.rs",
      startLine: 2,
      endLine: 2,
      text: "    true",
      title: "Always ready for now",
    }),
    buildStep({
      id: "caller",
      path: "src/main.rs",
      startLine: 2,
      endLine: 2,
      text: "    start(ready());",
      title: "Consult the helper",
    }),
  ]);
  await writeSession(workspace.dataDirectory, workspace.workspaceRoot, walkthrough);
}

describe("WalkthroughPlayer", () => {
  it("opens the first step and highlights its block", async () => {
    await publishTwoStepSession();
    await player.openLatest();

    const state = player.getState();
    expect(state.stepNumber).toBe(1);
    expect(state.stepCount).toBe(2);
    expect(state.step?.title).toBe("Expose readiness");
    expect(state.stale).toBe(false);
    expect(lastRanges(editorFor("src/lib.rs"), decorations.add)).toEqual([[0, 2]]);
  });

  it("moves between steps and clamps at both ends", async () => {
    await publishTwoStepSession();
    await player.openLatest();

    await player.previous();
    expect(player.getState().stepNumber).toBe(1);

    await player.next();
    expect(player.getState().step?.title).toBe("Consult the helper");

    await player.next();
    expect(player.getState().stepNumber).toBe(2);
  });

  it("jumps directly to a step by identifier", async () => {
    await publishTwoStepSession();
    await player.openLatest();
    await player.selectStep("caller");
    expect(player.getState().step?.id).toBe("caller");
  });

  it("reports an unknown step instead of moving", async () => {
    await publishTwoStepSession();
    await player.openLatest();
    await player.selectStep("missing");
    expect(player.getState().error).toMatch(/not part of the active walkthrough/u);
    expect(player.getState().step?.id).toBe("ready");
  });

  it("keeps the reader on the same step when the order changes", async () => {
    const walkthrough = buildWalkthrough(
      workspace.workspaceRoot,
      [
        buildStep({
          id: "ready",
          path: "src/lib.rs",
          startLine: 1,
          endLine: 3,
          text: "pub fn ready() -> bool {\n    true\n}",
        }),
        buildStep({
          id: "caller",
          path: "src/main.rs",
          startLine: 2,
          endLine: 2,
          text: "    start(ready());",
        }),
      ],
      { fileOrder: ["ready", "caller"], flowOrder: ["caller", "ready"] },
    );
    await writeSession(workspace.dataDirectory, workspace.workspaceRoot, walkthrough);
    await player.openLatest();

    expect(player.getState().mode).toBe("graph");
    expect(player.getState().step?.id).toBe("caller");
    expect(player.getState().stepNumber).toBe(1);
    await player.switchMode();
    const state = player.getState();
    expect(state.mode).toBe("file");
    expect(state.step?.id).toBe("caller");
    expect(state.stepNumber).toBe(2);
  });

  it("marks only the changed lines inside a block, and the block itself neutrally", async () => {
    const walkthrough = {
      ...buildWalkthrough(workspace.workspaceRoot, [
        buildStep({
          id: "ready",
          path: "src/lib.rs",
          startLine: 1,
          endLine: 3,
          text: "pub fn ready() -> bool {\n    true\n}",
          changeKind: "modify",
        }),
      ]),
      // Only the middle line of the block actually changed.
      changedHunks: [
        { path: "src/lib.rs", startLine: 2, endLine: 2, kind: "modify" as const },
      ],
    };
    await writeSession(workspace.dataDirectory, workspace.workspaceRoot, walkthrough);
    await player.openLatest();

    const editor = editorFor("src/lib.rs");
    expect(lastRanges(editor, decorations.modify)).toEqual([[1, 1]]);
    expect(lastRanges(editor, decorations.context)).toEqual([[0, 2]]);
  });

  it("falls back to marking the whole block when nothing narrows it", async () => {
    const walkthrough = {
      ...buildWalkthrough(workspace.workspaceRoot, [
        buildStep({
          id: "ready",
          path: "src/lib.rs",
          startLine: 1,
          endLine: 3,
          text: "pub fn ready() -> bool {\n    true\n}",
          changeKind: "modify",
        }),
      ]),
      changedHunks: [],
    };
    await writeSession(workspace.dataDirectory, workspace.workspaceRoot, walkthrough);
    await player.openLatest();

    expect(lastRanges(editorFor("src/lib.rs"), decorations.modify)).toEqual([[0, 2]]);
  });

  it("marks a block stale when the code no longer matches", async () => {
    await publishTwoStepSession();
    await writeWorkspaceFile(
      workspace.workspaceRoot,
      "src/lib.rs",
      "pub fn ready() -> bool {\n    false\n}\n",
    );
    await player.openLatest();

    const state = player.getState();
    expect(state.stale).toBe(true);
    expect(state.error).toMatch(/moved or changed ambiguously/u);
  });

  it("follows a block that moved to exactly one new location", async () => {
    await publishTwoStepSession();
    await writeWorkspaceFile(
      workspace.workspaceRoot,
      "src/lib.rs",
      `// a new header comment\n\n${LIB_SOURCE}`,
    );
    await player.openLatest();

    const state = player.getState();
    expect(state.relocated).toBe(true);
    expect(state.stale).toBe(false);
    expect(lastRanges(editorFor("src/lib.rs"), decorations.add)).toEqual([[2, 4]]);
  });

  it("refuses to guess when a block appears more than once", async () => {
    await publishTwoStepSession();
    await writeWorkspaceFile(
      workspace.workspaceRoot,
      "src/lib.rs",
      `// a new header comment\n${LIB_SOURCE}${LIB_SOURCE}`,
    );
    await player.openLatest();

    expect(player.getState().stale).toBe(true);
    expect(mockState.visibleTextEditors).toHaveLength(0);
  });

  it("explains a deleted target instead of opening a file", async () => {
    const walkthrough = buildWalkthrough(workspace.workspaceRoot, [
      buildStep({
        id: "gone",
        path: "src/removed.rs",
        startLine: 1,
        endLine: 1,
        text: "",
        targetAvailable: false,
        changeKind: "delete",
      }),
    ]);
    await writeSession(workspace.dataDirectory, workspace.workspaceRoot, walkthrough);
    await player.openLatest();

    expect(player.getState().error).toMatch(/was deleted/u);
    expect(mockState.visibleTextEditors).toHaveLength(0);
  });

  it("reports a missing file rather than throwing", async () => {
    const walkthrough = buildWalkthrough(workspace.workspaceRoot, [
      buildStep({ id: "absent", path: "src/absent.rs", startLine: 1, endLine: 1, text: "x" }),
    ]);
    await writeSession(workspace.dataDirectory, workspace.workspaceRoot, walkthrough);
    await player.openLatest();

    expect(player.getState().error).toMatch(/Cannot open src\/absent\.rs/u);
    expect(player.getState().stale).toBe(true);
  });

  it("refuses a target that escapes the workspace through a symbolic link", async () => {
    const outside = path.join(workspace.workspaceRoot, "..", "outside.rs");
    await fs.writeFile(outside, "secret\n", "utf8");
    await fs.symlink(outside, path.join(workspace.workspaceRoot, "link.rs"));
    const walkthrough = buildWalkthrough(workspace.workspaceRoot, [
      buildStep({ id: "escape", path: "link.rs", startLine: 1, endLine: 1, text: "secret" }),
    ]);
    await writeSession(workspace.dataDirectory, workspace.workspaceRoot, walkthrough);
    await player.openLatest();

    expect(player.getState().error).toMatch(/outside the workspace/u);
  });

  it("marks the other steps of the same file more quietly", async () => {
    const walkthrough = buildWalkthrough(workspace.workspaceRoot, [
      buildStep({
        id: "first",
        path: "src/lib.rs",
        startLine: 1,
        endLine: 1,
        text: "pub fn ready() -> bool {",
      }),
      buildStep({ id: "second", path: "src/lib.rs", startLine: 3, endLine: 3, text: "}" }),
    ]);
    await writeSession(workspace.dataDirectory, workspace.workspaceRoot, walkthrough);
    await player.openLatest();

    expect(lastRanges(editorFor("src/lib.rs"), decorations.modify)).toEqual([[0, 0]]);
    expect(lastRanges(editorFor("src/lib.rs"), contextDecoration)).toEqual([[2, 2]]);
  });

  it("opens two levels by default so chapters and children stay visible, and respects initialDepth = 1", async () => {
    await publishNestedSession();
    await player.openLatest();

    expect(player.getState().steps.map((step) => step.id)).toEqual([
      "ready",
      "ready-body",
      "caller",
    ]);
    expect(player.getState().prevStep).toBeUndefined();
    expect(player.getState().nextStep?.id).toBe("ready-body");

    await player.next();
    expect(player.getState().prevStep?.id).toBe("ready");
    expect(player.getState().nextStep?.id).toBe("caller");

    mockState.configuration.set("agentCodeWalk.initialDepth", 1);
    await player.openLatest();
    expect(player.getState().steps.map((step) => step.id)).toEqual(["ready", "caller"]);
    // Even when collapsed, nextStep previews the child that pressing Next will reveal.
    expect(player.getState().nextStep?.id).toBe("ready-body");
    await player.toggleStep("ready");
    expect(player.getState().steps.map((step) => step.id)).toEqual([
      "ready",
      "ready-body",
      "caller",
    ]);
  });

  it("opens a closed step rather than stepping over its detail", async () => {
    mockState.configuration.set("agentCodeWalk.initialDepth", 1);
    await publishNestedSession();
    await player.openLatest();
    expect(player.getState().step?.id).toBe("ready");

    await player.next();
    expect(player.getState().step?.id).toBe("ready-body");
  });

  it("reaches every level by pressing next alone", async () => {
    // The point of opening on the way through: a reader who only presses next must
    // still see the detail, whatever the initial depth hid.
    await publishNestedSession();
    await player.openLatest();
    await player.collapseAll();

    const visited: string[] = [];
    for (let turn = 0; turn < 3; turn += 1) {
      visited.push(player.getState().step?.id ?? "");
      await player.next();
    }
    expect(visited).toEqual(["ready", "ready-body", "caller"]);
  });

  it("moves to the next sibling once a step is already open", async () => {
    await publishNestedSession();
    await player.openLatest();
    await player.selectStep("ready-body");

    await player.next();
    expect(player.getState().step?.id).toBe("caller");
  });

  it("reveals a step selected from outside the visible list", async () => {
    await publishNestedSession();
    await player.openLatest();
    await player.toggleStep("ready");

    await player.selectStep("ready-body");
    const state = player.getState();
    expect(state.step?.id).toBe("ready-body");
    expect(state.steps.map((step) => step.id)).toContain("ready-body");
  });

  it("opens a step when it is chosen, not only when next reaches it", async () => {
    // Clicking a row is the same intent as reading on, so it reveals the detail too.
    await publishNestedSession();
    await player.openLatest();
    await player.collapseAll();

    await player.selectStep("ready");
    expect(player.getState().steps.map((step) => step.id)).toEqual([
      "ready",
      "ready-body",
      "caller",
    ]);
  });

  it("folds a step away when it is clicked a second time", async () => {
    await publishNestedSession();
    await player.openLatest();
    await player.collapseAll();

    await player.activateStep("ready");
    expect(player.getState().steps.map((step) => step.id)).toContain("ready-body");

    await player.activateStep("ready");
    const state = player.getState();
    expect(state.steps.map((step) => step.id)).toEqual(["ready", "caller"]);
    expect(state.step?.id).toBe("ready");
  });

  it("opens again on a third click", async () => {
    await publishNestedSession();
    await player.openLatest();
    await player.collapseAll();

    await player.activateStep("ready");
    await player.activateStep("ready");
    await player.activateStep("ready");
    expect(player.getState().steps.map((step) => step.id)).toContain("ready-body");
  });

  it("opens rather than folds a step the reader was not already on", async () => {
    // Clicking away from the current step is navigation, not a fold.
    await publishNestedSession();
    await player.openLatest();
    await player.selectStep("caller");

    await player.activateStep("ready");
    const state = player.getState();
    expect(state.step?.id).toBe("ready");
    expect(state.steps.map((step) => step.id)).toContain("ready-body");
  });

  it("never folds when a step is named from somewhere else", async () => {
    // A code lens or the search reveals; it must not undo what the reader opened.
    await publishNestedSession();
    await player.openLatest();
    await player.selectStep("ready");

    await player.selectStep("ready");
    expect(player.getState().steps.map((step) => step.id)).toContain("ready-body");
  });

  it("keeps a step closed when the reader folds it away", async () => {
    // Collapsing must not bounce through selection, which would reopen it at once.
    await publishNestedSession();
    await player.openLatest();
    await player.selectStep("ready");

    await player.toggleStep("ready");
    const state = player.getState();
    expect(state.step?.id).toBe("ready");
    expect(state.steps.map((step) => step.id)).toEqual(["ready", "caller"]);
  });

  it("shows the file list at the same depth as the graph", async () => {
    await publishNestedSession();
    await player.openLatest();
    await player.collapseAll();
    await player.setMode("file");

    expect(player.getState().steps.map((step) => step.id)).toEqual(["ready", "caller"]);
    await player.toggleStep("ready");
    expect(player.getState().steps.map((step) => step.id)).toContain("ready-body");
  });

  it("moves the reader up when the step they are on is collapsed away", async () => {
    await publishNestedSession();
    await player.openLatest();
    await player.selectStep("ready-body");

    await player.toggleStep("ready");
    expect(player.getState().step?.id).toBe("ready");
  });

  it("counts the hidden children of a closed step", async () => {
    mockState.configuration.set("agentCodeWalk.initialDepth", 1);
    await publishNestedSession();
    await player.openLatest();

    const node = player.getState().graph.nodes.find((entry) => entry.id === "ready");
    expect(node?.hasChildren).toBe(true);
    expect(node?.expanded).toBe(false);
    expect(node?.childCount).toBe(1);
  });

  it("opens every level and closes back to the top", async () => {
    await publishNestedSession();
    await player.openLatest();

    await player.expandAll();
    expect(player.getState().steps).toHaveLength(3);
    await player.collapseAll();
    expect(player.getState().steps.map((step) => step.id)).toEqual(["ready", "caller"]);
  });

  it("opens in the graph and toggles to the file list", async () => {
    await publishTwoStepSession();
    await player.openLatest();
    expect(player.getState().mode).toBe("graph");

    const seen: string[] = [];
    for (let turn = 0; turn < 3; turn += 1) {
      await player.switchMode();
      seen.push(player.getState().mode);
    }
    expect(seen).toEqual(["file", "graph", "file"]);
  });

  it("lays out the rail for the graph view and drops it for the file list", async () => {
    await publishTwoStepSession();
    await player.openLatest();

    const state = player.getState();
    expect(state.graph.nodes.map((node) => node.id)).toEqual(["ready", "caller"]);
    expect(state.graph.nodes.map((node) => node.lane)).toEqual([0, 0]);
    expect(state.graph.edges).toEqual([{ from: "ready", to: "caller" }]);

    await player.setMode("file");
    expect(player.getState().graph.nodes).toEqual([]);
  });

  it("groups the step list by file and marks the active row", async () => {
    await publishTwoStepSession();
    await player.openLatest();

    const state = player.getState();
    expect(state.groups.map((group) => group.path)).toEqual(["src/lib.rs", "src/main.rs"]);
    expect(state.steps.filter((step) => step.active).map((step) => step.id)).toEqual(["ready"]);
    expect(state.steps[1]?.hasDiff).toBe(true);
  });

  it("plays an explanation of code that never changed", async () => {
    const walkthrough = buildWalkthrough(
      workspace.workspaceRoot,
      [
        buildStep({
          id: "ready",
          path: "src/lib.rs",
          startLine: 1,
          endLine: 3,
          text: "pub fn ready() -> bool {\n    true\n}",
          title: "Where readiness is decided",
          changeKind: "context",
        }),
      ],
      { kind: "explanation", title: "How readiness is decided" },
    );
    await writeSession(workspace.dataDirectory, workspace.workspaceRoot, walkthrough);
    await player.openLatest();

    const state = player.getState();
    expect(state.kind).toBe("explanation");
    expect(state.sessions[0]?.kind).toBe("explanation");
    expect(state.canShowDiff).toBe(false);
    expect(state.degradedBaseline).toBe(false);
    expect(state.uncoveredHunks).toEqual([]);
    expect(lastRanges(editorFor("src/lib.rs"), decorations.context)).toEqual([[0, 2]]);
  });

  it("has nothing to compare in an explanation", async () => {
    const walkthrough = buildWalkthrough(
      workspace.workspaceRoot,
      [
        buildStep({
          id: "ready",
          path: "src/lib.rs",
          startLine: 1,
          endLine: 3,
          text: "pub fn ready() -> bool {\n    true\n}",
          changeKind: "context",
        }),
      ],
      { kind: "explanation" },
    );
    await writeSession(workspace.dataDirectory, workspace.workspaceRoot, walkthrough);
    await player.openLatest();
    await player.showDiff();

    expect(player.getState().error).toMatch(/nothing to compare/u);
    expect(mockState.executedCommands.some((entry) => entry.command === "vscode.diff")).toBe(false);
  });

  it("warns when the publishing companion is behind the extension", async () => {
    const walkthrough = buildWalkthrough(
      workspace.workspaceRoot,
      [buildStep({ id: "ready", path: "src/lib.rs", startLine: 1, endLine: 1, text: "pub fn ready() -> bool {" })],
      { companionVersion: "0.0.1" },
    );
    await writeSession(workspace.dataDirectory, workspace.workspaceRoot, walkthrough);
    await player.openLatest();

    expect(player.getState().staleCompanion).toBe("0.0.1");
  });

  it("stays quiet about a session that recorded no companion version", async () => {
    await publishTwoStepSession();
    await player.openLatest();

    expect(player.getState().staleCompanion).toBeUndefined();
  });

  it("reports a change walkthrough as such", async () => {
    await publishTwoStepSession();
    await player.openLatest();
    expect(player.getState().kind).toBe("change");
    expect(player.getState().sessions[0]?.kind).toBe("change");
  });

  it("surfaces degraded baselines and unexplained changes", async () => {
    const walkthrough = buildWalkthrough(
      workspace.workspaceRoot,
      [
        buildStep({
          id: "ready",
          path: "src/lib.rs",
          startLine: 1,
          endLine: 3,
          text: "pub fn ready() -> bool {\n    true\n}",
        }),
      ],
      {
        degradedBaseline: true,
        uncoveredHunks: [{ path: "src/other.rs", startLine: 4, endLine: 6, kind: "modify" }],
      },
    );
    await writeSession(workspace.dataDirectory, workspace.workspaceRoot, walkthrough);
    await player.openLatest();

    const state = player.getState();
    expect(state.degradedBaseline).toBe(true);
    expect(state.uncoveredHunks).toHaveLength(1);
  });

  it("opens a diff for a step that recorded what it replaced", async () => {
    await publishTwoStepSession();
    await player.openLatest();
    await player.selectStep("caller");
    await player.showDiff();

    const diff = mockState.executedCommands.find((entry) => entry.command === "vscode.diff");
    expect(diff).toBeDefined();
    expect(String(diff?.args[2])).toMatch(/before ↔ after/u);
  });

  it("says why a purely added step has nothing to compare", async () => {
    await publishTwoStepSession();
    await player.openLatest();
    await player.showDiff();

    expect(player.getState().error).toMatch(/nothing to compare/u);
    expect(mockState.executedCommands.some((entry) => entry.command === "vscode.diff")).toBe(false);
  });

  it("locates every resolvable step of a document for the code lenses", async () => {
    await publishTwoStepSession();
    await player.openLatest();

    const located = player.locateSteps(
      path.join(workspace.workspaceRoot, "src", "lib.rs"),
      LIB_SOURCE,
    );
    expect(located).toHaveLength(1);
    expect(located[0]?.position).toBe(1);
    expect(located[0]?.active).toBe(true);
  });

  it("deletes the active session and clears the view", async () => {
    await publishTwoStepSession();
    await player.openLatest();
    const sessionPath = path.join(
      workspace.dataDirectory,
      "workspaces",
    );
    await player.deleteActive();

    expect(player.getState().step).toBeUndefined();
    expect(player.getState().sessions).toHaveLength(0);
    expect(await fs.readdir(sessionPath)).toHaveLength(1);
  });

  it("announces only sessions published after the first load", async () => {
    await publishTwoStepSession();
    const announced: string[] = [];
    player.onDidPublishSession((session) => announced.push(session.walkthrough.id));

    await player.refresh();
    expect(announced).toEqual([]);

    const second = buildWalkthrough(
      workspace.workspaceRoot,
      [
        buildStep({
          id: "ready",
          path: "src/lib.rs",
          startLine: 1,
          endLine: 3,
          text: "pub fn ready() -> bool {\n    true\n}",
        }),
      ],
      { id: "session-2", createdAt: "2026-01-02T00:00:00Z" },
    );
    await writeSession(workspace.dataDirectory, workspace.workspaceRoot, second);
    await player.refresh();

    expect(announced).toEqual(["session-2"]);
  });

  it("reports invalid session files without hiding the valid ones", async () => {
    await publishTwoStepSession();
    await fs.writeFile(
      path.join(
        workspace.dataDirectory,
        "workspaces",
        (await fs.readdir(path.join(workspace.dataDirectory, "workspaces")))[0] ?? "",
        "sessions",
        "broken.json",
      ),
      "{ not json",
      "utf8",
    );
    await player.refresh();

    expect(player.getState().error).toMatch(/1 session file\(s\) were ignored/u);
    expect(player.getState().sessions).toHaveLength(1);
  });

  it("loads published sessions once started", async () => {
    await publishTwoStepSession();
    player.start();
    await vi.waitFor(() => {
      expect(player.getState().sessions).toHaveLength(1);
    });
  });

  it("picks up a session published while it is already running", async () => {
    player.start();
    await vi.waitFor(() => {
      expect(player.getState().sessions).toHaveLength(0);
    });
    await publishTwoStepSession();
    await vi.waitFor(
      () => {
        expect(player.getState().sessions).toHaveLength(1);
      },
      { timeout: 8_000 },
    );
  });

  it("opens branch walkthroughs on the overview panel and navigates conceptual chapters cleanly", async () => {
    const walkthrough = buildWalkthrough(
      workspace.workspaceRoot,
      [
        buildStep({
          id: "ch-core",
          role: "chapter",
          title: "1. Readiness API",
          explanation: "Explains the design before diving into code.",
        }),
        buildStep({
          id: "ready",
          parentId: "ch-core",
          depth: 1,
          role: "core",
          path: "src/lib.rs",
          startLine: 1,
          endLine: 3,
          text: "pub fn ready() -> bool {\n    true\n}",
          title: "Expose readiness",
          transition: "Called by src/main.rs:2 during startup initialization.",
          previousText: "pub fn ready() -> bool {\n    false\n}",
        }),
      ],
      {
        id: "branch-1",
        kind: "branch",
        overview: {
          problem: "No readiness check existed.",
          design: "Add ready() in src/lib.rs.",
          takeaways: ["Simple pure boolean."],
        },
        uncoveredHunks: [{ path: "src/main.rs", startLine: 2, endLine: 2, kind: "modify" }],
      },
    );
    await writeSession(workspace.dataDirectory, workspace.workspaceRoot, walkthrough);
    await player.openLatest();

    expect(player.getState().panel).toBe("overview");
    expect(player.getState().uncoveredFiles).toEqual([
      { path: "src/main.rs", hunkCount: 1, firstLine: 2 },
    ]);
    expect(mockState.visibleTextEditors).toHaveLength(0);

    await player.startReading();
    expect(player.getState().panel).toBe("step");
    expect(player.getState().step?.id).toBe("ch-core");
    expect(player.getState().stale).toBe(false);
    expect(player.getState().chapterChildren).toHaveLength(1);

    await player.next();
    expect(player.getState().step?.id).toBe("ready");
    expect(player.getState().breadcrumbs).toEqual([{ id: "ch-core", title: "1. Readiness API" }]);
    expect(player.getState().inlineDiff.length).toBeGreaterThan(0);

    await player.openFileAt("src/main.rs", 2);
    expect(editorFor("src/main.rs")).toBeDefined();
    await player.returnToCurrentStep();
    expect(player.getState().step?.id).toBe("ready");
  });

  it("generates a branch walkthrough via local CLI and answers follow-up questions with persistence", async () => {
    const customPlayer = new WalkthroughPlayer(
      new SessionStore(vscode.window.createOutputChannel("test", { log: true })),
      decorations as unknown as Record<ChangeKind, vscode.TextEditorDecorationType>,
      contextDecoration as unknown as vscode.TextEditorDecorationType,
      diffs,
      vscode.window.createOutputChannel("test", { log: true }),
      {
        inspectBranch: () =>
          Promise.resolve({
            isGitRepo: true,
            branch: "feat/demo",
            defaultBaseRef: "main",
            baseCandidates: ["main", "HEAD"],
            dirtyFileCount: 0,
          }),
        listAgents: () => Promise.resolve(["claude-code", "antigravity"]),
        runBranch: async (_root, _opts, callbacks) => {
          callbacks.onAgentSelected("claude-code");
          callbacks.onProgress({
            stage: "Inspecting branch diff…",
            detail: "inspect_branch_diff",
            filesRead: 0,
            turns: 1,
          });
          callbacks.onProgress({
            stage: "Reading src/lib.rs…",
            detail: "Read src/lib.rs",
            filesRead: 1,
            turns: 1,
          });
          const created = buildWalkthrough(
            workspace.workspaceRoot,
            [
              buildStep({
                id: "ready",
                path: "src/lib.rs",
                startLine: 1,
                endLine: 3,
                text: "pub fn ready() -> bool {\n    true\n}",
                title: "Expose readiness",
              }),
            ],
            { id: "generated-branch", kind: "branch" },
          );
          await writeSession(workspace.dataDirectory, workspace.workspaceRoot, created);
          return { agent: "claude-code", text: "Published." };
        },
        runQuestion: (_root, _opts, callbacks) => {
          callbacks.onProgress({
            stage: "Reading src/main.rs…",
            detail: "Read src/main.rs",
            filesRead: 1,
            turns: 1,
          });
          return Promise.resolve({
            agent: "claude-code",
            text: "See src/main.rs:2 for the caller.",
          });
        },
      },
    );

    await customPlayer.refreshAvailableAgents();
    expect(customPlayer.getState().availableAgents).toEqual([
      { id: "claude-code", label: "Claude Code" },
      { id: "antigravity", label: "Antigravity" },
    ]);
    await customPlayer.setPreferredAgent("antigravity");
    expect(customPlayer.getState().preferredAgent).toBe("antigravity");
    expect(mockState.configuration.get("agentCodeWalk.preferredAgent")).toBe("antigravity");

    await customPlayer.setReasoningEffort("xhigh");
    expect(customPlayer.getState().reasoningEffort).toBe("xhigh");
    expect(mockState.configuration.get("agentCodeWalk.reasoningEffort")).toBe("xhigh");
    await customPlayer.setLanguagePreference("zh-CN");
    expect(customPlayer.getState().languagePreference).toBe("zh-CN");
    expect(mockState.configuration.get("agentCodeWalk.language")).toBe("zh-CN");
    await customPlayer.setLanguagePreference("en");
    mockState.configuration.set("agentCodeWalk.timeoutSeconds", 180);
    customPlayer.syncConfiguration();

    await customPlayer.explainCurrentBranch({ baseRef: "main" });
    expect(customPlayer.getState().activeSessionId).toBe("generated-branch");
    expect(customPlayer.getState().panel).toBe("overview");

    mockState.configuration.set("agentCodeWalk.preferredAgent", "antigravity");
    await customPlayer.askQuestion("ready", "Who calls this?");
    const messages = customPlayer.getState().threads.ready?.messages ?? [];
    expect(messages).toHaveLength(2);
    expect(messages[1]?.text).toContain("src/main.rs:2");

    await customPlayer.togglePin("ready", messages[1]?.id ?? "");
    expect(customPlayer.getState().threads.ready?.messages[1]?.pinned).toBe(true);

    await customPlayer.toggleFlagQuestion("ready");
    expect(customPlayer.getState().threads.ready?.reviewState).toBe("question");

    const exported = customPlayer.exportReviewMarkdown();
    expect(exported).toContain("Who calls this?");
    expect(exported).toContain("pinned");

    customPlayer.dispose();
  });

  it("handles branch generation errors, missing publications, cancellation, and ask edge cases", async () => {
    mockState.configuration.set("agentCodeWalk.preferredAgent", "codex");
    mockState.configuration.set("agentCodeWalk.branchWalkthroughStyle", "review");

    const nonGitPlayer = new WalkthroughPlayer(
      new SessionStore(vscode.window.createOutputChannel("test", { log: true })),
      decorations as unknown as Record<ChangeKind, vscode.TextEditorDecorationType>,
      contextDecoration as unknown as vscode.TextEditorDecorationType,
      diffs,
      vscode.window.createOutputChannel("test", { log: true }),
      { inspectBranch: () => Promise.resolve({ isGitRepo: false, baseCandidates: [], dirtyFileCount: 0 }) },
    );
    await nonGitPlayer.explainCurrentBranch();
    expect(nonGitPlayer.getState().generation.error).toContain("Git repository");
    nonGitPlayer.dispose();

    const silentPlayer = new WalkthroughPlayer(
      new SessionStore(vscode.window.createOutputChannel("test", { log: true })),
      decorations as unknown as Record<ChangeKind, vscode.TextEditorDecorationType>,
      contextDecoration as unknown as vscode.TextEditorDecorationType,
      diffs,
      vscode.window.createOutputChannel("test", { log: true }),
      {
        inspectBranch: () =>
          Promise.resolve({
            isGitRepo: true,
            branch: "feat/x",
            defaultBaseRef: "main",
            baseCandidates: ["main"],
            dirtyFileCount: 0,
          }),
        runBranch: () => Promise.resolve({ agent: "codex", text: "done" }),
        runQuestion: () => Promise.reject(new Error("cli offline")),
      },
    );
    await silentPlayer.explainCurrentBranch();
    expect(silentPlayer.getState().generation.error).toContain("without publishing");

    // Failed runBranch surfaces the error
    const failingPlayer = new WalkthroughPlayer(
      new SessionStore(vscode.window.createOutputChannel("test", { log: true })),
      decorations as unknown as Record<ChangeKind, vscode.TextEditorDecorationType>,
      contextDecoration as unknown as vscode.TextEditorDecorationType,
      diffs,
      vscode.window.createOutputChannel("test", { log: true }),
      {
        inspectBranch: () =>
          Promise.resolve({
            isGitRepo: true,
            branch: "feat/x",
            defaultBaseRef: "main",
            baseCandidates: ["main"],
            dirtyFileCount: 0,
          }),
        runBranch: () => Promise.reject(new Error("boom")),
        runQuestion: () => Promise.reject(new Error("ask failed")),
      },
    );
    await failingPlayer.explainCurrentBranch();
    expect(failingPlayer.getState().generation.error).toBe("boom");
    failingPlayer.cancelGeneration();
    expect(failingPlayer.getState().generation.running).toBe(false);

    // Overview navigation, focusAsk, ask failure, cancelAsk, and openFileAt confinement
    await publishTwoStepSession();
    await failingPlayer.openLatest();
    await failingPlayer.showOverview();
    await failingPlayer.previous();
    expect(failingPlayer.getState().panel).toBe("overview");
    await failingPlayer.setMode("file");
    expect(failingPlayer.getState().panel).toBe("overview");
    await failingPlayer.next();
    expect(failingPlayer.getState().panel).toBe("step");

    await failingPlayer.focusAsk("__overview__", "Check architecture?");
    expect(failingPlayer.getState().panel).toBe("overview");
    expect(failingPlayer.getState().pendingAskPrefill).toBe("Check architecture?");

    await failingPlayer.askQuestion("__overview__", "   ");
    await failingPlayer.askQuestion("missing-step", "Hello?");
    await failingPlayer.askQuestion("__overview__", "What is the risk?");
    expect(failingPlayer.getState().ask.error).toBe("ask failed");
    failingPlayer.cancelAsk();
    expect(failingPlayer.getState().ask.running).toBe(false);

    await failingPlayer.openFileAt("../outside.rs", 1);
    expect(failingPlayer.getState().error).toContain("Cannot open ../outside.rs");

    silentPlayer.dispose();
    failingPlayer.dispose();
  });

  it("explains a codebase or module topic on demand even without a Git repository", async () => {
    const receivedTopics: string[] = [];
    const topicPlayer = new WalkthroughPlayer(
      new SessionStore(vscode.window.createOutputChannel("test", { log: true })),
      decorations as unknown as Record<ChangeKind, vscode.TextEditorDecorationType>,
      contextDecoration as unknown as vscode.TextEditorDecorationType,
      diffs,
      vscode.window.createOutputChannel("test", { log: true }),
      {
        inspectBranch: () =>
          Promise.resolve({ isGitRepo: false, baseCandidates: [], dirtyFileCount: 0 }),
        runTopic: async (_root, options, callbacks) => {
          receivedTopics.push(options.topic);
          callbacks.onAgentSelected("antigravity");
          callbacks.onProgress({
            stage: "正在阅读 src/lib.rs…",
            detail: "Read src/lib.rs",
            filesRead: 1,
            turns: 1,
          });
          const created = buildWalkthrough(
            workspace.workspaceRoot,
            [
              buildStep({
                id: "ch-arch",
                role: "chapter",
                title: "1. Architecture entry",
                explanation: "Entry module overview.",
              }),
              buildStep({
                id: "ready",
                parentId: "ch-arch",
                depth: 1,
                role: "core",
                path: "src/lib.rs",
                startLine: 1,
                endLine: 3,
                text: "pub fn ready() -> bool {\n    true\n}",
                changeKind: "context",
              }),
            ],
            {
              id: "generated-topic",
              kind: "explanation",
              overview: {
                problem: "Explain the readiness flow.",
                design: "- Single entry function returning readiness.",
              },
            },
          );
          await writeSession(workspace.dataDirectory, workspace.workspaceRoot, created);
          return { agent: "antigravity", text: "Published." };
        },
      },
    );

    // Whitespace-only topic is ignored without starting generation
    await topicPlayer.explainTopic("   ");
    expect(receivedTopics).toEqual([]);

    await topicPlayer.explainTopic("  Explain overall readiness flow  ");
    expect(receivedTopics).toEqual(["Explain overall readiness flow"]);
    expect(topicPlayer.getState().activeSessionId).toBe("generated-topic");
    expect(topicPlayer.getState().panel).toBe("overview");

    // Missing publication surfaces a localized error
    mockState.configuration.set("agentCodeWalk.language", "zh-CN");
    const silentTopicPlayer = new WalkthroughPlayer(
      new SessionStore(vscode.window.createOutputChannel("test", { log: true })),
      decorations as unknown as Record<ChangeKind, vscode.TextEditorDecorationType>,
      contextDecoration as unknown as vscode.TextEditorDecorationType,
      diffs,
      vscode.window.createOutputChannel("test", { log: true }),
      {
        runTopic: () => Promise.resolve({ agent: "antigravity", text: "done" }),
      },
    );
    await silentTopicPlayer.explainTopic("核心流程");
    expect(silentTopicPlayer.getState().generation.error).toContain("没有发布新的代码讲解");

    // Missing workspace reports an actionable error
    setWorkspaceFolders([]);
    const noWorkspacePlayer = new WalkthroughPlayer(
      new SessionStore(vscode.window.createOutputChannel("test", { log: true })),
      decorations as unknown as Record<ChangeKind, vscode.TextEditorDecorationType>,
      contextDecoration as unknown as vscode.TextEditorDecorationType,
      diffs,
      vscode.window.createOutputChannel("test", { log: true }),
    );
    await noWorkspacePlayer.explainTopic("核心流程");
    expect(noWorkspacePlayer.getState().generation.error).toContain("工作区目录");

    topicPlayer.dispose();
    silentTopicPlayer.dispose();
    noWorkspacePlayer.dispose();
  });

  it("detects new commits, incrementally updates a walkthrough, and migrates Q&A threads to v2", async () => {
    const v1 = buildWalkthrough(
      workspace.workspaceRoot,
      [
        buildStep({
          id: "ready",
          path: "src/lib.rs",
          startLine: 1,
          endLine: 3,
          text: "pub fn ready() -> bool {\n    true\n}",
          title: "Expose readiness",
        }),
      ],
      {
        id: "branch-v1",
        kind: "branch",
        branchScope: {
          branch: "feat/ready",
          baseRef: "main",
          mergeBase: "0000000",
          headCommit: "1111111",
          includeWorkingTree: true,
          commits: [{ sha: "1111111", subject: "feat: initial" }],
          changedFileCount: 1,
          additions: 3,
          deletions: 0,
        },
      },
    );
    await writeSession(workspace.dataDirectory, workspace.workspaceRoot, v1);

    let currentHead = "2222222";
    const updatePlayer = new WalkthroughPlayer(
      new SessionStore(vscode.window.createOutputChannel("test", { log: true })),
      decorations as unknown as Record<ChangeKind, vscode.TextEditorDecorationType>,
      contextDecoration as unknown as vscode.TextEditorDecorationType,
      diffs,
      vscode.window.createOutputChannel("test", { log: true }),
      {
        inspectUpdates: (_root, wt) =>
          Promise.resolve(
            wt.branchScope?.headCommit === currentHead
              ? undefined
              : {
                  walkthroughId: wt.id,
                  previousHeadCommit: wt.branchScope?.headCommit ?? "1111111",
                  currentHeadCommit: currentHead,
                  newCommitCount: 1,
                  commits: [{ sha: "2222222", subject: "feat: tweak ready" }],
                  rebased: false,
                  dirtyFileCount: 0,
                },
          ),
        runQuestion: () => Promise.resolve({ agent: "antigravity", text: "Saved answer." }),
        runUpdate: async (_root, options, callbacks) => {
          expect(options.walkthrough.id).toBe("branch-v1");
          callbacks.onAgentSelected("antigravity");
          const v2 = buildWalkthrough(
            workspace.workspaceRoot,
            [
              {
                ...buildStep({
                  id: "ready",
                  path: "src/lib.rs",
                  startLine: 1,
                  endLine: 3,
                  text: "pub fn ready() -> bool {\n    true\n}",
                  title: "Expose readiness (v2)",
                }),
                updateStatus: "updated",
              },
            ],
            {
              id: "branch-v2",
              kind: "branch",
              branchScope: {
                branch: "feat/ready",
                baseRef: "main",
                mergeBase: "0000000",
                headCommit: "2222222",
                includeWorkingTree: true,
                commits: [
                  { sha: "2222222", subject: "feat: tweak ready" },
                  { sha: "1111111", subject: "feat: initial" },
                ],
                changedFileCount: 1,
                additions: 4,
                deletions: 0,
              },
              update: {
                baseWalkthroughId: "branch-v1",
                previousHeadCommit: "1111111",
                headCommit: "2222222",
                revision: 2,
                rebased: false,
                summary: "Updated ready() step.",
                commits: [{ sha: "2222222", subject: "feat: tweak ready" }],
              },
            },
          );
          await writeSession(workspace.dataDirectory, workspace.workspaceRoot, v2);
          return { agent: "antigravity", text: "Updated." };
        },
      },
    );

    await updatePlayer.openLatest();
    expect(updatePlayer.getState().updateAvailable?.newCommitCount).toBe(1);

    // Record a Q&A turn on v1 before updating.
    await updatePlayer.askQuestion("ready", "Why true?");
    expect(updatePlayer.getState().threads.ready?.messages).toHaveLength(2);

    await updatePlayer.updateActiveWalkthrough();
    const after = updatePlayer.getState();
    expect(after.activeSessionId).toBe("branch-v2");
    expect(after.update?.revision).toBe(2);
    expect(after.updateAvailable).toBeUndefined();
    expect(after.sessions.find((s) => s.id === "branch-v2")?.revision).toBe(2);
    expect(after.threads.ready?.messages).toHaveLength(2);
    expect(after.steps[0]?.updateStatus).toBe("updated");

    // Calling refreshUpdateAvailability after a newer commit appears lights up updateAvailable.
    currentHead = "3333333";
    await updatePlayer.refreshUpdateAvailability();
    expect(updatePlayer.getState().updateAvailable?.currentHeadCommit).toBe("3333333");

    // A change walkthrough without sourceCommit surfaces a clear error.
    await publishTwoStepSession();
    await updatePlayer.refresh();
    await updatePlayer.select("session-1");
    await updatePlayer.updateActiveWalkthrough();
    expect(updatePlayer.getState().generation.error).toContain("no recorded Git commit");

    updatePlayer.dispose();
  });

  it("explains new commits standalone without merging into the previous walkthrough", async () => {
    const v1 = buildWalkthrough(
      workspace.workspaceRoot,
      [
        buildStep({
          id: "ready",
          path: "src/lib.rs",
          startLine: 1,
          endLine: 3,
          text: "pub fn ready() -> bool {\n    true\n}",
          explanation: "- **统一状态**：用显式状态避免并发冲突。",
        }),
      ],
      {
        id: "branch-v1",
        kind: "branch",
        branchScope: {
          branch: "feat/ready",
          baseRef: "main",
          mergeBase: "0000000",
          headCommit: "1111111",
          includeWorkingTree: true,
          commits: [],
          changedFileCount: 1,
          additions: 3,
          deletions: 0,
        },
      },
    );
    await writeSession(workspace.dataDirectory, workspace.workspaceRoot, v1);

    const calls: unknown[] = [];
    const commitsPlayer = new WalkthroughPlayer(
      new SessionStore(vscode.window.createOutputChannel("test", { log: true })),
      decorations as unknown as Record<ChangeKind, vscode.TextEditorDecorationType>,
      contextDecoration as unknown as vscode.TextEditorDecorationType,
      diffs,
      vscode.window.createOutputChannel("test", { log: true }),
      {
        inspectBranch: () =>
          Promise.resolve({
            isGitRepo: true,
            branch: "feat/ready",
            headCommit: "2222222",
            defaultBaseRef: "main",
            baseCandidates: ["main", "HEAD~1", "HEAD"],
            dirtyFileCount: 0,
          }),
        inspectUpdates: (_root, wt) =>
          Promise.resolve(
            wt.id === "branch-v1"
              ? {
                  walkthroughId: "branch-v1",
                  previousHeadCommit: "1111111",
                  currentHeadCommit: "2222222",
                  newCommitCount: 1,
                  commits: [{ sha: "2222222", subject: "feat: standalone commit" }],
                  rebased: false,
                  dirtyFileCount: 0,
                }
              : undefined,
          ),
        listCommits: () =>
          Promise.resolve([
            {
              fullSha: "2222222222222222222222222222222222222222",
              sha: "2222222",
              subject: "feat: standalone commit",
              hasParent: true,
            },
          ]),
        runBranch: async (_root, options) => {
          calls.push({
            baseRef: options.baseRef,
            includeWorkingTree: options.includeWorkingTree,
            commitsOnly: options.commitsOnly,
          });
          const created = buildWalkthrough(
            workspace.workspaceRoot,
            [
              buildStep({
                id: "new-only",
                path: "src/lib.rs",
                startLine: 1,
                endLine: 3,
                text: "pub fn ready() -> bool {\n    true\n}",
              }),
            ],
            { id: "commits-standalone", kind: "branch" },
          );
          await writeSession(workspace.dataDirectory, workspace.workspaceRoot, created);
          return { agent: "antigravity", text: "Published." };
        },
      },
    );

    await commitsPlayer.openLatest();
    expect(commitsPlayer.getState().steps[0]?.excerpt).toBe("统一状态：用显式状态避免并发冲突。");
    expect(await commitsPlayer.listRecentCommits(5)).toHaveLength(1);

    await commitsPlayer.explainNewCommits();
    expect(calls).toEqual([
      { baseRef: "1111111", includeWorkingTree: false, commitsOnly: true },
    ]);
    expect(commitsPlayer.getState().activeSessionId).toBe("commits-standalone");
    commitsPlayer.dispose();
  });

  it("injects configured proxy and cliEnv into local agent runs and Q&A", async () => {
    mockState.configuration.set("agentCodeWalk.proxy", "http://127.0.0.1:7890");
    mockState.configuration.set("agentCodeWalk.cliEnv", {
      NO_PROXY: "localhost,127.0.0.1",
      SSL_CERT_FILE: "/etc/ssl/custom.pem",
      IGNORED_NUM: 123,
    });
    mockState.configuration.set("http.noProxy", "ignored-when-overridden");

    const seenEnvs: (NodeJS.ProcessEnv | undefined)[] = [];
    const envPlayer = new WalkthroughPlayer(
      new SessionStore(vscode.window.createOutputChannel("test", { log: true })),
      decorations as unknown as Record<ChangeKind, vscode.TextEditorDecorationType>,
      contextDecoration as unknown as vscode.TextEditorDecorationType,
      diffs,
      vscode.window.createOutputChannel("test", { log: true }),
      {
        inspectBranch: () =>
          Promise.resolve({
            isGitRepo: true,
            branch: "feat/proxy",
            defaultBaseRef: "main",
            baseCandidates: ["main"],
            dirtyFileCount: 0,
          }),
        runBranch: async (_root, options) => {
          seenEnvs.push(options.env);
          const created = buildWalkthrough(
            workspace.workspaceRoot,
            [
              buildStep({
                id: "s1",
                path: "src/lib.rs",
                startLine: 1,
                endLine: 3,
                text: "pub fn ready() -> bool {\n    true\n}",
              }),
            ],
            { id: "env-session", kind: "branch" },
          );
          await writeSession(workspace.dataDirectory, workspace.workspaceRoot, created);
          return { agent: "antigravity", text: "Published." };
        },
        runQuestion: (_root, options) => {
          seenEnvs.push(options.env);
          return Promise.resolve({ agent: "antigravity", text: "Answer." });
        },
      },
    );

    await envPlayer.explainCurrentBranch();
    await envPlayer.askQuestion("s1", "Does proxy apply?");
    expect(seenEnvs).toHaveLength(2);
    for (const env of seenEnvs) {
      expect(env?.HTTPS_PROXY).toBe("http://127.0.0.1:7890");
      expect(env?.ALL_PROXY).toBe("http://127.0.0.1:7890");
      expect(env?.NO_PROXY).toBe("localhost,127.0.0.1");
      expect(env?.SSL_CERT_FILE).toBe("/etc/ssl/custom.pem");
      expect(env?.IGNORED_NUM).toBeUndefined();
    }
    envPlayer.dispose();
  });

  it("refreshes setup status and guards walkthrough generation until setup is completed or bypassed", async () => {
    let installed = false;
    let configuredAgents: ("codex" | "antigravity")[] = [];
    let unconfiguredAgents: ("codex" | "antigravity")[] = ["antigravity"];
    let setupCalls = 0;
    let runBranchCalls = 0;
    let setupShouldSucceed = true;

    const guardedPlayer = new WalkthroughPlayer(
      new SessionStore(vscode.window.createOutputChannel("test", { log: true })),
      decorations as unknown as Record<ChangeKind, vscode.TextEditorDecorationType>,
      contextDecoration as unknown as vscode.TextEditorDecorationType,
      diffs,
      vscode.window.createOutputChannel("test", { log: true }),
      {
        inspectBranch: () =>
          Promise.resolve({
            isGitRepo: true,
            branch: "feat/onboard",
            defaultBaseRef: "main",
            baseCandidates: ["main"],
            dirtyFileCount: 0,
          }),
        listAgents: () => Promise.resolve(["antigravity"]),
        inspectSetup: () =>
          Promise.resolve({
            installed,
            configuredAgents,
            unconfiguredAgents,
          }),
        runSetup: () => {
          setupCalls += 1;
          if (setupShouldSucceed) {
            installed = true;
            configuredAgents = ["antigravity"];
            unconfiguredAgents = [];
          }
          return Promise.resolve(setupShouldSucceed);
        },
        runBranch: async () => {
          runBranchCalls += 1;
          const created = buildWalkthrough(
            workspace.workspaceRoot,
            [
              buildStep({
                id: "s1",
                path: "src/lib.rs",
                startLine: 1,
                endLine: 3,
                text: "pub fn ready() -> bool {\n    true\n}",
              }),
            ],
            { id: `guarded-${String(runBranchCalls)}`, kind: "branch" },
          );
          await writeSession(workspace.dataDirectory, workspace.workspaceRoot, created);
          return { agent: "antigravity", text: "Published." };
        },
      },
    );

    // 1. Dismissing the pre-flight modal aborts cleanly without running setup or CLI
    mockState.informationResponses.push(undefined);
    await guardedPlayer.explainCurrentBranch();
    expect(setupCalls).toBe(0);
    expect(runBranchCalls).toBe(0);

    // 2. Choosing "Run anyway (manual setup)" runs CLI directly without calling setup
    mockState.informationResponses.push("Run anyway (manual setup)");
    await guardedPlayer.explainCurrentBranch();
    expect(setupCalls).toBe(0);
    expect(runBranchCalls).toBe(1);

    // 3. Choosing "Set up & Continue" when installer is canceled aborts cleanly
    setupShouldSucceed = false;
    mockState.informationResponses.push("Set up & Continue");
    await guardedPlayer.explainCurrentBranch();
    expect(setupCalls).toBe(1);
    expect(runBranchCalls).toBe(1);

    // 4. Choosing "Set up & Continue" (Chinese UI) completes setup and proceeds automatically
    mockState.language = "zh-cn";
    setupShouldSucceed = true;
    mockState.informationResponses.push("立即配置并继续");
    await guardedPlayer.explainCurrentBranch();
    expect(setupCalls).toBe(2);
    expect(runBranchCalls).toBe(2);
    expect(guardedPlayer.getState().setupStatus.installed).toBe(true);

    // 5. Once fully configured, generation proceeds with zero prompts
    const messagesBefore = mockState.shownMessages.length;
    await guardedPlayer.explainCurrentBranch();
    expect(runBranchCalls).toBe(3);
    expect(mockState.shownMessages.length).toBe(messagesBefore);

    // 6. When installed=true but selected agent is unconfigured, prompts specifically for that agent
    configuredAgents = ["codex"];
    unconfiguredAgents = ["antigravity"];
    mockState.configuration.set("agentCodeWalk.preferredAgent", "antigravity");
    mockState.informationResponses.push("立即配置并继续");
    await guardedPlayer.explainCurrentBranch();
    expect(mockState.shownMessages.at(-1)).toContain("Antigravity");
    expect(setupCalls).toBe(3);
    expect(runBranchCalls).toBe(4);

    // Also cover English wording for an unconfigured selected agent
    mockState.language = "en";
    configuredAgents = ["codex"];
    unconfiguredAgents = ["antigravity"];
    mockState.informationResponses.push("Run anyway (manual setup)");
    await guardedPlayer.explainCurrentBranch();
    expect(mockState.shownMessages.at(-1)).toContain("Antigravity is not configured");
    expect(runBranchCalls).toBe(5);

    guardedPlayer.dispose();

    // 7. Failing inspectSetup falls back safely to UNKNOWN_SETUP_STATUS
    const failingInspectPlayer = new WalkthroughPlayer(
      new SessionStore(vscode.window.createOutputChannel("test", { log: true })),
      decorations as unknown as Record<ChangeKind, vscode.TextEditorDecorationType>,
      contextDecoration as unknown as vscode.TextEditorDecorationType,
      diffs,
      vscode.window.createOutputChannel("test", { log: true }),
      {
        inspectSetup: () => Promise.reject(new Error("permission denied")),
      },
    );
    const fallback = await failingInspectPlayer.refreshSetupStatus();
    expect(fallback).toEqual({ installed: false, configuredAgents: [], unconfiguredAgents: [] });
    failingInspectPlayer.dispose();
  });

  it("injects precomputed diff context and repo map while degrading gracefully on precompute failure", async () => {
    const capturedBranchDiffs: (string | undefined)[] = [];
    const capturedTopicMaps: (string | undefined)[] = [];

    const fastPlayer = new WalkthroughPlayer(
      new SessionStore(vscode.window.createOutputChannel("test", { log: true })),
      decorations as unknown as Record<ChangeKind, vscode.TextEditorDecorationType>,
      contextDecoration as unknown as vscode.TextEditorDecorationType,
      diffs,
      vscode.window.createOutputChannel("test", { log: true }),
      {
        inspectBranch: () =>
          Promise.resolve({
            isGitRepo: true,
            branch: "feat/fast",
            defaultBaseRef: "main",
            baseCandidates: ["main"],
            dirtyFileCount: 0,
          }),
        buildBranchContext: () => Promise.resolve("## Pre-computed Branch Diff Context"),
        buildTopicMap: () => Promise.resolve("## Repository Source Map\n- `src/lib.rs`"),
        runBranch: async (_root, options) => {
          capturedBranchDiffs.push(options.precomputedDiff);
          await writeSession(
            workspace.dataDirectory,
            workspace.workspaceRoot,
            buildWalkthrough(
              workspace.workspaceRoot,
              [
                buildStep({
                  id: "s1",
                  path: "src/lib.rs",
                  startLine: 1,
                  endLine: 3,
                  text: "pub fn ready() -> bool {\n    true\n}",
                }),
              ],
              { id: "fast-branch", kind: "branch" },
            ),
          );
          return { agent: "antigravity", text: "Published." };
        },
        runTopic: async (_root, options) => {
          capturedTopicMaps.push(options.repoMap);
          await writeSession(
            workspace.dataDirectory,
            workspace.workspaceRoot,
            buildWalkthrough(
              workspace.workspaceRoot,
              [
                buildStep({
                  id: "t1",
                  path: "src/lib.rs",
                  startLine: 1,
                  endLine: 3,
                  text: "pub fn ready() -> bool {\n    true\n}",
                  changeKind: "context",
                }),
              ],
              { id: "fast-topic", kind: "explanation" },
            ),
          );
          return { agent: "antigravity", text: "Published." };
        },
      },
    );

    await fastPlayer.explainCurrentBranch();
    await fastPlayer.explainTopic("Explain readiness");
    expect(capturedBranchDiffs).toEqual(["## Pre-computed Branch Diff Context"]);
    expect(capturedTopicMaps).toEqual(["## Repository Source Map\n- `src/lib.rs`"]);
    fastPlayer.dispose();

    // If precompute throws, walkthrough generation still runs without failing
    const resilientDiffs: (string | undefined)[] = [];
    const resilientPlayer = new WalkthroughPlayer(
      new SessionStore(vscode.window.createOutputChannel("test", { log: true })),
      decorations as unknown as Record<ChangeKind, vscode.TextEditorDecorationType>,
      contextDecoration as unknown as vscode.TextEditorDecorationType,
      diffs,
      vscode.window.createOutputChannel("test", { log: true }),
      {
        inspectBranch: () =>
          Promise.resolve({
            isGitRepo: true,
            branch: "feat/resilient",
            defaultBaseRef: "main",
            baseCandidates: ["main"],
            dirtyFileCount: 0,
          }),
        buildBranchContext: () => Promise.reject(new Error("git busy")),
        runBranch: async (_root, options) => {
          resilientDiffs.push(options.precomputedDiff);
          await writeSession(
            workspace.dataDirectory,
            workspace.workspaceRoot,
            buildWalkthrough(
              workspace.workspaceRoot,
              [
                buildStep({
                  id: "s1",
                  path: "src/lib.rs",
                  startLine: 1,
                  endLine: 3,
                  text: "pub fn ready() -> bool {\n    true\n}",
                }),
              ],
              { id: "resilient-branch", kind: "branch" },
            ),
          );
          return { agent: "antigravity", text: "Published." };
        },
      },
    );
    await resilientPlayer.explainCurrentBranch();
    expect(resilientDiffs).toEqual([undefined]);
    resilientPlayer.dispose();
  });
});

describe("groupByFile", () => {
  it("keeps the order in which files first appear and groups conceptual chapters separately", () => {
    const steps: StepSummary[] = [
      summary("ch", undefined, 1),
      summary("a", "src/one.rs", 2),
      summary("b", "src/two.rs", 3),
      summary("c", "src/one.rs", 4),
    ];
    const groups = groupByFile(steps, "Chapters");
    expect(groups.map((group) => group.path)).toEqual(["Chapters", "src/one.rs", "src/two.rs"]);
    expect(groups[0]?.conceptual).toBe(true);
    expect(groups[1]?.steps.map((step) => step.id)).toEqual(["a", "c"]);
  });

  it("returns nothing for an empty walkthrough", () => {
    expect(groupByFile([])).toEqual([]);
  });
});

function summary(id: string, filePath: string | undefined, position: number): StepSummary {
  return {
    id,
    position,
    title: id,
    ...(filePath === undefined ? {} : { path: filePath, startLine: 1 }),
    conceptual: filePath === undefined,
    changeKind: "modify",
    hasDiff: false,
    flowAfter: [],
    active: false,
    depth: 0,
    hasChildren: false,
    expanded: false,
    messageCount: 0,
    reviewState: "unread",
  };
}
