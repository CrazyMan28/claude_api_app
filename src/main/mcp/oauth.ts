import { createServer, type Server } from 'node:http'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { auth, discoverAuthorizationServerMetadata, discoverOAuthProtectedResourceMetadata, type OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js'
import type { FetchLike } from '@modelcontextprotocol/sdk/shared/transport.js'
import type { OAuthClientInformationMixed, OAuthClientMetadata, OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js'
import type { McpStore } from './store'

/** Thrown when a background connection needs the user to sign in again (never opens a browser by itself). */
export class NeedsAuthError extends Error {
  constructor() {
    super('Sign-in required: open Settings → MCP servers and press Sign in.')
    this.name = 'NeedsAuthError'
  }
}

export interface ProviderOptions {
  /** loopback redirect for an interactive sign-in */
  redirectUrl?: string
  interactive: boolean
  onRedirect?(url: URL): void
  scope?: string
  /** a pre-registered public client id (skips dynamic registration) */
  clientId?: string
}

/**
 * OAuthClientProvider backed by Forge's encrypted MCP secret store. Tokens, the registered
 * client, the PKCE verifier and discovery results never leave the main process.
 */
export class ForgeOAuthProvider implements OAuthClientProvider {
  private lastState: string | null = null

  constructor(
    private readonly store: McpStore,
    private readonly serverId: string,
    private readonly opts: ProviderOptions
  ) {}

  get redirectUrl(): string {
    return this.opts.redirectUrl ?? this.store.getSecrets(this.serverId).oauth?.clientRedirect ?? 'http://127.0.0.1/callback'
  }

  get clientMetadata(): OAuthClientMetadata {
    return {
      client_name: 'Forge',
      client_uri: 'https://github.com/CrazyMan28/claude_api_app',
      redirect_uris: [this.redirectUrl],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
      ...(this.opts.scope ? { scope: this.opts.scope } : {})
    }
  }

  get expectedState(): string | null {
    return this.lastState
  }

  state(): string {
    this.lastState = randomBytes(24).toString('base64url')
    return this.lastState
  }

  clientInformation(): OAuthClientInformationMixed | undefined {
    if (this.opts.clientId) return { client_id: this.opts.clientId }
    const client = this.store.getSecrets(this.serverId).oauth?.client as OAuthClientInformationMixed | undefined
    // A background connection must never register a client (it has no real redirect URI):
    // only an interactive sign-in performs dynamic client registration.
    if (!client && !this.opts.interactive) throw new NeedsAuthError()
    return client
  }

  async saveClientInformation(info: OAuthClientInformationMixed): Promise<void> {
    await this.store.updateOAuth(this.serverId, (o) => {
      o.client = info as OAuthClientInformationMixed & Record<string, unknown>
      o.clientRedirect = this.redirectUrl
    })
  }

  tokens(): OAuthTokens | undefined {
    const t = this.store.getSecrets(this.serverId).oauth?.tokens
    if (!t) return undefined
    const { obtainedAt, ...rest } = t
    // report the remaining lifetime so the SDK refreshes expired tokens proactively
    if (rest.expires_in !== undefined) rest.expires_in = Math.max(0, Math.floor(rest.expires_in - (Date.now() - obtainedAt) / 1000))
    return rest as OAuthTokens
  }

  async saveTokens(tokens: OAuthTokens): Promise<void> {
    await this.store.updateOAuth(this.serverId, (o) => {
      // keep the refresh token when a refresh response does not rotate it
      const refresh = tokens.refresh_token ?? o.tokens?.refresh_token
      o.tokens = { ...tokens, ...(refresh ? { refresh_token: refresh } : {}), obtainedAt: Date.now() }
    })
  }

  redirectToAuthorization(url: URL): void {
    if (!this.opts.interactive || !this.opts.onRedirect) throw new NeedsAuthError()
    this.opts.onRedirect(url)
  }

  async saveCodeVerifier(v: string): Promise<void> {
    await this.store.updateOAuth(this.serverId, (o) => {
      o.verifier = v
    })
  }

  codeVerifier(): string {
    const v = this.store.getSecrets(this.serverId).oauth?.verifier
    if (!v) throw new Error('No PKCE code verifier saved; start the sign-in again.')
    return v
  }

  async invalidateCredentials(scope: 'all' | 'client' | 'tokens' | 'verifier' | 'discovery'): Promise<void> {
    await this.store.updateOAuth(this.serverId, (o) => {
      if (scope === 'all' || scope === 'tokens') delete o.tokens
      if (scope === 'all' || scope === 'client') {
        delete o.client
        delete o.clientRedirect
      }
      if (scope === 'all' || scope === 'verifier') delete o.verifier
      if (scope === 'all' || scope === 'discovery') delete o.discovery
    })
  }
}

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a)
  const y = Buffer.from(b)
  return x.length === y.length && timingSafeEqual(x, y)
}

