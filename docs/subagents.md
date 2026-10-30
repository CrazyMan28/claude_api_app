# Subagents

The main agent can hand work to **subagents**. Each subagent is a separate Claude conversation with its own model, effort, history, tool activity, usage and lifecycle. Forge saves it and tracks it on its own, and you can watch it live.

## Delegating

The main agent delegates with the `task` tool. It chooses:

| Parameter | Meaning |
|---|---|
| `model` | Must be one of the models you enable in **Settings → Subagents → Allowed models**. When omitted, Forge uses the subagent default model from Settings. Aliases such as `opus` or `sonnet` resolve to an allowed model. |
| `effort` | Thinking effort. Must be one of the **allowed efforts**. |
| `mode` | `wait`: blocks until the report arrives. `background`: returns an agent id immediately and the main agent keeps working. |
| `strategy` | `shared`, `worktree` or `serialized` (see below). |
| `agent_type` | Optional custom agent from an installed plugin or the project's `.claude/agents`. |

You can name a model ("have an Opus subagent review this") or leave the choice to the main agent.

**Forge enforces the allowlist itself, not the prompt.** It refuses a disallowed model or effort with an error that lists the allowed ones, and it never silently swaps in a different model. Forge also checks each model against the session's **API profile**. It reads the model list of the profile's key, caches it for an hour, and re-reads it when you test the profile. If the key cannot use an allowed model, the delegation is refused.

### Managing subagents

The main agent has these tools for its subagents:

- `agent_status`: lists its subagents (running, queued, waiting, finished), or one subagent in detail. It also returns any finished reports not yet delivered.
- `agent_wait`: waits for one subagent, but only up to a timeout. If the subagent is still running, it returns the status instead of hanging.
- `agent_cancel`: stops one subagent and its own children. Unrelated agents keep running.
- `agent_retry`: runs a failed, cancelled or interrupted subagent again with the same task, model and strategy.
- `agent_changes`, `agent_integrate`, `agent_discard`: review, apply or remove the work of a worktree subagent.

### Background results

When a background subagent finishes, its report is **queued**. Forge never injects the report into a request that is already streaming. It delivers the report at the next safe point in the agent loop: after all tool results of the current turn, as a `<subagent-result>` block.

- **Main agent idle:** Forge starts it automatically to handle the report. You can turn this off with **Settings → Subagents → Continue automatically**.
- **After you press Stop:** the report waits for your next message or Continue instead.
- **Delivery is exactly once.** The `delivered` flag is persisted, so a report is never lost or duplicated, including across restarts.
- **Subagents that delegate further** only finish after their own background children have reported.

## Permissions are inherited and never escalated

Subagents get the same tools as the main agent: read, search, edit/create/delete files, run commands and tests, git, background jobs, the MCP servers the project may use, enabled skills and plugins, and nested delegation within the limits.

- **One approval mode for all agents.**
  - Read-only stays read-only.
  - "Ask" asks for every subagent edit or command.
  - "Auto-approve edits" applies to subagents too.
- **Approvals use the same cards.** They name the subagent that asks and have a **View** button that opens its conversation. "Always allow" applies to the whole session, the main agent and its subagents. For MCP tools and worktree integrate/discard, it applies to that one tool, never to the whole category.
- **Plugin hooks follow the session's project.** Project-scoped hooks also run for subagents in a worktree. They run inside the worktree.
- **MCP access follows the project.** A subagent can use only the MCP servers its session's project can use.
- **No `ask_user_question` for subagents.** If a subagent needs clarification, it reports that to the main agent, which decides whether to ask you. This rule is enforced in the tool registry and again when a tool runs.
- **Folder confinement still applies.** Subagents stay inside the project folder or their own worktree.

## Working strategies

