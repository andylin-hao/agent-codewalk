use std::{
    fs,
    io::{self, BufRead, BufReader, Write},
    path::{Path, PathBuf},
    process::{Child, ChildStdin, ChildStdout, Command, Stdio},
};

use serde::Deserialize;
use serde_json::{Value, json};

use crate::{
    CodeWalkError, CodeWalkService, Result,
    model::{
        BeginTaskRequest, InspectBranchDiffRequest, InspectWalkthroughDeltaRequest,
        PublishBranchWalkthroughRequest, PublishExplanationRequest, PublishWalkthroughRequest,
        TaskIdRequest, UpdateWalkthroughRequest,
    },
    settings::{self, Trigger},
};

const MCP_PROTOCOL_VERSION: &str = "2025-06-18";
const NO_DELEGATE_ENVIRONMENT_VARIABLE: &str = "AGENT_CODEWALK_NO_DELEGATE";
const PRODUCT_NAME: &str = "agent-codewalk";

/// Compact server instructions used under the default manual trigger.
///
/// Keeping this tiny avoids burning tokens on every normal coding session while still
/// telling the agent which tools exist when the user explicitly requests a walkthrough.
const MANUAL_INSTRUCTIONS: &str = "\
Agent CodeWalk is set to on-demand mode. Do not call begin_task or publish tools during \
normal coding unless the user explicitly asks for a walkthrough. For a branch diff, call \
inspect_branch_diff then publish_branch_walkthrough with overview and core chapters. For \
existing code, call publish_explanation. To update an existing walkthrough after new commits, \
call inspect_walkthrough_delta then update_walkthrough.";

/// Full workflow sent during `initialize` only when the user explicitly opts into `auto`.
const AUTO_INSTRUCTIONS: &str = "\
Agent CodeWalk turns work on a codebase into a walkthrough the user steps through in \
VS Code or Cursor, with each block highlighted in place.

If the task CHANGES files:
1. Immediately before the first file mutation, call begin_task with the user's concrete \
goal. Keep the returned taskId.
2. Make the changes, run the tests, and update the documentation as usual.
3. After verification, call publish_walkthrough with an overview (problem, design, \
takeaways, diagram) and steps organized under 3 to 5 top-level chapters. Every changed \
text hunk must overlap at least one step.
4. Call abort_task if the task is canceled or ends without file changes.

If the user asks to explain the CURRENT BRANCH DIFF:
1. Call inspect_branch_diff first to get the exact branch scope, commits, and changed hunks.
2. Call publish_branch_walkthrough in pure core-narrative mode: lead with overview (problem, \
design, takeaways, diagram), organize 3 to 5 conceptual chapters (omit path/lines on chapter \
parents), and explain only the core logic blocks (5 to 25 lines each). Remaining hunks are \
recorded automatically.

If the task EXPLAINS unchanged code -- analyze, explain, review, trace, walk me through, \
how does X work, where does Y happen -- call publish_explanation with no begin_task.

If the user asks to UPDATE an existing walkthrough after new commits, call \
inspect_walkthrough_delta first and then update_walkthrough with only changed, added, or \
removed steps.

Structure it clearly: follow the real execution chain from entry/caller down to callees (never introduce a helper before showing where it is called), use 3 to 5 top-level steps or chapters carrying the overall flow, with children naming them in parentId, role tags (chapter/entry/core/data/wiring/guard/test/context), a concise transition bridge on each step, and sibling-only flowAfter edges. Write in the user's language, keep ranges to 5 to 25 lines, and state what changed, why, and how it fits the overall design.";

#[derive(Debug, Deserialize)]
struct ToolCall {
    name: String,
    #[serde(default)]
    arguments: Value,
}

/// Serves newline-delimited MCP JSON-RPC messages over stdin and stdout.
///
/// When a newer verified companion binary has been installed under `storage_root/bin`
/// (for example after an automatic VS Code extension upgrade), incoming `initialize`,
/// `tools/list`, and `tools/call` requests are transparently hot-delegated to the newer
/// binary so long-lived interactive CLI sessions do not need to be restarted.
///
/// # Errors
///
/// Returns an error when stdin, stdout, JSON serialization, or a tool operation fails.
pub fn serve(service: &CodeWalkService) -> Result<()> {
    let stdin = io::stdin();
    let mut stdout = io::stdout().lock();
    let mut delegator = HotDelegator::new(service);
    for line in stdin.lock().lines() {
        let line = line.map_err(|error| CodeWalkError::io("stdin", error))?;
        if line.trim().is_empty() {
            continue;
        }
        let request: Value = match serde_json::from_str(&line) {
            Ok(request) => request,
            Err(error) => {
                write_message(
                    &mut stdout,
                    &rpc_error(&Value::Null, -32700, &format!("invalid JSON: {error}")),
                )?;
                continue;
            }
        };
        if let Some((response, version_changed)) = delegator.try_forward(&request) {
            write_message(&mut stdout, &response)?;
            if version_changed {
                write_message(
                    &mut stdout,
                    &json!({
                        "jsonrpc": "2.0",
                        "method": "notifications/tools/list_changed"
                    }),
                )?;
            }
            continue;
        }
        if let Some(response) = handle_request(service, &request) {
            write_message(&mut stdout, &response)?;
        }
    }
    Ok(())
}

#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
struct SemVer {
    major: u64,
    minor: u64,
    patch: u64,
    is_release: bool,
    prerelease: String,
}

