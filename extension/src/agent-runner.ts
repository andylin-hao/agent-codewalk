import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

import type {
  BranchWalkthroughStyle,
  LocalCliAgent,
  PreferredAgent,
  ReasoningEffort,
  ThreadMessage,
  Walkthrough,
  WalkthroughStep,
} from "./types.js";

/** Default timeout (0 = no automatic timeout; rely on natural completion or user cancel). */
const DEFAULT_TIMEOUT_MILLISECONDS = 0;

/** Structured live progress emitted while a local agent CLI is running. */
export interface AgentProgressUpdate {
  readonly stage: string;
  readonly detail?: string;
  readonly filesRead: number;
  readonly turns: number;
}

/** Incremental NDJSON stream parser for live agent progress and clean final text extraction. */
export interface AgentStreamTracker {
  readonly push: (chunk: string) => void;
  readonly flush: () => void;
  readonly hasReceivedOutput: () => boolean;
  readonly finalText: () => string | undefined;
  readonly error: () => string | undefined;
}

export interface CliExecutionInput {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly stdinText?: string;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
  readonly onOutput?: (chunk: string) => void;
}

export interface CliExecutionResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export type CliExecutor = (input: CliExecutionInput) => Promise<CliExecutionResult>;
export type ExecutableChecker = (executable: string) => Promise<boolean>;

export interface BranchPromptOptions {
  readonly baseRef?: string;
  readonly includeWorkingTree: boolean;
  readonly style: BranchWalkthroughStyle;
  readonly language: string;
  readonly agent: LocalCliAgent;
}

export interface TopicPromptOptions {
  readonly topic: string;
  readonly language: string;
  readonly agent: LocalCliAgent;
}

export interface UpdatePromptOptions {
  readonly walkthrough: Walkthrough;
  readonly includeWorkingTree: boolean;
  readonly language: string;
  readonly agent: LocalCliAgent;
}

export interface QuestionPromptOptions {
  readonly walkthrough: Walkthrough;
  readonly step?: WalkthroughStep;
  readonly breadcrumbs: readonly string[];
  readonly codeSnippet?: string;
  readonly selectionPath?: string;
  readonly selectionRange?: string;
  readonly history: readonly ThreadMessage[];
  readonly question: string;
  readonly language: string;
}

export interface AgentRunResult {
  readonly agent: LocalCliAgent;
  readonly text: string;
}

const AGENT_ORDER: readonly LocalCliAgent[] = ["claude-code", "codex", "opencode", "antigravity"];

const EXECUTABLES: Readonly<Record<LocalCliAgent, string>> = {
  "claude-code": "claude",
  codex: "codex",
  opencode: "opencode",
  antigravity: "agy",
};

/** Human-readable display label for a local CLI agent. */
export function agentDisplayName(agent: LocalCliAgent): string {
  switch (agent) {
    case "claude-code":
      return "Claude Code";
    case "codex":
      return "Codex";
    case "opencode":
      return "OpenCode";
    case "antigravity":
      return "Antigravity";
  }
}

/**
 * Selects an installed local agent CLI according to the user's preference.
 *
 * @param preferred User preference (`auto` or a specific CLI).
 * @param checkExists Injectable executable detector for tests.
 */
export async function detectLocalAgent(
  preferred: PreferredAgent,
  checkExists: ExecutableChecker = defaultExecutableExists,
): Promise<LocalCliAgent | undefined> {
  if (preferred !== "auto") {
    return (await checkExists(EXECUTABLES[preferred])) ? preferred : undefined;
  }
  for (const candidate of AGENT_ORDER) {
    if (await checkExists(EXECUTABLES[candidate])) {
      return candidate;
    }
  }
  return undefined;
}

/**
 * Lists every supported local agent CLI currently found on PATH, in auto-detection order.
 *
 * @param checkExists Injectable executable detector for tests.
 */
export async function listInstalledLocalAgents(
  checkExists: ExecutableChecker = defaultExecutableExists,
): Promise<LocalCliAgent[]> {
  const installed: LocalCliAgent[] = [];
  for (const candidate of AGENT_ORDER) {
    if (await checkExists(EXECUTABLES[candidate])) {
      installed.push(candidate);
    }
  }
  return installed;
}

/**
 * Builds the non-interactive CLI invocation for either branch walkthrough generation or
 * strictly read-only follow-up Q&A.
 */
export function buildCliInvocation(
  agent: LocalCliAgent,
  workspaceRoot: string,
  mode: "walkthrough" | "question",
  prompt: string,
  codexOutputFile?: string,
  effort: ReasoningEffort = "default",
): { readonly command: string; readonly args: readonly string[]; readonly stdinText?: string } {
  switch (agent) {
    case "claude-code": {
      const allowed =
        mode === "walkthrough"
          ? "Read,Glob,Grep,mcp__agent-codewalk__inspect_branch_diff,mcp__agent-codewalk__publish_branch_walkthrough,mcp__agent-codewalk__inspect_walkthrough_delta,mcp__agent-codewalk__update_walkthrough,mcp__agent-codewalk__publish_explanation"
          : "Read,Glob,Grep";
      const args = [
        "-p",
        "--verbose",
        "--output-format",
        "stream-json",
        "--permission-mode",
        "dontAsk",
        "--allowedTools",
        allowed,
        "--disallowedTools",
        "Edit,Write,NotebookEdit,Bash",
      ];
      if (effort !== "default") {
        args.push("--effort", effort);
      }
      return {
        command: "claude",
        args,
        stdinText: prompt,
      };
    }
    case "codex": {
      const args = ["exec", "--json", "-s", "read-only", "-C", workspaceRoot, "--color", "never"];
      if (effort !== "default") {
        const codexEffort = effort === "max" ? "xhigh" : effort;
        args.push("-c", `model_reasoning_effort="${codexEffort}"`);
      }
      if (mode === "question") {
        args.push("--ephemeral");
      }
      if (codexOutputFile !== undefined) {
        args.push("-o", codexOutputFile);
      }
      args.push("-");
      return {
        command: "codex",
        args,
        stdinText: prompt,
      };
    }
    case "opencode":
      return {
        command: "opencode",
        args: ["run", "--format", "default", prompt],
      };
    case "antigravity": {
      const permissions =
        mode === "walkthrough"
          ? { allow: ["mcp(agent-codewalk/*)"], deny: ["write_file(*)", "command(*)"] }
          : { deny: ["write_file(*)", "command(*)"] };
      const args = ["--output-format", "stream-json"];
      if (effort !== "default") {
        args.push("--effort", effort);
      }
      args.push("--settings", JSON.stringify({ permissions }), "-p", prompt);
      return {
        command: "agy",
        args,
      };
    }
  }
}

