use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    path::Path,
};

use chrono::Utc;
use uuid::Uuid;

use crate::{
    CodeWalkError, CodeWalkService, Result,
    baseline::resolve_workspace_path,
    branch::{CommitDeltaData, DiffPreviewMode, calculate_branch_diff, calculate_commit_delta},
    model::{
        AddStepInput, BranchScope, ChangeHunk, CodeAnchor, DeltaStepStatus, DeltaStrategy,
        DeltaSummaryCounts, ExcludedChange, InspectWalkthroughDeltaRequest, StepDeltaImpact,
        StepInput, StepPatchInput, StepUpdateStatus, UpdateWalkthroughRequest,
        UpdateWalkthroughResult, Walkthrough, WalkthroughAgent, WalkthroughKind, WalkthroughStep,
        WalkthroughTask, WalkthroughUpdate,
    },
    service::{
        file_order, flow_order, hash_text, published_order, ranges_overlap, resolve_hierarchy,
        uncovered_hunks, validate_bounded, validate_common,
    },
    storage::Storage,
};

const MAX_UPDATE_SUMMARY_CHARACTERS: usize = 1_000;

/// Result of attempting to locate an existing code anchor inside the current file text.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum AnchorRelocation {
    Exact,
    Relocated { start_line: u32, end_line: u32 },
    Missing,
}

/// Locates an existing step anchor in live file text using exact line matching first and
/// unique full-file hash matching second. Ambiguous matches return `Missing`.
#[must_use]
pub(crate) fn relocate_anchor(content: &str, anchor: &CodeAnchor) -> AnchorRelocation {
    let lines: Vec<&str> = content.lines().collect();
    if let Some(exact) = slice_lines(&lines, anchor.start_line, anchor.end_line)
        && hash_text(&exact) == anchor.normalized_hash
    {
        return AnchorRelocation::Exact;
    }

    let line_count = usize::try_from(anchor.line_count).unwrap_or(0);
    if line_count == 0 || line_count > lines.len() {
        return AnchorRelocation::Missing;
    }

    let mut matched_start: Option<u32> = None;
    for start_index in 0..=(lines.len() - line_count) {
        let candidate = lines[start_index..(start_index + line_count)].join("\n");
        if hash_text(&candidate) == anchor.normalized_hash {
            if matched_start.is_some() {
                return AnchorRelocation::Missing;
            }
            matched_start = u32::try_from(start_index + 1).ok();
        }
    }

    match matched_start {
        Some(start_line) => AnchorRelocation::Relocated {
            start_line,
            end_line: start_line + anchor.line_count - 1,
        },
        None => AnchorRelocation::Missing,
    }
}

