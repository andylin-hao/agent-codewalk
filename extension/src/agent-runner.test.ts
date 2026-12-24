import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import {
  agentDisplayName,
  buildBranchWalkthroughPrompt,
  buildCliEnvironment,
  buildCliInvocation,
  buildQuestionPrompt,
  buildTopicExplanationPrompt,
  buildUpdateWalkthroughPrompt,
  createAgentStreamTracker,
  defaultCliExecutor,
  defaultExecutableExists,
  detectLocalAgent,
  listInstalledLocalAgents,
  runBranchWalkthrough,
  runFollowUpQuestion,
  runTopicExplanation,
  runUpdateWalkthrough,
  type AgentProgressUpdate,
  type CliExecutionInput,
} from "./agent-runner.js";
import { buildStep, buildWalkthrough } from "./test/fixtures.js";

describe("detectLocalAgent", () => {
  it("picks the first available local CLI when set to auto", async () => {
    const available = new Set(["codex", "opencode"]);
    expect(await detectLocalAgent("auto", (name) => Promise.resolve(available.has(name)))).toBe(
      "codex",
    );
  });

  it("respects an explicit agent preference and returns undefined when missing", async () => {
    expect(
      await detectLocalAgent("claude-code", (name) => Promise.resolve(name === "claude")),
    ).toBe("claude-code");
    expect(
      await detectLocalAgent("antigravity", (name) => Promise.resolve(name === "agy")),
    ).toBe("antigravity");
    expect(await detectLocalAgent("auto", (name) => Promise.resolve(name === "agy"))).toBe(
      "antigravity",
    );
    expect(await detectLocalAgent("opencode", () => Promise.resolve(false))).toBeUndefined();
    expect(await detectLocalAgent("auto", () => Promise.resolve(false))).toBeUndefined();
  });

  it("lists every installed local CLI in auto-detection order", async () => {
    const installed = new Set(["agy", "codex"]);
    expect(
      await listInstalledLocalAgents((name) => Promise.resolve(installed.has(name))),
    ).toEqual(["codex", "antigravity"]);
    expect(await listInstalledLocalAgents(() => Promise.resolve(false))).toEqual([]);
  });

  it("formats display names for every supported CLI", () => {
    expect(agentDisplayName("claude-code")).toBe("Claude Code");
    expect(agentDisplayName("codex")).toBe("Codex");
    expect(agentDisplayName("opencode")).toBe("OpenCode");
    expect(agentDisplayName("antigravity")).toBe("Antigravity");
  });
});

