use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

/// Agent implementations supported by the portable integration.
#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum AgentKind {
    Codex,
    ClaudeCode,
    Opencode,
    Antigravity,
    #[default]
    Other,
}

/// How a step changed relative to the previous revision during an incremental update.
#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum StepUpdateStatus {
    Added,
    Updated,
    Shifted,
    Unchanged,
}

/// Classification of an existing step during `inspect_walkthrough_delta`.
#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum DeltaStepStatus {
    Unchanged,
    Shifted,
    Modified,
    Deleted,
}

/// Metadata recording how a walkthrough revision evolved from an earlier session.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
#[serde(deny_unknown_fields)]
pub struct WalkthroughUpdate {
    pub base_walkthrough_id: String,
    pub previous_head_commit: String,
    pub head_commit: String,
    pub revision: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rebased: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub summary: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub commits: Vec<BranchCommit>,
}

/// The narrative role a step plays inside the overall design.
#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum StepRole {
    Chapter,
    Entry,
    Core,
    Data,
    Wiring,
    Guard,
    Test,
    Context,
}

/// Visual tone for one branch outcome inside a `branches` step diagram.
#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum BranchTone {
    Normal,
    Ok,
    Warn,
    Error,
}

/// Layout axis for a `layout` step diagram.
#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum LayoutDirection {
    Horizontal,
    Vertical,
}

/// Arrow style for a message inside a `sequence` step diagram.
#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum SequenceMessageKind {
    Call,
    Reply,
    Async,
}

/// One stage inside a `pipeline` step visual.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
#[serde(deny_unknown_fields)]
pub struct PipelineStage {
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub edge_label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub highlight: Option<bool>,
}

/// One conditional outcome inside a `branches` step visual.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
#[serde(deny_unknown_fields)]
pub struct BranchCase {
    pub when: String,
    pub outcome: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tone: Option<BranchTone>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub highlight: Option<bool>,
}

/// One contiguous segment or layer inside a `layout` step visual.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
#[serde(deny_unknown_fields)]
pub struct LayoutBlock {
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub weight: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub highlight: Option<bool>,
}

/// One directional message inside a `sequence` step visual.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
#[serde(deny_unknown_fields)]
pub struct SequenceMessage {
    pub from: String,
    pub to: String,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<SequenceMessageKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub highlight: Option<bool>,
}

/// Compact, structured visual explanation embedded inside an individual step card.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "lowercase")]
#[serde(deny_unknown_fields)]
pub enum StepVisual {
    Pipeline {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        title: Option<String>,
        stages: Vec<PipelineStage>,
    },
    Branches {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        title: Option<String>,
        condition: String,
        cases: Vec<BranchCase>,
    },
    Layout {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        title: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        direction: Option<LayoutDirection>,
        blocks: Vec<LayoutBlock>,
    },
    Sequence {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        title: Option<String>,
        actors: Vec<String>,
        messages: Vec<SequenceMessage>,
    },
}

/// A node in the high-level architecture or flow diagram shown on the overview page.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
#[serde(deny_unknown_fields)]
pub struct DiagramNode {
    pub id: String,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub step_id: Option<String>,
}

/// A directional relationship between two nodes in the overview diagram.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
#[serde(deny_unknown_fields)]
pub struct DiagramEdge {
    pub from: String,
    pub to: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
}

/// Interactive architecture/flow diagram rendered locally in the overview page.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
#[serde(deny_unknown_fields)]
pub struct OverviewDiagram {
    pub nodes: Vec<DiagramNode>,
    pub edges: Vec<DiagramEdge>,
}

/// Structured top-down design overview shown before diving into individual code blocks.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
#[serde(deny_unknown_fields)]
pub struct WalkthroughOverview {
    pub problem: String,
    pub design: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub takeaways: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub diagram: Option<OverviewDiagram>,
}

/// A commit included in a branch diff walkthrough.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
#[serde(deny_unknown_fields)]
pub struct BranchCommit {
    pub sha: String,
    pub subject: String,
}

