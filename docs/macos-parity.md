# Mac feature parity acceptance

Completion requires real success for every working Windows feature. Hiding a tool,
disabling a button, or returning a platform-unsupported error is not completion.
Expected protective rejections (such as resetting an unowned desktop) must also match.
Permission denial and absent third-party applications must be actionable, not disguised
as success. Install Office for Mac when testing native Office tools.

## Acceptance record

Fill this out for the **downloaded GitHub artifact**, not only a development build.
Unchecked items mean validation is pending; this file does not assert that it has run.

- Commit / artifact SHA-256:
- Mac model / Intel CPU:
- macOS version:
- Installed Office versions:
- Displays / resolutions / scaling:
- Tester / date / evidence directory:

## Application and installation

- [ ] DMG and ZIP first launch from Applications; Open Anyway flow; no system Python/uv/Homebrew dependency.
- [ ] Real Keychain API profiles, MCP secrets, legacy migration and restart persistence.
- [ ] Streaming, model/effort controls, thinking, stop/continue, all approval modes.
- [ ] Session create/rename/search/delete/resume, questions and todos.
- [ ] File read/write/edit/search/glob, symlink boundaries, spaces and Unicode paths.
- [ ] Default and case-sensitive APFS; write coordination across file/project path aliases.
- [ ] Git status/diff/log, isolated worktrees, integration/conflict handling/discard/retry.
- [ ] Subagent concurrency, cancellation, results, usage reservations and limits.
- [ ] Background jobs: foreground timeout, output, wait, extend, kill descendants, shutdown/restart.
- [ ] Plugins: GitHub/local marketplaces, install/update/scope, skills/commands/agents/hooks/MCP.
- [ ] HTTP/SSE/stdio MCP, bearer/header auth, OAuth sign-in/refresh/revoke/reconnect.
- [ ] Command menus/shortcuts, dialogs, copy/paste, fullscreen and application links.
- [ ] Close and Dock reopen preserve live state; Command-Q stops owned processes.
- [ ] Sleep/wake and network changes recover engine/browser/Android connections.
- [ ] Permission denied/granted/revoked; actual helper attribution; no repeated unsolicited prompts.
- [ ] Native input and screenshots on Retina + external monitor, negative coordinates and display changes.
- [ ] Replacement upgrade preserves all user data; renewed permission approval if required.
- [ ] Android pairing, approvals/questions, notifications and reconnect from Mac host.

## Computer-use tool coverage

The list below is generated from the common desktop/browser and Windows tool definitions.
For each tool, test its successful operations with real apps and its applicable
cancellation, invalid-input, missing-permission and stale-reference paths. The frozen
engine smoke test also compares its actual tool names to this baseline automatically.

