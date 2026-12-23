import { promises as fs, constants as fsConstants } from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";

import * as vscode from "vscode";

import {
  removeAgentHooks,
  removeCodexConfiguration as removeCodexConfigurationText,
  removeJsonPropertyIfOwned,
  upsertAgentHooks,
  upsertCodexConfiguration,
  upsertJsonProperty,
} from "./config-edits.js";
import { probeAgents, type CommandRunner } from "./probe.js";
import { effectiveLanguage } from "./player.js";
import { dataDirectory } from "./storage.js";
import type { LocalCliAgent, SetupStatus } from "./types.js";
import { withFileTransaction } from "./file-transaction.js";

const PRODUCT = "agent-codewalk";
/** The release this extension ships, and the companion version it installs. */
export const VERSION = "0.10.2";

type AgentName = "Codex" | "Claude Code" | "OpenCode" | "Antigravity";

export interface AgentTarget {
  readonly name: AgentName;
  readonly executable: string;
  readonly configPath: string;
  readonly skillPath: string;
  readonly hookPath?: string;
  /**
   * Paths whose existence means this agent is installed. The configuration file's own
   * directory cannot be used: Claude Code stores `~/.claude.json` directly in the home
   * directory, which every user has.
   */
  readonly detectPaths: readonly string[];
}

interface InstallationManifest {
  readonly product: typeof PRODUCT;
  readonly version: string;
  readonly companionPath: string;
  readonly agents: readonly AgentName[];
  readonly configPaths: readonly string[];
  readonly skillPaths: readonly string[];
}

interface SetupResult {
  readonly companionPath: string;
  readonly agents: readonly AgentName[];
  readonly warnings: readonly string[];
}

export type AutoUpgradeStatus = "not-installed" | "up-to-date" | "upgraded" | "skipped";

export const UNKNOWN_SETUP_STATUS: SetupStatus = {
  installed: false,
  configuredAgents: [],
  unconfiguredAgents: [],
};

function agentNameToCliId(name: AgentName): LocalCliAgent {
  switch (name) {
    case "Codex":
      return "codex";
    case "Claude Code":
      return "claude-code";
    case "OpenCode":
      return "opencode";
    case "Antigravity":
      return "antigravity";
  }
}

/**
 * Inspects whether one-time integration setup has been completed and which detected local
 * agents are configured vs still waiting for setup. Pure filesystem check, safe to run on
 * startup and sidebar refresh.
 */
export async function inspectSetupStatus(home: string = os.homedir()): Promise<SetupStatus> {
  const [manifest, detected] = await Promise.all([readManifest(), detectedTargets(home)]);
  const installed = manifest !== undefined && (await exists(manifest.companionPath));
  const configuredAgents = installed ? manifest.agents.map(agentNameToCliId) : [];
  const configuredSet = new Set<LocalCliAgent>(configuredAgents);
  const unconfiguredAgents = detected
    .map((target) => agentNameToCliId(target.name))
    .filter((id) => !configuredSet.has(id));
  return {
    installed,
    configuredAgents,
    unconfiguredAgents,
  };
}

