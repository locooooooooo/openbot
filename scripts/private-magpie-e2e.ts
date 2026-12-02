import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { AGENT_PROVIDERS, DEFAULT_MODEL_SERVERS, type QueueDeliveryStatus } from "@openbot/contracts/ipc";
import { Effect } from "effect";
import type { AgentBrowserHost } from "../src/backend/agent/turn-lifecycle";
import { runCauseEffect } from "../src/backend/effect-boundary";
import { getArray, getString, isRecord } from "../src/backend/protocol";

const live = process.argv.includes("--live");
const outDirectory = resolve(live ? ".openbot-build/private-magpie-live" : ".openbot-build/private-magpie-e2e");
const out = join(outDirectory, "report.json");
await mkdir(outDirectory, { recursive: true });
const root = await mkdtemp(join(outDirectory, "workspace-"));
const model = live ? "auto/deepseek-v4.1-flash" : "auto/private-fixture";
const fixtureKey = "private-fixture-key-123456";
const livePrompt = "Reply with MAGPIE_OK.";
const first = `Magpie fixture first message. ${fixtureKey}`;
const second = "Magpie fixture after restart.";
const redirected = "Magpie fixture redirect.";
const stopped = "Magpie fixture wait for interrupt.";
async function startFixture() {
  let redirectRequests = 0;
  const redirectTarget = createServer((_request, response) => {
    redirectRequests += 1;
    response.writeHead(403).end();
  });
  await new Promise<void>((ready) => redirectTarget.listen(0, "127.0.0.1", ready));
  const target = redirectTarget.address();
  assert.ok(target && typeof target === "object");
  const pending = Promise.withResolvers<void>();
  const aborted = Promise.withResolvers<void>();
  const requests: { roles: string[]; previousAnswer: boolean; second: boolean }[] = [];
  const server = createServer(async (request, response) => {
    response.setHeader("content-type", "application/json");
    if (request.headers.authorization !== `Bearer ${fixtureKey}`) {
      response.writeHead(401).end();
      return;
    }
    if (request.url === "/v1/models") {
      response.end(JSON.stringify({ data: [{ id: model, context_window: 128_000, max_output_tokens: 1024 }] }));
      return;
    }
    if (request.url !== "/v1/chat/completions" || request.method !== "POST") {
      response.writeHead(404).end();
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (getString(body, "model") !== model || !isRecord(body) || body.tools !== undefined) {
      response.writeHead(400).end();
      return;
    }
    const conversation = getArray(body, "messages");
    if (JSON.stringify(conversation).includes(fixtureKey)) {
      response.writeHead(400).end();
      return;
    }
    const roles = conversation.map((entry) => getString(entry, "role") ?? "");
    const previousAnswer = conversation.some(
      (entry) => getString(entry, "role") === "assistant" && getString(entry, "content") === "First private reply.",
    );
    const last = getString(conversation.at(-1), "content") ?? "";
    requests.push({ roles, previousAnswer, second: last.includes(second) });
    if (last.includes(redirected)) {
      response.writeHead(307, { location: `http://127.0.0.1:${target.port}/attempt` }).end();
      return;
    }
    if (last.includes(stopped)) {
      response.on("close", () => aborted.resolve());
      pending.resolve();
      return;
    }
    response.end(
      JSON.stringify({
        choices: [
          {
            message: {
              role: "assistant",
              content: last.includes(second) ? "Second private reply." : "First private reply.",
            },
          },
        ],
      }),
    );
  });
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    requests,
    redirectRequests: () => redirectRequests,
    pending,
    aborted,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
      redirectTarget.closeAllConnections();
      await new Promise<void>((done) => redirectTarget.close(() => done()));
    },
  };
}

const fixture = live ? null : await startFixture();
process.env.OPENBOT_PRIVATE_MODE = "1";
process.env.OPENBOT_MAGPIE_BASE_URL = fixture?.baseUrl ?? DEFAULT_MODEL_SERVERS.magpie.baseUrl;
process.env.OPENBOT_MAGPIE_MODEL = model;
if (fixture) process.env.OPENBOT_MAGPIE_API_KEY = fixtureKey;
else delete process.env.OPENBOT_MAGPIE_API_KEY;

