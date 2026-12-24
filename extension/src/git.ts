import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

import type {
  BranchCommit,
  BranchInfo,
  RecentCommit,
  Walkthrough,
  WalkthroughUpdateAvailability,
} from "./types.js";

const execFileAsync = promisify(execFile);

const GIT_TIMEOUT_MILLISECONDS = 10_000;
const GIT_MAX_BUFFER_BYTES = 8 * 1024 * 1024;
const MAX_TOTAL_CONTEXT_DIFF_CHARS = 14_000;
const MAX_FILE_CONTEXT_DIFF_CHARS = 4_000;
const MAX_PREVIEW_LINE_CHARS = 220;
const MAX_TOPIC_REPO_MAP_FILES = 120;
const MAX_TOPIC_REPO_MAP_CHARS = 4_500;

export type WorkspaceFileCategory = "source" | "config" | "docs" | "test" | "generated";

const CATEGORY_ORDER: Readonly<Record<WorkspaceFileCategory, number>> = {
  source: 0,
  config: 1,
  docs: 2,
  test: 3,
  generated: 4,
};

const TEST_DIR_SEGMENTS = new Set([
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
]);

const DOCS_DIR_SEGMENTS = new Set(["docs", "doc", "documentation"]);
const CONFIG_DIR_SEGMENTS = new Set([".github", ".vscode", ".circleci", ".gitlab"]);
const IGNORED_SCAN_DIRS = new Set([
  ".git",
  "node_modules",
  "target",
  "dist",
  "build",
  "out",
  ".venv",
  "venv",
  "__pycache__",
  ".next",
  ".nuxt",
  "coverage",
  "vendor",
]);

const GENERATED_LOCKFILES = new Set([
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "cargo.lock",
  "poetry.lock",
  "uv.lock",
  "gemfile.lock",
  "composer.lock",
  "go.sum",
  "pipfile.lock",
]);

/** Classifies a workspace-relative path so walkthrough prompts focus on production source. */
export function classifyWorkspaceFile(relativePath: string): WorkspaceFileCategory {
  const normalized = relativePath.replaceAll("\\", "/").toLowerCase();
  const segments = normalized.split("/").filter((segment) => segment.length > 0);
  const fileName = segments.at(-1);
  if (fileName === undefined) {
    return "source";
  }
  const dirSegments = segments.slice(0, -1);

  if (
    GENERATED_LOCKFILES.has(fileName) ||
    fileName.endsWith(".min.js") ||
    fileName.endsWith(".min.css") ||
    fileName.endsWith(".js.map") ||
    fileName.endsWith(".cjs.map") ||
    fileName.endsWith(".snap") ||
    dirSegments.some((segment) => IGNORED_SCAN_DIRS.has(segment))
  ) {
    return "generated";
  }

  if (
    dirSegments.some((segment) => TEST_DIR_SEGMENTS.has(segment)) ||
    fileName === "conftest.py" ||
    fileName.startsWith("test_") ||
    fileName.includes(".test.") ||
    fileName.includes(".spec.") ||
    fileName.includes(".stories.") ||
    fileName.includes(".bench.") ||
    fileName.includes("_test.") ||
    fileName.includes("_spec.") ||
    fileName.includes("_bench.") ||
    fileName.includes("_unittest.") ||
    /(?:tests?|spec)\.(?:java|kt|cs|swift|cpp|cc|cxx|go|py)$/u.test(fileName)
  ) {
    return "test";
  }

  if (
    dirSegments.some((segment) => DOCS_DIR_SEGMENTS.has(segment)) ||
    fileName.startsWith("readme") ||
    fileName.startsWith("changelog") ||
    fileName.startsWith("license") ||
    fileName.startsWith("contributing") ||
    /\.(?:md|mdx|rst|txt|adoc)$/u.test(fileName)
  ) {
    return "docs";
  }

  if (
    dirSegments.some((segment) => CONFIG_DIR_SEGMENTS.has(segment)) ||
    fileName.startsWith(".env") ||
    fileName.startsWith("dockerfile.") ||
    [
      "makefile",
      "cmakelists.txt",
      "dockerfile",
      ".gitignore",
      ".gitattributes",
      ".editorconfig",
      ".npmrc",
      ".nvmrc",
      "procfile",
    ].includes(fileName) ||
    /\.(?:json|jsonc|yaml|yml|toml|ini|cfg|conf|xml|properties|lock)$/u.test(fileName)
  ) {
    return "config";
  }

  return "source";
}

