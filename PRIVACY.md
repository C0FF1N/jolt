# Jolt privacy policy

_Last updated: 2026-12-27_

Jolt (the Chrome extension) and `jolt-mcp` (its companion server) are open-source software by C0FF1N.

**Jolt does not collect, store, sell, share or transmit your data to its developer or to any third party. There are no
accounts, no analytics, no telemetry, and the extension downloads and runs no remote code.**

## What Jolt can access, and when

Only after you press **Connect this tab**, only for that tab (including the frames embedded in it) and for tabs that
tab or your MCP client opens from it, and only until you disconnect, close the tab or close the browser:

- the page content as an accessibility snapshot (text, roles, labels; the values of password fields are never included);
- the tab's URL and title;
- screenshots and console messages, when your MCP client asks for them;
- the list of network requests the tab makes (method, URL with token-like values masked, status, timing, and response
  headers without cookies or credentials), and the body of a single response when your MCP client asks for it; bodies of
  sign-in, token and session requests are never returned;
- the ability to click, type, press keys, choose options, scroll and navigate (http/https only) in that tab, as
  directed by your MCP client.

Jolt does nothing on tabs you have not connected, and nothing while disconnected. While a tab is connected, Chrome shows
its "started debugging this browser" notice.

Screenshots and console output are not filtered: if something sensitive is visible on the page, it can appear in them.

## Where that data goes

Only to the Jolt server running **on your own computer**, over the loopback address (`127.0.0.1`), never over the
internet. The server hands it to the MCP client (for example Claude Code or VS Code) that started it.

That client is software you chose and configured. **What it does with the data, including sending it to an AI model
provider, is governed by that client's own terms and privacy policy, not by Jolt.** Connect only tabs you are
comfortable sharing with that client.

## What Jolt stores

On your device only:

- settings in `chrome.storage.local`: whether the AI cursor is shown, the last server port used, an optional fixed
  port you typed, the profile name you chose, a random profile id, sites you chose to auto-connect, an optional
  pairing code, and whether the setup page has already shown you the guide;
- the ids of the connected tab and the tabs opened from it, the local server's port and MCP client name, and the time the link last changed, in
  `chrome.storage.session`, which Chrome erases when the browser closes.

Nothing is synced or uploaded. The server saves the macros you or your AI create in `~/.jolt/macros.json`. When you record
one, that file holds the text you typed, except passwords, card details and one-time codes, which are never saved; your AI is
told only how long the text was. The server keeps nothing else on disk unless you switch on its optional trace log
(`JOLT_TRACE_FILE`), which records only timings and sizes, never page content.

## Why each permission is needed

| Permission | Why |
|---|---|
| `debugger` | Operates the connected tab: reads its accessibility tree (including embedded frames), takes screenshots, lists its network requests, and sends clicks, typing and navigation through the Chrome DevTools Protocol. Attached only to the tab you connect (and tabs opened from it); released on disconnect or when the local server goes away. |
| `tabs` | Reads the connected tab's URL and title (shown in the popup, used to refuse pages Chrome does not allow), finds the active tab so the popup can connect it, and opens, switches to and closes tabs opened from the connected tab. |
| `storage` | Remembers the settings and session described above. |
| `alarms` | Wakes the extension every 30 seconds while a tab is armed, so it can reconnect to the local server after Chrome suspends it. |
| `http://127.0.0.1/*` | Finds your local Jolt server by asking `http://127.0.0.1:<port>/info` on ports 9470-9480. Loopback only; no external hosts. |

## How the data is used

Only to provide the extension's single purpose: letting an MCP client you run locally operate the tab you
explicitly connect (and tabs opened from it). It is not used for advertising, profiling or credit decisions, it is not sold or transferred except
to your own local MCP client as described above, and no person at Jolt can see it.

## Children

Jolt is a developer tool and is not directed at children.

## Verify it yourself

Everything described here is open source (Apache-2.0) at <https://github.com/C0FF1N/jolt>. The security model and its
known limitations are in [docs/security.md](docs/security.md).

## Changes

Changes to this policy are made in the repository and noted in the [changelog](CHANGELOG.md); the date above is updated.

## Contact

Open an issue at <https://github.com/C0FF1N/jolt/issues>. For security problems, see [SECURITY.md](SECURITY.md).
