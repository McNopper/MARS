// A session carries its own cluster name (docs/DESIGN.md §7, "Address names").
// The hub binds a name once, records it in the session's metadata, and reads it
// back on any later sighting, so a rename and a hub restart change nothing.
import { afterEach, describe, expect, test } from "bun:test";
import { Registry, type NameWrite } from "../src/core/registry.ts";
import { recordNames } from "../src/core/names.ts";
import { addressName, nameSuffix } from "../src/core/address.ts";
import { loadConfig } from "../src/core/config.ts";
import { startClusterHub, type HubHandle } from "../src/cluster/hub.ts";
import { createFakePort, type FakePortMachine } from "./fake-port.ts";
import { startMachine, type Machine } from "./fake-opencode.ts";
import { resultText, rpc } from "./mcp-client.ts";

const KEY = "192.168.1.20:4096";
const DIRECTORY = { directory: "C:\\repos\\mars" };

const hubs: HubHandle[] = [];
const machines: Machine[] = [];

afterEach(async () => {
  while (hubs.length > 0) await (hubs.pop() as HubHandle).stop();
  while (machines.length > 0) await (machines.pop() as Machine).fake.stop();
});

function oneSession(session: Record<string, unknown>) {
  const { machine } = createFakePort();
  const m = machine(KEY, { platform: "windows", sessions: [session as never] });
  const registry = new Registry();
  registry.update({ member: m.member, sessions: m.fake.sessionsState(), active: [] });
  return { registry, member: m.member };
}

const writesOf = (registry: Registry, member: ReturnType<typeof oneSession>["member"]) =>
  registry.pendingNameWrites(member);

describe("a session that carries its own name", () => {
  test("is listed under it, whatever its title says now, and nothing is written", () => {
    const carried = addressName("alpha", "ses_a");
    const { registry, member } = oneSession({
      id: "ses_a",
      title: "renamed since",
      location: DIRECTORY,
      metadata: { mars: { name: carried } },
    });
    expect(registry.findBySessionID("ses_a")?.name).toBe(carried);
    expect(writesOf(registry, member)).toEqual([]);
  });

  test("is honored only as a well-formed name with the session's own suffix", () => {
    // Any client of a member's API can write this field: a session may carry
    // its own name, never another one's.
    const foreign = addressName("alpha", "ses_other");
    const own = nameSuffix("ses_a", 4);
    for (const name of [foreign, `alpha-${own}x`, `Alpha ${own}`, "alpha", ""]) {
      const { registry } = oneSession({
        id: "ses_a",
        title: "beta",
        location: DIRECTORY,
        metadata: { mars: { name } },
      });
      expect(registry.findBySessionID("ses_a")?.name).toBe(addressName("beta", "ses_a"));
    }
  });
});

describe("a name bound just now is recorded on its session", () => {
  test("with the whole metadata merged in, since the API replaces the object", () => {
    const { registry, member } = oneSession({
      id: "ses_a",
      title: "alpha",
      location: DIRECTORY,
      metadata: { keep: "me", mars: { edge: "recorded by the hub" } },
    });
    const writes = writesOf(registry, member);
    expect(writes).toHaveLength(1);
    const write = writes[0] as NameWrite;
    expect(write.sessionID).toBe("ses_a");
    expect(write.metadata).toEqual({
      keep: "me",
      mars: { edge: "recorded by the hub", name: addressName("alpha", "ses_a") },
    });
    expect(write.finalAttempt).toBe(false);
    // once the write lands, the name is settled
    registry.nameWritten(KEY, "ses_a", true);
    expect(writesOf(registry, member)).toEqual([]);
  });

  test("not for a session outside the scope, and not before a title exists", () => {
    const { machine } = createFakePort();
    const m = machine(KEY, {
      platform: "windows",
      sessions: [
        { id: "ses_in", title: "inside", location: DIRECTORY },
        { id: "ses_out", title: "outside", location: { directory: "D:\\elsewhere" } },
        { id: "ses_none", location: DIRECTORY },
      ],
    });
    const registry = new Registry();
    registry.update({ member: m.member, sessions: m.fake.sessionsState(), active: [] });
    const writes = registry.pendingNameWrites(m.member);
    expect(writes.map((w) => w.sessionID)).toEqual(["ses_in"]);
  });

  test("a write that fails is tried three times in all, then the name stays in memory", () => {
    const { registry, member } = oneSession({ id: "ses_a", title: "alpha", location: DIRECTORY });
    const seen: boolean[] = [];
    for (let round = 0; round < 6; round++) {
      for (const write of writesOf(registry, member)) seen.push(write.finalAttempt);
    }
    expect(seen).toEqual([false, false, true]);
    expect(registry.findBySessionID("ses_a")?.name).toBe(addressName("alpha", "ses_a"));
  });
});