fn parse_semver(raw: &str) -> Option<SemVer> {
    let trimmed = raw.trim().strip_prefix('v').unwrap_or(raw.trim());
    let without_build = trimmed.split_once('+').map_or(trimmed, |(core, _)| core);
    let (core, prerelease) = match without_build.split_once('-') {
        Some((core, pre)) if !pre.is_empty() => (core, Some(pre)),
        Some(_) => return None,
        None => (without_build, None),
    };
    let mut parts = core.split('.');
    let major = parts.next()?.parse::<u64>().ok()?;
    let minor = parts.next()?.parse::<u64>().ok()?;
    let patch = parts.next()?.parse::<u64>().ok()?;
    if parts.next().is_some() {
        return None;
    }
    Some(SemVer {
        major,
        minor,
        patch,
        is_release: prerelease.is_none(),
        prerelease: prerelease.unwrap_or_default().to_owned(),
    })
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct InstalledCompanionManifest {
    product: String,
    version: String,
    companion_path: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct DelegatedCompanion {
    version: String,
    path: PathBuf,
}

/// Checks `installation.json` for a strictly newer companion binary confined to
/// `<storage_root>/bin` so an already-running CLI session can hot-delegate without restart.
fn discover_newer_companion(
    storage_root: &Path,
    current_version: &str,
) -> Option<DelegatedCompanion> {
    if std::env::var_os(NO_DELEGATE_ENVIRONMENT_VARIABLE).is_some() {
        return None;
    }
    let manifest_bytes = fs::read(storage_root.join("installation.json")).ok()?;
    let manifest: InstalledCompanionManifest = serde_json::from_slice(&manifest_bytes).ok()?;
    if manifest.product != PRODUCT_NAME {
        return None;
    }
    let current = parse_semver(current_version)?;
    let installed = parse_semver(&manifest.version)?;
    if installed <= current {
        return None;
    }
    let bin_root = fs::canonicalize(storage_root.join("bin")).ok()?;
    let candidate = fs::canonicalize(&manifest.companion_path).ok()?;
    if !candidate.starts_with(&bin_root) || !candidate.is_file() {
        return None;
    }
    if std::env::current_exe()
        .ok()
        .and_then(|exe| fs::canonicalize(exe).ok())
        .as_deref()
        == Some(candidate.as_path())
    {
        return None;
    }
    Some(DelegatedCompanion {
        version: manifest.version,
        path: candidate,
    })
}

struct DelegateChild {
    path: PathBuf,
    child: Child,
    stdin: Option<ChildStdin>,
    stdout: BufReader<ChildStdout>,
}

impl DelegateChild {
    fn spawn(target: &DelegatedCompanion, service: &CodeWalkService) -> io::Result<Self> {
        let mut child = Command::new(&target.path)
            .env(NO_DELEGATE_ENVIRONMENT_VARIABLE, "1")
            .env("AGENT_CODEWALK_HOME", service.storage_root())
            .env("AGENT_CODEWALK_WORKSPACE", service.workspace_root())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .spawn()?;
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| io::Error::other("delegated companion missing stdin"))?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| io::Error::other("delegated companion missing stdout"))?;
        let mut instance = Self {
            path: target.path.clone(),
            child,
            stdin: Some(stdin),
            stdout: BufReader::new(stdout),
        };
        // Perform a lightweight initialize handshake to confirm the child serves JSON-RPC.
        let _ = instance.round_trip(&json!({
            "jsonrpc": "2.0",
            "id": "hot-delegate-init",
            "method": "initialize",
            "params": {}
        }))?;
        Ok(instance)
    }

    fn round_trip(&mut self, request: &Value) -> io::Result<Value> {
        let stdin = self
            .stdin
            .as_mut()
            .ok_or_else(|| io::Error::other("delegated companion stdin closed"))?;
        serde_json::to_writer(&mut *stdin, request).map_err(io::Error::other)?;
        stdin.write_all(b"\n")?;
        stdin.flush()?;

        let mut line = String::new();
        let read = self.stdout.read_line(&mut line)?;
        if read == 0 {
            return Err(io::Error::new(
                io::ErrorKind::UnexpectedEof,
                "delegated companion closed stdout",
            ));
        }
        serde_json::from_str(&line).map_err(io::Error::other)
    }
}

impl Drop for DelegateChild {
    fn drop(&mut self) {
        self.stdin.take();
        let _ = self.child.wait();
    }
}

struct HotDelegator<'a> {
    service: &'a CodeWalkService,
    active: Option<DelegateChild>,
    announced_version: String,
}

impl<'a> HotDelegator<'a> {
    fn new(service: &'a CodeWalkService) -> Self {
        Self {
            service,
            active: None,
            announced_version: env!("CARGO_PKG_VERSION").to_owned(),
        }
    }