/**
 * Formats unified diff text (`git diff -U2 --no-color`) into compact 1-based new-file
 * line-numbered snippets so an agent can anchor steps directly without extra file reads.
 */
export function formatNumberedUnifiedDiff(diffChunk: string, maxChars: number): string {
  const lines = diffChunk.replaceAll("\r\n", "\n").split("\n");
  let out = "";
  let newLine = 0;
  let inHunk = false;
  let truncated = false;

  for (const rawLine of lines) {
    if (rawLine.startsWith("@@")) {
      const match = /\+(\d+)(?:,(\d+))?/u.exec(rawLine);
      if (match === null) {
        continue;
      }
      newLine = Number.parseInt(match[1] ?? "1", 10);
      const count = match[2] === undefined ? 1 : Number.parseInt(match[2], 10);
      const endLine = Math.max(newLine, newLine + Math.max(1, count) - 1);
      inHunk = true;
      const header = `@@ L${String(newLine)}..L${String(endLine)} @@\n`;
      if (out.length + header.length > maxChars) {
        truncated = true;
        break;
      }
      out += header;
      continue;
    }
    if (!inHunk) {
      continue;
    }
    if (rawLine.startsWith("\\ No newline")) {
      continue;
    }
    const prefix = rawLine[0];
    const body = clipLine(rawLine.slice(1));
    let formatted: string;
    if (prefix === "+") {
      formatted = `+ L${String(newLine)}: ${body}\n`;
      newLine += 1;
    } else if (prefix === " ") {
      formatted = `  L${String(newLine)}: ${body}\n`;
      newLine += 1;
    } else if (prefix === "-") {
      formatted = `-      ${body}\n`;
    } else {
      continue;
    }
    if (out.length + formatted.length > maxChars) {
      truncated = true;
      break;
    }
    out += formatted;
  }

  if (truncated) {
    out += "... (truncated; read specific line range if needed)\n";
  }
  return out;
}

function clipLine(value: string): string {
  return value.length <= MAX_PREVIEW_LINE_CHARS
    ? value
    : `${value.slice(0, MAX_PREVIEW_LINE_CHARS)}…`;
}

interface NumstatEntry {
  readonly path: string;
  readonly category: WorkspaceFileCategory;
  readonly additions: number;
  readonly deletions: number;
  readonly untracked: boolean;
}

/**
 * Pre-computes a compact, line-numbered production-source branch diff directly from Git
 * so sidebar-triggered walkthroughs skip redundant MCP inspect and full-file read turns.
 */
