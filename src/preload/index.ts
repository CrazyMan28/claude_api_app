import { contextBridge, ipcRenderer } from 'electron'
import type { AgentEvent, ConfigChange, ComputerUseStatus, ForgeApi } from '../shared/types'

const invoke = <T>(channel: string, ...args: unknown[]): Promise<T> => ipcRenderer.invoke(channel, ...args) as Promise<T>

const api: ForgeApi = {
  onMenuAction: (cb) => {
    const listener = (_e: unknown, action: 'new-session' | 'settings' | 'toggle-panel'): void => cb(action)
    ipcRenderer.on('app:menu', listener)
    ipcRenderer.send('app:menuReady')
    return () => ipcRenderer.removeListener('app:menu', listener)
  },
  getSettings: () => invoke('settings:get'),
  updateSettings: (patch) => invoke('settings:update', patch),
  setApiKey: (key) => invoke('apikey:set', key),
  clearApiKey: () => invoke('apikey:clear'),
  testApiKey: () => invoke('apikey:test'),
  addProfile: (name, key, provider) => invoke('profiles:add', name, key, provider),
  renameProfile: (id, name) => invoke('profiles:rename', id, name),
  replaceProfileKey: (id, key) => invoke('profiles:replaceKey', id, key),
  deleteProfile: (id) => invoke('profiles:delete', id),
  setDefaultProfile: (id) => invoke('profiles:setDefault', id),
  profileModels: (id) => invoke('profiles:models', id),
  modelCatalog: () => invoke('models:catalog'),
  refreshModels: () => invoke('models:refresh'),
  testProfile: (id) => invoke('profiles:test', id),
  completeMigration: (name) => invoke('profiles:completeMigration', name),
  listSessions: () => invoke('sessions:list'),
  getSession: (id) => invoke('sessions:get', id),
  createSession: (opts) => invoke('sessions:create', opts),
  renameSession: (id, title) => invoke('sessions:rename', id, title),
  deleteSession: (id) => invoke('sessions:delete', id),
  updateSession: (id, patch) => invoke('sessions:update', id, patch),
  send: (id, text) => invoke('agent:send', id, text),
  continueRun: (id) => invoke('agent:continue', id),
  stop: (id) => invoke('agent:stop', id),
  isRunning: (id) => invoke('agent:running', id),
  respondApproval: (requestId, decision) => invoke('agent:approval', requestId, decision),
  listSubagents: (sessionId) => invoke('subagents:list', sessionId),
  getSubagent: (id) => invoke('subagents:get', id),
  cancelSubagent: (id) => invoke('subagents:cancel', id),
  retrySubagent: (id) => invoke('subagents:retry', id),
  discardSubagentWorktree: (id) => invoke('subagents:discard', id),
  subagentGit: (id) => invoke('subagents:git', id),
  sessionUsage: (id) => invoke('usage:session', id),
  listJobs: (sessionId) => invoke('jobs:list', sessionId),
  jobOutput: (jobId, offset) => invoke('jobs:output', jobId, offset),
  killJob: (jobId) => invoke('jobs:kill', jobId),
  extendJob: (jobId, secs) => invoke('jobs:extend', jobId, secs),
  pendingQuestions: () => invoke('agent:pendingQuestions'),
  answerQuestion: (id, answers) => invoke('agent:answerQuestion', id, answers, 'desktop'),
  cancelQuestion: (id) => invoke('agent:cancelQuestion', id),
  mcpList: (projectDir) => invoke('mcp:list', ...(projectDir ? [projectDir] : [])),
  mcpSave: (input, id) => invoke('mcp:save', input, id),
  mcpRemove: (id) => invoke('mcp:remove', id),
  mcpSetEnabled: (id, enabled) => invoke('mcp:setEnabled', id, enabled),
  mcpAuthorizeStdio: (id, authorized) => invoke('mcp:authorizeStdio', id, authorized),
  mcpTest: (id) => invoke('mcp:test', id),
  mcpSignIn: (id) => invoke('mcp:signIn', id),
  mcpSignOut: (id) => invoke('mcp:signOut', id),
  mcpTools: (id) => invoke('mcp:tools', id),
  mcpSetProjectServer: (projectDir, id, enabled) => invoke('mcp:setProjectServer', projectDir, id, enabled),
  marketplaces: () => invoke('plugins:marketplaces'),
  addMarketplace: (source) => invoke('plugins:addMarketplace', source),
  refreshMarketplace: (id) => invoke('plugins:refreshMarketplace', id),
  removeMarketplace: (id) => invoke('plugins:removeMarketplace', id),
  trustMarketplace: (id, trusted) => invoke('plugins:trustMarketplace', id, trusted),
  installedPlugins: () => invoke('plugins:installed'),
  installPlugin: (marketplaceId, name) => invoke('plugins:install', marketplaceId, name),
  uninstallPlugin: (id) => invoke('plugins:uninstall', id),
  updatePlugin: (id) => invoke('plugins:update', id),
  setPluginEnabled: (id, enabled) => invoke('plugins:setEnabled', id, enabled),
  setPluginScope: (id, scope, projects) => invoke('plugins:setScope', id, scope, projects),
  approvePluginHooks: (id, approved) => invoke('plugins:approveHooks', id, approved),
  listCommands: (projectDir) => invoke('plugins:commands', projectDir),
  listSkills: (projectDir) => invoke('plugins:skills', projectDir),
  pickDirectory: () => invoke('dialog:pickDirectory'),
  gitStatus: (dir) => invoke('git:status', dir),
  gitDiff: (dir, file, staged) => invoke('git:diff', dir, file, staged),
  gitLog: (dir) => invoke('git:log', dir),
  usageSummary: () => invoke('usage:summary'),
  openExternal: (url) => invoke('shell:openExternal', url),
  listProjects: () => invoke('projects:list'),
  runningSessions: () => invoke('agent:runningSessions'),
  pendingApprovals: () => invoke('agent:pendingApprovals'),
  remoteStatus: () => invoke('remote:status'),
  remoteStartPairing: () => invoke('remote:startPairing'),
  remoteRevoke: (id) => invoke('remote:revoke', id),
  onAgentEvent: (cb) => {
    const listener = (_e: unknown, sessionId: string, ev: AgentEvent): void => cb(sessionId, ev)
    ipcRenderer.on('agent:event', listener)
    return () => ipcRenderer.removeListener('agent:event', listener)
  },
  onSessionsChanged: (cb) => {
    const listener = (): void => cb()
    ipcRenderer.on('sessions:changed', listener)
    return () => ipcRenderer.removeListener('sessions:changed', listener)
  },
  onConfigChanged: (cb) => {
    const listener = (_e: unknown, what: ConfigChange): void => cb(what)
    ipcRenderer.on('config:changed', listener)
    return () => ipcRenderer.removeListener('config:changed', listener)
  },
  computerUse: {
    status: () => invoke('cu:status'),
    install: () => invoke('cu:install'),
    start: () => invoke('cu:start'),
    stop: () => invoke('cu:stop'),
    permissions: () => invoke('cu:permissions'),
    requestPermission: (kind) => invoke('cu:requestPermission', kind),
    openPermissionSettings: (kind) => invoke('cu:openPermissionSettings', kind),
    showPermissionHelper: () => invoke('cu:showPermissionHelper'),
    chromeInfo: () => invoke('cu:chromeInfo'),
    pairStart: () => invoke('cu:pairStart'),
    pairStop: () => invoke('cu:pairStop'),
    openExtensionsPage: () => invoke('cu:openExtensionsPage'),
    openExtensionFolder: () => invoke('cu:openExtensionFolder'),
    log: () => invoke('cu:log'),
    onStatus: (cb) => {
      const l = (_e: unknown, s: ComputerUseStatus): void => cb(s)
      ipcRenderer.on('cu:status', l)
      return () => ipcRenderer.removeListener('cu:status', l)
    },
    onLog: (cb) => {
      const l = (_e: unknown, line: string): void => cb(line)
      ipcRenderer.on('cu:log', l)
      return () => ipcRenderer.removeListener('cu:log', l)
    },
    onPaired: (cb) => {
      const l = (): void => cb()
      ipcRenderer.on('cu:paired', l)
      return () => ipcRenderer.removeListener('cu:paired', l)
    }
  },
  platform: process.platform
}

contextBridge.exposeInMainWorld('forge', api)
