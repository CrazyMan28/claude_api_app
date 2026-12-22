import type { Effort, ModelInfo, TokenUsage, Provider } from './models'

/**
 * Persisted conversation history uses the exact block shapes the Messages API
 * returned (thinking signatures, fallback blocks, tool_use ids...) so a resumed
 * session replays append-only history the API accepts. The renderer only reads
 * the fields it renders, so it types blocks loosely here.
 */
export interface ApiBlock {
  type: string
  [key: string]: unknown
}

export interface NativeTurn {
  credentialRevision?: string
  provider: Provider
  profileId: string | null
  model: string
  prefixHash: string
  items: unknown[]
}

export interface ApiMessage {
  provider?: Provider
  model?: string
  profileId?: string | null
  native?: NativeTurn
  role: 'user' | 'assistant'
  content: string | ApiBlock[]
}

export type ApprovalMode = 'ask' | 'auto-edits' | 'auto' | 'read-only'

export interface ToolMeta {
  /** unified diff for file writes/edits */
  diff?: string
  path?: string
  status: 'ok' | 'error' | 'denied' | 'interrupted'
  durationMs?: number
  /** legacy (pre-1.1) `task` runs: model + usage of the inline subagent */
  subagent?: { model: string; usage: TokenUsage; cost: number | null; steps: number }
  /** `task` (and agent_* tools): the subagent this call created or addressed */
  agentId?: string
  /** run_command / command_* tools: the background job this call started or addressed */
  jobId?: string
}

export interface MessageUsageRecord {
  provider?: Provider
  profileId?: string | null
  /** index into Session.messages of the assistant message */
  index: number
  model: string
  usage: TokenUsage
  cost: number | null
  stopReason: string | null
}

export interface Session {
  id: string
  title: string
  createdAt: number
  updatedAt: number
  projectDir: string | null
  model: string
  effort: Effort
  /** API profile this session bills to (null: the default profile) */
  profileId?: string | null
  messages: ApiMessage[]
  toolMeta: Record<string, ToolMeta>
  usage: MessageUsageRecord[]
  /** estimated cost of every subagent (any depth) this session spawned */
  subagentCost?: number
  /** last run outcome, used to offer "Continue" */
  lastStop?: RunEndStatus
  /** an ask_user_question card waiting for answers (survives restarts) */
  pendingQuestion?: PendingQuestion | null
  /** the main agent's plan for this chat (written only by the todo_write tool) */
  todos?: TodoItem[]
}

export interface SessionSummary {
  id: string
  title: string
  updatedAt: number
  projectDir: string | null
  model: string
  profileId: string | null
  messageCount: number
  cost: number
}

// ---------------------------------------------------------------- subagents

export type SubagentStatus = 'queued' | 'running' | 'waiting' | 'completed' | 'failed' | 'cancelled' | 'interrupted'
export type DelegationMode = 'wait' | 'background'
export type WorkStrategy = 'shared' | 'worktree' | 'serialized'

export interface WorktreeInfo {
  /** absolute path of the git worktree the agent works in */
  path: string
  branch: string
  /** commit the worktree started from (a snapshot of uncommitted changes when there were any) */
  baseCommit: string
  /** the main working tree */
  repoRoot: string
  state: 'active' | 'integrated' | 'discarded' | 'conflict'
  conflictFiles?: string[]
  /** the main tree had uncommitted changes that were snapshotted into the base */
  snapshotOfUncommitted?: boolean
}