export async function prepareBranchDiffContext(
  workspaceRoot: string,
  options: { readonly baseRef?: string; readonly includeWorkingTree: boolean },
  run: GitRunner = defaultGitRunner,
): Promise<string | undefined> {
  const info = await inspectGitBranch(workspaceRoot, run);
  if (!info.isGitRepo || info.headCommit === undefined) {
    return undefined;
  }
  const baseRef = options.baseRef ?? info.defaultBaseRef;
  if (baseRef === undefined || !isSafeGitRef(baseRef)) {
    return undefined;
  }
  const mergeBase = await gitText(run, ["merge-base", baseRef, "HEAD"], workspaceRoot);
  if (mergeBase === undefined) {
    return undefined;
  }

  const [commits, numstatRaw, untrackedRaw] = await Promise.all([
    listCommitRange(run, mergeBase, info.headCommit, workspaceRoot),
    gitRaw(
      run,
      options.includeWorkingTree
        ? ["diff", "--numstat", "-z", mergeBase, "--", "."]
        : ["diff", "--numstat", "-z", mergeBase, info.headCommit, "--", "."],
      workspaceRoot,
    ),
    options.includeWorkingTree
      ? gitRaw(run, ["ls-files", "--others", "--exclude-standard", "-z", "--", "."], workspaceRoot)
      : Promise.resolve(undefined),
  ]);

  const entries = parseNumstatEntries(numstatRaw ?? "");
  const seen = new Set(entries.map((entry) => entry.path));
  for (const relPath of parseNulPaths(untrackedRaw ?? "")) {
    if (seen.has(relPath)) {
      continue;
    }
    seen.add(relPath);
    const category = classifyWorkspaceFile(relPath);
    if (category !== "generated") {
      entries.push({ path: relPath, category, additions: 0, deletions: 0, untracked: true });
    }
  }

  const nonGenerated = entries.filter((entry) => entry.category !== "generated");
  if (nonGenerated.length === 0) {
    return undefined;
  }

  const productionFiles = nonGenerated
    .filter((entry) => entry.category !== "test")
    .sort(
      (left, right) =>
        CATEGORY_ORDER[left.category] - CATEGORY_ORDER[right.category] ||
        left.path.localeCompare(right.path),
    );
  const testFiles = nonGenerated
    .filter((entry) => entry.category === "test")
    .sort((left, right) => left.path.localeCompare(right.path));

  const targetFiles = productionFiles.length > 0 ? productionFiles : testFiles;
  const trackedTargets = targetFiles.filter((entry) => !entry.untracked).slice(0, 25);

  const diffByPath = new Map<string, string>();
  if (trackedTargets.length > 0) {
    const diffArgs = options.includeWorkingTree
      ? [
          "-c",
          "core.quotepath=false",
          "diff",
          "-U2",
          "--no-color",
          mergeBase,
          "--",
          ...trackedTargets.map((entry) => entry.path),
        ]
      : [
          "-c",
          "core.quotepath=false",
          "diff",
          "-U2",
          "--no-color",
          mergeBase,
          info.headCommit,
          "--",
          ...trackedTargets.map((entry) => entry.path),
        ];
    const unified = await gitRaw(run, diffArgs, workspaceRoot);
    if (unified !== undefined) {
      for (const [filePath, chunk] of splitUnifiedDiffByFile(unified)) {
        diffByPath.set(filePath, chunk);
      }
    }
  }

  const lines: string[] = [
    "## Pre-computed Branch Diff Context (Authoritative)",
    `- Branch: \`${info.branch ?? "HEAD"}\` vs \`${baseRef}\` (\`mergeBase\`: \`${mergeBase.slice(0, 7)}\`, \`HEAD\`: \`${info.headCommit.slice(0, 7)}\`, \`includeWorkingTree\`: \`${String(options.includeWorkingTree)}\`)`,
  ];

  if (commits.length > 0) {
    lines.push(`- Commits (${String(commits.length)}):`);
    for (const commit of commits.slice(0, 20)) {
      lines.push(`  - \`${commit.sha}\` ${commit.subject}`);
    }
  }

  const listLabel =
    productionFiles.length > 0
      ? `Production files changed (${String(productionFiles.length)})`
      : `Test files changed (${String(testFiles.length)}, test-only branch)`;
  lines.push(`- ${listLabel}:`);
  for (const entry of targetFiles.slice(0, 40)) {
    const stat = entry.untracked
      ? "new untracked"
      : `+${String(entry.additions)}/-${String(entry.deletions)}`;
    lines.push(`  - \`${entry.path}\` (${stat}) [${entry.category}]`);
  }
  if (targetFiles.length > 40) {
    lines.push(`  - ... and ${String(targetFiles.length - 40)} more file(s)`);
  }

  if (productionFiles.length > 0 && testFiles.length > 0) {
    const testSummary = testFiles
      .slice(0, 12)
      .map((entry) => `\`${entry.path}\` (+${String(entry.additions)}/-${String(entry.deletions)})`)
      .join(", ");
    const extra = testFiles.length > 12 ? ` (+${String(testFiles.length - 12)} more)` : "";
    lines.push(
      `- Skipped test files (${String(testFiles.length)} — do NOT read; companion lists them automatically): ${testSummary}${extra}`,
    );
  }

  lines.push("");
  lines.push("### Line-numbered diffs (1-based current file line numbers)");

  let remainingBudget = MAX_TOTAL_CONTEXT_DIFF_CHARS;
  for (const entry of targetFiles) {
    if (remainingBudget <= 200) {
      lines.push(
        `\n_(Remaining files omitted from inline preview to stay compact; read only needed line ranges if essential.)_`,
      );
      break;
    }
    const cap = Math.min(remainingBudget, MAX_FILE_CONTEXT_DIFF_CHARS);
    let preview = "";
    if (entry.untracked) {
      preview = await formatUntrackedPreview(workspaceRoot, entry.path, cap);
    } else {
      const chunk = diffByPath.get(entry.path);
      if (chunk !== undefined) {
        preview = formatNumberedUnifiedDiff(chunk, cap);
      }
    }
    if (preview.length === 0) {
      continue;
    }
    remainingBudget -= preview.length;
    const stat = entry.untracked
      ? "new file"
      : `+${String(entry.additions)}/-${String(entry.deletions)}`;
    lines.push(`#### \`${entry.path}\` (${stat})`);
    lines.push("```diff");
    lines.push(preview.trimEnd());
    lines.push("```");
  }

  return lines.join("\n");
}

