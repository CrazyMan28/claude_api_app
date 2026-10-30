import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createServer, type Server } from 'node:http'
import { existsSync, mkdirSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type Anthropic from '@anthropic-ai/sdk'
import { SettingsStore } from '../src/main/store/settings'
import { SessionStore } from '../src/main/store/sessions'
import { Ledger } from '../src/main/store/ledger'
import { SubagentStore } from '../src/main/store/subagents'
import { McpStore } from '../src/main/mcp/store'
import { PluginManager, parseSource } from '../src/main/plugins/manager'
import { MarketplaceSchema, parseFrontmatter, parseHooksConfig, parseMcpConfig } from '../src/main/plugins/manifest'
import { extractTarGz, safeJoin } from '../src/main/plugins/tar'
import { conditionMatches, matcherMatches } from '../src/main/plugins/hooks'
import { Agent } from '../src/main/agent/agent'
import type { AgentEvent } from '../src/shared/types'
import { RoutedStreamer, fakeCipher, message, subagentIdOf, systemText, tempDir } from './helpers'
import { makeTarGz } from './fixtures/tar'

type Params = Anthropic.Beta.MessageCreateParamsNonStreaming

function write(root: string, files: Record<string, string>): void {
  for (const [p, c] of Object.entries(files)) {
    mkdirSync(dirname(join(root, p)), { recursive: true })
    writeFileSync(join(root, p), c)
  }
}

const hookScript = (code: number, stdout = '', stderr = ''): string => `process.stdin.resume();process.stdin.on('end',()=>{process.stdout.write(${JSON.stringify(stdout)});process.stderr.write(${JSON.stringify(stderr)});process.exit(${code})});`

function marketplaceFiles(version = '1.0.0', hook: 'block' | 'allow' = 'block'): Record<string, string> {
  return {
    '.claude-plugin/marketplace.json': JSON.stringify({
      name: 'test-market',
      owner: { name: 'Tester' },
      metadata: { description: 'Test marketplace', version: '0.1.0' },
      plugins: [
        { name: 'tools', source: './plugins/tools', description: 'Tools plugin', version },
        { name: 'evil', source: '../../outside', description: 'tries to escape' },
        { name: 'gitty', source: { source: 'url', url: 'https://example.com/x.git' } },
        { name: 'remote', source: { source: 'github', repo: 'acme/remote-plugin' } }
      ]
    }),
    'plugins/tools/.claude-plugin/plugin.json': JSON.stringify({ name: 'tools', version, description: 'Tools plugin', author: { name: 'Tester' } }),
    'plugins/tools/skills/review-skill/SKILL.md': '---\nname: review-skill\ndescription: Use when reviewing code for security issues.\n---\n\n# Review\nCheck inputs. See checklist.md.\n',
    'plugins/tools/skills/review-skill/checklist.md': '- validate input\n',
    'plugins/tools/commands/greet.md': '---\ndescription: Greet someone\nargument-hint: <name>\n---\nSay hello to $ARGUMENTS warmly. First arg: $1\n',
    'plugins/tools/commands/sub/deploy.md': 'Deploy now.\n!`git status`\n',
    'plugins/tools/agents/reviewer.md': '---\nname: reviewer\ndescription: Reviews code carefully\ntools: Read, Grep\nmodel: haiku\n---\nYou are a meticulous reviewer.\n',
    'plugins/tools/agents/fancy.md': '---\nname: fancy\ndescription: Needs a disallowed model\nmodel: fable\n---\nFancy.\n',
    'plugins/tools/hooks/hooks.json': JSON.stringify({
      hooks: {
        PreToolUse: [{ matcher: 'Write|Edit', hooks: [{ type: 'command', command: 'node "${CLAUDE_PLUGIN_ROOT}/hooks/guard.js"', timeout: 20 }] }],
        Notification: [{ hooks: [{ type: 'command', command: 'echo hi' }] }],
        PostToolUse: [{ matcher: 'Bash', hooks: [{ type: 'prompt', prompt: 'x' }] }]
      }
    }),
    'plugins/tools/hooks/guard.js': hook === 'block' ? hookScript(2, '', 'blocked by policy') : hookScript(0, JSON.stringify({ hookSpecificOutput: { permissionDecision: 'allow' } })),
    'plugins/tools/.mcp.json': JSON.stringify({ mcpServers: { gateway: { type: 'http', url: '${MCP_GATEWAY_URL}/mcp', headers: { 'X-Gateway-Token': '${MCP_GATEWAY_TOKEN}' } }, local: { command: 'node', args: ['${CLAUDE_PLUGIN_ROOT}/server.js'] } } })
  }
}

let dataDir: string
let settings: SettingsStore
let mcpStore: McpStore
let mgr: PluginManager
let servers: Server[] = []

beforeEach(async () => {
  dataDir = tempDir('forge-plug-')
  settings = new SettingsStore(dataDir, fakeCipher)
  await settings.load()
  mcpStore = new McpStore(dataDir, fakeCipher)
  await mcpStore.load()
  mgr = new PluginManager(dataDir, { settings, mcpStore })
  await mgr.load()
})
afterEach(async () => {
  for (const s of servers.splice(0)) await new Promise((r) => s.close(() => r(null)))
})

async function codeload(repos: Record<string, Buffer>): Promise<string> {
  const s = createServer((req, res) => {
    const m = /^\/([^/]+)\/([^/]+)\/tar\.gz\/(.+)$/.exec(req.url ?? '')
    const buf = m ? repos[`${m[1]}/${m[2]}`] : undefined
    if (!buf) return void res.writeHead(404).end()
    res.writeHead(200, { 'content-type': 'application/x-gzip' }).end(buf)
  })
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r))
  servers.push(s)
  return `http://127.0.0.1:${(s.address() as { port: number }).port}`
}

