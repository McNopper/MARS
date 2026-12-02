// The harness port (docs/DESIGN.md §5, "Harness boundary"): what a harness can
// do, in MARS's own terms. The core works only on these neutral types and
// never imports harness code; each harness is one adapter behind this
// interface. Q6 — harness-neutral core.

/** A member of the cluster: one session store behind one canonical key.
 * Neutral on purpose — how to REACH the member is harness connection detail
 * and lives in the harness adapter, never here. */
export interface Member {
  /** Canonical server key `IP:PORT` (the machine the member stands for). */
  key: string;
  /** Optional human-readable label; display-only. */
  label?: string;
  /** Declared platform of the member ("windows", "wsl", "cygwin", "msys2",
   * "linux", …) — required, free-form, lower-case. NEVER inferred from paths:
   * a WSL or Cygwin instance looks POSIX while running on Windows, and one
   * physical machine can host several such instances side by side. */
  platform: string;
  /** Project roots this member declared (docs/DESIGN.md §7, "Scope"): only
   * sessions under a root, or descended from one, are addressable. Required —
   * a member is never constructed without a scope. */
  roots: string[];
}

/** A session as the harness reports it — neutral, not an OpenCode response shape. */
export interface HarnessSession {
  id: string;
  parentID?: string;
  title?: string;
  agent?: string;
  location?: { directory?: string };
  metadata?: Record<string, unknown>;
}

/** A message as the harness reports it. */
export type HarnessMessage = Record<string, unknown>;

export interface SendInput {
  text: string;
  mode: "interrupt" | "enqueue";
  /** false parks the message without starting the target (today's `resume: false`). */
  wake: boolean;
  metadata?: unknown;
  /** Sent as the harness's idempotency key when present. */
  messageId?: string;
}

export interface CreateInput {
  title?: string;
  /** A parent on the SAME member only. */
  parentId?: string;
  agent?: string;
  model?: unknown;
  metadata?: Record<string, unknown>;
  directory?: string;
}

export interface Transcript {
  info: HarnessSession;
  messages: HarnessMessage[];
}

export interface ImportInput {
  info: HarnessSession; // id must start with "ses" for OpenCode
  messages: HarnessMessage[];
  directory?: string;
}

export interface HarnessProfile {
  hostname?: string;
  version?: string;
  /** Shell names only, never their paths. */
  shells: string[];
  /**
   * Set when the harness answered part of the profile and another part of it
   * failed. The core shows the partial answer next to this note instead of
   * inventing values. Optional: an implementation with all-or-nothing profiles
   * leaves it unset and throws instead.
   */
  partialError?: string;
}

/** What a harness can do; the core refuses a tool the harness cannot perform. */
export interface HarnessCapabilities {
  interrupt: boolean;
  transientAsk: boolean;
  transcriptCopy: boolean;
}

/**
 * A failure reported by the harness. `status` is the HTTP status when the
 * harness has one. `isNotFound(error)` is true for a 404: the core uses it to
 * fall back from export/import to a copy-by-prompt.
 */
export class PortError extends Error {
  readonly status: number | undefined;
  constructor(message: string, status?: number) {
    super(message);
    this.name = "PortError";
    this.status = status;
  }
}
export function isNotFound(error: unknown): boolean {
  return error instanceof PortError && error.status === 404;
}

export interface HarnessPort {
  readonly name: string; // "opencode"
  readonly capabilities: HarnessCapabilities;
  listSessions(member: Member): Promise<HarnessSession[]>;
  listActiveSessionIds(member: Member): Promise<string[]>;
  send(member: Member, sessionID: string, input: SendInput): Promise<void>;
  ask(member: Member, sessionID: string, question: string): Promise<string>;
  fork(member: Member, sessionID: string): Promise<HarnessSession>;
  create(member: Member, input: CreateInput): Promise<HarnessSession>;
  remove(member: Member, sessionID: string): Promise<void>;
  /**
   * Replace a session's whole `metadata` object with the given one. The API
   * replaces, it does not merge (seen live on 2026-12-02): the caller sends
   * the complete object the session is to carry.
   */
  setSessionMetadata(
    member: Member,
    sessionID: string,
    metadata: Record<string, unknown>,
  ): Promise<void>;
  listMessages(
    member: Member,
    sessionID: string,
    query?: { order?: "asc" | "desc" },
  ): Promise<HarnessMessage[]>;
  exportTranscript(member: Member, sessionID: string): Promise<Transcript>;
  importTranscript(member: Member, input: ImportInput): Promise<HarnessSession>;
  profile(member: Member): Promise<HarnessProfile>;
  /** A session ID the harness accepts for an imported session. */
  freshSessionId(): string;
  /** Every message ID in the transcript replaced by a fresh one, wherever it occurs. */
  remapMessageIds(messages: HarnessMessage[]): HarnessMessage[];
}