describe("buildCliInvocation", () => {
  it("builds read-only non-interactive arguments for Claude Code, Codex, OpenCode, and Antigravity", () => {
    const claudeBranch = buildCliInvocation("claude-code", "/repo", "walkthrough", "hi");
    expect(claudeBranch.command).toBe("claude");
    expect(claudeBranch.args).toContain("-p");
    expect(claudeBranch.args).toContain("--verbose");
    expect(claudeBranch.args).toContain("stream-json");
    expect(claudeBranch.args).toContain("dontAsk");
    expect(claudeBranch.args).not.toContain("--effort");
    expect(claudeBranch.args.join(" ")).toContain("publish_branch_walkthrough");
    expect(claudeBranch.args.join(" ")).toContain("inspect_walkthrough_delta");
    expect(claudeBranch.args.join(" ")).toContain("update_walkthrough");
    expect(claudeBranch.stdinText).toBe("hi");

    const claudeHigh = buildCliInvocation("claude-code", "/repo", "walkthrough", "hi", undefined, "high");
    expect(claudeHigh.args.slice(-2)).toEqual(["--effort", "high"]);

    const claudeQa = buildCliInvocation("claude-code", "/repo", "question", "why?");
    expect(claudeQa.args.join(" ")).not.toContain("publish_branch_walkthrough");

    const codexQa = buildCliInvocation("codex", "/repo", "question", "why?", "/tmp/out.txt", "max");
    expect(codexQa.command).toBe("codex");
    expect(codexQa.args).toContain("--json");
    expect(codexQa.args).toContain("read-only");
    expect(codexQa.args).toContain("--ephemeral");
    expect(codexQa.args).toContain('model_reasoning_effort="xhigh"');
    expect(codexQa.args).toContain("/tmp/out.txt");

    const codexMedium = buildCliInvocation("codex", "/repo", "walkthrough", "go", undefined, "medium");
    expect(codexMedium.args).toContain('model_reasoning_effort="medium"');

    const opencode = buildCliInvocation("opencode", "/repo", "walkthrough", "go");
    expect(opencode.command).toBe("opencode");
    expect(opencode.args).toEqual(["run", "--format", "default", "go"]);

    const agyDefault = buildCliInvocation("antigravity", "/repo", "walkthrough", "walk branch");
    expect(agyDefault.command).toBe("agy");
    expect(agyDefault.args).toEqual([
      "--output-format",
      "stream-json",
      "--settings",
      '{"permissions":{"allow":["mcp(agent-codewalk/*)"],"deny":["write_file(*)","command(*)"]}}',
      "-p",
      "walk branch",
    ]);
    expect(agyDefault.stdinText).toBeUndefined();

    const agyXhigh = buildCliInvocation(
      "antigravity",
      "/repo",
      "walkthrough",
      "walk branch",
      undefined,
      "xhigh",
    );
    expect(agyXhigh.args).toEqual([
      "--output-format",
      "stream-json",
      "--effort",
      "xhigh",
      "--settings",
      '{"permissions":{"allow":["mcp(agent-codewalk/*)"],"deny":["write_file(*)","command(*)"]}}',
      "-p",
      "walk branch",
    ]);

    const agyQa = buildCliInvocation("antigravity", "/repo", "question", "why?", undefined, "low");
    expect(agyQa.command).toBe("agy");
    expect(agyQa.args).toEqual([
      "--output-format",
      "stream-json",
      "--effort",
      "low",
      "--settings",
      '{"permissions":{"deny":["write_file(*)","command(*)"]}}',
      "-p",
      "why?",
    ]);
  });
});

