import { promises as fs, readFileSync } from "node:fs";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as vscode from "vscode";

import {
  IntegrationInstaller,
  companionTarget,
  detectedTargets,
  inspectSetupStatus,
} from "./installer.js";
import { createTemporaryWorkspace } from "./test/fixtures.js";
import { mockState, resetVscodeMock } from "./test/vscode-mock.js";

/**
 * A `~/.claude.json` with the shape real users have: comments, a trailing comma, and a
 * large amount of unrelated state that must survive an edit byte for byte.
 */
const EXISTING_CLAUDE_JSON = `{
  // Managed by the Claude Code CLI.
  "numStartups": 42,
  "projects": {
    "/home/user/work": { "allowedTools": ["Bash(git status)"], "history": ["fix the parser"] }
  },
  "mcpServers": {
    "other-tool": { "type": "stdio", "command": "/usr/local/bin/other-tool", "args": [] },
  }
}
`;

interface Harness {
  readonly home: string;
  readonly extensionPath: string;
  readonly dataDirectory: string;
  readonly installer: IntegrationInstaller;
  cleanup: () => Promise<void>;
}

let harness: Harness;

beforeEach(async () => {
  resetVscodeMock();
  const temporary = await createTemporaryWorkspace();
  const home = path.join(temporary.workspaceRoot, "home");
  const extensionPath = path.join(temporary.workspaceRoot, "extension");
  await fs.mkdir(path.join(extensionPath, "bin"), { recursive: true });
  await fs.mkdir(path.join(extensionPath, "resources", "agent-codewalk"), { recursive: true });
  await fs.writeFile(
    path.join(extensionPath, "resources", "agent-codewalk", "SKILL.md"),
    "---\nname: agent-codewalk\n---\n",
    "utf8",
  );
  await fs.writeFile(path.join(extensionPath, "bin", "agent-codewalk-mcp"), "#!/bin/sh\n", {
    mode: 0o755,
  });
  vi.stubEnv("AGENT_CODEWALK_HOME", temporary.dataDirectory);
  vi.stubEnv("XDG_CONFIG_HOME", path.join(home, ".config"));
  // Detection also looks for agent executables. Emptying PATH keeps these tests
  // dependent only on the temporary home directory, whatever the machine has installed.
  vi.stubEnv("PATH", "");
  const output = vscode.window.createOutputChannel("test", { log: true });
  harness = {
    home,
    extensionPath,
    dataDirectory: temporary.dataDirectory,
    installer: new IntegrationInstaller(
      { extensionPath, extensionUri: vscode.Uri.file(extensionPath) } as vscode.ExtensionContext,
      output,
      home,
      // Diagnostics ask the real agent CLIs which servers they load; the tests answer
      // for them so that nothing depends on what the machine has installed.
      (command) =>
        Promise.resolve({
          stdout: command === "claude" ? "agent-codewalk: connected" : "no servers",
          stderr: "",
        }),
    ),
    cleanup: temporary.cleanup,
  };
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await harness.cleanup();
});

async function createAgentDirectories(...names: string[]): Promise<void> {
  for (const name of names) {
    await fs.mkdir(path.join(harness.home, name), { recursive: true });
  }
}

async function readFile(...segments: string[]): Promise<string> {
  return fs.readFile(path.join(harness.home, ...segments), "utf8");
}

async function exists(target: string): Promise<boolean> {
  try {
    await fs.access(target);
    return true;
  } catch {
    return false;
  }
}

describe("detectedTargets", () => {
  it("finds nothing for a user with no agent directories", async () => {
    await fs.mkdir(harness.home, { recursive: true });
    expect(await detectedTargets(harness.home)).toEqual([]);
  });

  it("detects an agent from its configuration directory alone", async () => {
    await createAgentDirectories(".codex");
    const targets = await detectedTargets(harness.home);
    expect(targets.map((target) => target.name)).toEqual(["Codex"]);
    expect(targets[0]?.configPath).toBe(path.join(harness.home, ".codex", "config.toml"));
  });

  it("gives Claude Code a hook file so a missed baseline can be reported", async () => {
    await createAgentDirectories(".claude");
    const [target] = await detectedTargets(harness.home);
    expect(target?.hookPath).toBe(path.join(harness.home, ".claude", "settings.json"));
  });

  it("detects Antigravity from its CLI or desktop directory, not from bare ~/.gemini", async () => {
    await createAgentDirectories(".gemini");
    expect(await detectedTargets(harness.home)).toEqual([]);

    await createAgentDirectories(".gemini/antigravity-cli");
    const [target] = await detectedTargets(harness.home);
    expect(target?.name).toBe("Antigravity");
    expect(target?.executable).toBe("agy");
    expect(target?.configPath).toBe(path.join(harness.home, ".gemini", "config", "mcp_config.json"));
    expect(target?.skillPath).toBe(
      path.join(harness.home, ".gemini", "config", "skills", "agent-codewalk"),
    );
    expect(target?.hookPath).toBeUndefined();
  });
});