const CHINESE_NARRATIVE_CONTINUITY_RULES = [
  "   - **调用链优先、严禁自底向上跳跃（极其重要）**：",
  "     * **入口先导 / 调用方先于被调函数**：严格按照真实执行调用链（入口/触发时机 → 主干调用点 → 核心被调函数 → 内部辅助算法 → 结果回写/消费）排列步骤，companion 会严格按你的发布顺序播放主线。",
  "     * **无孤儿被调函数**：在展示任何核心子模块、辅助函数、估算/规划逻辑或数据结构之前，**必须先展示是谁、在什么时机调用了它**——即便调用方代码在当前分支里未改动，也必须作为前置的 `role: \"entry\"` 或 `role: \"context\"` 步骤先落到真实调用现场。",
  "     * **主干锚定 + 下钻**：如果某阶段对应清晰的主干入口或调度函数，优先把该主干函数直接设为**带代码锚点的父步骤**，将其内部调用的关键子逻辑挂在它下面（`parentId`）；若跨多文件无单一主干，再使用概念章节（`role: \"chapter\"`，省略 `path`/`startLine`/`endLine`），且该章节第 1 个子步骤必须是触发入口或调用方。",
  "     * **每步必填 `transition`（承上启下，1 句短话、不超过 120 字）**：明确交代“上一步/调用方如何流转到当前代码块、传入了什么状态”（引用调用点时带上 `path/to/file:line` 方便点击查看）；第 1 步说明外部触发入口或执行起点。",
  "     * `overview.diagram` 自上而下的节点顺序必须与顶层主线步骤保持一致。",
].join("\n");

const CHINESE_STEP_VISUAL_RULES = [
  "   - **步骤内按需配图 `visual`（重质不重量，严禁“该写文字时硬画图”）**：",
  "     * 可选为真正复杂的关键机制步骤配置结构化 `visual`（整篇通常只给 **20%~40% 的核心步骤** 配图，如 10 步里 2~4 步，其余步骤直接省略）：",
  "       1. `pipeline`（3~6 个 `stages`，可标 `highlight: true` 指明当前代码所在阶段）：适合多阶段流水线或数据变换链。",
  "       2. `branches`（`condition` + 2~5 条 `cases`，带 `when`/`outcome`/`tone`）：适合多条件分流、状态转移或降级/fallback 路由。",
  "       3. `layout`（2~8 个 `blocks`，可选 `direction`/`weight`/`highlight`）：适合 `slab`/内存块/KV cache/张量切分、数据结构或协议分层布局。",
  "       4. `sequence`（2~3 个 `actors` + 2~6 条 `messages`）：适合跨组件调用、锁同步或异步回调握手。",
  "     * **以下场景严禁画图，必须只用简洁文字**：解释“为什么这样设计 / 权衡取舍 / 风险”、简单的单条件 guard/参数校验/错误透传/胶水接线、仅把几行顺序代码抄进方框的水图、或与 Overview 大图重复的内容。",
  "     * **图文互补**：凡是附带了 `visual` 的步骤，`explanation` 压缩为 **1~2 句精炼文字**，只交代图里看不出的设计意图、关键不变量或边界条件，严禁把图里每个节点逐字复述一遍。",
].join("\n");

const ENGLISH_NARRATIVE_CONTINUITY_RULES = [
  "   - **Entry-first, caller-before-callee narrative (critical)**:",
  "     * **Follow the real execution chain**: order steps strictly from trigger/entry -> caller call-site -> core callee -> internal helper/algorithm -> state handoff/consumer. The companion preserves your published narrative order in flow mode.",
  "     * **No orphan callees**: NEVER introduce a low-level helper, sizing/planning routine, or internal data structure before showing where and when it is invoked. Even if the caller is unchanged on this branch, include the real call-site first as a `role: \"entry\"` or `role: \"context\"` step.",
  "     * **Anchor the spine and drill down**: when a stage has a real dispatcher or entry function, prefer anchoring the parent step directly to that spine function and hanging its callees beneath it via `parentId`; use a path-less conceptual chapter (`role: \"chapter\"`) only when a stage spans multiple files without one spine, and start that chapter with the trigger/caller block.",
  "     * **Provide `transition` on every step (1 crisp sentence, <= 160 chars)**: state exactly how control or data arrives here from the previous step or caller (include clickable `path/to/file:line` caller citations when relevant); on step 1, state what triggers the entry point.",
  "     * Keep `overview.diagram` top-to-bottom order aligned with your top-level narrative order.",
].join("\n");

const ENGLISH_STEP_VISUAL_RULES = [
  "   - **Selective in-step `visual` diagrams (draw only when a visual beats prose)**:",
  "     * Optionally attach a structured `visual` only to the 20-40% of core steps whose internal flow, branching, memory layout, or cross-component interaction is genuinely clearer as a graphic (omit `visual` on all other steps):",
  "       1. `pipeline` (3-6 `stages`, optional `highlight: true` marking the current step): multi-stage data or processing pipelines.",
  "       2. `branches` (`condition` + 2-5 `cases` with `when`/`outcome`/`tone`): multi-way dispatch, fallback routing, or state branching.",
  "       3. `layout` (2-8 `blocks` with optional `direction`/`weight`/`highlight`): memory/slab/KV-cache/tensor layouts, framing, or layered structures.",
  "       4. `sequence` (2-3 `actors`, 2-6 `messages`): cross-component calls, concurrency handshakes, or async callbacks.",
  "     * **NEVER draw a visual** for explaining *why*/trade-offs/risks, simple single-check guards, config/wiring glue, literal restatements of 3 sequential lines, or anything already shown in `overview.diagram`.",
  "     * **No prose duplication**: whenever a step includes `visual`, keep `explanation` to 1-2 crisp sentences covering only the *why*, invariants, or edge cases not visible in the graphic.",
].join("\n");

const CHINESE_TECHNICAL_STYLE_RULES = [
  "   - **中文写作与术语规范（严禁机翻腔）**：",
  "     * 用自然、地道的中文工程技术语言与全角标点写讲解，像资深工程师面对面串讲一样流畅，避免英文从句直译和生硬被动语态。",
  "     * **行业通用的英文技术术语、系统/数据结构/领域专有名词必须保留英文原词，严禁字面直译**：例如 `slab`（绝不要译成「平板」）、`arena`、`slot`、`shard`、`token`、`KV cache`、`tensor`、`batch`、`worker`、`actor`、`rollout`、`checkpoint`、`hook`、`middleware`、`pipeline`、`handle`、`mutex`、`runtime`、`baseline`、`hunk`、`diff`、`anchor` 等，以及所有代码标识符、类型名、文件名、路径和工具名均保持原样。",
].join("\n");