/// Inspects how new commits (and optional working-tree edits) affect an existing walkthrough.
pub(crate) fn inspect_walkthrough_delta(
    service: &CodeWalkService,
    request: &InspectWalkthroughDeltaRequest,
) -> Result<crate::model::WalkthroughDeltaInspection> {
    let base = service
        .storage()
        .read_session(service.workspace_root(), &request.walkthrough_id)?;
    let (previous_head, default_working_tree) = resolve_base_commit(&base)?;
    let include_working_tree = request.include_working_tree.unwrap_or(default_working_tree);
    let preview_mode = if request.include_test_diffs.unwrap_or(false) {
        DiffPreviewMode::All
    } else {
        DiffPreviewMode::SourceOnly
    };
    let delta = calculate_commit_delta(
        service.workspace_root(),
        previous_head,
        include_working_tree,
        preview_mode,
    )?;

    let delta_hunks = delta.diff.hunks();
    let mut impacts = Vec::with_capacity(base.steps.len());
    let mut counts = DeltaSummaryCounts {
        total_steps: base.steps.len(),
        unchanged: 0,
        shifted: 0,
        modified: 0,
        deleted: 0,
    };
    let mut anchored_total: usize = 0;
    let mut anchored_affected: usize = 0;

    for step in &base.steps {
        let impact = classify_step(service.workspace_root(), step, &delta_hunks);
        if step.path.is_some() {
            anchored_total += 1;
            if matches!(
                impact.status,
                DeltaStepStatus::Modified | DeltaStepStatus::Deleted
            ) {
                anchored_affected += 1;
            }
        }
        match impact.status {
            DeltaStepStatus::Unchanged => counts.unchanged += 1,
            DeltaStepStatus::Shifted => counts.shifted += 1,
            DeltaStepStatus::Modified => counts.modified += 1,
            DeltaStepStatus::Deleted => counts.deleted += 1,
        }
        impacts.push(impact);
    }

    let has_changes = delta.previous_head_commit != delta.head_commit
        || !delta.files.is_empty()
        || !delta.diff.excluded.is_empty();
    let strategy = if !has_changes {
        DeltaStrategy::UpToDate
    } else if anchored_total > 0 && anchored_affected * 5 > anchored_total * 3 {
        DeltaStrategy::RewriteRecommended
    } else {
        DeltaStrategy::Incremental
    };

    Ok(crate::model::WalkthroughDeltaInspection {
        walkthrough_id: base.id,
        kind: base.kind,
        title: base.title,
        summary: base.summary,
        topic_or_goal: base.task.goal,
        base_ref: base
            .branch_scope
            .as_ref()
            .map(|scope| scope.base_ref.clone()),
        branch: delta.branch,
        previous_head_commit: delta.previous_head_commit,
        head_commit: delta.head_commit,
        rebased: delta.rebased,
        include_working_tree,
        strategy,
        new_commits: delta.commits,
        delta_files: delta.files,
        excluded_changes: delta.diff.excluded,
        existing_overview: base.overview,
        step_impacts: impacts,
        summary_counts: counts,
    })
}

/// Applies an incremental patch to an existing branch or explanation walkthrough and
/// publishes a new validated revision session while keeping the original intact.
pub(crate) fn update_walkthrough(
    service: &CodeWalkService,
    request: UpdateWalkthroughRequest,
) -> Result<UpdateWalkthroughResult> {
    let base = service
        .storage()
        .read_session(service.workspace_root(), &request.base_walkthrough_id)?;
    let (previous_head, default_working_tree) = resolve_base_commit(&base)?;
    if let Some(summary) = &request.update_summary {
        validate_bounded("updateSummary", summary, MAX_UPDATE_SUMMARY_CHARACTERS)?;
    }

    let include_working_tree = request.include_working_tree.unwrap_or(default_working_tree);
    let delta = calculate_commit_delta(
        service.workspace_root(),
        previous_head,
        include_working_tree,
        DiffPreviewMode::None,
    )?;
    if delta.previous_head_commit == delta.head_commit
        && delta.files.is_empty()
        && delta.diff.excluded.is_empty()
    {
        return Err(CodeWalkError::InvalidRequest(
            "no new commits or workspace changes were found since this walkthrough was published"
                .to_owned(),
        ));
    }

    let removed_count = request.remove_step_ids.len();
    let merged = merge_steps(
        service.workspace_root(),
        &base.steps,
        &request.update_steps,
        request.add_steps,
        &request.remove_step_ids,
        request.step_order.as_deref(),
    )?;

    let title = request.title.unwrap_or_else(|| base.title.clone());
    let summary = request.summary.unwrap_or_else(|| base.summary.clone());
    let overview = request.overview.or_else(|| base.overview.clone());
    let step_inputs: Vec<StepInput> = merged.iter().map(|(input, _)| input.clone()).collect();
    validate_common(&title, &summary, overview.as_ref(), &step_inputs)?;
    let resolved = resolve_hierarchy(&step_inputs)?;
    let statuses: BTreeMap<&str, StepUpdateStatus> = merged
        .iter()
        .map(|(input, status)| (input.id.as_str(), *status))
        .collect();

    publish_updated_revision(
        service,
        &base,
        delta,
        include_working_tree,
        title,
        summary,
        overview,
        request.update_summary,
        request.agent,
        request.session_id,
        resolved,
        &statuses,
        removed_count,
    )
}

struct EnrichedRevision {
    steps: Vec<WalkthroughStep>,
    branch_scope: Option<BranchScope>,
    source_commit: Option<String>,
    changed_hunks: Vec<ChangeHunk>,
    uncovered_hunks: Vec<ChangeHunk>,
    excluded_changes: Vec<ExcludedChange>,
    warnings: Vec<String>,
}

