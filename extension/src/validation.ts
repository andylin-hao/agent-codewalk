import type {
  AgentKind,
  BranchCase,
  BranchCommit,
  BranchScope,
  BranchTone,
  ChangeHunk,
  ChangeKind,
  CodeAnchor,
  DiagramEdge,
  DiagramNode,
  ExcludedChange,
  LayoutBlock,
  LayoutDirection,
  OverviewDiagram,
  PipelineStage,
  SequenceMessage,
  SequenceMessageKind,
  StepRole,
  StepUpdateStatus,
  StepVisual,
  Walkthrough,
  WalkthroughOverview,
  WalkthroughStep,
  WalkthroughUpdate,
} from "./types.js";

export class WalkthroughValidationError extends Error {}

const STEP_ROLES = [
  "chapter",
  "entry",
  "core",
  "data",
  "wiring",
  "guard",
  "test",
  "context",
] as const;

const STEP_UPDATE_STATUSES = ["added", "updated", "shifted", "unchanged"] as const;

export function parseWalkthrough(value: unknown): Walkthrough {
  const object = record(value, "walkthrough");
  exactKeys(
    object,
    [
      "schemaVersion",
      "companionVersion",
      "kind",
      "id",
      "workspaceFingerprint",
      "title",
      "summary",
      "overview",
      "branchScope",
      "sourceCommit",
      "update",
      "agent",
      "task",
      "createdAt",
      "steps",
      "fileOrder",
      "flowOrder",
      "changedHunks",
      "uncoveredHunks",
      "excludedChanges",
      "degradedBaseline",
    ],
    "walkthrough",
  );
  literal(object.schemaVersion, 1, "schemaVersion");
  const steps = array(object.steps, "steps").map((step, index) =>
    parseStep(step, `steps[${String(index)}]`),
  );
  if (steps.length === 0) {
    fail("steps must not be empty");
  }
  if (steps.length > 500) {
    fail("steps must contain at most 500 items");
  }
  const stepIdentifiers = new Set(steps.map((step) => step.id));
  const fileOrder = stringArray(object.fileOrder, "fileOrder");
  const flowOrder = stringArray(object.flowOrder, "flowOrder");
  validateOrder(fileOrder, stepIdentifiers, "fileOrder");
  validateOrder(flowOrder, stepIdentifiers, "flowOrder");
  validateFlow(steps, flowOrder, stepIdentifiers);
  const overview =
    object.overview === undefined ? undefined : parseOverview(object.overview, stepIdentifiers);
  const branchScope =
    object.branchScope === undefined ? undefined : parseBranchScope(object.branchScope);
  const sourceCommit =
    object.sourceCommit === undefined
      ? undefined
      : boundedString(object.sourceCommit, "sourceCommit", 64);
  const update =
    object.update === undefined ? undefined : parseWalkthroughUpdate(object.update);
  const agent = record(object.agent, "agent");
  const task = record(object.task, "task");
  exactKeys(agent, ["kind", "sessionId"], "agent");
  exactKeys(task, ["id", "goal", "startedAt", "completedAt"], "task");
  const result: Walkthrough = {
    schemaVersion: 1,
    ...(object.companionVersion === undefined
      ? {}
      : { companionVersion: boundedString(object.companionVersion, "companionVersion", 40) }),
    kind: enumeration(object.kind, ["change", "explanation", "branch"] as const, "kind"),
    id: string(object.id, "id"),
    workspaceFingerprint: hash(object.workspaceFingerprint, "workspaceFingerprint"),
    title: boundedString(object.title, "title", 200),
    summary: boundedString(object.summary, "summary", 10_000),
    ...(overview === undefined ? {} : { overview }),
    ...(branchScope === undefined ? {} : { branchScope }),
    ...(sourceCommit === undefined ? {} : { sourceCommit }),
    ...(update === undefined ? {} : { update }),
    agent: {
      kind: enumeration(
        agent.kind,
        ["codex", "claude-code", "opencode", "antigravity", "other"] as const,
        "agent.kind",
      ) satisfies AgentKind,
      ...(agent.sessionId === undefined
        ? {}
        : { sessionId: string(agent.sessionId, "agent.sessionId") }),
    },
    task: {
      id: string(task.id, "task.id"),
      goal: string(task.goal, "task.goal"),
      startedAt: date(task.startedAt, "task.startedAt"),
      completedAt: date(task.completedAt, "task.completedAt"),
    },
    createdAt: date(object.createdAt, "createdAt"),
    steps,
    fileOrder,
    flowOrder,
    changedHunks: parseHunks(object.changedHunks, "changedHunks"),
    uncoveredHunks: parseHunks(object.uncoveredHunks, "uncoveredHunks"),
    excludedChanges: array(object.excludedChanges, "excludedChanges").map(parseExcluded),
    degradedBaseline: boolean(object.degradedBaseline, "degradedBaseline"),
  };
  if (result.uncoveredHunks.length > 0 && !result.degradedBaseline && result.kind !== "branch") {
    fail("uncoveredHunks is only allowed when degradedBaseline is true or kind is branch");
  }
  if (result.kind === "explanation") {
    validateExplanation(result);
  }
  return result;
}

