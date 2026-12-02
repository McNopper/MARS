// A call that changed something and then failed must say exactly what exists:
// a child without its task, a fork the hub could not list again, a copy whose
// seed never landed. None of these may throw the receipt away, and none may
// report success.
import { describe, expect, test } from "bun:test";
import { createToolHandlers } from "../src/core/tools.ts";
import { RateLimiter } from "../src/core/limits.ts";
import { Registry } from "../src/core/registry.ts";
import { createFakePort, type FakeMachineSpec } from "./fake-port.ts";
import { addressOf } from "./addresses.ts";

const KEY = "192.168.1.20:4096";
const LAPTOP = "192.168.1.21:4096";
const CALLER = { sessionID: "ses_orch" };
const REPORT = addressOf(KEY, "report", "ses_src");

type BuildFaults = Pick<FakeMachineSpec, "exportUnavailable" | "listFault" | "sendFault">;
type LaptopFaults = Pick<FakeMachineSpec, "sendFault" | "removeFault">;

/** The build-server holds the caller and the source; the laptop is where copies land. */
function setup(laptopFaults: LaptopFaults, buildFaults: BuildFaults = {}) {
  const { port, machine } = createFakePort();
  const build = machine(KEY, {
    platform: "windows",
    sessions: [
      { id: "ses_orch", title: "orchestrator" },
      { id: "ses_src", title: "report" },
    ],
    messages: { ses_src: [{ id: "msg_s1", role: "user", text: "earlier" }] },
    ...buildFaults,
  });
  const laptop = machine(LAPTOP, { platform: "windows", sessions: [], ...laptopFaults });
  const registry = new Registry();
  registry.update({ member: build.member, sessions: build.fake.sessionsState(), active: [] });
  registry.update({ member: laptop.member, sessions: laptop.fake.sessionsState(), active: [] });
  const handlers = createToolHandlers({
    members: [build.member, laptop.member],
    port,
    registry,
    limits: new RateLimiter({
      inbound: { max: 50, windowMs: 60_000 },
      perPair: { max: 50, windowMs: 60_000 },
    }),
  });
  return { handlers, build, laptop };
}

describe("a receipt after a failure that followed a change", () => {
  test("a child whose task could not be queued is reported as spawned, with the reason", async () => {
    const { handlers, build } = setup({}, { sendFault: "fail" });
    const result = await handlers.cluster_subagent({ title: "child", task: "do it" }, CALLER);
    expect(result.isError).toBe(true);
    const text = result.content[0]?.text ?? "";
    expect(text).toContain("spawned ");
    expect(text).toContain("but its task was NOT queued");
    expect(text).toContain("HTTP 500");
    expect(text).toContain("the session exists");
    // the child exists, is named by its address, and was never woken
    const child = build.fake.sessionsState().find((s) => s.title === "child") as { id: string };
    expect(child).toBeDefined();
    expect(text).toContain(addressOf(KEY, "child", child.id));
    expect(build.fake.turnsStartedFor(child.id)).toBe(0);
  });

  test("without a task, the same fault changes nothing", async () => {
    const { handlers, build } = setup({}, { sendFault: "fail" });
    const result = await handlers.cluster_subagent({ title: "child" }, CALLER);
    expect(result.isError).toBeFalsy();
    expect(build.fake.sessionsState()).toHaveLength(3);
  });

  test("a fork the hub could not list again afterwards is still reported, by its ID", async () => {
    const { handlers, build } = setup({}, { listFault: "fail" });
    // The failed refresh is logged, not thrown: the receipt survives it.
    const logged: string[] = [];
    const originalError = console.error;
    console.error = (message: string) => {
      logged.push(message);
    };
    let text = "";
    try {
      const result = await handlers.cluster_fork({}, CALLER);
      expect(result.isError).toBeFalsy();
      text = result.content[0]?.text ?? "";
    } finally {
      console.error = originalError;
    }
    expect(text).toContain("native fork");
    expect(text).toContain(`(unresolved ses_`);
    expect(text).toContain(`on ${KEY}`);
    expect(logged).toEqual([
      `discovery: member ${KEY} failed: OpenCode API GET /api/session did not answer: connection reset`,
    ]);
    expect(build.fake.sessionsState()).toHaveLength(3);
  });

  test("a copy whose seed cannot be delivered is removed again, and nothing is reported as forked", async () => {
    const { handlers, build, laptop } = setup({ sendFault: "fail" }, { exportUnavailable: true });
    const result = await handlers.cluster_fork({ of: REPORT, to: LAPTOP }, CALLER);
    expect(result.isError).toBe(true);
    const text = result.content[0]?.text ?? "";
    expect(text).toContain("the transcript could not be seeded");
    expect(text).toContain("HTTP 500");
    expect(text).toContain("nothing was forked");
    expect(text).toContain("the empty session was removed");
    expect(laptop.fake.sessionsState()).toHaveLength(0);
    expect(laptop.fake.requests.filter((r) => r.method === "DELETE")).toHaveLength(1);
    // the source was only read
    expect(build.fake.requests.filter((r) => r.method !== "GET")).toHaveLength(0);
  });

  test("and when the empty copy cannot be removed either, its ID is named", async () => {
    const { handlers, laptop } = setup(
      { sendFault: "fail", removeFault: "fail" },
      { exportUnavailable: true },
    );
    const result = await handlers.cluster_fork({ of: REPORT, to: LAPTOP }, CALLER);
    expect(result.isError).toBe(true);
    const text = result.content[0]?.text ?? "";
    expect(text).toContain("nothing was forked");
    expect(text).toContain("was left behind");
    const leftover = laptop.fake.sessionsState()[0] as { id: string };
    expect(leftover).toBeDefined();
    expect(text).toContain(leftover.id);
    expect(laptop.fake.sessionsState()).toHaveLength(1);
  });
});