    fn try_forward(&mut self, request: &Value) -> Option<(Value, bool)> {
        request.get("id")?;
        let method = request.get("method").and_then(Value::as_str)?;
        if !matches!(method, "initialize" | "tools/list" | "tools/call") {
            return None;
        }
        let target =
            discover_newer_companion(self.service.storage_root(), env!("CARGO_PKG_VERSION"))?;

        let needs_spawn = self
            .active
            .as_ref()
            .is_none_or(|existing| existing.path != target.path);
        if needs_spawn {
            self.active = None;
            match DelegateChild::spawn(&target, self.service) {
                Ok(child) => self.active = Some(child),
                Err(error) => {
                    eprintln!(
                        "agent-codewalk-mcp: failed to start upgraded companion {}: {error}",
                        target.version
                    );
                    return None;
                }
            }
        }

        let response = match self.active.as_mut()?.round_trip(request) {
            Ok(response) => response,
            Err(error) => {
                eprintln!(
                    "agent-codewalk-mcp: delegated companion {} failed: {error}",
                    target.version
                );
                self.active = None;
                return None;
            }
        };

        let version_changed = method != "initialize" && self.announced_version != target.version;
        if self.announced_version != target.version {
            self.announced_version = target.version;
        }
        Some((response, version_changed))
    }
}

fn handle_request(service: &CodeWalkService, request: &Value) -> Option<Value> {
    let identifier = request.get("id")?;
    let method = request.get("method").and_then(Value::as_str).unwrap_or("");
    let result: Result<Value> = match method {
        "initialize" => Ok(json!({
            "protocolVersion": MCP_PROTOCOL_VERSION,
            "capabilities": { "tools": { "listChanged": true } },
            "serverInfo": {
                "name": PRODUCT_NAME,
                "title": "Agent CodeWalk",
                "version": env!("CARGO_PKG_VERSION")
            },
            "instructions": instructions(settings::trigger(service.storage_root()))
        })),
        "ping" => Ok(json!({})),
        "tools/list" => Ok(json!({ "tools": tool_definitions() })),
        "tools/call" => Ok(
            match call_tool(
                service,
                request.get("params").cloned().unwrap_or(Value::Null),
            ) {
                Ok(value) => value,
                Err(error) => tool_error(&error.to_string()),
            },
        ),
        _ => {
            return Some(rpc_error(
                identifier,
                -32601,
                &format!("method not found: {method}"),
            ));
        }
    };
    Some(match result {
        Ok(value) => json!({ "jsonrpc": "2.0", "id": identifier, "result": value }),
        Err(error) => rpc_error(identifier, -32602, &error.to_string()),
    })
}

fn instructions(trigger: Trigger) -> String {
    match trigger {
        Trigger::Manual => MANUAL_INSTRUCTIONS.to_owned(),
        Trigger::Auto => AUTO_INSTRUCTIONS.to_owned(),
    }
}

fn call_tool(service: &CodeWalkService, params: Value) -> Result<Value> {
    let call: ToolCall = serde_json::from_value(params)?;
    let result = match call.name.as_str() {
        "inspect_branch_diff" => {
            let request: InspectBranchDiffRequest = serde_json::from_value(call.arguments)?;
            serde_json::to_value(service.inspect_branch_diff(&request)?)?
        }
        "publish_branch_walkthrough" => {
            let request: PublishBranchWalkthroughRequest = serde_json::from_value(call.arguments)?;
            serde_json::to_value(service.publish_branch_walkthrough(request)?)?
        }
        "inspect_walkthrough_delta" => {
            let request: InspectWalkthroughDeltaRequest = serde_json::from_value(call.arguments)?;
            serde_json::to_value(service.inspect_walkthrough_delta(&request)?)?
        }
        "update_walkthrough" => {
            let request: UpdateWalkthroughRequest = serde_json::from_value(call.arguments)?;
            serde_json::to_value(service.update_walkthrough(request)?)?
        }
        "begin_task" => {
            let request: BeginTaskRequest = serde_json::from_value(call.arguments)?;
            serde_json::to_value(service.begin_task(request)?)?
        }
        "publish_walkthrough" => {
            let request: PublishWalkthroughRequest = serde_json::from_value(call.arguments)?;
            serde_json::to_value(service.publish_walkthrough(request)?)?
        }
        "publish_explanation" => {
            let request: PublishExplanationRequest = serde_json::from_value(call.arguments)?;
            serde_json::to_value(service.publish_explanation(request)?)?
        }
        "abort_task" => {
            let request: TaskIdRequest = serde_json::from_value(call.arguments)?;
            serde_json::to_value(service.abort_task(&request.task_id)?)?
        }
        "get_status" => {
            let request: TaskIdRequest = serde_json::from_value(call.arguments)?;
            serde_json::to_value(service.get_status(&request.task_id)?)?
        }
        _ => {
            return Err(CodeWalkError::InvalidRequest(format!(
                "unknown tool: {}",
                call.name
            )));
        }
    };
    let text = serde_json::to_string(&result)?;
    Ok(json!({
        "content": [{ "type": "text", "text": text }],
        "structuredContent": result,
        "isError": false
    }))
}

