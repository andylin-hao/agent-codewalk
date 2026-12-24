use std::{fs, path::Path, process::Command};

use agent_codewalk_mcp::{
    CodeWalkService,
    model::{
        AddStepInput, AgentKind, BeginTaskRequest, ChangeKind, DeltaStepStatus, DeltaStrategy,
        DiagramEdge, DiagramNode, InspectBranchDiffRequest, InspectWalkthroughDeltaRequest,
        OverviewDiagram, PublishBranchWalkthroughRequest, PublishExplanationRequest,
        PublishWalkthroughRequest, StepInput, StepPatchInput, StepRole, StepUpdateStatus,
        UpdateWalkthroughRequest, Walkthrough, WalkthroughKind, WalkthroughOverview,
    },
    storage::Storage,
};
use tempfile::tempdir;

#[test]
fn shared_v1_fixture_matches_the_rust_contract() {
    let fixture = include_str!("../../../protocol/fixtures/valid-minimal.json");
    let walkthrough: Walkthrough = serde_json::from_str(fixture).unwrap();
    assert_eq!(walkthrough.schema_version, 1);
    assert_eq!(walkthrough.file_order, vec!["ready"]);
}

#[test]
fn pending_task_count_drives_stop_hook_reminders() {
    let workspace = tempdir().unwrap();
    let state = tempdir().unwrap();
    initialize_repository(workspace.path());
    let service = CodeWalkService::new(
        workspace.path(),
        Storage::new(state.path().to_owned()).unwrap(),
    )
    .unwrap();
    let task = service
        .begin_task(BeginTaskRequest {
            goal: "Change code".to_owned(),
            title: None,
            agent: AgentKind::Other,
            session_id: None,
        })
        .unwrap();
    assert_eq!(service.pending_task_count().unwrap(), 1);
    service.abort_task(&task.task_id).unwrap();
    assert_eq!(service.pending_task_count().unwrap(), 0);
}

#[test]
fn publishes_only_changes_made_after_the_task_baseline() {
    let workspace = tempdir().unwrap();
    let state = tempdir().unwrap();
    initialize_repository(workspace.path());

    let source = workspace.path().join("src/lib.rs");
    fs::write(&source, "pub fn value() -> i32 {\n    2\n}\n").unwrap();
    let service = CodeWalkService::new(
        workspace.path(),
        Storage::new(state.path().to_owned()).unwrap(),
    )
    .unwrap();
    let task = service
        .begin_task(BeginTaskRequest {
            goal: "Add a readiness helper".to_owned(),
            title: None,
            agent: AgentKind::Codex,
            session_id: Some("session-1".to_owned()),
        })
        .unwrap();

    fs::write(
        &source,
        "pub fn value() -> i32 {\n    2\n}\n\npub fn ready() -> bool {\n    true\n}\n",
    )
    .unwrap();
    let result = service
        .publish_walkthrough(PublishWalkthroughRequest {
            task_id: Some(task.task_id),
            title: "Add readiness helper".to_owned(),
            summary: "Callers can now query readiness directly.".to_owned(),
            overview: None,
            steps: vec![StepInput {
                id: "ready".to_owned(),
                path: Some("src/lib.rs".to_owned()),
                start_line: Some(5),
                end_line: Some(7),
                title: "Expose readiness".to_owned(),
                transition: None,
                visual: None,
                explanation: "The new helper returns the component readiness state.".to_owned(),
                role: None,
                flow_after: Vec::new(),
                symbol: Some("ready".to_owned()),
                parent_id: None,
            }],
            goal: None,
            agent: AgentKind::Other,
            session_id: None,
        })
        .unwrap();

    assert_eq!(result.changed_hunk_count, 1);
    let walkthrough: Walkthrough =
        serde_json::from_slice(&fs::read(result.session_path).unwrap()).unwrap();
    assert_eq!(walkthrough.changed_hunks[0].start_line, 4);
    assert_eq!(walkthrough.steps[0].anchor.as_ref().unwrap().start_line, 5);
    assert!(!walkthrough.degraded_baseline);
}

