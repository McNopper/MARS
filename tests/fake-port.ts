// In-memory HarnessPort fake: one session store per member key, so two
// members behave like two machines (a `parentId` that does not exist in that
// member's store is rejected, exactly as the HTTP fake rejects it). It mirrors
// every behavior tests/fake-opencode.ts has — session location and metadata;
// sends that park without waking; idempotent message IDs; fork titling;
// export/import with the ses/409/404/message-ID-once rules — but without an
// HTTP server. Every call is recorded as { member, method, path, body } where
// `path` looks like the HTTP route and `body` is the wire shape (undefined
// fields dropped, as JSON over the wire would drop them).

import type {
  CreateInput,
  HarnessMessage,
  HarnessPort,
  HarnessProfile,
  ImportInput,
  Member,
  SendInput,
  Transcript,
} from "../src/core/port.ts";
import { PortError } from "../src/core/port.ts";
import { defaultLocationFor } from "./locations.ts";

export interface FakeSeedSession {
  id: string;
  parentID?: string;
  title?: string;
  agent?: string;
  model?: unknown;
  /** Working directory in the wire shape (`location.directory`). A session
   * without one gets the machine's default directory. */
  location?: { directory?: string };
  /** Opaque to the harness, returned as given. */
  metadata?: Record<string, unknown>;
}

export interface FakeMessage {
  id: string;
  role: "user" | "assistant";
  text: string;
}

/** A pending inbox item, in the wire shape of the prompt response. */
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

export interface FakeMachineSpec {
  /** Declared by the test, never inferred (default: "windows"). */
  platform?: string;
  label?: string;
  /** Project roots. Defaults to the parent of the default directory, so every
   * session of a simulated machine is in scope unless a test says otherwise. */
  roots?: string[];
  /** Working directory of sessions that do not carry one. */
  directory?: string;
  sessions?: FakeSeedSession[];
  /** IDs of sessions currently running (the `running` state source). */
  activeIDs?: string[];
  /** Transcript per session ID. */
  messages?: Record<string, FakeMessage[]>;
  /** Answer served for ask(). */
  generateText?: string;
  /** Served by the profile. */
  version?: string;
  hostname?: string;
  shells?: FakeShell[];
  /** An older server without the experimental export route answers 404. */
  exportUnavailable?: boolean;
  /** An older server without the experimental import route answers 404. */
  importUnavailable?: boolean;
  /** The first send's answer is lost after being applied: the port retries
   * once with the same message ID, and nothing is delivered twice. */
  hangFirstSend?: boolean;
  /** How the next transcript import fails: a server error that creates nothing
   * (`fail`), one thrown after the copy was created (`failAfterCreate`), or an
   * answer that never arrives after it was created (`loseAfterCreate`). */
  importFault?: ImportFault;
  /** The next session listing fails: the hub cannot see what the member holds. */
  listFault?: "fail";
  /** Every send fails with a server error, after reaching the member. */
  sendFault?: "fail";
  /** Every delete fails with a server error. */
  removeFault?: "fail";
  /** Every metadata update fails with a server error, after reaching the member. */
  metadataFault?: "fail";
}

export type ImportFault = "fail" | "failAfterCreate" | "loseAfterCreate";

/** The real server's answer to an internal failure (seen live on 2026-12-02, for a reused message ID). */
function importServerFailure(): PortError {
  return new PortError(
    "OpenCode API POST /api/experimental/session/import failed with HTTP 500: Server failed to handle the request. Check server logs for details.",
    500,
  );
}

export interface RecordedCall {
  /** The member key the call went to. */
  member: string;
  method: string;
  /** pathname including search, e.g. /api/session/ses_1/prompt */
  path: string;
  body: unknown;
}

export interface FakePortStore {
  /** Every call in arrival order, recorded before the behavior runs. */
  requests: RecordedCall[];
  /** Replace the session list (simulates the next discovery poll). */
  setSessions(sessions: FakeSeedSession[]): void;
  /** Replace the active set. */
  setActive(ids: string[]): void;
  /** Current session state, including sessions created or forked via the port. */
  sessionsState(): FakeSeedSession[];
  /** Messages recorded for a session (waking sends append here). */
  messagesFor(sessionID: string): FakeMessage[];
  /** Messages parked with `wake: false`, not yet delivered to the model. */
  inboxFor(sessionID: string): FakeInboxItem[];
  /** How many times a send started the agent of a session. */
  turnsStartedFor(sessionID: string): number;
}

