import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";

import * as vscode from "vscode";

import {
  agentDisplayName,
  buildCliEnvironment,
  listInstalledLocalAgents,
  runBranchWalkthrough,
  runFollowUpQuestion,
  runTopicExplanation,
  runUpdateWalkthrough,
  type AgentProgressUpdate,
  type AgentRunResult,
  type BranchPromptOptions,
  type QuestionPromptOptions,
  type TopicPromptOptions,
  type UpdatePromptOptions,
} from "./agent-runner.js";
import { resolveAnchor } from "./anchors.js";
import type { StepDiffProvider } from "./diff.js";
import {
  EMPTY_BRANCH_INFO,
  inspectGitBranch,
  inspectWalkthroughUpdates,
  listRecentCommits,
  prepareBranchDiffContext,
  prepareTopicRepoMap,
} from "./git.js";
import { EMPTY_GRAPH, buildGraph } from "./graph.js";
import { messagesFor, parseLanguagePreference, resolveLanguage } from "./i18n.js";
import { UNKNOWN_SETUP_STATUS, VERSION, inspectSetupStatus } from "./installer.js";
import { staleCompanion } from "./staleness.js";
import { SessionStore, candidateRoots, type StoredWalkthrough } from "./storage.js";
import {
  OVERVIEW_TARGET_ID,
  appendThreadMessage,
  buildReviewMarkdown,
  computeInlineDiff,
  deleteThreads,
  hasSavedThreads,
  loadThreads,
  migrateThreads,
  saveThreads,
  toggleMessagePin,
  withReviewState,
} from "./threads.js";
import { ancestorsOf, expandedForDepth, visibleOrder } from "./tree.js";
import type {
  ActivePanel,
  AskStatus,
  BranchInfo,
  BranchWalkthroughStyle,
  ChangeHunk,
  ChangeKind,
  ChapterChildSummary,
  ExplanationMode,
  GenerationStatus,
  InlineDiffLine,
  LanguagePreference,
  LocalCliAgent,
  PreferredAgent,
  ReasoningEffort,
  RecentCommit,
  SessionSummary,
  SetupStatus,
  StepBreadcrumb,
  StepGraph,
  StepGroup,
  StepLink,
  StepSummary,
  UncoveredFileGroup,
  ViewState,
  Walkthrough,
  WalkthroughStep,
  WalkthroughThreads,
  WalkthroughUpdateAvailability,
} from "./types.js";

/** Slowest acceptable fallback poll when the filesystem watch cannot be trusted. */
const MINIMUM_REFRESH_MILLISECONDS = 500;
const MAXIMUM_REFRESH_MILLISECONDS = 30_000;

/** One step of a document, already resolved against its current content. */
export interface LocatedStep {
  readonly step: WalkthroughStep;
  readonly position: number;
  readonly startLine: number;
  readonly endLine: number;
  readonly active: boolean;
}

export interface ExplainBranchOptions {
  readonly baseRef?: string;
  readonly includeWorkingTree?: boolean;
  readonly style?: BranchWalkthroughStyle;
  readonly commitsOnly?: boolean;
}

export interface AskSelectionContext {
  readonly selectionPath?: string;
  readonly selectionRange?: string;
  readonly selectionCode?: string;
}

export interface PlayerDependencies {
  readonly inspectBranch?: (workspaceRoot: string) => Promise<BranchInfo>;
  readonly inspectUpdates?: (
    workspaceRoot: string,
    walkthrough: Walkthrough,
  ) => Promise<WalkthroughUpdateAvailability | undefined>;
  readonly listCommits?: (workspaceRoot: string, limit?: number) => Promise<readonly RecentCommit[]>;
  readonly buildBranchContext?: (
    workspaceRoot: string,
    options: { readonly baseRef?: string; readonly includeWorkingTree: boolean },
  ) => Promise<string | undefined>;
  readonly buildTopicMap?: (workspaceRoot: string, topic: string) => Promise<string | undefined>;
  readonly listAgents?: () => Promise<readonly LocalCliAgent[]>;
  readonly inspectSetup?: () => Promise<SetupStatus>;
  readonly runSetup?: () => Promise<boolean>;
  readonly runBranch?: (
    workspaceRoot: string,
    options: Omit<BranchPromptOptions, "agent"> & {
      readonly preferredAgent: PreferredAgent;
      readonly effort?: ReasoningEffort;
      readonly timeoutMs?: number;
      readonly env?: NodeJS.ProcessEnv;
    },
    callbacks: {
      readonly signal: AbortSignal;
      readonly onAgentSelected: (agent: LocalCliAgent) => void;
      readonly onProgress: (update: AgentProgressUpdate) => void;
    },
  ) => Promise<AgentRunResult>;
  readonly runTopic?: (
    workspaceRoot: string,
    options: Omit<TopicPromptOptions, "agent"> & {
      readonly preferredAgent: PreferredAgent;
      readonly effort?: ReasoningEffort;
      readonly timeoutMs?: number;
      readonly env?: NodeJS.ProcessEnv;
    },
    callbacks: {
      readonly signal: AbortSignal;
      readonly onAgentSelected: (agent: LocalCliAgent) => void;
      readonly onProgress: (update: AgentProgressUpdate) => void;
    },
  ) => Promise<AgentRunResult>;
  readonly runUpdate?: (
    workspaceRoot: string,
    options: Omit<UpdatePromptOptions, "agent"> & {
      readonly preferredAgent: PreferredAgent;
      readonly effort?: ReasoningEffort;
      readonly timeoutMs?: number;
      readonly env?: NodeJS.ProcessEnv;
    },
    callbacks: {
      readonly signal: AbortSignal;
      readonly onAgentSelected: (agent: LocalCliAgent) => void;
      readonly onProgress: (update: AgentProgressUpdate) => void;
    },
  ) => Promise<AgentRunResult>;
  readonly runQuestion?: (
    workspaceRoot: string,
    options: QuestionPromptOptions & {
      readonly preferredAgent: PreferredAgent;
      readonly effort?: ReasoningEffort;
      readonly timeoutMs?: number;
      readonly env?: NodeJS.ProcessEnv;
    },
    callbacks: {
      readonly signal: AbortSignal;
      readonly onProgress: (update: AgentProgressUpdate) => void;
    },
  ) => Promise<AgentRunResult>;
}

const EMPTY_THREADS: WalkthroughThreads = { walkthroughId: "", targets: {} };

export class WalkthroughPlayer implements vscode.Disposable {
  private readonly stateEmitter = new vscode.EventEmitter<ViewState>();
  private readonly publishEmitter = new vscode.EventEmitter<StoredWalkthrough>();
  private sessions: readonly StoredWalkthrough[] = [];
  private active: StoredWalkthrough | undefined;
  private mode: ExplanationMode = "graph";
  private panel: ActivePanel = "step";
  /** Steps whose children are showing. Seeded from `initialDepth` for each session. */
  private expanded = new Set<string>();
  private index = 0;
  private stale = false;
  private relocated = false;
  private inlineDiff: InlineDiffLine[] = [];
  private error: string | undefined;
  private refreshTimer: NodeJS.Timeout | undefined;
  private watcher: vscode.Disposable | undefined;
  private known = new Set<string>();
  private started = false;
  private branchInfo: BranchInfo = EMPTY_BRANCH_INFO;
  private updateAvailable: WalkthroughUpdateAvailability | undefined;
  private availableAgents: readonly LocalCliAgent[] = [];
  private setupStatus: SetupStatus = UNKNOWN_SETUP_STATUS;
  private generation: GenerationStatus = { running: false };
  private generationController: AbortController | undefined;
  private ask: AskStatus = { running: false };
  private askController: AbortController | undefined;
  private threads: WalkthroughThreads = EMPTY_THREADS;
  private pendingAskTargetId: string | undefined;
  private pendingAskPrefill: string | undefined;

  /** Fires whenever the rendered state changes. */
  public readonly onDidChangeState = this.stateEmitter.event;

  /** Fires when a session appears that this session has not seen before. */
  public readonly onDidPublishSession = this.publishEmitter.event;

