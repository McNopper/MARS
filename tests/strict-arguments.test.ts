// Two behaviors decided on 2026-12-02, each after a live run:
// - Strict arguments: a stray `location` was silently ignored and created a
//   session instead of being refused.
// - One entry per session: two servers sharing one session store doubled the
//   fleet and `cluster_whoami` reported a session under whichever member listed
//   it first.
import { describe, expect, test } from "bun:test";
import { Registry } from "../src/core/registry.ts";
import { RateLimiter } from "../src/core/limits.ts";
import { createToolHandlers, type ToolHandler, type ToolHandlers } from "../src/core/tools.ts";
import { createFakePort, type FakePortMachine } from "./fake-port.ts";
import { addressName, addressOf } from "./addresses.ts";

const KEY = "192.168.1.20:4096";
const OTHER = "192.168.1.21:4096";
const FRESH = addressOf(KEY, "fresh-lane", "ses_new");
const ORCH = addressName("orchestrator", "ses_old");

const SESSIONS = [
  { id: "ses_old", title: "orchestrator" },
  { id: "ses_new", title: "fresh-lane" },
];

function limits() {
  return new RateLimiter({
    inbound: { max: 100, windowMs: 1000 },
    perPair: { max: 100, windowMs: 1000 },
  });
}

async function setup() {
  const { port, machine } = createFakePort();
  const m = machine(KEY, { platform: "windows", sessions: SESSIONS });
  const registry = new Registry();
  registry.update({ member: m.member, sessions: m.fake.sessionsState(), active: [] });
  const handlers = createToolHandlers({ members: [m.member], port, registry, limits: limits() });
  return { machine: m, handlers };
}

const posts = (machine: FakePortMachine) =>
  machine.fake.requests.filter((r) => r.method === "POST");

describe("strict arguments: an unknown argument is refused before anything is done", () => {
  test("a stray location on cluster_subagent is named, and no session is created", async () => {
    const { machine, handlers } = await setup();
    const result = await handlers.cluster_subagent(
      { server: KEY, title: "child", task: "x", location: "C:\\Temp" },
      { sessionID: "ses_old" },
    );
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain('"location"');
    expect(posts(machine)).toHaveLength(0);
  });

  test("a misspelled argument on cluster_queue is named, and nothing is sent", async () => {
    const { machine, handlers } = await setup();
    const result = await handlers.cluster_queue(
      { to: FRESH, tex: "hello" },
      { sessionID: "ses_old" },
    );
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain('"tex"');
    expect(posts(machine)).toHaveLength(0);
  });

  test("every tool refuses an unknown argument, and names it", async () => {
    const { machine, handlers } = await setup();
    const calls: Array<[keyof ToolHandlers, Record<string, unknown>]> = [
      ["cluster_servers", { bogus: 1 }],
      ["cluster_sessions", { bogus: 1 }],
      ["cluster_whoami", { bogus: 1 }],
      ["cluster_steer", { to: FRESH, text: "x", bogus: 1 }],
      ["cluster_queue", { to: FRESH, text: "x", bogus: 1 }],
      ["cluster_btw", { question: "q", bogus: 1 }],
      ["cluster_fork", { of: FRESH, bogus: 1 }],
      ["cluster_subagent", { server: KEY, title: "child", bogus: 1 }],
    ];
    for (const [tool, args] of calls) {
      const handler = (handlers as unknown as Record<string, ToolHandler | undefined>)[tool];
      if (handler === undefined) throw new Error(`no handler for ${String(tool)}`);
      const result = await handler(args, { sessionID: "ses_old" });
      expect(result.isError).toBe(true);
      expect(result.content[0]?.text).toContain('"bogus"');
    }
    expect(posts(machine)).toHaveLength(0);
  });

  test("arguments that are not an object are refused", async () => {
    const { handlers } = await setup();
    const asArray = await handlers.cluster_whoami([1, 2] as unknown as Record<string, unknown>, {
      sessionID: "ses_old",
    });
    expect(asArray.isError).toBe(true);
    expect(asArray.content[0]?.text).toContain("must be an object");
    const asNull = await handlers.cluster_whoami(null as unknown as Record<string, unknown>, {
      sessionID: "ses_old",
    });
    expect(asNull.isError).toBe(true);
  });

  test("valid arguments still work", async () => {
    const { machine, handlers } = await setup();
    const queued = await handlers.cluster_queue(
      { to: FRESH, text: "hello" },
      { sessionID: "ses_old" },
    );
    expect(queued.isError).toBeFalsy();
    expect(posts(machine)).toHaveLength(1);
    const who = await handlers.cluster_whoami({}, { sessionID: "ses_old" });
    expect(who.isError).toBeFalsy();
  });
});