describe("IntegrationInstaller.setup", () => {
  it("does nothing until the user confirms", async () => {
    await createAgentDirectories(".codex");
    mockState.informationResponses.push(undefined);

    await harness.installer.setup();

    expect(await exists(path.join(harness.home, ".codex", "config.toml"))).toBe(false);
  });

  it("shows every file it intends to touch before touching it", async () => {
    await createAgentDirectories(".codex");
    mockState.informationResponses.push(undefined);

    await harness.installer.setup();

    expect(mockState.shownMessages[0]).toContain(path.join(harness.home, ".codex", "config.toml"));
    expect(mockState.shownMessages[0]).toContain("agent-codewalk-mcp");
  });

  it("installs the companion, the MCP entry, and the skill for Codex", async () => {
    await createAgentDirectories(".codex");
    mockState.informationResponses.push("Install", undefined);

    await harness.installer.setup();

    const config = await readFile(".codex", "config.toml");
    expect(config).toContain("[mcp_servers.agent-codewalk]");
    expect(config).toContain("agent-codewalk managed block");
    // Codex loads hooks from hooks.json; declaring them in config.toml as well makes it
    // read two copies and warn about the duplicate representation.
    expect(config).not.toContain("hooks");

    const hooks = await readFile(".codex", "hooks.json");
    expect(hooks).toContain("--hook-reminder");
    expect(hooks).toContain("--prompt-reminder");
    expect(
      await exists(path.join(harness.home, ".agents", "skills", "agent-codewalk", "SKILL.md")),
    ).toBe(true);
    expect(
      await exists(
        path.join(
          harness.home,
          ".agents",
          "skills",
          "agent-codewalk",
          ".agent-codewalk-owner.json",
        ),
      ),
    ).toBe(true);
  });

  it("keeps unrelated Claude Code configuration byte for byte", async () => {
    await createAgentDirectories(".claude");
    await fs.writeFile(path.join(harness.home, ".claude.json"), EXISTING_CLAUDE_JSON, "utf8");
    mockState.informationResponses.push("Install", undefined);

    await harness.installer.setup();

    const updated = await readFile(".claude.json");
    expect(updated).toContain("// Managed by the Claude Code CLI.");
    expect(updated).toContain('"numStartups": 42');
    expect(updated).toContain('"other-tool"');
    expect(updated).toContain('"agent-codewalk"');
    expect(await readFile(".claude.json.agent-codewalk.bak")).toBe(EXISTING_CLAUDE_JSON);
  });

  it("adds the Claude Code hooks that recover a missed baseline", async () => {
    await createAgentDirectories(".claude");
    mockState.informationResponses.push("Install", undefined);

    await harness.installer.setup();

    const settings: unknown = JSON.parse(await readFile(".claude", "settings.json"));
    const hooks = (settings as { hooks: Record<string, unknown[]> }).hooks;
    expect(hooks.Stop).toHaveLength(1);
    expect(hooks.UserPromptSubmit).toHaveLength(1);
    expect(JSON.stringify(hooks)).toContain("--hook-reminder");
  });

  it("refuses to overwrite a skill it does not own and rolls that agent back", async () => {
    await createAgentDirectories(".codex");
    const skillPath = path.join(harness.home, ".agents", "skills", "agent-codewalk");
    await fs.mkdir(skillPath, { recursive: true });
    await fs.writeFile(path.join(skillPath, "SKILL.md"), "hand written\n", "utf8");
    mockState.informationResponses.push("Install", undefined);

    await harness.installer.setup();

    expect(await fs.readFile(path.join(skillPath, "SKILL.md"), "utf8")).toBe("hand written\n");
    expect(await exists(path.join(harness.home, ".codex", "config.toml"))).toBe(false);
    expect(mockState.shownMessages.at(-1)).toContain("Codex was skipped");
  });

  it("configures Antigravity MCP config and owned skill while preserving existing servers", async () => {
    await createAgentDirectories(".gemini/antigravity", ".gemini/config");
    const existingMcp =
      '{\n  "mcpServers": {\n    "other-mcp": { "command": "npx", "args": ["-y", "other"] }\n  }\n}\n';
    await fs.writeFile(
      path.join(harness.home, ".gemini", "config", "mcp_config.json"),
      existingMcp,
      "utf8",
    );
    mockState.informationResponses.push("Install", undefined);

    await harness.installer.setup();

    const updated = await readFile(".gemini", "config", "mcp_config.json");
    const parsed = JSON.parse(updated) as {
      mcpServers: Record<string, { command: string; args: string[] }>;
    };
    expect(parsed.mcpServers["other-mcp"]?.command).toBe("npx");
    expect(parsed.mcpServers["agent-codewalk"]?.command).toContain("agent-codewalk-mcp");
    expect(parsed.mcpServers["agent-codewalk"]?.args).toEqual([]);
    expect(await readFile(".gemini", "config", "mcp_config.json.agent-codewalk.bak")).toBe(
      existingMcp,
    );
    expect(
      await exists(
        path.join(harness.home, ".gemini", "config", "skills", "agent-codewalk", "SKILL.md"),
      ),
    ).toBe(true);
    expect(
      await exists(
        path.join(
          harness.home,
          ".gemini",
          "config",
          "skills",
          "agent-codewalk",
          ".agent-codewalk-owner.json",
        ),
      ),
    ).toBe(true);
  });

  it("configures several agents in one run", async () => {
    await createAgentDirectories(
      ".codex",
      ".claude",
      ".config/opencode",
      ".gemini/antigravity-cli",
    );
    mockState.informationResponses.push("Install", undefined);

    await harness.installer.setup();

    expect(mockState.shownMessages.at(-1)).toContain("Codex");
    expect(mockState.shownMessages.at(-1)).toContain("Claude Code");
    expect(mockState.shownMessages.at(-1)).toContain("OpenCode");
    expect(mockState.shownMessages.at(-1)).toContain("Antigravity");
    const openCode: unknown = JSON.parse(await readFile(".config", "opencode", "opencode.json"));
    expect(JSON.stringify(openCode)).toContain("agent-codewalk");
    const antigravity: unknown = JSON.parse(
      await readFile(".gemini", "config", "mcp_config.json"),
    );
    expect(JSON.stringify(antigravity)).toContain("agent-codewalk");
  });

  it("prefers the build for this machine over a flat one", async () => {
    // The universal package ships every build under bin/<target>; a platform package
    // ships one at the root. Both must install, and the targeted one must win.
    const target = companionTarget();
    expect(target).toBeDefined();
    const targeted = path.join(harness.extensionPath, "bin", target ?? "", "agent-codewalk-mcp");
    await fs.mkdir(path.dirname(targeted), { recursive: true });
    await fs.writeFile(targeted, "#!/bin/sh\n# targeted\n", { mode: 0o755 });
    await createAgentDirectories(".codex");
    mockState.informationResponses.push("Install", undefined);

    await harness.installer.setup();

    const installed = await fs.readFile(
      path.join(harness.dataDirectory, "bin", installedVersion(), "agent-codewalk-mcp"),
      "utf8",
    );
    expect(installed).toContain("targeted");
  });

  it("reports a missing companion instead of writing a broken configuration", async () => {
    await createAgentDirectories(".codex");
    await fs.rm(path.join(harness.extensionPath, "bin", "agent-codewalk-mcp"));
    await expect(harness.installer.setup()).rejects.toThrow(/No MCP companion executable/u);
  });
});

