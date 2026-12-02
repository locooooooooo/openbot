import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createSocket } from "node:dgram";
import { lookup } from "node:dns/promises";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, get, type RequestListener, type Server } from "node:http";
import { createRequire } from "node:module";
import { connect } from "node:net";
import { join, resolve } from "node:path";
import { readPrivateNetworkPolicy } from "../src/main/private-network-policy";
import { restrictNodeNetwork } from "../src/main/private-node-network";

const reportDirectory = resolve(".openbot-build", "private-network");
if (process.versions.bun) {
  await mkdir(reportDirectory, { recursive: true });
  const scratch = await mkdtemp(join(reportDirectory, "run-"));
  try {
    const cli = join(scratch, "check.mjs");
    execFileSync(process.execPath, ["build", "scripts/private-network-e2e.ts", "--target=node", `--outfile=${cli}`]);
    execFileSync(process.execPath, [
      "build",
      "scripts/private-chromium-e2e.ts",
      "--target=node",
      "--external=electron",
      "--format=cjs",
      `--outfile=${join(scratch, "private-chromium.cjs")}`,
    ]);
    const require = createRequire(import.meta.url);
    const electron = require("electron");
    const electronVersion = require("electron/package.json").version;
    execFileSync("node", [cli], {
      stdio: "inherit",
      env: {
        ...process.env,
        OPENBOT_PRIVATE_TEST_ELECTRON: electron,
        OPENBOT_PRIVATE_TEST_ELECTRON_VERSION: electronVersion,
        OPENBOT_PRIVATE_TEST_SCRATCH: scratch,
      },
    });
  } finally {
    await rm(scratch, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  }
  process.exit(0);
}

async function serve(handle: RequestListener): Promise<{ server: Server; origin: string }> {
  const server = createServer(handle);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address === "object");
  return { server, origin: `http://127.0.0.1:${address.port}` };
}

async function runChromium(
  executable: string,
  directory: string,
  name: string,
  env: NodeJS.ProcessEnv,
): Promise<number | null> {
  const child = spawn(
    executable,
    [resolve(directory, "private-chromium.cjs"), `--user-data-dir=${resolve(directory, name)}`],
    {
      env,
      stdio: "inherit",
      timeout: 65_000,
      windowsHide: true,
    },
  );
  await once(child, "exit");
  return child.exitCode;
}

let deniedRequests = 0;
let deniedConnections = 0;
let deniedDatagrams = 0;
let privateRequests = 0;
let privateWebSockets = 0;
const denied = await serve((_request, response) => {
  deniedRequests++;
  response.end();
});
denied.server.on("connection", (socket) => {
  deniedConnections++;
  socket.destroy();
});
const udp = createSocket("udp4");
udp.on("message", () => {
  deniedDatagrams++;
});
udp.bind(Number(new URL(denied.origin).port), "127.0.0.1");
await once(udp, "listening");
const privateHost = await serve((request, response) => {
  privateRequests++;
  if (request.url === "/redirect") response.writeHead(307, { location: denied.origin });
  response.end("private");
});
privateHost.server.on("upgrade", (request, socket) => {
  const key = request.headers["sec-websocket-key"];
  if (!key) return socket.destroy();
  privateWebSockets++;
  const digest = createHash("sha1").update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
  socket.end(
    `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${digest}\r\n\r\n`,
  );
});

