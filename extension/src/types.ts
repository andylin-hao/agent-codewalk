export type AgentKind = "codex" | "claude-code" | "opencode" | "antigravity" | "other";

/** Agent CLIs the extension can invoke locally for branch walkthroughs and Q&A. */
export type LocalCliAgent = "claude-code" | "codex" | "opencode" | "antigravity";

/** User preference for choosing a local agent CLI. */
export type PreferredAgent = "auto" | LocalCliAgent;

/** Reasoning effort level passed to local CLIs that support it. */
export type ReasoningEffort = "default" | "low" | "medium" | "high" | "xhigh" | "max";

/** Display and generation language preference (`auto` follows the editor language). */
export type LanguagePreference = "auto" | "zh-CN" | "en";

/** One detected local CLI agent offered in the sidebar selector. */
export interface LocalAgentOption {
  readonly id: LocalCliAgent;
  readonly label: string;
}

/** Local Agent CodeWalk integration status surfaced for first-time setup guidance. */
export interface SetupStatus {
  readonly installed: boolean;
  readonly configuredAgents: readonly LocalCliAgent[];
  readonly unconfiguredAgents: readonly LocalCliAgent[];
}

/** Narrative depth/angle when explaining a branch diff. */
export type BranchWalkthroughStyle = "core" | "review" | "onboarding";

/**
 * What a walkthrough explains.
 *
 * - `change`: what a task modified, validated against a recorded baseline.
 * - `explanation`: a tour of code that was not modified, published for an analysis request.
 * - `branch`: core design and key changes of a Git branch diff relative to its merge base.
 */
export type WalkthroughKind = "change" | "explanation" | "branch";

/** What a step's highlight means. `context` marks unchanged code or a conceptual chapter. */
export type ChangeKind = "add" | "modify" | "delete" | "rename" | "context";

/** Narrative role a step plays inside the overall design. */
export type StepRole =
  | "chapter"
  | "entry"
  | "core"
  | "data"
  | "wiring"
  | "guard"
  | "test"
  | "context";

/** How a step changed relative to the previous revision during an incremental commit update. */
export type StepUpdateStatus = "added" | "updated" | "shifted" | "unchanged";

export type BranchTone = "normal" | "ok" | "warn" | "error";
export type LayoutDirection = "horizontal" | "vertical";
export type SequenceMessageKind = "call" | "reply" | "async";

export interface PipelineStage {
  readonly label: string;
  readonly detail?: string;
  readonly edgeLabel?: string;
  readonly highlight?: boolean;
}

export interface BranchCase {
  readonly when: string;
  readonly outcome: string;
  readonly tone?: BranchTone;
  readonly highlight?: boolean;
}

export interface LayoutBlock {
  readonly label: string;
  readonly detail?: string;
  readonly weight?: number;
  readonly highlight?: boolean;
}

export interface SequenceMessage {
  readonly from: string;
  readonly to: string;
  readonly label: string;
  readonly kind?: SequenceMessageKind;
  readonly highlight?: boolean;
}

export type StepVisual =
  | {
      readonly kind: "pipeline";
      readonly title?: string;
      readonly stages: readonly PipelineStage[];
    }
  | {
      readonly kind: "branches";
      readonly title?: string;
      readonly condition: string;
      readonly cases: readonly BranchCase[];
    }
  | {
      readonly kind: "layout";
      readonly title?: string;
      readonly direction?: LayoutDirection;
      readonly blocks: readonly LayoutBlock[];
    }
  | {
      readonly kind: "sequence";
      readonly title?: string;
      readonly actors: readonly string[];
      readonly messages: readonly SequenceMessage[];
    };

/**
 * How the step list is presented.
 *
 * - `graph`: the execution-flow order as a rail, one level at a time.
 * - `file`: every step grouped by path, in source order.
 */
export type ExplanationMode = "file" | "graph";

/** Which main surface of the sidebar is showing for the active walkthrough. */
export type ActivePanel = "overview" | "step";

export interface CodeAnchor {
  readonly startLine: number;
  readonly endLine: number;
  readonly lineCount: number;
  readonly normalizedHash: string;
  readonly symbol?: string;
}