/**
 * Builds a compact list of non-test source files in the workspace so topic walkthroughs
 * can jump straight to reading core modules instead of spending turns listing directories.
 */
export async function prepareTopicRepoMap(
  workspaceRoot: string,
  topic: string,
  run: GitRunner = defaultGitRunner,
): Promise<string | undefined> {
  const includeTests = /\b(?:tests?|specs?|testing|unittest|pytest|vitest|jest)\b|测试|单测/iu.test(
    topic,
  );
  const gitList = await gitRaw(run, ["ls-files", "-z"], workspaceRoot);
  const rawPaths =
    gitList !== undefined
      ? parseNulPaths(gitList)
      : await scanWorkspaceFiles(workspaceRoot, 3, 400);

  const filtered = rawPaths
    .map((relPath) => ({ path: relPath, category: classifyWorkspaceFile(relPath) }))
    .filter((entry) => entry.category !== "generated" && (includeTests || entry.category !== "test"))
    .sort(
      (left, right) =>
        CATEGORY_ORDER[left.category] - CATEGORY_ORDER[right.category] ||
        left.path.localeCompare(right.path),
    );

  if (filtered.length === 0) {
    return undefined;
  }

  const lines: string[] = [
    includeTests
      ? "## Repository File Map"
      : "## Repository Source Map (test, fixture, and build files omitted)",
  ];
  let chars = lines[0]?.length ?? 0;
  let shown = 0;
  for (const entry of filtered) {
    if (shown >= MAX_TOPIC_REPO_MAP_FILES) {
      break;
    }
    const line = `- \`${entry.path}\``;
    if (chars + line.length + 1 > MAX_TOPIC_REPO_MAP_CHARS) {
      break;
    }
    lines.push(line);
    chars += line.length + 1;
    shown += 1;
  }
  if (filtered.length > shown) {
    lines.push(`- ... (${String(filtered.length - shown)} more files omitted)`);
  }
  return lines.join("\n");
}

function parseNulPaths(raw: string): string[] {
  return raw
    .split("\u0000")
    .map((entry) => entry.trim().replaceAll("\\", "/"))
    .filter((entry) => entry.length > 0);
}

function parseNumstatEntries(raw: string): NumstatEntry[] {
  const tokens = raw.split("\u0000");
  const entries: NumstatEntry[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index] ?? "";
    if (token.length === 0) {
      continue;
    }
    const parts = token.split("\t");
    if (parts.length < 3) {
      continue;
    }
    const addRaw = parts[0] ?? "";
    const delRaw = parts[1] ?? "";
    let filePath = parts.slice(2).join("\t");
    // In `git diff --numstat -z`, renames have an empty third field followed by two NUL-delimited paths.
    if (filePath.length === 0 && index + 2 < tokens.length) {
      index += 2;
      filePath = tokens[index] ?? "";
    }
    filePath = filePath.replaceAll("\\", "/").trim();
    if (filePath.length === 0 || addRaw === "-" || delRaw === "-") {
      continue;
    }
    const additions = Number.parseInt(addRaw, 10);
    const deletions = Number.parseInt(delRaw, 10);
    if (!Number.isFinite(additions) || !Number.isFinite(deletions)) {
      continue;
    }
    entries.push({
      path: filePath,
      category: classifyWorkspaceFile(filePath),
      additions,
      deletions,
      untracked: false,
    });
  }
  return entries;
}

