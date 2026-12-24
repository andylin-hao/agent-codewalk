use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    path::{Path, PathBuf},
};

use chrono::Utc;
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::{
    CodeWalkError, Result,
    baseline::{
        calculate_changes, create_baseline, create_degraded_baseline, detect_renamed_destinations,
        resolve_workspace_path, validate_non_empty,
    },
    branch::{DiffPreviewMode, calculate_branch_diff, current_head_commit},
    delta,
    model::{
        BeginTaskRequest, BeginTaskResult, BranchDiffInspection, ChangeHunk, ChangeKind,
        CodeAnchor, HunkDetail, InspectBranchDiffRequest, InspectWalkthroughDeltaRequest,
        OverviewDiagram, PublishBranchWalkthroughRequest, PublishExplanationRequest,
        PublishWalkthroughRequest, PublishWalkthroughResult, ResolvedStep, StepInput, StepRole,
        StepVisual, TaskStatusResult, UpdateWalkthroughRequest, UpdateWalkthroughResult,
        Walkthrough, WalkthroughAgent, WalkthroughDeltaInspection, WalkthroughKind,
        WalkthroughOverview, WalkthroughStep, WalkthroughTask,
    },
    storage::Storage,
};

const MAX_STEPS: usize = 500;
const MAX_IDENTIFIER_CHARACTERS: usize = 100;
const MAX_TITLE_CHARACTERS: usize = 200;
const MAX_TRANSITION_CHARACTERS: usize = 500;
const MAX_EXPLANATION_CHARACTERS: usize = 10_000;
const MAX_PROBLEM_CHARACTERS: usize = 4_000;
const MAX_TAKEAWAYS: usize = 20;
const MAX_TAKEAWAY_CHARACTERS: usize = 500;
const MAX_DIAGRAM_NODES: usize = 30;
const MAX_DIAGRAM_EDGES: usize = 60;
const MAX_DIAGRAM_LABEL_CHARACTERS: usize = 120;
const MAX_DIAGRAM_DETAIL_CHARACTERS: usize = 300;
const MAX_DIAGRAM_EDGE_LABEL_CHARACTERS: usize = 100;
const MAX_PREVIOUS_TEXT_CHARACTERS: usize = 4_000;
/// How deep a walkthrough may nest. Two levels is the shape the skill recommends; this
/// only bounds recursion so a malformed request cannot blow the stack.
const MAX_DEPTH: u32 = 8;
const WORKSPACE_ENVIRONMENT_VARIABLE: &str = "AGENT_CODEWALK_WORKSPACE";

/// Implements task capture, branch inspection, and walkthrough publication independently
/// from MCP transport.
#[derive(Clone, Debug)]
pub struct CodeWalkService {
    workspace_root: PathBuf,
    storage: Storage,
}

impl CodeWalkService {
    /// Creates a service for the process working directory and platform data directory.
    ///
    /// # Errors
    ///
    /// Returns an error when either directory cannot be resolved or initialized.
    pub fn from_environment() -> Result<Self> {
        let current_dir = std::env::current_dir()
            .map_err(|error| CodeWalkError::io("current directory", error))?;
        Self::new(
            &resolve_workspace_root(&current_dir),
            Storage::from_environment()?,
        )
    }

    /// Creates a service rooted at an explicit workspace.
    ///
    /// # Errors
    ///
    /// Returns an error when the workspace cannot be canonicalized.
    pub fn new(workspace_root: &Path, storage: Storage) -> Result<Self> {
        let workspace_root = workspace_root
            .canonicalize()
            .map_err(|error| CodeWalkError::io(workspace_root, error))?;
        Ok(Self {
            workspace_root,
            storage,
        })
    }

    /// Records the repository state immediately before a coding task mutates files.
    ///
    /// # Errors
    ///
    /// Returns an error for invalid input, inaccessible files, or failed Git operations.
    pub fn begin_task(&self, request: BeginTaskRequest) -> Result<BeginTaskResult> {
        let (manifest, warnings) = create_baseline(&self.storage, &self.workspace_root, request)?;
        Ok(BeginTaskResult {
            task_id: manifest.id,
            workspace_root: manifest.workspace_root,
            started_at: manifest.started_at,
            degraded_baseline: manifest.degraded_baseline,
            warnings,
        })
    }

    /// Inspects the current Git branch diff against its merge base without publishing.
    ///
    /// # Errors
    ///
    /// Returns an error if the workspace is not a Git repository, has no `HEAD`, the
    /// requested `base_ref` is invalid or missing, or Git commands fail.
    pub fn inspect_branch_diff(
        &self,
        request: &InspectBranchDiffRequest,
    ) -> Result<BranchDiffInspection> {
        let include_working_tree = request.include_working_tree.unwrap_or(true);
        let preview_mode = if request.include_test_diffs.unwrap_or(false) {
            DiffPreviewMode::All
        } else {
            DiffPreviewMode::SourceOnly
        };
        let data = calculate_branch_diff(
            &self.workspace_root,
            request.base_ref.as_deref(),
            include_working_tree,
            preview_mode,
        )?;
        Ok(BranchDiffInspection {
            workspace_root: self.workspace_root.to_string_lossy().into_owned(),
            branch: data.scope.branch,
            base_ref: data.scope.base_ref,
            merge_base: data.scope.merge_base,
            head_commit: data.scope.head_commit,
            include_working_tree: data.scope.include_working_tree,
            commits: data.scope.commits,
            files: data.files,
            excluded_changes: data.diff.excluded,
            total_files: data.scope.changed_file_count,
            total_additions: data.scope.additions,
            total_deletions: data.scope.deletions,
        })
    }

    /// Validates and persists a pure core-narrative walkthrough for the current Git branch.
    ///
    /// Unlike a task walkthrough, uncovered hunks are intentionally allowed and stored for
    /// on-demand inspection so the narrative can stay focused on the core design and logic.
    ///
    /// # Errors
    ///
    /// Returns an error when the workspace has no branch diff, the protocol input is
    /// invalid, an anchor does not exist, or the flow graph contains a cycle.
    pub fn publish_branch_walkthrough(
        &self,
        request: PublishBranchWalkthroughRequest,
    ) -> Result<PublishWalkthroughResult> {
        if let Some(goal) = &request.goal {
            validate_non_empty("goal", goal)?;
        }
        let step_ids = validate_common(
            &request.title,
            &request.summary,
            request.overview.as_ref(),
            &request.steps,
        )?;
        let _ = step_ids;
        let include_working_tree = request.include_working_tree.unwrap_or(true);
        let branch_data = calculate_branch_diff(
            &self.workspace_root,
            request.base_ref.as_deref(),
            include_working_tree,
            DiffPreviewMode::None,
        )?;
        if branch_data.diff.details.is_empty() && branch_data.diff.excluded.is_empty() {
            return Err(CodeWalkError::InvalidRequest(format!(
                "no changes were found on branch `{}` relative to `{}`",
                branch_data.scope.branch, branch_data.scope.base_ref
            )));
        }

        let resolved = resolve_hierarchy(&request.steps)?;
        let uncovered = uncovered_hunks(&resolved, &branch_data.diff.details);
        let mut steps = Vec::with_capacity(resolved.len());
        for step in resolved {
            steps.push(self.enrich_step(step, &branch_data.diff.details, &branch_data.renamed)?);
        }
        let file_order = file_order(&steps);
        let flow_order = flow_order(&steps, &published_order(&steps))?;
        let created_at = Utc::now().to_rfc3339();
        let walkthrough_id = Uuid::new_v4().to_string();
        let default_goal = format!(
            "Explain branch {} relative to {}",
            branch_data.scope.branch, branch_data.scope.base_ref
        );
        let walkthrough = Walkthrough {
            schema_version: 1,
            companion_version: Some(env!("CARGO_PKG_VERSION").to_owned()),
            kind: WalkthroughKind::Branch,
            id: walkthrough_id.clone(),
            workspace_fingerprint: Storage::workspace_fingerprint(&self.workspace_root),
            title: request.title,
            summary: request.summary,
            overview: request.overview,
            branch_scope: Some(branch_data.scope),
            source_commit: None,
            update: None,
            agent: WalkthroughAgent {
                kind: request.agent,
                session_id: request.session_id,
            },
            task: WalkthroughTask {
                id: format!("branch-{walkthrough_id}"),
                goal: request.goal.unwrap_or(default_goal),
                started_at: created_at.clone(),
                completed_at: created_at.clone(),
            },
            created_at,
            steps,
            file_order,
            flow_order,
            changed_hunks: branch_data.diff.hunks(),
            uncovered_hunks: uncovered,
            excluded_changes: branch_data.diff.excluded,
            degraded_baseline: false,
        };
        let session_path =
            self.storage
                .write_session(&self.workspace_root, &walkthrough_id, &walkthrough)?;

        let mut warnings = Vec::new();
        if !walkthrough.excluded_changes.is_empty() {
            warnings
                .push("Some binary, large, or generated changes are listed separately.".to_owned());
        }
        Ok(PublishWalkthroughResult {
            walkthrough_id,
            session_path: session_path.to_string_lossy().into_owned(),
            step_count: walkthrough.steps.len(),
            changed_hunk_count: walkthrough.changed_hunks.len(),
            excluded_changes: walkthrough.excluded_changes,
            warnings,
        })
    }