fn build_enriched_revision(
    service: &CodeWalkService,
    base: &Walkthrough,
    head_commit: &str,
    include_working_tree: bool,
    resolved: Vec<crate::model::ResolvedStep>,
    statuses: &BTreeMap<&str, StepUpdateStatus>,
) -> Result<EnrichedRevision> {
    match base.kind {
        WalkthroughKind::Branch => {
            let base_ref = base
                .branch_scope
                .as_ref()
                .map(|scope| scope.base_ref.as_str());
            let branch_data = calculate_branch_diff(
                service.workspace_root(),
                base_ref,
                include_working_tree,
                DiffPreviewMode::None,
            )?;
            if branch_data.diff.details.is_empty() && branch_data.diff.excluded.is_empty() {
                return Err(CodeWalkError::InvalidRequest(format!(
                    "no changes remain on branch `{}` relative to `{}`",
                    branch_data.scope.branch, branch_data.scope.base_ref
                )));
            }
            let uncovered = uncovered_hunks(&resolved, &branch_data.diff.details);
            let mut steps = Vec::with_capacity(resolved.len());
            for step in resolved {
                let status = statuses.get(step.input.id.as_str()).copied();
                let mut enriched =
                    service.enrich_step(step, &branch_data.diff.details, &branch_data.renamed)?;
                enriched.update_status = status;
                steps.push(enriched);
            }
            let mut warnings = Vec::new();
            if !branch_data.diff.excluded.is_empty() {
                warnings.push(
                    "Some binary, large, or generated changes are listed separately.".to_owned(),
                );
            }
            Ok(EnrichedRevision {
                steps,
                branch_scope: Some(branch_data.scope),
                source_commit: None,
                changed_hunks: branch_data.diff.hunks(),
                uncovered_hunks: uncovered,
                excluded_changes: branch_data.diff.excluded,
                warnings,
            })
        }
        WalkthroughKind::Explanation => {
            let mut steps = Vec::with_capacity(resolved.len());
            for step in resolved {
                let status = statuses.get(step.input.id.as_str()).copied();
                let mut enriched = service.explanation_step(step)?;
                enriched.update_status = status;
                steps.push(enriched);
            }
            Ok(EnrichedRevision {
                steps,
                branch_scope: None,
                source_commit: Some(head_commit.to_owned()),
                changed_hunks: Vec::new(),
                uncovered_hunks: Vec::new(),
                excluded_changes: Vec::new(),
                warnings: Vec::new(),
            })
        }
        WalkthroughKind::Change => Err(CodeWalkError::InvalidRequest(
            "incremental commit updates are only supported for branch and explanation walkthroughs"
                .to_owned(),
        )),
    }
}

