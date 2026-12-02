// Regressions found by running the cluster hub against real OpenCode servers
// (two private servers on one machine, 2026-12-02). The fake mirrors the real
// server's observed behaviour, so each of these failed before the fix.
import { afterEach, describe, expect, test } from "bun:test";
import { forkSession } from "../src/harness/opencode/client.ts";
import { OpenCodeAdapter } from "../src/harness/opencode/adapter.ts";
import { Registry } from "../src/core/registry.ts";
import { RateLimiter } from "../src/core/limits.ts";
import { createToolHandlers } from "../src/core/tools.ts";
import { startMachine, type Machine } from "./fake-opencode.ts";
import { addressOf } from "./addresses.ts";

const KEY = "192.168.1.20:4096";
const machines: Machine[] = [];

afterEach(async () => {
  while (machines.length > 0) await (machines.pop() as Machine).fake.stop();
});

async function startWithCaller(): Promise<Machine> {
  const machine = await startMachine({
    key: KEY,
    platform: "windows",
    sessions: [
      { id: "ses_old", title: "orchestrator", location: { directory: "C:\\repos\\mars" } },
    ],
  });
  machines.push(machine);
  return machine;
}

describe("native fork against a server that requires a JSON object body", () => {
  test("forkSession sends `{}` when no input is given, and the session is forked", async () => {
    const machine = await startWithCaller();
    const forked = await forkSession(machine.member, "ses_old");
    expect(forked.id).not.toBe("ses_old");
    const forkRequests = machine.fake.requests.filter(
      (r) => r.method === "POST" && r.path === "/api/session/ses_old/fork",
    );
    expect(forkRequests).toHaveLength(1);
    expect(forkRequests[0]?.body).toEqual({});
  });
});

describe("cluster_subagent with a task (the documented tool contract)", () => {
  function handlers(machine: Machine) {
    const registry = new Registry();
    registry.update({
      member: machine.member,
      sessions: [
        { id: "ses_old", title: "orchestrator", location: { directory: "C:\\repos\\mars" } },
      ],
      active: [],
    });
    return createToolHandlers({
      members: [machine.member],
      port: new OpenCodeAdapter(new Map([[machine.member.key, { url: machine.fake.url }]])),
      registry,
      limits: new RateLimiter({
        inbound: { max: 100, windowMs: 1000 },
        perPair: { max: 100, windowMs: 1000 },
      }),
    });
  }

  test("the task is queued to the new session, in the caller's envelope", async () => {
    const machine = await startWithCaller();
    const result = await handlers(machine).cluster_subagent(
      { server: KEY, title: "child-lane", task: "write the report" },
      { sessionID: "ses_old" },
    );
    expect(result.isError).toBeFalsy();
    expect(result.content[0]?.text).toContain("task queued");

    const created = machine.fake.requests.filter(
      (r) => r.method === "POST" && r.path === "/api/session",
    );
    expect(created).toHaveLength(1);
    const prompts = machine.fake.requests.filter(
      (r) =>
        r.method === "POST" && r.path.startsWith("/api/session/") && r.path.endsWith("/prompt"),
    );
    expect(prompts).toHaveLength(1);
    expect(prompts[0]?.path).not.toBe("/api/session/ses_old/prompt"); // to the child, not the caller
    const body = prompts[0]?.body as { text?: string; delivery?: string };
    expect(body.delivery).toBe("queue");
    expect(body.text).toContain("[cluster instruction from orchestrator");
    expect(body.text).toContain("write the report");
  });

  test("without a task nothing is queued", async () => {
    const machine = await startWithCaller();
    const result = await handlers(machine).cluster_subagent(
      { server: KEY, title: "child-lane" },
      { sessionID: "ses_old" },
    );
    expect(result.isError).toBeFalsy();
    expect(result.content[0]?.text).not.toContain("task queued");
    expect(machine.fake.requests.filter((r) => r.path.endsWith("/prompt"))).toHaveLength(0);
  });

  test("a task without the caller identity is refused before anything is created", async () => {
    const machine = await startWithCaller();
    const result = await handlers(machine).cluster_subagent(
      { server: KEY, title: "child-lane", task: "x" },
      {},
    );
    expect(result.isError).toBe(true);
    expect(machine.fake.requests.filter((r) => r.method === "POST")).toHaveLength(0);
  });
});