#[test]
fn keeps_the_task_when_publication_has_uncovered_hunks() {
    let workspace = tempdir().unwrap();
    let state = tempdir().unwrap();
    initialize_repository(workspace.path());
    let service = CodeWalkService::new(
        workspace.path(),
        Storage::new(state.path().to_owned()).unwrap(),
    )
    .unwrap();
    let task = service
        .begin_task(BeginTaskRequest {
            goal: "Change a value".to_owned(),
            title: None,
            agent: AgentKind::Other,
            session_id: None,
        })
        .unwrap();
    fs::write(
        workspace.path().join("src/lib.rs"),
        "pub fn value() -> i32 {\n    3\n}\n",
    )
    .unwrap();

    let error = service
        .publish_walkthrough(PublishWalkthroughRequest {
            task_id: Some(task.task_id.clone()),
            title: "Change".to_owned(),
            summary: "Change summary".to_owned(),
            overview: None,
            steps: vec![StepInput {
                id: "wrong".to_owned(),
                path: Some("src/lib.rs".to_owned()),
                start_line: Some(1),
                end_line: Some(1),
                title: "Wrong range".to_owned(),
                transition: None,
                visual: None,
                explanation: "This does not cover line two.".to_owned(),
                role: None,
                flow_after: Vec::new(),
                symbol: None,
                parent_id: None,
            }],
            goal: None,
            agent: AgentKind::Other,
            session_id: None,
        })
        .unwrap_err();
    assert!(error.to_string().contains("src/lib.rs:2-2"));
    assert!(service.get_status(&task.task_id).unwrap().exists);
}

#[test]
fn publishes_a_visibly_degraded_session_when_begin_task_was_missed() {
    let workspace = tempdir().unwrap();
    let state = tempdir().unwrap();
    initialize_repository(workspace.path());
    fs::write(
        workspace.path().join("src/lib.rs"),
        "pub fn value() -> i32 {\n    9\n}\n",
    )
    .unwrap();
    let service = CodeWalkService::new(
        workspace.path(),
        Storage::new(state.path().to_owned()).unwrap(),
    )
    .unwrap();

    let result = service
        .publish_walkthrough(PublishWalkthroughRequest {
            task_id: None,
            title: "Change value".to_owned(),
            summary: "The value now reflects the new default.".to_owned(),
            overview: None,
            steps: vec![StepInput {
                id: "value".to_owned(),
                path: Some("src/lib.rs".to_owned()),
                start_line: Some(1),
                end_line: Some(3),
                title: "Update the default".to_owned(),
                transition: None,
                visual: None,
                explanation: "The helper now returns the requested default.".to_owned(),
                role: None,
                flow_after: Vec::new(),
                symbol: Some("value".to_owned()),
                parent_id: None,
            }],
            goal: Some("Update the default value".to_owned()),
            agent: AgentKind::ClaudeCode,
            session_id: Some("missed-baseline".to_owned()),
        })
        .unwrap();

    assert!(
        result
            .warnings
            .iter()
            .any(|warning| warning.contains("without a complete Git baseline"))
    );
    let walkthrough: Walkthrough =
        serde_json::from_slice(&fs::read(result.session_path).unwrap()).unwrap();
    assert!(walkthrough.degraded_baseline);
    assert_eq!(walkthrough.task.goal, "Update the default value");
    assert_eq!(walkthrough.changed_hunks.len(), 1);
}

#[test]
fn lists_generated_changes_without_requiring_a_highlight_step() {
    let workspace = tempdir().unwrap();
    let state = tempdir().unwrap();
    initialize_repository(workspace.path());
    let service = CodeWalkService::new(
        workspace.path(),
        Storage::new(state.path().to_owned()).unwrap(),
    )
    .unwrap();
    let task = service
        .begin_task(BeginTaskRequest {
            goal: "Update code and its lockfile".to_owned(),
            title: None,
            agent: AgentKind::Codex,
            session_id: None,
        })
        .unwrap();
    fs::write(
        workspace.path().join("src/lib.rs"),
        "pub fn value() -> i32 {\n    4\n}\n",
    )
    .unwrap();
    fs::write(
        workspace.path().join("Cargo.lock"),
        "generated dependency state\n",
    )
    .unwrap();

    let result = service
        .publish_walkthrough(PublishWalkthroughRequest {
            task_id: Some(task.task_id),
            title: "Update code and lockfile".to_owned(),
            summary: "The code changed and generated dependency state was refreshed.".to_owned(),
            overview: None,
            steps: vec![StepInput {
                id: "value".to_owned(),
                path: Some("src/lib.rs".to_owned()),
                start_line: Some(1),
                end_line: Some(3),
                title: "Update the value".to_owned(),
                transition: None,
                visual: None,
                explanation: "The helper now returns the new value.".to_owned(),
                role: None,
                flow_after: Vec::new(),
                symbol: Some("value".to_owned()),
                parent_id: None,
            }],
            goal: None,
            agent: AgentKind::Other,
            session_id: None,
        })
        .unwrap();

    assert_eq!(result.excluded_changes.len(), 1);
    assert_eq!(result.excluded_changes[0].path, "Cargo.lock");
    assert!(result.excluded_changes[0].reason.contains("generated"));
}