try {
  const env = {
    OPENBOT_PRIVATE_MODE: "1",
    OPENBOT_AUTH_API_URL: privateHost.origin,
    OPENBOT_REMOTE_SIGNAL_URL: privateHost.origin.replace("http:", "ws:"),
    OPENBOT_MAGPIE_BASE_URL: `${privateHost.origin}/v1`,
  };
  for (const packaged of [false, true]) {
    assert.throws(() => readPrivateNetworkPolicy({}, packaged));
    assert.throws(() => readPrivateNetworkPolicy({ ...env, OPENBOT_PRIVATE_MODE: "0" }, packaged));
    for (const name of ["OPENBOT_AUTH_API_URL", "OPENBOT_MAGPIE_BASE_URL", "OPENBOT_REMOTE_SIGNAL_URL"]) {
      assert.throws(() => readPrivateNetworkPolicy({ ...env, [name]: undefined }, packaged));
    }
    assert.throws(() =>
      readPrivateNetworkPolicy({ ...env, OPENBOT_REMOTE_SIGNAL_URL: "wss://signal.openbot.run/v1" }, packaged),
    );
    const unflagged = readPrivateNetworkPolicy({ ...env, OPENBOT_PRIVATE_MODE: undefined }, packaged);
    assert(unflagged.allowsUrl(privateHost.origin));
    assert.equal(unflagged.allowsUrl(denied.origin), false);
  }
  restrictNodeNetwork(readPrivateNetworkPolicy(env, true));
  assert.equal(await (await fetch(privateHost.origin)).text(), "private");
  await assert.rejects(fetch(`${privateHost.origin}/redirect`));
  await assert.rejects(fetch(denied.origin), { code: "EACCES" });
  await assert.rejects(new Promise((resolve, reject) => get(denied.origin, resolve).on("error", reject)), {
    code: "EACCES",
  });
  let dnsCalls = 0;
  const socket = connect({
    host: "network-check.invalid",
    port: 443,
    lookup: () => {
      dnsCalls++;
      throw new Error("The test reached a DNS resolver.");
    },
  });
  const [socketError] = await once(socket, "error");
  assert.equal(socketError.code, "EACCES");
  await assert.rejects(lookup("network-check.invalid"), { code: "EACCES" });
  assert.equal(dnsCalls, 0);
  assert.equal(deniedRequests, 0);
  assert.equal(privateRequests, 2);
  const electron = process.env.OPENBOT_PRIVATE_TEST_ELECTRON;
  const electronVersion = process.env.OPENBOT_PRIVATE_TEST_ELECTRON_VERSION;
  const directory = process.env.OPENBOT_PRIVATE_TEST_SCRATCH;
  assert(electron && electronVersion && directory);
  const direct = {
    ...process.env,
    ...env,
    OPENBOT_PRIVATE_MODE: undefined,
    ELECTRON_RENDERER_URL: undefined,
    OPENBOT_PRIVATE_TEST_DENIED_URL: denied.origin,
  };
  const mustReject = { ...direct, OPENBOT_PRIVATE_TEST_REQUIRE_REJECTION: "1" };
  const missing = await runChromium(electron, directory, "missing-profile", {
    ...mustReject,
    OPENBOT_AUTH_API_URL: undefined,
    OPENBOT_MAGPIE_BASE_URL: undefined,
    OPENBOT_REMOTE_SIGNAL_URL: undefined,
  });
  assert.equal(missing, 1);
  const disabled = await runChromium(electron, directory, "disabled-profile", {
    ...mustReject,
    OPENBOT_PRIVATE_MODE: "0",
  });
  assert.equal(disabled, 1);
  assert.equal(privateRequests, 2);
  const status = await runChromium(electron, directory, "chromium-profile", direct);
  assert.equal(
    status,
    0,
    `The Chromium network check failed. Unapproved TCP=${deniedConnections}, UDP=${deniedDatagrams}`,
  );
  assert.equal(deniedRequests, 0);
  assert.equal(deniedConnections, 0);
  assert.equal(deniedDatagrams, 0);
  assert.equal(privateWebSockets, 1);
  const report = {
    privateRequests,
    privateWebSockets,
    deniedRequests,
    deniedConnections,
    deniedDatagrams,
    dnsCalls,
    redirectsBlocked: true,
    missingServiceBlocked: true,
    unpackagedMissingSettingsExit: missing,
    unpackagedDisableAttemptExit: disabled,
    chromiumChecked: true,
    electronVersion,
  };
  await mkdir(reportDirectory, { recursive: true });
  await writeFile(join(reportDirectory, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
  process.stdout.write(`${JSON.stringify(report)}\n`);
} finally {
  udp.close();
  denied.server.closeAllConnections();
  privateHost.server.closeAllConnections();
  await Promise.all([denied.server[Symbol.asyncDispose](), privateHost.server[Symbol.asyncDispose]()]);
}
