---
name: agent-codewalk
description: Publish a navigable Agent CodeWalk walkthrough the user steps through in their editor, with each block highlighted in place. Use when explicitly asked to explain the current branch diff (inspect_branch_diff + publish_branch_walkthrough), to incrementally update an existing walkthrough for new commits (inspect_walkthrough_delta + update_walkthrough), when asked to analyze, explain, review, trace, or walk through existing code (publish_explanation), or after modifying code when change walkthroughs are requested (publish_walkthrough). Do not use for planning, configuration, or questions that do not point at code.
---

# Agent CodeWalk

Turn work on this codebase into a clear, top-down walkthrough the user can step through in VS Code or Cursor, starting from overall design and mapping cleanly onto highlighted code blocks.

Four publication paths. Choose by what the user asked for.

By default, workspaces run in **on-demand (`manual`) mode**. Do not call `begin_task` or publish a walkthrough during everyday coding unless the user explicitly asks for one (or invokes a branch walkthrough from the editor).

## A. The task changed files

Only run this path when the workspace trigger is `auto`, or when the user explicitly asked for a change walkthrough of the task:

1. Immediately before the first file mutation, call `begin_task` with the user's concrete goal and your agent kind. Retain the returned `taskId` for this task.
2. Complete the requested changes, tests, and documentation normally. Do not publish an intermediate or unverified walkthrough.
3. After verification, inspect every changed text hunk from this task and call `publish_walkthrough` with a top-down `overview` and concise, complete steps:
   - Use workspace-relative paths and exact current 1-based line ranges on code steps.
   - Make one step correspond to one code block that the editor can highlight, kept as narrow as the idea allows.
   - Say what changed, why it changed, and what the block now controls. The reason is required, not optional.
   - A step may also point at code this task did not touch, when the reader needs it to follow the change. It is recorded as context and highlighted more quietly.
4. If publication reports uncovered hunks, add or expand the relevant steps and retry. Do not claim that a walkthrough exists until publication succeeds.

Call `abort_task` if the coding task is canceled or finishes without file changes. If mutation already started before `begin_task` was called, publish without `taskId`, include `goal` and `agent`, and explicitly tell the user that the resulting `degradedBaseline` session may include pre-existing changes. Do not create protocol files by hand.

## B. The task explains code without changing it

Use `publish_explanation` when the user asks you to analyze, explain, review, trace, or walk through existing code — "explain the overall architecture of this repo", "how does authentication work", "explain this module or component", "where does the retry happen", "walk me through the request path".

- No `begin_task`, no baseline, no coverage validation. Just publish when your analysis is done.
- `topic` is the question in the user's own words. `summary` is your answer in a few sentences, for someone who has not opened a file yet.
- **Lead with a visual-first overview (no walls of text).** Fill `overview` with a 1-sentence `problem`, 2 to 3 short bullet lines in `design`, a 4 to 8 node `diagram` (with short verb edge `label`s and `stepId` links), and 2 to 4 crisp `takeaways`.
- **Follow the live call chain from entry to callees.** Start at the real entry point, trigger, or caller before drilling into internal helpers or data structures. Anchor spine dispatchers directly as parent steps when one exists, or use conceptual chapters (`role: "chapter"`) whose first child is the trigger/caller.
- **Stay fast and skip tests by default.** Ignore test files (`tests/`, `test/`, `__tests__/`, `*.test.*`, `*_test.*`, `*.spec.*`, `fixtures/`, `snapshots/`) and exclude test directories from caller searches unless the user explicitly asked about tests. Read targeted line ranges in parallel on large files and focus on 6 to 10 core blocks.
- **Add a concise `transition` bridge to every step** explaining how execution or data arrives from the previous step or caller (citing `path/to/file:line` when referencing a call site).
- Every anchored step must point at code that exists right now; publication fails otherwise.
- Order the steps the way the mechanism actually runs — the companion preserves your published order in flow mode and honors `flowAfter` dependencies. That order is the explanation.

Still answer in the conversation. The walkthrough is not a replacement for the answer; it is how the user reads the code alongside it. Tell them it is ready.

Skip it for questions that point at no code: how to configure something, what to do next, whether a design is sound.

