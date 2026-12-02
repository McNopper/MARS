import { describe, expect, test } from "bun:test";
import { RateLimiter, type LimitsConfig } from "../src/core/limits.ts";
import { createToolHandlers, type ToolHandler, type ToolHandlers } from "../src/core/tools.ts";
import { Registry } from "../src/core/registry.ts";
import { createFakePort, type FakePortMachine } from "./fake-port.ts";
import { addressOf } from "./addresses.ts";

const BUILD = "192.168.1.20:4096";
const LAPTOP = "192.168.1.21:4096";
const SENDER_A = addressOf(BUILD, "sender-a", "ses_a");
const RECEIVER_B = addressOf(LAPTOP, "receiver-b", "ses_b");

const CALLER_A = { sessionID: "ses_a" };
const CALLER_A2 = { sessionID: "ses_a2" };

describe("RateLimiter with an injected clock ", () => {
  const config: LimitsConfig = {
    inbound: { max: 2, windowMs: 1000 },
    perPair: { max: 50, windowMs: 1000 },
  };

  test("a receiving session takes at most inbound.max per windowMs across ALL senders", () => {
    let now = 10_000;
    const limiter = new RateLimiter(config, () => now);
    expect(limiter.check("a", "receiver").allowed).toBe(true);
    expect(limiter.check("b", "receiver").allowed).toBe(true); // different sender, same receiver
    const third = limiter.check("c", "receiver");
    expect(third.allowed).toBe(false);
    expect(third.reason).toContain("inbound budget exhausted");
    expect(third.reason).toContain("receiver");
    // still full at the window's edge
    now = 10_999;
    expect(limiter.check("c", "receiver").allowed).toBe(false);
    // beyond the window it frees up
    now = 11_001;
    expect(limiter.check("c", "receiver").allowed).toBe(true);
  });

  test("a sender/receiver pair takes at most perPair.max per windowMs", () => {
    let now = 20_000;
    const limiter = new RateLimiter(
      { inbound: { max: 50, windowMs: 1000 }, perPair: { max: 1, windowMs: 1000 } },
      () => now,
    );
    expect(limiter.check("sender", "r1").allowed).toBe(true);
    const again = limiter.check("sender", "r1");
    expect(again.allowed).toBe(false);
    expect(again.reason).toContain("per-pair rate limit exhausted");
    // a different receiver is a different pair
    expect(limiter.check("sender", "r2").allowed).toBe(true);
    // the unordered pair: the reply direction counts as the same pair
    expect(limiter.check("r1", "sender").allowed).toBe(false);
    // and time heals
    now = 21_001;
    expect(limiter.check("sender", "r1").allowed).toBe(true);
  });

  test("self-sends count like any other message", () => {
    let now = 25_000;
    const limiter = new RateLimiter(
      { inbound: { max: 2, windowMs: 1000 }, perPair: { max: 2, windowMs: 1000 } },
      () => now,
    );
    expect(limiter.check("a", "a").allowed).toBe(true);
    expect(limiter.check("a", "a").allowed).toBe(true);
    const third = limiter.check("a", "a");
    expect(third.allowed).toBe(false);
    expect(third.reason).toContain("inbound budget exhausted");
    // and time heals
    now = 26_001;
    expect(limiter.check("a", "a").allowed).toBe(true);
  });

  test("hop count is never consulted — a ring lives within its budget", () => {
    const now = 30_000;
    const limiter = new RateLimiter(
      { inbound: { max: 20, windowMs: 1000 }, perPair: { max: 2, windowMs: 1000 } },
      () => now,
    );
    // a review ring a→b→c→a with rising hop counts: allowed while within budget
    expect(limiter.check("a", "b").allowed).toBe(true);
    expect(limiter.check("b", "c").allowed).toBe(true);
    expect(limiter.check("c", "a").allowed).toBe(true);
    expect(limiter.check("a", "b").allowed).toBe(true);
    // refused only when the pair budget runs out — never because of hops
    expect(limiter.check("a", "b").allowed).toBe(false);
  });

  test("invalid limits config throws", () => {
    expect(
      () =>
        new RateLimiter({ inbound: { max: 0, windowMs: 1000 }, perPair: { max: 1, windowMs: 1 } }),
    ).toThrow();
    expect(
      () => new RateLimiter({ inbound: { max: 5, windowMs: 0 }, perPair: { max: 1, windowMs: 1 } }),
    ).toThrow();
  });

  test("receivers and pairs whose window passed are forgotten once the maps grow", () => {
    // A long-running hub meets many addresses; the ones whose window closed
    // must not stay in memory forever.
    let now = 40_000;
    const limiter = new RateLimiter(config, () => now);
    for (let i = 0; i < 300; i++) limiter.check(`s${i}`, `r${i}`);
    expect(limiter.tracked).toBe(600);
    now = 41_001; // every window has passed
    limiter.check("s0", "r0"); // a check above the threshold sweeps first
    expect(limiter.tracked).toBe(2); // only s0 → r0 is left
    expect(limiter.check("x", "y").allowed).toBe(true);
    expect(limiter.tracked).toBe(4); // below the threshold nothing is swept
    now = 42_001;
    limiter.sweep();
    expect(limiter.tracked).toBe(0);
    // a budget is not resurrected by a sweep: the window is what frees it
    now = 43_000;
    expect(limiter.check("a", "b").allowed).toBe(true);
    expect(limiter.check("a2", "b").allowed).toBe(true);
    now = 43_500;
    limiter.sweep();
    expect(limiter.check("a3", "b").allowed).toBe(false);
  });
});

