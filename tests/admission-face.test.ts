import { afterEach, describe, expect, test } from "bun:test";
import {
  startMcpServer,
  type AdmissionDecisionLog,
  type McpServerHandle,
} from "../src/core/mcp.ts";
import { admit } from "../src/core/admission.ts";
import type { AdmissionPolicy } from "../src/core/admission.ts";
import { RateLimiter } from "../src/core/limits.ts";
import { Registry } from "../src/core/registry.ts";
import { OpenCodeAdapter } from "../src/harness/opencode/adapter.ts";
import { callerSessionID } from "../src/harness/opencode/identity.ts";
import { startMachine, type Machine } from "./fake-opencode.ts";
import { resultText, rpc } from "./mcp-client.ts";

const machines: Machine[] = [];
const hubs: McpServerHandle[] = [];

afterEach(async () => {
  while (hubs.length > 0) await (hubs.pop() as McpServerHandle).stop(true);
  while (machines.length > 0) await (machines.pop() as Machine).fake.stop();
});

async function setup(policy: AdmissionPolicy): Promise<{
  hub: McpServerHandle;
  machine: Machine;
  log: AdmissionDecisionLog[];
}> {
  const machine = await startMachine({
    key: "192.168.1.20:4096",
    platform: "windows",
    password: "pw",
    sessions: [{ id: "ses_1", title: "worker-1" }],
  });
  machines.push(machine);
  const registry = new Registry();
  registry.update({
    member: machine.member,
    sessions: [{ id: "ses_1", title: "worker-1" }],
    active: [],
  });
  const log: AdmissionDecisionLog[] = [];
  const hub = startMcpServer({
    port: 0,
    policy,
    admit,
    admissionLog: log,
    callerOf: (params) => ({ sessionID: callerSessionID(params) }),
    context: {
      members: [machine.member],
      port: new OpenCodeAdapter(
        new Map([[machine.member.key, { url: machine.fake.url, password: "pw" }]]),
      ),
      registry,
      limits: new RateLimiter({
        inbound: { max: 20, windowMs: 1000 },
        perPair: { max: 20, windowMs: 1000 },
      }),
    },
  });
  hubs.push(hub);
  return { hub, machine, log };
}

describe("admission at the face ", () => {
  const locked: AdmissionPolicy = {
    mode: "allowlist",
    password: "required",
    joinPassword: "join-secret",
    allow: ["127.0.0.1"],
  };

  test("a denied request gets HTTP 401 and no fake is touched", async () => {
    const { hub, machine, log } = await setup(locked);
    // wrong token
    const wrong = await rpc(hub.port, "tools/call", { name: "cluster_servers", arguments: {} }, 1, {
      CLUSTER_TOKEN: "wrong",
    });
    expect(wrong.status).toBe(401);
    expect((wrong.body as { error?: string }).error).toBe("admission denied");
    // missing token
    const missing = await rpc(hub.port, "tools/list");
    expect(missing.status).toBe(401);
    // nothing reached the member
    expect(machine.fake.requests).toHaveLength(0);
    // both decisions are logged
    expect(log).toHaveLength(2);
    expect(log[0]?.allowed).toBe(false);
    expect(log[0]?.ip).toBe("127.0.0.1");
    expect(log[1]?.allowed).toBe(false);
    expect((log[1]?.reason ?? "").toLowerCase()).toContain("no cluster_token");
  });

  test("with the right token the request passes and the tool runs", async () => {
    const { hub, machine, log } = await setup(locked);
    const response = await rpc(
      hub.port,
      "tools/call",
      { name: "cluster_servers", arguments: {} },
      2,
      {
        CLUSTER_TOKEN: "join-secret",
      },
    );
    expect(response.status).toBe(200);
    expect(resultText(response.body)).toContain("192.168.1.20:4096");
    expect(machine.fake.requests.length).toBeGreaterThan(0);
    expect(log).toHaveLength(1);
    expect(log[0]?.allowed).toBe(true);
  });

  test("an unlisted machine is denied even with the right token", async () => {
    const { hub, machine, log } = await setup({
      mode: "allowlist",
      password: "none",
      allow: ["10.9.9.9"],
    });
    const response = await rpc(
      hub.port,
      "tools/call",
      { name: "cluster_servers", arguments: {} },
      3,
    );
    expect(response.status).toBe(401);
    expect(machine.fake.requests).toHaveLength(0);
    expect(log[0]?.reason).toContain("not allowlisted");
  });

  test("with password none no header is needed", async () => {
    const { hub, machine } = await setup({ mode: "open", password: "none" });
    const response = await rpc(hub.port, "tools/list");
    expect(response.status).toBe(200);
    expect(machine.fake.requests).toHaveLength(0); // tools/list reads no member
    const call = await rpc(hub.port, "tools/call", { name: "cluster_servers", arguments: {} }, 4);
    expect(call.status).toBe(200);
    expect(machine.fake.requests.length).toBeGreaterThan(0);
  });

  test("ignored IPs are denied and the reason is logged", async () => {
    const { hub, log } = await setup({
      mode: "open",
      password: "none",
      ignore: ["127.0.0.1"],
    });
    const response = await rpc(hub.port, "tools/list");
    expect(response.status).toBe(401);
    expect(log[0]?.allowed).toBe(false);
    expect(log[0]?.reason).toContain("ignored");
  });

  test("per-member tokens work at the face (X6)", async () => {
    const { hub, machine, log } = await setup({
      mode: "allowlist",
      password: "none",
      allow: [{ ip: "127.0.0.1", token: "tok-local" }],
    });
    const denied = await rpc(hub.port, "tools/list");
    expect(denied.status).toBe(401);
    const allowed = await rpc(
      hub.port,
      "tools/call",
      { name: "cluster_servers", arguments: {} },
      5,
      {
        CLUSTER_TOKEN: "tok-local",
      },
    );
    expect(allowed.status).toBe(200);
    expect(machine.fake.requests.length).toBeGreaterThan(0);
    expect(
      log.every((entry) => typeof entry.ip === "string" && typeof entry.allowed === "boolean"),
    ).toBe(true);
  });
});
