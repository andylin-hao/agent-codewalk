import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";

import { dataDirectory, workspaceFingerprint } from "./storage.js";
import type {
  AgentKind,
  InlineDiffLine,
  StepReviewState,
  TargetThread,
  ThreadMessage,
  Walkthrough,
  WalkthroughThreads,
} from "./types.js";

export const OVERVIEW_TARGET_ID = "__overview__";

const MAX_INLINE_DIFF_LINES = 28;

/** Returns the local sidecar path for a walkthrough's Q&A threads and review marks. */
export function threadFilePath(workspaceRoot: string, walkthroughId: string): string {
  const safeId = walkthroughId.replaceAll(/[^A-Za-z0-9._-]/gu, "_");
  return path.join(
    dataDirectory(),
    "workspaces",
    workspaceFingerprint(workspaceRoot),
    "threads",
    `${safeId}.json`,
  );
}

/** Loads persisted local Q&A threads for one walkthrough, returning an empty store if missing. */
export async function loadThreads(
  workspaceRoot: string,
  walkthroughId: string,
): Promise<WalkthroughThreads> {
  const target = threadFilePath(workspaceRoot, walkthroughId);
  try {
    const raw: unknown = JSON.parse(await fs.readFile(target, "utf8"));
    return parseWalkthroughThreads(raw, walkthroughId);
  } catch {
    return { walkthroughId, targets: {} };
  }
}

/** Persists Q&A threads atomically so interrupted writes never corrupt local notes. */
export async function saveThreads(
  workspaceRoot: string,
  threads: WalkthroughThreads,
): Promise<void> {
  const target = threadFilePath(workspaceRoot, threads.walkthroughId);
  await fs.mkdir(path.dirname(target), { recursive: true });
  const temp = `${target}.tmp-${randomUUID()}`;
  try {
    await fs.writeFile(temp, `${JSON.stringify(threads, undefined, 2)}\n`, "utf8");
    await fs.rename(temp, target);
  } finally {
    await fs.rm(temp, { force: true });
  }
}

/** Deletes local Q&A threads belonging to a deleted walkthrough. */
export async function deleteThreads(workspaceRoot: string, walkthroughId: string): Promise<void> {
  await fs.rm(threadFilePath(workspaceRoot, walkthroughId), { force: true });
}

/** Returns whether a saved thread sidecar already exists for a walkthrough session. */
export async function hasSavedThreads(
  workspaceRoot: string,
  walkthroughId: string,
): Promise<boolean> {
  try {
    await fs.access(threadFilePath(workspaceRoot, walkthroughId));
    return true;
  } catch {
    return false;
  }
}

/**
 * Carries Q&A threads, pinned notes, and review marks forward from a base walkthrough to
 * an incrementally updated revision, matching targets by stable `step.id`.
 *
 * Steps whose code was updated reset `"read"` back to `"unread"` so the reader notices
 * the change, while preserving `"question"` flags and every Q&A message verbatim.
 */
export function migrateThreads(
  previous: WalkthroughThreads,
  updated: Walkthrough,
): WalkthroughThreads {
  const targets: Record<string, TargetThread> = {};
  const overview = previous.targets[OVERVIEW_TARGET_ID];
  if (overview !== undefined && (overview.messages.length > 0 || overview.reviewState !== "unread")) {
    targets[OVERVIEW_TARGET_ID] = {
      reviewState: overview.reviewState,
      messages: [...overview.messages],
    };
  }
  for (const step of updated.steps) {
    const existing = previous.targets[step.id];
    if (existing === undefined) {
      continue;
    }
    if (existing.messages.length === 0 && existing.reviewState === "unread") {
      continue;
    }
    const reviewState: StepReviewState =
      step.updateStatus === "updated" && existing.reviewState === "read"
        ? "unread"
        : existing.reviewState;
    targets[step.id] = {
      reviewState,
      messages: [...existing.messages],
    };
  }
  return {
    walkthroughId: updated.id,
    targets,
  };
}

