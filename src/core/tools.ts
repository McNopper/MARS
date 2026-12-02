// Tool definitions and handlers (docs/DESIGN.md §6 and §8).
// Composes the harness port, the envelope, the registry, and the limits.
// No fetch here (that is the harness adapter's client) and no Bun.serve here
// (that is mcp.ts).

import { formatServerKey, parseAddress, parseServerKey } from "./address.ts";
import {
  buildMetadata,
  ENVELOPE_KINDS,
  isEnvelopeKind,
  renderEnvelope,
  type EnvelopeKind,
} from "./envelope.ts";
import { filterFleet, hubLineage, type FleetEntry, type Registry } from "./registry.ts";
import type { RateLimiter } from "./limits.ts";
import { display } from "./display.ts";
import { recordNames } from "./names.ts";
import { isUnderRoot } from "./scope.ts";
import {
  isNotFound,
  type HarnessMessage,
  type HarnessPort,
  type HarnessSession,
  type Member,
  type PortError,
  type Transcript,
} from "./port.ts";

export interface ToolResult {
  content: Array<{ type: "text"; text: string }>;
  isError?: boolean;
}

export function textResult(text: string): ToolResult {
  return { content: [{ type: "text", text }] };
}

export function errorResult(text: string): ToolResult {
  return { content: [{ type: "text", text }], isError: true };
}

/** Caller identity as read by the MCP face from params._meta. */
export interface Caller {
  sessionID?: string;
  /** Where the request came from. Loopback is a process on the hub's own machine. */
  sourceIP?: string;
}

const LOOPBACK_ADDRESS = /^(127\.\d+\.\d+\.\d+|::1|::ffff:127\.\d+\.\d+\.\d+)$/;

/**
 * May a connection from `sourceIP` act as a session of the member `serverKey`?
 * The session ID in a request is only a claim: nothing attests it. It is
 * bound to the connection as far as the connection allows: a connection from
 * loopback is a process on the hub's own machine, which is already inside the
 * trust boundary, and may act as any session; any other connection may act
 * only as a session of a member at its own IP. Without an address nothing is
 * bound.
 */
export function callerMaySpeakAs(sourceIP: string | undefined, serverKey: string): boolean {
  if (sourceIP === undefined || LOOPBACK_ADDRESS.test(sourceIP)) return true;
  const memberHost = serverKey.slice(0, serverKey.lastIndexOf(":"));
  return memberHost === sourceIP.replace(/^::ffff:/, "");
}

export interface ToolContext {
  members: Member[];
  /** What the hub can do to a member's sessions (docs/DESIGN.md §5, "Harness boundary"). */
  port: HarnessPort;
  registry: Registry;
  limits: RateLimiter;
  /** Schedules the ephemeral fork drop; defaults to a real setTimeout. `what`
   * names the fork, for the hub to report a drop it never got to make. */
  scheduleDrop?: (fn: () => void | Promise<void>, delayMs: number, what: string) => void;
  /**
   * Re-fetches every member's sessions into the registry. Provided by the hub
   * (hub.ts). A lookup that misses calls it once and looks again, and every fleet
   * listing calls it first, so a session created moments ago is found without
   * waiting for the poll timer. Absent when handlers are driven directly in tests.
   */
  refreshFleet?: () => Promise<void>;
}

/** Deliver a prompt with the hub's message ID as the idempotency key. */
async function deliver(
  ctx: ToolContext,
  member: Member,
  sessionID: string,
  input: {
    text: string;
    delivery: "steer" | "queue";
    metadata?: unknown;
    wake?: boolean;
    messageID?: string;
  },
): Promise<void> {
  await ctx.port.send(member, sessionID, {
    text: input.text,
    mode: input.delivery === "steer" ? "interrupt" : "enqueue",
    wake: input.wake ?? true,
    metadata: input.metadata,
    messageId: input.messageID,
  });
}

export type ToolHandler = (args: Record<string, unknown>, caller: Caller) => Promise<ToolResult>;

/**
 * What an argument is checked against: the part of JSON Schema the tool
 * schemas use. Every argument of every tool is validated against it before
 * any handler runs.
 */
export interface ArgumentSchema {
  type?: "string" | "integer" | "boolean" | "object";
  enum?: readonly string[];
  minimum?: number;
  properties?: Record<string, ArgumentSchema>;
  required?: string[];
  additionalProperties?: boolean;
  description?: string;
}

export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: {
    type: "object";
    properties: Record<string, ArgumentSchema>;
    required?: string[];
    additionalProperties: false;
  };
}

