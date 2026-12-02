// Fleet registry across members (docs/DESIGN.md §7, docs/DESIGN.md §7).
// The hub is the only writer of the registry. Name snapshots bind once;
// lineage forms one global tree across servers. Pure logic — no I/O; the
// caller feeds it the session lists it fetched from the members.

import {
  addressName,
  formatAddress,
  parseAddress,
  formatServerKey,
  NAME_PATTERN,
  nameSuffix,
} from "./address.ts";
import type { HarnessSession, Member } from "./port.ts";
import { scopedSessionIDs } from "./scope.ts";

export type SessionState = "running" | "idle";
// Note: the design's `blocked` state is not detectable from
// GET /api/session and GET /api/session/active — it is deliberately left out.

export interface FleetEntry {
  /** Canonical server key `IP:PORT`. */
  serverKey: string;
  /** Optional human-readable label; display-only. */
  label?: string;
  /** Declared platform from the member config; never inferred. */
  platform: string;
  sessionID: string;
  /** Hub-owned name snapshot; stable once bound (see the late-title rule). */
  name: string;
  /** True once the name has bound to a non-empty title. */
  bound: boolean;
  /** Live title as last reported by the member. */
  title?: string;
  agent?: string;
  parentID?: string;
  /** The parent this entry hangs under: `parentID`, or the edge the hub recorded for a parent on another member. */
  lineageParentID?: string;
  /** Working directory as the member reports it. Never shown in listings. */
  directory?: string;
  /** 1 + depth(parent) over the in-scope fleet; parent looked up by session ID across all members. */
  depth: number;
  /** Canonical address `IP:PORT/name`. */
  address: string;
  state: SessionState;
}

export interface MemberSnapshot {
  member: Member;
  sessions: HarnessSession[];
  /** Sessions currently running (as the harness reports them). */
  active: HarnessSession[];
}

interface NameState {
  name: string;
  bound: boolean;
  /** True once the session carries the name in its own metadata. */
  recorded: boolean;
  /** How many times the hub has tried to record it on the session. */
  attempts: number;
}

/** A bound name that its session does not carry yet: what the hub records next. */
export interface NameWrite {
  sessionID: string;
  name: string;
  /** The session's whole metadata with the name merged in: the API replaces the object. */
  metadata: Record<string, unknown>;
  /** True when this is the last try; a failure is logged then. */
  finalAttempt: boolean;
}

/** How many times the hub tries to record a name before it leaves it in memory. */
const MAX_RECORD_ATTEMPTS = 3;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The session's metadata with the name merged in under `mars`, everything else kept. */
function metadataCarrying(session: HarnessSession, name: string): Record<string, unknown> {
  const current = isRecord(session.metadata) ? session.metadata : {};
  const mars = isRecord(current.mars) ? current.mars : {};
  return { ...current, mars: { ...mars, name } };
}

/**
 * The name a session carries in its own metadata (`mars.name`), or null. It
 * is honored only as a well-formed name ending in the session's own suffix: a
 * session may carry its own name, never another one's, because any client of
 * a member's API can write that field.
 */
function carriedName(session: HarnessSession): string | null {
  const mars = (session.metadata as { mars?: { name?: unknown } } | null | undefined)?.mars;
  const name = mars?.name;
  if (typeof name !== "string" || !NAME_PATTERN.test(name)) return null;
  const short = nameSuffix(session.id, 4);
  const long = nameSuffix(session.id, 8);
  return name.endsWith(`-${short}`) || name.endsWith(`-${long}`) ? name : null;
}

interface MemberState {
  member: Member;
  sessions: HarnessSession[];
  activeIDs: Set<string>;
}

function nameKey(serverKey: string, sessionID: string): string {
  return `${serverKey}\u0000${sessionID}`;
}

function hasTitle(session: HarnessSession): boolean {
  return typeof session.title === "string" && session.title.trim().length > 0;
}

/** The metadata key under which the hub records a lineage edge. */
export const HUB_LINEAGE_KEY = "mars";

