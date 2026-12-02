// A caller may only act as a session of its own machine: the session ID in a
// request is a claim, and it is bound to the address the request came from.
import { afterEach, describe, expect, test } from "bun:test";
import { createMcpHandler, type AdmissionDecisionLog } from "../src/core/mcp.ts";
import { admit } from "../src/core/admission.ts";
import { callerMaySpeakAs, createToolHandlers, type Caller } from "../src/core/tools.ts";
import { RateLimiter } from "../src/core/limits.ts";
import { Registry } from "../src/core/registry.ts";
import { createFakePort } from "./fake-port.ts";
import { addressOf } from "./addresses.ts";

const NO_LIMITS = {
  inbound: { max: 1000, windowMs: 1000 },
  perPair: { max: 1000, windowMs: 1000 },
};

describe("who may act as a session", () => {
  test("loopback and the member's own address may; another machine may not", () => {
    expect(callerMaySpeakAs(undefined, "10.0.0.5:4096")).toBe(true); // nothing to bind
    expect(callerMaySpeakAs("127.0.0.1", "10.0.0.5:4096")).toBe(true); // the hub's own machine
    expect(callerMaySpeakAs("::1", "10.0.0.5:4096")).toBe(true);
    expect(callerMaySpeakAs("::ffff:127.0.0.1", "10.0.0.5:4096")).toBe(true);
    expect(callerMaySpeakAs("10.0.0.5", "10.0.0.5:4096")).toBe(true); // its own machine
    expect(callerMaySpeakAs("::ffff:10.0.0.5", "10.0.0.5:4096")).toBe(true);
    expect(callerMaySpeakAs("10.0.0.9", "10.0.0.5:4096")).toBe(false); // another machine
    expect(callerMaySpeakAs("10.0.0.9", "127.0.0.1:4096")).toBe(false); // a remote claim to a loopback member
  });
});

describe("the tools bind the claimed session to the connection", () => {
  const machines: ReturnType<typeof createFakePort>[] = [];

  afterEach(() => {
    while (machines.length > 0) machines.pop();
  });

  async function setup() {
    const fake = createFakePort();
    machines.push(fake);
    const m = fake.machine("10.0.0.5:4096", {
      platform: "windows",
      sessions: [
        { id: "ses_a", title: "alpha" },
        { id: "ses_b", title: "beta" },
      ],
    });
    const registry = new Registry();
    registry.update({ member: m.member, sessions: m.fake.sessionsState(), active: [] });
    const handlers = createToolHandlers({
      members: [m.member],
      port: fake.port,
      registry,
      limits: new RateLimiter({
        inbound: { max: 50, windowMs: 1000 },
        perPair: { max: 50, windowMs: 1000 },
      }),
    });
    return { handlers, m };
  }

  const remote: Caller = { sessionID: "ses_a", sourceIP: "10.0.0.9" };
  const own: Caller = { sessionID: "ses_a", sourceIP: "10.0.0.5" };
  const local: Caller = { sessionID: "ses_a", sourceIP: "127.0.0.1" };

  test("cluster_whoami refuses a claim from another machine and names the member", async () => {
    const { handlers } = await setup();
    const refused = await handlers.cluster_whoami({}, remote);
    expect(refused.isError).toBe(true);
    expect(refused.content[0]?.text).toContain("10.0.0.5:4096");
    expect(refused.content[0]?.text).toContain("10.0.0.9");
    expect(refused.content[0]?.text).toContain("only act as a session of its own machine");
    for (const allowed of [own, local]) {
      const result = await handlers.cluster_whoami({}, allowed);
      expect(result.isError).toBeFalsy();
      expect(result.content[0]?.text).toContain(
        `address: ${addressOf("10.0.0.5:4096", "alpha", "ses_a")}`,
      );
    }
  });

  test("a message sent under a foreign claim is refused, and nothing is sent", async () => {
    const { handlers, m } = await setup();
    const target = addressOf("10.0.0.5:4096", "beta", "ses_b");
    const refused = await handlers.cluster_queue({ to: target, text: "hello" }, remote);
    expect(refused.isError).toBe(true);
    expect(refused.content[0]?.text).toContain("its own machine");
    expect(m.fake.requests.filter((r) => r.path.endsWith("/prompt"))).toHaveLength(0);
    const sent = await handlers.cluster_queue({ to: target, text: "hello" }, own);
    expect(sent.isError).toBeFalsy();
  });

  test("cluster_btw, cluster_fork, and cluster_subagent refuse the same claim before doing anything", async () => {
    const { handlers, m } = await setup();
    const btw = await handlers.cluster_btw({ question: "q" }, remote);
    expect(btw.isError).toBe(true);
    expect(btw.content[0]?.text).toContain("its own machine");
    const fork = await handlers.cluster_fork({}, remote);
    expect(fork.isError).toBe(true);
    expect(fork.content[0]?.text).toContain("its own machine");
    const spawn = await handlers.cluster_subagent({ title: "child" }, remote);
    expect(spawn.isError).toBe(true);
    expect(spawn.content[0]?.text).toContain("nothing was spawned");
    expect(m.fake.requests.filter((r) => r.method !== "GET")).toHaveLength(0);
  });
});

