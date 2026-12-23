import path from "node:path";

import * as vscode from "vscode";

import { agentDisplayName } from "./agent-runner.js";
import { StepCodeLensProvider } from "./codelens.js";
import { StepDiffProvider } from "./diff.js";
import { isSafeGitRef } from "./git.js";
import { format, messagesFor } from "./i18n.js";
import { type AutoUpgradeStatus, IntegrationInstaller, VERSION } from "./installer.js";
import { WalkthroughPlayer, effectiveLanguage } from "./player.js";
import { SessionStore } from "./storage.js";
import { OVERVIEW_TARGET_ID } from "./threads.js";
import { configuredTrigger, writeCompanionTrigger } from "./trigger.js";
import type { BranchWalkthroughStyle, ChangeKind, ViewState, WalkthroughKind } from "./types.js";
import { WalkthroughViewProvider } from "./webview.js";

const VIEW_FOCUS_COMMANDS = [
  "agentCodeWalk.walkthrough.focus",
  "agentCodeWalk.walkthroughPrimary.focus",
] as const;

export const SETUP_PROMPT_DISMISSED_KEY = "agentCodeWalk.setupPromptDismissed";

export function activate(context: vscode.ExtensionContext): void {
  const output = vscode.window.createOutputChannel("Agent CodeWalk", { log: true });
  const decorations = createDecorations();
  const contextDecoration = createContextDecoration();
  const diffs = new StepDiffProvider();
  const store = new SessionStore(output);
  const installer = new IntegrationInstaller(context, output);
  const player = new WalkthroughPlayer(store, decorations, contextDecoration, diffs, output, {
    inspectSetup: () => installer.status(),
    runSetup: async () => {
      const installed = await installer.setup();
      await player.refreshSetupStatus();
      return installed;
    },
  });
  const provider = new WalkthroughViewProvider(context.extensionUri, player);
  const lenses = new StepCodeLensProvider(player);
  const status = createStatusBarItem();

  void writeCompanionTrigger(output, configuredTrigger());
  void installer.autoUpgradeIfInstalled().then(async (upgradeStatus) => {
    await player.refreshSetupStatus();
    await promptFirstTimeSetup(context, installer, player, output, upgradeStatus);
  });

  context.subscriptions.push(
    vscode.window.onDidChangeWindowState((windowState) => {
      if (windowState.focused) {
        void player.refreshBranchInfo();
        void player.refreshSetupStatus();
      }
    }),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration("agentCodeWalk.trigger")) {
        void writeCompanionTrigger(output, configuredTrigger());
      }
      if (event.affectsConfiguration("agentCodeWalk.preferredAgent")) {
        void player.refreshAvailableAgents();
      }
      if (
        event.affectsConfiguration("agentCodeWalk.reasoningEffort") ||
        event.affectsConfiguration("agentCodeWalk.language")
      ) {
        player.syncConfiguration();
      }
    }),
    output,
    player,
    provider,
    lenses,
    status,
    diffs.register(),
    contextDecoration,
    ...Object.values(decorations),
    vscode.window.registerWebviewViewProvider("agentCodeWalk.walkthrough", provider),
    vscode.window.registerWebviewViewProvider("agentCodeWalk.walkthroughPrimary", provider),
    vscode.languages.registerCodeLensProvider({ scheme: "file" }, lenses),
    player.onDidChangeState((state) => {
      updateStatusBar(status, state);
      void vscode.commands.executeCommand(
        "setContext",
        "agentCodeWalk.hasSession",
        state.stepCount > 0,
      );
    }),
    player.onDidPublishSession((session) => {
      void announce(
        session.walkthrough.kind,
        session.walkthrough.title,
        session.walkthrough.steps.length,
      );
    }),
    command("agentCodeWalk.openLatest", async () => {
      await reveal(output, VIEW_FOCUS_COMMANDS);
      await player.openLatest();
    }),
    command("agentCodeWalk.explainBranch", async () => {
      await reveal(output, VIEW_FOCUS_COMMANDS);
      await player.explainCurrentBranch();
    }),
    command("agentCodeWalk.explainBranchWithBase", async () => {
      await explainBranchWithBase(player, output);
    }),
    command("agentCodeWalk.explainCommits", async () => {
      await explainCommitsPrompt(player, output);
    }),
    command("agentCodeWalk.explainTopic", async () => {
      await explainTopicPrompt(player, output);
    }),
    command("agentCodeWalk.updateWalkthrough", async () => {
      await reveal(output, VIEW_FOCUS_COMMANDS);
      await player.updateActiveWalkthrough();
    }),
    command("agentCodeWalk.cancelGeneration", () => {
      player.cancelGeneration();
    }),
    command("agentCodeWalk.showOverview", async () => {
      await reveal(output, VIEW_FOCUS_COMMANDS);
      await player.showOverview();
    }),
    command("agentCodeWalk.previous", () => player.previous()),
    command("agentCodeWalk.next", () => player.next()),
    command("agentCodeWalk.switchMode", () => player.switchMode()),
    command("agentCodeWalk.showDiff", () => player.showDiff()),
    commandWithArgument("agentCodeWalk.goToStep", async (stepId) => {
      await player.selectStep(stepId);
    }),
    commandWithArgument("agentCodeWalk.toggleStep", async (stepId) => {
      await player.toggleStep(stepId);
    }),
    commandWithArgument("agentCodeWalk.askStep", async (stepId) => {
      await reveal(output, VIEW_FOCUS_COMMANDS);
      await player.focusAsk(stepId);
    }),
    command("agentCodeWalk.askSelection", async () => {
      await askAboutSelection(player, output);
    }),
    command("agentCodeWalk.copyReviewSummary", async () => {
      await copyReviewSummary(player);
    }),
    command("agentCodeWalk.expandAll", () => player.expandAll()),
    command("agentCodeWalk.collapseAll", () => player.collapseAll()),
    commandWithArgument("agentCodeWalk.showStepDiff", async (stepId) => {
      await player.selectStep(stepId);
      await player.showDiff();
    }),
    command("agentCodeWalk.jumpToStep", () => jumpToStep(player)),
    command("agentCodeWalk.delete", async () => {
      const choice = await vscode.window.showWarningMessage(
        "Delete the active Agent CodeWalk session? This cannot be undone.",
        { modal: true },
        "Delete",
      );
      if (choice === "Delete") {
        await player.deleteActive();
      }
    }),
    command("agentCodeWalk.setup", async () => {
      await installer.setup();
      await player.refreshSetupStatus();
    }),
    command("agentCodeWalk.diagnose", async () => {
      output.info(`Extension and companion version: ${VERSION}.`);
      output.info(`Loaded ${String(player.getState().sessions.length)} walkthrough session(s).`);
      await installer.diagnose();
    }),
    command("agentCodeWalk.uninstall", async () => {
      await installer.uninstall();
      await player.refreshSetupStatus();
    }),
  );
  player.start();
}

