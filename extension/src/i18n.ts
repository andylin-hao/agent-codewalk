import type { ChangeKind, LanguagePreference, ReasoningEffort, StepRole } from "./types.js";

// User-visible strings for the walkthrough view.
//
// VS Code localizes the manifest through package.nls files, but a webview renders its
// own markup, so the sidebar needs its own table. Keys are grouped by where they appear.

export interface TopicPreset {
  readonly label: string;
  readonly prompt: string;
}

export interface Messages {
  readonly emptyTitle: string;
  readonly emptyLead: string;
  readonly emptySteps: readonly string[];
  readonly setupPrimary: string;
  readonly setupBannerStepTag: string;
  readonly setupBannerTitle: string;
  readonly setupBannerDetected: string;
  readonly setupBannerNoAgents: string;
  readonly setupBannerAction: string;
  readonly setupAgentNeedsTag: string;
  readonly setupAgentNeedsTitle: string;
  readonly setupAgentNeedsBody: string;
  readonly setupAgentNeedsAction: string;
  readonly explainBranch: string;
  readonly explainCommits: string;
  readonly chooseBase: string;
  readonly explainCommitsTitle: string;
  readonly explainNewCommitsOnly: string;
  readonly explainTopicPlaceholder: string;
  readonly explainTopicAction: string;
  readonly explainTopicTitle: string;
  readonly topicPresets: readonly TopicPreset[];
  readonly agentLabel: string;
  readonly agentAuto: string;
  readonly agentAutoNone: string;
  readonly agentMissingSuffix: string;
  readonly effortLabel: string;
  readonly efforts: Readonly<Record<ReasoningEffort, string>>;
  readonly languageLabel: string;
  readonly languages: Readonly<Record<LanguagePreference, string>>;
  readonly generatingTitle: string;
  readonly generatingMetaFiles: string;
  readonly generatingMetaTurns: string;
  readonly updateWalkthroughAction: string;
  readonly updateWalkthroughTitle: string;
  readonly updateAvailableNotice: string;
  readonly updateAvailableRebased: string;
  readonly updateSummaryHeading: string;
  readonly updateRebasedTag: string;
  readonly updateCommitsHeading: string;
  readonly updateStatsAdded: string;
  readonly updateStatsUpdated: string;
  readonly updateStatsShifted: string;
  readonly updateStatusAdded: string;
  readonly updateStatusUpdated: string;
  readonly updateQaCodeChangedNotice: string;
  readonly updateUnavailableError: string;
  readonly cancel: string;
  readonly reload: string;
  readonly progressLabel: string;
  readonly previous: string;
  readonly next: string;
  readonly orderByFile: string;
  readonly orderByGraph: string;
  readonly graphLead: string;
  readonly keyboardHint: string;
  readonly overview: string;
  readonly overviewTab: string;
  readonly stepsTab: string;
  readonly backToOverview: string;
  readonly startReading: string;
  readonly enterChapter: string;
  readonly problemHeading: string;
  readonly designHeading: string;
  readonly designShowMore: string;
  readonly designShowLess: string;
  readonly diagramHeading: string;
  readonly diagramHint: string;
  readonly diagramFallbackHint: string;
  readonly statsFiles: string;
  readonly statsCommits: string;
  readonly statsChapters: string;
  readonly statsBlocks: string;
  readonly chapterBlocks: string;
  readonly takeawaysHeading: string;
  readonly chaptersHeading: string;
  readonly commitsHeading: string;
  readonly compare: string;
  readonly inlineDiffToggle: string;
  readonly returnToStep: string;
  readonly allSteps: string;
  readonly chaptersGroup: string;
  readonly sessionLabel: string;
  readonly integrations: string;
  readonly delete: string;
  readonly copySummary: string;
  readonly stepCounter: string;
  readonly stepUnit: string;
  readonly runsAfter: string;
  readonly bridgeLabel: string;
  readonly entryBridgeLabel: string;
  readonly fromPreviousLabel: string;
  readonly upNextLabel: string;
  readonly visualCurrent: string;
  readonly visualKinds: Readonly<Record<"pipeline" | "branches" | "layout" | "sequence", string>>;
  readonly staleNotice: string;
  readonly relocatedNotice: string;
  readonly degradedNotice: string;
  readonly staleCompanionNotice: string;
  readonly uncoveredNotice: string;
  readonly remainingFilesTitle: string;
  readonly remainingFilesHint: string;
  readonly excludedNotice: string;
  readonly publishedNotice: string;
  readonly explanationPublishedNotice: string;
  readonly branchPublishedNotice: string;
  readonly openWalkthrough: string;
  readonly noWalkthrough: string;
  readonly explanationLabel: string;
  readonly changeLabel: string;
  readonly branchLabel: string;
  readonly askHeading: string;
  readonly askPlaceholder: string;
  readonly askSend: string;
  readonly askThinking: string;
  readonly askLensTitle: string;
  readonly askSuggestions: readonly string[];
  readonly overviewAskSuggestions: readonly string[];
  readonly pinNote: string;
  readonly pinnedNote: string;
  readonly flagQuestion: string;
  readonly flaggedQuestion: string;
  readonly userLabel: string;
  readonly assistantLabel: string;
  readonly noGitRepo: string;
  readonly noWorkspace: string;
  readonly dirtyFiles: string;
  /** Badge text for a step, by what its highlight means. */
  readonly kinds: Readonly<Record<ChangeKind, string>>;
  /** Narrative role badge labels. */
  readonly roles: Readonly<Record<StepRole, string>>;
}