fn tool_definitions() -> Vec<Value> {
    vec![
        branch_inspect_tool(),
        branch_publish_tool(),
        delta_inspect_tool(),
        walkthrough_update_tool(),
        json!({
            "name": "begin_task",
            "title": "Begin code walkthrough task",
            "description": "Record a lightweight local baseline immediately before the first file mutation in a coding task. Returns the preferred taskId for publish_walkthrough.",
            "inputSchema": {
                "type": "object",
                "additionalProperties": false,
                "required": ["goal"],
                "properties": {
                    "goal": { "type": "string", "minLength": 1 },
                    "title": { "type": "string" },
                    "agent": { "enum": ["codex", "claude-code", "opencode", "antigravity", "other"] },
                    "sessionId": { "type": "string", "minLength": 1 }
                }
            }
        }),
        json!({
            "name": "publish_walkthrough",
            "title": "Publish code walkthrough",
            "description": "Validate and publish a complete walkthrough after code changes and verification. Each changed text hunk must overlap at least one step. Omit taskId only for an explicitly degraded publication when begin_task was missed.",
            "inputSchema": {
                "type": "object",
                "additionalProperties": false,
                "required": ["title", "summary", "steps"],
                "properties": {
                    "taskId": { "type": "string", "minLength": 1, "description": "The identifier from begin_task. Omit only if mutation already started without a baseline; the session will be marked degraded." },
                    "title": { "type": "string", "minLength": 1, "maxLength": 200 },
                    "summary": { "type": "string", "minLength": 1, "maxLength": 10000 },
                    "overview": overview_schema(),
                    "goal": { "type": "string", "minLength": 1, "description": "Original task goal used only for a degraded publication without taskId." },
                    "agent": { "enum": ["codex", "claude-code", "opencode", "antigravity", "other"] },
                    "sessionId": { "type": "string", "minLength": 1 },
                    "steps": steps_schema()
                }
            }
        }),
        json!({
            "name": "publish_explanation",
            "title": "Publish code explanation walkthrough",
            "description": "Publish a navigable, entry-first explanation of existing code, for a request to analyze, explain, review, trace, or walk through how something works when no files are being changed. Start at the real entry point or caller and step down the execution chain with a transition bridge on each step so the reader never loses context. Requires no begin_task and no baseline; every anchored step must point at code that exists right now. Use publish_branch_walkthrough for branch diffs or publish_walkthrough for task edits.",
            "inputSchema": {
                "type": "object",
                "additionalProperties": false,
                "required": ["title", "summary", "topic", "steps"],
                "properties": {
                    "title": { "type": "string", "minLength": 1, "maxLength": 200 },
                    "summary": { "type": "string", "minLength": 1, "maxLength": 10000, "description": "The answer in a few sentences, for a reader who has not opened a file yet." },
                    "topic": { "type": "string", "minLength": 1, "description": "The question this explanation answers, in the user's terms." },
                    "overview": overview_schema(),
                    "agent": { "enum": ["codex", "claude-code", "opencode", "antigravity", "other"] },
                    "sessionId": { "type": "string", "minLength": 1 },
                    "steps": steps_schema()
                }
            }
        }),
        task_tool(
            "abort_task",
            "Abort code walkthrough task",
            "Idempotently delete an unpublished task baseline.",
        ),
        task_tool(
            "get_status",
            "Get code walkthrough task status",
            "Check whether a task baseline still exists in the current workspace.",
        ),
    ]
}

fn branch_inspect_tool() -> Value {
    json!({
        "name": "inspect_branch_diff",
        "title": "Inspect current branch diff",
        "description": "Read-only summary of the current Git branch relative to its merge base (auto-detected default branch or explicit baseRef): commits, changed files sorted by category (source/config/docs/test), line-numbered diffPreview snippets for production source files (test diffs omitted by default unless only tests changed), exact hunks, and excluded generated/binary files. Use diffPreview directly instead of re-reading every changed file, and skip test files by default.",
        "inputSchema": {
            "type": "object",
            "additionalProperties": false,
            "properties": {
                "baseRef": { "type": "string", "minLength": 1, "description": "Optional Git base ref (e.g. main, origin/main, HEAD~1). Auto-detected when omitted." },
                "includeWorkingTree": { "type": "boolean", "description": "Include staged, unstaged, and untracked changes in addition to branch commits (default true)." },
                "includeTestDiffs": { "type": "boolean", "description": "Also attach diffPreview text for test files (default false; automatically enabled when only tests changed)." }
            }
        }
    })
}

fn branch_publish_tool() -> Value {
    json!({
        "name": "publish_branch_walkthrough",
        "title": "Publish branch diff walkthrough",
        "description": "Publish a clear, entry-first core-narrative walkthrough of the current Git branch diff. Provide a structured overview (problem, design, takeaways, architecture diagram), start from the real entry point or caller (even if unchanged, as context) before diving into callees/helpers, include a transition bridge on each step, and organize 3 to 5 top-level chapters or anchored spine steps. Boilerplate or low-signal hunks may be omitted and are listed separately automatically.",
        "inputSchema": {
            "type": "object",
            "additionalProperties": false,
            "required": ["title", "summary", "steps"],
            "properties": {
                "baseRef": { "type": "string", "minLength": 1, "description": "Optional Git base ref matching inspect_branch_diff." },
                "includeWorkingTree": { "type": "boolean", "description": "Include uncommitted workspace changes (default true)." },
                "title": { "type": "string", "minLength": 1, "maxLength": 200 },
                "summary": { "type": "string", "minLength": 1, "maxLength": 10000, "description": "Plain-language overview for someone who has not opened a file yet. Use short bullet lines (- **Topic**: plain cause-and-effect) when covering multiple changes; avoid jargon-packed single-sentence lists." },
                "overview": overview_schema(),
                "goal": { "type": "string", "minLength": 1 },
                "agent": { "enum": ["codex", "claude-code", "opencode", "antigravity", "other"] },
                "sessionId": { "type": "string", "minLength": 1 },
                "steps": steps_schema()
            }
        }
    })
}

