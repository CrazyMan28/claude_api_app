import { z } from 'zod'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport, StreamableHTTPError } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js'
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js'
import { UnauthorizedError } from '@modelcontextprotocol/sdk/client/auth.js'
import type { Transport, FetchLike } from '@modelcontextprotocol/sdk/shared/transport.js'
import { ToolListChangedNotificationSchema, McpError, type Tool } from '@modelcontextprotocol/sdk/types.js'
import type { McpServerConfig, McpServerStatus, McpServerView, McpToolInfo } from '@shared/types'
import { defineTool, type AnyTool, type ToolOutput } from '../agent/tools'
import { truncateMiddle } from '../agent/exec'
import type { McpToolProvider } from '../agent/runtime'
import { ForgeOAuthProvider, NeedsAuthError, signIn, signOut } from './oauth'
import type { McpStore } from './store'
import { withoutProviderSecrets } from '../platform/environment'

interface Conn {
  client: Client
  transport: Transport
  tools: Tool[]
  inflight: Set<AbortController>
}

export interface McpManagerOptions {
  openExternal(url: string): Promise<void>
  onChange(): void
  /** for tests: custom fetch */
  fetch?: FetchLike
  version?: string
  /** stdio server stderr lines (for diagnostics; never shown to the model) */
  onStderr?(serverId: string, line: string): void
  /** first automatic-reconnect delay after a lost connection (doubles per attempt; default 2s) */
  reconnectBaseMs?: number
}

/** automatic reconnect attempts after a connection is lost, before waiting for the user (Test) */
const RECONNECT_ATTEMPTS = 6
const RECONNECT_MAX_MS = 60_000

const MAX_OUTPUT = 30_000
const CALL_TIMEOUT_MS = 10 * 60_000
/** hard ceiling even for a server that keeps reporting progress (a tool call can never block forever) */
const CALL_MAX_TOTAL_MS = 30 * 60_000