describe("createAgentStreamTracker", () => {
  it("parses Antigravity stream-json events, file reads, turns, results, and errors", () => {
    const updates: AgentProgressUpdate[] = [];
    const tracker = createAgentStreamTracker("antigravity", "/repo", "zh-cn", (u) =>
      updates.push(u),
    );
    const lines = [
      "non-json noise",
      "{invalid json",
      JSON.stringify({ event: "init" }),
      JSON.stringify({
        event: "step_update",
        step_update: {
          state: "ACTIVE",
          step_type: "tool",
          tool_name: "call_mcp_tool",
          tool_info: { parameters: { ServerName: "agent-codewalk", ToolName: "inspect_branch_diff" } },
        },
      }),
      JSON.stringify({
        event: "step_update",
        step_update: {
          state: "ACTIVE",
          step_type: "tool",
          tool_name: "read_file",
          tool_info: { parameters: { Path: "/repo/src/player.ts" } },
        },
      }),
      JSON.stringify({
        event: "step_update",
        step_update: {
          state: "ACTIVE",
          step_type: "tool",
          tool_name: "read_file",
          tool_info: { parameters: { Path: "/root/.gemini/antigravity-cli/mcp/schema.json" } },
        },
      }),
      JSON.stringify({
        event: "step_update",
        step_update: { state: "ACTIVE", step_type: "tool", tool_name: "grep_search" },
      }),
      JSON.stringify({
        event: "step_update",
        step_update: { state: "DONE", step_type: "agent_response" },
      }),
      JSON.stringify({
        event: "step_update",
        step_update: {
          state: "ACTIVE",
          step_type: "tool",
          tool_name: "call_mcp_tool",
          tool_info: {
            parameters: { ServerName: "agent-codewalk", ToolName: "publish_branch_walkthrough" },
          },
        },
      }),
      JSON.stringify({
        event: "result",
        result: { status: "SUCCESS", response: "Published cleanly.\n" },
      }),
    ];
    // Split mid-line to exercise buffering across chunks.
    const joined = lines.join("\n");
    tracker.push(joined.slice(0, 120));
    tracker.push(joined.slice(120));
    tracker.flush();

    expect(updates.map((u) => u.stage)).toEqual([
      "已连接 Antigravity，正在开始分析…",
      "正在获取分支 Diff（inspect_branch_diff）…",
      "正在阅读 src/player.ts…",
      "正在加载工具定义…",
      "正在检索代码上下文…",
      "正在分析设计与代码脉络（第 1 轮）…",
      "正在发布分支讲解（publish_branch_walkthrough）…",
    ]);
    expect(updates.at(-1)?.filesRead).toBe(1);
    expect(updates.at(-1)?.turns).toBe(1);
    expect(tracker.finalText()).toBe("Published cleanly.\n");
    expect(tracker.error()).toBeUndefined();

    const errTracker = createAgentStreamTracker("antigravity", "/repo", "en");
    errTracker.push(
      `${JSON.stringify({ event: "result", result: { status: "ERROR", error: "print timeout" } })}\n`,
    );
    expect(errTracker.error()).toBe("print timeout");
  });

  it("parses Claude Code and Codex streaming JSON events", () => {
    const claudeUpdates: AgentProgressUpdate[] = [];
    const claude = createAgentStreamTracker("claude-code", "/repo", "en", (u) =>
      claudeUpdates.push(u),
    );
    claude.push(
      [
        JSON.stringify({ type: "system", subtype: "init" }),
        JSON.stringify({
          type: "assistant",
          message: {
            content: [
              { type: "tool_use", name: "Read", input: { file_path: "src/app.ts" } },
              { type: "tool_use", name: "mcp__agent-codewalk__publish_explanation", input: {} },
            ],
          },
        }),
        JSON.stringify({
          type: "assistant",
          message: { content: [{ type: "text", text: "Thinking…" }] },
        }),
        JSON.stringify({ type: "result", result: "Answer from Claude", is_error: false }),
      ].join("\n"),
    );
    claude.flush();
    expect(claudeUpdates.map((u) => u.stage)).toEqual([
      "Connected to Claude Code…",
      "Reading src/app.ts…",
      "Publishing code explanation…",
      "Analyzing design & code narrative (turn 1)…",
    ]);
    expect(claude.finalText()).toBe("Answer from Claude");

    const claudeErr = createAgentStreamTracker("claude-code", "/repo", "en");
    claudeErr.push(
      JSON.stringify({ type: "result", is_error: true, errors: ["session expired"] }),
    );
    claudeErr.flush();
    expect(claudeErr.error()).toBe("session expired");

    const codexUpdates: AgentProgressUpdate[] = [];
    const codex = createAgentStreamTracker("codex", "/repo", "en", (u) => codexUpdates.push(u));
    codex.push(
      [
        JSON.stringify({ type: "thread.started" }),
        JSON.stringify({
          type: "item.started",
          item: { type: "mcp_tool_call", tool: "inspect_branch_diff" },
        }),
        JSON.stringify({ type: "item.started", item: { type: "command_execution" } }),
        JSON.stringify({ type: "item.completed", item: { type: "reasoning" } }),
        JSON.stringify({
          type: "item.completed",
          item: { type: "agent_message", text: "Codex final reply" },
        }),
      ].join("\n"),
    );
    codex.flush();
    expect(codexUpdates.map((u) => u.stage)).toEqual([
      "Connected to Codex…",
      "Inspecting branch diff (inspect_branch_diff)…",
      "Inspecting repository…",
      "Analyzing design & code narrative (turn 1)…",
    ]);
    expect(codex.finalText()).toBe("Codex final reply");

    const deltaUpdates: AgentProgressUpdate[] = [];
    const deltaTracker = createAgentStreamTracker("antigravity", "/repo", "zh-CN", (u) =>
      deltaUpdates.push(u),
    );
    deltaTracker.push(
      [
        JSON.stringify({
          event: "step_update",
          step_update: {
            state: "ACTIVE",
            step_type: "tool",
            tool_name: "call_mcp_tool",
            tool_info: { parameters: { ToolName: "inspect_walkthrough_delta" } },
          },
        }),
        JSON.stringify({
          event: "step_update",
          step_update: {
            state: "ACTIVE",
            step_type: "tool",
            tool_name: "call_mcp_tool",
            tool_info: { parameters: { ToolName: "update_walkthrough" } },
          },
        }),
      ].join("\n"),
    );
    deltaTracker.flush();
    expect(deltaUpdates.map((u) => u.stage)).toEqual([
      "正在分析新提交影响范围（inspect_walkthrough_delta）…",
      "正在增量更新讲解（update_walkthrough）…",
    ]);
  });
});

