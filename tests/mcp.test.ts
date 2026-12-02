import { afterEach, describe, expect, test } from "bun:test";
import {
  startMcpServer,
  type AdmissionDecisionLog,
  type McpServerHandle,
} from "../src/core/mcp.ts";
import { createToolHandlers, TOOL_DEFINITIONS } from "../src/core/tools.ts";
import { RateLimiter } from "../src/core/limits.ts";
import { Registry } from "../src/core/registry.ts";
import type { AdmissionPolicy } from "../src/core/admission.ts";
import { OpenCodeAdapter } from "../src/harness/opencode/adapter.ts";
import { callerSessionID } from "../src/harness/opencode/identity.ts";
import { startMachine, type Machine } from "./fake-opencode.ts";
import { resultIsError, resultText, rpc, rpcNotification } from "./mcp-client.ts";

const live: Array<{ stop(): Promise<void> }> = [];
const machines: Machine[] = [];

afterEach(async () => {
  while (live.length > 0) {
    await (live.pop() as { stop(closeActiveConnections?: boolean): Promise<void> }).stop(true);
  }
  while (machines.length > 0) await (machines.pop() as Machine).fake.stop();
});

/** One machine (loopback fake carrying a canonical key) + a hub face in front of it. */
async function setup(): Promise<{
  hub: McpServerHandle;
  machine: Machine;
  registry: Registry;
  log: AdmissionDecisionLog[];
}> {
  const machine = await startMachine({
    key: "192.168.1.20:4096",
    platform: "windows",
    label: "build-server",
    password: "pw-a",
    sessions: [
      { id: "ses_caller", title: "orchestrator", agent: "coder" },
      { id: "ses_2", title: "worker-1", agent: "coder" },
    ],
    activeIDs: ["ses_2"],
  });
  machines.push(machine);

  const registry = new Registry();
  registry.update({
    member: machine.member,
    sessions: [
      { id: "ses_caller", title: "orchestrator", agent: "coder" },
      { id: "ses_2", title: "worker-1", agent: "coder" },
    ],
    active: [{ id: "ses_2" }],
  });

  const policy: AdmissionPolicy = { mode: "open", password: "none" };
  const log: AdmissionDecisionLog[] = [];
  const port = new OpenCodeAdapter(
    new Map([[machine.member.key, { url: machine.fake.url, password: "pw-a" }]]),
  );
  // C5: in this item the face is given an admit that allows everything;
  // X2 replaces it with the real matrix.
  const hub = startMcpServer({
    port: 0,
    policy,
    admit: () => ({ allowed: true, reason: "C5 test allow-all" }),
    admissionLog: log,
    callerOf: (params) => ({ sessionID: callerSessionID(params) }),
    context: {
      members: [machine.member],
      port,
      registry,
      limits: new RateLimiter({
        inbound: { max: 100, windowMs: 1000 },
        perPair: { max: 100, windowMs: 1000 },
      }),
    },
  });
  live.push(hub);
  return { hub, machine, registry, log };
}

