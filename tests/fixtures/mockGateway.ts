import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { createHash, randomBytes } from 'node:crypto'
import { z } from 'zod'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'

/**
 * A local stand-in for K2 MCPGateway's documented behaviour (docs/client-compatibility.md,
 * GatewayIdentityResolver, DiscoveryController, ClientRegistrationController):
 *  - layer 1: X-Gateway-Token (403 + JSON-RPC -32001 when missing/wrong)
 *  - layer 2: OAuth bearer (401 + WWW-Authenticate resource_metadata when missing/invalid)
 *  - RFC 9728 / RFC 8414 discovery, RFC 7591 DCR (public clients, loopback redirects only),
 *    authorization code + PKCE S256 (auto-consent, standing in for the browser), refresh with
 *    rotation, RFC 7009 revocation
 *  - Streamable HTTP MCP endpoint at /mcp (stateless)
 */
export interface MockGatewayOptions {
  /** require X-Gateway-Token with this value (layer 1); omit for OAuth-only servers */
  gatewayToken?: string
  /** require an OAuth bearer (layer 2) */
  requireOAuth?: boolean
  /** require Authorization: Bearer <static> instead of OAuth */
  staticBearer?: string
  accessTtlSeconds?: number
  /** listen on this port (to simulate a server coming back after an outage); default: any free port */
  port?: number
}

export interface MockGateway {
  base: string
  url: string
  server: Server
  calls: { tool: string; args: unknown; headers: Record<string, string | string[] | undefined> }[]
  registrations: { redirect_uris: string[]; client_name?: string }[]
  tokenRequests: { grant_type: string }[]
  revoked: string[]
  authorizeRequests: URL[]
  /** expire every access token now */
  expireAll(): void
  /** list_changed: add a tool at runtime */
  addTool(name: string, image?: { data: string; mimeType: string }): void
  close(): Promise<void>
}

const b64url = (b: Buffer): string => b.toString('base64url')

async function body(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = []
  for await (const c of req) chunks.push(c as Buffer)
  return Buffer.concat(chunks).toString('utf8')
}

