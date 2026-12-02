import { isIP } from "node:net";

export function hostname(value: string): string {
  return value
    .toLowerCase()
    .replace(/^\[|\]$/gu, "")
    .replace(/\.$/u, "");
}

export function loopback(host: string): boolean {
  return host === "localhost" || host === "::1" || (isIP(host) === 4 && host.startsWith("127."));
}

export function serviceUrl(name: string, value: string | undefined, secure: string, local: string): URL {
  const url = value ? URL.parse(value) : null;
  const host = url ? hostname(url.hostname) : "";
  const validHost =
    isIP(host) > 0 ||
    (host.length <= 253 && host.split(".").every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(label)));
  if (
    !url ||
    !validHost ||
    host === "0.0.0.0" ||
    host === "::" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (url.protocol !== secure && (url.protocol !== local || !loopback(host))) ||
    host === "openbot.run" ||
    host.endsWith(".openbot.run") ||
    host === "internal9671.workers.dev" ||
    host.endsWith(".internal9671.workers.dev")
  ) {
    throw new Error(`Set ${name} to a private service URL.`);
  }
  return url;
}