export class IntegrationInstaller {
  /**
   * @param context Supplies the bundled companion and skill resources.
   * @param output Receives diagnostics; never mixed into agent output.
   * @param home The user directory whose agent configuration is edited. Injected so
   *   that installation can be exercised against a temporary directory.
   */
  public constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly output: vscode.LogOutputChannel,
    private readonly home: string = os.homedir(),
    private readonly runner?: CommandRunner,
  ) {}

  /** Returns current local setup status for this user home directory. */
  public async status(): Promise<SetupStatus> {
    return inspectSetupStatus(this.home);
  }

  public async setup(): Promise<boolean> {
    const chinese = effectiveLanguage().toLowerCase().startsWith("zh");
    const targets = await detectedTargets(this.home);
    const source = await this.resolveCompanionSource();
    const planned = [
      `Companion: ${path.join(dataDirectory(), "bin", VERSION, executableName())}`,
      ...targets.flatMap((target) => [
        `${target.name} MCP config: ${target.configPath}`,
        `${target.name} skill: ${target.skillPath}`,
        ...(target.hookPath === undefined ? [] : [`${target.name} hooks: ${target.hookPath}`]),
      ]),
    ];
    const installButton = chinese ? "安装配置" : "Install";
    const promptMessage = chinese
      ? `Agent CodeWalk 将安装本地 companion 并更新以下用户级配置文件（修改前会自动备份，绝不覆盖非本插件管理的条目）：\n\n${planned.join("\n")}`
      : `Agent CodeWalk will install a local companion and update these user-level files:\n\n${planned.join("\n")}`;
    const confirmation = await vscode.window.showInformationMessage(
      promptMessage,
      { modal: true },
      installButton,
    );
    if (confirmation !== installButton) {
      return false;
    }
    const previousManifest = await readManifest();
    const result = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: chinese
          ? "正在配置 Agent CodeWalk 本地集成…"
          : "Setting up Agent CodeWalk integrations",
        cancellable: false,
      },
      () => this.performSetup(source, targets, previousManifest?.companionPath),
    );
    const agentSummary =
      result.agents.length === 0
        ? chinese
          ? "未检测到已安装的 Agent CLI"
          : "no installed agents were detected"
        : result.agents.join(", ");
    const warning = result.warnings.length === 0 ? "" : ` ${result.warnings.join(" ")}`;
    await vscode.window.showInformationMessage(
      chinese
        ? `Agent CodeWalk 已就绪（${agentSummary}）。侧边栏按钮可直接使用；已打开的交互式 Agent 会话重启后即可加载新版 MCP 与 skill。${warning}`
        : `Agent CodeWalk is ready for ${agentSummary}. Restart active agent sessions to load the MCP server and skill. Codex may ask you to review the new Stop hook in /hooks.${warning}`,
    );
    return true;
  }

  /**
   * Automatically synchronizes previously authorized agent integrations when the extension
   * upgrades to a new version.
   *
   * First-time setup is never performed silently: when no installation manifest exists, this
   * method returns immediately without touching any user-level files. When a manifest exists
   * for an older version, only agents already recorded in that manifest are upgraded, with
   * full backup, ownership verification, and per-agent transaction rollback.
   */
  public async autoUpgradeIfInstalled(): Promise<AutoUpgradeStatus> {
    const manifest = await readManifest();
    if (manifest === undefined) {
      return "not-installed";
    }
    if (manifest.version === VERSION && (await exists(manifest.companionPath))) {
      return "up-to-date";
    }
    try {
      const source = await this.resolveCompanionSource();
      const allowedAgents = new Set(manifest.agents);
      const targets = (await targetDefinitions(this.home)).filter((target) =>
        allowedAgents.has(target.name),
      );
      const result = await this.performSetup(source, targets, manifest.companionPath);
      const agentSummary = result.agents.join(", ");
      const warning = result.warnings.length === 0 ? "" : ` ${result.warnings.join(" ")}`;
      this.output.info(
        `Automatically upgraded Agent CodeWalk integrations from ${manifest.version} to ${VERSION} (${agentSummary || "companion only"}).`,
      );
      const chinese = effectiveLanguage().toLowerCase().startsWith("zh");
      const summaryText =
        agentSummary.length > 0
          ? chinese
            ? `Agent CodeWalk 集成已自动更新至 ${VERSION}（${agentSummary}）。侧边栏下次触发将自动生效；已打开的交互式 Agent 会话重启后加载新版。${warning}`
            : `Agent CodeWalk integrations were updated automatically to ${VERSION} (${agentSummary}). Sidebar actions use it immediately; restart any open interactive agent session to reload.${warning}`
          : chinese
            ? `Agent CodeWalk 配套程序已自动更新至 ${VERSION}。${warning}`
            : `Agent CodeWalk companion was updated automatically to ${VERSION}.${warning}`;
      void vscode.window.showInformationMessage(summaryText);
      return "upgraded";
    } catch (error) {
      this.output.warn(
        `Skipped automatic integration upgrade to ${VERSION}: ${errorMessage(error)}`,
      );
      return "skipped";
    }
  }

  public async diagnose(): Promise<void> {
    this.output.show(true);
    this.output.info(`Data directory: ${dataDirectory()}`);
    const manifest = await readManifest();
    if (manifest === undefined) {
      this.output.warn("No integration installation manifest was found.");
      return;
    }
    this.output.info(`Companion: ${manifest.companionPath}`);
    this.output.info(`Configured agents: ${manifest.agents.join(", ") || "none"}`);
    try {
      await fs.access(manifest.companionPath, fsConstants.X_OK);
      this.output.info("Companion executable: OK");
    } catch (error) {
      this.output.error(`Companion executable is unavailable: ${errorMessage(error)}`);
    }
    for (const configPath of manifest.configPaths) {
      this.output.info(`${configPath}: ${(await exists(configPath)) ? "present" : "missing"}`);
    }
    for (const skillPath of manifest.skillPaths) {
      this.output.info(`${skillPath}: ${(await isOwnedSkill(skillPath)) ? "owned skill present" : "missing or not owned"}`);
    }
    await this.reportAgentVisibility();
  }

  /**
   * Asks each agent whether it can see the companion, which a file listing cannot tell.
   */
  private async reportAgentVisibility(): Promise<void> {
    this.output.info("Asking each agent which MCP servers it loads:");
    for (const result of await probeAgents(this.runner)) {
      const line = `${result.name}: ${result.detail}`;
      if (result.status === "registered") {
        this.output.info(line);
      } else {
        this.output.warn(line);
      }
    }
  }

  public async uninstall(): Promise<void> {
    const manifest = await readManifest();
    if (manifest === undefined) {
      await vscode.window.showInformationMessage("No Agent CodeWalk Agent integrations are installed.");
      return;
    }
    const confirmation = await vscode.window.showWarningMessage(
      "Remove Agent CodeWalk MCP entries, owned skills, and the installed companion? Walkthrough sessions will be kept.",
      { modal: true },
      "Remove",
    );
    if (confirmation !== "Remove") {
      return;
    }
    for (const skillPath of manifest.skillPaths) {
      if (await isOwnedSkill(skillPath)) {
        await fs.rm(skillPath, { recursive: true, force: true });
      }
    }
    await removeCodexConfiguration(path.join(this.home, ".codex", "config.toml"));
    await removeAgentHookFile(
      path.join(this.home, ".codex", "hooks.json"),
      manifest.companionPath,
    );
    await removeJsonConfiguration(
      path.join(this.home, ".claude.json"),
      ["mcpServers", PRODUCT],
      manifest.companionPath,
    );
    await removeAgentHookFile(
      path.join(this.home, ".claude", "settings.json"),
      manifest.companionPath,
    );
    for (const openCodePath of openCodeConfigCandidates(this.home)) {
      await removeJsonConfiguration(openCodePath, ["mcp", PRODUCT], manifest.companionPath);
    }
    await removeJsonConfiguration(
      path.join(this.home, ".gemini", "config", "mcp_config.json"),
      ["mcpServers", PRODUCT],
      manifest.companionPath,
    );
    await fs.rm(path.join(dataDirectory(), "bin"), { recursive: true, force: true });
    await fs.rm(manifestPath(), { force: true });
    await vscode.window.showInformationMessage("Agent CodeWalk Agent integrations were removed.");
  }

  private async performSetup(
    source: string,
    targets: readonly AgentTarget[],
    previousCompanionPath?: string,
  ): Promise<SetupResult> {
    const transactionRoot = path.join(dataDirectory(), "transactions", randomUUID());
    const setupTargets = uniquePaths([
      companionDestination(),
      manifestPath(),
      ...targets.flatMap(pathsForTarget),
    ]);
    return withFileTransaction(transactionRoot, setupTargets, async () => {
      const companionPath = await installCompanion(source);
      const ownedPaths = [
        companionPath,
        ...(previousCompanionPath !== undefined && previousCompanionPath.length > 0
          ? [previousCompanionPath]
          : []),
      ];
      const warnings: string[] = [];
      const configuredAgents: AgentName[] = [];
      const configPaths: string[] = [];
      const skillPaths: string[] = [];
      for (const target of targets) {
        try {
          await withFileTransaction(
            path.join(dataDirectory(), "transactions", randomUUID()),
            pathsForTarget(target),
            async () => {
              await installOwnedSkill(
                path.join(this.context.extensionPath, "resources", "agent-codewalk"),
                target.skillPath,
              );
              await configureTarget(target, companionPath, ownedPaths);
            },
          );
          configuredAgents.push(target.name);
          configPaths.push(target.configPath);
          if (target.hookPath !== undefined) {
            configPaths.push(target.hookPath);
          }
          skillPaths.push(target.skillPath);
        } catch (error) {
          const warning = `${target.name} was skipped and rolled back: ${errorMessage(error)}`;
          warnings.push(warning);
          this.output.warn(warning);
        }
      }
      const manifest: InstallationManifest = {
        product: PRODUCT,
        version: VERSION,
        companionPath,
        agents: configuredAgents,
        configPaths: uniquePaths(configPaths),
        skillPaths: uniquePaths(skillPaths),
      };
      await writeJsonAtomic(manifestPath(), manifest);
      return { companionPath, agents: configuredAgents, warnings };
    });
  }

  private async resolveCompanionSource(): Promise<string> {
    const configured = vscode.workspace
      .getConfiguration("agentCodeWalk")
      .get<string>("companionPath", "")
      .trim();
    const target = companionTarget();
    const candidates = [
      configured,
      // The universal package keeps one build per target; a platform package keeps the
      // single build it was made for at the root.
      ...(target === undefined
        ? []
        : [path.join(this.context.extensionPath, "bin", target, executableName())]),
      path.join(this.context.extensionPath, "bin", executableName()),
      path.resolve(this.context.extensionPath, "..", "target", "release", executableName()),
      path.resolve(this.context.extensionPath, "..", "target", "debug", executableName()),
    ].filter((candidate) => candidate.length > 0);
    for (const candidate of candidates) {
      if (await exists(candidate)) {
        return candidate;
      }
    }
    throw new Error(
      target === undefined
        ? `Agent CodeWalk publishes no companion for ${process.platform}-${process.arch}. Build it with \`cargo build --release\` or set agentCodeWalk.companionPath.`
        : "No MCP companion executable was found. Build it with `cargo build --release` or set agentCodeWalk.companionPath.",
    );
  }
}