    /// Validates and persists a complete walkthrough for a recorded task.
    ///
    /// # Errors
    ///
    /// Returns an error when the task is missing, the protocol is invalid, or changed hunks are
    /// not covered by the supplied steps.
    pub fn publish_walkthrough(
        &self,
        request: PublishWalkthroughRequest,
    ) -> Result<PublishWalkthroughResult> {
        validate_publish_request(&request)?;
        let manifest = if let Some(task_id) = request.task_id.as_deref() {
            self.storage.read_manifest(&self.workspace_root, task_id)?
        } else {
            create_degraded_baseline(
                &self.workspace_root,
                request
                    .goal
                    .clone()
                    .unwrap_or_else(|| request.title.clone()),
                request.agent.clone(),
                request.session_id.clone(),
            )
        };
        if Path::new(&manifest.workspace_root) != self.workspace_root {
            return Err(CodeWalkError::InvalidRequest(
                "task baseline belongs to a different workspace".to_owned(),
            ));
        }

        let changes = calculate_changes(&self.storage, &self.workspace_root, &manifest)?;
        if changes.details.is_empty() && changes.excluded.is_empty() && !manifest.degraded_baseline
        {
            return Err(CodeWalkError::InvalidRequest(
                "no changes were found relative to the task baseline".to_owned(),
            ));
        }
        // A complete baseline knows exactly what changed, so an unexplained hunk is a
        // hard error. A degraded baseline only guesses, so the same finding is reported
        // to the reader instead of blocking publication.
        let resolved = resolve_hierarchy(&request.steps)?;
        let uncovered = uncovered_hunks(&resolved, &changes.details);
        if !uncovered.is_empty() && !manifest.degraded_baseline {
            return Err(CodeWalkError::IncompleteCoverage(describe_hunks(
                &uncovered,
            )));
        }
        let renamed = detect_renamed_destinations(&self.workspace_root, manifest.head.as_deref());

        let mut steps = Vec::with_capacity(resolved.len());
        for step in resolved {
            steps.push(self.enrich_step(step, &changes.details, &renamed)?);
        }
        let file_order = file_order(&steps);
        let flow_order = flow_order(&steps, &published_order(&steps))?;
        let completed_at = Utc::now().to_rfc3339();
        let walkthrough_id = Uuid::new_v4().to_string();
        let walkthrough = Walkthrough {
            schema_version: 1,
            companion_version: Some(env!("CARGO_PKG_VERSION").to_owned()),
            kind: WalkthroughKind::Change,
            id: walkthrough_id.clone(),
            workspace_fingerprint: Storage::workspace_fingerprint(&self.workspace_root),
            title: request.title,
            summary: request.summary,
            overview: request.overview,
            branch_scope: None,
            source_commit: None,
            update: None,
            agent: WalkthroughAgent {
                kind: manifest.agent,
                session_id: manifest.session_id,
            },
            task: WalkthroughTask {
                id: manifest.id.clone(),
                goal: manifest.goal,
                started_at: manifest.started_at,
                completed_at: completed_at.clone(),
            },
            created_at: completed_at,
            steps,
            file_order,
            flow_order,
            changed_hunks: changes.hunks(),
            uncovered_hunks: uncovered,
            excluded_changes: changes.excluded.clone(),
            degraded_baseline: manifest.degraded_baseline,
        };
        let session_path =
            self.storage
                .write_session(&self.workspace_root, &walkthrough_id, &walkthrough)?;
        self.storage
            .delete_task(&self.workspace_root, &manifest.id)?;

        let warnings = change_walkthrough_warnings(&walkthrough);
        Ok(PublishWalkthroughResult {
            walkthrough_id,
            session_path: session_path.to_string_lossy().into_owned(),
            step_count: walkthrough.steps.len(),
            changed_hunk_count: walkthrough.changed_hunks.len(),
            excluded_changes: walkthrough.excluded_changes,
            warnings,
        })
    }

    /// Publishes a tour of code that this task did not modify.
    ///
    /// Analysis and explanation requests produce no diff, so there is no baseline to
    /// record, nothing to validate coverage against, and no previous text to show. Every
    /// anchored step must point at code that exists in this workspace.
    ///
    /// # Errors
    ///
    /// Returns an error for invalid input, a step outside the workspace, a step whose
    /// range does not exist, or a cyclic execution-flow graph.
    pub fn publish_explanation(
        &self,
        request: PublishExplanationRequest,
    ) -> Result<PublishWalkthroughResult> {
        validate_common(
            &request.title,
            &request.summary,
            request.overview.as_ref(),
            &request.steps,
        )?;
        validate_non_empty("topic", &request.topic)?;

        let mut steps = Vec::with_capacity(request.steps.len());
        for step in resolve_hierarchy(&request.steps)? {
            steps.push(self.explanation_step(step)?);
        }
        let file_order = file_order(&steps);
        let flow_order = flow_order(&steps, &published_order(&steps))?;
        let created_at = Utc::now().to_rfc3339();
        let walkthrough_id = Uuid::new_v4().to_string();
        let walkthrough = Walkthrough {
            schema_version: 1,
            companion_version: Some(env!("CARGO_PKG_VERSION").to_owned()),
            kind: WalkthroughKind::Explanation,
            id: walkthrough_id.clone(),
            workspace_fingerprint: Storage::workspace_fingerprint(&self.workspace_root),
            title: request.title,
            summary: request.summary,
            overview: request.overview,
            branch_scope: None,
            source_commit: current_head_commit(&self.workspace_root),
            update: None,
            agent: WalkthroughAgent {
                kind: request.agent,
                session_id: request.session_id,
            },
            task: WalkthroughTask {
                id: format!("explanation-{walkthrough_id}"),
                goal: request.topic,
                started_at: created_at.clone(),
                completed_at: created_at.clone(),
            },
            created_at,
            steps,
            file_order,
            flow_order,
            changed_hunks: Vec::new(),
            uncovered_hunks: Vec::new(),
            excluded_changes: Vec::new(),
            degraded_baseline: false,
        };
        let session_path =
            self.storage
                .write_session(&self.workspace_root, &walkthrough_id, &walkthrough)?;
        Ok(PublishWalkthroughResult {
            walkthrough_id,
            session_path: session_path.to_string_lossy().into_owned(),
            step_count: walkthrough.steps.len(),
            changed_hunk_count: 0,
            excluded_changes: Vec::new(),
            warnings: Vec::new(),
        })
    }

    /// Inspects how new commits or workspace edits affect an existing walkthrough.
    ///
    /// # Errors
    ///
    /// Returns an error when the session cannot be loaded, has no recorded source commit,
    /// or Git delta inspection fails.
    pub fn inspect_walkthrough_delta(
        &self,
        request: &InspectWalkthroughDeltaRequest,
    ) -> Result<WalkthroughDeltaInspection> {
        delta::inspect_walkthrough_delta(self, request)
    }

    /// Applies an incremental patch to an existing branch or explanation walkthrough and
    /// publishes a new validated revision while preserving the base session.
    ///
    /// # Errors
    ///
    /// Returns an error when the base session is missing, no changes occurred, a kept step
    /// no longer matches live code, or the merged walkthrough fails validation.
    pub fn update_walkthrough(
        &self,
        request: UpdateWalkthroughRequest,
    ) -> Result<UpdateWalkthroughResult> {
        delta::update_walkthrough(self, request)
    }

    /// Idempotently removes an unpublished task baseline.
    ///
    /// # Errors
    ///
    /// Returns an error when the task identifier is invalid or local state cannot be removed.
    pub fn abort_task(&self, task_id: &str) -> Result<TaskStatusResult> {
        validate_non_empty("taskId", task_id)?;
        let existed = self.storage.task_exists(&self.workspace_root, task_id);
        self.storage.delete_task(&self.workspace_root, task_id)?;
        Ok(TaskStatusResult {
            task_id: task_id.to_owned(),
            exists: existed,
            workspace_root: self.workspace_root.to_string_lossy().into_owned(),
        })
    }

    /// Reports whether a task baseline exists in this workspace.
    ///
    /// # Errors
    ///
    /// Returns an error when the task identifier is empty.
    pub fn get_status(&self, task_id: &str) -> Result<TaskStatusResult> {
        validate_non_empty("taskId", task_id)?;
        Ok(TaskStatusResult {
            task_id: task_id.to_owned(),
            exists: self.storage.task_exists(&self.workspace_root, task_id),
            workspace_root: self.workspace_root.to_string_lossy().into_owned(),
        })
    }

    #[must_use]
    pub fn workspace_root(&self) -> &Path {
        &self.workspace_root
    }

    /// The directory holding baselines, sessions, and the companion's own settings.
    #[must_use]
    pub fn storage_root(&self) -> &Path {
        self.storage.root()
    }

    pub(crate) fn storage(&self) -> &Storage {
        &self.storage
    }

    /// Returns the number of unpublished task baselines for this workspace.
    ///
    /// # Errors
    ///
    /// Returns an error when the task storage directory cannot be read.
    pub fn pending_task_count(&self) -> Result<usize> {
        self.storage.pending_task_count(&self.workspace_root)
    }

