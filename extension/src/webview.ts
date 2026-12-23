import { randomBytes } from "node:crypto";

import * as vscode from "vscode";

import { type Messages, messagesFor, parseLanguagePreference, resolveLanguage } from "./i18n.js";
import { VERSION } from "./installer.js";
import { effectiveLanguage, type WalkthroughPlayer } from "./player.js";
import { OVERVIEW_TARGET_ID } from "./threads.js";
import type {
  ExplanationMode,
  LanguagePreference,
  PreferredAgent,
  ReasoningEffort,
  ViewState,
} from "./types.js";

type ViewMessage =
  | { readonly type: "ready" }
  | { readonly type: "next" }
  | { readonly type: "previous" }
  | { readonly type: "refresh" }
  | { readonly type: "setup" }
  | { readonly type: "delete" }
  | { readonly type: "showDiff" }
  | { readonly type: "explainBranch" }
  | { readonly type: "explainBranchWithBase" }
  | { readonly type: "explainCommits" }
  | { readonly type: "explainNewCommits" }
  | { readonly type: "explainTopic"; readonly topic: string }
  | { readonly type: "updateWalkthrough" }
  | { readonly type: "cancelGeneration" }
  | { readonly type: "showOverview" }
  | { readonly type: "startReading" }
  | { readonly type: "returnToStep" }
  | { readonly type: "copySummary" }
  | { readonly type: "cancelAsk" }
  | { readonly type: "select"; readonly sessionId: string }
  | { readonly type: "selectStep"; readonly stepId: string }
  | { readonly type: "toggleStep"; readonly stepId: string }
  | { readonly type: "activateStep"; readonly stepId: string }
  | { readonly type: "setMode"; readonly mode: ExplanationMode }
  | { readonly type: "setPreferredAgent"; readonly agent: PreferredAgent }
  | { readonly type: "setReasoningEffort"; readonly effort: ReasoningEffort }
  | { readonly type: "setLanguage"; readonly language: LanguagePreference }
  | {
      readonly type: "openFile";
      readonly path: string;
      readonly startLine: number;
      readonly endLine?: number;
    }
  | { readonly type: "ask"; readonly targetId: string; readonly question: string }
  | { readonly type: "togglePin"; readonly targetId: string; readonly messageId: string }
  | { readonly type: "toggleFlag"; readonly targetId: string };

/**
 * Renders the walkthrough into every view registered for it.
 *
 * The same walkthrough is offered from two places, so more than one view can exist at a
 * time. They share this provider and the one player behind it, which keeps both entry
 * points showing the exact same overview, step, and Q&A state.
 */
export class WalkthroughViewProvider implements vscode.WebviewViewProvider, vscode.Disposable {
  private readonly views = new Set<vscode.WebviewView>();
  private readonly stateSubscription: vscode.Disposable;
  private renderedLanguage = effectiveLanguage();

  public constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly player: WalkthroughPlayer,
  ) {
    this.stateSubscription = player.onDidChangeState((state) => {
      this.update(state);
    });
  }

  public resolveWebviewView(view: vscode.WebviewView): void {
    this.views.add(view);
    view.onDidDispose(() => this.views.delete(view));
    view.webview.options = {
      enableScripts: true,
      localResourceRoots: [this.extensionUri],
    };
    this.renderedLanguage = effectiveLanguage();
    view.webview.html = html(messagesFor(this.renderedLanguage));
    view.webview.onDidReceiveMessage((message: unknown) => void this.handleMessage(message));
    void view.webview.postMessage({ type: "state", state: this.player.getState() });
  }

  public dispose(): void {
    this.stateSubscription.dispose();
    this.views.clear();
  }

  private update(state: ViewState): void {
    const preference = parseLanguagePreference(state.languagePreference);
    const nextLanguage = resolveLanguage(preference, vscode.env.language);
    const languageChanged = nextLanguage !== this.renderedLanguage;
    if (languageChanged) {
      this.renderedLanguage = nextLanguage;
    }
    for (const view of this.views) {
      if (languageChanged) {
        view.webview.html = html(messagesFor(nextLanguage));
      }
      void view.webview.postMessage({ type: "state", state });
    }
  }

  private async handleMessage(value: unknown): Promise<void> {
    const message = parseMessage(value);
    switch (message.type) {
      case "ready":
        this.update(this.player.getState());
        break;
      case "next":
        await this.player.next();
        break;
      case "previous":
        await this.player.previous();
        break;
      case "refresh":
        await this.player.refresh();
        await this.player.refreshBranchInfo();
        await this.player.refreshAvailableAgents();
        await this.player.refreshSetupStatus();
        break;
      case "select":
        await this.player.select(message.sessionId);
        break;
      case "selectStep":
        await this.player.selectStep(message.stepId);
        break;
      case "toggleStep":
        await this.player.toggleStep(message.stepId);
        break;
      case "activateStep":
        await this.player.activateStep(message.stepId);
        break;
      case "setMode":
        await this.player.setMode(message.mode);
        break;
      case "setPreferredAgent":
        await this.player.setPreferredAgent(message.agent);
        break;
      case "setReasoningEffort":
        await this.player.setReasoningEffort(message.effort);
        break;
      case "setLanguage":
        await this.player.setLanguagePreference(message.language);
        break;
      case "showDiff":
        await this.player.showDiff();
        break;
      case "showOverview":
        await this.player.showOverview();
        break;
      case "startReading":
        await this.player.startReading();
        break;
      case "returnToStep":
        await this.player.returnToCurrentStep();
        break;
      case "explainBranch":
        await this.player.explainCurrentBranch();
        break;
      case "explainBranchWithBase":
        await vscode.commands.executeCommand("agentCodeWalk.explainBranchWithBase");
        break;
      case "explainCommits":
        await vscode.commands.executeCommand("agentCodeWalk.explainCommits");
        break;
      case "explainNewCommits":
        await this.player.explainNewCommits();
        break;
      case "explainTopic":
        await this.player.explainTopic(message.topic);
        break;
      case "updateWalkthrough":
        await this.player.updateActiveWalkthrough();
        break;
      case "cancelGeneration":
        this.player.cancelGeneration();
        break;
      case "openFile":
        await this.player.openFileAt(message.path, message.startLine, message.endLine);
        break;
      case "ask":
        await this.player.askQuestion(message.targetId, message.question);
        break;
      case "cancelAsk":
        this.player.cancelAsk();
        break;
      case "togglePin":
        await this.player.togglePin(message.targetId, message.messageId);
        break;
      case "toggleFlag":
        await this.player.toggleFlagQuestion(message.targetId);
        break;
      case "copySummary":
        await vscode.commands.executeCommand("agentCodeWalk.copyReviewSummary");
        break;
      case "setup":
        await vscode.commands.executeCommand("agentCodeWalk.setup");
        break;
      case "delete":
        await vscode.commands.executeCommand("agentCodeWalk.delete");
        break;
    }
  }
}

export function parseMessage(value: unknown): ViewMessage {
  if (typeof value !== "object" || value === null || !("type" in value)) {
    throw new Error("Invalid Agent CodeWalk webview message");
  }
  const type = value.type;
  if (
    type === "ready" ||
    type === "next" ||
    type === "previous" ||
    type === "refresh" ||
    type === "setup" ||
    type === "delete" ||
    type === "showDiff" ||
    type === "explainBranch" ||
    type === "explainBranchWithBase" ||
    type === "explainCommits" ||
    type === "explainNewCommits" ||
    type === "updateWalkthrough" ||
    type === "cancelGeneration" ||
    type === "showOverview" ||
    type === "startReading" ||
    type === "returnToStep" ||
    type === "copySummary" ||
    type === "cancelAsk"
  ) {
    return { type };
  }
  if (type === "select" && hasText(value, "sessionId")) {
    return { type, sessionId: value.sessionId };
  }
  if (type === "explainTopic" && hasText(value, "topic")) {
    return { type, topic: value.topic };
  }
  if (
    (type === "selectStep" || type === "toggleStep" || type === "activateStep") &&
    hasText(value, "stepId")
  ) {
    return { type, stepId: value.stepId };
  }
  if (type === "setMode" && "mode" in value && isMode(value.mode)) {
    return { type, mode: value.mode };
  }
  if (type === "setPreferredAgent" && "agent" in value && isPreferredAgent(value.agent)) {
    return { type, agent: value.agent };
  }
  if (type === "setReasoningEffort" && "effort" in value && isReasoningEffort(value.effort)) {
    return { type, effort: value.effort };
  }
  if (type === "setLanguage" && "language" in value && isLanguagePreference(value.language)) {
    return { type, language: value.language };
  }
  if (type === "openFile" && hasText(value, "path") && hasPositiveInteger(value, "startLine")) {
    const endLine = hasPositiveInteger(value, "endLine") ? value.endLine : undefined;
    return {
      type,
      path: value.path,
      startLine: value.startLine,
      ...(endLine === undefined ? {} : { endLine }),
    };
  }
  if (type === "ask" && hasText(value, "targetId") && hasText(value, "question")) {
    return { type, targetId: value.targetId, question: value.question };
  }
  if (type === "togglePin" && hasText(value, "targetId") && hasText(value, "messageId")) {
    return { type, targetId: value.targetId, messageId: value.messageId };
  }
  if (type === "toggleFlag" && hasText(value, "targetId")) {
    return { type, targetId: value.targetId };
  }
  throw new Error("Unsupported Agent CodeWalk webview message");
}

function isMode(value: unknown): value is ExplanationMode {
  return value === "file" || value === "graph";
}

function isPreferredAgent(value: unknown): value is PreferredAgent {
  return (
    value === "auto" ||
    value === "claude-code" ||
    value === "codex" ||
    value === "opencode" ||
    value === "antigravity"
  );
}

function isReasoningEffort(value: unknown): value is ReasoningEffort {
  return (
    value === "default" ||
    value === "low" ||
    value === "medium" ||
    value === "high" ||
    value === "xhigh" ||
    value === "max"
  );
}

function isLanguagePreference(value: unknown): value is LanguagePreference {
  return value === "auto" || value === "zh-CN" || value === "en";
}

function hasText<Key extends string>(
  value: object,
  key: Key,
): value is Record<Key, string> & object {
  return (
    key in value &&
    typeof (value as Record<string, unknown>)[key] === "string" &&
    ((value as Record<string, string>)[key] ?? "").length > 0
  );
}

function hasPositiveInteger<Key extends string>(
  value: object,
  key: Key,
): value is Record<Key, number> & object {
  if (!(key in value)) {
    return false;
  }
  const candidate = (value as Record<string, unknown>)[key];
  return typeof candidate === "number" && Number.isInteger(candidate) && candidate >= 1;
}

