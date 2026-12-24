# Changelog

Notable user-visible changes are listed here. Versions follow the extension manifest; the
same release artifacts are published to the Visual Studio Marketplace, Open VSX, and
GitHub Releases.

## 0.10.4

### Faster walkthrough generation, test-file filtering, and zero-restart companion hot-delegation

- **Pre-computed line-numbered source diffs & repo source maps**:
  - Sidebar branch and new-commit walkthroughs now pre-compute a compact, 1-based
    line-numbered production source diff locally in milliseconds and embed it directly in
    the initial CLI prompt—eliminating redundant `inspect_branch_diff` and full-file read
    round trips.
  - Codebase/module topic walkthroughs now pre-inject a compact non-test source file map
    so agents jump straight to core modules instead of spending turns listing directories.
- **Skip test files by default during walkthrough generation**:
  - `inspect_branch_diff` and `inspect_walkthrough_delta` now classify changed files
    (`source`, `config`, `docs`, `test`), sort production source first, attach compact
    line-numbered `diffPreview` snippets for non-test files, and omit test diff previews
    unless `includeTestDiffs: true` or the branch only changes tests (test hunks remain
    honestly recorded in the collapsible remaining-files list).
  - Update all walkthrough prompts and portable `SKILL.md` to skip reading test/fixture/
    snapshot files by default, exclude test directories from caller searches, read
    targeted line ranges only when needed, and focus on 6–10 core blocks in 2–4 turns.
- **Zero-restart MCP companion hot-delegation**:
  - Starting from `0.10.4`, a running `agent-codewalk-mcp` stdio process automatically
    checks `installation.json` for a strictly newer companion binary confined to its owned
    `bin/` directory, transparently delegates `initialize` / `tools/list` / `tools/call`
    to the upgraded binary, and emits `notifications/tools/list_changed` so long-running
    interactive CLI sessions pick up future extension upgrades without restarting.
- Clarify the stale-companion notice so users can immediately distinguish older saved
  walkthroughs from active CLI sessions and know they can use sidebar actions directly.

## 0.10.3

### Narrow-sidebar button layout and overflow fixes

- Switch the top branch action buttons (`Explain current branch`, `Commits…`, `Base…`)
  and CLI selectors (`Agent`, `Effort`) to container-width responsive grids so full button
  and dropdown labels stay visible even in narrow VS Code sidebars.
- Add `min-width: 0` on the Q&A `<textarea>` (`.qa-input`) and wrap step-card header
  badges, update-banner actions, progress/cancel rows, chapter previews, and long inline
  code/file citations so buttons (`Ask`, `Flag question`, `Merge update`, `Cancel`,
  refresh, tabs, and pagination controls) are never clipped or pushed off-screen.
- Add explicit `[hidden] { display: none !important; }`, `overflow-x: clip` on `body`, and
  horizontal clamping for SVG diagram edge labels.

## 0.10.2

### Guided first-time local agent setup

- Add `inspectSetupStatus()` and `ViewState.setupStatus` to detect whether one-time local
  agent setup has been completed and which installed agents (`Codex`, `Claude Code`,
  `OpenCode`, `Antigravity`) are configured vs still waiting for setup.
- Show a prominent **Step 1 · First-time setup** card at the top of the sidebar before
  setup is complete (promoting its button to the primary CTA and listing detected local
  agents), and show a targeted banner when a newly selected agent is not yet configured.
- Show a non-nagging first-launch welcome notification (`Set up now` / `Open sidebar` /
  `Don't ask again`) when no installation manifest exists yet.
- Add a pre-flight setup guard before running branch, commit, update, or topic
  walkthroughs that offers **Set up & Continue** (automatically resuming generation once
  setup finishes) or **Run anyway (manual setup)**.
- Localize the setup confirmation modal, progress notification, and completion summary in
  Simplified Chinese and English while preserving explicit first-install confirmation and
  backup/rollback safety.

## 0.10.1

### Proxy and custom environment variables for local agent CLIs

- Automatically fall back to VS Code's built-in `http.proxy` and `http.noProxy` settings
  when spawning local agent CLIs (`agy`, `claude`, `codex`, `opencode`) if no proxy
  environment variables are inherited and `http.proxySupport` is not `"off"`.
- Add `agentCodeWalk.proxy` (injects `HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY` and lowercase
  variants) and `agentCodeWalk.cliEnv` (highest-precedence per-key overrides such as
  `HTTPS_PROXY`, `NO_PROXY`, `SSL_CERT_FILE`) for both walkthrough generation and
  follow-up Q&A.

