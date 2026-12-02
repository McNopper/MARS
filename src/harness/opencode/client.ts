// Thin fetch wrapper over the OpenCode HTTP API shapes (Appendix A of
// docs/DESIGN.md; from the published OpenAPI spec). This is the ONLY module that calls fetch.
//
// Auth: Basic auth, user `opencode`, password = the member's server password.
// A member without a password sends no Authorization header.

import { PortError, type Member as NeutralMember } from "../../core/port.ts";

/** A member plus the OpenCode connection details (harness block of the
 * config). Everything else — key, label, platform, roots — is the neutral
 * member from the port. */
export interface Member extends NeutralMember {
  /** Base URL to reach the member's API (loopback URL for simulated machines). */
  url: string;
  /** Server password (resolved from the environment by the config loader). */
  password?: string;
}

export interface Session {
  id: string;
  parentID?: string;
  title?: string;
  agent?: string;
  model?: unknown;
  cost?: number;
  tokens?: unknown;
  time?: { created?: number; updated?: number; busy?: boolean };
  location?: { directory?: string };
  /** Opaque to OpenCode. The hub records a cross-member lineage edge here,
   * because a server rejects a `parentID` from another session store
   * (seen live on 2026-12-02: HTTP 404). */
  metadata?: Record<string, unknown>;
}

export interface PromptInput {
  text: string;
  delivery?: "steer" | "queue";
  metadata?: unknown;
  /** `false` parks the message in the target's inbox without starting the
   * agent (the API's `resume: false`, verified live on 2026-12-02); it is
   * read the next time the session runs. Default: the target is woken. */
  wake?: boolean;
  /** The hub's message ID. Sent as the API's idempotency `id`, so a retry
   * after a dropped connection returns the original item instead of a second one. */
  messageID?: string;
}

export interface CreateSessionInput {
  id?: string;
  /** A parent on THIS member only: a server rejects a parentID from another session store. */
  parentID?: string;
  title?: string;
  agent?: string;
  /** Must carry both id and providerID (variant optional) — or be omitted. */
  model?: unknown;
  permissions?: unknown;
  /** Opaque to OpenCode; children inherit the parent's metadata unless given their own. */
  metadata?: Record<string, unknown>;
  /** `{ directory }` as the member sees it. Ignored by the server when parentID is set. */
  location?: { directory?: string };
}

export interface ForkInput {
  before?: string;
}

/** An OpenCode failure, reported as the port's error with the HTTP status. */
export class OpenCodeError extends PortError {
  readonly body: string;

  constructor(status: number, body: string, method: string, path: string) {
    super(`OpenCode API ${method} ${path} failed with HTTP ${status}: ${body}`, status);
    this.name = "OpenCodeError";
    this.body = body;
  }
}

/**
 * A failure that leaves the request's outcome unknown: the connection dropped
 * or timed out before an answer arrived. An HTTP error is not one — there the
 * server answered.
 */
export class NetworkError extends Error {
  constructor(message: string, method: string, path: string) {
    super(`OpenCode API ${method} ${path} did not answer: ${message}`);
    this.name = "NetworkError";
  }
}

/**
 * The shape of a value, for an error message: never the value itself. A
 * member's answer is the owner's data (session titles, directory paths, host
 * names), and an error message travels into tool results that every agent in
 * the fleet reads, and into the hub's log.
 */
function shapeOf(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return `an array of ${value.length}`;
  if (typeof value === "object") {
    const keys = Object.keys(value as object).slice(0, 8);
    return `an object with keys ${keys.length > 0 ? keys.join(", ") : "none"}`;
  }
  return `a ${typeof value}`;
}

function authHeaders(member: Member): Record<string, string> {
  if (member.password === undefined) return {};
  return { Authorization: `Basic ${btoa(`opencode:${member.password}`)}` };
}

/** How long a member may take to answer most requests. A member that stops answering must not hold the hub. */
export const REQUEST_TIMEOUT_MS = 30_000;
/** A side question waits for a model, which can take minutes. */
export const GENERATE_TIMEOUT_MS = 600_000;
/** A transcript can be large. */
export const TRANSFER_TIMEOUT_MS = 120_000;