/**
 * Prompts a first-time user once on startup when local agent integrations have never been
 * configured yet, without nagging once dismissed or already installed.
 */
export async function promptFirstTimeSetup(
  context: { readonly globalState?: Pick<vscode.Memento, "get" | "update"> },
  installer: Pick<IntegrationInstaller, "status" | "setup">,
  player: Pick<WalkthroughPlayer, "refreshSetupStatus">,
  output: vscode.LogOutputChannel,
  upgradeStatus: AutoUpgradeStatus,
): Promise<void> {
  if (upgradeStatus !== "not-installed" || context.globalState === undefined) {
    return;
  }
  if (context.globalState.get<boolean>(SETUP_PROMPT_DISMISSED_KEY, false)) {
    return;
  }
  const setupStatus = await installer.status();
  if (setupStatus.installed) {
    return;
  }
  const chinese = effectiveLanguage().toLowerCase().startsWith("zh");
  const detectedNames = setupStatus.unconfiguredAgents.map(agentDisplayName);
  const detectedLabel = detectedNames.join(chinese ? "、" : ", ");
  const message =
    detectedNames.length > 0
      ? chinese
        ? `欢迎使用 Agent CodeWalk！首次使用需完成一次本地接入配置（已检测到：${detectedLabel}），配置后即可一键生成代码讲解。`
        : `Welcome to Agent CodeWalk! Run one-time local setup to connect your agent (detected: ${detectedLabel}) and start generating walkthroughs.`
      : chinese
        ? "欢迎使用 Agent CodeWalk！首次使用需完成一次本地 Agent 集成配置，让本机 Agent 加载 MCP 工具。"
        : "Welcome to Agent CodeWalk! Run one-time local setup so your local agent loads the Agent CodeWalk MCP server.";
  const setupAction = chinese ? "立即配置" : "Set up now";
  const openAction = chinese ? "打开侧边栏" : "Open sidebar";
  const dismissAction = chinese ? "不再提示" : "Don't ask again";
  const choice = await vscode.window.showInformationMessage(
    message,
    setupAction,
    openAction,
    dismissAction,
  );
  if (choice === setupAction) {
    await installer.setup();
    await player.refreshSetupStatus();
    await reveal(output, VIEW_FOCUS_COMMANDS);
  } else if (choice === openAction) {
    await reveal(output, VIEW_FOCUS_COMMANDS);
  } else if (choice === dismissAction) {
    await context.globalState.update(SETUP_PROMPT_DISMISSED_KEY, true);
  }
}