const CHINESE_QA_STYLE_RULE =
  "使用自然地道的中文工程表达回答，避免翻译腔；行业通用的英文技术术语与专有名词保留英文原词、严禁字面直译（如 `slab` 绝不要译成「平板」，`arena`、`slot`、`shard`、`token`、`KV cache`、`worker`、`pipeline`、`hook`、`handle`、`mutex`、`runtime`、`baseline`、`hunk`、`diff` 以及所有代码标识符和路径均保持原样）。";

/** Builds a clear, language-matched prompt for generating a branch core-narrative walkthrough. */
export function buildBranchWalkthroughPrompt(options: BranchPromptOptions): string {
  const chinese = options.language.toLowerCase().startsWith("zh");
  const scopeNote =
    options.baseRef === undefined
      ? chinese
        ? "自动检测默认主分支作为基线"
        : "auto-detect the default base branch"
      : chinese
        ? `使用 baseRef="${options.baseRef}"`
        : `use baseRef="${options.baseRef}"`;
  const workingTreeNote = options.includeWorkingTree
    ? chinese
      ? "includeWorkingTree=true（包含当前工作区未提交改动）"
      : "includeWorkingTree=true (include staged/unstaged/untracked changes)"
    : chinese
      ? "includeWorkingTree=false（仅对比已提交的分支 commit）"
      : "includeWorkingTree=false (compare committed branch history only)";

  const styleGuide = styleInstruction(options.style, chinese);

  if (chinese) {
    return [
      "请使用 Agent CodeWalk MCP 工具为当前 Git 分支生成一份清晰、自顶向下的「纯核心脉络」代码讲解，不要修改任何文件。",
      "",
      "执行步骤：",
      `1. 先调用 \`inspect_branch_diff\`（${scopeNote}，${workingTreeNote}），查看分支 commit、改动文件与精确 hunk 坐标。`,
      "2. 阅读关键改动文件，**并必须用只读搜索（`grep`/`Grep`）向上追踪核心新增/修改符号的真实调用方和触发入口**（哪怕调用方文件未改动），先打通「入口 → 调用链 → 核心改动」完整脉络再挑选代码块。",
      `3. 调用 \`publish_branch_walkthrough\`（agent="${options.agent}"，保持相同的 baseRef 与 includeWorkingTree）：`,
      "   - 必须提供**图形优先、极简可读**的结构化 `overview`（禁止写一大段长文字）：",
      "     * `problem`：用 **1 句短话**（不超过 60 字）说清这个分支解决什么问题。",
      "     * `design`：用 **2~3 条极简短句**（每条换行并以 `- ` 开头，总计不超过 180 字）概括核心架构决策与权衡；具体模块关系交给 `diagram` 表达，禁止写长段落。",
      "     * `diagram`（**视觉核心，必填**）：4~8 个高层次模块/阶段节点和有向边；每个节点填简短 `label`、一句话 `detail`（不超过 25 字）和关联章节/步骤的 `stepId`；每条边务必填 2~6 字动词 `label`（如 `触发`、`校验`、`派发`、`渲染`）直观展示流转关系。",
      "     * `takeaways`：2~4 条精炼的一句话 Review 关注点或关键不变量。",
      "   - 顶层用 3~5 个主线章节或锚定主干步骤，每个主线节点下挂载 1~4 个核心代码块步骤（每块严格 5~25 行，不超过 40 行，标注 `role`: entry/core/data/wiring/guard/test/context），讲清：做了什么、为什么这样设计、与主线逻辑的映射关系、交给下一步什么。",
      CHINESE_NARRATIVE_CONTINUITY_RULES,
      CHINESE_STEP_VISUAL_RULES,
      "   - **纯核心脉络模式**：跳过机械 import、锁文件、格式化、重复样板等低信息量 hunk，companion 会自动把其余改动列到折叠清单里。",
      "   - **效率要求**：并行只读核心改动文件并定向 `grep` 追踪调用方，跳过无关文件，理清完整调用链后尽快调用 `publish_branch_walkthrough` 发布。",
      `   - 视角要求：${styleGuide}`,
      CHINESE_TECHNICAL_STYLE_RULES,
      "4. 发布成功后用一句话简短确认即可。",
    ].join("\n");
  }

  return [
    "Use the Agent CodeWalk MCP tools to publish a clear, top-down core-narrative walkthrough of the current Git branch diff. Do not modify any files.",
    "",
    "Instructions:",
    `1. Call \`inspect_branch_diff\` first (${scopeNote}, ${workingTreeNote}) to see the commits, changed files, and exact hunk coordinates.`,
    "2. Read the key changed files and use read-only search (`grep`/`Grep`) to trace the real callers and entry triggers of every core added or modified symbol—even when the caller file was not modified—before picking steps.",
    `3. Call \`publish_branch_walkthrough\` (agent="${options.agent}" with the same baseRef and includeWorkingTree):`,
    "   - Provide a **visual-first, concise** structured `overview` (never write a long wall of prose):",
    "     * `problem`: 1 crisp sentence (under 25 words) stating what this branch solves.",
    "     * `design`: 2-3 short bullet lines (each starting with `- `, under 70 words total) covering key architectural decisions; express component flows in `diagram`, not long paragraphs.",
    "     * `diagram` (**visual centerpiece, required**): 4-8 high-level component/stage nodes and directed edges; give each node a concise `label`, short `detail` (<= 8 words), and `stepId` linked to a chapter/step, and give every edge a short verb `label` (e.g. `parse`, `validate`, `dispatch`, `render`).",
    "     * `takeaways`: 2-4 crisp one-line invariants or review hotspots.",
    "   - Organize the top level into 3-5 spine steps or conceptual chapters, with 1-4 focused core code steps under each (5-25 lines each, max 40; set `role` to entry/core/data/wiring/guard/test/context) explaining what changed, why, how it maps to the overall design, and what depends on it.",
    ENGLISH_NARRATIVE_CONTINUITY_RULES,
    ENGLISH_STEP_VISUAL_RULES,
    "   - Pure core-narrative mode: skip boilerplate imports, formatting, lockfiles, and mechanical glue; the companion lists remaining hunks separately automatically.",
    "   - Stay fast: read key changed files in parallel and run targeted caller searches, skip unrelated files, and call `publish_branch_walkthrough` once the call chain is clear.",
    `   - Style focus: ${styleGuide}`,
    "   - Write clear, concise English.",
    "4. Once published, reply with a one-sentence confirmation.",
  ].join("\n");
}

