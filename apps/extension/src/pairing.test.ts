import { describe, expect, it } from "vitest";

import { isPairingCode, pairWith, pairingMac } from "./pairing";

const secret = "cd".repeat(16);

/** A fake server socket that answers the handshake with `serverSecret`. */
function fakeSocket(serverSecret: string) {
  const s: any = {
    onmessage: null,
    send(data: string) {
      const { payload } = JSON.parse(data);
      void pairingMac(serverSecret, "srv", payload.nonce, "sn").then((mac) =>
        queueMicrotask(() => s.onmessage?.({ data: JSON.stringify({ type: "authOk", payload: { mac } }) })),
      );
    },
  };
  setTimeout(() => s.onmessage?.({ data: JSON.stringify({ type: "challenge", payload: { nonce: "sn" } }) }), 0);
  return s;
}

describe("pairWith", () => {
  it("accepts a server that knows the secret", async () => {
    await expect(pairWith(fakeSocket(secret), secret)).resolves.toBeUndefined();
  });
  it("rejects an impostor server", async () => {
    await expect(pairWith(fakeSocket("ef".repeat(16)), secret)).rejects.toThrow(/pairing check/);
  });
  it("validates code shape", () => {
    expect(isPairingCode(secret)).toBe(true);
    expect(isPairingCode("nope")).toBe(false);
  });
});