describe("prompt builders", () => {
  it("builds localized branch prompts for each style", () => {
    for (const style of ["core", "review", "onboarding"] as const) {
      const zh = buildBranchWalkthroughPrompt({
        baseRef: "main",
        includeWorkingTree: true,
        style,
        language: "zh-cn",
        agent: "claude-code",
      });
      expect(zh).toContain("inspect_branch_diff");
      expect(zh).toContain("publish_branch_walkthrough");
      expect(zh).toContain('baseRef="main"');
      expect(zh).toContain("slab");
      expect(zh).toContain("严禁机翻腔");
      expect(zh).toContain("无孤儿被调函数");
      expect(zh).toContain("transition");
      expect(zh).toContain("20%~40%");
      expect(zh).toContain("pipeline");

      const en = buildBranchWalkthroughPrompt({
        includeWorkingTree: false,
        style,
        language: "en",
        agent: "codex",
      });
      expect(en).toContain("includeWorkingTree=false");
      expect(en).toContain("auto-detect");
      expect(en).toContain("No orphan callees");
      expect(en).toContain("transition");
      expect(en).toContain("20-40%");
      expect(en).toContain("diffPreview");
      expect(en).toContain('Skip `category: "test"`');
    }

    // Pre-computed branch diff skips inspect_branch_diff and forbids reading tests
    const zhFast = buildBranchWalkthroughPrompt({
      baseRef: "main",
      includeWorkingTree: true,
      style: "core",
      precomputedDiff: "## Pre-computed Branch Diff Context\n+ L1: fn fast() {}",
      language: "zh-CN",
      agent: "antigravity",
    });
    expect(zhFast).toContain("不要再调用 `inspect_branch_diff`");
    expect(zhFast).toContain("严禁读取测试文件");
    expect(zhFast).toContain("+ L1: fn fast() {}");

    const enFast = buildBranchWalkthroughPrompt({
      baseRef: "main",
      includeWorkingTree: false,
      style: "core",
      precomputedDiff: "## Pre-computed Branch Diff Context\n+ L1: fn fast() {}",
      language: "en",
      agent: "claude-code",
    });
    expect(enFast).toContain("do NOT call `inspect_branch_diff`");
    expect(enFast).toContain("Do NOT read test files");
    expect(enFast).toContain("+ L1: fn fast() {}");
  });

  it("builds localized codebase and module topic explanation prompts", () => {
    const zh = buildTopicExplanationPrompt({
      topic: "讲解 KV cache 的 slab 分配与回收流程",
      repoMap: "## Repository Source Map\n- `src/kv_cache.py`",
      language: "zh-CN",
      agent: "antigravity",
    });
    expect(zh).toContain("publish_explanation");
    expect(zh).toContain('agent="antigravity"');
    expect(zh).toContain("讲解 KV cache 的 slab 分配与回收流程");
    expect(zh).toContain("严禁机翻腔");
    expect(zh).toContain("slab");
    expect(zh).toContain("transition");
    expect(zh).toContain("layout");
    expect(zh).toContain("严禁读取测试文件");
    expect(zh).toContain("src/kv_cache.py");

    const en = buildTopicExplanationPrompt({
      topic: "Explain the scheduler pipeline end to end",
      repoMap: "## Repository Source Map\n- `src/scheduler.rs`",
      language: "en",
      agent: "claude-code",
    });
    expect(en).toContain("publish_explanation");
    expect(en).toContain('agent="claude-code"');
    expect(en).toContain("Explain the scheduler pipeline end to end");
    expect(en).toContain("diagram");
    expect(en).toContain("No orphan callees");
    expect(en).toContain("sequence");
    expect(en).toContain("Do NOT read test files");
    expect(en).toContain("src/scheduler.rs");
  });

  it("assembles compact Q&A context with overview, breadcrumbs, code, diff, and history", () => {
    const step = buildStep({
      id: "check",
      path: "src/auth.rs",
      startLine: 10,
      endLine: 15,
      text: "fn check() {}",
      title: "Check expiry",
      transition: "Called by auth middleware at src/middleware.rs:20 before route dispatch.",
      previousText: "fn old() {}",
    });
    const walkthrough = buildWalkthrough("/repo", [step], {
      kind: "branch",
      overview: { problem: "Expired tokens passed.", design: "Validate in middleware." },
      branchScope: {
        branch: "feat/auth",
        baseRef: "main",
        mergeBase: "111",
        headCommit: "222",
        includeWorkingTree: true,
        commits: [],
        changedFileCount: 2,
        additions: 15,
        deletions: 3,
      },
    });
    const prompt = buildQuestionPrompt({
      walkthrough,
      step,
      breadcrumbs: ["1. Middleware"],
      codeSnippet: "fn check() {}",
      selectionPath: "src/auth.rs",
      selectionRange: "10-12",
      history: [{ id: "m1", role: "user", text: "Prior?", createdAt: "2026-01-01T00:00:00Z" }],
      question: "What if clock drifts?",
      language: "zh-cn",
    });
    expect(prompt).toContain("feat/auth vs main");
    expect(prompt).toContain("1. Middleware > Check expiry");
    expect(prompt).toContain("Transition from previous step: Called by auth middleware");
    expect(prompt).toContain("fn old() {}");
    expect(prompt).toContain("Prior?");
    expect(prompt).toContain("What if clock drifts?");
    expect(prompt).toContain("slab");

    const overviewPrompt = buildQuestionPrompt({
      walkthrough,
      breadcrumbs: [],
      history: [],
      question: "High-level risk?",
      language: "en",
    });
    expect(overviewPrompt).toContain("Overall Design Overview");
  });
});