#[allow(clippy::too_many_arguments)]
fn publish_updated_revision(
    service: &CodeWalkService,
    base: &Walkthrough,
    delta: CommitDeltaData,
    include_working_tree: bool,
    title: String,
    summary: String,
    overview: Option<crate::model::WalkthroughOverview>,
    update_summary: Option<String>,
    agent: crate::model::AgentKind,
    session_id: Option<String>,
    resolved: Vec<crate::model::ResolvedStep>,
    statuses: &BTreeMap<&str, StepUpdateStatus>,
    removed_count: usize,
) -> Result<UpdateWalkthroughResult> {
    let enriched = build_enriched_revision(
        service,
        base,
        &delta.head_commit,
        include_working_tree,
        resolved,
        statuses,
    )?;

    let revision = base
        .update
        .as_ref()
        .map_or(2, |meta| meta.revision.saturating_add(1).min(1_000));
    let file_order = file_order(&enriched.steps);
    let flow_order = flow_order(&enriched.steps, &published_order(&enriched.steps))?;
    let counts = count_update_statuses(&enriched.steps);
    let created_at = Utc::now().to_rfc3339();
    let walkthrough_id = Uuid::new_v4().to_string();
    let walkthrough = Walkthrough {
        schema_version: 1,
        companion_version: Some(env!("CARGO_PKG_VERSION").to_owned()),
        kind: base.kind,
        id: walkthrough_id.clone(),
        workspace_fingerprint: Storage::workspace_fingerprint(service.workspace_root()),
        title,
        summary,
        overview,
        branch_scope: enriched.branch_scope,
        source_commit: enriched.source_commit,
        update: Some(WalkthroughUpdate {
            base_walkthrough_id: base.id.clone(),
            previous_head_commit: delta.previous_head_commit,
            head_commit: delta.head_commit,
            revision,
            rebased: Some(delta.rebased),
            summary: update_summary,
            commits: delta.commits,
        }),
        agent: WalkthroughAgent {
            kind: agent,
            session_id,
        },
        task: WalkthroughTask {
            id: format!("update-{walkthrough_id}"),
            goal: base.task.goal.clone(),
            started_at: created_at.clone(),
            completed_at: created_at.clone(),
        },
        created_at,
        steps: enriched.steps,
        file_order,
        flow_order,
        changed_hunks: enriched.changed_hunks,
        uncovered_hunks: enriched.uncovered_hunks,
        excluded_changes: enriched.excluded_changes,
        degraded_baseline: false,
    };

    let session_path =
        service
            .storage()
            .write_session(service.workspace_root(), &walkthrough_id, &walkthrough)?;
    Ok(UpdateWalkthroughResult {
        walkthrough_id,
        base_walkthrough_id: base.id.clone(),
        revision,
        session_path: session_path.to_string_lossy().into_owned(),
        step_count: walkthrough.steps.len(),
        added_step_count: counts.added,
        updated_step_count: counts.updated,
        shifted_step_count: counts.shifted,
        unchanged_step_count: counts.unchanged,
        removed_step_count: removed_count,
        changed_hunk_count: walkthrough.changed_hunks.len(),
        excluded_changes: walkthrough.excluded_changes,
        warnings: enriched.warnings,
    })
}

struct StatusCounts {
    added: usize,
    updated: usize,
    shifted: usize,
    unchanged: usize,
}

fn count_update_statuses(steps: &[WalkthroughStep]) -> StatusCounts {
    let mut counts = StatusCounts {
        added: 0,
        updated: 0,
        shifted: 0,
        unchanged: 0,
    };
    for step in steps {
        match step.update_status {
            Some(StepUpdateStatus::Added) => counts.added += 1,
            Some(StepUpdateStatus::Updated) => counts.updated += 1,
            Some(StepUpdateStatus::Shifted) => counts.shifted += 1,
            Some(StepUpdateStatus::Unchanged) | None => counts.unchanged += 1,
        }
    }
    counts
}

fn resolve_base_commit(base: &Walkthrough) -> Result<(&str, bool)> {
    match base.kind {
        WalkthroughKind::Branch => {
            let scope = base.branch_scope.as_ref().ok_or_else(|| {
                CodeWalkError::InvalidRequest(format!(
                    "branch walkthrough `{}` is missing branchScope metadata",
                    base.id
                ))
            })?;
            Ok((scope.head_commit.as_str(), scope.include_working_tree))
        }
        WalkthroughKind::Explanation => {
            let commit = base.source_commit.as_deref().ok_or_else(|| {
                CodeWalkError::InvalidRequest(format!(
                    "explanation walkthrough `{}` has no recorded sourceCommit; publish a fresh explanation first",
                    base.id
                ))
            })?;
            Ok((commit, true))
        }
        WalkthroughKind::Change => Err(CodeWalkError::InvalidRequest(
            "incremental commit updates are only supported for branch and explanation walkthroughs"
                .to_owned(),
        )),
    }
}

fn classify_step(
    workspace_root: &Path,
    step: &WalkthroughStep,
    delta_hunks: &[ChangeHunk],
) -> StepDeltaImpact {
    let (status, relocated_range, overlapping) =
        classify_step_anchor(workspace_root, step, delta_hunks);
    let include_prose = matches!(status, DeltaStepStatus::Modified | DeltaStepStatus::Deleted);
    StepDeltaImpact {
        id: step.id.clone(),
        parent_id: step.parent_id.clone(),
        depth: step.depth,
        role: step.role,
        title: step.title.clone(),
        path: step.path.clone(),
        start_line: step.anchor.as_ref().map(|anchor| anchor.start_line),
        end_line: step.anchor.as_ref().map(|anchor| anchor.end_line),
        flow_after: step.flow_after.clone(),
        status,
        relocated_start_line: relocated_range.map(|(start, _)| start),
        relocated_end_line: relocated_range.map(|(_, end)| end),
        overlapping_hunks: overlapping,
        existing_transition: include_prose.then(|| step.transition.clone()).flatten(),
        existing_explanation: include_prose.then(|| step.explanation.clone()),
    }
}

