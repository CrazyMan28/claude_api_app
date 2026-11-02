/** Side panel width rules (shared by the resizer and App). */
export const DEFAULT_PANEL_WIDTH = 400
const PANEL_MIN = 280
/** the chat column keeps at least this much room */
const CHAT_MIN = 360

/** Largest panel width that still leaves the sidebar and a usable chat column. */
export function clampPanel(w: number, winWidth: number): number {
  const sidebar = winWidth <= 1100 ? 230 : 272
  const max = Math.max(PANEL_MIN, winWidth - sidebar - CHAT_MIN)
  return Math.round(Math.min(max, Math.max(PANEL_MIN, w)))
}