async function targetDefinitions(home: string): Promise<AgentTarget[]> {
  const openCodeConfig = await preferredOpenCodeConfig(home);
  return [
    {
      name: "Codex",
      executable: "codex",
      configPath: path.join(home, ".codex", "config.toml"),
      skillPath: path.join(home, ".agents", "skills", PRODUCT),
      // Codex loads hooks from this file. Defining them in config.toml as well makes it
      // read two copies and warn about the duplicate representation.
      hookPath: path.join(home, ".codex", "hooks.json"),
      detectPaths: [path.join(home, ".codex")],
    },
    {
      name: "Claude Code",
      executable: "claude",
      configPath: path.join(home, ".claude.json"),
      skillPath: path.join(home, ".claude", "skills", PRODUCT),
      hookPath: path.join(home, ".claude", "settings.json"),
      detectPaths: [path.join(home, ".claude"), path.join(home, ".claude.json")],
    },
    {
      name: "OpenCode",
      executable: "opencode",
      configPath: openCodeConfig,
      skillPath: path.join(home, ".agents", "skills", PRODUCT),
      detectPaths: [path.dirname(openCodeConfig)],
    },
    {
      name: "Antigravity",
      executable: "agy",
      configPath: path.join(home, ".gemini", "config", "mcp_config.json"),
      skillPath: path.join(home, ".gemini", "config", "skills", PRODUCT),
      detectPaths: [
        path.join(home, ".gemini", "antigravity-cli"),
        path.join(home, ".gemini", "antigravity"),
      ],
    },
  ];
}