fn delta_inspect_tool() -> Value {
    json!({
        "name": "inspect_walkthrough_delta",
        "title": "Inspect walkthrough commit delta",
        "description": "Read-only impact analysis of new Git commits (and optional working-tree edits) on an existing branch or explanation walkthrough. Classifies each existing step as unchanged, shifted (auto-relocatable), modified, or deleted, and returns deltaFiles categorized as source/config/docs/test with line-numbered diffPreview snippets for non-test files (skip reading test files by default). Call this before update_walkthrough.",
        "inputSchema": {
            "type": "object",
            "additionalProperties": false,
            "required": ["walkthroughId"],
            "properties": {
                "walkthroughId": { "type": "string", "minLength": 1, "description": "Existing walkthrough session id to inspect." },
                "includeWorkingTree": { "type": "boolean", "description": "Include uncommitted workspace changes in the delta (defaults to the base walkthrough setting)." },
                "includeTestDiffs": { "type": "boolean", "description": "Also attach diffPreview text for test files (default false)." }
            }
        }
    })
}

fn walkthrough_update_tool() -> Value {
    json!({
        "name": "update_walkthrough",
        "title": "Incrementally update walkthrough",
        "description": "Publish a new validated revision of an existing branch or explanation walkthrough using only incremental patches. Untouched steps are carried over automatically and line-shifted anchors are relocated deterministically; submit only modified steps in updateSteps (keeping their ids), new steps in addSteps, obsolete ids in removeStepIds, and an optional updated overview or stepOrder.",
        "inputSchema": {
            "type": "object",
            "additionalProperties": false,
            "required": ["baseWalkthroughId"],
            "properties": {
                "baseWalkthroughId": { "type": "string", "minLength": 1, "description": "Existing walkthrough session id to build the new revision from." },
                "includeWorkingTree": { "type": "boolean", "description": "Include uncommitted workspace changes (defaults to the base walkthrough setting)." },
                "title": { "type": "string", "minLength": 1, "maxLength": 200 },
                "summary": { "type": "string", "minLength": 1, "maxLength": 10000 },
                "overview": overview_schema(),
                "updateSummary": { "type": "string", "minLength": 1, "maxLength": 1000, "description": "Plain-language summary of what changed in this revision. Use 2-4 short bullet lines (- **Topic**: concrete problem solved and behavior changed) whenever covering multiple changes; never cram multiple features into one dense jargon-heavy sentence." },
                "updateSteps": step_patches_schema(),
                "addSteps": add_steps_schema(),
                "removeStepIds": {
                    "type": "array",
                    "items": { "type": "string", "minLength": 1, "maxLength": 100 },
                    "uniqueItems": true
                },
                "stepOrder": {
                    "type": "array",
                    "items": { "type": "string", "minLength": 1, "maxLength": 100 },
                    "uniqueItems": true,
                    "description": "Optional complete top-to-bottom narrative order of surviving and added step ids."
                },
                "agent": { "enum": ["codex", "claude-code", "opencode", "antigravity", "other"] },
                "sessionId": { "type": "string", "minLength": 1 }
            }
        }
    })
}

fn step_patches_schema() -> Value {
    json!({
        "type": "array",
        "maxItems": 500,
        "items": {
            "type": "object",
            "additionalProperties": false,
            "required": ["id"],
            "properties": {
                "id": { "type": "string", "minLength": 1, "maxLength": 100 },
                "path": { "type": "string", "minLength": 1 },
                "startLine": { "type": "integer", "minimum": 1 },
                "endLine": { "type": "integer", "minimum": 1 },
                "clearAnchor": { "type": "boolean" },
                "title": { "type": "string", "minLength": 1, "maxLength": 200 },
                "transition": { "type": "string", "minLength": 1, "maxLength": 500 },
                "clearTransition": { "type": "boolean" },
                "visual": step_visual_schema(),
                "clearVisual": { "type": "boolean" },
                "explanation": { "type": "string", "minLength": 1, "maxLength": 10000 },
                "role": { "enum": ["chapter", "entry", "core", "data", "wiring", "guard", "test", "context"] },
                "flowAfter": {
                    "type": "array",
                    "items": { "type": "string", "minLength": 1 },
                    "uniqueItems": true
                },
                "symbol": { "type": "string", "minLength": 1 },
                "parentId": { "type": "string", "minLength": 1, "maxLength": 100 },
                "clearParent": { "type": "boolean" }
            }
        }
    })
}

fn add_steps_schema() -> Value {
    json!({
        "type": "array",
        "maxItems": 500,
        "items": {
            "type": "object",
            "additionalProperties": false,
            "required": ["id", "title", "explanation"],
            "properties": {
                "id": { "type": "string", "minLength": 1, "maxLength": 100 },
                "path": { "type": "string", "minLength": 1 },
                "parentId": { "type": "string", "minLength": 1, "maxLength": 100 },
                "role": { "enum": ["chapter", "entry", "core", "data", "wiring", "guard", "test", "context"] },
                "startLine": { "type": "integer", "minimum": 1 },
                "endLine": { "type": "integer", "minimum": 1 },
                "title": { "type": "string", "minLength": 1, "maxLength": 200 },
                "transition": { "type": "string", "minLength": 1, "maxLength": 500 },
                "visual": step_visual_schema(),
                "explanation": { "type": "string", "minLength": 1, "maxLength": 10000 },
                "flowAfter": {
                    "type": "array",
                    "items": { "type": "string", "minLength": 1 },
                    "uniqueItems": true
                },
                "symbol": { "type": "string", "minLength": 1 },
                "insertAfter": { "type": "string", "minLength": 1, "maxLength": 100, "description": "Optional existing step id after which to insert this new step." }
            }
        }
    })
}

