# jolt-mcp

The MCP server for **[Jolt](https://github.com/C0FF1N/jolt)**: it lets Claude Code, VS Code (Copilot agent mode),
Cursor, Windsurf and other [MCP](https://modelcontextprotocol.io) clients drive **one browser tab you choose**, quickly
and visibly, through the Jolt Chrome extension. Everything stays on your computer (loopback only).

## Use it

1. Install the **[Jolt extension from the Chrome Web Store](https://chromewebstore.google.com/detail/cgbodbcoccdflknmaoekhblhjlkaijcb)** (or load it unpacked from the
   [releases](https://github.com/C0FF1N/jolt/releases)).
2. Set up this server. Easiest: paste this into your AI app (Claude Code, VS Code agent mode, Cursor, Windsurf...) and let it do the work. The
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
   download the file again and restart the client.
3. Open the page you want automated, click the Jolt icon and press **Connect this tab**.

Requires Node 22 or newer. Several clients can run at once; each server takes the first free port in 9470-9480 and the
extension finds them all.

## Settings (environment variables)

| Variable | Effect |
|---|---|
| `JOLT_PORT` | Pin the server to exactly this port (no fallback). |
| `JOLT_BASE_PORT` | Start the 11-port range here instead of 9470. |
| `JOLT_CONNECT_GRACE_MS` | How long a tool call waits for the extension to reconnect (default 4000, `0` = fail at once). |
| `JOLT_MAX_SNAPSHOT_CHARS` | Cap on snapshot size (default 200000, `0` = unlimited). |
| `JOLT_TRACE=1` | Timing/size trace on stderr (never page content). |

The older `BROWSERMCP_*` names still work.

## Tools

`browser_navigate`, `browser_go_back`, `browser_go_forward`, `browser_snapshot`, `browser_click`, `browser_hover`,
`browser_type`, `browser_select_option`, `browser_upload_file`, `browser_press_key`, `browser_wait`, `browser_wait_for`,
`browser_get_console_logs`, `browser_get_network` (recent requests, no bodies), `browser_extract` (tables, links, JSON-LD), `browser_save_pdf` (written to JOLT_OUTPUT_DIR), `browser_screenshot`, and `browser_batch` (several actions in one call).

## More

Documentation, security model and source: <https://github.com/C0FF1N/jolt>.
Licensed under Apache-2.0. Derived from the [Browser MCP](https://github.com/browsermcp/mcp) server; Jolt is not
affiliated with or endorsed by that project (see `NOTICE`).