export interface DiagramNode {
  readonly id: string;
  readonly label: string;
  readonly detail?: string;
  readonly stepId?: string;
}

export interface DiagramEdge {
  readonly from: string;
  readonly to: string;
  readonly label?: string;
}

export interface OverviewDiagram {
  readonly nodes: readonly DiagramNode[];
  readonly edges: readonly DiagramEdge[];
}

export interface WalkthroughOverview {
  readonly problem: string;
  readonly design: string;
  readonly takeaways?: readonly string[];
  readonly diagram?: OverviewDiagram;
}

export interface BranchCommit {
  readonly sha: string;
  readonly subject: string;
}

/** One commit listed in the recent-commits picker for standalone commit walkthroughs. */
export interface RecentCommit extends BranchCommit {
  readonly fullSha: string;
  readonly hasParent: boolean;
}

export interface BranchScope {
  readonly branch: string;
  readonly baseRef: string;
  readonly mergeBase: string;
  readonly headCommit: string;
  readonly includeWorkingTree: boolean;
  readonly commits: readonly BranchCommit[];
  readonly changedFileCount: number;
  readonly additions: number;
  readonly deletions: number;
}

/** Metadata recording how a walkthrough revision was incrementally updated from an earlier one. */
export interface WalkthroughUpdate {
  readonly baseWalkthroughId: string;
  readonly previousHeadCommit: string;
  readonly headCommit: string;
  readonly revision: number;
  readonly rebased?: boolean;
  readonly summary?: string;
  readonly commits?: readonly BranchCommit[];
}

/** Live Git status indicating newer commits are available to update the active walkthrough. */
export interface WalkthroughUpdateAvailability {
  readonly walkthroughId: string;
  readonly previousHeadCommit: string;
  readonly currentHeadCommit: string;
  readonly newCommitCount: number;
  readonly commits: readonly BranchCommit[];
  readonly rebased: boolean;
  readonly dirtyFileCount: number;
}

export interface WalkthroughStep {
  readonly id: string;
  /** The step this one details. Absent at the top level. */
  readonly parentId?: string;
  /** Distance from the top level. Zero for a session published before nesting existed. */
  readonly depth: number;
  /** Narrative role of this step in the overall design. */
  readonly role?: StepRole;
  /** Workspace-relative file path. Absent on conceptual chapter steps. */
  readonly path?: string;
  readonly title: string;
  /** One-sentence bridge explaining how control or data arrives here from the previous step or caller. */
  readonly transition?: string;
  /** Optional compact visual diagram illustrating structure, flow, layout, or sequence for this step. */
  readonly visual?: StepVisual;
  readonly explanation: string;
  readonly changeKind: ChangeKind;
  /** Code anchor. Absent on conceptual chapter steps. */
  readonly anchor?: CodeAnchor;
  readonly flowAfter: readonly string[];
  readonly targetAvailable: boolean;
  /** Baseline text this step replaced, when a diff can be shown. */
  readonly previousText?: string;
  /** How this step changed relative to the previous revision during an incremental update. */
  readonly updateStatus?: StepUpdateStatus;
}

export interface ChangeHunk {
  readonly path: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly kind: "add" | "modify" | "delete";
}

export interface ExcludedChange {
  readonly path: string;
  readonly reason: string;
}

export interface Walkthrough {
  readonly schemaVersion: 1;
  /** The companion that published this session, when it recorded one. */
  readonly companionVersion?: string;
  readonly kind: WalkthroughKind;
  readonly id: string;
  readonly workspaceFingerprint: string;
  readonly title: string;
  readonly summary: string;
  readonly overview?: WalkthroughOverview;
  readonly branchScope?: BranchScope;
  readonly sourceCommit?: string;
  readonly update?: WalkthroughUpdate;
  readonly agent: { readonly kind: AgentKind; readonly sessionId?: string };
  readonly task: {
    readonly id: string;
    readonly goal: string;
    readonly startedAt: string;
    readonly completedAt: string;
  };
  readonly createdAt: string;
  readonly steps: readonly WalkthroughStep[];
  readonly fileOrder: readonly string[];
  readonly flowOrder: readonly string[];
  readonly changedHunks: readonly ChangeHunk[];
  readonly uncoveredHunks: readonly ChangeHunk[];
  readonly excludedChanges: readonly ExcludedChange[];
  readonly degradedBaseline: boolean;
}

