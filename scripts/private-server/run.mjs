import { spawn } from "node:child_process";
import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { chmod, link, mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { connect, createServer } from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";

const here = dirname(fileURLToPath(import.meta.url));
const state = resolve(process.env.OPENBOT_PRIVATE_STATE || join(here, "state"));
const host = "127.0.0.1";
function port(value, fallback) {
  const parsed = Number(value ?? fallback);
  if (!Number.isInteger(parsed) || parsed < 1024 || parsed > 65535) throw new Error("Invalid private service port.");
  return parsed;
}
const accountPort = port(process.env.OPENBOT_PRIVATE_ACCOUNT_PORT, 3100);
const signalPort = port(process.env.OPENBOT_PRIVATE_SIGNAL_PORT, 8081);
const healthPort = port(process.env.OPENBOT_PRIVATE_SIGNAL_HEALTH_PORT, 8080);
if (new Set([accountPort, signalPort, healthPort]).size !== 3) throw new Error("The three ports must differ.");
await mkdir(state, { recursive: true, mode: 0o700 });

async function loadIdentity() {
  const file = join(state, "identity.json");
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const id = randomUUID();
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const meta = { kid: id, alg: "ES256", use: "sig" };
  const secret = () => randomBytes(32).toString("hex");
  const identity = {
    REMOTE_TICKET_KEY_ID: id,
    REMOTE_TICKET_PRIVATE_JWK: JSON.stringify({ ...privateKey.export({ format: "jwk" }), ...meta }),
    REMOTE_TICKET_PUBLIC_JWKS: JSON.stringify({ keys: [{ ...publicKey.export({ format: "jwk" }), ...meta }] }),
    REMOTE_AUTH_WEBHOOK_SECRET: secret(),
    SITE_REPORT_HASH_SECRET: secret(),
    REMOTE_SESSION_SECRET: secret(),
    TURN_SHARED_SECRET: secret(),
  };
  const temporary = join(state, `identity-${id}.tmp`);
  await writeFile(temporary, JSON.stringify(identity), { flag: "wx", mode: 0o600, flush: true });
  try {
    await link(temporary, file);
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
  } finally {
    await unlink(temporary);
  }
  return JSON.parse(await readFile(file, "utf8"));
}
const { REMOTE_SESSION_SECRET, TURN_SHARED_SECRET, ...credentials } = await loadIdentity();
const signalBase = `http://${host}:${signalPort}`;
const accountBase = `http://${host}:${accountPort}`;
const limitNames = [
  "MARKETPLACE_INGRESS_RATE_LIMITER",
  "MARKETPLACE_MUTATION_RATE_LIMITER",
  "MARKETPLACE_UPLOAD_RATE_LIMITER",
  "SITE_REPORT_RATE_LIMITER",
  "GITHUB_TOKEN_RATE_LIMITER",
];
const runtime = new Miniflare(
  convertV4MiniflareOptions({
    name: "private-account",
    host,
    port: accountPort,
    cf: false,
    modules: true,
    scriptPath: join(here, "account.mjs"),
    compatibilityDate: "2026-08-18",
    compatibilityFlags: ["nodejs_compat"],
    bindings: {
      ...credentials,
      AUTH_EXPOSE_DEVELOPMENT_CODE: "true",
      HOSTED_SERVERS_ENABLED: "false",
      REMOTE_SIGNAL_URL: `ws://${host}:${signalPort}/v1/signal`,
      REMOTE_AUTH_WEBHOOK_URL: signalBase + "/internal/auth-events",
    },
    ratelimits: Object.fromEntries(
      limitNames.map((name, index) => [name, { namespace_id: String(index + 1), simple: { limit: 300, period: 60 } }]),
    ),
    resourcePersistencePath: join(state, "storage"),
    d1Databases: { DB: "private-account" },
    r2Buckets: ["AVATARS", "SKILLS", "SITES"],
    outboundService: async (request) => {
      const target = new URL(request.url);
      if (target.origin !== signalBase || !["/internal/auth-events", "/health/ready"].includes(target.pathname)) {
        return new Response(null, { status: 403 });
      }
      return fetch(request.url, {
        method: request.method,
        headers: request.headers,
        body: request.body,
        duplex: "half",
        redirect: "error",
      });
    },
  }),
);
let signalProcess;
let stopping;
const proxies = [];
async function openOwnerSocket(name, port) {
  const directory = process.env.OPENBOT_PRIVATE_SOCKET_DIR;
  if (!directory) return;
  const path = join(directory, name + ".sock");
  const server = createServer((client) => {
    const peer = connect({ host, port });
    client.on("error", () => peer.destroy());
    peer.on("error", () => client.destroy());
    client.on("close", () => peer.destroy());
    peer.on("close", () => client.destroy());
    client.pipe(peer).pipe(client);
  });
  await new Promise((accept, reject) => {
    server.once("error", reject);
    server.listen(path, accept);
  });
  await chmod(path, 0o660);
  proxies.push(server);
}
function stop(code) {
  if (stopping) return stopping;
  stopping = (async () => {
    for (const proxy of proxies) proxy.close();
    if (signalProcess && signalProcess.exitCode === null) signalProcess.kill();
    await runtime.dispose();
    process.exitCode = code;
  })();
  return stopping;
}
process.on("SIGINT", () => void stop(0));
process.on("SIGTERM", () => void stop(0));
if (process.send)
  process.on("message", (message) => {
    if (message === "shutdown") {
      process.disconnect();
      void stop(0);
    }
  });
try {
  await runtime.ready;
  const db = await runtime.getD1Database("DB");
  await db
    .prepare(
      "CREATE TABLE IF NOT EXISTS d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE, applied_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP)",
    )
    .run();
  const done = new Set((await db.prepare("SELECT name FROM d1_migrations").all()).results.map((row) => row.name));
  for (const { name, statements } of JSON.parse(await readFile(join(here, "migrations.json"), "utf8"))) {
    if (done.has(name)) continue;
    await db.batch([
      ...statements.map((sql) => db.prepare(sql)),
      db.prepare("INSERT INTO d1_migrations (name) VALUES (?)").bind(name),
    ]);
  }
  const env = Object.fromEntries(
    ["PATH", "SystemRoot", "TEMP", "TMP", "TMPDIR", "HOME"]
      .filter((name) => process.env[name])
      .map((name) => [name, process.env[name]]),
  );
  const bun = process.env.OPENBOT_PRIVATE_BUN || join(here, "node_modules", "bun", "bin", "bun.exe");
  signalProcess = spawn(bun, [join(here, "signal.mjs")], {
    stdio: "inherit",
    windowsHide: true,
    env: {
      ...env,
      BUN_CONFIG_NO_TELEMETRY: "1",
      REMOTE_SIGNAL_HOST: host,
      REMOTE_SIGNAL_PORT: String(signalPort),
      REMOTE_HEALTH_HOST: host,
      REMOTE_HEALTH_PORT: String(healthPort),
      REMOTE_TLS_DISABLED: "true",
      REMOTE_TICKET_PUBLIC_JWKS: credentials.REMOTE_TICKET_PUBLIC_JWKS,
      REMOTE_CONTROL_PLANE_URL: accountBase,
      REMOTE_AUTH_WEBHOOK_SECRET: credentials.REMOTE_AUTH_WEBHOOK_SECRET,
      REMOTE_SESSION_SECRET,
      TURN_SHARED_SECRET,
      TURN_HOST: host,
      REMOTE_STATE_DIR: join(state, "signal"),
    },
  });
  signalProcess.once("error", (error) => {
    console.error(error.message);
    void stop(1);
  });
  signalProcess.once("exit", () => {
    if (!stopping) void stop(1);
  });
  await openOwnerSocket("account", accountPort);
  await openOwnerSocket("signal", signalPort);
  console.log(`Private account service at ${accountBase}. Signal at ${signalBase}.`);
} catch (error) {
  console.error(error);
  await stop(1);
}
