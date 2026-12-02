// Address names (docs/DESIGN.md §7, "Address names"; R15). Verified need: a
// real fork is titled "name (fork #1)", which made its address contain spaces.
//
// The pinned values below are computed once and then frozen: a name must not
// drift, because other sessions keep addresses in their context.
import { describe, expect, test } from "bun:test";
import {
  addressName,
  NAME_PATTERN,
  nameSuffix,
  parseAddress,
  slugify,
} from "../src/core/address.ts";
import { Registry, type FleetEntry, type MemberSnapshot } from "../src/core/registry.ts";
import type { Member, Session } from "../src/harness/opencode/client.ts";

const KEY = "192.168.1.20:4096";

function member(key = KEY): Member {
  return { key, url: "http://127.0.0.1:1", platform: "windows", roots: ["C:\\repos"] };
}

function snapshot(mem: Member, sessions: Array<Partial<Session> & { id: string }>): MemberSnapshot {
  return {
    member: mem,
    sessions: sessions.map((s) => ({
      id: s.id,
      parentID: s.parentID,
      title: s.title,
      agent: s.agent,
      location: s.location ?? { directory: "C:\\repos\\mars" },
    })),
    active: [],
  };
}

const byID = (entries: FleetEntry[]) => new Map(entries.map((e) => [e.sessionID, e]));

describe("the name of an address", () => {
  test("pinned values: slug of the title plus four hex digits of the session ID's hash", () => {
    expect(addressName("Mslug champion lane", "ses_abc")).toBe("mslug-champion-lane-0828");
    expect(addressName("worker-1", "ses_1")).toBe("worker-1-05b2");
    expect(addressName(undefined, "ses_1")).toBe("untitled-05b2");
    expect(addressName("worker", "ses_1", 8)).toBe("worker-05b21ad9");
  });

  test("a real fork title becomes an address without spaces", () => {
    const fork = addressName("worker (fork #1)", "ses_fork");
    expect(fork).toBe("worker-fork-1-f119");
    expect(parseAddress(`${KEY}/${fork}`)).toEqual({ ip: "192.168.1.20", port: 4096, name: fork });
  });

  test("every title yields a name inside the grammar, ending in the suffix", () => {
    const titles = [
      "Mslug champion lane",
      "worker (fork #1)",
      "Release notes",
      "Grüße",
      "日本語のタイトル",
      "fix: bug #123 — login 🔥",
      "  ",
      "",
      "!!!",
      "A".repeat(500),
      "a-title-that-is-exactly-thirty-two-chars",
      "under_score and CAPS and 42",
    ];
    for (const title of titles) {
      const name = addressName(title, "ses_x");
      expect(NAME_PATTERN.test(name)).toBe(true);
      expect(name.endsWith("-" + nameSuffix("ses_x"))).toBe(true);
      expect(parseAddress(`${KEY}/${name}`)).not.toBeNull();
    }
  });

  test("a long title is cut at a word boundary, never mid-word", () => {
    // "…-the-user…" → the cut lands after "the", the last whole word in 32 characters.
    expect(slugify("Fix the login flow where the user gets locked out after three tries")).toBe(
      "fix-the-login-flow-where-the",
    );
    // A word longer than 32 characters is kept only when it is the whole title.
    expect(slugify("a".repeat(32))).toBe("a".repeat(32));
    expect(slugify("a".repeat(33))).toBe("a".repeat(32));
    expect(slugify("ab-".repeat(40))).toBe("ab-ab-ab-ab-ab-ab-ab-ab-ab-ab");
  });

  test("a title with nothing usable becomes session", () => {
    expect(addressName("!!!", "ses_sym")).toBe("session-e28b");
    expect(addressName("", "ses_empty")).toBe("session-1fca");
  });

  test("accented letters lose their accents; the rest of the title is kept", () => {
    expect(slugify("Écriture Réussie")).toBe("ecriture-reussie");
    expect(addressName("Grüße", "ses_acc")).toBe("gru-e-21db");
  });
});

