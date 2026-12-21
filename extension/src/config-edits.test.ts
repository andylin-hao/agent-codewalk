import { describe, expect, it } from "vitest";

import {
  removeAgentHooks,
  removeCodexConfiguration,
  removeJsonPropertyIfOwned,
  upsertAgentHooks,
  upsertCodexConfiguration,
  upsertJsonProperty,
} from "./config-edits.js";

describe("configuration edits", () => {
  it("upserts one idempotent Codex managed block and preserves user TOML", () => {
    const first = upsertCodexConfiguration("model = \"custom\"\n", "/opt/codewalk");
    const second = upsertCodexConfiguration(first, "/opt/codewalk");
    expect(second).toBe(first);
    expect(second).toContain("model = \"custom\"");
    expect(second.match(/mcp_servers\.agent-codewalk/gu)).toHaveLength(1);
    expect(removeCodexConfiguration(second)).toContain("model = \"custom\"");
  });

  it("keeps hooks out of the Codex TOML", () => {
    // Codex loads hooks from hooks.json. Declaring them here as well makes it read two
    // copies and warn about the duplicate representation.
    const block = upsertCodexConfiguration("", "/opt/codewalk");
    expect(block).not.toContain("hooks");
    expect(block).not.toContain("--prompt-reminder");
    expect(block).not.toContain("--hook-reminder");
  });

  it("refuses to overwrite an unowned Codex entry", () => {
    expect(() =>
      upsertCodexConfiguration("[mcp_servers.agent-codewalk]\ncommand = \"other\"\n", "/ours"),
    ).toThrow(/unowned/u);
  });

  it("preserves JSONC comments and unrelated MCP servers", () => {
    const source = "{\n  // keep this\n  \"mcpServers\": { \"other\": { \"command\": \"x\" } }\n}\n";
    const updated = upsertJsonProperty(source, ["mcpServers", "agent-codewalk"], {
      command: "/ours",
      args: [],
    });
    expect(updated).toContain("// keep this");
    expect(updated).toContain('"other"');
    expect(removeJsonPropertyIfOwned(updated, ["mcpServers", "agent-codewalk"], "/ours")).not.toContain(
      "agent-codewalk",
    );
    expect(removeJsonPropertyIfOwned(updated, ["mcpServers", "agent-codewalk"], "/other")).toBeUndefined();
  });

  it("refuses to overwrite an unowned JSON MCP entry, while updating owned previous versions", () => {
    const unowned = '{"mcpServers":{"agent-codewalk":{"command":"/custom/server","args":[]}}}\n';
    expect(() =>
      upsertJsonProperty(
        unowned,
        ["mcpServers", "agent-codewalk"],
        { command: "/bin/0.9.7/agent-codewalk-mcp", args: [] },
        ["/bin/0.9.7/agent-codewalk-mcp", "/bin/0.9.6/agent-codewalk-mcp"],
      ),
    ).toThrow(/unowned agent-codewalk MCP entry/u);

    const ownedOld =
      '{"mcpServers":{"agent-codewalk":{"command":"/bin/0.9.6/agent-codewalk-mcp","args":[]}}}\n';
    const upgraded = upsertJsonProperty(
      ownedOld,
      ["mcpServers", "agent-codewalk"],
      { command: "/bin/0.9.7/agent-codewalk-mcp", args: [] },
      ["/bin/0.9.7/agent-codewalk-mcp", "/bin/0.9.6/agent-codewalk-mcp"],
    );
    expect(upgraded).toContain("/bin/0.9.7/agent-codewalk-mcp");
    expect(upgraded).not.toContain("/bin/0.9.6/agent-codewalk-mcp");
  });

  it("adds both agent hooks and replaces previous-version hooks cleanly", () => {
    // The same writer serves Codex's hooks.json and Claude's settings.json, which share
    // this shape.
    const source = '{"hooks":{"Stop":[{"hooks":[{"command":"other"}]}]}}';
    const first = upsertAgentHooks(source, "/bin/0.9.5/agent-codewalk-mcp", "linux");
    const upgraded = upsertAgentHooks(first, "/bin/0.9.6/agent-codewalk-mcp", "linux", [
      "/bin/0.9.5/agent-codewalk-mcp",
    ]);
    expect(upgraded.match(/--hook-reminder/gu)).toHaveLength(1);
    expect(upgraded.match(/--prompt-reminder/gu)).toHaveLength(1);
    expect(upgraded).toContain("'/bin/0.9.6/agent-codewalk-mcp' --hook-reminder");
    expect(upgraded).not.toContain("/bin/0.9.5/agent-codewalk-mcp");
    expect(upgraded).not.toContain('"args"');
    const removed = removeAgentHooks(upgraded, "/bin/0.9.6/agent-codewalk-mcp");
    expect(removed).toContain('"other"');
    expect(removed).not.toContain("--hook-reminder");
    expect(removed).not.toContain("--prompt-reminder");
  });

  it("rejects malformed JSONC", () => {
    expect(() => upsertJsonProperty("{ bad", ["mcp"], {})).toThrow(/invalid JSON/u);
  });
});
