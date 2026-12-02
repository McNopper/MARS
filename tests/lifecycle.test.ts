// Ported coverage from an earlier, superseded implementation's
// lifecycle.test.ts (V9) and limits.test.ts (V8): the pieces the converged
// cluster tests did not have — the default ephemeral TTL, the refusals that
// send nothing, the self-send budget, and the default limits a hub applies
// when the configuration names none.
import { describe, expect, test } from "bun:test";
import { createToolHandlers, type ToolHandlers } from "../src/core/tools.ts";
import { RateLimiter } from "../src/core/limits.ts";
import { DEFAULT_LIMITS, resolveLimits } from "../src/core/config.ts";
import { Registry } from "../src/core/registry.ts";
import { loadConfig } from "../src/core/config.ts";
import { startClusterHub, type HubHandle } from "../src/cluster/hub.ts";
import { createFakePort, type FakePortMachine } from "./fake-port.ts";
import { startMachine, type Machine } from "./fake-opencode.ts";
import { addressOf } from "./addresses.ts";
import { resultIsError, resultText, rpc } from "./mcp-client.ts";

const KEY = "127.0.0.1:4096";

describe("cluster_fork lifecycle gaps (ported from an earlier implementation)", () => {
  interface Drop {
    fn: () => void | Promise<void>;
    ms: number;
  }

  async function setup(): Promise<{
    machine: FakePortMachine;
    handlers: ToolHandlers;
    drops: Drop[];
  }> {
    const { port, machine } = createFakePort();
    const m = machine(KEY, {
      platform: "windows",
      label: "build-server",
      sessions: [
        { id: "ses_caller", title: "orchestrator" },
        { id: "ses_base", title: "base" },
      ],
    });
    const registry = new Registry();
    registry.update({ member: m.member, sessions: m.fake.sessionsState(), active: [] });
    const drops: Drop[] = [];
    const handlers = createToolHandlers({
      members: [m.member],
      port,
      registry,
      limits: new RateLimiter({
        inbound: { max: 100, windowMs: 1000 },
        perPair: { max: 100, windowMs: 1000 },
      }),
      scheduleDrop: (fn, ms) => {
        drops.push({ fn, ms });
      },
    });
    return { machine: m, handlers, drops };
  }

  test("an ephemeral fork without ttlSeconds uses the default TTL of 3600s", async () => {
    const { machine, handlers, drops } = await setup();
    const result = await handlers.cluster_fork(
      { of: addressOf(KEY, "base", "ses_base"), ephemeral: true },
      { sessionID: "ses_caller" },
    );
    expect(result.isError).toBeFalsy();
    expect(result.content[0]?.text).toContain("ephemeral, drops in 3600s");
    expect(drops).toHaveLength(1);
    expect(drops[0]?.ms).toBe(3600 * 1000);
    // Nothing deleted yet; the TTL fires: the fork is deleted on the member.
    expect(machine.fake.requests.filter((r) => r.method === "DELETE")).toHaveLength(0);
    await drops[0]?.fn();
    expect(machine.fake.requests.filter((r) => r.method === "DELETE")).toHaveLength(1);
    expect(machine.fake.sessionsState().some((s) => s.title?.startsWith("base (fork"))).toBe(false);
  });

  test("an unknown fork target errors and sends nothing", async () => {
    const { machine, handlers } = await setup();
    const result = await handlers.cluster_fork({ of: `${KEY}/ghost` }, { sessionID: "ses_caller" });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("unknown source");
    expect(machine.fake.requests.filter((r) => r.method === "POST")).toHaveLength(0);
  });

  test("an unknown spawn member errors and sends nothing", async () => {
    const { machine, handlers } = await setup();
    const result = await handlers.cluster_subagent(
      { server: "10.9.9.9:4096", title: "w", task: "t" },
      { sessionID: "ses_caller" },
    );
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("no member configured");
    expect(machine.fake.requests.filter((r) => r.method === "POST")).toHaveLength(0);
  });
});