  public constructor(
    private readonly store: SessionStore,
    private readonly decorations: Readonly<Record<ChangeKind, vscode.TextEditorDecorationType>>,
    private readonly context: vscode.TextEditorDecorationType,
    private readonly diffs: StepDiffProvider,
    private readonly output: vscode.LogOutputChannel,
    private readonly deps: PlayerDependencies = {},
  ) {}

  public start(): void {
    const configured = vscode.workspace
      .getConfiguration("agentCodeWalk")
      .get<number>("refreshInterval", 4000);
    const interval = Math.max(
      MINIMUM_REFRESH_MILLISECONDS,
      Math.min(configured, MAXIMUM_REFRESH_MILLISECONDS),
    );
    this.refreshTimer = setInterval(() => void this.refresh(), interval);
    this.watcher = this.store.watch(() => void this.refresh());
    void this.refreshBranchInfo();
    void this.refreshAvailableAgents();
    void this.refreshSetupStatus();
    // Emit once after the first load even when nothing was published, so that the
    // status bar and the `hasSession` context key start from a known state.
    void this.refresh().then(() => {
      this.emit();
    });
  }

  public async refreshBranchInfo(): Promise<BranchInfo> {
    const root = await this.resolvePrimaryWorkspaceRoot();
    if (root === undefined) {
      this.branchInfo = EMPTY_BRANCH_INFO;
      this.updateAvailable = undefined;
      this.emit();
      return this.branchInfo;
    }
    const inspect = this.deps.inspectBranch ?? inspectGitBranch;
    this.branchInfo = await inspect(root);
    this.updateAvailable = await this.computeUpdateAvailability();
    this.emit();
    return this.branchInfo;
  }

  /** Re-checks whether new Git commits have landed since the active walkthrough was published. */
  public async refreshUpdateAvailability(): Promise<WalkthroughUpdateAvailability | undefined> {
    const next = await this.computeUpdateAvailability();
    const changed = JSON.stringify(this.updateAvailable) !== JSON.stringify(next);
    this.updateAvailable = next;
    if (changed) {
      this.emit();
    }
    return this.updateAvailable;
  }

  /** Refreshes the locally installed agent CLIs shown in the sidebar selector. */
  public async refreshAvailableAgents(): Promise<readonly LocalCliAgent[]> {
    const list = this.deps.listAgents ?? listInstalledLocalAgents;
    this.availableAgents = await list();
    this.emit();
    return this.availableAgents;
  }

  /** Refreshes whether local agent integrations have been configured via setup. */
  public async refreshSetupStatus(): Promise<SetupStatus> {
    const inspect = this.deps.inspectSetup ?? (() => inspectSetupStatus());
    try {
      this.setupStatus = await inspect();
    } catch {
      this.setupStatus = UNKNOWN_SETUP_STATUS;
    }
    this.emit();
    return this.setupStatus;
  }

  /** Persists the user's preferred local agent CLI and updates the sidebar immediately. */
  public async setPreferredAgent(agent: PreferredAgent): Promise<void> {
    await vscode.workspace
      .getConfiguration("agentCodeWalk")
      .update("preferredAgent", agent, vscode.ConfigurationTarget.Global);
    this.emit();
  }

  /** Persists the user's chosen reasoning effort level and updates the sidebar immediately. */
  public async setReasoningEffort(effort: ReasoningEffort): Promise<void> {
    await vscode.workspace
      .getConfiguration("agentCodeWalk")
      .update("reasoningEffort", effort, vscode.ConfigurationTarget.Global);
    this.emit();
  }

  /** Persists the user's chosen display and walkthrough generation language. */
  public async setLanguagePreference(language: LanguagePreference): Promise<void> {
    await vscode.workspace
      .getConfiguration("agentCodeWalk")
      .update("language", language, vscode.ConfigurationTarget.Global);
    this.emit();
  }

  /** Re-emits sidebar state after user configuration changes outside the webview. */
  public syncConfiguration(): void {
    this.emit();
  }

  public async refresh(): Promise<void> {
    const result = await this.store.load();
    const previous = this.sessions.map((session) => session.walkthrough.id).join("\0");
    this.sessions = result.sessions;
    const previousActiveId = this.active?.walkthrough.id;
    if (this.active !== undefined) {
      const identifier = this.active.walkthrough.id;
      this.active = this.sessions.find((session) => session.walkthrough.id === identifier);
    }
    if (this.active === undefined) {
      this.active = this.sessions[0];
      this.index = 0;
      if (this.active !== undefined) {
        this.resetExpansion();
        this.panel = shouldStartOnOverview(this.active.walkthrough) ? "overview" : "step";
        this.threads = await this.loadOrMigrateThreads(this.active);
      } else {
        this.threads = EMPTY_THREADS;
      }
      this.updateAvailable = await this.computeUpdateAvailability();
    } else if (this.active.walkthrough.id !== previousActiveId) {
      this.threads = await this.loadOrMigrateThreads(this.active);
      this.updateAvailable = await this.computeUpdateAvailability();
    }
    this.error =
      result.errors.length > 0
        ? `${String(result.errors.length)} session file(s) were ignored as invalid.`
        : undefined;
    this.announceNewSessions();
    if (previous !== this.sessions.map((session) => session.walkthrough.id).join("\0")) {
      this.emit();
    } else if (result.errors.length > 0) {
      this.emit();
    }
  }

  public async openLatest(): Promise<void> {
    await this.refresh();
    this.active = this.sessions[0];
    this.index = 0;
    this.pendingAskTargetId = undefined;
    this.pendingAskPrefill = undefined;
    this.resetExpansion();
    if (this.active === undefined) {
      this.threads = EMPTY_THREADS;
      this.updateAvailable = undefined;
      this.emit();
      return;
    }
    this.threads = await this.loadOrMigrateThreads(this.active);
    this.updateAvailable = await this.computeUpdateAvailability();
    if (shouldStartOnOverview(this.active.walkthrough)) {
      await this.showOverview();
      return;
    }
    this.panel = "step";
    await this.showCurrentStep();
  }

  /** Opens as many levels as the reader configured, for the active walkthrough. */
  private resetExpansion(): void {
    const levels = vscode.workspace
      .getConfiguration("agentCodeWalk")
      .get<number>("initialDepth", 2);
    this.expanded = expandedForDepth(this.steps(), Math.max(1, levels));
  }

  public async select(sessionId: string): Promise<void> {
    const selected = this.sessions.find((session) => session.walkthrough.id === sessionId);
    if (selected === undefined) {
      this.error = "The selected walkthrough no longer exists.";
      this.emit();
      return;
    }
    this.active = selected;
    this.index = 0;
    this.pendingAskTargetId = undefined;
    this.pendingAskPrefill = undefined;
    this.resetExpansion();
    this.threads = await this.loadOrMigrateThreads(selected);
    this.updateAvailable = await this.computeUpdateAvailability();
    if (shouldStartOnOverview(selected.walkthrough)) {
      await this.showOverview();
      return;
    }
    this.panel = "step";
    await this.showCurrentStep();
  }

  /** Switches the sidebar to the top-down overall design & diagram view. */
  public async showOverview(): Promise<void> {
    this.panel = "overview";
    this.stale = false;
    this.relocated = false;
    this.inlineDiff = [];
    this.clearDecorations();
    this.emit();
    await Promise.resolve();
  }

  /** Moves from the overview landing page into block-by-block code reading. */
  public async startReading(): Promise<void> {
    if (this.active === undefined) {
      return;
    }
    this.panel = "step";
    await this.showCurrentStep();
  }

  /**
   * Goes to a step, revealing it and its detail.
   */
  public async selectStep(stepId: string): Promise<void> {
    for (const ancestor of ancestorsOf(this.steps(), stepId)) {
      this.expanded.add(ancestor);
    }
    if (this.hasChildren(stepId)) {
      this.expanded.add(stepId);
    }
    this.panel = "step";
    await this.moveTo(stepId);
  }

  /** Handles a click on a step's row. */
  public async activateStep(stepId: string): Promise<void> {
    const isCurrent = this.panel === "step" && this.currentStep()?.id === stepId;
    if (isCurrent && this.expanded.has(stepId) && this.hasChildren(stepId)) {
      await this.toggleStep(stepId);
      return;
    }
    await this.selectStep(stepId);
  }