describe("runBranchWalkthrough & runFollowUpQuestion", () => {
  it("reports an actionable error when no local CLI is installed", async () => {
    await expect(
      runBranchWalkthrough(
        "/repo",
        { includeWorkingTree: true, style: "core", language: "zh-cn", preferredAgent: "auto" },
        { checkExists: () => Promise.resolve(false) },
      ),
    ).rejects.toThrow(/未检测到本机已安装/u);

    await expect(
      runFollowUpQuestion(
        "/repo",
        {
          walkthrough: buildWalkthrough("/repo", [buildStep({ id: "s1", path: "a.ts", startLine: 1, endLine: 1, text: "a" })]),
          breadcrumbs: [],
          history: [],
          question: "Why?",
          language: "en",
          preferredAgent: "codex",
        },
        { checkExists: () => Promise.resolve(false) },
      ),
    ).rejects.toThrow(/Configured agent Codex/u);
  });

  it("reads Codex output file when available and propagates non-zero exit codes", async () => {
    const walkthrough = buildWalkthrough("/repo", [
      buildStep({ id: "s1", path: "a.ts", startLine: 1, endLine: 1, text: "a" }),
    ]);
    const answer = await runFollowUpQuestion(
      "/repo",
      {
        walkthrough,
        breadcrumbs: [],
        history: [],
        question: "Why?",
        language: "en",
        preferredAgent: "codex",
      },
      {
        checkExists: (name) => Promise.resolve(name === "codex"),
        execute: async (input: CliExecutionInput) => {
          const outIndex = input.args.indexOf("-o");
          const outPath = outIndex >= 0 ? input.args[outIndex + 1] : undefined;
          if (outPath !== undefined) {
            await fs.writeFile(outPath, "Clean answer from codex file.\n", "utf8");
          }
          return { exitCode: 0, stdout: "noisy log", stderr: "" };
        },
      },
    );
    expect(answer).toEqual({ agent: "codex", text: "Clean answer from codex file." });

    await expect(
      runBranchWalkthrough(
        "/repo",
        { includeWorkingTree: true, style: "core", language: "en", preferredAgent: "claude-code" },
        {
          checkExists: () => Promise.resolve(true),
          execute: () => Promise.resolve({ exitCode: 1, stdout: "", stderr: "auth required" }),
        },
      ),
    ).rejects.toThrow(/Claude Code exited with an error: auth required/u);

    const progress: AgentProgressUpdate[] = [];
    const agyResult = await runFollowUpQuestion(
      "/repo",
      {
        walkthrough,
        breadcrumbs: [],
        history: [],
        question: "Why?",
        language: "en",
        preferredAgent: "antigravity",
      },
      {
        checkExists: (name) => Promise.resolve(name === "agy"),
        onProgress: (update) => progress.push(update),
        execute: (input) => {
          input.onOutput?.(`${JSON.stringify({ event: "init" })}\n`);
          const resLine = `${JSON.stringify({
            event: "result",
            result: { status: "SUCCESS", response: "Clean Antigravity answer." },
          })}\n`;
          input.onOutput?.(resLine);
          return Promise.resolve({ exitCode: 0, stdout: resLine, stderr: "" });
        },
      },
    );
    expect(agyResult).toEqual({ agent: "antigravity", text: "Clean Antigravity answer." });
    expect(progress[0]?.stage).toContain("Connected to Antigravity");

    let selectedTopicAgent: string | undefined;
    const topicResult = await runTopicExplanation(
      "/repo",
      {
        topic: "Explain overall architecture",
        language: "en",
        preferredAgent: "antigravity",
        effort: "high",
      },
      {
        checkExists: (name) => Promise.resolve(name === "agy"),
        onAgentSelected: (agent) => {
          selectedTopicAgent = agent;
        },
        execute: (input) => {
          expect(input.args).toContain("--effort");
          expect(input.args).toContain("high");
          expect(input.args.at(-1)).toContain("publish_explanation");
          return Promise.resolve({
            exitCode: 0,
            stdout: `${JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "Explained." } })}\n`,
            stderr: "",
          });
        },
      },
    );
    expect(selectedTopicAgent).toBe("antigravity");
    expect(topicResult).toEqual({ agent: "antigravity", text: "Explained." });

    await expect(
      runTopicExplanation(
        "/repo",
        { topic: "Explain core flow", language: "en", preferredAgent: "codex" },
        { checkExists: () => Promise.resolve(false) },
      ),
    ).rejects.toThrow(/Configured agent Codex/u);

    await expect(
      runFollowUpQuestion(
        "/repo",
        {
          walkthrough,
          breadcrumbs: [],
          history: [],
          question: "Why?",
          language: "en",
          preferredAgent: "antigravity",
        },
        {
          checkExists: (name) => Promise.resolve(name === "agy"),
          execute: () =>
            Promise.resolve({
              exitCode: 0,
              stdout: `${JSON.stringify({ event: "result", result: { status: "ERROR", error: "quota exceeded" } })}\n`,
              stderr: "",
            }),
        },
      ),
    ).rejects.toThrow(/Antigravity exited with an error: quota exceeded/u);
  });

  it("executes real child processes, streams stdout, and supports cancellation", async () => {
    const chunks: string[] = [];
    const result = await defaultCliExecutor({
      command: process.execPath,
      args: ["-e", "process.stdin.resume(); process.stdin.on('data', d => process.stdout.write(d));"],
      cwd: os.tmpdir(),
      stdinText: "hello-stream",
      timeoutMs: 5_000,
      onOutput: (chunk) => chunks.push(chunk),
    });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe("hello-stream");
    expect(chunks.join("")).toBe("hello-stream");

    const controller = new AbortController();
    controller.abort();
    await expect(
      defaultCliExecutor({
        command: process.execPath,
        args: ["-e", "setTimeout(() => {}, 5000)"],
        cwd: os.tmpdir(),
        timeoutMs: 5_000,
        signal: controller.signal,
      }),
    ).rejects.toThrow(/canceled/u);

    const runningController = new AbortController();
    const aborting = defaultCliExecutor({
      command: process.execPath,
      args: ["-e", "setTimeout(() => {}, 5000)"],
      cwd: os.tmpdir(),
      timeoutMs: 5_000,
      signal: runningController.signal,
    });
    setTimeout(() => runningController.abort(), 30);
    await expect(aborting).rejects.toThrow(/canceled/u);

    // Unlimited timeout (0) waits until exit without aborting deep thinking.
    const unlimited = await defaultCliExecutor({
      command: process.execPath,
      args: ["-e", "setTimeout(() => process.stdout.write('deep-ok'), 40)"],
      cwd: os.tmpdir(),
      timeoutMs: 0,
    });
    expect(unlimited.exitCode).toBe(0);
    expect(unlimited.stdout).toBe("deep-ok");

    // Inactivity timeout resets while output keeps streaming, and only triggers on silence.
    const streaming = await defaultCliExecutor({
      command: process.execPath,
      args: [
        "-e",
        "process.stdout.write('x'); let i = 1; const t = setInterval(() => { process.stdout.write('x'); if (++i === 4) { clearInterval(t); } }, 80);",
      ],
      cwd: os.tmpdir(),
      timeoutMs: 220,
    });
    expect(streaming.stdout).toBe("xxxx");

    await expect(
      defaultCliExecutor({
        command: process.execPath,
        args: ["-e", "setTimeout(() => {}, 5000)"],
        cwd: os.tmpdir(),
        timeoutMs: 40,
      }),
    ).rejects.toThrow(/inactive/u);

    expect(await defaultExecutableExists("definitely-not-a-real-binary-xyz")).toBe(false);
    expect(await defaultExecutableExists(path.basename(process.execPath, ".exe"))).toBe(true);
  });
});