describe("the registry assigns names (docs/DESIGN.md §7)", () => {
  test("same-titled sessions on one server get distinct names, all from the title", () => {
    const registry = new Registry();
    registry.update(
      snapshot(member(), [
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
    for (const name of names) {
      expect(name.startsWith("worker-")).toBe(true);
      expect(NAME_PATTERN.test(name)).toBe(true);
    }
  });

  test("names do not depend on the order of discovery", () => {
    const sessions = [
      { id: "s1", title: "worker" },
      { id: "s2", title: "worker" },
      { id: "s3", title: "reviewer" },
      { id: "s4" },
    ];
    const forward = new Registry();
    forward.update(snapshot(member(), sessions));
    const backward = new Registry();
    backward.update(snapshot(member(), [...sessions].reverse()));
    for (const s of sessions) {
      expect(backward.findBySessionID(s.id)?.name).toBe(forward.findBySessionID(s.id)?.name);
    }
  });

  test("a hub restart gives every session the same name again", () => {
    const sessions = [
      { id: "s1", title: "orchestrator" },
      { id: "s2", title: "orchestrator" },
      { id: "s3" },
    ];
    const before = new Registry();
    before.update(snapshot(member(), sessions));
    const after = new Registry();
    after.update(snapshot(member(), sessions));
    for (const s of sessions) {
      expect(after.findBySessionID(s.id)?.address).toBe(before.findBySessionID(s.id)?.address);
    }
  });

  test("the late-title rule: an untitled session gets a placeholder, then binds once", () => {
    const registry = new Registry();
    registry.update(snapshot(member(), [{ id: "ses_1" }]));
    expect(registry.findBySessionID("ses_1")?.name).toBe("untitled-05b2");
    expect(registry.findBySessionID("ses_1")?.bound).toBe(false);
    registry.update(snapshot(member(), [{ id: "ses_1", title: "Real Name" }]));
    const bound = registry.findBySessionID("ses_1") as FleetEntry;
    expect(bound.name).toBe("real-name-05b2");
    expect(bound.bound).toBe(true);
    // The suffix is the session's, so the placeholder and the bound name agree.
    expect(bound.name.endsWith("-05b2")).toBe(true);
    registry.update(snapshot(member(), [{ id: "ses_1", title: "Renamed Again" }]));
    const renamed = registry.findBySessionID("ses_1") as FleetEntry;
    expect(renamed.name).toBe("real-name-05b2");
    expect(renamed.title).toBe("Renamed Again"); // the live title stays a display field
  });

  test("same title on two servers: distinct names, each bound to its own server", () => {
    const other = "192.168.1.21:4096";
    const registry = new Registry();
    registry.update(snapshot(member(), [{ id: "ses_1", title: "worker-1" }]));
    registry.update(snapshot(member(other), [{ id: "ses_2", title: "worker-1" }]));
    const onA = byID(registry.fleet()).get("ses_1") as FleetEntry;
    const onB = byID(registry.fleet()).get("ses_2") as FleetEntry;
    expect(onA.name).not.toBe(onB.name);
    expect(onA.name.startsWith("worker-1-")).toBe(true);
    expect(registry.resolve(onA.address)?.sessionID).toBe("ses_1");
    expect(registry.resolve(`${other}/${onA.name}`)).toBeNull();
    expect(registry.resolve(onB.address)?.sessionID).toBe("ses_2");
  });

  test("a clash of slug and suffix is resolved by a longer suffix, and both stay addressable", () => {
    // Find two session IDs whose four-digit suffixes collide (about 1 in 65536 pairs).
    let first: string | null = null;
    let second: string | null = null;
    const seen = new Map<string, string>();
    for (let i = 0; i < 400000 && second === null; i++) {
      const id = `ses_${i}`;
      const suffix = nameSuffix(id);
      const earlier = seen.get(suffix);
      if (earlier !== undefined && earlier !== id) {
        first = earlier;
        second = id;
      } else {
        seen.set(suffix, id);
      }
    }
    if (first === null || second === null)
      throw new Error("no suffix collision found among 400000 ids");
    const registry = new Registry();
    registry.update(
      snapshot(member(), [
        { id: first, title: "worker" },
        { id: second, title: "worker" },
      ]),
    );
    const a = registry.findBySessionID(first) as FleetEntry;
    const b = registry.findBySessionID(second) as FleetEntry;
    expect(a.name).not.toBe(b.name);
    expect(b.name).toBe(addressName("worker", second, 8));
    expect(NAME_PATTERN.test(b.name)).toBe(true);
    expect(registry.resolve(a.address)?.sessionID).toBe(first);
    expect(registry.resolve(b.address)?.sessionID).toBe(second);
  });
});