## 0.10.0

### Standalone new-commit walkthroughs and plain-language readability overhaul

- Add standalone walkthrough generation for new commits without merging into an older
  walkthrough:
  - The sidebar update banner now offers both **Explain new commits** (generates a
    focused walkthrough covering only `previousHead..HEAD`) and **Merge update**
    (evolves the active walkthrough into `v2`/`v3` with Q&A migration).
  - Add a **Commits…** button in the sidebar header and the **Agent CodeWalk: Explain New
    Commits...** command (`agentCodeWalk.explainCommits`) to pick new commits since the
    active walkthrough, the latest 1–3 commits, any recent commit range from `git log`, or
    uncommitted edits only.
  - Shorten 40-character commit SHA base labels to 7 characters in the scope header bar.
- Overhaul walkthrough writing clarity across all local agent prompts (`branch`,
  `commitsOnly`, `topic`, `update`, and follow-up Q&A), `SKILL.md`, and Rust MCP tool
  descriptions:
  - Require plain, problem-and-behavior-first engineering prose before naming internal
    identifiers, banning coined jargon labels and single-sentence multi-feature run-on
    lists (with explicit bad-vs-good examples).
  - Require bulleted `- **Topic**: plain cause-and-effect` formatting for multi-item
    `summary`, `updateSummary`, and `overview.design`, plus action-oriented step titles,
    while continuing to preserve standard English technical terms verbatim in Chinese.
- Render `#summary` with safe rich-text Markdown (bullets, bold lead-ins, clickable
  `path:line` links) and strip raw Markdown markers from chapter preview excerpts.

## 0.9.9

### Incremental commit-based walkthrough updates

- Add incremental walkthrough revision updates for both **branch diff** (`branch`) and
  **codebase/module** (`explanation`) walkthroughs so new commits adjust the existing
  walkthrough instead of regenerating unaffected sections from scratch.
- Add backward-compatible optional v1 protocol fields across `walkthrough-v1.schema.json`,
  shared fixtures, Rust MCP companion, and TypeScript validation: `sourceCommit` (recorded
  automatically for `explanation` sessions inside Git repos), `update` (`baseWalkthroughId`,
  `previousHeadCommit`, `headCommit`, `revision`, `rebased`, `summary`, `commits`), and
  per-step `updateStatus` (`added`, `updated`, `shifted`, `unchanged`).
- Add two new MCP tools in `agent-codewalk-mcp`:
  - `inspect_walkthrough_delta`: computes the Git delta since the recorded commit (handling
    both fast-forward commits and amended/rebased history) and deterministically classifies
    every existing step as `unchanged`, `shifted` (with unique content-hash relocation),
    `modified`, or `deleted`.
  - `update_walkthrough`: accepts minimal patches (`updateSteps`, `addSteps`,
    `removeStepIds`, optional `overview`, `stepOrder`, `updateSummary`), preserves
    untouched steps, auto-relocates shifted line numbers with zero token cost, rejects any
    unpatched step whose live code changed, and atomically publishes a new revision
    (`v2`, `v3`, …) while preserving earlier sessions on disk.
- Detect new commits automatically in the sidebar (including on window focus) and add a
  one-click **Update with new commits** banner plus the **Agent CodeWalk: Update
  Walkthrough With New Commits** command (`agentCodeWalk.updateWalkthrough`).
- Surface an **Incremental update** summary card at the top of Overview, show `New` /
  `Updated` badges on changed steps and revision numbers (`v2`, `v3`) in the session
  picker, and automatically migrate Q&A threads, pinned notes, and review marks across
  revisions by stable `step.id` (resetting `"read"` to `"unread"` on modified steps while
  preserving `"question"` flags and full conversation history).

## 0.9.8

### Selective structured in-step visuals

- Add an optional backward-compatible `step.visual` field across the persisted v1 JSON
  Schema, Rust MCP companion, MCP tool schemas, TypeScript validator, and sidebar step
  cards, supporting four compact narrow-sidebar-friendly diagram primitives rendered
  locally with safe HTML/SVG:
  - `pipeline` (3–6 stages with optional `detail`, `edgeLabel`, and current-stage highlight)
  - `branches` (decision condition + 2–5 conditional cases with semantic `ok`/`warn`/`error`
    indicators and highlight)
  - `layout` (horizontal weighted segmented bar or vertical layered stack of 2–8 blocks)
  - `sequence` (2–3 actor swimlanes with 2–6 numbered `call`/`reply`/`async` messages)