describe("the MCP face hands the connection's address to the caller lookup", () => {
  test("a claim from another machine is refused at the face", async () => {
    const fake = createFakePort();
    const m = fake.machine("10.0.0.5:4096", {
      platform: "windows",
      sessions: [{ id: "ses_a", title: "alpha" }],
    });
    const registry = new Registry();
    registry.update({ member: m.member, sessions: m.fake.sessionsState(), active: [] });
    const handler = createMcpHandler({
      port: 0,
      policy: { mode: "open", password: "none" },
      admit,
      context: {
        members: [m.member],
        port: fake.port,
        registry,
        limits: new RateLimiter({
          inbound: { max: 5, windowMs: 1000 },
          perPair: { max: 5, windowMs: 1000 },
        }),
      },
      callerOf: (params, sourceIP) => ({
        sessionID: (params._meta as { "ai.opencode/sessionID"?: string } | undefined)?.[
          "ai.opencode/sessionID"
        ],
        sourceIP,
      }),
    });
    const call = (sourceIP: string) =>
      handler(
        new Request("http://127.0.0.1:0/mcp", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: {
              name: "cluster_whoami",
              arguments: {},
              _meta: { "ai.opencode/sessionID": "ses_a" },
            },
          }),
        }),
        {
          requestIP: () => ({ address: sourceIP, family: "ipv4", port: 1 }),
        } as unknown as BunServer,
      );
    const refused = await (await call("10.0.0.9")).json();
    expect(refused.result.isError).toBe(true);
    expect(refused.result.content[0].text).toContain("its own machine");
    const allowed = await (await call("10.0.0.5")).json();
    expect(allowed.result.isError).toBeFalsy();
  });
});

describe("malformed requests are answered as invalid, never thrown", () => {
  const handler = createMcpHandler({
    port: 0,
    policy: { mode: "open", password: "none" },
    admit,
    context: {
      members: [],
      port: createFakePort().port,
      registry: new Registry(),
      limits: new RateLimiter(NO_LIMITS),
    },
    callerOf: () => ({}),
  });
  const server = {
    requestIP: () => ({ address: "127.0.0.1", family: "ipv4", port: 1 }),
  } as unknown as BunServer;
  const post = (body: string, headers: Record<string, string> = {}) =>
    handler(
      new Request("http://127.0.0.1:0/mcp", {
        method: "POST",
        body,
        headers: { "Content-Type": "application/json", ...headers },
      }),
      server,
    );

  test("a JSON document that is not a request object", async () => {
    for (const body of ["null", "42", '"text"', "[1,2]"]) {
      const response = await post(body);
      expect(response.status).toBe(200);
      const json = (await response.json()) as { error?: { code?: number } };
      expect(json.error?.code).toBe(-32600);
    }
  });

  test("params that are not an object", async () => {
    const response = await post(
      JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/list", params: "x" }),
    );
    const json = (await response.json()) as { error?: { code?: number }; id?: unknown };
    expect(json.error?.code).toBe(-32602);
    expect(json.id).toBe(7);
  });

  test("an oversized body is refused before it is read", async () => {
    const response = await post("{}", { "content-length": String(2_097_152) });
    expect(response.status).toBe(413);
  });
});

describe("the admission log keeps only the most recent decisions", () => {
  test("a long-running hub does not grow it without bound", async () => {
    const log: AdmissionDecisionLog[] = [];
    const handler = createMcpHandler({
      port: 0,
      policy: { mode: "open", password: "none" },
      admit,
      admissionLog: log,
      context: {
        members: [],
        port: createFakePort().port,
        registry: new Registry(),
        limits: new RateLimiter(NO_LIMITS),
      },
      callerOf: () => ({}),
    });
    const server = {
      requestIP: () => ({ address: "127.0.0.1", family: "ipv4", port: 1 }),
    } as unknown as BunServer;
    for (let i = 0; i < 1205; i++) {
      await handler(
        new Request("http://127.0.0.1:0/mcp", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: i, method: "tools/list" }),
        }),
        server,
      );
    }
    expect(log).toHaveLength(1000);
    expect(log.every((entry) => entry.allowed)).toBe(true);
  });
});