/** Builds a visual-first prompt for explaining an entire codebase, feature, component, or module. */
export function buildTopicExplanationPrompt(options: TopicPromptOptions): string {
  const chinese = options.language.toLowerCase().startsWith("zh");
  if (chinese) {
    return [
      "请使用 Agent CodeWalk MCP 工具为当前代码库生成一份清晰、自顶向下的架构与核心代码流程讲解，绝对不要修改任何文件。",
      "",
      `用户想了解的主题：${options.topic}`,
      "",
      "执行步骤：",
      "1. 先只读探索代码库目录结构、真实入口/触发点，以及与上述主题直接相关的核心模块（尽量并行读取关键文件，并用 `grep`/`Grep` 查清核心函数被谁调用）。",
      "2. 理清「外部入口 → 主干调度 → 核心机制 → 状态/输出」端到端调用链路后，再组织逐块讲解。",
      `3. 调用 \`publish_explanation\`（agent="${options.agent}"，\`topic\` 填用户的主题，\`title\` 与 \`summary\` 清晰概括核心结论）：`,
      "   - 必须提供**图形优先、极简可读**的结构化 `overview`（禁止写一大段长文字）：",
      "     * `problem`：用 **1 句短话**（不超过 60 字）说清该代码库、功能或模块的核心职责与解决的问题。",
      "     * `design`：用 **2~3 条极简短句**（每条换行并以 `- ` 开头，总计不超过 180 字）概括整体分层、核心机制或关键设计权衡；具体调用与数据流交给 `diagram` 表达，禁止写长段落。",
      "     * `diagram`（**视觉核心，必填**）：4~8 个高层次组件/阶段节点和有向边；每个节点填简短 `label`、一句话 `detail`（不超过 25 字）和关联章节/步骤的 `stepId`；每条边务必填 2~6 字动词 `label`（如 `接收`、`调度`、`读写`、`渲染`）直观展示主流程。",
      "     * `takeaways`：2~4 条精炼的一句话关键不变量、状态边界或阅读要点。",
      "   - 顶层用 3~5 个主线章节或锚定主干步骤，每个主线节点下挂载 1~4 个核心代码块步骤（每块严格 5~25 行，不超过 40 行，标注 `role`: entry/core/data/wiring/guard/test/context，并用 `flowAfter` 标明同级执行依赖），讲清：这段代码在流程中做什么、为什么这样设计、与本章总体逻辑的映射关系、如何流转到下一步。",
      CHINESE_NARRATIVE_CONTINUITY_RULES,
      CHINESE_STEP_VISUAL_RULES,
      "   - 所有代码块步骤必须指向仓库中真实存在的精确行号，聚焦最核心的 6~15 个代码块，跳过无关样板与琐碎工具函数。",
      CHINESE_TECHNICAL_STYLE_RULES,
      "4. 发布成功后用一句话简短确认即可。",
    ].join("\n");
  }

  return [
    "Use the Agent CodeWalk MCP tools to publish a clear, top-down architecture and code-flow walkthrough of this codebase. Do not modify any files.",
    "",
    `Topic requested by the user: ${options.topic}`,
    "",
    "Instructions:",
    "1. Inspect the repository layout, real entry points/triggers, and the core modules relevant to the requested topic in read-only mode (read key files in parallel and use `grep`/`Grep` to trace callers).",
    "2. Map the end-to-end execution chain (entry -> spine dispatcher -> core logic -> helpers -> outputs) before selecting code blocks.",
    `3. Call \`publish_explanation\` (agent="${options.agent}", set \`topic\` to the user's request, and write a concise \`title\` and \`summary\`):`,
    "   - Provide a **visual-first, concise** structured `overview` (never write a long wall of prose):",
    "     * `problem`: 1 crisp sentence (under 25 words) stating what this codebase, feature, or module is responsible for.",
    "     * `design`: 2-3 short bullet lines (each starting with `- `, under 70 words total) covering core layers and key architectural decisions; express flows in `diagram`, not long paragraphs.",
    "     * `diagram` (**visual centerpiece, required**): 4-8 high-level component/stage nodes and directed edges; give each node a concise `label`, short `detail` (<= 8 words), and `stepId` linked to a chapter/step, and give every edge a short verb `label` (e.g. `parse`, `schedule`, `dispatch`, `render`).",
    "     * `takeaways`: 2-4 crisp one-line invariants, boundaries, or key mental-model points.",
    "   - Organize the top level into 3-5 spine steps or conceptual chapters, with 1-4 focused core code steps under each (5-25 lines each, max 40; set `role` to entry/core/data/wiring/guard/test/context and use `flowAfter` for sibling flow dependencies) explaining what the block does, why it is designed that way, how it maps to the overall flow, and what runs next.",
    ENGLISH_NARRATIVE_CONTINUITY_RULES,
    ENGLISH_STEP_VISUAL_RULES,
    "   - Every anchored step must point to real current line ranges; focus on the 6-15 core blocks that carry the mechanism.",
    "   - Write clear, concise English.",
    "4. Once published, reply with a one-sentence confirmation.",
  ].join("\n");
}

