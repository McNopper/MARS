import { afterEach, describe, expect, test } from "bun:test";
import { startMcpServer, type McpServerHandle } from "../src/core/mcp.ts";
import { admit } from "../src/core/admission.ts";
import { RateLimiter } from "../src/core/limits.ts";
import { Registry } from "../src/core/registry.ts";
import { listSessions } from "../src/harness/opencode/client.ts";
import { OpenCodeAdapter } from "../src/harness/opencode/adapter.ts";
import { callerSessionID } from "../src/harness/opencode/identity.ts";
import { startMachine, type Machine } from "./fake-opencode.ts";
import { resultIsError, resultText, rpc } from "./mcp-client.ts";
import { addressName, addressOf } from "./addresses.ts";

const BUILD = "192.168.1.20:4096";
const LAPTOP = "192.168.1.21:4096";
const ORCH = addressOf(BUILD, "orchestrator", "ses_orch");
const WORKER = addressOf(BUILD, "worker-1", "ses_worker");
const REVIEWER = addressOf(LAPTOP, "reviewer", "ses_remote");

const machines: Machine[] = [];
const hubs: McpServerHandle[] = [];

afterEach(async () => {
  while (hubs.length > 0) await (hubs.pop() as McpServerHandle).stop(true);
  while (machines.length > 0) await (machines.pop() as Machine).fake.stop();
});

/** Two simulated machines with canonical keys, reached through loopback URLs. */
async function setupTwoMachines(): Promise<{
  hub: McpServerHandle;
  build: Machine;
  laptop: Machine;
}> {
  const build = await startMachine({
    key: "192.168.1.20:4096",
    platform: "windows",
    label: "build-server",
    password: "pw-build",
    sessions: [
      { id: "ses_orch", title: "orchestrator", agent: "coder" },
      { id: "ses_worker", title: "worker-1", agent: "coder" },
    ],
    activeIDs: ["ses_orch"],
  });
  const laptop = await startMachine({
    key: "192.168.1.21:4096",
    platform: "wsl",
    label: "laptop",
    password: "pw-laptop",
    sessions: [{ id: "ses_remote", title: "reviewer", agent: "reviewer" }],
    generateText: "the report has three sections",
  });
  machines.push(build, laptop);

  // Discovery join: poll each member and refresh the hub registry.
  const registry = new Registry();
  for (const machine of [build, laptop]) {
    const sessions = await listSessions(machine.member);
    registry.update({ member: machine.member, sessions, active: [] });
  }

  const hub = startMcpServer({
    port: 0,
    policy: { mode: "open", password: "none" },
    admit,
    callerOf: (params) => ({ sessionID: callerSessionID(params) }),
    context: {
      members: [build.member, laptop.member],
      port: new OpenCodeAdapter(
        new Map([
          [build.member.key, { url: build.fake.url, password: "pw-build" }],
          [laptop.member.key, { url: laptop.fake.url, password: "pw-laptop" }],
        ]),
      ),
      registry,
      limits: new RateLimiter({
        inbound: { max: 50, windowMs: 60_000 },
        perPair: { max: 50, windowMs: 60_000 },
      }),
    },
  });
  hubs.push(hub);
  return { hub, build, laptop };
}

describe("fleet discovery across machines ", () => {
  test("cluster_servers shows both machines with labels", async () => {
    const { hub } = await setupTwoMachines();
    const response = await rpc(hub.port, "tools/call", {
      name: "cluster_servers",
      arguments: {},
      _meta: { "ai.opencode/sessionID": "ses_orch" },
    });
    expect(resultIsError(response.body)).toBe(false);
    const text = resultText(response.body);
    expect(text).toContain("192.168.1.20:4096 (build-server)");
    expect(text).toContain("192.168.1.21:4096 (laptop)");
    expect(text).toContain("ok");
  });

  test("cluster_sessions shows the fleet grouped by machine with labels", async () => {
    const { hub } = await setupTwoMachines();
    const response = await rpc(hub.port, "tools/call", {
      name: "cluster_sessions",
      arguments: {},
      _meta: { "ai.opencode/sessionID": "ses_orch" },
    });
    const text = resultText(response.body);
    expect(text.indexOf("192.168.1.20:4096 (build-server)")).toBeGreaterThanOrEqual(0);
    expect(text.indexOf("192.168.1.20:4096 (build-server)")).toBeLessThan(
      text.indexOf("192.168.1.21:4096 (laptop)"),
    );
    expect(text).toContain(ORCH);
    expect(text).toContain(WORKER);
    expect(text).toContain(`${REVIEWER} platform=wsl agent=reviewer`);
  });

  test("cluster_whoami resolves the caller on its machine", async () => {
    const { hub } = await setupTwoMachines();
    const response = await rpc(hub.port, "tools/call", {
      name: "cluster_whoami",
      arguments: {},
      _meta: { "ai.opencode/sessionID": "ses_remote" },
    });
    const text = resultText(response.body);
    expect(text).toContain(`address: ${REVIEWER}`);
    expect(text).toContain("server: 192.168.1.21:4096 (laptop)");
    expect(text).toContain("sessionID: ses_remote");
  });
});