function embedJson(value: unknown): string {
  return JSON.stringify(value).replaceAll("<", "\\u003c").replaceAll("\u2028", "\\u2028");
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

export function nonceValue(): string {
  return randomBytes(24).toString("base64url");
}

export function html(messages: Messages = messagesFor("en")): string {
  const nonce = nonceValue();
  const csp = [
    "default-src 'none'",
    "style-src 'nonce-" + nonce + "'",
    "script-src 'nonce-" + nonce + "'",
  ].join("; ");
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta http-equiv="Content-Security-Policy" content="${csp}">
  <style nonce="${nonce}">${styles()}</style>
</head>
<body>
  <section id="setup-banner" class="setup-banner" hidden aria-labelledby="setup-banner-title">
    <div class="setup-banner-head">
      <span id="setup-banner-tag" class="setup-banner-tag"></span>
      <h2 id="setup-banner-title" class="setup-banner-title"></h2>
    </div>
    <p id="setup-banner-body" class="setup-banner-body muted"></p>
    <button id="setup-banner-action" class="primary full-btn" type="button">${escapeHtml(messages.setupBannerAction)}</button>
  </section>

  <section id="branch-bar" class="branch-bar" aria-label="${escapeHtml(messages.explainBranch)}">
    <div class="branch-meta">
      <span id="branch-pill" class="branch-pill muted"></span>
      <span class="branch-meta-right">
        <span id="branch-dirty" class="dirty-pill" hidden></span>
        <select id="language-select" class="lang-select" aria-label="${escapeHtml(messages.languageLabel)}" title="${escapeHtml(messages.languageLabel)}"></select>
      </span>
    </div>
    <div class="cli-controls">
      <div class="cli-field">
        <label class="agent-label" for="agent-select">${escapeHtml(messages.agentLabel)}</label>
        <select id="agent-select" class="agent-select" aria-label="${escapeHtml(messages.agentLabel)}"></select>
      </div>
      <div class="cli-field">
        <label class="agent-label" for="effort-select">${escapeHtml(messages.effortLabel)}</label>
        <select id="effort-select" class="agent-select" aria-label="${escapeHtml(messages.effortLabel)}"></select>
      </div>
    </div>
    <div class="branch-actions">
      <button id="explain-branch" class="primary" type="button">${escapeHtml(messages.explainBranch)}</button>
      <button id="explain-commits" type="button">${escapeHtml(messages.explainCommits)}</button>
      <button id="choose-base" type="button">${escapeHtml(messages.chooseBase)}</button>
    </div>
    <div class="topic-box">
      <form id="topic-form" class="topic-form">
        <input id="topic-input" class="topic-input" type="text" placeholder="${escapeHtml(messages.explainTopicPlaceholder)}" aria-label="${escapeHtml(messages.explainTopicPlaceholder)}">
        <button id="explain-topic" type="submit">${escapeHtml(messages.explainTopicAction)}</button>
      </form>
      <div id="topic-presets" class="topic-presets"></div>
    </div>
    <div id="generation-box" class="generation-box" hidden>
      <div class="generation-row">
        <span class="spinner" aria-hidden="true"></span>
        <span id="generation-stage" class="generation-stage"></span>
        <span id="generation-elapsed" class="generation-elapsed muted"></span>
        <button id="cancel-generation" type="button">${escapeHtml(messages.cancel)}</button>
      </div>
      <div id="generation-meta" class="generation-meta muted" hidden></div>
      <ul id="generation-log" class="generation-log" hidden></ul>
    </div>
    <div id="generation-error" class="notice error" hidden></div>
  </section>

  <div id="empty" class="onboarding">
    <h2>${escapeHtml(messages.emptyTitle)}</h2>
    <p class="muted">${escapeHtml(messages.emptyLead)}</p>
    <ol class="steps-help">
      ${messages.emptySteps.map((entry) => `<li>${entry}</li>`).join("\n      ")}
    </ol>
    <div class="onboarding-actions">
      <button id="setup-primary" type="button">${escapeHtml(messages.setupPrimary)}</button>
    </div>
  </div>

  <main id="content" hidden>
    <header class="header">
      <div class="header-row">
        <h1 id="title"></h1>
        <span id="kind-pill" class="pill" hidden></span>
        <button id="refresh" class="icon" type="button" title="${escapeHtml(messages.reload)}" aria-label="${escapeHtml(messages.reload)}">&#x21bb;</button>
      </div>
      <div id="scope-meta" class="scope-meta muted" hidden></div>
      <div id="update-banner" class="update-banner" hidden>
        <span id="update-banner-text" class="update-banner-text"></span>
        <div class="update-banner-actions">
          <button id="explain-new-commits" class="mini-btn" type="button">${escapeHtml(messages.explainNewCommitsOnly)}</button>
          <button id="update-walkthrough" class="primary mini-btn" type="button">${escapeHtml(messages.updateWalkthroughAction)}</button>
        </div>
      </div>
      <div class="panel-tabs" role="tablist" aria-label="${escapeHtml(messages.overview)}">
        <button id="tab-overview" type="button" role="tab">${escapeHtml(messages.overviewTab)}</button>
        <button id="tab-step" type="button" role="tab">${escapeHtml(messages.stepsTab)}</button>
      </div>
    </header>

    <section id="overview-panel" class="overview-panel" hidden>
      <section id="update-summary-card" class="card update-summary-card" hidden>
        <div class="update-summary-head">
          <span id="update-summary-heading" class="update-rev-pill"></span>
          <span id="update-rebased-tag" class="update-rebased-pill" hidden>${escapeHtml(messages.updateRebasedTag)}</span>
          <span id="update-commit-range" class="update-commit-range muted"></span>
        </div>
        <div id="update-summary-text" class="rich-text update-summary-text" hidden></div>
        <div id="update-stats-chips" class="stat-chips" hidden></div>
        <details id="update-commits-box" class="fold-block update-commits-box" hidden>
          <summary id="update-commits-summary"></summary>
          <ul id="update-commits-list" class="meta-list"></ul>
        </details>
      </section>

      <div id="overview-stats" class="overview-stats" hidden></div>

      <div id="problem-block" class="goal-banner" hidden>
        <span class="goal-tag">${escapeHtml(messages.problemHeading)}</span>
        <div id="overview-problem" class="rich-text goal-text"></div>
      </div>

      <section id="diagram-section" class="card diagram-card" hidden>
        <h3 class="mini-heading">${escapeHtml(messages.diagramHeading)}</h3>
        <p id="diagram-hint" class="hint muted">${escapeHtml(messages.diagramHint)}</p>
        <div id="diagram-canvas" class="diagram-canvas">
          <svg id="diagram-edges" class="diagram-edges" aria-hidden="true"></svg>
          <div id="diagram-layers" class="diagram-layers"></div>
        </div>
        <div class="card-actions">
          <button id="start-reading" class="primary full-btn" type="button">${escapeHtml(messages.startReading)}</button>
        </div>
      </section>

      <section id="chapters-preview-section" class="card" hidden>
        <h3 class="mini-heading">${escapeHtml(messages.chaptersHeading)}</h3>
        <div id="chapters-preview" class="chapter-roadmap"></div>
      </section>

      <section id="takeaways-block" class="card" hidden>
        <h3 class="mini-heading">${escapeHtml(messages.takeawaysHeading)}</h3>
        <div id="overview-takeaways" class="takeaway-grid"></div>
      </section>

      <article id="design-card" class="card design-card" hidden>
        <h3 class="mini-heading">${escapeHtml(messages.designHeading)}</h3>
        <div id="overview-design-points" class="design-points"></div>
        <details id="design-more" class="design-more" hidden>
          <summary>${escapeHtml(messages.designShowMore)}</summary>
          <div id="overview-design" class="rich-text"></div>
        </details>
      </article>

      <details id="commits-section" class="fold-block" hidden>
        <summary id="commits-summary">${escapeHtml(messages.commitsHeading)}</summary>
        <ul id="commits-list" class="meta-list"></ul>
      </details>

      <details id="remaining-files-section" class="fold-block" hidden>
        <summary id="remaining-files-summary"></summary>
        <p class="hint muted">${escapeHtml(messages.remainingFilesHint)}</p>
        <div id="remaining-files-list" class="remaining-files"></div>
      </details>

      <section id="overview-qa" class="qa-box"></section>
    </section>

    <section id="step-panel" class="step-panel">
      <div class="step-nav">
        <div class="progress" role="group" aria-label="${escapeHtml(messages.progressLabel)}">
          <div class="track"><div id="bar" class="bar"></div></div>
          <span id="progress-label" class="progress-label"></span>
        </div>
        <div class="controls">
          <button id="previous" type="button"><span aria-hidden="true">&#x2190;</span> ${escapeHtml(messages.previous)}</button>
          <button id="next" class="primary" type="button">${escapeHtml(messages.next)} <span aria-hidden="true">&#x2192;</span></button>
        </div>
        <div class="segmented" role="radiogroup" aria-label="${escapeHtml(messages.allSteps)}">
          <button id="mode-file" type="button" role="radio">${escapeHtml(messages.orderByFile)}</button>
          <button id="mode-graph" type="button" role="radio">${escapeHtml(messages.orderByGraph)}</button>
        </div>
        <p class="hint muted">${escapeHtml(messages.keyboardHint)}</p>
      </div>

      <section class="card" aria-labelledby="step-title">
        <div id="breadcrumbs" class="breadcrumbs" hidden></div>
        <div id="step-bridge" class="step-bridge" hidden>
          <span id="step-bridge-tag" class="bridge-tag"></span>
          <span id="step-bridge-body" class="bridge-body"></span>
        </div>
        <div class="card-top">
          <div class="badge-group">
            <span id="role-badge" class="badge role" hidden></span>
            <span id="kind" class="badge"></span>
            <span id="step-update-badge" class="badge" hidden></span>
          </div>
          <div class="card-top-right">
            <span id="position" class="muted"></span>
            <button id="flag-step" class="mini-btn" type="button"></button>
          </div>
        </div>
        <h2 id="step-title"></h2>
        <button id="path" class="path" type="button" title="Open this location"></button>
        <div id="step-visual" class="step-visual" hidden></div>
        <div id="explanation" class="rich-text"></div>
        <div id="chapter-children" class="chapter-children" hidden></div>
        <details id="inline-diff-box" class="inline-diff-box" hidden>
          <summary>${escapeHtml(messages.inlineDiffToggle)}</summary>
          <pre id="inline-diff-lines" class="inline-diff-lines"></pre>
        </details>
        <div class="card-actions">
          <button id="enter-chapter" class="primary" type="button" hidden>${escapeHtml(messages.enterChapter)}</button>
          <button id="diff" type="button" hidden>${escapeHtml(messages.compare)}</button>
          <button id="return-step" type="button" hidden>${escapeHtml(messages.returnToStep)}</button>
        </div>
        <div id="flow-after" class="flow-after muted" hidden></div>
        <button id="next-preview" class="next-preview" type="button" hidden>
          <span class="next-preview-tag">${escapeHtml(messages.upNextLabel)}</span>
          <span id="next-preview-title" class="next-preview-title"></span>
          <span id="next-preview-meta" class="next-preview-meta"></span>
        </button>
      </section>

      <section id="step-qa" class="qa-box"></section>

      <details id="overview" class="overview">
        <summary>${escapeHtml(messages.overview)}</summary>
        <div id="summary" class="rich-text muted"></div>
      </details>

      <div id="notices"></div>

      <section class="list" aria-label="${escapeHtml(messages.allSteps)}">
        <h3 class="section-title">${escapeHtml(messages.allSteps)}</h3>
        <p id="graph-lead" class="hint muted" hidden>${escapeHtml(messages.graphLead)}</p>
        <div id="steps"></div>
        <div id="graph" class="graph" hidden>
          <svg id="graph-edges" class="graph-edges" aria-hidden="true"></svg>
          <div id="graph-rows"></div>
        </div>
      </section>
    </section>

    <footer class="footer">
      <label class="field" for="sessions">${escapeHtml(messages.sessionLabel)}</label>
      <select id="sessions" aria-label="${escapeHtml(messages.sessionLabel)}"></select>
      <div class="footer-actions">
        <button id="copy-summary" type="button">${escapeHtml(messages.copySummary)}</button>
        <button id="setup" type="button">${escapeHtml(messages.integrations)}</button>
        <button id="delete" type="button">${escapeHtml(messages.delete)}</button>
      </div>
    </footer>
  </main>
  <script nonce="${nonce}">const MESSAGES = ${embedJson(messages)};
const EXTENSION_VERSION = ${embedJson(VERSION)};
const OVERVIEW_TARGET_ID = ${embedJson(OVERVIEW_TARGET_ID)};
${script()}</script>
</body>
</html>`;
}

function styles(): string {
  return `
    :root { color-scheme: light dark; }
    * { box-sizing: border-box; }
    [hidden] { display: none !important; }
    body {
      margin: 0;
      padding: 8px 12px 18px;
      color: var(--vscode-foreground);
      font: var(--vscode-font-size)/1.5 var(--vscode-font-family);
      overflow-x: clip;
    }
    h1 { font-size: 1.08em; margin: 0; font-weight: 600; }
    h2 { font-size: 1em; margin: 0 0 6px; font-weight: 600; overflow-wrap: anywhere; }
    h3 { font-size: .84em; margin: 0; font-weight: 600; }
    p { margin: 0 0 8px; }
    .muted { color: var(--vscode-descriptionForeground); }
    button {
      font: inherit;
      line-height: 1.3;
      max-width: 100%;
      overflow-wrap: break-word;
      color: var(--vscode-button-secondaryForeground, var(--vscode-foreground));
      background: var(--vscode-button-secondaryBackground, transparent);
      border: 1px solid var(--vscode-contrastBorder, transparent);
      border-radius: 4px;
      padding: 5px 10px;
      cursor: pointer;
    }
    button:hover:not(:disabled) { background: var(--vscode-button-secondaryHoverBackground, var(--vscode-list-hoverBackground)); }
    button:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: 1px; }
    button:disabled { opacity: .45; cursor: default; }
    button.primary { color: var(--vscode-button-foreground); background: var(--vscode-button-background); }
    button.primary:hover:not(:disabled) { background: var(--vscode-button-hoverBackground); }
    button.icon { flex: none; padding: 2px 7px; line-height: 1.4; }
    button.mini-btn { flex: 0 1 auto; font-size: .74em; padding: 2px 7px; }
    button.mini-btn.flagged { color: var(--vscode-editorWarning-foreground); border-color: var(--vscode-editorWarning-foreground); }

    .setup-banner {
      border: 1px solid var(--vscode-textLink-foreground);
      border-left-width: 3px;
      border-radius: 6px;
      padding: 9px 10px;
      margin-bottom: 10px;
      background: var(--vscode-editorWidget-background, rgba(128, 128, 128, .1));
    }
    .setup-banner.partial { border-color: var(--vscode-editorWarning-foreground); }
    .setup-banner-head { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; margin-bottom: 5px; }
    .setup-banner-tag {
      flex: none; font-size: .7em; font-weight: 600; padding: 1px 7px; border-radius: 10px;
      color: var(--vscode-button-foreground); background: var(--vscode-button-background);
    }
    .setup-banner.partial .setup-banner-tag {
      color: var(--vscode-editorWarning-foreground); background: transparent; border: 1px solid currentColor;
    }
    .setup-banner-title { font-size: .92em; margin: 0; font-weight: 600; min-width: 0; overflow-wrap: anywhere; }
    .setup-banner-body { font-size: .82em; margin: 0 0 8px; line-height: 1.45; overflow-wrap: anywhere; }

    .branch-bar {
      container-type: inline-size;
      border: 1px solid var(--vscode-editorWidget-border, var(--vscode-panel-border));
      border-radius: 6px;
      padding: 8px 10px;
      margin-bottom: 10px;
      background: var(--vscode-editorWidget-background, transparent);
    }
    .branch-meta { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 6px; margin-bottom: 6px; font-size: .82em; }
    .branch-meta-right { display: flex; flex-wrap: wrap; align-items: center; gap: 5px; margin-left: auto; max-width: 100%; }
    .branch-pill { flex: 1 1 110px; min-width: 0; font-family: var(--vscode-editor-font-family); overflow-wrap: anywhere; }
    .dirty-pill { font-size: .85em; padding: 1px 6px; border-radius: 8px; color: var(--vscode-editorWarning-foreground); border: 1px solid currentColor; white-space: nowrap; }
    .lang-select { width: auto; max-width: 100%; font-size: .92em; padding: 1px 5px; border-radius: 4px; }
    .cli-controls { display: grid; grid-template-columns: minmax(0, 1fr); gap: 6px; margin-bottom: 8px; font-size: .82em; }
    .cli-field { display: flex; align-items: center; gap: 4px; min-width: 0; }
    .agent-label { flex: none; color: var(--vscode-descriptionForeground); white-space: nowrap; }
    .agent-select { flex: 1; min-width: 0; font-size: 1em; padding: 2px 5px; }
    .branch-actions { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 6px; }
    .branch-actions button { min-width: 0; padding: 5px 8px; }
    .branch-actions #explain-branch { grid-column: 1 / -1; }
    @container (min-width: 320px) {
      .cli-controls { grid-template-columns: minmax(0, 1.4fr) minmax(0, 1fr); }
    }
    @container (min-width: 360px) {
      .branch-actions { grid-template-columns: minmax(0, 1fr) auto auto; }
      .branch-actions #explain-branch { grid-column: auto; }
    }
    .topic-box { margin-top: 8px; padding-top: 8px; border-top: 1px solid var(--vscode-editorWidget-border, var(--vscode-panel-border)); }
    .topic-form { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 6px; }
    .topic-form button { white-space: nowrap; padding: 5px 10px; }
    .topic-input {
      min-width: 0; font: inherit; font-size: .88em; padding: 4px 8px; border-radius: 4px;
      color: var(--vscode-input-foreground); background: var(--vscode-input-background);
      border: 1px solid var(--vscode-input-border, var(--vscode-editorWidget-border));
    }
    .topic-input:focus { outline: 1px solid var(--vscode-focusBorder); outline-offset: -1px; }
    .topic-presets { display: flex; flex-wrap: wrap; gap: 5px; margin-top: 6px; }
    .topic-preset { font-size: .75em; padding: 3px 8px; border-radius: 12px; text-align: left; }
    .generation-box { margin-top: 8px; padding-top: 8px; border-top: 1px solid var(--vscode-editorWidget-border, var(--vscode-panel-border)); }
    .generation-row { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 8px; font-size: .85em; }
    .generation-row button { flex: none; white-space: nowrap; }
    .generation-stage { flex: 1 1 110px; min-width: 0; overflow-wrap: anywhere; }
    .generation-elapsed { flex: none; font-size: .88em; font-variant-numeric: tabular-nums; white-space: nowrap; }
    .generation-meta { font-size: .76em; margin-top: 4px; font-family: var(--vscode-editor-font-family); overflow-wrap: anywhere; }
    .generation-log { list-style: none; margin: 5px 0 0; padding: 0; font-size: .76em; color: var(--vscode-descriptionForeground); font-family: var(--vscode-editor-font-family); }
    .generation-log li { padding: 1px 0; overflow-wrap: anywhere; }
    .generation-log li.current { color: var(--vscode-foreground); }
    .spinner {
      flex: none;
      width: 10px; height: 10px; border-radius: 50%;
      border: 2px solid var(--vscode-progressBar-background, var(--vscode-textLink-foreground));
      border-top-color: transparent;
      display: inline-block;
      animation: spin .8s linear infinite;
    }
    @keyframes spin { to { transform: rotate(360deg); } }
    @media (prefers-reduced-motion: reduce) { .spinner { animation: none; } }

    .header { position: sticky; top: 0; z-index: 3; padding: 6px 0 6px; background: var(--vscode-sideBar-background, var(--vscode-editor-background)); }
    .header-row { display: flex; align-items: flex-start; gap: 8px; }
    .header-row h1 { flex: 1; min-width: 0; overflow-wrap: anywhere; }
    .scope-meta { font-size: .78em; font-family: var(--vscode-editor-font-family); margin-top: 4px; overflow-wrap: anywhere; }
    .update-banner {
      display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 6px;
      margin-top: 7px; padding: 6px 8px; border-radius: 5px; font-size: .82em;
      border: 1px solid var(--vscode-textLink-foreground);
      background: var(--vscode-editorWidget-background, rgba(128, 128, 128, .1));
    }
    .update-banner-text { flex: 1 1 130px; min-width: 0; overflow-wrap: anywhere; }
    .update-banner-actions { display: flex; flex-wrap: wrap; gap: 5px; flex: 1 1 auto; justify-content: flex-end; max-width: 100%; }
    .update-banner-actions button { flex: 0 1 auto; }
    .update-summary-card { border-left: 3px solid var(--vscode-textLink-foreground); }
    .update-summary-head { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; margin-bottom: 6px; }
    .update-rev-pill {
      font-size: .74em; font-weight: 600; padding: 1px 7px; border-radius: 10px;
      color: var(--vscode-button-foreground); background: var(--vscode-button-background);
    }
    .update-rebased-pill {
      font-size: .72em; font-weight: 600; padding: 1px 6px; border-radius: 8px;
      color: var(--vscode-editorWarning-foreground); border: 1px solid currentColor;
    }
    .update-commit-range { font-size: .78em; font-family: var(--vscode-editor-font-family); }
    .update-summary-text { font-size: .88em; margin-bottom: 6px; }
    .update-commits-box { margin: 6px 0 0; }
    .qa-update-note {
      font-size: .78em; padding: 5px 8px; margin-bottom: 7px; border-radius: 4px;
      color: var(--vscode-editorWarning-foreground);
      border: 1px solid var(--vscode-editorWarning-foreground);
      background: var(--vscode-sideBar-background, var(--vscode-editor-background));
    }
    .panel-tabs { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); margin-top: 8px; }
    .panel-tabs button { min-width: 0; border-radius: 0; font-size: .88em; padding: 5px 6px; }
    .panel-tabs button:first-child { border-radius: 4px 0 0 4px; }
    .panel-tabs button:last-child { border-radius: 0 4px 4px 0; border-left-width: 0; }
    .panel-tabs button[aria-selected="true"] { color: var(--vscode-button-foreground); background: var(--vscode-button-background); }

    .progress { display: flex; align-items: center; gap: 8px; margin: 8px 0; }
    .track { flex: 1; min-width: 40px; height: 4px; border-radius: 2px; background: var(--vscode-progressBar-background, var(--vscode-editorWidget-border)); opacity: .35; }
    .bar { height: 100%; width: 0; border-radius: 2px; background: var(--vscode-progressBar-background, var(--vscode-textLink-foreground)); opacity: 1; transition: width .15s ease-out; }
    .progress-label { flex: none; white-space: nowrap; font-size: .82em; font-variant-numeric: tabular-nums; color: var(--vscode-descriptionForeground); }
    .controls { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 6px; }
    .controls button { min-width: 0; padding: 5px 6px; display: inline-flex; align-items: center; justify-content: center; gap: 4px; }
    .segmented { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 0; margin: 8px 0 4px; }
    .segmented button { min-width: 0; padding: 5px 6px; border-radius: 0; }
    .segmented button:first-child { border-radius: 4px 0 0 4px; }
    .segmented button:last-child { border-radius: 0 4px 4px 0; border-left-width: 0; }
    .segmented button[aria-checked="true"] { color: var(--vscode-button-foreground); background: var(--vscode-button-background); }
    .hint { font-size: .78em; margin: 2px 0 8px; }

    .card {
      border: 1px solid var(--vscode-editorWidget-border, var(--vscode-panel-border));
      border-radius: 6px;
      padding: 10px 12px;
      background: var(--vscode-editorWidget-background, transparent);
      margin-bottom: 10px;
      min-width: 0;
    }
    .full-btn { width: 100%; }
    .mini-heading { text-transform: uppercase; letter-spacing: .04em; font-size: .72em; color: var(--vscode-descriptionForeground); margin: 0 0 6px; }

    .overview-stats {
      display: flex; flex-direction: column; gap: 6px;
      padding: 8px 10px; margin-bottom: 10px; border-radius: 6px;
      border: 1px solid var(--vscode-editorWidget-border, var(--vscode-panel-border));
      background: var(--vscode-editorWidget-background, transparent);
    }
    .stat-chips { display: flex; flex-wrap: wrap; gap: 5px; }
    .stat-chip {
      font-size: .76em; font-family: var(--vscode-editor-font-family);
      padding: 2px 7px; border-radius: 10px;
      border: 1px solid var(--vscode-editorWidget-border, var(--vscode-panel-border));
      background: var(--vscode-sideBar-background, var(--vscode-editor-background));
    }
    .stat-chip.add { color: var(--vscode-gitDecoration-addedResourceForeground); border-color: currentColor; }
    .stat-chip.del { color: var(--vscode-gitDecoration-deletedResourceForeground); border-color: currentColor; }
    .diff-meter {
      display: flex; height: 5px; border-radius: 3px; overflow: hidden;
      background: var(--vscode-editorWidget-border, rgba(128, 128, 128, .25));
    }
    .diff-meter-add { background: var(--vscode-gitDecoration-addedResourceForeground, #2ea043); }
    .diff-meter-del { background: var(--vscode-gitDecoration-deletedResourceForeground, #f85149); }

    .goal-banner {
      display: flex; flex-wrap: wrap; align-items: flex-start; gap: 6px 8px;
      padding: 8px 10px; margin-bottom: 10px; border-radius: 6px;
      border-left: 3px solid var(--vscode-textLink-foreground);
      background: var(--vscode-editorWidget-background, rgba(128, 128, 128, .08));
    }
    .goal-tag {
      flex: none; font-size: .7em; font-weight: 600; text-transform: uppercase; letter-spacing: .04em;
      padding: 1px 6px; border-radius: 8px; margin-top: 2px;
      color: var(--vscode-textLink-foreground); border: 1px solid currentColor;
    }
    .goal-text { flex: 1 1 140px; min-width: 0; font-size: .9em; }

    .diagram-canvas {
      position: relative;
      overflow: hidden;
      padding: 12px 8px;
      border-radius: 6px;
      border: 1px dashed var(--vscode-editorWidget-border, var(--vscode-panel-border));
      background-image: radial-gradient(var(--vscode-editorWidget-border, rgba(128, 128, 128, .28)) 1px, transparent 1px);
      background-size: 14px 14px;
    }
    .diagram-edges { position: absolute; inset: 0; width: 100%; height: 100%; pointer-events: none; overflow: visible; }
    .diagram-edges path {
      fill: none;
      stroke: var(--vscode-textLink-foreground);
      stroke-width: 1.5;
      opacity: .72;
      transition: opacity .15s, stroke-width .15s;
    }
    .diagram-edges path.highlight { opacity: 1; stroke-width: 2.2; }
    .diagram-edges path.dimmed { opacity: .22; }
    .diagram-edges .edge-pill {
      fill: var(--vscode-sideBar-background, var(--vscode-editor-background));
      stroke: var(--vscode-editorWidget-border, var(--vscode-panel-border));
      stroke-width: 1;
    }
    .diagram-edges .edge-label {
      fill: var(--vscode-descriptionForeground);
      font-size: 10px;
      font-family: var(--vscode-font-family);
      text-anchor: middle;
      dominant-baseline: central;
    }
    .diagram-layers { position: relative; z-index: 1; display: flex; flex-direction: column; gap: 28px; }
    .diagram-layers.labeled { gap: 36px; }
    .diagram-layer { display: flex; flex-wrap: wrap; justify-content: center; gap: 10px; }
    .diagram-node {
      position: relative;
      flex: 1 1 116px;
      min-width: 0;
      max-width: 100%;
      text-align: left;
      padding: 7px 10px 7px 11px;
      border-radius: 6px;
      border: 1px solid var(--vscode-editorWidget-border, var(--vscode-panel-border));
      border-left-width: 3px;
      background: var(--vscode-sideBar-background, var(--vscode-editor-background));
      box-shadow: 0 1px 3px rgba(0, 0, 0, .12);
      transition: transform .12s ease-out, border-color .12s;
    }
    .diagram-node.linked { border-color: var(--vscode-textLink-foreground); }
    .diagram-node.linked:hover { transform: translateY(-1px); background: var(--vscode-list-hoverBackground); }
    .diagram-node.accent-0 { border-left-color: var(--vscode-charts-blue, var(--vscode-textLink-foreground)); }
    .diagram-node.accent-1 { border-left-color: var(--vscode-charts-purple, var(--vscode-symbolIcon-functionForeground, #b180d7)); }
    .diagram-node.accent-2 { border-left-color: var(--vscode-charts-green, var(--vscode-gitDecoration-addedResourceForeground, #3fb950)); }
    .diagram-node.accent-3 { border-left-color: var(--vscode-charts-orange, var(--vscode-editorWarning-foreground, #d29922)); }
    .diagram-node.active { outline: 2px solid var(--vscode-focusBorder); }
    .diagram-node-top { display: flex; align-items: center; justify-content: space-between; gap: 5px; }
    .diagram-node-label { display: block; min-width: 0; font-weight: 600; font-size: .85em; line-height: 1.3; overflow-wrap: anywhere; }
    .diagram-node-jump { flex: none; font-size: .78em; color: var(--vscode-textLink-foreground); opacity: .85; }
    .diagram-node-detail { display: block; font-size: .74em; color: var(--vscode-descriptionForeground); margin-top: 3px; line-height: 1.35; overflow-wrap: anywhere; }
    .diagram-node-role {
      display: inline-block; font-size: .66em; text-transform: uppercase; letter-spacing: .04em;
      padding: 0 5px; border-radius: 8px; margin-bottom: 3px;
      color: var(--vscode-descriptionForeground);
      border: 1px solid var(--vscode-editorWidget-border, var(--vscode-panel-border));
    }

    .chapter-roadmap { position: relative; display: flex; flex-direction: column; gap: 8px; padding-left: 10px; margin-top: 6px; }
    .chapter-roadmap::before {
      content: ""; position: absolute; left: 19px; top: 14px; bottom: 14px; width: 2px;
      background: var(--vscode-editorWidget-border, var(--vscode-panel-border));
    }
    .chapter-card {
      position: relative; display: flex; align-items: flex-start; gap: 9px;
      width: 100%; text-align: left; padding: 7px 9px; border-radius: 6px;
      background: var(--vscode-sideBar-background, var(--vscode-editor-background));
      border: 1px solid var(--vscode-editorWidget-border, var(--vscode-panel-border));
    }
    .chapter-card:hover { border-color: var(--vscode-textLink-foreground); background: var(--vscode-list-hoverBackground); }
    .chapter-num {
      position: relative; z-index: 1; flex: none;
      width: 20px; height: 20px; border-radius: 50%;
      display: inline-flex; align-items: center; justify-content: center;
      font-size: .74em; font-weight: 600; font-variant-numeric: tabular-nums;
      color: var(--vscode-button-foreground); background: var(--vscode-button-background);
      margin-top: 1px;
    }
    .chapter-body { flex: 1; min-width: 0; }
    .chapter-head { display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: 3px 6px; }
    .chapter-title { flex: 1 1 110px; min-width: 0; font-weight: 600; font-size: .88em; overflow-wrap: anywhere; }
    .chapter-excerpt {
      font-size: .78em; color: var(--vscode-descriptionForeground); margin-top: 2px;
      display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden;
    }
    .chapter-btn-meta { flex: 0 1 auto; max-width: 100%; font-size: .74em; color: var(--vscode-descriptionForeground); font-family: var(--vscode-editor-font-family); overflow-wrap: anywhere; }

    .takeaway-grid { display: flex; flex-direction: column; gap: 5px; }
    .takeaway-item {
      display: flex; align-items: flex-start; gap: 7px; font-size: .86em;
      padding: 6px 8px; border-radius: 5px;
      background: var(--vscode-sideBar-background, var(--vscode-editor-background));
      border: 1px solid var(--vscode-editorWidget-border, var(--vscode-panel-border));
    }
    .takeaway-item > span:last-child, .design-point > span:last-child { flex: 1; min-width: 0; overflow-wrap: anywhere; }
    .takeaway-dot { flex: none; color: var(--vscode-textLink-foreground); font-size: .8em; margin-top: 2px; }

    .design-points { display: flex; flex-direction: column; gap: 6px; }
    .design-point {
      display: flex; align-items: flex-start; gap: 7px; font-size: .86em;
      padding: 6px 8px; border-radius: 5px;
      border-left: 2px solid var(--vscode-editorInfo-foreground, var(--vscode-textLink-foreground));
      background: var(--vscode-sideBar-background, var(--vscode-editor-background));
    }
    .design-point-num {
      flex: none; font-size: .74em; font-weight: 600; font-variant-numeric: tabular-nums;
      color: var(--vscode-descriptionForeground); margin-top: 1px;
    }
    .design-more { margin-top: 8px; font-size: .84em; }
    .design-more > summary { cursor: pointer; color: var(--vscode-textLink-foreground); }
    .design-more > .rich-text { margin-top: 6px; padding-top: 6px; border-top: 1px solid var(--vscode-editorWidget-border, var(--vscode-panel-border)); }

    .chapter-list, .chapter-children { display: flex; flex-direction: column; gap: 4px; margin-top: 6px; }
    .chapter-btn {
      display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: 3px 8px;
      width: 100%; text-align: left; padding: 6px 8px; border-radius: 4px;
      background: none; border: 1px solid var(--vscode-editorWidget-border, var(--vscode-panel-border));
    }
    .chapter-btn > span:first-child { flex: 1 1 110px; min-width: 0; overflow-wrap: anywhere; }
    .chapter-btn:hover { background: var(--vscode-list-hoverBackground); }

    .breadcrumbs { display: flex; flex-wrap: wrap; align-items: center; gap: 4px; margin-bottom: 6px; font-size: .76em; color: var(--vscode-descriptionForeground); }
    .crumb-btn { border: 0; background: none; padding: 0; color: var(--vscode-textLink-foreground); font-size: inherit; text-align: left; overflow-wrap: anywhere; }
    .crumb-btn:hover { text-decoration: underline; background: none; }
    .step-bridge {
      display: flex; align-items: flex-start; gap: 6px;
      padding: 6px 8px; margin-bottom: 8px; border-radius: 5px; font-size: .82em;
      border-left: 2px solid var(--vscode-textLink-foreground);
      background: var(--vscode-sideBar-background, var(--vscode-editor-background));
    }
    .bridge-tag {
      flex: none; font-size: .82em; font-weight: 600;
      padding: 0 5px; border-radius: 8px; margin-top: 1px;
      color: var(--vscode-textLink-foreground); border: 1px solid currentColor;
    }
    .bridge-body { flex: 1; min-width: 0; color: var(--vscode-foreground); overflow-wrap: anywhere; }
    .next-preview {
      display: flex; flex-wrap: wrap; align-items: baseline; gap: 3px 6px; width: 100%; text-align: left;
      margin-top: 10px; padding: 6px 8px; border-radius: 5px; font-size: .82em;
      background: var(--vscode-sideBar-background, var(--vscode-editor-background));
      border: 1px solid var(--vscode-editorWidget-border, var(--vscode-panel-border));
    }
    .next-preview:hover { border-color: var(--vscode-textLink-foreground); background: var(--vscode-list-hoverBackground); }
    .next-preview-tag { flex: none; font-weight: 600; color: var(--vscode-textLink-foreground); white-space: nowrap; }
    .next-preview-title { flex: 1 1 110px; min-width: 0; overflow-wrap: anywhere; }
    .next-preview-meta { flex: 0 1 auto; max-width: 100%; font-size: .88em; color: var(--vscode-descriptionForeground); font-family: var(--vscode-editor-font-family); overflow-wrap: anywhere; }

    .card-top { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 5px 6px; margin-bottom: 6px; }
    .badge-group, .card-top-right { display: flex; flex-wrap: wrap; align-items: center; gap: 5px; min-width: 0; }
    .card-top-right { margin-left: auto; }
    .badge { flex: none; white-space: nowrap; font-size: .7em; letter-spacing: .04em; text-transform: uppercase; padding: 2px 6px; border-radius: 10px; border: 1px solid currentColor; }
    .badge.role { color: var(--vscode-textLink-foreground); }
    .badge.context { color: var(--vscode-editorInfo-foreground, var(--vscode-descriptionForeground)); }
    .badge.add { color: var(--vscode-gitDecoration-addedResourceForeground); }
    .badge.modify { color: var(--vscode-gitDecoration-modifiedResourceForeground); }
    .badge.delete { color: var(--vscode-gitDecoration-deletedResourceForeground); }
    .badge.rename { color: var(--vscode-gitDecoration-renamedResourceForeground); }
    .badge.delta-added { color: var(--vscode-gitDecoration-addedResourceForeground); }
    .badge.delta-updated { color: var(--vscode-editorWarning-foreground); }
    .row-tag.delta-added { color: var(--vscode-gitDecoration-addedResourceForeground); border-color: currentColor; }
    .row-tag.delta-updated { color: var(--vscode-editorWarning-foreground); border-color: currentColor; }
    .pill { flex: none; white-space: nowrap; font-size: .7em; letter-spacing: .04em; text-transform: uppercase; padding: 2px 7px; border-radius: 10px; color: var(--vscode-editorInfo-foreground, var(--vscode-descriptionForeground)); border: 1px solid currentColor; }

    .path {
      display: block; width: 100%; text-align: left; padding: 0; margin: 0 0 8px;
      border: 0; background: none; color: var(--vscode-textLink-foreground);
      font-family: var(--vscode-editor-font-family); font-size: .84em; overflow-wrap: anywhere;
    }
    .path:hover { text-decoration: underline; background: none; }

    .step-visual {
      margin: 0 0 10px;
      padding: 8px 9px;
      border-radius: 6px;
      border: 1px solid var(--vscode-editorWidget-border, var(--vscode-panel-border));
      background: var(--vscode-sideBar-background, var(--vscode-editor-background));
    }
    .visual-head { display: flex; align-items: center; gap: 6px; margin-bottom: 7px; }
    .visual-kind-tag {
      flex: none; font-size: .68em; font-weight: 600; text-transform: uppercase; letter-spacing: .04em;
      padding: 1px 6px; border-radius: 8px;
      color: var(--vscode-textLink-foreground); border: 1px solid currentColor;
    }
    .visual-title { font-size: .82em; font-weight: 600; overflow-wrap: anywhere; }
    .visual-now-tag {
      flex: none; font-size: .68em; font-weight: 600; padding: 0 5px; border-radius: 8px;
      color: var(--vscode-button-foreground); background: var(--vscode-button-background);
    }

    .vis-pipeline { display: flex; flex-direction: column; align-items: stretch; gap: 0; }
    .vis-stage {
      display: flex; align-items: flex-start; gap: 7px; padding: 6px 8px; border-radius: 5px;
      border: 1px solid var(--vscode-editorWidget-border, var(--vscode-panel-border));
      background: var(--vscode-editorWidget-background, transparent);
    }
    .vis-stage.active {
      border-color: var(--vscode-textLink-foreground);
      border-left-width: 3px;
      background: var(--vscode-list-hoverBackground, rgba(128, 128, 128, .12));
    }
    .vis-stage-num {
      flex: none; width: 17px; height: 17px; border-radius: 50%; margin-top: 1px;
      display: inline-flex; align-items: center; justify-content: center;
      font-size: .72em; font-weight: 600; font-variant-numeric: tabular-nums;
      color: var(--vscode-descriptionForeground);
      border: 1px solid var(--vscode-editorWidget-border, var(--vscode-panel-border));
    }
    .vis-stage.active .vis-stage-num {
      color: var(--vscode-button-foreground); background: var(--vscode-button-background); border-color: transparent;
    }
    .vis-stage-body { flex: 1; min-width: 0; }
    .vis-stage-top { display: flex; align-items: center; justify-content: space-between; gap: 6px; }
    .vis-stage-label { font-size: .84em; font-weight: 600; overflow-wrap: anywhere; }
    .vis-stage-detail { font-size: .76em; color: var(--vscode-descriptionForeground); margin-top: 2px; line-height: 1.35; overflow-wrap: anywhere; }
    .vis-connector {
      display: flex; align-items: center; justify-content: center; gap: 5px;
      padding: 2px 0; font-size: .74em; color: var(--vscode-descriptionForeground);
    }
    .vis-connector-arrow { color: var(--vscode-textLink-foreground); font-weight: 600; }
    .vis-edge-pill {
      padding: 0 6px; border-radius: 8px;
      border: 1px solid var(--vscode-editorWidget-border, var(--vscode-panel-border));
      background: var(--vscode-editorWidget-background, transparent);
    }

    .vis-decision {
      display: flex; align-items: center; gap: 6px; padding: 6px 8px; border-radius: 5px;
      font-size: .84em; font-weight: 600; margin-bottom: 6px;
      border: 1px solid var(--vscode-textLink-foreground);
      background: var(--vscode-editorWidget-background, transparent);
    }
    .vis-decision-mark { color: var(--vscode-textLink-foreground); flex: none; }
    .vis-branches { display: flex; flex-direction: column; gap: 5px; padding-left: 10px; border-left: 2px solid var(--vscode-editorWidget-border, var(--vscode-panel-border)); }
    .vis-branch {
      padding: 5px 8px; border-radius: 5px; font-size: .82em;
      border: 1px solid var(--vscode-editorWidget-border, var(--vscode-panel-border));
      border-left-width: 3px;
      background: var(--vscode-editorWidget-background, transparent);
    }
    .vis-branch.tone-ok { border-left-color: var(--vscode-gitDecoration-addedResourceForeground, #2ea043); }
    .vis-branch.tone-warn { border-left-color: var(--vscode-editorWarning-foreground, #d29922); }
    .vis-branch.tone-error { border-left-color: var(--vscode-editorError-foreground, #f85149); }
    .vis-branch.active { border-color: var(--vscode-textLink-foreground); background: var(--vscode-list-hoverBackground, rgba(128, 128, 128, .12)); }
    .vis-branch-top { display: flex; align-items: center; justify-content: space-between; gap: 6px; margin-bottom: 2px; }
    .vis-branch-when { font-weight: 600; font-family: var(--vscode-editor-font-family); font-size: .92em; overflow-wrap: anywhere; }
    .vis-branch-outcome { color: var(--vscode-descriptionForeground); line-height: 1.35; overflow-wrap: anywhere; }

    .vis-layout-bar { display: flex; flex-wrap: wrap; gap: 4px; }
    .vis-layout-stack { display: flex; flex-direction: column; gap: 4px; }
    .vis-block {
      min-width: 72px; padding: 6px 7px; border-radius: 5px;
      border: 1px solid var(--vscode-editorWidget-border, var(--vscode-panel-border));
      border-top-width: 3px;
      border-top-color: var(--vscode-charts-blue, var(--vscode-textLink-foreground));
      background: var(--vscode-editorWidget-background, transparent);
    }
    .vis-block.accent-1 { border-top-color: var(--vscode-charts-purple, #b180d7); }
    .vis-block.accent-2 { border-top-color: var(--vscode-charts-green, #3fb950); }
    .vis-block.accent-3 { border-top-color: var(--vscode-charts-orange, #d29922); }
    .vis-block.active {
      border-color: var(--vscode-textLink-foreground);
      background: var(--vscode-list-hoverBackground, rgba(128, 128, 128, .12));
    }
    .vis-block-top { display: flex; align-items: center; justify-content: space-between; gap: 4px; }
    .vis-block-label { font-size: .82em; font-weight: 600; overflow-wrap: anywhere; }
    .vis-block-detail { font-size: .74em; color: var(--vscode-descriptionForeground); margin-top: 2px; line-height: 1.3; overflow-wrap: anywhere; }

    .vis-seq-actors { display: grid; gap: 6px; margin-bottom: 6px; }
    .vis-seq-actor {
      text-align: center; font-size: .78em; font-weight: 600; padding: 4px 5px; border-radius: 5px;
      border: 1px solid var(--vscode-editorWidget-border, var(--vscode-panel-border));
      background: var(--vscode-editorWidget-background, transparent);
      overflow-wrap: anywhere;
    }
    .vis-seq-rows { position: relative; display: flex; flex-direction: column; gap: 6px; padding: 4px 0; }
    .vis-seq-guides { position: absolute; inset: 0; display: grid; pointer-events: none; }
    .vis-seq-guide { position: relative; }
    .vis-seq-guide::before {
      content: ""; position: absolute; top: 0; bottom: 0; left: 50%;
      border-left: 1px dashed var(--vscode-editorWidget-border, var(--vscode-panel-border));
      opacity: .7;
    }
    .vis-seq-row { position: relative; z-index: 1; padding: 2px 0; border-radius: 4px; }
    .vis-seq-row.active { background: var(--vscode-list-hoverBackground, rgba(128, 128, 128, .12)); }
    .vis-seq-label {
      display: flex; align-items: center; justify-content: center; gap: 4px;
      font-size: .76em; padding: 0 4px; text-align: center; overflow-wrap: anywhere;
    }
    .vis-seq-async { font-size: .84em; padding: 0 4px; border-radius: 6px; border: 1px solid var(--vscode-editorWidget-border, var(--vscode-panel-border)); color: var(--vscode-descriptionForeground); }
    .vis-seq-arrow { display: block; width: 100%; height: 14px; overflow: visible; }

    .rich-text { min-width: 0; overflow-wrap: anywhere; }
    .rich-text p { margin: 0 0 6px; }
    .rich-text p:last-child { margin-bottom: 0; }
    .rich-text ul { margin: 4px 0 6px; padding-left: 16px; }
    .rich-text li { margin-bottom: 3px; }
    .rich-text code {
      font-family: var(--vscode-editor-font-family);
      font-size: .9em;
      padding: 1px 4px;
      border-radius: 3px;
      overflow-wrap: anywhere;
      background: var(--vscode-textCodeBlock-background, rgba(128, 128, 128, .15));
    }
    .cite-link {
      border: 0; background: var(--vscode-textCodeBlock-background, rgba(128, 128, 128, .15));
      color: var(--vscode-textLink-foreground);
      font-family: var(--vscode-editor-font-family);
      font-size: .88em;
      padding: 0 4px;
      border-radius: 3px;
      text-align: left;
      overflow-wrap: anywhere;
    }
    .cite-link:hover { text-decoration: underline; }

    .inline-diff-box { margin-top: 8px; font-size: .84em; }
    .inline-diff-box > summary { cursor: pointer; color: var(--vscode-descriptionForeground); }
    .inline-diff-lines {
      margin: 6px 0 0; padding: 6px; border-radius: 4px; overflow-x: auto;
      font-family: var(--vscode-editor-font-family); font-size: .86em;
      background: var(--vscode-textCodeBlock-background, rgba(128, 128, 128, .1));
    }
    .diff-line { display: block; white-space: pre; padding: 0 4px; }
    .diff-line.add { background: var(--vscode-diffEditor-insertedLineBackground, rgba(40, 167, 69, .18)); }
    .diff-line.remove { background: var(--vscode-diffEditor-removedLineBackground, rgba(220, 53, 69, .18)); }

    .card-actions { margin-top: 10px; display: flex; flex-wrap: wrap; gap: 6px; }
    .card-actions > button { flex: 0 1 auto; }
    .card-actions:empty { margin: 0; }
    .flow-after { font-size: .8em; margin-top: 8px; overflow-wrap: anywhere; }

    .qa-box {
      border: 1px solid var(--vscode-editorWidget-border, var(--vscode-panel-border));
      border-radius: 6px;
      padding: 9px 10px;
      margin-bottom: 12px;
      background: var(--vscode-editorWidget-background, transparent);
      min-width: 0;
    }
    .qa-header { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 6px; margin-bottom: 6px; }
    .qa-messages { display: flex; flex-direction: column; gap: 8px; margin-bottom: 8px; }
    .qa-msg { padding: 7px 9px; border-radius: 5px; font-size: .92em; border: 1px solid var(--vscode-editorWidget-border, var(--vscode-panel-border)); min-width: 0; }
    .qa-msg.user { background: var(--vscode-list-hoverBackground, rgba(128, 128, 128, .1)); }
    .qa-msg.pinned { border-color: var(--vscode-textLink-foreground); }
    .qa-msg-top { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 4px 6px; font-size: .76em; color: var(--vscode-descriptionForeground); margin-bottom: 4px; }
    .qa-chips { display: flex; flex-wrap: wrap; gap: 5px; margin-bottom: 7px; }
    .qa-chip { font-size: .78em; padding: 3px 8px; border-radius: 12px; text-align: left; }
    .qa-form { display: flex; gap: 6px; align-items: flex-end; }
    .qa-form button { flex: none; white-space: nowrap; }
    .qa-input {
      flex: 1 1 0; min-width: 0; font: inherit; padding: 5px 8px; border-radius: 4px; resize: vertical; min-height: 32px;
      color: var(--vscode-input-foreground); background: var(--vscode-input-background);
      border: 1px solid var(--vscode-input-border, var(--vscode-editorWidget-border));
    }
    .qa-status { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 8px; font-size: .82em; margin-top: 6px; color: var(--vscode-descriptionForeground); }

    .fold-block { margin: 0 0 10px; font-size: .9em; }
    .fold-block > summary { cursor: pointer; color: var(--vscode-descriptionForeground); font-size: .84em; padding: 4px 0; }
    .meta-list { margin: 4px 0 0; padding-left: 16px; font-size: .86em; }
    .meta-list li { margin-bottom: 3px; overflow-wrap: anywhere; }
    .remaining-files { display: flex; flex-direction: column; gap: 3px; margin-top: 4px; }
    .remaining-file-btn {
      display: flex; align-items: baseline; justify-content: space-between; gap: 8px; width: 100%; text-align: left;
      padding: 4px 6px; border: 0; background: none; font-family: var(--vscode-editor-font-family); font-size: .82em;
      color: var(--vscode-textLink-foreground);
    }
    .remaining-file-btn > span:first-child { flex: 1; min-width: 0; overflow-wrap: anywhere; }
    .remaining-file-btn > span:last-child { flex: none; white-space: nowrap; }
    .remaining-file-btn:hover { background: var(--vscode-list-hoverBackground); }

    .section-title { margin: 12px 0 6px; text-transform: uppercase; letter-spacing: .05em; font-size: .74em; color: var(--vscode-descriptionForeground); }
    .group-path { font-family: var(--vscode-editor-font-family); font-size: .78em; color: var(--vscode-descriptionForeground); margin: 8px 0 3px; overflow-wrap: anywhere; }
    .row {
      display: grid; grid-template-columns: auto 1fr; gap: 8px; align-items: baseline;
      width: 100%; text-align: left; border: 0; border-radius: 4px; background: none;
      padding: 5px 8px; margin-bottom: 1px;
    }
    .row:hover { background: var(--vscode-list-hoverBackground); }
    .row[aria-current="true"] { background: var(--vscode-list-activeSelectionBackground); color: var(--vscode-list-activeSelectionForeground); }
    .row .index { font-variant-numeric: tabular-nums; font-size: .78em; opacity: .7; }
    .row .label { overflow-wrap: anywhere; }
    .node-row > .row { flex: 1; min-width: 0; margin-bottom: 0; }
    .dot {
      display: inline-block; width: 6px; height: 6px; padding: 0; border: 0;
      border-radius: 50%; margin-right: 6px; vertical-align: middle;
      background: currentColor;
    }
    .row-tag { margin-left: 5px; font-size: .74em; opacity: .82; }
    .row-tag.question { color: var(--vscode-editorWarning-foreground); font-weight: 600; }

    .overview { margin: 0 0 12px; font-size: .92em; }
    .overview > summary {
      cursor: pointer; list-style: none; padding: 5px 0;
      font-size: .74em; text-transform: uppercase; letter-spacing: .05em;
      color: var(--vscode-descriptionForeground);
    }
    .overview > summary::-webkit-details-marker { display: none; }
    .overview > summary::before { content: "▸"; display: inline-block; width: 12px; transition: transform .12s; }
    .overview[open] > summary::before { transform: rotate(90deg); }
    .overview > summary:focus-visible { outline: 1px solid var(--vscode-focusBorder); }
    .overview #summary { white-space: pre-wrap; margin: 2px 0 4px; }

    .graph { position: relative; padding: 2px 0; }
    .graph-edges { position: absolute; inset: 0; width: 100%; height: 100%; pointer-events: none; }
    .graph-edges path { fill: none; stroke: var(--vscode-editorWidget-border, var(--vscode-panel-border)); stroke-width: 1.2; }
    .graph-edges path.active { stroke: var(--vscode-focusBorder); stroke-width: 1.6; }
    .graph-edges circle { fill: var(--vscode-sideBar-background, var(--vscode-editor-background)); stroke: var(--vscode-descriptionForeground); stroke-width: 1.2; }
    .graph-edges circle.active { stroke: var(--vscode-focusBorder); stroke-width: 2; }
    .node-row { display: flex; align-items: flex-start; min-width: 0; max-width: 100%; margin-bottom: 1px; }
    .twisty {
      flex: none; width: 20px; padding: 3px 0; border: 0; background: none;
      color: var(--vscode-icon-foreground, var(--vscode-foreground)); line-height: 1.5;
    }
    .twisty:disabled { opacity: 0; cursor: default; }
    .twisty:hover:not(:disabled) { background: none; color: var(--vscode-textLink-foreground); }
    .twisty:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: -1px; }
    .chevron { display: inline-block; transition: transform .12s ease-out; }
    .twisty[aria-expanded="true"] .chevron { transform: rotate(90deg); }
    .node {
      display: grid; grid-template-columns: auto 1fr; gap: 8px; align-items: baseline;
      flex: 1; min-width: 0; text-align: left; border: 0; border-radius: 4px;
      background: none; padding: 4px 8px;
    }
    .node:hover { background: var(--vscode-list-hoverBackground); }
    .child-count {
      margin-left: 6px; padding: 0 5px; border-radius: 8px; font-size: .72em;
      color: var(--vscode-badge-foreground); background: var(--vscode-badge-background);
    }
    .node[aria-current="true"] {
      background: var(--vscode-list-activeSelectionBackground);
      color: var(--vscode-list-activeSelectionForeground);
    }
    .node .index { font-variant-numeric: tabular-nums; font-size: .78em; opacity: .7; }
    .node .label { overflow-wrap: anywhere; }

    .notice { border-left: 3px solid var(--vscode-editorWarning-foreground); padding: 6px 0 6px 8px; margin: 8px 0; font-size: .86em; }
    .notice.error { border-left-color: var(--vscode-editorError-foreground); }
    .notice ul { margin: 4px 0 0; padding-left: 16px; }
    .notice code { font-family: var(--vscode-editor-font-family); }
    .onboarding { padding-top: 8px; }
    .steps-help { padding-left: 18px; margin: 10px 0 14px; }
    .steps-help li { margin-bottom: 5px; }
    .onboarding-actions { display: flex; flex-wrap: wrap; gap: 8px; }
    .footer { margin-top: 16px; padding-top: 10px; border-top: 1px solid var(--vscode-editorWidget-border, var(--vscode-panel-border)); }
    .field { display: block; font-size: .74em; text-transform: uppercase; letter-spacing: .05em; color: var(--vscode-descriptionForeground); margin-bottom: 4px; }
    select {
      width: 100%; max-width: 100%; min-width: 0; font: inherit; padding: 4px 6px; border-radius: 4px;
      color: var(--vscode-dropdown-foreground); background: var(--vscode-dropdown-background);
      border: 1px solid var(--vscode-dropdown-border, transparent);
    }
    .footer-actions { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 8px; }
    .footer-actions button { flex: 1 1 auto; padding: 5px 8px; }
  `;
}

function script(): string {
  return `
    const vscodeApi = acquireVsCodeApi();
    const byId = (id) => document.getElementById(id);
    let state;
    let draftByTarget = {};
    let jumpedToCitation = false;
    let elapsedTimer = null;
    let activeDiagram = null;

    const send = (type, extra) => vscodeApi.postMessage(Object.assign({ type: type }, extra || {}));
    byId('explain-branch').addEventListener('click', () => send('explainBranch'));
    byId('explain-commits').addEventListener('click', () => send('explainCommits'));
    byId('choose-base').addEventListener('click', () => send('explainBranchWithBase'));
    byId('topic-form').addEventListener('submit', (event) => {
      event.preventDefault();
      const input = byId('topic-input');
      const topic = input.value.trim();
      if (!topic) return;
      input.value = '';
      send('explainTopic', { topic: topic });
    });
    byId('explain-new-commits').addEventListener('click', () => send('explainNewCommits'));
    byId('update-walkthrough').addEventListener('click', () => send('updateWalkthrough'));
    byId('cancel-generation').addEventListener('click', () => send('cancelGeneration'));
    byId('agent-select').addEventListener('change', (event) => {
      send('setPreferredAgent', { agent: event.target.value });
    });
    byId('effort-select').addEventListener('change', (event) => {
      send('setReasoningEffort', { effort: event.target.value });
    });
    byId('language-select').addEventListener('change', (event) => {
      send('setLanguage', { language: event.target.value });
    });
    byId('tab-overview').addEventListener('click', () => send('showOverview'));
    byId('tab-step').addEventListener('click', () => send('startReading'));
    byId('start-reading').addEventListener('click', () => send('startReading'));
    byId('next').addEventListener('click', () => { jumpedToCitation = false; send('next'); });
    byId('next-preview').addEventListener('click', () => { jumpedToCitation = false; send('next'); });
    byId('previous').addEventListener('click', () => { jumpedToCitation = false; send('previous'); });
    byId('refresh').addEventListener('click', () => send('refresh'));
    byId('setup').addEventListener('click', () => send('setup'));
    byId('setup-primary').addEventListener('click', () => send('setup'));
    byId('setup-banner-action').addEventListener('click', () => send('setup'));
    byId('delete').addEventListener('click', () => send('delete'));
    byId('copy-summary').addEventListener('click', () => send('copySummary'));
    byId('diff').addEventListener('click', () => send('showDiff'));
    byId('return-step').addEventListener('click', () => { jumpedToCitation = false; send('returnToStep'); });
    byId('mode-file').addEventListener('click', () => send('setMode', { mode: 'file' }));
    byId('mode-graph').addEventListener('click', () => send('setMode', { mode: 'graph' }));
    byId('flag-step').addEventListener('click', () => {
      if (state && state.step) send('toggleFlag', { targetId: state.step.id });
    });
    byId('enter-chapter').addEventListener('click', () => {
      if (state && state.chapterChildren && state.chapterChildren.length > 0) {
        send('selectStep', { stepId: state.chapterChildren[0].id });
      }
    });
    window.addEventListener('resize', () => {
      if (!state) return;
      if (state.panel === 'step' && state.mode === 'graph') drawEdges();
      if (state.panel === 'overview') drawDiagramEdges();
    });
    byId('path').addEventListener('click', () => {
      if (state && state.step) send('selectStep', { stepId: state.step.id });
    });
    byId('sessions').addEventListener('change', (event) => {
      jumpedToCitation = false;
      send('select', { sessionId: event.target.value });
    });

    window.addEventListener('message', (event) => {
      if (!event.data || event.data.type !== 'state') return;
      state = event.data.state;
      render();
    });

    function text(id, value) { byId(id).textContent = value === undefined || value === null ? '' : value; }
    function format(template) {
      const values = Array.prototype.slice.call(arguments, 1);
      return template.replace(/{(\\d+)}/g, (match, index) => {
        const value = values[Number(index)];
        return value === undefined ? match : String(value);
      });
    }

    /** Renders plain text with safe lightweight Markdown and clickable path:line citations. */
    function renderRichText(container, value) {
      const raw = String(value || '');
      const blocks = raw.split(/\\n\\s*\\n/);
      const children = [];
      blocks.forEach((block) => {
        const lines = block.split('\\n').filter((line) => line.length > 0);
        if (lines.length === 0) return;
        const allBullets = lines.every((line) => /^\\s*[-*]\\s+/.test(line));
        if (allBullets) {
          const ul = document.createElement('ul');
          lines.forEach((line) => {
            const li = document.createElement('li');
            appendInlineRich(li, line.replace(/^\\s*[-*]\\s+/, ''));
            ul.appendChild(li);
          });
          children.push(ul);
        } else {
          const p = document.createElement('p');
          lines.forEach((line, idx) => {
            if (idx > 0) p.appendChild(document.createElement('br'));
            appendInlineRich(p, line);
          });
          children.push(p);
        }
      });
      container.replaceChildren.apply(container, children);
    }

    function appendInlineRich(parent, line) {
      const tokenRe = /(\`[^\`]+\`|\\*\\*[^*]+\\*\\*)/g;
      let last = 0;
      let match;
      while ((match = tokenRe.exec(line)) !== null) {
        if (match.index > last) appendCitations(parent, line.slice(last, match.index));
        const token = match[0];
        if (token.startsWith('\`')) {
          const inner = token.slice(1, -1);
          const cite = parseCitation(inner);
          if (cite) {
            parent.appendChild(citationButton(inner, cite));
          } else {
            const code = document.createElement('code');
            code.textContent = inner;
            parent.appendChild(code);
          }
        } else if (token.startsWith('**')) {
          const strong = document.createElement('strong');
          strong.textContent = token.slice(2, -2);
          parent.appendChild(strong);
        }
        last = tokenRe.lastIndex;
      }
      if (last < line.length) appendCitations(parent, line.slice(last));
    }

    function parseCitation(textValue) {
      const m = /^([A-Za-z0-9._-]+(?:\\/[A-Za-z0-9._-]+)+\\.[A-Za-z0-9]+):(\\d+)(?:-(\\d+))?$/.exec(textValue.trim());
      if (!m) return null;
      return {
        path: m[1],
        startLine: Number(m[2]),
        endLine: m[3] ? Number(m[3]) : undefined,
      };
    }

    function appendCitations(parent, chunk) {
      const citeRe = /\\b([A-Za-z0-9._-]+(?:\\/[A-Za-z0-9._-]+)+\\.[A-Za-z0-9]+):(\\d+)(?:-(\\d+))?\\b/g;
      let last = 0;
      let match;
      while ((match = citeRe.exec(chunk)) !== null) {
        if (match.index > last) parent.appendChild(document.createTextNode(chunk.slice(last, match.index)));
        parent.appendChild(citationButton(match[0], {
          path: match[1],
          startLine: Number(match[2]),
          endLine: match[3] ? Number(match[3]) : undefined,
        }));
        last = citeRe.lastIndex;
      }
      if (last < chunk.length) parent.appendChild(document.createTextNode(chunk.slice(last)));
    }

    function citationButton(label, cite) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'cite-link';
      btn.textContent = label;
      btn.addEventListener('click', () => {
        jumpedToCitation = true;
        send('openFile', cite);
        if (byId('return-step')) byId('return-step').hidden = false;
      });
      return btn;
    }

    function render() {
      renderSetupBanner();
      renderBranchBar();
      const hasSession = Boolean(state.activeSessionId && state.stepCount > 0);
      byId('empty').hidden = hasSession;
      byId('content').hidden = !hasSession;
      renderSessions();
      if (!hasSession) return;

      text('title', state.title);
      renderRichText(byId('summary'), state.summary);
      const kindPill = byId('kind-pill');
      if (state.kind === 'branch') {
        kindPill.hidden = false;
        text('kind-pill', MESSAGES.branchLabel);
      } else if (state.kind === 'explanation') {
        kindPill.hidden = false;
        text('kind-pill', MESSAGES.explanationLabel);
      } else {
        kindPill.hidden = true;
      }

      const scopeMeta = byId('scope-meta');
      if (state.branchScope) {
        const s = state.branchScope;
        scopeMeta.hidden = false;
        scopeMeta.textContent = s.branch + ' \u2190 ' + formatRefLabel(s.baseRef) +
          '  \u00b7  ' + s.commits.length + ' commits  \u00b7  ' +
          s.changedFileCount + ' files  (+' + s.additions + '/-' + s.deletions + ')';
      } else {
        scopeMeta.hidden = true;
      }

      renderUpdateBanner();

      const isOverview = state.panel === 'overview';
      byId('tab-overview').setAttribute('aria-selected', String(isOverview));
      byId('tab-step').setAttribute('aria-selected', String(!isOverview));
      text('tab-step', MESSAGES.stepsTab + ' (' + state.stepNumber + '/' + state.stepCount + ')');
      byId('overview-panel').hidden = !isOverview;
      byId('step-panel').hidden = isOverview;

      if (isOverview) {
        renderOverviewPanel();
      } else {
        renderStepPanel();
      }
      renderNotices();
    }

    function renderSetupBanner() {
      const banner = byId('setup-banner');
      const status = state.setupStatus;
      const explainBtn = byId('explain-branch');
      const emptySetupBtn = byId('setup-primary');
      if (!status) {
        banner.hidden = true;
        explainBtn.className = 'primary';
        if (emptySetupBtn) emptySetupBtn.hidden = false;
        return;
      }

      const available = state.availableAgents || [];
      const preferred = state.preferredAgent || 'auto';
      const selectedId = preferred === 'auto' ? (available[0] && available[0].id) : preferred;
      const unconfigured = status.unconfiguredAgents || [];
      const selectedUnconfigured = Boolean(
        status.installed && selectedId && unconfigured.indexOf(selectedId) >= 0
      );

      if (!status.installed) {
        banner.hidden = false;
        banner.className = 'setup-banner';
        text('setup-banner-tag', MESSAGES.setupBannerStepTag);
        text('setup-banner-title', MESSAGES.setupBannerTitle);
        const names = (unconfigured.length > 0 ? unconfigured : available.map((a) => a.id))
          .map((id) => agentLabel(id));
        text(
          'setup-banner-body',
          names.length > 0
            ? format(MESSAGES.setupBannerDetected, names.join(', '))
            : MESSAGES.setupBannerNoAgents
        );
        text('setup-banner-action', MESSAGES.setupBannerAction);
        explainBtn.className = '';
        if (emptySetupBtn) emptySetupBtn.hidden = true;
        return;
      }

      if (selectedUnconfigured) {
        const label = agentLabel(selectedId);
        banner.hidden = false;
        banner.className = 'setup-banner partial';
        text('setup-banner-tag', MESSAGES.setupAgentNeedsTag);
        text('setup-banner-title', format(MESSAGES.setupAgentNeedsTitle, label));
        text('setup-banner-body', format(MESSAGES.setupAgentNeedsBody, label));
        text('setup-banner-action', format(MESSAGES.setupAgentNeedsAction, label));
        explainBtn.className = 'primary';
        if (emptySetupBtn) emptySetupBtn.hidden = false;
        return;
      }

      banner.hidden = true;
      explainBtn.className = 'primary';
      if (emptySetupBtn) emptySetupBtn.hidden = false;
    }

    function renderBranchBar() {
      const info = state.branchInfo || { isGitRepo: false, baseCandidates: [], dirtyFileCount: 0 };
      const gen = state.generation || { running: false };
      if (info.isGitRepo) {
        const base = info.defaultBaseRef ? (' vs ' + info.defaultBaseRef) : '';
        text('branch-pill', '\u2387 ' + (info.branch || 'HEAD') + base);
      } else {
        text('branch-pill', MESSAGES.noGitRepo);
      }
      const dirty = byId('branch-dirty');
      if (info.isGitRepo && info.dirtyFileCount > 0) {
        dirty.hidden = false;
        dirty.textContent = format(MESSAGES.dirtyFiles, info.dirtyFileCount);
      } else {
        dirty.hidden = true;
      }
      const running = Boolean(gen.running);
      byId('explain-branch').disabled = running || !info.isGitRepo;
      byId('explain-commits').disabled = running || !info.isGitRepo;
      byId('choose-base').disabled = running || !info.isGitRepo;
      byId('topic-input').disabled = running;
      byId('explain-topic').disabled = running;
      renderTopicPresets(running);
      renderAgentSelector(running);
      renderEffortSelector(running);
      renderLanguageSelector();
      byId('generation-box').hidden = !gen.running;
      if (gen.running) {
        text('generation-stage', gen.stage || MESSAGES.generatingTitle);
        text('generation-elapsed', formatElapsed(gen.startedAt));
        const metaParts = [];
        if (gen.agent) metaParts.push(agentLabel(gen.agent));
        if (gen.effort && gen.effort !== 'default') {
          metaParts.push(MESSAGES.effortLabel + ': ' + (MESSAGES.efforts[gen.effort] || gen.effort));
        }
        if (gen.filesRead > 0) metaParts.push(format(MESSAGES.generatingMetaFiles, gen.filesRead));
        if (gen.turns > 0) metaParts.push(format(MESSAGES.generatingMetaTurns, gen.turns));
        const metaEl = byId('generation-meta');
        metaEl.hidden = metaParts.length === 0;
        metaEl.textContent = metaParts.join(' \u00b7 ');
        const logEl = byId('generation-log');
        const events = gen.recentEvents || [];
        logEl.hidden = events.length === 0;
        logEl.replaceChildren.apply(logEl, events.map((entry, idx) => {
          const li = document.createElement('li');
          const isLast = idx === events.length - 1;
          li.className = isLast ? 'current' : '';
          li.textContent = (isLast ? '\u25b8 ' : '\u2713 ') + entry;
          return li;
        }));
      }
      syncElapsedTimer();
      const errBox = byId('generation-error');
      errBox.hidden = !gen.error;
      if (gen.error) errBox.textContent = gen.error;
    }

    function agentLabel(id) {
      const match = (state.availableAgents || []).filter((entry) => entry.id === id)[0];
      return match ? match.label : id;
    }

    function formatElapsed(startedAt) {
      if (!startedAt) return '';
      const totalSeconds = Math.max(0, Math.floor((Date.now() - startedAt) / 1000));
      const minutes = Math.floor(totalSeconds / 60);
      const seconds = totalSeconds % 60;
      return minutes + ':' + (seconds < 10 ? '0' : '') + seconds;
    }

    function syncElapsedTimer() {
      const active = Boolean(
        (state && state.generation && state.generation.running) ||
        (state && state.ask && state.ask.running)
      );
      if (active && !elapsedTimer) {
        elapsedTimer = setInterval(updateElapsedLabels, 1000);
      } else if (!active && elapsedTimer) {
        clearInterval(elapsedTimer);
        elapsedTimer = null;
      }
    }

    function updateElapsedLabels() {
      if (!state) return;
      if (state.generation && state.generation.running) {
        text('generation-elapsed', formatElapsed(state.generation.startedAt));
      }
      if (state.ask && state.ask.running) {
        const qaTime = document.querySelector('.qa-elapsed');
        if (qaTime) qaTime.textContent = formatElapsed(state.ask.startedAt);
      }
    }

    function renderTopicPresets(disabled) {
      const container = byId('topic-presets');
      const presets = MESSAGES.topicPresets || [];
      container.hidden = presets.length === 0;
      container.replaceChildren.apply(container, presets.map((preset) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'topic-preset';
        btn.disabled = disabled;
        btn.textContent = preset.label;
        btn.title = preset.prompt;
        btn.addEventListener('click', () => {
          send('explainTopic', { topic: preset.prompt });
        });
        return btn;
      }));
    }

    function renderAgentSelector(disabled) {
      const select = byId('agent-select');
      const available = state.availableAgents || [];
      const preferred = state.preferredAgent || 'auto';
      const options = [];
      const autoOpt = document.createElement('option');
      autoOpt.value = 'auto';
      autoOpt.textContent = available.length > 0
        ? format(MESSAGES.agentAuto, available[0].label)
        : MESSAGES.agentAutoNone;
      options.push(autoOpt);
      available.forEach((entry) => {
        const opt = document.createElement('option');
        opt.value = entry.id;
        opt.textContent = entry.label;
        options.push(opt);
      });
      if (preferred !== 'auto' && !available.some((entry) => entry.id === preferred)) {
        const missingOpt = document.createElement('option');
        missingOpt.value = preferred;
        missingOpt.textContent = format(MESSAGES.agentMissingSuffix, preferred);
        options.push(missingOpt);
      }
      select.replaceChildren.apply(select, options);
      select.value = preferred;
      select.disabled = disabled;
    }

    function renderEffortSelector(disabled) {
      const select = byId('effort-select');
      const current = state.reasoningEffort || 'default';
      const levels = ['default', 'low', 'medium', 'high', 'xhigh', 'max'];
      select.replaceChildren.apply(select, levels.map((level) => {
        const opt = document.createElement('option');
        opt.value = level;
        opt.textContent = (MESSAGES.efforts && MESSAGES.efforts[level]) || level;
        return opt;
      }));
      select.value = current;
      select.disabled = disabled;
    }

    function renderLanguageSelector() {
      const select = byId('language-select');
      const current = state.languagePreference || 'auto';
      const langs = ['auto', 'zh-CN', 'en'];
      select.replaceChildren.apply(select, langs.map((code) => {
        const opt = document.createElement('option');
        opt.value = code;
        opt.textContent = (MESSAGES.languages && MESSAGES.languages[code]) || code;
        return opt;
      }));
      select.value = current;
    }

    function shortSha(sha) {
      return String(sha || '').slice(0, 7);
    }

    function formatRefLabel(ref) {
      const value = String(ref || '');
      if (/^[0-9a-f]{40}(~\\d+)?$/i.test(value)) {
        return value.slice(0, 7) + value.slice(40);
      }
      return value;
    }

    function renderUpdateBanner() {
      const banner = byId('update-banner');
      const avail = state.updateAvailable;
      const running = Boolean(state.generation && state.generation.running);
      if (!avail || running) {
        banner.hidden = true;
        return;
      }
      banner.hidden = false;
      const headShort = shortSha(avail.currentHeadCommit);
      text(
        'update-banner-text',
        avail.rebased
          ? format(MESSAGES.updateAvailableRebased, headShort)
          : format(MESSAGES.updateAvailableNotice, avail.newCommitCount, headShort)
      );
      byId('explain-new-commits').disabled = running;
      byId('update-walkthrough').disabled = running;
    }

    function renderUpdateSummaryCard() {
      const card = byId('update-summary-card');
      const upd = state.update;
      if (!upd) {
        card.hidden = true;
        return;
      }
      card.hidden = false;
      text('update-summary-heading', format(MESSAGES.updateSummaryHeading, upd.revision));
      byId('update-rebased-tag').hidden = !upd.rebased;
      text('update-commit-range', shortSha(upd.previousHeadCommit) + ' \u2192 ' + shortSha(upd.headCommit));

      const summaryEl = byId('update-summary-text');
      if (upd.summary) {
        summaryEl.hidden = false;
        renderRichText(summaryEl, upd.summary);
      } else {
        summaryEl.hidden = true;
      }

      const steps = state.steps || [];
      const added = steps.filter((s) => s.updateStatus === 'added').length;
      const updated = steps.filter((s) => s.updateStatus === 'updated').length;
      const shifted = steps.filter((s) => s.updateStatus === 'shifted').length;
      const statChips = [];
      if (added > 0) statChips.push({ text: format(MESSAGES.updateStatsAdded, added), cls: 'add' });
      if (updated > 0) statChips.push({ text: format(MESSAGES.updateStatsUpdated, updated) });
      if (shifted > 0) statChips.push({ text: format(MESSAGES.updateStatsShifted, shifted) });
      const chipsEl = byId('update-stats-chips');
      chipsEl.hidden = statChips.length === 0;
      chipsEl.replaceChildren.apply(chipsEl, statChips.map((chip) => {
        const span = document.createElement('span');
        span.className = 'stat-chip' + (chip.cls ? (' ' + chip.cls) : '');
        span.textContent = chip.text;
        return span;
      }));

      const commits = upd.commits || [];
      const commitsBox = byId('update-commits-box');
      commitsBox.hidden = commits.length === 0;
      if (commits.length > 0) {
        text('update-commits-summary', format(MESSAGES.updateCommitsHeading, commits.length));
        const list = byId('update-commits-list');
        list.replaceChildren.apply(list, commits.map((commit) => {
          const li = document.createElement('li');
          const code = document.createElement('code');
          code.textContent = commit.sha;
          li.appendChild(code);
          li.appendChild(document.createTextNode(' ' + commit.subject));
          return li;
        }));
      }
    }

    function renderOverviewPanel() {
      const overview = state.overview;
      renderUpdateSummaryCard();
      renderOverviewStats();

      byId('problem-block').hidden = !(overview && overview.problem);
      if (overview && overview.problem) {
        renderRichText(byId('overview-problem'), overview.problem);
      }

      renderDiagram(overview && overview.diagram);
      renderChaptersPreview();

      const takeaways = (overview && overview.takeaways) || [];
      byId('takeaways-block').hidden = takeaways.length === 0;
      const takeawayList = byId('overview-takeaways');
      takeawayList.replaceChildren.apply(takeawayList, takeaways.map((entry) => {
        const item = document.createElement('div');
        item.className = 'takeaway-item';
        const dot = document.createElement('span');
        dot.className = 'takeaway-dot';
        dot.setAttribute('aria-hidden', 'true');
        dot.textContent = '\u25c6';
        const textEl = document.createElement('span');
        appendInlineRich(textEl, entry);
        item.appendChild(dot);
        item.appendChild(textEl);
        return item;
      }));

      renderDesignSummary((overview && overview.design) || state.summary || '');
      renderCommits();
      renderRemainingFiles();
      renderQaBox(byId('overview-qa'), OVERVIEW_TARGET_ID, MESSAGES.overviewAskSuggestions);
    }

    function renderOverviewStats() {
      const container = byId('overview-stats');
      const steps = state.steps || [];
      const roots = steps.filter((s) => s.depth === 0);
      const codeBlocks = steps.filter((s) => !s.conceptual);
      const chips = [];
      const scope = state.branchScope;
      if (scope) {
        chips.push({ text: format(MESSAGES.statsFiles, scope.changedFileCount) });
        if (scope.commits && scope.commits.length > 0) {
          chips.push({ text: format(MESSAGES.statsCommits, scope.commits.length) });
        }
        chips.push({ text: '+' + scope.additions, cls: 'add' });
        chips.push({ text: '-' + scope.deletions, cls: 'del' });
      } else {
        const seenFiles = {};
        codeBlocks.forEach((s) => { if (s.path) seenFiles[s.path] = true; });
        const fileCount = Object.keys(seenFiles).length;
        if (fileCount > 0) {
          chips.push({ text: format(MESSAGES.statsFiles, fileCount) });
        }
      }
      if (roots.length > 0) {
        chips.push({ text: format(MESSAGES.statsChapters, roots.length) });
      }
      if (codeBlocks.length > 0) {
        chips.push({ text: format(MESSAGES.statsBlocks, codeBlocks.length) });
      }
      container.hidden = chips.length === 0;
      if (chips.length === 0) return;
      const parts = [];
      const row = document.createElement('div');
      row.className = 'stat-chips';
      chips.forEach((chip) => {
        const span = document.createElement('span');
        span.className = 'stat-chip' + (chip.cls ? (' ' + chip.cls) : '');
        span.textContent = chip.text;
        row.appendChild(span);
      });
      parts.push(row);
      if (scope && (scope.additions + scope.deletions) > 0) {
        const total = scope.additions + scope.deletions;
        const addPct = Math.round((scope.additions / total) * 100);
        const meter = document.createElement('div');
        meter.className = 'diff-meter';
        const addBar = document.createElement('div');
        addBar.className = 'diff-meter-add';
        addBar.style.width = addPct + '%';
        const delBar = document.createElement('div');
        delBar.className = 'diff-meter-del';
        delBar.style.width = (100 - addPct) + '%';
        meter.appendChild(addBar);
        meter.appendChild(delBar);
        parts.push(meter);
      }
      container.replaceChildren.apply(container, parts);
    }

    function splitDesignPoints(raw) {
      const cleaned = String(raw || '').trim();
      if (!cleaned) return [];
      const paragraphs = cleaned.split(/\\n+/).map((line) => line.replace(/^\\s*[-*•\\d.)]+\\s*/, '').trim()).filter(Boolean);
      if (paragraphs.length >= 2) {
        return paragraphs;
      }
      const sentences = cleaned
        .split(/(?<=[。！？!?]|\\.\\s)\\s*/)
        .map((part) => part.trim())
        .filter(Boolean);
      return sentences.length > 0 ? sentences : [cleaned];
    }

    function renderDesignSummary(rawDesign) {
      const card = byId('design-card');
      const cleaned = String(rawDesign || '').trim();
      card.hidden = cleaned.length === 0;
      if (cleaned.length === 0) return;

      const points = splitDesignPoints(cleaned);
      const preview = points.slice(0, 3);
      const truncated = points.length > 3 || cleaned.length > 280;
      const pointsEl = byId('overview-design-points');
      pointsEl.replaceChildren.apply(pointsEl, preview.map((entry, idx) => {
        const item = document.createElement('div');
        item.className = 'design-point';
        const num = document.createElement('span');
        num.className = 'design-point-num';
        num.textContent = String(idx + 1) + '.';
        const body = document.createElement('span');
        const compact = entry.length > 140 ? (entry.slice(0, 137).trim() + '\u2026') : entry;
        appendInlineRich(body, compact);
        item.appendChild(num);
        item.appendChild(body);
        return item;
      }));

      const more = byId('design-more');
      more.hidden = !truncated;
      more.open = false;
      if (truncated) {
        renderRichText(byId('overview-design'), cleaned);
      }
    }

    function resolveOverviewDiagram(explicitDiagram) {
      if (explicitDiagram && explicitDiagram.nodes && explicitDiagram.nodes.length > 0) {
        return { diagram: explicitDiagram, synthesized: false };
      }
      const roots = (state.steps || []).filter((s) => s.depth === 0);
      if (roots.length === 0) {
        return { diagram: null, synthesized: false };
      }
      const rootIds = {};
      roots.forEach((r) => { rootIds[r.id] = true; });
      const nodes = roots.slice(0, 12).map((r) => ({
        id: r.id,
        label: r.title,
        detail: r.excerpt || r.path || '',
        stepId: r.id,
      }));
      const edges = [];
      roots.forEach((r) => {
        (r.flowAfter || []).forEach((pred) => {
          if (rootIds[pred]) {
            edges.push({ from: pred, to: r.id });
          }
        });
      });
      if (edges.length === 0 && nodes.length > 1) {
        for (let i = 0; i < nodes.length - 1; i += 1) {
          edges.push({ from: nodes[i].id, to: nodes[i + 1].id });
        }
      }
      return { diagram: { nodes: nodes, edges: edges }, synthesized: true };
    }

    function renderDiagram(explicitDiagram) {
      const section = byId('diagram-section');
      const resolved = resolveOverviewDiagram(explicitDiagram);
      activeDiagram = resolved.diagram;
      if (!activeDiagram || !activeDiagram.nodes || activeDiagram.nodes.length === 0) {
        section.hidden = true;
        return;
      }
      section.hidden = false;
      text('diagram-hint', resolved.synthesized ? MESSAGES.diagramFallbackHint : MESSAGES.diagramHint);
      const stepById = {};
      (state.steps || []).forEach((s) => { stepById[s.id] = s; });

      const edges = activeDiagram.edges || [];
      const hasEdgeLabels = edges.some((e) => Boolean(e.label));
      const levels = computeDiagramLevels(activeDiagram.nodes, edges);
      const grouped = [];
      activeDiagram.nodes.forEach((node) => {
        const lvl = levels[node.id] || 0;
        if (!grouped[lvl]) grouped[lvl] = [];
        grouped[lvl].push(node);
      });
      const layersEl = byId('diagram-layers');
      layersEl.className = 'diagram-layers' + (hasEdgeLabels ? ' labeled' : '');
      layersEl.replaceChildren.apply(layersEl, grouped.filter(Boolean).map((layerNodes, layerIdx) => {
        const row = document.createElement('div');
        row.className = 'diagram-layer';
        layerNodes.forEach((node) => {
          const linkedStep = node.stepId ? stepById[node.stepId] : undefined;
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'diagram-node accent-' + String(layerIdx % 4) + (node.stepId ? ' linked' : '');
          btn.dataset.nodeId = node.id;
          if (!node.stepId) btn.disabled = true;
          if (linkedStep && linkedStep.role) {
            const roleTag = document.createElement('span');
            roleTag.className = 'diagram-node-role';
            roleTag.textContent = (MESSAGES.roles && MESSAGES.roles[linkedStep.role]) || linkedStep.role;
            btn.appendChild(roleTag);
          }
          const top = document.createElement('div');
          top.className = 'diagram-node-top';
          const lbl = document.createElement('span');
          lbl.className = 'diagram-node-label';
          lbl.textContent = node.label;
          top.appendChild(lbl);
          if (node.stepId) {
            const jump = document.createElement('span');
            jump.className = 'diagram-node-jump';
            jump.setAttribute('aria-hidden', 'true');
            jump.textContent = '\u2197';
            top.appendChild(jump);
          }
          btn.appendChild(top);
          if (node.detail) {
            const det = document.createElement('span');
            det.className = 'diagram-node-detail';
            det.textContent = node.detail;
            btn.appendChild(det);
          }
          btn.addEventListener('mouseenter', () => highlightDiagramEdges(node.id));
          btn.addEventListener('mouseleave', () => highlightDiagramEdges(null));
          if (node.stepId) {
            btn.addEventListener('click', () => send('selectStep', { stepId: node.stepId }));
          }
          row.appendChild(btn);
        });
        return row;
      }));
      requestAnimationFrame(drawDiagramEdges);
    }

    function highlightDiagramEdges(nodeId) {
      const svg = byId('diagram-edges');
      if (!svg) return;
      Array.prototype.forEach.call(svg.querySelectorAll('path[data-from]'), (path) => {
        if (!nodeId) {
          path.setAttribute('class', '');
          path.setAttribute('marker-end', 'url(#diagram-arrow)');
        } else if (path.dataset.from === nodeId || path.dataset.to === nodeId) {
          path.setAttribute('class', 'highlight');
          path.setAttribute('marker-end', 'url(#diagram-arrow-active)');
        } else {
          path.setAttribute('class', 'dimmed');
          path.setAttribute('marker-end', 'url(#diagram-arrow)');
        }
      });
    }

    function computeDiagramLevels(nodes, edges) {
      const indeg = {};
      const outgoing = {};
      nodes.forEach((n) => { indeg[n.id] = 0; outgoing[n.id] = []; });
      edges.forEach((e) => {
        if (outgoing[e.from] && e.to in indeg) {
          outgoing[e.from].push(e.to);
          indeg[e.to] += 1;
        }
      });
      const levels = {};
      const queue = nodes.filter((n) => indeg[n.id] === 0).map((n) => n.id);
      queue.forEach((id) => { levels[id] = 0; });
      while (queue.length > 0) {
        const curr = queue.shift();
        const nextLvl = (levels[curr] || 0) + 1;
        (outgoing[curr] || []).forEach((to) => {
          levels[to] = Math.max(levels[to] || 0, nextLvl);
          indeg[to] -= 1;
          if (indeg[to] === 0) queue.push(to);
        });
      }
      nodes.forEach((n) => { if (levels[n.id] === undefined) levels[n.id] = 0; });
      return levels;
    }

    function estimateLabelWidth(label) {
      let width = 14;
      for (let i = 0; i < label.length; i += 1) {
        width += label.charCodeAt(i) > 255 ? 11 : 6.5;
      }
      return Math.min(180, Math.max(30, Math.ceil(width)));
    }

    function drawDiagramEdges() {
      const svg = byId('diagram-edges');
      const canvas = byId('diagram-canvas');
      if (!activeDiagram || !canvas || byId('diagram-section').hidden) return;
      const origin = canvas.getBoundingClientRect();
      const boxes = {};
      Array.prototype.forEach.call(canvas.querySelectorAll('.diagram-node[data-node-id]'), (el) => {
        const r = el.getBoundingClientRect();
        boxes[el.dataset.nodeId] = {
          cx: r.left - origin.left + r.width / 2,
          cy: r.top - origin.top + r.height / 2,
          left: r.left - origin.left,
          right: r.right - origin.left,
          top: r.top - origin.top,
          bottom: r.bottom - origin.top,
        };
      });
      const ns = 'http://www.w3.org/2000/svg';
      const defs = document.createElementNS(ns, 'defs');
      [
        { id: 'diagram-arrow', opacity: '0.78' },
        { id: 'diagram-arrow-active', opacity: '1' },
      ].forEach((spec) => {
        const marker = document.createElementNS(ns, 'marker');
        marker.setAttribute('id', spec.id);
        marker.setAttribute('viewBox', '0 0 8 8');
        marker.setAttribute('refX', '7');
        marker.setAttribute('refY', '4');
        marker.setAttribute('markerWidth', '6');
        marker.setAttribute('markerHeight', '6');
        marker.setAttribute('orient', 'auto');
        const arrow = document.createElementNS(ns, 'path');
        arrow.setAttribute('d', 'M 0 1 L 7 4 L 0 7 z');
        arrow.setAttribute('fill', 'var(--vscode-textLink-foreground)');
        arrow.setAttribute('fill-opacity', spec.opacity);
        marker.appendChild(arrow);
        defs.appendChild(marker);
      });

      const shapes = [defs];
      const labels = [];
      (activeDiagram.edges || []).forEach((edge) => {
        const a = boxes[edge.from];
        const b = boxes[edge.to];
        if (!a || !b) return;
        const path = document.createElementNS(ns, 'path');
        path.dataset.from = edge.from;
        path.dataset.to = edge.to;
        path.setAttribute('marker-end', 'url(#diagram-arrow)');
        let labelX;
        let labelY;
        const sameRow = Math.abs(a.cy - b.cy) < 16;
        if (sameRow) {
          const leftToRight = a.cx <= b.cx;
          const x1 = leftToRight ? a.right : a.left;
          const x2 = leftToRight ? b.left : b.right;
          const midX = (x1 + x2) / 2;
          path.setAttribute('d', 'M' + x1 + ' ' + a.cy + ' L' + x2 + ' ' + b.cy);
          labelX = midX;
          labelY = a.cy - 10;
        } else {
          const y1 = a.bottom;
          const y2 = b.top - 2;
          const midY = (y1 + y2) / 2;
          path.setAttribute('d',
            'M' + a.cx + ' ' + y1 +
            ' C' + a.cx + ' ' + midY + ' ' + b.cx + ' ' + midY + ' ' + b.cx + ' ' + y2);
          labelX = (a.cx + b.cx) / 2;
          labelY = midY;
        }
        shapes.push(path);
        if (edge.label) {
          const g = document.createElementNS(ns, 'g');
          const textVal = edge.label.length > 22 ? (edge.label.slice(0, 21) + '\u2026') : edge.label;
          const w = estimateLabelWidth(textVal);
          const h = 16;
          const clampedX = origin.width > w + 8
            ? Math.max(w / 2 + 4, Math.min(origin.width - w / 2 - 4, labelX))
            : origin.width / 2;
          const rect = document.createElementNS(ns, 'rect');
          rect.setAttribute('class', 'edge-pill');
          rect.setAttribute('x', String(clampedX - w / 2));
          rect.setAttribute('y', String(labelY - h / 2));
          rect.setAttribute('width', String(w));
          rect.setAttribute('height', String(h));
          rect.setAttribute('rx', '8');
          const txt = document.createElementNS(ns, 'text');
          txt.setAttribute('class', 'edge-label');
          txt.setAttribute('x', String(clampedX));
          txt.setAttribute('y', String(labelY));
          txt.textContent = textVal;
          g.appendChild(rect);
          g.appendChild(txt);
          labels.push(g);
        }
      });
      svg.replaceChildren.apply(svg, shapes.concat(labels));
    }

    function renderChaptersPreview() {
      const roots = (state.steps || []).filter((s) => s.depth === 0);
      const section = byId('chapters-preview-section');
      section.hidden = roots.length === 0;
      const container = byId('chapters-preview');
      container.replaceChildren.apply(container, roots.map((root, idx) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'chapter-card';
        const num = document.createElement('span');
        num.className = 'chapter-num';
        num.textContent = String(idx + 1);
        const body = document.createElement('div');
        body.className = 'chapter-body';
        const head = document.createElement('div');
        head.className = 'chapter-head';
        const title = document.createElement('span');
        title.className = 'chapter-title';
        title.textContent = root.title;
        const meta = document.createElement('span');
        meta.className = 'chapter-btn-meta';
        const parts = [];
        if (root.childCount > 0) parts.push(format(MESSAGES.chapterBlocks, root.childCount));
        else if (root.path) parts.push(root.path);
        if (root.messageCount > 0) parts.push('\ud83d\udcac ' + root.messageCount);
        if (root.reviewState === 'question') parts.push('?');
        else if (root.reviewState === 'read') parts.push('\u2713');
        meta.textContent = parts.join(' \u00b7 ');
        head.appendChild(title);
        head.appendChild(meta);
        body.appendChild(head);
        if (root.excerpt) {
          const ex = document.createElement('div');
          ex.className = 'chapter-excerpt';
          ex.textContent = root.excerpt;
          body.appendChild(ex);
        }
        btn.appendChild(num);
        btn.appendChild(body);
        btn.addEventListener('click', () => send('selectStep', { stepId: root.id }));
        return btn;
      }));
    }

    function renderCommits() {
      const commits = (state.branchScope && state.branchScope.commits) || [];
      const section = byId('commits-section');
      section.hidden = commits.length === 0;
      text('commits-summary', MESSAGES.commitsHeading + ' (' + commits.length + ')');
      const list = byId('commits-list');
      list.replaceChildren.apply(list, commits.map((commit) => {
        const li = document.createElement('li');
        const code = document.createElement('code');
        code.textContent = commit.sha;
        li.appendChild(code);
        li.appendChild(document.createTextNode(' ' + commit.subject));
        return li;
      }));
    }

    function renderRemainingFiles() {
      const files = state.uncoveredFiles || [];
      const section = byId('remaining-files-section');
      section.hidden = state.kind !== 'branch' || files.length === 0;
      text('remaining-files-summary', format(MESSAGES.remainingFilesTitle, files.length));
      const container = byId('remaining-files-list');
      container.replaceChildren.apply(container, files.map((file) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'remaining-file-btn';
        const name = document.createElement('span');
        name.textContent = file.path;
        const meta = document.createElement('span');
        meta.className = 'muted';
        meta.textContent = 'L' + file.firstLine + ' (' + file.hunkCount + ')';
        btn.appendChild(name);
        btn.appendChild(meta);
        btn.addEventListener('click', () => send('openFile', { path: file.path, startLine: file.firstLine }));
        return btn;
      }));
    }

    function renderStepPanel() {
      if (!state.step) return;
      const step = state.step;
      const conceptual = !step.path || !step.anchor;

      renderBreadcrumbs();
      renderStepBridge(step);
      const roleBadge = byId('role-badge');
      if (step.role) {
        roleBadge.hidden = false;
        roleBadge.textContent = MESSAGES.roles[step.role] || step.role;
      } else {
        roleBadge.hidden = true;
      }
      text('kind', MESSAGES.kinds[step.changeKind] || step.changeKind);
      byId('kind').className = 'badge ' + step.changeKind;
      byId('kind').hidden = conceptual && Boolean(step.role);

      const updateBadge = byId('step-update-badge');
      if (step.updateStatus === 'added') {
        updateBadge.hidden = false;
        updateBadge.className = 'badge delta-added';
        updateBadge.textContent = MESSAGES.updateStatusAdded;
      } else if (step.updateStatus === 'updated') {
        updateBadge.hidden = false;
        updateBadge.className = 'badge delta-updated';
        updateBadge.textContent = MESSAGES.updateStatusUpdated;
      } else {
        updateBadge.hidden = true;
      }

      text('position', format(MESSAGES.stepCounter, state.stepNumber, state.stepCount));
      text('progress-label', state.stepNumber + '/' + state.stepCount);
      byId('bar').style.width = (state.stepCount === 0 ? 0 : (state.stepNumber / state.stepCount) * 100) + '%';
      byId('previous').disabled = state.stepNumber <= 1;
      byId('next').disabled = state.stepNumber >= state.stepCount;

      const stepThread = (state.threads && state.threads[step.id]) || { reviewState: 'unread', messages: [] };
      const flagBtn = byId('flag-step');
      const flagged = stepThread.reviewState === 'question';
      flagBtn.textContent = flagged ? MESSAGES.flaggedQuestion : MESSAGES.flagQuestion;
      flagBtn.className = flagged ? 'mini-btn flagged' : 'mini-btn';

      text('step-title', step.title);
      const pathBtn = byId('path');
      if (conceptual) {
        pathBtn.hidden = true;
      } else {
        pathBtn.hidden = false;
        text('path', step.path + ':' + step.anchor.startLine + '-' + step.anchor.endLine);
      }

      renderStepVisual(step.visual);
      renderRichText(byId('explanation'), step.explanation);
      renderChapterChildren(conceptual);
      renderInlineDiff();

      byId('enter-chapter').hidden = !(conceptual && state.chapterChildren && state.chapterChildren.length > 0);
      byId('diff').hidden = !state.canShowDiff;
      byId('return-step').hidden = conceptual || !jumpedToCitation;

      byId('mode-file').setAttribute('aria-checked', String(state.mode === 'file'));
      byId('mode-graph').setAttribute('aria-checked', String(state.mode === 'graph'));

      renderFlowAfter();
      renderNextPreview();
      renderQaBox(byId('step-qa'), step.id, MESSAGES.askSuggestions);
      renderSteps();
      renderGraph();
    }

    function renderBreadcrumbs() {
      const el = byId('breadcrumbs');
      const crumbs = state.breadcrumbs || [];
      el.hidden = crumbs.length === 0;
      const items = [];
      crumbs.forEach((crumb, idx) => {
        if (idx > 0) items.push(document.createTextNode(' \u203a '));
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'crumb-btn';
        btn.textContent = crumb.title;
        btn.addEventListener('click', () => send('selectStep', { stepId: crumb.id }));
        items.push(btn);
      });
      el.replaceChildren.apply(el, items);
    }

    function renderStepBridge(step) {
      const box = byId('step-bridge');
      const tag = byId('step-bridge-tag');
      const body = byId('step-bridge-body');
      const transition = step.transition ? String(step.transition).trim() : '';
      if (transition) {
        box.hidden = false;
        tag.textContent = state.prevStep ? MESSAGES.bridgeLabel : MESSAGES.entryBridgeLabel;
        body.replaceChildren();
        appendInlineRich(body, transition);
        return;
      }
      if (state.prevStep) {
        box.hidden = false;
        tag.textContent = MESSAGES.fromPreviousLabel;
        const link = document.createElement('button');
        link.type = 'button';
        link.className = 'crumb-btn';
        link.textContent = state.prevStep.title;
        link.addEventListener('click', () => {
          jumpedToCitation = false;
          send('selectStep', { stepId: state.prevStep.id });
        });
        body.replaceChildren(link);
        return;
      }
      box.hidden = true;
    }

    function renderNextPreview() {
      const btn = byId('next-preview');
      const next = state.nextStep;
      btn.hidden = !next;
      if (!next) return;
      text('next-preview-title', next.title);
      const meta = next.path
        ? (next.path + (next.startLine ? ':' + next.startLine : ''))
        : (next.role ? ((MESSAGES.roles && MESSAGES.roles[next.role]) || next.role) : '');
      text('next-preview-meta', meta);
    }

    function makeCurrentBadge() {
      const tag = document.createElement('span');
      tag.className = 'visual-now-tag';
      tag.textContent = MESSAGES.visualCurrent;
      return tag;
    }

    function renderStepVisual(visual) {
      const container = byId('step-visual');
      if (!visual || !visual.kind) {
        container.hidden = true;
        container.replaceChildren();
        return;
      }
      container.hidden = false;
      const frag = document.createDocumentFragment();
      const head = document.createElement('div');
      head.className = 'visual-head';
      const kindTag = document.createElement('span');
      kindTag.className = 'visual-kind-tag';
      kindTag.textContent = (MESSAGES.visualKinds && MESSAGES.visualKinds[visual.kind]) || visual.kind;
      head.appendChild(kindTag);
      if (visual.title) {
        const titleEl = document.createElement('span');
        titleEl.className = 'visual-title';
        titleEl.textContent = visual.title;
        head.appendChild(titleEl);
      }
      frag.appendChild(head);

      if (visual.kind === 'pipeline') {
        frag.appendChild(buildPipelineVisual(visual));
      } else if (visual.kind === 'branches') {
        frag.appendChild(buildBranchesVisual(visual));
      } else if (visual.kind === 'layout') {
        frag.appendChild(buildLayoutVisual(visual));
      } else if (visual.kind === 'sequence') {
        frag.appendChild(buildSequenceVisual(visual));
      }
      container.replaceChildren(frag);
    }

    function buildPipelineVisual(visual) {
      const root = document.createElement('div');
      root.className = 'vis-pipeline';
      const stages = visual.stages || [];
      stages.forEach((stage, idx) => {
        const card = document.createElement('div');
        card.className = 'vis-stage' + (stage.highlight ? ' active' : '');
        const num = document.createElement('span');
        num.className = 'vis-stage-num';
        num.textContent = String(idx + 1);
        const body = document.createElement('div');
        body.className = 'vis-stage-body';
        const top = document.createElement('div');
        top.className = 'vis-stage-top';
        const lbl = document.createElement('span');
        lbl.className = 'vis-stage-label';
        lbl.textContent = stage.label;
        top.appendChild(lbl);
        if (stage.highlight) top.appendChild(makeCurrentBadge());
        body.appendChild(top);
        if (stage.detail) {
          const det = document.createElement('div');
          det.className = 'vis-stage-detail';
          det.textContent = stage.detail;
          body.appendChild(det);
        }
        card.appendChild(num);
        card.appendChild(body);
        root.appendChild(card);

        if (idx < stages.length - 1) {
          const conn = document.createElement('div');
          conn.className = 'vis-connector';
          const arrow = document.createElement('span');
          arrow.className = 'vis-connector-arrow';
          arrow.setAttribute('aria-hidden', 'true');
          arrow.textContent = '\u2193';
          conn.appendChild(arrow);
          if (stage.edgeLabel) {
            const pill = document.createElement('span');
            pill.className = 'vis-edge-pill';
            pill.textContent = stage.edgeLabel;
            conn.appendChild(pill);
          }
          root.appendChild(conn);
        }
      });
      return root;
    }

    function buildBranchesVisual(visual) {
      const root = document.createElement('div');
      const decision = document.createElement('div');
      decision.className = 'vis-decision';
      const mark = document.createElement('span');
      mark.className = 'vis-decision-mark';
      mark.setAttribute('aria-hidden', 'true');
      mark.textContent = '\u25c6';
      const cond = document.createElement('span');
      cond.textContent = visual.condition;
      decision.appendChild(mark);
      decision.appendChild(cond);
      root.appendChild(decision);

      const list = document.createElement('div');
      list.className = 'vis-branches';
      const toneIcons = { ok: '\u2713 ', warn: '! ', error: '\u2715 ' };
      (visual.cases || []).forEach((item) => {
        const tone = item.tone || 'normal';
        const card = document.createElement('div');
        card.className = 'vis-branch tone-' + tone + (item.highlight ? ' active' : '');
        const top = document.createElement('div');
        top.className = 'vis-branch-top';
        const when = document.createElement('span');
        when.className = 'vis-branch-when';
        when.textContent = (toneIcons[tone] || '') + item.when;
        top.appendChild(when);
        if (item.highlight) top.appendChild(makeCurrentBadge());
        const out = document.createElement('div');
        out.className = 'vis-branch-outcome';
        out.textContent = '\u2192 ' + item.outcome;
        card.appendChild(top);
        card.appendChild(out);
        list.appendChild(card);
      });
      root.appendChild(list);
      return root;
    }

    function buildLayoutVisual(visual) {
      const vertical = visual.direction === 'vertical';
      const root = document.createElement('div');
      root.className = vertical ? 'vis-layout-stack' : 'vis-layout-bar';
      (visual.blocks || []).forEach((block, idx) => {
        const cell = document.createElement('div');
        cell.className = 'vis-block accent-' + String(idx % 4) + (block.highlight ? ' active' : '');
        if (!vertical) {
          const weight = Math.max(1, Number(block.weight || 1));
          cell.style.flex = String(weight) + ' 1 72px';
        }
        const top = document.createElement('div');
        top.className = 'vis-block-top';
        const lbl = document.createElement('span');
        lbl.className = 'vis-block-label';
        lbl.textContent = block.label;
        top.appendChild(lbl);
        if (block.highlight) top.appendChild(makeCurrentBadge());
        cell.appendChild(top);
        if (block.detail) {
          const det = document.createElement('div');
          det.className = 'vis-block-detail';
          det.textContent = block.detail;
          cell.appendChild(det);
        }
        root.appendChild(cell);
      });
      return root;
    }

    function buildSequenceVisual(visual) {
      const actors = visual.actors || [];
      const count = Math.max(2, actors.length);
      const colTemplate = 'repeat(' + String(count) + ', minmax(0, 1fr))';
      const actorIndex = {};
      actors.forEach((name, idx) => { actorIndex[name] = idx; });

      const root = document.createElement('div');
      const header = document.createElement('div');
      header.className = 'vis-seq-actors';
      header.style.gridTemplateColumns = colTemplate;
      actors.forEach((name) => {
        const pill = document.createElement('div');
        pill.className = 'vis-seq-actor';
        pill.textContent = name;
        header.appendChild(pill);
      });
      root.appendChild(header);

      const rows = document.createElement('div');
      rows.className = 'vis-seq-rows';
      const guides = document.createElement('div');
      guides.className = 'vis-seq-guides';
      guides.style.gridTemplateColumns = colTemplate;
      for (let i = 0; i < count; i += 1) {
        const g = document.createElement('div');
        g.className = 'vis-seq-guide';
        guides.appendChild(g);
      }
      rows.appendChild(guides);

      const ns = 'http://www.w3.org/2000/svg';
      (visual.messages || []).forEach((msg, idx) => {
        const fromIdx = actorIndex[msg.from];
        const toIdx = actorIndex[msg.to];
        if (fromIdx === undefined || toIdx === undefined) return;
        const x1 = ((fromIdx + 0.5) / count) * 300;
        const x2 = ((toIdx + 0.5) / count) * 300;
        const dir = x2 >= x1 ? 1 : -1;
        const tipX = x2 - dir * 5;

        const row = document.createElement('div');
        row.className = 'vis-seq-row' + (msg.highlight ? ' active' : '');

        const lbl = document.createElement('div');
        lbl.className = 'vis-seq-label';
        const txt = document.createElement('span');
        txt.textContent = String(idx + 1) + '. ' + msg.label;
        lbl.appendChild(txt);
        if (msg.kind === 'async') {
          const asyncTag = document.createElement('span');
          asyncTag.className = 'vis-seq-async';
          asyncTag.textContent = 'async';
          lbl.appendChild(asyncTag);
        }
        if (msg.highlight) lbl.appendChild(makeCurrentBadge());
        row.appendChild(lbl);

        const svg = document.createElementNS(ns, 'svg');
        svg.setAttribute('class', 'vis-seq-arrow');
        svg.setAttribute('viewBox', '0 0 300 14');
        svg.setAttribute('aria-hidden', 'true');
        const line = document.createElementNS(ns, 'line');
        line.setAttribute('x1', String(x1));
        line.setAttribute('y1', '7');
        line.setAttribute('x2', String(tipX));
        line.setAttribute('y2', '7');
        line.setAttribute('stroke', 'var(--vscode-textLink-foreground)');
        line.setAttribute('stroke-width', msg.highlight ? '2' : '1.5');
        if (msg.kind === 'reply') {
          line.setAttribute('stroke-dasharray', '4 3');
        } else if (msg.kind === 'async') {
          line.setAttribute('stroke-dasharray', '2 2');
        }
        const head = document.createElementNS(ns, 'polygon');
        head.setAttribute('points',
          String(x2) + ',7 ' + String(x2 - dir * 7) + ',3 ' + String(x2 - dir * 7) + ',11');
        head.setAttribute('fill', 'var(--vscode-textLink-foreground)');
        svg.appendChild(line);
        svg.appendChild(head);
        row.appendChild(svg);
        rows.appendChild(row);
      });
      root.appendChild(rows);
      return root;
    }

    function renderChapterChildren(conceptual) {
      const container = byId('chapter-children');
      const list = state.chapterChildren || [];
      container.hidden = !conceptual || list.length === 0;
      if (container.hidden) return;
      container.replaceChildren.apply(container, list.map((child) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'chapter-btn';
        const left = document.createElement('span');
        left.textContent = child.title;
        if (child.updateStatus === 'added' || child.updateStatus === 'updated') {
          const tag = document.createElement('span');
          tag.className = 'row-tag delta-' + child.updateStatus;
          tag.textContent = child.updateStatus === 'added'
            ? MESSAGES.updateStatusAdded
            : MESSAGES.updateStatusUpdated;
          left.appendChild(tag);
        }
        const right = document.createElement('span');
        right.className = 'chapter-btn-meta';
        right.textContent = child.path ? (child.path + (child.startLine ? ':' + child.startLine : '')) : '';
        btn.appendChild(left);
        btn.appendChild(right);
        btn.addEventListener('click', () => send('selectStep', { stepId: child.id }));
        return btn;
      }));
    }

    function renderInlineDiff() {
      const box = byId('inline-diff-box');
      const lines = state.inlineDiff || [];
      box.hidden = lines.length === 0;
      if (lines.length === 0) return;
      const pre = byId('inline-diff-lines');
      pre.replaceChildren.apply(pre, lines.map((entry) => {
        const span = document.createElement('span');
        span.className = 'diff-line ' + entry.kind;
        const prefix = entry.kind === 'add' ? '+ ' : entry.kind === 'remove' ? '- ' : '  ';
        span.textContent = prefix + entry.text;
        return span;
      }));
    }

    function renderQaBox(container, targetId, suggestions) {
      const thread = (state.threads && state.threads[targetId]) || { reviewState: 'unread', messages: [] };
      const ask = state.ask || { running: false };
      const isAskingHere = ask.running && ask.targetId === targetId;

      const wrapper = document.createDocumentFragment();
      const header = document.createElement('div');
      header.className = 'qa-header';
      const heading = document.createElement('h3');
      heading.className = 'mini-heading';
      heading.textContent = MESSAGES.askHeading + (thread.messages.length > 0 ? (' (' + thread.messages.length + ')') : '');
      header.appendChild(heading);
      wrapper.appendChild(header);

      if (thread.messages.length > 0) {
        if (
          targetId !== OVERVIEW_TARGET_ID &&
          state.step &&
          state.step.id === targetId &&
          state.step.updateStatus === 'updated'
        ) {
          const note = document.createElement('div');
          note.className = 'qa-update-note';
          note.textContent = MESSAGES.updateQaCodeChangedNotice;
          wrapper.appendChild(note);
        }
        const msgList = document.createElement('div');
        msgList.className = 'qa-messages';
        thread.messages.forEach((msg) => {
          const item = document.createElement('div');
          item.className = 'qa-msg ' + msg.role + (msg.pinned ? ' pinned' : '');
          const top = document.createElement('div');
          top.className = 'qa-msg-top';
          const who = document.createElement('span');
          who.textContent = msg.role === 'user'
            ? MESSAGES.userLabel
            : MESSAGES.assistantLabel + (msg.agent ? (' \u00b7 ' + msg.agent) : '');
          top.appendChild(who);
          if (msg.role === 'assistant') {
            const pin = document.createElement('button');
            pin.type = 'button';
            pin.className = 'mini-btn';
            pin.textContent = msg.pinned ? MESSAGES.pinnedNote : MESSAGES.pinNote;
            pin.addEventListener('click', () => send('togglePin', { targetId: targetId, messageId: msg.id }));
            top.appendChild(pin);
          }
          item.appendChild(top);
          const body = document.createElement('div');
          body.className = 'rich-text';
          renderRichText(body, msg.text);
          item.appendChild(body);
          msgList.appendChild(item);
        });
        wrapper.appendChild(msgList);
      } else {
        const chips = document.createElement('div');
        chips.className = 'qa-chips';
        (suggestions || []).forEach((prompt) => {
          const chip = document.createElement('button');
          chip.type = 'button';
          chip.className = 'qa-chip';
          chip.disabled = Boolean(ask.running);
          chip.textContent = prompt;
          chip.addEventListener('click', () => send('ask', { targetId: targetId, question: prompt }));
          chips.appendChild(chip);
        });
        wrapper.appendChild(chips);
      }

      const form = document.createElement('form');
      form.className = 'qa-form';
      const input = document.createElement('textarea');
      input.className = 'qa-input';
      input.rows = 1;
      input.placeholder = MESSAGES.askPlaceholder;
      input.disabled = Boolean(ask.running);
      if (state.pendingAskTargetId === targetId && state.pendingAskPrefill) {
        draftByTarget[targetId] = state.pendingAskPrefill;
      }
      input.value = draftByTarget[targetId] || '';
      input.addEventListener('input', () => { draftByTarget[targetId] = input.value; });
      input.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' && !event.shiftKey) {
          event.preventDefault();
          submitQuestion();
        }
      });

      const sendBtn = document.createElement('button');
      sendBtn.type = 'submit';
      sendBtn.className = 'primary';
      sendBtn.disabled = Boolean(ask.running);
      sendBtn.textContent = MESSAGES.askSend;

      function submitQuestion() {
        const q = input.value.trim();
        if (!q || ask.running) return;
        draftByTarget[targetId] = '';
        input.value = '';
        send('ask', { targetId: targetId, question: q });
      }

      form.addEventListener('submit', (event) => {
        event.preventDefault();
        submitQuestion();
      });
      form.appendChild(input);
      form.appendChild(sendBtn);
      wrapper.appendChild(form);

      if (isAskingHere) {
        const status = document.createElement('div');
        status.className = 'qa-status';
        const sp = document.createElement('span');
        sp.className = 'spinner';
        const lbl = document.createElement('span');
        lbl.className = 'generation-stage';
        lbl.textContent = ask.stage || MESSAGES.askThinking;
        const elapsed = document.createElement('span');
        elapsed.className = 'qa-elapsed generation-elapsed muted';
        elapsed.textContent = formatElapsed(ask.startedAt);
        const cancelBtn = document.createElement('button');
        cancelBtn.type = 'button';
        cancelBtn.className = 'mini-btn';
        cancelBtn.textContent = MESSAGES.cancel;
        cancelBtn.addEventListener('click', () => send('cancelAsk'));
        status.appendChild(sp);
        status.appendChild(lbl);
        status.appendChild(elapsed);
        status.appendChild(cancelBtn);
        wrapper.appendChild(status);
      }

      if (ask.error && ask.targetId === targetId) {
        wrapper.appendChild(notice(ask.error, true));
      }

      container.replaceChildren(wrapper);
      if (state.pendingAskTargetId === targetId) {
        input.focus();
      }
    }

    function renderSessions() {
      const select = byId('sessions');
      select.replaceChildren.apply(select, state.sessions.map((session) => {
        const option = document.createElement('option');
        option.value = session.id;
        const label = session.kind === 'branch'
          ? MESSAGES.branchLabel
          : session.kind === 'explanation'
            ? MESSAGES.explanationLabel
            : MESSAGES.changeLabel;
        const branchTag = session.branch ? (' [' + session.branch + ']') : '';
        const revTag = session.revision ? (' v' + session.revision) : '';
        option.textContent = label + branchTag + revTag + '  \u00b7  ' + session.title + '  \u00b7  ' + session.stepCount + ' ' + MESSAGES.stepUnit;
        option.selected = session.id === state.activeSessionId;
        return option;
      }));
      byId('delete').disabled = !state.activeSessionId;
      byId('copy-summary').disabled = !state.activeSessionId;
    }

    function renderFlowAfter() {
      const container = byId('flow-after');
      const predecessors = state.step.flowAfter || [];
      const shouldShow = state.mode === 'graph' && predecessors.length > 0;
      container.hidden = !shouldShow;
      if (!shouldShow) return;
      const titles = predecessors.map((id) => {
        const match = state.steps.filter((candidate) => candidate.id === id)[0];
        return match ? match.title : id;
      });
      container.textContent = MESSAGES.runsAfter + titles.join(', ');
    }

    function appendStepMetaBadges(label, step) {
      if (step.updateStatus === 'added' || step.updateStatus === 'updated') {
        const deltaTag = document.createElement('span');
        deltaTag.className = 'row-tag delta-' + step.updateStatus;
        deltaTag.textContent = step.updateStatus === 'added'
          ? MESSAGES.updateStatusAdded
          : MESSAGES.updateStatusUpdated;
        label.appendChild(deltaTag);
      }
      if (step.messageCount > 0) {
        const count = document.createElement('span');
        count.className = 'row-tag';
        count.textContent = '\ud83d\udcac' + step.messageCount;
        label.appendChild(count);
      }
      if (step.reviewState === 'question') {
        const flag = document.createElement('span');
        flag.className = 'row-tag question';
        flag.textContent = '?';
        label.appendChild(flag);
      } else if (step.reviewState === 'read') {
        const done = document.createElement('span');
        done.className = 'row-tag';
        done.textContent = '\u2713';
        label.appendChild(done);
      }
    }

    function stepRow(step) {
      const wrapper = document.createElement('div');
      wrapper.className = 'node-row';
      wrapper.style.paddingLeft = (step.depth * 14) + 'px';
      wrapper.appendChild(twistyFor(step));
      const row = document.createElement('button');
      row.type = 'button';
      row.className = 'row';
      row.setAttribute('aria-current', String(Boolean(step.active)));
      const index = document.createElement('span');
      index.className = 'index';
      index.textContent = String(step.position);
      const label = document.createElement('span');
      label.className = 'label';
      const dot = document.createElement('span');
      dot.className = 'dot badge ' + step.changeKind;
      label.appendChild(dot);
      label.appendChild(document.createTextNode(step.title));
      appendStepMetaBadges(label, step);
      row.appendChild(index);
      row.appendChild(label);
      row.addEventListener('click', () => { jumpedToCitation = false; send('activateStep', { stepId: step.id }); });
      wrapper.appendChild(row);
      return wrapper;
    }

    function renderSteps() {
      const container = byId('steps');
      const children = [];
      state.groups.forEach((group) => {
        const heading = document.createElement('div');
        heading.className = 'group-path';
        heading.textContent = group.path;
        children.push(heading);
        group.steps.forEach((step) => children.push(stepRow(step)));
      });
      container.replaceChildren.apply(container, children);
    }

    var LANE_WIDTH = 13;
    var LANE_INSET = 8;
    function laneX(lane) { return LANE_INSET + lane * LANE_WIDTH; }

    function twistyFor(node) {
      const twisty = document.createElement('button');
      twisty.type = 'button';
      twisty.className = 'twisty';
      if (node.hasChildren) {
        const chevron = document.createElement('span');
        chevron.className = 'chevron';
        chevron.textContent = '\u25b8';
        twisty.appendChild(chevron);
        twisty.setAttribute('aria-expanded', String(Boolean(node.expanded)));
        twisty.setAttribute('aria-label', node.title);
        twisty.addEventListener('click', (event) => {
          event.stopPropagation();
          send('toggleStep', { stepId: node.id });
        });
      } else {
        twisty.tabIndex = -1;
        twisty.setAttribute('aria-hidden', 'true');
        twisty.disabled = true;
      }
      return twisty;
    }

    function graphNode(node, gutter) {
      const row = document.createElement('div');
      row.className = 'node-row';
      row.style.paddingLeft = (gutter + node.depth * 14) + 'px';

      const twisty = twistyFor(node);

      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'node';
      button.dataset.stepId = node.id;
      button.setAttribute('aria-current', String(Boolean(node.active)));
      button.title = node.path ? (node.title + ' \u2014 ' + node.path) : node.title;
      const index = document.createElement('span');
      index.className = 'index';
      index.textContent = String(node.position);
      const label = document.createElement('span');
      label.className = 'label';
      const dot = document.createElement('span');
      dot.className = 'dot badge ' + node.changeKind;
      label.appendChild(dot);
      label.appendChild(document.createTextNode(node.title));
      if (node.hasChildren && !node.expanded) {
        const count = document.createElement('span');
        count.className = 'child-count';
        count.textContent = String(node.childCount);
        label.appendChild(count);
      }
      appendStepMetaBadges(label, node);
      button.appendChild(index);
      button.appendChild(label);
      button.addEventListener('click', () => { jumpedToCitation = false; send('activateStep', { stepId: node.id }); });

      row.appendChild(twisty);
      row.appendChild(button);
      return row;
    }

    function renderGraph() {
      const isGraph = state.mode === 'graph';
      byId('graph').hidden = !isGraph;
      byId('graph-lead').hidden = !isGraph;
      byId('steps').hidden = isGraph;
      if (!isGraph) return;
      const gutter = laneX(Math.max(state.graph.laneCount, 1)) + 4;
      const container = byId('graph-rows');
      container.replaceChildren.apply(
        container,
        state.graph.nodes.map((node) => graphNode(node, gutter))
      );
      requestAnimationFrame(drawEdges);
    }

    function drawEdges() {
      const svg = byId('graph-edges');
      const graph = byId('graph');
      if (!state || !state.graph || graph.hidden) return;
      const origin = graph.getBoundingClientRect();
      const centers = {};
      Array.prototype.forEach.call(graph.querySelectorAll('.node[data-step-id]'), (element) => {
        const box = element.getBoundingClientRect();
        centers[element.dataset.stepId] = {
          y: box.top - origin.top + box.height / 2,
          top: box.top - origin.top,
        };
      });
      const activeId = state.step ? state.step.id : undefined;
      const lanes = {};
      state.graph.nodes.forEach((node) => { lanes[node.id] = node.lane; });

      const shapes = [];
      state.graph.edges.forEach((edge) => {
        const from = centers[edge.from];
        const to = centers[edge.to];
        if (!from || !to) return;
        const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
        const startX = laneX(lanes[edge.from] || 0);
        const endX = laneX(lanes[edge.to] || 0);
        const turn = Math.max(from.y, to.top - 10);
        path.setAttribute('d',
          'M' + startX + ' ' + from.y +
          ' L' + startX + ' ' + turn +
          ' C' + startX + ' ' + to.y + ' ' + endX + ' ' + turn + ' ' + endX + ' ' + to.y);
        if (edge.from === activeId || edge.to === activeId) path.setAttribute('class', 'active');
        shapes.push(path);
      });
      state.graph.nodes.forEach((node) => {
        const center = centers[node.id];
        if (!center) return;
        const marker = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
        marker.setAttribute('cx', String(laneX(node.lane)));
        marker.setAttribute('cy', String(center.y));
        marker.setAttribute('r', node.id === activeId ? '4.5' : '3.5');
        if (node.id === activeId) marker.setAttribute('class', 'active');
        shapes.push(marker);
      });
      svg.replaceChildren.apply(svg, shapes);
    }

    function notice(message, isError, items) {
      const box = document.createElement('div');
      box.className = isError ? 'notice error' : 'notice';
      box.appendChild(document.createTextNode(message));
      if (items && items.length > 0) {
        const list = document.createElement('ul');
        items.forEach((item) => {
          const entry = document.createElement('li');
          entry.textContent = item;
          list.appendChild(entry);
        });
        box.appendChild(list);
      }
      return box;
    }

    function renderNotices() {
      const container = byId('notices');
      const boxes = [];
      if (state.error) boxes.push(notice(state.error, true));
      if (state.stale) boxes.push(notice(MESSAGES.staleNotice, true));
      if (state.relocated) boxes.push(notice(MESSAGES.relocatedNotice, false));
      if (state.staleCompanion) {
        boxes.push(notice(format(MESSAGES.staleCompanionNotice, state.staleCompanion, EXTENSION_VERSION), true));
      }
      if (state.degradedBaseline) boxes.push(notice(MESSAGES.degradedNotice, false));
      if (state.kind !== 'branch' && state.uncoveredHunks && state.uncoveredHunks.length > 0) {
        boxes.push(notice(MESSAGES.uncoveredNotice, false, state.uncoveredHunks.map(
          (hunk) => hunk.path + ':' + hunk.startLine + '-' + hunk.endLine
        )));
      }
      if (state.excludedChanges && state.excludedChanges.length > 0) {
        boxes.push(notice(MESSAGES.excludedNotice, false, state.excludedChanges.map(
          (change) => change.path + ' \u2014 ' + change.reason
        )));
      }
      container.replaceChildren.apply(container, boxes);
    }

    send('ready');
  `;
}