function parseOverview(value: unknown, stepIdentifiers: Set<string>): WalkthroughOverview {
  const object = record(value, "overview");
  exactKeys(object, ["problem", "design", "takeaways", "diagram"], "overview");
  const takeaways =
    object.takeaways === undefined
      ? undefined
      : parseTakeaways(object.takeaways, "overview.takeaways");
  const diagram =
    object.diagram === undefined
      ? undefined
      : parseDiagram(object.diagram, stepIdentifiers, "overview.diagram");
  return {
    problem: boundedString(object.problem, "overview.problem", 4_000),
    design: boundedString(object.design, "overview.design", 10_000),
    ...(takeaways === undefined ? {} : { takeaways }),
    ...(diagram === undefined ? {} : { diagram }),
  };
}

function parseTakeaways(value: unknown, field: string): string[] {
  const items = array(value, field);
  if (items.length > 20) {
    fail(`${field} must contain at most 20 items`);
  }
  return items.map((item, index) => boundedString(item, `${field}[${String(index)}]`, 500));
}

function parseDiagram(
  value: unknown,
  stepIdentifiers: Set<string>,
  field: string,
): OverviewDiagram {
  const object = record(value, field);
  exactKeys(object, ["nodes", "edges"], field);
  const rawNodes = array(object.nodes, `${field}.nodes`);
  if (rawNodes.length === 0 || rawNodes.length > 30) {
    fail(`${field}.nodes must contain between 1 and 30 items`);
  }
  const rawEdges = array(object.edges, `${field}.edges`);
  if (rawEdges.length > 60) {
    fail(`${field}.edges must contain at most 60 items`);
  }
  const nodeIds = new Set<string>();
  const nodes: DiagramNode[] = rawNodes.map((entry, index) => {
    const nodeField = `${field}.nodes[${String(index)}]`;
    const item = record(entry, nodeField);
    exactKeys(item, ["id", "label", "detail", "stepId"], nodeField);
    const id = boundedString(item.id, `${nodeField}.id`, 100);
    if (nodeIds.has(id)) {
      fail(`${nodeField}.id duplicates node ${id}`);
    }
    nodeIds.add(id);
    const stepId =
      item.stepId === undefined ? undefined : boundedString(item.stepId, `${nodeField}.stepId`, 100);
    if (stepId !== undefined && !stepIdentifiers.has(stepId)) {
      fail(`${nodeField}.stepId references unknown step: ${stepId}`);
    }
    return {
      id,
      label: boundedString(item.label, `${nodeField}.label`, 120),
      ...(item.detail === undefined
        ? {}
        : { detail: boundedString(item.detail, `${nodeField}.detail`, 300) }),
      ...(stepId === undefined ? {} : { stepId }),
    };
  });
  const edges: DiagramEdge[] = rawEdges.map((entry, index) => {
    const edgeField = `${field}.edges[${String(index)}]`;
    const item = record(entry, edgeField);
    exactKeys(item, ["from", "to", "label"], edgeField);
    const from = boundedString(item.from, `${edgeField}.from`, 100);
    const to = boundedString(item.to, `${edgeField}.to`, 100);
    if (!nodeIds.has(from)) {
      fail(`${edgeField}.from references unknown diagram node: ${from}`);
    }
    if (!nodeIds.has(to)) {
      fail(`${edgeField}.to references unknown diagram node: ${to}`);
    }
    if (from === to) {
      fail(`${edgeField} cannot connect diagram node ${from} to itself`);
    }
    return {
      from,
      to,
      ...(item.label === undefined
        ? {}
        : { label: boundedString(item.label, `${edgeField}.label`, 100) }),
    };
  });
  return { nodes, edges };
}

