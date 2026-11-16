# Todos: Claude's plan for a chat

For a task with several steps, Claude writes a short checklist with the `todo_write` tool. While it works, it marks items done as each one finishes, so you can follow its progress.

## Where you see it

- **Composer pill**: while unfinished items remain, a bar above the message box shows the step Claude is on (for example *Running the tests · 3/7*). Click it to open the Todos tab.
- **Side panel → Todos**: the whole plan with a progress bar. Each item shows as pending (○), in progress (spinner) or done (✓, struck through).
- **In the chat**: each update appears as an *Updated plan · 2/5 done* card. Expand it to see the list as it was at that moment.
- **Phone**: the Android app shows the same pill, tab and cards.

## Rules

- **One list per chat.** It is saved with the session and survives restarts. A new chat starts with an empty list.
- **Only Claude writes it.** The list is a progress report, so you can't add or tick items. To change the plan, tell Claude in the chat.
- **Main agent only.** Subagents don't keep todo lists.
- **No approval needed.** Writing the plan touches nothing in your project, so it works in every approval mode, including read-only.
- Each `todo_write` call sends the complete list (up to 50 items) and replaces the previous one. At most one item can be in progress at a time, and items must be distinct. If a call breaks these rules, Forge rejects it and keeps the current list.
