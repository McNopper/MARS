// Cross-member lifecycle: fork copies and spawned children. The two
// simulated machines are separate session stores — a parentID from the other
// machine's store is rejected by the server, as a real one rejects it (seen
// live on 2026-12-02: HTTP 404).
import { describe, expect, test } from "bun:test";
import { createToolHandlers, type ToolHandlers } from "../src/core/tools.ts";
import { RateLimiter } from "../src/core/limits.ts";
import { Registry } from "../src/core/registry.ts";
import { PortError } from "../src/core/port.ts";
import { createFakePort, type ImportFault } from "./fake-port.ts";
import { addressOf } from "./addresses.ts";
import { renderTranscript } from "../src/core/tools.ts";
import type { HarnessMessage } from "../src/core/port.ts";

const CALLER = { sessionID: "ses_orch" };
const BUILD = "192.168.1.20:4096";
const LAPTOP = "192.168.1.21:4096";
const REPORT = addressOf(BUILD, "report", "ses_src");
const ORCH = addressOf(BUILD, "orchestrator", "ses_orch");
const SOURCE_DIRECTORY = "C:\\repos\\mars";

interface Drop {
  fn: () => void | Promise<void>;
  ms: number;
}

async function setup(
  options: {
    exportUnavailable?: boolean;
    importUnavailable?: boolean;
    laptopPlatform?: string;
    importFault?: ImportFault;
    /** The laptop's next session listing fails. */
    laptopListFault?: boolean;
  } = {},
): Promise<{
  port: ReturnType<typeof createFakePort>["port"];
  handlers: ToolHandlers;
  build: ReturnType<ReturnType<typeof createFakePort>["machine"]>;
  laptop: ReturnType<ReturnType<typeof createFakePort>["machine"]>;
  drops: Drop[];
}> {
  const { port, machine } = createFakePort();
  const build = machine(BUILD, {
    platform: "windows",
    label: "build-server",
    sessions: [
      { id: "ses_orch", title: "orchestrator", agent: "coder" },
      { id: "ses_src", title: "report", agent: "coder" },
    ],
    messages: {
      ses_src: [
        { id: "msg_seed0000000000000000000000001", role: "user", text: "start the report" },
        { id: "msg_seed0000000000000000000000002", role: "assistant", text: "report drafted" },
      ],
    },
    exportUnavailable: options.exportUnavailable,
  });
  const laptop = machine(LAPTOP, {
    platform: options.laptopPlatform ?? "windows",
    label: "laptop",
    sessions: [],
    importUnavailable: options.importUnavailable,
    importFault: options.importFault,
    listFault: options.laptopListFault === true ? "fail" : undefined,
  });
  const registry = new Registry();
  registry.update({ member: build.member, sessions: build.fake.sessionsState(), active: [] });
  registry.update({ member: laptop.member, sessions: laptop.fake.sessionsState(), active: [] });

  const drops: Drop[] = [];
  const handlers = createToolHandlers({
    members: [build.member, laptop.member],
    port,
    registry,
    limits: new RateLimiter({
      inbound: { max: 50, windowMs: 60_000 },
      perPair: { max: 50, windowMs: 60_000 },
    }),
    // injected drop scheduler: deterministic, no real timers
    scheduleDrop: (fn, ms) => {
      drops.push({ fn, ms });
    },
  });
  return { port, handlers, build, laptop, drops };
}

describe("cluster_fork on the same machine uses the native fork call ", () => {
  test("native fork: POST /fork on the source server, copy stays there", async () => {
    const { handlers, build, laptop } = await setup();
    const result = await handlers.cluster_fork({ of: REPORT }, CALLER);
    expect(result.isError).toBeUndefined();

    const forks = build.fake.requests.filter(
      (r) => r.method === "POST" && r.path === "/api/session/ses_src/fork",
    );
    expect(forks).toHaveLength(1);
    // the laptop is not touched at all
    expect(laptop.fake.requests).toHaveLength(0);

    const receipt = result.content[0]?.text ?? "";
    expect(receipt).toContain("native fork");
    // The server titles a fork "<title> (fork #N)" — an address with spaces
    // before the name grammar, now a slug plus suffix.
    const forked = build.fake.sessionsState().find((s) => s.parentID === "ses_src") as {
      id: string;
      title?: string;
    };
    expect(forked.title).toBe("report (fork #1)");
    const forkAddress = addressOf(BUILD, forked.title, forked.id);
    expect(forkAddress).not.toContain(" ");
    // the forked session appears under the source's canonical server key
    expect(receipt).toContain(`→ ${forkAddress}`);
  });
});