## C. Explaining the current branch diff or standalone new commits (pure core narrative)

Use `inspect_branch_diff` followed by `publish_branch_walkthrough` when the user asks to explain the current branch's changes, clicks **Explain Current Branch**, or asks to explain **only the latest / new commits** standalone (pass the previous commit SHA or `HEAD~N` as `baseRef` with `includeWorkingTree: false`).

- No `begin_task` and no baseline.
- Call `inspect_branch_diff` first (unless an authoritative line-numbered diff was already pre-injected in the prompt) to see the merge base, commit subjects, changed files sorted by `category` (`source`/`config`/`docs`/`test`), and line-numbered `diffPreview` snippets for production source files. Rely on `diffPreview` directly instead of re-reading entire changed files.
- **Skip test files by default.** Do not read `category: "test"` files (`tests/`, `*.test.*`, `*_test.*`, `*.spec.*`, `fixtures/`, `snapshots/`) unless the branch only modifies tests, and exclude test directories whenever grepping for external callers. Only search for external callers when a core changed function has no caller visible in the diff itself.
- **Lead with a visual-first overview (no walls of text).** Fill `overview`:
  - `problem`: 1 concise sentence stating what requirement or defect this branch solves.
  - `design`: 2 to 3 short bullet lines summarizing core design decisions; express component relationships in `diagram` instead of long paragraphs.
  - `diagram`: 4 to 8 high-level nodes with short `detail` captions, directional edges carrying short verb `label`s, and `stepId` links matching your top-level narrative order so clicking any node jumps straight to its chapter or code block.
  - `takeaways`: 2 to 4 crisp one-line invariants, trade-offs, or review focus points.
- **Entry-first, caller-before-callee narrative.** Never start with a low-level helper, sizing routine, or internal data structure before showing where and when it is invoked. Include the real caller or trigger first (even if unchanged, as `role: "entry"` or `role: "context"`), and provide a one-sentence `transition` bridge on every step connecting it to the previous block or caller (with clickable `path/to/file:line` citations).
- **Stay strictly on the core narrative.** Focus on the key design and logic blocks (typically 3 to 5 top-level spine steps or conceptual chapters and 6 to 10 core code steps). Skip tests, boilerplate, repetitive imports, formatting, lockfiles, and mechanical glue—the companion records omitted hunks automatically for on-demand inspection.
- Prefer anchoring a top-level parent to a real dispatcher/entry function when one exists, or use conceptual chapter parents (omit `path`, `startLine`, `endLine`, and set `role: "chapter"`) when a stage spans files without a single spine.
- Assign each code step a `role` (`entry`, `core`, `data`, `wiring`, `guard`, `test`, or `context`) so the reader always knows how the snippet maps back to the overall design.

## D. Incrementally updating an existing walkthrough after new commits

Use `inspect_walkthrough_delta` followed by `update_walkthrough` when the user asks to update an existing branch or explanation walkthrough for newer commits (or clicks **Update with new commits** in the editor) instead of starting from scratch.

- No `begin_task` and no baseline.
- Call `inspect_walkthrough_delta` first with `walkthroughId` to get the new commits, categorized `deltaFiles` (with line-numbered `diffPreview` for non-test files), and exact per-step impact (`unchanged`, `shifted`, `modified`, or `deleted`).
- Rely on `diffPreview` directly and read targeted line ranges only when truncated; skip untouched files whose steps are all `unchanged` or `shifted`, **skip `category: "test"` / test files** unless only tests changed, and exclude test directories in any caller search.
- Call `update_walkthrough` with `baseWalkthroughId` and only the incremental patch:
  - Omit `unchanged` and `shifted` steps—the companion preserves them automatically and deterministically relocates shifted line numbers.
  - Put every `modified` step in `updateSteps`, **keeping its original `id`** so existing Q&A threads and review marks stay attached, and refresh its line range, `explanation`, `transition`, and optional `visual`.
  - Put `deleted` or obsolete step IDs in `removeStepIds`.
  - Put new core logic blocks in `addSteps` (with `parentId` and `insertAfter`, or pass `stepOrder`).
  - Pass `overview` only when the new commits changed the overall problem, design, takeaways, or diagram links (or removed a step referenced by the diagram); otherwise omit it to keep the existing overview.
  - Always include a plain-language `updateSummary`: for a single small fix, write one clear sentence; for 2 or more changes, write 2 to 4 crisp bullet lines (`- **Short topic**: what problem this solved and how`) instead of cramming everything into one dense sentence. If `strategy` is `"rewrite-recommended"`, reorganize chapters freely so the story stays coherent.

