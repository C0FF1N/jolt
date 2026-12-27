# Changelog

All notable changes to Jolt are recorded here. The format follows [Keep a Changelog](https://keepachangelog.com) and the
project uses [Semantic Versioning](https://semver.org).

## [1.4.0] - 2026-12-27

### Added

- **`browser_ask_user { message, waitSeconds? }`**: hands the tab to you for a step only you should do (sign-in, two-factor
  code, CAPTCHA). A card in the page (and the popup) shows the message with Done and Cancel; the AI waits and cannot act in
  that tab meanwhile.
- **`browser_macro { op: "record", name }`**: do a task once in the tab, press Done, and Jolt saves your clicks and typing as a
  macro. Passwords, card fields and one-time codes become `{{placeholders}}` before they leave the page.
- **Loops and conditions in `browser_batch` and macros**: `repeat` (`times`, `items` with `{{item}}`, or `while`), `if`/`else`, and
  an `extract` step, so one call can read every page of a list. Still no arbitrary JavaScript; everything is checked before
  anything runs.
- **Parallel tabs**: `browser_tabs open` takes `background: true`, and every page tool takes `tab: <id>`. Work in different tabs
  runs at the same time, each with its own refs, console and network log.
- `find` takes `nth`, for pages with several equal buttons, and prefers a whole-name match ("Save" over "Save as").

### Changed

- Switching tabs no longer detaches the one left behind, so its refs stay valid.
- Clicks wait for two drawn frames instead of a fixed 50 ms.

### Fixed

- Clicking a disabled button reported "Clicked". Clicks, typing and selecting now wait up to 5 s for the element to become
  usable, then fail saying it is disabled.
- `find` steps in a batch or macro wait up to 5 s for their element instead of failing at once.
- `find` steps look again when the page swaps the element while loading.
- The first click or typing on a page that just opened waits for its scripts (at most 3 s). Clicked too early, Wikipedia's
  "Search" is still a plain link and opened another page.
- `browser_wait_for` goes on across a page change (a login, a search) until its own time limit.
- Background tabs were slow, because Chrome draws them about once a second: a click could take 1 s, a drag 8 s, a screenshot
  several seconds. Jolt now keeps such a tab drawing while it works there, and stops 5 s after.
- A screenshot of a background tab no longer switches your browser to that tab.
- Opening the popup while the setup page was open logged "Cannot read properties of undefined (reading 'state')".
- Recording a macro keeps the browser's own Back and Forward, and an address you type or a bookmark you open.
- `browser_go_back` and `browser_go_forward` right after a click wait for the page that click opens.
- The popup could lose a "Your turn" or approval request that came in while it was looking for servers.
- Recording a macro: two entries sent with Enter from the same field are both kept; text typed before picking a suggestion is
  kept; buttons inside web components get their name, and a button without one is told apart by its place, where a replay could
  click a different one and still say "finished"; a search field that changes its role once clicked is found again;
  a click on a video player's bar is no longer saved as its running time; a count such as "(27)" is left out when the name is clear without it.
- Recorded macros use the name Chrome gives a button ("Next", not "Next →"), so they find it again.

## [1.3.0] - 2026-12-27

### Added

- **Setup page.** Installing the extension opens a page with a prompt to paste into your AI app, which then installs the
  Jolt server, plus the manual steps. The page follows along: it asks for a tab once the server runs, and on the first
  connection comes forward with how to use Jolt and prompts to try. The popup links to it.

### Changed

- The install instructions use the `jolt-server.mjs` download from the GitHub release instead of `npx jolt-mcp`, which is
  not on npm.

## [1.2.0] - 2026-12-27

### Added

- **`browser_viewport { width, height, mobile?, deviceScaleFactor?, reset? }`**: show the tab at a phone or tablet size to
  check responsive layouts; screenshots then have that size.
- `browser_extract { kind: "media" }`: address, type and size of every image, video and audio.
- `browser_get_network { urlOf: "<id>" }`: the whole URL of one request (the list cuts long ones; secrets stay masked).
- `browser_batch`: steps can name their target with `find: { role?, text? }`, looked up when the step runs, so a batch can go
  on after a navigation. `wait` also takes `ms`.
- `browser_click_at { imageWidth }`: for screenshots shown smaller than they were sent.
- `browser_profiles` shows each profile's extension version and flags an outdated one; "unsupported" errors do too.

### Fixed

- Screenshots of zoomed or scrolled pages were blank, black or showed the wrong part. The page is now always captured as it is
  on screen and shrunk afterwards. A covered or minimised window, which Chrome stops drawing, is brought to the front first.
- Clicks lost while Chrome held back input for a covered window: the window is brought forward and the click sent then. A click
  Chrome never confirmed is reported with a warning instead of a plain "Clicked".
- Clicks wait until the target stops moving (smooth-scroll sites), and move it out from under a sticky header or footer.
- `browser_click_text` no longer reports success for an option that is outside its list's visible part or covered.
- `browser_type` fills date, time, month, week, colour and range fields; refuses to type when another field holds the focus; and
  empty text no longer deletes a character in editors such as Google Docs.
- `browser_scroll` works on pages that swallow the mouse wheel, scrolls the right distance on zoomed pages, and says when nothing moved.
- When the tab closes itself (lookup and sign-in popups) Jolt returns to the tab it came from, and it re-attaches when Chrome
  lets go of a tab during a cross-site sign-in, instead of dropping the connection.
- A refused upload names the setting to turn on ("Allow access to file URLs") instead of "Not allowed".

## [1.1.0] - 2026-12-17

Fixes from the 2026-12-16/17 field notes in `update.md` (Shopify admin, embedded apps, theme editor).

### Added

- **Cross-origin iframes.** Out-of-process frames (embedded Shopify apps, the theme editor, most SaaS embeds) are
  attached as child debugger sessions. Their elements appear in `browser_snapshot`/`browser_find` with refs, and
  click, type, select, hover, drag, scroll and upload (including file choosers opened inside the frame) work on them.
  `browser_click_text` searches the page first, then each frame. Needs Chrome 125+ (manifest minimum raised).
- **`browser_dialog { accept, promptText? }`.** An open alert/confirm/prompt/"Leave site?" dialog no longer freezes every
  tool for 30 s: calls fail at once with `DIALOG_OPEN` naming the dialog, and calls in flight when it opens are aborted.
  Dismissing is allowed even in read-only mode.
- **`browser_click_at { x, y }`** (and batch action `click_at`): click a point of the last screenshot, in its pixels.
  Always asks for approval under `JOLT_POLICY=ask`.
- `browser_get_network`: `#id` per request, `includeHeaders` (cookies and credentials removed), and `responseOf: "<id>"`
  to read one response body (100 KB cap; sign-in/token/session URLs refused).
- `browser_extract { kind: "text", selector }`: visible text of every match (up to 50) in one call.

### Fixed

- Refs are stable: an element keeps its ref across snapshots and a ref number is never given to another element, also
  across tabs. A ref from an older snapshot or another tab now fails instead of clicking whatever took its number.
- Web-component buttons (shadow DOM, e.g. Shopify's `<s-internal-button>`) are no longer reported as "covered by" their
  own host; `browser_click_text` searches open shadow roots.
- `browser_click_text` prefers matches inside an open dialog over look-alikes on the page behind it.
- Screenshots after scrolling: the scaled capture clipped at the top of the page instead of the current viewport, and could
  return a stale frame. The clip now follows the scroll position, after a fresh frame.
- Tabs opened or switched to with `browser_tabs` are brought to the front (background tabs rendered blank and lazy widgets
  never loaded); the page gets focus emulation.
- Tabs opened by a link with `rel=noopener` (Gmail) right after the AI clicked are adopted into `browser_tabs`.
- `browser_press_key "."` (and other punctuation) sent Delete/Insert key codes; punctuation now maps to its real key.

### Added

- **Several Chrome profiles in one session.** Each profile's Jolt links to the same server under its own profile id
  (random, saved once) and name (new "Profile name" field in the popup). Every tool takes an optional `profile`
  (name or id); work in different profiles runs in parallel, actions inside one profile stay ordered. A profile that
  reconnects replaces only its own link. With more than one profile linked, a call without `profile` is refused
  (also while some are briefly away), never guessed. Up to 10 profiles. New `browser_profiles` lists them with the
  page each is on. Older extensions keep working as the "default" profile.
- **Session codes.** Each server has a short code (e.g. `K7QX`) shown on its popup entry and in `/info`;
  `browser_profiles` and NO_CONNECTION errors name this session's entry ("folder :9472 · K7QX"), so the right
  session is easy to pick when several are open.
- **`browser_guide`** with a built-in Google Ads playbook (layout, where each page is, shortcuts, data recipes,
  gotchas). A snapshot on ads.google.com points to it once per profile.
- Merged the 2026-11-14 field-note fixes from the other Jolt copy (see `update.md`): `browser_click_text { text, exact?, nth? }`
  (also a batch action; asks for approval on risky text under `JOLT_POLICY=ask`), `browser_press_key.repeat` (1-100),
  `browser_screenshot.maxWidth` (default 1280 px, `0` = full size). `browser_type` falls back to script focus, then a click,
  when `DOM.focus` is refused. A ref to a detached node is re-found by role+name instead of acting on the dead node. Each
  mouse event waits at most 1.5 s for Chrome's reply (no more 5 s long presses on comboboxes). Console entries carry the
  page `url` and are cleared when the main frame navigates. Popups opened by an owned tab (OAuth windows) join `browser_tabs`.
  New extension capabilities: `clickText`, `screenshotScale`.
- `browser_drag`: press, move (interpolated) and release along a path of points. Works for drag-and-drop, sliders and drawing on canvases (e.g. Penpot's shape tools). Points are `{ref}` (centre), `{ref,x,y}` (offset inside the element) or `{x,y}` (viewport). Also usable in `browser_batch`.
- `browser_click` gains `button` (right/middle), `double` and `modifiers`; `browser_drag` gains `modifiers`. Needs the extension's new `pointer` capability.
- `learnings.md`: Penpot tools, shortcuts and recipes for driving it with Jolt.
- `browser_navigate` now accepts `data:` URLs (still blocked when `JOLT_ALLOWED_HOSTS` is set).

- **Sessions are told apart.** The server reports its project folder; the popup names entries `Claude Code · project`,
  marks the session whose AI is waiting for a tab ("needs a tab") and pre-selects it. The NO_CONNECTION error names the
  entry to pick.
- **Recent actions** list in the popup (last 8 actions of the linked session; typed text is never included).
- `browser_get_network` (request log, no bodies, token-like query values masked), `browser_extract` (tables, links,
  JSON-LD), `browser_save_pdf` (written to `JOLT_OUTPUT_DIR`), `browser_macro` (save/run/list/delete named routines with
  `{{vars}}`, elements located by role/text at run time), and `browser_snapshot` `diff: true`.
- **`JOLT_POLICY=ask`**: uploads and clicks/submits on risky-named controls wait for Approve/Deny in the popup (fail closed:
  timeout, or an extension that cannot ask, denies).
- **Auto-connect on this site** (opt-in per host): joins a free server when the page loads; never guesses between sessions.
- `browser_tabs` (list/open/switch/close) limited to the connected tab plus tabs the AI opened; http(s) only; read-only mode
  and `JOLT_ALLOWED_HOSTS` apply.
- `scripts/setup.mjs` allow-lists `mcp__jolt` in Claude Code settings so every tool stops prompting (`--no-allow` to skip).
- **Pairing** (opt-in): `node scripts/pair.mjs` creates a shared secret; paste it in the popup (Advanced). Server and
  extension then prove they know it (mutual HMAC) before any command flows. Without it nothing changes.
- `browser_scroll` (page, element, or into view; also in `browser_batch`), `browser_find` (role/text lookup returning
  only matches), and `browser_snapshot` `mode: "interactive"` (controls only, far smaller).
- Policy via environment: `JOLT_POLICY=read-only`, `JOLT_ALLOWED_HOSTS=a.com,b.org` (navigation only), and
  `JOLT_TOOLS=core,forms,diagnostics` to expose fewer tool schemas.
- Stale refs are re-found by role + name when exactly one element matches; otherwise the error asks for a new snapshot.
- `scripts/setup.mjs --cline` / `--roo` merge into those clients' MCP settings (with a timestamped backup).

### Changed

- `browser_type` no longer echoes the typed text (reports the length only).
- A timeout on a state-changing action is reported as an UNCERTAIN outcome with a verify-before-retry hint.

### Fixed (from a 3-account Google Ads audit, 2026-11-21)

- **Navigation no longer ends on the old page's `pushState`.** A `navigate` that starts a new document waits for that
  document's load event; only same-document navigations end on `navigatedWithinDocument`, and back/forward only on the
  event for the target entry. `wait_for` right after a navigate no longer "finds" text on the previous page.
- **Reads settle after actions.** A snapshot, find or extract within 3 s of a click, type, key, scroll or navigation
  first waits until the DOM is quiet for 250 ms (at most 1.5 s), so half-rendered grids and the previous view are not
  returned. Idle reads cost nothing extra.
- **Clicks check what is under the pointer.** A ref click waits up to 1.5 s while its target is covered (loading
  overlay, layout shift), re-measuring each time, then fails naming the covering element instead of clicking the
  wrong thing or nothing.
- **`browser_click_text`** keeps looking for 1.5 s (menus animating in, also inside a batch) and searches same-origin
  iframes; when nothing matches it says how many cross-origin frames it could not search.
- **Snapshots and `browser_find` include same-origin iframes**, grafted under their iframe node, so side panels drawn
  in a frame get refs.
- **`browser_find` falls back to the full tree** when the interactive one has no match, so `role: "row"` finds grid
  rows (and text finds reach named containers).
- **`browser_snapshot {diff:true}` keeps one baseline per mode**: interactive snapshots after actions and `find` calls
  no longer erase it ("No earlier snapshot to compare with").
- **`browser_extract {kind:"tables"}` reads ARIA grids** (`role=grid/treegrid/table` built from divs) as well as `<table>`.
- Google Ads guide: direct URLs that work (`/aw/conversions/all`, `/aw/datamanager`), ones that 404, and notes on
  keeping the account query string, iframe side panels and the loading screen.

## [1.0.0] - 2026-10-19

First public release, under the name **Jolt** (previously developed as "Browser MCP Turbo").

### Added

- A branded Chrome extension: live status popup (detected MCP clients by name, round-trip time, switch/disconnect), toolbar
  badge, icons, and a disclosure notice shown before anything is shared.
- The AI cursor: a pointer that glides to every click and hover, with a ripple on click (toggle in the popup).
- Automatic discovery of several MCP servers at once (ports 9470-9480) over plain HTTP `GET /info`, so Claude Code and
  VS Code can run together with no port to type.
- Self-healing connection: the tab is released while the server is away (no stuck debugging banner), the extension
  reconnects with jittered backoff (waits up to 15 minutes, follows the same client across a port change, never takes
  over a server another browser is using), and a 30-second alarm revives an evicted service worker.
- `welcome`, `pong` and `bye` frames; a 4-second grace wait for tool calls made during a reconnect.
- `pnpm run setup`: registers the server with Claude Code and VS Code (never overwrites without `--force`).
- Release tooling: Chrome Web Store packaging with rule checks and a reproducible zip, store listing copy and generated
  images, version-sync check, tag-driven release workflow with npm provenance.
- `PRIVACY.md`, `SECURITY.md`, `CONTRIBUTING.md`, `CODE_OF_CONDUCT.md`.

### Changed

- Renamed from "Browser MCP Turbo": the npm package is `jolt-mcp`, the environment variables are `JOLT_*` (the old
  `BROWSERMCP_*` names still work).
- The default server port range is 9470-9480 instead of the fixed 9009, so Jolt can run next to the original Browser MCP.
  To use the *original* extension with this server, set `JOLT_PORT=9009`.
- The npm package ships one self-contained file and has no runtime dependencies.

### Security

- Server answers are validated and clamped before use; `/info` requires a loopback `Host` and sends no CORS headers; the
  WebSocket upgrade also checks `Host`. See `docs/security.md`.

## [0.2.0] - 2026-10-19 (internal)

UX and connection overhaul of the extension and server: popup, cursor, discovery, reconnect, setup script.

## [0.1.0] - 2026-10-13 (internal)

Performance and reliability overhaul of the Browser MCP server (fewer round trips, bounded snapshots, `browser_batch`,
`browser_wait_for`, loopback-only socket, no hangs on disconnect), an independent MV3 extension, and a benchmark harness.