- Prevent gratuitous diagrams via three guardrails: schema/Rust minimum-item thresholds
  (rejecting trivial 2-box pipelines, 1-case branches, 1-block layouts, or self/unknown
  sequence actors), an explicit 20–40% core-step budget with prose-only rules in prompts
  and `SKILL.md` (for *why*/trade-offs, simple guards, wiring glue, or overview repeats),
  and tightened 1–2 sentence explanations whenever a step carries a visual.

## 0.9.7

### Automatic owned agent integration upgrades

- Automatically synchronize previously authorized agent integrations on extension
  activation (`IntegrationInstaller.autoUpgradeIfInstalled`) when the extension upgrades to
  a newer version, updating the bundled companion binary, owned `SKILL.md` files, and
  MCP/hook entries with full backups and per-agent transaction rollback. First-time
  installations and newly installed agents still require explicit confirmation through
  **Setup Agent Integrations**.
- Enforce ownership checks before updating JSON/JSONC `agent-codewalk` MCP entries so
  custom user-managed servers are never overwritten, and replace previous-version
  `Stop`/`UserPromptSubmit` hook entries in place instead of accumulating stale hooks
  across upgrades.

## 0.9.6

### Entry-first call-chain continuity and narrative step bridges

- Fix `flow_order` in the Rust MCP companion (`service.rs`) to break topological-sort
  ties using the agent's **published narrative order** instead of alphabetical file paths
  and ascending line numbers, stopping top-down walkthroughs from being scrambled into
  bottom-up helper order while keeping "By file" view sorted by source location.
- Add an optional backward-compatible `transition` field on steps (`walkthrough-v1.schema.json`,
  Rust companion, MCP tool schemas, and TypeScript validator) that explains how control or
  data arrives from the previous step or caller.
- Render a **Bridge** banner at the top of each step card (with clickable `path:line`
  caller citations and automatic previous-step fallback for older sessions), a clickable
  **Next →** preview strip at the bottom of each card, and change the default
  `agentCodeWalk.initialDepth` from `1` to `2` so chapters and their core blocks open
  together without shifting step totals. Align `childrenOf` with the active flow/file
  order.
- Upgrade branch walkthrough prompts, codebase/module topic prompts, and `SKILL.md` to
  enforce entry-first, caller-before-callee narratives (tracing real callers via read-only
  search even when untouched, forbidding orphan callees, anchoring spine dispatchers when
  applicable, and requiring `transition` bridges).

## 0.9.5

### On-demand codebase/module walkthroughs and natural Chinese technical prose

- Add a sidebar topic prompt box with quick presets (**Whole codebase flow**, **Core
  modules**) plus the **Explain Codebase or Module...** (`agentCodeWalk.explainTopic`)
  command so you can ask your local agent CLI to explain the overall repository
  architecture or any specific feature, component, or module on demand—using the same
  visual-first **Overview** diagram, conceptual chapters, highlighted code walk, live
  streaming progress, and interactive Q&A, even outside a Git repository.
- Display the unique referenced file count chip on the **Overview** page for non-branch
  explanation walkthroughs, and refresh sessions before snapshotting existing IDs when
  starting a walkthrough generation so pre-existing sessions are never misreported as
  newly published.
- Strengthen Chinese technical writing guidelines across branch walkthroughs, topic
  explanations, follow-up Q&A prompts, and the portable `SKILL.md` so Chinese prose reads
  naturally and preserves standard English engineering/system terms verbatim (e.g. `slab`,
  `arena`, `slot`, `shard`, `token`, `KV cache`, `worker`, `pipeline`, `hook`, `handle`,
  `mutex`, `runtime`, `baseline`, `hunk`, `diff`, `anchor`) instead of translating them
  literally.

## 0.9.4

### Language switcher and visual-first Overview

- Add selectable display and generation language (`agentCodeWalk.language`: `auto`,
  `zh-CN`, or `en`) with a compact switcher in the sidebar header. Changing the language
  immediately re-renders the sidebar UI and applies to subsequent branch walkthroughs,
  follow-up Q&A, CodeLens, and exported notes.