describe("buildUpdateWalkthroughPrompt and runUpdateWalkthrough", () => {
  it("guides incremental patch updates in Chinese and English and invokes the selected CLI", async () => {
    const walkthrough = buildWalkthrough(
      "/repo",
      [
        buildStep({
          id: "step-1",
          path: "src/lib.rs",
          startLine: 1,
          endLine: 3,
          text: "fn a() {}",
        }),
      ],
      { id: "wt-base", kind: "branch", title: "Slab planner" },
    );

    const zh = buildUpdateWalkthroughPrompt({
      walkthrough,
      includeWorkingTree: true,
      language: "zh-CN",
      agent: "antigravity",
    });
    expect(zh).toContain("inspect_walkthrough_delta");
    expect(zh).toContain("update_walkthrough");
    expect(zh).toContain("wt-base");
    expect(zh).toContain("updateSteps");
    expect(zh).toContain("slab");
    expect(zh).toContain("说人话铁律");
    expect(zh).toContain("严禁顿号长串");

    const en = buildUpdateWalkthroughPrompt({
      walkthrough,
      includeWorkingTree: false,
      language: "en",
      agent: "claude-code",
    });
    expect(en).toContain("inspect_walkthrough_delta");
    expect(en).toContain("update_walkthrough");
    expect(en).toContain("includeWorkingTree=false");
    expect(en).toContain("keeping its original `id`");
    expect(en).toContain("Plain-language readability rules");

    const zhCommits = buildBranchWalkthroughPrompt({
      baseRef: "HEAD~2",
      includeWorkingTree: false,
      style: "core",
      commitsOnly: true,
      language: "zh-CN",
      agent: "antigravity",
    });
    expect(zhCommits).toContain("单独讲解指定的新提交");
    expect(zhCommits).toContain("聚焦新提交");
    expect(zhCommits).toContain('baseRef="HEAD~2"');
    expect(zhCommits).toContain("严禁自造抽象黑话");

    const enCommits = buildBranchWalkthroughPrompt({
      baseRef: "HEAD~1",
      includeWorkingTree: false,
      style: "core",
      commitsOnly: true,
      language: "en",
      agent: "claude-code",
    });
    expect(enCommits).toContain("focused ONLY on the selected new commits");
    expect(enCommits).toContain("No invented abstract buzzwords");

    let captured: CliExecutionInput | undefined;
    const result = await runUpdateWalkthrough(
      "/repo",
      {
        walkthrough,
        includeWorkingTree: true,
        language: "en",
        preferredAgent: "antigravity",
      },
      {
        checkExists: (name) => Promise.resolve(name === "agy"),
        execute: (input) => {
          captured = input;
          return Promise.resolve({ exitCode: 0, stdout: "Updated.", stderr: "" });
        },
      },
    );
    expect(result.agent).toBe("antigravity");
    expect(captured?.command).toBe("agy");
    expect(captured?.args.join(" ")).toContain("wt-base");
  });
});