async function apiRequest(
  member: Member,
  method: string,
  path: string,
  options?: {
    body?: unknown;
    query?: Record<string, string>;
    timeoutMs?: number;
    /** The request carries an idempotency key, so a lost answer may be retried. */
    repeatWhenLost?: boolean;
  },
): Promise<unknown> {
  const url = new URL(path, member.url);
  if (options?.query) {
    for (const [name, value] of Object.entries(options.query)) {
      if (value !== undefined) url.searchParams.set(name, value);
    }
  }
  const init: RequestInit = {
    method,
    headers: { ...authHeaders(member) },
  };
  if (options?.body !== undefined) {
    init.headers = { ...init.headers, "Content-Type": "application/json" };
    init.body = JSON.stringify(options.body);
  }
  const route = url.pathname + url.search;
  // Reading the body is part of the request: a connection that drops after the
  // headers is as lost as one that never answered. The deadline starts afresh
  // with every attempt.
  const attempt = async (): Promise<{ response: Response; text: string }> => {
    try {
      const response = await fetch(url, {
        ...init,
        signal: AbortSignal.timeout(options?.timeoutMs ?? REQUEST_TIMEOUT_MS),
      });
      return { response, text: await response.text() };
    } catch (error) {
      throw new NetworkError((error as Error).message, method, route);
    }
  };
  let outcome: { response: Response; text: string };
  try {
    outcome = await attempt();
  } catch (error) {
    // Only a request that can be repeated safely is repeated: one that
    // carries the hub's idempotency key. Everything else is reported as lost.
    if (!options?.repeatWhenLost || !(error instanceof NetworkError)) throw error;
    outcome = await attempt();
  }
  const { response, text } = outcome;
  if (!response.ok) {
    throw new OpenCodeError(response.status, text, method, route);
  }
  if (text.length === 0) return undefined;
  return JSON.parse(text) as unknown;
}

function unwrapData(payload: unknown): Session[] {
  const envelope = payload as { data?: Session[] };
  if (Array.isArray(envelope?.data)) return envelope.data;
  if (Array.isArray(payload)) return payload as Session[];
  throw new Error(`unexpected session list shape: ${shapeOf(payload)}`);
}

/** The page size the hub asks for, and the most pages it follows: a list that never ends must not hang the hub. */
const PAGE_SIZE = 200;
const MAX_PAGES = 200;

/**
 * Follow a paginated list to its end. The first page takes `firstQuery`
 * (filters and order); every later page takes only the cursor, as the
 * published API asks. A cursor the server already handed back ends the loop
 * with what was fetched, so a broken cursor cannot hang the hub.
 */
async function allPages<T>(
  member: Member,
  path: string,
  firstQuery: Record<string, string>,
  read: (payload: unknown) => { items: T[]; next: string | null },
  timeoutMs?: number,
): Promise<T[]> {
  const items: T[] = [];
  const requested = new Set<string>();
  const ids = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const payload = await apiRequest(member, "GET", path, {
      query: cursor === undefined ? firstQuery : { cursor },
      timeoutMs,
    });
    const result = read(payload);
    // An item that appears on two pages is listed once: a message ID is held
    // once per store, and a session made during the listing can shift a page.
    for (const item of result.items) {
      const id = (item as { id?: unknown }).id;
      if (typeof id === "string") {
        if (ids.has(id)) continue;
        ids.add(id);
      }
      items.push(item);
    }
    if (result.next === null || requested.has(result.next)) break;
    requested.add(result.next);
    cursor = result.next;
  }
  return items;
}

function nextCursor(payload: unknown): string | null {
  const next = (payload as { cursor?: { next?: unknown } } | null)?.cursor?.next;
  return typeof next === "string" && next.length > 0 ? next : null;
}

/**
 * GET /api/session, every page: the server returns its newest 50 sessions
 * by default and a `cursor.next` for the rest (published spec; seen live on
 * 2026-12-02). One page would leave every older session invisible.
 */