function splitUnifiedDiffByFile(unified: string): Map<string, string> {
  const result = new Map<string, string>();
  const chunks = unified.split(/^diff --git /mu);
  for (const chunk of chunks) {
    if (chunk.trim().length === 0) {
      continue;
    }
    const plusMatch = /^\+\+\+ b\/(.+)$/mu.exec(chunk);
    const minusMatch = /^--- a\/(.+)$/mu.exec(chunk);
    const headerLine = chunk.split("\n", 1)[0] ?? "";
    const headerMatch = / b\/(.+)$/u.exec(headerLine);
    const filePath = (plusMatch?.[1] ?? minusMatch?.[1] ?? headerMatch?.[1])
      ?.trim()
      .replaceAll("\\", "/");
    if (filePath !== undefined && filePath.length > 0) {
      result.set(filePath, chunk);
    }
  }
  return result;
}

async function formatUntrackedPreview(
  workspaceRoot: string,
  relativePath: string,
  maxChars: number,
): Promise<string> {
  try {
    const fullPath = path.resolve(workspaceRoot, relativePath);
    const relative = path.relative(workspaceRoot, fullPath);
    if (relative.startsWith("..") || path.isAbsolute(relative)) {
      return "";
    }
    const content = await fs.readFile(fullPath, "utf8");
    if (content.includes("\u0000")) {
      return "";
    }
    const fileLines = content.replaceAll("\r\n", "\n").split("\n");
    let out = `@@ L1..L${String(Math.max(1, fileLines.length))} @@\n`;
    for (let index = 0; index < fileLines.length; index += 1) {
      const formatted = `+ L${String(index + 1)}: ${clipLine(fileLines[index] ?? "")}\n`;
      if (out.length + formatted.length > maxChars) {
        out += "... (truncated; read specific line range if needed)\n";
        break;
      }
      out += formatted;
    }
    return out;
  } catch {
    return "";
  }
}