fn classify_step_anchor(
    workspace_root: &Path,
    step: &WalkthroughStep,
    delta_hunks: &[ChangeHunk],
) -> (DeltaStepStatus, Option<(u32, u32)>, Vec<ChangeHunk>) {
    let (Some(relative_path), Some(anchor)) = (step.path.as_deref(), step.anchor.as_ref()) else {
        return (DeltaStepStatus::Unchanged, None, Vec::new());
    };
    let Ok(absolute_path) = resolve_workspace_path(workspace_root, relative_path) else {
        return (DeltaStepStatus::Deleted, None, Vec::new());
    };
    if !absolute_path.is_file() {
        return if step.target_available {
            (DeltaStepStatus::Deleted, None, Vec::new())
        } else {
            (DeltaStepStatus::Unchanged, None, Vec::new())
        };
    }
    if !step.target_available {
        let file_hunks = hunks_for_path(delta_hunks, relative_path, None);
        return (DeltaStepStatus::Modified, None, file_hunks);
    }
    let Ok(content) = fs::read_to_string(&absolute_path) else {
        return (DeltaStepStatus::Modified, None, Vec::new());
    };
    match relocate_anchor(&content, anchor) {
        AnchorRelocation::Exact => {
            let overlapping = hunks_for_path(
                delta_hunks,
                relative_path,
                Some((anchor.start_line, anchor.end_line)),
            );
            if overlapping.is_empty() {
                (DeltaStepStatus::Unchanged, None, Vec::new())
            } else {
                (DeltaStepStatus::Modified, None, overlapping)
            }
        }
        AnchorRelocation::Relocated {
            start_line,
            end_line,
        } => {
            let overlapping =
                hunks_for_path(delta_hunks, relative_path, Some((start_line, end_line)));
            if overlapping.is_empty() {
                (
                    DeltaStepStatus::Shifted,
                    Some((start_line, end_line)),
                    Vec::new(),
                )
            } else {
                (DeltaStepStatus::Modified, None, overlapping)
            }
        }
        AnchorRelocation::Missing => {
            let file_hunks = hunks_for_path(delta_hunks, relative_path, None);
            (DeltaStepStatus::Modified, None, file_hunks)
        }
    }
}

fn hunks_for_path(hunks: &[ChangeHunk], path: &str, range: Option<(u32, u32)>) -> Vec<ChangeHunk> {
    hunks
        .iter()
        .filter(|hunk| {
            hunk.path == path
                && match range {
                    Some((start, end)) => {
                        ranges_overlap(start, end, hunk.start_line, hunk.end_line)
                    }
                    None => true,
                }
        })
        .cloned()
        .collect()
}

fn merge_steps(
    workspace_root: &Path,
    base_steps: &[WalkthroughStep],
    patches: &[StepPatchInput],
    additions: Vec<AddStepInput>,
    remove_ids: &[String],
    explicit_order: Option<&[String]>,
) -> Result<Vec<(StepInput, StepUpdateStatus)>> {
    let base_ids: BTreeSet<&str> = base_steps.iter().map(|step| step.id.as_str()).collect();
    let removed = validate_removed_ids(remove_ids, &base_ids)?;
    let patch_map = validate_patches(patches, &base_ids, &removed)?;

    let mut merged: Vec<(StepInput, StepUpdateStatus)> = Vec::with_capacity(base_steps.len());
    for base_step in base_steps {
        if removed.contains(base_step.id.as_str()) {
            continue;
        }
        if let Some(patch) = patch_map.get(base_step.id.as_str()) {
            let input = apply_step_patch(workspace_root, base_step, patch, &removed)?;
            merged.push((input, StepUpdateStatus::Updated));
        } else {
            let (input, status) = keep_untouched_step(workspace_root, base_step, &removed)?;
            merged.push((input, status));
        }
    }

    insert_added_steps(&mut merged, additions)?;

    if let Some(order) = explicit_order {
        merged = reorder_merged(merged, order)?;
    }
    Ok(merged)
}