describe("recordNames over a port", () => {
  function setup(fault: Record<string, never> | { metadataFault: "fail" }) {
    const { port, machine } = createFakePort();
    const m = machine(KEY, {
      platform: "windows",
      sessions: [
        { id: "ses_a", title: "alpha", location: DIRECTORY, metadata: { mars: { other: 1 } } },
      ],
      ...fault,
    });
    const registry = new Registry();
    const refresh = async () => {
      registry.update({ member: m.member, sessions: m.fake.sessionsState(), active: [] });
      await recordNames(port, registry, m.member);
    };
    return { port, m, registry, refresh };
  }

  const patches = (m: FakePortMachine) =>
    m.fake.requests.filter((r) => r.method === "PATCH" && r.path === "/api/session/ses_a");

  test("writes the merged metadata once, and the next refresh finds it carried", async () => {
    const { m, registry, refresh } = setup({});
    await refresh();
    expect(patches(m)).toHaveLength(1);
    expect(patches(m)[0]?.body).toEqual({
      metadata: { mars: { other: 1, name: addressName("alpha", "ses_a") } },
    });
    expect(m.fake.sessionsState()[0]?.metadata).toEqual({
      mars: { other: 1, name: addressName("alpha", "ses_a") },
    });
    await refresh();
    expect(patches(m)).toHaveLength(1); // settled: nothing more to write
    expect(registry.findBySessionID("ses_a")?.name).toBe(addressName("alpha", "ses_a"));
  });

  test("after a rename and a hub restart, the address is the one that was bound", async () => {
    const { m, refresh } = setup({});
    await refresh();
    const recorded = m.fake.sessionsState()[0]?.metadata;
    // the session is renamed in the TUI, then the hub restarts: a new registry
    m.fake.setSessions([
      { id: "ses_a", title: "renamed since", location: DIRECTORY, metadata: recorded },
    ]);
    const restarted = new Registry();
    restarted.update({ member: m.member, sessions: m.fake.sessionsState(), active: [] });
    expect(restarted.findBySessionID("ses_a")?.name).toBe(addressName("alpha", "ses_a"));
    expect(restarted.findBySessionID("ses_a")?.title).toBe("renamed since");
    expect(restarted.pendingNameWrites(m.member)).toEqual([]);
  });

  test("a member that refuses the write is told about it once, after the last try", async () => {
    const { m, registry, refresh } = setup({ metadataFault: "fail" });
    const logged: string[] = [];
    const original = console.error;
    console.error = (line: string) => {
      logged.push(line);
    };
    try {
      for (let round = 0; round < 5; round++) await refresh();
    } finally {
      console.error = original;
    }
    expect(patches(m)).toHaveLength(3);
    expect(logged).toHaveLength(1);
    expect(logged[0]).toContain(`could not be recorded on it`);
    expect(logged[0]).toContain(addressName("alpha", "ses_a"));
    // the name still works, for as long as this hub runs
    expect(registry.findBySessionID("ses_a")?.name).toBe(addressName("alpha", "ses_a"));
  });
});

describe("the hub over a real adapter", () => {
  test("records the name on the session at start-up, and a restarted hub reads it back", async () => {
    const machine = await startMachine({
      key: KEY,
      platform: "windows",
      sessions: [{ id: "ses_old", title: "orchestrator", location: DIRECTORY }],
    });
    machines.push(machine);
    const config = loadConfig(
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
    );
    const first = await startClusterHub(config, () => undefined);
    hubs.push(first);
    const bound = addressName("orchestrator", "ses_old");
    expect(machine.fake.sessionsState()[0]?.metadata).toEqual({ mars: { name: bound } });
    const patch = machine.fake.requests.find((r) => r.method === "PATCH");
    expect(patch?.path).toBe("/api/session/ses_old");
    expect(patch?.body).toEqual({ metadata: { mars: { name: bound } } });

    // renamed in the TUI, then the hub restarts
    machine.fake.setSessions([
      {
        id: "ses_old",
        title: "renamed since",
        location: DIRECTORY,
        metadata: { mars: { name: bound } },
      },
    ]);
    await first.stop();
    hubs.pop();
    const second = await startClusterHub(config, () => undefined);
    hubs.push(second);
    const response = await rpc(second.server.port, "tools/call", {
      name: "cluster_whoami",
      arguments: {},
      _meta: { "ai.opencode/sessionID": "ses_old" },
    });
    expect(resultText(response.body)).toContain(`address: ${KEY}/${bound}`);
    // and nothing was written again
    expect(machine.fake.requests.filter((r) => r.method === "PATCH")).toHaveLength(1);
  });
});