- Redesign the **Overview** page to be visual-first instead of a wall of text:
  - Lead with compact branch stat chips and a proportional additions/deletions meter bar,
    a one-line goal banner, and a centerpiece interactive SVG architecture diagram with
    directional arrowheads, edge-label pills, hover edge highlighting, accent-colored
    nodes, and automatic chapter-flow synthesis when a session omits `overview.diagram`.
  - Render top-level chapters as a numbered timeline roadmap with block counts, concise
    excerpts, and review badges, and render takeaways as scannable cards.
  - Automatically break verbose design prose into 2–3 concise highlight points with a
    collapsible full-notes toggle, and tighten the branch prompt and portable skill to
    produce diagram-first, concise overviews.

## 0.9.3

### Adjustable reasoning effort and no-timeout deep thinking

- Add an **Effort** (`default`, `low`, `medium`, `high`, `xhigh`, `max`) dropdown right
  next to the sidebar **Agent** selector, persisted to `agentCodeWalk.reasoningEffort` and
  forwarded to Antigravity (`--effort`), Claude Code (`--effort`), and Codex
  (`-c model_reasoning_effort=...`).
- Add `agentCodeWalk.timeoutSeconds` defaulting to `0` (no automatic timeout) so deep
  reasoning runs (`high`/`xhigh`/`max`) never time out while you monitor live streaming
  progress or click **Cancel**; setting a positive value enforces a resetting inactivity
  timeout refreshed on every stdout/stderr chunk.

## 0.9.2

### Sidebar agent switcher, live progress, and faster Antigravity runs

- Add a quick **Agent** selector dropdown in the sidebar branch toolbar showing which
  local CLI auto-detection will pick and letting you switch among installed CLIs
  (`Claude Code`, `Codex`, `OpenCode`, `Antigravity`) without opening Settings.
- Fix Google Antigravity (`agy`) timeouts during branch walkthrough generation by replacing
  `--mode plan` (which triggered `/plan` multi-turn overhead) with session-scoped read-only
  permission rules (`deny: write_file(*), command(*)` + `allow: mcp(agent-codewalk/*)`),
  passing `--effort medium`/`low`, compacting MCP JSON responses in the Rust companion,
  and raising the branch generation timeout to 10 minutes.
- Stream live NDJSON progress from Antigravity (`--output-format stream-json`), Claude
  Code (`--verbose --output-format stream-json`), and Codex (`--json`) into the sidebar
  with a live elapsed timer, current tool/file stage, files-read and turn counters, and a
  recent milestone log for both branch walkthroughs and follow-up Q&A.

## 0.9.1

### Google Antigravity (`agy`) integration

- Add first-class support for Google Antigravity (`agy`) across integration setup,
  diagnostics, on-demand branch walkthroughs, and per-step follow-up Q&A.
- **Setup Agent Integrations** now detects `agy` (`~/.gemini/antigravity-cli` or
  `~/.gemini/antigravity`), registers `agent-codewalk` in
  `~/.gemini/config/mcp_config.json`, installs the owned skill into
  `~/.gemini/config/skills/agent-codewalk/`, and removes only owned entries on uninstall.
- **Diagnose Installation** and `scripts/verify-agent-install.mjs` now probe `agy mcp list`
  to confirm Antigravity actually loads the companion.
- Add `antigravity` to `agentCodeWalk.preferredAgent` and auto-detection.
- Extend `walkthrough-v1.schema.json`, the Rust companion, and the extension validator with
  `agent.kind: "antigravity"`.

## 0.9.0

### On-demand branch diff walkthroughs

- Add one-click **Explain Current Branch** (and **Explain Branch Diff (Choose Base)...**)
  in the sidebar and Source Control toolbar. The extension invokes your locally installed
  Claude Code, Codex, or OpenCode CLI in read-only mode—reusing your existing local setup
  with no extra API keys or hosted service.
- Add `inspect_branch_diff` and `publish_branch_walkthrough` MCP tools in the Rust
  companion. Branch walkthroughs diff against `merge-base(baseRef, HEAD)` in pure
  core-narrative mode, highlighting key logic blocks while listing remaining changed files
  separately for on-demand inspection.
- Default `agentCodeWalk.trigger` to `manual` and silence the `UserPromptSubmit` prompt
  reminder in manual mode so everyday coding sessions incur zero extra walkthrough hook
  token overhead. Default `agentCodeWalk.initialDepth` to `1` so top-level chapters stay
  scannable.

### Top-down architecture view & interactive Q&A