/** Finds the agents installed for this user, by executable or by configuration directory. */
export async function detectedTargets(home: string): Promise<AgentTarget[]> {
  const definitions = await targetDefinitions(home);
  const targets: AgentTarget[] = [];
  for (const definition of definitions) {
    if (await isInstalled(definition)) {
      targets.push(definition);
    }
  }
  return targets;
}

async function isInstalled(target: AgentTarget): Promise<boolean> {
  if (await executableExists(target.executable)) {
    return true;
  }
  for (const candidate of target.detectPaths) {
    if (await exists(candidate)) {
      return true;
    }
  }
  return false;
}

async function configureTarget(
  target: AgentTarget,
  companionPath: string,
  ownedPaths: readonly string[],
): Promise<void> {
  switch (target.name) {
    case "Codex":
      await configureCodex(target.configPath, companionPath);
      if (target.hookPath !== undefined) {
        await configureAgentHooks(target.hookPath, companionPath, ownedPaths);
      }
      break;
    case "Claude Code":
      await updateJsonConfiguration(
        target.configPath,
        ["mcpServers", PRODUCT],
        {
          type: "stdio",
          command: companionPath,
          args: [],
        },
        ownedPaths,
      );
      if (target.hookPath !== undefined) {
        await configureAgentHooks(target.hookPath, companionPath, ownedPaths);
      }
      break;
    case "OpenCode":
      await updateJsonConfiguration(
        target.configPath,
        ["mcp", PRODUCT],
        {
          type: "local",
          command: [companionPath],
          enabled: true,
        },
        ownedPaths,
      );
      break;
    case "Antigravity":
      await updateJsonConfiguration(
        target.configPath,
        ["mcpServers", PRODUCT],
        {
          command: companionPath,
          args: [],
        },
        ownedPaths,
      );
      break;
  }
}

