import { readFileSync } from "node:fs";

import Ajv2020, { type ValidateFunction } from "ajv/dist/2020.js";
import { describe, expect, it } from "vitest";

import { parseWalkthrough } from "./validation.js";

type JsonObject = Record<string, unknown>;

interface NegativeCase {
  readonly name: string;
  /**
   * Which layer first rejects the document:
   * - `deserialization`: the JSON Schema, this validator, and Rust `serde` all reject it.
   * - `schema`: the JSON Schema and this validator reject it; Rust enforces it at publish time.
   * - `semantics`: the JSON Schema accepts it and only this validator rejects it.
   */
  readonly layer: "deserialization" | "schema" | "semantics";
  readonly expect: string;
  readonly set?: Readonly<Record<string, unknown>>;
  readonly delete?: readonly string[];
}

interface NegativeFixture {
  readonly base: JsonObject;
  readonly cases: readonly NegativeCase[];
}

function readFixture(name: string): unknown {
  return JSON.parse(
    readFileSync(new URL(`../../protocol/fixtures/${name}`, import.meta.url), "utf8"),
  );
}

const schema = readFixture("../walkthrough-v1.schema.json") as object;
const validMinimal = readFixture("valid-minimal.json");
const validBranch = readFixture("valid-branch.json");
const negative = readFixture("invalid.json") as NegativeFixture;
const validateAgainstSchema: ValidateFunction = new Ajv2020({
  strict: true,
  validateFormats: false,
}).compile(schema);

/** Applies a case mutation, addressing nested values with dotted paths. */
function mutate(base: JsonObject, testCase: NegativeCase): JsonObject {
  const document = structuredClone(base);
  for (const [path, value] of Object.entries(testCase.set ?? {})) {
    assign(document, path.split("."), value);
  }
  for (const path of testCase.delete ?? []) {
    assign(document, path.split("."), undefined);
  }
  return document;
}

function assign(target: unknown, segments: readonly string[], value: unknown): void {
  const [head, ...rest] = segments;
  if (head === undefined) {
    throw new Error("a fixture path must not be empty");
  }
  if (typeof target !== "object" || target === null) {
    throw new Error(`fixture path does not address an object: ${segments.join(".")}`);
  }
  const container = target as JsonObject;
  if (rest.length === 0) {
    if (value === undefined) {
      Reflect.deleteProperty(container, head);
    } else {
      container[head] = value;
    }
    return;
  }
  assign(container[head], rest, value);
}

