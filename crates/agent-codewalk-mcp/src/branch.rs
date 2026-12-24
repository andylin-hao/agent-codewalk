use std::{
    collections::BTreeSet,
    fmt::Write as _,
    path::{Path, PathBuf},
};

use similar::{ChangeTag, TextDiff};

use crate::{
    CodeWalkError, Result,
    baseline::{
        add_nul_paths, diff_hunks, git_bytes, git_output, is_generated_file,
        normalize_line_endings, read_text_candidate, repository_path, resolve_workspace_path,
    },
    model::{
        BranchCommit, BranchFileSummary, BranchScope, ChangeKind, DiffResult, ExcludedChange,
        FileCategory, HunkDetail,
    },
};

const MAX_BRANCH_COMMITS: usize = 100;
const MAX_TEXT_FILE_SIZE: usize = 1024 * 1024;
const MAX_TOTAL_DIFF_PREVIEW_CHARS: usize = 16_000;
const MAX_FILE_DIFF_PREVIEW_CHARS: usize = 4_500;
const MAX_PREVIEW_LINE_CHARS: usize = 240;

/// Controls whether compact line-numbered diff previews are attached to file summaries.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum DiffPreviewMode {
    None,
    SourceOnly,
    All,
}

/// Authoritative diff data computed between the branch merge base and current target.
#[derive(Debug)]
pub(crate) struct BranchDiffData {
    pub scope: BranchScope,
    pub files: Vec<BranchFileSummary>,
    pub diff: DiffResult,
    pub renamed: BTreeSet<String>,
}

/// Authoritative commit delta computed between a previously published walkthrough commit
/// and the current repository `HEAD` (plus optional working-tree edits).
#[derive(Debug)]
pub(crate) struct CommitDeltaData {
    pub branch: String,
    pub previous_head_commit: String,
    pub head_commit: String,
    pub rebased: bool,
    pub commits: Vec<BranchCommit>,
    pub files: Vec<BranchFileSummary>,
    pub diff: DiffResult,
}

/// Returns the current Git `HEAD` commit SHA when inside a Git repository with commits.
pub(crate) fn current_head_commit(workspace_root: &Path) -> Option<String> {
    git_output(workspace_root, &["rev-parse", "HEAD"])
        .ok()
        .map(|output| output.trim().to_owned())
        .filter(|sha| !sha.is_empty())
}

/// Computes the incremental diff between `previous_head` and the current `HEAD` (or live
/// working tree when `include_working_tree` is true).
///
/// Handles both fast-forward commits and amended/rebased history safely.
///
/// # Errors
///
/// Returns an error if the workspace is not a Git repository, `previous_head` is invalid or
/// no longer exists in Git, or Git diff inspection fails.
pub(crate) fn calculate_commit_delta(
    workspace_root: &Path,
    previous_head: &str,
    include_working_tree: bool,
    preview_mode: DiffPreviewMode,
) -> Result<CommitDeltaData> {
    validate_git_ref(previous_head)?;
    let git_root = git_output(workspace_root, &["rev-parse", "--show-toplevel"])
        .map(|output| PathBuf::from(output.trim()))
        .map_err(|_| {
            CodeWalkError::InvalidRequest(
                "incremental walkthrough updates require a Git repository".to_owned(),
            )
        })?;
    let head_commit = git_output(workspace_root, &["rev-parse", "HEAD"])
        .map(|output| output.trim().to_owned())
        .map_err(|_| {
            CodeWalkError::InvalidRequest(
                "the Git repository has no commits yet; commit at least once to update".to_owned(),
            )
        })?;
    let resolved_previous = git_output(
        workspace_root,
        &[
            "rev-parse",
            "--verify",
            "--quiet",
            &format!("{previous_head}^{{commit}}"),
        ],
    )
    .map(|output| output.trim().to_owned())
    .map_err(|_| {
        CodeWalkError::InvalidRequest(format!(
            "recorded commit `{previous_head}` is no longer present in this repository; publish a fresh walkthrough instead"
        ))
    })?;
    let branch = git_output(workspace_root, &["rev-parse", "--abbrev-ref", "HEAD"])
        .map_or_else(|_| "HEAD".to_owned(), |output| output.trim().to_owned());

    let is_ancestor = resolved_previous == head_commit
        || git_output(
            workspace_root,
            &[
                "merge-base",
                "--is-ancestor",
                &resolved_previous,
                &head_commit,
            ],
        )
        .is_ok();
    let rebased = !is_ancestor;
    let commits = if resolved_previous == head_commit {
        Vec::new()
    } else if is_ancestor {
        collect_commits(workspace_root, &resolved_previous, &head_commit)
    } else if let Ok(common) = git_output(
        workspace_root,
        &["merge-base", &resolved_previous, &head_commit],
    ) {
        collect_commits(workspace_root, common.trim(), &head_commit)
    } else {
        Vec::new()
    };

    let renamed = detect_branch_renames(
        workspace_root,
        &resolved_previous,
        &head_commit,
        include_working_tree,
    );
    let changed_paths = collect_branch_paths(
        workspace_root,
        &resolved_previous,
        &head_commit,
        include_working_tree,
    )?;
    let collected = collect_file_diffs(
        &BranchContext {
            workspace_root,
            git_root: &git_root,
            merge_base: &resolved_previous,
            head_commit: &head_commit,
            include_working_tree,
            renamed: &renamed,
        },
        changed_paths,
        preview_mode,
    )?;

    Ok(CommitDeltaData {
        branch,
        previous_head_commit: resolved_previous,
        head_commit,
        rebased,
        commits,
        files: collected.files,
        diff: collected.diff,
    })
}

