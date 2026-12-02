import { afterEach, describe, expect, test } from "bun:test";
import {
  createSession,
  deleteSession,
  exportSession,
  forkSession,
  freshSessionID,
  generateText,
  importSession,
  listActiveSessions,
  listMessages,
  listSessions,
  NetworkError,
  OpenCodeError,
  promptSession,
  REQUEST_TIMEOUT_MS,
  type Member,
  type Session,
} from "../src/harness/opencode/client.ts";
import { startFakeOpencode, type FakeOpencode } from "./fake-opencode.ts";

const live: Array<{ stop(closeActiveConnections?: boolean): Promise<void> }> = [];

async function fake(options?: Parameters<typeof startFakeOpencode>[0]): Promise<FakeOpencode> {
  const server = await startFakeOpencode(options);
  live.push(server);
  return server;
}

afterEach(async () => {
  while (live.length > 0) {
    await (live.pop() as FakeOpencode).stop();
  }
});

describe("client sends exact method, path, body, and Basic auth ", () => {
  test("listSessions: GET /api/session, every page, oldest first, unwraps { data }", async () => {
    const server = await fake({
      password: "pw-a",
      sessions: [
        { id: "ses_1", title: "worker-1", agent: "coder" },
        { id: "ses_2", parentID: "ses_1", title: "reviewer" },
      ],
    });
    const member: Member = {
      key: "192.168.1.20:4096",
      url: server.url,
      password: "pw-a",
      platform: "windows",
      roots: ["C:\\repos"],
    };
    const sessions = await listSessions(member);
    const ids = sessions.map((s: Session) => s.id);
    expect(ids).toEqual(["ses_1", "ses_2"]);

    const recorded = server.requests[0] as NonNullable<(typeof server.requests)[0]>;
    expect(recorded.method).toBe("GET");
    expect(recorded.path).toBe("/api/session?limit=200&order=asc");
    expect(recorded.headers["authorization"]).toBe(`Basic ${btoa("opencode:pw-a")}`);
  });

  test("listSessions follows cursor.next to the end: one page is a server's newest 50, not the member", async () => {
    // The published API returns its newest 50 sessions and a `cursor.next` for
    // the rest (seen live on 2026-12-02, on a server with more than 500). A hub
    // that reads one page never sees an older session, and cannot address it.
    const sessions = Array.from({ length: 7 }, (_, i) => ({ id: `ses_${i}`, title: `s${i}` }));
    const server = await fake({ sessions, pageCap: 3 });
    const member: Member = {
      key: "1.2.3.4:4096",
      url: server.url,
      platform: "windows",
      roots: ["C:\\repos"],
    };
    const listed = await listSessions(member);
    expect(listed.map((s) => s.id)).toEqual(sessions.map((s) => s.id));
    // The filters go with the first page; every later page takes only the cursor.
    expect(server.requests).toHaveLength(3);
    expect(server.requests[0]?.path).toBe("/api/session?limit=200&order=asc");
    for (const later of server.requests.slice(1)) {
      expect(later?.path.startsWith("/api/session?cursor=")).toBe(true);
    }
  });

  test("a server that hands back a cursor it already served ends the list: no hang, no duplicate", async () => {
    const sessions = Array.from({ length: 6 }, (_, i) => ({ id: `ses_${i}` }));
    const server = await fake({ sessions, pageCap: 2, repeatCursor: true });
    const member: Member = {
      key: "1.2.3.4:4096",
      url: server.url,
      platform: "windows",
      roots: ["C:\\repos"],
    };
    const listed = await listSessions(member);
    expect(listed.map((s) => s.id)).toEqual(["ses_0", "ses_1"]);
    expect(server.requests).toHaveLength(2);
  });

  test("a member that stops answering is given up at its deadline, as a lost request", async () => {
    const server = await fake({ sessions: [{ id: "ses_1" }], hangSessionsMs: 10_000 });
    const member: Member = {
      key: "1.2.3.4:4096",
      url: server.url,
      platform: "windows",
      roots: ["C:\\repos"],
    };
    const started = Date.now();
    await expect(listSessions(member, 150)).rejects.toBeInstanceOf(NetworkError);
    expect(Date.now() - started).toBeLessThan(5_000);
    // Every request has a deadline unless the caller sets one.
    expect(REQUEST_TIMEOUT_MS).toBe(30_000);
  });

  test("a body lost after its headers is a lost request: one retry under the same ID, delivered once", async () => {
    // Reading the body is part of the request. A connection that dies after
    // the headers is as lost as one that never answered, so it gets the same
    // single retry under the same message ID, and the member's idempotency
    // makes it arrive once. The cut is made on the caller's side of the wire:
    // the first answer reaches the member and is applied, and only its body
    // is lost on the way back.
    const server = await fake({ sessions: [{ id: "ses_9" }] });
    const member: Member = {
      key: "1.2.3.4:4096",
      url: server.url,
      platform: "windows",
      roots: ["C:\\repos"],
    };
    const realFetch = globalThis.fetch;
    let answers = 0;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const answer = await realFetch(input, init);
      answers += 1;
      if (answers === 1) {
        await answer.text();
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.error(new TypeError("the socket connection was closed unexpectedly"));
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return answer;
    }) as typeof fetch;
    try {
      await promptSession(member, "ses_9", {
        text: "exactly once",
        delivery: "queue",
        messageID: "a1b2c3d4-e5f6-4789-abcd-0123456789ef",
      });
    } finally {
      globalThis.fetch = realFetch;
    }
    expect(answers).toBe(2);
    const posts = server.requests.filter(
      (r) => r.method === "POST" && r.path === "/api/session/ses_9/prompt",
    );
    expect(posts).toHaveLength(2);
    expect((posts[0]?.body as { id: string }).id).toBe((posts[1]?.body as { id: string }).id);
    expect(
      server.messagesFor("ses_9").filter((message) => message.text === "exactly once"),
    ).toHaveLength(1);
  });

  test("listActiveSessions: GET /api/session/active parses the real map shape", async () => {
    const server = await fake({
      sessions: [{ id: "ses_1" }, { id: "ses_2" }],
      activeIDs: ["ses_2"],
    });
    const member: Member = {
      key: "1.2.3.4:4096",
      url: server.url,
      platform: "windows",
      roots: ["C:\\repos"],
    };
    const active = await listActiveSessions(member);
    // Real shape: { data: { "ses_2": { type: "running" } } } — the client
    // must turn the map into session entries, not read an array.
    expect(active.map((s) => s.id)).toEqual(["ses_2"]);
    expect((active[0] as unknown as Record<string, unknown>).type).toBe("running");
    expect(server.requests[0]?.path).toBe("/api/session/active");
  });

  test("promptSession: POST exact body { text, delivery, metadata }", async () => {
    const server = await fake({ sessions: [{ id: "ses_9" }] });
    const member: Member = {
      key: "1.2.3.4:4096",
      url: server.url,
      password: "p",
      platform: "windows",
      roots: ["C:\\repos"],
    };
    const metadata = { from: "1.2.3.4:4096/a", messageID: "m-1", kind: "instruction", hops: 0 };
    await promptSession(member, "ses_9", {
      text: "hello",
      delivery: "steer",
      metadata,
    });
    const recorded = server.requests[0] as NonNullable<(typeof server.requests)[0]>;
    expect(recorded.method).toBe("POST");
    expect(recorded.path).toBe("/api/session/ses_9/prompt");
    expect(recorded.body).toEqual({
      text: "hello",
      delivery: "steer",
      metadata: { from: "1.2.3.4:4096/a", messageID: "m-1", kind: "instruction", hops: 0 },
    });
    expect(recorded.headers["content-type"]).toBe("application/json");
  });

  test("generateText: POST /generate with { prompt }, reads the answer from body.data.text", async () => {
    const server = await fake({
      sessions: [{ id: "ses_9" }],
      generateText: "20:42",
    });
    const member: Member = {
      key: "1.2.3.4:4096",
      url: server.url,
      platform: "windows",
      roots: ["C:\\repos"],
    };
    // The fake answers { data: { text, tokens, cost } } per the published
    // spec. This assertion is the fail-catcher: a client reading the bare
    // body (body.text) would get undefined here and FAIL.
    const answer = await generateText(member, "ses_9", "what time is it?");
    expect(answer.text).toBe("20:42");
    const recorded = server.requests[0] as NonNullable<(typeof server.requests)[0]>;
    expect(recorded.method).toBe("POST");
    expect(recorded.path).toBe("/api/session/ses_9/generate");
    expect(recorded.body).toEqual({ prompt: "what time is it?" });
  });

  test("a hub reading body.text instead of body.data.text FAILS (spec-deviation control)", async () => {
    // A spec-violating server that answers the OLD shape: bare { text } with
    // no { data } envelope. generateText must throw — so any hub that reads
    // the bare body (body.text) either throws here or gets undefined, never
    // silently a wrong answer.
    const violating = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const url = new URL(request.url);
        if (request.method === "POST" && url.pathname === "/api/session/ses_9/generate") {
          return new Response(JSON.stringify({ text: "20:42" }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response(JSON.stringify({ error: "no route" }), { status: 404 });
      },
    });
    live.push({
      stop: async () => {
        await violating.stop(true);
      },
    } as { stop(closeActiveConnections?: boolean): Promise<void> });
    const member: Member = {
      key: "1.2.3.4:4096",
      url: `http://127.0.0.1:${violating.port}`,
      platform: "windows",
      roots: ["C:\\repos"],
    };
    let message = "";
    try {
      await generateText(member, "ses_9", "what time is it?");
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain("no data.text");
  });

  test("forkSession: POST /fork with optional { before }, parses new session", async () => {
    const server = await fake({ sessions: [{ id: "ses_1", title: "report" }] });
    const member: Member = {
      key: "1.2.3.4:4096",
      url: server.url,
      platform: "windows",
      roots: ["C:\\repos"],
    };
    const forked = await forkSession(member, "ses_1", { before: "msg_3" });
    expect(forked.parentID).toBe("ses_1");
    const recorded = server.requests[0] as NonNullable<(typeof server.requests)[0]>;
    expect(recorded.method).toBe("POST");
    expect(recorded.path).toBe("/api/session/ses_1/fork");
    expect(recorded.body).toEqual({ before: "msg_3" });

    const noInput = await forkSession(member, "ses_1");
    expect(noInput.parentID).toBe("ses_1");
    const second = server.requests[1] as NonNullable<(typeof server.requests)[1]>;
    // The real server requires a JSON object body and answers 400 "Expected
    // object" to an empty one (seen live on 2026-12-02), so no input is sent as `{}`.
    expect(second.body).toEqual({});
  });

  test("createSession: POST /api/session with the exact fields, returns the session from data", async () => {
    // The parent exists on this server: a real one answers 404 to a parentID
    // that is not in its own session store.
    const server = await fake({ sessions: [{ id: "ses_parent", title: "parent" }] });
    const member: Member = {
      key: "1.2.3.4:4096",
      url: server.url,
      platform: "windows",
      roots: ["C:\\repos"],
    };
    // `location` is deliberately not offered: the server ignores it when
    // parentID is set (the child runs at the parent's location).
    const created = await createSession(member, {
      parentID: "ses_parent",
      title: "helper",
      agent: "coder",
    });
    expect(created.id).toBeDefined();
    expect(created.title).toBe("helper");
    expect(created.parentID).toBe("ses_parent");
    const recorded = server.requests[0] as NonNullable<(typeof server.requests)[0]>;
    expect(recorded.method).toBe("POST");
    expect(recorded.path).toBe("/api/session");
    expect(recorded.body).toEqual({
      parentID: "ses_parent",
      title: "helper",
      agent: "coder",
    });
  });

  test("createSession rejects a bare-string model (needs id AND providerID)", async () => {
    const server = await fake();
    const member: Member = {
      key: "1.2.3.4:4096",
      url: server.url,
      platform: "windows",
      roots: ["C:\\repos"],
    };
    let message = "";
    try {
      await createSession(member, { model: "claude-sonnet-4" as unknown });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain("providerID");
    // and nothing reached the server
    expect(server.requests).toHaveLength(0);
    // the correct object shape goes through
    const created = await createSession(member, {
      model: { id: "claude-sonnet-4", providerID: "anthropic" },
    });
    expect(created.id).toBeDefined();
    const recorded = server.requests[0] as NonNullable<(typeof server.requests)[0]>;
    expect(recorded.body).toEqual({ model: { id: "claude-sonnet-4", providerID: "anthropic" } });
  });

  test("listMessages: every page, oldest first, in the published record shape", async () => {
    // `type` is `user` or `assistant`; a user record carries `text`, an
    // assistant record its text under `content` parts. A hub that read one page
    // would copy only the end of a long transcript.
    const server = await fake({
      sessions: [{ id: "ses_1" }],
      pageCap: 2,
      messages: {
        ses_1: [
          { id: "m1", role: "user", text: "one" },
          { id: "m2", role: "assistant", text: "two" },
          { id: "m3", role: "user", text: "three" },
          { id: "m4", role: "assistant", text: "four" },
          { id: "m5", role: "user", text: "five" },
        ],
      },
    });
    const member: Member = {
      key: "1.2.3.4:4096",
      url: server.url,
      platform: "windows",
      roots: ["C:\\repos"],
    };
    const messages = await listMessages(member, "ses_1", { order: "asc" });
    expect(messages.map((m) => m.id)).toEqual(["m1", "m2", "m3", "m4", "m5"]);
    expect(messages[0]?.type).toBe("user");
    expect(messages[0]?.text).toBe("one");
    expect(messages[1]?.type).toBe("assistant");
    expect(messages[1]?.content).toEqual([{ type: "text", text: "two" }]);
    expect(server.requests).toHaveLength(3);
    expect(server.requests[0]?.path).toBe("/api/session/ses_1/message?limit=200&order=asc");
    for (const later of server.requests.slice(1)) {
      expect(later?.path.startsWith("/api/session/ses_1/message?cursor=")).toBe(true);
    }
  });

  test("deleteSession: DELETE /api/session/{id}, none returned", async () => {
    const server = await fake({ sessions: [{ id: "ses_1" }] });
    const member: Member = {
      key: "1.2.3.4:4096",
      url: server.url,
      platform: "windows",
      roots: ["C:\\repos"],
    };
    await deleteSession(member, "ses_1");
    const remaining = await listSessions(member);
    expect(remaining).toHaveLength(0);
    expect(server.requests[0]?.method).toBe("DELETE");
    expect(server.requests[0]?.path).toBe("/api/session/ses_1");
  });
});

describe("auth behavior ", () => {
  test("wrong password fails with HTTP 401 and the attempt is recorded", async () => {
    const server = await fake({ password: "pw-a", sessions: [{ id: "ses_1" }] });
    const member: Member = {
      key: "1.2.3.4:4096",
      url: server.url,
      password: "wrong",
      platform: "windows",
      roots: ["C:\\repos"],
    };
    let threw = false;
    try {
      await listSessions(member);
    } catch (error) {
      threw = true;
      expect(error).toBeInstanceOf(OpenCodeError);
      expect((error as OpenCodeError).status).toBe(401);
    }
    expect(threw).toBe(true);
    expect(server.requests).toHaveLength(1);
  });

  test("a member without a password sends no Authorization header", async () => {
    const server = await fake({ sessions: [{ id: "ses_1" }] });
    const member: Member = {
      key: "1.2.3.4:4096",
      url: server.url,
      platform: "windows",
      roots: ["C:\\repos"],
    };
    await listSessions(member);
    const recorded = server.requests[0] as NonNullable<(typeof server.requests)[0]>;
    expect(recorded.headers["authorization"]).toBeUndefined();
  });
});

describe("several instances, each with own password and own records ", () => {
  test("two fakes record independently", async () => {
    const a = await fake({ password: "pw-a", sessions: [{ id: "ses_a1" }] });
    const b = await fake({ password: "pw-b", sessions: [{ id: "ses_b1" }] });
    const memberA: Member = {
      key: "192.168.1.20:4096",
      url: a.url,
      password: "pw-a",
      platform: "windows",
      roots: ["C:\\repos"],
    };
    const memberB: Member = {
      key: "192.168.1.21:4096",
      url: b.url,
      password: "pw-b",
      platform: "wsl",
      roots: ["/home/dev/repos"],
    };
    const [sa, sb] = await Promise.all([listSessions(memberA), listSessions(memberB)]);
    expect(sa.map((s) => s.id)).toEqual(["ses_a1"]);
    expect(sb.map((s) => s.id)).toEqual(["ses_b1"]);
    expect(a.requests).toHaveLength(1);
    expect(b.requests).toHaveLength(1);
    expect(a.requests[0]?.headers["authorization"]).toBe(`Basic ${btoa("opencode:pw-a")}`);
    expect(b.requests[0]?.headers["authorization"]).toBe(`Basic ${btoa("opencode:pw-b")}`);
  });
});

describe("prompt: idempotency and the retry after a lost answer (seen live on 2026-12-02)", () => {
  const memberOf = (server: FakeOpencode): Member => ({
    key: "1.2.3.4:4096",
    url: server.url,
    platform: "windows",
    roots: ["C:\\repos"],
  });

  test("the message ID goes on the wire as msg_ plus the ID without hyphens; resume false goes as given", async () => {
    const server = await fake({ sessions: [{ id: "ses_9" }] });
    await promptSession(memberOf(server), "ses_9", {
      text: "hello",
      delivery: "queue",
      messageID: "a1b2c3d4-e5f6-4789-abcd-0123456789ef",
      wake: false,
    });
    expect(server.requests[0]?.body).toEqual({
      text: "hello",
      delivery: "queue",
      metadata: undefined,
      resume: false,
      id: "msg_a1b2c3d4e5f64789abcd0123456789ef",
    });
    // The answer is the published shape: the item under data, its text under payload.
    const answer = (await promptSession(memberOf(server), "ses_9", { text: "again" })) as {
      data: { id: string; sessionID: string; type: string; payload: { text: string } };
    };
    expect(answer.data.sessionID).toBe("ses_9");
    expect(answer.data.type).toBe("user");
    expect(answer.data.payload.text).toBe("again");
  });

  test("a prompt whose answer is lost is sent once more with the same ID, and arrives once", async () => {
    const server = await fake({ sessions: [{ id: "ses_9" }], hangFirstPromptMs: 400 });
    const member = memberOf(server);
    const answer = (await promptSession(
      member,
      "ses_9",
      { text: "exactly once", messageID: "m-1" },
      { timeoutMs: 120 },
    )) as { data: { id: string } };
    const prompts = server.requests.filter((r) => r.path === "/api/session/ses_9/prompt");
    expect(prompts).toHaveLength(2);
    expect((prompts[0]?.body as { id: string }).id).toBe((prompts[1]?.body as { id: string }).id);
    expect(answer.data.id).toBe("msg_m1");
    await new Promise((resolve) => setTimeout(resolve, 500)); // the hung first request completes
    expect(server.messagesFor("ses_9").filter((m) => m.text === "exactly once")).toHaveLength(1);
  });

  test("without a message ID there is no retry: the failure is reported as what it is", async () => {
    const server = await fake({ sessions: [{ id: "ses_9" }], hangFirstPromptMs: 400 });
    let caught: unknown;
    try {
      await promptSession(memberOf(server), "ses_9", { text: "x" }, { timeoutMs: 120 });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(NetworkError);
    expect((caught as Error).name).toBe("NetworkError");
    expect(server.requests.filter((r) => r.path === "/api/session/ses_9/prompt")).toHaveLength(1);
  });

  test("an HTTP error is an answer, not a lost one: it is raised at once and never retried", async () => {
    const server = await fake({ sessions: [{ id: "ses_9" }] });
    let caught: unknown;
    try {
      // a session the server does not know: it answers 404
      await promptSession(memberOf(server), "ses_missing", { text: "x", messageID: "m-1" });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(OpenCodeError);
    expect((caught as OpenCodeError).status).toBe(404);
    expect(
      server.requests.filter((r) => r.path === "/api/session/ses_missing/prompt"),
    ).toHaveLength(1);
  });
});

describe("export and import (experimental routes, seen live on 2026-12-02)", () => {
  const memberOf = (server: FakeOpencode): Member => ({
    key: "1.2.3.4:4096",
    url: server.url,
    platform: "windows",
    roots: ["C:\\repos"],
  });

  test("exportSession: GET the experimental route, unwraps { data: { info, messages } }", async () => {
    const server = await fake({
      sessions: [{ id: "ses_1", title: "report" }],
      messages: { ses_1: [{ id: "m1", role: "user", text: "start" }] },
    });
    const transcript = await exportSession(memberOf(server), "ses_1");
    expect(server.requests[0]?.method).toBe("GET");
    expect(server.requests[0]?.path).toBe("/api/experimental/session/ses_1/export");
    expect(transcript.info.id).toBe("ses_1");
    expect(transcript.info.title).toBe("report");
    expect(transcript.messages).toHaveLength(1);
  });

  test("a server without the route answers 404, as an OpenCodeError", async () => {
    const server = await fake({ sessions: [{ id: "ses_1" }], exportUnavailable: true });
    let caught: unknown;
    try {
      await exportSession(memberOf(server), "ses_1");
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(OpenCodeError);
    expect((caught as OpenCodeError).status).toBe(404);
  });

  test("importSession: POST { info, messages, location } exactly; the session comes back under data", async () => {
    const server = await fake();
    const info = {
      id: freshSessionID(),
      title: "copy",
      agent: "reviewer",
      metadata: { mars: { parentSessionID: "ses_src" } },
    };
    const created = await importSession(memberOf(server), {
      info,
      messages: [{ id: "m1", role: "user", text: "start" }],
      location: { directory: "C:\\repos\\mars" },
    });
    expect(server.requests[0]?.method).toBe("POST");
    expect(server.requests[0]?.path).toBe("/api/experimental/session/import");
    expect(server.requests[0]?.body).toEqual({
      info,
      messages: [{ id: "m1", role: "user", text: "start" }],
      location: { directory: "C:\\repos\\mars" },
    });
    expect(created.id).toBe(info.id);
    expect(created.title).toBe("copy");
    expect(created.metadata).toEqual(info.metadata);
    // the same ID again is a conflict, as on a real server
    let caught: unknown;
    try {
      await importSession(memberOf(server), { info, messages: [] });
    } catch (error) {
      caught = error;
    }
    expect((caught as OpenCodeError).status).toBe(409);
  });

  test("freshSessionID: a ses_ ID of 26 hex characters, different every time", () => {
    const a = freshSessionID();
    const b = freshSessionID();
    expect(a).toMatch(/^ses_[0-9a-f]{26}$/);
    expect(a).not.toBe(b);
  });
});
