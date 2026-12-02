// The HarnessPort contract suite: written ONCE against the port interface and
// run twice — against the in-memory fake port, and against the OpenCode
// adapter over the HTTP fake. A future adapter reuses it unchanged: it pins
// what ANY HarnessPort must do (docs/DESIGN.md §5, "Harness boundary").
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { PortError, type HarnessPort, type Member } from "../src/core/port.ts";
import { defaultLocationFor } from "./locations.ts";
import { OpenCodeAdapter } from "../src/harness/opencode/adapter.ts";
import { createFakePort, type FakeMachineSpec } from "./fake-port.ts";
import { startMachine, type Machine } from "./fake-opencode.ts";

interface ContractFake {
  requests: Array<{ method: string; path: string; body: unknown }>;
  sessionsState(): Array<{
    id: string;
    parentID?: string;
    title?: string;
    location?: { directory?: string };
    metadata?: Record<string, unknown>;
  }>;
  messagesFor(sessionID: string): Array<{ id: string; text?: string }>;
  inboxFor(sessionID: string): Array<{ id: string; payload: { text: string } }>;
  turnsStartedFor(sessionID: string): number;
}

interface ContractMachine {
  key: string;
  member: Member;
  fake: ContractFake;
}

interface ContractSpec {
  platform?: string;
  sessions?: Array<{
    id: string;
    parentID?: string;
    title?: string;
    location?: { directory?: string };
    metadata?: Record<string, unknown>;
  }>;
  activeIDs?: string[];
  messages?: Record<string, Array<{ id: string; role: "user" | "assistant"; text: string }>>;
  generateText?: string;
  hostname?: string;
  version?: string;
  exportUnavailable?: boolean;
  importUnavailable?: boolean;
  /** The first send's answer is lost after being applied. */
  hangFirstSend?: boolean;
}

interface ContractHarness {
  port: HarnessPort;
  machine(key: string, spec?: ContractSpec): Promise<ContractMachine>;
  stop(): Promise<void>;
}

function fakeHarness(): ContractHarness {
  const { port, machine } = createFakePort();
  return {
    port,
    async machine(key, spec) {
      return machine(key, spec as FakeMachineSpec);
    },
    async stop() {},
  };
}

/** The OpenCode adapter over the HTTP fake: the same contract, over the wire. */
function adapterHarness(): ContractHarness {
  const machines: Machine[] = [];
  const connections = new Map<string, { url: string; password?: string }>();
  const port = new OpenCodeAdapter(connections, { promptTimeoutMs: 120 });
  return {
    port,
    async machine(key, spec) {
      const defaults = defaultLocationFor(spec?.platform ?? "windows");
      const m = await startMachine({
        key,
        platform: spec?.platform ?? "windows",
        sessions: spec?.sessions as never,
        activeIDs: spec?.activeIDs,
        messages: spec?.messages as never,
        generateText: spec?.generateText,
        hostname: spec?.hostname,
        version: spec?.version,
        exportUnavailable: spec?.exportUnavailable,
        importUnavailable: spec?.importUnavailable,
        hangFirstPromptMs: spec?.hangFirstSend === true ? 500 : undefined,
        directory: defaults.directory,
        roots: defaults.roots,
      });
      machines.push(m);
      connections.set(key, { url: m.fake.url });
      return { key, member: m.member, fake: m.fake };
    },
    async stop() {
      while (machines.length > 0) await (machines.pop() as Machine).fake.stop();
    },
  };
}

/** The HTTP status a rejected port call carried (undefined when it resolved). */
async function statusOf(promise: Promise<unknown>): Promise<number | undefined> {
  try {
    await promise;
    return undefined;
  } catch (error) {
    expect(error).toBeInstanceOf(PortError);
    return (error as PortError).status;
  }
}

const ENVELOPE_METADATA = {
  from: "192.168.1.20:4096/sender",
  fromSessionID: "ses_a",
  messageID: "m-1",
  kind: "instruction",
  hops: 0,
};