/// Computes the Git diff for the current branch relative to its merge base.
///
/// # Errors
///
/// Returns an error if the workspace is not a Git repository, has no `HEAD`, the
/// requested `base_ref` is invalid or missing, or Git commands fail.
pub(crate) fn calculate_branch_diff(
    workspace_root: &Path,
    requested_base_ref: Option<&str>,
    include_working_tree: bool,
    preview_mode: DiffPreviewMode,
) -> Result<BranchDiffData> {
    let git_root = git_output(workspace_root, &["rev-parse", "--show-toplevel"])
        .map(|output| PathBuf::from(output.trim()))
        .map_err(|_| {
            CodeWalkError::InvalidRequest(
                "branch diff walkthroughs require a Git repository".to_owned(),
            )
        })?;
    let head_commit = git_output(workspace_root, &["rev-parse", "HEAD"])
        .map(|output| output.trim().to_owned())
        .map_err(|_| {
            CodeWalkError::InvalidRequest(
                "the Git repository has no commits yet; commit at least once to compare a branch"
                    .to_owned(),
            )
        })?;
    let branch = git_output(workspace_root, &["rev-parse", "--abbrev-ref", "HEAD"])
        .map_or_else(|_| "HEAD".to_owned(), |output| output.trim().to_owned());

    let base_ref = match requested_base_ref {
        Some(value) => {
            validate_git_ref(value)?;
            ensure_ref_exists(workspace_root, value)?;
            value.to_owned()
        }
        None => detect_default_base_ref(workspace_root, &branch),
    };

    let merge_base = git_output(workspace_root, &["merge-base", &base_ref, "HEAD"])
        .map(|output| output.trim().to_owned())
        .map_err(|error| {
            CodeWalkError::InvalidRequest(format!(
                "cannot find a common ancestor between {base_ref} and HEAD: {error}"
            ))
        })?;

    let commits = collect_commits(workspace_root, &merge_base, &head_commit);
    let renamed = detect_branch_renames(
        workspace_root,
        &merge_base,
        &head_commit,
        include_working_tree,
    );
    let changed_paths = collect_branch_paths(
        workspace_root,
        &merge_base,
        &head_commit,
        include_working_tree,
    )?;

    let collected = collect_file_diffs(
        &BranchContext {
            workspace_root,
            git_root: &git_root,
            merge_base: &merge_base,
            head_commit: &head_commit,
            include_working_tree,
            renamed: &renamed,
        },
        changed_paths,
        preview_mode,
    )?;

    let changed_file_count = u32::try_from(collected.files.len()).unwrap_or(u32::MAX);
    let scope = BranchScope {
        branch,
        base_ref,
        merge_base,
        head_commit,
        include_working_tree,
        commits,
        changed_file_count,
        additions: collected.total_additions,
        deletions: collected.total_deletions,
    };

    Ok(BranchDiffData {
        scope,
        files: collected.files,
        diff: collected.diff,
        renamed,
    })
}

struct BranchContext<'a> {
    workspace_root: &'a Path,
    git_root: &'a Path,
    merge_base: &'a str,
    head_commit: &'a str,
    include_working_tree: bool,
    renamed: &'a BTreeSet<String>,
}

struct CollectedDiffs {
    files: Vec<BranchFileSummary>,
    diff: DiffResult,
    total_additions: u32,
    total_deletions: u32,
}

struct PendingFileDiff {
    summary: BranchFileSummary,
    old_text: String,
    new_text: String,
}