const PAGE = (title: string, body: string): string =>
  `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"><style>body{font-family:system-ui,sans-serif;background:#0b0d16;color:#e6e9f5;display:grid;place-items:center;height:100vh;margin:0}div{max-width:420px;text-align:center}</style></head><body><div><h2>${title}</h2><p>${body}</p></div></body></html>`

/**
 * A one-shot loopback listener for the OAuth redirect (RFC 8252). Binds 127.0.0.1 only, accepts
 * exactly one GET /callback whose state matches, and closes.
 */
export class LoopbackReceiver {
  private server: Server | null = null
  port = 0
  private result: Promise<{ code: string }> | null = null

  async listen(preferredPort?: number): Promise<void> {
    const server = createServer()
    const tryListen = (port: number): Promise<void> =>
      new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(port, '127.0.0.1', () => {
          server.off('error', reject)
          resolve()
        })
      })
    try {
      await tryListen(preferredPort ?? 0)
    } catch {
      await tryListen(0)
    }
    this.server = server
    this.port = (server.address() as { port: number }).port
  }

  get redirectUrl(): string {
    return `http://127.0.0.1:${this.port}/callback`
  }

  /** Resolve with the authorization code once the browser comes back with the expected state. */
  wait(expectedState: () => string | null, timeoutMs = 5 * 60_000): Promise<{ code: string }> {
    const server = this.server
    if (!server) throw new Error('not listening')
    this.result ??= new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error('Sign-in timed out (no response from the browser within 5 minutes).'))
        void this.close()
      }, timeoutMs)
      server.on('request', (req, res) => {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1')
        if (req.method !== 'GET' || url.pathname !== '/callback') {
          res.writeHead(404).end()
          return
        }
        const state = url.searchParams.get('state') ?? ''
        const expected = expectedState()
        if (!expected || !safeEqual(state, expected)) {
          // never resolve on a mismatched state (CSRF / mix-up protection); keep waiting for the real redirect
          res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' }).end(PAGE('Sign-in failed', 'The response did not match this sign-in attempt. Start again from Forge.'))
          return
        }
        clearTimeout(timer)
        const error = url.searchParams.get('error')
        if (error) {
          const desc = url.searchParams.get('error_description') ?? ''
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(PAGE('Sign-in was not completed', 'You can close this tab and return to Forge.'))
          reject(new Error(`The server refused the sign-in: ${error}${desc ? ` (${desc.slice(0, 300)})` : ''}`))
        } else {
          const code = url.searchParams.get('code')
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(PAGE('Forge is connected', 'You can close this tab and return to Forge.'))
          if (code) resolve({ code })
          else reject(new Error('The authorization response had no code.'))
        }
        void this.close()
      })
    })
    return this.result
  }

  async close(): Promise<void> {
    const s = this.server
    this.server = null
    if (s) {
      s.closeAllConnections()
      await new Promise<void>((r) => s.close(() => r()))
    }
  }
}