const slug = (s: string, max: number): string =>
  s
    .replace(/[^A-Za-z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, max) || 'x'

function sanitizeSchema(schema: unknown): Record<string, unknown> {
  if (!schema || typeof schema !== 'object') return { type: 'object', properties: {} }
  const s = { ...(schema as Record<string, unknown>) }
  delete s.$schema
  if (s.type !== 'object') return { type: 'object', properties: {} }
  if (JSON.stringify(s).length > 100_000) return { type: 'object', properties: {}, additionalProperties: true }
  return s
}

/**
 * The bundled computer-use engine also carries Cindro-only tools (memory, phone, widgets,
 * schedules, workflows…) that proxy to Cindro's daemon or duplicate Forge features. Forge offers
 * only its desktop and browser tools.
 */
const COMPUTER_USE_ALLOW: RegExp[] = [
  /^desktop_/,
  /^mouse_/,
  /^scroll(_smooth)?$/,
  /^type_text(_paced)?$/,
  /^key_(press|down|up)$/,
  /^clipboard_/,
  /^window_/,
  /^workspace_/,
  /^app_(list|launch)$/,
  /^session_info$/,
  /^browser_/,
  // Windows edition extras
  /^screen_/,
  /^click_text$/,
  /^ui_/,
  /^wait_for_screen_(change|idle)$/,
  /^input_release_all$/,
  /^(excel|word|ppt|office|sheet)_/
]

export function computerUseToolAllowed(name: string): boolean {
  return COMPUTER_USE_ALLOW.some((r) => r.test(name))
}

function emptyStatus(state: McpServerStatus['state']): McpServerStatus {
  return { state, error: null, toolCount: 0, serverInfo: null, protocolVersion: null, oauth: null, lastConnectedAt: null }
}

/**
 * MCP client manager: one connection per configured server, tool discovery (including
 * tools/list_changed), namespaced tools for the agent loop, cancellation, bounded output and
 * redaction of every stored secret from anything shown to the model or the user.
 */
export class McpManager implements McpToolProvider {
  private conns = new Map<string, Conn>()
  private statuses = new Map<string, McpServerStatus>()
  private connecting = new Map<string, Promise<void>>()
  /** namespaced tool name → original, per server (rebuilt with the tool list) */
  private nameMap = new Map<string, { serverId: string; tool: Tool }>()
  /** pending automatic reconnects after a lost connection */
  private reconnects = new Map<string, { attempt: number; timer: NodeJS.Timeout | null }>()
  private disposed = false

  constructor(
    private readonly store: McpStore,
    private readonly opts: McpManagerOptions
  ) {}

  private redact(text: string): string {
    let out = text
    for (const v of this.store.allSecretValues()) out = out.split(v).join('[redacted]')
    return out.replace(/(authorization|x-gateway-token|x-api-key|x-gateway-key)(["']?\s*[:=]\s*["']?)[^\s"',}]+/gi, '$1$2[redacted]')
  }

  private setStatus(id: string, patch: Partial<McpServerStatus>): void {
    const cur = this.statuses.get(id) ?? emptyStatus('disconnected')
    this.statuses.set(id, { ...cur, ...patch })
    this.opts.onChange()
  }

  status(id: string): McpServerStatus {
    const cfg = this.store.get(id)
    const base = this.statuses.get(id) ?? emptyStatus('disconnected')
    if (!cfg) return emptyStatus('disconnected')
    const t = this.store.getSecrets(id).oauth?.tokens
    const oauth = cfg.oauth ? { signedIn: !!t, expiresAt: t?.expires_in !== undefined ? t.obtainedAt + t.expires_in * 1000 : null, scope: t?.scope ?? null } : null
    if (!cfg.enabled) return { ...base, state: 'disabled', oauth }
    if (cfg.transport === 'stdio' && !cfg.stdioAuthorized) return { ...base, state: 'needs_authorization', error: 'This local server only runs after you authorize its command.', oauth }
    return { ...base, oauth }
  }

  views(): McpServerView[] {
    return this.store.list().map((s) => ({ ...s, status: this.status(s.id) }))
  }

  view(id: string): McpServerView {
    const s = this.store.get(id)
    if (!s) throw new Error('Server not found.')
    return { ...s, status: this.status(id) }
  }

  isConnected(id: string): boolean {
    return this.conns.has(id)
  }

  private buildTransport(cfg: McpServerConfig, kind: 'http' | 'sse' | 'stdio'): Transport {
    const sec = this.store.getSecrets(cfg.id)
    const headers: Record<string, string> = { ...(sec.headers ?? {}) }
    if (sec.bearer) headers.Authorization = `Bearer ${sec.bearer}`
    const authProvider = cfg.oauth ? new ForgeOAuthProvider(this.store, cfg.id, { interactive: false, scope: cfg.oauthScopes, clientId: cfg.oauthClientId }) : undefined
    if (kind === 'stdio') {
      const env = withoutProviderSecrets({ ...getDefaultEnvironment(), PATH: process.env.PATH, ...this.store.envOf(cfg.id) }) as Record<string, string>
      const t = new StdioClientTransport({ command: cfg.command!, args: cfg.args ?? [], env, ...(cfg.cwd ? { cwd: cfg.cwd } : {}), stderr: 'pipe' })
      t.stderr?.on('data', (d: Buffer) => this.opts.onStderr?.(cfg.id, this.redact(d.toString()).slice(0, 2000)))
      return t
    }
    const url = new URL(cfg.url!)
    if (kind === 'sse') {
      return new SSEClientTransport(url, {
        requestInit: { headers },
        authProvider,
        ...(this.opts.fetch ? { fetch: this.opts.fetch } : {}),
        eventSourceInit: {
          fetch: (u, init) => (this.opts.fetch ?? fetch)(u, { ...init, headers: { ...(init?.headers as Record<string, string>), ...headers } })
        }
      })
    }
    return new StreamableHTTPClientTransport(url, { requestInit: { headers }, authProvider, ...(this.opts.fetch ? { fetch: this.opts.fetch } : {}) })
  }

  /** Connect (once) without ever opening a browser. */
  connect(id: string): Promise<void> {
    const pending = this.connecting.get(id)
    if (pending) return pending
    if (this.conns.has(id)) return Promise.resolve()
    const p = this.doConnect(id).finally(() => this.connecting.delete(id))
    this.connecting.set(id, p)
    return p
  }

  private async doConnect(id: string): Promise<void> {
    const cfg = this.store.get(id)
    if (!cfg) throw new Error('Server not found.')
    if (!cfg.enabled) throw new Error(`${cfg.name} is disabled.`)
    if (cfg.transport === 'stdio' && !cfg.stdioAuthorized) throw new Error(`${cfg.name} is a local command that has not been authorized yet.`)
    if (cfg.transport !== 'stdio' && /\$\{/.test(cfg.url ?? '')) throw new Error(`${cfg.name} still needs its URL filled in (it came from a plugin with placeholders).`)
    this.setStatus(id, { state: 'connecting', error: null })
    const attempt = async (kind: 'http' | 'sse' | 'stdio'): Promise<Conn> => {
      const transport = this.buildTransport(cfg, kind)
      const client = new Client({ name: 'Forge', version: this.opts.version ?? '1.0.0' }, { capabilities: {} })
      await client.connect(transport, { timeout: 30_000 })
      return { client, transport, tools: [], inflight: new Set() }
    }
    let conn: Conn
    try {
      try {
        conn = await attempt(cfg.transport)
      } catch (e) {
        // Legacy servers only speak HTTP+SSE: Streamable HTTP POST gets 404/405 there.
        if (cfg.transport === 'http' && e instanceof StreamableHTTPError && (e.code === 404 || e.code === 405)) conn = await attempt('sse')
        else throw e
      }
    } catch (e) {
      const http401 = (e instanceof StreamableHTTPError && e.code === 401) || /HTTP 401|\b401\b.*Unauthorized/.test(String((e as Error)?.message))
      const needsAuth = e instanceof UnauthorizedError || e instanceof NeedsAuthError || (e as Error)?.name === 'NeedsAuthError' || http401
      const message = needsAuth
        ? cfg.oauth
          ? 'Sign-in required: press Sign in.'
          : http401 && (cfg.hasBearer || cfg.headerNames.length)
            ? 'The server rejected the saved credentials (401). Check the token or header value.'
            : 'The server requires authentication (401). Add a bearer token or header, or turn on OAuth sign-in.'
        : this.describeError(e)
      this.setStatus(id, { state: needsAuth ? 'needs_auth' : 'error', error: message, toolCount: 0 })
      throw new Error(`${cfg.name}: ${message}`)
    }
    conn.client.onclose = () => {
      // still registered = nobody asked for this close (server exit, network drop): reconnect
      if (this.conns.get(id) === conn) {
        this.conns.delete(id)
        this.rebuildNames()
        this.setStatus(id, { state: 'disconnected', error: null, toolCount: 0 })
        this.scheduleReconnect(id)
      }
    }
    this.reconnects.delete(id)
    conn.client.onerror = (err) => this.setStatus(id, { error: this.describeError(err) })
    conn.client.setNotificationHandler(ToolListChangedNotificationSchema, async () => {
      await this.refreshTools(id).catch(() => undefined)
    })
    this.conns.set(id, conn)
    const info = conn.client.getServerVersion()
    this.setStatus(id, {
      state: 'connected',
      error: null,
      serverInfo: info ? { name: String(info.name).slice(0, 100), version: String(info.version).slice(0, 50) } : null,
      protocolVersion: ((conn.transport as { protocolVersion?: string }).protocolVersion ?? null) as string | null,
      lastConnectedAt: Date.now()
    })
    await this.refreshTools(id)
  }

  private describeError(e: unknown): string {
    if (e instanceof McpError) return this.redact(`MCP error ${e.code}: ${e.message}`)
    const msg = e instanceof Error ? e.message : String(e)
    if (/ECONNREFUSED|ENOTFOUND|EAI_AGAIN|fetch failed/i.test(msg)) return this.redact(`Could not reach the server (${msg}).`)
    if (/HTTP 403/.test(msg)) return this.redact(`Access denied (403). For K2 MCPGateway this usually means the gateway token (X-Gateway-Token) is missing, invalid, or belongs to a different user than the OAuth sign-in. ${msg}`.slice(0, 800))
    return this.redact(msg).slice(0, 800)
  }

  private async refreshTools(id: string): Promise<void> {
    const conn = this.conns.get(id)
    if (!conn) return
    const tools: Tool[] = []
    let cursor: string | undefined
    for (let page = 0; page < 20; page++) {
      const r = await conn.client.listTools(cursor ? { cursor } : undefined, { timeout: 30_000 })
      tools.push(...r.tools)
      cursor = r.nextCursor
      if (!cursor || tools.length > 1000) break
    }
    const builtin = this.store.get(id)?.preset === 'computer-use'
    conn.tools = (builtin ? tools.filter((t) => computerUseToolAllowed(t.name)) : tools).slice(0, 1000)
    this.rebuildNames()
    this.setStatus(id, { toolCount: conn.tools.length })
  }

  /** Namespaced, collision-free names: mcp__<server>__<tool> (max 64 chars, API-safe). */
  private rebuildNames(): void {
    this.nameMap.clear()
    const servers = this.store.list()
    const used = new Set<string>()
    for (const s of servers) {
      const conn = this.conns.get(s.id)
      if (!conn) continue
      const dup = servers.filter((x) => slug(x.name, 20) === slug(s.name, 20)).length > 1
      const serverSlug = dup ? `${slug(s.name, 14)}_${s.id.slice(0, 5)}` : slug(s.name, 20)
      for (const t of conn.tools) {
        let name = `mcp__${serverSlug}__${slug(t.name, 64 - 7 - serverSlug.length)}`
        for (let n = 2; used.has(name); n++) name = `${name.slice(0, 60)}_${n}`
        used.add(name)
        this.nameMap.set(name, { serverId: s.id, tool: t })
      }
    }
  }

  /**
   * A connection was lost without anyone asking: reconnect with exponential back-off (never
   * opens a browser; a server that now needs sign-in or was disabled is left alone).
   */
  private scheduleReconnect(id: string): void {
    if (this.disposed) return
    const cfg = this.store.get(id)
    if (!cfg || !cfg.enabled || (cfg.transport === 'stdio' && !cfg.stdioAuthorized)) return
    const prev = this.reconnects.get(id)
    if (prev?.timer) return // one already pending
    const attempt = (prev?.attempt ?? 0) + 1
    if (attempt > RECONNECT_ATTEMPTS) {
      this.reconnects.delete(id)
      this.setStatus(id, { state: 'error', error: `Connection lost and ${RECONNECT_ATTEMPTS} automatic reconnects failed. Press Test to try again.` })
      return
    }
    const delay = Math.min(RECONNECT_MAX_MS, (this.opts.reconnectBaseMs ?? 2000) * 2 ** (attempt - 1))
    const entry: { attempt: number; timer: NodeJS.Timeout | null } = { attempt, timer: null }
    entry.timer = setTimeout(() => {
      entry.timer = null
      if (this.reconnects.get(id) !== entry || this.disposed) return
      this.connect(id).then(
        () => this.reconnects.delete(id),
        () => {
          if (this.reconnects.get(id) !== entry) return
          const st = this.statuses.get(id)?.state
          if (st === 'needs_auth') this.reconnects.delete(id)
          else this.scheduleReconnect(id)
        }
      )
    }, delay)
    entry.timer.unref?.()
    this.reconnects.set(id, entry)
    this.setStatus(id, { state: 'disconnected', error: `Connection lost; reconnecting in ${Math.round(delay / 1000)}s (attempt ${attempt}/${RECONNECT_ATTEMPTS})…` })
  }

  private cancelReconnect(id: string): void {
    const r = this.reconnects.get(id)
    if (r?.timer) clearTimeout(r.timer)
    this.reconnects.delete(id)
  }

  async disconnect(id: string, reason = 'The MCP server was disabled or removed while this call was running.'): Promise<void> {
    this.cancelReconnect(id)
    const conn = this.conns.get(id)
    this.conns.delete(id)
    this.rebuildNames()
    if (conn) {
      for (const c of conn.inflight) c.abort(new Error(reason))
      await conn.client.close().catch(() => undefined)
    }
    this.statuses.set(id, { ...(this.statuses.get(id) ?? emptyStatus('disconnected')), state: 'disconnected', toolCount: 0 })
    this.opts.onChange()
  }

  async disposeAll(): Promise<void> {
    this.disposed = true
    for (const id of [...this.reconnects.keys()]) this.cancelReconnect(id)
    await Promise.all([...this.conns.keys()].map((id) => this.disconnect(id, 'Forge is shutting down.')))
  }

  /** Reconnect from scratch (settings changed / test button). */
  async test(id: string): Promise<McpServerView> {
    await this.disconnect(id)
    await this.connect(id).catch(() => undefined)
    return this.view(id)
  }

  async signIn(id: string): Promise<McpServerView> {
    const cfg = this.store.get(id)
    if (!cfg) throw new Error('Server not found.')
    if (!cfg.oauth || !cfg.url) throw new Error('OAuth is not enabled for this server.')
    await this.disconnect(id)
    this.setStatus(id, { state: 'connecting', error: 'Waiting for you to finish signing in in your browser…' })
    try {
      await signIn({ store: this.store, serverId: id, serverUrl: cfg.url, scope: cfg.oauthScopes, clientId: cfg.oauthClientId, openExternal: this.opts.openExternal, fetchFn: this.opts.fetch })
    } catch (e) {
      this.setStatus(id, { state: 'needs_auth', error: this.describeError(e) })
      throw new Error(this.describeError(e))
    }
    this.setStatus(id, { error: null })
    if (cfg.enabled) await this.connect(id).catch(() => undefined)
    return this.view(id)
  }

  async signOut(id: string): Promise<McpServerView> {
    const cfg = this.store.get(id)
    if (!cfg) throw new Error('Server not found.')
    await this.disconnect(id)
    if (cfg.url) await signOut({ store: this.store, serverId: id, serverUrl: cfg.url, fetchFn: this.opts.fetch }).catch(() => this.store.clearOAuth(id))
    this.setStatus(id, { state: 'needs_auth', error: 'Signed out.' })
    return this.view(id)
  }

  /** Connect every server a project exposes (used before a run so its tools are available). */
  async ensureConnected(projectDir: string | null, timeoutMs = 15_000): Promise<void> {
    const targets = this.store.exposed(projectDir).filter((s) => !this.conns.has(s.id) && !(s.transport === 'stdio' && !s.stdioAuthorized))
    if (!targets.length) return
    await Promise.race([Promise.allSettled(targets.map((s) => this.connect(s.id))), new Promise((r) => setTimeout(r, timeoutMs))])
  }

  listTools(id: string): McpToolInfo[] {
    const cfg = this.store.get(id)
    if (!cfg) return []
    const out: McpToolInfo[] = []
    for (const [name, v] of this.nameMap) {
      if (v.serverId !== id) continue
      out.push({
        name,
        serverId: id,
        originalName: v.tool.name,
        title: v.tool.title ?? v.tool.annotations?.title ?? null,
        description: this.redact(v.tool.description ?? '').slice(0, 2000),
        readOnly: v.tool.annotations?.readOnlyHint === true,
        destructive: v.tool.annotations?.destructiveHint === true
      })
    }
    return out
  }

  /** Tool definitions for the agent loop, limited to the servers this project may use. */
  toolsFor(projectDir: string | null): AnyTool[] {
    const allowed = new Set(this.store.exposed(projectDir).map((s) => s.id))
    const tools: AnyTool[] = []
    for (const [name, { serverId, tool }] of this.nameMap) {
      if (!allowed.has(serverId)) continue
      const cfg = this.store.get(serverId)!
      const readOnly = tool.annotations?.readOnlyHint === true && tool.annotations?.destructiveHint !== true
      tools.push(
        defineTool({
          name,
          kind: 'mcp',
          description: `[MCP server "${cfg.name}"${readOnly ? ', read-only' : ''}] ${this.redact(tool.description ?? tool.title ?? tool.name)}`.slice(0, 4000),
          schema: z.record(z.string(), z.unknown()),
          jsonSchema: sanitizeSchema(tool.inputSchema),
          trustedReadOnly: cfg.trustReadOnlyHints && readOnly,
          run: async (input, ctx) => {
            const ok = await ctx.requestApproval({ summary: `${cfg.name} → ${tool.name}` })
            if (!ok) return { content: 'The user denied this MCP tool call.', isError: true, meta: { status: 'denied' } }
            return this.callTool(serverId, tool.name, input as Record<string, unknown>, ctx.signal)
          }
        })
      )
    }
    return tools
  }

  async callTool(serverId: string, toolName: string, args: Record<string, unknown>, signal: AbortSignal): Promise<ToolOutput> {
    const cfg = this.store.get(serverId)
    if (!cfg || !cfg.enabled) return { content: 'This MCP server is no longer enabled.', isError: true }
    try {
      await this.connect(serverId)
    } catch (e) {
      return { content: (e as Error).message, isError: true }
    }
    const conn = this.conns.get(serverId)
    if (!conn) return { content: `${cfg.name} is not connected.`, isError: true }
    const ctl = new AbortController()
    const onAbort = (): void => ctl.abort(new Error('Interrupted by the user.'))
    signal.addEventListener('abort', onAbort, { once: true })
    conn.inflight.add(ctl)
    try {
      const res = await conn.client.callTool({ name: toolName, arguments: args }, undefined, { signal: ctl.signal, timeout: CALL_TIMEOUT_MS, resetTimeoutOnProgress: true, maxTotalTimeout: CALL_MAX_TOTAL_MS })
      return this.formatResult(res as { content?: unknown[]; structuredContent?: unknown; isError?: boolean; toolResult?: unknown })
    } catch (e) {
      if (ctl.signal.aborted) {
        const why = ctl.signal.reason instanceof Error ? ctl.signal.reason.message : 'Interrupted.'
        return { content: why, isError: true, meta: { status: signal.aborted ? 'interrupted' : 'error' } }
      }
      if (e instanceof UnauthorizedError || (e as Error)?.name === 'NeedsAuthError') {
        this.setStatus(serverId, { state: 'needs_auth', error: 'Sign-in required: press Sign in.' })
        await this.disconnect(serverId).catch(() => undefined)
        return { content: `${cfg.name} needs the user to sign in again (Settings → MCP servers). Tell the user.`, isError: true }
      }
      if (!(e instanceof McpError)) {
        // transport failure: drop the connection and reconnect in the background
        await this.disconnect(serverId, 'Connection lost.').catch(() => undefined)
        this.scheduleReconnect(serverId)
      }
      return { content: `MCP tool error from ${cfg.name}: ${this.describeError(e)}`, isError: true }
    } finally {
      signal.removeEventListener('abort', onAbort)
      conn.inflight.delete(ctl)
    }
  }

  private formatResult(res: { content?: unknown[]; structuredContent?: unknown; isError?: boolean; toolResult?: unknown }): ToolOutput {
    const parts: string[] = []
    const images: import('@shared/types').ApiBlock[] = []
    let imageBytes = 0
    for (const c of res.content ?? []) {
      const item = c as Record<string, unknown>
      switch (item.type) {
        case 'text':
          parts.push(String(item.text ?? ''))
          break
        case 'image': {
          const data = String(item.data ?? '')
          const mime = String(item.mimeType ?? '')
          if (['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(mime) && /^[A-Za-z0-9+/]*={0,2}$/.test(data) && data.length > 0 && data.length <= 6_000_000 && imageBytes + data.length <= 8_000_000 && images.length < 4) {
            images.push({ type: 'image', source: { type: 'base64', media_type: mime, data } })
            imageBytes += data.length
          } else parts.push('[Image omitted: unsupported format or tool result exceeds image limit.]')
          break
        }
        case 'audio':
          parts.push(`[${item.type} (${String(item.mimeType ?? 'unknown type')}, ${Math.round(String(item.data ?? '').length * 0.75)} bytes) omitted]`)
          break
        case 'resource': {
          const r = (item.resource ?? {}) as Record<string, unknown>
          parts.push(typeof r.text === 'string' ? `[resource ${String(r.uri ?? '')}]\n${r.text}` : `[binary resource ${String(r.uri ?? '')} omitted]`)
          break
        }
        case 'resource_link':
          parts.push(`[link: ${String(item.name ?? '')} ${String(item.uri ?? '')}]`)
          break
        default:
          parts.push(`[${String(item.type)} content omitted]`)
      }
    }
    if (!parts.length && res.structuredContent !== undefined) parts.push(JSON.stringify(res.structuredContent, null, 2))
    if (!parts.length && res.toolResult !== undefined) parts.push(JSON.stringify(res.toolResult, null, 2))
    const text = truncateMiddle(this.redact(parts.join('\n\n') || '(no output)'), MAX_OUTPUT)
    return { content: text, isError: !!res.isError, ...(images.length ? { images } : {}) }
  }
}