fn collect_file_diffs(
    context: &BranchContext<'_>,
    changed_paths: BTreeSet<String>,
    preview_mode: DiffPreviewMode,
) -> Result<CollectedDiffs> {
    let mut details: Vec<HunkDetail> = Vec::new();
    let mut excluded: Vec<ExcludedChange> = Vec::new();
    let mut pending: Vec<PendingFileDiff> = Vec::new();
    let mut total_additions: u32 = 0;
    let mut total_deletions: u32 = 0;

    for relative_path in changed_paths {
        let absolute_path = resolve_workspace_path(context.workspace_root, &relative_path)?;
        if let Some(reason) = branch_excluded_reason(
            context.workspace_root,
            context.git_root,
            context.merge_base,
            &relative_path,
            &absolute_path,
        ) {
            excluded.push(ExcludedChange {
                path: relative_path,
                reason,
            });
            continue;
        }

        let old_bytes = read_commit_file(
            context.workspace_root,
            context.git_root,
            context.merge_base,
            &relative_path,
        );
        let new_bytes =
            match read_target_bytes(context, &relative_path, &absolute_path, &mut excluded) {
                TargetBytes::Excluded => continue,
                TargetBytes::Absent => None,
                TargetBytes::Present(bytes) => Some(bytes),
            };

        let Some(old_text) =
            validate_text_bytes(&relative_path, old_bytes.as_deref(), &mut excluded)
        else {
            continue;
        };
        let Some(new_text) =
            validate_text_bytes(&relative_path, new_bytes.as_deref(), &mut excluded)
        else {
            continue;
        };
        if old_text == new_text {
            continue;
        }
        let file_details = diff_hunks(&relative_path, &old_text, &new_text);
        if file_details.is_empty() {
            continue;
        }
        let (additions, deletions) = count_line_changes(&old_text, &new_text);
        let status = infer_file_status(
            old_bytes.is_some(),
            new_bytes.is_some(),
            context.renamed.contains(&relative_path),
        );
        let hunks = file_details
            .iter()
            .map(|detail| detail.hunk.clone())
            .collect();
        let category = classify_file_path(&relative_path);
        total_additions = total_additions.saturating_add(additions);
        total_deletions = total_deletions.saturating_add(deletions);
        pending.push(PendingFileDiff {
            summary: BranchFileSummary {
                path: relative_path,
                category,
                status,
                additions,
                deletions,
                hunks,
                diff_preview: None,
            },
            old_text,
            new_text,
        });
        details.extend(file_details);
    }

    pending.sort_by(|left, right| {
        (left.summary.category, &left.summary.path)
            .cmp(&(right.summary.category, &right.summary.path))
    });
    let files = attach_diff_previews(pending, preview_mode);

    details.sort_by(|left, right| {
        (&left.hunk.path, left.hunk.start_line, left.hunk.end_line).cmp(&(
            &right.hunk.path,
            right.hunk.start_line,
            right.hunk.end_line,
        ))
    });
    excluded.sort_by(|left, right| left.path.cmp(&right.path));
    excluded.dedup_by(|left, right| left.path == right.path && left.reason == right.reason);

    Ok(CollectedDiffs {
        files,
        diff: DiffResult { details, excluded },
        total_additions,
        total_deletions,
    })
}

fn attach_diff_previews(
    pending: Vec<PendingFileDiff>,
    preview_mode: DiffPreviewMode,
) -> Vec<BranchFileSummary> {
    if preview_mode == DiffPreviewMode::None {
        return pending.into_iter().map(|entry| entry.summary).collect();
    }
    let has_non_test = pending
        .iter()
        .any(|entry| entry.summary.category != FileCategory::Test);
    let mut remaining_budget = MAX_TOTAL_DIFF_PREVIEW_CHARS;
    let mut files = Vec::with_capacity(pending.len());
    for mut entry in pending {
        let include_file = match preview_mode {
            DiffPreviewMode::None => false,
            DiffPreviewMode::All => true,
            DiffPreviewMode::SourceOnly => {
                entry.summary.category != FileCategory::Test || !has_non_test
            }
        };
        if include_file && remaining_budget > 200 {
            let cap = remaining_budget.min(MAX_FILE_DIFF_PREVIEW_CHARS);
            let preview = build_numbered_diff_preview(&entry.old_text, &entry.new_text, cap);
            if !preview.is_empty() {
                remaining_budget = remaining_budget.saturating_sub(preview.len());
                entry.summary.diff_preview = Some(preview);
            }
        }
        files.push(entry.summary);
    }
    files
}