    /// Builds a step for a tour, which must point at code that exists right now unless it
    /// is a conceptual chapter parent.
    pub(crate) fn explanation_step(&self, step: ResolvedStep) -> Result<WalkthroughStep> {
        let Some(normalized_path) = step.path else {
            return Ok(conceptual_step(step));
        };
        let (start_line, end_line) = step.range.ok_or_else(|| {
            CodeWalkError::InvalidRequest("anchored step missing range".to_owned())
        })?;
        let absolute_path = resolve_workspace_path(&self.workspace_root, &normalized_path)?;
        if !absolute_path.is_file() {
            return Err(CodeWalkError::InvalidRequest(format!(
                "explanation step {} points at {}, which is not a file in this workspace",
                step.input.id, normalized_path
            )));
        }
        let content = fs::read_to_string(&absolute_path)
            .map_err(|error| CodeWalkError::io(&absolute_path, error))?;
        let anchor = make_anchor(
            &content,
            &step.input,
            &normalized_path,
            start_line,
            end_line,
        )?;
        Ok(WalkthroughStep {
            id: step.input.id,
            parent_id: step.input.parent_id,
            depth: step.depth,
            role: step.input.role,
            path: Some(normalized_path),
            title: step.input.title,
            transition: step.input.transition,
            visual: step.input.visual,
            explanation: step.input.explanation,
            change_kind: ChangeKind::Context,
            anchor: Some(anchor),
            flow_after: step.input.flow_after,
            target_available: true,
            previous_text: None,
            update_status: None,
        })
    }

    pub(crate) fn enrich_step(
        &self,
        step: ResolvedStep,
        details: &[HunkDetail],
        renamed: &BTreeSet<String>,
    ) -> Result<WalkthroughStep> {
        let Some(normalized_path) = step.path else {
            return Ok(conceptual_step(step));
        };
        let (start_line, end_line) = step.range.ok_or_else(|| {
            CodeWalkError::InvalidRequest("anchored step missing range".to_owned())
        })?;
        let absolute_path = resolve_workspace_path(&self.workspace_root, &normalized_path)?;
        let (target_available, anchor) = if absolute_path.is_file() {
            let content = fs::read_to_string(&absolute_path)
                .map_err(|error| CodeWalkError::io(&absolute_path, error))?;
            (
                true,
                make_anchor(
                    &content,
                    &step.input,
                    &normalized_path,
                    start_line,
                    end_line,
                )?,
            )
        } else {
            if start_line != 1 || end_line != 1 {
                return Err(CodeWalkError::InvalidRequest(format!(
                    "deleted target {normalized_path} must use the fallback range 1..1",
                )));
            }
            (false, make_deleted_anchor(&step.input))
        };
        let overlapping = overlapping_details(&normalized_path, start_line, end_line, details);
        let change_kind = if renamed.contains(&normalized_path) {
            ChangeKind::Rename
        } else {
            infer_change_kind(&overlapping, !details.is_empty())
        };
        Ok(WalkthroughStep {
            id: step.input.id,
            parent_id: step.input.parent_id,
            depth: step.depth,
            role: step.input.role,
            path: Some(normalized_path),
            title: step.input.title,
            transition: step.input.transition,
            visual: step.input.visual,
            explanation: step.input.explanation,
            change_kind,
            anchor: Some(anchor),
            flow_after: step.input.flow_after,
            target_available,
            previous_text: previous_text(&overlapping),
            update_status: None,
        })
    }
}

fn change_walkthrough_warnings(walkthrough: &Walkthrough) -> Vec<String> {
    let mut warnings = Vec::new();
    if walkthrough.degraded_baseline {
        warnings.push("The walkthrough was published without a complete Git baseline.".to_owned());
    }
    if !walkthrough.excluded_changes.is_empty() {
        warnings.push(
            "Some binary, large, or unsupported changes are listed but not highlighted.".to_owned(),
        );
    }
    if !walkthrough.uncovered_hunks.is_empty() {
        warnings.push(format!(
            "No step explains these changes: {}.",
            describe_hunks(&walkthrough.uncovered_hunks)
        ));
    }
    warnings
}

fn conceptual_step(step: ResolvedStep) -> WalkthroughStep {
    WalkthroughStep {
        id: step.input.id,
        parent_id: step.input.parent_id,
        depth: step.depth,
        role: Some(step.input.role.unwrap_or(StepRole::Chapter)),
        path: None,
        title: step.input.title,
        transition: step.input.transition,
        visual: step.input.visual,
        explanation: step.input.explanation,
        change_kind: ChangeKind::Context,
        anchor: None,
        flow_after: step.input.flow_after,
        target_available: false,
        previous_text: None,
        update_status: None,
    }
}

/// Chooses the directory that identifies the workspace for storage and playback.
///
/// An agent is frequently started in a subdirectory of the repository the editor has
/// open. Fingerprinting the raw working directory made those sessions invisible, so the
/// Git top level wins whenever one exists. `AGENT_CODEWALK_WORKSPACE` overrides both for
/// setups where neither assumption holds.
fn resolve_workspace_root(current_dir: &Path) -> PathBuf {
    if let Some(configured) = std::env::var_os(WORKSPACE_ENVIRONMENT_VARIABLE) {
        let candidate = PathBuf::from(configured);
        if candidate.is_dir() {
            return candidate;
        }
    }
    git_top_level(current_dir).unwrap_or_else(|| current_dir.to_owned())
}

fn git_top_level(current_dir: &Path) -> Option<PathBuf> {
    let output = std::process::Command::new("git")
        .args(["rev-parse", "--show-toplevel"])
        .current_dir(current_dir)
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let path = PathBuf::from(String::from_utf8(output.stdout).ok()?.trim());
    path.is_dir().then_some(path)
}

fn validate_publish_request(request: &PublishWalkthroughRequest) -> Result<()> {
    if let Some(task_id) = &request.task_id {
        validate_non_empty("taskId", task_id)?;
    }
    if let Some(goal) = &request.goal {
        validate_non_empty("goal", goal)?;
    }
    validate_common(
        &request.title,
        &request.summary,
        request.overview.as_ref(),
        &request.steps,
    )?;
    Ok(())
}

/// Validates the parts shared across change, branch, and explanation publications.
pub(crate) fn validate_common<'a>(
    title: &str,
    summary: &str,
    overview: Option<&WalkthroughOverview>,
    steps: &'a [StepInput],
) -> Result<BTreeSet<&'a str>> {
    validate_bounded("title", title, MAX_TITLE_CHARACTERS)?;
    validate_bounded("summary", summary, MAX_EXPLANATION_CHARACTERS)?;
    if steps.is_empty() {
        return Err(CodeWalkError::InvalidRequest(
            "at least one walkthrough step is required".to_owned(),
        ));
    }
    if steps.len() > MAX_STEPS {
        return Err(CodeWalkError::InvalidRequest(format!(
            "a walkthrough may contain at most {MAX_STEPS} steps"
        )));
    }
    let mut identifiers = BTreeSet::new();
    for step in steps {
        validate_bounded("step.id", &step.id, MAX_IDENTIFIER_CHARACTERS)?;
        if let Some(path) = &step.path {
            validate_non_empty("step.path", path)?;
        }
        validate_bounded("step.title", &step.title, MAX_TITLE_CHARACTERS)?;
        if let Some(transition) = &step.transition {
            validate_bounded("step.transition", transition, MAX_TRANSITION_CHARACTERS)?;
        }
        if let Some(visual) = &step.visual {
            validate_step_visual(visual)?;
        }
        validate_bounded(
            "step.explanation",
            &step.explanation,
            MAX_EXPLANATION_CHARACTERS,
        )?;
        if !identifiers.insert(step.id.as_str()) {
            return Err(CodeWalkError::InvalidRequest(format!(
                "duplicate step id: {}",
                step.id
            )));
        }
        if let Some(parent) = &step.parent_id {
            validate_non_empty("step.parentId", parent)?;
        }
        let mut predecessors = BTreeSet::new();
        if step
            .flow_after
            .iter()
            .any(|predecessor| !predecessors.insert(predecessor))
        {
            return Err(CodeWalkError::InvalidRequest(format!(
                "step {} contains duplicate flowAfter entries",
                step.id
            )));
        }
    }
    if let Some(overview) = overview {
        validate_overview(overview, &identifiers)?;
    }
    Ok(identifiers)
}

fn validate_overview(overview: &WalkthroughOverview, step_ids: &BTreeSet<&str>) -> Result<()> {
    validate_bounded(
        "overview.problem",
        &overview.problem,
        MAX_PROBLEM_CHARACTERS,
    )?;
    validate_bounded(
        "overview.design",
        &overview.design,
        MAX_EXPLANATION_CHARACTERS,
    )?;
    if overview.takeaways.len() > MAX_TAKEAWAYS {
        return Err(CodeWalkError::InvalidRequest(format!(
            "overview.takeaways may contain at most {MAX_TAKEAWAYS} items"
        )));
    }
    for takeaway in &overview.takeaways {
        validate_bounded("overview.takeaways", takeaway, MAX_TAKEAWAY_CHARACTERS)?;
    }
    if let Some(diagram) = &overview.diagram {
        validate_diagram(diagram, step_ids)?;
    }
    Ok(())
}