describe("cluster_fork onto another machine copies the session ", () => {
  test("the history itself is copied, through export and import; the copy is not woken", async () => {
    const { handlers, build, laptop } = await setup();
    const result = await handlers.cluster_fork({ of: REPORT, to: LAPTOP }, CALLER);
    expect(result.isError).toBeUndefined();

    // 1. the transcript is exported from the source
    const exports = build.fake.requests.filter(
      (r) => r.method === "GET" && r.path === "/api/experimental/session/ses_src/export",
    );
    expect(exports).toHaveLength(1);

    // 2. imported on the target: a fresh ID, a title derived from the source,
    //    no native parent, the hub's lineage edge, the source's directory
    const imports = laptop.fake.requests.filter(
      (r) => r.method === "POST" && r.path === "/api/experimental/session/import",
    );
    expect(imports).toHaveLength(1);
    const body = imports[0]?.body as {
      info: Record<string, unknown>;
      messages: unknown[];
      location: { directory: string };
    };
    expect(String(body.info.id)).toMatch(/^ses_[0-9a-f]{26}$/);
    expect(body.info.id).not.toBe("ses_src");
    expect(body.info.title).toBe("report (fork copy)");
    expect(body.info.parentID).toBeUndefined();
    expect(body.info.metadata).toEqual({
      mars: { parentSessionID: "ses_src", parentServer: BUILD, parent: REPORT },
    });
    expect(body.location).toEqual({ directory: SOURCE_DIRECTORY });
    expect(body.messages).toHaveLength(2);
    // Every message gets a fresh ID: the source keeps its own, and a store
    // holds each message ID once — a second copy could not be imported otherwise.
    for (const message of body.messages) {
      expect((message as { id: string }).id).toMatch(/^msg_[0-9a-f]{32}$/);
    }
    expect(JSON.stringify(body.messages)).not.toContain("msg_seed");

    // 3. the copy holds the history and nothing started it
    const copy = laptop.fake.sessionsState().find((s) => s.title === "report (fork copy)") as {
      id: string;
    };
    expect(copy.id).toBe(body.info.id as string);
    expect(laptop.fake.messagesFor(copy.id)).toHaveLength(2);
    expect(laptop.fake.turnsStartedFor(copy.id)).toBe(0);
    expect(
      laptop.fake.requests.filter((r) => r.method === "POST" && r.path.endsWith("/prompt")),
    ).toHaveLength(0);

    // 4. the original is never modified — no prompt, no delete on the source
    expect(build.fake.requests.filter((r) => r.method === "POST")).toHaveLength(0);
    expect(build.fake.requests.filter((r) => r.method === "DELETE")).toHaveLength(0);

    // the receipt names the new canonical address and says what the copy is
    const receipt = result.content[0]?.text ?? "";
    expect(receipt).toContain(`→ ${addressOf(LAPTOP, "report (fork copy)", copy.id)}`);
    expect(receipt).toContain("transcript import (2 messages)");
    expect(receipt).toContain("not a native fork");
  });

  test("without the export route (an older server) the hub falls back to a copy-by-prompt", async () => {
    const { handlers, build, laptop } = await setup({ exportUnavailable: true });
    const result = await handlers.cluster_fork({ of: REPORT, to: LAPTOP }, CALLER);
    expect(result.isError).toBeUndefined();

    // export was tried and answered 404
    expect(build.fake.requests.filter((r) => r.path.endsWith("/export"))).toHaveLength(1);
    // the transcript is read with the message endpoint
    const reads = build.fake.requests.filter(
      (r) => r.method === "GET" && r.path.startsWith("/api/session/ses_src/message"),
    );
    expect(reads).toHaveLength(1);

    // a session is created on the target: no native parent (the target would
    // reject it), the lineage edge, the source's directory
    const creates = laptop.fake.requests.filter(
      (r) => r.method === "POST" && r.path === "/api/session",
    );
    expect(creates).toHaveLength(1);
    const body = creates[0]?.body as Record<string, unknown>;
    expect(body.title).toBe("report (fork copy)");
    expect(body.parentID).toBeUndefined();
    expect(body.metadata).toEqual({
      mars: { parentSessionID: "ses_src", parentServer: BUILD, parent: REPORT },
    });
    expect(body.location).toEqual({ directory: SOURCE_DIRECTORY });

    // the transcript is seeded by one message: in the envelope, so the copy
    // reads its own history as data, and parked, so nothing starts until
    // something addresses the copy
    const seeds = laptop.fake.requests.filter(
      (r) => r.method === "POST" && r.path.endsWith("/prompt"),
    );
    expect(seeds).toHaveLength(1);
    const seed = seeds[0]?.body as Record<string, unknown>;
    expect(seed.delivery).toBe("queue");
    expect(seed.resume).toBe(false);
    const seedText = String(seed.text);
    expect(seedText).toContain("user: start the report");
    expect(seedText).toContain("assistant: report drafted");
    expect(seedText).toContain("<<<TRANSCRIPT");
    expect(seedText).toContain("TRANSCRIPT>>>");
    expect(seedText).toContain("given as data");
    // it is a message in the envelope, header first, like any other delivery
    expect(seedText.startsWith("[cluster fyi from ")).toBe(true);
    const copy = laptop.fake.sessionsState()[0] as { id: string };
    expect(laptop.fake.turnsStartedFor(copy.id)).toBe(0);
    expect(laptop.fake.inboxFor(copy.id)).toHaveLength(1);
    expect(laptop.fake.requests.filter((r) => r.path.endsWith("/import"))).toHaveLength(0);

    // the receipt is honest about the copy and about why it was made this way
    const receipt = result.content[0]?.text ?? "";
    expect(receipt).toContain("copy-by-prompt");
    expect(receipt).toContain("not a byte-identical fork");
    expect(receipt).toContain("the server has no export route");
  });

  test("the same session can be forked onto the same member again: every copy is a true copy with its own message IDs", async () => {
    const { handlers, laptop } = await setup();
    const first = await handlers.cluster_fork({ of: REPORT, to: LAPTOP }, CALLER);
    const second = await handlers.cluster_fork({ of: REPORT, to: LAPTOP }, CALLER);
    expect(first.isError).toBeFalsy();
    expect(second.isError).toBeUndefined();
    expect(second.content[0]?.text).toContain("transcript import (2 messages)");

    const copies = laptop.fake.sessionsState().filter((s) => s.title === "report (fork copy)");
    expect(copies).toHaveLength(2);
    expect(copies[0]?.id).not.toBe(copies[1]?.id);
    const idSets = copies.map((copy) =>
      laptop.fake
        .messagesFor(copy.id)
        .map((m) => m.id)
        .sort(),
    );
    expect(idSets[0]).not.toEqual(idSets[1]);
    expect(idSets[0]).toHaveLength(2);
    expect(idSets[1]).toHaveLength(2);
    // and nothing fell back to a seeded prompt
    expect(
      laptop.fake.requests.filter((r) => r.method === "POST" && r.path.endsWith("/prompt")),
    ).toHaveLength(0);
  });

  test("a refused import falls back to a copy-by-prompt, and the receipt says why", async () => {
    const { handlers, laptop } = await setup({ importUnavailable: true });
    const result = await handlers.cluster_fork({ of: REPORT, to: LAPTOP }, CALLER);
    expect(result.isError).toBeUndefined();
    const receipt = result.content[0]?.text ?? "";
    expect(receipt).toContain("copy-by-prompt");
    expect(receipt).toContain("the history could not be imported");
    expect(
      laptop.fake.requests.filter((r) => r.method === "POST" && r.path.endsWith("/prompt")),
    ).toHaveLength(1);
    expect(laptop.fake.sessionsState()).toHaveLength(1);
  });

  test("an import that failed after the copy landed is not repeated: the hub finds the copy by the ID it chose", async () => {
    // A failed import does not prove that nothing was created. Before doing
    // anything else the hub looks for the copy it asked for, by the ID it
    // generated itself, and reports it instead of making a second one.
    for (const importFault of ["failAfterCreate", "loseAfterCreate"] as const) {
      const { handlers, laptop } = await setup({ importFault });
      const result = await handlers.cluster_fork({ of: REPORT, to: LAPTOP }, CALLER);
      expect(result.isError).toBeUndefined();
      const receipt = result.content[0]?.text ?? "";
      expect(receipt).toContain("the server's answer was lost");
      const copies = laptop.fake.sessionsState().filter((s) => s.title === "report (fork copy)");
      expect(copies).toHaveLength(1);
      expect(receipt).toContain(addressOf(LAPTOP, "report (fork copy)", copies[0]?.id as string));
      expect(laptop.fake.messagesFor(copies[0]?.id as string)).toHaveLength(2);
      // one import, no second copy by any route, and nothing sent
      expect(laptop.fake.requests.filter((r) => r.path.endsWith("/import"))).toHaveLength(1);
      expect(
        laptop.fake.requests.filter((r) => r.method === "POST" && r.path === "/api/session"),
      ).toHaveLength(0);
      expect(laptop.fake.requests.filter((r) => r.path.endsWith("/prompt"))).toHaveLength(0);
    }
  });

  test("a server error that created nothing is not papered over by a second copy", async () => {
    // A 5xx says the server is unwell, not that the request was refused: the
    // hub does not build a lesser copy on top of it.
    const { handlers, laptop } = await setup({ importFault: "fail" });
    const result = await handlers.cluster_fork({ of: REPORT, to: LAPTOP }, CALLER);
    expect(result.isError).toBe(true);
    const text = result.content[0]?.text ?? "";
    expect(text).toContain("nothing was forked");
    expect(text).toContain("HTTP 500");
    // the hub looked for the copy it asked for before concluding
    expect(
      laptop.fake.requests.filter((r) => r.method === "GET" && r.path.startsWith("/api/session")),
    ).toHaveLength(1);
    expect(laptop.fake.sessionsState()).toHaveLength(0);
    expect(laptop.fake.requests.filter((r) => r.path.endsWith("/prompt"))).toHaveLength(0);
  });

  test("when the hub cannot tell whether the copy exists, it says so and makes no second one", async () => {
    const { handlers, laptop } = await setup({
      importFault: "loseAfterCreate",
      laptopListFault: true,
    });
    const result = await handlers.cluster_fork({ of: REPORT, to: LAPTOP }, CALLER);
    expect(result.isError).toBe(true);
    const text = result.content[0]?.text ?? "";
    expect(text).toContain("could not tell whether it exists");
    const copy = laptop.fake.sessionsState()[0] as { id: string };
    expect(text).toContain(copy.id);
    expect(text).toContain("cluster_sessions");
    expect(laptop.fake.sessionsState()).toHaveLength(1);
    // only the import was ever posted
    expect(laptop.fake.requests.filter((r) => r.method === "POST")).toHaveLength(1);
    expect(laptop.fake.requests.filter((r) => r.path.endsWith("/prompt"))).toHaveLength(0);
  });

  test("a copy whose directory is outside the target's roots is refused before anything is created", async () => {
    const { handlers, laptop } = await setup({ laptopPlatform: "linux" });
    const result = await handlers.cluster_fork({ of: REPORT, to: LAPTOP }, CALLER);
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(SOURCE_DIRECTORY);
    expect(result.content[0]?.text).toContain(`outside every root of ${LAPTOP}`);
    expect(result.content[0]?.text).toContain("nothing was forked");
    expect(laptop.fake.requests).toHaveLength(0);
  });
});