/** Builds an incremental prompt that updates an existing walkthrough based only on new commits. */
export function buildUpdateWalkthroughPrompt(options: UpdatePromptOptions): string {
  const chinese = options.language.toLowerCase().startsWith("zh");
  const workingTreeNote = options.includeWorkingTree
    ? chinese
      ? "includeWorkingTree=true（包含当前工作区未提交改动）"
      : "includeWorkingTree=true (include uncommitted workspace edits)"
    : chinese
      ? "includeWorkingTree=false（仅对比已提交的新 commit）"
      : "includeWorkingTree=false (compare committed changes only)";

  if (chinese) {
    return [
      "请使用 Agent CodeWalk MCP 工具，基于最新提交**增量更新**已有代码讲解，不要从头重写未受影响的部分，也绝对不要修改任何仓库文件。",
      "",
      `目标已有讲解 ID：\`${options.walkthrough.id}\`（类型：${options.walkthrough.kind}，标题：${options.walkthrough.title}）`,
      "",
      "执行步骤：",
      `1. 先调用 \`inspect_walkthrough_delta\`（walkthroughId="${options.walkthrough.id}"，${workingTreeNote}），获取新提交列表、增量改动文件与每个已有步骤的受影响分类（\`unchanged\` / \`shifted\` / \`modified\` / \`deleted\`）。`,
      "2. **省时高效只读**：只阅读 `deltaFiles` 中改动到的文件，以及新引入核心符号的调用方（用于维持入口先导链路）；**严禁重读所有步骤都为 `unchanged` 或 `shifted` 的无关文件**。",
      `3. 调用 \`update_walkthrough\`（baseWalkthroughId="${options.walkthrough.id}"，agent="${options.agent}"，保持相同 includeWorkingTree）：`,
      "   - **只传补丁，不要重发未改步骤**：",
      "     * `unchanged` 与 `shifted` 步骤由 companion 自动原样继承并自动修正漂移行号，**无需放入 `updateSteps`**（除非新提交让你需要微调其措辞或 `transition`）。",
      "     * `modified` 步骤放入 `updateSteps`，**保留原 `id`**，更新精确新行号、`explanation`、`transition` 和按需的 `visual`。",
      "     * `deleted` 或已废弃的步骤放入 `removeStepIds`。",
      "     * 新提交引入的核心逻辑放入 `addSteps`（写清 `parentId`、`insertAfter` 或通过 `stepOrder` 排好顺序，补齐入口/调用方与 `transition`）。",
      "     * 仅当新提交改变了总体目标、核心架构、关键要点或架构图节点映射（或删除了被架构图引用的步骤）时，才传新的 `overview`；否则省略自动沿用。",
      "     * 若 `inspect_walkthrough_delta` 返回 `strategy: \"rewrite-recommended\"`，允许大范围重组章节与步骤以保持脉络清晰。",
      "     * 务必填写简洁的 `updateSummary`（1~2 句话说明这次新提交带来了哪些讲解更新）。",
      CHINESE_NARRATIVE_CONTINUITY_RULES,
      CHINESE_STEP_VISUAL_RULES,
      CHINESE_TECHNICAL_STYLE_RULES,
      "4. 更新发布成功后用一句话简短确认即可。",
    ].join("\n");
  }

  return [
    "Use the Agent CodeWalk MCP tools to **incrementally update** an existing walkthrough based on new commits without rewriting unaffected sections. Never modify any files.",
    "",
    `Base walkthrough ID: \`${options.walkthrough.id}\` (kind: ${options.walkthrough.kind}, title: ${options.walkthrough.title})`,
    "",
    "Instructions:",
    `1. Call \`inspect_walkthrough_delta\` first (walkthroughId="${options.walkthrough.id}", ${workingTreeNote}) to see the new commits, delta files, and per-step impact classification (\`unchanged\`, \`shifted\`, \`modified\`, \`deleted\`).`,
    "2. **Read only what changed**: read the files in `deltaFiles` plus targeted caller searches for newly introduced symbols; do NOT re-read untouched files whose steps are all `unchanged` or `shifted`.",
    `3. Call \`update_walkthrough\` (baseWalkthroughId="${options.walkthrough.id}", agent="${options.agent}", matching includeWorkingTree):`,
    "   - **Submit only incremental patches**:",
    "     * Omit `unchanged` and `shifted` steps—the companion carries them over automatically and relocates shifted line numbers deterministically.",
    "     * Put every `modified` step in `updateSteps`, **keeping its original `id`** so existing Q&A threads stay attached, and update its line range, `explanation`, `transition`, and optional `visual`.",
    "     * Put `deleted` or obsolete step IDs in `removeStepIds`.",
    "     * Put new core code blocks introduced by the new commits in `addSteps` (set `parentId` and `insertAfter`, or pass `stepOrder`).",
    "     * Pass `overview` ONLY if the new commits changed the overall problem, design, takeaways, or diagram links (or if a removed step was referenced by `overview.diagram`).",
    "     * If `inspect_walkthrough_delta` reports `strategy: \"rewrite-recommended\"`, feel free to reorganize chapters so the narrative stays cohesive.",
    "     * Provide a concise 1-2 sentence `updateSummary` explaining what changed in this revision.",
    ENGLISH_NARRATIVE_CONTINUITY_RULES,
    ENGLISH_STEP_VISUAL_RULES,
    "   - Write clear, concise English.",
    "4. Once published, reply with a one-sentence confirmation.",
  ].join("\n");
}

function styleInstruction(style: BranchWalkthroughStyle, chinese: boolean): string {
  if (chinese) {
    switch (style) {
      case "core":
        return "先讲清楚总体设计与主线流转，聚焦最核心的 6~14 个代码块。";
      case "review":
        return "以资深 Reviewer 视角重点剖析边界条件、错误处理、并发/状态一致性、向后兼容与潜在风险。";
      case "onboarding":
        return "面向初次接触该模块的读者，适当补充 2~4 个未改动的关键上下游调用 context 块。";
    }
  }
  switch (style) {
    case "core":
      return "Prioritize the overall design and the 6-14 core code blocks carrying the main story.";
    case "review":
      return "Emphasize invariants, edge cases, failure recovery, concurrency, compatibility, and behavioral risks.";
    case "onboarding":
      return "Include 2-4 unchanged context blocks for key callers or contracts so a newcomer can follow end to end.";
  }
}

/** Builds a focused, token-efficient prompt for a follow-up question on the overview or a step. */
export function buildQuestionPrompt(options: QuestionPromptOptions): string {
  const chinese = options.language.toLowerCase().startsWith("zh");
  const { walkthrough, step } = options;
  const sections: string[] = [
    chinese
      ? "你正在协助用户阅读 Agent CodeWalk 代码讲解。请以只读方式回答用户的追问，绝对不要修改任何文件。"
      : "You are helping the user read an Agent CodeWalk walkthrough. Answer their follow-up question in read-only mode; never modify any files.",
    "",
    `## Walkthrough: ${walkthrough.title}`,
    `Summary: ${walkthrough.summary}`,
  ];

  if (walkthrough.branchScope !== undefined) {
    sections.push(
      `Branch: ${walkthrough.branchScope.branch} vs ${walkthrough.branchScope.baseRef} (${String(walkthrough.branchScope.changedFileCount)} files, +${String(walkthrough.branchScope.additions)}/-${String(walkthrough.branchScope.deletions)})`,
    );
  }
  if (walkthrough.overview !== undefined) {
    sections.push(`Problem: ${walkthrough.overview.problem}`);
    sections.push(`Overall Design: ${walkthrough.overview.design}`);
  }

  if (step !== undefined) {
    sections.push("");
    sections.push(`## Current Step: ${step.title} (${step.id})`);
    if (options.breadcrumbs.length > 0) {
      sections.push(`Location in narrative: ${options.breadcrumbs.join(" > ")} > ${step.title}`);
    }
    if (step.path !== undefined && step.anchor !== undefined) {
      sections.push(
        `File: ${step.path}:${String(step.anchor.startLine)}-${String(step.anchor.endLine)} (${step.changeKind})`,
      );
    }
    if (step.transition !== undefined) {
      sections.push(`Transition from previous step: ${step.transition}`);
    }
    sections.push(`Walkthrough explanation:\n${step.explanation}`);
    if (options.codeSnippet !== undefined && options.codeSnippet.trim().length > 0) {
      sections.push(`Current code block:\n\`\`\`\n${options.codeSnippet}\n\`\`\``);
    }
    if (step.previousText !== undefined) {
      sections.push(`Replaced baseline text:\n\`\`\`\n${step.previousText}\n\`\`\``);
    }
  } else {
    sections.push("");
    sections.push("## Target: Overall Design Overview");
  }

  if (options.selectionPath !== undefined && options.selectionRange !== undefined) {
    sections.push(`Selected excerpt: ${options.selectionPath}:${options.selectionRange}`);
  }

  const recentHistory = options.history.slice(-6);
  if (recentHistory.length > 0) {
    sections.push("");
    sections.push("## Prior Q&A on this section");
    for (const turn of recentHistory) {
      sections.push(`${turn.role === "user" ? "User" : "Assistant"}: ${turn.text}`);
    }
  }

  sections.push("");
  sections.push(`## User Question\n${options.question}`);
  sections.push("");
  sections.push(
    chinese
      ? `回答要求：直接、清晰、紧扣总体设计与代码事实；若需要核实仓库内其他调用方或定义，可直接只读查阅代码；引用其他文件位置时请使用 \`path/to/file:line\` 或 \`path/to/file:start-end\` 格式方便点击跳转；${CHINESE_QA_STYLE_RULE}`
      : "Answer directly and concisely, grounded in the repository. Use read-only tools if you need to check callers or definitions. Cite code locations as `path/to/file:line` or `path/to/file:start-end` so the reader can click to jump directly there.",
  );

  return sections.join("\n");
}