/// Classifies a workspace-relative path so walkthrough agents prioritize production source
/// and skip reading test suites by default.
#[must_use]
pub(crate) fn classify_file_path(relative_path: &str) -> FileCategory {
    let normalized = relative_path.replace('\\', "/").to_ascii_lowercase();
    let segments: Vec<&str> = normalized
        .split('/')
        .filter(|segment| !segment.is_empty())
        .collect();
    let Some(&file_name) = segments.last() else {
        return FileCategory::Source;
    };
    let dir_segments = &segments[..segments.len().saturating_sub(1)];

    if is_test_path(dir_segments, file_name) {
        return FileCategory::Test;
    }
    if is_docs_path(dir_segments, file_name) {
        return FileCategory::Docs;
    }
    if is_config_path(dir_segments, file_name) {
        return FileCategory::Config;
    }
    FileCategory::Source
}

fn is_test_path(dir_segments: &[&str], file_name: &str) -> bool {
    const TEST_DIRS: &[&str] = &[
        "test",
        "tests",
        "__tests__",
        "spec",
        "specs",
        "fixtures",
        "__fixtures__",
        "__mocks__",
        "testdata",
        "snapshots",
        "__snapshots__",
        "benches",
        "benchmarks",
        "e2e",
        "integration_tests",
    ];
    if dir_segments
        .iter()
        .any(|segment| TEST_DIRS.contains(segment))
    {
        return true;
    }
    if file_name == "conftest.py"
        || file_name.starts_with("test_")
        || file_name.contains(".test.")
        || file_name.contains(".spec.")
        || file_name.contains(".stories.")
        || file_name.contains(".bench.")
        || file_name.contains("_test.")
        || file_name.contains("_spec.")
        || file_name.contains("_bench.")
        || file_name.contains("_unittest.")
    {
        return true;
    }
    matches!(
        file_name.rsplit_once('.'),
        Some((stem, ext))
            if matches!(ext, "java" | "kt" | "cs" | "swift" | "cpp" | "cc" | "cxx" | "go" | "py")
                && (stem.ends_with("test") || stem.ends_with("tests") || stem.ends_with("spec"))
    )
}

fn is_docs_path(dir_segments: &[&str], file_name: &str) -> bool {
    if dir_segments
        .iter()
        .any(|segment| matches!(*segment, "docs" | "doc" | "documentation"))
    {
        return true;
    }
    if file_name.starts_with("readme")
        || file_name.starts_with("changelog")
        || file_name.starts_with("license")
        || file_name.starts_with("contributing")
    {
        return true;
    }
    matches!(
        file_name.rsplit_once('.'),
        Some((_, "md" | "mdx" | "rst" | "txt" | "adoc"))
    )
}

fn is_config_path(dir_segments: &[&str], file_name: &str) -> bool {
    if dir_segments
        .iter()
        .any(|segment| matches!(*segment, ".github" | ".vscode" | ".circleci" | ".gitlab"))
    {
        return true;
    }
    if matches!(
        file_name,
        "makefile"
            | "cmakelists.txt"
            | "dockerfile"
            | ".gitignore"
            | ".gitattributes"
            | ".editorconfig"
            | ".npmrc"
            | ".nvmrc"
            | "procfile"
    ) || file_name.starts_with(".env")
        || file_name.starts_with("dockerfile.")
    {
        return true;
    }
    matches!(
        file_name.rsplit_once('.'),
        Some((
            _,
            "json"
                | "jsonc"
                | "yaml"
                | "yml"
                | "toml"
                | "ini"
                | "cfg"
                | "conf"
                | "xml"
                | "properties"
                | "lock"
        ))
    )
}

/// Formats a compact, 1-based new-file line-numbered diff preview capped at `max_chars`.
#[must_use]
pub(crate) fn build_numbered_diff_preview(old: &str, new: &str, max_chars: usize) -> String {
    let old_norm = normalize_line_endings(old);
    let new_norm = normalize_line_endings(new);
    let diff = TextDiff::from_lines(old_norm.as_ref(), new_norm.as_ref());
    let mut out = String::new();
    let mut truncated = false;

    for group in diff.grouped_ops(2) {
        let Some(first) = group.first() else {
            continue;
        };
        let Some(last) = group.last() else {
            continue;
        };
        let start = first.new_range().start + 1;
        let end = last.new_range().end.max(start);
        let header = format!("@@ L{start}..L{end} @@\n");
        if out.len() + header.len() > max_chars {
            truncated = true;
            break;
        }
        out.push_str(&header);

        for op in &group {
            for change in diff.iter_changes(op) {
                let raw_line = change.value().trim_end_matches('\n');
                let text = truncate_chars(raw_line, MAX_PREVIEW_LINE_CHARS);
                let mut formatted = String::new();
                match change.tag() {
                    ChangeTag::Equal => {
                        let line_no = change.new_index().map_or(0, |index| index + 1);
                        let _ = writeln!(formatted, "  L{line_no}: {text}");
                    }
                    ChangeTag::Insert => {
                        let line_no = change.new_index().map_or(0, |index| index + 1);
                        let _ = writeln!(formatted, "+ L{line_no}: {text}");
                    }
                    ChangeTag::Delete => {
                        let _ = writeln!(formatted, "-      {text}");
                    }
                }
                if out.len() + formatted.len() > max_chars {
                    truncated = true;
                    break;
                }
                out.push_str(&formatted);
            }
            if truncated {
                break;
            }
        }
        if truncated {
            break;
        }
    }

    if truncated {
        out.push_str("... (truncated; read specific line range if needed)\n");
    }
    out
}