function parseBranchScope(value: unknown): BranchScope {
  const object = record(value, "branchScope");
  exactKeys(
    object,
    [
      "branch",
      "baseRef",
      "mergeBase",
      "headCommit",
      "includeWorkingTree",
      "commits",
      "changedFileCount",
      "additions",
      "deletions",
    ],
    "branchScope",
  );
  const rawCommits = array(object.commits, "branchScope.commits");
  if (rawCommits.length > 100) {
    fail("branchScope.commits must contain at most 100 items");
  }
  const commits: BranchCommit[] = rawCommits.map((entry, index) => {
    const commitField = `branchScope.commits[${String(index)}]`;
    const item = record(entry, commitField);
    exactKeys(item, ["sha", "subject"], commitField);
    return {
      sha: boundedString(item.sha, `${commitField}.sha`, 64),
      subject: boundedString(item.subject, `${commitField}.subject`, 300),
    };
  });
  return {
    branch: boundedString(object.branch, "branchScope.branch", 200),
    baseRef: boundedString(object.baseRef, "branchScope.baseRef", 200),
    mergeBase: boundedString(object.mergeBase, "branchScope.mergeBase", 64),
    headCommit: boundedString(object.headCommit, "branchScope.headCommit", 64),
    includeWorkingTree: boolean(object.includeWorkingTree, "branchScope.includeWorkingTree"),
    commits,
    changedFileCount: nonNegativeInteger(object.changedFileCount, "branchScope.changedFileCount"),
    additions: nonNegativeInteger(object.additions, "branchScope.additions"),
    deletions: nonNegativeInteger(object.deletions, "branchScope.deletions"),
  };
}

function parseWalkthroughUpdate(value: unknown): WalkthroughUpdate {
  const object = record(value, "update");
  exactKeys(
    object,
    [
      "baseWalkthroughId",
      "previousHeadCommit",
      "headCommit",
      "revision",
      "rebased",
      "summary",
      "commits",
    ],
    "update",
  );
  const rawCommits = object.commits === undefined ? undefined : array(object.commits, "update.commits");
  if (rawCommits !== undefined && rawCommits.length > 100) {
    fail("update.commits must contain at most 100 items");
  }
  const commits: BranchCommit[] | undefined = rawCommits?.map((entry, index) => {
    const commitField = `update.commits[${String(index)}]`;
    const item = record(entry, commitField);
    exactKeys(item, ["sha", "subject"], commitField);
    return {
      sha: boundedString(item.sha, `${commitField}.sha`, 64),
      subject: boundedString(item.subject, `${commitField}.subject`, 300),
    };
  });
  return {
    baseWalkthroughId: boundedString(object.baseWalkthroughId, "update.baseWalkthroughId", 100),
    previousHeadCommit: boundedString(object.previousHeadCommit, "update.previousHeadCommit", 64),
    headCommit: boundedString(object.headCommit, "update.headCommit", 64),
    revision: integerRange(object.revision, "update.revision", 2, 1_000),
    ...(object.rebased === undefined
      ? {}
      : { rebased: boolean(object.rebased, "update.rebased") }),
    ...(object.summary === undefined
      ? {}
      : { summary: boundedString(object.summary, "update.summary", 1_000) }),
    ...(commits === undefined ? {} : { commits }),
  };
}

/**
 * Enforces what it means for a walkthrough to explain rather than record a change.
 */