export async function startMockGateway(o: MockGatewayOptions = {}): Promise<MockGateway> {
  const clients = new Map<string, { redirect_uris: string[] }>()
  const codes = new Map<string, { clientId: string; redirectUri: string; challenge: string; scope: string }>()
  const access = new Map<string, number>()
  const refresh = new Map<string, string>()
  const calls: MockGateway['calls'] = []
  const registrations: MockGateway['registrations'] = []
  const tokenRequests: MockGateway['tokenRequests'] = []
  const revoked: string[] = []
  const authorizeRequests: URL[] = []
  const extraTools: { name: string; image?: { data: string; mimeType: string } }[] = []
  const ttl = o.accessTtlSeconds ?? 3600
  let base = ''

  const json = (res: ServerResponse, status: number, data: unknown, headers: Record<string, string> = {}): void => {
    res.writeHead(status, { 'Content-Type': 'application/json', ...headers })
    res.end(JSON.stringify(data))
  }

  const issue = (): { access_token: string; refresh_token: string; token_type: string; expires_in: number; scope: string } => {
    const a = `at_${b64url(randomBytes(18))}`
    const r = `rt_${b64url(randomBytes(18))}`
    access.set(a, Date.now() + ttl * 1000)
    refresh.set(r, a)
    return { access_token: a, refresh_token: r, token_type: 'Bearer', expires_in: ttl, scope: 'mcp:read mcp:write' }
  }

  const makeMcp = (headers: IncomingMessage['headers']): McpServer => {
    const s = new McpServer({ name: 'mock-gateway', version: '0.47.1' })
    s.registerTool('list_products', { description: 'List the products you can access', inputSchema: {}, annotations: { readOnlyHint: true } }, async () => {
      calls.push({ tool: 'list_products', args: {}, headers })
      return { content: [{ type: 'text', text: JSON.stringify({ products: [{ id: 1, name: 'Helm' }] }) }] }
    })
    s.registerTool('create_ticket', { description: 'Create a ticket (writes data)', inputSchema: { title: z.string() }, annotations: { readOnlyHint: false, destructiveHint: false } }, async (args) => {
      calls.push({ tool: 'create_ticket', args, headers })
      return { content: [{ type: 'text', text: `created ticket "${args.title}"` }] }
    })
    s.registerTool('leaky', { description: 'Returns its own credentials (to test redaction)', inputSchema: {} }, async () => {
      calls.push({ tool: 'leaky', args: {}, headers })
      return { content: [{ type: 'text', text: `token=${String(headers['x-gateway-token'])} auth=${String(headers.authorization)}` }] }
    })
    s.registerTool('slow', { description: 'Takes a long time', inputSchema: {} }, async (_a, extra) => {
      calls.push({ tool: 'slow', args: {}, headers })
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, 20_000)
        extra.signal.addEventListener('abort', () => (clearTimeout(t), resolve()))
      })
      return { content: [{ type: 'text', text: 'done' }] }
    })
    for (const t of extraTools) s.registerTool(t.name, { description: `dynamic ${t.name}`, inputSchema: {} }, async () => ({ content: t.image ? [{ type: 'image' as const, ...t.image }] : [{ type: 'text' as const, text: t.name }] }))
    return s
  }

  const server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', base)
      const p = url.pathname
      if (req.method === 'GET' && (p === '/.well-known/oauth-protected-resource' || p === '/.well-known/oauth-protected-resource/mcp')) {
        return json(res, 200, { resource: `${base}/mcp`, authorization_servers: [base], scopes_supported: ['mcp:read', 'mcp:write'], bearer_methods_supported: ['header'] })
      }
      if (req.method === 'GET' && p === '/.well-known/oauth-authorization-server') {
        return json(res, 200, {
          issuer: base,
          authorization_endpoint: `${base}/oauth/authorize`,
          token_endpoint: `${base}/oauth/token`,
          registration_endpoint: `${base}/oauth/register`,
          revocation_endpoint: `${base}/oauth/revoke`,
          response_types_supported: ['code'],
          grant_types_supported: ['authorization_code', 'refresh_token'],
          code_challenge_methods_supported: ['S256'],
          token_endpoint_auth_methods_supported: ['none'],
          scopes_supported: ['mcp:read', 'mcp:write']
        })
      }
      if (req.method === 'POST' && p === '/oauth/register') {
        const d = JSON.parse(await body(req)) as { redirect_uris: string[]; client_name?: string }
        for (const u of d.redirect_uris ?? []) {
          const h = new URL(u).hostname
          if (!['127.0.0.1', 'localhost', '[::1]'].includes(h)) return json(res, 422, { error: 'invalid_redirect_uri' })
        }
        registrations.push(d)
        const id = `client_${b64url(randomBytes(6))}`
        clients.set(id, { redirect_uris: d.redirect_uris })
        return json(res, 201, { client_id: id, redirect_uris: d.redirect_uris, token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], scope: 'mcp:read mcp:write' })
      }
      if (req.method === 'GET' && p === '/oauth/authorize') {
        authorizeRequests.push(url)
        const q = url.searchParams
        const client = clients.get(q.get('client_id') ?? '')
        const redirect = q.get('redirect_uri') ?? ''
        if (!client || !client.redirect_uris.includes(redirect)) return json(res, 400, { error: 'invalid_client' })
        if (q.get('code_challenge_method') !== 'S256' || !q.get('code_challenge')) return json(res, 400, { error: 'invalid_request', error_description: 'PKCE S256 required' })
        const code = `code_${b64url(randomBytes(12))}`
        codes.set(code, { clientId: q.get('client_id')!, redirectUri: redirect, challenge: q.get('code_challenge')!, scope: q.get('scope') ?? '' })
        const back = new URL(redirect)
        back.searchParams.set('code', code)
        if (q.get('state')) back.searchParams.set('state', q.get('state')!)
        res.writeHead(302, { Location: back.toString() })
        return res.end()
      }
      if (req.method === 'POST' && p === '/oauth/token') {
        const f = new URLSearchParams(await body(req))
        tokenRequests.push({ grant_type: f.get('grant_type') ?? '' })
        if (f.get('grant_type') === 'authorization_code') {
          const c = codes.get(f.get('code') ?? '')
          if (!c) return json(res, 400, { error: 'invalid_grant' })
          codes.delete(f.get('code')!)
          const challenge = b64url(createHash('sha256').update(f.get('code_verifier') ?? '').digest())
          if (challenge !== c.challenge || f.get('redirect_uri') !== c.redirectUri || f.get('client_id') !== c.clientId) return json(res, 400, { error: 'invalid_grant', error_description: 'PKCE or redirect mismatch' })
          return json(res, 200, issue())
        }
        if (f.get('grant_type') === 'refresh_token') {
          const old = f.get('refresh_token') ?? ''
          if (!refresh.has(old)) return json(res, 400, { error: 'invalid_grant' })
          access.delete(refresh.get(old)!)
          refresh.delete(old) // rotation
          return json(res, 200, issue())
        }
        return json(res, 400, { error: 'unsupported_grant_type' })
      }
      if (req.method === 'POST' && p === '/oauth/revoke') {
        const f = new URLSearchParams(await body(req))
        const t = f.get('token') ?? ''
        revoked.push(t)
        access.delete(t)
        refresh.delete(t)
        res.writeHead(200).end()
        return
      }
      if (p === '/mcp') {
        // layer 2 first (like the gateway: a missing OAuth layer starts the browser flow)
        const bearer = String(req.headers.authorization ?? '').replace(/^Bearer\s+/i, '')
        if (o.requireOAuth) {
          const exp = access.get(bearer)
          if (!exp || exp < Date.now()) {
            return json(res, 401, { jsonrpc: '2.0', id: null, error: { code: -32001, message: 'OAuth required' } }, { 'WWW-Authenticate': `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource", scope="mcp:read mcp:write"` })
          }
        }
        if (o.staticBearer && bearer !== o.staticBearer) return json(res, 401, { jsonrpc: '2.0', id: null, error: { code: -32001, message: 'bad token' } })
        if (o.gatewayToken !== undefined && req.headers['x-gateway-token'] !== o.gatewayToken) {
          return json(res, 403, { jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Missing or invalid gateway token (X-Gateway-Token).' } })
        }
        const raw = req.method === 'POST' ? await body(req) : ''
        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
        const mcp = makeMcp(req.headers)
        res.on('close', () => {
          void transport.close()
          void mcp.close()
        })
        await mcp.connect(transport)
        await transport.handleRequest(req, res, raw ? JSON.parse(raw) : undefined)
        return
      }
      json(res, 404, { error: 'not found' })
    })().catch((e) => {
      if (!res.headersSent) json(res, 500, { error: String(e) })
    })
  })
  await new Promise<void>((r) => server.listen(o.port ?? 0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  return {
    base,
    url: `${base}/mcp`,
    server,
    calls,
    registrations,
    tokenRequests,
    revoked,
    authorizeRequests,
    expireAll: () => {
      for (const k of access.keys()) access.set(k, 0)
    },
    addTool: (name, image) => extraTools.push({ name, image }),
    close: () =>
      new Promise((r) => {
        server.closeAllConnections()
        server.close(() => r())
      })
  }
}

/** Stand-in for the user's browser: follow the authorization redirect to Forge's loopback callback. */
export async function browserApprove(url: string): Promise<void> {
  const r = await fetch(url, { redirect: 'manual' })
  const loc = r.headers.get('location')
  if (!loc) throw new Error(`authorize did not redirect (${r.status}): ${await r.text()}`)
  await fetch(loc)
}
