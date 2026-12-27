<h1 align="center">Jolt</h1>

<p align="center"><b>Let your AI use your real browser.</b><br>
Claude Code, VS Code and other MCP clients drive the one tab you choose: visible, self-healing, and entirely on your machine.</p>

<p align="center">
  <a href="https://github.com/C0FF1N/jolt/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/C0FF1N/jolt/actions/workflows/ci.yml/badge.svg"></a>
  <a href="LICENSE"><img alt="License: Apache-2.0" src="https://img.shields.io/badge/license-Apache--2.0-blue"></a>
  <a href="https://github.com/C0FF1N/jolt/releases/latest"><img alt="Latest release" src="https://img.shields.io/github/v/release/C0FF1N/jolt"></a>
</p>

<p align="center"><img src="store/assets/screenshot-1.jpg" alt="The Jolt popup, connected to Claude Code" width="760"></p>

Jolt is a Chrome extension plus a small local [MCP](https://modelcontextprotocol.io) server. You press **Connect this
tab**; from then on your AI client can read that tab, click, type, take screenshots and read the console, using the
browser session you are already logged into. Nothing leaves your computer except what your own AI client sends.

<p align="center">
  <img src="docs/images/popup-connected.png" alt="Popup: sessions named by project, the live one marked, and the AI's recent actions" width="300">
  &nbsp;&nbsp;
  <img src="docs/images/popup-picker.png" alt="Popup: pick which client to connect to" width="300">
</p>

## Why Jolt

- **Works with several clients at once.** Claude Code and VS Code can run side by side: each gets its own server
  (ports 9470-9480) and the extension finds them all. No ports to type. Sessions are named by project
  (`Claude Code · my-site`), and the one whose AI is waiting for a tab is marked **needs a tab** and pre-selected.
- **Ask first, optionally.** With `JOLT_POLICY=ask`, risky actions (uploads, and clicks or submits on things like Delete,
  Pay, Send, Publish) wait for an Approve or Deny in the popup. No answer in a minute means denied, and an old extension
  that cannot ask means denied.
- **Auto-connect, per site, opt-in.** Switch on "Auto-connect on this site" and that site joins a free client when it
  loads. It never guesses: with several free sessions and none waiting for a tab, nothing connects.
- **Shows what the AI just did.** The popup lists the last few actions of the linked session (never the text it typed).
- **Heals itself.** Restart a client and Jolt releases the tab (no stuck "debugging" banner), then reconnects on its own,
  typically within about a second. It waits up to 15 minutes and never takes over a server another browser is using. A
  tool call made during a blip waits a few seconds for the reconnect instead of failing.
- **You can see what the AI does.** A cursor glides to every click and hover, with a ripple on click. Toggle it in the
  popup; it adds nothing to the page's text or accessibility snapshot.
- **Lean where it counts.** `browser_batch` runs several actions in one call, any action can skip the post-action
  snapshot, page snapshots are bounded, `browser_wait_for` is event-driven, and a disconnect never hangs a tool call.
  A single ordinary tool call performs about the same as upstream's (differences under ~10% are noise); the gains are in
  the batch and no-snapshot modes. See the [benchmarks](docs/performance-benchmarks.md) and the
  [audit of what was slow](docs/performance-audit.md).
- **Private by design.** Loopback only, one tab at a time, an explicit click to connect, password values never in
  snapshots, no account, no telemetry, no remote code. See [PRIVACY.md](PRIVACY.md) and
  [docs/security.md](docs/security.md).

## Tools

| Tool | What it does |
|------|--------------|
| `browser_snapshot` | Page as an accessibility tree. `mode: "interactive"` = controls only; `diff: true` = only what changed since your last snapshot. |
| `browser_find` | Find elements by role/text; returns only the matches with refs. Elements inside cross-origin frames (embedded apps, editors) are included and keep their ref across snapshots. |
| `browser_click` `browser_hover` `browser_type` `browser_select_option` `browser_upload_file` `browser_press_key` `browser_scroll` | Act on the page (also available inside `browser_batch`). |
| `browser_click_text` | Click a visible element by its text: custom dropdown options, web-component buttons, items inside frames. Prefers matches in an open dialog. |
| `browser_click_at` | Click a point of the last screenshot (asks first under `JOLT_POLICY=ask`). |
| `browser_viewport` | Show the tab at a phone or tablet size (`width`, `height`, `mobile`), then `reset`. |
| `browser_dialog` | Answer an alert/confirm/prompt/"Leave site?" dialog; while one is open other tools fail at once with `DIALOG_OPEN`. |
| `browser_batch` | Several actions in one call, with a result per action. Can branch (`if`), loop (`repeat`) and read data (`extract`). |
| `browser_ask_user` | Hand the tab to you for a sign-in, a code or a CAPTCHA, and wait until you press Done. |
| `browser_macro` | Save a routine under a name (`save`), or `record` it by doing it once yourself; run it with new values (`run`), `list`, `delete`. Elements are found by role/text at run time; use `{{var}}` for values such as passwords instead of saving them. |
| `browser_tabs` | `list`, `open`, `switch`, `close`. With `background: true` and `tab: <id>` on the other tools, several agents can work in their own tabs at once. Only the tab you connected plus tabs the AI opened itself are visible; it can never see or touch your other tabs, and it cannot close the one you connected. |
| `browser_extract` | Tables (headers + rows), links, JSON-LD, or the text of every element matching a selector, straight from the page; far cheaper than reading a snapshot. |
| `browser_get_network` | Recent requests (`#id`, method, URL, type, status, ms); `includeHeaders` adds response headers (no cookies or credentials); `responseOf` returns one body (100 KB cap, sign-in/token requests refused). Token-like query values are masked. |
| `browser_save_pdf` | Print the page to a PDF in `JOLT_OUTPUT_DIR` (default: temp folder `jolt-output`). |
| `browser_get_console_logs` `browser_screenshot` `browser_wait` `browser_wait_for` `browser_navigate` `browser_go_back` `browser_go_forward` | Diagnostics, waiting and navigation. |

Settings (environment of the server): `JOLT_POLICY=read-only` or `ask`, `JOLT_ALLOWED_HOSTS`, `JOLT_UPLOAD_DIRS`,
`JOLT_TOOLS=core,forms,diagnostics`, `JOLT_OUTPUT_DIR`, `JOLT_MACRO_DIR` (default `~/.jolt`).

## Install

You need Node 22+ and Chrome.

**1. The extension.** Install **[Jolt from the Chrome Web Store](https://chromewebstore.google.com/detail/cgbodbcoccdflknmaoekhblhjlkaijcb)**, or load it
unpacked: download `jolt-extension-<version>.zip` from the [latest release](../../releases/latest), unzip it, then
`chrome://extensions` → **Developer mode** → **Load unpacked**.

**2. The server.** Easiest: paste this into your AI app (Claude Code, VS Code agent mode, Cursor, Windsurf...). The
extension's setup page, which opens after you install it, has a fuller version with a copy button.

```text
Set up the Jolt MCP server: check that Node.js 22+ is installed, download
https://github.com/C0FF1N/jolt/releases/latest/download/jolt-server.mjs
to .jolt/jolt-server.mjs in my home folder, then register it in this app as a stdio MCP server named "jolt"
(command "node", argument: the full path to that file). Keep my other MCP servers. Then tell me how to restart.
```

By hand, download the server (it is one file):

```bash
# macOS, Linux
curl -fL --create-dirs -o "$HOME/.jolt/jolt-server.mjs" https://github.com/C0FF1N/jolt/releases/latest/download/jolt-server.mjs

# Windows (PowerShell)
curl.exe -fL --create-dirs -o "$HOME\.jolt\jolt-server.mjs" https://github.com/C0FF1N/jolt/releases/latest/download/jolt-server.mjs
```

Then add it to your client. Claude Code, for all your projects:

```bash
claude mcp add --scope user jolt -- node "$HOME/.jolt/jolt-server.mjs"
```

VS Code (`.vscode/mcp.json`, or your user-level `mcp.json`), with your own home folder in the path:

```json
{ "servers": { "jolt": { "type": "stdio", "command": "node", "args": ["/Users/YOU/.jolt/jolt-server.mjs"] } } }
```

Any other client: command `node`, with the full path to `jolt-server.mjs` as its only argument. To update the server,
download the file again and restart the client. Jolt is tested with Claude Code; VS Code and other clients
use their standard MCP stdio configuration, shown above.

**3. Connect.** Open the page you want automated, click the Jolt icon, press **Connect this tab**. Chrome shows its
"started debugging this browser" bar while the tab is linked; that is expected, and it disappears when the tab is
released. Then ask your AI to use the Jolt tools.

Only connect tabs you are willing to expose to your AI client.

## From source

```bash
git clone https://github.com/C0FF1N/jolt.git
cd jolt
corepack enable
pnpm install
pnpm run quickstart   # build everything, then register the server with Claude Code and VS Code
```

`pnpm run setup` does the registration alone (`-- --dry-run` previews; `-- --claude` / `-- --vscode` for one client).
It never overwrites an existing entry unless you pass `--force`, and it backs up VS Code's `mcp.json` first. Then load
`apps/extension/dist` in Chrome (the script prints the path). More: [docs/local-development.md](docs/local-development.md).

## How it works

```text
MCP client ──stdio──> jolt-mcp server ──ws://127.0.0.1:<port>──> Jolt extension ──chrome.debugger──> ONE tab
                           ^                                          │
                           └──────── http://127.0.0.1:<port>/info ────┘   (discovery, ports 9470-9480)
```

Details, measurements and design decisions are in [docs/](docs/):

- [Local development](docs/local-development.md): build, load the extension, configure clients, settings
- [Performance architecture](docs/performance-architecture.md), [audit](docs/performance-audit.md),
  [benchmarks](docs/performance-benchmarks.md)
- [Compatibility with Browser MCP](docs/compatibility.md): tool and protocol compatibility
- [Security model and known limitations](docs/security.md)
- [Releasing](docs/releasing.md)

## Contributing

Issues and pull requests are welcome. Read [CONTRIBUTING.md](CONTRIBUTING.md) first; report vulnerabilities privately as
described in [SECURITY.md](SECURITY.md). Everyone taking part is expected to follow the
[Code of Conduct](CODE_OF_CONDUCT.md).

## Credits and licence

Created by **C0FF1N**. Licensed under [Apache-2.0](LICENSE).

Jolt's server began as a fork of the [Browser MCP](https://github.com/browsermcp/mcp) server (Apache-2.0) and keeps
its tool names and schemas where possible; the Chrome extension is an independent implementation. Jolt is not
affiliated with or endorsed by the Browser MCP project, Anthropic or Microsoft. See [NOTICE](NOTICE) for attribution.
