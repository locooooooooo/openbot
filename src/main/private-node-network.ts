import dgram from "node:dgram";
import dns from "node:dns";
import dnsPromises from "node:dns/promises";
import { syncBuiltinESMExports } from "node:module";
import { Server, Socket } from "node:net";
import { sourceText } from "@openbot/i18n/source";
import type { PrivateNetworkPolicy } from "./private-network-policy";

function privateNetworkDenied(): Error {
  return Object.assign(new Error(sourceText("error.app.privateNetworkBlocked")), { code: "EACCES" });
}

function allowsPipe(path: string): boolean {
  return (
    (path.startsWith("/") && !path.startsWith("//")) || path.startsWith("\0") || /^\\\\[.?]\\pipe\\[^\\]/iu.test(path)
  );
}

function allowsConnection(policy: PrivateNetworkPolicy, args: readonly unknown[]): boolean {
  const [first, second] = args;
  if (Array.isArray(first)) return allowsConnection(policy, first);
  if (typeof first === "string" && !/^\d+$/u.test(first)) return allowsPipe(first);
  if (typeof first === "string" || typeof first === "number") {
    return policy.allowsSocket(typeof second === "string" ? second : "localhost", Number(first));
  }
  if (!first || typeof first !== "object") return false;
  if ("port" in first && (typeof first.port === "number" || typeof first.port === "string")) {
    const host = "host" in first ? first.host : undefined;
    return (
      (host === undefined || typeof host === "string") && policy.allowsSocket(host ?? "localhost", Number(first.port))
    );
  }
  return "path" in first && typeof first.path === "string" && allowsPipe(first.path);
}

type DnsOwner = typeof dns | typeof dnsPromises | dns.Resolver | dnsPromises.Resolver;

function restrictDns(target: DnsOwner, policy: PrivateNetworkPolicy, asynchronous: boolean): void {
  for (const [name, original] of Object.entries(target)) {
    if (!/^(lookup|lookupService|resolve[A-Za-z0-9]*|reverse)$/u.test(name) || typeof original !== "function") continue;
    Object.assign(target, {
      [name](this: DnsOwner, ...args: unknown[]) {
        if (typeof args[0] === "string" && policy.allowsDns(args[0])) return original.apply(this, args);
        const denied = privateNetworkDenied();
        if (asynchronous) return Promise.reject(denied);
        const callback = args.at(-1);
        if (typeof callback !== "function") throw denied;
        process.nextTick(() => callback(denied));
        return undefined;
      },
    });
  }
}

export function restrictNodeNetwork(policy: PrivateNetworkPolicy): void {
  restrictDns(dns, policy, false);
  restrictDns(dnsPromises, policy, true);
  restrictDns(dns.Resolver.prototype, policy, false);
  restrictDns(dnsPromises.Resolver.prototype, policy, true);
  syncBuiltinESMExports();
  dgram.Socket.prototype.connect = dgram.Socket.prototype.send = () => {
    throw privateNetworkDenied();
  };
  Socket.prototype.connect = new Proxy(Socket.prototype.connect, {
    apply(connect, socket: Socket, args: Parameters<Socket["connect"]>) {
      if (!allowsConnection(policy, args)) {
        process.nextTick(() => socket.destroy(privateNetworkDenied()));
        return socket;
      }
      return connect.apply(socket, args);
    },
  });
  Server.prototype.listen = new Proxy(Server.prototype.listen, {
    apply(listen, server: Server, args: Parameters<Server["listen"]>) {
      server.once("listening", () => {
        const address = server.address();
        if (address && typeof address !== "string") server.once("close", policy.registerLocalPort(address.port));
      });
      return listen.apply(server, args);
    },
  });
  const fetch = globalThis.fetch;
  const guardedFetch = (...[input, init]: Parameters<typeof fetch>) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (!policy.allowsUrl(url)) return Promise.reject(privateNetworkDenied());
    return fetch(input, { ...init, redirect: init?.redirect === "manual" ? "manual" : "error" });
  };
  globalThis.fetch = Object.assign(guardedFetch, { preconnect: () => undefined });
}