/**
 * Lineage metadata for a session whose parent lives on ANOTHER member. A
 * server rejects a `parentID` from another session store (seen live on
 * 2026-12-02: HTTP 404), so the hub records the edge on the child instead and
 * builds the global tree from it. Opaque to OpenCode; it round-trips through
 * the session list.
 */
export function hubLineage(parent: FleetEntry): Record<string, unknown> {
  return {
    [HUB_LINEAGE_KEY]: {
      parentSessionID: parent.sessionID,
      parentServer: parent.serverKey,
      parent: parent.address,
    },
  };
}

/** A session's parent: its native `parentID`, else the edge the hub recorded on it. */
export function lineageParent(session: HarnessSession): string | undefined {
  if (session.parentID !== undefined) return session.parentID;
  const edge = session.metadata?.[HUB_LINEAGE_KEY];
  if (
    typeof edge === "object" &&
    edge !== null &&
    typeof (edge as { parentSessionID?: unknown }).parentSessionID === "string"
  ) {
    return (edge as { parentSessionID: string }).parentSessionID;
  }
  return undefined;
}

export class Registry {
  private readonly names = new Map<string, NameState>();
  private readonly members = new Map<string, MemberState>();

  /** Record one member's latest discovery poll. */
  update(snapshot: MemberSnapshot): void {
    const serverKey = snapshot.member.key;
    this.members.set(serverKey, {
      member: snapshot.member,
      sessions: snapshot.sessions,
      activeIDs: new Set(snapshot.active.map((s) => s.id)),
    });
    for (const session of snapshot.sessions) {
      const key = nameKey(serverKey, session.id);
      const existing = this.names.get(key);
      // A name the session carries itself is settled: read it, write nothing.
      const carried = carriedName(session);
      if (carried !== null && !this.takenOn(serverKey, session.id).has(carried)) {
        if (existing === undefined || existing.name !== carried || !existing.recorded) {
          this.names.set(key, { name: carried, bound: true, recorded: true, attempts: 0 });
        }
        continue;
      }
      if (existing !== undefined && existing.bound) {
        continue; // one bind for the session's lifetime; recorded once the write lands
      }
      if (!hasTitle(session)) {
        // No title yet: a placeholder that is unique without a counter.
        if (existing === undefined) {
          this.names.set(key, {
            name: this.uniqueOn(serverKey, session.id, undefined),
            bound: false,
            recorded: false,
            attempts: 0,
          });
        }
        continue;
      }
      // The first non-empty title binds the name; later titles never rebind.
      // The hub records it on the session next (see pendingNameWrites).
      this.names.set(key, {
        name: this.uniqueOn(serverKey, session.id, session.title?.trim()),
        bound: true,
        recorded: false,
        attempts: 0,
      });
    }
  }

  /**
   * The names bound in memory that their sessions do not carry yet, for the
   * in-scope sessions of one member. Each write carries the session's whole
   * metadata with the name merged in, because the API replaces the object. A
   * session is tried at most three times, once per call.
   */
  pendingNameWrites(member: Member): NameWrite[] {
    const writes: NameWrite[] = [];
    for (const [id, entry] of this.scoped()) {
      if (entry.member.key !== member.key) continue;
      const state = this.names.get(nameKey(member.key, id));
      if (state === undefined || !state.bound || state.recorded) continue;
      if (state.attempts >= MAX_RECORD_ATTEMPTS) continue;
      state.attempts += 1;
      writes.push({
        sessionID: id,
        name: state.name,
        metadata: metadataCarrying(entry.session, state.name),
        finalAttempt: state.attempts >= MAX_RECORD_ATTEMPTS,
      });
    }
    return writes;
  }

  /** Report the outcome of a write from `pendingNameWrites`. */
  nameWritten(serverKey: string, sessionID: string, recorded: boolean): void {
    const state = this.names.get(nameKey(serverKey, sessionID));
    if (recorded && state !== undefined) state.recorded = true;
  }

