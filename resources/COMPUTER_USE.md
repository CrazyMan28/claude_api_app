# Forge's computer-use engine

These folders are Forge's own code. They started as a copy of Cindro's computer-use engine (Cindro commit
`0bd8b81e395c15f8c16d5875961f6021488339c1`), but Forge now owns and edits them directly. They are no longer
synced from Cindro, and changes in Cindro do not flow into Forge (or the other way round).

| Folder | What it is |
|---|---|
| `computer-use/` | The FastMCP engine (`computer-use-mcp`) |
| `computer-use-windows/` | The Win32 shim that runs the same engine on Windows |
| `computer-use-macos/` | Native Quartz/Accessibility/Vision/Apple Events backend and standalone Mac helper, sharing Forge's portable browser tools |
| `chrome-extension/` | The MV3 Chrome/Edge extension (Forge renames it "Forge Computer Use" when it copies it) |
| `forge-engine/` | `forge_launch.py`, which starts the engine with Forge's own config and state folders |

## Permissions

The engine has no permission layer of its own. Forge's main process approves every computer-use tool call
the same way as any other MCP call, following the approval mode in Forge's settings (Ask, Auto-approve
edits, Auto-approve everything, Read-only). Cindro's engine-side gates (Plan Mode, trust-policy file, phone
policy, command-scanner prompts) were removed from Forge's copy, because they answered to Cindro's daemon
and settings rather than Forge's.