#[test]
fn records_uncovered_hunks_instead_of_failing_on_a_degraded_baseline() {
    let workspace = tempdir().unwrap();
    let state = tempdir().unwrap();
    initialize_repository(workspace.path());
    fs::write(
        workspace.path().join("src/lib.rs"),
        "pub fn value() -> i32 {\n    9\n}\n",
    )
    .unwrap();
    fs::write(workspace.path().join("src/extra.rs"), "pub fn extra() {}\n").unwrap();
    let service = CodeWalkService::new(
        workspace.path(),
        Storage::new(state.path().to_owned()).unwrap(),
    )
    .unwrap();

    let result = service
        .publish_walkthrough(PublishWalkthroughRequest {
            task_id: None,
            title: "Change value".to_owned(),
            summary: "The value changed but a second file was not explained.".to_owned(),
            overview: None,
            steps: vec![StepInput {
                id: "value".to_owned(),
                path: Some("src/lib.rs".to_owned()),
                start_line: Some(1),
                end_line: Some(3),
                title: "Update the default".to_owned(),
                transition: None,
                visual: None,
                explanation: "The helper returns the requested default.".to_owned(),
                role: None,
                flow_after: Vec::new(),
                symbol: None,
                parent_id: None,
            }],
            goal: Some("Update the default value".to_owned()),
            agent: AgentKind::Opencode,
            session_id: None,
        })
        .unwrap();

    assert!(
        result
            .warnings
            .iter()
            .any(|warning| warning.contains("src/extra.rs")),
        "the reader must be told which change has no explanation: {:?}",
        result.warnings
    );
    let walkthrough: Walkthrough =
        serde_json::from_slice(&fs::read(result.session_path).unwrap()).unwrap();
    assert!(walkthrough.degraded_baseline);
    assert_eq!(walkthrough.uncovered_hunks.len(), 1);
    assert_eq!(walkthrough.uncovered_hunks[0].path, "src/extra.rs");
}

#[test]
fn records_the_replaced_text_so_a_step_can_show_a_diff() {
    let workspace = tempdir().unwrap();
    let state = tempdir().unwrap();
    initialize_repository(workspace.path());
    let service = CodeWalkService::new(
        workspace.path(),
        Storage::new(state.path().to_owned()).unwrap(),
    )
    .unwrap();
    let task = service
        .begin_task(BeginTaskRequest {
            goal: "Change the default value".to_owned(),
            title: None,
            agent: AgentKind::Codex,
            session_id: None,
        })
        .unwrap();
    fs::write(
        workspace.path().join("src/lib.rs"),
        "pub fn value() -> i32 {\n    7\n}\n",
    )
    .unwrap();

    let result = service
        .publish_walkthrough(PublishWalkthroughRequest {
            task_id: Some(task.task_id),
            title: "Change the default".to_owned(),
            summary: "The helper returns a new default.".to_owned(),
            overview: None,
            steps: vec![StepInput {
                id: "value".to_owned(),
                path: Some("src/lib.rs".to_owned()),
                start_line: Some(2),
                end_line: Some(2),
                title: "Return the new default".to_owned(),
                transition: None,
                visual: None,
                explanation: "Callers now observe the updated default.".to_owned(),
                role: None,
                flow_after: Vec::new(),
                symbol: None,
                parent_id: None,
            }],
            goal: None,
            agent: AgentKind::Codex,
            session_id: None,
        })
        .unwrap();

    let walkthrough: Walkthrough =
        serde_json::from_slice(&fs::read(result.session_path).unwrap()).unwrap();
    assert_eq!(
        walkthrough.steps[0].previous_text.as_deref(),
        Some("    1"),
        "the step must carry the line it replaced"
    );
    assert!(walkthrough.uncovered_hunks.is_empty());
}