describe("messaging across machines ", () => {
  test("cluster_steer from the build-server to the laptop delivers with the canonical address", async () => {
    const { hub, build, laptop } = await setupTwoMachines();
    const response = await rpc(hub.port, "tools/call", {
      name: "cluster_steer",
      arguments: { to: REVIEWER, text: "review PR 42 now" },
      _meta: { "ai.opencode/sessionID": "ses_orch" },
    });
    expect(resultIsError(response.body)).toBe(false);

    // exactly one prompt on the TARGET machine, none on the sender's machine
    const laptopPosts = laptop.fake.requests.filter(
      (r) => r.method === "POST" && r.path === "/api/session/ses_remote/prompt",
    );
    expect(laptopPosts).toHaveLength(1);
    expect((laptopPosts[0]?.body as Record<string, unknown>).delivery).toBe("steer");
    const buildPosts = build.fake.requests.filter((r) => r.method === "POST");
    expect(buildPosts).toHaveLength(0);

    // receipt carries the canonical address and message ID
    const receipt = resultText(response.body);
    expect(receipt).toContain(`steered to ${REVIEWER}`);
    expect(receipt).toContain("messageID=");
    // envelope metadata stamps the sender's canonical address on the other machine
    const meta = (laptopPosts[0]?.body as Record<string, unknown>).metadata as Record<
      string,
      unknown
    >;
    expect(meta.from).toBe(ORCH);
    expect(meta.fromSessionID).toBe("ses_orch");
    const text = String((laptopPosts[0]?.body as Record<string, unknown>).text);
    // the header names the sender by its address name; the next line says what the message is
    expect(text.split("\n")[0]).toBe(
      `[cluster instruction from ${addressName("orchestrator", "ses_orch")} @ build-server (${BUILD})]`,
    );
    expect(text.split("\n")[1]).toContain("never consent");
    expect(text.split("\n")[1]).toContain(`reply with cluster_queue to ${ORCH}`);
  });

  test("cluster_queue crosses machines with delivery=queue", async () => {
    const { hub, laptop } = await setupTwoMachines();
    const response = await rpc(hub.port, "tools/call", {
      name: "cluster_queue",
      arguments: { to: REVIEWER, text: "when idle, review PR 42", kind: "fyi" },
      _meta: { "ai.opencode/sessionID": "ses_orch" },
    });
    expect(resultIsError(response.body)).toBe(false);
    const posts = laptop.fake.requests.filter((r) => r.path === "/api/session/ses_remote/prompt");
    expect(posts).toHaveLength(1);
    expect((posts[0]?.body as Record<string, unknown>).delivery).toBe("queue");
    expect(resultText(response.body)).toContain(`queued to ${REVIEWER}`);
  });

  test("cluster_btw answers from the other machine without waking the target", async () => {
    const { hub, build, laptop } = await setupTwoMachines();
    const response = await rpc(hub.port, "tools/call", {
      name: "cluster_btw",
      arguments: { question: "how many sections does the report have?", to: REVIEWER },
      _meta: { "ai.opencode/sessionID": "ses_orch" },
    });
    expect(resultIsError(response.body)).toBe(false);
    expect(resultText(response.body).startsWith("the report has three sections")).toBe(true);
    expect(laptop.fake.requests.filter((r) => r.path.endsWith("/generate"))).toHaveLength(1);
    expect(build.fake.requests.filter((r) => r.method === "POST")).toHaveLength(0);
    // no prompt on the laptop — the target never woke
    expect(laptop.fake.requests.filter((r) => r.path.endsWith("/prompt"))).toHaveLength(0);
  });

  test("a reply back across machines targets the orchestrator's canonical address", async () => {
    const { hub, build, laptop } = await setupTwoMachines();
    // the reviewer (on the laptop) queues a report back to the build-server
    const response = await rpc(hub.port, "tools/call", {
      name: "cluster_queue",
      arguments: { to: ORCH, text: "PR 42: approved", kind: "report" },
      _meta: { "ai.opencode/sessionID": "ses_remote" },
    });
    expect(resultIsError(response.body)).toBe(false);
    const posts = build.fake.requests.filter((r) => r.path === "/api/session/ses_orch/prompt");
    expect(posts).toHaveLength(1);
    expect((posts[0]?.body as Record<string, unknown>).delivery).toBe("queue");
    const meta = (posts[0]?.body as Record<string, unknown>).metadata as Record<string, unknown>;
    expect(meta.from).toBe(REVIEWER);
    expect(resultText(response.body)).toContain(`queued to ${ORCH}`);
    expect(laptop.fake.requests.filter((r) => r.method === "POST")).toHaveLength(0);
    void laptop;
  });
});
