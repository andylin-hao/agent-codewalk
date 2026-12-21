use std::path::Path;

use serde::{Deserialize, Serialize};

const TRIGGER_ENVIRONMENT_VARIABLE: &str = "AGENT_CODEWALK_TRIGGER";
const SETTINGS_FILE: &str = "settings.json";

/// When an agent should produce a walkthrough.
#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Trigger {
    /// Publish only when the user asks for a walkthrough or invokes it from the editor.
    #[default]
    Manual,
    /// Record a baseline before the first edit and publish once the work is verified.
    Auto,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
struct Settings {
    trigger: Trigger,
}

/// Reads the configured trigger, defaulting to manual (on-demand) so normal coding
/// sessions do not spend tokens recording baselines the user never asked for.
///
/// The editor writes this file, but the companion is started by the agent rather than by
/// the editor, so the value is read from disk on each use instead of being passed in.
/// The prompt reminder and the stop hook are separate processes and therefore see a
/// change immediately; server instructions are sent once per agent session and see it on
/// the next one.
///
/// @param root The companion's data directory.
#[must_use]
pub fn trigger(root: &Path) -> Trigger {
    if let Some(value) = std::env::var_os(TRIGGER_ENVIRONMENT_VARIABLE) {
        return match value.to_string_lossy().trim().to_ascii_lowercase().as_str() {
            "auto" => Trigger::Auto,
            _ => Trigger::Manual,
        };
    }
    std::fs::read(root.join(SETTINGS_FILE))
        .ok()
        .and_then(|bytes| serde_json::from_slice::<Settings>(&bytes).ok())
        .unwrap_or_default()
        .trigger
}

#[cfg(test)]
mod tests {
    use super::{Trigger, trigger};
    use tempfile::tempdir;

    #[test]
    fn defaults_to_manual_without_a_settings_file() {
        assert_eq!(trigger(tempdir().unwrap().path()), Trigger::Manual);
    }

    #[test]
    fn reads_the_configured_trigger() {
        let root = tempdir().unwrap();
        std::fs::write(root.path().join("settings.json"), r#"{"trigger":"auto"}"#).unwrap();
        assert_eq!(trigger(root.path()), Trigger::Auto);
    }

    #[test]
    fn falls_back_to_manual_on_unreadable_settings() {
        let root = tempdir().unwrap();
        std::fs::write(root.path().join("settings.json"), "{ not json").unwrap();
        assert_eq!(trigger(root.path()), Trigger::Manual);
    }

    #[test]
    fn ignores_an_unrecognized_trigger() {
        let root = tempdir().unwrap();
        std::fs::write(root.path().join("settings.json"), r#"{"trigger":"later"}"#).unwrap();
        assert_eq!(trigger(root.path()), Trigger::Manual);
    }
}