fn validate_diagram(diagram: &OverviewDiagram, step_ids: &BTreeSet<&str>) -> Result<()> {
    if diagram.nodes.is_empty() || diagram.nodes.len() > MAX_DIAGRAM_NODES {
        return Err(CodeWalkError::InvalidRequest(format!(
            "overview.diagram.nodes must contain between 1 and {MAX_DIAGRAM_NODES} items"
        )));
    }
    if diagram.edges.len() > MAX_DIAGRAM_EDGES {
        return Err(CodeWalkError::InvalidRequest(format!(
            "overview.diagram.edges may contain at most {MAX_DIAGRAM_EDGES} items"
        )));
    }
    let mut node_ids = BTreeSet::new();
    for node in &diagram.nodes {
        validate_bounded(
            "overview.diagram.nodes.id",
            &node.id,
            MAX_IDENTIFIER_CHARACTERS,
        )?;
        validate_bounded(
            "overview.diagram.nodes.label",
            &node.label,
            MAX_DIAGRAM_LABEL_CHARACTERS,
        )?;
        if let Some(detail) = &node.detail {
            validate_bounded(
                "overview.diagram.nodes.detail",
                detail,
                MAX_DIAGRAM_DETAIL_CHARACTERS,
            )?;
        }
        if !node_ids.insert(node.id.as_str()) {
            return Err(CodeWalkError::InvalidRequest(format!(
                "duplicate diagram node id: {}",
                node.id
            )));
        }
        if let Some(step_id) = &node.step_id
            && !step_ids.contains(step_id.as_str())
        {
            return Err(CodeWalkError::InvalidRequest(format!(
                "diagram node {} references unknown step: {step_id}",
                node.id
            )));
        }
    }
    for edge in &diagram.edges {
        if !node_ids.contains(edge.from.as_str()) {
            return Err(CodeWalkError::InvalidRequest(format!(
                "diagram edge references unknown diagram node: {}",
                edge.from
            )));
        }
        if !node_ids.contains(edge.to.as_str()) {
            return Err(CodeWalkError::InvalidRequest(format!(
                "diagram edge references unknown diagram node: {}",
                edge.to
            )));
        }
        if edge.from == edge.to {
            return Err(CodeWalkError::InvalidRequest(format!(
                "diagram edge cannot connect node {} to itself",
                edge.from
            )));
        }
        if let Some(label) = &edge.label {
            validate_bounded(
                "overview.diagram.edges.label",
                label,
                MAX_DIAGRAM_EDGE_LABEL_CHARACTERS,
            )?;
        }
    }
    Ok(())
}

fn validate_step_visual(visual: &StepVisual) -> Result<()> {
    match visual {
        StepVisual::Pipeline { title, stages } => {
            validate_visual_title(title.as_deref())?;
            validate_pipeline_visual(stages)
        }
        StepVisual::Branches {
            title,
            condition,
            cases,
        } => {
            validate_visual_title(title.as_deref())?;
            validate_branches_visual(condition, cases)
        }
        StepVisual::Layout { title, blocks, .. } => {
            validate_visual_title(title.as_deref())?;
            validate_layout_visual(blocks)
        }
        StepVisual::Sequence {
            title,
            actors,
            messages,
        } => {
            validate_visual_title(title.as_deref())?;
            validate_sequence_visual(actors, messages)
        }
    }
}

fn validate_visual_title(title: Option<&str>) -> Result<()> {
    if let Some(value) = title {
        validate_bounded("step.visual.title", value, 120)?;
    }
    Ok(())
}

fn validate_pipeline_visual(stages: &[crate::model::PipelineStage]) -> Result<()> {
    if !(3..=6).contains(&stages.len()) {
        return Err(CodeWalkError::InvalidRequest(
            "step.visual.stages must contain between 3 and 6 items".to_owned(),
        ));
    }
    for stage in stages {
        validate_bounded("step.visual.stages.label", &stage.label, 80)?;
        if let Some(detail) = &stage.detail {
            validate_bounded("step.visual.stages.detail", detail, 160)?;
        }
        if let Some(edge_label) = &stage.edge_label {
            validate_bounded("step.visual.stages.edgeLabel", edge_label, 40)?;
        }
    }
    Ok(())
}

fn validate_branches_visual(condition: &str, cases: &[crate::model::BranchCase]) -> Result<()> {
    validate_bounded("step.visual.condition", condition, 160)?;
    if !(2..=5).contains(&cases.len()) {
        return Err(CodeWalkError::InvalidRequest(
            "step.visual.cases must contain between 2 and 5 items".to_owned(),
        ));
    }
    for case in cases {
        validate_bounded("step.visual.cases.when", &case.when, 120)?;
        validate_bounded("step.visual.cases.outcome", &case.outcome, 200)?;
    }
    Ok(())
}

fn validate_layout_visual(blocks: &[crate::model::LayoutBlock]) -> Result<()> {
    if !(2..=8).contains(&blocks.len()) {
        return Err(CodeWalkError::InvalidRequest(
            "step.visual.blocks must contain between 2 and 8 items".to_owned(),
        ));
    }
    for block in blocks {
        validate_bounded("step.visual.blocks.label", &block.label, 80)?;
        if let Some(detail) = &block.detail {
            validate_bounded("step.visual.blocks.detail", detail, 160)?;
        }
        if let Some(weight) = block.weight
            && !(1..=12).contains(&weight)
        {
            return Err(CodeWalkError::InvalidRequest(
                "step.visual.blocks.weight must be between 1 and 12".to_owned(),
            ));
        }
    }
    Ok(())
}

fn validate_sequence_visual(
    actors: &[String],
    messages: &[crate::model::SequenceMessage],
) -> Result<()> {
    if !(2..=3).contains(&actors.len()) {
        return Err(CodeWalkError::InvalidRequest(
            "step.visual.actors must contain between 2 and 3 items".to_owned(),
        ));
    }
    let mut actor_set = BTreeSet::new();
    for actor in actors {
        validate_bounded("step.visual.actors", actor, 60)?;
        if !actor_set.insert(actor.as_str()) {
            return Err(CodeWalkError::InvalidRequest(format!(
                "step.visual.actors contains duplicate actor: {actor}"
            )));
        }
    }
    if !(2..=6).contains(&messages.len()) {
        return Err(CodeWalkError::InvalidRequest(
            "step.visual.messages must contain between 2 and 6 items".to_owned(),
        ));
    }
    for message in messages {
        if !actor_set.contains(message.from.as_str()) {
            return Err(CodeWalkError::InvalidRequest(format!(
                "step.visual.messages.from references unknown actor: {}",
                message.from
            )));
        }
        if !actor_set.contains(message.to.as_str()) {
            return Err(CodeWalkError::InvalidRequest(format!(
                "step.visual.messages.to references unknown actor: {}",
                message.to
            )));
        }
        if message.from == message.to {
            return Err(CodeWalkError::InvalidRequest(format!(
                "step.visual.messages cannot connect actor {} to itself",
                message.from
            )));
        }
        validate_bounded("step.visual.messages.label", &message.label, 100)?;
    }
    Ok(())
}

pub(crate) fn validate_bounded(field: &str, value: &str, maximum: usize) -> Result<()> {
    validate_non_empty(field, value)?;
    if value.chars().count() > maximum {
        return Err(CodeWalkError::InvalidRequest(format!(
            "{field} must contain at most {maximum} characters"
        )));
    }
    Ok(())
}

/// Returns every changed hunk that no anchored step overlaps, in publication order.
pub(crate) fn uncovered_hunks(steps: &[ResolvedStep], details: &[HunkDetail]) -> Vec<ChangeHunk> {
    details
        .iter()
        .map(|detail| &detail.hunk)
        .filter(|hunk| {
            !steps.iter().any(|step| {
                let (Some(path), Some((start, end))) = (step.path.as_deref(), step.range) else {
                    return false;
                };
                path == hunk.path && ranges_overlap(start, end, hunk.start_line, hunk.end_line)
            })
        })
        .cloned()
        .collect()
}

/// Settles the parent/child structure and every step's code range (or conceptual status).
pub(crate) fn resolve_hierarchy(steps: &[StepInput]) -> Result<Vec<ResolvedStep>> {
    let index: BTreeMap<&str, usize> = steps
        .iter()
        .enumerate()
        .map(|(position, step)| (step.id.as_str(), position))
        .collect();
    let mut has_children = vec![false; steps.len()];
    for step in steps {
        let Some(parent) = step.parent_id.as_deref() else {
            continue;
        };
        let position = *index.get(parent).ok_or_else(|| {
            CodeWalkError::InvalidRequest(format!(
                "step {} names an unknown parent: {parent}",
                step.id
            ))
        })?;
        if parent == step.id {
            return Err(CodeWalkError::InvalidRequest(format!(
                "step {} cannot be its own parent",
                step.id
            )));
        }
        has_children[position] = true;
    }

    let mut depths = vec![0_u32; steps.len()];
    for (position, step) in steps.iter().enumerate() {
        let mut depth = 0;
        let mut cursor = step.parent_id.as_deref();
        while let Some(parent) = cursor {
            depth += 1;
            if depth > MAX_DEPTH {
                return Err(CodeWalkError::InvalidRequest(format!(
                    "step {} nests deeper than {MAX_DEPTH} levels, or its parents form a cycle",
                    step.id
                )));
            }
            cursor = index
                .get(parent)
                .and_then(|at| steps[*at].parent_id.as_deref());
        }
        depths[position] = depth;
    }

    validate_sibling_flow(steps, &index)?;

    let mut resolved = Vec::with_capacity(steps.len());
    for position in 0..steps.len() {
        resolved.push(resolve_single_step(
            steps,
            &index,
            position,
            has_children[position],
            depths[position],
        )?);
    }
    Ok(resolved)
}

