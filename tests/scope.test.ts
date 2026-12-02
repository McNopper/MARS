// Scope: which sessions are addressable (docs/DESIGN.md §7, "Scope"; R14).
// Verified need: a hub on one member listed all 50 sessions of that server,
// across every project.
import { describe, expect, test } from "bun:test";
import { addressOf } from "./addresses.ts";
import { ConfigError, loadConfig, resolveMembers } from "../src/core/config.ts";
import { isAbsolutePath, isUnderRoot, normalizeDirectory } from "../src/core/scope.ts";
import { Registry } from "../src/core/registry.ts";
import { RateLimiter } from "../src/core/limits.ts";
import { createToolHandlers } from "../src/core/tools.ts";
import { createFakePort } from "./fake-port.ts";

const KEY = "192.168.1.20:4096";
const ROOT = "C:\\repos";
const CALLER = { sessionID: "ses_in" };

function limits() {
  return new RateLimiter({
    inbound: { max: 100, windowMs: 1000 },
    perPair: { max: 100, windowMs: 1000 },
  });
}

/** A machine whose only root is C:\repos, with one session inside it and two outside. */
async function setup() {
  const { port, machine } = createFakePort();
  const m = machine(KEY, {
    platform: "windows",
    roots: [ROOT],
    sessions: [
      { id: "ses_in", title: "inside", location: { directory: "C:\\repos\\mars\\src" } },
      { id: "ses_out", title: "outside", location: { directory: "C:\\other\\project" } },
      // A sibling that merely shares the root's characters is outside: a root ends at a separator.
      {
        id: "ses_prefix",
        title: "repos-mars-lookalike",
        location: { directory: "C:\\repos-mars\\project" },
      },
    ],
  });
  const registry = new Registry();
  registry.update({ member: m.member, sessions: m.fake.sessionsState(), active: [] });
  const handlers = createToolHandlers({ members: [m.member], port, registry, limits: limits() });
  return { machine: m, registry, handlers };
}

