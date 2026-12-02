import { hostname, loopback, serviceUrl } from "../backend/private-service-url";

const WEB_PROTOCOLS = new Set(["http:", "https:", "ws:", "wss:"]);
const APP_PROTOCOLS = new Set([
  "about:",
  "data:",
  "blob:",
  "devtools:",
  "chrome:",
  "openbot-app:",
  "openbot-attachment:",
  "openbot-remote-attachment:",
  "openbot-avatar:",
  "openbot-remote-avatar:",
  "openbot-server-logo:",
  "openbot-remote-server-logo:",
  "openbot-visual:",
  "openbot-remote-visual:",
]);

function portOf(url: URL): number {
  return Number(url.port || (url.protocol === "http:" || url.protocol === "ws:" ? 80 : 443));
}

export class PrivateNetworkPolicy {
  readonly origins: ReadonlySet<string>;
  readonly hosts: ReadonlySet<string>;
  readonly #sockets = new Set<string>();
  readonly #localPorts = new Map<number, number>();

  constructor(services: readonly URL[]) {
    this.hosts = new Set(services.map((url) => hostname(url.hostname)));
    this.origins = new Set(services.map((url) => url.origin));
    for (const url of services) this.#sockets.add(`${hostname(url.hostname)}:${portOf(url)}`);
  }

  allowsSocket(host: string, port: number): boolean {
    const name = hostname(host);
    return this.#sockets.has(`${name}:${port}`) || (loopback(name) && this.#localPorts.has(port));
  }

  allowsDns(host: string): boolean {
    const name = hostname(host);
    return this.hosts.has(name) || loopback(name);
  }

  allowsUrl(value: string): boolean {
    const url = URL.parse(value);
    if (!url || url.username || url.password) return false;
    if (APP_PROTOCOLS.has(url.protocol)) return true;
    if (url.protocol === "file:") return !url.hostname && !url.pathname.startsWith("//");
    if (!WEB_PROTOCOLS.has(url.protocol)) return false;
    return this.origins.has(url.origin) || (loopback(hostname(url.hostname)) && this.#localPorts.has(portOf(url)));
  }

  registerLocalPort(port: number): () => void {
    this.#localPorts.set(port, (this.#localPorts.get(port) ?? 0) + 1);
    return () => {
      const count = this.#localPorts.get(port) ?? 0;
      if (count <= 1) this.#localPorts.delete(port);
      else this.#localPorts.set(port, count - 1);
    };
  }
}

export function readPrivateNetworkPolicy(env: NodeJS.ProcessEnv, packaged: boolean): PrivateNetworkPolicy {
  if (env.OPENBOT_PRIVATE_MODE !== undefined && env.OPENBOT_PRIVATE_MODE !== "1") {
    throw new Error("This desktop requires OPENBOT_PRIVATE_MODE=1.");
  }
  const account = serviceUrl("OPENBOT_AUTH_API_URL", env.OPENBOT_AUTH_API_URL, "https:", "http:");
  const signal = serviceUrl("OPENBOT_REMOTE_SIGNAL_URL", env.OPENBOT_REMOTE_SIGNAL_URL, "wss:", "ws:");
  const model = serviceUrl("OPENBOT_MAGPIE_BASE_URL", env.OPENBOT_MAGPIE_BASE_URL, "https:", "http:");
  const accountEvents = new URL(account.origin);
  accountEvents.protocol = account.protocol === "https:" ? "wss:" : "ws:";
  const services = [account, accountEvents, signal, model];
  if (!packaged && env.ELECTRON_RENDERER_URL) {
    const renderer = serviceUrl("ELECTRON_RENDERER_URL", env.ELECTRON_RENDERER_URL, "https:", "http:");
    if (!loopback(hostname(renderer.hostname))) throw new Error("The private development renderer must use loopback.");
    const reload = new URL(renderer.origin);
    reload.protocol = renderer.protocol === "https:" ? "wss:" : "ws:";
    services.push(renderer, reload);
  }
  return new PrivateNetworkPolicy(services);
}