describe("a transcript import that fails with the copy already created (over the wire)", () => {
  const LAPTOP = "192.168.1.21:4096";
  const DIRECTORY = { directory: "C:\\repos\\mars" };
  const REPORT = addressOf(KEY, "report", "ses_src");

  async function twoMachines(laptopFault: {
    importFault: "failAfterCreate" | "loseAfterCreate" | "fail";
    importHangMs?: number;
  }) {
    const build = await startMachine({
      key: KEY,
      platform: "windows",
      sessions: [
        { id: "ses_orch", title: "orchestrator", location: DIRECTORY },
        { id: "ses_src", title: "report", agent: "coder", location: DIRECTORY },
      ],
      messages: { ses_src: [{ id: "msg_a1", role: "user", text: "start the report" }] },
    });
    const laptop = await startMachine({
      key: LAPTOP,
      platform: "windows",
      sessions: [],
      ...laptopFault,
    });
    machines.push(build, laptop);
    const registry = new Registry();
    registry.update({ member: build.member, sessions: build.fake.sessionsState(), active: [] });
    registry.update({ member: laptop.member, sessions: laptop.fake.sessionsState(), active: [] });
    // A short deadline: a lost answer must be given up in the test's time.
    const port = new OpenCodeAdapter(
      new Map([
        [KEY, { url: build.fake.url }],
        [LAPTOP, { url: laptop.fake.url }],
      ]),
      { requestTimeoutMs: 200 },
    );
    const handlers = createToolHandlers({
      members: [build.member, laptop.member],
      port,
      registry,
      limits: new RateLimiter({
        inbound: { max: 100, windowMs: 1000 },
        perPair: { max: 100, windowMs: 1000 },
      }),
    });
    return { build, laptop, handlers };
  }

  test("the hub reports the copy it finds by its own generated ID, and makes no second one", async () => {
    for (const importFault of ["failAfterCreate", "loseAfterCreate"] as const) {
      const { build, laptop, handlers } = await twoMachines({ importFault, importHangMs: 600 });
      const result = await handlers.cluster_fork(
        { of: REPORT, to: LAPTOP },
        { sessionID: "ses_orch" },
      );
      expect(result.isError).toBeFalsy();
      const receipt = result.content[0]?.text ?? "";
      expect(receipt).toContain("the server's answer was lost");
      const copy = laptop.fake.sessionsState()[0] as { id: string };
      expect(receipt).toContain(addressOf(LAPTOP, "report (fork copy)", copy.id));
      expect(laptop.fake.sessionsState()).toHaveLength(1);
      expect(laptop.fake.requests.filter((r) => r.path.endsWith("/import"))).toHaveLength(1);
      expect(laptop.fake.requests.filter((r) => r.path.endsWith("/prompt"))).toHaveLength(0);
      expect(
        laptop.fake.requests.filter((r) => r.method === "POST" && r.path === "/api/session"),
      ).toHaveLength(0);
      // the source is never modified
      expect(build.fake.requests.filter((r) => r.method !== "GET")).toHaveLength(0);
    }
  });

  test("a server error that created nothing is reported, with no lesser copy", async () => {
    const { laptop, handlers } = await twoMachines({ importFault: "fail" });
    const result = await handlers.cluster_fork(
      { of: REPORT, to: LAPTOP },
      { sessionID: "ses_orch" },
    );
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("nothing was forked");
    expect(laptop.fake.sessionsState()).toHaveLength(0);
    expect(laptop.fake.requests.filter((r) => r.path.endsWith("/prompt"))).toHaveLength(0);
  });
});
