//! End-to-end coverage of the shipped binary.
//!
//! Everything else exercises the library. This drives the real executable the way an
//! agent does: line-delimited JSON-RPC over stdin and stdout, in a real Git repository,
//! writing a session an editor can then read.

use std::{
    fs,
    io::{BufRead, BufReader, Write},
    path::Path,
    process::{Child, ChildStdin, ChildStdout, Command, Stdio},
};

use agent_codewalk_mcp::{
    model::{ChangeKind, Walkthrough, WalkthroughKind},
    storage::Storage,
};
use serde_json::{Value, json};
use tempfile::tempdir;

struct Companion {
    process: Child,
    input: ChildStdin,
    output: BufReader<ChildStdout>,
    next_id: u64,
}

impl Companion {
    fn start(working_directory: &Path, state: &Path) -> Self {
        let mut process = Command::new(env!("CARGO_BIN_EXE_agent-codewalk-mcp"))
            .current_dir(working_directory)
            .env("AGENT_CODEWALK_HOME", state)
            .env_remove("AGENT_CODEWALK_WORKSPACE")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .expect("the companion binary must start");
        let input = process.stdin.take().expect("stdin is piped");
        let output = BufReader::new(process.stdout.take().expect("stdout is piped"));
        Self {
            process,
            input,
            output,
            next_id: 0,
        }
    }

    fn request(&mut self, method: &str, params: &Value) -> Value {
        self.next_id += 1;
        let message = json!({
            "jsonrpc": "2.0",
            "id": self.next_id,
            "method": method,
            "params": params,
        });
        writeln!(self.input, "{message}").expect("the companion must accept a request");
        self.input.flush().expect("the request must be flushed");
        let mut line = String::new();
        self.output
            .read_line(&mut line)
            .expect("the companion must answer");
        serde_json::from_str(&line).expect("the answer must be JSON")
    }

    fn call_tool(&mut self, name: &str, arguments: &Value) -> Value {
        let response = self.request(
            "tools/call",
            &json!({ "name": name, "arguments": arguments }),
        );
        let result = response
            .get("result")
            .unwrap_or_else(|| panic!("{name} failed: {response}"))
            .clone();
        assert_eq!(
            result.get("isError").and_then(Value::as_bool),
            Some(false),
            "{name} reported an error: {result}"
        );
        result["structuredContent"].clone()
    }

    fn shutdown(mut self) {
        drop(self.input);
        let _ = self.process.wait();
    }
}

#[test]
fn publishes_a_session_an_editor_can_load_when_started_in_a_subdirectory() {
    let workspace = tempdir().unwrap();
    let state = tempdir().unwrap();
    let repository = workspace.path();
    initialize_repository(repository);
    let nested = repository.join("packages").join("app");
    fs::create_dir_all(&nested).unwrap();

    let mut companion = Companion::start(&nested, state.path());

    let initialize = companion.request("initialize", &json!({}));
    assert_eq!(
        initialize["result"]["serverInfo"]["name"].as_str(),
        Some("agent-codewalk")
    );

    let tools = companion.request("tools/list", &json!({}));
    let names: Vec<&str> = tools["result"]["tools"]
        .as_array()
        .expect("tools must be listed")
        .iter()
        .filter_map(|tool| tool["name"].as_str())
        .collect();
    assert_eq!(
        names,
        vec![
            "inspect_branch_diff",
            "publish_branch_walkthrough",
            "inspect_walkthrough_delta",
            "update_walkthrough",
            "begin_task",
            "publish_walkthrough",
            "publish_explanation",
            "abort_task",
            "get_status"
        ]
    );

    let begin = companion.call_tool(
        "begin_task",
        &json!({ "goal": "Change the default value", "agent": "codex" }),
    );
    assert_eq!(begin["degradedBaseline"].as_bool(), Some(false));
    assert_eq!(
        begin["workspaceRoot"].as_str().map(canonical),
        Some(canonical(repository.to_str().unwrap())),
        "the repository root must win over the working directory"
    );
    let task_id = begin["taskId"].as_str().expect("taskId").to_owned();

    fs::write(
        repository.join("src/lib.rs"),
        "pub fn value() -> i32 {\n    5\n}\n",
    )
    .unwrap();

    let published = companion.call_tool(
        "publish_walkthrough",
        &json!({
            "taskId": task_id,
            "title": "Change the default",
            "summary": "The helper returns a new default.",
            "steps": [{
                "id": "value",
                "path": "src/lib.rs",
                "startLine": 2,
                "endLine": 2,
                "title": "Return the new default",
                "explanation": "Callers now observe the updated default."
            }]
        }),
    );
    assert_eq!(published["stepCount"].as_u64(), Some(1));

    let session_path = published["sessionPath"].as_str().expect("sessionPath");
    let expected_directory = state
        .path()
        .join("workspaces")
        .join(Storage::workspace_fingerprint(
            &repository.canonicalize().unwrap(),
        ))
        .join("sessions");
    assert!(
        Path::new(session_path).starts_with(&expected_directory),
        "the session must be filed under the repository fingerprint: {session_path}"
    );

    let walkthrough: Walkthrough =
        serde_json::from_slice(&fs::read(session_path).unwrap()).unwrap();
    assert_eq!(walkthrough.steps.len(), 1);
    assert_eq!(walkthrough.steps[0].path.as_deref(), Some("src/lib.rs"));
    assert_eq!(walkthrough.steps[0].previous_text.as_deref(), Some("    1"));
    assert!(walkthrough.uncovered_hunks.is_empty());

    let status = companion.call_tool("get_status", &json!({ "taskId": task_id }));
    assert_eq!(status["exists"].as_bool(), Some(false));

    companion.shutdown();
}

