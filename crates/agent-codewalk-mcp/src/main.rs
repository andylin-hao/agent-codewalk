use std::{io::Read, process::ExitCode};

use agent_codewalk_mcp::{
    CodeWalkService, mcp,
    settings::{self, Trigger},
};

fn main() -> ExitCode {
    let arguments: Vec<String> = std::env::args().collect();
    if arguments.iter().any(|argument| argument == "--version") {
        println!("{}", env!("CARGO_PKG_VERSION"));
        return ExitCode::SUCCESS;
    }

    if arguments
        .iter()
        .any(|argument| argument == "--hook-reminder")
    {
        return hook_reminder();
    }
    if arguments
        .iter()
        .any(|argument| argument == "--prompt-reminder")
    {
        return prompt_reminder();
    }

    match CodeWalkService::from_environment().and_then(|service| mcp::serve(&service)) {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("agent-codewalk-mcp: {error}");
            ExitCode::FAILURE
        }
    }
}

/// Reminds the agent about the automatic workflow when enabled.
///
/// Under the default manual trigger this emits nothing at all so everyday coding prompts
/// carry zero extra token overhead.
fn prompt_reminder() -> ExitCode {
    let automatic = CodeWalkService::from_environment()
        .is_ok_and(|service| settings::trigger(service.storage_root()) == Trigger::Auto);
    if automatic {
        println!(
            "Use the agent-codewalk skill. If this task will change files, call begin_task immediately before the first mutation and publish_walkthrough after verification. If it explains a branch diff, call inspect_branch_diff and publish_branch_walkthrough. If it explains unchanged code, call publish_explanation."
        );
    }
    ExitCode::SUCCESS
}

fn hook_reminder() -> ExitCode {
    let mut input = String::new();
    if let Err(error) = std::io::stdin().read_to_string(&mut input) {
        eprintln!("agent-codewalk-mcp: cannot read hook input: {error}");
        return ExitCode::FAILURE;
    }
    let already_active = serde_json::from_str::<serde_json::Value>(&input)
        .ok()
        .and_then(|value| {
            value
                .get("stop_hook_active")
                .and_then(serde_json::Value::as_bool)
        })
        .unwrap_or(false);
    if already_active {
        println!("{{}}");
        return ExitCode::SUCCESS;
    }
    // A manual trigger never forces publication at the end of a turn.
    match CodeWalkService::from_environment().and_then(|service| {
        if settings::trigger(service.storage_root()) == Trigger::Manual {
            return Ok(0);
        }
        service.pending_task_count()
    }) {
        Ok(0) => println!("{{}}"),
        Ok(count) => {
            let reason = format!(
                "Agent CodeWalk has {count} unpublished task baseline(s). If this task changed code, call publish_walkthrough and cover every changed hunk. If it made no changes, call abort_task."
            );
            println!(
                "{}",
                serde_json::json!({ "decision": "block", "reason": reason })
            );
        }
        Err(error) => {
            eprintln!("agent-codewalk-mcp: cannot inspect pending tasks: {error}");
            return ExitCode::FAILURE;
        }
    }
    ExitCode::SUCCESS
}