/// Metadata capturing the exact Git branch diff scope of a branch walkthrough.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
#[serde(deny_unknown_fields)]
pub struct BranchScope {
    pub branch: String,
    pub base_ref: String,
    pub merge_base: String,
    pub head_commit: String,
    pub include_working_tree: bool,
    pub commits: Vec<BranchCommit>,
    pub changed_file_count: u32,
    pub additions: u32,
    pub deletions: u32,
}

/// Arguments accepted by the `begin_task` MCP tool.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
#[serde(deny_unknown_fields)]
pub struct BeginTaskRequest {
    pub goal: String,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub agent: AgentKind,
    #[serde(default)]
    pub session_id: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BeginTaskResult {
    pub task_id: String,
    pub workspace_root: String,
    pub started_at: String,
    pub degraded_baseline: bool,
    pub warnings: Vec<String>,
}

/// High-level role of a changed file so walkthrough agents prioritize production source.
#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "lowercase")]
pub enum FileCategory {
    Source,
    Config,
    Docs,
    Test,
}

/// Arguments accepted by the `inspect_branch_diff` MCP tool.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
#[serde(deny_unknown_fields)]
pub struct InspectBranchDiffRequest {
    #[serde(default)]
    pub base_ref: Option<String>,
    #[serde(default)]
    pub include_working_tree: Option<bool>,
    #[serde(default)]
    pub include_test_diffs: Option<bool>,
}

/// Per-file summary returned by `inspect_branch_diff` and `inspect_walkthrough_delta`.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BranchFileSummary {
    pub path: String,
    pub category: FileCategory,
    pub status: ChangeKind,
    pub additions: u32,
    pub deletions: u32,
    pub hunks: Vec<ChangeHunk>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub diff_preview: Option<String>,
}

/// Structured summary of the current branch diff relative to its merge base.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BranchDiffInspection {
    pub workspace_root: String,
    pub branch: String,
    pub base_ref: String,
    pub merge_base: String,
    pub head_commit: String,
    pub include_working_tree: bool,
    pub commits: Vec<BranchCommit>,
    pub files: Vec<BranchFileSummary>,
    pub excluded_changes: Vec<ExcludedChange>,
    pub total_files: u32,
    pub total_additions: u32,
    pub total_deletions: u32,
}

/// A code range (or conceptual chapter) and explanation supplied by the agent.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
#[serde(deny_unknown_fields)]
pub struct StepInput {
    pub id: String,
    /// Omitted only by a conceptual chapter step that groups child steps.
    #[serde(default)]
    pub path: Option<String>,
    /// Omitted by a conceptual chapter, or by an anchored parent that inherits its first
    /// leaf descendant's block in the same file.
    #[serde(default)]
    pub start_line: Option<u32>,
    #[serde(default)]
    pub end_line: Option<u32>,
    pub title: String,
    #[serde(default)]
    pub transition: Option<String>,
    #[serde(default)]
    pub visual: Option<StepVisual>,
    pub explanation: String,
    #[serde(default)]
    pub role: Option<StepRole>,
    #[serde(default)]
    pub flow_after: Vec<String>,
    #[serde(default)]
    pub symbol: Option<String>,
    /// The step this one details. Absent for a top-level step.
    #[serde(default)]
    pub parent_id: Option<String>,
}

/// A step input with its target settled, so later stages never handle partial ranges.
#[derive(Clone, Debug)]
pub(crate) struct ResolvedStep {
    pub input: StepInput,
    pub path: Option<String>,
    pub range: Option<(u32, u32)>,
    pub depth: u32,
}

/// Arguments accepted by the `publish_walkthrough` MCP tool.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
#[serde(deny_unknown_fields)]
pub struct PublishWalkthroughRequest {
    #[serde(default)]
    pub task_id: Option<String>,
    pub title: String,
    pub summary: String,
    #[serde(default)]
    pub overview: Option<WalkthroughOverview>,
    pub steps: Vec<StepInput>,
    #[serde(default)]
    pub goal: Option<String>,
    #[serde(default)]
    pub agent: AgentKind,
    #[serde(default)]
    pub session_id: Option<String>,
}