- Add an **Overview** landing view for branch walkthroughs and sessions with a structured
  `overview` (`problem`, `design`, `takeaways`, and a local clickable architecture
  `diagram`), plus conceptual chapter parents that group child steps across files without
  requiring a fake line anchor.
- Add breadcrumb trails, narrative `role` badges, safe lightweight Markdown rendering with
  clickable `path:line` jumps, a compact collapsible inline diff preview inside each step
  card, and a **Back to current step** return button.
- Add per-step and overview follow-up Q&A powered by your local agent CLI in read-only
  mode, with quick question suggestions, CodeLens **Ask**, editor selection **Ask in Agent
  CodeWalk**, local thread persistence, pinned answers, question flags, and **Copy
  Walkthrough Questions & Notes**.

### Protocol

- Extend `walkthrough-v1.schema.json` with backward-compatible additions: `kind: "branch"`,
  optional `overview`, optional `branchScope`, optional step `role`, and optional paired
  `path`/`anchor` for conceptual chapter parents. Existing `0.8.0` sessions continue to
  load without changes.

## 0.8.0

- Add a `linux-arm64` package. ARM Linux had no build at all, and installing any other
  package left a companion binary that could not execute. It is cross-compiled on an x64
  runner rather than built on an ARM one, so the release cannot stall waiting for a runner
  to become available.
- Add `agent-codewalk-universal.vsix` to the GitHub release. It carries every companion
  build and picks the one matching the machine at setup, which suits staging a single file
  for mixed machines. It is roughly three times the download of a platform package, so the
  registries keep receiving platform-specific packages: both stores already serve the
  right one automatically.
- Say which platform has no build. Setup previously reported a missing file, which reads
  as a broken install rather than as a platform nobody has published for.

## 0.7.5

- Replace the Visual Studio Marketplace version badge. shields.io retired that whole
  badge family, so it rendered the literal text "retired badge" everywhere it appeared,
  including on the Marketplace listing it linked to. A static install badge takes its
  place; Open VSX and the release badge beside it still report versions.
- Write Codex hooks to `~/.codex/hooks.json` instead of `config.toml`. Codex reads hooks
  from that file, so declaring them in both places made it load two copies and warn about
  the duplicate representation. `config.toml` now carries the MCP server entry alone, and
  removing the integration cleans both files.

## 0.7.4

- Choose when a walkthrough is produced with `agentCodeWalk.trigger`. The default records
  a baseline before the first edit and publishes after verification, as before; `manual`
  publishes only when the reader asks, and stops the agent recording baselines or being
  reminded about them in between. The setting reaches the companion through the data
  directory the two processes share, so the prompt reminder and the stop hook see a change
  at once while server instructions apply from the next agent session.

- Offer Agent CodeWalk from both the Activity Bar and the Secondary Side Bar. The two
  share one session and show the same step, so the walkthrough stays beside the agent that
  produced it without that being the only place it can be found. VS Code keeps the
  Secondary Side Bar hidden until it is opened, and a hidden bar has no container
  switcher, so an install offering only that entry appeared to have failed; the
  documentation now says so and gives the shortcut that opens it.
- Order steps so source comes before configuration, and configuration before
  documentation. Sorting purely by path buried the code behind whatever manifest or
  README happened to sort earlier, which is the opposite of what a reader opens a
  walkthrough for.
- Keep **Open Latest Walkthrough** working when the view cannot be revealed. Focusing the
  container was attempted first and thrown from, so on a build that cannot host it the
  command reported an error instead of playing the walkthrough.
- Build every platform VSIX on a tag and publish the GitHub release with checksums and
  build provenance. Registry uploads are manual, so the workflow holds no credentials and
  a tag can neither fail on a missing secret nor reach a public registry.

## 0.7.3

- Replace the generic code-lines-and-arrow icon with an original open-frame mark whose
  three connected waypoints represent a guided path through code. The Marketplace icon
  gains a crisp cyan-and-violet identity, while the matching sidebar SVG remains
  monochrome and theme-aware at small sizes.
- Rebuild the project and Marketplace documentation around a visual product introduction,
  direct installation paths, a complete first-run flow, realistic usage examples, privacy
  details, settings, compatibility, and troubleshooting. The repository README now has a
  matching professional Simplified Chinese edition.
- Complete the contributor, agent, architecture, security, support, roadmap, publishing,
  and release-acceptance documentation so code and release changes have one explicit
  contract to follow.
