# Plugin marketplaces, skills, commands, agents and hooks

Forge reads **Claude Code-style plugin marketplaces** (`.claude-plugin/marketplace.json`) and runs their components natively inside its own agent loop. Forge stays a Messages API client: it never starts the Claude Code executable.

Tested compatibility targets:

- [`CrazyMan28/claude-marketplace`](https://github.com/CrazyMan28/claude-marketplace)
- [`K2-Rocket-Apps/dev-tools-claude-marketplace`](https://github.com/K2-Rocket-Apps/dev-tools-claude-marketplace)

These are examples; any marketplace in the same format works.

## Managing marketplaces

Open **Settings → Plugins**.

1. **Add marketplace.** Enter `owner/repo`, `owner/repo@ref`, a `github.com/…` URL, or an absolute path to a local folder. Forge downloads a snapshot (GitHub tarball, extracted with path-traversal checks), then validates and reads the manifest.
2. **Trust the source.** A new marketplace is **untrusted**. You can browse its plugins, but you can't install anything until you mark it trusted. You can revoke trust at any time.
3. **Browse.** Each plugin shows its name, version, author, description and category, and whether its source can be installed.
4. **Install, uninstall, enable, disable, update.** **Update** re-downloads the plugin. **Refresh** re-reads a marketplace.
5. **Inspect.** See exactly what a plugin provides: skills, commands, agents, hooks and MCP servers. Anything Forge cannot run is listed together with the reason.
6. **Scope.** *User* makes the plugin active in every project. *Project* makes it active only in the project folders you pick.

Supported plugin sources:

- In-repo relative paths (`"./plugins/x"`, resolved under `metadata.pluginRoot`).
- `{"source": "github", "repo": "owner/repo", "ref"?, "path"?}`.

Other source types (for example arbitrary git URLs or npm) are shown as unsupported, with the reason.

Installed plugins live in `<userData>/plugins/installed/<marketplace>/<plugin>`. Every manifest path is validated, and absolute paths, `..`, symlink escapes and oversized files are refused.

## Components

### Skills (`skills/<name>/SKILL.md`)

Only each enabled skill's **name and description** go into the system prompt; Forge never dumps every skill into every request. Claude loads a skill when it needs one:

- `load_skill` reads the instructions.
- `read_skill_file` reads files bundled with the skill. It can only read inside that skill's folder.

Skill names are namespaced as `plugin:skill`. A project's own `.claude/skills`, `.claude/commands` and `.claude/agents` are available too, when **Settings → General → Project instructions** is on. A project's own hooks are never loaded.

### Slash commands (`commands/*.md`)

Type `/plugin:command arguments` (or the short name when it is unique) in the composer, and the composer suggests matching commands as you type.

- **Expansion:** `$ARGUMENTS` and `$1…$9` are substituted. Frontmatter `description` and `argument-hint` are shown in the suggestions.
- **Inline shell (`` !`…` ``)** is **not executed**. Claude sees it as text and can run it with `run_command`, which needs the normal approval.

### Custom agents (`agents/*.md`)

A custom agent becomes an `agent_type` for the `task` tool. Its markdown body extends the subagent's system prompt.

- **Tools:** the `tools` frontmatter can only *narrow* the inherited tool set, never widen it.
- **Model:** the `model` frontmatter (`inherit`, `opus`, a model id…) must still be on the subagent model allowlist. Forge refuses it otherwise and never substitutes another model.
- **Limits:** all subagent permissions and limits apply.

### Hooks (`hooks/hooks.json` or `hooks` in `plugin.json`)

**Supported events:** `SessionStart`, `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `PostToolUseFailure`, `Stop` and `SubagentStop`. Forge supports `type: "command"` hooks with `matcher`. Tool names are matched by both their Forge and their Claude Code names (for example `Bash` ↔ `run_command`, `Edit` ↔ `edit_file`).

**What a hook can do:** a hook can **block or deny**, or **add context**:

- Exit code 2, `decision: "block"`, `permissionDecision: "deny"` or `continue: false`.
- Context comes from `SessionStart` / `UserPromptSubmit` output.

"Allow" or "approve" decisions are ignored. A hook can never bypass Forge's approval prompts, project confinement, MCP grants or limits.

**Hooks need approval:** hooks **never run until you approve them** in Settings → Plugins (*Approve hooks*). The approval is tied to the hooks' exact content, so an update that changes a hook needs approval again.

**How hooks run:**

- Hooks are skipped entirely in read-only mode.
- They run under the same supervisor as agent commands: timeout (default 60 s), process-tree kill, bounded output.
- They run in the project folder with `CLAUDE_PLUGIN_ROOT`, `CLAUDE_PROJECT_DIR` and `FORGE_HOOK=1`.
- Anthropic credentials are removed from their environment.

**Not supported:** other events (`Notification`, `PreCompact`, `SessionEnd`, …), non-`command` hook types, and `if` conditions Forge cannot evaluate. These are listed under the plugin as unsupported rather than silently ignored.

### MCP servers (`.mcp.json` or `mcpServers`)

Declared MCP servers are added to **Settings → MCP servers** (see [mcp.md](mcp.md)):

- They are **disabled** until you enable them.
- Stdio commands also need explicit authorization.
- `${VAR}` placeholders must be filled in first.

## Security summary

- **Untrusted until you act:** marketplace content stays untrusted until you trust the source and install the plugin. Hooks also wait for approval, and stdio MCP servers for command authorization.
- **No automatic execution:** Forge never runs newly downloaded scripts on its own.
- **Validated paths:** manifest and component paths are validated, and path traversal is refused when extracting archives and when reading skills and commands.
- **Real paths are checked:** skill files are checked by their real path, so a symlink or junction in a project's `.claude/skills` cannot expose files outside the skill (or the project).
- **Changed MCP declarations are reset:** when an update changes a plugin's MCP declaration, that server is disabled, its stored credentials are dropped and a local command must be authorized again (see [mcp.md](mcp.md)).
- **Phone:** the phone can list and run slash commands in known projects. It can't add marketplaces, install plugins or approve hooks.

## Limitations

- **Claude Code-only internals don't run in Forge:** output styles, status lines, `Notification`/`PreCompact`/`SessionEnd` hooks, prompt-type hooks and LSP servers. Plugins that rely on them still install; the unsupported parts are listed.
- **Inline `` !`…` `` command shell** is shown to Claude instead of being executed.
- **Plugin sources:** only in-repo paths and GitHub repositories are supported.