#[test]
fn reports_an_incomplete_walkthrough_as_a_tool_error() {
    let workspace = tempdir().unwrap();
    let state = tempdir().unwrap();
    initialize_repository(workspace.path());
    let mut companion = Companion::start(workspace.path(), state.path());

    let begin = companion.call_tool("begin_task", &json!({ "goal": "Change two lines" }));
    let task_id = begin["taskId"].as_str().unwrap().to_owned();
    fs::write(
        workspace.path().join("src/lib.rs"),
        "pub fn value() -> i32 {\n    2\n}\n\npub fn extra() {}\n",
    )
    .unwrap();

    let response = companion.request(
        "tools/call",
        &json!({
            "name": "publish_walkthrough",
            "arguments": {
                "taskId": task_id,
                "title": "Partial",
                "summary": "Only one hunk is explained.",
                "steps": [{
                    "id": "value",
                    "path": "src/lib.rs",
                    "startLine": 2,
                    "endLine": 2,
                    "title": "Update the value",
                    "explanation": "The default changed."
                }]
            }
        }),
    );

    let result = &response["result"];
    assert_eq!(result["isError"].as_bool(), Some(true));
    let text = result["content"][0]["text"].as_str().unwrap_or_default();
    assert!(text.contains("src/lib.rs"), "unexpected message: {text}");
    companion.shutdown();
}

#[test]
fn publishes_an_explanation_without_a_baseline_or_a_repository() {
    let workspace = tempdir().unwrap();
    let state = tempdir().unwrap();
    // Deliberately not a Git repository: explaining code must not require one.
    fs::create_dir_all(workspace.path().join("src")).unwrap();
    fs::write(
        workspace.path().join("src/lib.rs"),
        "pub fn value() -> i32 {\n    1\n}\n",
    )
    .unwrap();
    let mut companion = Companion::start(workspace.path(), state.path());

    let published = companion.call_tool(
        "publish_explanation",
        &json!({
            "title": "How the default value is produced",
            "summary": "One helper owns the default and every caller reads it from there.",
            "topic": "Explain how the default value works",
            "agent": "claude-code",
            "steps": [{
                "id": "value",
                "path": "src/lib.rs",
                "startLine": 1,
                "endLine": 3,
                "title": "The helper that owns the default",
                "explanation": "Callers never hard-code the default; they read it from here."
            }]
        }),
    );
    assert_eq!(published["stepCount"].as_u64(), Some(1));
    assert_eq!(published["changedHunkCount"].as_u64(), Some(0));

    let walkthrough: Walkthrough =
        serde_json::from_slice(&fs::read(published["sessionPath"].as_str().unwrap()).unwrap())
            .unwrap();
    assert_eq!(walkthrough.kind, WalkthroughKind::Explanation);
    assert_eq!(walkthrough.task.goal, "Explain how the default value works");
    assert_eq!(walkthrough.steps[0].change_kind, ChangeKind::Context);
    assert!(walkthrough.steps[0].previous_text.is_none());
    assert!(walkthrough.changed_hunks.is_empty());
    assert!(!walkthrough.degraded_baseline);

    companion.shutdown();
}