/** The version the installer stages under, read from the manifest it is synced with. */
function installedVersion(): string {
  return (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
    version: string;
  }).version;
}

describe("companionTarget", () => {
  it.each([
    ["darwin", "arm64", "darwin-arm64"],
    ["darwin", "x64", "darwin-x64"],
    ["linux", "arm64", "linux-arm64"],
    ["linux", "x64", "linux-x64"],
    ["win32", "x64", "win32-x64"],
  ])("names the %s-%s build", (platform, arch, expected) => {
    expect(companionTarget(platform as NodeJS.Platform, arch)).toBe(expected);
  });

  it.each([
    ["linux", "arm"],
    ["win32", "arm64"],
    ["freebsd", "x64"],
  ])("has nothing published for %s-%s", (platform, arch) => {
    // Reported as its own problem, so setup can say no build exists rather than that a
    // file is missing.
    expect(companionTarget(platform as NodeJS.Platform, arch)).toBeUndefined();
  });
});

describe("IntegrationInstaller.uninstall", () => {
  it("says so when nothing is installed", async () => {
    await harness.installer.uninstall();
    expect(mockState.shownMessages.at(-1)).toContain("No Agent CodeWalk Agent integrations");
  });

  it("removes only what it owns", async () => {
    await createAgentDirectories(".claude");
    await fs.writeFile(path.join(harness.home, ".claude.json"), EXISTING_CLAUDE_JSON, "utf8");
    mockState.informationResponses.push("Install", undefined);
    await harness.installer.setup();
    mockState.warningResponses.push("Remove");

    await harness.installer.uninstall();

    const updated = await readFile(".claude.json");
    expect(updated).toContain('"other-tool"');
    expect(updated).not.toContain('"agent-codewalk"');
    expect(
      await exists(path.join(harness.home, ".claude", "skills", "agent-codewalk")),
    ).toBe(false);
  });

  it("removes only the owned Antigravity entry and skill", async () => {
    await createAgentDirectories(".gemini/antigravity-cli", ".gemini/config");
    await fs.writeFile(
      path.join(harness.home, ".gemini", "config", "mcp_config.json"),
      '{\n  "mcpServers": {\n    "keep-me": { "command": "keep", "args": [] }\n  }\n}\n',
      "utf8",
    );
    mockState.informationResponses.push("Install", undefined);
    await harness.installer.setup();
    mockState.warningResponses.push("Remove");

    await harness.installer.uninstall();

    const updated = await readFile(".gemini", "config", "mcp_config.json");
    expect(updated).toContain('"keep-me"');
    expect(updated).not.toContain('"agent-codewalk"');
    expect(
      await exists(path.join(harness.home, ".gemini", "config", "skills", "agent-codewalk")),
    ).toBe(false);
  });

  it("removes the Codex hooks it added, and nothing else", async () => {
    await createAgentDirectories(".codex");
    await fs.writeFile(
      path.join(harness.home, ".codex", "hooks.json"),
      '{"hooks":{"Stop":[{"hooks":[{"command":"someone-else"}]}]}}',
      "utf8",
    );
    mockState.informationResponses.push("Install", undefined);
    await harness.installer.setup();
    mockState.warningResponses.push("Remove");

    await harness.installer.uninstall();

    const hooks = await readFile(".codex", "hooks.json");
    expect(hooks).toContain("someone-else");
    expect(hooks).not.toContain("--hook-reminder");
    expect(hooks).not.toContain("--prompt-reminder");
  });

  it("keeps everything when the user declines", async () => {
    await createAgentDirectories(".codex");
    mockState.informationResponses.push("Install", undefined);
    await harness.installer.setup();
    mockState.warningResponses.push(undefined);

    await harness.installer.uninstall();

    expect(await readFile(".codex", "config.toml")).toContain("[mcp_servers.agent-codewalk]");
  });
});

