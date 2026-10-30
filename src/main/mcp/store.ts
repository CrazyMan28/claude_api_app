import { join, isAbsolute } from 'node:path'
import { promises as fs } from 'node:fs'
import { randomUUID } from 'node:crypto'
import type { McpServerConfig, McpServerInput } from '@shared/types'
import type { SecretCipher } from '../store/profiles'
import { readJson, writeFileAtomic } from '../store/fsutil'

export interface OAuthSecretState {
  tokens?: { access_token: string; token_type: string; refresh_token?: string; expires_in?: number; scope?: string; id_token?: string; obtainedAt: number }
  /** dynamically registered (or static) client */
  client?: Record<string, unknown> & { client_id: string }
  /** redirect URI the client was registered with */
  clientRedirect?: string
  verifier?: string
  discovery?: Record<string, unknown>
}

export interface ServerSecrets {
  headers?: Record<string, string>
  bearer?: string
  oauth?: OAuthSecretState
}

interface McpFile {
  version: 1
  servers: McpServerConfig[]
  /** projectDir → server id → enabled override */
  projects: Record<string, Record<string, boolean>>
}

const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,100}$/
const RESERVED_HEADERS = new Set(['host', 'content-length', 'content-type', 'accept', 'authorization', 'mcp-session-id', 'mcp-protocol-version', 'connection', 'transfer-encoding', 'cookie'])
const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]{0,100}$/

/** http only for loopback (local test servers); everything else must be https. */
export function validateServerUrl(raw: string): string {
  let u: URL
  try {
    u = new URL(raw.trim())
  } catch {
    throw new Error('Enter a full URL, e.g. https://gateway.example.com/mcp')
  }
  const loopback = ['127.0.0.1', 'localhost', '[::1]', '::1'].includes(u.hostname)
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && loopback)) throw new Error('MCP servers must use https:// (http:// is only allowed for localhost).')
  if (u.username || u.password) throw new Error('Do not put credentials in the URL; use a header or OAuth.')
  u.hash = ''
  return u.toString()
}

function cleanName(n: string): string {
  const c = String(n ?? '')
    .replace(/[\u0000-\u001f]/g, '')
    .trim()
    .slice(0, 60)
  if (!c) throw new Error('Give the server a name.')
  return c
}

/**
 * MCP server configuration. Non-secret settings live in mcp-servers.json; header values,
 * bearer tokens and OAuth tokens/clients are encrypted together in mcp-secrets.bin with the
 * OS cipher and never leave the main process.
 */
export class McpStore {
  private file: McpFile = { version: 1, servers: [], projects: {} }
  private secrets: Record<string, ServerSecrets> = {}
  private secretsUnreadable = false
  private readonly path: string
  private readonly secretsPath: string
  private secretChain: Promise<void> = Promise.resolve()

  constructor(
    dataDir: string,
    private readonly cipher: SecretCipher
  ) {
    this.path = join(dataDir, 'mcp-servers.json')
    this.secretsPath = join(dataDir, 'mcp-secrets.bin')
  }

  async load(): Promise<void> {
    const f = await readJson<McpFile>(this.path).catch(() => null)
    this.file = f && Array.isArray(f.servers) ? { version: 1, servers: f.servers, projects: f.projects ?? {} } : { version: 1, servers: [], projects: {} }
    try {
      this.secrets = JSON.parse(this.cipher.decrypt(await fs.readFile(this.secretsPath))) as Record<string, ServerSecrets>
    } catch (err) {
      this.secrets = {}
      this.secretsUnreadable = (err as NodeJS.ErrnoException).code !== 'ENOENT'
    }
  }

  get unreadable(): boolean {
    return this.secretsUnreadable
  }

  private async saveFile(): Promise<void> {
    await writeFileAtomic(this.path, JSON.stringify(this.file, null, 2))
  }

  private async saveSecrets(): Promise<void> {
    if (!this.cipher.isAvailable()) throw new Error('Secure storage is not available on this system, so MCP credentials cannot be stored.')
    const data = this.cipher.encrypt(JSON.stringify(this.secrets))
    this.secretChain = this.secretChain.catch(() => undefined).then(() => writeFileAtomic(this.secretsPath, data))
    await this.secretChain
  }

  list(): McpServerConfig[] {
    return this.file.servers.map((s) => ({ ...s }))
  }

  get(id: string): McpServerConfig | undefined {
    return this.file.servers.find((s) => s.id === id)
  }

  getSecrets(id: string): ServerSecrets {
    return this.secrets[id] ?? {}
  }

  /** Every secret value (for redacting error messages and tool output). */
  allSecretValues(): string[] {
    const out: string[] = []
    for (const s of Object.values(this.secrets)) {
      for (const v of Object.values(s.headers ?? {})) out.push(v)
      if (s.bearer) out.push(s.bearer)
      if (s.oauth?.tokens?.access_token) out.push(s.oauth.tokens.access_token)
      if (s.oauth?.tokens?.refresh_token) out.push(s.oauth.tokens.refresh_token)
    }
    return out.filter((v) => v && v.length >= 6)
  }