describe("limits defaults and overrides (ported from an earlier implementation)", () => {
  test("a config override tightens the effective limit", () => {
    const config = loadConfig(
      JSON.stringify({
        members: [],
        limits: { inbound: { max: 1, windowMs: 60000 }, perPair: { max: 100, windowMs: 60000 } },
      }),
    );
    const limits = resolveLimits(config);
    expect(limits.inbound.max).toBe(1);
    expect(limits.inbound.windowMs).toBe(60000);
    expect(limits.perPair.max).toBe(100);
  });

  test("a hub whose config names no limits runs on DEFAULT_LIMITS (inbound.max = 20)", async () => {
    expect(DEFAULT_LIMITS.inbound.max).toBe(20);
    const machines: Machine[] = [];
    const hubs: HubHandle[] = [];
    try {
      // 21 distinct callers so every send is a fresh per-pair budget and only
      // the receiver's inbound budget accumulates.
      const sessions = [{ id: "ses_w1", title: "worker-1" }];
      for (let i = 0; i < 21; i += 1) sessions.push({ id: `ses_c${i}`, title: `caller-${i}` });
      const machine = await startMachine({ key: KEY, platform: "windows", sessions });
      machines.push(machine);
      const hub = await startClusterHub(
        loadConfig(
          JSON.stringify({
            hub: { hostname: "127.0.0.1", port: 0 },
            members: [
              {
                key: KEY,
                platform: "windows",
                roots: ["C:\\repos"],
                harness: "opencode",
                opencode: { url: machine.fake.url },
              },
            ],
            discovery: { pollMs: 600_000 },
          }),
        ),
        () => undefined,
      );
      hubs.push(hub);

      let delivered = 0;
      let refusedText: string | null = null;
      for (let i = 0; i < 21 && refusedText === null; i += 1) {
        const response = await rpc(hub.server.port, "tools/call", {
          name: "cluster_queue",
          arguments: { to: addressOf(KEY, "worker-1", "ses_w1"), text: `msg ${i}` },
          _meta: { "ai.opencode/sessionID": `ses_c${i}` },
        });
        if (resultIsError(response.body)) {
          refusedText = resultText(response.body);
        } else {
          delivered += 1;
        }
      }
      expect(delivered).toBe(DEFAULT_LIMITS.inbound.max);
      expect(refusedText).toContain("inbound");
      expect(machine.fake.requests.filter((r) => r.path.endsWith("/prompt"))).toHaveLength(
        DEFAULT_LIMITS.inbound.max,
      );
    } finally {
      while (hubs.length > 0) await (hubs.pop() as HubHandle).stop();
      while (machines.length > 0) await (machines.pop() as Machine).fake.stop();
    }
  });

  test("an ephemeral fork's drop timer belongs to the hub: stopping the hub clears it and says so", async () => {
    const machines: Machine[] = [];
    const hubs: HubHandle[] = [];
    const warnings: string[] = [];
    const originalWarn = console.warn;
    console.warn = (message: string) => {
      warnings.push(message);
    };
    try {
      const machine = await startMachine({
        key: KEY,
        platform: "windows",
        sessions: [
          { id: "ses_caller", title: "orchestrator" },
          { id: "ses_base", title: "base" },
        ],
      });
      machines.push(machine);
      const hub = await startClusterHub(
        loadConfig(
          JSON.stringify({
            hub: { hostname: "127.0.0.1", port: 0 },
            members: [
              {
                key: KEY,
                platform: "windows",
                roots: ["C:\\repos"],
                harness: "opencode",
                opencode: { url: machine.fake.url },
              },
            ],
            discovery: { pollMs: 600_000 },
          }),
        ),
        () => undefined,
      );
      hubs.push(hub);
      const response = await rpc(hub.server.port, "tools/call", {
        name: "cluster_fork",
        arguments: { of: addressOf(KEY, "base", "ses_base"), ephemeral: true, ttlSeconds: 1 },
        _meta: { "ai.opencode/sessionID": "ses_caller" },
      });
      expect(resultIsError(response.body)).toBe(false);
      expect(resultText(response.body)).toContain("drops in 1s while this hub runs");
      expect(hub.pendingDrops()).toBe(1);

      await hub.stop();
      hubs.pop();
      expect(hub.pendingDrops()).toBe(0);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain("1 ephemeral fork(s) outlived this hub");
      expect(warnings[0]).toContain("127.0.0.1:4096/base-fork-1-");

      // the TTL passes with the hub gone: the fork stays, it is not dropped late
      await new Promise((resolve) => setTimeout(resolve, 1300));
      expect(machine.fake.requests.filter((r) => r.method === "DELETE")).toHaveLength(0);
      expect(machine.fake.sessionsState().some((s) => s.title?.startsWith("base (fork"))).toBe(
        true,
      );
    } finally {
      console.warn = originalWarn;
      while (hubs.length > 0) await (hubs.pop() as HubHandle).stop();
      while (machines.length > 0) await (machines.pop() as Machine).fake.stop();
    }
  });
});