function contractSuite(label: string, make: () => ContractHarness): void {
  describe(`HarnessPort contract — ${label}`, () => {
    let h: ContractHarness;
    beforeEach(() => {
      h = make();
    });
    afterEach(async () => {
      await h.stop();
    });

    test("the port names its harness and declares what it can do", () => {
      expect(typeof h.port.name).toBe("string");
      expect(h.port.name.length).toBeGreaterThan(0);
      expect(typeof h.port.capabilities.interrupt).toBe("boolean");
      expect(typeof h.port.capabilities.transientAsk).toBe("boolean");
      expect(typeof h.port.capabilities.transcriptCopy).toBe("boolean");
    });

    test("listSessions returns the member's sessions with location and metadata", async () => {
      const m = await h.machine("192.168.1.20:4096", {
        sessions: [
          {
            id: "ses_1",
            title: "worker-1",
            location: { directory: "C:\\repos\\mars" },
            metadata: { mars: { note: "kept" } },
          },
          { id: "ses_2", parentID: "ses_1", title: "reviewer" },
        ],
      });
      const sessions = await h.port.listSessions(m.member);
      expect(sessions.map((s) => s.id)).toEqual(["ses_1", "ses_2"]);
      expect(sessions[0]?.title).toBe("worker-1");
      expect(sessions[0]?.location?.directory).toBe("C:\\repos\\mars");
      expect(sessions[0]?.metadata).toEqual({ mars: { note: "kept" } });
      expect(sessions[1]?.parentID).toBe("ses_1");
      const gets = m.fake.requests.filter(
        (r) => r.method === "GET" && r.path === "/api/session?limit=200&order=asc",
      );
      expect(gets).toHaveLength(1);
    });

    test("listActiveSessionIds names the running sessions", async () => {
      const m = await h.machine("192.168.1.20:4096", {
        sessions: [{ id: "ses_1" }, { id: "ses_2" }],
        activeIDs: ["ses_2"],
      });
      const active = await h.port.listActiveSessionIds(m.member);
      expect(active).toEqual(["ses_2"]);
    });

    test("send with interrupt mode starts a turn, records the steer delivery, and carries the metadata", async () => {
      const m = await h.machine("192.168.1.20:4096", {
        sessions: [{ id: "ses_b", title: "receiver" }],
      });
      await h.port.send(m.member, "ses_b", {
        text: "take effect now",
        mode: "interrupt",
        wake: true,
        metadata: ENVELOPE_METADATA,
      });
      expect(m.fake.turnsStartedFor("ses_b")).toBe(1);
      expect(m.fake.messagesFor("ses_b").map((msg) => msg.text)).toEqual(["take effect now"]);
      const posts = m.fake.requests.filter(
        (r) => r.method === "POST" && r.path === "/api/session/ses_b/prompt",
      );
      expect(posts).toHaveLength(1);
      const body = posts[0]?.body as Record<string, unknown>;
      expect(body.delivery).toBe("steer");
      expect(body.metadata).toEqual(ENVELOPE_METADATA);
      expect(Object.hasOwn(body, "resume")).toBe(false);
    });

    test("send with wake: false parks the message without starting a turn", async () => {
      const m = await h.machine("192.168.1.20:4096", {
        sessions: [{ id: "ses_b", title: "receiver" }],
      });
      await h.port.send(m.member, "ses_b", { text: "quiet note", mode: "enqueue", wake: false });
      expect(m.fake.turnsStartedFor("ses_b")).toBe(0);
      expect(m.fake.messagesFor("ses_b")).toHaveLength(0);
      expect(m.fake.inboxFor("ses_b").map((item) => item.payload.text)).toEqual(["quiet note"]);
      const body = m.fake.requests.find((r) => r.path === "/api/session/ses_b/prompt")
        ?.body as Record<string, unknown>;
      expect(body.resume).toBe(false);
      expect(body.delivery).toBe("queue");

      // the parked message is delivered first on the next waking send
      await h.port.send(m.member, "ses_b", { text: "now act", mode: "enqueue", wake: true });
      const transcript = m.fake.messagesFor("ses_b").map((msg) => msg.text);
      expect(transcript).toEqual(["quiet note", "now act"]);
      expect(m.fake.inboxFor("ses_b")).toHaveLength(0);
    });

    test("the message ID goes on the wire msg_-prefixed and a repeat is idempotent", async () => {
      const m = await h.machine("192.168.1.20:4096", {
        sessions: [{ id: "ses_b", title: "receiver" }],
      });
      const input = {
        text: "exactly once",
        mode: "enqueue" as const,
        wake: true,
        messageId: "a1b2c3d4-e5f6-4789-abcd-0123456789ef",
      };
      await h.port.send(m.member, "ses_b", input);
      await h.port.send(m.member, "ses_b", input);
      const posts = m.fake.requests.filter(
        (r) => r.method === "POST" && r.path === "/api/session/ses_b/prompt",
      );
      expect(posts).toHaveLength(2); // both attempts recorded
      const ids = posts.map((r) => (r.body as { id: string }).id);
      expect(ids[0]).toBe(ids[1]);
      expect(ids[0]).toBe("msg_a1b2c3d4e5f64789abcd0123456789ef");
      // delivered once, not twice
      expect(m.fake.messagesFor("ses_b").filter((msg) => msg.text === "exactly once")).toHaveLength(
        1,
      );
      expect(m.fake.turnsStartedFor("ses_b")).toBe(1);
    });

    test("a lost answer is retried once with the same message ID and arrives once", async () => {
      const m = await h.machine("192.168.1.20:4096", {
        sessions: [{ id: "ses_b", title: "receiver" }],
        hangFirstSend: true,
      });
      await h.port.send(m.member, "ses_b", {
        text: "exactly once",
        mode: "enqueue",
        wake: true,
        messageId: "a1b2c3d4-e5f6-4789-abcd-0123456789ef",
      });
      const posts = m.fake.requests.filter(
        (r) => r.method === "POST" && r.path === "/api/session/ses_b/prompt",
      );
      expect(posts).toHaveLength(2); // the attempt whose answer was lost, and the retry
      const first = posts[0]?.body as { id: string };
      const second = posts[1]?.body as { id: string };
      expect(first.id).toBe(second.id);
      expect(first.id).toMatch(/^msg_[0-9a-f]{32}$/);
      expect(m.fake.messagesFor("ses_b").filter((msg) => msg.text === "exactly once")).toHaveLength(
        1,
      );
    });

    test("setSessionMetadata replaces the whole object, as the API does, and answers nothing", async () => {
      // Seen live on 2026-12-02: a partial object drops every key it lacks,
      // so the hub sends the merged whole.
      const m = await h.machine("192.168.1.20:4096", {
        sessions: [{ id: "ses_m", title: "meta", metadata: { keep: "me", mars: { edge: 1 } } }],
      });
      await h.port.setSessionMetadata(m.member, "ses_m", {
        keep: "me",
        mars: { edge: 1, name: "meta-abcd" },
      });
      let listed = (await h.port.listSessions(m.member)).find((s) => s.id === "ses_m");
      expect(listed?.metadata).toEqual({ keep: "me", mars: { edge: 1, name: "meta-abcd" } });
      await h.port.setSessionMetadata(m.member, "ses_m", { mars: { name: "meta-abcd" } });
      listed = (await h.port.listSessions(m.member)).find((s) => s.id === "ses_m");
      expect(listed?.metadata).toEqual({ mars: { name: "meta-abcd" } });
      expect(await statusOf(h.port.setSessionMetadata(m.member, "ses_nope", {}))).toBe(404);
    });

    test("the same message ID on another session of the store is a conflict", async () => {
      const m = await h.machine("192.168.1.20:4096", {
        sessions: [{ id: "ses_b" }, { id: "ses_c" }],
      });
      await h.port.send(m.member, "ses_b", {
        text: "x",
        mode: "enqueue",
        wake: true,
        messageId: "a1b2c3d4-e5f6-4789-abcd-0123456789ef",
      });
      const status = await statusOf(
        h.port.send(m.member, "ses_c", {
          text: "y",
          mode: "enqueue",
          wake: true,
          messageId: "a1b2c3d4-e5f6-4789-abcd-0123456789ef",
        }),
      );
      expect(status).toBe(409);
    });

    test("ask answers from the session's context without waking it", async () => {
      const m = await h.machine("192.168.1.20:4096", {
        sessions: [{ id: "ses_q", title: "target" }],
        generateText: "20:42",
      });
      const answer = await h.port.ask(m.member, "ses_q", "what time is it?");
      expect(answer).toBe("20:42");
      const posts = m.fake.requests.filter(
        (r) => r.method === "POST" && r.path === "/api/session/ses_q/generate",
      );
      expect(posts).toHaveLength(1);
      expect((posts[0]?.body as Record<string, unknown>).prompt).toBe("what time is it?");
      expect(m.fake.turnsStartedFor("ses_q")).toBe(0);
      expect(m.fake.messagesFor("ses_q")).toHaveLength(0);
    });

    test("fork titles the copy '<title> (fork #N)' and inherits the location", async () => {
      const m = await h.machine("192.168.1.20:4096", {
        sessions: [{ id: "ses_src", title: "report", location: { directory: "C:\\repos\\mars" } }],
      });
      const forked = await h.port.fork(m.member, "ses_src");
      expect(forked.parentID).toBe("ses_src");
      expect(forked.title).toBe("report (fork #1)");
      expect(forked.location?.directory).toBe("C:\\repos\\mars");
      const posts = m.fake.requests.filter(
        (r) => r.method === "POST" && r.path === "/api/session/ses_src/fork",
      );
      expect(posts).toHaveLength(1);
      expect(posts[0]?.body).toEqual({}); // the harness requires an object body
    });

    test("create honors the directory and rejects a parent the store does not know", async () => {
      const m = await h.machine("192.168.1.20:4096", {
        sessions: [{ id: "ses_parent", title: "parent" }],
      });
      const created = await h.port.create(m.member, {
        title: "helper",
        parentId: "ses_parent",
        agent: "coder",
        metadata: { mars: { parentSessionID: "ses_parent" } },
      });
      expect(created.title).toBe("helper");
      expect(created.parentID).toBe("ses_parent");
      expect(created.metadata).toEqual({ mars: { parentSessionID: "ses_parent" } });
      const posts = m.fake.requests.filter((r) => r.method === "POST" && r.path === "/api/session");
      expect(posts).toHaveLength(1);
      const body = posts[0]?.body as Record<string, unknown>;
      expect(body.parentID).toBe("ses_parent");

      const orphan = await h.port.create(m.member, {
        title: "orphan",
        directory: "C:\\repos\\other",
      });
      expect(orphan.parentID).toBeUndefined();
      const state = m.fake.sessionsState().find((s) => s.id === orphan.id);
      expect(state?.location?.directory).toBe("C:\\repos\\other");

      const foreign = await statusOf(
        h.port.create(m.member, { title: "x", parentId: "ses_missing" }),
      );
      expect(foreign).toBe(404);
      expect(m.fake.sessionsState().some((s) => s.title === "x")).toBe(false);
    });

    test("remove deletes a session; a missing one is a 404", async () => {
      const m = await h.machine("192.168.1.20:4096", {
        sessions: [{ id: "ses_1", title: "worker-1" }],
      });
      await h.port.remove(m.member, "ses_1");
      expect(m.fake.sessionsState()).toHaveLength(0);
      expect(await statusOf(h.port.remove(m.member, "ses_1"))).toBe(404);
      const deletes = m.fake.requests.filter(
        (r) => r.method === "DELETE" && r.path === "/api/session/ses_1",
      );
      expect(deletes).toHaveLength(2); // both attempts recorded
    });

    test("listMessages reads the transcript; the order query rides in the path", async () => {
      const m = await h.machine("192.168.1.20:4096", {
        sessions: [{ id: "ses_1" }],
        messages: {
          ses_1: [
            { id: "m1", role: "user", text: "one" },
            { id: "m2", role: "assistant", text: "two" },
          ],
        },
      });
      const messages = await h.port.listMessages(m.member, "ses_1", { order: "asc" });
      expect(messages).toHaveLength(2);
      expect((messages[0] as { text?: string }).text).toBe("one");
      const gets = m.fake.requests.filter(
        (r) => r.method === "GET" && r.path.startsWith("/api/session/ses_1/message"),
      );
      expect(gets).toHaveLength(1);
      expect(gets[0]?.path).toBe("/api/session/ses_1/message?limit=200&order=asc");
    });

    test("exportTranscript returns info and messages; a missing route or session is a 404", async () => {
      const m = await h.machine("192.168.1.20:4096", {
        sessions: [{ id: "ses_1", title: "report" }],
        messages: { ses_1: [{ id: "m1", role: "user", text: "start" }] },
      });
      const transcript = await h.port.exportTranscript(m.member, "ses_1");
      expect(transcript.info.id).toBe("ses_1");
      expect(transcript.info.title).toBe("report");
      expect(transcript.messages).toHaveLength(1);
      expect(await statusOf(h.port.exportTranscript(m.member, "ses_missing"))).toBe(404);

      const old = await h.machine("192.168.1.21:4096", {
        sessions: [{ id: "ses_1" }],
        exportUnavailable: true,
      });
      expect(await statusOf(h.port.exportTranscript(old.member, "ses_1"))).toBe(404);
    });

    test("importTranscript: ses IDs, 409 for an existing session, 404 for a missing parent, each message ID once per store", async () => {
      const m = await h.machine("192.168.1.20:4096", {
        sessions: [{ id: "ses_parent", title: "parent" }],
      });
      const info = {
        id: h.port.freshSessionId(),
        title: "copy",
        metadata: { mars: { parentSessionID: "ses_src" } },
      };
      const messages = [
        { id: "msg_a1b2c3d4e5f64789abcd0123456789ef", role: "user", text: "start" },
      ];
      const imported = await h.port.importTranscript(m.member, {
        info,
        messages,
        directory: "C:\\repos\\mars",
      });
      expect(imported.id).toBe(info.id);
      expect(imported.metadata).toEqual(info.metadata);
      const state = m.fake.sessionsState().find((s) => s.id === imported.id);
      expect(state?.location?.directory).toBe("C:\\repos\\mars");
      expect(m.fake.messagesFor(imported.id)).toHaveLength(1);

      // the same session ID again is a conflict
      expect(await statusOf(h.port.importTranscript(m.member, { info, messages: [] }))).toBe(409);
      // an ID that does not start with ses is refused
      expect(
        await statusOf(
          h.port.importTranscript(m.member, { info: { ...info, id: "worker-1" }, messages: [] }),
        ),
      ).toBe(400);
      // a parent from another store is not found
      expect(
        await statusOf(
          h.port.importTranscript(m.member, {
            info: { ...info, id: h.port.freshSessionId(), parentID: "ses_missing" },
            messages: [],
          }),
        ),
      ).toBe(404);
      // a store holds each message ID once: a second import of the same
      // messages fails with 500 and creates nothing
      expect(
        await statusOf(
          h.port.importTranscript(m.member, {
            info: { ...info, id: h.port.freshSessionId() },
            messages,
          }),
        ),
      ).toBe(500);
      expect(m.fake.sessionsState()).toHaveLength(2); // parent + the first import only

      // a member without the import route answers 404
      const old = await h.machine("192.168.1.21:4096", { importUnavailable: true });
      expect(await statusOf(h.port.importTranscript(old.member, { info, messages: [] }))).toBe(404);
    });

    test("profile reports hostname, version, and shell NAMES only", async () => {
      const m = await h.machine("192.168.1.20:4096", {
        hostname: "BUILD-PC",
        version: "2.4.3",
      });
      const profile = await h.port.profile(m.member);
      expect(profile.hostname).toBe("BUILD-PC");
      expect(profile.version).toBe("2.4.3");
      expect(profile.shells.length).toBeGreaterThan(0);
      for (const shell of profile.shells) {
        expect(shell).not.toMatch(/[\\/]/); // names, never paths
      }
      const infos = m.fake.requests.filter((r) => r.method === "GET" && r.path === "/api/info");
      expect(infos).toHaveLength(1);
    });

    test("freshSessionId yields ses_ IDs of 26 hex characters, different every time", () => {
      const a = h.port.freshSessionId();
      const b = h.port.freshSessionId();
      expect(a).toMatch(/^ses_[0-9a-f]{26}$/);
      expect(a).not.toBe(b);
    });

    test("remapMessageIds replaces every message ID, wherever it occurs", () => {
      const messages = [
        { id: "msg_old1", role: "user", text: "see msg_old1 and msg_old2" },
        { id: "msg_old2", role: "assistant", text: JSON.stringify({ replyTo: "msg_old1" }) },
      ];
      const remapped = h.port.remapMessageIds(messages as never);
      expect(remapped).toHaveLength(2);
      const text = JSON.stringify(remapped);
      expect(text).not.toContain("msg_old1");
      expect(text).not.toContain("msg_old2");
      const ids = text.match(/msg_[0-9a-f]{32}/g) ?? [];
      expect(new Set(ids).size).toBe(2);
      // structural round-trip
      expect((remapped[0] as { role?: string }).role).toBe("user");
      expect((remapped[0] as { text?: string }).text).toContain(
        (remapped[1] as { id?: string }).id as string,
      );
    });

    test("two members are two session stores: a parent from the other store is not found", async () => {
      const a = await h.machine("192.168.1.20:4096", {
        sessions: [{ id: "ses_orch", title: "orchestrator" }],
      });
      const b = await h.machine("192.168.1.21:4096", { sessions: [] });
      expect(await statusOf(h.port.create(b.member, { title: "x", parentId: "ses_orch" }))).toBe(
        404,
      );
      // and a send on one machine does not appear on the other
      await h.port.send(a.member, "ses_orch", { text: "local only", mode: "enqueue", wake: true });
      expect(
        b.fake.requests.filter((r) => r.method === "POST" && r.path.endsWith("/prompt")),
      ).toHaveLength(0);
      expect(b.fake.sessionsState()).toHaveLength(0);
    });
  });
}

contractSuite("in-memory fake port", () => fakeHarness());
contractSuite("OpenCode adapter over the HTTP fake", () => adapterHarness());