#[test]
fn publishes_an_explanation_of_unchanged_code() {
    let workspace = tempdir().unwrap();
    let state = tempdir().unwrap();
    initialize_repository(workspace.path());
    let service = CodeWalkService::new(
        workspace.path(),
        Storage::new(state.path().to_owned()).unwrap(),
    )
    .unwrap();

    let result = service
        .publish_explanation(PublishExplanationRequest {
            title: "How the default value is produced".to_owned(),
            summary: "One helper owns the default.".to_owned(),
            topic: "Explain the default value".to_owned(),
            overview: None,
            steps: vec![StepInput {
                id: "value".to_owned(),
                path: Some("src/lib.rs".to_owned()),
                start_line: Some(1),
                end_line: Some(3),
                title: "The helper".to_owned(),
                transition: None,
                visual: None,
                explanation: "Callers read the default from here.".to_owned(),
                role: None,
                flow_after: Vec::new(),
                symbol: None,
                parent_id: None,
            }],
            agent: AgentKind::Codex,
            session_id: None,
        })
        .unwrap();

    assert_eq!(result.changed_hunk_count, 0);
    assert!(result.warnings.is_empty());
    let walkthrough: Walkthrough =
        serde_json::from_slice(&fs::read(result.session_path).unwrap()).unwrap();
    assert_eq!(walkthrough.kind, WalkthroughKind::Explanation);
    assert_eq!(walkthrough.steps[0].change_kind, ChangeKind::Context);
    assert_eq!(
        walkthrough.steps[0]
            .anchor
            .as_ref()
            .unwrap()
            .normalized_hash
            .len(),
        64
    );
    assert_eq!(service.pending_task_count().unwrap(), 0);
}

#[test]
fn an_explanation_needs_no_task_and_leaves_none_behind() {
    let workspace = tempdir().unwrap();
    let state = tempdir().unwrap();
    initialize_repository(workspace.path());
    let service = CodeWalkService::new(
        workspace.path(),
        Storage::new(state.path().to_owned()).unwrap(),
    )
    .unwrap();
    let task = service
        .begin_task(BeginTaskRequest {
            goal: "An unrelated change".to_owned(),
            title: None,
            agent: AgentKind::Other,
            session_id: None,
        })
        .unwrap();

    service
        .publish_explanation(PublishExplanationRequest {
            title: "How the default value is produced".to_owned(),
            summary: "One helper owns the default.".to_owned(),
            topic: "Explain the default value".to_owned(),
            overview: None,
            steps: vec![StepInput {
                id: "value".to_owned(),
                path: Some("src/lib.rs".to_owned()),
                start_line: Some(1),
                end_line: Some(3),
                title: "The helper".to_owned(),
                transition: None,
                visual: None,
                explanation: "Callers read the default from here.".to_owned(),
                role: None,
                flow_after: Vec::new(),
                symbol: None,
                parent_id: None,
            }],
            agent: AgentKind::Other,
            session_id: None,
        })
        .unwrap();

    assert!(
        service.get_status(&task.task_id).unwrap().exists,
        "an explanation must not consume an unrelated task baseline"
    );
}

#[test]
fn marks_a_step_outside_the_change_set_as_context() {
    let workspace = tempdir().unwrap();
    let state = tempdir().unwrap();
    initialize_repository(workspace.path());
    fs::write(
        workspace.path().join("src/caller.rs"),
        "pub fn caller() {\n    let _ = crate::value();\n}\n",
    )
    .unwrap();
    let service = CodeWalkService::new(
        workspace.path(),
        Storage::new(state.path().to_owned()).unwrap(),
    )
    .unwrap();
    let task = service
        .begin_task(BeginTaskRequest {
            goal: "Change the default".to_owned(),
            title: None,
            agent: AgentKind::Other,
            session_id: None,
        })
        .unwrap();
    fs::write(
        workspace.path().join("src/lib.rs"),
        "pub fn value() -> i32 {\n    6\n}\n",
    )
    .unwrap();

    let result = service
        .publish_walkthrough(PublishWalkthroughRequest {
            task_id: Some(task.task_id),
            title: "Change the default".to_owned(),
            summary: "The default changed, and here is who reads it.".to_owned(),
            overview: None,
            steps: vec![
                StepInput {
                    id: "value".to_owned(),
                    path: Some("src/lib.rs".to_owned()),
                    start_line: Some(2),
                    end_line: Some(2),
                    title: "The new default".to_owned(),
                    transition: None,
                    visual: None,
                    explanation: "The helper returns the updated default.".to_owned(),
                    role: None,
                    flow_after: Vec::new(),
                    symbol: None,
                    parent_id: None,
                },
                StepInput {
                    id: "caller".to_owned(),
                    path: Some("src/caller.rs".to_owned()),
                    start_line: Some(2),
                    end_line: Some(2),
                    title: "Who reads it".to_owned(),
                    transition: None,
                    visual: None,
                    explanation: "This caller is unchanged but shows the effect.".to_owned(),
                    role: None,
                    flow_after: vec!["value".to_owned()],
                    symbol: None,
                    parent_id: None,
                },
            ],
            goal: None,
            agent: AgentKind::Other,
            session_id: None,
        })
        .unwrap();

    let walkthrough: Walkthrough =
        serde_json::from_slice(&fs::read(result.session_path).unwrap()).unwrap();
    let caller = walkthrough
        .steps
        .iter()
        .find(|step| step.id == "caller")
        .unwrap();
    assert_eq!(caller.change_kind, ChangeKind::Context);
    assert_eq!(walkthrough.kind, WalkthroughKind::Change);
}