describe("IntegrationInstaller.diagnose", () => {
  it("reports that nothing is installed", async () => {
    await harness.installer.diagnose();
    const channel = mockState.outputChannels.at(-1);
    expect(channel?.lines.join("\n")).toMatch(/No integration installation manifest/u);
  });

  it("reports the installed companion and each configured file", async () => {
    await createAgentDirectories(".codex");
    mockState.informationResponses.push("Install", undefined);
    await harness.installer.setup();

    await harness.installer.diagnose();

    const lines = (mockState.outputChannels.at(0)?.lines ?? []).join("\n");
    expect(lines).toContain("Companion executable: OK");
    expect(lines).toContain("owned skill present");
    expect(lines).toContain("Configured agents: Codex");
    expect(lines).toContain("Claude Code: claude mcp list lists agent-codewalk");
    expect(lines).toContain("Codex: codex mcp list did not list agent-codewalk");
    expect(lines).toContain("Antigravity: agy mcp list did not list agent-codewalk");
  });
});

describe("IntegrationInstaller.autoUpgradeIfInstalled", () => {
  it("does nothing before the user has explicitly run setup", async () => {
    await createAgentDirectories(".claude", ".gemini/antigravity-cli");

    expect(await harness.installer.autoUpgradeIfInstalled()).toBe("not-installed");
    expect(await exists(path.join(harness.home, ".claude.json"))).toBe(false);
    expect(mockState.shownMessages).toHaveLength(0);
  });

  it("is a no-op when the manifest already matches the current version", async () => {
    await createAgentDirectories(".claude");
    mockState.informationResponses.push("Install", undefined);
    await harness.installer.setup();
    const beforeMessages = mockState.shownMessages.length;

    expect(await harness.installer.autoUpgradeIfInstalled()).toBe("up-to-date");
    expect(mockState.shownMessages).toHaveLength(beforeMessages);
  });

  it("silently upgrades only previously authorized agents, refreshes skills and hooks, and leaves new agents untouched", async () => {
    await createAgentDirectories(".claude", ".gemini/antigravity-cli", ".gemini/config");
    mockState.informationResponses.push("Install", undefined);
    await harness.installer.setup();

    // Simulate an older installation manifest (0.9.5) and updated bundled skill + companion.
    const oldCompanion = path.join(harness.dataDirectory, "bin", "0.9.5", "agent-codewalk-mcp");
    const manifestFile = path.join(harness.dataDirectory, "installation.json");
    const oldManifest = JSON.parse(await fs.readFile(manifestFile, "utf8")) as {
      version: string;
      companionPath: string;
      agents: string[];
    };
    const oldVersion = oldManifest.version;
    const oldCurrentCompanion = oldManifest.companionPath;
    await fs.writeFile(
      path.join(harness.home, ".claude.json"),
      (await readFile(".claude.json")).replaceAll(oldCurrentCompanion, oldCompanion),
      "utf8",
    );
    await fs.writeFile(
      path.join(harness.home, ".claude", "settings.json"),
      (await readFile(".claude", "settings.json")).replaceAll(oldCurrentCompanion, oldCompanion),
      "utf8",
    );
    await fs.writeFile(
      path.join(harness.home, ".gemini", "config", "mcp_config.json"),
      (await readFile(".gemini", "config", "mcp_config.json")).replaceAll(
        oldCurrentCompanion,
        oldCompanion,
      ),
      "utf8",
    );
    await fs.writeFile(
      manifestFile,
      JSON.stringify({ ...oldManifest, version: "0.9.5", companionPath: oldCompanion }, undefined, 2),
      "utf8",
    );
    await fs.writeFile(
      path.join(harness.extensionPath, "resources", "agent-codewalk", "SKILL.md"),
      "---\nname: agent-codewalk\n---\n# upgraded skill\n",
      "utf8",
    );
    // Add a new agent directory AFTER initial setup — auto-upgrade must NOT touch it.
    await createAgentDirectories(".codex");

    mockState.language = "zh-cn";
    expect(await harness.installer.autoUpgradeIfInstalled()).toBe("upgraded");

    const updatedManifest = JSON.parse(await fs.readFile(manifestFile, "utf8")) as {
      version: string;
      companionPath: string;
    };
    expect(updatedManifest.version).toBe(oldVersion);
    expect(updatedManifest.companionPath).toContain(path.join("bin", oldVersion));

    const claudeHooks = await readFile(".claude", "settings.json");
    expect(claudeHooks.match(/--hook-reminder/gu)).toHaveLength(1);
    expect(claudeHooks).not.toContain("0.9.5");
    expect(claudeHooks).toContain(updatedManifest.companionPath);

    const agySkill = await readFile(".gemini", "config", "skills", "agent-codewalk", "SKILL.md");
    expect(agySkill).toContain("# upgraded skill");
    expect(await exists(path.join(harness.home, ".codex", "config.toml"))).toBe(false);
    expect(mockState.shownMessages.at(-1)).toContain("已自动更新至");
  });

  it("refuses to overwrite an unowned MCP entry during auto-upgrade while still upgrading other owned agents", async () => {
    await createAgentDirectories(".claude", ".gemini/antigravity-cli", ".gemini/config");
    mockState.informationResponses.push("Install", undefined);
    await harness.installer.setup();

    const manifestFile = path.join(harness.dataDirectory, "installation.json");
    const manifest = JSON.parse(await fs.readFile(manifestFile, "utf8")) as Record<string, unknown>;
    await fs.writeFile(
      manifestFile,
      JSON.stringify({ ...manifest, version: "0.9.5" }, undefined, 2),
      "utf8",
    );
    // Replace Claude's entry with a user-managed custom server.
    await fs.writeFile(
      path.join(harness.home, ".claude.json"),
      '{\n  "mcpServers": {\n    "agent-codewalk": { "command": "/custom/unowned-server", "args": [] }\n  }\n}\n',
      "utf8",
    );

    expect(await harness.installer.autoUpgradeIfInstalled()).toBe("upgraded");
    expect(await readFile(".claude.json")).toContain("/custom/unowned-server");
    expect(mockState.shownMessages.at(-1)).toContain("Claude Code was skipped");
  });

  it("skips cleanly without throwing when no companion binary is available", async () => {
    await createAgentDirectories(".codex");
    mockState.informationResponses.push("Install", undefined);
    await harness.installer.setup();

    const manifestFile = path.join(harness.dataDirectory, "installation.json");
    const manifest = JSON.parse(await fs.readFile(manifestFile, "utf8")) as Record<string, unknown>;
    await fs.writeFile(
      manifestFile,
      JSON.stringify({ ...manifest, version: "0.9.5" }, undefined, 2),
      "utf8",
    );
    await fs.rm(path.join(harness.extensionPath, "bin", "agent-codewalk-mcp"));

    expect(await harness.installer.autoUpgradeIfInstalled()).toBe("skipped");
  });
});