fn validate_sibling_flow(steps: &[StepInput], index: &BTreeMap<&str, usize>) -> Result<()> {
    for step in steps {
        for predecessor in &step.flow_after {
            let at = index.get(predecessor.as_str()).ok_or_else(|| {
                CodeWalkError::InvalidRequest(format!(
                    "step {} references an unknown predecessor: {predecessor}",
                    step.id
                ))
            })?;
            if steps[*at].parent_id != step.parent_id {
                return Err(CodeWalkError::InvalidRequest(format!(
                    "step {} may only run after a step with the same parent, but {predecessor} \
                     sits at another level",
                    step.id
                )));
            }
        }
    }
    Ok(())
}

fn resolve_single_step(
    steps: &[StepInput],
    index: &BTreeMap<&str, usize>,
    position: usize,
    has_children: bool,
    depth: u32,
) -> Result<ResolvedStep> {
    let step = &steps[position];
    let Some(raw_path) = step.path.as_deref() else {
        if step.start_line.is_some() || step.end_line.is_some() {
            return Err(CodeWalkError::InvalidRequest(format!(
                "step {} specifies line numbers without a path",
                step.id
            )));
        }
        if !has_children {
            return Err(CodeWalkError::InvalidRequest(format!(
                "conceptual step {} without a path must have at least one child step",
                step.id
            )));
        }
        return Ok(ResolvedStep {
            input: step.clone(),
            path: None,
            range: None,
            depth,
        });
    };
    let normalized_path = raw_path.replace('\\', "/");
    let (start_line, end_line) = match (step.start_line, step.end_line) {
        (Some(start), Some(end)) => (start, end),
        (None, None) if has_children => inherited_range(steps, index, position, &normalized_path)?,
        _ => {
            return Err(CodeWalkError::InvalidRequest(format!(
                "step {} must give both startLine and endLine; only a step with children may \
                 omit them",
                step.id
            )));
        }
    };
    if start_line == 0 || end_line < start_line {
        return Err(CodeWalkError::InvalidRequest(format!(
            "step {} has an invalid line range",
            step.id
        )));
    }
    Ok(ResolvedStep {
        input: step.clone(),
        path: Some(normalized_path),
        range: Some((start_line, end_line)),
        depth,
    })
}

/// Finds the block a range-less anchored parent stands for: the first descendant in the
/// same file that declares one, in the order the agent listed them.
fn inherited_range(
    steps: &[StepInput],
    index: &BTreeMap<&str, usize>,
    parent: usize,
    normalized_path: &str,
) -> Result<(u32, u32)> {
    for candidate in steps {
        if candidate
            .path
            .as_deref()
            .map(|value| value.replace('\\', "/"))
            .as_deref()
            != Some(normalized_path)
        {
            continue;
        }
        let (Some(start), Some(end)) = (candidate.start_line, candidate.end_line) else {
            continue;
        };
        if descends_from(steps, index, candidate, parent) {
            return Ok((start, end));
        }
    }
    Err(CodeWalkError::InvalidRequest(format!(
        "step {} omits its range but has no descendant in {normalized_path} to inherit one from; \
         give it an explicit range or omit path to make it a conceptual chapter",
        steps[parent].id
    )))
}

fn descends_from(
    steps: &[StepInput],
    index: &BTreeMap<&str, usize>,
    step: &StepInput,
    ancestor: usize,
) -> bool {
    let mut cursor = step.parent_id.as_deref();
    let mut hops = 0;
    while let Some(parent) = cursor {
        let Some(at) = index.get(parent).copied() else {
            return false;
        };
        if at == ancestor {
            return true;
        }
        hops += 1;
        if hops > MAX_DEPTH {
            return false;
        }
        cursor = steps[at].parent_id.as_deref();
    }
    false
}

fn describe_hunks(hunks: &[ChangeHunk]) -> String {
    hunks
        .iter()
        .map(|hunk| format!("{}:{}-{}", hunk.path, hunk.start_line, hunk.end_line))
        .collect::<Vec<String>>()
        .join(", ")
}

/// Selects the hunks a step covers, which decide both its change kind and the
/// baseline excerpt shown next to it.
fn overlapping_details<'a>(
    path: &str,
    start_line: u32,
    end_line: u32,
    details: &'a [HunkDetail],
) -> Vec<&'a HunkDetail> {
    details
        .iter()
        .filter(|detail| {
            detail.hunk.path == path
                && ranges_overlap(
                    start_line,
                    end_line,
                    detail.hunk.start_line,
                    detail.hunk.end_line,
                )
        })
        .collect()
}

/// Joins the baseline text of every covered hunk, truncated so that one step can
/// never dominate the session file.
fn previous_text(overlapping: &[&HunkDetail]) -> Option<String> {
    let joined = overlapping
        .iter()
        .map(|detail| detail.previous_text.as_str())
        .filter(|text| !text.is_empty())
        .collect::<Vec<&str>>()
        .join("\n");
    if joined.is_empty() {
        return None;
    }
    if joined.chars().count() <= MAX_PREVIOUS_TEXT_CHARACTERS {
        return Some(joined);
    }
    let truncated: String = joined.chars().take(MAX_PREVIOUS_TEXT_CHARACTERS).collect();
    Some(format!("{truncated}\n… truncated"))
}

pub(crate) fn ranges_overlap(
    left_start: u32,
    left_end: u32,
    right_start: u32,
    right_end: u32,
) -> bool {
    left_start <= right_end && right_start <= left_end
}

fn make_anchor(
    content: &str,
    input: &StepInput,
    normalized_path: &str,
    start_line: u32,
    end_line: u32,
) -> Result<CodeAnchor> {
    let lines: Vec<&str> = content.lines().collect();
    if end_line as usize > lines.len().max(1) {
        return Err(CodeWalkError::InvalidRequest(format!(
            "step {} ends at line {end_line}, but {normalized_path} has {} lines",
            input.id,
            lines.len()
        )));
    }
    let selected = if lines.is_empty() {
        String::new()
    } else {
        lines[(start_line - 1) as usize..end_line as usize].join("\n")
    };
    Ok(CodeAnchor {
        start_line,
        end_line,
        line_count: end_line - start_line + 1,
        normalized_hash: hash_text(&selected),
        symbol: input.symbol.clone(),
    })
}

fn make_deleted_anchor(input: &StepInput) -> CodeAnchor {
    CodeAnchor {
        start_line: 1,
        end_line: 1,
        line_count: 1,
        normalized_hash: hash_text(""),
        symbol: input.symbol.clone(),
    }
}

pub(crate) fn hash_text(value: &str) -> String {
    let normalized = value.replace("\r\n", "\n").replace('\r', "\n");
    hex::encode(Sha256::digest(normalized.as_bytes()))
}

/// Decides what a step's highlight means.
///
/// A step that overlaps no changed hunk is context: code the reader needs in order to
/// follow the walkthrough, but which this task did not touch. That inference is only
/// safe when the change set is actually known, so a baseline that produced no hunks at
/// all still falls back to a modification.
fn infer_change_kind(overlapping: &[&HunkDetail], change_set_is_known: bool) -> ChangeKind {
    let matching: Vec<ChangeKind> = overlapping.iter().map(|detail| detail.hunk.kind).collect();
    if matching.contains(&ChangeKind::Modify) || matching.len() > 1 {
        return ChangeKind::Modify;
    }
    match matching.first().copied() {
        Some(kind) => kind,
        None if change_set_is_known => ChangeKind::Context,
        None => ChangeKind::Modify,
    }
}

/// Groups the steps by parent, preserving the order they were published in.
fn children_of(steps: &[WalkthroughStep]) -> BTreeMap<&str, Vec<&WalkthroughStep>> {
    let mut children: BTreeMap<&str, Vec<&WalkthroughStep>> = BTreeMap::new();
    for step in steps {
        children
            .entry(step.parent_id.as_deref().unwrap_or(""))
            .or_default()
            .push(step);
    }
    children
}

/// Walks the tree, emitting each step immediately before the steps that detail it.
///
/// Both orders are pre-order traversals, so a child never appears before its parent and
/// the sidebar can indent by depth without reordering anything. `arrange` decides only
/// how one set of siblings is sequenced.
fn traverse(
    children: &BTreeMap<&str, Vec<&WalkthroughStep>>,
    arrange: &mut dyn FnMut(&[&WalkthroughStep]) -> Vec<String>,
) -> Vec<String> {
    let mut order = Vec::new();
    let mut stack: Vec<String> = arrange(children.get("").map_or(&[][..], Vec::as_slice))
        .into_iter()
        .rev()
        .collect();
    while let Some(identifier) = stack.pop() {
        let descendants = arrange(
            children
                .get(identifier.as_str())
                .map_or(&[][..], Vec::as_slice),
        );
        order.push(identifier);
        for child in descendants.into_iter().rev() {
            stack.push(child);
        }
    }
    order
}