function validateExplanation(walkthrough: Walkthrough): void {
  if (walkthrough.changedHunks.length > 0) {
    fail("an explanation walkthrough must not report changed hunks");
  }
  if (walkthrough.uncoveredHunks.length > 0) {
    fail("an explanation walkthrough must not report uncovered hunks");
  }
  if (walkthrough.degradedBaseline) {
    fail("an explanation walkthrough cannot have a degraded baseline");
  }
  for (const step of walkthrough.steps) {
    if (step.changeKind !== "context") {
      fail(`an explanation walkthrough may only contain context steps: ${step.id}`);
    }
    if (step.previousText !== undefined) {
      fail(`an explanation walkthrough step cannot record replaced text: ${step.id}`);
    }
    if (step.anchor !== undefined && !step.targetAvailable) {
      fail(`an explanation walkthrough step must point at code that exists: ${step.id}`);
    }
  }
}

function parseStep(value: unknown, field: string): WalkthroughStep {
  const object = record(value, field);
  exactKeys(
    object,
    [
      "id",
      "parentId",
      "depth",
      "role",
      "path",
      "title",
      "transition",
      "visual",
      "explanation",
      "changeKind",
      "anchor",
      "flowAfter",
      "targetAvailable",
      "previousText",
      "updateStatus",
    ],
    field,
  );
  const hasPath = object.path !== undefined;
  const hasAnchor = object.anchor !== undefined;
  if (hasPath && !hasAnchor) {
    fail(`${field}.anchor is required when path is present`);
  }
  if (!hasPath && hasAnchor) {
    fail(`${field}.path is required when anchor is present`);
  }
  const path = hasPath ? relativePath(object.path, `${field}.path`) : undefined;
  const anchor = hasAnchor ? parseAnchor(object.anchor, `${field}.anchor`) : undefined;
  const changeKind = enumeration(
    object.changeKind,
    ["add", "modify", "delete", "rename", "context"] as const,
    `${field}.changeKind`,
  ) satisfies ChangeKind;
  const targetAvailable = boolean(object.targetAvailable, `${field}.targetAvailable`);
  const transition =
    object.transition === undefined
      ? undefined
      : boundedString(object.transition, `${field}.transition`, 500);
  const visual =
    object.visual === undefined ? undefined : parseStepVisual(object.visual, `${field}.visual`);
  const previousText =
    object.previousText === undefined
      ? undefined
      : boundedString(object.previousText, `${field}.previousText`, 4_100);
  const updateStatus =
    object.updateStatus === undefined
      ? undefined
      : (enumeration(
          object.updateStatus,
          STEP_UPDATE_STATUSES,
          `${field}.updateStatus`,
        ) satisfies StepUpdateStatus);
  if (!hasPath) {
    if (targetAvailable) {
      fail(`${field} is a conceptual step and cannot set targetAvailable to true`);
    }
    if (changeKind !== "context") {
      fail(`${field} is a conceptual step and must use changeKind "context"`);
    }
    if (previousText !== undefined) {
      fail(`${field} is a conceptual step and cannot carry previousText`);
    }
  }
  return {
    id: boundedString(object.id, `${field}.id`, 100),
    ...(object.parentId === undefined
      ? {}
      : { parentId: boundedString(object.parentId, `${field}.parentId`, 100) }),
    depth: object.depth === undefined ? 0 : boundedInteger(object.depth, `${field}.depth`, 8),
    ...(object.role === undefined
      ? {}
      : { role: enumeration(object.role, STEP_ROLES, `${field}.role`) satisfies StepRole }),
    ...(path === undefined ? {} : { path }),
    title: boundedString(object.title, `${field}.title`, 200),
    ...(transition === undefined ? {} : { transition }),
    ...(visual === undefined ? {} : { visual }),
    explanation: boundedString(object.explanation, `${field}.explanation`, 10_000),
    changeKind,
    ...(anchor === undefined ? {} : { anchor }),
    flowAfter: uniqueStringArray(object.flowAfter, `${field}.flowAfter`),
    targetAvailable,
    ...(previousText === undefined ? {} : { previousText }),
    ...(updateStatus === undefined ? {} : { updateStatus }),
  };
}