let livePosts = 0;
if (live) {
  const base = DEFAULT_MODEL_SERVERS.magpie.baseUrl;
  globalThis.fetch = new Proxy(globalThis.fetch, {
    apply(send, scope, args: Parameters<typeof fetch>) {
      const [input, init] = args;
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === `${base}/models` && init?.method === "GET") return send.apply(scope, args);
      if (
        url !== `${base}/chat/completions` ||
        init?.method !== "POST" ||
        typeof init.body !== "string" ||
        livePosts !== 0
      ) {
        throw new Error("The live test refused an unexpected request.");
      }
      const body = JSON.parse(init.body);
      const chat = getArray(body, "messages");
      const system = getString(chat[0], "content") ?? "";
      const profile = JSON.stringify({ name: "Magpie", title: "", description: "Check the private gateway." });
      if (
        chat.length !== 2 ||
        getString(chat[0], "role") !== "system" ||
        system !== `Reply to the user in text. This chat has no tools.\n${profile}` ||
        getString(chat[1], "role") !== "user" ||
        getString(chat[1], "content") !== livePrompt ||
        getString(body, "model") !== model ||
        new Headers(init.headers).has("authorization")
      ) {
        throw new Error("The live test refused content outside the fixed synthetic chat.");
      }
      livePosts += 1;
      return send.apply(scope, args);
    },
  });
}