fn overview_schema() -> Value {
    json!({
        "type": "object",
        "additionalProperties": false,
        "required": ["problem", "design"],
        "description": "Structured top-down architecture overview shown before stepping into code blocks.",
        "properties": {
            "problem": { "type": "string", "minLength": 1, "maxLength": 4000, "description": "One plain-language sentence describing the concrete problem or requirement solved (avoid stacking private code identifiers)." },
            "design": { "type": "string", "minLength": 1, "maxLength": 10000, "description": "2-4 short plain-language bullet lines (- **Topic**: what changed and why) instead of a dense paragraph or jargon-heavy run-on sentence." },
            "takeaways": {
                "type": "array",
                "maxItems": 20,
                "items": { "type": "string", "minLength": 1, "maxLength": 500 },
                "description": "Key invariants, risks, or review focus points."
            },
            "diagram": {
                "type": "object",
                "additionalProperties": false,
                "required": ["nodes", "edges"],
                "description": "High-level component/flow graph rendered interactively on the overview page.",
                "properties": {
                    "nodes": {
                        "type": "array",
                        "minItems": 1,
                        "maxItems": 30,
                        "items": {
                            "type": "object",
                            "additionalProperties": false,
                            "required": ["id", "label"],
                            "properties": {
                                "id": { "type": "string", "minLength": 1, "maxLength": 100 },
                                "label": { "type": "string", "minLength": 1, "maxLength": 120 },
                                "detail": { "type": "string", "minLength": 1, "maxLength": 300 },
                                "stepId": { "type": "string", "minLength": 1, "maxLength": 100, "description": "Optional chapter or step id opened when clicking this diagram node." }
                            }
                        }
                    },
                    "edges": {
                        "type": "array",
                        "maxItems": 60,
                        "items": {
                            "type": "object",
                            "additionalProperties": false,
                            "required": ["from", "to"],
                            "properties": {
                                "from": { "type": "string", "minLength": 1, "maxLength": 100 },
                                "to": { "type": "string", "minLength": 1, "maxLength": 100 },
                                "label": { "type": "string", "minLength": 1, "maxLength": 100 }
                            }
                        }
                    }
                }
            }
        }
    })
}

/// The step array all publication tools accept.
fn steps_schema() -> Value {
    json!({
        "type": "array",
        "minItems": 1,
        "maxItems": 500,
        "items": {
            "type": "object",
            "additionalProperties": false,
            "required": ["id", "title", "explanation"],
            "properties": {
                "id": { "type": "string", "minLength": 1, "maxLength": 100 },
                "path": { "type": "string", "minLength": 1, "description": "Workspace-relative path. Omit together with startLine/endLine for a conceptual chapter parent that groups child steps." },
                "parentId": { "type": "string", "minLength": 1, "maxLength": 100, "description": "The chapter or parent step this one details. Omit at the top level." },
                "role": { "enum": ["chapter", "entry", "core", "data", "wiring", "guard", "test", "context"], "description": "Narrative role of this block in the overall design." },
                "startLine": { "type": "integer", "minimum": 1, "description": "Required for leaf steps. May be omitted on a parent step." },
                "endLine": { "type": "integer", "minimum": 1 },
                "title": { "type": "string", "minLength": 1, "maxLength": 200, "description": "Plain action-oriented title describing what this step does or prevents, not a raw symbol/jargon label." },
                "transition": {
                    "type": "string",
                    "minLength": 1,
                    "maxLength": 500,
                    "description": "One concise sentence explaining how execution or data flows from the previous step or caller into this block (include clickable path:line citations when referencing a caller)."
                },
                "visual": step_visual_schema(),
                "explanation": { "type": "string", "minLength": 1, "maxLength": 10000 },
                "flowAfter": {
                    "type": "array",
                    "items": { "type": "string", "minLength": 1 },
                    "uniqueItems": true,
                    "description": "Sibling steps that must be understood before this one. A predecessor must have the same parent."
                },
                "symbol": { "type": "string", "minLength": 1 }
            }
        }
    })
}

fn step_visual_schema() -> Value {
    json!({
        "description": "Optional compact diagram for a genuinely complex step (typically 20-40% of core steps; omit whenever concise prose is clearer). Choose pipeline (3-6 stages), branches (2-5 cases), layout (2-8 blocks/layers), or sequence (2-3 actors, 2-6 messages). When present, keep explanation to 1-2 crisp sentences focused on why rather than repeating the diagram.",
        "oneOf": [
            pipeline_visual_schema(),
            branches_visual_schema(),
            layout_visual_schema(),
            sequence_visual_schema()
        ]
    })
}

fn pipeline_visual_schema() -> Value {
    json!({
        "type": "object",
        "additionalProperties": false,
        "required": ["kind", "stages"],
        "properties": {
            "kind": { "const": "pipeline" },
            "title": { "type": "string", "minLength": 1, "maxLength": 120 },
            "stages": {
                "type": "array",
                "minItems": 3,
                "maxItems": 6,
                "items": {
                    "type": "object",
                    "additionalProperties": false,
                    "required": ["label"],
                    "properties": {
                        "label": { "type": "string", "minLength": 1, "maxLength": 80 },
                        "detail": { "type": "string", "minLength": 1, "maxLength": 160 },
                        "edgeLabel": { "type": "string", "minLength": 1, "maxLength": 40 },
                        "highlight": { "type": "boolean" }
                    }
                }
            }
        }
    })
}