export interface SubagentSummary {
  parentProvider?: Provider
  id: string
  sessionId: string
  /** null: spawned by the main agent */
  parentId: string | null
  /** 1 = child of the main agent */
  depth: number
  description: string
  /** custom agent definition (from a plugin) this agent runs as */
  agentType: string | null
  model: string
  effort: Effort
  profileId: string | null
  mode: DelegationMode
  strategy: WorkStrategy
  status: SubagentStatus
  /** what a waiting/queued agent is waiting for */
  waitingFor: 'slot' | 'approval' | 'subagent' | 'lock' | null
  createdAt: number
  startedAt: number | null
  endedAt: number | null
  /** directory the agent's tools are confined to (the project, or its worktree) */
  workDir: string | null
  worktree: WorktreeInfo | null
  usage: TokenUsage
  cost: number | null
  steps: number
  maxSteps: number
  error: string | null
  hasReport: boolean
  /** background result has been handed to the parent */
  delivered: boolean
  retryOf: string | null
  lastActivity: string | null
  /** the parent's tool_use that created this agent */
  parentToolUseId: string | null
}

export interface SubagentRecord extends SubagentSummary {
  toolAllowlist?: string[]
  prompt: string
  messages: ApiMessage[]
  toolMeta: Record<string, ToolMeta>
  usageRecords: MessageUsageRecord[]
  report: string | null
}

export interface DelegationRoute {
  enabled: boolean
  profileId: string | null
  allowedModels: string[]
  defaultModel: string
  defaultEffort: Effort
}

export interface SubagentSettings {
  openai?: { allowedModels: string[]; defaultModel: string; defaultEffort: Effort }
  crossProvider?: Record<Provider, DelegationRoute>
  /** models the main agent may choose for subagents (enforced by the runtime) */
  allowedModels: string[]
  allowedEfforts: Effort[]
  /** used when the delegating agent does not pick one */
  defaultModel: string
  defaultEffort: Effort
  maxConcurrent: number
  /** 1 = only the main agent may delegate; 2 = subagents may delegate once more... */
  maxDepth: number
  maxStepsPerSubagent: number
  /** USD per subagent run, estimated (0 = none) */
  limitPerSubagent: number
  /** USD across all subagents of one session, estimated (0 = none) */
  limitSubagentsPerSession: number
  /** hand background results to the main agent automatically when it is idle */
  autoContinue: boolean
}

// ---------------------------------------------------------------- background command jobs

export type JobStatus = 'running' | 'completed' | 'failed' | 'timed_out' | 'cancelled' | 'interrupted'

export interface JobSettings {
  /** how long run_command waits in the foreground before moving the command to the background */
  defaultForegroundSeconds: number
  /** upper bound for timeout_seconds / command_wait */
  maxForegroundSeconds: number
  /** process deadline used when the agent does not pass max_runtime_seconds */
  defaultMaxRuntimeSeconds: number
  /** hard cap for max_runtime_seconds and command_extend_timeout */
  maxRuntimeCapSeconds: number
  /** running jobs across Forge (foreground commands included) */
  maxConcurrentJobs: number
  /** what Stop does to the background jobs of the stopped agent and its subagents */
  stopPolicy: 'kill' | 'keep'
  /** start the idle main agent automatically when one of its jobs finishes */
  autoContinue: boolean
}

export interface JobSummary {
  id: string
  sessionId: string
  /** null: started by the main agent */
  agentId: string | null
  agentLabel: string
  command: string
  cwd: string
  toolUseId: string | null
  status: JobStatus
  pid: number | null
  startedAt: number
  endedAt: number | null
  exitCode: number | null
  foregroundTimeoutSec: number
  maxRuntimeSec: number
  /** returned to the agent before it finished (run_in_background or foreground timeout) */
  background: boolean
  error: string | null
  /** characters of output captured so far */
  outputChars: number
  /** the agent has received the final result (foreground, command_wait/status or notification) */
  delivered: boolean
}

export interface JobOutput {
  text: string
  /** where `text` starts in the stream */
  offset: number
  /** pass back as `offset` to read only what came after */
  nextOffset: number
  /** older output was dropped from memory (bounded buffer) */
  truncatedBefore: boolean
  total: number
  status: JobStatus
}

// ---------------------------------------------------------------- settings / profiles