describe("parseWalkthrough", () => {
  it("accepts the shared minimal fixture and the schema agrees", () => {
    expect(parseWalkthrough(validMinimal).fileOrder).toEqual(["ready"]);
    expect(validateAgainstSchema(validMinimal), JSON.stringify(validateAgainstSchema.errors)).toBe(
      true,
    );
  });

  it("accepts the shared branch fixture with overview, diagram, conceptual chapter, and uncovered hunks", () => {
    const parsed = parseWalkthrough(validBranch);
    expect(parsed.kind).toBe("branch");
    expect(parsed.overview?.diagram?.nodes).toHaveLength(2);
    expect(parsed.branchScope?.branch).toBe("feat/token-expiry");
    expect(parsed.steps[0]?.anchor).toBeUndefined();
    expect(parsed.steps[0]?.role).toBe("chapter");
    expect(parsed.steps[1]?.transition).toContain("auth_middleware");
    expect(parsed.steps[1]?.visual?.kind).toBe("branches");
    expect(parsed.uncoveredHunks).toHaveLength(1);
    expect(validateAgainstSchema(validBranch), JSON.stringify(validateAgainstSchema.errors)).toBe(
      true,
    );
  });

  it("accepts the multi-step negative-fixture base", () => {
    const parsed = parseWalkthrough(negative.base);
    expect(parsed.steps).toHaveLength(2);
    expect(parsed.flowOrder).toEqual(["ready", "caller"]);
    expect(validateAgainstSchema(negative.base), JSON.stringify(validateAgainstSchema.errors)).toBe(
      true,
    );
  });

  it("covers every enforcement layer", () => {
    const layers = new Set(negative.cases.map((testCase) => testCase.layer));
    expect([...layers].sort()).toEqual(["deserialization", "schema", "semantics"]);
  });

  it.each(negative.cases.map((testCase) => [testCase.name, testCase] as const))(
    "rejects %s",
    (_name, testCase) => {
      const document = mutate(negative.base, testCase);
      expect(() => parseWalkthrough(document)).toThrow(testCase.expect);
    },
  );

  it.each(negative.cases.map((testCase) => [testCase.name, testCase] as const))(
    "agrees with the JSON Schema about %s",
    (_name, testCase) => {
      const document = mutate(negative.base, testCase);
      const accepted = validateAgainstSchema(document);
      expect(accepted).toBe(testCase.layer === "semantics");
    },
  );

  it("keeps an optional previous-text excerpt", () => {
    const document = structuredClone(negative.base);
    assign(document, ["steps", "0", "previousText"], "let ready = false;");
    expect(parseWalkthrough(document).steps[0]?.previousText).toBe("let ready = false;");
    expect(validateAgainstSchema(document)).toBe(true);
  });

  it("rejects a previous-text excerpt longer than the companion can emit", () => {
    const document = structuredClone(negative.base);
    assign(document, ["steps", "0", "previousText"], "x".repeat(4_101));
    expect(() => parseWalkthrough(document)).toThrow(/at most 4100 characters/u);
  });

  it("reports the failing field in the message", () => {
    const document = structuredClone(negative.base);
    assign(document, ["steps", "1", "anchor", "normalizedHash"], "short");
    expect(() => parseWalkthrough(document)).toThrow(/steps\[1\]\.anchor\.normalizedHash/u);
  });

  it("accepts an explanation of unchanged code", () => {
    const document = structuredClone(negative.base);
    assign(document, ["kind"], "explanation");
    assign(document, ["changedHunks"], []);
    assign(document, ["steps", "0", "changeKind"], "context");
    assign(document, ["steps", "1", "changeKind"], "context");

    const parsed = parseWalkthrough(document);
    expect(parsed.kind).toBe("explanation");
    expect(parsed.steps.every((step) => step.changeKind === "context")).toBe(true);
    expect(validateAgainstSchema(document), JSON.stringify(validateAgainstSchema.errors)).toBe(
      true,
    );
  });

  it("accepts a context step inside a change walkthrough", () => {
    const document = structuredClone(negative.base);
    assign(document, ["steps", "1", "changeKind"], "context");
    expect(parseWalkthrough(document).steps[1]?.changeKind).toBe("context");
    expect(validateAgainstSchema(document)).toBe(true);
  });

  it("rejects an explanation whose step points at a deleted file", () => {
    const document = structuredClone(negative.base);
    assign(document, ["kind"], "explanation");
    assign(document, ["changedHunks"], []);
    assign(document, ["steps", "0", "changeKind"], "context");
    assign(document, ["steps", "1", "changeKind"], "context");
    assign(document, ["steps", "0", "targetAvailable"], false);
    expect(() => parseWalkthrough(document)).toThrow(/must point at code that exists/u);
  });

  it("accepts uncovered hunks on a degraded session", () => {
    const document = structuredClone(negative.base);
    assign(document, ["degradedBaseline"], true);
    assign(document, ["uncoveredHunks"], [
      { path: "src/other.rs", startLine: 1, endLine: 2, kind: "modify" },
    ]);
    expect(parseWalkthrough(document).uncoveredHunks).toHaveLength(1);
    expect(validateAgainstSchema(document)).toBe(true);
  });

  it("accepts antigravity as an agent kind and the schema agrees", () => {
    const document = structuredClone(negative.base);
    assign(document, ["agent", "kind"], "antigravity");
    expect(parseWalkthrough(document).agent.kind).toBe("antigravity");
    expect(validateAgainstSchema(document), JSON.stringify(validateAgainstSchema.errors)).toBe(
      true,
    );
  });

  it("rejects invalid conceptual step fields and malformed overview diagrams", () => {
    const badKind = structuredClone(negative.base);
    assign(badKind, ["steps", "0", "path"], undefined);
    assign(badKind, ["steps", "0", "anchor"], undefined);
    assign(badKind, ["steps", "0", "targetAvailable"], false);
    expect(() => parseWalkthrough(badKind)).toThrow(/must use changeKind "context"/u);

    const badPrev = structuredClone(badKind);
    assign(badPrev, ["steps", "0", "changeKind"], "context");
    assign(badPrev, ["steps", "0", "previousText"], "old");
    expect(() => parseWalkthrough(badPrev)).toThrow(/cannot carry previousText/u);

    const selfEdge = structuredClone(negative.base);
    assign(selfEdge, ["overview"], {
      problem: "P",
      design: "D",
      diagram: { nodes: [{ id: "a", label: "A" }], edges: [{ from: "a", to: "a" }] },
    });
    expect(() => parseWalkthrough(selfEdge)).toThrow(/cannot connect diagram node a to itself/u);

    const dupNode = structuredClone(negative.base);
    assign(dupNode, ["overview"], {
      problem: "P",
      design: "D",
      diagram: {
        nodes: [
          { id: "a", label: "A" },
          { id: "a", label: "B" },
        ],
        edges: [],
      },
    });
    expect(() => parseWalkthrough(dupNode)).toThrow(/duplicates node a/u);

    const longTransition = structuredClone(negative.base);
    assign(longTransition, ["steps", "0", "transition"], "x".repeat(501));
    expect(() => parseWalkthrough(longTransition)).toThrow(/at most 500 characters/u);
  });

  it("validates all four structured step visual kinds and enforces their minimum and semantic rules", () => {
    const validVisuals = [
      {
        kind: "pipeline",
        title: "Allocation pipeline",
        stages: [
          { label: "Estimate", detail: "Compute bytes", edgeLabel: "sizes" },
          { label: "Plan", detail: "Merge slabs", edgeLabel: "slices", highlight: true },
          { label: "Commit" },
        ],
      },
      {
        kind: "branches",
        condition: "Free blocks sufficient?",
        cases: [
          { when: "yes", outcome: "Allocate directly", tone: "ok" },
          { when: "fragmented", outcome: "Compact & stitch", tone: "warn", highlight: true },
          { when: "empty", outcome: "Evict LRU slab" },
        ],
      },
      {
        kind: "layout",
        title: "Slab memory layout",
        direction: "horizontal",
        blocks: [
          { label: "Header", detail: "16B", weight: 1 },
          { label: "Slot 0", detail: "256 tok", weight: 4, highlight: true },
          { label: "Free", weight: 2 },
        ],
      },
      {
        kind: "layout",
        direction: "vertical",
        blocks: [{ label: "L1" }, { label: "L2" }],
      },
      {
        kind: "sequence",
        title: "Allocation handshake",
        actors: ["Scheduler", "SlabPool", "Worker"],
        messages: [
          { from: "Scheduler", to: "SlabPool", label: "alloc()", kind: "call", highlight: true },
          { from: "SlabPool", to: "Worker", label: "sync()", kind: "async" },
          { from: "Worker", to: "Scheduler", label: "ready", kind: "reply" },
        ],
      },
    ];
    for (const visual of validVisuals) {
      const document = structuredClone(negative.base);
      assign(document, ["steps", "0", "visual"], visual);
      expect(parseWalkthrough(document).steps[0]?.visual).toEqual(visual);
      expect(validateAgainstSchema(document), JSON.stringify(validateAgainstSchema.errors)).toBe(
        true,
      );
    }

    const invalidCases: [unknown, RegExp][] = [
      [
        { kind: "branches", condition: "ok?", cases: [{ when: "yes", outcome: "go" }] },
        /between 2 and 5 items/u,
      ],
      [
        {
          kind: "layout",
          blocks: [
            { label: "A", weight: 0 },
            { label: "B", weight: 1 },
          ],
        },
        /integer between 1 and 12/u,
      ],
      [
        { kind: "layout", blocks: [{ label: "Only one" }] },
        /between 2 and 8 items/u,
      ],
      [
        {
          kind: "sequence",
          actors: ["A", "A"],
          messages: [
            { from: "A", to: "A", label: "m1" },
            { from: "A", to: "A", label: "m2" },
          ],
        },
        /duplicate actor/u,
      ],
      [
        {
          kind: "sequence",
          actors: ["A", "B"],
          messages: [
            { from: "Ghost", to: "B", label: "m1" },
            { from: "B", to: "A", label: "m2" },
          ],
        },
        /from references unknown actor/u,
      ],
      [
        {
          kind: "sequence",
          actors: ["A", "B"],
          messages: [
            { from: "A", to: "A", label: "self" },
            { from: "B", to: "A", label: "m2" },
          ],
        },
        /cannot connect actor A to itself/u,
      ],
      [
        {
          kind: "sequence",
          actors: ["A", "B"],
          messages: [{ from: "A", to: "B", label: "only-one" }],
        },
        /between 2 and 6 items/u,
      ],
    ];
    for (const [visual, pattern] of invalidCases) {
      const document = structuredClone(negative.base);
      assign(document, ["steps", "0", "visual"], visual);
      expect(() => parseWalkthrough(document)).toThrow(pattern);
    }
  });
});