/// How early a file's steps should be read, lowest first.
fn reading_rank(path: &str) -> u8 {
    let lower = path.to_ascii_lowercase();
    let name = lower.rsplit('/').next().unwrap_or(&lower);
    let extension = name.rsplit_once('.').map_or("", |(_, suffix)| suffix);

    let documentation = matches!(extension, "md" | "mdx" | "rst" | "adoc" | "txt")
        || matches!(name, "license" | "notice" | "authors" | "codeowners")
        || lower.starts_with("docs/");
    if documentation {
        return 2;
    }
    let configuration = matches!(
        extension,
        "json" | "jsonc" | "json5" | "yaml" | "yml" | "toml" | "ini" | "cfg" | "conf" | "lock"
    ) || matches!(
        name,
        "dockerfile" | "makefile" | "gitignore" | "gitattributes"
    ) || name.starts_with('.')
        || lower.starts_with(".github/");
    u8::from(configuration)
}

pub(crate) fn file_order(steps: &[WalkthroughStep]) -> Vec<String> {
    let published_index: BTreeMap<&str, u32> = steps
        .iter()
        .enumerate()
        .map(|(index, step)| (step.id.as_str(), u32::try_from(index).unwrap_or(u32::MAX)))
        .collect();
    let children = children_of(steps);
    traverse(&children, &mut |siblings| {
        let mut positions: Vec<(u8, &str, u32, &str)> = siblings
            .iter()
            .map(|step| match (step.path.as_deref(), step.anchor.as_ref()) {
                (Some(path), Some(anchor)) => (
                    reading_rank(path),
                    path,
                    anchor.start_line,
                    step.id.as_str(),
                ),
                _ => (
                    0,
                    "",
                    published_index
                        .get(step.id.as_str())
                        .copied()
                        .unwrap_or(u32::MAX),
                    step.id.as_str(),
                ),
            })
            .collect();
        positions.sort_unstable();
        positions
            .into_iter()
            .map(|(_, _, _, identifier)| identifier.to_owned())
            .collect()
    })
}

pub(crate) fn published_order(steps: &[WalkthroughStep]) -> Vec<String> {
    steps.iter().map(|step| step.id.clone()).collect()
}

pub(crate) fn flow_order(
    steps: &[WalkthroughStep],
    stable_order: &[String],
) -> Result<Vec<String>> {
    let rank: BTreeMap<&str, usize> = stable_order
        .iter()
        .enumerate()
        .map(|(index, identifier)| (identifier.as_str(), index))
        .collect();
    let children = children_of(steps);
    let mut failure = None;
    let order = traverse(
        &children,
        &mut |siblings| match sequence_siblings(siblings, &rank) {
            Ok(sequenced) => sequenced,
            Err(error) => {
                // `traverse` cannot fail on its own, so the first cycle found is remembered
                // and reported once the walk is over.
                failure.get_or_insert(error);
                siblings.iter().map(|step| step.id.clone()).collect()
            }
        },
    );
    match failure {
        Some(error) => Err(error),
        None => Ok(order),
    }
}