/** Two simulated machines and the tools over them, with the given limits. */
async function setup(limits: LimitsConfig): Promise<{
  handlers: ToolHandlers;
  build: FakePortMachine;
  laptop: FakePortMachine;
}> {
  const { port, machine } = createFakePort();
  const build = machine("192.168.1.20:4096", {
    platform: "windows",
    label: "build-server",
    sessions: [
      { id: "ses_a", title: "sender-a" },
      { id: "ses_a2", title: "sender-a2" },
    ],
  });
  const laptop = machine("192.168.1.21:4096", {
    platform: "windows",
    label: "laptop",
    sessions: [
      { id: "ses_b", title: "receiver-b" },
      { id: "ses_b2", title: "receiver-b2" },
    ],
  });
  const registry = new Registry();
  registry.update({ member: build.member, sessions: build.fake.sessionsState(), active: [] });
  registry.update({ member: laptop.member, sessions: laptop.fake.sessionsState(), active: [] });
  const handlers = createToolHandlers({
    members: [build.member, laptop.member],
    port,
    registry,
    limits: new RateLimiter(limits),
  });
  return { handlers, build, laptop };
}

describe("over the limit, the tools return an error result and send nothing ", () => {
  test("inbound budget exhausted on one machine blocks senders from the other machine", async () => {
    const { handlers, build, laptop } = await setup({
      inbound: { max: 1, windowMs: 60_000 },
      perPair: { max: 50, windowMs: 60_000 },
    });
    const steer = handlers.cluster_steer as ToolHandler;
    const first = await steer({ to: RECEIVER_B, text: "one" }, CALLER_A);
    expect(first.isError).toBeUndefined();

    const second = await steer({ to: RECEIVER_B, text: "two" }, CALLER_A2);
    expect(second.isError).toBe(true);
    expect(second.content[0]?.text).toContain("inbound budget exhausted");

    // exactly one prompt reached the laptop; nothing more was sent anywhere
    const laptopPosts = laptop.fake.requests.filter((r) => r.method === "POST");
    expect(laptopPosts).toHaveLength(1);
    const buildPosts = build.fake.requests.filter((r) => r.method === "POST");
    expect(buildPosts).toHaveLength(0);

    // queue is limited by the same budget
    const queued = (await handlers.cluster_queue({ to: RECEIVER_B, text: "three" }, CALLER_A2)) as {
      isError?: boolean;
    };
    expect(queued.isError).toBe(true);
    expect(laptop.fake.requests.filter((r) => r.method === "POST")).toHaveLength(1);
  });

  test("per-pair limit counts both directions as one pair across machines", async () => {
    const { handlers, laptop } = await setup({
      inbound: { max: 50, windowMs: 60_000 },
      perPair: { max: 1, windowMs: 60_000 },
    });
    const first = await handlers.cluster_steer({ to: RECEIVER_B, text: "ping" }, CALLER_A);
    expect(first.isError).toBeUndefined();
    // the reply direction (receiver-b → sender-a) hits the same pair
    const reply = await handlers.cluster_queue(
      { to: SENDER_A, text: "pong" },
      { sessionID: "ses_b" },
    );
    expect(reply.isError).toBe(true);
    expect(reply.content[0]?.text).toContain("per-pair rate limit exhausted");
    expect(laptop.fake.requests.filter((r) => r.method === "POST")).toHaveLength(1);
  });

  test("a message with a high hop count delivers — hops never cause a refusal", async () => {
    // The limiter never sees the metadata; prove the tool path delivers a
    // message whose ring would be deep by sending through a fresh pair.
    const { handlers, laptop } = await setup({
      inbound: { max: 50, windowMs: 60_000 },
      perPair: { max: 50, windowMs: 60_000 },
    });
    const result = await handlers.cluster_queue(
      { to: RECEIVER_B, text: "deep-ring hop 99" },
      CALLER_A,
    );
    expect(result.isError).toBeUndefined();
    const posts = laptop.fake.requests.filter((r) => r.method === "POST");
    expect(posts).toHaveLength(1);
    const meta = (posts[0]?.body as Record<string, unknown>).metadata as Record<string, unknown>;
    expect(meta.hops).toBe(0); // hop counting starts at 0 on every hub-stamped send
    expect(meta.messageID).toBeTruthy();
  });
});