export async function listSessions(member: Member, timeoutMs?: number): Promise<Session[]> {
  // Oldest first, so that the order is the same on every page and every poll.
  return allPages(
    member,
    "/api/session",
    { limit: String(PAGE_SIZE), order: "asc" },
    (payload) => ({
      items: unwrapData(payload),
      next: nextCursor(payload),
    }),
    timeoutMs,
  );
}

/** GET /api/session/active — the sessions that are currently running.
 * Real shape: `{ data: { "ses_…": { type: "running" } } }` — a map keyed by
 * session ID. Returns one Session per entry (id + what the server reports). */
export async function listActiveSessions(member: Member, timeoutMs?: number): Promise<Session[]> {
  const payload = await apiRequest(member, "GET", "/api/session/active", { timeoutMs });
  const data = (payload as { data?: unknown })?.data;
  if (Array.isArray(data)) return data as Session[];
  if (typeof data === "object" && data !== null) {
    return Object.entries(data as Record<string, unknown>).map(([id, value]) => ({
      id,
      ...(typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {}),
    })) as Session[];
  }
  throw new Error(`unexpected active session shape: ${shapeOf(payload)}`);
}

/** How long a prompt may take to be queued before the hub treats the outcome as unknown. The server returns once the message is queued. */
export const PROMPT_TIMEOUT_MS = 30_000;

/**
 * POST /api/session/{id}/prompt — steer or queue a message into a session.
 * `wake: false` sends `resume: false`. With a `messageID`, the request carries
 * it as the idempotency `id`, and one retry follows a dropped connection or a
 * timeout: the server answers a repeated ID with the original item, so nothing
 * is delivered twice (published spec; seen live on 2026-12-02).
 */
export async function promptSession(
  member: Member,
  sessionID: string,
  input: PromptInput,
  options: { timeoutMs?: number } = {},
): Promise<unknown> {
  const body: Record<string, unknown> = {
    text: input.text,
    delivery: input.delivery,
    metadata: input.metadata,
  };
  if (input.wake === false) body.resume = false;
  if (input.messageID !== undefined) body.id = `msg_${input.messageID.replace(/-/g, "")}`;
  return apiRequest(member, "POST", `/api/session/${encodeURIComponent(sessionID)}/prompt`, {
    body,
    timeoutMs: options.timeoutMs ?? PROMPT_TIMEOUT_MS,
    // The message ID is on the body as the idempotency key, so one repeat of a
    // lost request cannot deliver twice.
    repeatWhenLost: input.messageID !== undefined,
  });
}

export interface GeneratedText {
  text: string;
}

/** POST /api/session/{id}/generate — transient text from the session context (non-mutating).
 * Real response: `{ data: { text, tokens, cost } }` — the answer is read from
 * `body.data.text`. A hub reading the bare body would get undefined, so a
 * missing `data.text` throws instead of passing an empty answer along. */
export async function generateText(
  member: Member,
  sessionID: string,
  prompt: string,
  timeoutMs: number = GENERATE_TIMEOUT_MS,
): Promise<GeneratedText> {
  const payload = (await apiRequest(
    member,
    "POST",
    `/api/session/${encodeURIComponent(sessionID)}/generate`,
    { body: { prompt }, timeoutMs },
  )) as { data?: { text?: unknown }; text?: unknown };
  const text = payload?.data?.text;
  if (typeof text !== "string") {
    throw new Error(`unexpected generate response shape: no data.text in ${shapeOf(payload)}`);
  }
  return { text };
}

/** Unwrap `{ data: Session.Info }` from create/fork responses, tolerating a bare session. */
function unwrapSessionEnvelope(payload: unknown): Session {
  const envelope = payload as { data?: unknown };
  const session = (envelope?.data ?? payload) as Session;
  if (typeof session?.id !== "string") {
    throw new Error(`unexpected session response shape: no data.id in ${shapeOf(payload)}`);
  }
  return session;
}

/** POST /api/session/{id}/fork — native fork (same server only).
 * Real response: `{ data: Session.Info }` — the new session ID is `body.data.id`. */