enum TargetBytes {
    Present(Vec<u8>),
    Absent,
    Excluded,
}

fn read_target_bytes(
    context: &BranchContext<'_>,
    relative_path: &str,
    absolute_path: &Path,
    excluded: &mut Vec<ExcludedChange>,
) -> TargetBytes {
    if !context.include_working_tree {
        return match read_commit_file(
            context.workspace_root,
            context.git_root,
            context.head_commit,
            relative_path,
        ) {
            Some(bytes) => TargetBytes::Present(bytes),
            None => TargetBytes::Absent,
        };
    }
    if !absolute_path.is_file() {
        return TargetBytes::Absent;
    }
    match read_text_candidate(absolute_path) {
        Ok(bytes) => TargetBytes::Present(bytes),
        Err(reason) => {
            excluded.push(ExcludedChange {
                path: relative_path.to_owned(),
                reason,
            });
            TargetBytes::Excluded
        }
    }
}

/// Rejects ref strings that could be interpreted as Git flags or path ranges.
pub(crate) fn validate_git_ref(reference: &str) -> Result<()> {
    let trimmed = reference.trim();
    if trimmed.is_empty() || trimmed != reference {
        return Err(CodeWalkError::InvalidRequest(
            "baseRef must be a non-empty Git ref without leading or trailing whitespace".to_owned(),
        ));
    }
    if reference.starts_with('-')
        || reference.contains("..")
        || reference
            .chars()
            .any(|character| character.is_control() || character.is_whitespace())
    {
        return Err(CodeWalkError::InvalidRequest(format!(
            "invalid Git baseRef: {reference}"
        )));
    }
    Ok(())
}

fn ensure_ref_exists(workspace_root: &Path, reference: &str) -> Result<()> {
    git_output(
        workspace_root,
        &[
            "rev-parse",
            "--verify",
            "--quiet",
            &format!("{reference}^{{commit}}"),
        ],
    )
    .map(|_| ())
    .map_err(|_| {
        CodeWalkError::InvalidRequest(format!(
            "Git baseRef `{reference}` was not found in this repository"
        ))
    })
}

fn ref_exists(workspace_root: &Path, reference: &str) -> bool {
    git_output(
        workspace_root,
        &[
            "rev-parse",
            "--verify",
            "--quiet",
            &format!("{reference}^{{commit}}"),
        ],
    )
    .is_ok()
}

fn detect_default_base_ref(workspace_root: &Path, current_branch: &str) -> String {
    if let Ok(remote_head) = git_output(
        workspace_root,
        &[
            "symbolic-ref",
            "--quiet",
            "--short",
            "refs/remotes/origin/HEAD",
        ],
    ) {
        let remote_ref = remote_head.trim();
        let short_name = remote_ref.strip_prefix("origin/").unwrap_or(remote_ref);
        if short_name != current_branch && ref_exists(workspace_root, short_name) {
            return short_name.to_owned();
        }
        if remote_ref != current_branch
            && short_name != current_branch
            && ref_exists(workspace_root, remote_ref)
        {
            return remote_ref.to_owned();
        }
    }

    for candidate in [
        "main",
        "master",
        "origin/main",
        "origin/master",
        "develop",
        "trunk",
    ] {
        let short_name = candidate.strip_prefix("origin/").unwrap_or(candidate);
        if candidate != current_branch
            && short_name != current_branch
            && ref_exists(workspace_root, candidate)
        {
            return candidate.to_owned();
        }
    }

    if ref_exists(workspace_root, "@{u}") {
        let head = git_output(workspace_root, &["rev-parse", "HEAD"]).ok();
        let upstream = git_output(workspace_root, &["rev-parse", "@{u}"]).ok();
        if head != upstream {
            return "@{u}".to_owned();
        }
    }

    if ref_exists(workspace_root, "HEAD~1") {
        return "HEAD~1".to_owned();
    }

    "HEAD".to_owned()
}

