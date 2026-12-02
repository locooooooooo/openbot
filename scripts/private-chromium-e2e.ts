import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { Worker } from "node:worker_threads";
import { app, BrowserWindow, net, session, shell, utilityProcess } from "electron";
import { installPrivateDesktopNetwork } from "../src/main/private-desktop-network";

if (app.isPackaged) process.exit(3);
installPrivateDesktopNetwork();
if (process.env.OPENBOT_PRIVATE_TEST_REQUIRE_REJECTION === "1") process.exit(2);
app.enableSandbox();

async function run(): Promise<void> {
  const allowed = process.env.OPENBOT_AUTH_API_URL;
  const denied = process.env.OPENBOT_PRIVATE_TEST_DENIED_URL;
  assert(allowed && denied);
  assert.equal(process.versions.electron, process.env.OPENBOT_PRIVATE_TEST_ELECTRON_VERSION);
  assert.equal(process.env.OPENBOT_PRIVATE_MODE, "1");
  const permitted = await net.fetch(allowed);
  assert.equal(await permitted.text(), "private");
  await assert.rejects(net.fetch(denied));
  await assert.rejects(net.fetch(`${allowed}/redirect`));
  const other = session.fromPartition("private-egress-check");
  await assert.rejects(other.fetch(denied));
  await assert.rejects(other.fetch(`${allowed}/redirect`));
  await assert.rejects(shell.openExternal(denied), { code: "EACCES" });
  assert.throws(() => spawnSync(process.execPath, ["--version"]), { code: "EACCES" });
  const child = spawn(process.execPath, ["--version"]);
  const [processError] = await once(child, "error");
  assert(["ENOENT", "ENOTDIR"].includes(processError.code));
  assert.throws(() => new Worker("0", { eval: true }), { code: "EACCES" });
  assert.throws(() => utilityProcess.fork("process-launcher-host.js"), { code: "EACCES" });
  const window = new BrowserWindow({
    show: false,
    webPreferences: { session: other, sandbox: true, contextIsolation: true },
  });
  try {
    await window.loadURL(allowed);
    const turn = `turn:${new URL(denied).host}`;
    for (const transport of ["tcp", "udp"]) {
      const ice = {
        iceServers: [{ urls: [`${turn}?transport=${transport}`], username: "local-test", credential: "local-test" }],
        iceTransportPolicy: "relay",
      };
      await window.webContents.executeJavaScript(`(async () => {
      const peer = new RTCPeerConnection(${JSON.stringify(ice)});
      try {
        const gathered = new Promise(resolve => {
          peer.onicecandidateerror = () => resolve();
          peer.onicegatheringstatechange = () => { if (peer.iceGatheringState === 'complete') resolve(); };
        });
        peer.createDataChannel('private-test');
        await peer.setLocalDescription(await peer.createOffer());
        await Promise.race([gathered, new Promise((_, reject) => setTimeout(() => reject(new Error('ICE gathering did not finish.')), 25000))]);
      } finally { peer.close(); }
    })()`);
    }
    for (const [origin, permitted] of [
      [allowed, true],
      [denied, false],
    ] as const) {
      const url = origin.replace("http:", "ws:");
      const opened = await window.webContents.executeJavaScript(`new Promise(resolve => {
        const socket = new WebSocket(${JSON.stringify(url)});
        socket.onopen = () => { socket.close(); resolve(true); };
        socket.onerror = () => resolve(false);
      })`);
      assert.equal(opened, permitted);
    }
    assert.equal(await window.webContents.executeJavaScript("fetch('/').then(r => r.text())"), "private");
    assert.equal(
      await window.webContents.executeJavaScript(`fetch(${JSON.stringify(denied)}).then(() => false, () => true)`),
      true,
    );
  } finally {
    window.destroy();
  }
}

app
  .whenReady()
  .then(run)
  .then(
    () => app.exit(0),
    (cause: unknown) => {
      process.stderr.write(`${cause instanceof Error ? cause.stack : String(cause)}\n`);
      app.exit(1);
    },
  );