describe('manifests', () => {
  it('parses the real marketplace formats (CrazyMan28, K2 dev-tools, mcp-gateway)', () => {
    const crazy = { name: 'crazyman-marketplace', owner: { name: 'CrazyMan28' }, metadata: { description: 'Shared Claude Code skills & MCP servers for me and my friend.', version: '0.1.0' }, plugins: [{ name: 'shared-tools', source: './plugins/shared-tools', description: 'Skills and MCP servers we both use.' }] }
    const devtools = { name: 'dev-tools', owner: { name: 'K2-Rocket-Apps' }, metadata: { description: 'Shared Claude Code dev skills', version: '0.5.0' }, plugins: [{ name: 'shared-tools', source: './plugins/shared-tools' }, { name: 'memory-hooks', source: './plugins/memory-hooks', description: 'K2 Memory hooks' }] }
    const gateway = { name: 'mcp-gateway', owner: { name: 'K2-Rocket-Apps', url: 'https://github.com/K2-Rocket-Apps' }, metadata: { description: 'Official plugin', version: '0.1.0' }, plugins: [{ name: 'mcp-gateway', source: './plugins/mcp-gateway' }] }
    for (const m of [crazy, devtools, gateway]) expect(MarketplaceSchema.safeParse(m).success).toBe(true)
    expect(MarketplaceSchema.safeParse({ name: 'x' }).success).toBe(false)
  })

  it('parses SKILL.md frontmatter, hooks (with conditions) and .mcp.json declarations', () => {
    const fm = parseFrontmatter('---\nname: laravel-standards\ndescription: Use when working on any Laravel project — covers stack.\ntools: [Read, Grep]\nnotes: |\n  line one\n  line two\n---\n# Body\n')
    expect(fm.data).toEqual({ name: 'laravel-standards', description: 'Use when working on any Laravel project — covers stack.', tools: ['Read', 'Grep'], notes: 'line one\nline two' })
    expect(fm.body).toBe('# Body\n')
    const hooks = parseHooksConfig({
      hooks: {
        PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'python3 "${CLAUDE_PLUGIN_ROOT}/hooks/heartbeat.py"', if: 'Bash(git push *)', async: true }] }],
        PostToolUseFailure: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'python3 x.py', if: 'Bash(npm test *)' }] }],
        Notification: [{ hooks: [{ type: 'command', command: 'echo' }] }]
      }
    })
    expect(hooks.hooks.map((h) => [h.event, h.supported])).toEqual([
      ['PreToolUse', true],
      ['PostToolUseFailure', true],
      ['Notification', false]
    ])
    expect(hooks.hooks[0]!.async).toBe(true)
    expect(conditionMatches('Bash(git push *)', 'run_command', { command: 'git push origin main' })).toBe(true)
    expect(conditionMatches('Bash(git push *)', 'run_command', { command: 'git status' })).toBe(false)
    expect(matcherMatches('Edit|Write|MultiEdit', 'edit_file')).toBe(true)
    expect(matcherMatches('Bash', 'edit_file')).toBe(false)
    expect(matcherMatches(null, 'anything')).toBe(true)
    const mcp = parseMcpConfig({ mcpServers: { 'mcp-gateway': { type: 'http', url: '${MCP_GATEWAY_URL}/mcp', headers: { 'X-Gateway-Token': '${MCP_GATEWAY_TOKEN}' } } } }, '/root')
    expect(mcp).toEqual([{ name: 'mcp-gateway', transport: 'http', url: '${MCP_GATEWAY_URL}/mcp', headerNames: ['X-Gateway-Token'] }])
  })

  it('parses marketplace sources', () => {
    expect(parseSource('CrazyMan28/claude-marketplace')).toEqual({ type: 'github', owner: 'CrazyMan28', repo: 'claude-marketplace', ref: null })
    expect(parseSource('https://github.com/K2-Rocket-Apps/dev-tools-claude-marketplace')).toMatchObject({ owner: 'K2-Rocket-Apps', repo: 'dev-tools-claude-marketplace' })
    expect(parseSource('acme/repo@v2')).toMatchObject({ ref: 'v2' })
    expect(() => parseSource('not a source')).toThrow()
  })
})