fn collect_commits(workspace_root: &Path, merge_base: &str, head: &str) -> Vec<BranchCommit> {
    if merge_base == head {
        return Vec::new();
    }
    let range = format!("{merge_base}..{head}");
    let limit = MAX_BRANCH_COMMITS.to_string();
    let Ok(output) = git_output(
        workspace_root,
        &["log", "-n", &limit, "--format=%h%x1f%s", &range],
    ) else {
        return Vec::new();
    };
    output
        .lines()
        .filter_map(|line| {
            let (sha, subject) = line.split_once('\u{1f}')?;
            let subject = subject.trim();
            if sha.trim().is_empty() || subject.is_empty() {
                return None;
            }
            Some(BranchCommit {
                sha: sha.trim().to_owned(),
                subject: truncate_chars(subject, 300),
            })
        })
        .collect()
}

fn collect_branch_paths(
    workspace_root: &Path,
    merge_base: &str,
    head: &str,
    include_working_tree: bool,
) -> Result<BTreeSet<String>> {
    let mut paths = BTreeSet::new();
    let changed = if include_working_tree {
        git_bytes(
            workspace_root,
            &["diff", "--name-only", "-z", merge_base, "--", "."],
        )?
    } else {
        git_bytes(
            workspace_root,
            &["diff", "--name-only", "-z", merge_base, head, "--", "."],
        )?
    };
    add_nul_paths(&mut paths, &changed);
    if include_working_tree {
        let untracked = git_bytes(
            workspace_root,
            &[
                "ls-files",
                "--others",
                "--exclude-standard",
                "-z",
                "--",
                ".",
            ],
        )?;
        add_nul_paths(&mut paths, &untracked);
    }
    Ok(paths)
}

fn detect_branch_renames(
    workspace_root: &Path,
    merge_base: &str,
    head: &str,
    include_working_tree: bool,
) -> BTreeSet<String> {
    let output = if include_working_tree {
        git_bytes(
            workspace_root,
            &[
                "diff",
                "--name-status",
                "-z",
                "--find-renames",
                merge_base,
                "--",
                ".",
            ],
        )
    } else {
        git_bytes(
            workspace_root,
            &[
                "diff",
                "--name-status",
                "-z",
                "--find-renames",
                merge_base,
                head,
                "--",
                ".",
            ],
        )
    };
    let Ok(bytes) = output else {
        return BTreeSet::new();
    };
    let fields: Vec<&[u8]> = bytes
        .split(|byte| *byte == 0)
        .filter(|field| !field.is_empty())
        .collect();
    let mut renamed = BTreeSet::new();
    let mut index = 0;
    while index < fields.len() {
        let status = String::from_utf8_lossy(fields[index]);
        index += 1;
        if status.starts_with('R') && index + 1 < fields.len() {
            index += 1;
            renamed.insert(String::from_utf8_lossy(fields[index]).replace('\\', "/"));
            index += 1;
        } else {
            index += 1;
        }
    }
    renamed
}

fn branch_excluded_reason(
    workspace_root: &Path,
    git_root: &Path,
    merge_base: &str,
    relative_path: &str,
    absolute_path: &Path,
) -> Option<String> {
    if absolute_path.is_dir()
        || is_commit_entry(workspace_root, git_root, merge_base, relative_path)
    {
        return Some("Git submodules are listed but not rendered as text changes".to_owned());
    }
    if is_generated_file(workspace_root, relative_path, absolute_path) {
        return Some("generated files are listed but not rendered as code walkthroughs".to_owned());
    }
    None
}

fn is_commit_entry(
    workspace_root: &Path,
    git_root: &Path,
    commit: &str,
    relative_path: &str,
) -> bool {
    let Ok(repo_path) = repository_path(workspace_root, git_root, relative_path) else {
        return false;
    };
    git_output(
        git_root,
        &["cat-file", "-t", &format!("{commit}:{repo_path}")],
    )
    .is_ok_and(|entry_type| entry_type.trim() == "commit")
}

fn read_commit_file(
    workspace_root: &Path,
    git_root: &Path,
    commit: &str,
    relative_path: &str,
) -> Option<Vec<u8>> {
    let repo_path = repository_path(workspace_root, git_root, relative_path).ok()?;
    git_bytes(git_root, &["show", &format!("{commit}:{repo_path}")]).ok()
}

fn validate_text_bytes(
    relative_path: &str,
    bytes: Option<&[u8]>,
    excluded: &mut Vec<ExcludedChange>,
) -> Option<String> {
    let Some(bytes) = bytes else {
        return Some(String::new());
    };
    if bytes.len() > MAX_TEXT_FILE_SIZE {
        excluded.push(ExcludedChange {
            path: relative_path.to_owned(),
            reason: format!("file exceeds the {MAX_TEXT_FILE_SIZE} byte walkthrough limit"),
        });
        return None;
    }
    if bytes.contains(&0) {
        excluded.push(ExcludedChange {
            path: relative_path.to_owned(),
            reason: "binary file is not rendered as a code walkthrough".to_owned(),
        });
        return None;
    }
    if let Ok(text) = std::str::from_utf8(bytes) {
        Some(text.to_owned())
    } else {
        excluded.push(ExcludedChange {
            path: relative_path.to_owned(),
            reason: "file is not valid UTF-8".to_owned(),
        });
        None
    }
}