export interface ResolvedAnchor {
  readonly startLine: number;
  readonly endLine: number;
  readonly relocated: boolean;
}

/** One session as offered in the session picker. */
export interface SessionSummary {
  readonly id: string;
  readonly kind: WalkthroughKind;
  readonly title: string;
  readonly createdAt: string;
  readonly stepCount: number;
  readonly agent: AgentKind;
  readonly branch?: string;
  readonly baseRef?: string;
  readonly revision?: number;
}

/** Review progress marker attached locally to a step or the overview. */
export type StepReviewState = "unread" | "read" | "question";

/** One turn in a local follow-up Q&A thread attached to a step or the overview. */
export interface ThreadMessage {
  readonly id: string;
  readonly role: "user" | "assistant";
  readonly text: string;
  readonly createdAt: string;
  readonly agent?: AgentKind;
  readonly pinned?: boolean;
}

/** Local conversation and review state for one target (`__overview__` or a step id). */
export interface TargetThread {
  readonly reviewState: StepReviewState;
  readonly messages: readonly ThreadMessage[];
}

/** All local Q&A threads and review marks for one walkthrough session. */
export interface WalkthroughThreads {
  readonly walkthroughId: string;
  readonly targets: Readonly<Record<string, TargetThread>>;
}

/** One compact diff preview line rendered inline in the sidebar card. */
export interface InlineDiffLine {
  readonly kind: "context" | "add" | "remove";
  readonly text: string;
}

/** Ancestor entry shown in the step breadcrumb trail. */
export interface StepBreadcrumb {
  readonly id: string;
  readonly title: string;
}

/** Adjacent step link rendered in step-to-step bridge and next-step preview bars. */
export interface StepLink {
  readonly id: string;
  readonly title: string;
  readonly path?: string;
  readonly startLine?: number;
  readonly role?: StepRole;
  readonly conceptual: boolean;
}

/** Direct child step summary rendered inside a conceptual chapter card. */
export interface ChapterChildSummary {
  readonly id: string;
  readonly title: string;
  readonly path?: string;
  readonly startLine?: number;
  readonly role?: StepRole;
  readonly changeKind: ChangeKind;
  readonly updateStatus?: StepUpdateStatus;
}

/** One file in the collapsed inventory of changed files omitted from core narrative steps. */
export interface UncoveredFileGroup {
  readonly path: string;
  readonly hunkCount: number;
  readonly firstLine: number;
}

/** Live Git branch state shown in the sidebar header bar. */
export interface BranchInfo {
  readonly isGitRepo: boolean;
  readonly branch?: string;
  readonly headCommit?: string;
  readonly defaultBaseRef?: string;
  readonly baseCandidates: readonly string[];
  readonly dirtyFileCount: number;
}

/** Live status of an on-demand branch walkthrough generation run. */
export interface GenerationStatus {
  readonly running: boolean;
  readonly stage?: string;
  readonly agent?: LocalCliAgent;
  readonly effort?: ReasoningEffort;
  readonly baseRef?: string;
  readonly startedAt?: number;
  readonly filesRead?: number;
  readonly turns?: number;
  readonly recentEvents?: readonly string[];
  readonly error?: string;
}

/** Live status of an in-flight follow-up Q&A request. */
export interface AskStatus {
  readonly targetId?: string;
  readonly running: boolean;
  readonly stage?: string;
  readonly startedAt?: number;
  readonly error?: string;
}