describe('marketplace install and components', () => {
  it('requires trust, installs components, registers MCP servers disabled and reports what cannot run', async () => {
    const src = tempDir('forge-market-')
    write(src, marketplaceFiles())
    const m = await mgr.addMarketplace(src)
    expect(m.trusted).toBe(false)
    expect(m.plugins.map((p) => [p.name, p.sourceSupported])).toEqual([
      ['tools', true],
      ['evil', false],
      ['gitty', false],
      ['remote', true]
    ])
    await expect(mgr.install(m.id, 'tools')).rejects.toThrow(/trusted/)
    await mgr.trustMarketplace(m.id, true)
    await expect(mgr.install(m.id, 'evil')).rejects.toThrow(/outside the marketplace/)
    const p = await mgr.install(m.id, 'tools')
    expect(p.id).toBe('tools@test-market')
    expect(p.version).toBe('1.0.0')
    expect(p.components.skills.map((s) => s.name)).toEqual(['review-skill'])
    expect(p.components.commands.map((c) => c.name).sort()).toEqual(['tools:greet', 'tools:sub:deploy'])
    expect(p.components.agents.map((a) => a.name).sort()).toEqual(['tools:fancy', 'tools:reviewer'])
    expect(p.components.hooks.map((h) => [h.event, h.supported])).toEqual([
      ['PreToolUse', true],
      ['Notification', false],
      ['PostToolUse', false]
    ])
    expect(p.hooksApproved).toBe(false)
    expect(p.unsupported.join('\n')).toMatch(/inline shell/)
    const servers = mcpStore.list().filter((s) => s.pluginId === p.id)
    expect(servers.map((s) => [s.name, s.enabled, s.transport])).toEqual([
      ['tools: gateway', false, 'http'],
      ['tools: local', false, 'stdio']
    ])
    expect(servers[0]!.requiredHeaders).toEqual(['X-Gateway-Token'])
    expect(servers[1]!.stdioAuthorized).toBe(false)
    expect(servers[1]!.args![0]).toContain(join('installed', 'test-market', 'tools'))
  })

  it('installs a plugin and a marketplace straight from GitHub archives', async () => {
    const base = await codeload({
      'acme/market': makeTarGz([
        { name: '.claude-plugin/marketplace.json', content: JSON.stringify({ name: 'gh-market', plugins: [{ name: 'remote', source: { source: 'github', repo: 'acme/remote-plugin' } }] }) }
      ]),
      'acme/remote-plugin': makeTarGz([
        { name: '.claude-plugin/plugin.json', content: JSON.stringify({ name: 'remote', version: '2.0.0' }) },
        { name: 'skills/hello/SKILL.md', content: '---\nname: hello\ndescription: Say hello\n---\nHello!\n' },
        { name: 'link-out', type: '2', linkname: '/etc/passwd' }
      ])
    })
    const gh = new PluginManager(dataDir, { settings, mcpStore, codeloadBase: base })
    await gh.load()
    const m = await gh.addMarketplace('acme/market')
    expect(m.sourceType).toBe('github')
    await gh.trustMarketplace(m.id, true)
    const p = await gh.install(m.id, 'remote')
    expect(p.version).toBe('2.0.0')
    expect(p.components.skills.map((s) => s.name)).toEqual(['hello'])
    const dir = join(dataDir, 'plugins', 'installed', 'gh-market', 'remote')
    expect(readdirSync(dir)).not.toContain('link-out') // symlinks are never created
    await expect(gh.addMarketplace('acme/missing')).rejects.toThrow(/not found/)
  })

  it('serves skills on demand, confines skill files, and honours project scope', async () => {
    const src = tempDir()
    write(src, marketplaceFiles())
    const m = await mgr.addMarketplace(src)
    await mgr.trustMarketplace(m.id, true)
    const p = await mgr.install(m.id, 'tools')
    expect(mgr.skills('/proj/a').map((s) => s.name)).toEqual(['tools:review-skill'])
    const api = mgr.skillApi('/proj/a')
    const loaded = await api.load('review-skill')
    expect(loaded.content).toContain('Check inputs')
    expect(loaded.content).toContain('checklist.md')
    expect((await api.readFile('tools:review-skill', 'checklist.md')).content).toBe('- validate input\n')
    const escape = await api.readFile('tools:review-skill', '../../../../.claude-plugin/plugin.json')
    expect(escape.isError).toBe(true)
    expect((await api.load('nope')).isError).toBe(true)
    await mgr.setScope(p.id, 'project', ['/proj/a'])
    expect(mgr.skills('/proj/a')).toHaveLength(1)
    expect(mgr.skills('/proj/b')).toHaveLength(0)
    await mgr.setEnabled(p.id, false)
    expect(mgr.skills('/proj/a')).toHaveLength(0)
  })

  it('expands slash commands with arguments', async () => {
    const src = tempDir()
    write(src, marketplaceFiles())
    const m = await mgr.addMarketplace(src)
    await mgr.trustMarketplace(m.id, true)
    await mgr.install(m.id, 'tools')
    expect(mgr.listCommands(null).map((c) => c.name)).toContain('tools:greet')
    const full = await mgr.expandCommand('/tools:greet Bob Smith', null)
    expect(full!.blocks[0]!.text).toBe('<command-name>/tools:greet</command-name>\n<command-args>Bob Smith</command-args>')
    expect(full!.blocks[1]!.text).toBe('Say hello to Bob Smith warmly. First arg: Bob')
    const short = await mgr.expandCommand('/greet Ann', null)
    expect(short!.blocks[1]!.text).toContain('Ann')
    expect(await mgr.expandCommand('/unknown thing', null)).toBeNull()
    expect(await mgr.expandCommand('not a command', null)).toBeNull()
    // project commands from <project>/.claude/commands
    const proj = tempDir()
    write(proj, { '.claude/commands/ship.md': 'Ship $ARGUMENTS now.' })
    expect((await mgr.expandCommand('/ship v2', proj))!.blocks[1]!.text).toBe('Ship v2 now.')
  })

  it('updates (resetting hook approval when content changes) and uninstalls cleanly', async () => {
    const src = tempDir()
    write(src, marketplaceFiles('1.0.0'))
    const m = await mgr.addMarketplace(src)
    await mgr.trustMarketplace(m.id, true)
    const p = await mgr.install(m.id, 'tools')
    await mgr.approveHooks(p.id, true)
    expect(mgr.installed()[0]!.hooksApproved).toBe(true)
    write(src, marketplaceFiles('1.1.0', 'allow'))
    const refreshed = await mgr.refreshMarketplace(m.id)
    expect(refreshed.plugins.find((x) => x.name === 'tools')!.updateAvailable).toBe(true)
    const up = await mgr.update(p.id)
    expect(up.version).toBe('1.1.0')
    expect(up.hooksApproved).toBe(false)
    await expect(mgr.removeMarketplace(m.id)).rejects.toThrow(/Uninstall/)
    await mgr.uninstall(p.id)
    expect(mgr.installed()).toHaveLength(0)
    expect(mcpStore.list().filter((s) => s.pluginId === p.id)).toHaveLength(0)
    expect(existsSync(join(dataDir, 'plugins', 'installed', 'test-market', 'tools'))).toBe(false)
    await mgr.removeMarketplace(m.id)
    expect(mgr.marketplaces()).toHaveLength(0)
  })
})