fn sample_branch_overview() -> WalkthroughOverview {
    WalkthroughOverview {
        problem: "Callers had no way to query readiness.".to_owned(),
        design: "Expose a small helper in lib.rs and update the default constant.".to_owned(),
        takeaways: vec!["Boilerplate constants are omitted from core steps.".to_owned()],
        diagram: Some(OverviewDiagram {
            nodes: vec![
                DiagramNode {
                    id: "ch".to_owned(),
                    label: "Readiness API".to_owned(),
                    detail: Some("Public entry".to_owned()),
                    step_id: Some("chapter-core".to_owned()),
                },
                DiagramNode {
                    id: "fn".to_owned(),
                    label: "ready()".to_owned(),
                    detail: None,
                    step_id: Some("ready-fn".to_owned()),
                },
            ],
            edges: vec![DiagramEdge {
                from: "ch".to_owned(),
                to: "fn".to_owned(),
                label: Some("contains".to_owned()),
            }],
        }),
    }
}

#[test]
fn inspects_and_publishes_a_branch_diff_in_core_narrative_mode() {
    let workspace = tempdir().unwrap();
    let state = tempdir().unwrap();
    initialize_repository(workspace.path());
    git(workspace.path(), &["branch", "-M", "main"]);
    git(workspace.path(), &["checkout", "-qb", "feat/readiness"]);

    fs::write(
        workspace.path().join("src/lib.rs"),
        "pub fn value() -> i32 {\n    42\n}\n\npub fn ready() -> bool {\n    true\n}\n",
    )
    .unwrap();
    fs::write(
        workspace.path().join("src/notes.rs"),
        "pub const LABEL: &str = \"boilerplate\";\n",
    )
    .unwrap();
    git(workspace.path(), &["add", "."]);
    git(
        workspace.path(),
        &["commit", "-qm", "feat: add readiness check and label"],
    );

    let service = CodeWalkService::new(
        workspace.path(),
        Storage::new(state.path().to_owned()).unwrap(),
    )
    .unwrap();

    let inspection = service
        .inspect_branch_diff(&InspectBranchDiffRequest {
            base_ref: None,
            include_working_tree: Some(true),
            include_test_diffs: None,
        })
        .unwrap();
    assert_eq!(inspection.branch, "feat/readiness");
    assert_eq!(inspection.base_ref, "main");
    assert_eq!(inspection.commits.len(), 1);
    assert_eq!(inspection.files.len(), 2);

    let published = service
        .publish_branch_walkthrough(PublishBranchWalkthroughRequest {
            base_ref: Some("main".to_owned()),
            include_working_tree: Some(true),
            title: "Add readiness check".to_owned(),
            summary: "Introduces a readiness helper and updates the default value.".to_owned(),
            overview: Some(sample_branch_overview()),
            steps: vec![
                StepInput {
                    id: "chapter-core".to_owned(),
                    path: None,
                    start_line: None,
                    end_line: None,
                    title: "Core readiness logic".to_owned(),
                    transition: None,
                    visual: None,
                    explanation: "Groups the core behavioral change on this branch.".to_owned(),
                    role: Some(StepRole::Chapter),
                    flow_after: Vec::new(),
                    symbol: None,
                    parent_id: None,
                },
                StepInput {
                    id: "ready-fn".to_owned(),
                    path: Some("src/lib.rs".to_owned()),
                    start_line: Some(1),
                    end_line: Some(7),
                    title: "Update value and expose ready()".to_owned(),
                    transition: Some("Invoked by startup checks in src/main.rs:1.".to_owned()),
                    visual: None,
                    explanation: "Updates the default value and adds the readiness predicate."
                        .to_owned(),
                    role: Some(StepRole::Core),
                    flow_after: Vec::new(),
                    symbol: Some("ready".to_owned()),
                    parent_id: Some("chapter-core".to_owned()),
                },
            ],
            goal: None,
            agent: AgentKind::ClaudeCode,
            session_id: None,
        })
        .unwrap();

    let walkthrough: Walkthrough =
        serde_json::from_slice(&fs::read(published.session_path).unwrap()).unwrap();
    assert_eq!(walkthrough.kind, WalkthroughKind::Branch);
    assert!(!walkthrough.degraded_baseline);
    assert_eq!(
        walkthrough.branch_scope.as_ref().unwrap().branch,
        "feat/readiness"
    );
    assert!(walkthrough.steps[0].anchor.is_none());
    assert_eq!(
        walkthrough.steps[1].transition.as_deref(),
        Some("Invoked by startup checks in src/main.rs:1.")
    );
    assert_eq!(walkthrough.steps[1].previous_text.as_deref(), Some("    1"));
    assert_eq!(walkthrough.uncovered_hunks.len(), 1);
    assert_eq!(walkthrough.uncovered_hunks[0].path, "src/notes.rs");
}

