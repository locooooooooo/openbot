import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { composedCustomModelId, type DetectedModel, isAgentModel } from "@openbot/contracts/ipc";
import { sourceText } from "@openbot/i18n/source";
import { redactPostText, registerSecretValue } from "@openbot/logging";
import { Effect } from "effect";
import type { AcpHistoryPersistence } from "./acp-client";
import {
  type AgentClient,
  type DiagnosticOrigin,
  ProviderModelNotOfferedError,
  ProviderSessionBusyError,
} from "./agent-client";
import { readLimitedBody } from "./limited-body";
import { probeModels } from "./model-server-probe";
import { serviceUrl } from "./private-service-url";
import {
  type AppServerNotification,
  type AppServerRequest,
  getArray,
  getString,
  isRecord,
  type ResponseDecoder,
  type ThreadItem,
} from "./protocol";
import { providerCall } from "./provider-client-effects";

export function privateMagpieSettings(env = process.env) {
  if (env.OPENBOT_PRIVATE_MODE !== "1") return null;
  const url = serviceUrl("OPENBOT_MAGPIE_BASE_URL", env.OPENBOT_MAGPIE_BASE_URL, "https:", "http:");
  const model = env.OPENBOT_MAGPIE_MODEL?.trim() || null;
  const preferredModel = model ? composedCustomModelId("magpie", model) : null;
  if (preferredModel && !isAgentModel(preferredModel)) throw new Error("Invalid OPENBOT_MAGPIE_MODEL.");
  return { baseUrl: url.href.replace(/\/+$/, ""), key: env.OPENBOT_MAGPIE_API_KEY || null, preferredModel };
}

type Settings = NonNullable<ReturnType<typeof privateMagpieSettings>>;
interface Events {
  notification: [AppServerNotification];
  request: [AppServerRequest];
  exit: [Error];
  diagnostic: [string, DiagnosticOrigin?];
}
interface Turn {
  id: string;
  startedAt: number;
  items: ThreadItem[];
  status: string;
}
interface Thread {
  model: string | null;
  instructions: string;
  persist: boolean;
  turns: Turn[];
  active?: { turn: Turn; controller: AbortController };
}
interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

class MagpieReplyError extends Error {}

function messages(turns: readonly Turn[]): ChatMessage[] {
  const result: ChatMessage[] = [];
  for (const turn of turns) {
    if (turn.status !== "completed" && turn.status !== "inProgress") continue;
    for (const item of turn.items) {
      if (item.type === "agentMessage" && item.text)
        result.push({ role: "assistant", content: redactPostText(item.text) });
      if (item.type === "userMessage") {
        const text = item.content?.map((part) => part.text ?? "").join("\n");
        if (text) result.push({ role: "user", content: redactPostText(text) });
      }
    }
  }
  return result;
}

export class PrivateMagpieClient extends EventEmitter<Events> implements AgentClient {
  readonly provider = "opencode";
  readonly textChatOnly = true;
  readonly contextCompaction = "unsupported";
  readonly #threads = new Map<string, Thread>();
  readonly #pending = new Set<Promise<void>>();
  readonly #history: AcpHistoryPersistence | undefined;
  readonly #settings: Settings;
  #models: DetectedModel[] = [];
  #running = false;

  constructor(settings: Settings, history?: AcpHistoryPersistence) {
    super();
    this.#settings = settings;
    this.#history = history;
    if (settings.key) registerSecretValue(settings.key);
  }