describe("typed arguments: a wrong type is refused before anything is done", () => {
  const CALLER = { sessionID: "ses_old" };
  const SOURCE = addressOf(KEY, "orchestrator", "ses_old");

  test('an argument of the wrong type never reads as "not given"', async () => {
    // Before: `to: 5` was dropped by the string reader, and the fork silently
    // went to the caller's own machine instead of being refused.
    const { machine, handlers } = await setup();
    const forked = await handlers.cluster_fork({ of: SOURCE, to: 5 }, CALLER);
    expect(forked.isError).toBe(true);
    expect(forked.content[0]?.text).toContain('"to" must be a string (got 5)');
    const asked = await handlers.cluster_btw({ question: "q", to: {} }, CALLER);
    expect(asked.isError).toBe(true);
    expect(asked.content[0]?.text).toContain('"to" must be a string (got an object)');
    const spawned = await handlers.cluster_subagent({ server: KEY, title: 7 }, CALLER);
    expect(spawned.isError).toBe(true);
    expect(spawned.content[0]?.text).toContain('"title" must be a string (got 7)');
    expect(posts(machine)).toHaveLength(0);
  });

  test("ephemeral and ttlSeconds are validated before the fork, not after it", async () => {
    const { machine, handlers } = await setup();
    const bad = [
      { ephemeral: "yes" },
      { ephemeral: true, ttlSeconds: "soon" },
      { ephemeral: true, ttlSeconds: 0 },
      { ephemeral: true, ttlSeconds: 1.5 },
      { ttlSeconds: -1 },
    ];
    for (const args of bad) {
      const result = await handlers.cluster_fork(args, CALLER);
      expect(result.isError).toBe(true);
      expect(result.content[0]?.text).toContain("nothing was done");
    }
    expect(posts(machine)).toHaveLength(0);
    // no fork was left behind by a refused call
    expect(machine.fake.sessionsState()).toHaveLength(2);
  });

  test("a model reference is checked down to its keys", async () => {
    const { machine, handlers } = await setup();
    const bad = [
      "glm",
      [1],
      { id: "glm" },
      { providerID: "p" },
      { id: 5, providerID: "p" },
      { id: "glm", providerID: "p", variant: 3 },
      { id: "glm", providerID: "p", extra: 1 },
    ];
    for (const model of bad) {
      const result = await handlers.cluster_subagent(
        { server: KEY, title: "child", model } as Record<string, unknown>,
        CALLER,
      );
      expect(result.isError).toBe(true);
      expect(result.content[0]?.text).toContain('"model"');
      expect(result.content[0]?.text).toContain("nothing was done");
    }
    expect(posts(machine)).toHaveLength(0);
  });

  test("required, empty, out-of-range, and off-enum arguments are named", async () => {
    const { handlers } = await setup();
    const missing = await handlers.cluster_queue({ to: FRESH }, CALLER);
    expect(missing.content[0]?.text).toContain('"text" is required');
    const empty = await handlers.cluster_btw({ question: "" }, CALLER);
    expect(empty.content[0]?.text).toContain('"question" must be a non-empty string');
    const level = await handlers.cluster_sessions({ level: -1 }, {});
    expect(level.content[0]?.text).toContain('"level" must be at least 0 (got -1)');
    const fractional = await handlers.cluster_sessions({ level: 1.5 }, {});
    expect(fractional.content[0]?.text).toContain('"level" must be an integer (got 1.5)');
    const kind = await handlers.cluster_queue({ to: FRESH, text: "x", kind: "shout" }, CALLER);
    expect(kind.content[0]?.text).toContain('"kind" must be one of');
    const wake = await handlers.cluster_queue({ to: FRESH, text: "x", wake: "false" }, CALLER);
    expect(wake.content[0]?.text).toContain('"wake" must be a boolean (got "false")');
  });

  test("every problem is reported at once, and a long wrong value is cut short", async () => {
    const { handlers } = await setup();
    const result = await handlers.cluster_queue(
      { to: 5, text: false, wake: 1, kind: "x".repeat(60) },
      CALLER,
    );
    const text = result.content[0]?.text ?? "";
    expect(text).toContain('"to" must be a string (got 5)');
    expect(text).toContain('"text" must be a string (got false)');
    expect(text).toContain('"wake" must be a boolean (got 1)');
    expect(text).toContain("…");
  });

  test("a well-formed model reference still spawns", async () => {
    const { machine, handlers } = await setup();
    const result = await handlers.cluster_subagent(
      { server: KEY, title: "child", model: { id: "glm", providerID: "p", variant: "v" } },
      CALLER,
    );
    expect(result.isError).toBeFalsy();
    expect(posts(machine)).toHaveLength(1);
  });
});