interface WalkthroughRunOptions {
  readonly language: string;
  readonly preferredAgent: PreferredAgent;
  readonly effort?: ReasoningEffort;
  readonly timeoutMs?: number;
}

interface WalkthroughRunDeps {
  readonly checkExists?: ExecutableChecker;
  readonly execute?: CliExecutor;
  readonly signal?: AbortSignal;
  readonly onOutput?: (chunk: string) => void;
  readonly onProgress?: (update: AgentProgressUpdate) => void;
  readonly onAgentSelected?: (agent: LocalCliAgent) => void;
}

async function runWalkthroughWithAgent(
  workspaceRoot: string,
  options: WalkthroughRunOptions,
  buildPrompt: (agent: LocalCliAgent) => string,
  deps: WalkthroughRunDeps,
): Promise<AgentRunResult> {
  const agent = await detectLocalAgent(options.preferredAgent, deps.checkExists);
  if (agent === undefined) {
    throw new Error(missingAgentMessage(options.preferredAgent, options.language));
  }
  deps.onAgentSelected?.(agent);
  const prompt = buildPrompt(agent);
  const execute = deps.execute ?? defaultCliExecutor;
  return executeWithAgent(agent, workspaceRoot, "walkthrough", prompt, {
    execute,
    language: options.language,
    effort: options.effort ?? "default",
    timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MILLISECONDS,
    ...(deps.signal === undefined ? {} : { signal: deps.signal }),
    ...(deps.onOutput === undefined ? {} : { onOutput: deps.onOutput }),
    ...(deps.onProgress === undefined ? {} : { onProgress: deps.onProgress }),
  });
}

/** Runs a local agent CLI to generate and publish a branch walkthrough via MCP. */
export async function runBranchWalkthrough(
  workspaceRoot: string,
  options: Omit<BranchPromptOptions, "agent"> & WalkthroughRunOptions,
  deps: WalkthroughRunDeps = {},
): Promise<AgentRunResult> {
  return runWalkthroughWithAgent(
    workspaceRoot,
    options,
    (agent) => buildBranchWalkthroughPrompt({ ...options, agent }),
    deps,
  );
}

/** Runs a local agent CLI to explore the codebase and publish a topic walkthrough via MCP. */
export async function runTopicExplanation(
  workspaceRoot: string,
  options: Omit<TopicPromptOptions, "agent"> & WalkthroughRunOptions,
  deps: WalkthroughRunDeps = {},
): Promise<AgentRunResult> {
  return runWalkthroughWithAgent(
    workspaceRoot,
    options,
    (agent) => buildTopicExplanationPrompt({ ...options, agent }),
    deps,
  );
}

/** Runs a local agent CLI to incrementally update an existing walkthrough for new commits. */
export async function runUpdateWalkthrough(
  workspaceRoot: string,
  options: Omit<UpdatePromptOptions, "agent"> & WalkthroughRunOptions,
  deps: WalkthroughRunDeps = {},
): Promise<AgentRunResult> {
  return runWalkthroughWithAgent(
    workspaceRoot,
    options,
    (agent) => buildUpdateWalkthroughPrompt({ ...options, agent }),
    deps,
  );
}

/** Runs a strictly read-only local agent CLI turn to answer a follow-up question. */
export async function runFollowUpQuestion(
  workspaceRoot: string,
  options: QuestionPromptOptions & {
    readonly preferredAgent: PreferredAgent;
    readonly effort?: ReasoningEffort;
    readonly timeoutMs?: number;
  },
  deps: {
    readonly checkExists?: ExecutableChecker;
    readonly execute?: CliExecutor;
    readonly signal?: AbortSignal;
    readonly onOutput?: (chunk: string) => void;
    readonly onProgress?: (update: AgentProgressUpdate) => void;
  } = {},
): Promise<AgentRunResult> {
  const agent = await detectLocalAgent(options.preferredAgent, deps.checkExists);
  if (agent === undefined) {
    throw new Error(missingAgentMessage(options.preferredAgent, options.language));
  }
  const prompt = buildQuestionPrompt(options);
  const execute = deps.execute ?? defaultCliExecutor;
  return executeWithAgent(agent, workspaceRoot, "question", prompt, {
    execute,
    language: options.language,
    effort: options.effort ?? "default",
    timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MILLISECONDS,
    ...(deps.signal === undefined ? {} : { signal: deps.signal }),
    ...(deps.onOutput === undefined ? {} : { onOutput: deps.onOutput }),
    ...(deps.onProgress === undefined ? {} : { onProgress: deps.onProgress }),
  });
}

