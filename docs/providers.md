# Claude and Codex (OpenAI) in Forge

Forge uses your own Anthropic or OpenAI API key. Choose **Claude** or **Codex (OpenAI)** when adding a profile in Settings → API profiles. Save & test lists the profile's models and makes a small paid request. OpenAI requests use the official Responses API; a ChatGPT/Codex subscription login is not used. Credit eligibility and balances belong to your API project and provider billing account, and Forge does not assume a $100 balance.

Both providers use Forge's same file, command, Git, background-job, worktree, MCP, computer-use, skill, plugin, hook, todo and question tools. Existing restrictions still apply: for example, subagents cannot ask the user questions or replace the main agent's todo list. Tools require the same approvals regardless of the calling model. MCP screenshots in PNG/JPEG/GIF/WebP format are passed to both providers, with a maximum of four images, 6 MB of base64 per image and 8 MB per tool result; unsupported or oversized images produce a visible explanation.

## Profiles and conversations

Keys are separately encrypted by Windows DPAPI or macOS Keychain (the desktop keyring on Linux). Keys remain in the main process and are never included in the profile metadata, model prompts, renderer or phone settings. Each provider receives only its own key. Existing profiles without provider metadata remain Claude profiles; existing key files are retained.

Use the profile selector to switch an existing conversation between providers. The main agent and all its subagents must be idle. Forge changes an incompatible model to the new provider's default and validates its reasoning effort. Old messages and tool results remain visible and available to the new model. Provider-specific thinking signatures or encrypted reasoning are not passed to the other provider. OpenAI responses are requested with `store: false`; continuation items, including assistant `phase`, are saved locally and reused only with the same profile, key revision, model and unchanged request prefix. Switching away and back starts a fresh native continuation segment over the portable history.

GPT-6.2 Sol at medium effort is the OpenAI default. GPT-6.2 Astra and the legacy GPT-5.3 Codex model are also catalogued. Additional GPT-5/6 model IDs listed by your API profile appear with unknown pricing when absent from the catalogue. An API model listing does not guarantee inference access. Unsupported models or efforts produce an error; Forge never silently changes an explicitly selected model.

## Mixed-provider subagents

Settings → Subagents has separate same-provider model allowlists and two independent routes:

- **Claude → Codex (OpenAI)**: enable the route, select an OpenAI billing profile, choose allowed models, and select its default model and effort.
- **Codex (OpenAI) → Claude**: configure the reverse direction independently with a Claude billing profile.

Both routes are off after upgrading. Same-provider children inherit their parent's API profile. Cross-provider children use only the configured target profile. Missing, deleted or unusable profiles block delegation. All children share session spending, concurrency and nesting limits, and inherit their parent's tool permissions. A custom plugin agent that pins a model must use an allowed compatible model; an explicit model choice can override the pin.

Agents can specify `provider: "anthropic" | "openai"` on `task` to use that provider's configured default, or specify an exact allowed model. Omitting both uses the same-provider default. Both routes apply at every nesting level. Disabling a route blocks new and queued cross-provider runs; already running children continue until they finish or are stopped. Retrying cannot silently move an old task to a different billing profile.

## Usage and limits

Usage is attributed to the actual model, profile, session and subagent. Estimates use standard-tier published prices, including input cache reads/writes and reasoning tokens included in output. Reasoning tokens are not charged twice. Unknown prices display as unknown, and a model with unknown prices cannot run while spending limits are enabled. Reservations and rate-limit backoff remain shared among relevant agents. Limits are estimates, not a provider-side hard credit cap.

Price sources: [OpenAI pricing](https://developers.openai.com/api/docs/pricing), [GPT-6.2 Sol](https://developers.openai.com/api/docs/models/gpt-6.2-sol), [GPT-5.3 Codex](https://developers.openai.com/api/docs/models/gpt-5.3-codex). Model prices and availability can change.

## Windows and Intel macOS

This adds provider support to the existing Windows x64 and Intel macOS 13+ applications. Packaging targets and native computer-use engines are unchanged. There are no Apple Silicon or universal Mac builds. Existing Linux and Android companion support remains; the phone may select saved profiles and compatible models but cannot manage keys or delegation settings.

Run `npm run typecheck`, `npm test`, `npm run test:e2e:providers`, and the existing desktop/phone suites. On headless Linux, run the Electron scripts under Xvfb. The provider E2E test uses local mock Anthropic and OpenAI servers, exercises the real SDKs and approval flow, switches providers, restarts, and verifies both delegation directions. Windows and Intel Mac CI run it with real OS key encryption and again against the packaged application (`node e2e/providers.e2e.mjs --packaged`). Real desktop permissions and native computer-use behavior still require the existing platform acceptance checks.