const english: Messages = {
  emptyTitle: "Understand your codebase and branch clearly",
  emptyLead:
    "Generate a visual, top-down walkthrough of the current Git branch or any codebase flow, feature, or module on demand — zero token overhead during normal coding.",
  emptySteps: [
    "Run <strong>Setup Agent Integrations</strong> once so your local agent loads Agent CodeWalk.",
    "Click <strong>Explain Current Branch</strong>, or type a codebase flow, feature, or module above to generate a walkthrough.",
    "Ask follow-up questions directly on the overall design or any code block.",
  ],
  setupPrimary: "Set up agent integrations",
  setupBannerStepTag: "Step 1 · One-time setup",
  setupBannerTitle: "Connect your local agent first",
  setupBannerDetected:
    "Detected local agent(s): {0}. Run one-time local setup so they load Agent CodeWalk (future extension updates sync automatically).",
  setupBannerNoAgents:
    "Install Antigravity, Claude Code, Codex, or OpenCode CLI, then run one-time local setup below.",
  setupBannerAction: "Set up Agent Integrations",
  setupAgentNeedsTag: "Needs setup",
  setupAgentNeedsTitle: "{0} is not connected yet",
  setupAgentNeedsBody:
    "Your selected agent ({0}) was not part of the previous setup. Run setup once to add its MCP server and skill.",
  setupAgentNeedsAction: "Connect {0}",
  explainBranch: "Explain current branch",
  explainCommits: "Commits…",
  chooseBase: "Base…",
  explainCommitsTitle: "Analyzing selected commits and writing walkthrough…",
  explainNewCommitsOnly: "Explain new commits",
  explainTopicPlaceholder: "Explain codebase flow, feature, or module…",
  explainTopicAction: "Explain",
  explainTopicTitle: "Exploring codebase and writing walkthrough…",
  topicPresets: [
    {
      label: "Whole codebase flow",
      prompt: "Explain the overall architecture and end-to-end flow of this codebase",
    },
    {
      label: "Core modules",
      prompt: "Explain the core modules, their responsibilities, and how they interact",
    },
  ],
  agentLabel: "Agent",
  agentAuto: "Auto ({0})",
  agentAutoNone: "Auto (none found)",
  agentMissingSuffix: "{0} (not found)",
  effortLabel: "Effort",
  efforts: {
    default: "Default",
    low: "Low",
    medium: "Medium",
    high: "High",
    xhigh: "XHigh",
    max: "Max",
  },
  languageLabel: "Language",
  languages: {
    auto: "Auto",
    "zh-CN": "中文",
    en: "English",
  },
  generatingTitle: "Analyzing branch diff and writing walkthrough…",
  generatingMetaFiles: "{0} file(s) read",
  generatingMetaTurns: "turn {0}",
  updateWalkthroughAction: "Merge update",
  updateWalkthroughTitle: "Inspecting new commits and updating walkthrough…",
  updateAvailableNotice: "{0} new commit(s) since this walkthrough ({1})",
  updateAvailableRebased: "History updated (rebased/amended, now {0})",
  updateSummaryHeading: "Updated in v{0}",
  updateRebasedTag: "Rebased",
  updateCommitsHeading: "New commits in this update ({0})",
  updateStatsAdded: "+{0} added",
  updateStatsUpdated: "{0} updated",
  updateStatsShifted: "{0} relocated",
  updateStatusAdded: "New",
  updateStatusUpdated: "Updated",
  updateQaCodeChangedNotice: "This block changed in the latest update; prior Q&A is preserved below.",
  updateUnavailableError:
    "This walkthrough has no recorded Git commit to update from. Generate a fresh walkthrough first.",
  cancel: "Cancel",
  reload: "Reload published walkthroughs",
  progressLabel: "Progress",
  previous: "Previous",
  next: "Next",
  orderByFile: "By file",
  orderByGraph: "Flow",
  graphLead:
    "Click a chapter or parent step to expand its blocks; click again to fold. Left rails show dependencies.",
  keyboardHint: "Alt+] reads on, expanding chapters as you go. Alt+\\ switches the view.",
  overview: "Overall design",
  overviewTab: "Overview",
  stepsTab: "Code walk",
  backToOverview: "← Overview",
  startReading: "Start block-by-block walk →",
  enterChapter: "Open first code block →",
  problemHeading: "Goal",
  designHeading: "Design highlights",
  designShowMore: "Show full design notes",
  designShowLess: "Hide full design notes",
  diagramHeading: "Architecture & flow",
  diagramHint: "Click any highlighted node to jump straight to that chapter or code block.",
  diagramFallbackHint: "Visual flow synthesized from chapters. Click any node to open it.",
  statsFiles: "{0} files",
  statsCommits: "{0} commits",
  statsChapters: "{0} chapters",
  statsBlocks: "{0} blocks",
  chapterBlocks: "{0} blocks",
  takeawaysHeading: "Key takeaways & review focus",
  chaptersHeading: "Core chapters",
  commitsHeading: "Branch commits",
  compare: "Compare with before",
  inlineDiffToggle: "Inline diff",
  returnToStep: "Back to current step",
  allSteps: "All steps",
  chaptersGroup: "Design chapters",
  sessionLabel: "Walkthrough",
  integrations: "Integrations",
  delete: "Delete",
  copySummary: "Copy Q&A notes",
  stepCounter: "Step {0} of {1}",
  stepUnit: "steps",
  runsAfter: "Runs after: ",
  bridgeLabel: "Bridge",
  entryBridgeLabel: "Trigger",
  fromPreviousLabel: "From",
  upNextLabel: "Next →",
  visualCurrent: "Current",
  visualKinds: {
    pipeline: "Pipeline",
    branches: "Branches",
    layout: "Layout",
    sequence: "Sequence",
  },
  staleNotice: "This block moved or changed since publication, so nothing is highlighted.",
  relocatedNotice: "The block moved. Agent CodeWalk found exactly one match and highlighted it.",
  degradedNotice:
    "Published without a complete baseline, so the scope may include earlier changes.",
  staleCompanionNotice:
    "Published by companion {0} (current version: {1}). If this is an older saved walkthrough, regenerate it from the sidebar; if an already-open CLI session just published it, use the sidebar buttons or reconnect MCP / restart that old CLI session.",
  uncoveredNotice: "Changes with no explanation:",
  remainingFilesTitle: "Other changed files outside core narrative ({0})",
  remainingFilesHint:
    "Omitted to keep the walkthrough focused on core logic. Click any file to inspect it.",
  excludedNotice: "Changed but not shown as code:",
  publishedNotice: "Agent CodeWalk: “{0}” is ready with {1} step(s).",
  explanationPublishedNotice: "Agent CodeWalk: an explanation of “{0}” is ready with {1} step(s).",
  branchPublishedNotice: "Agent CodeWalk: branch walkthrough “{0}” is ready with {1} step(s).",
  openWalkthrough: "Open walkthrough",
  noWalkthrough: "There is no active Agent CodeWalk walkthrough.",
  explanationLabel: "Explanation",
  changeLabel: "Change",
  branchLabel: "Branch",
  askHeading: "Ask about this",
  askPlaceholder: "Ask a follow-up question about this block or design…",
  askSend: "Ask",
  askThinking: "Asking local agent (read-only)…",
  askLensTitle: "Ask",
  askSuggestions: [
    "Why was it designed this way?",
    "What edge cases or risks exist here?",
    "Who calls or depends on this?",
  ],
  overviewAskSuggestions: [
    "What are the key invariants or riskiest edge cases here?",
    "What design trade-offs or alternatives were considered?",
    "How do the modules interact end to end?",
  ],
  pinNote: "Pin",
  pinnedNote: "Pinned",
  flagQuestion: "Flag question",
  flaggedQuestion: "Flagged ?",
  userLabel: "You",
  assistantLabel: "Agent",
  noGitRepo: "Open a Git repository to explain a branch",
  noWorkspace: "Open a workspace folder to explain code",
  dirtyFiles: "{0} uncommitted",
  kinds: {
    add: "added",
    modify: "modified",
    delete: "deleted",
    rename: "renamed",
    context: "context",
  },
  roles: {
    chapter: "Chapter",
    entry: "Entry",
    core: "Core",
    data: "Data",
    wiring: "Wiring",
    guard: "Guard",
    test: "Test",
    context: "Context",
  },
};

