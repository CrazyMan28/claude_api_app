# Named API profiles and upgrading from older versions

## Profiles

An **API profile** is a name plus its own Anthropic API key, for example *Voidcraft*, *Business* or *Personal*. Manage profiles in **Settings → API profiles**, where you can:

- **Add** a profile: give it a name and paste its key. **Save & test** sends one tiny Claude Haiku 5.5 request to confirm the key can bill, and reads the key's model list.
- **Rename** a profile or **replace its key**.
- **Test** a profile at any time.
- **Make default:** new sessions use the default profile.
- **Remove** a profile. Sessions that used it then ask you to pick another profile; Forge never silently bills a different key.

You can only see a key's masked hint (`sk-ant-api…1234`). Forge never shows raw saved keys and never sends them to the renderer, the phone, logs or the model, and it redacts them from command output.

**Storage:** each key is encrypted separately with Electron `safeStorage`: Windows DPAPI on Windows, the desktop keyring (libsecret) on Linux. Keys are stored in `<userData>/profile-keys/<id>.bin`, and the names in `<userData>/api-profiles.json`. Packaged builds have no plaintext fallback: if OS encryption is unavailable, Forge refuses to save a key. A key that can't be decrypted (for example, the keyring is locked) is marked unreadable and is never replaced automatically.

## Sessions and profiles

- **Choosing a profile:**
  - When you create a session, the **New session** button uses the default profile. Its ▾ menu lets you pick another.
  - The **profile selector** in the session header shows which profile the session bills to. You can switch it while the session is **idle**.
  - While the session or any of its subagents is running, the selector is disabled and the backend refuses the switch. Forge never changes credentials in the middle of a request.
- **Subagents** always run under their session's profile, and model availability for delegation is checked against that profile's key.
- **One key per run:** the profile is resolved once when a run starts. Sessions from before profiles use the default profile at that moment. Changing the default profile mid-run never moves a running main agent or its subagents to another key.
- **Usage by profile:** usage is recorded per profile as well as per session, model and agent. The Usage tab shows *This session by API profile* and *All time by API profile*.

## Upgrading from an older Forge (single key)

Forge 1.0.x stored one key in `<userData>/api-key.bin`. On the first start of this version, Forge does the following:

1. Detects `api-key.bin` and **copies its encrypted bytes unchanged** into a new profile, keeping the same DPAPI / keyring protection.
2. Decrypts the copy to verify it, and only then records the import. If the legacy key can't be decrypted right now, nothing changes and the import is retried on the next start.
3. Makes the imported profile the default and names it **Imported API Key**.
4. Shows a one-time prompt: *"We noticed you already have a saved API key from an older version of Forge, but it doesn't have a name yet. What would you like to name it?"* Type a name (for example *Voidcraft*) and you are done; you never re-enter the key. If you skip the prompt, the key keeps working as *Imported API Key*, and you can rename it later in Settings.

What the upgrade preserves:

- **The original key file:** `api-key.bin` is never modified or deleted by the migration. It is only removed if you explicitly delete the imported profile.
- **Your data:** sessions and their full message history, project folders, usage history (`usage.jsonl`), settings and paired phones. The old single "subagent model" setting carries over into the new subagent allowlist and defaults. Sessions without a profile use the default profile, which is the imported one.
- **App identity:** the application id and `userData` folder are unchanged, so installing over an existing Forge (NSIS installer, portable EXE, AppImage or .deb) keeps everything.
- **Idempotent and recoverable:** running the new version again never re-imports. `api-profiles.json` is written atomically, with a `.bak` copy of the previous version.

Migrated secrets are never printed or logged.

Tests: `tests/profiles.test.ts` covers profiles and migration. `e2e/ui.e2e.mjs` upgrades a realistic 1.0 data folder: on Windows with a real DPAPI-encrypted `api-key.bin`, plus old settings, sessions and usage. It checks that the key works without being re-entered, that `api-key.bin` is byte-for-byte unchanged, and that the prompt appears only once.
