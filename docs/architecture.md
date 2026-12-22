# Architecture

Agent CodeWalk is deliberately split into an editor extension, a local Rust MCP companion,
and a portable agent skill. No component can provide the product by itself: the agent
knows why code matters, the companion can measure what changed, and the editor can put the
explanation back on the source.

## System overview

```mermaid
flowchart LR
  User[User] --> Agent[Codex, Claude Code, OpenCode, or Antigravity]
  Skill[Portable Agent CodeWalk skill] -. guides .-> Agent
  Agent <-->|local stdio MCP| Companion[Rust MCP companion]
  Companion -->|atomic JSON session| Store[Local Agent CodeWalk data]
  Store -->|watch and validate| Extension[VS Code-compatible extension]
  Extension -->|open, anchor, highlight, compare| Workspace[Workspace source]
  Extension -->|one-time owned setup| Config[User-level agent config and skill]
```

There is no hosted Agent CodeWalk service. The extension registry is involved only when
the editor installs or updates the VSIX. Runtime publication and playback remain local.

## Components and ownership

| Component | Owns | Does not own |
| --- | --- | --- |
| Portable skill | When agents call publication tools and how they write top-down overviews and steps | Diff calculation, persistence, or editor UI |
| Rust companion | Task baselines, Git branch `merge-base` diff inspection and calculation, request validation, coverage, anchors, and atomic session publication | Editor navigation or rendering |
| Editor extension | Session discovery, strict TypeScript validation, overview & diagram playback, local CLI dispatch for on-demand branch/topic walkthroughs and read-only Q&A, local thread storage, navigation state, relocation, highlighting, CodeLens, inline/side-by-side diffs, webview, localization, one-time integration setup, and automatic owned integration upgrades after extension updates | Agent reasoning or Git baseline calculation |
| JSON Schema | Persisted walkthrough shape shared across Rust and TypeScript | Agent tool-call input schemas and UI state |

## Change walkthrough lifecycle

1. The skill tells the agent to call `begin_task` immediately before the first file
   mutation.
2. The companion resolves the canonical workspace. In a Git repository it uses the top
   level, even when the agent starts in a subdirectory.
3. The baseline records Git HEAD, index state, absent paths, and only the snapshots needed
   to distinguish pre-existing dirty or untracked content from this task.
4. The agent makes the requested change and verifies it normally.
5. The agent calls `publish_walkthrough` with a title, summary, and ordered source steps.
6. The companion recalculates the task diff. Each supported text hunk must overlap at
   least one resolved step; complete baselines reject publication while a hunk is
   uncovered.
7. Each step is enriched with a change kind, stable normalized SHA-256 anchor, hierarchy,
   dependency order, target availability, and bounded replaced text when a comparison is
   possible.
8. The companion validates file order and the acyclic sibling-level `flowAfter` graph,
   writes the complete session atomically, and removes the task baseline.
9. The extension's filesystem watcher notices the session. A slow poll covers filesystems
   that do not deliver reliable recursive watch events.
10. The TypeScript boundary validator rejects malformed or incompatible JSON before the
    player sees it. The latest valid session becomes available in the sidebar.

If an agent missed `begin_task`, it can publish without a task identifier. The companion
derives the best available baseline, marks the session `degradedBaseline`, and reports
uncovered hunks to the reader rather than presenting uncertain coverage as complete.

## Branch diff walkthrough lifecycle

A branch walkthrough explains the overall design and core logic changes of the current
Git branch relative to its merge base (`merge-base(baseRef, HEAD)` to working tree or
`HEAD`), triggered on demand from the sidebar or directly from an agent:

1. The user clicks **Explain current branch** (or **Explain Branch Diff (Choose Base)...**)
   in the sidebar or SCM toolbar. The extension invokes the user's locally installed agent
   CLI (`claude`, `codex`, `opencode`, or `agy`) in read-only mode—no extra API keys or hosted
   services are used.
2. The agent calls `inspect_branch_diff` to get the branch name, resolved `baseRef`,
   `mergeBase`, commit subjects, changed files, line counts, and exact text hunks.
3. The agent calls `publish_branch_walkthrough` with a structured `overview` (`problem`,
   `design`, `takeaways`, interactive `diagram`), top-level conceptual chapters (which may
   omit `path`/`anchor` when grouping child steps across files), and focused core code
   blocks tagged with narrative `role`s.
4. In pure core-narrative mode, the companion verifies every anchored block against disk,
   enriches `previousText` from `mergeBase` for before/after diffs, records all changed
   hunks, and stores intentionally omitted hunks in `uncoveredHunks` without blocking
   publication so the sidebar can offer them in a collapsible remaining-files inventory.
5. The session opens on the **Overview** landing view (design summary, clickable
   architecture diagram, takeaways, chapters) before stepping into code blocks.

## Per-step and overview follow-up Q&A

Every step card, the overview landing view, CodeLens, and editor text selection can ask
follow-up questions without leaving the walkthrough:

1. The extension assembles compact context (walkthrough summary/overview, ancestor
   breadcrumbs, current step explanation, anchored code slice, replaced baseline excerpt,
   and prior Q&A turns on that target).
2. It spawns the locally installed agent CLI in strictly read-only mode so the agent can
   answer and inspect other callers in the repository without mutating files.
3. Answers render safe lightweight Markdown with clickable `path:line` citations that jump
   in the editor while preserving the active step.
4. Conversations and review flags (`read` / `question` / pinned notes) persist locally in
   `workspaces/<workspace fingerprint>/threads/<walkthrough id>.json` and are removed when
   the walkthrough session is deleted.

## Explanation walkthrough lifecycle

An analysis request uses `publish_explanation` directly. There is no baseline, Git diff,
coverage calculation, or replaced text because no task change is being described. When the
workspace is a Git repository, the companion also records the current `HEAD` SHA in
`sourceCommit` so later commits can be tracked for incremental updates.

The companion still validates every step, path, range, hierarchy, and flow dependency.
Each leaf must point at code that exists now. The resulting session uses `kind:
"explanation"`, context highlights, empty change lists, and the same storage and playback
pipeline as a change walkthrough.

## Incremental commit updates

Both `branch` walkthroughs (via `branchScope.headCommit`) and `explanation` walkthroughs
(via `sourceCommit`) support incremental revision updates after new commits land without
regenerating untouched sections:

1. The extension compares the active walkthrough's recorded commit against current `HEAD`
   (handling fast-forward commits as well as amended or rebased history) and surfaces a
   one-click **Update with new commits** banner in the sidebar.
2. The agent calls `inspect_walkthrough_delta`, which computes the delta since the recorded
   commit and deterministically classifies each existing step as `unchanged`, `shifted`
   (unique content-hash relocation), `modified`, or `deleted`.
3. The agent reads only the delta files and calls `update_walkthrough` with a minimal patch
   (`updateSteps`, `addSteps`, `removeStepIds`, optional `overview`, `stepOrder`, and
   `updateSummary`).
4. The companion preserves `unchanged` steps, deterministically relocates `shifted` line
   ranges, rejects any unpatched step whose live code changed, recomputes fresh
   `branchScope`/`sourceCommit`/`changedHunks`/`previousText`, stamps per-step
   `updateStatus` (`added`, `updated`, `shifted`, `unchanged`) and `update` revision
   metadata (`v2`, `v3`, …), and atomically writes a new session file while keeping the
   previous revision intact on disk.
5. When the editor switches to the new revision, local Q&A threads, pinned notes, and
   review marks are automatically migrated by stable `step.id` (resetting `"read"` to
   `"unread"` on `updated` steps while preserving `"question"` flags and full Q&A history).

## Step hierarchy and execution flow

Steps express two independent relationships:

- `parentId` groups detailed steps under a higher-level idea. The hierarchy can be eight
  levels deep; the installed skill recommends two levels for readability.
- `flowAfter` says which sibling steps must be understood first because code or data flows
  from them. Dependencies cannot cross hierarchy levels, which keeps each graph layer
  coherent.

The companion derives two complete orders:

- **File order** sorts anchored blocks by file and position (for the "By file" view).
- **Flow order** performs a stable topological traversal of the validated sibling
  `flowAfter` graph, breaking ties by the agent's **published narrative order** rather
  than file paths or line numbers so entry-first, caller-before-callee walkthroughs never
  get scrambled back into bottom-up source order.

Each step may also carry an optional `transition` string (up to 500 characters) explaining
how control or data arrives from the previous step or caller, and an optional structured
`visual` (`pipeline`, `branches`, `layout`, or `sequence`, validated with minimum item
thresholds so trivial diagrams are rejected) rendered locally in the sidebar when a compact
graphic explains internal flow, branching, memory layout, or cross-component interaction
faster than prose. The sidebar renders `transition` as a bridge banner at the top of the
step card with clickable `path:line` caller links, paired with a clickable next-step preview
at the bottom of the card.

The extension graph displays the second relationship, while expansion and collapse follow
the first. Keyboard navigation moves through visible steps so a collapsed subtree is not
read accidentally; selecting a hidden step from CodeLens or search reveals its ancestors.

## Anchors and stale code

A step stores its original one-based line range, line count, and a SHA-256 hash of the
normalized block. Line endings are normalized so CRLF and LF do not create false staleness.

At playback:

1. The extension checks the original range.
2. If its hash still matches, the block opens there.
3. Otherwise the extension scans the same file for the normalized hash.
4. Exactly one match is treated as a safe relocation.
5. Zero or multiple matches produce a stale state and no active highlight.

The extension never chooses the nearest or first candidate. Failing visibly is safer than
attaching an explanation to unrelated code.

## Persisted protocol

`protocol/walkthrough-v1.schema.json` is the canonical persisted-session contract. Both
the Rust companion and TypeScript extension validate it independently, using shared
fixtures to prevent drift.

The most important top-level fields are:

| Field | Meaning |
| --- | --- |
| `schemaVersion` | Persisted contract version, currently `1` |
| `companionVersion` | Companion process that published the session, when known |
| `kind` | `change`, `explanation`, or `branch` |
| `overview` | Optional structured top-down design (`problem`, `design`, `takeaways`, `diagram`) |
| `branchScope` | Optional Git branch metadata (`branch`, `baseRef`, `mergeBase`, `headCommit`, commits, stats) |
| `sourceCommit` | Optional Git `HEAD` SHA recorded for `explanation` walkthroughs to enable incremental updates |
| `update` | Optional incremental revision metadata (`baseWalkthroughId`, `previousHeadCommit`, `headCommit`, `revision`, `rebased`, `summary`, `commits`) |
| `workspaceFingerprint` | SHA-256 identity of the canonical workspace root |
| `steps` | Explanations, hierarchy, optional `role`, optional `transition`, optional `visual`, optional `updateStatus`, optional `path`/`anchor` (omitted on conceptual chapters), change kind, dependency edges, and optional replaced text |
| `fileOrder` / `flowOrder` | Validated complete navigation orders |
| `changedHunks` | Supported text changes derived from the task baseline or branch merge base |
| `uncoveredHunks` | Unexplained changes, allowed for a degraded baseline or a `branch` core-narrative session |
| `excludedChanges` | Unsupported changes retained with an actionable reason |
| `degradedBaseline` | Whether the task boundary is inferred rather than fully recorded |

Unknown fields are rejected. Additive optional fields are preferred for backward
compatibility while the version remains `1`; incompatible changes require coordinated
Rust, TypeScript, fixture, skill, test, and documentation updates.

## Workspace identity and storage

The companion and extension identify a workspace by hashing the canonical root path with
forward slashes. The extension checks both each open folder and its Git top level so an
agent started at the repository root and an editor opened on a subdirectory still meet.

The default data root is platform-specific:

| Platform | Default root |
| --- | --- |
| Linux | `$XDG_DATA_HOME/agent-codewalk` or `~/.local/share/agent-codewalk` |
| macOS | `~/Library/Application Support/agent-codewalk` |
| Windows | `%LOCALAPPDATA%\agent-codewalk` |

Within that root:

```text
agent-codewalk/
├── bin/<version>/agent-codewalk-mcp[.exe]
├── installation.json
├── transactions/...
└── workspaces/<workspace fingerprint>/
    ├── tasks/<task id>/...
    ├── sessions/<walkthrough id>.json
    └── threads/<walkthrough id>.json
```

`AGENT_CODEWALK_HOME` overrides the data root. The extension setting
`agentCodeWalk.storagePath` is the next precedence level, and
`AGENT_CODEWALK_WORKSPACE` can explicitly choose the companion workspace root.

## Agent integration setup

The VSIX contains the platform companion and one portable skill. The setup command detects
installed agents, previews its write plan, and then configures supported user-level paths:

| Agent | MCP configuration | Skill |
| --- | --- | --- |
| Codex | `~/.codex/config.toml` | `~/.agents/skills/agent-codewalk/` |
| Claude Code | `~/.claude.json` plus owned lifecycle hook in `~/.claude/settings.json` | `~/.claude/skills/agent-codewalk/` |
| OpenCode | preferred user `opencode.json` / `opencode.jsonc` | `~/.agents/skills/agent-codewalk/` |
| Antigravity | `~/.gemini/config/mcp_config.json` | `~/.gemini/config/skills/agent-codewalk/` |

Configuration edits are transactional. Existing files receive `.agent-codewalk.bak`
backups, an ownership marker is installed with each skill, and an unowned same-name entry
causes that agent to be skipped and rolled back. The installation manifest records the
resources that removal is allowed to consider.

Uninstall removes only owned skill directories, the installed companion, and configuration
entries that still point at that companion. It preserves unrelated agent settings and all
published walkthrough sessions.

## Trust boundaries

- MCP requests are untrusted input even when they came from an installed skill.
- Persisted session JSON is untrusted input when loaded by the extension.
- Agent-authored explanations are displayed as text, never trusted HTML.
- Webview messages are parsed into a closed union before they can invoke commands.
- Workspace paths are canonicalized and confined before reads or writes.
- Agent configuration outside the workspace is touched only after explicit confirmation
  and with ownership-aware rollback.
- MCP stdout is reserved for protocol transport; logs use stderr or a VS Code output
  channel.

See [SECURITY.md](../SECURITY.md) for reporting and the supported security boundary.

## Build and release shape

CI tests the extension on Linux and Rust on Linux, Windows, and macOS. A release tag builds
four platform VSIX files—Linux x64, Windows x64, macOS Intel, and macOS Apple silicon—from
the same source version. The workflow uploads them to GitHub Releases with checksums and
provenance, then publishes those artifacts to the Visual Studio Marketplace and Open VSX.

The extension and companion version must remain synchronized across the root package,
extension manifest, Cargo workspace, and installer constant. `scripts/sync-version.mjs`
updates or verifies those locations.

Operational details live in [publishing.md](publishing.md), and the full acceptance path is
in [release-checklist.md](release-checklist.md).