/// Arguments accepted by the `publish_branch_walkthrough` MCP tool.
///
/// Explains the overall design and core changes of the current Git branch against its
/// merge base in pure core narrative mode: remaining hunks are recorded cleanly in
/// `uncoveredHunks` for on-demand inspection rather than blocking publication.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
#[serde(deny_unknown_fields)]
pub struct PublishBranchWalkthroughRequest {
    #[serde(default)]
    pub base_ref: Option<String>,
    #[serde(default)]
    pub include_working_tree: Option<bool>,
    pub title: String,
    pub summary: String,
    #[serde(default)]
    pub overview: Option<WalkthroughOverview>,
    pub steps: Vec<StepInput>,
    #[serde(default)]
    pub goal: Option<String>,
    #[serde(default)]
    pub agent: AgentKind,
    #[serde(default)]
    pub session_id: Option<String>,
}

/// Arguments accepted by the `publish_explanation` MCP tool.
///
/// An explanation has no baseline and no diff, so it needs neither a task nor coverage
/// validation. Only the steps and the question they answer are supplied.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
#[serde(deny_unknown_fields)]
pub struct PublishExplanationRequest {
    pub title: String,
    pub summary: String,
    pub topic: String,
    #[serde(default)]
    pub overview: Option<WalkthroughOverview>,
    pub steps: Vec<StepInput>,
    #[serde(default)]
    pub agent: AgentKind,
    #[serde(default)]
    pub session_id: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PublishWalkthroughResult {
    pub walkthrough_id: String,
    pub session_path: String,
    pub step_count: usize,
    pub changed_hunk_count: usize,
    pub excluded_changes: Vec<ExcludedChange>,
    pub warnings: Vec<String>,
}

/// Arguments accepted by the `inspect_walkthrough_delta` MCP tool.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
#[serde(deny_unknown_fields)]
pub struct InspectWalkthroughDeltaRequest {
    pub walkthrough_id: String,
    #[serde(default)]
    pub include_working_tree: Option<bool>,
    #[serde(default)]
    pub include_test_diffs: Option<bool>,
}

/// Impact of commits since the previous walkthrough on one existing step.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StepDeltaImpact {
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_id: Option<String>,
    pub depth: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub role: Option<StepRole>,
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub start_line: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub end_line: Option<u32>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub flow_after: Vec<String>,
    pub status: DeltaStepStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub relocated_start_line: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub relocated_end_line: Option<u32>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub overlapping_hunks: Vec<ChangeHunk>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub existing_transition: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub existing_explanation: Option<String>,
}

/// Counts of existing steps by delta impact category.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeltaSummaryCounts {
    pub total_steps: usize,
    pub unchanged: usize,
    pub shifted: usize,
    pub modified: usize,
    pub deleted: usize,
}

/// Recommended update strategy computed by `inspect_walkthrough_delta`.
#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum DeltaStrategy {
    UpToDate,
    Incremental,
    RewriteRecommended,
}

/// Structured read-only delta returned by `inspect_walkthrough_delta`.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WalkthroughDeltaInspection {
    pub walkthrough_id: String,
    pub kind: WalkthroughKind,
    pub title: String,
    pub summary: String,
    pub topic_or_goal: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub base_ref: Option<String>,
    pub branch: String,
    pub previous_head_commit: String,
    pub head_commit: String,
    pub rebased: bool,
    pub include_working_tree: bool,
    pub strategy: DeltaStrategy,
    pub new_commits: Vec<BranchCommit>,
    pub delta_files: Vec<BranchFileSummary>,
    pub excluded_changes: Vec<ExcludedChange>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub existing_overview: Option<WalkthroughOverview>,
    pub step_impacts: Vec<StepDeltaImpact>,
    pub summary_counts: DeltaSummaryCounts,
}