interface BasePick extends vscode.QuickPickItem {
  readonly baseRef?: string;
  readonly includeWorkingTree: boolean;
  readonly custom?: boolean;
}

interface StylePick extends vscode.QuickPickItem {
  readonly style: BranchWalkthroughStyle;
}

/** Lets the reader pick a comparison base ref and narrative style before generating. */
export async function explainBranchWithBase(
  player: WalkthroughPlayer,
  output: vscode.LogOutputChannel,
): Promise<void> {
  const language = effectiveLanguage();
  const chinese = language.toLowerCase().startsWith("zh");
  const info = await player.refreshBranchInfo();
  if (!info.isGitRepo) {
    await vscode.window.showInformationMessage(messagesFor(language).noGitRepo);
    return;
  }
  const picks: BasePick[] = [
    ...info.baseCandidates.map((candidate) => ({
      label: `${info.branch ?? "HEAD"} vs ${candidate}`,
      description:
        candidate === "HEAD"
          ? chinese
            ? "仅讲解当前工作区未提交改动"
            : "Uncommitted workspace changes only"
          : chinese
            ? "分支提交 + 当前工作区改动"
            : "Branch commits + uncommitted changes",
      baseRef: candidate,
      includeWorkingTree: true,
    })),
    ...(info.defaultBaseRef !== undefined && info.defaultBaseRef !== "HEAD"
      ? [
          {
            label: `${info.branch ?? "HEAD"} vs ${info.defaultBaseRef} (${chinese ? "仅已提交" : "committed only"})`,
            description: chinese
              ? "忽略未提交修改，只讲分支提交历史"
              : "Ignore uncommitted changes and explain commits only",
            baseRef: info.defaultBaseRef,
            includeWorkingTree: false,
          },
        ]
      : []),
    {
      label: chinese ? "自定义基线分支或 Commit…" : "Custom base ref or commit…",
      description: chinese ? "手动输入任意 Git 分支、标签或 SHA" : "Enter any Git branch, tag, or SHA",
      includeWorkingTree: true,
      custom: true,
    },
  ];
  const pickedBase = await vscode.window.showQuickPick<BasePick>(picks, {
    title: chinese ? "选择分支对比基线" : "Choose Branch Diff Base",
    placeHolder: chinese ? "选择要对比的基线分支或范围" : "Select base ref to compare against",
  });
  if (pickedBase === undefined) {
    return;
  }
  let baseRef = pickedBase.baseRef;
  if (pickedBase.custom === true) {
    const typed = await vscode.window.showInputBox({
      prompt: chinese ? "输入 Git 基线 ref（例如 main、origin/main、HEAD~3）" : "Enter a Git base ref (e.g. main, origin/main, HEAD~3)",
      placeHolder: info.defaultBaseRef ?? "main",
    });
    if (typed === undefined || typed.trim().length === 0) {
      return;
    }
    const trimmed = typed.trim();
    if (!isSafeGitRef(trimmed)) {
      await vscode.window.showWarningMessage(
        chinese ? `无效的 Git ref：${trimmed}` : `Invalid Git ref: ${trimmed}`,
      );
      return;
    }
    baseRef = trimmed;
  }

  const stylePicks: StylePick[] = [
    {
      label: chinese ? "核心脉络（推荐）" : "Core narrative (Recommended)",
      description: chinese ? "先总体设计，再讲核心改动代码块" : "Overall design first, then key logic blocks",
      style: "core",
    },
    {
      label: chinese ? "深度 Review" : "Deep review",
      description: chinese ? "聚焦边界条件、错误处理与潜在风险" : "Focus on edge cases, failure paths, and risks",
      style: "review",
    },
    {
      label: chinese ? "新人导读" : "Onboarding tour",
      description: chinese ? "补足更多未修改的上下游上下文" : "Include extra unchanged caller context",
      style: "onboarding",
    },
  ];
  const pickedStyle = await vscode.window.showQuickPick<StylePick>(stylePicks, {
    title: chinese ? "选择讲解视角" : "Choose Walkthrough Style",
    placeHolder: chinese ? "选择本次分支讲解的侧重点" : "Select narrative focus",
  });
  if (pickedStyle === undefined) {
    return;
  }
  await reveal(output, VIEW_FOCUS_COMMANDS);
  await player.explainCurrentBranch({
    ...(baseRef === undefined ? {} : { baseRef }),
    includeWorkingTree: pickedBase.includeWorkingTree,
    style: pickedStyle.style,
  });
}