export interface SignInOptions {
  store: McpStore
  serverId: string
  serverUrl: string
  scope?: string
  clientId?: string
  openExternal(url: string): Promise<void>
  fetchFn?: FetchLike
  timeoutMs?: number
}

/**
 * Interactive OAuth 2.1 sign-in: metadata discovery, dynamic client registration (when no
 * client id is configured), PKCE S256 authorization in the system browser with a loopback
 * redirect and state check, then the code exchange. Tokens go to the encrypted store.
 */
export async function signIn(o: SignInOptions): Promise<void> {
  const receiver = new LoopbackReceiver()
  const prevRedirect = o.store.getSecrets(o.serverId).oauth?.clientRedirect
  const prevPort = prevRedirect ? Number(new URL(prevRedirect).port) || undefined : undefined
  await receiver.listen(prevPort)
  try {
    // A dynamically registered client is bound to its redirect URI: register again if the port changed.
    if (!o.clientId && prevRedirect && prevRedirect !== receiver.redirectUrl) {
      await o.store.updateOAuth(o.serverId, (s) => {
        delete s.client
        delete s.clientRedirect
      })
    }
    let redirected: URL | null = null
    const provider = new ForgeOAuthProvider(o.store, o.serverId, {
      interactive: true,
      redirectUrl: receiver.redirectUrl,
      scope: o.scope,
      clientId: o.clientId,
      onRedirect: (url) => {
        redirected = url
      }
    })
    // Interactive sign-in always starts fresh (drop stale tokens so the browser flow runs).
    await provider.invalidateCredentials('tokens')
    const first = await auth(provider, { serverUrl: o.serverUrl, scope: o.scope, fetchFn: o.fetchFn })
    if (first === 'AUTHORIZED') return
    const url: URL | null = redirected
    if (!url) throw new Error('The server did not provide an authorization URL.')
    const target = url as URL
    if (target.protocol !== 'https:' && !(target.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname))) {
      throw new Error('Refusing to open a non-https authorization page.')
    }
    const pending = receiver.wait(() => provider.expectedState, o.timeoutMs)
    await o.openExternal(target.toString())
    const { code } = await pending
    const second = await auth(provider, { serverUrl: o.serverUrl, authorizationCode: code, scope: o.scope, fetchFn: o.fetchFn })
    if (second !== 'AUTHORIZED') throw new Error('The token exchange did not complete.')
  } finally {
    await receiver.close()
    await o.store.updateOAuth(o.serverId, (s) => {
      delete s.verifier
    }).catch(() => undefined)
  }
}

/** Revoke tokens at the authorization server when it supports RFC 7009, then forget them locally. */
export async function signOut(o: { store: McpStore; serverId: string; serverUrl: string; fetchFn?: FetchLike }): Promise<{ revoked: boolean }> {
  const state = o.store.getSecrets(o.serverId).oauth
  let revoked = false
  try {
    if (state?.tokens) {
      const f = o.fetchFn ?? fetch
      const prm = await discoverOAuthProtectedResourceMetadata(o.serverUrl, undefined, f).catch(() => undefined)
      const asUrl = prm?.authorization_servers?.[0] ?? new URL('/', o.serverUrl).toString()
      const meta = (await discoverAuthorizationServerMetadata(asUrl, { fetchFn: f }).catch(() => undefined)) as { revocation_endpoint?: string } | undefined
      if (meta?.revocation_endpoint) {
        for (const [token, hint] of [
          [state.tokens.refresh_token, 'refresh_token'],
          [state.tokens.access_token, 'access_token']
        ] as const) {
          if (!token) continue
          const body = new URLSearchParams({ token, token_type_hint: hint })
          if (state.client?.client_id) body.set('client_id', state.client.client_id)
          const r = await f(meta.revocation_endpoint, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body })
          revoked = revoked || r.ok
        }
      }
    }
  } finally {
    await o.store.clearOAuth(o.serverId)
  }
  return { revoked }
}