function parseStepVisual(value: unknown, field: string): StepVisual {
  const object = record(value, field);
  const kind = enumeration(
    object.kind,
    ["pipeline", "branches", "layout", "sequence"] as const,
    `${field}.kind`,
  );
  const title =
    object.title === undefined ? undefined : boundedString(object.title, `${field}.title`, 120);
  switch (kind) {
    case "pipeline": {
      exactKeys(object, ["kind", "title", "stages"], field);
      const rawStages = boundedArray(object.stages, `${field}.stages`, 3, 6);
      const stages: PipelineStage[] = rawStages.map((entry, index) => {
        const itemField = `${field}.stages[${String(index)}]`;
        const item = record(entry, itemField);
        exactKeys(item, ["label", "detail", "edgeLabel", "highlight"], itemField);
        return {
          label: boundedString(item.label, `${itemField}.label`, 80),
          ...(item.detail === undefined
            ? {}
            : { detail: boundedString(item.detail, `${itemField}.detail`, 160) }),
          ...(item.edgeLabel === undefined
            ? {}
            : { edgeLabel: boundedString(item.edgeLabel, `${itemField}.edgeLabel`, 40) }),
          ...(item.highlight === undefined
            ? {}
            : { highlight: boolean(item.highlight, `${itemField}.highlight`) }),
        };
      });
      return { kind, ...(title === undefined ? {} : { title }), stages };
    }
    case "branches": {
      exactKeys(object, ["kind", "title", "condition", "cases"], field);
      const condition = boundedString(object.condition, `${field}.condition`, 160);
      const rawCases = boundedArray(object.cases, `${field}.cases`, 2, 5);
      const cases: BranchCase[] = rawCases.map((entry, index) => {
        const itemField = `${field}.cases[${String(index)}]`;
        const item = record(entry, itemField);
        exactKeys(item, ["when", "outcome", "tone", "highlight"], itemField);
        return {
          when: boundedString(item.when, `${itemField}.when`, 120),
          outcome: boundedString(item.outcome, `${itemField}.outcome`, 200),
          ...(item.tone === undefined
            ? {}
            : {
                tone: enumeration(
                  item.tone,
                  ["normal", "ok", "warn", "error"] as const,
                  `${itemField}.tone`,
                ) satisfies BranchTone,
              }),
          ...(item.highlight === undefined
            ? {}
            : { highlight: boolean(item.highlight, `${itemField}.highlight`) }),
        };
      });
      return { kind, ...(title === undefined ? {} : { title }), condition, cases };
    }
    case "layout": {
      exactKeys(object, ["kind", "title", "direction", "blocks"], field);
      const direction =
        object.direction === undefined
          ? undefined
          : (enumeration(
              object.direction,
              ["horizontal", "vertical"] as const,
              `${field}.direction`,
            ) satisfies LayoutDirection);
      const rawBlocks = boundedArray(object.blocks, `${field}.blocks`, 2, 8);
      const blocks: LayoutBlock[] = rawBlocks.map((entry, index) => {
        const itemField = `${field}.blocks[${String(index)}]`;
        const item = record(entry, itemField);
        exactKeys(item, ["label", "detail", "weight", "highlight"], itemField);
        return {
          label: boundedString(item.label, `${itemField}.label`, 80),
          ...(item.detail === undefined
            ? {}
            : { detail: boundedString(item.detail, `${itemField}.detail`, 160) }),
          ...(item.weight === undefined
            ? {}
            : { weight: rangeInteger(item.weight, `${itemField}.weight`, 1, 12) }),
          ...(item.highlight === undefined
            ? {}
            : { highlight: boolean(item.highlight, `${itemField}.highlight`) }),
        };
      });
      return {
        kind,
        ...(title === undefined ? {} : { title }),
        ...(direction === undefined ? {} : { direction }),
        blocks,
      };
    }
    case "sequence": {
      exactKeys(object, ["kind", "title", "actors", "messages"], field);
      const rawActors = boundedArray(object.actors, `${field}.actors`, 2, 3);
      const actorSet = new Set<string>();
      const actors = rawActors.map((entry, index) => {
        const actor = boundedString(entry, `${field}.actors[${String(index)}]`, 60);
        if (actorSet.has(actor)) {
          fail(`${field}.actors contains duplicate actor: ${actor}`);
        }
        actorSet.add(actor);
        return actor;
      });
      const rawMessages = boundedArray(object.messages, `${field}.messages`, 2, 6);
      const messages: SequenceMessage[] = rawMessages.map((entry, index) => {
        const itemField = `${field}.messages[${String(index)}]`;
        const item = record(entry, itemField);
        exactKeys(item, ["from", "to", "label", "kind", "highlight"], itemField);
        const from = boundedString(item.from, `${itemField}.from`, 60);
        const to = boundedString(item.to, `${itemField}.to`, 60);
        if (!actorSet.has(from)) {
          fail(`${itemField}.from references unknown actor: ${from}`);
        }
        if (!actorSet.has(to)) {
          fail(`${itemField}.to references unknown actor: ${to}`);
        }
        if (from === to) {
          fail(`${itemField} cannot connect actor ${from} to itself`);
        }
        return {
          from,
          to,
          label: boundedString(item.label, `${itemField}.label`, 100),
          ...(item.kind === undefined
            ? {}
            : {
                kind: enumeration(
                  item.kind,
                  ["call", "reply", "async"] as const,
                  `${itemField}.kind`,
                ) satisfies SequenceMessageKind,
              }),
          ...(item.highlight === undefined
            ? {}
            : { highlight: boolean(item.highlight, `${itemField}.highlight`) }),
        };
      });
      return { kind, ...(title === undefined ? {} : { title }), actors, messages };
    }
  }
}