  /** Moves to a step that is already visible, without changing what is open. */
  private async moveTo(stepId: string): Promise<void> {
    const position = this.order().indexOf(stepId);
    if (position < 0) {
      this.error = "That step is not part of the active walkthrough.";
      this.emit();
      return;
    }
    this.index = position;
    await this.showCurrentStep();
  }

  /** Moves to the next step the reader should see. */
  public async next(): Promise<void> {
    if (this.panel === "overview") {
      await this.startReading();
      return;
    }
    const current = this.currentStep();
    if (current !== undefined && !this.expanded.has(current.id) && this.hasChildren(current.id)) {
      this.expanded.add(current.id);
    }
    const count = this.order().length;
    if (count === 0) {
      return;
    }
    this.index = Math.min(this.index + 1, count - 1);
    await this.showCurrentStep();
  }

  /** Whether any step names this one as its parent. */
  private hasChildren(stepId: string): boolean {
    return this.steps().some((step) => step.parentId === stepId);
  }

  public async previous(): Promise<void> {
    if (this.panel === "overview") {
      return;
    }
    this.index = Math.max(this.index - 1, 0);
    await this.showCurrentStep();
  }

  public async switchMode(): Promise<void> {
    await this.setMode(this.mode === "graph" ? "file" : "graph");
  }

  /** Opens or closes one step's children. */
  public async toggleStep(stepId: string): Promise<void> {
    if (this.expanded.has(stepId)) {
      const current = this.currentStep()?.id;
      this.expanded.delete(stepId);
      if (current !== undefined && ancestorsOf(this.steps(), current).includes(stepId)) {
        await this.moveTo(stepId);
        return;
      }
    } else {
      this.expanded.add(stepId);
    }
    this.emit();
  }

  /** Opens every step that has children. */
  public async expandAll(): Promise<void> {
    this.expanded = new Set(this.steps().map((step) => step.id));
    this.emit();
    await Promise.resolve();
  }

  /** Closes everything back to the top level. */
  public async collapseAll(): Promise<void> {
    const current = this.currentStep()?.id;
    this.expanded = new Set();
    if (current !== undefined) {
      const roots = this.steps().filter((step) => step.depth === 0);
      const containing = ancestorsOf(this.steps(), current).at(-1);
      const target = containing ?? (roots.some((step) => step.id === current) ? current : undefined);
      if (target !== undefined) {
        await this.moveTo(target);
        return;
      }
    }
    this.emit();
  }

  /** Switches order while keeping the reader on the step they were looking at. */
  public async setMode(mode: ExplanationMode): Promise<void> {
    const currentIdentifier = this.currentStep()?.id;
    this.mode = mode;
    if (currentIdentifier !== undefined) {
      const position = this.order().indexOf(currentIdentifier);
      this.index = position < 0 ? 0 : position;
    }
    if (this.panel === "step") {
      await this.showCurrentStep();
    } else {
      this.emit();
    }
  }

  /** Opens the before/after diff for the active step. */
  public async showDiff(): Promise<void> {
    const step = this.currentStep();
    if (step === undefined || this.active === undefined) {
      return;
    }
    if (step.previousText === undefined || step.path === undefined || step.anchor === undefined) {
      this.error = `“${step.title}” added new code, so there is nothing to compare it with.`;
      this.emit();
      return;
    }
    let currentText = "";
    if (step.targetAvailable) {
      try {
        const targetPath = await resolveWorkspaceFile(this.active.workspaceRoot, step.path);
        const document = await vscode.workspace.openTextDocument(vscode.Uri.file(targetPath));
        const resolved = resolveAnchor(document.getText(), step.anchor);
        currentText = sliceLines(
          document.getText(),
          resolved?.startLine ?? step.anchor.startLine,
          resolved?.endLine ?? step.anchor.endLine,
        );
      } catch (error) {
        this.output.warn(`Cannot read ${step.path} for a diff: ${errorMessage(error)}`);
      }
    }
    await this.diffs.show(step, currentText);
  }

