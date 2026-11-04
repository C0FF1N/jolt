/**
 * Mutual pairing handshake. The user copies a secret from `node scripts/pair.mjs` into the popup;
 * both sides then prove they know it (HMAC over two fresh nonces) before any command flows.
 * Must mirror apps/server/src/pairing.ts.
 */

const enc = new TextEncoder();
const hex = (b: ArrayBuffer | Uint8Array) =>
  [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");

export async function pairingMac(secret: string, label: "ext" | "srv", a: string, b: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(await crypto.subtle.sign("HMAC", key, enc.encode(`${label}|${a}|${b}`)));
}

export const randomNonce = (): string => hex(crypto.getRandomValues(new Uint8Array(16)));

export const isPairingCode = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{32,}$/.test(v);

type Frame = { type?: unknown; payload?: any };
type SocketLike = {
  onmessage: ((ev: any) => any) | null;
  send(data: string): void;
};

function nextFrame(socket: SocketLike, type: string, timeoutMs: number): Promise<Frame> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("The server did not answer the pairing challenge.")), timeoutMs);
    socket.onmessage = (ev) => {
      let f: Frame;
      try {
        f = JSON.parse(String(ev.data));
      } catch {
        return;
      }
      if (f.type !== type) return;
      clearTimeout(timer);
      resolve(f);
    };
  });
}

/**
 * Runs the handshake on a freshly opened socket. Call it synchronously after open so the server's
 * challenge cannot arrive before the listener exists. Rejects when the server cannot prove the secret.
 */
export async function pairWith(socket: SocketLike, code: string, timeoutMs = 3000): Promise<void> {
  const serverNonce = String((await nextFrame(socket, "challenge", timeoutMs)).payload?.nonce ?? "");
  const nonce = randomNonce();
  const ok = nextFrame(socket, "authOk", timeoutMs);
  socket.send(JSON.stringify({ type: "auth", payload: { nonce, mac: await pairingMac(code, "ext", serverNonce, nonce) } }));
  const proof = String((await ok).payload?.mac ?? "");
  if (proof !== (await pairingMac(code, "srv", nonce, serverNonce))) {
    throw new Error("This server failed the pairing check (wrong code, or not your Jolt server).");
  }
  socket.onmessage = null;
}