fn validate_removed_ids<'a>(
    remove_ids: &'a [String],
    base_ids: &BTreeSet<&str>,
) -> Result<BTreeSet<&'a str>> {
    let mut removed = BTreeSet::new();
    for id in remove_ids {
        if !base_ids.contains(id.as_str()) {
            return Err(CodeWalkError::InvalidRequest(format!(
                "removeStepIds references unknown base step: {id}"
            )));
        }
        if !removed.insert(id.as_str()) {
            return Err(CodeWalkError::InvalidRequest(format!(
                "duplicate step id in removeStepIds: {id}"
            )));
        }
    }
    Ok(removed)
}

fn validate_patches<'a>(
    patches: &'a [StepPatchInput],
    base_ids: &BTreeSet<&str>,
    removed: &BTreeSet<&str>,
) -> Result<BTreeMap<&'a str, &'a StepPatchInput>> {
    let mut map = BTreeMap::new();
    for patch in patches {
        if !base_ids.contains(patch.id.as_str()) {
            return Err(CodeWalkError::InvalidRequest(format!(
                "updateSteps references unknown base step: {}",
                patch.id
            )));
        }
        if removed.contains(patch.id.as_str()) {
            return Err(CodeWalkError::InvalidRequest(format!(
                "step `{}` cannot appear in both updateSteps and removeStepIds",
                patch.id
            )));
        }
        if map.insert(patch.id.as_str(), patch).is_some() {
            return Err(CodeWalkError::InvalidRequest(format!(
                "duplicate step id in updateSteps: {}",
                patch.id
            )));
        }
    }
    Ok(map)
}

fn keep_untouched_step(
    workspace_root: &Path,
    base: &WalkthroughStep,
    removed: &BTreeSet<&str>,
) -> Result<(StepInput, StepUpdateStatus)> {
    let filtered_flow: Vec<String> = base
        .flow_after
        .iter()
        .filter(|id| !removed.contains(id.as_str()))
        .cloned()
        .collect();
    let Some(relative_path) = base.path.as_deref() else {
        return Ok((
            StepInput {
                id: base.id.clone(),
                path: None,
                start_line: None,
                end_line: None,
                title: base.title.clone(),
                transition: base.transition.clone(),
                visual: base.visual.clone(),
                explanation: base.explanation.clone(),
                role: base.role,
                flow_after: filtered_flow,
                symbol: None,
                parent_id: base.parent_id.clone(),
            },
            StepUpdateStatus::Unchanged,
        ));
    };
    let anchor = base.anchor.as_ref().ok_or_else(|| {
        CodeWalkError::InvalidRequest(format!("base step `{}` is missing its anchor", base.id))
    })?;
    let absolute_path = resolve_workspace_path(workspace_root, relative_path)?;
    if !base.target_available {
        if absolute_path.is_file() {
            return Err(CodeWalkError::InvalidRequest(format!(
                "kept deleted-file step `{}` ({relative_path}) now exists on disk; include it in updateSteps or removeStepIds",
                base.id
            )));
        }
        return Ok((
            base_to_step_input(base, Some((1, 1)), filtered_flow),
            StepUpdateStatus::Unchanged,
        ));
    }
    if !absolute_path.is_file() {
        return Err(CodeWalkError::InvalidRequest(format!(
            "kept step `{}` points at deleted file `{relative_path}`; include it in removeStepIds or updateSteps",
            base.id
        )));
    }
    let content = fs::read_to_string(&absolute_path)
        .map_err(|error| CodeWalkError::io(&absolute_path, error))?;
    let (range, status) = match relocate_anchor(&content, anchor) {
        AnchorRelocation::Exact => (
            (anchor.start_line, anchor.end_line),
            StepUpdateStatus::Unchanged,
        ),
        AnchorRelocation::Relocated {
            start_line,
            end_line,
        } => ((start_line, end_line), StepUpdateStatus::Shifted),
        AnchorRelocation::Missing => {
            return Err(CodeWalkError::InvalidRequest(format!(
                "kept step `{}` ({relative_path}:{}-{}) no longer matches current code after the new commits; include it in updateSteps with updated lines/explanation or in removeStepIds",
                base.id, anchor.start_line, anchor.end_line
            )));
        }
    };
    Ok((base_to_step_input(base, Some(range), filtered_flow), status))
}

