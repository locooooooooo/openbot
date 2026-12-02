import { spawn } from "node:child_process";
import { once } from "node:events";
import { access, readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const require = createRequire(import.meta.url);
const settingsRoot = process.env.LOCALAPPDATA || process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
const settingsFile = process.argv[2] || join(settingsRoot, "OpenBot Private", "connection.json");
const account = "http://127.0.0.1:3100";
const signal = "ws://127.0.0.1:8081/v1/signal";

async function requireFreePort(port) {
  const server = createServer();
  const listening = once(server, "listening");
  server.listen({ host: "127.0.0.1", port, exclusive: true });
  await listening;
  const closed = once(server, "close");
  server.close();
  await closed;
}

async function launch() {
  const config = JSON.parse(await readFile(settingsFile, "utf8"));
  if (
    typeof config.server !== "string" ||
    !/^(?:[a-zA-Z0-9_][a-zA-Z0-9_.-]*@)?[a-zA-Z0-9][a-zA-Z0-9.:-]*$/u.test(config.server)
  ) {
    throw new Error("Set server to your SSH destination in connection.json.");
  }
  const port = config.sshPort ?? 22;
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid SSH port.");
  if (config.identityFile && (typeof config.identityFile !== "string" || !isAbsolute(config.identityFile))) {
    throw new Error("Use an absolute identityFile path.");
  }
  const electron = require("electron");
  await Promise.all([access(electron), access(join(root, "out", "main", "start.js"))]);
  const env = {
    ...process.env,
    OPENBOT_PRIVATE_MODE: "1",
    OPENBOT_PRIVATE_SERVER_ID: `${config.server}:${port}`,
    OPENBOT_AUTH_API_URL: account,
    OPENBOT_REMOTE_SIGNAL_URL: signal,
    OPENBOT_MAGPIE_BASE_URL: config.magpieBaseUrl || "http://127.0.0.1:3425/v1",
  };
  if (config.magpieModel) env.OPENBOT_MAGPIE_MODEL = config.magpieModel;
  for (const name of Object.keys(env)) {
    if (
      name.startsWith("OPENBOT_DEV_") ||
      ["ELECTRON_RUN_AS_NODE", "ELECTRON_RENDERER_URL", "NODE_OPTIONS", "OPENBOT_MOBILE_AUTH_API_URL"].includes(name)
    )
      delete env[name];
  }
  const desktopOptions = { cwd: root, env, stdio: "inherit", windowsHide: true };
  try {
    await Promise.all([requireFreePort(3100), requireFreePort(8081)]);
  } catch (error) {
    if (error.code !== "EADDRINUSE") throw error;
    const activation = spawn(electron, [root, "--openbot-activate-existing"], desktopOptions);
    const [code] = await once(activation, "exit");
    if (code !== 0) throw new Error("A tunnel port is already in use and this private desktop is not open.");
    return;
  }
  const sshArgs = [
    "-N",
    "-T",
    "-p",
    String(port),
    "-o",
    "BatchMode=yes",
    "-o",
    "StrictHostKeyChecking=yes",
    "-o",
    "ExitOnForwardFailure=yes",
    "-o",
    "ServerAliveInterval=20",
    "-o",
    "ServerAliveCountMax=3",
  ];
  if (config.identityFile) sshArgs.push("-o", "IdentitiesOnly=yes", "-i", config.identityFile);
  for (const [local, socket] of [
    [3100, "account"],
    [8081, "signal"],
  ]) {
    sshArgs.push("-L", `127.0.0.1:${local}:/run/openbot-private/${socket}.sock`);
  }
  sshArgs.push(config.server);
  const tunnel = spawn("ssh", sshArgs, { stdio: ["ignore", "ignore", "inherit"], windowsHide: true });
  let tunnelFailure;
  tunnel.on("error", (err) => {
    tunnelFailure = err;
  });
  function closeTunnel() {
    if (tunnel.exitCode === null && !tunnel.killed) tunnel.kill();
  }
  process.once("exit", closeTunnel);
  try {
    const deadline = Date.now() + 20000;
    for (;;) {
      if (tunnelFailure) throw tunnelFailure;
      if (tunnel.exitCode !== null || tunnel.signalCode) throw new Error("The private SSH tunnel closed.");
      const ready = await fetch(`${account}/health/live`, {
        redirect: "error",
        signal: AbortSignal.timeout(1200),
      }).catch(() => null);
      const health = ready?.ok ? await ready.json().catch(() => null) : null;
      if (health?.service === "openbot-auth-api" && health.status === "ok" && tunnel.exitCode === null) break;
      if (Date.now() >= deadline) throw new Error("The private account service did not answer through SSH.");
      await delay(200);
    }
    const desktop = spawn(electron, [root], desktopOptions);
    const [code] = await once(desktop, "exit");
    process.exitCode = code ?? 1;
  } finally {
    closeTunnel();
  }
}

launch().catch((error) => {
  process.stderr.write(`OpenBot Private: ${error.message}\n`);
  process.exitCode = 1;
});