  /**
   * Names are unique on a server. The suffix of the session ID already keeps
   * same-titled sessions apart; the rare clash of slug and suffix lengthens
   * the suffix, and a name is numbered only if even that collides.
   */
  private uniqueOn(serverKey: string, sessionID: string, title: string | undefined): string {
    const taken = this.takenOn(serverKey, sessionID);
    const base = addressName(title, sessionID);
    if (!taken.has(base)) return base;
    const longer = addressName(title, sessionID, 8);
    if (!taken.has(longer)) return longer;
    let n = 2;
    while (taken.has(`${longer}-${n}`)) n += 1;
    return `${longer}-${n}`;
  }

  /** Names in use on a server, except the given session's own. */
  private takenOn(serverKey: string, exceptSessionID: string): Set<string> {
    const taken = new Set<string>();
    const prefix = `${serverKey}\u0000`;
    for (const [key, state] of this.names) {
      if (key.startsWith(prefix) && key !== prefix + exceptSessionID) taken.add(state.name);
    }
    return taken;
  }

  /**
   * One owner per session. Two members that share one session store list the
   * same sessions; the member whose key sorts first owns the entry, so each
   * session is listed once and every lookup is deterministic. (Seen live: two
   * servers on one machine doubled the fleet and `cluster_whoami` reported a
   * session under whichever member listed it first.)
   */
  private ownedSessions(): Array<{ member: Member; session: HarnessSession }> {
    const seen = new Set<string>();
    const owned: Array<{ member: Member; session: HarnessSession }> = [];
    const ordered = [...this.members.values()].sort((a, b) =>
      a.member.key < b.member.key ? -1 : a.member.key > b.member.key ? 1 : 0,
    );
    for (const state of ordered) {
      for (const session of state.sessions) {
        if (seen.has(session.id)) continue;
        seen.add(session.id);
        owned.push({ member: state.member, session });
      }
    }
    return owned;
  }

  /**
   * The in-scope part of the fleet (docs/DESIGN.md §7, "Scope"). Scope is
   * judged across all members, because a session's parent may live on another
   * one; each session is judged by its own member's roots and platform.
   */
  private scoped(): Map<string, { member: Member; session: HarnessSession }> {
    const owned = this.ownedSessions();
    const byID = new Map(owned.map((entry) => [entry.session.id, entry]));
    const scoped = scopedSessionIDs(
      owned.map((entry) => entry.session),
      (session) => {
        const owner = byID.get(session.id) as { member: Member };
        return { roots: owner.member.roots, platform: owner.member.platform };
      },
    );
    return new Map(
      owned
        .filter((entry) => scoped.has(entry.session.id))
        .map((entry) => [entry.session.id, entry]),
    );
  }

  /** Sessions in scope on one member as last seen (what `cluster_servers` counts). */
  scopedCount(serverKey: string): number {
    let count = 0;
    for (const entry of this.scoped().values()) {
      if (entry.member.key === serverKey) count += 1;
    }
    return count;
  }

  /**
   * How many of a member's freshly fetched sessions are in scope, judged with
   * the rest of the fleet as last seen. A pure query: the registry is not
   * changed, so a read-only tool can ask it.
   */
  scopedCountFor(member: Member, sessions: readonly HarnessSession[]): number {
    const fresh = sessions.map((session) => ({ member, session }));
    const seen = new Set(fresh.map((entry) => entry.session.id));
    const all = [...fresh, ...this.ownedSessions().filter((entry) => !seen.has(entry.session.id))];
    const byID = new Map(all.map((entry) => [entry.session.id, entry]));
    const scoped = scopedSessionIDs(
      all.map((entry) => entry.session),
      (session) => {
        const owner = byID.get(session.id) as { member: Member };
        return { roots: owner.member.roots, platform: owner.member.platform };
      },
    );
    return fresh.filter((entry) => scoped.has(entry.session.id)).length;
  }