fn anchored_step(
    id: &str,
    path: &str,
    start: u32,
    end: u32,
    title: &str,
    explanation: &str,
    flow_after: &[&str],
) -> StepInput {
    StepInput {
        id: id.to_owned(),
        path: Some(path.to_owned()),
        start_line: Some(start),
        end_line: Some(end),
        title: title.to_owned(),
        transition: None,
        visual: None,
        explanation: explanation.to_owned(),
        role: Some(StepRole::Core),
        flow_after: flow_after.iter().map(|s| (*s).to_owned()).collect(),
        symbol: None,
        parent_id: Some("ch".to_owned()),
    }
}

fn step_range_patch(id: &str, start: u32, end: u32, explanation: &str) -> StepPatchInput {
    StepPatchInput {
        id: id.to_owned(),
        path: None,
        start_line: Some(start),
        end_line: Some(end),
        clear_anchor: None,
        title: None,
        transition: None,
        clear_transition: None,
        visual: None,
        clear_visual: None,
        explanation: Some(explanation.to_owned()),
        role: None,
        flow_after: None,
        symbol: None,
        parent_id: None,
        clear_parent: None,
    }
}

fn setup_incremental_branch_v1(workspace: &Path, service: &CodeWalkService) -> (String, String) {
    git(workspace, &["branch", "-M", "main"]);
    git(workspace, &["checkout", "-qb", "feat/incremental"]);
    fs::write(
        workspace.join("src/lib.rs"),
        "pub fn alpha() -> i32 {\n    10\n}\n\npub fn beta() -> i32 {\n    20\n}\n",
    )
    .unwrap();
    fs::write(
        workspace.join("src/keep.rs"),
        "pub fn stable() -> bool {\n    true\n}\n",
    )
    .unwrap();
    fs::write(workspace.join("src/obsolete.rs"), "pub fn legacy() {}\n").unwrap();
    git(workspace, &["add", "."]);
    git(workspace, &["commit", "-qm", "feat: initial branch work"]);

    let v1 = service
        .publish_branch_walkthrough(PublishBranchWalkthroughRequest {
            base_ref: Some("main".to_owned()),
            include_working_tree: Some(false),
            title: "Initial feature".to_owned(),
            summary: "Adds alpha, beta, stable, and legacy helpers.".to_owned(),
            overview: None,
            steps: vec![
                StepInput {
                    id: "ch".to_owned(),
                    path: None,
                    start_line: None,
                    end_line: None,
                    title: "Core chapter".to_owned(),
                    transition: None,
                    visual: None,
                    explanation: "Groups the core branch steps.".to_owned(),
                    role: Some(StepRole::Chapter),
                    flow_after: Vec::new(),
                    symbol: None,
                    parent_id: None,
                },
                anchored_step(
                    "step-alpha",
                    "src/lib.rs",
                    1,
                    3,
                    "Compute alpha",
                    "Returns 10.",
                    &[],
                ),
                anchored_step(
                    "step-beta",
                    "src/lib.rs",
                    5,
                    7,
                    "Compute beta",
                    "Returns 20.",
                    &["step-alpha"],
                ),
                anchored_step(
                    "step-stable",
                    "src/keep.rs",
                    1,
                    3,
                    "Stable helper",
                    "Always true.",
                    &[],
                ),
                anchored_step(
                    "step-legacy",
                    "src/obsolete.rs",
                    1,
                    1,
                    "Legacy hook",
                    "Temporary hook.",
                    &[],
                ),
            ],
            goal: None,
            agent: AgentKind::Antigravity,
            session_id: None,
        })
        .unwrap();
    (v1.walkthrough_id, v1.session_path)
}