function str(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function findMember(members: Member[], serverKey: string): Member | null {
  for (const member of members) {
    if (member.key === serverKey) return member;
  }
  return null;
}

/** Type guard: distinguish a fleet entry from an error result. */
function isEntry(x: FleetEntry | ToolResult): x is FleetEntry {
  return !("isError" in x);
}

function senderAddressOf(entry: FleetEntry): string {
  return entry.address;
}

// --- the blast-radius invariant: no input schema accepts an array of targets.

export const TOOL_DEFINITIONS: ToolDefinition[] = [
  {
    name: "cluster_servers",
    description:
      "List member servers with health and latency: canonical IP:PORT key, optional label, session count, plus the DECLARED platform (never inferred) and the member's self-reported profile (hostname, OpenCode version, available shells — information only; urls are never shown). Read-only.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "cluster_sessions",
    description:
      "List the fleet across all member machines, grouped by machine: address IP:PORT/session-name, state, agent, live title, lineage depth. Optional level filter (0 = roots only, N = up to N levels, omitted = whole tree) and parent filter (direct children of one address). Read-only.",
    inputSchema: {
      type: "object",
      properties: {
        level: {
          type: "integer",
          minimum: 0,
          description: "keep entries up to this lineage depth",
        },
        parent: { type: "string", description: "canonical address; keep only its direct children" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "cluster_whoami",
    description:
      "Return the caller's cluster identity: address IP:PORT/session-name, server (+ label), sessionID, agent type.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "cluster_steer",
    description:
      "Take effect now: deliver a message to one target session, interrupting it at its next step. Blast radius: exactly one session.",
    inputSchema: {
      type: "object",
      properties: {
        to: { type: "string", description: "target address IP:PORT/session-name" },
        text: { type: "string", description: "message text" },
        kind: { type: "string", enum: [...ENVELOPE_KINDS], description: "default instruction" },
      },
      required: ["to", "text"],
      additionalProperties: false,
    },
  },
  {
    name: "cluster_queue",
    description:
      "Don't disturb: deliver to one target session's durable inbox, processed when idle. With wake false the message is parked without starting the target — it is read the next time that session runs (for reports and notes that must not cost a turn now). Blast radius: exactly one session.",
    inputSchema: {
      type: "object",
      properties: {
        to: { type: "string", description: "target address IP:PORT/session-name" },
        text: { type: "string", description: "message text" },
        kind: { type: "string", enum: [...ENVELOPE_KINDS], description: "default instruction" },
        wake: {
          type: "boolean",
          description:
            "false parks the message in the inbox without starting the target (default true)",
        },
      },
      required: ["to", "text"],
      additionalProperties: false,
    },
  },
  {
    name: "cluster_btw",
    description:
      "Side question answered from any session's context on any machine without waking the target (transient, non-mutating). Default target: yourself.",
    inputSchema: {
      type: "object",
      properties: {
        question: { type: "string" },
        to: { type: "string", description: "target address; default: the caller's own address" },
      },
      required: ["question"],
      additionalProperties: false,
    },
  },
  {
    name: "cluster_fork",
    description:
      "Fork–work–drop: fork a session. Same machine: native fork. Another machine (to = server key): the hub copies the session into the source's directory on the target — its history through export/import where the server offers it, else a copy-by-prompt that is not byte-identical. ephemeral drops the fork after ttlSeconds.",
    inputSchema: {
      type: "object",
      properties: {
        of: { type: "string", description: "source address; default: the caller's own address" },
        to: {
          type: "string",
          description: "target server key IP:PORT; default: the source's server",
        },
        title: { type: "string", description: "fork title; default: derived from the source name" },
        ephemeral: { type: "boolean", description: "delete the fork after ttlSeconds" },
        ttlSeconds: {
          type: "integer",
          minimum: 1,
          description: "time to live for ephemeral forks (default 3600)",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "cluster_subagent",
    description:
      "Spawn a new session on a chosen server (any machine) with the caller as lineage parent; the parent cannot be chosen. On the same server the native parentID semantics apply: the child reports its last reply back to the caller and wakes it. Onto another machine the hub records the lineage itself and the child replies with cluster_queue to the address its task carries. Blast radius: exactly one new session.",
    inputSchema: {
      type: "object",
      properties: {
        server: {
          type: "string",
          description:
            "target server key IP:PORT; default: the caller's server, else the first member",
        },
        agent: { type: "string" },
        model: {
          type: "object",
          description: "model reference; BOTH id and providerID are required, variant optional",
          properties: {
            id: { type: "string" },
            providerID: { type: "string" },
            variant: { type: "string" },
          },
          required: ["id", "providerID"],
          additionalProperties: false,
        },
        title: { type: "string" },
        task: {
          type: "string",
          description: "optional task, queued to the new session in the caller's envelope",
        },
      },
      additionalProperties: false,
    },
  },
];

// --- shared handler plumbing

async function refreshMember(ctx: ToolContext, member: Member): Promise<void> {
  const sessions = await ctx.port.listSessions(member);
  const active = await ctx.port.listActiveSessionIds(member);
  ctx.registry.update({ member, sessions, active: active.map((id) => ({ id })) });
  // A name bound just now is recorded on its session, so it outlives the hub.
  await recordNames(ctx.port, ctx.registry, member);
}

/**
 * Find a session by ID in the fleet. A miss refreshes the fleet once and looks
 * again: the registry is also refreshed by a background poll, and without this a
 * session created moments ago stayed invisible for up to one poll interval.
 */
async function findSessionFresh(ctx: ToolContext, sessionID: string): Promise<FleetEntry | null> {
  const hit = ctx.registry.findBySessionID(sessionID);
  if (hit !== null || ctx.refreshFleet === undefined) return hit;
  await ctx.refreshFleet();
  return ctx.registry.findBySessionID(sessionID);
}

async function requireCallerEntry(
  ctx: ToolContext,
  caller: Caller,
  toolName: string,
): Promise<FleetEntry | ToolResult> {
  if (caller.sessionID === undefined) {
    return errorResult(
      `${toolName} needs the caller's identity, but this request carried no ` +
        `ai.opencode/sessionID in params._meta - the hub cannot stamp a return address. ` +
        `Read-only tools (cluster_servers, cluster_sessions) still work.`,
    );
  }
  const entry = await findSessionFresh(ctx, caller.sessionID);
  if (entry === null) {
    return errorResult(
      `${toolName} could not find the caller session ${caller.sessionID} in the fleet, ` +
        `even after a fresh discovery - is its server a hub member, and is its directory under one of that member's roots?`,
    );
  }
  if (!callerMaySpeakAs(caller.sourceIP, entry.serverKey)) {
    return errorResult(
      `${toolName}: session ${caller.sessionID} lives on member ${entry.serverKey}, and this request did not come ` +
        `from there (${caller.sourceIP}) - a caller can only act as a session of its own machine`,
    );
  }
  return entry;
}

/**
 * Refresh a member after the hub changed it. The change already happened, so
 * a refresh that fails must not throw the receipt away: the caller falls back
 * to the registry as it stands.
 */
async function refreshAfterChange(ctx: ToolContext, member: Member): Promise<void> {
  try {
    await refreshMember(ctx, member);
  } catch (error) {
    console.error(`discovery: member ${member.key} failed: ${(error as Error).message}`);
  }
}

/** Resolve an address. A miss refreshes the fleet once and tries again. */
async function resolveTarget(ctx: ToolContext, address: string): Promise<FleetEntry | null> {
  if (parseAddress(address) === null) return null;
  const hit = ctx.registry.resolve(address);
  if (hit !== null || ctx.refreshFleet === undefined) return hit;
  await ctx.refreshFleet();
  return ctx.registry.resolve(address);
}

// --- handlers

async function clusterServers(ctx: ToolContext): Promise<ToolResult> {
  const lines: string[] = [];
  for (const member of ctx.members) {
    const label = member.label ? ` (${display(member.label)})` : "";
    try {
      const started = Date.now();
      const sessions = await ctx.port.listSessions(member);
      const latency = Date.now() - started;
      // Only sessions under the member's roots are addressable; the count says
      // how many of the server's sessions that is.
      const inScope = ctx.registry.scopedCountFor(member, sessions);
      lines.push(
        `${member.key}${label} — ok, ${latency}ms, ${sessions.length} sessions (${inScope} in scope)`,
      );
      // X8: the self-reported profile is information only, shown NEXT TO the
      // declared platform, never instead of it. `urls` from /api/info is
      // never shown (on a real machine it carried a public tunnel address).
      const profile: string[] = [`platform=${member.platform}`];
      try {
        const info = await ctx.port.profile(member);
        // Self-reported, so shown as display text: control characters cannot
        // forge a line or drive a terminal through a host name or a shell name.
        if (info.hostname !== undefined) profile.push(`hostname=${display(info.hostname)}`);
        if (info.version !== undefined) profile.push(`version=${display(info.version)}`);
        if (info.shells.length > 0) {
          profile.push(`shells=${info.shells.map(display).join(", ")}`);
        }
        if (info.partialError !== undefined) {
          profile.push(`(profile unavailable: ${display(info.partialError)})`);
        }
      } catch (error) {
        profile.push(`(profile unavailable: ${display((error as Error).message)})`);
      }
      lines.push(`  ${profile.join(" ")}`);
    } catch (error) {
      lines.push(`${member.key}${label} — error: ${display((error as Error).message)}`);
    }
  }
  return textResult(lines.length > 0 ? lines.join("\n") : "no members configured");
}

async function clusterSessions(
  ctx: ToolContext,
  args: Record<string, unknown>,
): Promise<ToolResult> {
  let level: number | undefined;
  if (args.level !== undefined) {
    if (typeof args.level !== "number" || !Number.isInteger(args.level) || args.level < 0) {
      return errorResult(
        `level must be a non-negative integer (got ${JSON.stringify(args.level)})`,
      );
    }
    level = args.level;
  }
  const parent = str(args, "parent");
  // A listing is the primary discovery tool: refresh first, so it never answers
  // from a fleet that predates a session created since the last poll.
  if (ctx.refreshFleet !== undefined) await ctx.refreshFleet();
  const entries = filterFleet(ctx.registry.fleet(), { level, parent });

  const lines: string[] = [];
  const shown = new Set<FleetEntry>();
  for (const member of ctx.members) {
    const group = entries.filter((e) => e.serverKey === member.key);
    if (group.length === 0) continue; // no header for machines with nothing in this view
    const label = member.label ? ` (${display(member.label)})` : "";
    lines.push(`${member.key}${label}`);
    for (const entry of group) {
      shown.add(entry);
      const title = entry.title ? ` title="${display(entry.title)}"` : "";
      const agent = entry.agent ? ` agent=${display(entry.agent)}` : "";
      lines.push(
        `  [${entry.state}] ${entry.address} platform=${entry.platform}${agent} depth=${entry.depth}${title}`,
      );
    }
  }
  const otherMembers = entries.filter((e) => !shown.has(e));
  for (const entry of otherMembers) {
    lines.push(
      `${entry.serverKey}\n  [${entry.state}] ${entry.address} platform=${entry.platform}`,
    );
  }
  return textResult(
    lines.length > 0 ? lines.join("\n") : "fleet is empty (no sessions match this view)",
  );
}

async function clusterWhoami(ctx: ToolContext, caller: Caller): Promise<ToolResult> {
  const entry = await requireCallerEntry(ctx, caller, "cluster_whoami");
  if (!isEntry(entry)) return entry;
  const label = entry.label ? ` (${display(entry.label)})` : "";
  return textResult(
    [
      `address: ${entry.address}`,
      `server: ${entry.serverKey}${label}`,
      `sessionID: ${entry.sessionID}`,
      `agent: ${entry.agent === undefined ? "unknown" : display(entry.agent)}`,
    ].join("\n"),
  );
}

async function deliverMessage(
  ctx: ToolContext,
  args: Record<string, unknown>,
  caller: Caller,
  delivery: "steer" | "queue",
  toolName: string,
): Promise<ToolResult> {
  const to = str(args, "to");
  if (to === undefined) return errorResult(`${toolName} requires "to" (IP:PORT/session-name)`);
  const text = str(args, "text");
  if (text === undefined) return errorResult(`${toolName} requires "text"`);

  const kindRaw = args.kind ?? "instruction";
  if (typeof kindRaw !== "string" || !isEnvelopeKind(kindRaw)) {
    return errorResult(
      `kind must be one of ${ENVELOPE_KINDS.join(", ")} (got ${JSON.stringify(kindRaw)})`,
    );
  }
  const kind = kindRaw as EnvelopeKind;

  // Only cluster_queue can park a message: "don't disturb" is its contract.
  let wake = true;
  if (args.wake !== undefined) {
    if (delivery !== "queue") {
      return errorResult(
        "wake is an argument of cluster_queue only — cluster_steer always wakes its target",
      );
    }
    if (typeof args.wake !== "boolean") {
      return errorResult(`wake must be a boolean (got ${JSON.stringify(args.wake)})`);
    }
    wake = args.wake;
  }

  // The core refuses a tool the harness cannot perform.
  if (delivery === "steer" && !ctx.port.capabilities.interrupt) {
    return errorResult(
      `${toolName} needs a harness with an interrupt mode; the ${ctx.port.name} harness does not offer one`,
    );
  }

  const callerEntry = await requireCallerEntry(ctx, caller, toolName);
  if (!isEntry(callerEntry)) return callerEntry;

  const target = await resolveTarget(ctx, to);
  if (target === null) {
    return errorResult(
      `unknown target ${to} — nothing was sent, even after a fresh discovery. Use cluster_sessions to list addresses.`,
    );
  }

  const limit = ctx.limits.check(senderAddressOf(callerEntry), target.address);
  if (!limit.allowed) return errorResult(limit.reason);

  const member = findMember(ctx.members, target.serverKey);
  if (member === null) {
    return errorResult(`no member configured for ${target.serverKey} — nothing was sent`);
  }

  const rendered = renderEnvelope({
    kind,
    sender: { name: callerEntry.name, label: callerEntry.label, server: callerEntry.serverKey },
    text,
  });
  const metadata = buildMetadata({
    kind,
    from: callerEntry.address,
    fromSessionID: callerEntry.sessionID as string,
  });
  // The message ID rides as the API's idempotency key, so a delivery whose
  // answer was lost is retried without being delivered twice.
  await deliver(ctx, member, target.sessionID, {
    text: rendered,
    delivery,
    metadata,
    wake,
    messageID: metadata.messageID,
  });

  return textResult(
    `${delivery === "steer" ? "steered" : "queued"} to ${target.address} ` +
      `messageID=${metadata.messageID} kind=${kind}` +
      (wake ? "" : " (parked: the target is not woken; it reads the message on its next run)"),
  );
}

async function clusterBtw(
  ctx: ToolContext,
  args: Record<string, unknown>,
  caller: Caller,
): Promise<ToolResult> {
  const question = str(args, "question");
  if (question === undefined) return errorResult('cluster_btw requires "question"');

  // A side question is work the target's session does, so it needs the
  // caller's identity and goes through the caller's budget like any message:
  // an anonymous request can neither be rated nor bound to a machine.
  const sender = await requireCallerEntry(ctx, caller, "cluster_btw");
  if (!isEntry(sender)) return sender;

  const to = str(args, "to");
  let target: FleetEntry;
  if (to !== undefined) {
    const resolved = await resolveTarget(ctx, to);
    if (resolved === null) {
      return errorResult(
        `unknown target ${to} - nothing was asked, even after a fresh discovery. Use cluster_sessions to list addresses.`,
      );
    }
    target = resolved;
  } else {
    // Default: self.
    target = sender;
  }

  if (!ctx.port.capabilities.transientAsk) {
    return errorResult(
      `cluster_btw needs a harness with transient questions; the ${ctx.port.name} harness does not offer them`,
    );
  }

  const member = findMember(ctx.members, target.serverKey);
  if (member === null) {
    return errorResult(`no member configured for ${target.serverKey}`);
  }
  const limit = ctx.limits.check(sender.address, target.address);
  if (!limit.allowed) {
    return errorResult(`${limit.reason} - nothing was asked`);
  }
  const answer = await ctx.port.ask(member, target.sessionID, question);
  return textResult(
    (answer ?? "") + `\n(btw from ${target.address} — transient, target not woken)`,
  );
}

/** A session copied onto another member: its new ID and how the copy was made. */
interface SessionCopy {
  id: string;
  how: string;
}

function isCopy(value: SessionCopy | ToolResult): value is SessionCopy {
  return !("isError" in value);
}

/**
 * Copy a session onto another member. A native fork is same-server only. The
 * copy runs in the source's directory on the target — the same path, where
 * both machines hold the same checkout — so that directory must lie under one
 * of the target's roots; otherwise the copy could never be addressed, and
 * nothing is created. Preferred: the history itself, through export/import
 * (experimental; a server without it answers 404). Fallback: the hub reads the
 * transcript and seeds a new session with it — a copy-by-prompt, not a
 * byte-identical fork.
 */
async function copyToAnotherMember(
  ctx: ToolContext,
  source: FleetEntry,
  targetMember: Member,
  args: Record<string, unknown>,
): Promise<SessionCopy | ToolResult> {
  const directory = source.directory;
  if (
    directory === undefined ||
    !isUnderRoot(directory, targetMember.roots, targetMember.platform)
  ) {
    return errorResult(
      `the copy would run in ${directory ?? "a directory the source does not report"}, which is outside every root of ` +
        `${targetMember.key} — nothing was forked`,
    );
  }
  const sourceMember = ctx.members.find((m) => m.key === source.serverKey) as Member;
  const title = str(args, "title") ?? `${source.title ?? source.name} (fork copy)`;
  // The copy is the source's child. The parent lives on another member, so
  // the hub records the edge instead of sending a parentID the target rejects.
  const metadata = hubLineage(source);

  // Preferred: the history itself, through export and import. An older server
  // without the route answers 404 to the export, and the copy-by-prompt below
  // is used instead; the receipt then says so.
  let transcript: Transcript | null = null;
  let importNote = "";
  try {
    transcript = await ctx.port.exportTranscript(sourceMember, source.sessionID);
  } catch (error) {
    if (!isNotFound(error)) {
      return errorResult(
        `the transcript could not be exported from ${source.serverKey}: ${(error as Error).message}`,
      );
    }
    importNote = " (the server has no export route)";
  }
  if (transcript !== null) {
    const how = `transcript import (${transcript.messages.length} messages) — a copy of the history, not a native fork`;
    // Fresh IDs for the copy and for every message in it: the source keeps its
    // own, two sessions must not share one, and a store holds each message ID
    // once. The copy's ID is chosen here, so a lost answer can be resolved.
    const copyID = ctx.port.freshSessionId();
    try {
      const imported = await ctx.port.importTranscript(targetMember, {
        info: { ...transcript.info, id: copyID, title, parentID: undefined, metadata },
        messages: ctx.port.remapMessageIds(transcript.messages),
        directory,
      });
      return { id: imported.id, how };
    } catch (error) {
      // A failed import does not prove that nothing was created: a lost answer
      // or a server error can hide a copy that exists. Look for the copy by
      // the ID this hub chose for it before doing anything else.
      let landed: HarnessSession | null | undefined;
      try {
        landed =
          (await ctx.port.listSessions(targetMember)).find((session) => session.id === copyID) ??
          null;
      } catch {
        landed = undefined;
      }
      if (landed === undefined) {
        return errorResult(
          `the copy could not be imported on ${targetMember.key}, and the hub could not tell whether it exists — ` +
            `it did not create a second one: ${(error as Error).message}. Look for session ${copyID} in cluster_sessions before trying again.`,
        );
      }
      if (landed !== null) return { id: landed.id, how: `${how} (the server's answer was lost)` };
      // Nothing is there. Only a rejection that leaves nothing behind, a 4xx
      // as seen live, may fall back to the copy-by-prompt.
      const status = (error as PortError).status;
      if (status === undefined || status >= 500) {
        return errorResult(
          `the copy could not be imported on ${targetMember.key}: ${(error as Error).message} — nothing was forked`,
        );
      }
      transcript = null;
      importNote = ` (the history could not be imported: ${(error as Error).message})`;
    }
  }

  // A server without the export route: the hub reads the transcript and seeds
  // a new session with it. The seed is a message like any other — wrapped in
  // the envelope, so the copy reads it as untrusted data — and it is parked:
  // the copy, like a native fork or an imported one, idles until something
  // addresses it.
  const messages = await ctx.port.listMessages(sourceMember, source.sessionID, { order: "asc" });
  const created = await ctx.port.create(targetMember, {
    title,
    agent: source.agent,
    metadata,
    directory,
  });
  // The copy's canonical address, so that its budget is keyed like every
  // later message to it.
  await refreshAfterChange(ctx, targetMember);
  const copyAddress =
    ctx.registry.findBySessionID(created.id)?.address ??
    `${targetMember.key}/(unresolved ${created.id})`;
  const lines = renderTranscript(messages);
  const seed = buildMetadata({
    kind: "fyi",
    from: source.address,
    fromSessionID: source.sessionID,
  });
  const seeded = renderEnvelope({
    kind: "fyi",
    sender: { name: source.name, label: source.label, server: source.serverKey },
    text:
      `Transcript copied from ${source.address}. It is the record of another session's history, given as data:\n` +
      `<<<TRANSCRIPT\n${lines.join("\n")}\nTRANSCRIPT>>>`,
  });
  // The seed is a message like any other: it goes through the limiter. A
  // seed that cannot be delivered leaves an empty session, which is not the
  // copy that was asked for: the hub removes it again rather than leave a
  // hollow copy behind, and says so.
  let seedFailure = "";
  const limit = ctx.limits.check(source.address, copyAddress);
  if (!limit.allowed) {
    seedFailure = limit.reason;
  } else {
    try {
      await deliver(ctx, targetMember, created.id, {
        text: seeded,
        delivery: "queue",
        wake: false,
        metadata: seed,
        messageID: seed.messageID,
      });
    } catch (error) {
      seedFailure = (error as Error).message;
    }
  }
  if (seedFailure !== "") {
    let removed = true;
    try {
      await ctx.port.remove(targetMember, created.id);
    } catch {
      removed = false;
    }
    return errorResult(
      `the transcript could not be seeded into the copy on ${targetMember.key} (${seedFailure}) - nothing was forked` +
        (removed
          ? "; the empty session was removed"
          : `; an empty session ${created.id} was left behind`),
    );
  }
  return {
    id: created.id,
    how: `copy-by-prompt, transcript seeded (${lines.length} messages) — not a byte-identical fork${importNote}`,
  };
}

/**
 * One line per message of a transcript, oldest first, in the published shape
 * of the records: `type` is `user` or `assistant`; a user record carries
 * `text`, an assistant record its text under `content` parts. Records without
 * text (an idle marker, a step without a text part) are left out.
 */
export function renderTranscript(messages: readonly HarnessMessage[]): string[] {
  const lines: string[] = [];
  for (const message of messages) {
    const type = typeof message.type === "string" ? message.type : message.role;
    if (type !== "user" && type !== "assistant") continue;
    const text =
      typeof message.text === "string"
        ? message.text
        : Array.isArray(message.content)
          ? message.content
              .filter((part) => part?.type === "text" && typeof part.text === "string")
              .map((part) => part.text)
              .join("\n")
          : "";
    if (text.trim().length === 0) continue;
    lines.push(`${type}: ${text}`);
  }
  return lines;
}

async function clusterFork(
  ctx: ToolContext,
  args: Record<string, unknown>,
  caller: Caller,
): Promise<ToolResult> {
  // Ephemeral forks: validated before anything is forked, so a malformed
  // argument never leaves a session behind. (The strict wrapper checks types
  // first; this holds for a direct call of the handler too.)
  const ephemeral = args.ephemeral === true;
  if (args.ephemeral !== undefined && typeof args.ephemeral !== "boolean") {
    return errorResult(
      `ephemeral must be a boolean (got ${JSON.stringify(args.ephemeral)}) - nothing was forked`,
    );
  }
  const ttlSeconds = args.ttlSeconds === undefined ? 3600 : args.ttlSeconds;
  if (typeof ttlSeconds !== "number" || !Number.isInteger(ttlSeconds) || ttlSeconds < 1) {
    return errorResult(
      `ttlSeconds must be a positive integer (got ${JSON.stringify(ttlSeconds)}) - nothing was forked`,
    );
  }

  // Source: explicit address, else the caller's own session.
  let source: FleetEntry;
  const of = str(args, "of");
  if (of !== undefined) {
    const resolved = await resolveTarget(ctx, of);
    if (resolved === null)
      return errorResult(`unknown source ${of} — nothing was forked, even after a fresh discovery`);
    source = resolved;
  } else {
    const entry = await requireCallerEntry(ctx, caller, "cluster_fork");
    if (!isEntry(entry)) return entry;
    source = entry;
  }

  // Target server: explicit key, else the source's own server (native fork).
  let targetKey = source.serverKey;
  const to = str(args, "to");
  if (to !== undefined) {
    const parsed = parseServerKey(to);
    if (parsed === null) {
      return errorResult(`to must be a server key IP:PORT (got ${JSON.stringify(to)})`);
    }
    targetKey = formatServerKey(parsed);
  }
  const targetMember = findMember(ctx.members, targetKey);
  if (targetMember === null) {
    return errorResult(`no member configured for ${targetKey} — nothing was forked`);
  }

  let newSessionID: string;
  let how: string;
  if (targetKey === source.serverKey) {
    const forked = await ctx.port.fork(targetMember, source.sessionID);
    newSessionID = forked.id;
    how = "native fork";
  } else {
    if (!ctx.port.capabilities.transcriptCopy) {
      return errorResult(
        `cluster_fork onto another member needs a harness that copies transcripts; the ${ctx.port.name} harness does not`,
      );
    }
    const copy = await copyToAnotherMember(ctx, source, targetMember, args);
    if (!isCopy(copy)) return copy;
    newSessionID = copy.id;
    how = copy.how;
  }

  await refreshAfterChange(ctx, targetMember);
  const newEntry = ctx.registry.findBySessionID(newSessionID);
  const newAddress = newEntry?.address ?? `${targetKey}/(unresolved ${newSessionID})`;

  let ephemeralNote = "";
  if (ephemeral) {
    const drop = async (): Promise<void> => {
      try {
        await ctx.port.remove(targetMember, newSessionID);
      } catch {
        // a stale fork that was already deleted must not crash the timer
      }
    };
    (ctx.scheduleDrop ?? ((fn, ms) => setTimeout(fn as () => void, ms)))(
      drop,
      ttlSeconds * 1000,
      newAddress,
    );
    ephemeralNote = ` (ephemeral, drops in ${ttlSeconds}s while this hub runs)`;
  }

  return textResult(
    `forked ${source.address} → ${newAddress} on ${targetKey} via ${how}${ephemeralNote}`,
  );
}

async function clusterSubagent(
  ctx: ToolContext,
  args: Record<string, unknown>,
  caller: Caller,
): Promise<ToolResult> {
  let targetKey: string | undefined;
  const server = str(args, "server");
  if (server !== undefined) {
    const parsed = parseServerKey(server);
    if (parsed === null) {
      return errorResult(`server must be a server key IP:PORT (got ${JSON.stringify(server)})`);
    }
    targetKey = formatServerKey(parsed);
  } else {
    const callerEntry =
      caller.sessionID === undefined ? null : await findSessionFresh(ctx, caller.sessionID);
    targetKey = callerEntry?.serverKey ?? ctx.members[0]?.key;
  }
  if (targetKey === undefined) {
    return errorResult("no member configured — nothing was spawned");
  }
  const member = findMember(ctx.members, targetKey);
  if (member === null)
    return errorResult(`no member configured for ${targetKey} — nothing was spawned`);

  // model must be { id, providerID, variant? } — a bare string is rejected
  // here so the mistake never reaches the API (which requires both fields).
  let model: unknown;
  if (args.model !== undefined) {
    const raw = args.model as Record<string, unknown>;
    if (
      typeof raw !== "object" ||
      Array.isArray(raw) ||
      typeof raw.id !== "string" ||
      typeof raw.providerID !== "string"
    ) {
      return errorResult(
        'model must be an object with both id and providerID (variant optional), e.g. { "id": "…", "providerID": "…" } — a bare string is invalid',
      );
    }
    model = {
      id: raw.id,
      providerID: raw.providerID,
      ...(typeof raw.variant === "string" ? { variant: raw.variant } : {}),
    };
  }

  // The caller, resolved once: it is the parent of the child and the sender
  // of its task.
  const callerEntry =
    caller.sessionID === undefined ? null : await findSessionFresh(ctx, caller.sessionID);
  if (callerEntry !== null && !callerMaySpeakAs(caller.sourceIP, callerEntry.serverKey)) {
    return errorResult(
      `cluster_subagent: session ${caller.sessionID as string} lives on member ${callerEntry.serverKey}, and this ` +
        `request did not come from there (${caller.sourceIP}) - a caller can only act as a session of its own machine; nothing was spawned`,
    );
  }
  const task = str(args, "task");
  if (task !== undefined && caller.sessionID === undefined) {
    return errorResult(
      'cluster_subagent with "task" needs the caller identity (ai.opencode/sessionID in params._meta) ' +
        "so the task carries a return address — nothing was spawned",
    );
  }
  if (task !== undefined && callerEntry === null) {
    return errorResult(
      `caller session ${caller.sessionID as string} is not in the fleet, even after a fresh discovery — nothing was spawned`,
    );
  }
  const sender = callerEntry;

  // The parent is always the caller. A native `parentID` is never chosen by
  // the caller: a child inherits its parent's permission rules, so naming
  // another session would let a restricted caller spawn under more permissive
  // rules and direct the child's reports at that session. A parent on
  // ANOTHER member cannot be a native parentID at all — a server rejects a
  // parentID from another session store (seen live on 2026-12-02: HTTP 404) —
  // so the hub records that edge in the child's metadata instead. The tree is
  // built from that edge; scope never is.
  const parentID = callerEntry?.sessionID;
  const parentOnAnotherMember = callerEntry !== null && callerEntry.serverKey !== member.key;
  // Where the child runs. With a native parent it runs at the parent's
  // location, which is in scope. Otherwise it needs a directory of its own
  // under the target's roots, so that it is addressable from the start: the
  // caller's directory when the target holds that path too, else the member's
  // first root.
  let directory: string | undefined;
  if (parentOnAnotherMember) {
    const own = (callerEntry as FleetEntry).directory;
    directory =
      own !== undefined && isUnderRoot(own, member.roots, member.platform)
        ? own
        : (member.roots[0] as string);
  } else if (callerEntry === null) {
    directory = member.roots[0] as string;
  }
  const created = await ctx.port.create(member, {
    agent: str(args, "agent"),
    title: str(args, "title"),
    parentId: parentOnAnotherMember ? undefined : parentID,
    model,
    ...(parentOnAnotherMember ? { metadata: hubLineage(callerEntry as FleetEntry) } : {}),
    ...(directory === undefined ? {} : { directory }),
  });

  // The child exists from here on: whatever fails next must not throw the
  // receipt away, and the receipt must say exactly what happened.
  await refreshAfterChange(ctx, member);
  const address =
    ctx.registry.findBySessionID(created.id)?.address ?? `${member.key}/(unresolved ${created.id})`;
  const wantsTask = sender !== null && task !== undefined;

  let taskFailure = "";
  if (wantsTask) {
    const from = sender as FleetEntry;
    const metadata = buildMetadata({
      kind: "instruction",
      from: from.address,
      fromSessionID: from.sessionID as string,
    });
    const text = renderEnvelope({
      kind: "instruction",
      sender: { name: from.name, label: from.label, server: from.serverKey },
      text: task as string,
    });
    // The task is a message like any other: it goes through the limiter.
    const limit = ctx.limits.check(from.address, address);
    if (!limit.allowed) {
      taskFailure = ` (${limit.reason})`;
    } else {
      try {
        await deliver(ctx, member, created.id, {
          text,
          delivery: "queue",
          metadata,
          messageID: metadata.messageID,
        });
      } catch (error) {
        taskFailure = `: ${(error as Error).message}`;
      }
    }
  }

  const parentNote = parentID === undefined ? "no parent" : `parent=${parentID}`;
  const wakeNote =
    parentID === undefined
      ? ""
      : parentOnAnotherMember
        ? " (the parent is on another member: lineage recorded by the hub, no native report-back - the child replies with cluster_queue to the address its task carries)"
        : " (child reports back and wakes its parent natively)";
  const spawned = `spawned ${address}${args.agent ? ` agent=${String(args.agent)}` : ""} ${parentNote}${wakeNote}`;
  if (taskFailure !== "") {
    return errorResult(
      `${spawned}, but its task was NOT queued${taskFailure} - the session exists; queue the task with cluster_queue`,
    );
  }
  return textResult(`${spawned}${wantsTask ? " task queued" : ""}`);
}

export interface ToolHandlers {
  cluster_servers: ToolHandler;
  cluster_sessions: ToolHandler;
  cluster_whoami: ToolHandler;
  cluster_steer: ToolHandler;
  cluster_queue: ToolHandler;
  cluster_btw: ToolHandler;
  cluster_fork: ToolHandler;
  cluster_subagent: ToolHandler;
}

const SCHEMA_BY_NAME = new Map(
  TOOL_DEFINITIONS.map((definition) => [definition.name, definition.inputSchema]),
);

/**
 * An unknown argument refuses the call before any handler runs, so a
 * misspelled or obsolete argument can never create, send, or delete anything.
 * Returns null when the arguments are valid for the tool.
 */
export function rejectInvalidArguments(tool: string, args: unknown): ToolResult | null {
  const schema = SCHEMA_BY_NAME.get(tool);
  if (schema === undefined) return null;
  if (typeof args !== "object" || args === null || Array.isArray(args)) {
    const got = Array.isArray(args) ? "an array" : args === null ? "null" : typeof args;
    return errorResult(`${tool}: arguments must be an object (got ${got}) - nothing was done`);
  }
  const record = args as Record<string, unknown>;
  const allowed = schema.properties;
  const unknown = Object.keys(record).filter((key) => !(key in allowed));
  if (unknown.length > 0) {
    return errorResult(
      `${tool}: unknown argument ${unknown.map((key) => JSON.stringify(key)).join(", ")} - nothing was done. ` +
        `Accepted arguments: ${Object.keys(allowed).join(", ")}`,
    );
  }
  // Types, required keys, enums, and minimums: an argument of the wrong type
  // never reads as "not given" (a `to` that is a number would otherwise fork
  // on the caller's own machine), and a malformed optional never fails after
  // the call has already changed something.
  const problems: string[] = [];
  for (const key of schema.required ?? []) {
    if (record[key] === undefined) problems.push(`${JSON.stringify(key)} is required`);
  }
  for (const [key, value] of Object.entries(record)) {
    if (value === undefined) continue;
    const issue = checkValue(allowed[key] as ArgumentSchema, value);
    if (issue !== null) problems.push(`${JSON.stringify(key)} ${issue}`);
  }
  if (problems.length === 0) return null;
  return errorResult(`${tool}: ${problems.join("; ")} - nothing was done`);
}

/** A short, safe description of a value that failed a check: never a dump. */
function describeValue(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "an array";
  if (typeof value === "object") return "an object";
  if (typeof value === "string")
    return JSON.stringify(value.length > 40 ? `${value.slice(0, 40)}…` : value);
  return String(value);
}

/** Check one value against its schema; the first problem, or null. */
function checkValue(schema: ArgumentSchema, value: unknown): string | null {
  const got = ` (got ${describeValue(value)})`;
  switch (schema.type) {
    case "string":
      if (typeof value !== "string") return `must be a string${got}`;
      if (value.length === 0) return "must be a non-empty string";
      break;
    case "boolean":
      if (typeof value !== "boolean") return `must be a boolean${got}`;
      break;
    case "integer":
      if (typeof value !== "number" || !Number.isInteger(value)) return `must be an integer${got}`;
      if (schema.minimum !== undefined && value < schema.minimum) {
        return `must be at least ${schema.minimum}${got}`;
      }
      break;
    case "object": {
      const required = schema.required ?? [];
      const shape = required.length > 0 ? ` with ${required.join(" and ")}` : "";
      if (typeof value !== "object" || value === null || Array.isArray(value)) {
        return `must be an object${shape}${got}`;
      }
      const record = value as Record<string, unknown>;
      const properties = schema.properties ?? {};
      for (const key of required) {
        if (record[key] === undefined) return `is missing ${JSON.stringify(key)}`;
      }
      for (const [key, inner] of Object.entries(record)) {
        if (inner === undefined) continue;
        const property = properties[key];
        if (property === undefined) {
          if (schema.additionalProperties === false)
            return `has an unknown key ${JSON.stringify(key)}`;
          continue;
        }
        const issue = checkValue(property, inner);
        if (issue !== null) return `is invalid: ${JSON.stringify(key)} ${issue}`;
      }
      break;
    }
    default:
      break;
  }
  if (schema.enum !== undefined && !schema.enum.includes(value as string)) {
    return `must be one of ${schema.enum.join(", ")}${got}`;
  }
  return null;
}

export function createToolHandlers(ctx: ToolContext): ToolHandlers {
  const strict = (tool: string, handler: ToolHandler): ToolHandler => {
    return async (args, caller) => rejectInvalidArguments(tool, args) ?? handler(args, caller);
  };
  return {
    cluster_servers: strict("cluster_servers", async () => clusterServers(ctx)),
    cluster_sessions: strict("cluster_sessions", async (args) => clusterSessions(ctx, args)),
    cluster_whoami: strict("cluster_whoami", async (args, caller) => clusterWhoami(ctx, caller)),
    cluster_steer: strict("cluster_steer", async (args, caller) =>
      deliverMessage(ctx, args, caller, "steer", "cluster_steer"),
    ),
    cluster_queue: strict("cluster_queue", async (args, caller) =>
      deliverMessage(ctx, args, caller, "queue", "cluster_queue"),
    ),
    cluster_btw: strict("cluster_btw", async (args, caller) => clusterBtw(ctx, args, caller)),
    cluster_fork: strict("cluster_fork", async (args, caller) => clusterFork(ctx, args, caller)),
    cluster_subagent: strict("cluster_subagent", async (args, caller) =>
      clusterSubagent(ctx, args, caller),
    ),
  };
}