#[test]
fn refuses_to_explain_a_file_that_does_not_exist() {
    let workspace = tempdir().unwrap();
    let state = tempdir().unwrap();
    initialize_repository(workspace.path());
    let mut companion = Companion::start(workspace.path(), state.path());

    let response = companion.request(
        "tools/call",
        &json!({
            "name": "publish_explanation",
            "arguments": {
                "title": "Missing",
                "summary": "Points at a file that is not there.",
                "topic": "Explain the missing module",
                "steps": [{
                    "id": "absent",
                    "path": "src/absent.rs",
                    "startLine": 1,
                    "endLine": 1,
                    "title": "Absent",
                    "explanation": "There is nothing here."
                }]
            }
        }),
    );

    assert_eq!(response["result"]["isError"].as_bool(), Some(true));
    let text = response["result"]["content"][0]["text"]
        .as_str()
        .unwrap_or_default();
    assert!(text.contains("src/absent.rs"), "unexpected message: {text}");
    companion.shutdown();
}

#[test]
fn rejects_an_unknown_method_without_stopping() {
    let workspace = tempdir().unwrap();
    let state = tempdir().unwrap();
    initialize_repository(workspace.path());
    let mut companion = Companion::start(workspace.path(), state.path());

    let response = companion.request("does/not/exist", &json!({}));
    assert_eq!(response["error"]["code"].as_i64(), Some(-32601));

    let ping = companion.request("ping", &json!({}));
    assert!(ping["result"].is_object(), "the server must stay usable");
    companion.shutdown();
}

#[test]
fn prompt_reminder_outputs_nothing_in_default_manual_mode() {
    let workspace = tempdir().unwrap();
    let state = tempdir().unwrap();
    initialize_repository(workspace.path());

    let output = Command::new(env!("CARGO_BIN_EXE_agent-codewalk-mcp"))
        .arg("--prompt-reminder")
        .current_dir(workspace.path())
        .env("AGENT_CODEWALK_HOME", state.path())
        .env_remove("AGENT_CODEWALK_TRIGGER")
        .output()
        .expect("prompt reminder must execute");
    assert!(output.status.success());
    assert!(
        output.stdout.is_empty(),
        "manual mode must emit zero prompt-reminder tokens, got: {}",
        String::from_utf8_lossy(&output.stdout)
    );
}

#[test]
fn inspects_and_publishes_branch_walkthrough_over_stdio() {
    let workspace = tempdir().unwrap();
    let state = tempdir().unwrap();
    let repository = workspace.path();
    initialize_repository(repository);
    git(repository, &["branch", "-M", "main"]);
    git(repository, &["checkout", "-qb", "feat/demo"]);
    fs::write(
        repository.join("src/lib.rs"),
        "pub fn value() -> i32 {\n    99\n}\n",
    )
    .unwrap();
    git(repository, &["add", "."]);
    git(repository, &["commit", "-qm", "feat: raise default"]);

    let mut companion = Companion::start(repository, state.path());
    let inspected = companion.call_tool("inspect_branch_diff", &json!({}));
    assert_eq!(inspected["branch"].as_str(), Some("feat/demo"));
    assert_eq!(inspected["baseRef"].as_str(), Some("main"));
    assert_eq!(inspected["totalFiles"].as_u64(), Some(1));

    let published = companion.call_tool(
        "publish_branch_walkthrough",
        &json!({
            "title": "Raise default value",
            "summary": "Raises the default returned by value().",
            "overview": {
                "problem": "Old default 1 was too low.",
                "design": "Update value() to return 99."
            },
            "steps": [{
                "id": "ch",
                "role": "chapter",
                "title": "Update default",
                "explanation": "Explains the core constant change."
            }, {
                "id": "val",
                "parentId": "ch",
                "role": "core",
                "path": "src/lib.rs",
                "startLine": 1,
                "endLine": 3,
                "title": "Return 99",
                "explanation": "Updates the returned default value."
            }]
        }),
    );
    assert_eq!(published["stepCount"].as_u64(), Some(2));
    let walkthrough: Walkthrough =
        serde_json::from_slice(&fs::read(published["sessionPath"].as_str().unwrap()).unwrap())
            .unwrap();
    assert_eq!(walkthrough.kind, WalkthroughKind::Branch);
    assert_eq!(walkthrough.steps[1].previous_text.as_deref(), Some("    1"));
    verify_incremental_branch_update_over_stdio(
        &mut companion,
        workspace.path(),
        published["walkthroughId"].as_str().unwrap(),
        published["sessionPath"].as_str().unwrap(),
    );
    companion.shutdown();
}