/** One row of the step list, in the order currently being played. */
export interface StepSummary {
  readonly id: string;
  readonly position: number;
  readonly title: string;
  readonly path?: string;
  readonly startLine?: number;
  readonly role?: StepRole;
  readonly conceptual: boolean;
  readonly changeKind: ChangeKind;
  readonly hasDiff: boolean;
  readonly flowAfter: readonly string[];
  readonly active: boolean;
  readonly depth: number;
  /** True when this step details others, whether or not they are showing. */
  readonly hasChildren: boolean;
  /** True when its children are showing. Always false when it has none. */
  readonly expanded: boolean;
  /** Number of direct child steps beneath this step, when computed. */
  readonly childCount?: number;
  /** Compact one-line summary snippet for visual chapter cards. */
  readonly excerpt?: string;
  readonly messageCount: number;
  readonly reviewState: StepReviewState;
  readonly updateStatus?: StepUpdateStatus;
}

/** One node of the execution-flow rail, already assigned to a row and a lane. */
export interface GraphNode {
  readonly id: string;
  readonly position: number;
  readonly title: string;
  readonly path?: string;
  readonly role?: StepRole;
  readonly conceptual: boolean;
  readonly changeKind: ChangeKind;
  readonly active: boolean;
  readonly depth: number;
  readonly hasChildren: boolean;
  readonly expanded: boolean;
  /** How many steps detail this one, shown as a badge while it is closed. */
  readonly childCount: number;
  /** Column in the gutter, reused once nothing depends on its step any more. */
  readonly lane: number;
  /** Index in flow order, which is also the row this node is drawn on. */
  readonly row: number;
  readonly messageCount: number;
  readonly reviewState: StepReviewState;
  readonly updateStatus?: StepUpdateStatus;
}

/** A dependency edge, drawn from a predecessor down to the step that follows it. */
export interface GraphEdge {
  readonly from: string;
  readonly to: string;
}

/**
 * The execution-flow rail: one node per row, dependencies drawn down the gutter.
 */
export interface StepGraph {
  readonly nodes: readonly GraphNode[];
  readonly laneCount: number;
  readonly edges: readonly GraphEdge[];
}

/** Steps of one file (or conceptual chapters), used by the by-file grouping. */
export interface StepGroup {
  readonly path: string;
  readonly conceptual?: boolean;
  readonly steps: readonly StepSummary[];
}

export interface ViewState {
  readonly sessions: readonly SessionSummary[];
  readonly kind: WalkthroughKind;
  readonly panel: ActivePanel;
  readonly activeSessionId?: string;
  readonly title?: string;
  readonly summary?: string;
  readonly overview?: WalkthroughOverview;
  readonly branchScope?: BranchScope;
  readonly update?: WalkthroughUpdate;
  readonly updateAvailable?: WalkthroughUpdateAvailability;
  readonly goal?: string;
  readonly agent?: AgentKind;
  readonly mode: ExplanationMode;
  readonly step?: WalkthroughStep;
  readonly prevStep?: StepLink;
  readonly nextStep?: StepLink;
  readonly stepNumber: number;
  readonly stepCount: number;
  readonly breadcrumbs: readonly StepBreadcrumb[];
  readonly chapterChildren: readonly ChapterChildSummary[];
  readonly inlineDiff: readonly InlineDiffLine[];
  readonly steps: readonly StepSummary[];
  readonly groups: readonly StepGroup[];
  readonly graph: StepGraph;
  readonly stale: boolean;
  readonly relocated: boolean;
  readonly canShowDiff: boolean;
  readonly degradedBaseline: boolean;
  /** Set when the active session came from an older companion than the one installed. */
  readonly staleCompanion?: string;
  readonly uncoveredHunks: readonly ChangeHunk[];
  readonly uncoveredFiles: readonly UncoveredFileGroup[];
  readonly excludedChanges: readonly ExcludedChange[];
  readonly branchInfo: BranchInfo;
  readonly preferredAgent: PreferredAgent;
  readonly reasoningEffort: ReasoningEffort;
  readonly languagePreference: LanguagePreference;
  readonly availableAgents: readonly LocalAgentOption[];
  readonly setupStatus: SetupStatus;
  readonly generation: GenerationStatus;
  readonly ask: AskStatus;
  readonly threads: Readonly<Record<string, TargetThread>>;
  readonly pendingAskTargetId?: string;
  readonly pendingAskPrefill?: string;
  readonly error?: string;
}