export interface Settings {
  defaultModel: string
  defaultEffort: Effort
  approvalMode: ApprovalMode
  /** use `fallbacks: "default"` on models that support it */
  refusalFallback: boolean
  subagents: SubagentSettings
  /** background command execution (run_command timeouts and jobs) */
  jobs: JobSettings
  maxStepsPerRun: number
  /** 0 = no limit (USD, estimated) */
  limitPerSession: number
  limitDaily: number
  limitMonthly: number
  lastProjectDir: string | null
  /** read skills/commands/agents from <project>/.claude/ */
  loadProjectClaudeDir: boolean
  /** phone access over Tailscale; off until the user turns it on */
  remote: RemoteSettings
  /** built-in computer-use engine (desktop + Chrome control through a bundled MCP server) */
  computerUse: ComputerUseSettings
  /** width of the right side panel in px (desktop) */
  panelWidth: number
}

export interface ComputerUseSettings {
  /** the built-in "Computer Use" MCP server is offered to projects */
  enabled: boolean
  /** start the engine when Forge starts */
  autoStart: boolean
}

export type ComputerUseState = 'not_installed' | 'installing' | 'stopped' | 'starting' | 'running' | 'attached' | 'error'

export const MAC_PERMISSION_KINDS = ['accessibility', 'screen', 'automation-excel', 'automation-word', 'automation-powerpoint', 'automation-system-events'] as const
export type MacPermissionKind = typeof MAC_PERMISSION_KINDS[number]
export type MacPermissionState = 'granted' | 'denied' | 'not_determined' | 'restricted' | 'not_required'
/** Reported by the native helper itself, whose permissions can differ from Electron's. */
export interface ComputerUsePermissions {
  owner: string
  accessibility: MacPermissionState
  screen: MacPermissionState
  automation: { excel: MacPermissionState; word: MacPermissionState; powerpoint: MacPermissionState; systemEvents: MacPermissionState }
  applications?: { excel: boolean; word: boolean; powerpoint: boolean }
}

export interface ComputerUseStatus {
  state: ComputerUseState
  /** the bundled helper is present, or the Python engine is installed */
  installed: boolean
  /** Forge started the engine itself (false when attached to one already running, e.g. Cindro's) */
  ownProcess: boolean
  pid: number | null
  port: number
  url: string
  extensionConnected: boolean
  error: string | null
  platform: string
  runtime?: 'bundled' | 'python'
  engineBuild?: string | null
  permissions?: ComputerUsePermissions | null
  permissionError?: string | null
  /** Linux helper programs the desktop tools need, and whether each was found */
  prerequisites: { name: string; found: boolean; hint: string }[]
}

export interface ComputerUsePairing {
  code: string
  /** port the extension's "Pair with a code" connects to (Forge's 8797 unless that was busy; never Cindro's 8795) */
  port: number
  expiresAt: number
}

export interface ComputerUseApi {
  status(): Promise<ComputerUseStatus>
  install(): Promise<ComputerUseStatus>
  start(): Promise<ComputerUseStatus>
  stop(): Promise<ComputerUseStatus>
  permissions(): Promise<ComputerUsePermissions | null>
  requestPermission(kind: MacPermissionKind): Promise<ComputerUsePermissions>
  openPermissionSettings(kind: MacPermissionKind): Promise<void>
  showPermissionHelper(): Promise<void>
  chromeInfo(): Promise<ComputerUseChromeInfo>
  pairStart(): Promise<ComputerUsePairing>
  pairStop(): Promise<void>
  openExtensionsPage(): Promise<boolean>
  openExtensionFolder(): Promise<void>
  /** recent engine/install log lines */
  log(): Promise<string[]>
  onStatus(cb: (s: ComputerUseStatus) => void): () => void
  onLog(cb: (line: string) => void): () => void
  onPaired(cb: () => void): () => void
}