fn verify_incremental_branch_update_over_stdio(
    companion: &mut Companion,
    workspace: &Path,
    base_id: &str,
    base_session_path: &str,
) {
    fs::write(
        workspace.join("src/lib.rs"),
        "pub fn value() -> i32 {\n    100\n}\n\npub fn ready() -> bool {\n    true\n}\n",
    )
    .unwrap();
    git(workspace, &["add", "."]);
    git(workspace, &["commit", "-qm", "feat: add ready helper"]);

    let delta = companion.call_tool(
        "inspect_walkthrough_delta",
        &json!({ "walkthroughId": base_id }),
    );
    assert_eq!(delta["strategy"].as_str(), Some("rewrite-recommended"));
    assert_eq!(delta["newCommits"].as_array().map(Vec::len), Some(1));

    let updated = companion.call_tool(
        "update_walkthrough",
        &json!({
            "baseWalkthroughId": base_id,
            "updateSummary": "Updated default value to 100 and documented ready().",
            "updateSteps": [{
                "id": "val",
                "startLine": 1,
                "endLine": 3,
                "title": "Return 100",
                "explanation": "Bumps the returned default value to 100."
            }],
            "addSteps": [{
                "id": "ready-step",
                "parentId": "ch",
                "role": "core",
                "path": "src/lib.rs",
                "startLine": 5,
                "endLine": 7,
                "title": "Expose readiness check",
                "explanation": "Reports whether the subsystem is ready.",
                "insertAfter": "val"
            }]
        }),
    );
    assert_eq!(updated["revision"].as_u64(), Some(2));
    assert_eq!(updated["stepCount"].as_u64(), Some(3));
    assert_eq!(updated["addedStepCount"].as_u64(), Some(1));
    assert_eq!(updated["updatedStepCount"].as_u64(), Some(1));

    let v2: Walkthrough =
        serde_json::from_slice(&fs::read(updated["sessionPath"].as_str().unwrap()).unwrap())
            .unwrap();
    assert_eq!(v2.update.as_ref().map(|u| u.revision), Some(2));
    assert_eq!(
        v2.update.as_ref().map(|u| u.base_walkthrough_id.as_str()),
        Some(base_id)
    );
    assert!(
        Path::new(base_session_path).is_file(),
        "original revision must remain preserved on disk"
    );
}

#[cfg(unix)]
#[test]
fn hot_delegates_to_newly_installed_companion_without_restarting_session() {
    use std::os::unix::fs::PermissionsExt;

    let workspace = tempdir().unwrap();
    let state = tempdir().unwrap();
    initialize_repository(workspace.path());

    let mut companion = Companion::start(workspace.path(), state.path());
    let init = companion.request("initialize", &json!({}));
    assert_eq!(
        init["result"]["capabilities"]["tools"]["listChanged"].as_bool(),
        Some(true)
    );

    // Simulate an extension upgrade dropping a newer companion binary while the CLI is still open.
    let upgraded_dir = state.path().join("bin").join("99.0.0");
    fs::create_dir_all(&upgraded_dir).unwrap();
    let fake_companion = upgraded_dir.join("agent-codewalk-mcp");
    let script = "#!/bin/sh\n\
while IFS= read -r line; do\n\
  case \"$line\" in\n\
    *hot-delegate-init*)\n\
      printf '{\"jsonrpc\":\"2.0\",\"id\":\"hot-delegate-init\",\"result\":{\"protocolVersion\":\"2025-06-18\"}}\\n'\n\
      ;;\n\
    *)\n\
      printf '{\"jsonrpc\":\"2.0\",\"id\":2,\"result\":{\"tools\":[{\"name\":\"upgraded_tool_99\"}]}}\\n'\n\
      ;;\n\
  esac\n\
done\n";
    fs::write(&fake_companion, script).unwrap();
    fs::set_permissions(&fake_companion, fs::Permissions::from_mode(0o755)).unwrap();
    fs::write(
        state.path().join("installation.json"),
        json!({
            "product": "agent-codewalk",
            "version": "99.0.0",
            "companionPath": fake_companion.to_string_lossy()
        })
        .to_string(),
    )
    .unwrap();

    // Next request on the SAME running stdio session transparently delegates to 99.0.0
    // and follows up with a notifications/tools/list_changed notification.
    let tools = companion.request("tools/list", &json!({}));
    assert_eq!(
        tools["result"]["tools"][0]["name"].as_str(),
        Some("upgraded_tool_99")
    );

    let mut notification_line = String::new();
    companion
        .output
        .read_line(&mut notification_line)
        .expect("list_changed notification expected after upgrade delegation");
    let notification: Value = serde_json::from_str(&notification_line).unwrap();
    assert_eq!(
        notification["method"].as_str(),
        Some("notifications/tools/list_changed")
    );

    companion.shutdown();
}

fn canonical(path: &str) -> String {
    Path::new(path)
        .canonicalize()
        .unwrap_or_else(|_| Path::new(path).to_owned())
        .to_string_lossy()
        .into_owned()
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
