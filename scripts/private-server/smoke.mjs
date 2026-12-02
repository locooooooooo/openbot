import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const build = join(root, ".openbot-build", "private-server");
const reports = join(root, ".openbot-build", "private-server-smoke");
await mkdir(reports, { recursive: true });
const state = await mkdtemp(join(reports, "state-"));
const reservations = [];
for (let i = 0; i < 3; i++) {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  reservations.push(server);
}
const [accountPort, signalPort, healthPort] = reservations.map((server) => server.address().port);
for (const server of reservations) await new Promise((done) => server.close(done));
const base = `http://127.0.0.1:${accountPort}`;
let child;
async function start() {
  child = fork(join(build, "run.mjs"), {
    stdio: ["ignore", "inherit", "inherit", "ipc"],
    env: {
      ...process.env,
      OPENBOT_PRIVATE_ACCOUNT_PORT: String(accountPort),
      OPENBOT_PRIVATE_SIGNAL_PORT: String(signalPort),
      OPENBOT_PRIVATE_SIGNAL_HEALTH_PORT: String(healthPort),
      OPENBOT_PRIVATE_STATE: state,
      OPENBOT_PRIVATE_SOCKET_DIR: "",
    },
  });
  const until = Date.now() + 60_000;
  while (Date.now() < until && child.exitCode === null && child.signalCode === null) {
    try {
      const ready = await fetch(`http://127.0.0.1:${healthPort}/health/ready`, { signal: AbortSignal.timeout(750) });
      if (ready.ok) return;
    } catch {}
    await delay(150);
  }
  throw new Error("The private account and Signal services did not start.");
}
async function stop() {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, "exit");
  if (child.connected) child.send("shutdown");
  await exited;
}
function auth(token) {
  return { Authorization: "Bearer " + token };
}
async function request(path, body, headers = {}) {
  const res = await fetch(
    base + path,
    body === undefined
      ? { headers }
      : {
          method: "POST",
          headers: { "Content-Type": "application/json", ...headers },
          body: JSON.stringify(body),
        },
  );
  if (!res.ok) throw new Error(`Private API request ${path} failed with status ${res.status}.`);
  return res.json();
}
const email = "private-smoke@example.test";
try {
  await start();
  const keys = await request("/.well-known/jwks.json");
  assert.ok(keys.keys[0].kid);
  assert.equal((await fetch(base + "/v1/me")).status, 401);
  assert.equal(
    (
      await fetch(base + "/v1/auth/email/start", {
        method: "POST",
        headers: { Origin: "https://untrusted.invalid", "Content-Type": "application/json" },
        body: JSON.stringify({ email }),
      })
    ).status,
    403,
  );
  const challenge = await request("/v1/auth/email/start", { email });
  assert.ok(challenge.developmentCode);
  const account = await request("/v1/auth/email/verify", {
    challengeId: challenge.challengeId,
    code: challenge.developmentCode,
  });
  const token = account.sessionToken;
  assert.ok(token);
  assert.equal((await request("/v1/me", undefined, auth(token))).email, email);
  const hostId = randomUUID();
  const registered = await request(
    "/v2/remote/hosts/register",
    { hostId, name: "Private smoke host", ownerMembershipId: randomUUID() },
    auth(token),
  );
  const ticket = await request(`/v2/remote/hosts/${hostId}/ticket`, { machineToken: registered.machineToken });
  assert.equal(ticket.signalUrl, `ws://127.0.0.1:${signalPort}/v1/signal`);
  const socket = new WebSocket(ticket.signalUrl);
  const timeout = AbortSignal.timeout(5_000);
  try {
    await once(socket, "open", { signal: timeout });
    const reply = once(socket, "message", { signal: timeout });
    socket.send(JSON.stringify({ type: "hello", version: 1, peer: "host", token: ticket.ticket }));
    const [frame] = await reply;
    assert.equal(JSON.parse(frame.data).type, "ready");
  } finally {
    socket.close();
  }
  await stop();
  await start();
  assert.equal((await request("/v1/me", undefined, auth(token))).email, email);
  assert.deepEqual(await request("/.well-known/jwks.json"), keys);
  assert.ok(JSON.stringify(await request("/v2/remote/hosts/", undefined, auth(token))).includes(hostId));
  const result = {
    passed: true,
    accountLogin: true,
    signalReady: true,
    signedSignalHandshake: true,
    registeredHost: true,
    restartSession: true,
    persistentSigningKey: true,
    blockedCrossOrigin: true,
  };
  await writeFile(join(reports, "result.json"), JSON.stringify(result, null, 2) + "\n");
  console.log(result);
} finally {
  await stop();
}
