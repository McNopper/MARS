import { describe, expect, test } from "bun:test";
import { addressName } from "../src/core/address.ts";
import {
  filterFleet,
  Registry,
  type FleetEntry,
  type MemberSnapshot,
} from "../src/core/registry.ts";
import type { Member, Session } from "../src/harness/opencode/client.ts";

function member(key: string, label?: string): Member {
  return { key, url: `http://127.0.0.1:1`, label, platform: "windows", roots: ["C:\\repos"] };
}

function snapshot(
  mem: Member,
  sessions: Array<Partial<Session> & { id: string }>,
  activeIDs: string[] = [],
): MemberSnapshot {
  return {
    member: mem,
    // Every session sits under the member's root unless a test says otherwise.
    sessions: sessions.map((s) => ({
      id: s.id,
      parentID: s.parentID,
      title: s.title,
      agent: s.agent,
      location: s.location ?? { directory: "C:\\repos\\mars" },
    })),
    active: sessions.filter((s) => activeIDs.includes(s.id)).map((s) => ({ id: s.id })),
  };
}

function byAddress(entries: FleetEntry[]): Map<string, FleetEntry> {
  return new Map(entries.map((e) => [e.address, e]));
}

function byID(entries: FleetEntry[]): Map<string, FleetEntry> {
  return new Map(entries.map((e) => [e.sessionID, e]));
}

// The address of a session titled `title` with the given ID (docs/DESIGN.md
// §7, "Address names"): the slug of the title plus a suffix from the ID.
const addressOf = (key: string, title: string | undefined, sessionID: string): string =>
  `${key}/${addressName(title, sessionID)}`;

describe("fleet entries across members ", () => {
  test("address, server key, session ID, agent, and state per entry", () => {
    const a = member("192.168.1.20:4096", "build-server");
    const b = member("192.168.1.21:4096", "laptop");
    const registry = new Registry();
    registry.update(snapshot(a, [{ id: "ses_1", title: "worker-1", agent: "coder" }], ["ses_1"]));
    registry.update(snapshot(b, [{ id: "ses_2", title: "worker-1", agent: "reviewer" }]));

    const entries = registry.fleet();
    expect(entries).toHaveLength(2);
    const fleet = byAddress(entries);
    // The same title on two members: the suffix of the session ID keeps the
    // names apart, and each name lives on its own server.
    const onA = fleet.get(addressOf(a.key, "worker-1", "ses_1"));
    const onB = fleet.get(addressOf(b.key, "worker-1", "ses_2"));
    expect(onA?.serverKey).toBe("192.168.1.20:4096");
    expect(onA?.label).toBe("build-server");
    expect(onA?.sessionID).toBe("ses_1");
    expect(onA?.agent).toBe("coder");
    expect(onA?.state).toBe("running"); // appears in the active list
    expect(onB?.serverKey).toBe("192.168.1.21:4096");
    expect(onB?.sessionID).toBe("ses_2");
    expect(onB?.state).toBe("idle"); // absent from the active list
  });

  test("same-titled sessions on one member get distinct names", () => {
    const a = member("192.168.1.20:4096");
    const registry = new Registry();
    registry.update(
      snapshot(a, [
        { id: "s1", title: "worker" },
        { id: "s2", title: "worker" },
        { id: "s3", title: "worker" },
      ]),
    );
    const names = registry
      .fleet()
      .map((e) => e.name)
      .sort();
    expect(names).toEqual(
      [
        addressName("worker", "s1"),
        addressName("worker", "s2"),
        addressName("worker", "s3"),
      ].sort(),
    );
    expect(new Set(names).size).toBe(3);
  });
});

describe("late-title rule ", () => {
  test("a session with no title gets a placeholder and binds once to its first non-empty title", () => {
    const a = member("192.168.1.20:4096");
    const registry = new Registry();
    // Poll 1: no title yet → placeholder.
    registry.update(snapshot(a, [{ id: "ses_1" }]));
    expect(registry.fleet()[0]?.name).toBe("untitled-05b2");
    // Poll 2: the first non-empty title arrives → bind.
    registry.update(snapshot(a, [{ id: "ses_1", title: "Real Name" }]));
    expect(registry.fleet()[0]?.name).toBe("real-name-05b2");
    // Poll 3: a later title change does NOT rebind.
    registry.update(snapshot(a, [{ id: "ses_1", title: "Renamed Again" }]));
    const entry = registry.fleet()[0] as FleetEntry;
    expect(entry.name).toBe("real-name-05b2");
    expect(entry.title).toBe("Renamed Again"); // live title stays a display field
    expect(entry.bound).toBe(true);
  });

  test("a titled session binds immediately and never rebinds", () => {
    const a = member("192.168.1.20:4096");
    const registry = new Registry();
    registry.update(snapshot(a, [{ id: "ses_1", title: "First" }]));
    registry.update(snapshot(a, [{ id: "ses_1", title: "Second" }]));
    const entry = registry.fleet()[0] as FleetEntry;
    expect(entry.name).toBe(addressName("First", "ses_1"));
    expect(entry.title).toBe("Second");
  });

  test("a session that never gets a title keeps its placeholder name", () => {
    const a = member("192.168.1.20:4096");
    const registry = new Registry();
    registry.update(snapshot(a, [{ id: "ses_1" }]));
    registry.update(snapshot(a, [{ id: "ses_1" }]));
    expect(registry.fleet()[0]?.name).toBe("untitled-05b2");
  });
});