describe("the observed client sequence ", () => {
  test("server/discover gets a tolerated JSON-RPC error", async () => {
    const { hub } = await setup();
    const response = await rpc(hub.port, "server/discover");
    expect(response.status).toBe(200);
    const body = response.body as { error?: { code?: number } };
    expect(body.error?.code).toBe(-32601);
  });

  test("initialize echoes a protocol version it speaks", async () => {
    const { hub } = await setup();
    const response = await rpc(hub.port, "initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "opencode", version: "2.4.3" },
    });
    const body = response.body as {
      result?: { protocolVersion?: string; serverInfo?: { name?: string } };
    };
    expect(body.result?.protocolVersion).toBe("2025-06-18");
    expect(body.result?.serverInfo?.name).toBe("mars");
  });

  test("notifications/initialized gets 202", async () => {
    const { hub } = await setup();
    const response = await rpcNotification(hub.port, "notifications/initialized");
    expect(response.status).toBe(202);
    expect(response.body).toBeNull();
  });

  test("GET /mcp gets 405", async () => {
    const { hub } = await setup();
    const response = await fetch(`http://127.0.0.1:${hub.port}/mcp`, { method: "GET" });
    expect(response.status).toBe(405);
  });

  test("tools/list returns the tool catalog", async () => {
    const { hub } = await setup();
    const response = await rpc(hub.port, "tools/list");
    const body = response.body as { result?: { tools?: Array<{ name?: string }> } };
    const names = (body.result?.tools ?? []).map((t) => t.name);
    expect(names).toEqual(TOOL_DEFINITIONS.map((t) => t.name));
    expect(names).toContain("cluster_servers");
    expect(names).toContain("cluster_sessions");
    expect(names).toContain("cluster_whoami");
    expect(names).toContain("cluster_steer");
    expect(names).toContain("cluster_queue");
    expect(names).toContain("cluster_btw");
  });

  test("tools/call dispatches a tool (cluster_servers reads the fake)", async () => {
    const { hub, machine } = await setup();
    const response = await rpc(hub.port, "tools/call", {
      name: "cluster_servers",
      arguments: {},
      _meta: { "ai.opencode/sessionID": "ses_caller" },
    });
    expect(response.status).toBe(200);
    expect(resultIsError(response.body)).toBe(false);
    expect(resultText(response.body)).toContain("192.168.1.20:4096 (build-server)");
    // the dispatch really reached the member API
    const gets = machine.fake.requests.filter(
      (r) => r.method === "GET" && r.path === "/api/session?limit=200&order=asc",
    );
    expect(gets.length).toBeGreaterThan(0);
  });

  test("plain application/json responses are served", async () => {
    const { hub } = await setup();
    const response = await rpc(hub.port, "tools/list");
    const raw = await fetch(`http://127.0.0.1:${hub.port}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", method: "tools/list", id: 7 }),
    });
    expect(raw.status).toBe(200);
    expect(raw.headers.get("content-type")).toContain("application/json");
    void response;
  });
});

describe("caller identity from params._meta ", () => {
  test("without _meta, cluster_whoami returns an error result naming the cause", async () => {
    const { hub } = await setup();
    const response = await rpc(hub.port, "tools/call", { name: "cluster_whoami", arguments: {} });
    expect(resultIsError(response.body)).toBe(true);
    expect(resultText(response.body)).toContain("ai.opencode/sessionID");
  });

  test("without _meta, every mutating tool returns an error result and sends nothing", async () => {
    const { hub, machine } = await setup();
    for (const name of ["cluster_steer", "cluster_queue"]) {
      const response = await rpc(hub.port, "tools/call", {
        name,
        arguments: { to: "192.168.1.20:4096/worker-1", text: "hello" },
      });
      expect(resultIsError(response.body)).toBe(true);
      expect(resultText(response.body)).toContain("ai.opencode/sessionID");
    }
    const posts = machine.fake.requests.filter((r) => r.method === "POST");
    expect(posts).toHaveLength(0);
  });

  test("read-only list tools still work without _meta", async () => {
    const { hub } = await setup();
    for (const name of ["cluster_servers", "cluster_sessions"]) {
      const response = await rpc(hub.port, "tools/call", { name, arguments: {} });
      expect(resultIsError(response.body)).toBe(false);
    }
  });
});

describe("one admit function gates every request ", () => {
  test("every request passes through admit first, with ip and token", async () => {
    const machine = await startMachine({
      key: "192.168.1.20:4096",
      platform: "windows",
      sessions: [],
    });
    machines.push(machine);
    const seen: Array<{ ip?: string; token?: string }> = [];
    const hub = startMcpServer({
      port: 0,
      policy: { mode: "open", password: "none" },
      admit: (_policy, input) => {
        seen.push({ ip: input.ip, token: input.token });
        return { allowed: true, reason: "recording" };
      },
      callerOf: (params) => ({ sessionID: callerSessionID(params) }),
      context: {
        members: [machine.member],
        port: new OpenCodeAdapter(new Map([[machine.member.key, { url: machine.fake.url }]])),
        registry: new Registry(),
        limits: new RateLimiter({
          inbound: { max: 5, windowMs: 1000 },
          perPair: { max: 5, windowMs: 1000 },
        }),
      },
    });
    live.push(hub);
    await rpc(hub.port, "tools/list");
    await rpc(hub.port, "tools/call", { name: "cluster_servers", arguments: {} }, 2, {
      CLUSTER_TOKEN: "tok-1",
    });
    expect(seen.length).toBe(2);
    expect(seen[0]?.ip).toBe("127.0.0.1");
    expect(seen[1]?.token).toBe("tok-1");
  });

  test("a denied admit stops the request before any tool runs", async () => {
    const { hub, machine } = await setup();
    const denying = startMcpServer({
      port: 0,
      policy: { mode: "open", password: "none" },
      admit: () => ({ allowed: false, reason: "denied by test" }),
      callerOf: (params) => ({ sessionID: callerSessionID(params) }),
      context: {
        members: [machine.member],
        port: new OpenCodeAdapter(new Map([[machine.member.key, { url: machine.fake.url }]])),
        registry: new Registry(),
        limits: new RateLimiter({
          inbound: { max: 5, windowMs: 1000 },
          perPair: { max: 5, windowMs: 1000 },
        }),
      },
    });
    live.push(denying);
    const response = await rpc(
      denying.port,
      "tools/call",
      { name: "cluster_servers", arguments: {} },
      3,
    );
    expect(response.status).toBe(401);
    const body = response.body as { error?: string; reason?: string };
    expect(body.error).toBe("admission denied");
    expect(body.reason).toBe("denied by test");
    expect(machine.fake.requests).toHaveLength(0);
    void hub;
  });
});

describe("handlers are the composed tool handlers ", () => {
  test("createToolHandlers covers the catalog", () => {
    const handlers = createToolHandlers({
      members: [],
      port: new OpenCodeAdapter(new Map()),
      registry: new Registry(),
      limits: new RateLimiter({
        inbound: { max: 5, windowMs: 1000 },
        perPair: { max: 5, windowMs: 1000 },
      }),
    });
    const handlerNames = Object.keys(handlers).sort();
    expect(handlerNames).toEqual(TOOL_DEFINITIONS.map((d) => d.name).sort());
  });
});