  /** depth = 1 + depth(parent) over the in-scope fleet; a parent that is out of scope or gone leaves a session at depth 0. */
  private depthMap(scoped: Map<string, { session: HarnessSession }>): Map<string, number> {
    const byID = new Map<string, string | undefined>();
    for (const { session } of scoped.values()) byID.set(session.id, lineageParent(session));
    const depths = new Map<string, number>();

    const depthOf = (id: string, seen: Set<string>): number => {
      const memo = depths.get(id);
      if (memo !== undefined) return memo;
      const parentID = byID.get(id);
      let depth = 0;
      if (parentID !== undefined) {
        if (parentID === id || seen.has(parentID)) {
          depth = 0; // cycle guard: treat the cycle's entry point as a root
        } else if (!byID.has(parentID)) {
          depth = 0; // absent or out-of-scope parent → the session sits at depth 0
        } else {
          seen.add(id);
          depth = 1 + depthOf(parentID, seen);
          seen.delete(id);
        }
      }
      depths.set(id, depth);
      return depth;
    };

    for (const id of byID.keys()) depthOf(id, new Set());
    return depths;
  }

  /** The in-scope fleet across all members, one entry per session. */
  fleet(): FleetEntry[] {
    const scoped = this.scoped();
    const depths = this.depthMap(scoped);
    const entries: FleetEntry[] = [];
    for (const { member, session } of scoped.values()) {
      const serverKey = member.key;
      const activeIDs = this.members.get(serverKey)?.activeIDs ?? new Set<string>();
      const nameState =
        this.names.get(nameKey(serverKey, session.id)) ??
        ({
          name: addressName(undefined, session.id),
          bound: false,
          recorded: false,
          attempts: 0,
        } satisfies NameState);
      entries.push({
        serverKey,
        label: member.label,
        platform: member.platform,
        sessionID: session.id,
        name: nameState.name,
        bound: nameState.bound,
        title: session.title,
        agent: session.agent,
        parentID: session.parentID,
        /** The parent this entry hangs under: its native `parentID`, or the edge the hub recorded for a parent on another member. */
        lineageParentID: lineageParent(session),
        /** Working directory as the member reports it; never shown in listings. */
        directory: session.location?.directory,
        depth: depths.get(session.id) ?? 0,
        address: formatAddress({
          ip: serverKey.slice(0, serverKey.lastIndexOf(":")),
          port: Number(serverKey.slice(serverKey.lastIndexOf(":") + 1)),
          name: nameState.name,
        }),
        state: activeIDs.has(session.id) ? "running" : "idle",
      });
    }
    return entries;
  }

  /** Resolve a canonical address `IP:PORT/name` to its fleet entry. */
  resolve(address: string): FleetEntry | null {
    const parsed = parseAddress(address);
    if (parsed === null) return null;
    const serverKey = formatServerKey({ ip: parsed.ip, port: parsed.port });
    for (const entry of this.fleet()) {
      if (entry.serverKey === serverKey && entry.name === parsed.name) return entry;
    }
    return null;
  }

  /** Find a fleet entry by session ID (the caller identity lookup). */
  findBySessionID(sessionID: string): FleetEntry | null {
    for (const entry of this.fleet()) {
      if (entry.sessionID === sessionID) return entry;
    }
    return null;
  }
}

export interface FleetFilter {
  /** Keep entries up to this depth (0 = roots only). Omitted = keep everything. */
  level?: number;
  /** Keep only the direct children of one session, named by its address. */
  parent?: string;
}

/** The level and parent filters of `cluster_sessions` (docs/DESIGN.md §6/§7). */
export function filterFleet(entries: FleetEntry[], filter: FleetFilter): FleetEntry[] {
  let result = entries;
  const maxDepth = filter.level;
  if (maxDepth !== undefined) {
    result = result.filter((e) => e.depth <= maxDepth);
  }
  if (filter.parent !== undefined) {
    // The parent is named by address; unknown parents yield an empty set.
    let parentID: string | null = null;
    for (const entry of entries) {
      if (entry.address === filter.parent) {
        parentID = entry.sessionID;
        break;
      }
    }
    if (parentID === null) return [];
    // Children hang under the parent they name natively or through the edge
    // the hub recorded for a parent on another member.
    result = result.filter((e) => e.lineageParentID === parentID);
  }
  return result;
}