fn apply_step_patch(
    workspace_root: &Path,
    base: &WalkthroughStep,
    patch: &StepPatchInput,
    removed: &BTreeSet<&str>,
) -> Result<StepInput> {
    let flow_after = patch.flow_after.clone().unwrap_or_else(|| {
        base.flow_after
            .iter()
            .filter(|id| !removed.contains(id.as_str()))
            .cloned()
            .collect()
    });
    let parent_id = if patch.clear_parent == Some(true) {
        None
    } else {
        patch.parent_id.clone().or_else(|| base.parent_id.clone())
    };
    let transition = if patch.clear_transition == Some(true) {
        None
    } else {
        patch.transition.clone().or_else(|| base.transition.clone())
    };
    let visual = if patch.clear_visual == Some(true) {
        None
    } else {
        patch.visual.clone().or_else(|| base.visual.clone())
    };
    let (step_path, start_line, end_line) = resolve_patched_location(workspace_root, base, patch)?;
    Ok(StepInput {
        id: base.id.clone(),
        path: step_path,
        start_line,
        end_line,
        title: patch.title.clone().unwrap_or_else(|| base.title.clone()),
        transition,
        visual,
        explanation: patch
            .explanation
            .clone()
            .unwrap_or_else(|| base.explanation.clone()),
        role: patch.role.or(base.role),
        flow_after,
        symbol: patch.symbol.clone().or_else(|| {
            base.anchor
                .as_ref()
                .and_then(|anchor| anchor.symbol.clone())
        }),
        parent_id,
    })
}

fn resolve_patched_location(
    workspace_root: &Path,
    base: &WalkthroughStep,
    patch: &StepPatchInput,
) -> Result<(Option<String>, Option<u32>, Option<u32>)> {
    if patch.clear_anchor == Some(true) {
        return Ok((None, None, None));
    }
    let step_path = patch.path.clone().or_else(|| base.path.clone());
    let Some(relative_path) = step_path else {
        return Ok((None, patch.start_line, patch.end_line));
    };
    if patch.start_line.is_some() || patch.end_line.is_some() {
        return Ok((Some(relative_path), patch.start_line, patch.end_line));
    }
    if patch.path.is_some() && patch.path.as_deref() != base.path.as_deref() {
        return Err(CodeWalkError::InvalidRequest(format!(
            "updateSteps entry `{}` changed path to `{relative_path}` without specifying startLine and endLine",
            base.id
        )));
    }
    let Some(anchor) = base.anchor.as_ref() else {
        return Ok((Some(relative_path), None, None));
    };
    if !base.target_available {
        return Ok((Some(relative_path), Some(1), Some(1)));
    }
    let absolute_path = resolve_workspace_path(workspace_root, &relative_path)?;
    if !absolute_path.is_file() {
        return Err(CodeWalkError::InvalidRequest(format!(
            "updateSteps entry `{}` points at deleted file `{relative_path}`; specify 1..1 or remove it",
            base.id
        )));
    }
    let content = fs::read_to_string(&absolute_path)
        .map_err(|error| CodeWalkError::io(&absolute_path, error))?;
    match relocate_anchor(&content, anchor) {
        AnchorRelocation::Exact => Ok((
            Some(relative_path),
            Some(anchor.start_line),
            Some(anchor.end_line),
        )),
        AnchorRelocation::Relocated {
            start_line,
            end_line,
        } => Ok((Some(relative_path), Some(start_line), Some(end_line))),
        AnchorRelocation::Missing => Err(CodeWalkError::InvalidRequest(format!(
            "updateSteps entry `{}` omitted startLine/endLine, but the original block at {relative_path}:{}-{} changed; provide the updated line range",
            base.id, anchor.start_line, anchor.end_line
        ))),
    }
}