| Verified | Tool | Representative behavior |
|---|---|---|
| [ ] | `app_launch` | Launch a desktop application by name/id (fuzzy-matched against |
| [ ] | `app_list` | List installed desktop applications (id, name, description). |
| [ ] | `browser_cdp` | Escape hatch: send a raw Chrome DevTools Protocol command to a tab, |
| [ ] | `browser_click` | Click an element by snapshot ref (e.g. 'e7') or CSS selector. |
| [ ] | `browser_click_xy` | Click at a POINT with real mouse input (CDP) — reaches into canvases, |
| [ ] | `browser_console` | Read recent console messages of a tab (requires the debugger to have |
| [ ] | `browser_drag_xy` | Real drag: press at (x1,y1), glide to (x2,y2) in `steps` moves with |
| [ ] | `browser_eval` | Run JavaScript in the page (main world) and return the JSON-able |
| [ ] | `browser_input_release` | Recovery: release every held mouse button and modifier key in the tab |
| [ ] | `browser_key_press` | Press real keys/shortcuts in the tab (key-down/key-up with correct |
| [ ] | `browser_mouse_down` | Press and HOLD a mouse button at a point (for custom drags / long |
| [ ] | `browser_mouse_up` | Release a held mouse button (at x/y, or where the pointer last was). |
| [ ] | `browser_move_xy` | Move the mouse (hover) to a point with real input — opens hover menus |
| [ ] | `browser_navigate` | Navigate a tab (default: active tab) to a URL and wait for load. |
| [ ] | `browser_screenshot` | Screenshot a tab (default: active). full_page captures beyond the |
| [ ] | `browser_scroll` | Scroll the page by ~amount px (up/down), or scroll the element with |
| [ ] | `browser_scroll_xy` | Scroll the wheel at a point (amount = notches; up/down/left/right) — |
| [ ] | `browser_select` | Choose an option in a <select> by value or visible label. |
| [ ] | `browser_snapshot` | Read the page: title/url plus an outline of interactive elements, |
| [ ] | `browser_status` | Is the Chrome extension connected? Returns extension version/UA when |
| [ ] | `browser_tab_activate` | Focus the given tab (and its window). |
| [ ] | `browser_tab_close` | Close the given tab. |
| [ ] | `browser_tab_new` | Open a new tab (returns its id). |
| [ ] | `browser_tabs` | List open tabs: id, windowId, title, url, active, status. |
| [ ] | `browser_type` | Type into an input/textarea/contenteditable (by ref or selector). |
| [ ] | `browser_type_trusted` | Type text with REAL keyboard input into whatever is focused — a VM |
| [ ] | `browser_visual_inspect` | LOOK at a tab as pixels — use for VMs/remote desktops in Chrome (noVNC, |
| [ ] | `click_text` | Click on visible TEXT, like a person reading the screen: 'Total', |
| [ ] | `clipboard_formats` | List the formats currently on the clipboard (text, HTML, image, files). |
| [ ] | `clipboard_get` | Read the clipboard text of the given session (active/kde/sway). |
| [ ] | `clipboard_get_table` | Read the clipboard as a table (after copying cells from any |
| [ ] | `clipboard_set` | Set the clipboard text of the given session (active/kde/sway). |
| [ ] | `clipboard_set_table` | Put a table on the clipboard as TSV (what Excel, Excel for the web |
| [ ] | `desktop_calibrate` | Verify pointer accuracy: move the cursor to each monitor's centre and |
| [ ] | `desktop_reset` | Reset YOUR OWN isolated agent desktop (close every window on it). |
| [ ] | `desktop_screenshot` | Screenshot the desktop. Default: the full virtual desktop of the active |
| [ ] | `excel_read_range` | Read cell values from DESKTOP Excel (default: the active sheet's used |
| [ ] | `excel_run` | DESKTOP Excel workbook actions: save, save_as (arg=path), recalc, |
| [ ] | `excel_write_range` | Write rows into DESKTOP Excel starting at cell `start` (e.g. 'A1'). |
| [ ] | `input_release_all` | Release every mouse button and key held by mouse_down/key_down. Use |
| [ ] | `key_down` | Press and HOLD key(s), e.g. 'shift' or 'ctrl+alt', so following |
| [ ] | `key_press` | Press a key or combo, e.g. 'Return', 'ctrl+c', 'ctrl+shift+t', |
| [ ] | `key_up` | Release key(s) held by key_down. |
| [ ] | `mouse_click` | Click (optionally moving first — omit x/y to click in place). |
| [ ] | `mouse_click_ex` | Click like a person: hold modifier keys during the click |
| [ ] | `mouse_down` | Press and HOLD a mouse button (optionally moving to x/y first). Pair |
| [ ] | `mouse_drag` | Press at (x1,y1), drag to (x2,y2), release. Motion is interpolated |
| [ ] | `mouse_drag_smooth` | REAL hold-move-release drag (not a teleport): moves to (from_x,from_y), |
| [ ] | `mouse_hover` | Glide to a point and rest there so hover UI opens (tooltips, menus |
| [ ] | `mouse_move` | Move the mouse. coord_space: 'image' (coords measured on the last |
| [ ] | `mouse_position` | Where the real OS cursor is right now (desktop pixels). |
| [ ] | `mouse_up` | Release a held mouse button (optionally moving to x/y first, which |
| [ ] | `office_open` | Open a file in the matching desktop Office app (.xlsx/.csv -> Excel, |
| [ ] | `office_status` | Which desktop Office apps (Excel/Word/PowerPoint) are installed and |
| [ ] | `ppt_add_slide` | Add a slide to DESKTOP PowerPoint (layout 1 title, 2 title+content, |
| [ ] | `ppt_export` | Save a DESKTOP PowerPoint presentation as pptx or pdf. |
| [ ] | `ppt_list_slides` | List the slides of a DESKTOP PowerPoint presentation with each |
| [ ] | `ppt_set_text` | Replace the text of a shape (name or 1-based index from |
| [ ] | `screen_find_text` | Find where a word/phrase appears on screen (OCR): every match with |
| [ ] | `screen_ocr` | Read the TEXT on screen with the built-in Windows OCR (offline): |
| [ ] | `scroll` | Scroll the mouse wheel (amount = notches). Optionally move to x/y |
| [ ] | `scroll_smooth` | Fine-grained scrolling: `amount` wheel notches (fractions OK, e.g. |
| [ ] | `session_info` | Describe the desktop sessions: active compositor (kde/sway), TTYs, |
| [ ] | `sheet_active_cell` | Which cell is selected (Name Box address) and what the formula bar |
| [ ] | `sheet_goto` | Jump to / select a cell or range BY ADDRESS in a web spreadsheet |
| [ ] | `sheet_paste_table` | FASTEST way to fill a spreadsheet (Excel for the web in Chrome, |
| [ ] | `sheet_read_range` | Read a range BY ADDRESS (e.g. 'A1:F40', 'Sheet2!B:B') from a web |
| [ ] | `sheet_read_selection` | Read the currently SELECTED cells of a spreadsheet as rows (copies |
| [ ] | `sheet_set_cell` | Put one value or formula (e.g. '=SUM(B2:B9)') into cell `ref` -- goes |
| [ ] | `sheet_shortcut` | Run a named spreadsheet keyboard shortcut (works in Excel for the |
| [ ] | `type_text` | Type text into the focused window. method 'auto' types ASCII |
| [ ] | `type_text_paced` | Type like a person, one character at a time with `delay_ms` between |
| [ ] | `ui_click` | Click a control by eid (from ui_tree/ui_find) or by name/type. |
| [ ] | `ui_element_at` | Which control is under a screen point -- confirm what a click would |
| [ ] | `ui_expand` | Expand (or collapse with expand=False) a menu, combo box, tree node |
| [ ] | `ui_find` | Find controls by name substring and/or type ('Button', 'Edit', |
| [ ] | `ui_focused` | The control that currently has keyboard focus. |
| [ ] | `ui_select` | Select a list item / tab / radio button / tree item. |
| [ ] | `ui_set_value` | Set a text box / combo box / field's value directly (replaces its |
| [ ] | `ui_toggle` | Flip a checkbox / toggle switch. |
| [ ] | `ui_tree` | Accessibility tree of a window (default: the focused one): every |
| [ ] | `wait_for_screen_change` | Block until the screen (or a desktop-pixel region) visibly changes, |
| [ ] | `wait_for_screen_idle` | Block until the screen (or region) has stopped changing for quiet_s |
| [ ] | `window_activate` | Focus/raise a window (un-minimizes it first). Use ids from |
| [ ] | `window_close` | Ask a window to close (like clicking its X). Apps with unsaved |
| [ ] | `window_list` | List windows with ids, titles, apps, geometry, active/minimized |
| [ ] | `window_screenshot` | Screenshot just one window (default: the focused one; or a title |
| [ ] | `window_set` | Change a window's state. action: minimize, unminimize, maximize, |
| [ ] | `word_find_replace` | Find-and-replace all in a DESKTOP Word document. |
| [ ] | `word_insert` | Insert text into a DESKTOP Word document: where = end / start / |
| [ ] | `word_read` | Read the text of a DESKTOP Word document (default: the active one). |
| [ ] | `word_save_as` | Save a DESKTOP Word document as docx / pdf / txt / rtf. |
| [ ] | `workspace_create` | Create a NEW named workspace / virtual desktop and (by default) switch |
| [ ] | `workspace_list` | List workspaces / virtual desktops with num, name, and which is |
| [ ] | `workspace_rename` | Rename a workspace / virtual desktop to `name`. Renames the CURRENT |
| [ ] | `workspace_switch` | Switch to a workspace / virtual desktop by name or number. Pass `name` |

## Native Office scenarios

- [ ] Excel: new/open workbook; 2D values/formulas; read selected and named ranges; add/list/activate sheets; select; recalc; autofit; save and save-as; reopen and verify persisted cells.
- [ ] Word: new/open; read; insert start/end/selection; replace first/all as requested; export DOCX/PDF/TXT/RTF; reopen and verify text.
- [ ] PowerPoint: new/open; enumerate slides/shapes; add title/content slides; set named/indexed shape text; save PPTX/PDF; reopen and verify results.
- [ ] Browser spreadsheets: range navigation, active cell/formula, TSV/HTML paste and copy; Command/Option shortcuts; clipboard restoration.
- [ ] Quotes, backslashes, line breaks and Unicode in text/paths never become executable script syntax.
- [ ] Automation refusal or application errors leave an accurate failure, without claiming edits were applied.

## Evidence required before calling parity complete

Record automated Mac job URLs, the artifact hash, screenshots/logs for native tool
families, and the completed physical-machine checks above. Hosted CI's registry and
packaging checks are necessary but do not replace permission, Office, or display tests.