export async function forkSession(
  member: Member,
  sessionID: string,
  input?: ForkInput,
  timeoutMs?: number,
): Promise<Session> {
  // The real server requires a JSON object body: it answers 400 "Expected
  // object" to an empty one (seen live on 2026-12-02), so an absent input is
  // sent as `{}`.
  const payload = await apiRequest(
    member,
    "POST",
    `/api/session/${encodeURIComponent(sessionID)}/fork`,
    { body: input ?? {}, timeoutMs },
  );
  return unwrapSessionEnvelope(payload);
}

/** `session.create` model: BOTH id and providerID are required (variant optional). */
export interface ModelRef {
  id: string;
  providerID: string;
  variant?: string;
}

/** POST /api/session — create a session on the member. `model` must carry both id and providerID. */
export async function createSession(
  member: Member,
  input: CreateSessionInput,
  timeoutMs?: number,
): Promise<Session> {
  if (input.model !== undefined) {
    const model = input.model as Partial<ModelRef>;
    if (
      typeof model !== "object" ||
      typeof model.id !== "string" ||
      typeof model.providerID !== "string"
    ) {
      throw new Error("model requires both id and providerID (e.g. { id, providerID, variant? })");
    }
  }
  const payload = await apiRequest(member, "POST", "/api/session", { body: input, timeoutMs });
  return unwrapSessionEnvelope(payload);
}

/** A complete session transcript as `export` returns it. */
export interface SessionTranscript {
  info: Session;
  messages: Array<Record<string, unknown>>;
}

export interface ImportSessionInput {
  /** The session to create. `id` is required and must start with `ses`. */
  info: Session;
  messages: Array<Record<string, unknown>>;
  /** `{ directory }` on the importing member; the server's working directory when omitted. */
  location?: { directory: string };
}

/** GET /api/experimental/session/{id}/export — a complete transcript of the session. Experimental: a server without it answers 404. */
export async function exportSession(
  member: Member,
  sessionID: string,
  timeoutMs: number = TRANSFER_TIMEOUT_MS,
): Promise<SessionTranscript> {
  const payload = await apiRequest(
    member,
    "GET",
    `/api/experimental/session/${encodeURIComponent(sessionID)}/export`,
    { timeoutMs },
  );
  const data = (payload as { data?: Partial<SessionTranscript> })?.data;
  if (typeof data?.info?.id !== "string" || !Array.isArray(data.messages)) {
    throw new Error(
      `unexpected export shape: no data.info.id / data.messages in ${shapeOf(payload)}`,
    );
  }
  return { info: data.info as Session, messages: data.messages };
}

/** POST /api/experimental/session/import — create a session from an exported transcript. 409 for an ID that exists; 404 for a parent that does not. */
export async function importSession(
  member: Member,
  input: ImportSessionInput,
  timeoutMs: number = TRANSFER_TIMEOUT_MS,
): Promise<Session> {
  const payload = await apiRequest(member, "POST", "/api/experimental/session/import", {
    body: { info: input.info, messages: input.messages, location: input.location },
    timeoutMs,
  });
  return unwrapSessionEnvelope(payload);
}

/** A message ID the hub may assign: the server accepts any that starts with `msg_` (seen live on 2026-12-02). */
export function freshMessageID(): string {
  return `msg_${crypto.randomUUID().replace(/-/g, "")}`;
}

/**
 * Give every message of a transcript a fresh ID, wherever an ID occurs in
 * it. An import keeps the transcript's message IDs, and a store holds each
 * message ID once: a second copy of the same source into the same store fails
 * with 500 unless the IDs are new (seen live on 2026-12-02). One pass over
 * the serialized transcript, so a fresh ID is never mistaken for an old one.
 */
export function remapMessageIDs(
  messages: Array<Record<string, unknown>>,
): Array<Record<string, unknown>> {
  const fresh = new Map<string, string>();
  const json = JSON.stringify(messages).replace(/msg_[A-Za-z0-9]+/g, (id) => {
    let next = fresh.get(id);
    if (next === undefined) {
      next = freshMessageID();
      fresh.set(id, next);
    }
    return next;
  });
  return JSON.parse(json) as Array<Record<string, unknown>>;
}