const simplifiedChinese: Messages = {
  emptyTitle: "清晰读懂代码库与分支逻辑",
  emptyLead:
    "按需生成当前 Git 分支，或整个代码库、任意功能/模块的「架构图 + 核心脉络」讲解，日常写代码零额外 token 消耗。",
  emptySteps: [
    "运行一次 <strong>配置 Agent 集成</strong>，让本机 Agent 加载 Agent CodeWalk。",
    "点击上方 <strong>讲解当前分支</strong>，或在输入框直接描述想了解的整体流程、功能或模块。",
    "在总体设计或任意代码块下方随时输入问题对话追问。",
  ],
  setupPrimary: "配置 Agent 集成",
  setupBannerStepTag: "第 1 步 · 首次配置",
  setupBannerTitle: "先完成一次本地 Agent 接入",
  setupBannerDetected:
    "已检测到本机 Agent：{0}。点下方完成一次本地安装后，即可一键生成代码讲解（之后插件升级会自动同步）。",
  setupBannerNoAgents:
    "请先安装 Antigravity、Claude Code、Codex 或 OpenCode CLI，再点击下方完成一次本地接入。",
  setupBannerAction: "一键配置 Agent 集成",
  setupAgentNeedsTag: "待接入",
  setupAgentNeedsTitle: "{0} 尚未接入 Agent CodeWalk",
  setupAgentNeedsBody:
    "当前选择的 {0} 还未写入本地 MCP 与 skill 配置，点下方即可为其补齐集成。",
  setupAgentNeedsAction: "为 {0} 配置集成",
  explainBranch: "讲解当前分支",
  explainCommits: "讲提交…",
  chooseBase: "基线…",
  explainCommitsTitle: "正在分析所选新提交并生成讲解…",
  explainNewCommitsOnly: "只讲新提交",
  explainTopicPlaceholder: "输入想讲解的整体流程、功能、组件或模块…",
  explainTopicAction: "讲解",
  explainTopicTitle: "正在探索代码库并生成流程讲解…",
  topicPresets: [
    {
      label: "整体架构与流程",
      prompt: "讲解当前代码库的整体架构与端到端核心流程",
    },
    {
      label: "核心模块关系",
      prompt: "讲解当前代码库的核心模块职责与它们之间的交互链路",
    },
  ],
  agentLabel: "Agent",
  agentAuto: "自动（{0}）",
  agentAutoNone: "自动（未检测到）",
  agentMissingSuffix: "{0}（未检测到）",
  effortLabel: "思考",
  efforts: {
    default: "默认",
    low: "低",
    medium: "中",
    high: "高",
    xhigh: "极高",
    max: "最大",
  },
  languageLabel: "语言",
  languages: {
    auto: "自动",
    "zh-CN": "中文",
    en: "English",
  },
  generatingTitle: "正在分析分支 Diff 并生成脉络讲解…",
  generatingMetaFiles: "已读 {0} 个文件",
  generatingMetaTurns: "第 {0} 轮",
  updateWalkthroughAction: "合并更新",
  updateWalkthroughTitle: "正在分析新提交并增量更新讲解…",
  updateAvailableNotice: "检测到 {0} 个新提交（{1}）",
  updateAvailableRebased: "提交历史已变更（变基/修改提交，当前 {0}）",
  updateSummaryHeading: "v{0} 增量更新",
  updateRebasedTag: "已变基",
  updateCommitsHeading: "本次更新涵盖的新提交（{0}）",
  updateStatsAdded: "+{0} 新增",
  updateStatsUpdated: "{0} 已更新",
  updateStatsShifted: "{0} 自动重定位",
  updateStatusAdded: "新增",
  updateStatusUpdated: "已更新",
  updateQaCodeChangedNotice: "该步骤代码已随本次新提交更新，下方保留历史追问供参考。",
  updateUnavailableError: "当前讲解未记录基线提交，无法增量更新，请先重新生成一次讲解。",
  cancel: "取消",
  reload: "重新加载已发布的讲解",
  progressLabel: "进度",
  previous: "上一步",
  next: "下一步",
  orderByFile: "按文件",
  orderByGraph: "流程图",
  graphLead: "点击带三角的章节或步骤可展开细项，再点一次收起；左侧连线表示逻辑依赖关系。",
  keyboardHint: "Alt+] 继续往下读，遇到章节会自动展开；Alt+\\ 切换视图。",
  overview: "总体设计",
  overviewTab: "总体设计",
  stepsTab: "逐块讲解",
  backToOverview: "← 总体设计",
  startReading: "开始逐块阅读 →",
  enterChapter: "进入本章第 1 块代码 →",
  problemHeading: "目标",
  designHeading: "设计要点",
  designShowMore: "展开完整设计说明",
  designShowLess: "收起完整设计说明",
  diagramHeading: "架构与流转图",
  diagramHint: "点击图中高亮节点，直接跳转到对应章节或代码块。",
  diagramFallbackHint: "根据章节脉络生成的结构图，点击节点即可跳转。",
  statsFiles: "{0} 文件",
  statsCommits: "{0} 提交",
  statsChapters: "{0} 章节",
  statsBlocks: "{0} 代码块",
  chapterBlocks: "{0} 块",
  takeawaysHeading: "关键要点与 Review 关注点",
  chaptersHeading: "核心章节脉络",
  commitsHeading: "分支提交记录",
  compare: "与修改前对比",
  inlineDiffToggle: "行内 Diff",
  returnToStep: "回到当前步骤",
  allSteps: "全部步骤",
  chaptersGroup: "设计章节",
  sessionLabel: "讲解记录",
  integrations: "集成",
  delete: "删除",
  copySummary: "复制追问与批注",
  stepCounter: "第 {0} 步，共 {1} 步",
  stepUnit: "步",
  runsAfter: "承接自：",
  bridgeLabel: "承接",
  entryBridgeLabel: "入口",
  fromPreviousLabel: "承接自",
  upNextLabel: "下一步 →",
  visualCurrent: "当前",
  visualKinds: {
    pipeline: "流水线",
    branches: "分支决策",
    layout: "结构布局",
    sequence: "交互时序",
  },
  staleNotice: "该代码块在发布后移动或改变，因此没有高亮任何位置。",
  relocatedNotice: "代码块已移动。Agent CodeWalk 找到唯一匹配并高亮了它。",
  degradedNotice: "发布时没有完整的 baseline，范围可能包含更早的修改。",
  staleCompanionNotice:
    "该讲解由旧版 companion {0} 发布（当前版本 {1}）。若是升级前生成的旧讲解，点击侧边栏重新生成即可；若是旧 CLI 会话刚发布的，直接改用侧边栏按钮，或重连 MCP / 重启该旧会话即可生效。",
  uncoveredNotice: "没有讲解的修改：",
  remainingFilesTitle: "其余未展开的变更文件（{0}）",
  remainingFilesHint: "纯核心脉络模式已跳过样板与次要改动，点击文件名可随时查看。",
  excludedNotice: "有修改但不作为代码展示：",
  publishedNotice: "Agent CodeWalk：“{0}”已就绪，共 {1} 步。",
  explanationPublishedNotice: "Agent CodeWalk：关于“{0}”的讲解已就绪，共 {1} 步。",
  branchPublishedNotice: "Agent CodeWalk：分支讲解“{0}”已就绪，共 {1} 步。",
  openWalkthrough: "打开讲解",
  noWalkthrough: "当前没有正在播放的 Agent CodeWalk 讲解。",
  explanationLabel: "代码讲解",
  changeLabel: "代码修改",
  branchLabel: "分支讲解",
  askHeading: "就这里追问",
  askPlaceholder: "对这一段代码或设计有疑问？直接提问…",
  askSend: "追问",
  askThinking: "正在调用本机 Agent 只读分析…",
  askLensTitle: "追问",
  askSuggestions: [
    "为什么要这样设计而不是改旧逻辑？",
    "这里有哪些边界情况或潜在风险？",
    "上下游还有哪些地方调用或依赖这里？",
  ],
  overviewAskSuggestions: [
    "这里最关键的不变量或边界风险是什么？",
    "这套设计有哪些权衡或替代方案？",
    "端到端的数据或调用链路是怎样的？",
  ],
  pinNote: "钉选",
  pinnedNote: "已钉选",
  flagQuestion: "标记疑问",
  flaggedQuestion: "待确认 ?",
  userLabel: "我",
  assistantLabel: "Agent",
  noGitRepo: "打开 Git 仓库即可讲解当前分支",
  noWorkspace: "请先打开工作区目录后再生成讲解",
  dirtyFiles: "{0} 处未提交",
  kinds: {
    add: "新增",
    modify: "修改",
    delete: "删除",
    rename: "重命名",
    context: "上下文",
  },
  roles: {
    chapter: "章节",
    entry: "入口",
    core: "核心",
    data: "数据",
    wiring: "连接",
    guard: "防护",
    test: "测试",
    context: "上下文",
  },
};

/**
 * Chooses the table for an editor language tag such as `zh-cn` or `en-us`.
 *
 * @param language The value of `vscode.env.language`.
 * @returns The matching table, or English when the language is not translated.
 */
export function messagesFor(language: string): Messages {
  return language.toLowerCase().startsWith("zh") ? simplifiedChinese : english;
}

/** Parses a stored setting value into a valid language preference. */
export function parseLanguagePreference(value: unknown): LanguagePreference {
  if (value === "zh-CN" || value === "en") {
    return value;
  }
  return "auto";
}

/** Resolves the effective BCP-47 language tag from user preference and editor locale. */
export function resolveLanguage(preference: LanguagePreference, editorLanguage: string): string {
  return preference === "auto" ? editorLanguage : preference;
}

/** Substitutes `{0}`, `{1}`, … in a message. */
export function format(template: string, ...values: readonly (string | number)[]): string {
  return template.replaceAll(/\{(\d+)\}/gu, (match, index: string) => {
    const value = values[Number(index)];
    return value === undefined ? match : String(value);
  });
}