async function executeWithAgent(
  agent: LocalCliAgent,
  workspaceRoot: string,
  mode: "walkthrough" | "question",
  prompt: string,
  options: {
    readonly execute: CliExecutor;
    readonly language: string;
    readonly effort: ReasoningEffort;
    readonly timeoutMs: number;
    readonly signal?: AbortSignal;
    readonly onOutput?: (chunk: string) => void;
    readonly onProgress?: (update: AgentProgressUpdate) => void;
  },
): Promise<AgentRunResult> {
  const codexOutputFile =
    agent === "codex" && mode === "question"
      ? path.join(os.tmpdir(), `agent-codewalk-answer-${randomUUID()}.txt`)
      : undefined;
  const invocation = buildCliInvocation(
    agent,
    workspaceRoot,
    mode,
    prompt,
    codexOutputFile,
    options.effort,
  );
  const tracker = createAgentStreamTracker(
    agent,
    workspaceRoot,
    options.language,
    options.onProgress,
  );
  try {
    const result = await options.execute({
      command: invocation.command,
      args: invocation.args,
      cwd: workspaceRoot,
      ...(invocation.stdinText === undefined ? {} : { stdinText: invocation.stdinText }),
      timeoutMs: options.timeoutMs,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      onOutput: (chunk) => {
        tracker.push(chunk);
        options.onOutput?.(chunk);
      },
    });
    if (!tracker.hasReceivedOutput() && result.stdout.length > 0) {
      tracker.push(result.stdout);
    }
    tracker.flush();
    if (result.exitCode !== 0) {
      const parsedText = tracker.finalText()?.trim() ?? "";
      const detail =
        tracker.error() ??
        (result.stderr.trim() ||
          parsedText ||
          result.stdout.trim() ||
          `exit code ${String(result.exitCode)}`);
      throw new Error(`${agentDisplayName(agent)} exited with an error: ${detail}`);
    }
    const streamError = tracker.error();
    const extracted = tracker.finalText()?.trim();
    if (streamError !== undefined && (extracted === undefined || extracted.length === 0)) {
      throw new Error(`${agentDisplayName(agent)} exited with an error: ${streamError}`);
    }
    let text = extracted ?? result.stdout.trim();
    if (codexOutputFile !== undefined) {
      const fileText = await readOptionalText(codexOutputFile);
      if (fileText !== undefined && fileText.trim().length > 0) {
        text = fileText.trim();
      }
    }
    return { agent, text };
  } finally {
    if (codexOutputFile !== undefined) {
      await fs.rm(codexOutputFile, { force: true });
    }
  }
}

/**
 * Parses streaming NDJSON events emitted by Antigravity, Claude Code, and Codex into
 * human-readable progress milestones and extracts the clean final text response.
 */
export function createAgentStreamTracker(
  agent: LocalCliAgent,
  workspaceRoot: string,
  language: string,
  onProgress?: (update: AgentProgressUpdate) => void,
): AgentStreamTracker {
  const chinese = language.toLowerCase().startsWith("zh");
  const normalizedRoot = `${path.resolve(workspaceRoot).replaceAll("\\", "/").replace(/\/+$/u, "")}/`;
  const seenFiles = new Set<string>();
  let buffer = "";
  let received = false;
  let turns = 0;
  let resultText: string | undefined;
  let resultError: string | undefined;

  const emit = (stage: string, detail?: string): void => {
    onProgress?.({
      stage,
      ...(detail === undefined ? {} : { detail }),
      filesRead: seenFiles.size,
      turns,
    });
  };

  const toWorkspaceFile = (raw: unknown): string | undefined => {
    if (typeof raw !== "string" || raw.trim().length === 0) {
      return undefined;
    }
    const normalized = raw.replaceAll("\\", "/");
    if (normalized.startsWith(normalizedRoot)) {
      const rel = normalized.slice(normalizedRoot.length);
      if (rel.length > 0) {
        seenFiles.add(rel);
        return rel;
      }
    }
    if (!path.isAbsolute(raw) && !normalized.startsWith("..")) {
      seenFiles.add(normalized);
      return normalized;
    }
    return undefined;
  };

  const emitTool = (toolName: string, rawPath?: unknown): void => {
    if (toolName.includes("inspect_branch_diff")) {
      emit(
        chinese
          ? "正在获取分支 Diff（inspect_branch_diff）…"
          : "Inspecting branch diff (inspect_branch_diff)…",
        "inspect_branch_diff",
      );
      return;
    }
    if (toolName.includes("publish_branch_walkthrough")) {
      emit(
        chinese
          ? "正在发布分支讲解（publish_branch_walkthrough）…"
          : "Publishing branch walkthrough…",
        "publish_branch_walkthrough",
      );
      return;
    }
    if (toolName.includes("publish_explanation")) {
      emit(
        chinese ? "正在发布代码讲解…" : "Publishing code explanation…",
        "publish_explanation",
      );
      return;
    }
    if (toolName === "read_file" || toolName === "view_file" || toolName === "Read") {
      const file = toWorkspaceFile(rawPath);
      if (file !== undefined) {
        emit(
          chinese ? `正在阅读 ${file}…` : `Reading ${file}…`,
          chinese ? `阅读 ${file}` : `Read ${file}`,
        );
      } else {
        emit(chinese ? "正在加载工具定义…" : "Loading tool schema…");
      }
      return;
    }
    if (
      toolName === "grep_search" ||
      toolName === "find_by_name" ||
      toolName === "list_dir" ||
      toolName === "Grep" ||
      toolName === "Glob"
    ) {
      emit(
        chinese ? "正在检索代码上下文…" : "Searching codebase context…",
        chinese ? "检索上下文" : "Search context",
      );
    }
  };

  const emitTurn = (): void => {
    turns += 1;
    emit(
      chinese
        ? `正在分析设计与代码脉络（第 ${String(turns)} 轮）…`
        : `Analyzing design & code narrative (turn ${String(turns)})…`,
    );
  };

  const handleLine = (rawLine: string): void => {
    const line = rawLine.trim();
    if (!line.startsWith("{")) {
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return;
    }
    const obj = asRecord(parsed);
    if (obj === undefined) {
      return;
    }
    if (agent === "antigravity") {
      handleAntigravity(obj);
    } else if (agent === "claude-code") {
      handleClaude(obj);
    } else if (agent === "codex") {
      handleCodex(obj);
    }
  };

  const handleAntigravity = (obj: Record<string, unknown>): void => {
    const event = obj.event;
    if (event === "init") {
      emit(
        chinese ? "已连接 Antigravity，正在开始分析…" : "Connected to Antigravity…",
        chinese ? "连接 Antigravity" : "Connected Antigravity",
      );
      return;
    }
    if (event === "step_update") {
      const step = asRecord(obj.step_update);
      if (step === undefined) {
        return;
      }
      if (step.step_type === "tool" && step.state === "ACTIVE") {
        const info = asRecord(step.tool_info);
        const params = asRecord(info?.parameters);
        const toolName =
          step.tool_name === "call_mcp_tool" && typeof params?.ToolName === "string"
            ? params.ToolName
            : typeof step.tool_name === "string"
              ? step.tool_name
              : "";
        emitTool(toolName, params?.Path ?? params?.AbsolutePath);
      } else if (step.step_type === "agent_response" && step.state === "DONE") {
        emitTurn();
      }
      return;
    }
    if (event === "result") {
      const res = asRecord(obj.result);
      if (typeof res?.response === "string") {
        resultText = res.response;
      }
      if (res?.status === "ERROR" && typeof res.error === "string" && res.error.length > 0) {
        resultError = res.error;
      }
    }
  };

  const handleClaude = (obj: Record<string, unknown>): void => {
    if (obj.type === "system" && obj.subtype === "init") {
      emit(
        chinese ? "已连接 Claude Code，正在开始分析…" : "Connected to Claude Code…",
        chinese ? "连接 Claude Code" : "Connected Claude Code",
      );
      return;
    }
    if (obj.type === "assistant") {
      const message = asRecord(obj.message);
      const content = Array.isArray(message?.content) ? message.content : [];
      let sawTool = false;
      for (const entry of content) {
        const block = asRecord(entry);
        if (block?.type === "tool_use" && typeof block.name === "string") {
          sawTool = true;
          const input = asRecord(block.input);
          emitTool(block.name, input?.file_path);
        }
      }
      if (!sawTool) {
        emitTurn();
      }
      return;
    }
    if (obj.type === "result") {
      if (typeof obj.result === "string") {
        resultText = obj.result;
      }
      if (obj.is_error === true) {
        const errors = Array.isArray(obj.errors)
          ? obj.errors.filter((entry): entry is string => typeof entry === "string")
          : [];
        resultError = errors[0] ?? (typeof obj.result === "string" ? obj.result : undefined);
      }
    }
  };

  const handleCodex = (obj: Record<string, unknown>): void => {
    if (obj.type === "thread.started") {
      emit(
        chinese ? "已连接 Codex，正在开始分析…" : "Connected to Codex…",
        chinese ? "连接 Codex" : "Connected Codex",
      );
      return;
    }
    if (obj.type === "item.started" || obj.type === "item.completed") {
      const item = asRecord(obj.item);
      if (item === undefined) {
        return;
      }
      if (item.type === "mcp_tool_call" && typeof item.tool === "string") {
        emitTool(item.tool);
      } else if (item.type === "command_execution" && obj.type === "item.started") {
        emit(
          chinese ? "正在只读检索仓库信息…" : "Inspecting repository…",
          chinese ? "检索仓库" : "Inspect repo",
        );
      } else if (item.type === "reasoning" && obj.type === "item.completed") {
        emitTurn();
      } else if (item.type === "agent_message" && typeof item.text === "string") {
        resultText = item.text;
      }
    }
  };

  return {
    push: (chunk: string): void => {
      received = true;
      buffer += chunk;
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        handleLine(line);
      }
    },
    flush: (): void => {
      if (buffer.length > 0) {
        handleLine(buffer);
        buffer = "";
      }
    },
    hasReceivedOutput: () => received,
    finalText: () => resultText,
    error: () => resultError,
  };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function missingAgentMessage(preferred: PreferredAgent, language: string): string {
  const chinese = language.toLowerCase().startsWith("zh");
  if (preferred === "auto") {
    return chinese
      ? "未检测到本机已安装的 Claude Code、Codex、OpenCode 或 Antigravity CLI。请先安装其中之一并运行「配置 Agent 集成」。"
      : "No local Claude Code, Codex, OpenCode, or Antigravity CLI was found on PATH. Install one and run Setup Agent Integrations first.";
  }
  const name = agentDisplayName(preferred);
  return chinese
    ? `未找到所选的 ${name} CLI（${EXECUTABLES[preferred]}）。请检查 PATH 或在设置中切换 agentCodeWalk.preferredAgent。`
    : `Configured agent ${name} (${EXECUTABLES[preferred]}) was not found on PATH. Check PATH or change agentCodeWalk.preferredAgent.`;
}

