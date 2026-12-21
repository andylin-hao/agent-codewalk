import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

import type {
  BranchWalkthroughStyle,
  LocalCliAgent,
  PreferredAgent,
  ThreadMessage,
  Walkthrough,
  WalkthroughStep,
} from "./types.js";

const BRANCH_TIMEOUT_MILLISECONDS = 300_000;
const QUESTION_TIMEOUT_MILLISECONDS = 120_000;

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
 * Builds the non-interactive CLI invocation for either branch walkthrough generation or
 * strictly read-only follow-up Q&A.
 */
export function buildCliInvocation(
  agent: LocalCliAgent,
  workspaceRoot: string,
  mode: "walkthrough" | "question",
  prompt: string,
  codexOutputFile?: string,
): { readonly command: string; readonly args: readonly string[]; readonly stdinText?: string } {
  switch (agent) {
    case "claude-code": {
      const allowed =
        mode === "walkthrough"
          ? "Read,Glob,Grep,mcp__agent-codewalk__inspect_branch_diff,mcp__agent-codewalk__publish_branch_walkthrough,mcp__agent-codewalk__publish_explanation"
          : "Read,Glob,Grep";
      return {
        command: "claude",
        args: [
          "-p",
          "--output-format",
          "text",
          "--permission-mode",
          "dontAsk",
          "--allowedTools",
          allowed,
          "--disallowedTools",
          "Edit,Write,NotebookEdit,Bash",
        ],
        stdinText: prompt,
      };
    }
    case "codex": {
      const args = ["exec", "-s", "read-only", "-C", workspaceRoot, "--color", "never"];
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
      const args = ["--output-format", "text", "--mode", "plan"];
      if (mode === "walkthrough") {
        args.push(
          "--settings",
          JSON.stringify({ permissions: { allow: ["mcp(agent-codewalk/*)"] } }),
        );
      }
      args.push("-p", prompt);
      return {
        command: "agy",
        args,
      };
    }
  }
}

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
      "2. 阅读关键改动文件及其必要上下文，先理清整体设计思路，再组织逐块代码讲解。",
      `3. 调用 \`publish_branch_walkthrough\`（agent="${options.agent}"，保持相同的 baseRef 与 includeWorkingTree）：`,
      "   - 必须提供结构化 `overview`：",
      "     * `problem`：这个分支要解决什么问题（1~3 句）。",
      "     * `design`：总体设计思路、变更前后架构对比与核心权衡（3~6 句，让人未看代码前就能理解全局）。",
      "     * `takeaways`：2~5 条关键不变量、注意事项或 Review 重点。",
      "     * `diagram`：3~7 个高层次模块/阶段节点和流转边，把关键节点通过 `stepId` 关联到对应章节或步骤。",
      "   - 顶层用 3~5 个概念章节（省略 `path`/`startLine`/`endLine`，设 `role: \"chapter\"`），按理解逻辑顺序串联整条主线。",
      "   - 每个章节下挂载 1~4 个核心代码块步骤（每块严格 5~25 行，不超过 40 行，标注 `role`: entry/core/data/wiring/guard/test/context），讲清：做了什么、为什么这样设计、与本章总体逻辑的映射关系、交给下一步什么。",
      "   - **纯核心脉络模式**：跳过机械 import、锁文件、格式化、重复样板等低信息量 hunk，companion 会自动把其余改动列到折叠清单里。",
      `   - 视角要求：${styleGuide}`,
      "   - 使用清晰流畅的简体中文和全角标点，标识符、路径与工具名保持原样。",
      "4. 发布成功后用一句话简短确认即可。",
    ].join("\n");
  }

  return [
    "Use the Agent CodeWalk MCP tools to publish a clear, top-down core-narrative walkthrough of the current Git branch diff. Do not modify any files.",
    "",
    "Instructions:",
    `1. Call \`inspect_branch_diff\` first (${scopeNote}, ${workingTreeNote}) to see the commits, changed files, and exact hunk coordinates.`,
    "2. Read the key changed files and necessary surrounding context to understand the overall design before selecting blocks.",
    `3. Call \`publish_branch_walkthrough\` (agent="${options.agent}" with the same baseRef and includeWorkingTree):`,
    "   - Provide a structured `overview`:",
    "     * `problem`: what problem or requirement this branch addresses (1-3 sentences).",
    "     * `design`: overall architecture, before-vs-after mental model, and core trade-offs (3-6 sentences).",
    "     * `takeaways`: 2-5 key invariants, trade-offs, or review hotspots.",
    "     * `diagram`: 3-7 high-level component/stage nodes and directed edges, linking key nodes via `stepId` to chapters or steps.",
    "   - Organize the top level into 3-5 conceptual chapters (omit `path`, `startLine`, `endLine`, and set `role: \"chapter\"`).",
    "   - Under each chapter, include 1-4 focused core code steps (5-25 lines each, max 40; set `role` to entry/core/data/wiring/guard/test/context) explaining what changed, why, how it maps to the overall design, and what depends on it.",
    "   - Pure core-narrative mode: skip boilerplate imports, formatting, lockfiles, and mechanical glue; the companion lists remaining hunks separately automatically.",
    `   - Style focus: ${styleGuide}`,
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
      ? "回答要求：直接、清晰、紧扣总体设计与代码事实；若需要核实仓库内其他调用方或定义，可直接只读查阅代码；引用其他文件位置时请使用 `path/to/file:line` 或 `path/to/file:start-end` 格式方便点击跳转；使用简体中文回答。"
      : "Answer directly and concisely, grounded in the repository. Use read-only tools if you need to check callers or definitions. Cite code locations as `path/to/file:line` or `path/to/file:start-end` so the reader can click to jump directly there.",
  );

  return sections.join("\n");
}

