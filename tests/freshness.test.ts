// Discovery freshness. The fleet in the registry is also refreshed by a
// background poll; these tests pin that no tool has to wait for that poll.
// The hub is started with the poll interval far out, so the timer can never be
// what discovers the new sessions: only the tools' own refresh can.
import { afterEach, describe, expect, test } from "bun:test";
import { loadConfig } from "../src/core/config.ts";
import { startClusterHub, type HubHandle } from "../src/cluster/hub.ts";
import { startMachine, type Machine } from "./fake-opencode.ts";
import { resultIsError, resultText, rpc } from "./mcp-client.ts";
import { addressOf } from "./addresses.ts";

const KEY = "192.168.1.20:4096";
const handles: HubHandle[] = [];
const machines: Machine[] = [];

afterEach(async () => {
  while (handles.length > 0) await (handles.pop() as HubHandle).stop();
  while (machines.length > 0) await (machines.pop() as Machine).fake.stop();
});

/** A real hub over one fake machine that knows a single session so far. */
async function startHub(
  options: { generateText?: string; hangSessionsMs?: number } = {},
): Promise<{ hub: HubHandle; machine: Machine }> {
  const machine = await startMachine({
    key: KEY,
    platform: "windows",
    sessions: [{ id: "ses_old", title: "orchestrator" }],
    generateText: options.generateText,
    hangSessionsMs: options.hangSessionsMs,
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
  handles.push(hub);
  return { hub, machine };
}

/** One tools/call through the hub's MCP face, optionally as a given caller session. */
function call(hub: HubHandle, name: string, args: Record<string, unknown>, caller?: string) {
  const params: Record<string, unknown> = { name, arguments: args };
  if (caller !== undefined) params._meta = { "ai.opencode/sessionID": caller };
  return rpc(hub.server.port, "tools/call", params);
}

describe("the poll timer never queues a refresh behind a slow member", () => {
  test("a tick that arrives during a refresh is dropped; one that arrives after it runs", async () => {
    // Before: every tick of a slow member queued another refresh, and all of
    // them ran back to back the moment it answered.
    const { hub, machine } = await startHub({ hangSessionsMs: 150 });
    const listCalls = () =>
      machine.fake.requests.filter((r) => r.path === "/api/session?limit=200&order=asc").length;
    const atStart = listCalls(); // the start-up refresh
    const slow = hub.poll(); // a refresh the member takes 150 ms to answer
    const during = listCalls();
    await Promise.all([hub.poll(), hub.poll(), hub.poll()]);
    expect(listCalls()).toBe(during); // nothing started while one was running
    await slow;
    expect(listCalls()).toBe(atStart + 1);
    await hub.poll(); // a tick after it answered refreshes again
    expect(listCalls()).toBe(atStart + 2);
  });
});

describe("discovery freshness: a session created after the last poll", () => {
  test("cluster_whoami finds a new caller without waiting for the poll", async () => {
    const { hub, machine } = await startHub();
    machine.fake.setSessions([
      { id: "ses_old", title: "orchestrator" },
      { id: "ses_new", title: "fresh-lane" },
    ]);
    const response = await call(hub, "cluster_whoami", {}, "ses_new");
    expect(resultIsError(response.body)).toBe(false);
    expect(resultText(response.body)).toContain(addressOf(KEY, "fresh-lane", "ses_new"));
  });

  test("a new target can be queued to, and exactly one prompt reaches it", async () => {
    const { hub, machine } = await startHub();
    machine.fake.setSessions([
      { id: "ses_old", title: "orchestrator" },
      { id: "ses_new", title: "fresh-lane" },
    ]);
    const response = await call(
      hub,
      "cluster_queue",
      { to: addressOf(KEY, "fresh-lane", "ses_new"), text: "hello" },
      "ses_old",
    );
    expect(resultIsError(response.body)).toBe(false);
    const prompts = machine.fake.requests.filter(
      (r) => r.method === "POST" && r.path === "/api/session/ses_new/prompt",
    );
    expect(prompts).toHaveLength(1);
  });

  test("cluster_sessions lists a new session", async () => {
    const { hub, machine } = await startHub();
    machine.fake.setSessions([
      { id: "ses_old", title: "orchestrator" },
      { id: "ses_later", title: "late-lane" },
    ]);
    const response = await call(hub, "cluster_sessions", {});
    expect(resultText(response.body)).toContain(addressOf(KEY, "late-lane", "ses_later"));
  });

  test("a new session is a valid source for cluster_btw", async () => {
    const { hub, machine } = await startHub({ generateText: "from the new session" });
    machine.fake.setSessions([
      { id: "ses_old", title: "orchestrator" },
      { id: "ses_new", title: "fresh-lane" },
    ]);
    const response = await call(
      hub,
      "cluster_btw",
      { to: addressOf(KEY, "fresh-lane", "ses_new"), question: "what?" },
      "ses_old",
    );
    expect(resultIsError(response.body)).toBe(false);
    expect(resultText(response.body)).toContain("from the new session");
  });

  test("an unknown caller still fails, and says that a fresh discovery was tried", async () => {
    const { hub } = await startHub();
    const response = await call(hub, "cluster_whoami", {}, "ses_nope");
    expect(resultIsError(response.body)).toBe(true);
    expect(resultText(response.body)).toContain("even after a fresh discovery");
  });
});
