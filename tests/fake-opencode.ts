// In-process fake of the OpenCode HTTP API. Every shape here mirrors the
// published OpenAPI specification and what was seen live on OpenCode 2.4.3
// (2026-12-02); when the hub and this fake disagree, the hub is wrong.
// One instance per simulated machine: start it as many times as needed, each
// instance with its own password and its own recorded requests. Binds
// 127.0.0.1 with port 0 (ephemeral). No test traffic leaves the machine.
//
// The canonical `IP:PORT` key of the machine a fake stands for is assigned by
// the test (startMachine below pairs the member with its fake); the fake
// itself only knows its loopback URL. Each fake is one session store: a
// `parentID` that does not exist on it is rejected, as it is on a real server
// when the parent lives in another machine's store.

import { defaultLocationFor } from "./locations.ts";

export interface RecordedRequest {
  method: string;
  /** pathname including search, e.g. /api/session/ses_1/prompt */
  path: string;
  headers: Record<string, string>;
  body: unknown;
}

export interface FakeSeedSession {
  id: string;
  parentID?: string;
  title?: string;
  agent?: string;
  model?: unknown;
  /** Working directory in the published shape (`location.directory`). A
   * session without one gets the machine's default directory. */
  location?: { directory?: string };
  /** Opaque to OpenCode, returned as given. */
  metadata?: Record<string, unknown>;
}

/** A stored message. Seeds carry `role` and `text`; an imported record already has the wire shape (`type`). Both are returned over the wire as the published API shapes them. */
export interface FakeMessage {
  id: string;
  role?: "user" | "assistant";
  text?: string;
  type?: string;
  content?: unknown;
  [key: string]: unknown;
}

/** A pending inbox item, in the published shape of the prompt response. */
export interface FakeInboxItem {
  id: string;
  sessionID: string;
  time: { created: number };
  type: "user";
  payload: { text: string };
  delivery: "steer" | "queue";
}

export interface FakeShell {
  path?: string;
  name: string;
  acceptable?: boolean;
}

export interface FakeOpencodeOptions {
  password?: string;
  sessions?: FakeSeedSession[];
  /** IDs of sessions currently running (the `running` state source). */
  activeIDs?: string[];
  /** Transcript per session ID. */
  messages?: Record<string, FakeMessage[]>;
  /** Answer served by POST /api/session/{id}/generate. */
  generateText?: string;
  /** Served by GET /api/info. */
  version?: string;
  hostname?: string;
  /** Never shown by the hub; the default is a tunnel-looking address so the
   * never-show-urls rule is testable. */
  urls?: string[];
  /** Served by GET /api/config/shell. */
  shells?: FakeShell[];
  /** Working directory of sessions that do not carry one. */
  directory?: string;
  /** An older server without the experimental export route answers 404. */
  exportUnavailable?: boolean;
  /** An older server without the experimental import route answers 404. */
  importUnavailable?: boolean;
  /** The first prompt is recorded, then left unanswered for this long: a
   * response the caller never receives. */
  hangFirstPromptMs?: number;
  /** The largest page the fake hands out for a list, whatever `limit` asks
   * for. A real server caps its pages; the default is the published one. */
  pageCap?: number;
  /** The fake keeps answering with the same `cursor.next`: a broken server.
   * The hub must stop following with what it has. */
  repeatCursor?: boolean;
  /** The fake takes this long to answer `GET /api/session`: a slow member. */
  hangSessionsMs?: number;
  /** How the next transcript import fails: a server error that creates nothing
   * (`fail`), one thrown after the copy was created (`failAfterCreate`), or an
   * answer that never arrives after it was created (`loseAfterCreate`). */
  importFault?: "fail" | "failAfterCreate" | "loseAfterCreate";
  /** How long a `loseAfterCreate` import withholds its answer (default 10 s). */
  importHangMs?: number;
}

export interface FakeOpencode {
  /** Loopback base URL, e.g. http://127.0.0.1:52311 */
  url: string;
  port: number;
  /** Every request in arrival order, recorded before auth is checked. */
  requests: RecordedRequest[];
  stop(): Promise<void>;
  /** Replace the session list (simulates the next discovery poll). */
  setSessions(sessions: FakeSeedSession[]): void;
  /** Replace the active set. */
  setActive(ids: string[]): void;
  /** Current session state, including sessions created or forked via the API. */
  sessionsState(): FakeSeedSession[];
  /** Messages recorded for a session (prompt deliveries append here). */
  messagesFor(sessionID: string): FakeMessage[];
  /** Messages parked with `resume: false`, not yet delivered to the model. */
  inboxFor(sessionID: string): FakeInboxItem[];
  /** How many times a prompt started the agent of a session. */
  turnsStartedFor(sessionID: string): number;
}