/** Lets the reader pick recent commits (or commits since the active walkthrough) to explain standalone. */
export async function explainCommitsPrompt(
  player: WalkthroughPlayer,
  output: vscode.LogOutputChannel,
): Promise<void> {
  const language = effectiveLanguage();
  const chinese = language.toLowerCase().startsWith("zh");
  const info = await player.refreshBranchInfo();
  if (!info.isGitRepo) {
    await vscode.window.showInformationMessage(messagesFor(language).noGitRepo);
    return;
  }

  const commits = await player.listRecentCommits(15);
  const updateAvailable = player.getState().updateAvailable;
  const picks: BasePick[] = [];

  if (updateAvailable !== undefined) {
    const oldShort = updateAvailable.previousHeadCommit.slice(0, 7);
    const headShort = updateAvailable.currentHeadCommit.slice(0, 7);
    const latestSubject = updateAvailable.commits[0]?.subject;
    picks.push({
      label: chinese
        ? `仅讲解上次讲解之后的 ${String(updateAvailable.newCommitCount)} 个新提交`
        : `Explain only the ${String(updateAvailable.newCommitCount)} new commit(s) since active walkthrough`,
      description: `${oldShort}..${headShort}${latestSubject === undefined ? "" : ` · ${latestSubject}`}`,
      baseRef: updateAvailable.previousHeadCommit,
      includeWorkingTree: false,
    });
  }

  const headCommit = commits[0];
  if (headCommit?.hasParent === true) {
    picks.push({
      label: chinese ? `最近 1 个提交 (${headCommit.sha})` : `Latest commit (${headCommit.sha})`,
      description: headCommit.subject,
      baseRef: "HEAD~1",
      includeWorkingTree: false,
    });
  }

  for (const count of [2, 3]) {
    const oldest = commits[count - 1];
    if (oldest?.hasParent === true && headCommit !== undefined) {
      picks.push({
        label: chinese
          ? `最近 ${String(count)} 个提交 (${oldest.sha}..${headCommit.sha})`
          : `Latest ${String(count)} commits (${oldest.sha}..${headCommit.sha})`,
        description: headCommit.subject,
        baseRef: `HEAD~${String(count)}`,
        includeWorkingTree: false,
      });
    }
  }

  for (let index = 3; index < commits.length; index += 1) {
    const commit = commits[index];
    if (commit?.hasParent !== true) {
      continue;
    }
    const count = index + 1;
    picks.push({
      label: chinese
        ? `从 ${commit.sha} 到 HEAD（共 ${String(count)} 个提交）`
        : `From ${commit.sha} through HEAD (${String(count)} commits)`,
      description: commit.subject,
      baseRef: `${commit.fullSha}~1`,
      includeWorkingTree: false,
    });
  }

  if (info.dirtyFileCount > 0) {
    picks.push({
      label: chinese
        ? `仅讲解当前工作区未提交改动（${String(info.dirtyFileCount)} 个文件）`
        : `Uncommitted workspace changes only (${String(info.dirtyFileCount)} files)`,
      description: "HEAD vs working tree",
      baseRef: "HEAD",
      includeWorkingTree: true,
    });
  }

  if (picks.length === 0) {
    await vscode.window.showInformationMessage(
      chinese
        ? "当前仓库还没有可对比的新提交（需要至少 2 个提交或未提交改动）。"
        : "There are no comparable commits yet (need at least two commits or uncommitted edits).",
    );
    return;
  }

  const picked = await vscode.window.showQuickPick<BasePick>(picks, {
    title: chinese ? "单独讲解新提交" : "Explain New Commits",
    placeHolder: chinese
      ? "选择要单独讲解的新提交范围（仅讲所选提交，不影响已有讲解）"
      : "Pick which new commits to explain in a standalone walkthrough",
  });
  if (picked?.baseRef === undefined) {
    return;
  }
  await reveal(output, VIEW_FOCUS_COMMANDS);
  await player.explainNewCommits(picked.baseRef, picked.includeWorkingTree);
}