/// Patch modifying one existing step during `update_walkthrough`.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
#[serde(deny_unknown_fields)]
pub struct StepPatchInput {
    pub id: String,
    #[serde(default)]
    pub path: Option<String>,
    #[serde(default)]
    pub start_line: Option<u32>,
    #[serde(default)]
    pub end_line: Option<u32>,
    #[serde(default)]
    pub clear_anchor: Option<bool>,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub transition: Option<String>,
    #[serde(default)]
    pub clear_transition: Option<bool>,
    #[serde(default)]
    pub visual: Option<StepVisual>,
    #[serde(default)]
    pub clear_visual: Option<bool>,
    #[serde(default)]
    pub explanation: Option<String>,
    #[serde(default)]
    pub role: Option<StepRole>,
    #[serde(default)]
    pub flow_after: Option<Vec<String>>,
    #[serde(default)]
    pub symbol: Option<String>,
    #[serde(default)]
    pub parent_id: Option<String>,
    #[serde(default)]
    pub clear_parent: Option<bool>,
}

/// New step added during `update_walkthrough`, with optional placement hint.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
#[serde(deny_unknown_fields)]
pub struct AddStepInput {
    pub id: String,
    #[serde(default)]
    pub path: Option<String>,
    #[serde(default)]
    pub start_line: Option<u32>,
    #[serde(default)]
    pub end_line: Option<u32>,
    pub title: String,
    #[serde(default)]
    pub transition: Option<String>,
    #[serde(default)]
    pub visual: Option<StepVisual>,
    pub explanation: String,
    #[serde(default)]
    pub role: Option<StepRole>,
    #[serde(default)]
    pub flow_after: Vec<String>,
    #[serde(default)]
    pub symbol: Option<String>,
    #[serde(default)]
    pub parent_id: Option<String>,
    #[serde(default)]
    pub insert_after: Option<String>,
}

/// Arguments accepted by the `update_walkthrough` MCP tool.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
#[serde(deny_unknown_fields)]
pub struct UpdateWalkthroughRequest {
    pub base_walkthrough_id: String,
    #[serde(default)]
    pub include_working_tree: Option<bool>,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub summary: Option<String>,
    #[serde(default)]
    pub overview: Option<WalkthroughOverview>,
    #[serde(default)]
    pub update_summary: Option<String>,
    #[serde(default)]
    pub update_steps: Vec<StepPatchInput>,
    #[serde(default)]
    pub add_steps: Vec<AddStepInput>,
    #[serde(default)]
    pub remove_step_ids: Vec<String>,
    #[serde(default)]
    pub step_order: Option<Vec<String>>,
    #[serde(default)]
    pub agent: AgentKind,
    #[serde(default)]
    pub session_id: Option<String>,
}

/// Result returned by `update_walkthrough`.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateWalkthroughResult {
    pub walkthrough_id: String,
    pub base_walkthrough_id: String,
    pub revision: u32,
    pub session_path: String,
    pub step_count: usize,
    pub added_step_count: usize,
    pub updated_step_count: usize,
    pub shifted_step_count: usize,
    pub unchanged_step_count: usize,
    pub removed_step_count: usize,
    pub changed_hunk_count: usize,
    pub excluded_changes: Vec<ExcludedChange>,
    pub warnings: Vec<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