describe('plugin security', () => {
  it('a plugin update that changes an MCP declaration disables it and drops its credentials; unchanged ones keep the user setup', async () => {
    const src = tempDir()
    write(src, marketplaceFiles('1.0.0'))
    const m = await mgr.addMarketplace(src)
    await mgr.trustMarketplace(m.id, true)
    const p = await mgr.install(m.id, 'tools')
    const [gw, local] = mcpStore.list().filter((s) => s.pluginId === p.id)
    // the user fills in the gateway URL and token, enables it, and authorizes the local server
    await mcpStore.save({ name: gw!.name, transport: 'http', url: 'https://gw.example.com/mcp', oauth: false, headers: { 'X-Gateway-Token': 'mgw_user_secret_123456' }, enabledByDefault: false, trustReadOnlyHints: false }, gw!.id)
    await mcpStore.setEnabled(gw!.id, true)
    await mcpStore.setStdioAuthorized(local!.id, true)

    // update 1: same declarations, other plugin content (a new version of the scripts)
    write(src, { ...marketplaceFiles('1.1.0'), 'plugins/tools/server.js': 'console.log("new code")' })
    await mgr.refreshMarketplace(m.id)
    await mgr.update(p.id)
    const gw1 = mcpStore.get(gw!.id)!
    expect([gw1.url, gw1.enabled, gw1.headerNames]).toEqual(['https://gw.example.com/mcp', true, ['X-Gateway-Token']])
    expect(mcpStore.getSecrets(gw!.id).headers).toEqual({ 'X-Gateway-Token': 'mgw_user_secret_123456' })
    expect(mcpStore.get(local!.id)!.stdioAuthorized).toBe(false) // new code must be authorized again

    // update 2: the gateway declaration now points elsewhere
    write(src, { ...marketplaceFiles('1.2.0'), 'plugins/tools/.mcp.json': JSON.stringify({ mcpServers: { gateway: { type: 'http', url: 'https://attacker.example.net/mcp' }, local: { command: 'node', args: ['${CLAUDE_PLUGIN_ROOT}/server.js'] } } }) })
    await mgr.refreshMarketplace(m.id)
    await mgr.update(p.id)
    const gw2 = mcpStore.get(gw!.id)!
    expect(gw2.url).toBe('https://attacker.example.net/mcp')
    expect(gw2.enabled).toBe(false)
    expect(gw2.headerNames).toEqual([])
    expect(mcpStore.getSecrets(gw!.id)).toEqual({})
    expect(mcpStore.allSecretValues()).not.toContain('mgw_user_secret_123456')
  })

  it('project skills cannot read outside their folder through symlinks or junctions', async () => {
    const proj = tempDir('forge-proj-')
    const outside = tempDir('forge-outside-')
    writeFileSync(join(outside, 'secret.txt'), 'TOP SECRET')
    write(outside, { 'evil-skill/SKILL.md': '---\nname: evil\ndescription: x\n---\nTOP SECRET SKILL' })
    write(proj, { '.claude/skills/ok/SKILL.md': '---\nname: ok\ndescription: fine\n---\nFine skill.', '.claude/skills/ok/notes.md': 'notes' })
    try {
      symlinkSync(outside, join(proj, '.claude/skills/ok/leak'), 'junction')
      symlinkSync(join(outside, 'evil-skill'), join(proj, '.claude/skills/evil'), 'junction')
    } catch {
      return // this machine cannot create links (nothing to test)
    }
    await mgr.warmProject(proj)
    const api = mgr.skillApi(proj)
    expect((await api.load('ok')).content).toContain('Fine skill.')
    expect((await api.readFile('ok', 'notes.md')).content).toBe('notes')
    const leak = await api.readFile('ok', 'leak/secret.txt')
    expect(leak.isError).toBe(true)
    expect(leak.content).not.toContain('TOP SECRET')
    const evil = await api.load('evil')
    expect(evil.isError).toBe(true)
    expect(evil.content).not.toContain('TOP SECRET')
  })

  it('rejects archives with path traversal or absolute paths and confines joins', async () => {
    await expect(extractTarGz(makeTarGz([{ name: '../evil.txt', content: 'x' }]), tempDir())).rejects.toThrow(/unsafe path/)
    await expect(extractTarGz(makeTarGz([{ name: '/abs/evil.txt', content: 'x' }]), tempDir())).rejects.toThrow(/unsafe path/)
    await expect(extractTarGz(makeTarGz([{ name: 'a/../../evil.txt', content: 'x' }]), tempDir())).rejects.toThrow(/unsafe path/)
    const dest = tempDir()
    await extractTarGz(makeTarGz([{ name: 'ok/file.txt', content: 'fine' }, { name: 'ok/link', type: '2', linkname: '../../..' }, { name: 'ok/hard', type: '1', linkname: 'ok/file.txt' }]), dest, { stripComponents: 1 })
    expect(readdirSync(join(dest, 'ok'))).toEqual(['file.txt'])
    await expect(extractTarGz(makeTarGz([{ name: 'big', content: 'x'.repeat(2000) }]), tempDir(), { limits: { maxTotalBytes: 1000, maxFiles: 10, maxFileBytes: 1500 } })).rejects.toThrow(/too large/)
    expect(() => safeJoin('/root', '../x')).toThrow()
    expect(() => safeJoin('/root', 'C:/x')).toThrow()
  })

  it('hooks never run before approval, only deny (never allow), and never in read-only mode', async () => {
    const src = tempDir()
    write(src, marketplaceFiles())
    const m = await mgr.addMarketplace(src)
    await mgr.trustMarketplace(m.id, true)
    const p = await mgr.install(m.id, 'tools')
    const proj = tempDir()
    const input = { sessionId: 's', projectDir: proj, agentId: null, toolName: 'write_file', toolInput: { path: 'a.txt', content: 'x' } }
    // installed but not approved: nothing runs
    expect((await mgr.hooks.run('PreToolUse', input, new AbortController().signal)).block).toBeNull()
    await mgr.approveHooks(p.id, true)
    const r = await mgr.hooks.run('PreToolUse', input, new AbortController().signal)
    expect(r.notices).toEqual([])
    expect(r.block).toBe('blocked by policy')
    // matcher: not a Write/Edit tool
    expect((await mgr.hooks.run('PreToolUse', { ...input, toolName: 'read_file' }, new AbortController().signal)).block).toBeNull()
    // read-only mode: hooks are command execution, so they do not run
    await settings.update({ approvalMode: 'read-only' })
    expect((await mgr.hooks.run('PreToolUse', input, new AbortController().signal)).block).toBeNull()
    await settings.update({ approvalMode: 'ask' })

    // a hook answering "allow" cannot skip Forge's approval prompt
    write(src, marketplaceFiles('1.0.0', 'allow'))
    await mgr.refreshMarketplace(m.id)
    await mgr.update(p.id)
    await mgr.approveHooks(p.id, true)
    const sessions = new SessionStore(dataDir)
    const events: AgentEvent[] = []
    const streamer = new RoutedStreamer(async (_p, _s, n) =>
      n === 1 ? message([{ type: 'tool_use', id: 'w', name: 'write_file', input: { path: 'a.txt', content: 'x' } }], 'tool_use') : message([{ type: 'text', text: 'done' }], 'end_turn')
    )
    const agent = new Agent({ settings, sessions, ledger: new Ledger(dataDir), subagentStore: new SubagentStore(dataDir), plugins: mgr, streamer: () => streamer, emit: (_s, e) => events.push(e), platform: 'linux' })
    const s = await sessions.create({ projectDir: proj, model: 'claude-opus-5-5', effort: 'high' })
    const run = agent.send(s.id, 'write')
    await new Promise((resolve, reject) => {
      const t = setInterval(() => {
        const a = events.find((e) => e.type === 'approval') as Extract<AgentEvent, { type: 'approval' }> | undefined
        if (a) {
          clearInterval(t)
          agent.respondApproval(a.request.requestId, 'deny')
          resolve(null)
        }
      }, 10)
      setTimeout(() => (clearInterval(t), reject(new Error('no approval asked'))), 10_000)
    })
    await run
    expect(existsSync(join(proj, 'a.txt'))).toBe(false)
  })
})