/** Prompts for a codebase flow, feature, or module topic and starts an explanation walkthrough. */
export async function explainTopicPrompt(
  player: WalkthroughPlayer,
  output: vscode.LogOutputChannel,
): Promise<void> {
  const language = effectiveLanguage();
  const chinese = language.toLowerCase().startsWith("zh");
  const typed = await vscode.window.showInputBox({
    title: chinese ? "讲解代码库或模块流程" : "Explain Codebase or Module",
    prompt: chinese
      ? "描述你想了解的整体流程、功能、组件或模块"
      : "Describe the overall flow, feature, component, or module to explain",
    placeHolder: chinese
      ? "例如：整体架构与主流程 / KV cache 调度与 slab 管理"
      : "e.g. overall architecture and end-to-end flow / authentication middleware",
  });
  if (typed === undefined || typed.trim().length === 0) {
    return;
  }
  await reveal(output, VIEW_FOCUS_COMMANDS);
  await player.explainTopic(typed.trim());
}

/** Sends the active editor selection directly into the walkthrough's Q&A panel. */
export async function askAboutSelection(
  player: WalkthroughPlayer,
  output: vscode.LogOutputChannel,
): Promise<void> {
  const state = player.getState();
  const language = effectiveLanguage();
  if (state.stepCount === 0) {
    await vscode.window.showInformationMessage(messagesFor(language).noWalkthrough);
    return;
  }
  const editor = vscode.window.activeTextEditor;
  const selection = editor?.selection;
  if (editor === undefined || selection === undefined) {
    await reveal(output, VIEW_FOCUS_COMMANDS);
    await player.focusAsk(state.step?.id ?? OVERVIEW_TARGET_ID);
    return;
  }
  const chinese = language.toLowerCase().startsWith("zh");
  const startLine = selection.start.line + 1;
  const endLine = selection.end.line + 1;
  const lines: string[] = [];
  for (let line = selection.start.line; line <= selection.end.line; line += 1) {
    lines.push(editor.document.lineAt(line).text);
  }
  const selectedCode = lines.join("\n").trim();
  const question = await vscode.window.showInputBox({
    title: chinese ? "在 Agent CodeWalk 中追问选中代码" : "Ask About Selected Code",
    prompt: chinese ? "输入你想问的问题" : "What would you like to ask about this selection?",
    placeHolder: chinese ? "例如：这段代码在整体分支设计中起什么作用？" : "e.g. How does this block fit into the overall branch design?",
  });
  if (question === undefined || question.trim().length === 0) {
    return;
  }
  const folderRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  const relative =
    folderRoot === undefined
      ? path.basename(editor.document.fileName)
      : path.relative(folderRoot, editor.document.fileName).replaceAll("\\", "/");
  const targetId = state.panel === "overview" ? OVERVIEW_TARGET_ID : (state.step?.id ?? OVERVIEW_TARGET_ID);
  await reveal(output, VIEW_FOCUS_COMMANDS);
  await player.askQuestion(targetId, question, {
    selectionPath: relative,
    selectionRange: `${String(startLine)}-${String(endLine)}`,
    ...(selectedCode.length > 0 ? { selectionCode: selectedCode } : {}),
  });
}