fn branches_visual_schema() -> Value {
    json!({
        "type": "object",
        "additionalProperties": false,
        "required": ["kind", "condition", "cases"],
        "properties": {
            "kind": { "const": "branches" },
            "title": { "type": "string", "minLength": 1, "maxLength": 120 },
            "condition": { "type": "string", "minLength": 1, "maxLength": 160 },
            "cases": {
                "type": "array",
                "minItems": 2,
                "maxItems": 5,
                "items": {
                    "type": "object",
                    "additionalProperties": false,
                    "required": ["when", "outcome"],
                    "properties": {
                        "when": { "type": "string", "minLength": 1, "maxLength": 120 },
                        "outcome": { "type": "string", "minLength": 1, "maxLength": 200 },
                        "tone": { "enum": ["normal", "ok", "warn", "error"] },
                        "highlight": { "type": "boolean" }
                    }
                }
            }
        }
    })
}

fn layout_visual_schema() -> Value {
    json!({
        "type": "object",
        "additionalProperties": false,
        "required": ["kind", "blocks"],
        "properties": {
            "kind": { "const": "layout" },
            "title": { "type": "string", "minLength": 1, "maxLength": 120 },
            "direction": { "enum": ["horizontal", "vertical"] },
            "blocks": {
                "type": "array",
                "minItems": 2,
                "maxItems": 8,
                "items": {
                    "type": "object",
                    "additionalProperties": false,
                    "required": ["label"],
                    "properties": {
                        "label": { "type": "string", "minLength": 1, "maxLength": 80 },
                        "detail": { "type": "string", "minLength": 1, "maxLength": 160 },
                        "weight": { "type": "integer", "minimum": 1, "maximum": 12 },
                        "highlight": { "type": "boolean" }
                    }
                }
            }
        }
    })
}

fn sequence_visual_schema() -> Value {
    json!({
        "type": "object",
        "additionalProperties": false,
        "required": ["kind", "actors", "messages"],
        "properties": {
            "kind": { "const": "sequence" },
            "title": { "type": "string", "minLength": 1, "maxLength": 120 },
            "actors": {
                "type": "array",
                "minItems": 2,
                "maxItems": 3,
                "uniqueItems": true,
                "items": { "type": "string", "minLength": 1, "maxLength": 60 }
            },
            "messages": {
                "type": "array",
                "minItems": 2,
                "maxItems": 6,
                "items": {
                    "type": "object",
                    "additionalProperties": false,
                    "required": ["from", "to", "label"],
                    "properties": {
                        "from": { "type": "string", "minLength": 1, "maxLength": 60 },
                        "to": { "type": "string", "minLength": 1, "maxLength": 60 },
                        "label": { "type": "string", "minLength": 1, "maxLength": 100 },
                        "kind": { "enum": ["call", "reply", "async"] },
                        "highlight": { "type": "boolean" }
                    }
                }
            }
        }
    })
}

fn task_tool(name: &str, title: &str, description: &str) -> Value {
    json!({
        "name": name,
        "title": title,
        "description": description,
        "inputSchema": {
            "type": "object",
            "additionalProperties": false,
            "required": ["taskId"],
            "properties": { "taskId": { "type": "string", "minLength": 1 } }
        }
    })
}

fn rpc_error(identifier: &Value, code: i32, message: &str) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": identifier,
        "error": { "code": code, "message": message }
    })
}

fn tool_error(message: &str) -> Value {
    json!({
        "content": [{ "type": "text", "text": message }],
        "isError": true
    })
}

fn write_message(writer: &mut impl Write, message: &Value) -> Result<()> {
    let serialized = serde_json::to_string(message)?;
    writeln!(writer, "{serialized}").map_err(|error| CodeWalkError::io("stdout", error))?;
    writer
        .flush()
        .map_err(|error| CodeWalkError::io("stdout", error))
}

#[cfg(test)]
mod tests {
    use super::handle_request;
    use crate::{CodeWalkService, storage::Storage};
    use serde_json::json;
    use tempfile::tempdir;

    #[test]
    fn lists_every_public_tool() {
        let workspace = tempdir().unwrap();
        let state = tempdir().unwrap();
        let service = CodeWalkService::new(
            workspace.path(),
            Storage::new(state.path().to_owned()).unwrap(),
        )
        .unwrap();
        let response = handle_request(
            &service,
            &json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/list" }),
        )
        .unwrap();
        let names: Vec<&str> = response["result"]["tools"]
            .as_array()
            .unwrap()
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
    }

    #[test]
    fn describes_publish_explanation_in_the_words_a_user_would_use() {
        let workspace = tempdir().unwrap();
        let state = tempdir().unwrap();
        let service = CodeWalkService::new(
            workspace.path(),
            Storage::new(state.path().to_owned()).unwrap(),
        )
        .unwrap();
        let response = handle_request(
            &service,
            &json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/list" }),
        )
        .unwrap();
        let description = response["result"]["tools"]
            .as_array()
            .unwrap()
            .iter()
            .find(|tool| tool["name"] == "publish_explanation")
            .and_then(|tool| tool["description"].as_str())
            .unwrap()
            .to_lowercase();
        for trigger in [
            "analyze",
            "explain",
            "trace",
            "walk through",
            "how something works",
        ] {
            assert!(
                description.contains(trigger),
                "the description must mention {trigger}"
            );
        }
    }