function boundedArray(value: unknown, field: string, min: number, max: number): unknown[] {
  const items = array(value, field);
  if (items.length < min || items.length > max) {
    fail(`${field} must contain between ${String(min)} and ${String(max)} items`);
  }
  return items;
}

function rangeInteger(value: unknown, field: string, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    fail(`${field} must be an integer between ${String(min)} and ${String(max)}`);
  }
  return value;
}

function parseAnchor(value: unknown, field: string): CodeAnchor {
  const object = record(value, field);
  exactKeys(object, ["startLine", "endLine", "lineCount", "normalizedHash", "symbol"], field);
  const startLine = positiveInteger(object.startLine, `${field}.startLine`);
  const endLine = positiveInteger(object.endLine, `${field}.endLine`);
  if (endLine < startLine) {
    fail(`${field}.endLine must not precede startLine`);
  }
  const lineCount = positiveInteger(object.lineCount, `${field}.lineCount`);
  if (lineCount !== endLine - startLine + 1) {
    fail(`${field}.lineCount must match the selected range`);
  }
  return {
    startLine,
    endLine,
    lineCount,
    normalizedHash: hash(object.normalizedHash, `${field}.normalizedHash`),
    ...(object.symbol === undefined
      ? {}
      : { symbol: string(object.symbol, `${field}.symbol`) }),
  };
}

function parseHunks(value: unknown, field: string): ChangeHunk[] {
  return array(value, field).map((hunk, index) =>
    parseHunk(hunk, `${field}[${String(index)}]`),
  );
}

function parseHunk(value: unknown, field: string): ChangeHunk {
  const object = record(value, field);
  exactKeys(object, ["path", "startLine", "endLine", "kind"], field);
  const startLine = positiveInteger(object.startLine, `${field}.startLine`);
  const endLine = positiveInteger(object.endLine, `${field}.endLine`);
  if (endLine < startLine) {
    fail(`${field}.endLine must not precede startLine`);
  }
  return {
    path: relativePath(object.path, `${field}.path`),
    startLine,
    endLine,
    kind: enumeration(
      object.kind,
      ["add", "modify", "delete"] as const,
      `${field}.kind`,
    ),
  };
}

function parseExcluded(value: unknown, index: number): ExcludedChange {
  const field = `excludedChanges[${String(index)}]`;
  const object = record(value, field);
  exactKeys(object, ["path", "reason"], field);
  return {
    path: relativePath(object.path, `${field}.path`),
    reason: string(object.reason, `${field}.reason`),
  };
}

function validateFlow(
  steps: readonly WalkthroughStep[],
  flowOrder: readonly string[],
  identifiers: Set<string>,
): void {
  const positions = new Map(flowOrder.map((identifier, index) => [identifier, index]));
  for (const step of steps) {
    for (const predecessor of step.flowAfter) {
      if (!identifiers.has(predecessor)) {
        fail(`step ${step.id} references an unknown flow predecessor: ${predecessor}`);
      }
      if (predecessor === step.id) {
        fail(`step ${step.id} cannot depend on itself`);
      }
      const predecessorPosition = positions.get(predecessor);
      const stepPosition = positions.get(step.id);
      if (
        predecessorPosition === undefined ||
        stepPosition === undefined ||
        predecessorPosition >= stepPosition
      ) {
        fail(`flowOrder does not place ${predecessor} before ${step.id}`);
      }
    }
  }
}

