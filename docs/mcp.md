# MCP servers

Forge is a full MCP client built on the official `@modelcontextprotocol/sdk`. The tools of connected servers are available to the main agent and to its subagents, for every project that may use the server.

## Transports and authentication

| Transport | Notes |
|---|---|
| **Streamable HTTP(S)** | The recommended transport. If a server answers the Streamable HTTP POST with 404/405, Forge falls back to the legacy HTTP+SSE transport automatically. |
| **HTTP+SSE (legacy)** | Can also be chosen explicitly. |
| **Local stdio** | A local command. It only starts after you **authorize that exact command** in Settings. Editing the command, its arguments, folder or environment withdraws the authorization. `ANTHROPIC_*` variables are never passed to it. |

Authentication options, which you can combine:

- **Bearer token:** sent as `Authorization: Bearer …`.
- **Custom headers:** for example `X-Gateway-Token` or `X-API-Key`.
- **OAuth 2.1 sign-in** (see below).

Header values and tokens are **write-only** in the UI. They are encrypted with the OS (DPAPI / keychain) in `<userData>/mcp-secrets.bin`, and are never sent to the renderer, the phone, the model, or logs. Forge redacts them from anything a server returns.

Connection lifecycle:

- **Startup:** connects every enabled server in the background.
- **Before a run:** connects the servers the project uses.
- **Tool list changes:** re-discovers tools when a server sends `tools/list_changed`.
- **Lost connection:** reconnects with exponential back-off, up to 6 attempts; after that, press **Test**. A server that now needs sign-in, or that you disabled, is left alone.
- **Cancellation:** stopping a run cancels its in-flight MCP calls.
- **Timeouts:** calls time out after 10 minutes without progress, and never run longer than 30 minutes.

## Setting up a server

Go to **Settings → MCP servers → Add MCP server**. Choose a preset (Streamable HTTP, K2 MCPGateway, legacy SSE, local command), then enter:

- **Name:** used in tool names (`mcp__<server>__<tool>`).
- **URL or command.**
- **Credentials.**
- **OAuth:** on or off, with optional scopes and a pre-registered client id.
- **Enabled for all projects by default:** if off, enable the server per project.
- **Trust read-only hints:** see the approval rules below.

Each server card shows its status (connected / connecting / needs sign-in / error / disabled), the server name, version and protocol version, the tool count, and your OAuth sign-in state and expiry. From the card you can **Test** the connection, **Sign in / Sign out**, enable or disable the server, edit it, remove it, and browse its tools with their descriptions and read-only/destructive hints.

### Per-project servers

The **Projects** block of a server card overrides the default for each known project folder: *use default*, *enabled*, or *disabled*. A project only exposes the servers it is allowed to use, to the main agent and to its subagents. Configuration changes apply to the next model request. Disabling or removing a server cancels its running calls with a clear error.

### Approvals for MCP tools

Remote tools are **not** treated as harmless:

- In **ask** mode, every MCP call needs approval. The card shows the server, the tool and the full arguments.
- **Auto-approve edits** does not cover MCP tools; they still ask. Only **auto-approve everything** runs them without asking.
- **Read-only** mode blocks MCP tools.
- Exception: a tool the server marks `readOnlyHint: true`, and not destructive, runs without asking (also in read-only mode), but only if you turned on **Trust read-only hints** for that server.
- "Always allow" for an MCP tool covers that one tool for the rest of the session.

Results are bounded to 30,000 characters. Images, audio and binary resources are summarised rather than sent to the model. Server errors come back to Claude as tool errors.

## OAuth 2.1

**Sign in** runs the standard desktop flow:

1. **Discovery:** protected-resource metadata (RFC 9728), then authorization-server metadata (RFC 8414 / OIDC).
2. **Dynamic client registration** (RFC 7591) when the server supports it, unless you entered a client id. Forge registers itself as a public client with a loopback redirect.
3. **Authorization Code + PKCE (S256).** Forge opens your browser on the authorization page, after validating the URL: https only, or loopback http.
4. **Callback:** a one-shot listener on `127.0.0.1` with a random port accepts exactly one `GET /callback` whose `state` matches. It gives up after 5 minutes.
5. **Tokens:** stored encrypted. Forge refreshes the access token before it expires and on 401. When the refresh fails, the server shows *needs sign-in* and a background connection never opens a browser.
6. **Sign out:** revokes the tokens at the server's revocation endpoint when it has one, then deletes them locally.

Requested scopes come from the server configuration, or from the server's metadata when you leave them empty.

## K2 MCPGateway

[K2 MCPGateway](https://github.com/K2-Rocket-Apps/mcp-gateway) uses Streamable HTTP with **two authentication layers**, and Forge sends both:

1. **Gateway credential:** your personal gateway token, sent as `X-Gateway-Token` on every request.
2. **OAuth access token:** for the same user, obtained with the gateway's OAuth discovery, dynamic client registration, PKCE authorization and refresh.

To connect:

1. **Settings → MCP servers → Add MCP server → K2 MCPGateway.**
2. Enter your gateway's MCP endpoint (for example `https://<your-gateway>/mcp`) and paste your gateway token. Mint one on the gateway's Tokens or install page. Forge does not hardcode any gateway URL.
3. **Save**, then **Sign in**. Your browser opens the gateway's login and consent page; approve it.
4. The card turns *connected* and lists exactly the tools the gateway grants your user.

The gateway still enforces everything: user grants, roles, write approvals and auditing. Forge only adds its own approval prompt in front. A 403 usually means the gateway token is missing or invalid, or belongs to a different user than the OAuth sign-in, and Forge says so.

### Testing the gateway connection

- **Automated (mock gateway):** `tests/mcp.test.ts` runs against `tests/fixtures/mockGateway.ts`, a local gateway that implements the same two-layer scheme. The tests cover:
  - Discovery, DCR, PKCE S256, loopback with state, and token refresh.
  - Refusal without either layer.
  - Credential isolation.
  - Per-project exposure, approvals, cancellation, dynamic discovery and reconnects.
- **Against your own gateway (opt-in):**

  ```bash
  FORGE_TEST_GATEWAY_URL=https://<your-gateway>/mcp \
  FORGE_TEST_GATEWAY_TOKEN=mgw_... \
  FORGE_TEST_GATEWAY_ACCESS_TOKEN=<an OAuth access token for the same user> \
  FORGE_TEST_GATEWAY_TOOL=<optional read-only tool name> \
  npm run test:gateway
  ```

  The live test checks that the gateway refuses the gateway token alone. With an access token, it also checks that both layers connect and list the user's tools, and optionally calls one read-only tool. It is skipped when the variables are not set.

## Plugin MCP servers

MCP servers declared by an installed plugin (`.mcp.json` or `mcpServers` in `plugin.json`) appear in this list marked *from plugin*. They are **disabled** until you enable them, and stdio ones also need the command authorized. If a URL still contains `${…}` placeholders, you must fill it in first. Uninstalling the plugin removes them.

Each plugin server is pinned to the declaration you reviewed. For a local command, the pin also covers the plugin's content, because the scripts it runs live there. When a plugin update changes a declaration, Forge does three things:

- Disables the server.
- Withdraws a local command's authorization.
- Deletes the server's stored credentials.

This way a saved token can never follow a server to a new address or new code without you reviewing it again. Updates that don't change a declaration keep your setup: the filled-in URL, credentials and enablement. A local command still needs re-authorization when the plugin's code changed.

## Local server environment

Environment variables of stdio servers (often tokens such as `GITHUB_TOKEN`) are stored encrypted with the other secrets. Settings only shows their names. To keep a saved value, leave its line as `NAME=`; to delete a variable, remove its line. Changing a value withdraws the command's authorization. Token-like values are redacted from command and tool output. Forge versions that stored these values in plaintext have them moved into the encrypted store on first start.
