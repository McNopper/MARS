// Delivery: what the hub sends when it queues a message. With `wake: false`
// the message is parked in the target's inbox without starting it
// (docs/DESIGN.md §6, `cluster_queue`), and every delivery carries its message
// ID as the API's idempotency key, so a delivery whose answer was lost is
// retried without arriving twice (both seen live on 2026-12-02).
import { describe, expect, test } from "bun:test";
import { createToolHandlers } from "../src/core/tools.ts";
import { RateLimiter } from "../src/core/limits.ts";
import { Registry } from "../src/core/registry.ts";
import { createFakePort, type FakePortMachine } from "./fake-port.ts";
import { addressOf } from "./addresses.ts";

const KEY = "127.0.0.1:4096";

async function setup(options: { hangFirstSend?: boolean } = {}) {
  const { port, machine } = createFakePort();
  const m = machine(KEY, {
    platform: "windows",
    sessions: [
      { id: "ses_a", title: "sender" },
      { id: "ses_b", title: "receiver" },
    ],
    hangFirstSend: options.hangFirstSend,
  });
  const registry = new Registry();
  registry.update({ member: m.member, sessions: m.fake.sessionsState(), active: [] });
  const handlers = createToolHandlers({
    members: [m.member],
    port,
    registry,
    limits: new RateLimiter({
      inbound: { max: 100, windowMs: 1000 },
      perPair: { max: 100, windowMs: 1000 },
    }),
  });
  return { machine: m, handlers };
}

const SENDER = { sessionID: "ses_a" };
const RECEIVER = addressOf(KEY, "receiver", "ses_b");
const prompts = (machine: FakePortMachine) =>
  machine.fake.requests.filter(
    (r) => r.method === "POST" && r.path === "/api/session/ses_b/prompt",
  );

describe("cluster_queue with wake: false parks the message", () => {
  test("the prompt carries resume: false, nothing starts the target, and the message waits in its inbox", async () => {
    const { machine, handlers } = await setup();
    const result = await handlers.cluster_queue(
      { to: RECEIVER, text: "report: the migration finished", kind: "report", wake: false },
      SENDER,
    );
    expect(result.isError).toBeFalsy();
    const sent = prompts(machine)[0]?.body as Record<string, unknown>;
    expect(sent.resume).toBe(false);
    expect(sent.delivery).toBe("queue");
    expect(machine.fake.turnsStartedFor("ses_b")).toBe(0);
    expect(machine.fake.messagesFor("ses_b")).toHaveLength(0);
    expect(machine.fake.inboxFor("ses_b").map((item) => item.payload.text)).toHaveLength(1);
    // the receipt says that the target was not woken
    const receipt = result.content[0]?.text ?? "";
    expect(receipt).toContain(`queued to ${RECEIVER}`);
    expect(receipt).toContain("parked: the target is not woken");
  });

  test("the target reads the parked message first on its next run", async () => {
    const { machine, handlers } = await setup();
    await handlers.cluster_queue(
      { to: RECEIVER, text: "note for later", kind: "fyi", wake: false },
      SENDER,
    );
    await handlers.cluster_queue({ to: RECEIVER, text: "now act" }, SENDER);
    const transcript = machine.fake.messagesFor("ses_b").map((m) => m.text);
    expect(transcript).toHaveLength(2);
    expect(transcript[0]).toContain("note for later"); // delivered before the message that woke it
    expect(transcript[1]).toContain("now act");
    expect(machine.fake.turnsStartedFor("ses_b")).toBe(1);
    expect(machine.fake.inboxFor("ses_b")).toHaveLength(0);
  });

  test("by default the target is woken, and no resume field is sent", async () => {
    const { machine, handlers } = await setup();
    const result = await handlers.cluster_queue({ to: RECEIVER, text: "hello" }, SENDER);
    expect(result.isError).toBeFalsy();
    expect(Object.hasOwn(prompts(machine)[0]?.body as object, "resume")).toBe(false);
    expect(machine.fake.turnsStartedFor("ses_b")).toBe(1);
    expect(result.content[0]?.text).not.toContain("parked");
  });

  test("wake must be a boolean, and only cluster_queue has it", async () => {
    const { machine, handlers } = await setup();
    const bad = await handlers.cluster_queue(
      { to: RECEIVER, text: "x", wake: "no" as unknown as boolean },
      SENDER,
    );
    expect(bad.isError).toBe(true);
    expect(bad.content[0]?.text).toContain('"wake" must be a boolean');
    const onSteer = await handlers.cluster_steer({ to: RECEIVER, text: "x", wake: false }, SENDER);
    expect(onSteer.isError).toBe(true);
    expect(onSteer.content[0]?.text).toContain('"wake"'); // an unknown argument of cluster_steer
    expect(prompts(machine)).toHaveLength(0);
  });
});

describe("every delivery is idempotent", () => {
  test("the message ID of the receipt is the idempotency ID on the wire", async () => {
    const { machine, handlers } = await setup();
    const result = await handlers.cluster_queue({ to: RECEIVER, text: "hello" }, SENDER);
    const receiptID = (result.content[0]?.text ?? "").match(
      /messageID=([0-9a-f-]{36})/,
    )?.[1] as string;
    expect(receiptID).toHaveLength(36);
    expect((prompts(machine)[0]?.body as { id: string }).id).toBe(
      `msg_${receiptID.replace(/-/g, "")}`,
    );
  });

  test("when the first attempt's answer is lost, the hub retries with the same ID and nothing arrives twice", async () => {
    const { machine, handlers } = await setup({ hangFirstSend: true });
    const result = await handlers.cluster_queue({ to: RECEIVER, text: "exactly once" }, SENDER);
    expect(result.isError).toBeFalsy();
    const sent = prompts(machine);
    expect(sent).toHaveLength(2); // the attempt whose answer was lost, and the retry
    const first = sent[0]?.body as { id: string };
    const second = sent[1]?.body as { id: string };
    expect(first.id).toBe(second.id);
    expect(first.id).toMatch(/^msg_[0-9a-f]{32}$/);
    expect(
      machine.fake.messagesFor("ses_b").filter((m) => m.text.includes("exactly once")),
    ).toHaveLength(1);
  });
});