  get running() {
    return this.#running;
  }
  start() {
    this.#running = true;
  }
  stop() {
    return providerCall(async () => {
      this.#running = false;
      for (const thread of this.#threads.values()) thread.active?.controller.abort();
      await Promise.all(this.#pending);
      this.#threads.clear();
    });
  }
  notify() {}
  respond() {}
  respondError() {}

  request<T>(method: string, params: unknown, decoder: ResponseDecoder<T>) {
    return providerCall(async () => {
      if (!this.#running) throw new Error(sourceText("error.provider.acpProcessStopped", { provider: "Magpie" }));
      switch (method) {
        case "initialize":
          return decoder({});
        case "account/read":
          return decoder({ account: { type: "opencode", email: null }, requiresOpenaiAuth: false });
        case "account/rateLimits/read":
          return decoder({ rateLimits: null, rateLimitsByLimitId: null });
        case "plugin/list":
          return decoder({ marketplaces: [] });
        case "model/list": {
          const models = await this.#discover();
          return decoder({
            data: models.map((model) => ({
              model: composedCustomModelId("magpie", model.id),
              displayName: `Magpie · ${model.id}`,
              ...(model.reasoningEfforts?.length
                ? {
                    defaultReasoningEffort: model.reasoningEfforts[0],
                    supportedReasoningEfforts: model.reasoningEfforts.map((reasoningEffort) => ({ reasoningEffort })),
                  }
                : { reasoningEffortConfigurable: false }),
            })),
          });
        }
        case "thread/start":
        case "thread/resume":
        case "thread/read": {
          const id = method === "thread/start" ? randomUUID() : getString(params, "threadId");
          if (!id) throw new Error("Missing Magpie thread ID.");
          const thread = await this.#thread(id, params, method !== "thread/start");
          return decoder({ thread: { id, ...(method === "thread/read" ? { turns: thread.turns } : {}) } });
        }
        case "turn/start": {
          const threadId = getString(params, "threadId");
          const thread = threadId ? this.#threads.get(threadId) : undefined;
          if (!threadId || !thread) throw new Error("Unknown Magpie thread.");
          if (thread.active) throw new ProviderSessionBusyError("Magpie");
          const input = getArray(params, "input");
          if (!input.length || input.some((part) => getString(part, "type") !== "text")) {
            throw new Error(sourceText("error.provider.magpieTextInput"));
          }
          const text = input.map((part) => getString(part, "text") ?? "").join("\n");
          if (!text.trim()) throw new Error(sourceText("error.provider.magpieTextInput"));
          const selected = getString(params, "model") ?? thread.model ?? this.#settings.preferredModel;
          const models = this.#models.length ? this.#models : await this.#discover();
          if (!this.#running || this.#threads.get(threadId) !== thread) {
            throw new Error(sourceText("error.provider.acpProcessStopped", { provider: "Magpie" }));
          }
          const model = selected
            ? models.find((item) => composedCustomModelId("magpie", item.id) === selected)
            : models[0];
          if (!model) throw new ProviderModelNotOfferedError("Magpie", selected ?? "Magpie");
          if (thread.active) throw new ProviderSessionBusyError("Magpie");
          const id = randomUUID();
          thread.model = composedCustomModelId("magpie", model.id);
          const item: ThreadItem = { id: randomUUID(), type: "userMessage", content: [{ type: "text", text }] };
          const turn: Turn = { id, startedAt: Date.now() / 1_000, status: "inProgress", items: [item] };
          const controller = new AbortController();
          thread.active = { turn, controller };
          thread.turns.push(turn);
          const operation = this.#complete(threadId, thread, turn, controller, model, getString(params, "effort"));
          this.#pending.add(operation);
          void operation.finally(() => this.#pending.delete(operation));
          return decoder({ turn: { id, status: "inProgress" } });
        }
        case "turn/interrupt": {
          const id = getString(params, "threadId");
          const active = id ? this.#threads.get(id)?.active : null;
          const expected = getString(params, "turnId");
          if (active && (!expected || expected === active.turn.id)) active.controller.abort();
          return decoder({});
        }
        default:
          throw new Error(`Unsupported Magpie request: ${method}.`);
      }
    });
  }

  async #discover() {
    const { baseUrl, key } = this.#settings;
    this.#models = await Effect.runPromise(probeModels({ baseUrl, apiKey: key, headers: [] }, 8_000));
    return this.#models;
  }

  async #thread(id: string, params: unknown, restore: boolean): Promise<Thread> {
    const saved = this.#threads.get(id);
    const model = getString(params, "model");
    const instructions = getString(params, "developerInstructions");
    if (saved) {
      if (model) saved.model = model;
      if (instructions !== null) saved.instructions = instructions;
      return saved;
    }
    const thread: Thread = {
      model,
      instructions: instructions ?? "",
      persist: !isRecord(params) || params.persistSession !== false,
      turns: [],
    };
    if (restore && this.#history?.read) {
      const turns = new Map<string, Turn>();
      await Effect.runPromise(
        this.#history.read({ threadId: id, items: "full" }, (record) =>
          Effect.sync(() => {
            const turn = turns.get(record.turnId) ?? {
              id: record.turnId,
              startedAt: record.startedAt ?? 0,
              status: record.status ?? "completed",
              items: [],
            };
            turn.items.push(...record.items);
            turns.set(record.turnId, turn);
            return true;
          }),
        ),
      );
      thread.turns = [...turns.values()].reverse();
    }
    const existing = this.#threads.get(id);
    if (existing) return existing;
    this.#threads.set(id, thread);
    return thread;
  }

  async #complete(
    threadId: string,
    thread: Thread,
    turn: Turn,
    controller: AbortController,
    model: DetectedModel,
    effort: string | null,
  ) {
    await new Promise<void>((ready) => setImmediate(ready));
    const notify = (
      method: string,
      fields: { turn: Pick<Turn, "id" | "status"> } | { item: ThreadItem } | { message: string },
    ) => this.emit("notification", { method, params: { threadId, turnId: turn.id, ...fields } });
    notify("turn/started", { turn: { id: turn.id, status: "inProgress" } });
    let failure: string | null = null;
    try {
      const conversation = messages(thread.turns);
      if (thread.instructions) conversation.unshift({ role: "system", content: redactPostText(thread.instructions) });
      const { baseUrl, key } = this.#settings;
      const headers = new Headers({ "Content-Type": "application/json" });
      if (key) headers.set("Authorization", `Bearer ${key}`);
      const response = await fetch(`${baseUrl}/chat/completions`, {
        method: "POST",
        redirect: "error",
        headers,
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(180_000)]),
        body: JSON.stringify({
          model: model.id,
          messages: conversation,
          stream: false,
          ...(effort && model.reasoningEfforts?.some((supported) => supported === effort)
            ? { reasoning_effort: effort }
            : {}),
        }),
      });
      if (!response.ok)
        throw new MagpieReplyError(
          sourceText("error.provider.discoveryHttp", { host: "Magpie", status: String(response.status) }),
        );
      const noAnswer = () => new MagpieReplyError(sourceText("error.provider.acpNoAnswer", { provider: "Magpie" }));
      const data = await Effect.runPromise(readLimitedBody(response, 8 * 1024 * 1024, noAnswer));
      const choice = getArray(JSON.parse(data.toString("utf8")), "choices")[0];
      const reply = isRecord(choice) ? getString(choice.message, "content") : null;
      if (!reply?.trim()) throw noAnswer();
      controller.signal.throwIfAborted();
      const item = {
        id: randomUUID(),
        type: "agentMessage",
        phase: "final_answer",
        text: redactPostText(reply),
      } satisfies ThreadItem;
      turn.items.push(item);
      notify("item/completed", { item });
      turn.status = "completed";
    } catch (error) {
      turn.status = controller.signal.aborted ? "interrupted" : "failed";
      if (!controller.signal.aborted) {
        failure =
          error instanceof MagpieReplyError
            ? error.message
            : sourceText("error.provider.discoveryUnreachable", { host: "Magpie" });
      }
    }
    try {
      if (thread.persist && this.#history?.append)
        await Effect.runPromise(
          this.#history.append(threadId, {
            turnId: turn.id,
            status: turn.status,
            startedAt: turn.startedAt,
            items: turn.items,
            complete: true,
          }),
        );
    } catch {
      turn.status = "failed";
      failure = sourceText("error.provider.magpieHistorySave");
    }
    delete thread.active;
    if (failure) notify("error", { message: failure });
    notify("turn/completed", { turn: { id: turn.id, status: turn.status } });
  }
}