  async updateOAuth(id: string, fn: (o: OAuthSecretState) => void): Promise<void> {
    const s = (this.secrets[id] ??= {})
    s.oauth ??= {}
    fn(s.oauth)
    await this.saveSecrets()
  }

  /** Create or update a server from the settings form. */
  async save(input: McpServerInput, id?: string): Promise<McpServerConfig> {
    const existing = id ? this.get(id) : undefined
    if (id && !existing) throw new Error('Server not found.')
    const name = cleanName(input.name)
    const transport = input.transport
    if (!['http', 'sse', 'stdio'].includes(transport)) throw new Error('Unknown transport.')
    const cfg: McpServerConfig = {
      id: existing?.id ?? randomUUID(),
      name,
      transport,
      enabled: existing?.enabled ?? true,
      enabledByDefault: !!input.enabledByDefault,
      oauth: transport !== 'stdio' && !!input.oauth,
      headerNames: [],
      hasBearer: false,
      stdioAuthorized: false,
      trustReadOnlyHints: !!input.trustReadOnlyHints,
      preset: input.preset === 'k2-gateway' ? 'k2-gateway' : null,
      pluginId: existing?.pluginId ?? null,
      createdAt: existing?.createdAt ?? Date.now()
    }
    if (transport === 'stdio') {
      const command = String(input.command ?? '').trim()
      if (!command || command.length > 1000) throw new Error('Enter the command that starts the server.')
      const args = (input.args ?? []).map(String)
      if (args.length > 64 || args.some((a) => a.length > 4000)) throw new Error('Too many or too long arguments.')
      const env: Record<string, string> = {}
      for (const [k, v] of Object.entries(input.env ?? {})) {
        if (!ENV_KEY.test(k) || /^ANTHROPIC_/i.test(k)) throw new Error(`Invalid environment variable name: ${k}`)
        env[k] = String(v).slice(0, 8000)
      }
      if (input.cwd && !isAbsolute(input.cwd)) throw new Error('The working directory must be an absolute path.')
      cfg.command = command
      cfg.args = args
      cfg.env = env
      if (input.cwd) cfg.cwd = input.cwd
      // Changing what runs revokes the authorization: the user must approve the new command.
      const same = existing && existing.command === command && JSON.stringify(existing.args ?? []) === JSON.stringify(args) && JSON.stringify(existing.env ?? {}) === JSON.stringify(env) && existing.cwd === cfg.cwd
      cfg.stdioAuthorized = !!(same && existing?.stdioAuthorized)
    } else {
      cfg.url = validateServerUrl(String(input.url ?? ''))
      if (input.oauthScopes) cfg.oauthScopes = String(input.oauthScopes).slice(0, 500)
      if (input.oauthClientId) cfg.oauthClientId = String(input.oauthClientId).slice(0, 500)
    }
    // secrets
    const sec: ServerSecrets = { ...(this.secrets[cfg.id] ?? {}) }
    const headers: Record<string, string> = { ...(sec.headers ?? {}) }
    for (const n of input.removeHeaders ?? []) delete headers[n]
    for (const [k, v] of Object.entries(input.headers ?? {})) {
      const name = k.trim()
      if (!HEADER_NAME.test(name) || RESERVED_HEADERS.has(name.toLowerCase())) throw new Error(`"${name}" cannot be used as a custom header${name.toLowerCase() === 'authorization' ? ' (use the bearer token field or OAuth)' : ''}.`)
      if (/[\r\n]/.test(v) || v.length > 8192) throw new Error(`Invalid value for header ${name}.`)
      if (v.trim()) headers[name] = v.trim()
      else if (!(name in headers)) throw new Error(`Enter a value for header ${name}.`)
    }
    if (transport === 'stdio') {
      delete sec.headers
      delete sec.bearer
      delete sec.oauth
    } else {
      sec.headers = headers
      if (input.bearerToken === null) delete sec.bearer
      else if (typeof input.bearerToken === 'string' && input.bearerToken.trim()) {
        if (/[\r\n]/.test(input.bearerToken)) throw new Error('Invalid bearer token.')
        sec.bearer = input.bearerToken.trim()
      }
      if (sec.bearer && cfg.oauth) throw new Error('Use either OAuth or a static bearer token, not both (both use the Authorization header).')
      // the server URL changed: tokens and client registration belong to the old server
      if (existing?.url && existing.url !== cfg.url) delete sec.oauth
      if (!cfg.oauth) delete sec.oauth
    }
    cfg.headerNames = Object.keys(sec.headers ?? {})
    cfg.hasBearer = !!sec.bearer
    if (existing?.requiredHeaders?.length) cfg.requiredHeaders = existing.requiredHeaders.filter((h) => !cfg.headerNames.includes(h))
    if (cfg.preset === 'k2-gateway') {
      if (!cfg.oauth) throw new Error('K2 MCPGateway needs OAuth sign-in (layer 2) in addition to the gateway token.')
      if (!cfg.headerNames.some((h) => ['x-gateway-token', 'x-api-key', 'x-gateway-key'].includes(h.toLowerCase()))) {
        throw new Error('K2 MCPGateway needs your gateway token (layer 1) in the X-Gateway-Token header.')
      }
    }
    const hasSecrets = cfg.headerNames.length > 0 || cfg.hasBearer || !!sec.oauth
    if (hasSecrets) this.secrets[cfg.id] = sec
    else delete this.secrets[cfg.id]
    if (hasSecrets || existing) await this.saveSecrets().catch((e) => {
      if (hasSecrets) throw e
    })
    this.file.servers = existing ? this.file.servers.map((s) => (s.id === cfg.id ? cfg : s)) : [...this.file.servers, cfg]
    await this.saveFile()
    return { ...cfg }
  }