fn insert_added_steps(
    merged: &mut Vec<(StepInput, StepUpdateStatus)>,
    additions: Vec<AddStepInput>,
) -> Result<()> {
    let mut existing_ids: BTreeSet<String> = merged.iter().map(|(s, _)| s.id.clone()).collect();
    for addition in additions {
        if !existing_ids.insert(addition.id.clone()) {
            return Err(CodeWalkError::InvalidRequest(format!(
                "addSteps duplicates existing step id: {}",
                addition.id
            )));
        }
        let insert_after = addition.insert_after;
        let input = StepInput {
            id: addition.id,
            path: addition.path,
            start_line: addition.start_line,
            end_line: addition.end_line,
            title: addition.title,
            transition: addition.transition,
            visual: addition.visual,
            explanation: addition.explanation,
            role: addition.role,
            flow_after: addition.flow_after,
            symbol: addition.symbol,
            parent_id: addition.parent_id,
        };
        let index = placement_index(merged, insert_after.as_deref(), input.parent_id.as_deref())?;
        merged.insert(index, (input, StepUpdateStatus::Added));
    }
    Ok(())
}

fn placement_index(
    merged: &[(StepInput, StepUpdateStatus)],
    insert_after: Option<&str>,
    parent_id: Option<&str>,
) -> Result<usize> {
    if let Some(target) = insert_after {
        let Some(position) = merged.iter().position(|(step, _)| step.id == target) else {
            return Err(CodeWalkError::InvalidRequest(format!(
                "addSteps insertAfter references unknown step: {target}"
            )));
        };
        return Ok(position + 1);
    }
    if let Some(parent) = parent_id {
        if let Some(last_sibling) = merged
            .iter()
            .rposition(|(step, _)| step.parent_id.as_deref() == Some(parent))
        {
            return Ok(last_sibling + 1);
        }
        if let Some(parent_pos) = merged.iter().position(|(step, _)| step.id == parent) {
            return Ok(parent_pos + 1);
        }
    }
    Ok(merged.len())
}

fn reorder_merged(
    merged: Vec<(StepInput, StepUpdateStatus)>,
    order: &[String],
) -> Result<Vec<(StepInput, StepUpdateStatus)>> {
    let mut by_id: BTreeMap<String, (StepInput, StepUpdateStatus)> = merged
        .into_iter()
        .map(|entry| (entry.0.id.clone(), entry))
        .collect();
    if order.len() != by_id.len() {
        return Err(CodeWalkError::InvalidRequest(format!(
            "stepOrder must list every surviving and added step exactly once (expected {}, got {})",
            by_id.len(),
            order.len()
        )));
    }
    let mut ordered = Vec::with_capacity(order.len());
    for id in order {
        let Some(entry) = by_id.remove(id) else {
            return Err(CodeWalkError::InvalidRequest(format!(
                "stepOrder contains unknown or duplicate step id: {id}"
            )));
        };
        ordered.push(entry);
    }
    Ok(ordered)
}

fn base_to_step_input(
    base: &WalkthroughStep,
    range: Option<(u32, u32)>,
    flow_after: Vec<String>,
) -> StepInput {
    StepInput {
        id: base.id.clone(),
        path: base.path.clone(),
        start_line: range.map(|(start, _)| start),
        end_line: range.map(|(_, end)| end),
        title: base.title.clone(),
        transition: base.transition.clone(),
        visual: base.visual.clone(),
        explanation: base.explanation.clone(),
        role: base.role,
        flow_after,
        symbol: base
            .anchor
            .as_ref()
            .and_then(|anchor| anchor.symbol.clone()),
        parent_id: base.parent_id.clone(),
    }
}

fn slice_lines(lines: &[&str], start_line: u32, end_line: u32) -> Option<String> {
    if start_line == 0 || end_line < start_line {
        return None;
    }
    let start = usize::try_from(start_line - 1).ok()?;
    let end = usize::try_from(end_line).ok()?;
    if end > lines.len() {
        return None;
    }
    Some(lines[start..end].join("\n"))
}