describe("two members that share one session store", () => {
  test("each session is listed once, under the member whose key sorts first", async () => {
    // The same session IDs on both members: what one shared store looks like.
    const { machine } = createFakePort();
    const low = machine(KEY, { platform: "windows", sessions: SESSIONS });
    const high = machine(OTHER, { platform: "windows", sessions: SESSIONS });
    const registry = new Registry();
    registry.update({ member: high.member, sessions: high.fake.sessionsState(), active: [] }); // the later key arrives first
    registry.update({ member: low.member, sessions: low.fake.sessionsState(), active: [] });

    const fleet = registry.fleet();
    expect(fleet).toHaveLength(2);
    expect(fleet.every((entry) => entry.serverKey === KEY)).toBe(true);
    expect(registry.findBySessionID("ses_old")?.serverKey).toBe(KEY);
    expect(registry.resolve(`${OTHER}/${ORCH}`)).toBeNull();
    expect(registry.resolve(`${KEY}/${ORCH}`)?.sessionID).toBe("ses_old");
  });

  test("cluster_sessions lists each session once", async () => {
    const { port, machine } = createFakePort();
    const low = machine(KEY, { platform: "windows", sessions: SESSIONS });
    const high = machine(OTHER, { platform: "windows", sessions: SESSIONS });
    const registry = new Registry();
    registry.update({ member: low.member, sessions: low.fake.sessionsState(), active: [] });
    registry.update({ member: high.member, sessions: high.fake.sessionsState(), active: [] });
    const handlers = createToolHandlers({
      members: [low.member, high.member],
      port,
      registry,
      limits: limits(),
    });
    const result = await handlers.cluster_sessions({}, {});
    // One listing line per session. A line names a session twice (address and
    // title), so count lines, not mentions.
    const text = result.content[0]?.text ?? "";
    const listingLines = text.split("\n").filter((line) => line.trimStart().startsWith("["));
    expect(listingLines).toHaveLength(2);
    expect(listingLines.filter((line) => line.includes(`/${ORCH}`))).toHaveLength(1);
    expect(
      listingLines.filter((line) => line.includes(`/${addressName("fresh-lane", "ses_new")}`)),
    ).toHaveLength(1);
  });

  test("with separate stores, nothing changes", async () => {
    const { machine } = createFakePort();
    const low = machine(KEY, { platform: "windows", sessions: [{ id: "ses_1", title: "one" }] });
    const high = machine(OTHER, { platform: "linux", sessions: [{ id: "ses_2", title: "two" }] });
    const registry = new Registry();
    registry.update({ member: low.member, sessions: low.fake.sessionsState(), active: [] });
    registry.update({ member: high.member, sessions: high.fake.sessionsState(), active: [] });
    expect(registry.fleet()).toHaveLength(2);
    expect(registry.resolve(addressOf(OTHER, "two", "ses_2"))?.sessionID).toBe("ses_2");
  });
});