export interface FakePortMachine {
  /** The canonical `IP:PORT` key this machine stands for. */
  key: string;
  member: Member;
  fake: FakePortStore;
}

export interface FakePortOptions {
  /** Per-machine declarations, keyed by canonical key. */
  machines?: Record<string, FakeMachineSpec>;
}

interface ResolvedSpec {
  platform: string;
  label?: string;
  roots: string[];
  directory: string;
  sessions: FakeSeedSession[];
  activeIDs: string[];
  messages: Record<string, FakeMessage[]>;
  generateText?: string;
  version?: string;
  hostname?: string;
  shells?: FakeShell[];
  exportUnavailable?: boolean;
  importUnavailable?: boolean;
  hangFirstSend?: boolean;
  importFault?: ImportFault;
  listFault?: "fail";
  sendFault?: "fail";
  removeFault?: "fail";
  metadataFault?: "fail";
}

interface InternalSession extends FakeSeedSession {
  active: boolean;
}

interface Store {
  spec: ResolvedSpec;
  requests: RecordedCall[];
  sessions: InternalSession[];
  messages: Record<string, FakeMessage[]>;
  inbox: Record<string, FakeInboxItem[]>;
  turnsStarted: Record<string, number>;
  /** Per session, every prompt item by ID: the source of idempotent repeats. */
  promptItems: Map<string, Map<string, FakeInboxItem>>;
  /** Every message ID in this store and the session that holds it: a store
   * holds each message ID once (seen live on 2026-12-02 — a second import of
   * the same message IDs fails with 500 and creates nothing). */
  usedMessageIDs: Map<string, string>;
  hung: boolean;
  nextID: number;
}

/** The wire drops undefined fields; the records mirror what JSON would carry. */
function wire(body: unknown): unknown {
  if (body === undefined) return null;
  return JSON.parse(JSON.stringify(body)) as unknown;
}

/** The prompt body, exactly as the OpenCode client builds it. */
function promptBody(input: SendInput): Record<string, unknown> {
  const body: Record<string, unknown> = {
    text: input.text,
    delivery: input.mode === "interrupt" ? "steer" : "queue",
    metadata: input.metadata,
  };
  if (input.wake === false) body.resume = false;
  if (input.messageId !== undefined) body.id = `msg_${input.messageId.replace(/-/g, "")}`;
  return body;
}

function freshSessionID(): string {
  return `ses_${crypto.randomUUID().replace(/-/g, "").slice(0, 26)}`;
}