  /**
   * Opens any workspace-confined file and line cited in the remaining-files list or in a
   * Q&A answer, without losing the reader's position in the walkthrough.
   */
  public async openFileAt(
    relativePath: string,
    startLine: number,
    endLine?: number,
  ): Promise<void> {
    const root = this.active?.workspaceRoot ?? (await this.resolvePrimaryWorkspaceRoot());
    if (root === undefined) {
      return;
    }
    try {
      const targetPath = await resolveWorkspaceFile(root, relativePath);
      const document = await vscode.workspace.openTextDocument(vscode.Uri.file(targetPath));
      const editor = await vscode.window.showTextDocument(document, {
        preview: true,
        preserveFocus: false,
      });
      const clampedStart = Math.max(1, Math.min(startLine, Math.max(1, document.lineCount)));
      const clampedEnd = Math.max(
        clampedStart,
        Math.min(endLine ?? clampedStart, Math.max(1, document.lineCount)),
      );
      const range = lineRange(document, clampedStart, clampedEnd);
      editor.revealRange(range, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
    } catch (error) {
      this.error = `Cannot open ${relativePath}: ${errorMessage(error)}`;
      this.emit();
    }
  }

  /** Re-focuses the active code block after browsing cited files or definitions. */
  public async returnToCurrentStep(): Promise<void> {
    if (this.active === undefined) {
      return;
    }
    this.panel = "step";
    await this.showCurrentStep();
  }

  /** Generates a core-narrative branch diff walkthrough via the user's local agent CLI. */
  public async explainCurrentBranch(options: ExplainBranchOptions = {}): Promise<void> {
    if (this.generation.running) {
      return;
    }
    const language = effectiveLanguage();
    const root = await this.resolvePrimaryWorkspaceRoot();
    if (root === undefined) {
      this.generation = { running: false, error: messagesFor(language).noGitRepo };
      this.emit();
      return;
    }
    const branchInfo = await this.refreshBranchInfo();
    if (!branchInfo.isGitRepo) {
      this.generation = { running: false, error: messagesFor(language).noGitRepo };
      this.emit();
      return;
    }

    const baseRef = options.baseRef ?? branchInfo.defaultBaseRef;
    const includeWorkingTree = options.includeWorkingTree ?? true;
    const style = options.style ?? configuredBranchStyle();
    const commitsOnly = options.commitsOnly === true;
    const executeBranch =
      this.deps.runBranch ??
      ((workspaceRoot, promptOptions, callbacks) =>
        runBranchWalkthrough(workspaceRoot, promptOptions, callbacks));
    const precomputeDiff =
      this.deps.buildBranchContext ??
      ((workspaceRoot, diffOptions) => prepareBranchDiffContext(workspaceRoot, diffOptions));

    await this.runWalkthroughGeneration({
      language,
      initialStage: commitsOnly
        ? messagesFor(language).explainCommitsTitle
        : messagesFor(language).generatingTitle,
      ...(baseRef === undefined ? {} : { baseRef }),
      logLabel: commitsOnly ? "New commits walkthrough" : "Branch walkthrough",
      missingPublishError: language.toLowerCase().startsWith("zh")
        ? commitsOnly
          ? "Agent 已结束运行，但没有发布新的提交讲解。请确认已运行「配置 Agent 集成」且所选提交范围存在改动。"
          : "Agent 已结束运行，但没有发布新的分支讲解。请确认已运行「配置 Agent 集成」且当前分支存在改动。"
        : commitsOnly
          ? "The agent finished without publishing a walkthrough for the selected commits. Confirm Setup Agent Integrations was run and that the commit range has changes."
          : "The agent finished without publishing a new walkthrough. Confirm Setup Agent Integrations was run and that this branch has changes.",
      run: async (commonOptions, callbacks) => {
        const precomputedDiff = await safePrecompute(() =>
          precomputeDiff(root, {
            ...(baseRef === undefined ? {} : { baseRef }),
            includeWorkingTree,
          }),
        );
        return executeBranch(
          root,
          {
            ...(baseRef === undefined ? {} : { baseRef }),
            includeWorkingTree,
            style,
            ...(commitsOnly ? { commitsOnly: true } : {}),
            ...(precomputedDiff === undefined ? {} : { precomputedDiff }),
            ...commonOptions,
          },
          callbacks,
        );
      },
    });
  }

  /**
   * Generates a standalone walkthrough focused solely on new commits (either commits
   * landed after the active walkthrough or an explicit baseRef..HEAD commit range).
   */
  public async explainNewCommits(
    baseRef?: string,
    includeWorkingTree = false,
  ): Promise<void> {
    const resolvedBase = baseRef ?? this.updateAvailable?.previousHeadCommit ?? "HEAD~1";
    await this.explainCurrentBranch({
      baseRef: resolvedBase,
      includeWorkingTree,
      commitsOnly: true,
    });
  }

  /** Lists recent commits in the active Git workspace for the standalone commit picker. */
  public async listRecentCommits(limit = 15): Promise<readonly RecentCommit[]> {
    const root = await this.resolvePrimaryWorkspaceRoot();
    if (root === undefined) {
      return [];
    }
    const list = this.deps.listCommits ?? listRecentCommits;
    return list(root, limit);
  }

  /** Generates a top-down architecture, feature, or module walkthrough via the local agent CLI. */
  public async explainTopic(rawTopic: string): Promise<void> {
    const topic = rawTopic.trim();
    if (this.generation.running || topic.length === 0) {
      return;
    }
    const language = effectiveLanguage();
    const root = await this.resolvePrimaryWorkspaceRoot();
    if (root === undefined) {
      this.generation = { running: false, error: messagesFor(language).noWorkspace };
      this.emit();
      return;
    }
    const executeTopic =
      this.deps.runTopic ??
      ((workspaceRoot, promptOptions, callbacks) =>
        runTopicExplanation(workspaceRoot, promptOptions, callbacks));
    const precomputeMap =
      this.deps.buildTopicMap ??
      ((workspaceRoot, requestedTopic) => prepareTopicRepoMap(workspaceRoot, requestedTopic));

    await this.runWalkthroughGeneration({
      language,
      initialStage: messagesFor(language).explainTopicTitle,
      logLabel: "Topic walkthrough",
      missingPublishError: language.toLowerCase().startsWith("zh")
        ? "Agent 已结束运行，但没有发布新的代码讲解。请确认已运行「配置 Agent 集成」后再试。"
        : "The agent finished without publishing a new walkthrough. Confirm Setup Agent Integrations was run and try again.",
      run: async (commonOptions, callbacks) => {
        const repoMap = await safePrecompute(() => precomputeMap(root, topic));
        return executeTopic(
          root,
          { topic, ...(repoMap === undefined ? {} : { repoMap }), ...commonOptions },
          callbacks,
        );
      },
    });
  }

  /**
   * Incrementally updates the active branch or explanation walkthrough based on new Git
   * commits, publishing a new revision while carrying over existing Q&A threads.
   */
  public async updateActiveWalkthrough(): Promise<void> {
    if (this.generation.running) {
      return;
    }
    const language = effectiveLanguage();
    const messages = messagesFor(language);
    if (this.active === undefined) {
      this.generation = { running: false, error: messages.noWalkthrough };
      this.emit();
      return;
    }
    const { workspaceRoot, walkthrough } = this.active;
    const previousHead =
      walkthrough.kind === "branch"
        ? walkthrough.branchScope?.headCommit
        : walkthrough.kind === "explanation"
          ? walkthrough.sourceCommit
          : undefined;
    if (previousHead === undefined) {
      this.generation = { running: false, error: messages.updateUnavailableError };
      this.emit();
      return;
    }
    const includeWorkingTree = walkthrough.branchScope?.includeWorkingTree ?? true;
    const executeUpdate =
      this.deps.runUpdate ??
      ((root, promptOptions, callbacks) => runUpdateWalkthrough(root, promptOptions, callbacks));

    await this.runWalkthroughGeneration({
      language,
      initialStage: messages.updateWalkthroughTitle,
      ...(walkthrough.branchScope?.baseRef === undefined
        ? {}
        : { baseRef: walkthrough.branchScope.baseRef }),
      logLabel: "Incremental walkthrough update",
      missingPublishError: language.toLowerCase().startsWith("zh")
        ? "Agent 已结束运行，但没有发布更新后的讲解。请确认已运行「配置 Agent 集成」且存在新的提交或改动。"
        : "The agent finished without publishing an updated walkthrough. Confirm Setup Agent Integrations was run and that new commits or changes exist.",
      run: (commonOptions, callbacks) =>
        executeUpdate(
          workspaceRoot,
          { walkthrough, includeWorkingTree, ...commonOptions },
          callbacks,
        ),
    });
  }

  private async runWalkthroughGeneration(config: {
    readonly language: string;
    readonly initialStage: string;
    readonly baseRef?: string;
    readonly logLabel: string;
    readonly missingPublishError: string;
    readonly run: (
      commonOptions: {
        readonly language: string;
        readonly preferredAgent: PreferredAgent;
        readonly effort: ReasoningEffort;
        readonly timeoutMs: number;
        readonly env: NodeJS.ProcessEnv;
      },
      callbacks: {
        readonly signal: AbortSignal;
        readonly onAgentSelected: (agent: LocalCliAgent) => void;
        readonly onProgress: (update: AgentProgressUpdate) => void;
      },
    ) => Promise<AgentRunResult>;
  }): Promise<void> {
    const preferredAgent = configuredPreferredAgent();
    const effort = configuredReasoningEffort();
    const timeoutMs = configuredTimeoutMs();
    const env = configuredCliEnvironment();
    if (!(await this.ensureSetupBeforeGeneration(config.language, preferredAgent))) {
      return;
    }
    await this.refresh();
    const beforeIds = new Set(this.sessions.map((session) => session.walkthrough.id));
    const controller = new AbortController();
    this.generationController = controller;
    this.generation = {
      running: true,
      stage: config.initialStage,
      effort,
      ...(config.baseRef === undefined ? {} : { baseRef: config.baseRef }),
      startedAt: Date.now(),
      filesRead: 0,
      turns: 0,
      recentEvents: [],
    };
    this.emit();

    try {
      await config.run(
        { language: config.language, preferredAgent, effort, timeoutMs, env },
        {
          signal: controller.signal,
          onAgentSelected: (agent) => {
            const label = agentDisplayName(agent);
            const stage = config.language.toLowerCase().startsWith("zh")
              ? `正在启动 ${label}…`
              : `Starting ${label}…`;
            this.output.info(`${config.logLabel} using ${label}`);
            this.generation = { ...this.generation, agent, stage };
            this.emit();
          },
          onProgress: (update) => {
            if (controller.signal.aborted) {
              return;
            }
            const prior = this.generation.recentEvents ?? [];
            const recentEvents =
              update.detail !== undefined && prior.at(-1) !== update.detail
                ? [...prior.slice(-4), update.detail]
                : prior;
            this.output.info(`${config.logLabel}: ${update.stage}`);
            this.generation = {
              ...this.generation,
              stage: update.stage,
              filesRead: update.filesRead,
              turns: update.turns,
              recentEvents,
            };
            this.emit();
          },
        },
      );
      await this.refresh();
      const published = this.sessions.find((session) => !beforeIds.has(session.walkthrough.id));
      this.generation = { running: false };
      if (published !== undefined) {
        await this.select(published.walkthrough.id);
      } else {
        this.generation = {
          running: false,
          error: config.missingPublishError,
        };
        this.emit();
      }
    } catch (error) {
      const canceled = controller.signal.aborted;
      this.generation = canceled ? { running: false } : { running: false, error: errorMessage(error) };
      this.output.warn(`${config.logLabel} generation stopped: ${errorMessage(error)}`);
      this.emit();
    } finally {
      if (this.generationController === controller) {
        this.generationController = undefined;
      }
    }
  }

  /** Cancels an in-flight branch walkthrough generation. */
  public cancelGeneration(): void {
    this.generationController?.abort();
    this.generationController = undefined;
    this.generation = { running: false };
    this.emit();
  }

  /** Moves focus to the ask input for a given step or the overview. */
  public async focusAsk(targetId: string, prefill?: string): Promise<void> {
    if (this.active === undefined) {
      return;
    }
    if (targetId === OVERVIEW_TARGET_ID) {
      this.panel = "overview";
    } else {
      await this.selectStep(targetId);
    }
    this.pendingAskTargetId = targetId;
    this.pendingAskPrefill = prefill;
    this.emit();
  }

  /** Sends a read-only follow-up question to the user's local agent CLI. */
  public async askQuestion(
    targetId: string,
    rawQuestion: string,
    selection: AskSelectionContext = {},
  ): Promise<void> {
    const question = rawQuestion.trim();
    if (question.length === 0 || this.active === undefined || this.ask.running) {
      return;
    }
    const walkthrough = this.active.walkthrough;
    const workspaceRoot = this.active.workspaceRoot;
    const step =
      targetId === OVERVIEW_TARGET_ID
        ? undefined
        : walkthrough.steps.find((candidate) => candidate.id === targetId);
    if (targetId !== OVERVIEW_TARGET_ID && step === undefined) {
      return;
    }

    const userMessage = {
      id: randomUUID(),
      role: "user" as const,
      text: question,
      createdAt: new Date().toISOString(),
    };
    const priorHistory = this.threads.targets[targetId]?.messages ?? [];
    this.threads = appendThreadMessage(this.threads, targetId, userMessage);
    await saveThreads(workspaceRoot, this.threads);

    const controller = new AbortController();
    this.askController = controller;
    this.pendingAskTargetId = undefined;
    this.pendingAskPrefill = undefined;
    this.ask = { targetId, running: true, startedAt: Date.now() };
    this.emit();

    const codeSnippet =
      selection.selectionCode ?? (step === undefined ? undefined : await this.readStepCode(workspaceRoot, step));
    const breadcrumbs =
      step === undefined
        ? []
        : ancestorsOf(walkthrough.steps, step.id)
            .reverse()
            .map((id) => walkthrough.steps.find((candidate) => candidate.id === id)?.title ?? id);

    const executeQuestion =
      this.deps.runQuestion ??
      ((root, promptOptions, callbacks) => runFollowUpQuestion(root, promptOptions, callbacks));

    try {
      const response = await executeQuestion(
        workspaceRoot,
        {
          walkthrough,
          ...(step === undefined ? {} : { step }),
          breadcrumbs,
          ...(codeSnippet === undefined ? {} : { codeSnippet }),
          ...(selection.selectionPath === undefined
            ? {}
            : { selectionPath: selection.selectionPath }),
          ...(selection.selectionRange === undefined
            ? {}
            : { selectionRange: selection.selectionRange }),
          history: priorHistory,
          question,
          language: effectiveLanguage(),
          preferredAgent: configuredPreferredAgent(),
          effort: configuredReasoningEffort(),
          timeoutMs: configuredTimeoutMs(),
          env: configuredCliEnvironment(),
        },
        {
          signal: controller.signal,
          onProgress: (update) => {
            if (controller.signal.aborted) {
              return;
            }
            this.ask = { ...this.ask, stage: update.stage };
            this.emit();
          },
        },
      );
      const reply = response.text.trim();
      if (reply.length > 0) {
        this.threads = appendThreadMessage(this.threads, targetId, {
          id: randomUUID(),
          role: "assistant",
          text: reply,
          createdAt: new Date().toISOString(),
          agent: response.agent,
        });
        await saveThreads(workspaceRoot, this.threads);
      }
      this.ask = { targetId, running: false };
    } catch (error) {
      const canceled = controller.signal.aborted;
      this.ask = canceled
        ? { targetId, running: false }
        : { targetId, running: false, error: errorMessage(error) };
      this.output.warn(`Follow-up question failed: ${errorMessage(error)}`);
    } finally {
      if (this.askController === controller) {
        this.askController = undefined;
      }
      this.emit();
    }
  }

  /** Cancels an in-flight follow-up question. */
  public cancelAsk(): void {
    this.askController?.abort();
    this.askController = undefined;
    this.ask = { running: false };
    this.emit();
  }

  /** Pins or unpins an answer message as a durable note on the step. */
  public async togglePin(targetId: string, messageId: string): Promise<void> {
    if (this.active === undefined) {
      return;
    }
    this.threads = toggleMessagePin(this.threads, targetId, messageId);
    await saveThreads(this.active.workspaceRoot, this.threads);
    this.emit();
  }

  /** Toggles whether a step is flagged as needing follow-up during review. */
  public async toggleFlagQuestion(targetId: string): Promise<void> {
    if (this.active === undefined) {
      return;
    }
    const current = this.threads.targets[targetId]?.reviewState ?? "unread";
    const nextState = current === "question" ? "read" : "question";
    this.threads = withReviewState(this.threads, targetId, nextState);
    await saveThreads(this.active.workspaceRoot, this.threads);
    this.emit();
  }

  /** Exports all flagged steps and Q&A threads of the active walkthrough as Markdown. */
  public exportReviewMarkdown(): string | undefined {
    if (this.active === undefined) {
      return undefined;
    }
    return buildReviewMarkdown(this.active.walkthrough, this.threads, effectiveLanguage());
  }

  public async deleteActive(): Promise<void> {
    if (this.active === undefined) {
      return;
    }
    const { workspaceRoot, walkthrough } = this.active;
    await this.store.delete(this.active);
    await deleteThreads(workspaceRoot, walkthrough.id);
    this.active = undefined;
    this.updateAvailable = undefined;
    this.index = 0;
    this.inlineDiff = [];
    this.threads = EMPTY_THREADS;
    this.clearDecorations();
    await this.refresh();
    this.emit();
  }

  /** Resolves every anchored step that points into one document for CodeLens. */
  public locateSteps(documentPath: string, text: string): LocatedStep[] {
    const walkthrough = this.active?.walkthrough;
    const root = this.active?.workspaceRoot;
    if (walkthrough === undefined || root === undefined) {
      return [];
    }
    const order = this.order();
    const activeIdentifier = this.currentStep()?.id;
    const located: LocatedStep[] = [];
    for (const step of walkthrough.steps) {
      if (!step.targetAvailable || step.path === undefined || step.anchor === undefined) {
        continue;
      }
      if (path.resolve(root, ...step.path.split("/")) !== path.resolve(documentPath)) {
        continue;
      }
      const resolved = resolveAnchor(text, step.anchor);
      if (resolved === undefined) {
        continue;
      }
      located.push({
        step,
        position: order.indexOf(step.id) + 1,
        startLine: resolved.startLine,
        endLine: resolved.endLine,
        active: this.panel === "step" && step.id === activeIdentifier,
      });
    }
    return located.sort((left, right) => left.startLine - right.startLine);
  }

  public getState(): ViewState {
    const walkthrough = this.active?.walkthrough;
    const stale = staleCompanion(walkthrough?.companionVersion, VERSION);
    const step = this.currentStep();
    const steps = this.stepSummaries();
    const prevStep = step === undefined ? undefined : this.previousLink(steps);
    const nextStep = step === undefined ? undefined : this.nextLink(step, steps);
    const messages = messagesFor(effectiveLanguage());
    return {
      sessions: this.sessions.map(
        (session): SessionSummary => ({
          id: session.walkthrough.id,
          kind: session.walkthrough.kind,
          title: session.walkthrough.title,
          createdAt: session.walkthrough.createdAt,
          stepCount: session.walkthrough.steps.length,
          agent: session.walkthrough.agent.kind,
          ...(session.walkthrough.branchScope === undefined
            ? {}
            : {
                branch: session.walkthrough.branchScope.branch,
                baseRef: session.walkthrough.branchScope.baseRef,
              }),
          ...(session.walkthrough.update === undefined
            ? {}
            : { revision: session.walkthrough.update.revision }),
        }),
      ),
      ...(walkthrough === undefined
        ? {}
        : {
            activeSessionId: walkthrough.id,
            title: walkthrough.title,
            summary: walkthrough.summary,
            ...(walkthrough.overview === undefined ? {} : { overview: walkthrough.overview }),
            ...(walkthrough.branchScope === undefined
              ? {}
              : { branchScope: walkthrough.branchScope }),
            ...(walkthrough.update === undefined ? {} : { update: walkthrough.update }),
            ...(this.updateAvailable?.walkthroughId === walkthrough.id
              ? { updateAvailable: this.updateAvailable }
              : {}),
            goal: walkthrough.task.goal,
            agent: walkthrough.agent.kind,
          }),
      kind: walkthrough?.kind ?? "change",
      panel: this.panel,
      mode: this.mode,
      ...(step === undefined ? {} : { step }),
      ...(prevStep === undefined ? {} : { prevStep }),
      ...(nextStep === undefined ? {} : { nextStep }),
      stepNumber: step === undefined ? 0 : this.index + 1,
      stepCount: this.order().length,
      breadcrumbs: step === undefined ? [] : this.breadcrumbsFor(step.id),
      chapterChildren: step === undefined ? [] : this.childrenOf(step.id),
      inlineDiff: this.inlineDiff,
      steps,
      groups: groupByFile(steps, messages.chaptersGroup),
      graph: this.graph(steps),
      stale: this.stale,
      relocated: this.relocated,
      canShowDiff: step?.previousText !== undefined && step.path !== undefined,
      degradedBaseline: walkthrough?.degradedBaseline ?? false,
      ...(stale === undefined ? {} : { staleCompanion: stale }),
      uncoveredHunks: walkthrough?.uncoveredHunks ?? [],
      uncoveredFiles: groupUncoveredFiles(walkthrough?.uncoveredHunks ?? []),
      excludedChanges: walkthrough?.excludedChanges ?? [],
      branchInfo: this.branchInfo,
      preferredAgent: configuredPreferredAgent(),
      reasoningEffort: configuredReasoningEffort(),
      languagePreference: configuredLanguagePreference(),
      availableAgents: this.availableAgents.map((id) => ({
        id,
        label: agentDisplayName(id),
      })),
      setupStatus: this.setupStatus,
      generation: this.generation,
      ask: this.ask,
      threads: this.threads.targets,
      ...(this.pendingAskTargetId === undefined
        ? {}
        : { pendingAskTargetId: this.pendingAskTargetId }),
      ...(this.pendingAskPrefill === undefined
        ? {}
        : { pendingAskPrefill: this.pendingAskPrefill }),
      ...(this.error === undefined ? {} : { error: this.error }),
    };
  }

  public dispose(): void {
    if (this.refreshTimer !== undefined) {
      clearInterval(this.refreshTimer);
    }
    this.generationController?.abort();
    this.askController?.abort();
    this.watcher?.dispose();
    this.clearDecorations();
    this.stateEmitter.dispose();
    this.publishEmitter.dispose();
  }

  private async ensureSetupBeforeGeneration(
    language: string,
    preferredAgent: PreferredAgent,
  ): Promise<boolean> {
    if (this.deps.runSetup === undefined) {
      return true;
    }
    const status = await this.refreshSetupStatus();
    if (this.availableAgents.length === 0) {
      await this.refreshAvailableAgents();
    }
    const targetAgent = preferredAgent === "auto" ? this.availableAgents[0] : preferredAgent;
    const unconfiguredAgent =
      status.installed &&
      targetAgent !== undefined &&
      status.unconfiguredAgents.includes(targetAgent)
        ? targetAgent
        : undefined;
    if (status.installed && unconfiguredAgent === undefined) {
      return true;
    }

    const chinese = language.toLowerCase().startsWith("zh");
    const setupButton = chinese ? "立即配置并继续" : "Set up & Continue";
    const skipButton = chinese ? "已手动配置，直接运行" : "Run anyway (manual setup)";
    const prompt =
      unconfiguredAgent === undefined
        ? chinese
          ? "首次使用前需完成一次本地 Agent 集成配置（仅需一次，以后插件升级会自动同步）。现在配置并继续生成讲解吗？"
          : "Agent CodeWalk needs one-time local agent integration setup before your agent can publish walkthroughs. Set up now and continue?"
        : chinese
          ? `当前选择的 ${agentDisplayName(unconfiguredAgent)} 尚未接入 Agent CodeWalk，现在为其补充配置并继续吗？`
          : `${agentDisplayName(unconfiguredAgent)} is not configured for Agent CodeWalk yet. Set it up now and continue?`;

    const choice = await vscode.window.showInformationMessage(
      prompt,
      { modal: true },
      setupButton,
      skipButton,
    );
    if (choice === skipButton) {
      return true;
    }
    if (choice !== setupButton) {
      return false;
    }
    const completed = await this.deps.runSetup();
    await this.refreshSetupStatus();
    return completed;
  }

  private async loadOrMigrateThreads(session: StoredWalkthrough): Promise<WalkthroughThreads> {
    const { workspaceRoot, walkthrough } = session;
    if (
      walkthrough.update !== undefined &&
      !(await hasSavedThreads(workspaceRoot, walkthrough.id))
    ) {
      const previous = await loadThreads(workspaceRoot, walkthrough.update.baseWalkthroughId);
      if (Object.keys(previous.targets).length > 0) {
        const migrated = migrateThreads(previous, walkthrough);
        try {
          await saveThreads(workspaceRoot, migrated);
        } catch (error) {
          this.output.warn(`Cannot persist migrated threads: ${errorMessage(error)}`);
        }
        return migrated;
      }
    }
    return loadThreads(workspaceRoot, walkthrough.id);
  }

  private async computeUpdateAvailability(): Promise<WalkthroughUpdateAvailability | undefined> {
    const current = this.active;
    if (current === undefined) {
      return undefined;
    }
    const inspect = this.deps.inspectUpdates ?? inspectWalkthroughUpdates;
    try {
      const available = await inspect(current.workspaceRoot, current.walkthrough);
      if (this.active?.walkthrough.id !== current.walkthrough.id) {
        return this.updateAvailable;
      }
      return available;
    } catch {
      return undefined;
    }
  }

  private async resolvePrimaryWorkspaceRoot(): Promise<string | undefined> {
    if (this.active !== undefined) {
      return this.active.workspaceRoot;
    }
    const roots = await candidateRoots();
    return roots.at(-1) ?? roots[0];
  }

  private async readStepCode(
    workspaceRoot: string,
    step: WalkthroughStep,
  ): Promise<string | undefined> {
    if (!step.targetAvailable || step.path === undefined || step.anchor === undefined) {
      return undefined;
    }
    try {
      const targetPath = await resolveWorkspaceFile(workspaceRoot, step.path);
      const text = await fs.readFile(targetPath, "utf8");
      const resolved = resolveAnchor(text, step.anchor);
      return sliceLines(
        text,
        resolved?.startLine ?? step.anchor.startLine,
        resolved?.endLine ?? step.anchor.endLine,
      );
    } catch {
      return undefined;
    }
  }

  private announceNewSessions(): void {
    const identifiers = new Set(this.sessions.map((session) => session.walkthrough.id));
    if (!this.started) {
      this.started = true;
      this.known = identifiers;
      return;
    }
    for (const session of this.sessions) {
      if (!this.known.has(session.walkthrough.id)) {
        this.publishEmitter.fire(session);
      }
    }
    this.known = identifiers;
  }

  private async showCurrentStep(): Promise<void> {
    this.stale = false;
    this.relocated = false;
    this.error = undefined;
    this.inlineDiff = [];
    this.clearDecorations();
    const step = this.currentStep();
    if (step === undefined || this.active === undefined) {
      this.emit();
      return;
    }
    await this.markStepVisited(step.id);
    if (step.path === undefined || step.anchor === undefined) {
      // Conceptual chapter step: displays chapter design & children without jumping to a file.
      this.emit();
      return;
    }
    if (!step.targetAvailable) {
      this.stale = true;
      this.error = `${step.path} was deleted, so there is no current code block to open.`;
      this.emit();
      return;
    }
    try {
      const targetPath = await resolveWorkspaceFile(this.active.workspaceRoot, step.path);
      const document = await vscode.workspace.openTextDocument(vscode.Uri.file(targetPath));
      const resolved = resolveAnchor(document.getText(), step.anchor);
      if (resolved === undefined) {
        this.stale = true;
        this.error = `The code for “${step.title}” moved or changed ambiguously.`;
        this.emit();
        return;
      }
      const currentSlice = sliceLines(document.getText(), resolved.startLine, resolved.endLine);
      this.inlineDiff = computeInlineDiff(step.previousText, currentSlice);
      const editor = await vscode.window.showTextDocument(document, {
        preview: false,
        preserveFocus: false,
      });
      const range = lineRange(document, resolved.startLine, resolved.endLine);
      const hover = new vscode.MarkdownString();
      hover.appendMarkdown(`**${escapeMarkdown(step.title)}**\n\n`);
      if (step.transition !== undefined) {
        hover.appendText(`${step.transition}\n\n`);
      }
      hover.appendText(step.explanation);
      const changed =
        step.changeKind === "context"
          ? []
          : changedRangesWithin(this.active.walkthrough.changedHunks, step.path, step.anchor, {
              startLine: resolved.startLine,
              endLine: resolved.endLine,
            });
      if (changed.length === 0) {
        editor.setDecorations(this.decorations[step.changeKind], [{ range, hoverMessage: hover }]);
      } else {
        editor.setDecorations(this.decorations.context, [{ range, hoverMessage: hover }]);
        editor.setDecorations(
          this.decorations[step.changeKind],
          changed.map((entry) => ({
            range: lineRange(document, entry.startLine, entry.endLine),
          })),
        );
      }
      editor.setDecorations(
        this.context,
        this.locateSteps(targetPath, document.getText())
          .filter((located) => !located.active)
          .map((located) => ({
            range: lineRange(document, located.startLine, located.endLine),
            hoverMessage: new vscode.MarkdownString(
              `Agent CodeWalk step ${String(located.position)}: ${escapeMarkdown(located.step.title)}`,
            ),
          })),
      );
      editor.revealRange(range, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
      this.relocated = resolved.relocated;
    } catch (error) {
      this.stale = true;
      this.error = `Cannot open ${step.path}: ${errorMessage(error)}`;
      this.output.appendLine(this.error);
    }
    this.emit();
  }

  private async markStepVisited(stepId: string): Promise<void> {
    if (this.active === undefined) {
      return;
    }
    const current = this.threads.targets[stepId]?.reviewState ?? "unread";
    if (current !== "unread") {
      return;
    }
    this.threads = withReviewState(this.threads, stepId, "read");
    try {
      await saveThreads(this.active.workspaceRoot, this.threads);
    } catch (error) {
      this.output.warn(`Cannot persist review state: ${errorMessage(error)}`);
    }
  }

  private breadcrumbsFor(stepId: string): StepBreadcrumb[] {
    const steps = this.steps();
    return ancestorsOf(steps, stepId)
      .reverse()
      .flatMap((id) => {
        const match = steps.find((candidate) => candidate.id === id);
        return match === undefined ? [] : [{ id: match.id, title: match.title }];
      });
  }

  private childrenOf(stepId: string): ChapterChildSummary[] {
    const walkthrough = this.active?.walkthrough;
    if (walkthrough === undefined) {
      return [];
    }
    const orderedIds = this.mode === "file" ? walkthrough.fileOrder : walkthrough.flowOrder;
    const byId = new Map(walkthrough.steps.map((candidate) => [candidate.id, candidate]));
    return orderedIds.flatMap((id) => {
      const child = byId.get(id);
      if (child?.parentId !== stepId) {
        return [];
      }
      return [
        {
          id: child.id,
          title: child.title,
          ...(child.path === undefined ? {} : { path: child.path }),
          ...(child.anchor === undefined ? {} : { startLine: child.anchor.startLine }),
          ...(child.role === undefined ? {} : { role: child.role }),
          changeKind: child.changeKind,
          ...(child.updateStatus === undefined ? {} : { updateStatus: child.updateStatus }),
        },
      ];
    });
  }

  private previousLink(steps: readonly StepSummary[]): StepLink | undefined {
    if (this.index <= 0) {
      return undefined;
    }
    const previous = steps[this.index - 1];
    return previous === undefined ? undefined : toStepLink(previous);
  }

  private nextLink(current: WalkthroughStep, steps: readonly StepSummary[]): StepLink | undefined {
    if (!this.expanded.has(current.id) && this.hasChildren(current.id)) {
      const firstChild = this.childrenOf(current.id)[0];
      if (firstChild !== undefined) {
        return {
          id: firstChild.id,
          title: firstChild.title,
          ...(firstChild.path === undefined ? {} : { path: firstChild.path }),
          ...(firstChild.startLine === undefined ? {} : { startLine: firstChild.startLine }),
          ...(firstChild.role === undefined ? {} : { role: firstChild.role }),
          conceptual: firstChild.path === undefined,
        };
      }
    }
    const following = steps[this.index + 1];
    return following === undefined ? undefined : toStepLink(following);
  }

  private stepSummaries(): StepSummary[] {
    const walkthrough = this.active?.walkthrough;
    if (walkthrough === undefined) {
      return [];
    }
    const activeIdentifier = this.panel === "step" ? this.currentStep()?.id : undefined;
    return this.order().flatMap((identifier, position) => {
      const step = walkthrough.steps.find((candidate) => candidate.id === identifier);
      if (step === undefined) {
        return [];
      }
      const hasChildren = this.hasChildren(step.id);
      const childCount = walkthrough.steps.filter((candidate) => candidate.parentId === step.id).length;
      const excerpt = conciseExcerpt(step.explanation);
      const thread = this.threads.targets[step.id];
      return [
        {
          id: step.id,
          position: position + 1,
          title: step.title,
          ...(step.path === undefined ? {} : { path: step.path }),
          ...(step.anchor === undefined ? {} : { startLine: step.anchor.startLine }),
          ...(step.role === undefined ? {} : { role: step.role }),
          conceptual: step.anchor === undefined,
          changeKind: step.changeKind,
          hasDiff: step.previousText !== undefined,
          flowAfter: step.flowAfter,
          active: step.id === activeIdentifier,
          depth: step.depth,
          hasChildren,
          expanded: hasChildren && this.expanded.has(step.id),
          ...(childCount > 0 ? { childCount } : {}),
          ...(excerpt.length > 0 ? { excerpt } : {}),
          messageCount: thread?.messages.length ?? 0,
          reviewState: thread?.reviewState ?? "unread",
          ...(step.updateStatus === undefined ? {} : { updateStatus: step.updateStatus }),
        },
      ];
    });
  }

  private currentStep(): WalkthroughStep | undefined {
    const active = this.active?.walkthrough;
    const identifier = this.order()[this.index];
    if (active === undefined || identifier === undefined) {
      return undefined;
    }
    return active.steps.find((step) => step.id === identifier);
  }

  /** Every step of the active walkthrough, or nothing when there is none. */
  private steps(): readonly WalkthroughStep[] {
    return this.active?.walkthrough.steps ?? [];
  }

  private order(): readonly string[] {
    const walkthrough = this.active?.walkthrough;
    if (walkthrough === undefined) {
      return [];
    }
    const published = this.mode === "file" ? walkthrough.fileOrder : walkthrough.flowOrder;
    const depths = new Map(walkthrough.steps.map((step) => [step.id, step.depth]));
    return visibleOrder(published, depths, this.expanded);
  }

  private graph(steps: readonly StepSummary[]): StepGraph {
    if (this.mode !== "graph") {
      return EMPTY_GRAPH;
    }
    const counts = new Map<string, number>();
    for (const step of this.steps()) {
      if (step.parentId !== undefined) {
        counts.set(step.parentId, (counts.get(step.parentId) ?? 0) + 1);
      }
    }
    return buildGraph(steps, counts);
  }

  private clearDecorations(): void {
    for (const editor of vscode.window.visibleTextEditors) {
      for (const decoration of [...Object.values(this.decorations), this.context]) {
        editor.setDecorations(decoration, []);
      }
    }
  }

  private emit(): void {
    this.stateEmitter.fire(this.getState());
  }
}

function toStepLink(step: StepSummary): StepLink {
  return {
    id: step.id,
    title: step.title,
    ...(step.path === undefined ? {} : { path: step.path }),
    ...(step.startLine === undefined ? {} : { startLine: step.startLine }),
    ...(step.role === undefined ? {} : { role: step.role }),
    conceptual: step.conceptual,
  };
}

function shouldStartOnOverview(walkthrough: {
  readonly kind: string;
  readonly overview?: unknown;
}): boolean {
  return walkthrough.kind === "branch" || walkthrough.overview !== undefined;
}

/** Returns the configured language preference (`auto`, `zh-CN`, or `en`). */
export function configuredLanguagePreference(): LanguagePreference {
  const value = vscode.workspace
    .getConfiguration("agentCodeWalk")
    .get<string>("language", "auto");
  return parseLanguagePreference(value);
}

/** Returns the effective language tag used for UI labels and agent prompts. */
export function effectiveLanguage(): string {
  return resolveLanguage(configuredLanguagePreference(), vscode.env.language);
}

function conciseExcerpt(text: string): string {
  const firstLine = text
    .replaceAll(/^\s*[-*•]\s+/gmu, "")
    .replaceAll(/\*\*([^*]+)\*\*/gu, "$1")
    .replaceAll(/`([^`]+)`/gu, "$1")
    .replaceAll(/\s+/gu, " ")
    .trim();
  if (firstLine.length === 0) {
    return "";
  }
  const sentenceEnd = /^(.{10,120}?[。.!?！？])(?:\s|$)/u.exec(firstLine);
  if (sentenceEnd?.[1] !== undefined) {
    return sentenceEnd[1];
  }
  return firstLine.length <= 120 ? firstLine : `${firstLine.slice(0, 117).trimEnd()}…`;
}

function configuredPreferredAgent(): PreferredAgent {
  const value = vscode.workspace
    .getConfiguration("agentCodeWalk")
    .get<string>("preferredAgent", "auto");
  if (
    value === "claude-code" ||
    value === "codex" ||
    value === "opencode" ||
    value === "antigravity"
  ) {
    return value;
  }
  return "auto";
}

function configuredReasoningEffort(): ReasoningEffort {
  const value = vscode.workspace
    .getConfiguration("agentCodeWalk")
    .get<string>("reasoningEffort", "default");
  if (
    value === "low" ||
    value === "medium" ||
    value === "high" ||
    value === "xhigh" ||
    value === "max"
  ) {
    return value;
  }
  return "default";
}

function configuredTimeoutMs(): number {
  const seconds = vscode.workspace
    .getConfiguration("agentCodeWalk")
    .get<number>("timeoutSeconds", 0);
  if (!Number.isFinite(seconds) || seconds <= 0) {
    return 0;
  }
  return Math.round(seconds * 1000);
}

function configuredBranchStyle(): BranchWalkthroughStyle {
  const value = vscode.workspace
    .getConfiguration("agentCodeWalk")
    .get<string>("branchWalkthroughStyle", "core");
  if (value === "review" || value === "onboarding") {
    return value;
  }
  return "core";
}

function configuredCliEnvironment(): NodeJS.ProcessEnv {
  const walkConfig = vscode.workspace.getConfiguration("agentCodeWalk");
  const httpConfig = vscode.workspace.getConfiguration("http");
  const configuredProxy = walkConfig.get<string>("proxy", "");
  const configuredCliEnv = parseCliEnvSetting(walkConfig.get<unknown>("cliEnv", {}));
  const editorProxy = httpConfig.get<string>("proxy", "");
  const editorProxySupport = httpConfig.get<string>("proxySupport", "override");
  const editorNoProxy = parseNoProxySetting(httpConfig.get<unknown>("noProxy", []));
  return buildCliEnvironment({
    configuredProxy,
    configuredCliEnv,
    editorProxy,
    editorProxySupport,
    editorNoProxy,
  });
}

function parseCliEnvSetting(value: unknown): Record<string, string> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return {};
  }
  const result: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (typeof entry === "string") {
      result[key] = entry;
    }
  }
  return result;
}

function parseNoProxySetting(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.filter((entry): entry is string => typeof entry === "string");
  }
  if (typeof value === "string" && value.trim().length > 0) {
    return value.split(",");
  }
  return [];
}

/** A 1-based inclusive run of lines in the document currently on screen. */
export interface LineSpan {
  readonly startLine: number;
  readonly endLine: number;
}

/**
 * The parts of a step's block that the task actually changed.
 */
export function changedRangesWithin(
  hunks: readonly ChangeHunk[],
  path: string,
  anchor: { readonly startLine: number },
  block: LineSpan,
): LineSpan[] {
  const offset = block.startLine - anchor.startLine;
  const clipped = hunks
    .filter((hunk) => hunk.path === path)
    .map((hunk) => ({
      startLine: Math.max(block.startLine, hunk.startLine + offset),
      endLine: Math.min(block.endLine, hunk.endLine + offset),
    }))
    .filter((span) => span.startLine <= span.endLine)
    .sort((left, right) => left.startLine - right.startLine);

  const merged: LineSpan[] = [];
  for (const span of clipped) {
    const previous = merged.at(-1);
    if (previous !== undefined && span.startLine <= previous.endLine + 1) {
      merged[merged.length - 1] = {
        startLine: previous.startLine,
        endLine: Math.max(previous.endLine, span.endLine),
      };
      continue;
    }
    merged.push(span);
  }
  return merged;
}

/** Groups the ordered steps by file while keeping conceptual chapters in a clean header group. */
export function groupByFile(
  steps: readonly StepSummary[],
  chaptersLabel = "Design chapters",
): StepGroup[] {
  const groups = new Map<string, { conceptual: boolean; steps: StepSummary[] }>();
  for (const step of steps) {
    const key = step.path ?? chaptersLabel;
    const conceptual = step.path === undefined;
    const existing = groups.get(key);
    if (existing === undefined) {
      groups.set(key, { conceptual, steps: [step] });
    } else {
      existing.steps.push(step);
    }
  }
  return [...groups].map(([groupPath, entry]) => ({
    path: groupPath,
    ...(entry.conceptual ? { conceptual: true } : {}),
    steps: entry.steps,
  }));
}

/** Collapses uncovered hunks by file for the on-demand branch diff inventory. */
export function groupUncoveredFiles(hunks: readonly ChangeHunk[]): UncoveredFileGroup[] {
  const files = new Map<string, { hunkCount: number; firstLine: number }>();
  for (const hunk of hunks) {
    const existing = files.get(hunk.path);
    if (existing === undefined) {
      files.set(hunk.path, { hunkCount: 1, firstLine: hunk.startLine });
    } else {
      files.set(hunk.path, {
        hunkCount: existing.hunkCount + 1,
        firstLine: Math.min(existing.firstLine, hunk.startLine),
      });
    }
  }
  return [...files].map(([filePath, meta]) => ({
    path: filePath,
    hunkCount: meta.hunkCount,
    firstLine: meta.firstLine,
  }));
}

function lineRange(
  document: { lineAt: (line: number) => { text: string } },
  startLine: number,
  endLine: number,
): vscode.Range {
  const end = endLine - 1;
  return new vscode.Range(startLine - 1, 0, end, document.lineAt(end).text.length);
}

function sliceLines(text: string, startLine: number, endLine: number): string {
  return text
    .replaceAll("\r\n", "\n")
    .split("\n")
    .slice(startLine - 1, endLine)
    .join("\n");
}

function escapeMarkdown(value: string): string {
  return value.replaceAll(/[\\`*_{}[\]()#+\-.!]/gu, (character) => `\\${character}`);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function safePrecompute<T>(loader: () => Promise<T | undefined>): Promise<T | undefined> {
  try {
    return await loader();
  } catch {
    return undefined;
  }
}

/**
 * Resolves a walkthrough path against the recorded workspace root and refuses anything
 * that escapes it, including through symbolic links.
 */
async function resolveWorkspaceFile(workspaceRoot: string, relativePath: string): Promise<string> {
  const root = await fs.realpath(workspaceRoot);
  const candidate = await fs.realpath(path.join(root, ...relativePath.split("/")));
  const relative = path.relative(root, candidate);
  if (relative.startsWith(`..${path.sep}`) || relative === ".." || path.isAbsolute(relative)) {
    throw new Error("walkthrough target resolves outside the workspace");
  }
  return candidate;
}