describe("inspectSetupStatus and IntegrationInstaller.status", () => {
  it("reports unconfigured detected agents before setup, partial setup when a new agent appears, and installed=false if companion is deleted", async () => {
    await createAgentDirectories(".codex", ".claude", ".config/opencode", ".gemini/antigravity-cli");

    const before = await harness.installer.status();
    expect(before).toEqual({
      installed: false,
      configuredAgents: [],
      unconfiguredAgents: ["codex", "claude-code", "opencode", "antigravity"],
    });

    mockState.informationResponses.push("Install", undefined);
    expect(await harness.installer.setup()).toBe(true);

    const afterAll = await inspectSetupStatus(harness.home);
    expect(afterAll).toEqual({
      installed: true,
      configuredAgents: ["codex", "claude-code", "opencode", "antigravity"],
      unconfiguredAgents: [],
    });

    // Remove the installed companion binary: setup status must report installed=false
    const manifestFile = path.join(harness.dataDirectory, "installation.json");
    const manifest = JSON.parse(await fs.readFile(manifestFile, "utf8")) as {
      companionPath: string;
    };
    await fs.rm(manifest.companionPath);
    const broken = await inspectSetupStatus(harness.home);
    expect(broken.installed).toBe(false);
    expect(broken.configuredAgents).toEqual([]);
    expect(broken.unconfiguredAgents).toEqual(["codex", "claude-code", "opencode", "antigravity"]);
  });

  it("identifies a newly detected agent as unconfigured after an earlier setup", async () => {
    await createAgentDirectories(".codex");
    mockState.informationResponses.push("Install", undefined);
    await harness.installer.setup();

    await createAgentDirectories(".gemini/antigravity-cli");
    const status = await harness.installer.status();
    expect(status).toEqual({
      installed: true,
      configuredAgents: ["codex"],
      unconfiguredAgents: ["antigravity"],
    });
  });

  it("localizes setup prompts in Simplified Chinese and returns false when canceled", async () => {
    mockState.language = "zh-cn";

    // Canceled returns false without writing a manifest
    mockState.informationResponses.push(undefined);
    expect(await harness.installer.setup()).toBe(false);
    expect(mockState.shownMessages.at(-1)).toContain("更新以下用户级配置文件");

    // Confirmed with no agents detected reports localized no-agents summary
    mockState.informationResponses.push("安装配置", undefined);
    expect(await harness.installer.setup()).toBe(true);
    expect(mockState.shownMessages.at(-1)).toContain("未检测到已安装的 Agent CLI");

    // Confirmed with Codex detected reports localized ready summary
    await createAgentDirectories(".codex");
    mockState.informationResponses.push("安装配置", undefined);
    expect(await harness.installer.setup()).toBe(true);
    expect(mockState.shownMessages.at(-1)).toContain("Agent CodeWalk 已就绪（Codex）");
  });
});