    #[test]
    fn manual_instructions_stay_compact_and_forbid_unrequested_baselines() {
        let text = super::instructions(crate::settings::Trigger::Manual);
        assert!(text.contains("on-demand mode"));
        assert!(text.contains("unless the user explicitly asks"));
        assert!(text.contains("inspect_branch_diff"));
        assert!(text.contains("publish_branch_walkthrough"));
        assert!(text.contains("publish_explanation"));
        assert!(text.len() < 600, "manual instructions should stay compact");
    }

    #[test]
    fn automatic_instructions_cover_change_branch_and_explanation_paths() {
        let text = super::instructions(crate::settings::Trigger::Auto);
        assert!(text.contains("Immediately before the first file mutation"));
        assert!(text.contains("publish_walkthrough"));
        assert!(text.contains("publish_branch_walkthrough"));
        assert!(text.contains("publish_explanation"));
        assert!(text.contains("parentId"));
    }

    #[test]
    fn returns_tool_failures_as_mcp_error_content() {
        let workspace = tempdir().unwrap();
        let state = tempdir().unwrap();
        let service = CodeWalkService::new(
            workspace.path(),
            Storage::new(state.path().to_owned()).unwrap(),
        )
        .unwrap();
        let response = handle_request(
            &service,
            &json!({
                "jsonrpc": "2.0",
                "id": 2,
                "method": "tools/call",
                "params": { "name": "get_status", "arguments": {} }
            }),
        )
        .unwrap();
        assert_eq!(response["result"]["isError"], true);
        assert!(response["result"]["content"][0]["text"].is_string());
    }

    #[test]
    fn advertises_antigravity_agent_kind_in_tool_schemas() {
        let workspace = tempdir().unwrap();
        let state = tempdir().unwrap();
        let service = CodeWalkService::new(
            workspace.path(),
            Storage::new(state.path().to_owned()).unwrap(),
        )
        .unwrap();
        let response = handle_request(
            &service,
            &json!({ "jsonrpc": "2.0", "id": 3, "method": "tools/list" }),
        )
        .unwrap();
        let tools = response["result"]["tools"].as_array().unwrap();
        for tool_name in [
            "begin_task",
            "publish_walkthrough",
            "publish_explanation",
            "publish_branch_walkthrough",
            "update_walkthrough",
        ] {
            let tool = tools
                .iter()
                .find(|entry| entry["name"] == tool_name)
                .expect("expected tool definition");
            let values: Vec<&str> = tool["inputSchema"]["properties"]["agent"]["enum"]
                .as_array()
                .unwrap()
                .iter()
                .filter_map(serde_json::Value::as_str)
                .collect();
            assert!(
                values.contains(&"antigravity"),
                "{tool_name} must accept agent kind antigravity"
            );
        }
    }

    #[test]
    fn parses_semver_and_discovers_only_newer_confined_companions() {
        assert!(super::parse_semver("0.10.5") > super::parse_semver("0.10.4"));
        assert!(super::parse_semver("0.10.4") > super::parse_semver("0.10.4-rc.1"));
        assert!(super::parse_semver("1.0.0") > super::parse_semver("0.99.9"));
        assert!(super::parse_semver("not-a-version").is_none());

        let state = tempdir().unwrap();
        let outside = tempdir().unwrap();
        let outside_bin = outside.path().join("evil-bin");
        std::fs::write(&outside_bin, "x").unwrap();

        let bin_dir = state.path().join("bin").join("99.0.0");
        std::fs::create_dir_all(&bin_dir).unwrap();
        let newer_bin = bin_dir.join("agent-codewalk-mcp");
        std::fs::write(&newer_bin, "x").unwrap();

        // Missing manifest returns None
        assert!(super::discover_newer_companion(state.path(), "0.10.4").is_none());

        // Equal or older version returns None
        std::fs::write(
            state.path().join("installation.json"),
            json!({
                "product": "agent-codewalk",
                "version": "0.10.4",
                "companionPath": newer_bin.to_string_lossy()
            })
            .to_string(),
        )
        .unwrap();
        assert!(super::discover_newer_companion(state.path(), "0.10.4").is_none());

        // Path escaping storage_root/bin is rejected even with higher version
        std::fs::write(
            state.path().join("installation.json"),
            json!({
                "product": "agent-codewalk",
                "version": "99.0.0",
                "companionPath": outside_bin.to_string_lossy()
            })
            .to_string(),
        )
        .unwrap();
        assert!(super::discover_newer_companion(state.path(), "0.10.4").is_none());

        // Wrong product name is rejected
        std::fs::write(
            state.path().join("installation.json"),
            json!({
                "product": "someone-else",
                "version": "99.0.0",
                "companionPath": newer_bin.to_string_lossy()
            })
            .to_string(),
        )
        .unwrap();
        assert!(super::discover_newer_companion(state.path(), "0.10.4").is_none());

        // Strictly newer binary inside storage_root/bin is discovered
        std::fs::write(
            state.path().join("installation.json"),
            json!({
                "product": "agent-codewalk",
                "version": "99.0.0",
                "companionPath": newer_bin.to_string_lossy()
            })
            .to_string(),
        )
        .unwrap();
        let found = super::discover_newer_companion(state.path(), "0.10.4").unwrap();
        assert_eq!(found.version, "99.0.0");
        assert_eq!(found.path, std::fs::canonicalize(&newer_bin).unwrap());
    }
}