describe("lineage depth across members ", () => {
  test("depth = 1 + depth(parent), parent looked up by session ID across ALL members", () => {
    const a = member("192.168.1.20:4096");
    const b = member("192.168.1.21:4096");
    const registry = new Registry();
    // Grandparent and child on A, the middle parent on B — one global tree.
    registry.update(
      snapshot(a, [
        { id: "root", title: "root" },
        { id: "child", parentID: "mid", title: "child" },
      ]),
    );
    registry.update(snapshot(b, [{ id: "mid", parentID: "root", title: "mid" }]));
    const fleet = byAddress(registry.fleet());
    expect(fleet.get(addressOf(a.key, "root", "root"))?.depth).toBe(0);
    expect(fleet.get(addressOf(b.key, "mid", "mid"))?.depth).toBe(1);
    expect(fleet.get(addressOf(a.key, "child", "child"))?.depth).toBe(2);
  });

  test("a session whose parent is absent sits at depth 0", () => {
    const a = member("192.168.1.20:4096");
    const registry = new Registry();
    registry.update(snapshot(a, [{ id: "orphan", parentID: "deleted" }]));
    expect(registry.fleet()[0]?.depth).toBe(0);
  });
});

describe("filters ", () => {
  function seeded(): FleetEntry[] {
    const a = member("192.168.1.20:4096");
    const b = member("192.168.1.21:4096");
    const registry = new Registry();
    registry.update(
      snapshot(a, [
        { id: "root", title: "root" },
        { id: "child", parentID: "root", title: "child" },
        { id: "grand", parentID: "child", title: "grand" },
      ]),
    );
    registry.update(snapshot(b, [{ id: "mid", parentID: "root", title: "mid" }]));
    return registry.fleet();
  }

  test("level keeps entries up to that depth; omitted keeps everything", () => {
    const entries = seeded();
    expect(filterFleet(entries, { level: 0 }).map((e) => e.sessionID)).toEqual(["root"]);
    // Level 1 = roots + direct children (root, child, mid); grand (depth 2) drops out.
    expect(
      filterFleet(entries, { level: 1 })
        .map((e) => e.sessionID)
        .sort(),
    ).toEqual(["child", "mid", "root"]);
    expect(filterFleet(entries, {})).toHaveLength(4);
  });

  test("parent keeps one session's direct children only", () => {
    const entries = seeded();
    const ids = byID(entries);
    const root = ids.get("root") as FleetEntry;
    const children = filterFleet(entries, { parent: root.address });
    expect(children.map((e) => e.sessionID).sort()).toEqual(["child", "mid"]);
    // The children carry the canonical addresses of their own servers.
    expect(children.map((e) => e.address).sort()).toEqual([
      addressOf("192.168.1.20:4096", "child", "child"),
      addressOf("192.168.1.21:4096", "mid", "mid"),
    ]);
    expect(filterFleet(entries, { parent: (ids.get("grand") as FleetEntry).address })).toHaveLength(
      0,
    );
    expect(filterFleet(entries, { parent: "192.168.1.20:4096/unknown" })).toHaveLength(0);
  });

  test("level and parent compose", () => {
    const entries = seeded();
    const root = byID(entries).get("root") as FleetEntry;
    const filtered = filterFleet(entries, { level: 2, parent: root.address });
    expect(filtered.map((e) => e.sessionID).sort()).toEqual(["child", "mid"]);
  });
});

describe("resolution ", () => {
  test("resolve maps IP:PORT/name → fleet entry; unknown address resolves null", () => {
    const a = member("192.168.1.20:4096");
    const registry = new Registry();
    registry.update(snapshot(a, [{ id: "ses_1", title: "worker-1" }]));
    const resolved = registry.resolve(addressOf(a.key, "worker-1", "ses_1"));
    expect(resolved?.sessionID).toBe("ses_1");
    expect(registry.resolve("192.168.1.20:4096/nobody")).toBeNull();
    expect(registry.resolve("192.168.1.99:4096/" + addressName("worker-1", "ses_1"))).toBeNull();
    // An address outside the name grammar is not an address at all.
    expect(registry.resolve("192.168.1.20:4096/worker 1")).toBeNull();
  });

  test("findBySessionID finds across members", () => {
    const b = member("192.168.1.21:4096");
    const registry = new Registry();
    registry.update(snapshot(b, [{ id: "ses_b", title: "on-b" }]));
    expect(registry.findBySessionID("ses_b")?.serverKey).toBe("192.168.1.21:4096");
    expect(registry.findBySessionID("ses_none")).toBeNull();
  });
});