async function scanWorkspaceFiles(
  workspaceRoot: string,
  maxDepth: number,
  limit: number,
): Promise<string[]> {
  const collected: string[] = [];
  const walk = async (directory: string, prefix: string, depth: number): Promise<void> => {
    if (depth > maxDepth || collected.length >= limit) {
      return;
    }
    let dirEntries;
    try {
      dirEntries = await fs.readdir(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of dirEntries) {
      if (collected.length >= limit) {
        break;
      }
      const rel = prefix.length === 0 ? entry.name : `${prefix}/${entry.name}`;
      if (entry.isDirectory()) {
        if (!IGNORED_SCAN_DIRS.has(entry.name.toLowerCase())) {
          await walk(path.join(directory, entry.name), rel, depth + 1);
        }
      } else if (entry.isFile()) {
        collected.push(rel);
      }
    }
  };
  await walk(workspaceRoot, "", 0);
  return collected;
}

export type GitRunner = (
  args: readonly string[],
  cwd: string,
) => Promise<{ readonly stdout: string; readonly stderr: string }>;

export const EMPTY_BRANCH_INFO: BranchInfo = {
  isGitRepo: false,
  baseCandidates: [],
  dirtyFileCount: 0,
};

/** Validates that a user-chosen Git ref cannot be parsed as a CLI option or range. */
export function isSafeGitRef(reference: string): boolean {
  const trimmed = reference.trim();
  return (
    trimmed.length > 0 &&
    trimmed === reference &&
    !reference.startsWith("-") &&
    !reference.includes("..") &&
    !Array.from(reference).some((character) => {
      const code = character.charCodeAt(0);
      return code <= 0x20 || code === 0x7f;
    })
  );
}

/**
 * Inspects the current Git branch, available comparison base refs, and working-tree status.
 *
 * @param workspaceRoot Canonical workspace directory.
 * @param run Injectable command runner for tests.
 */
export async function inspectGitBranch(
  workspaceRoot: string,
  run: GitRunner = defaultGitRunner,
): Promise<BranchInfo> {
  const branch = await gitText(run, ["rev-parse", "--abbrev-ref", "HEAD"], workspaceRoot);
  if (branch === undefined) {
    return EMPTY_BRANCH_INFO;
  }
  const headCommit = await gitText(run, ["rev-parse", "HEAD"], workspaceRoot);

  const candidates: string[] = [];
  const addCandidate = (value: string | undefined): void => {
    if (value !== undefined && value.length > 0 && !candidates.includes(value)) {
      candidates.push(value);
    }
  };

  const remoteHead = await gitText(
    run,
    ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"],
    workspaceRoot,
  );
  if (remoteHead !== undefined) {
    const shortName = remoteHead.replace(/^origin\//u, "");
    if (shortName !== branch && (await commitExists(run, shortName, workspaceRoot))) {
      addCandidate(shortName);
    }
    if (shortName !== branch && (await commitExists(run, remoteHead, workspaceRoot))) {
      addCandidate(remoteHead);
    }
  }

  for (const name of ["main", "master", "origin/main", "origin/master", "develop", "trunk"]) {
    const shortName = name.replace(/^origin\//u, "");
    if (shortName !== branch && name !== branch && (await commitExists(run, name, workspaceRoot))) {
      addCandidate(name);
    }
  }

  if (await commitExists(run, "@{u}", workspaceRoot)) {
    const head = await gitText(run, ["rev-parse", "HEAD"], workspaceRoot);
    const upstream = await gitText(run, ["rev-parse", "@{u}"], workspaceRoot);
    if (head !== upstream) {
      addCandidate("@{u}");
    }
  }

  if (await commitExists(run, "HEAD~1", workspaceRoot)) {
    addCandidate("HEAD~1");
  }

  addCandidate("HEAD");

  const statusText = await gitText(run, ["status", "--porcelain"], workspaceRoot);
  const dirtyFileCount =
    statusText === undefined || statusText.length === 0
      ? 0
      : statusText.split("\n").filter((line) => line.trim().length > 0).length;

  return {
    isGitRepo: true,
    branch,
    ...(headCommit === undefined ? {} : { headCommit }),
    ...(candidates[0] === undefined ? {} : { defaultBaseRef: candidates[0] }),
    baseCandidates: candidates,
    dirtyFileCount,
  };
}

/**
 * Checks whether new commits have landed since a branch or explanation walkthrough was
 * published, so the sidebar can offer a one-click incremental update.
 */
export async function inspectWalkthroughUpdates(
  workspaceRoot: string,
  walkthrough: Walkthrough,
  run: GitRunner = defaultGitRunner,
): Promise<WalkthroughUpdateAvailability | undefined> {
  if (walkthrough.kind !== "branch" && walkthrough.kind !== "explanation") {
    return undefined;
  }
  const previousHead =
    walkthrough.kind === "branch" ? walkthrough.branchScope?.headCommit : walkthrough.sourceCommit;
  if (previousHead === undefined || !isSafeGitRef(previousHead)) {
    return undefined;
  }

  const branch = await gitText(run, ["rev-parse", "--abbrev-ref", "HEAD"], workspaceRoot);
  const currentHead = await gitText(run, ["rev-parse", "HEAD"], workspaceRoot);
  if (branch === undefined || currentHead === undefined) {
    return undefined;
  }
  if (
    walkthrough.kind === "branch" &&
    walkthrough.branchScope !== undefined &&
    walkthrough.branchScope.branch !== branch
  ) {
    return undefined;
  }
  if (currentHead === previousHead) {
    return undefined;
  }
  if (!(await commitExists(run, previousHead, workspaceRoot))) {
    return undefined;
  }

  const isAncestor = await isCommitAncestor(run, previousHead, currentHead, workspaceRoot);
  const rebased = !isAncestor;
  const rangeBase = isAncestor
    ? previousHead
    : await gitText(run, ["merge-base", previousHead, currentHead], workspaceRoot);

  const commits =
    rangeBase === undefined ? [] : await listCommitRange(run, rangeBase, currentHead, workspaceRoot);
  const countText =
    rangeBase === undefined
      ? undefined
      : await gitText(run, ["rev-list", "--count", `${rangeBase}..${currentHead}`], workspaceRoot);
  const parsedCount = countText === undefined ? Number.NaN : Number.parseInt(countText, 10);
  const newCommitCount = Number.isFinite(parsedCount) && parsedCount >= 0 ? parsedCount : commits.length;

  const statusText = await gitText(run, ["status", "--porcelain"], workspaceRoot);
  const dirtyFileCount =
    statusText === undefined || statusText.length === 0
      ? 0
      : statusText.split("\n").filter((line) => line.trim().length > 0).length;

  return {
    walkthroughId: walkthrough.id,
    previousHeadCommit: previousHead,
    currentHeadCommit: currentHead,
    newCommitCount,
    commits,
    rebased,
    dirtyFileCount,
  };
}

/**
 * Lists recent commits on the current branch so the user can choose a single latest
 * commit or a commit range ending at `HEAD` to explain standalone.
 */
export async function listRecentCommits(
  workspaceRoot: string,
  limit = 15,
  run: GitRunner = defaultGitRunner,
): Promise<RecentCommit[]> {
  const capped = Math.max(1, Math.min(50, Math.floor(limit)));
  const output = await gitText(
    run,
    ["log", "-n", String(capped), "--format=%H%x1f%h%x1f%P%x1f%s"],
    workspaceRoot,
  );
  if (output === undefined) {
    return [];
  }
  const commits: RecentCommit[] = [];
  for (const line of output.split("\n")) {
    const parts = line.split("\u001f");
    const fullSha = parts[0]?.trim() ?? "";
    const sha = parts[1]?.trim() ?? "";
    const parents = parts[2]?.trim() ?? "";
    const subject = parts.slice(3).join("\u001f").trim();
    if (fullSha.length > 0 && sha.length > 0 && subject.length > 0) {
      commits.push({
        fullSha,
        sha,
        subject,
        hasParent: parents.length > 0,
      });
    }
  }
  return commits;
}

async function isCommitAncestor(
  run: GitRunner,
  older: string,
  newer: string,
  cwd: string,
): Promise<boolean> {
  try {
    await run(["merge-base", "--is-ancestor", older, newer], cwd);
    return true;
  } catch {
    return false;
  }
}

async function listCommitRange(
  run: GitRunner,
  from: string,
  to: string,
  cwd: string,
): Promise<BranchCommit[]> {
  if (from === to) {
    return [];
  }
  const output = await gitText(
    run,
    ["log", "-n", "20", "--format=%h%x1f%s", `${from}..${to}`],
    cwd,
  );
  if (output === undefined) {
    return [];
  }
  const commits: BranchCommit[] = [];
  for (const line of output.split("\n")) {
    const separator = line.indexOf("\u001f");
    if (separator <= 0) {
      continue;
    }
    const sha = line.slice(0, separator).trim();
    const subject = line.slice(separator + 1).trim();
    if (sha.length > 0 && subject.length > 0) {
      commits.push({ sha, subject });
    }
  }
  return commits;
}

async function commitExists(run: GitRunner, ref: string, cwd: string): Promise<boolean> {
  return (await gitText(run, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], cwd)) !==
    undefined;
}

async function gitText(
  run: GitRunner,
  args: readonly string[],
  cwd: string,
): Promise<string | undefined> {
  try {
    const { stdout } = await run(args, cwd);
    const trimmed = stdout.trim();
    return trimmed.length === 0 ? undefined : trimmed;
  } catch {
    return undefined;
  }
}

async function gitRaw(
  run: GitRunner,
  args: readonly string[],
  cwd: string,
): Promise<string | undefined> {
  try {
    const { stdout } = await run(args, cwd);
    return stdout;
  } catch {
    return undefined;
  }
}

async function defaultGitRunner(
  args: readonly string[],
  cwd: string,
): Promise<{ stdout: string; stderr: string }> {
  return execFileAsync("git", [...args], {
    cwd,
    timeout: GIT_TIMEOUT_MILLISECONDS,
    maxBuffer: GIT_MAX_BUFFER_BYTES,
  });
}