fn count_line_changes(old: &str, new: &str) -> (u32, u32) {
    let old = normalize_line_endings(old);
    let new = normalize_line_endings(new);
    let mut additions: u32 = 0;
    let mut deletions: u32 = 0;
    for change in TextDiff::from_lines(old.as_ref(), new.as_ref()).iter_all_changes() {
        match change.tag() {
            ChangeTag::Insert => additions = additions.saturating_add(1),
            ChangeTag::Delete => deletions = deletions.saturating_add(1),
            ChangeTag::Equal => {}
        }
    }
    (additions, deletions)
}

fn infer_file_status(existed_before: bool, exists_after: bool, renamed: bool) -> ChangeKind {
    if renamed {
        return ChangeKind::Rename;
    }
    match (existed_before, exists_after) {
        (false, true) => ChangeKind::Add,
        (true, false) => ChangeKind::Delete,
        _ => ChangeKind::Modify,
    }
}

fn truncate_chars(value: &str, max_chars: usize) -> String {
    if value.chars().count() <= max_chars {
        return value.to_owned();
    }
    value.chars().take(max_chars).collect()
}

#[cfg(test)]
mod tests {
    use super::{
        DiffPreviewMode, build_numbered_diff_preview, calculate_branch_diff, classify_file_path,
        validate_git_ref,
    };
    use crate::model::{ChangeKind, FileCategory};
    use std::{fs, path::Path, process::Command};
    use tempfile::tempdir;