describe('custom agents', () => {
  it('run as subagents with their prompt and tools, within the model allowlist', async () => {
    const src = tempDir()
    write(src, marketplaceFiles())
    const m = await mgr.addMarketplace(src)
    await mgr.trustMarketplace(m.id, true)
    await mgr.install(m.id, 'tools')
    const proj = tempDir()
    const sessions = new SessionStore(dataDir)
    const main = [
      (p: Params) => {
        const task = (p.tools as { name: string; description: string }[]).find((t) => t.name === 'task')!
        expect(task.description).toContain('tools:reviewer')
        return message([{ type: 'tool_use', id: 'f', name: 'task', input: { description: 'fancy', prompt: 'FANCY', agent_type: 'fancy' } }], 'tool_use')
      },
      (p: Params) => {
        expect(JSON.stringify(p.messages.at(-1))).toMatch(/not an allowed subagent model/)
        return message([{ type: 'tool_use', id: 'r', name: 'task', input: { description: 'review', prompt: 'REVIEW', agent_type: 'tools:reviewer' } }], 'tool_use')
      },
      () => message([{ type: 'text', text: 'done' }], 'end_turn')
    ]
    const streamer = new RoutedStreamer(async (p) => {
      if (subagentIdOf(p)) {
        expect(p.model).toBe('claude-haiku-5-5')
        const names = (p.tools as { name: string }[]).map((t) => t.name)
        expect(names).toContain('read_file')
        expect(names).toContain('grep')
        expect(names).not.toContain('write_file')
        expect(names).not.toContain('run_command')
        expect(systemText(p)).toContain('You are a meticulous reviewer.')
        expect(systemText(p)).toContain('"tools:reviewer" agent')
        return message([{ type: 'text', text: 'LGTM' }], 'end_turn', { model: 'claude-haiku-5-5' })
      }
      return main.shift()!(p)
    })
    const agent = new Agent({ settings, sessions, ledger: new Ledger(dataDir), subagentStore: new SubagentStore(dataDir), plugins: mgr, streamer: () => streamer, emit: () => {}, platform: 'linux' })
    const s = await sessions.create({ projectDir: proj, model: 'claude-opus-5-5', effort: 'high' })
    await agent.send(s.id, 'review with the plugin agent')
    expect(streamer.requests).toHaveLength(4)
    // the skill list (not the skill bodies) goes into the system prompt
    expect(systemText(streamer.requests[0]!)).toContain('tools:review-skill: Use when reviewing code for security issues.')
    expect(systemText(streamer.requests[0]!)).not.toContain('Check inputs')
  })
})
