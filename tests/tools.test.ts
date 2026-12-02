import { describe, expect, test } from "bun:test";
import { createToolHandlers, TOOL_DEFINITIONS, type ToolHandlers } from "../src/core/tools.ts";
import { RateLimiter } from "../src/core/limits.ts";
import { Registry } from "../src/core/registry.ts";
import type { Member } from "../src/core/port.ts";
import { createFakePort, type FakePortMachine } from "./fake-port.ts";
import { addressName, addressOf } from "./addresses.ts";

const KEY = "127.0.0.1:4096";
// Addresses as the hub assigns them: slug of the title plus a suffix from the ID.
const ORCHESTRATOR = addressName("orchestrator", "ses_caller");
const WORKER = addressOf(KEY, "worker-1", "ses_2");

const CALLER = { sessionID: "ses_caller" };

async function setup(): Promise<{
  machine: FakePortMachine;
  member: Member;
  handlers: ToolHandlers;
}> {
  const { port, machine } = createFakePort();
  const m = machine(KEY, {
    platform: "windows",
    label: "local",
    sessions: [
      { id: "ses_caller", title: "orchestrator", agent: "coder" },
      { id: "ses_2", title: "worker-1", agent: "coder" },
      { id: "ses_3", title: "reviewer", agent: "reviewer" },
    ],
    activeIDs: ["ses_caller"],
    generateText: "20:42",
  });

  const registry = new Registry();
  // The registry sees what discovery would see: the fake's own session list.
  registry.update({
    member: m.member,
    sessions: m.fake.sessionsState(),
    active: [{ id: "ses_caller" }],
  });

  const handlers = createToolHandlers({
    members: [m.member],
    port,
    registry,
    limits: new RateLimiter({
      inbound: { max: 50, windowMs: 60_000 },
      perPair: { max: 50, windowMs: 60_000 },
    }),
  });
  return { machine: m, member: m.member, handlers };
}

function promptPosts(
  machine: FakePortMachine,
): Array<{ path: string; body: Record<string, unknown> }> {
  return machine.fake.requests
    .filter((r) => r.method === "POST" && r.path.endsWith("/prompt"))
    .map((r) => ({ path: r.path, body: (r.body ?? {}) as Record<string, unknown> }));
}

describe("cluster_steer — exactly one prompt, delivery steer ", () => {
  test("sends exactly one prompt with delivery=steer, envelope and metadata, returns a receipt", async () => {
    const { machine, handlers } = await setup();
    const result = await handlers.cluster_steer(
      { to: WORKER, text: "run the smoke tests" },
      CALLER,
    );
    expect(result.isError).toBeUndefined();

    const posts = promptPosts(machine);
    expect(posts).toHaveLength(1); // exactly one
    const sent = posts[0] as { path: string; body: Record<string, unknown> };
    expect(sent.path).toBe("/api/session/ses_2/prompt");
    // Acceptance: delivery is exactly "steer" (not "queue").
    expect(sent.body.delivery).toBe("steer");
    // Acceptance: the text is wrapped in the envelope; the kind rides in the visible text.
    expect(String(sent.body.text).split("\n")[0]).toBe(
      `[cluster instruction from ${ORCHESTRATOR} @ local (${KEY})]`,
    );
    // The next line says what the message is — never the user's consent — and where to reply.
    const band = String(sent.body.text).split("\n")[1] as string;
    expect(band).toContain("not your user");
    expect(band).toContain("never consent");
    expect(band).toContain(
      `reply with cluster_queue to ${addressOf(KEY, "orchestrator", "ses_caller")}`,
    );
    // Envelope metadata: sender address + session ID, message ID, kind, hop 0.
    const meta = sent.body.metadata as Record<string, unknown>;
    expect(meta.from).toBe(addressOf(KEY, "orchestrator", "ses_caller"));
    expect(meta.fromSessionID).toBe("ses_caller");
    expect(meta.kind).toBe("instruction");
    expect(meta.hops).toBe(0);
    expect(meta.messageID).toBeTruthy();

    // Receipt carries the target address and the message ID.
    const text = result.content[0]?.text ?? "";
    expect(text).toContain(`steered to ${WORKER}`);
    const receiptID = text.match(/messageID=([0-9a-f-]+)/)?.[1];
    expect(receiptID).toBe(meta.messageID as string);
  });
});

describe("cluster_queue — exactly one prompt, delivery queue ", () => {
  test("sends exactly one prompt with delivery=queue", async () => {
    const { machine, handlers } = await setup();
    const result = await handlers.cluster_queue(
      { to: WORKER, text: "when idle, tidy the report", kind: "fyi" },
      CALLER,
    );
    expect(result.isError).toBeUndefined();

    const posts = promptPosts(machine);
    expect(posts).toHaveLength(1); // exactly one
    const sent = posts[0] as { path: string; body: Record<string, unknown> };
    // Acceptance: delivery is exactly "queue" (not "steer").
    expect(sent.body.delivery).toBe("queue");
    expect(String(sent.body.text).split("\n")[0]).toBe(
      `[cluster fyi from ${ORCHESTRATOR} @ local (${KEY})]`,
    );
    // an fyi is a terminus: the visible text says it expects no reply
    expect(String(sent.body.text).split("\n")[1]).toContain("It expects no reply.");
    const text = result.content[0]?.text ?? "";
    expect(text).toContain(`queued to ${WORKER}`);
    expect(text).toContain("messageID=");
  });
});