async function installCompanion(source: string): Promise<string> {
  const destination = companionDestination();
  await fs.mkdir(path.dirname(destination), { recursive: true });
  const temporary = `${destination}.tmp-${randomUUID()}`;
  try {
    await fs.copyFile(source, temporary);
    if (process.platform !== "win32") {
      await fs.chmod(temporary, 0o755);
    }
    await renameReplacing(temporary, destination);
  } finally {
    await fs.rm(temporary, { force: true });
  }
  return destination;
}

function companionDestination(): string {
  return path.join(dataDirectory(), "bin", VERSION, executableName());
}

function pathsForTarget(target: AgentTarget): string[] {
  return uniquePaths([
    target.configPath,
    target.skillPath,
    ...(target.hookPath === undefined ? [] : [target.hookPath]),
  ]);
}

function uniquePaths(paths: readonly string[]): string[] {
  return [...new Set(paths.map((candidate) => path.resolve(candidate)))];
}

async function installOwnedSkill(source: string, destination: string): Promise<void> {
  if ((await exists(destination)) && !(await isOwnedSkill(destination))) {
    throw new Error(`refusing to overwrite an unowned skill at ${destination}`);
  }
  await fs.mkdir(path.dirname(destination), { recursive: true });
  const temporary = `${destination}.tmp-${randomUUID()}`;
  await fs.cp(source, temporary, { recursive: true, errorOnExist: true });
  await writeJsonAtomic(path.join(temporary, ".agent-codewalk-owner.json"), {
    product: PRODUCT,
    version: VERSION,
  });
  if (await exists(destination)) {
    await fs.rm(destination, { recursive: true });
  }
  try {
    await fs.rename(temporary, destination);
  } finally {
    await fs.rm(temporary, { recursive: true, force: true });
  }
}

async function isOwnedSkill(skillPath: string): Promise<boolean> {
  try {
    const value: unknown = JSON.parse(
      await fs.readFile(path.join(skillPath, ".agent-codewalk-owner.json"), "utf8"),
    );
    return typeof value === "object" && value !== null && "product" in value && value.product === PRODUCT;
  } catch {
    return false;
  }
}

async function configureCodex(configPath: string, companionPath: string): Promise<void> {
  const existing = await readOptional(configPath);
  await backupAndWrite(
    configPath,
    upsertCodexConfiguration(existing, companionPath),
  );
}

async function removeCodexConfiguration(configPath: string): Promise<void> {
  const existing = await readOptional(configPath);
  const updated = removeCodexConfigurationText(existing);
  if (updated !== undefined) {
    await backupAndWrite(configPath, updated);
  }
}

async function configureAgentHooks(
  configPath: string,
  companionPath: string,
  previousCompanionPaths: readonly string[],
): Promise<void> {
  const existing = await readOptional(configPath);
  await backupAndWrite(
    configPath,
    upsertAgentHooks(existing, companionPath, process.platform, previousCompanionPaths),
  );
}

async function removeAgentHookFile(configPath: string, companionPath: string): Promise<void> {
  if (!(await exists(configPath))) {
    return;
  }
  const source = await fs.readFile(configPath, "utf8");
  const updated = removeAgentHooks(source, companionPath);
  if (updated !== undefined) {
    await backupAndWrite(configPath, updated);
  }
}

async function updateJsonConfiguration(
  configPath: string,
  propertyPath: readonly string[],
  value: unknown,
  ownedPaths: readonly string[],
): Promise<void> {
  const existing = await readOptional(configPath);
  await backupAndWrite(configPath, upsertJsonProperty(existing, propertyPath, value, ownedPaths));
}

async function removeJsonConfiguration(
  configPath: string,
  propertyPath: readonly string[],
  expectedCompanionPath: string,
): Promise<void> {
  if (!(await exists(configPath))) {
    return;
  }
  const source = await fs.readFile(configPath, "utf8");
  const updated = removeJsonPropertyIfOwned(source, propertyPath, expectedCompanionPath);
  if (updated !== undefined) {
    await backupAndWrite(configPath, updated);
  }
}

