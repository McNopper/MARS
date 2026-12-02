// The local hub is one machine: loopback bind, loopback members, no admission.
// And the configuration refuses what it does not understand instead of
// ignoring it.
import { afterEach, describe, expect, test } from "bun:test";
import { ConfigError, isLoopbackHostname, loadConfig } from "../src/core/config.ts";
import { resolveConnections } from "../src/harness/opencode/config.ts";
import { startLocalHub } from "../src/local/hub.ts";
import type { HubHandle } from "../src/core/hub.ts";
import { startMachine, type Machine } from "./fake-opencode.ts";
import { resultIsError, resultText, rpc } from "./mcp-client.ts";
import { addressOf } from "./addresses.ts";

const KEY = "192.168.1.20:4096";

const machines: Machine[] = [];
const hubs: HubHandle[] = [];

afterEach(async () => {
  while (hubs.length > 0) await (hubs.pop() as HubHandle).stop();
  while (machines.length > 0) await (machines.pop() as Machine).fake.stop();
});

function configWith(
  memberBlock: Record<string, unknown>,
  extra: Record<string, unknown> = {},
): string {
  return JSON.stringify({
    members: [
      {
        key: KEY,
        platform: "windows",
        roots: ["C:\\repos"],
        harness: "opencode",
        opencode: memberBlock,
      },
    ],
    hub: { hostname: "127.0.0.1", port: 0 },
    discovery: { pollMs: 600_000 },
    ...extra,
  });
}

describe("the local hub is one machine", () => {
  test("it starts over a loopback member and answers a tool call", async () => {
    const machine = await startMachine({
      key: KEY,
      platform: "windows",
      sessions: [{ id: "ses_a", title: "alpha" }],
    });
    machines.push(machine);
    const hub = await startLocalHub(
      loadConfig(configWith({ url: machine.fake.url })),
      () => undefined,
    );
    hubs.push(hub);
    const response = await rpc(hub.server.port, "tools/call", {
      name: "cluster_whoami",
      arguments: {},
      _meta: { "ai.opencode/sessionID": "ses_a" },
    });
    expect(resultIsError(response.body)).toBe(false);
    expect(resultText(response.body)).toContain(addressOf(KEY, "alpha", "ses_a"));
  });

  test("a member on another machine is refused: that is the cluster hub's job", async () => {
    let message = "";
    try {
      await startLocalHub(loadConfig(configWith({ url: "http://10.0.0.5:4096" })), () => undefined);
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      message = (error as Error).message;
    }
    expect(message).toContain("talks to this machine only");
    expect(message).toContain("10.0.0.5");
    expect(message).toContain("src/cluster/hub.ts");
  });

  test("a host name that is not loopback is refused too; localhost and [::1] are loopback", () => {
    expect(() =>
      startLocalHub(loadConfig(configWith({ url: "http://build-box:4096" })), () => undefined),
    ).toThrow("talks to this machine only");
    expect(isLoopbackHostname("[::1]")).toBe(true);
    expect(isLoopbackHostname("localhost")).toBe(true);
    expect(isLoopbackHostname("127.0.0.1")).toBe(true);
    expect(isLoopbackHostname("10.0.0.5")).toBe(false);
  });

  test("under the test runner the hub is quiet: no start-up line in the output", async () => {
    const machine = await startMachine({
      key: KEY,
      platform: "windows",
      sessions: [{ id: "ses_a", title: "alpha" }],
    });
    machines.push(machine);
    const lines: string[] = [];
    const original = console.log;
    console.log = (line: string) => {
      lines.push(line);
    };
    let hub: HubHandle | undefined;
    try {
      hub = await startLocalHub(loadConfig(configWith({ url: machine.fake.url })), () => undefined);
    } finally {
      console.log = original;
    }
    hubs.push(hub as HubHandle);
    expect(lines.some((line) => line.includes("mars hub listening on"))).toBe(false);
  });
});

describe("configuration mistakes are refused, not ignored", () => {
  const valid = JSON.parse(configWith({ url: "http://127.0.0.1:4096" })) as Record<string, unknown>;
  const first = (valid.members as Array<Record<string, unknown>>)[0] as Record<string, unknown>;

  test("a misspelled section at the root is an unknown field", () => {
    for (const section of ["limit", "admision", "member", "discovers", "hubconfig"]) {
      expect(() => loadConfig(JSON.stringify({ ...valid, [section]: {} }))).toThrow(
        `unknown field "${section}" in config`,
      );
    }
  });

  test("two members with one key are refused: one member per session store", () => {
    const again = { ...first, label: "the same machine twice" };
    expect(() => loadConfig(JSON.stringify({ ...valid, members: [first, again] }))).toThrow(
      "is declared twice",
    );
  });

  test("a URL with user info is refused, and the secret is not echoed", () => {
    for (const url of [
      "http://opencode:pw-secret@127.0.0.1:4096",
      "http://opencode@127.0.0.1:4096",
      "ftp://opencode:pw-secret@127.0.0.1:4096",
    ]) {
      let message = "";
      try {
        resolveConnections(loadConfig(configWith({ url })), () => undefined);
      } catch (error) {
        expect(error).toBeInstanceOf(ConfigError);
        message = (error as Error).message;
      }
      expect(message.length).toBeGreaterThan(0);
      expect(message).not.toContain("pw-secret");
      if (url.startsWith("http")) {
        expect(message).toContain("must not carry user info");
        expect(message).toContain("passwordEnv");
        expect(message).toContain("127.0.0.1:4096");
      }
    }
  });

  test("an admission section states both of its axes; neither is defaulted", () => {
    // A network bind must never be open by omission, so the loader refuses a
    // section that leaves a field out instead of reading it as "open".
    for (const admission of [
      {},
      { mode: "allowlist" },
      { password: "required" },
      { mode: "open" },
    ]) {
      expect(() => loadConfig(JSON.stringify({ ...valid, admission }))).toThrow(
        "must state both mode",
      );
    }
    const locked = loadConfig(
      JSON.stringify({
        ...valid,
        hub: { hostname: "10.0.0.1", port: 9377 },
        admission: {
          mode: "allowlist",
          password: "required",
          joinPasswordEnv: "MARS_JOIN",
          allow: ["10.0.0.5"],
        },
      }),
    );
    expect(locked.admission?.mode).toBe("allowlist");
    expect(locked.admission?.password).toBe("required");
  });
});
