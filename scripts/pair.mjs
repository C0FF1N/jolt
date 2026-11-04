#!/usr/bin/env node
// Creates (or shows) the Jolt pairing code. Paste it into the extension popup > Advanced > Pairing code.
// Once ~/.jolt/pairing.json exists, servers only accept an extension that proves it knows the code.
// Delete the file to turn pairing off. JOLT_HOME overrides the folder.
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const dir = process.env.JOLT_HOME ?? path.join(os.homedir(), ".jolt");
const file = path.join(dir, "pairing.json");
let secret;
if (existsSync(file)) secret = JSON.parse(readFileSync(file, "utf8")).secret;
if (!/^[0-9a-f]{32,}$/.test(secret ?? "")) {
  secret = randomBytes(16).toString("hex");
  mkdirSync(dir, { recursive: true });
  writeFileSync(file, JSON.stringify({ secret }), { mode: 0o600 });
}
console.log(`Pairing code: ${secret}\nPaste it into the Jolt popup (Advanced > Pairing code), then restart your MCP client.`);
