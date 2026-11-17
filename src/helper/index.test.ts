import { Duplex } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runHelper } from "./index";

const ENV = { FREELENS_AKS_ENDPOINT: "ep", FREELENS_AKS_NONCE: "nonce" };

type FakeSocket = Duplex & { onRequest?: () => void };

function fakeIo(connectImpl: (attempt: number, socket: FakeSocket) => void) {
  const out: string[] = [];
  const err: string[] = [];
  const sent: string[] = [];
  let clock = 0;
  let attempt = 0;
  return {
    out,
    err,
    sent,
    io: {
      connect: () => {
        attempt += 1;
        const socket: FakeSocket = new Duplex({
          allowHalfOpen: false,
          read() {},
          write(chunk, _enc, cb) {
            sent.push(String(chunk));
            cb();
            socket.onRequest?.();
          },
        });
        connectImpl(attempt, socket);
        return socket as unknown as import("node:net").Socket;
      },
      stdout: (s: string) => out.push(s),
      stderr: (s: string) => err.push(s),
      sleep: async (ms: number) => {
        clock += ms;
      },
      now: () => clock,
    },
  };
}

function failWith(socket: FakeSocket, code: string) {
  queueMicrotask(() => socket.emit("error", Object.assign(new Error(code), { code })));
}

function replyWith(socket: FakeSocket, response: object) {
  socket.onRequest = () => {
    socket.push(`${JSON.stringify(response)}
`);
    socket.push(null);
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("runHelper", () => {
  it("retries connect failures and then prints the ExecCredential", async () => {
    const f = fakeIo((n, s) => {
      if (n === 1) failWith(s, "ENOENT");
      else if (n === 2) failWith(s, "ECONNREFUSED");
      else replyWith(s, { ok: true, status: { token: "abc" } });
    });
    const code = await runHelper(["--cluster", "k1"], ENV, f.io);
    expect(code).toBe(0);
    const printed = f.out.join("");
    expect(printed).toContain('"kind":"ExecCredential"');
    expect(printed.endsWith("\n")).toBe(true);
    expect(JSON.parse(printed).status).toEqual({ token: "abc" });
    expect(JSON.parse(f.sent[f.sent.length - 1])).toEqual({ nonce: "nonce", clusterKey: "k1" });
    expect(f.err).toEqual([]);
  });

  it("gives up after 30 s with a not-running message", async () => {
    const f = fakeIo((_n, s) => failWith(s, "ENOENT"));
    const code = await runHelper(["--cluster", "k1"], ENV, f.io);
    expect(code).toBe(1);
    expect(f.err.join("")).toContain("Freelens AKS connector is not running");
    expect(f.out).toEqual([]);
  });

  it("fails without a nonce", async () => {
    const f = fakeIo(() => {});
    const code = await runHelper(["--cluster", "k1"], { FREELENS_AKS_ENDPOINT: "ep" }, f.io);
    expect(code).toBe(1);
    expect(f.err.join("")).toContain("Freelens AKS connector: missing configuration");
  });

  it("fails without --cluster or endpoint", async () => {
    expect(await runHelper([], ENV, fakeIo(() => {}).io)).toBe(1);
    expect(await runHelper(["--cluster", "k"], { FREELENS_AKS_NONCE: "n" }, fakeIo(() => {}).io)).toBe(1);
  });

  it("prints the error of an ok:false response to stderr", async () => {
    const f = fakeIo((_n, s) => replyWith(s, { ok: false, error: "Sign in to Azure again" }));
    const code = await runHelper(["--cluster", "k1"], ENV, f.io);
    expect(code).toBe(1);
    expect(f.err.join("")).toContain("Sign in to Azure again");
    expect(f.out).toEqual([]);
  });

  it("gives up when no response arrives within 60 s", async () => {
    vi.useFakeTimers();
    const f = fakeIo(() => {});
    const result = runHelper(["--cluster", "k1"], ENV, f.io);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await result).toBe(1);
    expect(f.out).toEqual([]);
    expect(f.err.join("")).not.toBe("");
  });

  it("prints ok for --self-test without other checks", async () => {
    const f = fakeIo(() => {});
    expect(await runHelper(["--self-test"], {}, f.io)).toBe(0);
    expect(f.out.join("")).toBe("ok\n");
  });
});