    fn git(dir: &Path, args: &[&str]) {
        let out = Command::new("git")
            .args(args)
            .current_dir(dir)
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "git {:?} failed: {}",
            args,
            String::from_utf8_lossy(&out.stderr)
        );
    }

    fn init_repo(dir: &Path) {
        fs::create_dir_all(dir.join("src")).unwrap();
        fs::write(dir.join("src/a.rs"), "fn a() {}\n").unwrap();
        fs::write(dir.join("src/b.rs"), "fn b() {}\n").unwrap();
        git(dir, &["init", "-q"]);
        git(dir, &["config", "user.name", "Test"]);
        git(dir, &["config", "user.email", "test@example.invalid"]);
        git(dir, &["add", "."]);
        git(dir, &["commit", "-qm", "initial"]);
        git(dir, &["branch", "-M", "main"]);
    }

    #[test]
    fn rejects_flag_like_or_range_git_refs() {
        for bad in [
            "",
            "  ",
            "--exec=bad",
            "-n",
            "main..HEAD",
            "a b",
            "main\nfoo",
        ] {
            assert!(validate_git_ref(bad).is_err(), "{bad:?} should be rejected");
        }
    }

    #[test]
    fn accepts_normal_git_refs() {
        for good in ["main", "origin/main", "HEAD~1", "feat/my-branch", "@{u}"] {
            assert!(
                validate_git_ref(good).is_ok(),
                "{good:?} should be accepted"
            );
        }
    }

    #[test]
    fn rejects_non_git_workspace_and_missing_base_ref() {
        let plain = tempdir().unwrap();
        assert!(calculate_branch_diff(plain.path(), None, true, DiffPreviewMode::None).is_err());

        let repo = tempdir().unwrap();
        init_repo(repo.path());
        assert!(
            calculate_branch_diff(
                repo.path(),
                Some("does-not-exist"),
                true,
                DiffPreviewMode::None
            )
            .is_err()
        );
    }

    #[test]
    fn handles_committed_only_renames_deletions_and_exclusions() {
        let repo = tempdir().unwrap();
        init_repo(repo.path());
        git(repo.path(), &["checkout", "-qb", "feat/changes"]);

        fs::remove_file(repo.path().join("src/b.rs")).unwrap();
        fs::rename(
            repo.path().join("src/a.rs"),
            repo.path().join("src/renamed.rs"),
        )
        .unwrap();
        fs::write(repo.path().join("src/renamed.rs"), "fn a() { 1 }\n").unwrap();
        fs::write(repo.path().join("Cargo.lock"), "lock\n").unwrap();
        fs::write(repo.path().join("bin.dat"), [0_u8, 1, 2]).unwrap();
        git(repo.path(), &["add", "-A"]);
        git(
            repo.path(),
            &["commit", "-qm", "feat: rename, delete, exclude"],
        );

        // Add an uncommitted file that must be ignored when include_working_tree=false.
        fs::write(repo.path().join("src/wip.rs"), "fn wip() {}\n").unwrap();

        let committed = calculate_branch_diff(
            repo.path(),
            Some("main"),
            false,
            DiffPreviewMode::SourceOnly,
        )
        .unwrap();
        assert_eq!(committed.scope.branch, "feat/changes");
        assert!(committed.files.iter().all(|file| file.path != "src/wip.rs"));
        assert!(
            committed
                .files
                .iter()
                .any(|file| file.path == "src/b.rs" && file.status == ChangeKind::Delete)
        );
        assert!(
            committed
                .diff
                .excluded
                .iter()
                .any(|item| item.path == "Cargo.lock")
        );
        assert!(
            committed
                .diff
                .excluded
                .iter()
                .any(|item| item.path == "bin.dat")
        );

        let with_wip =
            calculate_branch_diff(repo.path(), None, true, DiffPreviewMode::SourceOnly).unwrap();
        assert!(
            with_wip
                .files
                .iter()
                .any(|file| file.path == "src/wip.rs" && file.status == ChangeKind::Add)
        );
    }

    #[test]
    fn classifies_paths_and_omits_test_diff_previews_when_source_files_change() {
        assert_eq!(
            classify_file_path("src/engine/slab.py"),
            FileCategory::Source
        );
        assert_eq!(classify_file_path("tests/test_slab.py"), FileCategory::Test);
        assert_eq!(
            classify_file_path("extension/src/player.test.ts"),
            FileCategory::Test
        );
        assert_eq!(classify_file_path("pkg/cache_test.go"), FileCategory::Test);
        assert_eq!(classify_file_path("README.md"), FileCategory::Docs);
        assert_eq!(
            classify_file_path("extension/package.json"),
            FileCategory::Config
        );

        let preview = build_numbered_diff_preview("a\nb\nc\n", "a\nb2\nc\n", 1024);
        assert!(preview.contains("@@ L1..L3 @@"));
        assert!(preview.contains("  L1: a"));
        assert!(preview.contains("-      b"));
        assert!(preview.contains("+ L2: b2"));

        let repo = tempdir().unwrap();
        init_repo(repo.path());
        git(repo.path(), &["checkout", "-qb", "feat/with-tests"]);
        fs::create_dir_all(repo.path().join("tests")).unwrap();
        fs::write(repo.path().join("tests/test_a.rs"), "fn test_a() {}\n").unwrap();
        fs::write(repo.path().join("src/a.rs"), "fn a() { 42 }\n").unwrap();
        git(repo.path(), &["add", "-A"]);
        git(
            repo.path(),
            &["commit", "-qm", "feat: update a and add test"],
        );

        let source_only = calculate_branch_diff(
            repo.path(),
            Some("main"),
            false,
            DiffPreviewMode::SourceOnly,
        )
        .unwrap();
        assert_eq!(source_only.files[0].path, "src/a.rs");
        assert_eq!(source_only.files[0].category, FileCategory::Source);
        assert!(
            source_only.files[0]
                .diff_preview
                .as_deref()
                .is_some_and(|text| text.contains("+ L1: fn a() { 42 }"))
        );
        let test_entry = source_only
            .files
            .iter()
            .find(|file| file.path == "tests/test_a.rs")
            .unwrap();
        assert_eq!(test_entry.category, FileCategory::Test);
        assert!(test_entry.diff_preview.is_none());

        let with_tests =
            calculate_branch_diff(repo.path(), Some("main"), false, DiffPreviewMode::All).unwrap();
        assert!(
            with_tests
                .files
                .iter()
                .find(|file| file.path == "tests/test_a.rs")
                .unwrap()
                .diff_preview
                .is_some()
        );
    }

    #[test]
    fn includes_test_diff_previews_when_branch_only_changes_tests() {
        let repo = tempdir().unwrap();
        init_repo(repo.path());
        git(repo.path(), &["checkout", "-qb", "test/only"]);
        fs::create_dir_all(repo.path().join("tests")).unwrap();
        fs::write(
            repo.path().join("tests/test_only.rs"),
            "fn test_only() {}\n",
        )
        .unwrap();
        git(repo.path(), &["add", "-A"]);
        git(repo.path(), &["commit", "-qm", "test: add standalone test"]);

        let diff = calculate_branch_diff(
            repo.path(),
            Some("main"),
            false,
            DiffPreviewMode::SourceOnly,
        )
        .unwrap();
        assert_eq!(diff.files.len(), 1);
        assert_eq!(diff.files[0].category, FileCategory::Test);
        assert!(diff.files[0].diff_preview.is_some());
    }
}
