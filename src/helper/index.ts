// Plain Node entry, run as `ELECTRON_RUN_AS_NODE=1 <freelens> helper.js` from a kubeconfig exec plugin. It must not
// import `@freelensapp/extensions`, React, mobx or Electron.

import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execCredential, type HelperRequest, type HelperResponse } from "./protocol";

interface HelperIo {
  connect: (endpoint: string) => net.Socket;
  stdout: (s: string) => void;
  stderr: (s: string) => void;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
}

const CONNECT_DEADLINE_MS = 30_000;
const RETRY_MS = 500;
const RESPONSE_TIMEOUT_MS = 60_000;
const RETRYABLE = new Set(["ENOENT", "ECONNREFUSED", "EPIPE"]);

type Exchange =
  | { kind: "response"; response: HelperResponse }
  | { kind: "retry" }
  | { kind: "failed"; message: string };

/** One connect + request + response attempt. */
function exchange(io: HelperIo, endpoint: string, request: HelperRequest): Promise<Exchange> {
  return new Promise((resolve) => {
    let settled = false;
    let data = "";
    const socket = io.connect(endpoint);
    const finish = (result: Exchange) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(result);
    };
    const timer = setTimeout(
      () => finish({ kind: "failed", message: "Freelens AKS connector did not answer in time" }),
      RESPONSE_TIMEOUT_MS,
    );
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => {
      data += chunk;
    });
    socket.on("error", (error: NodeJS.ErrnoException) => {
      if (RETRYABLE.has(error.code ?? "")) return finish({ kind: "retry" });
      finish({ kind: "failed", message: "Freelens AKS connector connection failed" });
    });
    socket.on("close", () => {
      try {
        const response = JSON.parse(data) as HelperResponse;
        if (typeof response === "object" && response !== null && typeof response.ok === "boolean") {
          return finish({ kind: "response", response });
        }
      } catch {
        // Fall through to the failure below.
      }
      finish({ kind: "failed", message: "Freelens AKS connector sent an invalid response" });
    });
    socket.write(`${JSON.stringify(request)}\n`);
  });
}

export async function runHelper(
  argv: string[],
  env: Record<string, string | undefined>,
  io: HelperIo,
): Promise<number> {
  if (argv.includes("--self-test")) {
    io.stdout("ok\n");
    return 0;
  }
  const flag = argv.indexOf("--cluster");
  const clusterKey = flag === -1 ? undefined : argv[flag + 1];
  const endpoint = env.FREELENS_AKS_ENDPOINT;
  const nonce = env.FREELENS_AKS_NONCE;
  if (!clusterKey || !endpoint || !nonce) {
    io.stderr("Freelens AKS connector: missing configuration\n");
    return 1;
  }

  const started = io.now();
  for (;;) {
    const result = await exchange(io, endpoint, { nonce, clusterKey });
    if (result.kind === "response") {
      if (result.response.ok) {
        io.stdout(`${JSON.stringify(execCredential(result.response.status))}\n`);
        return 0;
      }
      io.stderr(`${result.response.error}\n`);
      return 1;
    }
    if (result.kind === "failed") {
      io.stderr(`${result.message}\n`);
      return 1;
    }
    if (io.now() - started >= CONNECT_DEADLINE_MS) {
      io.stderr("Freelens AKS connector is not running. Start Freelens and try again.\n");
      return 1;
    }
    await io.sleep(RETRY_MS);
  }
}

// Run only when this module is the process entry, so importing it in a test has no side effects.
const isEntry = process.argv[1] !== undefined && fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);

if (isEntry) {
  const code = await runHelper(process.argv.slice(2), process.env, {
    connect: (endpoint) => net.connect(endpoint),
    stdout: (s) => void process.stdout.write(s),
    stderr: (s) => void process.stderr.write(s),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now: () => Date.now(),
  });
  process.exitCode = code;
}
