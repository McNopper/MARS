// Caller identity through the MCP face, ported from the superseded
// an earlier implementation's identity tests: the session ID a
// client sends in params._meta["ai.opencode/sessionID"] must drive the tools
// end to end — whoami resolves it to an address, queue stamps it as the
// envelope sender, and an unknown ID is refused. Oracle: the M0 probe facts;
// docs/DESIGN.md §7, §9.
import { afterEach, describe, expect, test } from "bun:test";
import { startMcpServer, type McpServerHandle } from "../src/core/mcp.ts";
import { admit } from "../src/core/admission.ts";
import { RateLimiter } from "../src/core/limits.ts";
import { Registry } from "../src/core/registry.ts";
import { OpenCodeAdapter } from "../src/harness/opencode/adapter.ts";
import { opencodeCallerOf } from "../src/local/hub.ts";
import { startMachine, type Machine } from "./fake-opencode.ts";
import { addressName, addressOf } from "./addresses.ts";
import { resultIsError, resultText, rpc } from "./mcp-client.ts";

const KEY = "127.0.0.1:4096";
const ORCHESTRATOR = addressOf(KEY, "orchestrator", "ses_caller");

const machines: Machine[] = [];
const hubs: McpServerHandle[] = [];

afterEach(async () => {
  while (hubs.length > 0) await (hubs.pop() as McpServerHandle).stop(true);
  while (machines.length > 0) await (machines.pop() as Machine).fake.stop();
});

/** A face wired exactly as the composition roots wire it, over one fake machine. */
async function setup(): Promise<{ hub: McpServerHandle; machine: Machine }> {
  const machine = await startMachine({
    key: KEY,
    platform: "windows",
    label: "build-server",
    password: "pw",
    sessions: [
      { id: "ses_caller", title: "orchestrator", agent: "coder" },
      { id: "ses_worker", title: "worker-1", agent: "coder" },
    ],
    activeIDs: ["ses_caller"],
  });
  machines.push(machine);
  const registry = new Registry();
  registry.update({
    member: machine.member,
    sessions: machine.fake.sessionsState(),
    active: [{ id: "ses_caller" }],
  });
  const hub = startMcpServer({
    port: 0,
    policy: { mode: "open", password: "none" },
    admit,
    callerOf: opencodeCallerOf,
    context: {
      members: [machine.member],
      port: new OpenCodeAdapter(new Map([[KEY, { url: machine.fake.url, password: "pw" }]])),
      registry,
      limits: new RateLimiter({
        inbound: { max: 100, windowMs: 1000 },
        perPair: { max: 100, windowMs: 1000 },
      }),
    },
  });
  hubs.push(hub);
  return { hub, machine };
}

/** A tools/call straight through the face, like OpenCode 2.4.3 sends it. */
async function callThroughFace(
  hub: McpServerHandle,
  name: string,
  args: Record<string, unknown>,
  metaSessionID: string | null,
): Promise<{ isError?: boolean; text: string }> {
  const params: Record<string, unknown> = { name, arguments: args };
  if (metaSessionID !== null) {
    params["_meta"] = { "ai.opencode/sessionID": metaSessionID };
  }
  const response = await rpc(hub.port, "tools/call", params);
  expect(response.status).toBe(200);
  return { isError: resultIsError(response.body), text: resultText(response.body) };
}

describe("caller identity through the MCP face (ported from an earlier implementation)", () => {
  test("cluster_whoami returns the calling session's hub-stamped address", async () => {
    const { hub } = await setup();
    const result = await callThroughFace(hub, "cluster_whoami", {}, "ses_caller");
    expect(result.isError).toBeFalsy();
    expect(result.text).toContain(`address: ${ORCHESTRATOR}`);
    expect(result.text).toContain("sessionID: ses_caller");
    expect(result.text).toContain("agent: coder");
  });

  test("cluster_queue stamps that same session ID as the envelope sender", async () => {
    const { hub, machine } = await setup();
    const result = await callThroughFace(
      hub,
      "cluster_queue",
      { to: addressOf(KEY, "worker-1", "ses_worker"), text: "hello from the face" },
      "ses_caller",
    );
    expect(result.isError).toBeFalsy();
    const prompts = machine.fake.requests.filter((r) => r.path.endsWith("/prompt"));
    expect(prompts).toHaveLength(1);
    const body = prompts[0]?.body as {
      text: string;
      metadata: { from: string; fromSessionID: string };
    };
    expect(body.metadata.from).toBe(ORCHESTRATOR);
    expect(body.metadata.fromSessionID).toBe("ses_caller");
    expect(body.text.split("\n")[0]).toBe(
      `[cluster instruction from ${addressName("orchestrator", "ses_caller")} @ build-server (${KEY})]`,
    );
  });

  test("an unknown session ID in _meta is refused and nothing is sent", async () => {
    const { hub, machine } = await setup();
    const result = await callThroughFace(
      hub,
      "cluster_queue",
      { to: addressOf(KEY, "worker-1", "ses_worker"), text: "hi" },
      "ses_ghost",
    );
    expect(result.isError).toBe(true);
    expect(result.text).toContain("ses_ghost");
    expect(machine.fake.requests.filter((r) => r.method === "POST")).toHaveLength(0);
  });

  test("whoami with an unknown session ID is refused as well", async () => {
    const { hub } = await setup();
    const result = await callThroughFace(hub, "cluster_whoami", {}, "ses_ghost");
    expect(result.isError).toBe(true);
    expect(result.text).toContain("ses_ghost");
  });
});