/** Copies local Q&A notes and flagged review questions to the clipboard. */
export async function copyReviewSummary(player: WalkthroughPlayer): Promise<void> {
  const language = effectiveLanguage();
  const markdown = player.exportReviewMarkdown();
  if (markdown === undefined) {
    await vscode.window.showInformationMessage(messagesFor(language).noWalkthrough);
    return;
  }
  await vscode.env.clipboard.writeText(markdown);
  const chinese = language.toLowerCase().startsWith("zh");
  await vscode.window.showInformationMessage(
    chinese ? "已复制讲解追问与批注摘要到剪贴板。" : "Copied walkthrough questions and notes to the clipboard.",
  );
}

/** Focuses the first view that will accept it. */
async function reveal(
  output: vscode.LogOutputChannel,
  commands: readonly string[],
): Promise<void> {
  for (const identifier of commands) {
    try {
      await vscode.commands.executeCommand(identifier);
      return;
    } catch {
      continue;
    }
  }
  output.warn("No Agent CodeWalk view could be revealed; playing the walkthrough anyway.");
}

interface StepPick extends vscode.QuickPickItem {
  readonly stepId: string;
}

/** Offers every step of the active walkthrough in one searchable list. */
export async function jumpToStep(player: WalkthroughPlayer): Promise<void> {
  const language = effectiveLanguage();
  const state = player.getState();
  if (state.steps.length === 0) {
    await vscode.window.showInformationMessage(messagesFor(language).noWalkthrough);
    return;
  }
  const picks: StepPick[] = state.steps.map((step) => ({
    label: `${String(step.position)}. ${step.title}`,
    description:
      step.path !== undefined && step.startLine !== undefined
        ? `${step.path}:${String(step.startLine)}`
        : messagesFor(language).chaptersGroup,
    ...(step.active ? { detail: "Current step" } : {}),
    stepId: step.id,
  }));
  const picked = await vscode.window.showQuickPick<StepPick>(picks, {
    title: state.title ?? "Agent CodeWalk",
    placeHolder: "Jump to a step",
  });
  if (picked !== undefined) {
    await player.selectStep(picked.stepId);
  }
}

async function announce(
  kind: WalkthroughKind,
  title: string,
  stepCount: number,
): Promise<void> {
  const enabled = vscode.workspace
    .getConfiguration("agentCodeWalk")
    .get<boolean>("notifyOnPublish", true);
  if (!enabled) {
    return;
  }
  const messages = messagesFor(effectiveLanguage());
  const template =
    kind === "branch"
      ? messages.branchPublishedNotice
      : kind === "explanation"
        ? messages.explanationPublishedNotice
        : messages.publishedNotice;
  const choice = await vscode.window.showInformationMessage(
    format(template, title, stepCount),
    messages.openWalkthrough,
  );
  if (choice === messages.openWalkthrough) {
    await vscode.commands.executeCommand("agentCodeWalk.openLatest");
  }
}