/** Runs a local agent CLI to generate and publish a branch walkthrough via MCP. */
export async function runBranchWalkthrough(
  workspaceRoot: string,
  options: Omit<BranchPromptOptions, "agent"> & { readonly preferredAgent: PreferredAgent },
  deps: {
    readonly checkExists?: ExecutableChecker;
    readonly execute?: CliExecutor;
    readonly signal?: AbortSignal;
    readonly onOutput?: (chunk: string) => void;
    readonly onAgentSelected?: (agent: LocalCliAgent) => void;
  } = {},
): Promise<AgentRunResult> {
  const agent = await detectLocalAgent(options.preferredAgent, deps.checkExists);
  if (agent === undefined) {
    throw new Error(missingAgentMessage(options.preferredAgent, options.language));
  }
  deps.onAgentSelected?.(agent);
  const prompt = buildBranchWalkthroughPrompt({ ...options, agent });
  const execute = deps.execute ?? defaultCliExecutor;
  return executeWithAgent(agent, workspaceRoot, "walkthrough", prompt, {
    execute,
    timeoutMs: BRANCH_TIMEOUT_MILLISECONDS,
    ...(deps.signal === undefined ? {} : { signal: deps.signal }),
    ...(deps.onOutput === undefined ? {} : { onOutput: deps.onOutput }),
  });
}

/** Runs a strictly read-only local agent CLI turn to answer a follow-up question. */
export async function runFollowUpQuestion(
  workspaceRoot: string,
  options: QuestionPromptOptions & { readonly preferredAgent: PreferredAgent },
  deps: {
    readonly checkExists?: ExecutableChecker;
    readonly execute?: CliExecutor;
    readonly signal?: AbortSignal;
    readonly onOutput?: (chunk: string) => void;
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
    timeoutMs: QUESTION_TIMEOUT_MILLISECONDS,
    ...(deps.signal === undefined ? {} : { signal: deps.signal }),
    ...(deps.onOutput === undefined ? {} : { onOutput: deps.onOutput }),
  });
}

async function executeWithAgent(
  agent: LocalCliAgent,
  workspaceRoot: string,
  mode: "walkthrough" | "question",
  prompt: string,
  options: {
    readonly execute: CliExecutor;
    readonly timeoutMs: number;
    readonly signal?: AbortSignal;
    readonly onOutput?: (chunk: string) => void;
  },
): Promise<AgentRunResult> {
  const codexOutputFile =
    agent === "codex" && mode === "question"
      ? path.join(os.tmpdir(), `agent-codewalk-answer-${randomUUID()}.txt`)
      : undefined;
  const invocation = buildCliInvocation(agent, workspaceRoot, mode, prompt, codexOutputFile);
  try {
    const result = await options.execute({
      command: invocation.command,
      args: invocation.args,
      cwd: workspaceRoot,
      ...(invocation.stdinText === undefined ? {} : { stdinText: invocation.stdinText }),
      timeoutMs: options.timeoutMs,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      ...(options.onOutput === undefined ? {} : { onOutput: options.onOutput }),
    });
    if (result.exitCode !== 0) {
      const detail = result.stderr.trim() || result.stdout.trim() || `exit code ${String(result.exitCode)}`;
      throw new Error(`${agentDisplayName(agent)} exited with an error: ${detail}`);
    }
    let text = result.stdout.trim();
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

/** Default child-process executor with abort and timeout cleanup. */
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

    const finish = (callback: () => void): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      input.signal?.removeEventListener("abort", onAbort);
      callback();
    };

    const onAbort = (): void => {
      child.kill("SIGTERM");
      finish(() => reject(new Error("Operation canceled.")));
    };

    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      finish(() =>
        reject(new Error(`${input.command} timed out after ${String(Math.round(input.timeoutMs / 1000))}s.`)),
      );
    }, input.timeoutMs);

    input.signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
      input.onOutput?.(chunk);
    });
    child.stderr.on("data", (chunk: string) => {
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