function validateOrder(order: readonly string[], identifiers: Set<string>, field: string): void {
  if (order.length !== identifiers.size || new Set(order).size !== order.length) {
    fail(`${field} must contain every step exactly once`);
  }
  for (const identifier of order) {
    if (!identifiers.has(identifier)) {
      fail(`${field} contains unknown step: ${identifier}`);
    }
  }
}

function relativePath(value: unknown, field: string): string {
  const result = string(value, field).replaceAll("\\", "/");
  if (result.startsWith("/") || /^[a-zA-Z]:\//u.test(result)) {
    fail(`${field} must be relative to the workspace`);
  }
  if (result.split("/").some((component) => component === "..")) {
    fail(`${field} must not contain parent traversal`);
  }
  return result;
}

function record(value: unknown, field: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    fail(`${field} must be an object`);
  }
  return value as Record<string, unknown>;
}

function array(value: unknown, field: string): unknown[] {
  if (!Array.isArray(value)) {
    fail(`${field} must be an array`);
  }
  return value;
}

function stringArray(value: unknown, field: string): string[] {
  return array(value, field).map((item, index) => string(item, `${field}[${String(index)}]`));
}

function uniqueStringArray(value: unknown, field: string): string[] {
  const result = stringArray(value, field);
  if (new Set(result).size !== result.length) {
    fail(`${field} must contain unique values`);
  }
  return result;
}

function string(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    fail(`${field} must be a non-empty string`);
  }
  return value;
}

function boundedString(value: unknown, field: string, maximum: number): string {
  const result = string(value, field);
  const characters = Array.from(result).length;
  if (characters > maximum) {
    fail(`${field} must contain at most ${String(maximum)} characters`);
  }
  return result;
}

function exactKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
  field: string,
): void {
  const allowedKeys = new Set(allowed);
  const unexpected = Object.keys(value).find((key) => !allowedKeys.has(key));
  if (unexpected !== undefined) {
    fail(`${field} contains an unknown property: ${unexpected}`);
  }
}

function boolean(value: unknown, field: string): boolean {
  if (typeof value !== "boolean") {
    fail(`${field} must be a boolean`);
  }
  return value;
}

/** A whole number from zero to `maximum`, for a field where zero is meaningful. */
function boundedInteger(value: unknown, field: string, maximum: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > maximum) {
    fail(`${field} must be an integer between 0 and ${String(maximum)}`);
  }
  return value;
}

function integerRange(value: unknown, field: string, minimum: number, maximum: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < minimum || value > maximum) {
    fail(`${field} must be an integer between ${String(minimum)} and ${String(maximum)}`);
  }
  return value;
}

function nonNegativeInteger(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    fail(`${field} must be a non-negative integer`);
  }
  return value;
}

function positiveInteger(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    fail(`${field} must be a positive integer`);
  }
  return value;
}

function hash(value: unknown, field: string): string {
  const result = string(value, field);
  if (!/^[a-f0-9]{64}$/u.test(result)) {
    fail(`${field} must be a lowercase SHA-256 hash`);
  }
  return result;
}

function date(value: unknown, field: string): string {
  const result = string(value, field);
  if (Number.isNaN(Date.parse(result))) {
    fail(`${field} must be an ISO date-time`);
  }
  return result;
}

function literal(value: unknown, expected: unknown, field: string): void {
  if (value !== expected) {
    fail(`${field} must equal ${String(expected)}`);
  }
}

function enumeration<const Values extends readonly string[]>(
  value: unknown,
  values: Values,
  field: string,
): Values[number] {
  if (typeof value !== "string" || !values.includes(value)) {
    fail(`${field} has an unsupported value`);
  }
  return value;
}

function fail(message: string): never {
  throw new WalkthroughValidationError(message);
}