/// Topologically sorts one set of siblings, breaking ties by their published narrative order.
fn sequence_siblings(
    siblings: &[&WalkthroughStep],
    rank: &BTreeMap<&str, usize>,
) -> Result<Vec<String>> {
    let identifiers: BTreeSet<&str> = siblings.iter().map(|step| step.id.as_str()).collect();
    let mut outgoing: BTreeMap<&str, Vec<&str>> = BTreeMap::new();
    let mut indegree: BTreeMap<&str, usize> = identifiers
        .iter()
        .copied()
        .map(|identifier| (identifier, 0))
        .collect();
    for step in siblings {
        for predecessor in &step.flow_after {
            if predecessor == &step.id {
                return Err(CodeWalkError::InvalidRequest(format!(
                    "step {} cannot depend on itself",
                    step.id
                )));
            }
            if !identifiers.contains(predecessor.as_str()) {
                return Err(CodeWalkError::InvalidRequest(format!(
                    "step {} references an unknown predecessor: {predecessor}",
                    step.id
                )));
            }
            outgoing
                .entry(predecessor.as_str())
                .or_default()
                .push(step.id.as_str());
            *indegree.entry(step.id.as_str()).or_default() += 1;
        }
    }
    let by_rank = |identifier: &&str| rank.get(*identifier).copied().unwrap_or(usize::MAX);
    let mut ready: Vec<&str> = indegree
        .iter()
        .filter_map(|(identifier, degree)| (*degree == 0).then_some(*identifier))
        .collect();
    ready.sort_by_key(by_rank);
    let mut result = Vec::with_capacity(siblings.len());
    while let Some(identifier) = ready.first().copied() {
        ready.remove(0);
        result.push(identifier.to_owned());
        for successor in outgoing.get(identifier).into_iter().flatten() {
            let degree = indegree.get_mut(successor).expect("known successor");
            *degree -= 1;
            if *degree == 0 {
                ready.push(successor);
            }
        }
        ready.sort_by_key(by_rank);
    }
    if result.len() != siblings.len() {
        return Err(CodeWalkError::InvalidRequest(
            "execution-flow dependencies contain a cycle".to_owned(),
        ));
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::{
        MAX_PREVIOUS_TEXT_CHARACTERS, MAX_TRANSITION_CHARACTERS, describe_hunks, file_order,
        flow_order, infer_change_kind, make_anchor, previous_text, published_order, reading_rank,
        resolve_hierarchy, resolve_workspace_root, uncovered_hunks, validate_common,
        validate_overview,
    };
    use crate::model::{
        BranchCase, ChangeHunk, ChangeKind, CodeAnchor, DiagramEdge, DiagramNode, HunkDetail,
        LayoutBlock, OverviewDiagram, PipelineStage, ResolvedStep, SequenceMessage, StepInput,
        StepRole, StepVisual, WalkthroughOverview, WalkthroughStep,
    };
    use std::collections::BTreeSet;

    fn step(id: &str, flow_after: &[&str]) -> WalkthroughStep {
        WalkthroughStep {
            id: id.to_owned(),
            parent_id: None,
            depth: 0,
            role: None,
            path: Some(format!("{id}.rs")),
            title: id.to_owned(),
            transition: None,
            visual: None,
            explanation: id.to_owned(),
            change_kind: ChangeKind::Modify,
            anchor: Some(CodeAnchor {
                start_line: 1,
                end_line: 1,
                line_count: 1,
                normalized_hash: "0".repeat(64),
                symbol: None,
            }),
            flow_after: flow_after.iter().map(|value| (*value).to_owned()).collect(),
            target_available: true,
            previous_text: None,
            update_status: None,
        }
    }

    fn nested(id: &str, parent: Option<&str>, path: &str, start_line: u32) -> WalkthroughStep {
        WalkthroughStep {
            parent_id: parent.map(str::to_owned),
            depth: u32::from(parent.is_some()),
            path: Some(path.to_owned()),
            anchor: Some(CodeAnchor {
                start_line,
                end_line: start_line,
                line_count: 1,
                normalized_hash: "0".repeat(64),
                symbol: None,
            }),
            ..step(id, &[])
        }
    }

    fn input(id: &str, path: &str, start_line: u32, end_line: u32) -> StepInput {
        StepInput {
            id: id.to_owned(),
            path: Some(path.to_owned()),
            start_line: Some(start_line),
            end_line: Some(end_line),
            title: id.to_owned(),
            transition: None,
            visual: None,
            explanation: id.to_owned(),
            role: None,
            flow_after: Vec::new(),
            symbol: None,
            parent_id: None,
        }
    }

    fn resolved(id: &str, path: &str, start_line: u32, end_line: u32) -> ResolvedStep {
        ResolvedStep {
            input: input(id, path, start_line, end_line),
            path: Some(path.replace('\\', "/")),
            range: Some((start_line, end_line)),
            depth: 0,
        }
    }

    fn child(id: &str, parent: &str, path: &str, range: Option<(u32, u32)>) -> StepInput {
        StepInput {
            parent_id: Some(parent.to_owned()),
            start_line: range.map(|(start, _)| start),
            end_line: range.map(|(_, end)| end),
            ..input(id, path, 1, 1)
        }
    }

    fn heading(id: &str, path: &str) -> StepInput {
        StepInput {
            start_line: None,
            end_line: None,
            ..input(id, path, 1, 1)
        }
    }

    fn chapter(id: &str) -> StepInput {
        StepInput {
            id: id.to_owned(),
            path: None,
            start_line: None,
            end_line: None,
            title: id.to_owned(),
            transition: None,
            visual: None,
            explanation: id.to_owned(),
            role: Some(StepRole::Chapter),
            flow_after: Vec::new(),
            symbol: None,
            parent_id: None,
        }
    }

    fn detail(path: &str, start_line: u32, end_line: u32, previous: &str) -> HunkDetail {
        HunkDetail {
            hunk: ChangeHunk {
                path: path.to_owned(),
                start_line,
                end_line,
                kind: ChangeKind::Modify,
            },
            previous_text: previous.to_owned(),
        }
    }

    #[test]
    fn nests_a_child_under_its_parent_and_records_the_depth() {
        let steps = vec![
            input("publish", "src/service.rs", 1, 4),
            child("validate", "publish", "src/service.rs", Some((6, 9))),
        ];
        let resolved = resolve_hierarchy(&steps).unwrap();
        assert_eq!(resolved[0].depth, 0);
        assert_eq!(resolved[1].depth, 1);
    }

    #[test]
    fn resolves_conceptual_chapter_without_path_when_it_has_children() {
        let steps = vec![
            chapter("ch-auth"),
            child("validate", "ch-auth", "src/auth.rs", Some((6, 9))),
        ];
        let resolved = resolve_hierarchy(&steps).unwrap();
        assert!(resolved[0].path.is_none());
        assert!(resolved[0].range.is_none());
        assert_eq!(resolved[1].depth, 1);
    }

    #[test]
    fn refuses_a_conceptual_step_without_children() {
        let error = resolve_hierarchy(&[chapter("empty-chapter")])
            .unwrap_err()
            .to_string();
        assert!(error.contains("at least one child"), "{error}");
    }

    #[test]
    fn refuses_line_numbers_without_a_path() {
        let mut bad = chapter("bad");
        bad.start_line = Some(1);
        bad.end_line = Some(2);
        let steps = vec![bad, child("c", "bad", "src/lib.rs", Some((1, 2)))];
        let error = resolve_hierarchy(&steps).unwrap_err().to_string();
        assert!(error.contains("without a path"), "{error}");
    }

    #[test]
    fn a_parent_without_a_range_inherits_its_first_descendant_block() {
        let steps = vec![
            heading("publish", "src/service.rs"),
            child("validate", "publish", "src/service.rs", Some((6, 9))),
            child("write", "publish", "src/service.rs", Some((20, 24))),
        ];
        let resolved = resolve_hierarchy(&steps).unwrap();
        assert_eq!(resolved[0].range, Some((6, 9)));
    }

    #[test]
    fn a_parent_inherits_only_from_a_descendant_in_its_own_file() {
        let steps = vec![
            heading("publish", "src/service.rs"),
            child("elsewhere", "publish", "src/storage.rs", Some((5, 8))),
            child("here", "publish", "src/service.rs", Some((30, 33))),
        ];
        let resolved = resolve_hierarchy(&steps).unwrap();
        assert_eq!(resolved[0].range, Some((30, 33)));
    }

    #[test]
    fn refuses_a_range_less_parent_with_nothing_to_inherit_from() {
        let steps = vec![
            heading("publish", "src/service.rs"),
            child("elsewhere", "publish", "src/storage.rs", Some((5, 8))),
        ];
        let error = resolve_hierarchy(&steps).unwrap_err().to_string();
        assert!(error.contains("no descendant"), "{error}");
    }

    #[test]
    fn refuses_a_leaf_without_a_range() {
        let steps = vec![heading("lonely", "src/service.rs")];
        let error = resolve_hierarchy(&steps).unwrap_err().to_string();
        assert!(
            error.contains("must give both startLine and endLine"),
            "{error}"
        );
    }

    #[test]
    fn refuses_an_unknown_parent() {
        let steps = vec![child("orphan", "missing", "src/service.rs", Some((1, 2)))];
        let error = resolve_hierarchy(&steps).unwrap_err().to_string();
        assert!(error.contains("unknown parent"), "{error}");
    }

    #[test]
    fn refuses_a_cycle_of_parents() {
        let steps = vec![
            child("one", "two", "src/service.rs", Some((1, 2))),
            child("two", "one", "src/service.rs", Some((3, 4))),
        ];
        assert!(resolve_hierarchy(&steps).is_err());
    }

    #[test]
    fn refuses_a_predecessor_at_another_level() {
        let mut child_step = child("validate", "publish", "src/service.rs", Some((6, 9)));
        child_step.flow_after = vec!["other".to_owned()];
        let steps = vec![
            input("publish", "src/service.rs", 1, 4),
            input("other", "src/service.rs", 30, 31),
            child_step,
        ];
        let error = resolve_hierarchy(&steps).unwrap_err().to_string();
        assert!(error.contains("same parent"), "{error}");
    }

    #[test]
    fn validates_overview_diagram_references() {
        let step_ids = BTreeSet::from(["s1"]);
        let valid = WalkthroughOverview {
            problem: "Problem".to_owned(),
            design: "Design".to_owned(),
            takeaways: vec!["Key takeaway".to_owned()],
            diagram: Some(OverviewDiagram {
                nodes: vec![
                    DiagramNode {
                        id: "a".to_owned(),
                        label: "Entry".to_owned(),
                        detail: None,
                        step_id: Some("s1".to_owned()),
                    },
                    DiagramNode {
                        id: "b".to_owned(),
                        label: "Core".to_owned(),
                        detail: None,
                        step_id: None,
                    },
                ],
                edges: vec![DiagramEdge {
                    from: "a".to_owned(),
                    to: "b".to_owned(),
                    label: Some("calls".to_owned()),
                }],
            }),
        };
        assert!(validate_overview(&valid, &step_ids).is_ok());

        let mut bad_step = valid.clone();
        bad_step.diagram.as_mut().unwrap().nodes[0].step_id = Some("missing".to_owned());
        assert!(validate_overview(&bad_step, &step_ids).is_err());

        let mut bad_edge = valid;
        bad_edge.diagram.as_mut().unwrap().edges[0].to = "missing".to_owned();
        assert!(validate_overview(&bad_edge, &step_ids).is_err());
    }

    #[test]
    fn reads_source_before_configuration_and_documentation() {
        let steps = vec![
            nested("readme", None, "README.md", 1),
            nested("manifest", None, "package.json", 1),
            nested("source", None, "src/lib.rs", 1),
        ];
        assert_eq!(file_order(&steps), vec!["source", "manifest", "readme"]);
    }

    #[test]
    fn ranks_by_kind_before_path() {
        let steps = vec![
            nested("docs", None, "aaa.md", 1),
            nested("code", None, "zzz.rs", 1),
        ];
        assert_eq!(file_order(&steps), vec!["code", "docs"]);
    }

    #[test]
    fn preserves_published_order_for_conceptual_chapters() {
        let steps = vec![
            WalkthroughStep {
                path: None,
                anchor: None,
                target_available: false,
                change_kind: ChangeKind::Context,
                ..step("z-first", &[])
            },
            WalkthroughStep {
                path: None,
                anchor: None,
                target_available: false,
                change_kind: ChangeKind::Context,
                ..step("a-second", &[])
            },
        ];
        assert_eq!(file_order(&steps), vec!["z-first", "a-second"]);
    }

    #[test]
    fn treats_workflows_and_dotfiles_as_configuration() {
        for path in [
            ".github/workflows/ci.yml",
            "Cargo.toml",
            "pnpm-lock.yaml",
            "Dockerfile",
            ".gitignore",
        ] {
            assert_eq!(reading_rank(path), 1, "{path} should rank as configuration");
        }
    }

    #[test]
    fn treats_prose_and_the_docs_directory_as_documentation() {
        for path in ["README.md", "docs/architecture.md", "LICENSE", "notes.txt"] {
            assert_eq!(reading_rank(path), 2, "{path} should rank as documentation");
        }
    }

    #[test]
    fn treats_anything_else_as_source() {
        for path in ["src/lib.rs", "extension/src/player.ts", "scripts/build.mjs"] {
            assert_eq!(reading_rank(path), 0, "{path} should rank as source");
        }
    }

    #[test]
    fn orders_children_immediately_after_the_parent_they_detail() {
        let steps = vec![
            nested("second", None, "src/b.rs", 1),
            nested("first", None, "src/a.rs", 1),
            nested("first-detail", Some("first"), "src/a.rs", 4),
        ];
        assert_eq!(file_order(&steps), vec!["first", "first-detail", "second"]);
    }

    #[test]
    fn sequences_each_level_of_the_flow_order_on_its_own() {
        let mut detail = nested("detail-b", Some("root"), "src/a.rs", 8);
        detail.flow_after = vec!["detail-a".to_owned()];
        let steps = vec![
            nested("root", None, "src/a.rs", 1),
            detail,
            nested("detail-a", Some("root"), "src/a.rs", 4),
        ];
        let order = file_order(&steps);
        assert_eq!(
            flow_order(&steps, &order).unwrap(),
            vec!["root", "detail-a", "detail-b"]
        );
    }

    #[test]
    fn topologically_sorts_flow_with_published_order_as_tie_breaker() {
        let steps = vec![step("b", &["a"]), step("a", &[]), step("c", &[])];
        let order = flow_order(&steps, &["c".to_owned(), "a".to_owned(), "b".to_owned()]).unwrap();
        assert_eq!(order, vec!["c", "a", "b"]);
    }

    #[test]
    fn flow_order_preserves_published_narrative_order_over_file_positions() {
        // Callers often sit in later alphabetical paths and higher line numbers than low-level
        // helpers; flow_order must keep the author's top-down narrative order while file_order
        // keeps source order.
        let steps = vec![
            nested("entry-caller", None, "src/z_scheduler.rs", 200),
            nested("plan-slab", None, "src/a_slab.rs", 90),
            nested("estimate-size", None, "src/a_slab.rs", 20),
        ];
        assert_eq!(
            file_order(&steps),
            vec!["estimate-size", "plan-slab", "entry-caller"]
        );
        assert_eq!(
            flow_order(&steps, &published_order(&steps)).unwrap(),
            vec!["entry-caller", "plan-slab", "estimate-size"]
        );
    }

    #[test]
    fn rejects_empty_or_oversized_step_transition() {
        let mut empty = input("one", "src/lib.rs", 1, 1);
        empty.transition = Some("   ".to_owned());
        assert!(validate_common("Title", "Summary", None, &[empty]).is_err());

        let mut too_long = input("one", "src/lib.rs", 1, 1);
        too_long.transition = Some("x".repeat(MAX_TRANSITION_CHARACTERS + 1));
        assert!(validate_common("Title", "Summary", None, &[too_long]).is_err());

        let mut valid = input("one", "src/lib.rs", 1, 1);
        valid.transition = Some("Called by src/main.rs:12 on startup.".to_owned());
        assert!(validate_common("Title", "Summary", None, &[valid]).is_ok());
    }

    #[test]
    fn validates_step_visual_minimums_bounds_and_actor_references() {
        let mut short_pipeline = input("p", "src/lib.rs", 1, 1);
        short_pipeline.visual = Some(StepVisual::Pipeline {
            title: None,
            stages: vec![
                PipelineStage {
                    label: "A".to_owned(),
                    detail: None,
                    edge_label: None,
                    highlight: None,
                },
                PipelineStage {
                    label: "B".to_owned(),
                    detail: None,
                    edge_label: None,
                    highlight: None,
                },
            ],
        });
        assert!(validate_common("T", "S", None, &[short_pipeline]).is_err());

        let mut valid_pipeline = input("p", "src/lib.rs", 1, 1);
        valid_pipeline.visual = Some(StepVisual::Pipeline {
            title: Some("Allocation pipeline".to_owned()),
            stages: ["Estimate", "Plan", "Commit"]
                .into_iter()
                .map(|label| PipelineStage {
                    label: label.to_owned(),
                    detail: Some("step".to_owned()),
                    edge_label: Some("feeds".to_owned()),
                    highlight: Some(label == "Plan"),
                })
                .collect(),
        });
        assert!(validate_common("T", "S", None, &[valid_pipeline]).is_ok());

        let mut bad_branches = input("b", "src/lib.rs", 1, 1);
        bad_branches.visual = Some(StepVisual::Branches {
            title: None,
            condition: "enough?".to_owned(),
            cases: vec![BranchCase {
                when: "yes".to_owned(),
                outcome: "alloc".to_owned(),
                tone: None,
                highlight: None,
            }],
        });
        assert!(validate_common("T", "S", None, &[bad_branches]).is_err());

        let mut bad_layout = input("l", "src/lib.rs", 1, 1);
        bad_layout.visual = Some(StepVisual::Layout {
            title: None,
            direction: None,
            blocks: vec![
                LayoutBlock {
                    label: "A".to_owned(),
                    detail: None,
                    weight: Some(0),
                    highlight: None,
                },
                LayoutBlock {
                    label: "B".to_owned(),
                    detail: None,
                    weight: Some(1),
                    highlight: None,
                },
            ],
        });
        assert!(validate_common("T", "S", None, &[bad_layout]).is_err());

        let mut bad_seq = input("s", "src/lib.rs", 1, 1);
        bad_seq.visual = Some(StepVisual::Sequence {
            title: None,
            actors: vec!["A".to_owned(), "B".to_owned()],
            messages: vec![
                SequenceMessage {
                    from: "A".to_owned(),
                    to: "A".to_owned(),
                    label: "self".to_owned(),
                    kind: None,
                    highlight: None,
                },
                SequenceMessage {
                    from: "A".to_owned(),
                    to: "B".to_owned(),
                    label: "call".to_owned(),
                    kind: None,
                    highlight: None,
                },
            ],
        });
        assert!(validate_common("T", "S", None, &[bad_seq]).is_err());
    }

    #[test]
    fn hashes_the_selected_code_range() {
        let anchor = make_anchor(
            "first\nsecond\n",
            &input("one", "file.rs", 2, 2),
            "file.rs",
            2,
            2,
        )
        .unwrap();
        assert_eq!(anchor.line_count, 1);
        assert_ne!(anchor.normalized_hash, "0".repeat(64));
    }

    #[test]
    fn rejects_a_step_that_ends_past_the_end_of_the_file() {
        assert!(make_anchor("only\n", &input("one", "file.rs", 1, 9), "file.rs", 1, 9).is_err());
    }

    #[test]
    fn normalizes_carriage_returns_before_hashing() {
        let step_input = input("one", "file.rs", 1, 2);
        let unix = make_anchor("first\nsecond\n", &step_input, "file.rs", 1, 2).unwrap();
        let windows = make_anchor("first\r\nsecond\r\n", &step_input, "file.rs", 1, 2).unwrap();
        assert_eq!(unix.normalized_hash, windows.normalized_hash);
    }

    #[test]
    fn reports_hunks_that_no_step_overlaps() {
        let steps = vec![resolved("one", "src/lib.rs", 1, 3)];
        let details = vec![
            detail("src/lib.rs", 2, 2, "old"),
            detail("src/other.rs", 7, 9, "gone"),
        ];
        let uncovered = uncovered_hunks(&steps, &details);
        assert_eq!(uncovered.len(), 1);
        assert_eq!(uncovered[0].path, "src/other.rs");
        assert_eq!(describe_hunks(&uncovered), "src/other.rs:7-9");
    }

    #[test]
    fn treats_backslash_paths_as_covering_their_forward_slash_hunks() {
        let steps = vec![resolved("one", "src\\lib.rs", 1, 3)];
        let details = vec![detail("src/lib.rs", 2, 2, "old")];
        assert!(uncovered_hunks(&steps, &details).is_empty());
    }

    #[test]
    fn joins_the_baseline_text_of_every_covered_hunk() {
        let first = detail("src/lib.rs", 1, 1, "one");
        let second = detail("src/lib.rs", 2, 2, "two");
        assert_eq!(
            previous_text(&[&first, &second]),
            Some("one\ntwo".to_owned())
        );
    }

    #[test]
    fn reports_no_previous_text_when_every_covered_hunk_was_an_insertion() {
        let inserted = detail("src/lib.rs", 1, 1, "");
        assert_eq!(previous_text(&[&inserted]), None);
    }

    #[test]
    fn truncates_previous_text_that_would_dominate_the_session_file() {
        let long = detail(
            "src/lib.rs",
            1,
            1,
            &"x".repeat(MAX_PREVIOUS_TEXT_CHARACTERS + 10),
        );
        let text = previous_text(&[&long]).unwrap();
        assert!(text.ends_with("… truncated"));
        assert!(text.chars().count() < MAX_PREVIOUS_TEXT_CHARACTERS + 20);
    }

    #[test]
    fn rejects_a_cycle_in_the_execution_flow() {
        let steps = vec![step("a", &["b"]), step("b", &["a"])];
        let error = flow_order(&steps, &["a".to_owned(), "b".to_owned()]).unwrap_err();
        assert!(error.to_string().contains("cycle"));
    }

    #[test]
    fn rejects_an_unknown_flow_predecessor() {
        let steps = vec![step("a", &["missing"])];
        assert!(flow_order(&steps, &["a".to_owned()]).is_err());
    }

    #[test]
    fn treats_a_step_outside_the_change_set_as_context() {
        let overlapping: Vec<&HunkDetail> = Vec::new();
        assert_eq!(infer_change_kind(&overlapping, true), ChangeKind::Context);
    }

    #[test]
    fn keeps_calling_a_step_a_modification_when_the_change_set_is_unknown() {
        let overlapping: Vec<&HunkDetail> = Vec::new();
        assert_eq!(infer_change_kind(&overlapping, false), ChangeKind::Modify);
    }

    #[test]
    fn reports_a_single_covered_hunk_with_its_own_kind() {
        let added = HunkDetail {
            hunk: ChangeHunk {
                path: "src/lib.rs".to_owned(),
                start_line: 1,
                end_line: 2,
                kind: ChangeKind::Add,
            },
            previous_text: String::new(),
        };
        assert_eq!(infer_change_kind(&[&added], true), ChangeKind::Add);
    }

    #[test]
    fn reports_several_covered_hunks_as_a_modification() {
        let first = detail("src/lib.rs", 1, 1, "one");
        let second = detail("src/lib.rs", 2, 2, "two");
        assert_eq!(
            infer_change_kind(&[&first, &second], true),
            ChangeKind::Modify
        );
    }

    #[test]
    fn falls_back_to_the_working_directory_outside_a_repository() {
        let directory = tempfile::tempdir().unwrap();
        let resolved = resolve_workspace_root(directory.path());
        assert_eq!(resolved, directory.path());
    }
}
