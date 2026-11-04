# Jolt v1.1 roadmap

Status key: DONE, NEXT, LATER. Each item lists the touch points so it can be built and tested alone.

## Done
- **Session picker fix.** Server `/info` reports `label` (project folder) and `wanting` (an AI call is
  blocked on a missing tab). Popup names entries `Claude Code · project`, marks `needs a tab`, and
  pre-selects the waiting one. The NO_CONNECTION error names the entry to pick.
- **Permission prompts.** `scripts/setup.mjs` adds `mcp__jolt` to Claude Code `permissions.allow`
  (idempotent, backup kept, `--no-allow` to skip).

- **#3 Network, part 1.** `browser_get_network` (read-only request log: method, URL, type, status, ms;
  token-like query values masked; no headers or bodies). Still to do: `browser_block_requests`, `browser_fetch`.

- **#7 Extract/PDF.** `browser_extract` (tables, links, JSON-LD, optional selector, 200-row cap) and
  `browser_save_pdf` (server writes to `JOLT_OUTPUT_DIR`, sanitized file name). `browser_download` is
  deferred: it needs the `downloads` permission, which re-prompts every installed user on update.

- **#10 Snapshot diff.** `browser_snapshot {diff:true}` (line-multiset diff, ref renumbering ignored).
- **#5 Macros.** `browser_macro` save/run/list/delete, `find`-based steps, `{{vars}}`, stored in `JOLT_MACRO_DIR`.
- **#9 Activity list.** Last 8 actions in `/info` and the popup. Pause/take-over is not built.

- **#8 Approval.** `JOLT_POLICY=ask`; popup Approve/Deny card; fail closed. Verified by unit tests only, not clicked in a real
  popup yet.
- **#1 Auto-connect.** Per-site opt-in; `autoTarget` refuses to guess. Unit-tested; not exercised in real Chrome yet.
- **#2 Tabs (scoped version).** `browser_tabs` over an owned-tab set (connected tab + tabs the AI opened). One active tab at a
  time, not parallel per-tab sessions. Verified in real Chrome (bench/src/real-tools.mjs).

Not built yet (honest status): #6 site packs, #4 login awareness, `browser_download`, network blocking/fetch,
network-idle waits, pause/take-over, true parallel multi-tab.

## Phase 1: no core change (each is one tool, wired like `upload_file`)
Touch points per tool: `apps/extension/src/handlers.ts` (+ `CAPABILITIES`), `apps/server/src/tools/*`
(`defineActionTool`), `packages/types`, `policy.ts` (read-only classification), `JOLT_TOOLS` profile, README, tests.

| # | Feature | Plan |
|---|---------|------|
| 3 | Network layer | Enable CDP `Network` in `prepareTab`; ring buffer like `consoleBuf`; tools `browser_get_network` (filter by url/status/type, bodies on demand via `Network.getResponseBody`), `browser_block_requests`, later `browser_fetch` (same-origin fetch with page cookies). Read-only except block/fetch. |
| 7 | Extract and download | `browser_extract` (table/list/JSON-LD to rows via one `Runtime.evaluate`), `browser_download` (`chrome.downloads`, path sandboxed like `uploadDirs`), `browser_save_pdf` (`Page.printToPDF`). |
| 10 | Snapshot diff and smart waits | Keep last snapshot per tab in the extension; `browser_snapshot {diff:true}` returns only added/changed/removed refs; add `waitForNetworkIdle` option using the Network buffer from #3. |
| 5 | Macros | `browser_macro_save/run/list`: store a `browser_batch` action list by name in `chrome.storage.local`; run with `{vars}` substitution; refs re-resolved by role+name, not ref id. |

## Phase 2: small core change
| # | Feature | Plan |
|---|---------|------|
| 1 | Auto-connect | Opt-in per-site list in popup ("Auto-connect on this site"). `tabs.onUpdated` for listed hosts arms a session without a click (same `connect` path, same debugger banner). Never default-on: connecting grants control, so consent stays explicit per site. Also `browser_connect` hint in the NO_CONNECTION error. |
| 8 | Human approval | Policy mode `ask`: server marks risky actions (submit, delete, pay keywords on target, uploads); extension shows a popup/notification Approve/Deny and answers the pending request. New frame `approval` in both directions; timeout = deny. |
| 9 | Live action log | Server pushes `activity` frames (tool, target, result); popup shows the last 20, with Pause (server holds the write queue) and Take over. |

## Phase 3: architecture change
| # | Feature | Plan |
|---|---------|------|
| 2 | Multi-tab | Replace the single `tabId` with a `Map<tabId, TabSession>` in `background.ts`; every request carries optional `tabId`; tools `list_tabs`, `open_tab`, `switch_tab`, `close_tab`; server `Context` keeps one link but a current-tab pointer. Biggest refactor: handlers, cursor, console buffer and ref maps all become per-tab. |
| 6 | Site packs | Layered on #2/#5: a pack is a macro bundle plus extractors per host (Meta Ads Manager, Shopify admin). Start with read-only Meta reports. |
| 4 | Auth/profile awareness | Show which site logins are present (cookie-name presence only, never values) and add a per-site allowlist; builds on #8's policy. |

## Order
Phase 1 (3, 7, 10, 5) first because each ships independently and adds capability immediately; then
Phase 2 (8 before 1: approvals make auto-connect safe); then Phase 3.
