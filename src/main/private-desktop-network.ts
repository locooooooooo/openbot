import { app, type Session } from "electron";
import { type PrivateNetworkPolicy, readPrivateNetworkPolicy } from "./private-network-policy";
import { restrictNodeNetwork } from "./private-node-network";
import { restrictPrivateProcesses } from "./private-process-policy";

export function installPrivateDesktopNetwork(): void {
  try {
    configurePrivateNetwork(readPrivateNetworkPolicy(process.env, app.isPackaged));
  } catch (error) {
    process.stderr.write(`Private desktop startup failed. ${error instanceof Error ? error.message : ""}\n`);
    process.exit(1);
  }
}

function configurePrivateNetwork(policy: PrivateNetworkPolicy): void {
  process.env.OPENBOT_PRIVATE_MODE = "1";
  restrictNodeNetwork(policy);
  restrictPrivateProcesses(__dirname);
  app.commandLine.appendSwitch("disable-background-networking");
  app.commandLine.appendSwitch("disable-component-update");
  app.commandLine.appendSwitch("disable-domain-reliability");
  app.commandLine.appendSwitch("disable-quic");
  app.commandLine.appendSwitch("dns-prefetch-disable");
  app.commandLine.appendSwitch("force-webrtc-ip-handling-policy", "disable_non_proxied_udp");
  app.on("web-contents-created", (_event, contents) => contents.setWebRTCIPHandlingPolicy("disable_non_proxied_udp"));
  const allowedHosts = new Set([...policy.hosts, "localhost", "127.0.0.1", "[::1]"]);
  const exceptions = Array.from(allowedHosts, (host) => `EXCLUDE ${host}`);
  app.commandLine.appendSwitch("host-resolver-rules", ["MAP * ~NOTFOUND", ...exceptions].join(", "));
  const destinations = Array.from(policy.origins, (origin) => {
    const url = new URL(origin);
    return `${url.hostname}:${url.port || (url.protocol === "https:" || url.protocol === "wss:" ? 443 : 80)}`;
  });
  app.commandLine.appendSwitch("proxy-server", "http://openbot-private-refused.invalid:9");
  app.commandLine.appendSwitch("proxy-bypass-list", ["<-loopback>", ...destinations].join(";"));
  app.on("session-created", (target: Session) => {
    target.webRequest.onBeforeRequest((details, callback) => callback({ cancel: !policy.allowsUrl(details.url) }));
    target.setProxy = async () => undefined;
    target.setSpellCheckerEnabled(false);
  });
}