- Render the Marketplace and Open VSX listing images. They were referenced by
  repository-relative path, which a registry serving the README from its own domain has
  nothing to resolve against, so the logo and the product preview were missing from both
  listings.
- Build the macOS Intel package by cross-compiling on Apple silicon. GitHub retired the
  macOS 13 image, and a job requesting a retired runner queues indefinitely rather than
  failing, which left the whole release pending.
- **The expansion arrow reads at a glance.** It was a small, low-contrast glyph that
  swapped between two characters; it is now a single chevron that turns, at the editor's
  icon colour and full row size, with a hover and focus state. The rotation is driven by
  `aria-expanded`, so what the reader sees and what a screen reader is told come from one
  value and cannot drift apart.

## 0.7.2

- **A second click folds a step away.** Clicking the step already in front of you now
  closes it instead of doing nothing, so one gesture both opens and closes a level. Only
  a click behaves this way: a code lens, the search, and the step commands still reveal
  and never fold, because collapsing something the reader was not looking at would undo
  work they did not ask about.

## 0.7.1

- **Clicking a step now opens its detail.** Selecting a parent revealed its ancestors but
  not its own children, so a click on a top-level row appeared to do nothing. Choosing a
  step is the same intent as reading on, and `next` already opened it; the two now agree.
  The triangle remains the way to fold a step away again.
- **The by-file list gained the same disclosure control.** It hid a collapsed subtree
  exactly like the graph but offered no way to open one, so a reader who switched views
  saw a shortened list with no explanation and no control.

## 0.7.0

### A stale companion says so

- Each session now records the companion version that published it, and the sidebar warns
  when that is behind the installed extension. An agent keeps the companion process it
  started with, so installing a new release does not update what a running session
  publishes through — the walkthrough simply arrives without the newer features, which
  reads as a broken feature rather than an agent that needs restarting.
- **Diagnose Installation** reports the version the extension ships, which is the number
  the warning compares against.
- `companionVersion` is an optional addition to the schema, so earlier sessions still
  load and produce no warning.

## 0.6.1

- **Next now opens a step instead of stepping over it.** Reading on through a closed
  parent reveals its detail rather than jumping to the next sibling, so every level is
  reachable from the keyboard alone. Previously anything below `initialDepth` could only
  be reached with a mouse, which made deep walkthroughs unreadable by their main control.

## 0.6.0

### Nested walkthroughs

- A step may now name another as its `parentId`, so a walkthrough arrives as a handful of
  top-level steps carrying the overall flow, each opening into the detail beneath it. A
  fifty-step change is no longer a fifty-row list.
- Nesting is arbitrarily deep by design, capped at eight levels as a guard. Two levels is
  what the skill asks for and what `agentCodeWalk.initialDepth` opens by default.
- A step with children may omit its range and inherit the block of its first child in the
  same file, for a parent that is genuinely represented by the first thing under it.
- `flowAfter` may only name a sibling. Execution order is a property of one level, which
  is what keeps the graph readable instead of drawing edges across the whole walkthrough.
- `Alt+]` and `Alt+[` move between the steps you can see, so a closed subtree is skipped
  rather than walked. Selecting a step from search or a code lens reveals it.
- New **Expand All Steps** and **Collapse All Steps** commands, and a collapse control in
  the view title.

### One less view