async function readOptionalText(target: string): Promise<string | undefined> {
  try {
    return await fs.readFile(target, "utf8");
  } catch {
    return undefined;
  }
}

/** Default PATH-based executable check used when no test double is supplied. */
export async function defaultExecutableExists(name: string): Promise<boolean> {
  const extensions =
    process.platform === "win32" ? (process.env.PATHEXT ?? ".EXE;.CMD").split(";") : [""];
  for (const directory of (process.env.PATH ?? "").split(path.delimiter)) {
    if (directory.length === 0) {
      continue;
    }
    for (const extension of extensions) {
      for (const candidate of [
        path.join(directory, `${name}${extension.toLowerCase()}`),
        path.join(directory, `${name}${extension}`),
      ]) {
        try {
          await fs.access(candidate);
          return true;
        } catch {
          continue;
        }
      }
    }
  }
  return false;
}

/**
 * Default child-process executor with abort and optional inactivity-timeout cleanup.
 *
 * When `timeoutMs <= 0`, no automatic timeout is enforced so deep reasoning runs finish
 * undisturbed until exit or explicit cancellation. When `timeoutMs > 0`, the timer resets
 * on every stdout/stderr chunk so an actively streaming agent is never killed mid-flight.
 */
export function defaultCliExecutor(input: CliExecutionInput): Promise<CliExecutionResult> {
  return new Promise((resolve, reject) => {
    if (input.signal?.aborted === true) {
      reject(new Error("Operation canceled."));
      return;
    }
    const child = spawn(input.command, [...input.args], {
      cwd: input.cwd,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timer: NodeJS.Timeout | undefined;

    const clearTimer = (): void => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
    };

    const finish = (callback: () => void): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimer();
      input.signal?.removeEventListener("abort", onAbort);
      callback();
    };

    const armInactivityTimer = (): void => {
      if (input.timeoutMs <= 0) {
        return;
      }
      clearTimer();
      timer = setTimeout(() => {
        child.kill("SIGTERM");
        finish(() =>
          reject(
            new Error(
              `${input.command} became inactive for ${String(Math.round(input.timeoutMs / 1000))}s.`,
            ),
          ),
        );
      }, input.timeoutMs);
    };

    const onAbort = (): void => {
      child.kill("SIGTERM");
      finish(() => reject(new Error("Operation canceled.")));
    };

    armInactivityTimer();
    input.signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      armInactivityTimer();
      stdout += chunk;
      input.onOutput?.(chunk);
    });
    child.stderr.on("data", (chunk: string) => {
      armInactivityTimer();
      stderr += chunk;
    });
    child.on("error", (error) => {
      finish(() => reject(error));
    });
    child.on("close", (code) => {
      finish(() => resolve({ exitCode: code ?? 1, stdout, stderr }));
    });

    if (input.stdinText !== undefined) {
      child.stdin.write(input.stdinText);
    }
    child.stdin.end();
  });
}
