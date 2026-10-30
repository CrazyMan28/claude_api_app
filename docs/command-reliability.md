# Nonblocking commands and background jobs

Forge never waits on an external command indefinitely. Every command the agent runs with
`run_command` is a **managed job**:

| Parameter | Meaning |
| --- | --- |
| `timeout_seconds` | How long the tool waits in the foreground (default 120 s, max 600 s; Settings → Commands). A command still running then is **not killed**: it keeps running as a background job and the tool call returns immediately with its job id. |
| `run_in_background` | Start as a background job right away and return the job id. |
| `max_runtime_seconds` | The real deadline (default 30 min, cap 4 h). When it passes, the process **and its child processes** are terminated, the job is marked `timed_out` and its output is kept. |

Claude manages jobs with `command_status`, `command_output` (incremental via `offset` /
`next_offset`), `command_wait` (bounded), `command_kill`, `command_extend_timeout` (within the
Settings cap) and `command_list`. Background commands need exactly the same approval as
foreground ones; the job-management tools only act on jobs the agent already started.

## Notifications

When a job ends and Claude has not received its result yet, Forge queues a
`<background-job job_id="…" status="…">` notification:

* during a run it is appended after that turn's tool results (never between a `tool_use` and its
  `tool_result`);
* when the agent is idle, Forge starts it automatically to handle the result (Settings →
  Commands → *Deliver job results automatically*), except after you pressed **Stop**: then the
  result is handed over with your next message;
* each result is delivered exactly once (the delivery flag is persisted in `jobs/index.json`).

## Process supervision

* Windows: commands run in PowerShell; the whole process tree is killed with `taskkill /T /F`.
  Linux: commands run in bash in their own process group, which is killed as a whole.
* The supervisor always settles: if a descendant process keeps the output pipes open after the
  command exited, Forge stops waiting after a short grace period; if a kill does not take effect,
  a watchdog settles the job anyway.
* stdout/stderr are captured incrementally into bounded buffers (1 MB per stream in memory,
  20 MB log file per job in `<userData>/jobs/`). Anthropic API keys and bearer tokens are
  redacted before output is stored, shown or sent to the model, and are never passed to commands
  in their environment.

## Lifecycle policy

* **Stop** on a session: its running jobs are killed (Settings → Commands → *When a run is
  stopped*: or keep them running).
* **Quitting Forge** kills every running job (with its child processes) and records it as
  `interrupted`; nothing keeps running unsupervised.
* **After a crash**, jobs still recorded as running are marked `interrupted` at the next start.
  Forge never claims a process it no longer supervises is running, and never kills by a stale
  PID.

## UI

The side panel has a **Jobs** tab: every command of the session with status, elapsed time,
foreground timeout, maximum runtime, exit code and errors. Expand a job for live output, **Stop**
it, or change its maximum runtime. The Android companion can view and stop jobs (not change
limits).

## Running tests without hanging the shell

Test suites start real processes. Run them under the OS-level watchdog, which starts the command
outside the calling shell's process tree (so leaked descendants cannot hold its output pipe
open), writes output to a file, and kills the whole tree at the deadline:

```powershell
pwsh -NoProfile -File scripts/run-bounded.ps1 -Command "npx vitest run" -TimeoutSec 600
```

The packaged app can be smoke-tested against a mock API (a never-exiting command, background
completion notification, kill, quit and restart):

```powershell
npx electron-vite build; npx electron-builder --win --publish never
pwsh -NoProfile -File scripts/run-bounded.ps1 -Command "node e2e/packaged-jobs.e2e.mjs" -TimeoutSec 300
```

## Installing an updated build safely (Windows)

The build keeps the same app id and data folder (`%APPDATA%\Forge`), so sessions, settings and
the DPAPI-encrypted API key carry over. Nothing in the data format changes except a new
`jobs/` folder and a `jobs` block in `settings.json` (filled with defaults when missing).

1. **Back up your data first:** quit Forge, then copy `%APPDATA%\Forge` to e.g.
   `%USERPROFILE%\Forge-backup-<date>` (the key only decrypts for the same Windows user).
2. **Try it without installing:** run `Forge-Portable-<version>.exe`. It uses the same data
   folder, so quit the installed Forge first. To test against a copy instead, start it from
   PowerShell with `$env:FORGE_USER_DATA = "<path to a copy>"; .\Forge-Portable-<version>.exe`
   (turn off phone access in the copy's `settings.json` while the installed Forge runs).
3. **Install:** quit Forge and run `Forge-Setup-<version>.exe`; it upgrades the existing per-user
   installation in place (`%LOCALAPPDATA%\Programs\Forge`).
4. **Roll back if needed:** reinstall the previous `Forge-Setup-<old version>.exe` from the
   GitHub release and, if anything looks wrong, restore the backup of `%APPDATA%\Forge`. Older
   versions ignore the new `jobs/` folder and the `jobs` settings block.