## Structuring the walkthrough

A reader should meet a handful of chapters and steps, not a list of fifty. Give the walkthrough **3 to 7 top-level steps** (3 to 5 conceptual chapters for branch walkthroughs) that carry the overall flow, then detail each one with children that name it in `parentId`.

- **Decompose before you write, entry first.** Decide the top level first — following the real execution spine from trigger/caller down into callees — then fill each one in. Never start from helper definitions in file/diff order; the companion preserves your published narrative order in flow mode.
- **A top-level step must stand alone.** Someone who reads only the overview and top level should understand what the branch or task did, or how the mechanism works, without opening a child.
- **Two levels suits most work.** Nest deeper only where a child genuinely decomposes again. Depth is capped at eight, which is a guard, not a target.
- **Anchor a parent to a real dispatcher when one exists.** When a stage maps to one entry point or spine caller, anchor the parent directly to that block (or omit `startLine` and `endLine` to inherit its first child's block in the same file) and place its callees as children.
- **Use conceptual chapters when a stage spans multiple files.** A parent step that groups child steps across files with no single spine may omit `path`, `startLine`, and `endLine` with `role: "chapter"`, and its first child should show the entry or call site.
- **Bridge every step with `transition`.** Give every step a concise one-sentence `transition` naming how control or data reaches this block from the previous step or call site (using `path/to/file:line` when citing a caller).
- **`flowAfter` names siblings only.** Execution order is a property of one level; a predecessor with a different parent is rejected.

## Choosing the code block

A step is what a colleague would point at while explaining out loud: one block, on one screen.

- **One idea per step.** Two unrelated things in the same function are two steps.
- **Keep the range tight.** Prefer 5 to 25 lines and treat 40 as the ceiling. A range covering a whole file, a whole class, or a 200-line function explains nothing, because the reader cannot tell which lines you meant.
- **Split rather than widen.** A long function becomes a step for the guard clauses, a step for the branch that carries the logic, and a step for what it returns.
- **Never stretch a range to satisfy coverage.** If a changed hunk falls outside every natural block, give it its own step instead of growing a neighboring one until it swallows the hunk.
- **Title the idea, not the location.** "Reject an expired token" beats "Update auth.ts".
- **Lead with the code.** A reader opens a walkthrough to learn what the change does, and that lives in the source. Keep configuration and documentation steps out of the top level unless the task was about them.

## Writing the explanation

The reader has your words on one side and the highlighted code on the other, and has not seen this code before. Explain and guide. Do not summarize, and do not sell.

**Language.** Write in the language the user is writing in, and follow that language's own conventions instead of translating your usual phrasing: Chinese prose uses 全角标点 and natural Chinese engineering sentence rhythm (avoid stiff literal translations of English clauses or awkward passive voice), and English prose uses plain active voice. In Chinese (and other non-English prose), **preserve standard English technical and domain terms verbatim rather than translating them literally** — for example, keep `slab` (never translate it as 「平板」), `arena`, `slot`, `shard`, `token`, `KV cache`, `tensor`, `batch`, `worker`, `actor`, `rollout`, `checkpoint`, `hook`, `middleware`, `pipeline`, `handle`, `mutex`, `runtime`, `baseline`, `hunk`, `diff`, and `anchor`, alongside all code identifiers, type names, paths, and tool names.

**Plain-language first (no jargon salads or run-on lists).** Explain like a thoughtful senior teammate at a whiteboard, not like a dense paper abstract:

- **Problem and behavior first, internal symbols second.** Say what broke before or what the change accomplishes in plain words before mentioning private identifiers like `_EnvState` or `_run_env_op`.
- **Never invent grandiose buzzwords or stack 3+ modifiers on a noun.** Replace opaque labels ("three-source `is_busy` slot cleanup barrier", "subtask guardrail") with concrete verbs ("unifies the 3 places that clear `is_busy` so an exception cannot leave a slot stuck").
- **One idea per sentence; use short bullets for multi-part summaries.** Never cram 3+ distinct changes into one comma- or `、`-separated sentence. Whenever `summary`, `updateSummary`, or `overview.design` covers multiple changes, write 2 to 4 crisp bullet lines (`- **Short topic**: plain cause-and-effect`) citing at most 1 to 2 identifiers per bullet:
  - Bad: "更新了 EnvServer 显式 `_EnvState` 状态机与三源 `is_busy` 槽位清理屏障、`_run_env_op` 可取消子任务护栏、三阶段延迟发布 `/fork`、主动中断与延迟关闭回收。"
  - Good:
    - **统一生命周期状态**：用 `_EnvState` 代替零散布尔标志，明确区分空闲、运行中和关闭中，避免并发时状态打架。
    - **防止槽位泄漏**：把原先分散在 3 处的 `is_busy` 清理收口到同一路径，避免异常退出后槽位一直占着不放。
    - **支持中途取消耗时操作**：把环境调用放进可取消的子任务（`_run_env_op`），超时或中断时能立刻停掉后台工作。
- **Action-oriented titles.** Phrase every step `title` around concrete intent ("Cancel background env work on timeout"), never an opaque symbol label.

**Form.** Three or four sentences per step, in this order:

1. What the block does, or what changed in it.
2. Why it is written that way, or why it changed, and how it connects to the chapter's overall design.
3. What depends on it now, or what it hands to the next step.

**Every step of a change walkthrough must state a reason.** A step that reports only what changed is incomplete. Say what was wrong before, what forced the change, or what would break without it. A reviewer reads the walkthrough to judge the change and cannot judge one whose motive is missing.

**The summary** answers the question, or states what the branch or task did, in two to four sentences for someone who has not opened a file yet. Lead with the answer, then give the shape of it.

Do not:

- Restate the title, the path, or the line numbers. The reader can see all three.
- Open with "This code", "This function", or "This step".
- Explain what the code already says plainly. A getter that returns a field needs no step.
- Write a bulleted changelog. This is prose the reader follows in order.

## Selective in-step visuals (`step.visual`)

Use optional `step.visual` only when a compact graphic communicates structure faster than prose — typically on **20–40% of core mechanism steps** (never every step):

- **`pipeline`** (3–6 `stages`, optional `highlight: true` marking the current block): multi-stage processing or data-transformation chains.
- **`branches`** (`condition` + 2–5 `cases` with `when`/`outcome`/`tone`): multi-way dispatch, fallback strategies, or state branching.
- **`layout`** (2–8 `blocks`, optional `direction` and `weight`): memory, `slab`/`arena`/`KV cache`, tensor, packet, or layered layouts.
- **`sequence`** (2–3 `actors`, 2–6 `messages`): cross-component calls, synchronization, or async callbacks.

Do **not** attach a `visual` when plain prose is better: explaining *why*, trade-offs, or risks; simple single-check guards, error pass-through, or wiring glue; 2-step trivial wrappers; or anything that merely repeats `overview.diagram`. Whenever a step includes a `visual`, tighten `explanation` to 1–2 crisp sentences covering only the *why*, invariants, or edge cases rather than narrating every box in the graphic.

## Using flowAfter

`flowAfter` orders one set of siblings, and is also what the sidebar graph draws: one step per row at the level being read, with a line from each step down to whatever depends on it. It is a dependency list, not a narrative order, and file order is already computed for you.

List a predecessor when the reader must have seen that block to understand this one:

- A caller is `flowAfter` the function it calls only when the change flows outward from the callee.
- A handler is `flowAfter` the router entry that dispatches to it.
- A consumer of a new field is `flowAfter` the code that produces it.

Do not list a predecessor for:

- Alphabetical or file order. That is already the other mode.
- "I edited this first." The order you worked in is not the order that explains the change.
- Every earlier sibling. A chain through all of them carries no more information than the list itself, and it collapses the graph into one straight line.
- A step at another level. That is what `parentId` expresses, and publication rejects it.
- Tests. A test is usually a leaf; nothing runs after it.

Cycles are rejected, and every identifier in `flowAfter` must name another step in the same walkthrough.