describe("every delivery goes through the limiter ", () => {
  test("a side question is rated like a message: the receiver's budget and the pair's", async () => {
    const { handlers, laptop } = await setup({
      inbound: { max: 1, windowMs: 60_000 },
      perPair: { max: 50, windowMs: 60_000 },
    });
    const first = await handlers.cluster_btw({ question: "q", to: RECEIVER_B }, CALLER_A);
    expect(first.isError).toBeFalsy();
    expect(laptop.fake.requests.filter((r) => r.path.endsWith("/generate"))).toHaveLength(1);
    // the receiver's one message of budget was spent by the question
    const second = await handlers.cluster_btw({ question: "q", to: RECEIVER_B }, CALLER_A2);
    expect(second.isError).toBe(true);
    expect(second.content[0]?.text).toContain("inbound budget exhausted");
    expect(second.content[0]?.text).toContain("nothing was asked");
    expect(laptop.fake.requests.filter((r) => r.path.endsWith("/generate"))).toHaveLength(1);
    const queued = await handlers.cluster_queue({ to: RECEIVER_B, text: "x" }, CALLER_A2);
    expect(queued.isError).toBe(true);
    expect(laptop.fake.requests.filter((r) => r.path.endsWith("/prompt"))).toHaveLength(0);
  });

  test("cluster_btw needs the caller's identity: an anonymous question is refused", async () => {
    const { handlers, laptop } = await setup({
      inbound: { max: 50, windowMs: 60_000 },
      perPair: { max: 50, windowMs: 60_000 },
    });
    const result = await handlers.cluster_btw({ question: "q", to: RECEIVER_B }, {});
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("cluster_btw needs the caller's identity");
    expect(laptop.fake.requests).toHaveLength(0);
  });

  test("a subagent task spends the sender-to-child pair's budget like any message", async () => {
    const { handlers, build } = await setup({
      inbound: { max: 50, windowMs: 60_000 },
      perPair: { max: 1, windowMs: 60_000 },
    });
    const spawned = await handlers.cluster_subagent({ title: "child", task: "do it" }, CALLER_A);
    expect(spawned.isError).toBeFalsy();
    expect(spawned.content[0]?.text).toContain("task queued");
    const childAddress = (spawned.content[0]?.text ?? "").match(/spawned (\S+)/)?.[1] as string;
    expect(childAddress.startsWith(`${BUILD}/`)).toBe(true);
    // the task was the pair's one message
    const again = await handlers.cluster_queue({ to: childAddress, text: "and this" }, CALLER_A);
    expect(again.isError).toBe(true);
    expect(again.content[0]?.text).toContain("per-pair rate limit exhausted");
    expect(build.fake.requests.filter((r) => r.path.endsWith("/prompt"))).toHaveLength(1);
  });

  test("a copy-by-prompt seed spends the source-to-copy pair's budget like any message", async () => {
    const { port, machine } = createFakePort();
    const build = machine(BUILD, {
      platform: "windows",
      sessions: [{ id: "ses_a", title: "sender-a" }],
      messages: { ses_a: [{ id: "msg_s1", role: "user", text: "earlier" }] },
      exportUnavailable: true,
    });
    const laptop = machine(LAPTOP, { platform: "windows", sessions: [] });
    const registry = new Registry();
    registry.update({ member: build.member, sessions: build.fake.sessionsState(), active: [] });
    registry.update({ member: laptop.member, sessions: laptop.fake.sessionsState(), active: [] });
    const handlers = createToolHandlers({
      members: [build.member, laptop.member],
      port,
      registry,
      limits: new RateLimiter({
        inbound: { max: 50, windowMs: 60_000 },
        perPair: { max: 1, windowMs: 60_000 },
      }),
    });
    const forked = await handlers.cluster_fork({ of: SENDER_A, to: LAPTOP }, CALLER_A);
    expect(forked.isError).toBeFalsy();
    expect(forked.content[0]?.text).toContain("copy-by-prompt");
    const copyAddress = (forked.content[0]?.text ?? "").match(/→ (\S+) on/)?.[1] as string;
    expect(copyAddress.startsWith(`${LAPTOP}/`)).toBe(true);
    // the parked seed was the pair's one message
    const again = await handlers.cluster_queue({ to: copyAddress, text: "go" }, CALLER_A);
    expect(again.isError).toBe(true);
    expect(again.content[0]?.text).toContain("per-pair rate limit exhausted");
    expect(laptop.fake.requests.filter((r) => r.path.endsWith("/prompt"))).toHaveLength(1);
  });
});