function createStatusBarItem(): vscode.StatusBarItem {
  const item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
  item.command = "agentCodeWalk.jumpToStep";
  item.tooltip = "Jump to an Agent CodeWalk step";
  return item;
}

export function updateStatusBar(item: vscode.StatusBarItem, state: ViewState): void {
  if (state.stepCount === 0) {
    item.hide();
    return;
  }
  item.text = `$(list-ordered) CodeWalk ${String(state.stepNumber)}/${String(state.stepCount)}`;
  item.show();
}

function command(identifier: string, callback: () => unknown): vscode.Disposable {
  return vscode.commands.registerCommand(identifier, callback);
}

/** Registers a command whose only argument is a step identifier, rejecting anything else. */
function commandWithArgument(
  identifier: string,
  callback: (stepId: string) => Promise<void>,
): vscode.Disposable {
  return vscode.commands.registerCommand(identifier, async (stepId: unknown) => {
    if (typeof stepId !== "string" || stepId.length === 0) {
      throw new Error(`${identifier} requires a step identifier`);
    }
    await callback(stepId);
  });
}

function createDecorations(): Readonly<Record<ChangeKind, vscode.TextEditorDecorationType>> {
  const common: vscode.DecorationRenderOptions = {
    isWholeLine: true,
    borderWidth: "0 0 0 3px",
    borderStyle: "solid",
    overviewRulerLane: vscode.OverviewRulerLane.Right,
  };
  return {
    add: vscode.window.createTextEditorDecorationType({
      ...common,
      backgroundColor: new vscode.ThemeColor("diffEditor.insertedLineBackground"),
      borderColor: new vscode.ThemeColor("gitDecoration.addedResourceForeground"),
      overviewRulerColor: new vscode.ThemeColor("gitDecoration.addedResourceForeground"),
    }),
    modify: vscode.window.createTextEditorDecorationType({
      ...common,
      backgroundColor: new vscode.ThemeColor("diffEditor.modifiedLineBackground"),
      borderColor: new vscode.ThemeColor("gitDecoration.modifiedResourceForeground"),
      overviewRulerColor: new vscode.ThemeColor("gitDecoration.modifiedResourceForeground"),
    }),
    delete: vscode.window.createTextEditorDecorationType({
      ...common,
      backgroundColor: new vscode.ThemeColor("diffEditor.removedLineBackground"),
      borderColor: new vscode.ThemeColor("gitDecoration.deletedResourceForeground"),
      overviewRulerColor: new vscode.ThemeColor("gitDecoration.deletedResourceForeground"),
    }),
    rename: vscode.window.createTextEditorDecorationType({
      ...common,
      backgroundColor: new vscode.ThemeColor("editor.wordHighlightBackground"),
      borderColor: new vscode.ThemeColor("gitDecoration.renamedResourceForeground"),
      overviewRulerColor: new vscode.ThemeColor("gitDecoration.renamedResourceForeground"),
    }),
    context: vscode.window.createTextEditorDecorationType({
      ...common,
      backgroundColor: new vscode.ThemeColor("editor.wordHighlightBackground"),
      borderColor: new vscode.ThemeColor("editorInfo.foreground"),
      overviewRulerColor: new vscode.ThemeColor("editorInfo.foreground"),
    }),
  };
}

function createContextDecoration(): vscode.TextEditorDecorationType {
  return vscode.window.createTextEditorDecorationType({
    isWholeLine: true,
    borderWidth: "0 0 0 2px",
    borderStyle: "dotted",
    borderColor: new vscode.ThemeColor("editorLineNumber.foreground"),
    overviewRulerLane: vscode.OverviewRulerLane.Right,
    overviewRulerColor: new vscode.ThemeColor("editorLineNumber.foreground"),
  });
}