interface InternalSession extends FakeSeedSession {
  active: boolean;
}

function invalidRequest(message: string) {
  return { _tag: "InvalidRequestError", message, kind: "Payload" };
}

export async function startFakeOpencode(options: FakeOpencodeOptions = {}): Promise<FakeOpencode> {
  const requests: RecordedRequest[] = [];
  const defaultDirectory = options.directory ?? "C:\\repos\\mars";
  const withDirectory = (s: FakeSeedSession): FakeSeedSession => ({
    ...s,
    location: s.location ?? { directory: defaultDirectory },
  });
  const sessions: InternalSession[] = (options.sessions ?? []).map((s) => ({
    ...withDirectory(s),
    active: (options.activeIDs ?? []).includes(s.id),
  }));
  const messages: Record<string, FakeMessage[]> = structuredClone(options.messages ?? {});
  const inbox: Record<string, FakeInboxItem[]> = {};
  const turnsStarted: Record<string, number> = {};
  /** Per session, every prompt item by ID: the source of idempotent repeats. */
  const promptItems = new Map<string, Map<string, FakeInboxItem>>();
  /** Every message ID in this store and the session that holds it: a store
   * holds each message ID once (seen live on 2026-12-02 — a second import of
   * the same message IDs fails with 500 and creates nothing). */
  const usedMessageIDs = new Map<string, string>();
  let hungPrompts = 0;
  let nextID = 1;

  const info = (session: InternalSession) => {
    const { active: _active, ...rest } = session;
    return rest;
  };

  // A seeded message that carries an ID already occupies it in this store.
  for (const list of Object.values(messages)) {
    for (const message of list) {
      if (typeof message.id === "string") usedMessageIDs.set(message.id, "seeded");
    }
  }

  /**
   * One page of a list, as the published API shapes it: `limit` (the server's
   * default page size when omitted), `order` on the first page only — items
   * keep that order across pages, so the opaque `cursor` carries it — and
   * `cursor.next` null at the end. `items` is given oldest first.
   */
  function page<T>(
    items: readonly T[],
    url: URL,
  ): { data: T[]; cursor: { previous: string | null; next: string | null } } {
    const cap = options.pageCap ?? 200;
    const wanted = Number(url.searchParams.get("limit") ?? "50");
    const size = Math.max(1, Math.min(Number.isFinite(wanted) && wanted > 0 ? wanted : 50, cap));
    const cursorParam = url.searchParams.get("cursor");
    let offset = 0;
    let order = url.searchParams.get("order") ?? "desc";
    if (cursorParam !== null) {
      try {
        const parsed = JSON.parse(atob(cursorParam)) as { offset?: number; order?: string };
        offset = parsed.offset ?? 0;
        if (parsed.order !== undefined) order = parsed.order;
      } catch {
        offset = 0;
      }
    }
    const encode = (at: number) => btoa(JSON.stringify({ offset: at, order }));
    const ordered = order === "asc" ? [...items] : [...items].reverse();
    const slice = ordered.slice(offset, offset + size);
    const more = offset + size < ordered.length;
    return {
      data: [...slice],
      cursor: {
        previous: offset > 0 ? encode(Math.max(0, offset - size)) : null,
        next: more ? encode(options.repeatCursor ? offset : offset + size) : null,
      },
    };
  }

  /** A stored message in the shape the published API returns: `type` is the role; a user record carries `text`, an assistant record its text under `content`. */
  function wireMessage(message: FakeMessage): Record<string, unknown> {
    if (typeof message.type === "string") return { ...message };
    const base = { id: message.id, type: message.role, time: { created: 1 } };
    return message.role === "assistant"
      ? { ...base, content: [{ type: "text", text: message.text }] }
      : { ...base, text: message.text };
  }

  function respond(status: number, payload?: unknown): Response {
    if (payload === undefined) {
      return new Response(null, { status });
    }
    return new Response(JSON.stringify(payload), {
      status,
      headers: { "Content-Type": "application/json" },
    });
  }

  function checkAuth(request: Request): boolean {
    if (options.password === undefined) return true;
    const header = request.headers.get("Authorization");
    if (header === null) return false;
    const expected = `Basic ${btoa(`opencode:${options.password}`)}`;
    return header === expected;
  }

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      const rawBody = await request.text();
      let body: unknown = null;
      if (rawBody.length > 0) {
        try {
          body = JSON.parse(rawBody) as unknown;
        } catch {
          body = rawBody;
        }
      }
      const headers: Record<string, string> = {};
      request.headers.forEach((value, name) => {
        headers[name] = value;
      });
      requests.push({ method: request.method, path: url.pathname + url.search, headers, body });

      if (!checkAuth(request)) {
        return respond(401, { error: "unauthorized" });
      }

      const sessionMatch = url.pathname.match(/^\/api\/session\/([^/]+)$/);
      const subMatch = url.pathname.match(
        /^\/api\/session\/([^/]+)\/(prompt|generate|fork|message|inbox)$/,
      );
      const exportMatch = url.pathname.match(/^\/api\/experimental\/session\/([^/]+)\/export$/);

      if (request.method === "GET" && url.pathname === "/api/info") {
        return respond(200, {
          version: options.version ?? "2.4.3",
          pid: 4242,
          hostname: options.hostname ?? "fake-host",
          // On a real machine this carried a public tunnel address — the hub
          // must never show it. The tunnel-looking default keeps that rule
          // testable.
          urls: options.urls ?? [`https://fake-${nextID}.trycloudflare.com`],
          paths: { tmp: "C:\\Temp\\fake" },
          capabilities: { prompt: true, generate: true },
        });
      }
      if (request.method === "GET" && url.pathname === "/api/config/shell") {
        return respond(
          200,
          options.shells ?? [
            { path: "C:\\Program Files\\PowerShell\\7\\pwsh.exe", name: "pwsh", acceptable: true },
            {
              path: "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
              name: "powershell",
              acceptable: true,
            },
            { path: "C:\\Windows\\System32\\cmd.exe", name: "cmd", acceptable: true },
          ],
        );
      }
      if (request.method === "GET" && url.pathname === "/api/session") {
        if ((options.hangSessionsMs ?? 0) > 0) {
          await new Promise((resolve) => setTimeout(resolve, options.hangSessionsMs));
        }
        // Newest first unless `order` says otherwise, the newest 50 by default
        // (published spec, seen live on 2026-12-02): a hub that reads one page
        // sees only the end of a long-lived member's history.
        return respond(200, page(sessions.map(info), url));
      }
      if (request.method === "GET" && url.pathname === "/api/session/active") {
        // Real shape: { "data": { "ses_…": { "type": "running" } } } — a map keyed by session ID.
        const activeMap: Record<string, { type: string }> = {};
        for (const session of sessions) {
          if (session.active) activeMap[session.id] = { type: "running" };
        }
        return respond(200, { data: activeMap });
      }
      if (request.method === "POST" && url.pathname === "/api/session") {
        const input = (body ?? {}) as Record<string, unknown>;
        const parentID = typeof input.parentID === "string" ? input.parentID : undefined;
        // One session store: a parent that does not exist here is not found,
        // exactly as a real server answers a parentID from another store.
        if (parentID !== undefined && !sessions.some((s) => s.id === parentID)) {
          return respond(404, {
            _tag: "SessionNotFoundError",
            sessionID: parentID,
            message: `Session not found: ${parentID}`,
          });
        }
        const locationDirectory =
          typeof input.location === "object" &&
          input.location !== null &&
          typeof (input.location as { directory?: unknown }).directory === "string"
            ? (input.location as { directory: string }).directory
            : defaultDirectory;
        const session: InternalSession = {
          id: typeof input.id === "string" ? input.id : `ses_fake_${nextID++}`,
          parentID,
          title: typeof input.title === "string" ? input.title : undefined,
          agent: typeof input.agent === "string" ? input.agent : undefined,
          model: input.model,
          // Published shape: `location` is `{ "directory" }`.
          location: { directory: locationDirectory },
          metadata:
            typeof input.metadata === "object" && input.metadata !== null
              ? (input.metadata as Record<string, unknown>)
              : undefined,
          active: false,
        };
        sessions.push(session);
        return respond(200, { data: info(session) }); // { data: Session.Info }
      }
      if (request.method === "POST" && url.pathname === "/api/experimental/session/import") {
        if (options.importUnavailable)
          return respond(404, { error: `no route: POST ${url.pathname}` });
        const serverFailure = () =>
          respond(500, {
            _tag: "UnknownError",
            message: "Server failed to handle the request. Check server logs for details.",
            ref: `err_fake_${nextID++}`,
          });
        if (options.importFault === "fail") return serverFailure();
        const input = (body ?? {}) as {
          info?: Record<string, unknown>;
          messages?: unknown;
          location?: { directory?: unknown };
        };
        const importedID = input.info?.id;
        if (typeof importedID !== "string" || !importedID.startsWith("ses")) {
          return respond(
            400,
            invalidRequest('Expected a string starting with "ses"\n at ["info"]["id"]'),
          );
        }
        if (sessions.some((s) => s.id === importedID)) {
          return respond(409, {
            _tag: "ConflictError",
            message: `Session already exists: ${importedID}`,
            resource: importedID,
          });
        }
        const parentID = typeof input.info?.parentID === "string" ? input.info.parentID : undefined;
        if (parentID !== undefined && !sessions.some((s) => s.id === parentID)) {
          return respond(404, {
            _tag: "SessionNotFoundError",
            sessionID: parentID,
            message: `Session not found: ${parentID}`,
          });
        }
        if (!Array.isArray(input.messages))
          return respond(400, invalidRequest('Expected an array\n at ["messages"]'));
        const incomingIDs = input.messages
          .map((message) => (message as { id?: unknown } | null)?.id)
          .filter((value): value is string => typeof value === "string");
        for (const messageID of incomingIDs) {
          const holder = usedMessageIDs.get(messageID);
          if (holder !== undefined && holder !== importedID) {
            // The real server's answer to a message ID it already holds. Nothing
            // is created: the session is pushed only after this check.
            return respond(500, {
              _tag: "UnknownError",
              message: "Server failed to handle the request. Check server logs for details.",
              ref: `err_fake_${nextID++}`,
            });
          }
        }
        for (const messageID of incomingIDs) usedMessageIDs.set(messageID, importedID);
        const session: InternalSession = {
          id: importedID,
          parentID,
          title: typeof input.info?.title === "string" ? input.info.title : undefined,
          agent: typeof input.info?.agent === "string" ? input.info.agent : undefined,
          model: input.info?.model,
          location: {
            directory:
              typeof input.location?.directory === "string"
                ? input.location.directory
                : defaultDirectory,
          },
          metadata:
            typeof input.info?.metadata === "object" && input.info.metadata !== null
              ? (input.info.metadata as Record<string, unknown>)
              : undefined,
          active: false,
        };
        sessions.push(session);
        messages[importedID] = input.messages as FakeMessage[];
        if (options.importFault === "failAfterCreate") return serverFailure();
        if (options.importFault === "loseAfterCreate") {
          // The copy exists, but its answer does not arrive within a caller's
          // deadline: as far as the caller can tell, the request is lost.
          await new Promise((resolve) => setTimeout(resolve, options.importHangMs ?? 10_000));
        }
        return respond(200, { data: info(session) });
      }
      if (sessionMatch && request.method === "DELETE") {
        const id = decodeURIComponent(sessionMatch[1] as string);
        const index = sessions.findIndex((s) => s.id === id);
        if (index < 0) return respond(404, { error: "no such session" });
        sessions.splice(index, 1);
        return respond(204); // HTTP 204, no body (per the published spec)
      }
      if (sessionMatch && request.method === "GET") {
        const id = decodeURIComponent(sessionMatch[1] as string);
        const session = sessions.find((s) => s.id === id);
        if (!session) return respond(404, { error: "no such session" });
        return respond(200, info(session));
      }
      if (sessionMatch && request.method === "PATCH") {
        // PATCH /api/session/{id}: `title` renames, `metadata` replaces the whole
        // object rather than merging into it, and the answer is 204 (seen live
        // on 2026-12-02).
        const id = decodeURIComponent(sessionMatch[1] as string);
        const session = sessions.find((s) => s.id === id);
        if (!session) return respond(404, { error: "no such session" });
        const input = (body ?? {}) as { title?: unknown; metadata?: unknown };
        if (typeof input.title === "string") session.title = input.title;
        if (input.metadata !== undefined) {
          session.metadata = input.metadata as Record<string, unknown> | undefined;
        }
        return respond(204);
      }
      if (exportMatch && request.method === "GET") {
        if (options.exportUnavailable)
          return respond(404, { error: `no route: GET ${url.pathname}` });
        const id = decodeURIComponent(exportMatch[1] as string);
        const session = sessions.find((s) => s.id === id);
        if (!session)
          return respond(404, {
            _tag: "SessionNotFoundError",
            sessionID: id,
            message: `Session not found: ${id}`,
          });
        // Published shape: { data: { info, messages } } — a complete transcript.
        return respond(200, { data: { info: info(session), messages: messages[id] ?? [] } });
      }
      if (subMatch) {
        const id = decodeURIComponent(subMatch[1] as string);
        const action = subMatch[2] as string;
        const session = sessions.find((s) => s.id === id);
        if (!session) return respond(404, { error: "no such session" });
        if (action === "inbox") {
          return respond(200, { data: inbox[id] ?? [] });
        }
        if (action === "prompt") {
          if ((options.hangFirstPromptMs ?? 0) > 0 && hungPrompts === 0) {
            hungPrompts += 1;
            await new Promise((resolve) => setTimeout(resolve, options.hangFirstPromptMs));
          }
          const input = (body ?? {}) as {
            text?: unknown;
            delivery?: unknown;
            metadata?: unknown;
            resume?: unknown;
            id?: unknown;
          };
          if (typeof input.text !== "string" || input.text.length === 0) {
            return respond(400, { error: "text is required" });
          }
          // A caller-chosen ID must look like a message ID (seen live: 400 otherwise).
          if (
            input.id !== undefined &&
            input.id !== null &&
            (typeof input.id !== "string" || !input.id.startsWith("msg_"))
          ) {
            return respond(
              400,
              invalidRequest('Expected a string starting with "msg_"\n at ["id"]'),
            );
          }
          // The real server rejects unknown delivery values — the fake must
          // too, so a hub regression cannot hide (X8b).
          if (
            input.delivery !== undefined &&
            input.delivery !== "steer" &&
            input.delivery !== "queue"
          ) {
            return respond(400, { error: 'delivery must be "steer" or "queue"' });
          }
          const delivery = input.delivery === "queue" ? "queue" : "steer";
          const byID = promptItems.get(id) ?? new Map<string, FakeInboxItem>();
          promptItems.set(id, byID);
          if (typeof input.id === "string") {
            // Idempotency (published spec, seen live): the same ID again returns
            // the original item instead of adding a second one; the same ID on
            // another session is a conflict.
            for (const [otherID, items] of promptItems) {
              if (otherID !== id && items.has(input.id)) {
                return respond(409, {
                  _tag: "ConflictError",
                  message: `Message ${input.id} already belongs to session ${otherID}`,
                  resource: input.id,
                });
              }
            }
            const original = byID.get(input.id);
            if (original !== undefined) return respond(200, { data: original });
          }
          const item: FakeInboxItem = {
            id: typeof input.id === "string" ? input.id : `msg_fake_${nextID++}`,
            sessionID: id,
            time: { created: Date.now() },
            type: "user",
            payload: { text: input.text },
            delivery,
          };
          byID.set(item.id, item);
          usedMessageIDs.set(item.id, id);
          const list = messages[id] ?? (messages[id] = []);
          if (input.resume === false) {
            // `resume: false` adds the message to the inbox without starting
            // the agent; it is delivered the next time the session runs.
            (inbox[id] ?? (inbox[id] = [])).push(item);
          } else {
            // The next run delivers parked messages first, then this one.
            for (const parked of inbox[id] ?? [])
              list.push({ id: parked.id, role: "user", text: parked.payload.text });
            delete inbox[id];
            list.push({ id: item.id, role: "user", text: input.text });
            turnsStarted[id] = (turnsStarted[id] ?? 0) + 1;
          }
          // Real shape: { data: { id, sessionID, time, type, payload, delivery } }.
          return respond(200, { data: item });
        }
        if (action === "generate") {
          const input = (body ?? {}) as { prompt?: unknown };
          if (typeof input.prompt !== "string" || input.prompt.length === 0) {
            return respond(400, { error: "prompt is required" });
          }
          // Real shape: { data: { text, tokens, cost } } — a bare { text } is NOT it.
          return respond(200, {
            data: {
              text: options.generateText ?? "generated answer",
              tokens: { input: 5, output: 7 },
              cost: { total: 0.0001 },
            },
          });
        }
        if (action === "fork") {
          // The real server requires a JSON object body and answers 400
          // "Expected object" otherwise (seen live on 2026-12-02). The fake mirrors that,
          // so a hub that sends no body fails here as it would for real.
          if (typeof body !== "object" || body === null || Array.isArray(body)) {
            return respond(400, {
              _tag: "InvalidRequestError",
              message: "Expected object",
              kind: "Payload",
            });
          }
          const input = body as { before?: unknown };
          void input; // accepted per spec; the fake ignores its semantics
          // A real server titles a fork "<title> (fork #N)" (seen live on
          // 2026-12-02). The fake numbers forks of one source the same way.
          const forkCount = sessions.filter((s) => s.parentID === session.id).length + 1;
          const forked: InternalSession = {
            id: `ses_fake_${nextID++}`,
            parentID: session.id,
            title:
              session.title === undefined ? undefined : `${session.title} (fork #${forkCount})`,
            agent: session.agent,
            model: session.model,
            location: session.location,
            active: false,
          };
          sessions.push(forked);
          return respond(200, { data: info(forked) }); // { data: Session.Info }
        }
        if (action === "message") {
          // Newest first unless `order` says otherwise, in the published record shape.
          return respond(200, page((messages[id] ?? []).map(wireMessage), url));
        }
      }
      return respond(404, { error: `no route: ${request.method} ${url.pathname}` });
    },
  });

  return {
    url: `http://127.0.0.1:${server.port}`,
    port: server.port,
    requests,
    async stop() {
      await server.stop(true);
    },
    setSessions(next) {
      sessions.length = 0;
      sessions.push(...next.map((s) => ({ ...withDirectory(s), active: false })));
    },
    setActive(ids) {
      for (const session of sessions) session.active = ids.includes(session.id);
    },
    sessionsState() {
      return sessions.map(info);
    },
    messagesFor(sessionID) {
      return messages[sessionID] ?? [];
    },
    inboxFor(sessionID) {
      return inbox[sessionID] ?? [];
    },
    turnsStartedFor(sessionID) {
      return turnsStarted[sessionID] ?? 0;
    },
  };
}