#[serde(deny_unknown_fields)]
pub struct TaskIdRequest {
    pub task_id: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskStatusResult {
    pub task_id: String,
    pub exists: bool,
    pub workspace_root: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct BaselineManifest {
    pub id: String,
    pub workspace_root: String,
    pub git_root: Option<String>,
    pub head: Option<String>,
    pub goal: String,
    pub title: Option<String>,
    pub agent: AgentKind,
    pub session_id: Option<String>,
    pub started_at: String,
    pub degraded_baseline: bool,
    pub snapshots: BTreeMap<String, String>,
    pub baseline_absent: Vec<String>,
    pub excluded_snapshots: Vec<ExcludedChange>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
#[serde(deny_unknown_fields)]
pub struct Walkthrough {
    pub schema_version: u32,
    /// The companion that wrote this session.
    ///
    /// An agent keeps the companion it started with, so an editor can be several
    /// releases ahead of the process publishing to it. Recording the version lets the
    /// editor say so instead of leaving a walkthrough that silently lacks whatever the
    /// newer protocol added. Absent in a session published before this was recorded.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub companion_version: Option<String>,
    pub kind: WalkthroughKind,
    pub id: String,
    pub workspace_fingerprint: String,
    pub title: String,
    pub summary: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub overview: Option<WalkthroughOverview>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch_scope: Option<BranchScope>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_commit: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub update: Option<WalkthroughUpdate>,
    pub agent: WalkthroughAgent,
    pub task: WalkthroughTask,
    pub created_at: String,
    pub steps: Vec<WalkthroughStep>,
    pub file_order: Vec<String>,
    pub flow_order: Vec<String>,
    pub changed_hunks: Vec<ChangeHunk>,
    /// Hunks that no step explains. Allowed when `degraded_baseline` is true or when
    /// `kind` is `Branch` (pure core narrative mode).
    pub uncovered_hunks: Vec<ChangeHunk>,
    pub excluded_changes: Vec<ExcludedChange>,
    pub degraded_baseline: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
#[serde(deny_unknown_fields)]
pub struct WalkthroughAgent {
    pub kind: AgentKind,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
#[serde(deny_unknown_fields)]
pub struct WalkthroughTask {
    pub id: String,
    pub goal: String,
    pub started_at: String,
    pub completed_at: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
#[serde(deny_unknown_fields)]
pub struct WalkthroughStep {
    pub id: String,
    /// The step this one details, for the nested step list. Absent at the top level.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_id: Option<String>,
    /// Distance from the top level, so a reader need not walk the parent chain. Absent in
    /// a session published before nesting existed, which reads back as a flat list.
    #[serde(default)]
    pub depth: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role: Option<StepRole>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub transition: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub visual: Option<StepVisual>,
    pub explanation: String,
    pub change_kind: ChangeKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub anchor: Option<CodeAnchor>,
    pub flow_after: Vec<String>,
    pub target_available: bool,
    /// The baseline text this step replaced, present when a diff can be shown.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub previous_text: Option<String>,
    /// How this step changed relative to the base revision in an incremental update.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub update_status: Option<StepUpdateStatus>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
#[serde(deny_unknown_fields)]
pub struct CodeAnchor {
    pub start_line: u32,
    pub end_line: u32,
    pub line_count: u32,
    pub normalized_hash: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub symbol: Option<String>,
}

/// What a walkthrough explains.
#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum WalkthroughKind {
    /// Explains what a task modified, validated against the recorded baseline.
    #[default]
    Change,
    /// A tour of code that was not modified, published for an analysis request.
    Explanation,
    /// A core-narrative walkthrough of a Git branch diff against its merge base.
    Branch,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum ChangeKind {
    Add,
    Modify,
    Delete,
    Rename,
    /// The block did not change (or is a conceptual chapter); shown for narrative clarity.
    Context,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
#[serde(deny_unknown_fields)]
pub struct ChangeHunk {
    pub path: String,
    pub start_line: u32,
    pub end_line: u32,
    pub kind: ChangeKind,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
#[serde(deny_unknown_fields)]
pub struct ExcludedChange {
    pub path: String,
    pub reason: String,
}

/// A changed hunk together with the text it replaced, kept only in memory so that
/// steps can carry a small "before" excerpt without storing whole source files.
#[derive(Clone, Debug)]
pub(crate) struct HunkDetail {
    pub hunk: ChangeHunk,
    pub previous_text: String,
}

#[derive(Debug)]
pub(crate) struct DiffResult {
    pub details: Vec<HunkDetail>,
    pub excluded: Vec<ExcludedChange>,
}

impl DiffResult {
    /// Returns the published hunks without their baseline text.
    pub(crate) fn hunks(&self) -> Vec<ChangeHunk> {
        self.details
            .iter()
            .map(|detail| detail.hunk.clone())
            .collect()
    }
}
