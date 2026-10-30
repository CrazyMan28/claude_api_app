/**
 * Optional end-to-end check against a REAL MCP gateway (e.g. your K2 MCPGateway deployment).
 * Skipped unless you configure it explicitly; nothing here is hardcoded:
 *
 *   FORGE_TEST_GATEWAY_URL           the gateway's MCP endpoint, e.g. https://gateway.example.com/mcp
 *   FORGE_TEST_GATEWAY_TOKEN         layer 1: your gateway token (sent as X-Gateway-Token)
 *   FORGE_TEST_GATEWAY_ACCESS_TOKEN  layer 2: an OAuth access token for the same user (optional;
 *                                    without it the test only checks that the gateway demands sign-in)
 *   FORGE_TEST_GATEWAY_TOOL          optional: a read-only tool to call (no arguments)
 *
 * Run: npm run test:gateway
 *
 * The interactive browser sign-in (discovery, DCR, PKCE, loopback) is covered against the mock
 * gateway in mcp.test.ts; in the app you complete it with Settings → MCP servers → Sign in.
 */
import { afterAll, describe, expect, it } from 'vitest'
import { McpStore } from '../src/main/mcp/store'
import { McpManager } from '../src/main/mcp/manager'
import { fakeCipher, tempDir } from './helpers'

const url = process.env.FORGE_TEST_GATEWAY_URL
const gatewayToken = process.env.FORGE_TEST_GATEWAY_TOKEN
const accessToken = process.env.FORGE_TEST_GATEWAY_ACCESS_TOKEN
const toolName = process.env.FORGE_TEST_GATEWAY_TOOL

describe.skipIf(!url || !gatewayToken)('live MCP gateway (explicitly configured)', () => {
  const managers: McpManager[] = []
  afterAll(async () => {
    for (const m of managers) await m.disposeAll()
  })

  async function connectWith(opts: { access: string | null }) {
    const store = new McpStore(tempDir('forge-live-gw-'), fakeCipher)
    await store.load()
    const mgr = new McpManager(store, { onChange: () => {}, openExternal: async () => {} })
    managers.push(mgr)
    const s = await store.save({
      name: 'Live gateway',
      transport: 'http',
      url: url!,
      // OAuth in the app; here a pre-obtained access token stands in for the sign-in
      oauth: false,
      headers: { 'X-Gateway-Token': gatewayToken! },
      bearerToken: opts.access,
      enabledByDefault: true,
      trustReadOnlyHints: false,
      preset: 'k2-gateway'
    })
    const err = await mgr.connect(s.id).then(
      () => null,
      (e: Error) => e
    )
    return { store, mgr, id: s.id, err }
  }

  it('refuses a connection with only the gateway token (OAuth is the second, required layer)', async () => {
    const { mgr, id, err } = await connectWith({ access: null })
    expect(err).not.toBeNull()
    expect(['needs_auth', 'error']).toContain(mgr.view(id).status.state)
    // the saved credential never shows up in errors
    expect(String(err?.message)).not.toContain(gatewayToken!)
  })

  it.skipIf(!accessToken)('connects with BOTH layers, lists the user’s granted tools and (optionally) calls one', async () => {
    const { mgr, id, err } = await connectWith({ access: accessToken! })
    expect(err).toBeNull()
    const view = mgr.view(id)
    expect(view.status.state).toBe('connected')
    const tools = mgr.listTools(id)
    expect(tools.length).toBeGreaterThan(0)
    expect(tools.every((t) => /^mcp__[A-Za-z0-9_-]+__/.test(t.name))).toBe(true)
    if (toolName) {
      const out = await mgr.callTool(id, toolName, {}, new AbortController().signal)
      expect(out.content).not.toContain(gatewayToken!)
      expect(out.content).not.toContain(accessToken!)
    }
  })
})