describe("ephemeral forks are deleted after their TTL ", () => {
  test("the drop is scheduled with ttlSeconds*1000 and deletes the copy on the target machine", async () => {
    const { handlers, build, laptop, drops } = await setup();
    const result = await handlers.cluster_fork(
      { of: REPORT, to: LAPTOP, ephemeral: true, ttlSeconds: 30 },
      CALLER,
    );
    expect(result.isError).toBeUndefined();
    const receipt = result.content[0]?.text ?? "";
    expect(receipt).toContain("ephemeral, drops in 30s");

    expect(drops).toHaveLength(1);
    expect(drops[0]?.ms).toBe(30_000); // seconds → ms

    // nothing deleted yet
    expect(laptop.fake.requests.filter((r) => r.method === "DELETE")).toHaveLength(0);

    // the TTL fires → DELETE of the imported copy on the target machine only
    await drops[0]?.fn();
    const deletes = laptop.fake.requests.filter((r) => r.method === "DELETE");
    expect(deletes).toHaveLength(1);
    expect(deletes[0]?.path).toMatch(/^\/api\/session\/ses_[0-9a-f]{26}$/);
    expect(laptop.fake.sessionsState()).toHaveLength(0);
    expect(build.fake.requests.filter((r) => r.method === "DELETE")).toHaveLength(0);
  });

  test("native same-machine forks can be ephemeral too", async () => {
    const { handlers, build, laptop, drops } = await setup();
    const result = await handlers.cluster_fork(
      { of: REPORT, ephemeral: true, ttlSeconds: 5 },
      CALLER,
    );
    expect(result.isError).toBeUndefined();
    expect(drops).toHaveLength(1);
    expect(drops[0]?.ms).toBe(5_000);
    await drops[0]?.fn();
    expect(build.fake.requests.filter((r) => r.method === "DELETE")).toHaveLength(1);
    expect(laptop.fake.requests.filter((r) => r.method === "DELETE")).toHaveLength(0);
  });
});