export interface ComputerUseChromeInfo {
  extensionPath: string
  port: number
  /** bearer token the Chrome extension must be given (from Forge's own engine config, not ~/.computer-use) */
  token: string | null
  /** browser profiles where Chrome has actually loaded Forge's extension folder (empty = not loaded yet) */
  loadedIn: string[]
}

export interface RemoteSettings {
  enabled: boolean
  port: number
}

export interface ApiProfileView {
  provider?: Provider
  id: string
  name: string
  /** masked identifier, e.g. sk-ant-api…1234 (never the key) */
  keyHint: string | null
  createdAt: number
  /** imported automatically from an older Forge version */
  imported: boolean
  /** the encrypted key exists but could not be decrypted on this system */
  unreadable: boolean
}

export interface MigrationState {
  /** an imported legacy key still needs a name (one-time prompt) */
  needsName: boolean
  profileId: string | null
  /** an api-key.bin from an older version exists but could not be decrypted (kept untouched) */
  legacyUnreadable: boolean
}

export interface RemoteDevice {
  id: string
  name: string
  createdAt: number
  lastSeen: number | null
  online: boolean
  /** the phone is long-polling for background notifications right now */
  notificationsActive: boolean
}

export interface RemoteStatus {
  enabled: boolean
  listening: boolean
  /** this PC's Tailscale address, if Tailscale is up */
  address: string | null
  /** MagicDNS name, e.g. my-pc.tailnet-1234.ts.net */
  dnsName: string | null
  port: number
  error: string | null
  devices: RemoteDevice[]
}

export interface PairingOffer {
  /** forge://pair?... link encoded in the QR code */
  link: string
  /** QR code as an SVG data URL */
  qr: string
  expiresAt: number
}

/** Present only in the Android app: the connection to the paired PC. */
export interface MobileBridge {
  host: string
  unpair(): Promise<void>
  onConnection(cb: (online: boolean) => void): () => void
  /** Android notification permission + background listener state */
  notifications?: {
    status(): Promise<{ permission: 'granted' | 'denied' | 'prompt' | 'unavailable'; background: boolean; detail: string }>
    enable(): Promise<void>
  }
  /** a notification tap asked to open this session/question */
  onOpenTarget?(cb: (target: { sessionId: string; questionId?: string }) => void): () => void
}

export interface PublicSettings extends Settings {
  hasApiKey: boolean
  /** masked hint of the default profile's key */
  keyHint: string | null
  encryptionAvailable: boolean
  profiles: ApiProfileView[]
  defaultProfileId: string | null
  migration: MigrationState
}

export interface UsageBucket {
  cost: number
  usage: TokenUsage
  requests: number
}

export interface UsageSummary {
  today: UsageBucket
  month: UsageBucket
  allTime: UsageBucket
  byModel: { model: string; cost: number; requests: number; usage: TokenUsage }[]
  byProfile: { profileId: string | null; name: string; cost: number; requests: number }[]
  unpricedRequests: number
}

/** Ledger totals for one session, split by agent (no double counting). */
export interface SessionUsage {
  total: UsageBucket
  main: UsageBucket
  subagents: UsageBucket
  byAgent: Record<string, UsageBucket>
  byModel: { model: string; cost: number; requests: number }[]
  /** API profiles this session billed to (a session can switch profiles while idle) */
  byProfile: { profileId: string | null; name: string; cost: number; requests: number }[]
}

export type RunEndStatus = 'completed' | 'stopped' | 'error' | 'max_tokens' | 'refusal' | 'limit' | 'max_steps'

export interface ApprovalRequest {
  requestId: string
  sessionId: string
  toolUseId: string
  tool: string
  summary: string
  input: Record<string, unknown>
  diff?: string
  /** null/undefined: the main agent */
  agentId?: string | null
  agentName?: string
  /** approval category ("edit", "exec", "mcp", "hook", "integrate") */
  kind?: string
}