const { AgentService } = await import("../src/backend/agent-service");
const { AgentStore } = await import("../src/backend/agent-store");
const { MailboxStore } = await import("../src/backend/mailbox-store");
const { OpenBotDatabase } = await import("../src/backend/openbot-database");
const { BUILT_IN_PROVIDER_DRIVERS } = await import("../src/backend/provider-drivers");
const { readSetupState } = await import("../src/main/setup-store");
const unused = () => Effect.die(new Error("Unexpected browser operation in a private chat."));
const browser: AgentBrowserHost = {
  listTabs: () => [],
  toolCanUseTab: () => false,
  beginTakeover: unused,
  endTakeover: unused,
  userControlTabFor: () => null,
  awaitUserControlRelease: unused,
  resolveUploadTarget: unused,
  handleDynamicTool: unused,
  onChanged: () => () => {},
  onControlChanged: () => () => {},
  onDocumentChanged: () => () => {},
  clearControls: () => {},
  endControl: () => {},
  close: () => Effect.void,
  clearAgentSession: () => Effect.void,
  shareTab: () => undefined,
  unshareThread: () => {},
  agentTab: () => null,
};
const data = join(root, "profile");
const home = join(root, "home");
await mkdir(home, { recursive: true });
const setup = await runCauseEffect(readSetupState(join(data, "setup.json")));
assert.equal(setup.preferredProvider, "opencode");
assert.equal(setup.preferredModel, `magpie/${model}`);
assert.equal(setup.completed, true);
assert.deepEqual(
  BUILT_IN_PROVIDER_DRIVERS.map((item) => item.id),
  ["opencode"],
);
function workspace() {
  const database = new OpenBotDatabase(data);
  const store = new AgentStore(data, home, database);
  const mailbox = new MailboxStore(data, store.sharedRoot, database);
  const agents = new AgentService({
    store,
    mailbox,
    browser,
    preferredProvider: "opencode",
    preferredModel: setup.preferredModel,
    offProviders: AGENT_PROVIDERS.filter((item) => item !== "opencode"),
  });
  return { agents, database, store };
}
type Workspace = ReturnType<typeof workspace>;
async function waitForAnswer(work: Workspace, id: string, answer: string | null) {
  const until = Date.now() + (live ? 180_000 : 25_000);
  while (Date.now() < until) {
    const thread = work.store.list().find((item) => item.id === id)?.threadId;
    const delivery = work.agents.listQueue(id).deliveries.at(-1);
    if (delivery?.status === "failed") throw new Error(`Magpie queue failed: ${delivery.error ?? "unknown"}`);
    if (thread && delivery?.status === "completed") {
      const messages = work.database.readConversationPage(id, thread, { type: "latest" }, 100).messages;
      const saved = messages.find(
        (item) => item.author === "assistant" && item.text.trim() && (answer === null || item.text === answer),
      );
      if (saved) return { reply: saved.text, thread };
    }
    await delay(30);
  }
  throw new Error(`Missing conversation reply: ${answer}`);
}
async function waitForStatus(work: Workspace, id: string, text: string, status: QueueDeliveryStatus) {
  const until = Date.now() + 25_000;
  while (Date.now() < until) {
    const delivery = work.agents.listQueue(id).deliveries.find((row) => row.text === text);
    if (delivery?.status === status) return delivery;
    await delay(30);
  }
  throw new Error(`Missing delivery state: ${status}`);
}
let work: Workspace | null = null;
let passed = false;
let interrupted = false;
let savedAfterRestart = false;
let replyCharacters = 0;
let expectedMarker = false;
try {
  work = workspace();
  await runCauseEffect(work.agents.initialize());
  const agent = await runCauseEffect(
    work.agents.createAgent({
      name: "Magpie",
      description: "Check the private gateway.",
      avatarSeed: "magpie",
      avatarHue: null,
      initialMessage: fixture ? first : livePrompt,
      provider: "opencode",
      model: setup.preferredModel,
    }),
  );
  const firstTurn = await waitForAnswer(work, agent.id, fixture ? "First private reply." : null);
  if (live) {
    assert.equal(livePosts, 1);
    replyCharacters = firstTurn.reply.length;
    expectedMarker = firstTurn.reply.trim() === "MAGPIE_OK";
  }
  await runCauseEffect(work.agents.stop());
  work.database.close();
  work = workspace();
  await runCauseEffect(work.database.initialize());
  const saved = work.database.readConversationPage(agent.id, firstTurn.thread, { type: "latest" }, 100).messages;
  savedAfterRestart = saved.some((item) => item.author === "assistant" && item.text === firstTurn.reply);
  assert.ok(savedAfterRestart);
  if (fixture) {
    await runCauseEffect(work.agents.initialize());
    await runCauseEffect(work.agents.sendMessage({ agentId: agent.id, text: second }));
    await waitForAnswer(work, agent.id, "Second private reply.");
    assert.ok(
      fixture.requests.some((request) => request.second && request.previousAnswer),
      "The restored chat reached the same gateway with its prior answer.",
    );
    await runCauseEffect(work.agents.sendMessage({ agentId: agent.id, text: redirected }));
    await waitForStatus(work, agent.id, redirected, "failed");
    assert.equal(fixture.redirectRequests(), 0);
    await runCauseEffect(work.agents.sendMessage({ agentId: agent.id, text: stopped }));
    await fixture.pending.promise;
    const delivery = await waitForStatus(work, agent.id, stopped, "running");
    assert.ok(delivery.turnId);
    await runCauseEffect(work.agents.interrupt(agent.id, delivery.turnId));
    await fixture.aborted.promise;
    await waitForStatus(work, agent.id, stopped, "interrupted");
    interrupted = true;
  }
  passed = true;
} finally {
  if (work) {
    await runCauseEffect(work.agents.stop());
    work.database.close();
  }
  await fixture?.close();
  await writeFile(
    out,
    JSON.stringify(
      {
        passed,
        provider: "Magpie",
        savedAfterRestart,
        ...(fixture
          ? { requests: fixture.requests, redirectRequests: fixture.redirectRequests(), interrupted }
          : { livePosts, replyCharacters, expectedMarker, model, baseUrl: DEFAULT_MODEL_SERVERS.magpie.baseUrl }),
      },
      null,
      2,
    ),
  );
  await rm(root, { recursive: true, force: true });
}
process.stdout.write(`${out}\n`);