/**
 * A session ID the hub may assign to a session it imports. The server accepts
 * any ID that starts with `ses` (seen live on 2026-12-02); 26 hex characters
 * give 104 bits, so it cannot collide with a server-minted one.
 */
export function freshSessionID(): string {
  return `ses_${crypto.randomUUID().replace(/-/g, "").slice(0, 26)}`;
}

/** GET /api/session/{id}/message — the transcript. */
/**
 * GET /api/session/{id}/message, every page, in the published shape of the
 * records: `type` is `user` or `assistant`, a user record carries `text`,
 * an assistant record its text under `content` parts. One page would copy
 * only the end of a long transcript.
 */
export async function listMessages(
  member: Member,
  sessionID: string,
  query?: { order?: "asc" | "desc"; type?: string },
  timeoutMs?: number,
): Promise<Record<string, unknown>[]> {
  const first: Record<string, string> = { limit: String(PAGE_SIZE) };
  if (query?.order !== undefined) first.order = query.order;
  if (query?.type !== undefined) first.type = query.type;
  return allPages<Record<string, unknown>>(
    member,
    `/api/session/${encodeURIComponent(sessionID)}/message`,
    first,
    (payload) => {
      const data = (payload as { data?: unknown } | null)?.data;
      return {
        items: Array.isArray(data) ? (data as Record<string, unknown>[]) : [],
        next: nextCursor(payload),
      };
    },
    timeoutMs,
  );
}

/**
 * PATCH /api/session/{id} with the whole `metadata` object. The server
 * replaces the object, it does not merge, and answers 204 (seen live on
 * 2026-12-02): the caller sends everything the session is to carry.
 */
export async function setSessionMetadata(
  member: Member,
  sessionID: string,
  metadata: Record<string, unknown>,
  timeoutMs?: number,
): Promise<void> {
  await apiRequest(member, "PATCH", `/api/session/${encodeURIComponent(sessionID)}`, {
    body: { metadata },
    timeoutMs,
  });
}

/** DELETE /api/session/{id} - delete a session (ephemeral fork drop). */
export async function deleteSession(
  member: Member,
  sessionID: string,
  timeoutMs?: number,
): Promise<void> {
  await apiRequest(member, "DELETE", `/api/session/${encodeURIComponent(sessionID)}`, {
    timeoutMs,
  });
}

export interface ServerInfo {
  version?: string;
  pid?: number;
  hostname?: string;
  /** NEVER shown by the hub: on a real machine this carried a public tunnel
   * address. The hub reads /api/info for version and hostname only. */
  urls?: unknown;
  paths?: { tmp?: string };
  capabilities?: unknown;
}

/** GET /api/info — self-reported server profile, informational only.
 * The declared `platform` always comes from the config, never from here. */
export async function getServerInfo(member: Member, timeoutMs?: number): Promise<ServerInfo> {
  const payload = await apiRequest(member, "GET", "/api/info", { timeoutMs });
  if (typeof payload !== "object" || payload === null) {
    throw new Error(`unexpected /api/info shape: ${shapeOf(payload)}`);
  }
  return payload as ServerInfo;
}

export interface ShellInfo {
  path?: string;
  name: string;
  acceptable?: boolean;
}

/** GET /api/config/shell — the member's available shells, informational only.
 * Real shape: a bare array of `{ path, name, acceptable }`. */
export async function listShells(member: Member, timeoutMs?: number): Promise<ShellInfo[]> {
  const payload = await apiRequest(member, "GET", "/api/config/shell", { timeoutMs });
  const envelope = payload as { data?: unknown };
  const list = Array.isArray(payload)
    ? payload
    : Array.isArray(envelope?.data)
      ? envelope.data
      : null;
  if (list === null) {
    throw new Error(`unexpected /api/config/shell shape: ${shapeOf(payload)}`);
  }
  return list.map((entry) => {
    const shell = entry as { name?: unknown };
    if (typeof shell?.name !== "string") {
      throw new Error(`shell entry without a name: ${shapeOf(entry)}`);
    }
    return shell as unknown as ShellInfo;
  });
}
