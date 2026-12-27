import { DEFAULT_PORT, friendlyClientName, hostOf } from "./policy";
import type { Push, Request, ServerInfo, Status } from "./types";
import { stageOf } from "./view-model";

const SCAN_EVERY_MS = 2_500;

const $ = (id: string) => document.getElementById(id) as HTMLElement;
const root = document.documentElement;
const ask = <T>(msg: Request) => chrome.runtime.sendMessage(msg) as Promise<T>;
const setText = (id: string, text: string) => {
  // Unchanged text is left alone, so screen readers don't announce it on every scan.
  if ($(id).textContent !== text) $(id).textContent = text;
};

const intro = { title: $("title").textContent ?? "", sub: $("sub").textContent ?? "" };
let status: Status = { state: "idle", port: DEFAULT_PORT, pinned: false };
let servers: ServerInfo[] = [];

async function render() {
  const stage = stageOf(status, servers);
  const client = stage === "connected" ? status.server?.client : (servers.find((s) => s.wanting) ?? servers[0] ?? status.server)?.client;
  const app = client ? friendlyClientName(client) : "Your AI app";
  const tab = stage === "connected" && status.tabId !== undefined ? await chrome.tabs.get(status.tabId).catch(() => undefined) : undefined;

  root.dataset.stage = stage;
  // Once linked, the guide stays: a client restart must not throw the reader back to setup.
  if (stage === "connected") root.dataset.guide = "";

  document.title = stage === "connected" ? "Jolt is connected" : "Set up Jolt";
  setText("app-name", app);
  setText("app-state", stage === "setup" ? "Not found yet" : "Jolt server running");
  setText("tab-name", tab?.title || "Your tab");
  setText("tab-state", stage === "connected" ? (hostOf(tab?.url) ?? "Connected") : "Not connected");

  if (stage === "connected") {
    setText("title", `Connected to ${client ? app : "your AI app"}`);
    setText("sub", "It can now read and control the tab you connected. Go back to the app and ask for what you need.");
  } else if (status.state === "error") {
    setText("title", "The tab couldn't connect");
    setText("sub", status.error ?? "Click the Jolt icon in that tab and try again.");
  } else if (stage === "ready") {
    setText("title", `${app} is ready`);
    setText("sub", "The Jolt server is running. The last step is to connect a tab.");
  } else if (root.dataset.guide !== undefined) {
    setText("title", "Your AI app is closed");
    setText("sub", "Open it again to keep using Jolt.");
  } else {
    setText("title", intro.title);
    setText("sub", intro.sub);
  }
}

async function refresh() {
  try {
    const { servers: found, ...rest } = await ask<Status & { servers: ServerInfo[] }>({ type: "scan" });
    servers = found;
    status = rest;
  } catch {
    /* service worker restarting: next tick */
  }
  await render();
}

document.addEventListener("click", async (e) => {
  const button = (e.target as Element).closest<HTMLButtonElement>(".copyable button");
  const source = button?.closest(".copyable")?.querySelector<HTMLElement>("[data-text]");
  if (!button || !source) return;
  const label = (button.dataset.label ??= button.textContent ?? "");
  try {
    await navigator.clipboard.writeText(source.textContent ?? "");
    button.textContent = "Copied";
  } catch {
    getSelection()?.selectAllChildren(source); // leaves Ctrl+C as the way out
    button.textContent = "Press Ctrl+C";
  }
  setText("copied", button.textContent);
  setTimeout(() => {
    button.textContent = label;
    setText("copied", "");
  }, 2_000);
});

$("toggle-setup").addEventListener("click", () => {
  const open = root.toggleAttribute("data-setup");
  $("toggle-setup").setAttribute("aria-expanded", String(open));
  if (open) $("setup").scrollIntoView();
});

chrome.runtime.onMessage.addListener((m: Push) => {
  if (m?.type !== "status" || !m.status) return; // without one it is the popup asking the background
  status = m.status;
  void render();
});

void (async () => {
  const { os } = await chrome.runtime.getPlatformInfo();
  root.dataset.os = os;
  const home = { win: "C:/Users/YOUR_NAME", mac: "/Users/YOUR_NAME" }[os as string] ?? "/home/YOUR_NAME";
  document.querySelectorAll(".home").forEach((el) => (el.textContent = home));
  await refresh();
  setInterval(() => void refresh(), SCAN_EVERY_MS);
})();