/** Strictly validates untrusted thread JSON read from disk. */
export function parseWalkthroughThreads(
  value: unknown,
  fallbackWalkthroughId: string,
): WalkthroughThreads {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { walkthroughId: fallbackWalkthroughId, targets: {} };
  }
  const obj = value as Record<string, unknown>;
  const walkthroughId =
    typeof obj.walkthroughId === "string" && obj.walkthroughId.length > 0
      ? obj.walkthroughId
      : fallbackWalkthroughId;
  const rawTargets = obj.targets;
  const targets: Record<string, TargetThread> = {};
  if (typeof rawTargets === "object" && rawTargets !== null && !Array.isArray(rawTargets)) {
    for (const [key, entry] of Object.entries(rawTargets as Record<string, unknown>)) {
      const parsed = parseTargetThread(entry);
      if (parsed !== undefined) {
        targets[key] = parsed;
      }
    }
  }
  return { walkthroughId, targets };
}

function parseTargetThread(value: unknown): TargetThread | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  const obj = value as Record<string, unknown>;
  const reviewState: StepReviewState =
    obj.reviewState === "read" || obj.reviewState === "question" ? obj.reviewState : "unread";
  const messages: ThreadMessage[] = [];
  if (Array.isArray(obj.messages)) {
    for (const item of obj.messages) {
      const parsed = parseMessage(item);
      if (parsed !== undefined) {
        messages.push(parsed);
      }
    }
  }
  return { reviewState, messages };
}

function parseMessage(value: unknown): ThreadMessage | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  const obj = value as Record<string, unknown>;
  if (
    typeof obj.id !== "string" ||
    obj.id.length === 0 ||
    (obj.role !== "user" && obj.role !== "assistant") ||
    typeof obj.text !== "string" ||
    obj.text.length === 0 ||
    typeof obj.createdAt !== "string"
  ) {
    return undefined;
  }
  const agent: AgentKind | undefined =
    obj.agent === "codex" ||
    obj.agent === "claude-code" ||
    obj.agent === "opencode" ||
    obj.agent === "antigravity" ||
    obj.agent === "other"
      ? obj.agent
      : undefined;
  return {
    id: obj.id,
    role: obj.role,
    text: obj.text,
    createdAt: obj.createdAt,
    ...(agent === undefined ? {} : { agent }),
    ...(obj.pinned === true ? { pinned: true } : {}),
  };
}

/** Appends a message to a target's conversation thread immutably. */
export function appendThreadMessage(
  threads: WalkthroughThreads,
  targetId: string,
  message: ThreadMessage,
): WalkthroughThreads {
  const existing = threads.targets[targetId] ?? { reviewState: "unread" as const, messages: [] };
  return {
    walkthroughId: threads.walkthroughId,
    targets: {
      ...threads.targets,
      [targetId]: {
        reviewState: existing.reviewState,
        messages: [...existing.messages, message],
      },
    },
  };
}

/** Updates a step's local review state immutably. */
export function withReviewState(
  threads: WalkthroughThreads,
  targetId: string,
  reviewState: StepReviewState,
): WalkthroughThreads {
  const existing = threads.targets[targetId] ?? { reviewState: "unread" as const, messages: [] };
  return {
    walkthroughId: threads.walkthroughId,
    targets: {
      ...threads.targets,
      [targetId]: {
        reviewState,
        messages: existing.messages,
      },
    },
  };
}

/** Toggles the `pinned` flag on one message inside a target's thread. */
export function toggleMessagePin(
  threads: WalkthroughThreads,
  targetId: string,
  messageId: string,
): WalkthroughThreads {
  const existing = threads.targets[targetId];
  if (existing === undefined) {
    return threads;
  }
  return {
    walkthroughId: threads.walkthroughId,
    targets: {
      ...threads.targets,
      [targetId]: {
        reviewState: existing.reviewState,
        messages: existing.messages.map((entry) =>
          entry.id === messageId
            ? { ...entry, ...(entry.pinned === true ? { pinned: false } : { pinned: true }) }
            : entry,
        ),
      },
    },
  };
}

/**
 * Computes a compact inline before/after diff preview for rendering inside a step card.
 *
 * Keeps common leading/trailing context lines short and caps total output so large blocks
 * remain readable in a narrow sidebar while full comparison stays one click away.
 */