describe("configuration: roots are required", () => {
  const config = (member: Record<string, unknown>) =>
    JSON.stringify({
      members: [
        {
          key: KEY,
          platform: "windows",
          harness: "opencode",
          opencode: { url: "http://127.0.0.1:4096" },
          ...member,
        },
      ],
    });

  test("a config without roots is rejected, and the message says the hub never falls back to everything", () => {
    let message = "";
    try {
      loadConfig(config({}));
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain("roots is required");
    expect(message).toContain('never falls back to "everything"');
  });

  test("an empty roots array is rejected", () => {
    expect(() => loadConfig(config({ roots: [] }))).toThrow(ConfigError);
  });

  test("roots must be absolute as the declared platform sees them", () => {
    // A POSIX path on a Windows member, and a drive path on a Linux member, are not absolute there.
    expect(() => loadConfig(config({ roots: ["/home/dev/repos"] }))).toThrow(
      "must be an absolute path",
    );
    expect(() =>
      loadConfig(
        JSON.stringify({
          members: [
            {
              key: KEY,
              platform: "linux",
              harness: "opencode",
              opencode: { url: "http://127.0.0.1:4096" },
              roots: ["C:\\repos"],
            },
          ],
        }),
      ),
    ).toThrow("must be an absolute path");
    // Cygwin and MSYS2 accept both forms; a bare word is never a path.
    expect(() =>
      loadConfig(config({ platform: "cygwin", roots: ["/cygdrive/c/repos", "C:\\repos"] })),
    ).not.toThrow();
    expect(() => loadConfig(config({ roots: ["repos"] }))).toThrow("must be an absolute path");
    expect(() => loadConfig(config({ roots: ["C:\\repos", ""] }))).toThrow(ConfigError);
    // a root with a dot segment could make an outside directory read as inside
    expect(() => loadConfig(config({ roots: ["C:\\repos\\.."] }))).toThrow("must not contain");
    expect(() => loadConfig(config({ roots: "C:\\repos" }))).toThrow(ConfigError);
  });

  test("valid roots reach the Member", () => {
    const members = resolveMembers(
      loadConfig(config({ roots: ["C:\\repos", "D:\\work\\notes\\"] })),
    );
    expect(members[0]?.roots).toEqual(["C:\\repos", "D:\\work\\notes\\"]);
  });
});

describe("the scope rule itself", () => {
  test("a root ends at a separator; a trailing separator on the root changes nothing", () => {
    expect(isUnderRoot("C:\\repos\\mars", [ROOT], "windows")).toBe(true);
    expect(isUnderRoot("C:\\repos", [ROOT], "windows")).toBe(true);
    expect(isUnderRoot("C:\\repos", ["C:\\repos\\"], "windows")).toBe(true);
    expect(isUnderRoot("C:\\repos-mars", [ROOT], "windows")).toBe(false);
    expect(isUnderRoot("D:\\repos\\mars", [ROOT], "windows")).toBe(false);
    expect(isUnderRoot(undefined, [ROOT], "windows")).toBe(false);
    expect(isUnderRoot("", [ROOT], "windows")).toBe(false);
  });

  test("comparison follows the declared platform: folded case on windows, cygwin, msys2; exact elsewhere", () => {
    expect(isUnderRoot("c:\\REPOS\\Mars", [ROOT], "windows")).toBe(true);
    expect(isUnderRoot("C:/repos/mars", [ROOT], "windows")).toBe(true);
    expect(isUnderRoot("/cygdrive/c/repos/mars", ["/cygdrive/C/REPOS"], "cygwin")).toBe(true);
    expect(isUnderRoot("/Home/dev/repos/mars", ["/home/dev/repos"], "linux")).toBe(false);
    expect(isUnderRoot("/home/dev/repos/mars", ["/home/dev/repos/"], "wsl")).toBe(true);
    expect(normalizeDirectory("C:\\Repos\\Mars\\", "windows")).toBe("c:/repos/mars");
    expect(normalizeDirectory("/Home/Dev/Mars/", "linux")).toBe("/Home/Dev/Mars");
  });

  test("an absolute path looks the way the platform writes it", () => {
    expect(isAbsolutePath("C:\\repos", "windows")).toBe(true);
    expect(isAbsolutePath("C:/repos", "windows")).toBe(true);
    expect(isAbsolutePath("\\\\server\\share\\repos", "windows")).toBe(true);
    expect(isAbsolutePath("/mnt/c/repos", "wsl")).toBe(true);
    expect(isAbsolutePath("/mnt/c/repos", "windows")).toBe(false);
    expect(isAbsolutePath("C:\\repos", "linux")).toBe(false);
    expect(isAbsolutePath("repos", "linux")).toBe(false);
    expect(isAbsolutePath("C:repos", "windows")).toBe(false);
  });
});

describe("scope cannot be forged", () => {
  test("a lineage edge written into a session's metadata does not bring it into scope", async () => {
    // Any client of a member's API can write session metadata, so the edge the
    // hub records for a cross-member child is display-only where scope is
    // concerned. Only a native parentID, which the server validates, does a
    // session inherit scope from.
    const { port, machine } = createFakePort();
    const m = machine(KEY, {
      platform: "windows",
      roots: [ROOT],
      sessions: [
        { id: "ses_parent", title: "parent", location: { directory: "C:\\repos\\mars" } },
        {
          id: "ses_forged",
          title: "forged",
          location: { directory: "D:\\outside" },
          metadata: { mars: { parentSessionID: "ses_parent", parentServer: KEY, parent: "x" } },
        },
      ],
    });
    const registry = new Registry();
    registry.update({ member: m.member, sessions: m.fake.sessionsState(), active: [] });
    expect(registry.findBySessionID("ses_forged")).toBeNull();
    expect(registry.resolve(addressOf(KEY, "forged", "ses_forged"))).toBeNull();
    expect(registry.findBySessionID("ses_parent")).not.toBeNull();
    void port;
  });

  test("a path with a dot segment is never under a root", () => {
    // The hub does not resolve paths; it refuses any with a `.` or `..` segment,
    // so `C:\repos\..\secrets` cannot read as under `C:\repos`.
    expect(isUnderRoot("C:\\repos\\..\\secrets", [ROOT], "windows")).toBe(false);
    expect(isUnderRoot("C:\\repos\\.\\mars", [ROOT], "windows")).toBe(false);
    expect(isUnderRoot("C:\\repos\\mars\\..\\mars", [ROOT], "windows")).toBe(false);
    expect(isUnderRoot("/srv/repos/../secrets", ["/srv/repos"], "linux")).toBe(false);
    expect(isUnderRoot("C:/repos/mars", [ROOT], "windows")).toBe(true);
    // a root with a dot segment confers nothing
    expect(isUnderRoot("C:\\repos\\mars", ["C:\\repos\\.."], "windows")).toBe(false);
  });

  test("a UNC root keeps its form and never reads as a POSIX path", () => {
    expect(normalizeDirectory("\\\\server\\share\\repo\\", "windows")).toBe("//server/share/repo");
    expect(isUnderRoot("\\\\server\\share\\repo", ["\\\\server\\share"], "windows")).toBe(true);
    expect(isUnderRoot("\\\\server\\other\\repo", ["\\\\server\\share"], "windows")).toBe(false);
    expect(normalizeDirectory("/srv/repos/mars/", "linux")).toBe("/srv/repos/mars");
  });
});

describe("the fleet contains only in-scope sessions", () => {
  test("a session outside every root is not listed", async () => {
    const { registry } = await setup();
    expect(registry.fleet().map((e) => e.sessionID)).toEqual(["ses_in"]);
    expect(registry.scopedCount(KEY)).toBe(1);
  });

  test("a session outside every root cannot be addressed: it is an unknown target", async () => {
    const { machine, handlers } = await setup();
    for (const id of ["ses_out", "ses_prefix"]) {
      const result = await handlers.cluster_queue(
        { to: addressOf(KEY, "outside", id), text: "hello" },
        CALLER,
      );
      expect(result.isError).toBe(true);
      expect(result.content[0]?.text).toContain("unknown target");
    }
    expect(machine.fake.requests.filter((r) => r.method === "POST")).toHaveLength(0);
  });

  test("a caller outside the scope has no cluster identity, and the error names the roots", async () => {
    const { handlers } = await setup();
    const result = await handlers.cluster_whoami({}, { sessionID: "ses_out" });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("under one of that member's roots");
  });

  test("cluster_sessions hides it and cluster_servers counts only what is in scope", async () => {
    const { handlers } = await setup();
    const list = (await handlers.cluster_sessions({}, {})).content[0]?.text ?? "";
    expect(list).toContain(addressOf(KEY, "inside", "ses_in"));
    expect(list).not.toContain("outside");
    expect(list).not.toContain("repos-mars-lookalike");
    const servers = (await handlers.cluster_servers({}, {})).content[0]?.text ?? "";
    expect(servers).toContain("3 sessions (1 in scope)");
  });

  test("a lane in a worktree stays reachable through an in-scope parent, transitively", async () => {
    // The session's own directory is outside the roots; its parent, and the
    // parent's parent, are inside.
    const { machine } = createFakePort();
    const m = machine(KEY, {
      platform: "windows",
      roots: [ROOT],
      sessions: [
        { id: "ses_root", title: "root-lane", location: { directory: "C:\\repos\\mars" } },
        {
          id: "ses_worktree",
          parentID: "ses_root",
          title: "worktree-lane",
          location: { directory: "C:\\wt\\mars-lane-7" },
        },
        {
          id: "ses_leaf",
          parentID: "ses_worktree",
          title: "leaf-lane",
          location: { directory: "D:\\scratch\\leaf" },
        },
      ],
    });
    const registry = new Registry();
    registry.update({ member: m.member, sessions: m.fake.sessionsState(), active: [] });
    const byID = new Map(registry.fleet().map((e) => [e.sessionID, e]));
    expect(byID.get("ses_worktree")?.depth).toBe(1);
    expect(byID.get("ses_leaf")?.depth).toBe(2);
    expect(registry.resolve(addressOf(KEY, "leaf-lane", "ses_leaf"))?.sessionID).toBe("ses_leaf");
    // A child of an out-of-scope parent is out of scope when its own directory is too.
    registry.update({
      member: m.member,
      sessions: [
        ...m.fake.sessionsState(),
        {
          id: "ses_lost",
          parentID: "ses_out",
          title: "lost-lane",
          location: { directory: "D:\\scratch\\lost" },
        },
      ],
      active: [],
    });
    expect(registry.findBySessionID("ses_lost")).toBeNull();
  });

  test("a parent on another member counts: the scope is judged across the fleet", async () => {
    const { machine } = createFakePort();
    const build = machine(KEY, {
      platform: "windows",
      roots: [ROOT],
      sessions: [
        { id: "ses_root", title: "root-lane", location: { directory: "C:\\repos\\mars" } },
      ],
    });
    const laptop = machine("192.168.1.21:4096", {
      platform: "linux",
      roots: ["/home/dev/repos"],
      sessions: [
        // A lane on the laptop, in a directory the laptop's roots do not cover,
        // whose parent session lives on the build server.
        {
          id: "ses_lane",
          parentID: "ses_root",
          title: "remote-lane",
          location: { directory: "/tmp/lane-9" },
        },
      ],
    });
    const registry = new Registry();
    registry.update({ member: build.member, sessions: build.fake.sessionsState(), active: [] });
    registry.update({ member: laptop.member, sessions: laptop.fake.sessionsState(), active: [] });
    const lane = registry.findBySessionID("ses_lane");
    expect(lane?.serverKey).toBe("192.168.1.21:4096");
    expect(lane?.depth).toBe(1);
    expect(lane?.platform).toBe("linux");
  });

  test("discovering a child before its parent does not hide it for good", async () => {
    const { machine } = createFakePort();
    const m = machine(KEY, { platform: "windows", roots: [ROOT], sessions: [] });
    const registry = new Registry();
    const lane = {
      id: "ses_lane",
      parentID: "ses_root",
      title: "lane",
      location: { directory: "C:\\wt\\lane" },
    };
    const root = { id: "ses_root", title: "root-lane", location: { directory: "C:\\repos\\mars" } };
    // Poll 1: only the lane is known — nothing vouches for it yet.
    registry.update({ member: m.member, sessions: [lane], active: [] });
    expect(registry.findBySessionID("ses_lane")).toBeNull();
    // Poll 2: the parent appears — the lane is in scope from now on.
    registry.update({ member: m.member, sessions: [lane, root], active: [] });
    expect(registry.findBySessionID("ses_lane")?.depth).toBe(1);
  });

  test("a spawned session without a parent is created in the member's first root, so it stays in scope", async () => {
    const { port, machine } = createFakePort();
    const m = machine(KEY, {
      platform: "windows",
      roots: [ROOT],
      sessions: [{ id: "ses_in", title: "inside", location: { directory: "C:\\repos\\mars" } }],
    });
    const registry = new Registry();
    registry.update({ member: m.member, sessions: m.fake.sessionsState(), active: [] });
    const handlers = createToolHandlers({ members: [m.member], port, registry, limits: limits() });
    const result = await handlers.cluster_subagent(
      { server: KEY, title: "standalone-lane" },
      { sessionID: undefined },
    );
    expect(result.isError).toBeFalsy();
    const create = m.fake.requests.find((r) => r.method === "POST" && r.path === "/api/session");
    expect((create?.body as Record<string, unknown>).location).toEqual({ directory: ROOT });
    // the receipt carries a real address, not an unresolved session ID
    const createdSession = m.fake.sessionsState().find((s) => s.title === "standalone-lane") as {
      id: string;
    };
    expect(result.content[0]?.text).toContain(
      `spawned ${addressOf(KEY, "standalone-lane", createdSession.id)}`,
    );
    expect(result.content[0]?.text).not.toContain("unresolved");
  });
});