fn commit_incremental_branch_follow_up(workspace: &Path) {
    fs::write(
        workspace.join("src/lib.rs"),
        "// expanded alpha\npub fn alpha() -> i32 {\n    let base = 10;\n    base + 5\n}\n\npub fn beta() -> i32 {\n    20\n}\n",
    )
    .unwrap();
    fs::remove_file(workspace.join("src/obsolete.rs")).unwrap();
    fs::write(
        workspace.join("src/gamma.rs"),
        "pub fn gamma() -> i32 {\n    30\n}\n",
    )
    .unwrap();
    git(workspace, &["add", "-A"]);
    git(
        workspace,
        &["commit", "-qm", "feat: expand alpha and add gamma"],
    );
}

fn gamma_add_step() -> AddStepInput {
    AddStepInput {
        id: "step-gamma".to_owned(),
        path: Some("src/gamma.rs".to_owned()),
        start_line: Some(1),
        end_line: Some(3),
        title: "Add gamma helper".to_owned(),
        transition: Some("Runs alongside beta to supply the third value.".to_owned()),
        visual: None,
        explanation: "Provides the new 30 constant.".to_owned(),
        role: Some(StepRole::Core),
        flow_after: vec!["step-beta".to_owned()],
        symbol: Some("gamma".to_owned()),
        parent_id: Some("ch".to_owned()),
        insert_after: Some("step-beta".to_owned()),
    }
}

#[test]
fn incrementally_updates_branch_walkthrough_and_auto_relocates_shifted_steps() {
    let workspace = tempdir().unwrap();
    let state = tempdir().unwrap();
    initialize_repository(workspace.path());
    let service = CodeWalkService::new(
        workspace.path(),
        Storage::new(state.path().to_owned()).unwrap(),
    )
    .unwrap();
    let (v1_id, v1_path) = setup_incremental_branch_v1(workspace.path(), &service);
    commit_incremental_branch_follow_up(workspace.path());

    let delta = service
        .inspect_walkthrough_delta(&InspectWalkthroughDeltaRequest {
            walkthrough_id: v1_id.clone(),
            include_working_tree: Some(false),
            include_test_diffs: None,
        })
        .unwrap();
    assert!(!delta.rebased);
    assert_eq!(delta.strategy, DeltaStrategy::Incremental);
    let impact = |id: &str| {
        delta
            .step_impacts
            .iter()
            .find(|item| item.id == id)
            .unwrap()
    };
    assert_eq!(impact("step-alpha").status, DeltaStepStatus::Modified);
    assert_eq!(impact("step-beta").status, DeltaStepStatus::Shifted);
    assert_eq!(impact("step-beta").relocated_start_line, Some(7));
    assert_eq!(impact("step-stable").status, DeltaStepStatus::Unchanged);
    assert_eq!(impact("step-legacy").status, DeltaStepStatus::Deleted);

    let stale_err = service
        .update_walkthrough(UpdateWalkthroughRequest {
            base_walkthrough_id: v1_id.clone(),
            include_working_tree: Some(false),
            title: None,
            summary: None,
            overview: None,
            update_summary: None,
            update_steps: Vec::new(),
            add_steps: Vec::new(),
            remove_step_ids: vec!["step-legacy".to_owned()],
            step_order: None,
            agent: AgentKind::Antigravity,
            session_id: None,
        })
        .unwrap_err();
    assert!(stale_err.to_string().contains("step-alpha"));

    let v2 = service
        .update_walkthrough(UpdateWalkthroughRequest {
            base_walkthrough_id: v1_id,
            include_working_tree: Some(false),
            title: None,
            summary: None,
            overview: None,
            update_summary: Some("Expanded alpha, removed legacy hook, added gamma.".to_owned()),
            update_steps: vec![step_range_patch(
                "step-alpha",
                1,
                5,
                "Computes base + 5 instead of a bare constant.",
            )],
            add_steps: vec![gamma_add_step()],
            remove_step_ids: vec!["step-legacy".to_owned()],
            step_order: None,
            agent: AgentKind::Antigravity,
            session_id: None,
        })
        .unwrap();

    assert_eq!(v2.revision, 2);
    assert_eq!(
        (
            v2.added_step_count,
            v2.updated_step_count,
            v2.shifted_step_count,
            v2.unchanged_step_count
        ),
        (1, 1, 1, 2)
    );
    let saved_v2: Walkthrough =
        serde_json::from_slice(&fs::read(&v2.session_path).unwrap()).unwrap();
    let beta = saved_v2.steps.iter().find(|s| s.id == "step-beta").unwrap();
    assert_eq!(beta.anchor.as_ref().unwrap().start_line, 7);
    assert_eq!(beta.update_status, Some(StepUpdateStatus::Shifted));
    assert_eq!(
        saved_v2.flow_order,
        vec!["ch", "step-alpha", "step-beta", "step-gamma", "step-stable"]
    );
    assert!(Path::new(&v1_path).is_file());
}