- The flat execution-flow list is gone. The graph now shows that order one level at a
  time, with more information and a way to close what you are not reading, so the list
  had nothing left to offer. `Alt+\` toggles the graph and the by-file list.

### Protocol

- `parentId` and `depth` are optional additions to the step schema. Sessions published by
  0.5.x and earlier still load, as flat walkthroughs.

## 0.5.0

### Reading a change in place

- The lines a step actually changed are now highlighted inside the block, in their diff
  color, while the rest of the block stays neutral. Finding the change no longer means
  opening the comparison, which stays available as **Compare with before**.
- A step's dot is a dot again. It carried the badge classes for its color and inherited
  their padding and border with it, which drew an empty capsule wherever a dot appeared
  outside the step list.

### Graph

- The graph is a vertical rail: one step per row with the full width for its title, and
  dependencies drawn as lanes down a left gutter. The previous layered layout put every
  independent step on one row, which was legible at six steps and unreadable at fifty.
- A lane is reused as soon as nothing depends on the step holding it, so a straight chain
  stays a single line and the gutter only widens where the work actually branches.
- **Flow** is the default view, and the flat execution-flow list it names is unchanged.
  It reads the same at any size, which the graph cannot promise.

## 0.4.0

### Workflow graph

- A third view in the sidebar draws the execution-flow order as a graph instead of a
  list. Steps that share a row have no dependency between them; every line points down
  to what depends on it, and every node opens its step. `Alt+\` now cycles the three
  views rather than toggling two.
- The current step's explanation sits directly under the navigation controls. The
  walkthrough summary moved below it into a collapsed **Walkthrough overview**, because
  the block being read is what the reader came for.

### Explanation quality

- The skill and the MCP server instructions now set how a walkthrough is written: one
  idea per step, 5 to 25 lines per range and 40 at the most, three or four sentences
  covering what the block does, why, and what depends on it.
- Every step of a change walkthrough must state the reason for the change, not only what
  changed.
- Explanations are written in the language the user is writing in, following that
  language's own conventions.

## 0.3.0

### Explanation walkthroughs

- A walkthrough no longer has to be about a change. Ask an agent to analyze, explain,
  review, or trace existing code and it can publish an explanation you step through with
  each block highlighted, instead of prose that names line numbers you have to find.
- New `publish_explanation` MCP tool. It needs no `begin_task`, no baseline, and no
  coverage validation, but every step must point at code that exists right now.
- A step of a change walkthrough may now point at code the task did not touch, when the
  reader needs it to follow the change. It is recorded as `context` and highlighted more
  quietly than a diff.
- The sidebar marks an explanation, labels step badges in the editor's language, and
  distinguishes both kinds in the session picker.
- The skill, the MCP server instructions, and the prompt reminder all describe both
  paths and when to choose each.

### Protocol

- `kind` (`change` or `explanation`) is now a required walkthrough field, and
  `changeKind` accepts `context`. Sessions published by 0.2.x are not readable by 0.3.0.
- An explanation may not carry changed hunks, uncovered hunks, a degraded baseline,
  replaced text, or an unavailable target. Six negative fixtures enforce it in both
  languages.

## 0.2.0

### Walkthrough view

- Redesign the sidebar: progress bar, a segmented control for file or execution-flow
  order, a current-step card with a change-kind badge, and a list of every step grouped
  by file.
- Add keyboard shortcuts for next (`Alt+]`), previous (`Alt+[`), order switching
  (`Alt+\`), and jump to step (`Ctrl+Alt+W`).
- Add a code lens on each explained block, a status bar entry, and a searchable
  jump-to-step picker.
- Notify when an agent publishes a walkthrough. Turn it off with
  `agentCodeWalk.notifyOnPublish`.
- Add a per-step diff against the lines the step replaced.
- Mark the other steps of the open file with a quieter decoration.
- Translate the interface into Simplified Chinese; it follows the editor language.

### Correctness

- Identify a workspace by its Git repository root. An agent started in a subdirectory
  previously published sessions the editor never found. `AGENT_CODEWALK_WORKSPACE`
  overrides it.
- Detect a new walkthrough by watching the data directory; the poll is now a fallback.
- Report unexplained hunks on a degraded baseline as `uncoveredHunks` instead of
  skipping validation silently.
- Fix agent detection: Claude Code was reported as installed for every user, because
  its marker was the directory containing `~/.claude.json`.
- Generate the webview nonce from a cryptographic source, and escape the message table
  embedded in the page script.
- Reject unknown fields in published protocol types.

### Diagnostics

- `Diagnose Installation` now asks each agent which MCP servers it loads.
- Add `scripts/verify-agent-install.mjs` for the same check from a terminal.
- Send the full workflow as MCP `initialize` instructions, so agents that do not load
  skills from a shared directory still receive it.

### Protocol

- `uncoveredHunks` (required) and `step.previousText` (optional) are added to
  walkthrough v1. Sessions published by 0.1.x are not readable by 0.2.0.

## 0.1.1

- Fix the production bundle so `jsonc-parser` has no unresolved internal modules.
- Force Remote SSH and WSL installations to run in the workspace extension host.
- Add a standalone bundle-load regression test to the package pipeline.

## 0.1.0

- Add local MCP task baselines and complete diff-hunk coverage validation.
- Add VS Code/Cursor walkthrough playback, code highlighting, and file/flow ordering.
- Add one-command Codex, Claude Code, and OpenCode integration setup and removal.