async function backupAndWrite(target: string, content: string): Promise<void> {
  await fs.mkdir(path.dirname(target), { recursive: true });
  if (await exists(target)) {
    await fs.copyFile(target, `${target}.agent-codewalk.bak`);
  }
  const temporary = `${target}.tmp-${randomUUID()}`;
  try {
    await fs.writeFile(temporary, content, { encoding: "utf8", mode: 0o600 });
    await renameReplacing(temporary, target);
  } finally {
    await fs.rm(temporary, { force: true });
  }
}

async function renameReplacing(source: string, destination: string): Promise<void> {
  try {
    await fs.rename(source, destination);
  } catch (error) {
    if (!(await exists(destination))) {
      throw error;
    }
    await fs.rm(destination, { recursive: true, force: true });
    await fs.rename(source, destination);
  }
}

async function writeJsonAtomic(target: string, value: unknown): Promise<void> {
  await backupAndWrite(target, `${JSON.stringify(value, undefined, 2)}\n`);
}

async function readManifest(): Promise<InstallationManifest | undefined> {
  try {
    const value: unknown = JSON.parse(await fs.readFile(manifestPath(), "utf8"));
    if (
      typeof value !== "object" ||
      value === null ||
      !("product" in value) ||
      value.product !== PRODUCT
    ) {
      return undefined;
    }
    const candidate = value as Record<string, unknown>;
    return {
      product: PRODUCT,
      version: typeof candidate.version === "string" ? candidate.version : "unknown",
      companionPath: typeof candidate.companionPath === "string" ? candidate.companionPath : "",
      agents: Array.isArray(candidate.agents) ? (candidate.agents as AgentName[]) : [],
      configPaths: Array.isArray(candidate.configPaths) ? (candidate.configPaths as string[]) : [],
      skillPaths: Array.isArray(candidate.skillPaths) ? (candidate.skillPaths as string[]) : [],
    };
  } catch {
    return undefined;
  }
}

function manifestPath(): string {
  return path.join(dataDirectory(), "installation.json");
}

async function preferredOpenCodeConfig(home: string): Promise<string> {
  const candidates = openCodeConfigCandidates(home);
  for (const candidate of candidates) {
    if (await exists(candidate)) {
      return candidate;
    }
  }
  return candidates[0] ?? path.join(home, ".config", "opencode", "opencode.json");
}

function openCodeConfigCandidates(home: string): string[] {
  const base = process.env.XDG_CONFIG_HOME ?? path.join(home, ".config");
  return [
    path.join(base, "opencode", "opencode.json"),
    path.join(base, "opencode", "opencode.jsonc"),
  ];
}

async function executableExists(name: string): Promise<boolean> {
  const extensions = process.platform === "win32" ? (process.env.PATHEXT ?? ".EXE;.CMD").split(";") : [""];
  for (const directory of (process.env.PATH ?? "").split(path.delimiter)) {
    for (const extension of extensions) {
      if (await exists(path.join(directory, `${name}${extension.toLowerCase()}`))) {
        return true;
      }
      if (extension !== extension.toLowerCase() && (await exists(path.join(directory, `${name}${extension}`)))) {
        return true;
      }
    }
  }
  return false;
}

async function readOptional(target: string): Promise<string> {
  try {
    return await fs.readFile(target, "utf8");
  } catch (error) {
    if (isMissing(error)) {
      return "";
    }
    throw error;
  }
}

async function exists(target: string): Promise<boolean> {
  try {
    await fs.access(target);
    return true;
  } catch {
    return false;
  }
}

function executableName(): string {
  return process.platform === "win32" ? "agent-codewalk-mcp.exe" : "agent-codewalk-mcp";
}

/**
 * The build this machine needs, named as the release packages name it.
 *
 * A platform package ships one binary at the root of `bin`, while the universal package
 * ships every build under `bin/<target>`. Returning undefined says there is no build for
 * this machine at all, which is worth reporting as itself rather than as a missing file.
 *
 * @param platform As `process.platform` reports it.
 * @param arch As `process.arch` reports it.
 * @returns The target directory name, or undefined when nothing is published for it.
 */
export function companionTarget(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string | undefined {
  const published: Record<string, string> = {
    "darwin:arm64": "darwin-arm64",
    "darwin:x64": "darwin-x64",
    "linux:arm64": "linux-arm64",
    "linux:x64": "linux-x64",
    "win32:x64": "win32-x64",
  };
  return published[`${platform}:${arch}`];
}

function isMissing(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