describe("buildCliEnvironment", () => {
  it("falls back to editor http.proxy and http.noProxy only when no proxy env var is inherited", () => {
    const inherited = buildCliEnvironment({
      baseEnv: { PATH: "/usr/bin", HTTPS_PROXY: "http://env-proxy:8080", NO_PROXY: "internal" },
      editorProxy: "http://editor-proxy:7890",
      editorNoProxy: ["localhost", "127.0.0.1"],
    });
    expect(inherited.HTTPS_PROXY).toBe("http://env-proxy:8080");
    expect(inherited.HTTP_PROXY).toBeUndefined();
    expect(inherited.NO_PROXY).toBe("internal");

    const fromEditor = buildCliEnvironment({
      baseEnv: { PATH: "/usr/bin" },
      editorProxy: "http://editor-proxy:7890",
      editorNoProxy: ["localhost", " 127.0.0.1 ", ""],
    });
    expect(fromEditor.HTTP_PROXY).toBe("http://editor-proxy:7890");
    expect(fromEditor.http_proxy).toBe("http://editor-proxy:7890");
    expect(fromEditor.HTTPS_PROXY).toBe("http://editor-proxy:7890");
    expect(fromEditor.https_proxy).toBe("http://editor-proxy:7890");
    expect(fromEditor.ALL_PROXY).toBeUndefined();
    expect(fromEditor.NO_PROXY).toBe("localhost,127.0.0.1");
    expect(fromEditor.no_proxy).toBe("localhost,127.0.0.1");

    const fromSocksEditor = buildCliEnvironment({
      baseEnv: { PATH: "/usr/bin" },
      editorProxy: "socks5://127.0.0.1:7891",
    });
    expect(fromSocksEditor.ALL_PROXY).toBe("socks5://127.0.0.1:7891");
    expect(fromSocksEditor.all_proxy).toBe("socks5://127.0.0.1:7891");

    const disabledEditor = buildCliEnvironment({
      baseEnv: { PATH: "/usr/bin" },
      editorProxy: "http://editor-proxy:7890",
      editorProxySupport: "off",
      editorNoProxy: ["localhost"],
    });
    expect(disabledEditor.HTTPS_PROXY).toBeUndefined();
    expect(disabledEditor.NO_PROXY).toBeUndefined();
  });

  it("applies explicit agentCodeWalk.proxy and agentCodeWalk.cliEnv with strict precedence", async () => {
    const env = buildCliEnvironment({
      baseEnv: { PATH: "/usr/bin", HTTPS_PROXY: "http://old:1" },
      configuredProxy: "http://127.0.0.1:7890",
      configuredCliEnv: {
        HTTPS_PROXY: "http://custom-https:9999",
        NO_PROXY: "localhost,.corp.local",
        "": "ignored",
        "BAD=NAME": "ignored",
      },
    });
    expect(env.HTTP_PROXY).toBe("http://127.0.0.1:7890");
    expect(env.ALL_PROXY).toBe("http://127.0.0.1:7890");
    expect(env.HTTPS_PROXY).toBe("http://custom-https:9999");
    expect(env.NO_PROXY).toBe("localhost,.corp.local");
    expect(env["BAD=NAME"]).toBeUndefined();

    // Verify defaultCliExecutor forwards custom env into the child process.
    const execResult = await defaultCliExecutor({
      command: process.execPath,
      args: ["-e", "process.stdout.write(process.env.CODEWALK_TEST_PROXY || '')"],
      cwd: os.tmpdir(),
      env: { ...process.env, CODEWALK_TEST_PROXY: "http://127.0.0.1:7890" },
      timeoutMs: 5_000,
    });
    expect(execResult.exitCode).toBe(0);
    expect(execResult.stdout).toBe("http://127.0.0.1:7890");
  });
});