export function computeInlineDiff(
  previousText: string | undefined,
  currentText: string | undefined,
  maxLines: number = MAX_INLINE_DIFF_LINES,
): InlineDiffLine[] {
  if (previousText === undefined || currentText === undefined) {
    return [];
  }
  const oldLines = previousText.replaceAll("\r\n", "\n").split("\n");
  const newLines = currentText.replaceAll("\r\n", "\n").split("\n");
  let prefix = 0;
  while (
    prefix < oldLines.length &&
    prefix < newLines.length &&
    oldLines[prefix] === newLines[prefix]
  ) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < oldLines.length - prefix &&
    suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const lines: InlineDiffLine[] = [];
  if (prefix > 0) {
    lines.push({ kind: "context", text: oldLines[prefix - 1] ?? "" });
  }
  for (let index = prefix; index < oldLines.length - suffix; index += 1) {
    lines.push({ kind: "remove", text: oldLines[index] ?? "" });
  }
  for (let index = prefix; index < newLines.length - suffix; index += 1) {
    lines.push({ kind: "add", text: newLines[index] ?? "" });
  }
  if (suffix > 0) {
    lines.push({ kind: "context", text: oldLines[oldLines.length - suffix] ?? "" });
  }
  if (lines.length <= maxLines) {
    return lines;
  }
  return [...lines.slice(0, maxLines - 1), { kind: "context", text: "…" }];
}

/** Exports review-flagged steps and Q&A notes into a clean Markdown summary. */
export function buildReviewMarkdown(
  walkthrough: Walkthrough,
  threads: WalkthroughThreads,
  language: string,
): string {
  const chinese = language.toLowerCase().startsWith("zh");
  const lines: string[] = [`# ${walkthrough.title}`, ""];
  if (walkthrough.branchScope !== undefined) {
    lines.push(
      `> ${walkthrough.branchScope.branch} ← ${walkthrough.branchScope.baseRef} (+${String(walkthrough.branchScope.additions)} / -${String(walkthrough.branchScope.deletions)})`,
      "",
    );
  }

  const overviewThread = threads.targets[OVERVIEW_TARGET_ID];
  if (overviewThread !== undefined && overviewThread.messages.length > 0) {
    lines.push(chinese ? "## 总体设计追问" : "## Overview Q&A", "");
    appendThreadMarkdown(lines, overviewThread.messages, chinese);
  }

  for (const step of walkthrough.steps) {
    const thread = threads.targets[step.id];
    if (thread === undefined) {
      continue;
    }
    const flagged = thread.reviewState === "question";
    const hasMessages = thread.messages.length > 0;
    if (!flagged && !hasMessages) {
      continue;
    }
    const location =
      step.path !== undefined && step.anchor !== undefined
        ? ` (\`${step.path}:${String(step.anchor.startLine)}-${String(step.anchor.endLine)}\`)`
        : "";
    const tag = flagged ? (chinese ? " [待确认]" : " [Needs follow-up]") : "";
    lines.push(`## ${step.title}${location}${tag}`, "");
    if (hasMessages) {
      appendThreadMarkdown(lines, thread.messages, chinese);
    }
  }

  if (lines.length <= 2 || (lines.length <= 4 && walkthrough.branchScope !== undefined)) {
    lines.push(
      chinese
        ? "_当前还没有标记疑问或追问记录。_"
        : "_No questions or follow-up notes recorded yet._",
    );
  }
  return `${lines.join("\n").trimEnd()}\n`;
}

function appendThreadMarkdown(
  lines: string[],
  messages: readonly ThreadMessage[],
  chinese: boolean,
): void {
  for (const message of messages) {
    const prefix =
      message.role === "user"
        ? chinese
          ? "**问：**"
          : "**Q:**"
        : message.pinned === true
          ? chinese
            ? "**答（已钉选）：**"
            : "**A (pinned):**"
          : chinese
            ? "**答：**"
            : "**A:**";
    lines.push(`- ${prefix} ${message.text.replaceAll("\n", "\n  ")}`);
  }
  lines.push("");
}
