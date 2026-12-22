# Questions from Claude (`ask_user_question`) and phone notifications

## The question card

When something is genuinely ambiguous, the **main agent** can ask you with `ask_user_question` instead of guessing. One card can hold several questions. Each question has its own heading and description, and is one of these types:

- **Single choice** (radio buttons), optionally with an **Other…** free-text answer.
- **Multiple choice** (checkboxes), optionally with **Other…**.
- **Free text.**

Questions can be required or optional. **Submit** answers the whole card at once and validates it: required questions must be answered, and options must exist. The PC checks the answers again, so neither a phone nor the renderer is trusted. **Cancel** dismisses the card, and Claude is told you did not answer.

While a card is open, the run is paused. The tool call is still open, so the conversation history stays valid. When you answer, Claude resumes automatically with your answers as the tool result.

**Only the main agent has this tool.** Subagents never see it, and Forge also refuses it when it runs, not just through prompts. A subagent that needs clarification reports that to the main agent, which decides whether to ask you.

**Exactly once:** you can answer on the PC or on a paired phone. Both show the same card, and the **first valid submission wins**. Later submissions get "already answered" and the card disappears everywhere.

**Connecting later:** the phone re-reads waiting cards whenever it connects, opens a chat, or comes back from more than a few seconds in the background. The PC also sends a heartbeat, so the phone replaces a connection that has silently died.

**Stop and restart:**

- **Stop** cancels the card.
- **If Forge closes while a card is waiting,** the card is saved with the session. After a restart it is shown again, and the phone is notified again.
  - Answering it resumes the conversation with your answer, and the card closes on every device as soon as the run restarts.
  - Background results that arrive meanwhile wait for the answer and never cancel the card.

## Android notifications

When Forge on the PC is paired with your phone, the Android app keeps a small background service with a low-priority ongoing notification called "Background connection". The service long-polls the PC over Tailscale (`GET /notify`), authenticated with the phone's device token.

- **Questions:** when Claude asks a question, the phone shows a system notification on the high-priority **Input required** channel, for example *Forge — Input required: "Claude has 3 questions about your task."* Tapping it opens Forge straight at the session and its question card. You can answer the whole card from the phone, and the notification clears once the card is answered anywhere.
- **Approvals:** while nobody is using Forge on the PC (its window is not focused), approval requests also notify the phone, and tapping one opens the session with the approval card. The notification is withdrawn as soon as the approval is decided.
- **Permission:**
  - On Android 13+, the app asks once for notification permission after pairing.
  - **Settings → Notifications** on the phone shows the real state: permission, whether the background connection runs, the last error, and battery optimisation.
  - If permission is off, questions only appear while the app is open.
- **Delivery:**
  - Delivery depends on the phone reaching the PC over Tailscale. The service reconnects with back-off and restarts after a reboot.
  - Notifications queued while the phone was away are delivered when it reconnects, if they are less than one hour old.
  - Aggressive battery optimisation can delay delivery; the app tells you when it is on.
  - If no paired phone is listening when Claude asks, the PC says so instead of claiming the phone was notified.
- **Security:**
  - Notifications contain only a title, a short text (the question or the approval summary) and ids. Saved credentials are redacted from that text.
  - A removed phone gets 401 on its next poll and stops its service.
  - The phone's pairing (its device token) is excluded from Android cloud backups and device-to-device transfers.

## What the phone can and cannot do

The phone can:

- Chat, approve or deny edits, commands and MCP calls, and answer questions.
- Stop and continue runs.
- View subagents, open their conversations, and stop or retry them.
- View background jobs, read their output and stop them.
- Browse Changes, Git and Usage.
- Pick the API profile of an idle session. It sees profile names only.

The phone cannot:

- Read or change API keys or settings.
- Manage profiles, MCP servers, plugins or hooks.
- Change job runtime limits.
- Discard worktrees.
- Open dialogs or URLs on the PC.
- Use folders the PC has not used. Pairing and revoking work as before.