  async setEnabled(id: string, enabled: boolean): Promise<McpServerConfig> {
    const s = this.get(id)
    if (!s) throw new Error('Server not found.')
    if (enabled && s.transport !== 'stdio') validateServerUrl(s.url ?? '')
    s.enabled = enabled
    await this.saveFile()
    return { ...s }
  }

  async setStdioAuthorized(id: string, authorized: boolean): Promise<McpServerConfig> {
    const s = this.get(id)
    if (!s) throw new Error('Server not found.')
    if (s.transport !== 'stdio') throw new Error('Only local (stdio) servers need this authorization.')
    s.stdioAuthorized = authorized
    await this.saveFile()
    return { ...s }
  }

  async remove(id: string): Promise<void> {
    this.file.servers = this.file.servers.filter((s) => s.id !== id)
    for (const p of Object.values(this.file.projects)) delete p[id]
    await this.saveFile()
    if (this.secrets[id]) {
      delete this.secrets[id]
      await this.saveSecrets().catch(() => undefined)
    }
  }

  async clearOAuth(id: string): Promise<void> {
    if (this.secrets[id]?.oauth) {
      delete this.secrets[id]!.oauth
      await this.saveSecrets()
    }
  }

  projectOverrides(projectDir: string): Record<string, boolean> {
    return { ...(this.file.projects[projectDir] ?? {}) }
  }

  async setProjectServer(projectDir: string, id: string, enabled: boolean | null): Promise<Record<string, boolean>> {
    if (!this.get(id)) throw new Error('Server not found.')
    const p = (this.file.projects[projectDir] ??= {})
    if (enabled === null) delete p[id]
    else p[id] = enabled
    if (!Object.keys(p).length) delete this.file.projects[projectDir]
    await this.saveFile()
    return this.projectOverrides(projectDir)
  }

  /** Servers a project may use: globally enabled, and enabled for that project (override or default). */
  exposed(projectDir: string | null): McpServerConfig[] {
    if (!projectDir) return []
    const o = this.file.projects[projectDir] ?? {}
    return this.file.servers.filter((s) => s.enabled && (o[s.id] ?? s.enabledByDefault))
  }

  /** A plugin's .mcp.json declaration. Registered disabled; the user reviews and enables it. */
  async upsertPluginServer(pluginId: string, decl: { name: string; transport: 'http' | 'sse' | 'stdio'; url?: string; command?: string; args?: string[]; env?: Record<string, string>; headerNames?: string[] }): Promise<void> {
    const existing = this.file.servers.find((s) => s.pluginId === pluginId && s.name === decl.name)
    const cfg: McpServerConfig = {
      id: existing?.id ?? randomUUID(),
      name: decl.name.slice(0, 60),
      transport: decl.transport,
      ...(decl.url ? { url: decl.url } : {}),
      ...(decl.command ? { command: decl.command, args: decl.args ?? [], env: decl.env ?? {} } : {}),
      enabled: existing?.enabled ?? false,
      enabledByDefault: existing?.enabledByDefault ?? false,
      oauth: existing?.oauth ?? false,
      headerNames: existing?.headerNames ?? [],
      requiredHeaders: (decl.headerNames ?? []).filter((h) => !(existing?.headerNames ?? []).includes(h)),
      hasBearer: existing?.hasBearer ?? false,
      // a changed plugin command must be re-authorized
      stdioAuthorized: !!existing?.stdioAuthorized && existing.command === decl.command && JSON.stringify(existing.args ?? []) === JSON.stringify(decl.args ?? []),
      trustReadOnlyHints: existing?.trustReadOnlyHints ?? false,
      preset: existing?.preset ?? null,
      pluginId,
      createdAt: existing?.createdAt ?? Date.now()
    }
    this.file.servers = existing ? this.file.servers.map((s) => (s.id === cfg.id ? cfg : s)) : [...this.file.servers, cfg]
    await this.saveFile()
  }

  async removePluginServers(pluginId: string, keep: string[] = []): Promise<string[]> {
    const gone = this.file.servers.filter((s) => s.pluginId === pluginId && !keep.includes(s.name)).map((s) => s.id)
    for (const id of gone) await this.remove(id)
    return gone
  }
}
