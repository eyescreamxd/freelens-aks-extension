import { createServer, type Server } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createReachabilityCheck } from "./reachability";

let server: Server | undefined;
afterEach(async () => {
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  server = undefined;
});

const listen = async (): Promise<number> => {
  server = createServer((socket) => socket.destroy());
  await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  return address.port;
};

describe("createReachabilityCheck", () => {
  it("answers true when the server accepts a connection", async () => {
    const port = await listen();
    await expect(createReachabilityCheck({ env: {} })(`https://127.0.0.1:${port}`)).resolves.toBe(true);
  });

  it("answers false when nothing listens", async () => {
    const port = await listen();
    await new Promise<void>((resolve) => server?.close(() => resolve()));
    server = undefined;
    await expect(createReachabilityCheck({ env: {} })(`https://127.0.0.1:${port}`)).resolves.toBe(false);
  });

  it("answers false when the connection does not complete in time", async () => {
    const connect = vi.fn(() => ({ on: vi.fn(), setTimeout: (_ms: number, cb: () => void) => cb(), destroy: vi.fn() }));
    const check = createReachabilityCheck({ env: {}, connect, timeoutMs: 10 });
    await expect(check("https://cluster.hcp.example.io:443")).resolves.toBe(false);
  });

  it("checks nothing behind a proxy, which the direct connection would not take", async () => {
    const connect = vi.fn();
    for (const name of ["HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"]) {
      const check = createReachabilityCheck({ env: { [name]: "http://proxy:3128" }, connect });
      await expect(check("https://cluster.hcp.example.io:443")).resolves.toBe(true);
    }
    expect(connect).not.toHaveBeenCalled();
  });

  it("treats a server it cannot parse as reachable, leaving the decision to the connection itself", async () => {
    const connect = vi.fn();
    await expect(createReachabilityCheck({ env: {}, connect })("not a url")).resolves.toBe(true);
    expect(connect).not.toHaveBeenCalled();
  });
});