#[test]
fn incrementally_updates_explanation_walkthrough_and_handles_amended_commits() {
    let workspace = tempdir().unwrap();
    let state = tempdir().unwrap();
    initialize_repository(workspace.path());
    let service = CodeWalkService::new(
        workspace.path(),
        Storage::new(state.path().to_owned()).unwrap(),
    )
    .unwrap();

    let v1 = service
        .publish_explanation(PublishExplanationRequest {
            title: "How value() works".to_owned(),
            summary: "Explains the single value helper.".to_owned(),
            topic: "Explain value()".to_owned(),
            overview: None,
            steps: vec![StepInput {
                parent_id: None,
                role: Some(StepRole::Entry),
                ..anchored_step(
                    "value-fn",
                    "src/lib.rs",
                    1,
                    3,
                    "Return default",
                    "Returns 1.",
                    &[],
                )
            }],
            agent: AgentKind::Codex,
            session_id: None,
        })
        .unwrap();

    let saved_v1: Walkthrough =
        serde_json::from_slice(&fs::read(&v1.session_path).unwrap()).unwrap();
    assert!(saved_v1.source_commit.is_some());

    fs::write(
        workspace.path().join("src/lib.rs"),
        "pub fn value() -> i32 {\n    7\n}\n",
    )
    .unwrap();
    git(workspace.path(), &["add", "."]);
    git(
        workspace.path(),
        &["commit", "--amend", "-qm", "initial amended"],
    );

    let delta = service
        .inspect_walkthrough_delta(&InspectWalkthroughDeltaRequest {
            walkthrough_id: v1.walkthrough_id.clone(),
            include_working_tree: Some(false),
            include_test_diffs: None,
        })
        .unwrap();
    assert!(delta.rebased);
    assert_eq!(delta.step_impacts[0].status, DeltaStepStatus::Modified);

    let v2 = service
        .update_walkthrough(UpdateWalkthroughRequest {
            base_walkthrough_id: v1.walkthrough_id,
            include_working_tree: Some(false),
            title: None,
            summary: Some("Explains the updated default value.".to_owned()),
            overview: None,
            update_summary: Some("Reflected amended default value 7.".to_owned()),
            update_steps: vec![step_range_patch("value-fn", 1, 3, "Now returns 7.")],
            add_steps: Vec::new(),
            remove_step_ids: Vec::new(),
            step_order: None,
            agent: AgentKind::Codex,
            session_id: None,
        })
        .unwrap();

    let saved_v2: Walkthrough =
        serde_json::from_slice(&fs::read(&v2.session_path).unwrap()).unwrap();
    assert_eq!(saved_v2.kind, WalkthroughKind::Explanation);
    assert!(saved_v2.changed_hunks.is_empty());
    assert_eq!(saved_v2.steps[0].change_kind, ChangeKind::Context);
    assert_eq!(
        saved_v2.steps[0].update_status,
        Some(StepUpdateStatus::Updated)
    );
    assert_eq!(saved_v2.update.as_ref().and_then(|u| u.rebased), Some(true));
    assert_eq!(
        saved_v2.source_commit.as_deref(),
        saved_v2.update.as_ref().map(|u| u.head_commit.as_str())
    );
}

fn initialize_repository(workspace: &Path) {
    fs::create_dir_all(workspace.join("src")).unwrap();
    fs::write(
        workspace.join("src/lib.rs"),
        "pub fn value() -> i32 {\n    1\n}\n",
    )
    .unwrap();
    git(workspace, &["init", "-q"]);
    git(workspace, &["config", "user.name", "Agent CodeWalk Tests"]);
    git(
        workspace,
        &["config", "user.email", "tests@example.invalid"],
    );
    git(workspace, &["add", "."]);
    git(workspace, &["commit", "-qm", "initial"]);
}

fn git(workspace: &Path, arguments: &[&str]) {
    let output = Command::new("git")
        .args(arguments)
        .current_dir(workspace)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "git failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
}
