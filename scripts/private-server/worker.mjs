import { createWorkerHandler } from "../../apps/auth-api/src/server/worker-handler";

export function privateAccountWorker(routes) {
  const entries = routes
    .map(({ path, handlers }) => {
      const parts = path.split("/").filter(Boolean);
      const pattern = new URLPattern({ pathname: "/" + parts.map((part) => part.replace(/^\$/, ":")).join("/") });
      return { pattern, handlers, parameters: parts.filter((part) => part.startsWith("$")).length };
    })
    .sort((a, b) => a.parameters - b.parameters);
  const worker = createWorkerHandler(async (request) => {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/$/u, "");
    for (const { pattern, handlers } of entries) {
      const match = pattern.exec({ pathname: path });
      if (!match) continue;
      const handler = Object.hasOwn(handlers, request.method) ? handlers[request.method] : null;
      if (!handler) return new Response(null, { status: 405 });
      return handler({ request, params: match.pathname.groups });
    }
    return new Response(null, { status: 404 });
  });
  return {
    fetch(request, bindings, context) {
      const url = new URL(request.url);
      const origin = request.headers.get("Origin");
      if (
        url.hostname !== "127.0.0.1" ||
        (origin && origin !== url.origin) ||
        request.headers.get("Sec-Fetch-Site") === "cross-site"
      ) {
        return new Response(null, { status: 403 });
      }
      return worker.fetch(request, bindings, context);
    },
  };
}
