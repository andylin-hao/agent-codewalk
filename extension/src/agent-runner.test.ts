import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import {
  agentDisplayName,
  buildBranchWalkthroughPrompt,
  buildCliInvocation,
  buildQuestionPrompt,
  defaultCliExecutor,
  defaultExecutableExists,
  detectLocalAgent,
  runBranchWalkthrough,
  runFollowUpQuestion,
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
    expect(claudeBranch.args).toContain("dontAsk");
    expect(claudeBranch.args.join(" ")).toContain("publish_branch_walkthrough");
    expect(claudeBranch.stdinText).toBe("hi");

    const claudeQa = buildCliInvocation("claude-code", "/repo", "question", "why?");
    expect(claudeQa.args.join(" ")).not.toContain("publish_branch_walkthrough");

    const codexQa = buildCliInvocation("codex", "/repo", "question", "why?", "/tmp/out.txt");
    expect(codexQa.command).toBe("codex");
    expect(codexQa.args).toContain("read-only");
    expect(codexQa.args).toContain("--ephemeral");
    expect(codexQa.args).toContain("/tmp/out.txt");

    const opencode = buildCliInvocation("opencode", "/repo", "walkthrough", "go");
    expect(opencode.command).toBe("opencode");
    expect(opencode.args).toEqual(["run", "--format", "default", "go"]);

    const agyBranch = buildCliInvocation("antigravity", "/repo", "walkthrough", "walk branch");
    expect(agyBranch.command).toBe("agy");
    expect(agyBranch.args).toEqual([
      "--output-format",
      "text",
      "--mode",
      "plan",
      "--settings",
      '{"permissions":{"allow":["mcp(agent-codewalk/*)"]}}',
      "-p",
      "walk branch",
    ]);
    expect(agyBranch.stdinText).toBeUndefined();

    const agyQa = buildCliInvocation("antigravity", "/repo", "question", "why?");
    expect(agyQa.command).toBe("agy");
    expect(agyQa.args).toEqual(["--output-format", "text", "--mode", "plan", "-p", "why?"]);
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

      const en = buildBranchWalkthroughPrompt({
        includeWorkingTree: false,
        style,
        language: "en",
        agent: "codex",
      });
      expect(en).toContain("includeWorkingTree=false");
      expect(en).toContain("auto-detect");
    }
  });

  it("assembles compact Q&A context with overview, breadcrumbs, code, diff, and history", () => {
    const step = buildStep({
      id: "check",
      path: "src/auth.rs",
      startLine: 10,
      endLine: 15,
      text: "fn check() {}",
      title: "Check expiry",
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
    expect(prompt).toContain("fn old() {}");
    expect(prompt).toContain("Prior?");
    expect(prompt).toContain("What if clock drifts?");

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

    await expect(
      defaultCliExecutor({
        command: process.execPath,
        args: ["-e", "setTimeout(() => {}, 5000)"],
        cwd: os.tmpdir(),
        timeoutMs: 40,
      }),
    ).rejects.toThrow(/timed out/u);

    expect(await defaultExecutableExists("definitely-not-a-real-binary-xyz")).toBe(false);
    expect(await defaultExecutableExists(path.basename(process.execPath, ".exe"))).toBe(true);
  });
});