export type ApprovalDecision = 'approve' | 'deny' | 'always'

// ---------------------------------------------------------------- ask_user_question

export interface QuestionOption {
  label: string
  description?: string
}

export interface QuestionItem {
  id: string
  header: string
  question: string
  description?: string
  type: 'single' | 'multi' | 'text'
  options: QuestionOption[]
  allowOther: boolean
  required: boolean
  placeholder?: string
}

export interface QuestionAnswer {
  id: string
  /** chosen option labels (single: at most one) */
  selected: string[]
  /** free text for "Other" */
  other?: string
  /** free-text answer for type "text" */
  text?: string
}

export interface PendingQuestion {
  id: string
  sessionId: string
  toolUseId: string
  questions: QuestionItem[]
  createdAt: number
  status: 'pending' | 'answered' | 'cancelled'
  answeredBy?: 'desktop' | 'phone'
  answers?: QuestionAnswer[]
}

// ---------------------------------------------------------------- todos

export type TodoStatus = 'pending' | 'in_progress' | 'completed'

/** One step of the agent's plan. Only the agent writes these; the user sees them read-only. */
export interface TodoItem {
  id: string
  /** imperative form, e.g. "Run the tests" */
  content: string
  /** present continuous form shown while in progress, e.g. "Running the tests" */
  activeForm: string
  status: TodoStatus
}

// ---------------------------------------------------------------- MCP

export type McpTransport = 'http' | 'sse' | 'stdio'

export interface McpServerConfig {
  id: string
  name: string
  transport: McpTransport
  url?: string
  command?: string
  args?: string[]
  cwd?: string
  /** legacy (≤ this version's first build): plaintext stdio env; migrated into the encrypted store on load, never sent to the renderer */
  env?: Record<string, string>
  /** names of the stdio server's environment variables (values are stored encrypted) */
  envNames?: string[]
  /** master switch */
  enabled: boolean
  /** exposed in every project unless a project overrides it */
  enabledByDefault: boolean
  /** OAuth 2.1 (authorization code + PKCE) */
  oauth: boolean
  oauthScopes?: string
  /** pre-registered public client id (skips dynamic registration) */
  oauthClientId?: string
  /** names of secret headers stored encrypted (e.g. X-Gateway-Token) */
  headerNames: string[]
  /** headers a plugin declared with ${VAR} placeholders that still need a value from the user */
  requiredHeaders?: string[]
  /** a static bearer token is stored encrypted */
  hasBearer: boolean
  /** local stdio servers only run after the user explicitly authorizes the exact command */
  stdioAuthorized: boolean
  /** run tools that declare readOnlyHint without asking (otherwise every call follows the approval mode) */
  trustReadOnlyHints: boolean
  /** 'computer-use': the built-in engine server, managed in Settings → Computer use */
  preset: 'k2-gateway' | 'computer-use' | null
  /** declared by an installed plugin */
  pluginId: string | null
  /** plugin servers: hash of the declaration this config was reviewed against (changes reset it) */
  declHash?: string
  createdAt: number
}

export interface McpServerStatus {
  state: 'disabled' | 'disconnected' | 'connecting' | 'connected' | 'needs_auth' | 'needs_authorization' | 'error'
  error: string | null
  toolCount: number
  serverInfo: { name: string; version: string } | null
  protocolVersion: string | null
  oauth: { signedIn: boolean; expiresAt: number | null; scope: string | null } | null
  lastConnectedAt: number | null
}

export interface McpServerView extends McpServerConfig {
  status: McpServerStatus
}

export interface McpServerInput {
  name: string
  transport: McpTransport
  url?: string
  command?: string
  args?: string[]
  cwd?: string
  env?: Record<string, string>
  oauth: boolean
  oauthScopes?: string
  oauthClientId?: string
  /** header name → value. Values are write-only; an empty value keeps the saved one. */
  headers?: Record<string, string>
  removeHeaders?: string[]
  /** undefined keeps, null removes, string sets */
  bearerToken?: string | null
  enabledByDefault: boolean
  trustReadOnlyHints: boolean
  preset?: 'k2-gateway' | null
}