export interface Machine {
  /** The canonical `IP:PORT` key this machine stands for. */
  key: string;
  member: import("../src/harness/opencode/client.ts").Member;
  fake: FakeOpencode;
}

/**
 * Pair a fake server with the canonical key of the machine it stands for.
 * Machines are simulated at the seam: the hub reaches the fake through the
 * loopback URL, but the registry carries the canonical IP:PORT key. The
 * platform is DECLARED by the test (never inferred), mirroring mars.json.
 */
export async function startMachine(spec: {
  key: string;
  platform: string;
  label?: string;
  password?: string;
  sessions?: FakeSeedSession[];
  activeIDs?: string[];
  messages?: Record<string, FakeMessage[]>;
  generateText?: string;
  version?: string;
  hostname?: string;
  urls?: string[];
  shells?: FakeShell[];
  exportUnavailable?: boolean;
  importUnavailable?: boolean;
  hangFirstPromptMs?: number;
  pageCap?: number;
  repeatCursor?: boolean;
  hangSessionsMs?: number;
  importFault?: "fail" | "failAfterCreate" | "loseAfterCreate";
  importHangMs?: number;
  /** Working directory of seeded sessions that do not carry one. Defaults
   * per declared platform: `C:\repos\mars` on Windows-like platforms,
   * `/home/dev/repos/mars` elsewhere. */
  directory?: string;
  /** The member's declared project roots. Defaults to the parent of the
   * default directory, so every session of a simulated machine is in scope
   * unless a test says otherwise. */
  roots?: string[];
}): Promise<Machine> {
  const defaults = defaultLocationFor(spec.platform);
  const directory = spec.directory ?? defaults.directory;
  const roots = spec.roots ?? defaults.roots;
  const fake = await startFakeOpencode({
    password: spec.password,
    sessions: spec.sessions,
    activeIDs: spec.activeIDs,
    messages: spec.messages,
    generateText: spec.generateText,
    version: spec.version,
    hostname: spec.hostname,
    urls: spec.urls,
    shells: spec.shells,
    directory,
    exportUnavailable: spec.exportUnavailable,
    importUnavailable: spec.importUnavailable,
    hangFirstPromptMs: spec.hangFirstPromptMs,
    pageCap: spec.pageCap,
    repeatCursor: spec.repeatCursor,
    hangSessionsMs: spec.hangSessionsMs,
    importFault: spec.importFault,
    importHangMs: spec.importHangMs,
  });
  return {
    key: spec.key,
    member: {
      key: spec.key,
      url: fake.url,
      label: spec.label,
      password: spec.password,
      platform: spec.platform,
      roots,
    },
    fake,
  };
}