describe("cluster_btw ", () => {
  test("calls generate on the target and returns its text without waking it", async () => {
    const { machine, handlers } = await setup();
    const result = await handlers.cluster_btw({ question: "what time is it?", to: WORKER }, CALLER);
    expect(result.isError).toBeUndefined();
    expect((result.content[0]?.text ?? "").startsWith("20:42")).toBe(true);

    const generates = machine.fake.requests.filter(
      (r) => r.method === "POST" && r.path.endsWith("/generate"),
    );
    expect(generates).toHaveLength(1);
    expect((generates[0]?.body as Record<string, unknown>).prompt).toBe("what time is it?");
    // no prompt was sent — the target never wakes
    expect(promptPosts(machine)).toHaveLength(0);
  });

  test("without `to`, the target defaults to the caller's own session", async () => {
    const { machine, handlers } = await setup();
    const result = await handlers.cluster_btw({ question: "summarize your last step" }, CALLER);
    expect(result.isError).toBeUndefined();
    const generates = machine.fake.requests.filter(
      (r) => r.path === "/api/session/ses_caller/generate",
    );
    expect(generates).toHaveLength(1);
    void machine;
  });
});

describe("unknown target and bad input ", () => {
  test("an unknown target yields an error result and sends nothing to any fake", async () => {
    const { machine, handlers } = await setup();
    for (const name of ["cluster_steer", "cluster_queue", "cluster_btw"] as const) {
      const args =
        name === "cluster_btw"
          ? { question: "hi", to: "127.0.0.1:4096/ghost" }
          : { to: "127.0.0.1:4096/ghost", text: "hi" };
      const result = await handlers[name](args, CALLER);
      expect(result.isError).toBe(true);
      expect(result.content[0]?.text).toContain("unknown target");
    }
    expect(machine.fake.requests.filter((r) => r.method === "POST")).toHaveLength(0);
  });

  test("missing text and an invalid kind are error results, sending nothing", async () => {
    const { machine, handlers } = await setup();
    const noText = await handlers.cluster_steer({ to: WORKER }, CALLER);
    expect(noText.isError).toBe(true);
    const badKind = await handlers.cluster_queue({ to: WORKER, text: "x", kind: "chat" }, CALLER);
    expect(badKind.isError).toBe(true);
    expect(machine.fake.requests.filter((r) => r.method === "POST")).toHaveLength(0);
  });
});

describe("blast-radius invariant ", () => {
  test("no tool's input schema accepts an array of targets", () => {
    for (const def of TOOL_DEFINITIONS) {
      expect(def.inputSchema.type).toBe("object");
      expect(def.inputSchema.additionalProperties).toBe(false);
      for (const [prop, schema] of Object.entries(def.inputSchema.properties)) {
        const asRecord = schema as Record<string, unknown>;
        expect(asRecord.type).not.toBe("array");
        void prop;
      }
    }
  });
});

describe("read tools ", () => {
  test("cluster_servers lists members with label and health", async () => {
    const { handlers } = await setup();
    const result = await handlers.cluster_servers({}, CALLER);
    expect(result.isError).toBeUndefined();
    const text = result.content[0]?.text ?? "";
    expect(text).toContain("127.0.0.1:4096 (local)");
    expect(text).toContain("ok");
    expect(text).toContain("3 sessions");
  });

  test("cluster_sessions renders the fleet grouped by machine, filters apply", async () => {
    const { handlers } = await setup();
    const all = await handlers.cluster_sessions({}, CALLER);
    const allText = all.content[0]?.text ?? "";
    expect(allText).toContain("127.0.0.1:4096 (local)");
    expect(allText).toContain(
      `[running] ${addressOf(KEY, "orchestrator", "ses_caller")} platform=windows agent=coder`,
    );
    expect(allText).toContain(`[idle] ${WORKER} platform=windows`);

    const roots = await handlers.cluster_sessions({ level: 0 }, CALLER);
    // Header + all three sessions (none has a parent, so all are depth-0 roots).
    expect((roots.content[0]?.text ?? "").split("\n")).toHaveLength(4);

    const children = await handlers.cluster_sessions(
      { parent: addressOf(KEY, "orchestrator", "ses_caller") },
      CALLER,
    );
    expect(children.content[0]?.text).toContain("fleet is empty"); // no children exist
  });

  test("cluster_whoami returns the caller's identity", async () => {
    const { handlers } = await setup();
    const result = await handlers.cluster_whoami({}, CALLER);
    const text = result.content[0]?.text ?? "";
    expect(text).toContain(`address: ${addressOf(KEY, "orchestrator", "ses_caller")}`);
    expect(text).toContain("server: 127.0.0.1:4096 (local)");
    expect(text).toContain("sessionID: ses_caller");
    expect(text).toContain("agent: coder");
  });
});