export function createFakePort(options: FakePortOptions = {}): {
  port: HarnessPort;
  machine(key: string, spec?: FakeMachineSpec): FakePortMachine;
} {
  const stores = new Map<string, Store>();

  const specFor = (key: string, spec?: FakeMachineSpec): ResolvedSpec => {
    const raw = { ...(options.machines?.[key] ?? {}), ...(spec ?? {}) };
    const platform = raw.platform ?? "windows";
    const defaults = defaultLocationFor(platform);
    const directory = raw.directory ?? defaults.directory;
    const roots = raw.roots ?? defaults.roots;
    return {
      platform,
      label: raw.label,
      roots,
      directory,
      sessions: raw.sessions ?? [],
      activeIDs: raw.activeIDs ?? [],
      messages: raw.messages ?? {},
      generateText: raw.generateText,
      version: raw.version,
      hostname: raw.hostname,
      shells: raw.shells,
      exportUnavailable: raw.exportUnavailable,
      importUnavailable: raw.importUnavailable,
      hangFirstSend: raw.hangFirstSend,
      importFault: raw.importFault,
      listFault: raw.listFault,
      sendFault: raw.sendFault,
      removeFault: raw.removeFault,
      metadataFault: raw.metadataFault,
    };
  };

  const storeFor = (key: string, spec?: FakeMachineSpec): Store => {
    const existing = stores.get(key);
    if (existing !== undefined && spec === undefined) return existing;
    const resolved = specFor(key, spec);
    const store: Store = {
      spec: resolved,
      requests: [],
      sessions: resolved.sessions.map((s) => ({
        directory: undefined,
        metadata: undefined,
        ...s,
        location: s.location ?? { directory: resolved.directory },
        active: (resolved.activeIDs ?? []).includes(s.id),
      })),
      messages: structuredClone(resolved.messages),
      inbox: {},
      turnsStarted: {},
      promptItems: new Map(),
      usedMessageIDs: new Map(),
      hung: false,
      nextID: 1,
    };
    stores.set(key, store);
    return store;
  };

  const info = (session: InternalSession): FakeSeedSession => {
    const { active: _active, ...rest } = session;
    return rest;
  };

  const store = (member: Member): Store => {
    const existing = stores.get(member.key);
    if (existing === undefined) {
      throw new Error(`no simulated machine configured for member ${member.key}`);
    }
    return existing;
  };

  const record = (s: Store, member: Member, method: string, path: string, body: unknown): void => {
    s.requests.push({ member: member.key, method, path, body: wire(body) });
  };

  const requireSession = (s: Store, sessionID: string): InternalSession => {
    const session = s.sessions.find((cand) => cand.id === sessionID);
    if (session === undefined) {
      throw new PortError(
        `OpenCode API GET /api/session/${sessionID} failed with HTTP 404: no such session`,
        404,
      );
    }
    return session;
  };

  /** Apply one prompt to the store: idempotency, parking, turns. Mirrors the
   * HTTP fake's prompt behavior, including the 409 on a foreign message ID. */
  const applyPrompt = (
    s: Store,
    sessionID: string,
    body: Record<string, unknown>,
  ): FakeInboxItem => {
    const byID = s.promptItems.get(sessionID) ?? new Map<string, FakeInboxItem>();
    s.promptItems.set(sessionID, byID);
    const id = body.id as string | undefined;
    if (typeof id === "string") {
      for (const [otherID, items] of s.promptItems) {
        if (otherID !== sessionID && items.has(id)) {
          throw new PortError(
            `OpenCode API POST /api/session/${sessionID}/prompt failed with HTTP 409: Message ${id} already belongs to session ${otherID}`,
            409,
          );
        }
      }
      const original = byID.get(id);
      if (original !== undefined) return original;
    }
    const item: FakeInboxItem = {
      id: typeof id === "string" ? id : `msg_fake_${s.nextID++}`,
      sessionID,
      time: { created: Date.now() },
      type: "user",
      payload: { text: body.text as string },
      delivery: body.delivery === "queue" ? "queue" : "steer",
    };
    byID.set(item.id, item);
    s.usedMessageIDs.set(item.id, sessionID);
    const list = s.messages[sessionID] ?? (s.messages[sessionID] = []);
    if (body.resume === false) {
      // `resume: false` adds the message to the inbox without starting the
      // agent; it is delivered the next time the session runs.
      (s.inbox[sessionID] ?? (s.inbox[sessionID] = [])).push(item);
    } else {
      // The next run delivers parked messages first, then this one.
      for (const parked of s.inbox[sessionID] ?? []) {
        list.push({ id: parked.id, role: "user", text: parked.payload.text });
      }
      delete s.inbox[sessionID];
      list.push({ id: item.id, role: "user", text: body.text as string });
      s.turnsStarted[sessionID] = (s.turnsStarted[sessionID] ?? 0) + 1;
    }
    return item;
  };

  const doSend = (
    s: Store,
    member: Member,
    sessionID: string,
    body: Record<string, unknown>,
  ): void => {
    requireSession(s, sessionID);
    applyPrompt(s, sessionID, body);
  };

  const port: HarnessPort = {
    name: "opencode",
    capabilities: { interrupt: true, transientAsk: true, transcriptCopy: true },

    listSessions(member) {
      const s = store(member);
      // The same request the OpenCode adapter sends: every page, oldest first.
      record(s, member, "GET", "/api/session?limit=200&order=asc", null);
      if (s.spec.listFault === "fail") {
        return Promise.reject(
          new PortError("OpenCode API GET /api/session did not answer: connection reset"),
        );
      }
      return Promise.resolve(s.sessions.map(info));
    },

    listActiveSessionIds(member) {
      const s = store(member);
      record(s, member, "GET", "/api/session/active", null);
      return Promise.resolve(
        s.sessions.filter((session) => session.active).map((session) => session.id),
      );
    },

    send(member, sessionID, input: SendInput) {
      const s = store(member);
      const body = promptBody(input);
      if (s.spec.sendFault === "fail") {
        record(s, member, "POST", `/api/session/${encodeURIComponent(sessionID)}/prompt`, body);
        return Promise.reject(
          new PortError(
            `OpenCode API POST /api/session/${encodeURIComponent(sessionID)}/prompt failed with HTTP 500: Server failed to handle the request.`,
            500,
          ),
        );
      }
      if (s.spec.hangFirstSend === true && !s.hung) {
        // The first attempt is applied, but its answer is lost. The port
        // retries once with the same message ID — the idempotent repeat
        // returns the original item, so nothing is delivered twice.
        s.hung = true;
        record(s, member, "POST", `/api/session/${encodeURIComponent(sessionID)}/prompt`, body);
        try {
          doSend(s, member, sessionID, body);
        } catch {
          // the answer was lost either way; the retry reports the outcome
        }
        record(s, member, "POST", `/api/session/${encodeURIComponent(sessionID)}/prompt`, body);
        doSend(s, member, sessionID, body);
        return Promise.resolve();
      }
      record(s, member, "POST", `/api/session/${encodeURIComponent(sessionID)}/prompt`, body);
      try {
        doSend(s, member, sessionID, body);
        return Promise.resolve();
      } catch (error) {
        return Promise.reject(error);
      }
    },

    async ask(member, sessionID, question) {
      const s = store(member);
      record(s, member, "POST", `/api/session/${encodeURIComponent(sessionID)}/generate`, {
        prompt: question,
      });
      requireSession(s, sessionID);
      return s.spec.generateText ?? "generated answer";
    },

    async fork(member, sessionID) {
      const s = store(member);
      record(s, member, "POST", `/api/session/${encodeURIComponent(sessionID)}/fork`, {});
      const session = requireSession(s, sessionID);
      // A real harness titles a fork "<title> (fork #N)" (seen live on
      // 2026-12-02). The fake numbers forks of one source the same way.
      const forkCount = s.sessions.filter((cand) => cand.parentID === session.id).length + 1;
      const forked: InternalSession = {
        id: `ses_fake_${s.nextID++}`,
        parentID: session.id,
        title: session.title === undefined ? undefined : `${session.title} (fork #${forkCount})`,
        agent: session.agent,
        model: session.model,
        location: session.location,
        active: false,
      };
      s.sessions.push(forked);
      return info(forked);
    },

    create(member, input: CreateInput) {
      const s = store(member);
      const body = {
        title: input.title,
        parentID: input.parentId,
        agent: input.agent,
        model: input.model,
        metadata: input.metadata,
        location: input.directory === undefined ? undefined : { directory: input.directory },
      };
      record(s, member, "POST", "/api/session", body);
      // One session store: a parent that does not exist here is not found,
      // exactly as a real server answers a parentID from another store.
      if (input.parentId !== undefined && !s.sessions.some((cand) => cand.id === input.parentId)) {
        return Promise.reject(
          new PortError(
            `OpenCode API POST /api/session failed with HTTP 404: Session not found: ${input.parentId}`,
            404,
          ),
        );
      }
      const session: InternalSession = {
        id: `ses_fake_${s.nextID++}`,
        parentID: input.parentId,
        title: input.title,
        agent: input.agent,
        model: input.model,
        location: { directory: input.directory ?? s.spec.directory },
        metadata: input.metadata,
        active: false,
      };
      s.sessions.push(session);
      return Promise.resolve(info(session));
    },

    remove(member, sessionID) {
      const s = store(member);
      record(s, member, "DELETE", `/api/session/${encodeURIComponent(sessionID)}`, null);
      if (s.spec.removeFault === "fail") {
        return Promise.reject(
          new PortError(
            `OpenCode API DELETE /api/session/${sessionID} failed with HTTP 500: Server failed to handle the request.`,
            500,
          ),
        );
      }
      const index = s.sessions.findIndex((cand) => cand.id === sessionID);
      if (index < 0) {
        return Promise.reject(
          new PortError(
            `OpenCode API DELETE /api/session/${sessionID} failed with HTTP 404: no such session`,
            404,
          ),
        );
      }
      s.sessions.splice(index, 1);
      return Promise.resolve();
    },

    async setSessionMetadata(member, sessionID, metadata) {
      const s = store(member);
      // The real server replaces the whole object and answers 204 (seen live).
      record(s, member, "PATCH", `/api/session/${encodeURIComponent(sessionID)}`, { metadata });
      if (s.spec.metadataFault === "fail") {
        return Promise.reject(
          new PortError(
            `OpenCode API PATCH /api/session/${sessionID} failed with HTTP 500: Server failed to handle the request.`,
            500,
          ),
        );
      }
      const session = requireSession(s, sessionID);
      session.metadata = JSON.parse(JSON.stringify(metadata)) as Record<string, unknown>;
      return Promise.resolve();
    },

    async listMessages(member, sessionID, query) {
      const s = store(member);
      // The same request the OpenCode adapter sends: every page.
      const search = new URLSearchParams({ limit: "200" });
      if (query?.order !== undefined) search.set("order", query.order);
      record(
        s,
        member,
        "GET",
        `/api/session/${encodeURIComponent(sessionID)}/message?${search.toString()}`,
        null,
      );
      requireSession(s, sessionID);
      // The published record shape: `type` is the role; a user record carries
      // `text`, an assistant record its text under `content`.
      return (s.messages[sessionID] ?? []).map((message) =>
        message.role === "assistant"
          ? { id: message.id, type: "assistant", content: [{ type: "text", text: message.text }] }
          : { id: message.id, type: "user", text: message.text },
      ) as unknown as HarnessMessage[];
    },

    async exportTranscript(member, sessionID): Promise<Transcript> {
      const s = store(member);
      record(
        s,
        member,
        "GET",
        `/api/experimental/session/${encodeURIComponent(sessionID)}/export`,
        null,
      );
      if (s.spec.exportUnavailable === true) {
        throw new PortError(
          `OpenCode API GET /api/experimental/session/${sessionID}/export failed with HTTP 404: no route`,
          404,
        );
      }
      const session = requireSession(s, sessionID);
      return {
        info: info(session),
        messages: [...(s.messages[sessionID] ?? [])] as unknown as HarnessMessage[],
      };
    },

    importTranscript(member, input: ImportInput) {
      const s = store(member);
      const body = {
        info: input.info,
        messages: input.messages,
        location: input.directory === undefined ? undefined : { directory: input.directory },
      };
      record(s, member, "POST", "/api/experimental/session/import", body);
      if (s.spec.importUnavailable === true) {
        return Promise.reject(
          new PortError(
            "OpenCode API POST /api/experimental/session/import failed with HTTP 404: no route",
            404,
          ),
        );
      }
      if (s.spec.importFault === "fail") return Promise.reject(importServerFailure());
      const importedID = input.info.id;
      if (typeof importedID !== "string" || !importedID.startsWith("ses")) {
        return Promise.reject(
          new PortError(
            `OpenCode API POST /api/experimental/session/import failed with HTTP 400: Expected a string starting with "ses"`,
            400,
          ),
        );
      }
      if (s.sessions.some((cand) => cand.id === importedID)) {
        return Promise.reject(
          new PortError(
            `OpenCode API POST /api/experimental/session/import failed with HTTP 409: Session already exists: ${importedID}`,
            409,
          ),
        );
      }
      if (
        input.info.parentID !== undefined &&
        !s.sessions.some((cand) => cand.id === input.info.parentID)
      ) {
        return Promise.reject(
          new PortError(
            `OpenCode API POST /api/experimental/session/import failed with HTTP 404: Session not found: ${input.info.parentID}`,
            404,
          ),
        );
      }
      const incomingIDs = input.messages
        .map((message) => (message as { id?: unknown } | null)?.id)
        .filter((value): value is string => typeof value === "string");
      for (const messageID of incomingIDs) {
        const holder = s.usedMessageIDs.get(messageID);
        if (holder !== undefined && holder !== importedID) {
          // The real server's answer to a message ID it already holds. Nothing
          // is created: the session is pushed only after this check.
          return Promise.reject(
            new PortError(
              "OpenCode API POST /api/experimental/session/import failed with HTTP 500: Server failed to handle the request. Check server logs for details.",
              500,
            ),
          );
        }
      }
      for (const messageID of incomingIDs) s.usedMessageIDs.set(messageID, importedID);
      const session: InternalSession = {
        id: importedID,
        parentID: input.info.parentID,
        title: input.info.title,
        agent: input.info.agent,
        model: (input.info as { model?: unknown }).model,
        location: { directory: input.directory ?? s.spec.directory },
        metadata: input.info.metadata,
        active: false,
      };
      s.sessions.push(session);
      s.messages[importedID] = input.messages as unknown as FakeMessage[];
      if (s.spec.importFault === "failAfterCreate") {
        return Promise.reject(importServerFailure());
      }
      if (s.spec.importFault === "loseAfterCreate") {
        // The copy exists, but the answer never arrives: as far as the caller
        // can tell, the request is simply lost.
        return Promise.reject(
          new PortError(
            "OpenCode API POST /api/experimental/session/import did not answer: connection reset",
          ),
        );
      }
      return Promise.resolve(info(session));
    },

    profile(member): Promise<HarnessProfile> {
      const s = store(member);
      record(s, member, "GET", "/api/info", null);
      record(s, member, "GET", "/api/config/shell", null);
      return Promise.resolve({
        hostname: s.spec.hostname ?? "fake-host",
        version: s.spec.version ?? "2.4.3",
        shells: (
          s.spec.shells ?? [
            { name: "pwsh", acceptable: true },
            { name: "powershell", acceptable: true },
            { name: "cmd", acceptable: true },
          ]
        ).map((shell) => shell.name),
      });
    },

    freshSessionId() {
      return freshSessionID();
    },

    remapMessageIds(messages: HarnessMessage[]): HarnessMessage[] {
      // One pass over the serialized transcript, so a fresh ID is never
      // mistaken for an old one (the client's algorithm).
      const fresh = new Map<string, string>();
      const json = JSON.stringify(messages).replace(/msg_[A-Za-z0-9]+/g, (id) => {
        let next = fresh.get(id);
        if (next === undefined) {
          next = `msg_${crypto.randomUUID().replace(/-/g, "")}`;
          fresh.set(id, next);
        }
        return next;
      });
      return JSON.parse(json) as HarnessMessage[];
    },
  };

  return {
    port,
    machine(key: string, spec?: FakeMachineSpec): FakePortMachine {
      const s = storeFor(key, spec);
      const member: Member = {
        key,
        label: s.spec.label,
        platform: s.spec.platform,
        roots: s.spec.roots,
      };
      return {
        key,
        member,
        fake: {
          requests: s.requests,
          setSessions(next) {
            s.sessions = next.map((cand) => ({
              directory: undefined,
              metadata: undefined,
              ...cand,
              location: cand.location ?? { directory: s.spec.directory },
              active: false,
            }));
          },
          setActive(ids) {
            for (const session of s.sessions) session.active = ids.includes(session.id);
          },
          sessionsState() {
            return s.sessions.map(info);
          },
          messagesFor(sessionID) {
            return s.messages[sessionID] ?? [];
          },
          inboxFor(sessionID) {
            return s.inbox[sessionID] ?? [];
          },
          turnsStartedFor(sessionID) {
            return s.turnsStarted[sessionID] ?? 0;
          },
        },
      };
    },
  };
}
