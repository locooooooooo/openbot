import { describe, expect, it } from "vitest";
import { buildContentSecurityPolicy } from "./content-security-policy";
import { readPrivateNetworkPolicy } from "./private-network-policy";

const services = {
  OPENBOT_AUTH_API_URL: "https://account.example.test",
  OPENBOT_REMOTE_SIGNAL_URL: "wss://signal.example.test:8443/v1/signal",
  OPENBOT_MAGPIE_BASE_URL: "http://127.0.0.1:3425/v1",
};

function policy(env: NodeJS.ProcessEnv, packaged: boolean): string[] {
  return buildContentSecurityPolicy(readPrivateNetworkPolicy(env, packaged).origins).split("; ");
}

describe("the private renderer content policy", () => {
  it.each([true, false])("grants network access only to configured origins when packaged=%s", (packaged) => {
    const directives = policy(services, packaged);
    const sources =
      "https://account.example.test wss://account.example.test wss://signal.example.test:8443 http://127.0.0.1:3425";
    expect(directives).toContain(`connect-src 'self' openbot-attachment: openbot-remote-attachment: ${sources}`);
    expect(directives.find((entry) => entry.startsWith("img-src "))).toMatch(/ http:\/\/127\.0\.0\.1:3425$/u);
    expect(directives.join(" ")).not.toMatch(/openbot\.run| https:(?: |$)/u);
  });

  it.each([true, false])("keeps local viewer, script and media restrictions when packaged=%s", (packaged) => {
    const directives = policy(services, packaged);
    expect(directives).toContain("script-src 'self'");
    expect(directives).toContain("object-src 'none'");
    expect(directives).toContain("base-uri 'none'");
    expect(directives).toContain("media-src 'self' blob: openbot-attachment: openbot-remote-attachment:");
    expect(directives).toContain(
      "frame-src 'self' openbot-attachment: openbot-remote-attachment: openbot-visual: openbot-remote-visual: http://127.0.0.1:* http://localhost:*",
    );
  });

  it("allows the exact local development renderer and reload origin only in a source build", () => {
    const development = { ...services, ELECTRON_RENDERER_URL: "http://localhost:5399" };
    const connect = policy(development, false).find((entry) => entry.startsWith("connect-src "));
    expect(connect).toContain(" http://localhost:5399 ws://localhost:5399");
    expect(connect).not.toContain("localhost:*");
    expect(policy(development, true).join(" ")).not.toContain("localhost:5399");
  });

  it("rejects a development renderer on a different computer", () => {
    expect(() => policy({ ...services, ELECTRON_RENDERER_URL: "https://renderer.example.test" }, false)).toThrow(
      "loopback",
    );
  });

  it("allows a loopback Signal tunnel and stores only its origin", () => {
    const connect = policy({ ...services, OPENBOT_REMOTE_SIGNAL_URL: "ws://127.0.0.1:8081/v1/signal" }, true).find(
      (entry) => entry.startsWith("connect-src "),
    );
    expect(connect).toContain(" ws://127.0.0.1:8081 ");
    expect(connect).not.toContain("/v1/signal");
  });

  it.each([
    "ws://signal.example.test/v1/signal",
    "https://signal.example.test/v1/signal",
    "wss://user:pass@signal.example.test/v1/signal",
    "wss://signal.openbot.run/v1/signal",
    "wss://*.example.test/v1/signal",
  ])("rejects an invalid Signal origin %s", (url) => {
    expect(() => policy({ ...services, OPENBOT_REMOTE_SIGNAL_URL: url }, true)).toThrow("OPENBOT_REMOTE_SIGNAL_URL");
  });
});