| Strategy | Use it for | How Forge enforces it |
|---|---|---|
| `shared` | Reading and investigating, plus small independent edits | The subagent works in the project folder. Writes go through per-file locks. An edit is refused if the file changed since the agent last read it (stale read), so writes are never lost. |
| `serialized` | Edits that need the shared project context | The subagent takes an exclusive write lease on the folder. While it runs, other agents' writes there are refused with a clear message until it ends. While it waits for the lease, its activity line names what is still writing (including other agents' background jobs). After 10 minutes it gives up with that explanation instead of waiting forever. |
| `worktree` | Parallel coding | The subagent gets its own `git worktree` on a new branch, under Forge's data folder. Your uncommitted changes are snapshotted into it so it starts from what you see. Its commands run in the worktree. |

### Worktree integration and cleanup

- **Integrating:** `agent_integrate` asks for approval and shows the full diff. It checks the patch with `git apply --check`. If the check reports conflicts, nothing is applied: the conflicting files are listed and the worktree is kept.
- **Discarding:** `agent_discard` and the Discard button first commit the worktree's work to its branch, so nothing is lost. Forge never deletes that branch.
- **Failed or cancelled subagents** keep their worktree and history until you or the main agent integrate or discard them.
- **Deleting a session** removes its worktrees, but their work stays on their branches.
- **Not a git repository:** the `worktree` strategy is refused, and the main agent is told to use `serialized` or `shared` instead.

## Limits

Set the limits in **Settings → Subagents**. Forge enforces them centrally for every level of nesting.

- **Maximum simultaneous subagents** across Forge. Extra subagents wait in the `queued` state, which the UI shows separately from running ones. A subagent gives its slot back while it waits for its own child (so nesting cannot deadlock) or for your approval (so unattended approval cards cannot starve the queue).
- **Maximum nesting depth.**
- **Maximum requests (steps) per subagent.**
- **Spending limits:**
  - Per subagent.
  - All subagents of a session combined.
  - The global per-session, daily and monthly limits, which count subagent spend.
  - Before each request, an estimate is reserved, so several agents checking a limit at the same moment cannot all pass it together.
- **API rate limits:** when the API returns 429 or 529 after the SDK's own retries, every agent on that API profile pauses together (honouring `retry-after`), then retries a few more times before failing.

## Lifecycle, stopping and restarts

- **States:** `queued`, `running`, `waiting`, `completed`, `failed`, `cancelled`, `interrupted`. Forge saves each subagent to `<userData>/subagents/<session>/<agent>.json`, with these fields:
  - Model, effort and API profile.
  - Parent.
  - Folder or worktree.
  - Timestamps.
  - Full conversation and tool results.
  - Usage and cost.
  - Report or error.
- **Stopping:** the subagent banner's **Stop subagent** stops only that subagent and its children. **Stop** on the session (Esc) stops the main agent and every subagent of the session.
- **Background commands of a stopped agent** follow **Settings → Commands → On Stop**.
- **Quitting Forge** stops every subagent and its processes.
- **On the next start:**
  - Subagents that were running are marked `interrupted`, with their history kept, and can be retried.
  - Background reports that never reached the main agent are handed to it with your next message. Forge does not start a run on its own at launch.

## In the app

- **Subagents tab** (side panel): lists the session's agents as a nested tree with model, status, progress, steps, duration, estimated cost and current activity. It updates live.
- **Opening a subagent:** click it, or **Open conversation** on its task card. Its real conversation replaces the central chat: streaming text, thinking summaries, tool cards, commands and output, approvals, diffs, errors and the final report.
- **Navigating back:** use **← Return to Main Agent** or the breadcrumbs (Main agent › parent › child). Each view keeps its own scroll position, and switching views never interrupts anything.
- **Side panel while viewing a subagent:**
  - **Changes** shows only that agent's edits.
  - **Git** shows its worktree, branch, status, diff, log and its own git activity.
  - **Usage** shows its model, requests by model, tokens, cache use, cost, steps and activity. It also shows nested children with a rollup, and the session total, with nothing counted twice.
  - **Jobs** shows its background commands.
- **Phone:** the same views work on the paired phone, as do approvals and stopping or retrying a subagent. Discarding a worktree is PC-only.