export interface McpToolInfo {
  /** the name the model sees: mcp__<server>__<tool> */
  name: string
  serverId: string
  originalName: string
  title: string | null
  description: string
  readOnly: boolean
  destructive: boolean
}

export interface McpProjectState {
  projectDir: string
  /** server id → explicit override (absent: server default) */
  overrides: Record<string, boolean>
}

// ---------------------------------------------------------------- plugins

export interface MarketplacePluginEntry {
  name: string
  description: string | null
  version: string | null
  author: string | null
  sourceSupported: boolean
  unsupportedReason: string | null
  installedId: string | null
  installedVersion: string | null
  updateAvailable: boolean
}

export interface MarketplaceView {
  id: string
  name: string
  /** owner/repo[@ref] or a local folder */
  source: string
  sourceType: 'github' | 'local'
  trusted: boolean
  description: string | null
  owner: string | null
  plugins: MarketplacePluginEntry[]
  lastFetched: number | null
  error: string | null
}

export interface HookSummary {
  event: string
  matcher: string | null
  command: string
  condition: string | null
  async: boolean
  timeout: number | null
  supported: boolean
  reason: string | null
}

export interface PluginComponentSummary {
  skills: { name: string; description: string }[]
  commands: { name: string; description: string }[]
  agents: { name: string; description: string; model: string | null }[]
  hooks: HookSummary[]
  mcpServers: string[]
}

export interface InstalledPluginView {
  id: string
  name: string
  marketplaceId: string
  marketplaceName: string
  version: string | null
  description: string | null
  enabled: boolean
  scope: 'user' | 'project'
  projects: string[]
  installedAt: number
  updatedAt: number
  components: PluginComponentSummary
  /** the user approved running this plugin's hook commands (for their current content) */
  hooksApproved: boolean
  /** components Forge cannot run, with reasons */
  unsupported: string[]
}

export interface SlashCommandInfo {
  /** what to type after "/", e.g. "shared-tools:memory-orchestrate" */
  name: string
  description: string | null
  argumentHint: string | null
  source: 'plugin' | 'project'
}

export interface SkillInfo {
  name: string
  description: string
  source: string
}

// ---------------------------------------------------------------- events

/** Events streamed from the main process for one session. `agentId` marks subagent activity. */
export type AgentEvent =
  | { type: 'run_start' }
  | { type: 'stream_start'; model: string; agentId?: string }
  | { type: 'block_start'; index: number; blockType: string; name?: string; id?: string; agentId?: string }
  | { type: 'text_delta'; index: number; text: string; agentId?: string }
  | { type: 'thinking_delta'; index: number; text: string; agentId?: string }
  | { type: 'input_delta'; index: number; partial: string; agentId?: string }
  | { type: 'stream_end'; agentId?: string }
  | { type: 'messages_appended'; messages: ApiMessage[]; usage?: MessageUsageRecord; agentId?: string; /** index of the first appended message in the full history (lets clients skip what a snapshot already had) */ startIndex?: number }
  | { type: 'tool_running'; toolUseId: string; name: string; agentId?: string }
  | { type: 'tool_meta'; toolUseId: string; meta: ToolMeta; agentId?: string }
  /** legacy inline subagent log line (pre-1.1 sessions only) */
  | { type: 'subagent_progress'; parentToolUseId: string; text: string }
  | { type: 'subagent_update'; agent: SubagentSummary }
  | { type: 'job_update'; job: JobSummary }
  | { type: 'approval'; request: ApprovalRequest }
  | { type: 'approval_resolved'; requestId: string }
  | { type: 'question'; question: PendingQuestion }
  | { type: 'question_resolved'; question: PendingQuestion }
  /** the main agent replaced its todo list */
  | { type: 'todos_update'; todos: TodoItem[] }
  | { type: 'notice'; level: 'info' | 'warn' | 'error'; message: string; agentId?: string }
  | { type: 'run_end'; status: RunEndStatus; error?: string }

