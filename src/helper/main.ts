// Bundle entry of the exec helper: runs runHelper with real I/O. Plain Node, no host, React, mobx or Electron.

import net from "node:net";
import { checkEndpointDir } from "./endpoint-dir";
import { runHelper } from "./index";

process.exitCode = await runHelper(process.argv.slice(2), process.env, {
  connect: (endpoint) => net.connect(endpoint),
  checkEndpoint: (endpoint) => checkEndpointDir(endpoint, process.platform, process.getuid?.()),
  stdout: (s) => void process.stdout.write(s),
  stderr: (s) => void process.stderr.write(s),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now: () => Date.now(),
});