describe("cluster_subagent across machines ", () => {
  test("the premise: a server rejects a parentID from another session store, as a real one does", async () => {
    const { port, laptop } = await setup();
    let status: number | undefined;
    try {
      await port.create(laptop.member, { title: "x", parentId: "ses_orch" });
    } catch (error) {
      status = (error as PortError).status;
    }
    expect(status).toBe(404);
  });

  test("spawning on another machine: no native parentID — the hub records the lineage on the child", async () => {
    const { handlers, build, laptop } = await setup();
    const result = await handlers.cluster_subagent(
      { server: LAPTOP, agent: "reviewer", title: "helper" },
      CALLER,
    );
    expect(result.isError).toBeUndefined();

    const creates = laptop.fake.requests.filter(
      (r) => r.method === "POST" && r.path === "/api/session",
    );
    expect(creates).toHaveLength(1);
    const body = creates[0]?.body as Record<string, unknown>;
    expect(body.parentID).toBeUndefined(); // the target would reject a foreign parent
    expect(body.metadata).toEqual({
      mars: { parentSessionID: "ses_orch", parentServer: BUILD, parent: ORCH },
    });
    expect(body.agent).toBe("reviewer");
    expect(body.title).toBe("helper");
    // The child runs in the caller's directory when the target holds that path
    // too, so that it is in scope by its own directory: the recorded edge
    // never confers scope, because any client can write that metadata.
    expect(body.location).toEqual({ directory: "C:\\repos\\mars" });

    const created = laptop.fake.sessionsState().find((s) => s.title === "helper") as { id: string };
    const receipt = result.content[0]?.text ?? "";
    expect(receipt).toContain(`spawned ${addressOf(LAPTOP, "helper", created.id)}`);
    expect(receipt).toContain("parent=ses_orch");
    expect(receipt).toContain("lineage recorded by the hub");
    expect(receipt).toContain("no native report-back");
    expect(build.fake.requests.filter((r) => r.method === "POST")).toHaveLength(0);
  });

  test("the recorded edge forms one global tree: the child is listed under its parent on the other machine", async () => {
    const { handlers, laptop } = await setup();
    const result = await handlers.cluster_subagent({ server: LAPTOP, title: "helper" }, CALLER);
    expect(result.isError).toBeUndefined();
    const children = await handlers.cluster_sessions({ parent: ORCH }, {});
    const text = children.content[0]?.text ?? "";
    const created = laptop.fake.sessionsState().find((s) => s.title === "helper") as { id: string };
    expect(text).toContain(addressOf(LAPTOP, "helper", created.id));
    expect(text).toContain("depth=1");
  });

  test("onto a member whose roots do not hold the caller's directory, the child runs in that member's first root", async () => {
    const { handlers, laptop } = await setup({ laptopPlatform: "linux" });
    const result = await handlers.cluster_subagent(
      { server: LAPTOP, agent: "reviewer", title: "helper" },
      CALLER,
    );
    expect(result.isError).toBeUndefined();
    const create = laptop.fake.requests.find((r) => r.path === "/api/session");
    expect((create?.body as Record<string, unknown>).location).toEqual({
      directory: "/home/dev/repos",
    });
    // and the child is addressable at once
    const created = laptop.fake.sessionsState().find((s) => s.title === "helper") as {
      id: string;
    };
    expect(result.content[0]?.text).toContain(`spawned ${addressOf(LAPTOP, "helper", created.id)}`);
  });

  test("the parent cannot be chosen: a parentID argument is refused by name, and nothing is created", async () => {
    const { handlers, build, laptop } = await setup();
    const result = await handlers.cluster_subagent(
      { server: LAPTOP, title: "helper", parentID: "ses_orch" },
      CALLER,
    );
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain('"parentID"');
    expect(laptop.fake.requests.filter((r) => r.method === "POST")).toHaveLength(0);
    expect(build.fake.requests.filter((r) => r.method === "POST")).toHaveLength(0);
  });

  test("spawning on the caller's own machine keeps the native parentID and its report-back", async () => {
    const { handlers, build, laptop } = await setup();
    const result = await handlers.cluster_subagent(
      { server: BUILD, title: "local-helper" },
      CALLER,
    );
    expect(result.isError).toBeUndefined();
    const create = build.fake.requests.find(
      (r) => r.method === "POST" && r.path === "/api/session",
    );
    const body = create?.body as Record<string, unknown>;
    expect(body.parentID).toBe("ses_orch");
    expect(body.metadata).toBeUndefined();
    expect(result.content[0]?.text).toContain("child reports back and wakes its parent natively");
    expect(laptop.fake.requests).toHaveLength(0);
  });

  test("a bare-string model is rejected before anything is sent (needs id AND providerID)", async () => {
    const { handlers, build, laptop } = await setup();
    const result = await handlers.cluster_subagent(
      { server: LAPTOP, title: "helper", model: "claude-sonnet-4" },
      CALLER,
    );
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("providerID");
    expect(laptop.fake.requests.filter((r) => r.method === "POST")).toHaveLength(0);
    expect(build.fake.requests.filter((r) => r.method === "POST")).toHaveLength(0);

    // the correct object shape reaches the API exactly as sent
    const ok = await handlers.cluster_subagent(
      {
        server: LAPTOP,
        title: "helper",
        model: { id: "claude-sonnet-4", providerID: "anthropic", variant: "latest" },
      },
      CALLER,
    );
    expect(ok.isError).toBeUndefined();
    const creates = laptop.fake.requests.filter(
      (r) => r.method === "POST" && r.path === "/api/session",
    );
    const body = creates[0]?.body as Record<string, unknown>;
    expect(body.model).toEqual({
      id: "claude-sonnet-4",
      providerID: "anthropic",
      variant: "latest",
    });
  });
});

describe("the transcript renderer reads the published record shape", () => {
  test("user text, assistant content parts; records without text are left out", () => {
    // `type` is the role; a user record carries `text`, an assistant record its
    // text under `content` parts. Steps without a text part carry nothing to
    // copy, and are skipped rather than dumped as JSON.
    const lines = renderTranscript([
      { id: "m1", type: "user", text: "one" },
      { id: "m2", type: "assistant", content: [{ type: "text", text: "two" }] },
      {
        id: "m3",
        type: "assistant",
        content: [
          { type: "text", text: "three" },
          { type: "tool", tool: "bash", state: { status: "completed" } },
        ],
      },
      { id: "m4", type: "assistant", content: [{ type: "tool", tool: "bash" }] },
      { id: "m5", type: "user", text: "   " },
      { id: "m6", type: "idle" },
      { id: "m7", role: "user", text: "seven" },
    ] as unknown as HarnessMessage[]);
    expect(lines).toEqual(["user: one", "assistant: two", "assistant: three", "user: seven"]);
  });
});