export interface GitStatus {
  isRepo: boolean
  branch: string | null
  ahead: number
  behind: number
  files: { path: string; index: string; worktree: string }[]
  error?: string
}

export interface GitCommit {
  hash: string
  subject: string
  author: string
  date: string
}

/** Git view of one subagent: its worktree, or a labelled view of the shared tree. */
export interface SubagentGitView {
  strategy: WorkStrategy
  worktree: WorktreeInfo | null
  status: GitStatus | null
  /** worktree agents: everything they changed relative to their base */
  diff: string
  log: GitCommit[]
  /** git commands this agent ran (from its own tool activity) */
  gitActivity: { tool: string; summary: string; ok: boolean }[]
}

/** What a config:changed event is about. */
export type ConfigChange = 'mcp' | 'plugins' | 'settings' | 'models'

export interface ApiKeyTestResult {
  ok: boolean
  message: string
  models?: string[]
}

/** Every model Forge knows about, with what it learned from the providers. */
export interface ModelCatalogView {
  models: ModelInfo[]
  /** names of models that appeared since Forge started */
  added: string[]
  /** when a provider's model list was last read successfully */
  checkedAt: number | null
}

export interface ForgeApi {
  onMenuAction?(cb: (action: 'new-session' | 'settings' | 'toggle-panel') => void): () => void
  getSettings(): Promise<PublicSettings>
  updateSettings(patch: Partial<Settings>): Promise<PublicSettings>
  /** legacy single-key API: saves to the default profile (creating one) */
  setApiKey(key: string): Promise<PublicSettings>
  clearApiKey(): Promise<PublicSettings>
  testApiKey(): Promise<ApiKeyTestResult>
  // API profiles (desktop only)
  addProfile(name: string, key: string, provider?: Provider): Promise<PublicSettings>
  renameProfile(id: string, name: string): Promise<PublicSettings>
  replaceProfileKey(id: string, key: string): Promise<PublicSettings>
  deleteProfile(id: string): Promise<PublicSettings>
  setDefaultProfile(id: string): Promise<PublicSettings>
  profileModels(id: string): Promise<string[] | null>
  modelCatalog(): Promise<ModelCatalogView>
  /** ask the providers for new models and prices now (desktop only) */
  refreshModels(): Promise<ModelCatalogView>
  testProfile(id: string): Promise<ApiKeyTestResult>
  /** finish the one-time naming of an imported key (null: keep "Imported API Key") */
  completeMigration(name: string | null): Promise<PublicSettings>
  listSessions(): Promise<SessionSummary[]>
  getSession(id: string): Promise<Session | null>
  createSession(opts?: { projectDir?: string | null; profileId?: string | null }): Promise<Session>
  renameSession(id: string, title: string): Promise<void>
  deleteSession(id: string): Promise<void>
  updateSession(id: string, patch: Partial<Pick<Session, 'model' | 'effort' | 'projectDir' | 'profileId'>>): Promise<Session | null>
  send(sessionId: string, text: string): Promise<void>
  continueRun(sessionId: string): Promise<void>
  stop(sessionId: string): Promise<void>
  isRunning(sessionId: string): Promise<boolean>
  respondApproval(requestId: string, decision: ApprovalDecision): Promise<void>
  // subagents
  listSubagents(sessionId: string): Promise<SubagentSummary[]>
  getSubagent(agentId: string): Promise<SubagentRecord | null>
  cancelSubagent(agentId: string): Promise<void>
  retrySubagent(agentId: string): Promise<SubagentSummary>
  discardSubagentWorktree(agentId: string): Promise<SubagentSummary>
  subagentGit(agentId: string): Promise<SubagentGitView>
  sessionUsage(sessionId: string): Promise<SessionUsage>
  // background command jobs
  listJobs(sessionId: string): Promise<JobSummary[]>
  jobOutput(jobId: string, offset?: number): Promise<JobOutput>
  killJob(jobId: string): Promise<JobSummary>
  /** desktop only: change a running job's maximum runtime (within the Settings cap) */
  extendJob(jobId: string, maxRuntimeSec: number): Promise<JobSummary>
  // ask_user_question
  pendingQuestions(): Promise<PendingQuestion[]>
  answerQuestion(questionId: string, answers: QuestionAnswer[]): Promise<PendingQuestion>
  cancelQuestion(questionId: string): Promise<PendingQuestion>
  // MCP (desktop only)
  mcpList(projectDir?: string | null): Promise<{ servers: McpServerView[]; project: McpProjectState | null }>
  mcpSave(input: McpServerInput, id?: string): Promise<McpServerView>
  mcpRemove(id: string): Promise<void>
  mcpSetEnabled(id: string, enabled: boolean): Promise<McpServerView>
  mcpAuthorizeStdio(id: string, authorized: boolean): Promise<McpServerView>
  mcpTest(id: string): Promise<McpServerView>
  mcpSignIn(id: string): Promise<McpServerView>
  mcpSignOut(id: string): Promise<McpServerView>
  mcpTools(id: string): Promise<McpToolInfo[]>
  mcpSetProjectServer(projectDir: string, id: string, enabled: boolean | null): Promise<McpProjectState>
  // plugins (desktop only, except listCommands)
  marketplaces(): Promise<MarketplaceView[]>
  addMarketplace(source: string): Promise<MarketplaceView>
  refreshMarketplace(id: string): Promise<MarketplaceView>
  removeMarketplace(id: string): Promise<void>
  trustMarketplace(id: string, trusted: boolean): Promise<MarketplaceView>
  installedPlugins(): Promise<InstalledPluginView[]>
  installPlugin(marketplaceId: string, name: string): Promise<InstalledPluginView>
  uninstallPlugin(id: string): Promise<void>
  updatePlugin(id: string): Promise<InstalledPluginView>
  setPluginEnabled(id: string, enabled: boolean): Promise<InstalledPluginView>
  setPluginScope(id: string, scope: 'user' | 'project', projects: string[]): Promise<InstalledPluginView>
  approvePluginHooks(id: string, approved: boolean): Promise<InstalledPluginView>
  listCommands(projectDir: string | null): Promise<SlashCommandInfo[]>
  listSkills(projectDir: string | null): Promise<SkillInfo[]>
  pickDirectory(): Promise<string | null>
  gitStatus(dir: string): Promise<GitStatus>
  gitDiff(dir: string, file?: string, staged?: boolean): Promise<string>
  gitLog(dir: string): Promise<GitCommit[]>
  usageSummary(): Promise<UsageSummary>
  openExternal(url: string): Promise<void>
  /** project folders already used by a session (what the phone may choose from) */
  listProjects(): Promise<string[]>
  runningSessions(): Promise<string[]>
  pendingApprovals(): Promise<ApprovalRequest[]>
  remoteStatus(): Promise<RemoteStatus>
  remoteStartPairing(): Promise<PairingOffer>
  remoteRevoke(deviceId: string): Promise<RemoteStatus>
  onAgentEvent(cb: (sessionId: string, ev: AgentEvent) => void): () => void
  /** a session was created, renamed or deleted (possibly from another device) */
  onSessionsChanged(cb: () => void): () => void
  /** MCP server status / plugin installation / settings / model catalogue changed */
  onConfigChanged(cb: (what: ConfigChange) => void): () => void
  /** built-in computer use (desktop app only; absent on the phone client) */
  computerUse?: ComputerUseApi
  platform: string
  mobile?: MobileBridge
}
