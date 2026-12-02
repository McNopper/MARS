// The OpenCode adapter (docs/DESIGN.md §5, "Harness boundary"): the one place
// that implements HarnessPort over the OpenCode HTTP client. The core sees
// only the port; everything OpenCode-shaped stays here and in client.ts.

import type {
  CreateInput,
  HarnessCapabilities,
  HarnessMessage,
  HarnessPort,
  HarnessProfile,
  HarnessSession,
  ImportInput,
  Member,
  SendInput,
  Transcript,
} from "../../core/port.ts";
import * as client from "./client.ts";

export interface OpenCodeAdapterOptions {
  /**
   * Test hook: a short prompt timeout, to exercise the retry after a lost
   * answer without waiting the real one. Absent in production.
   */
  promptTimeoutMs?: number;
  /** The deadline of every other request; the client's default when omitted. */
  requestTimeoutMs?: number;
}

export class OpenCodeAdapter implements HarnessPort {
  readonly name = "opencode";
  readonly capabilities: HarnessCapabilities = {
    interrupt: true,
    transientAsk: true,
    transcriptCopy: true,
  };

  constructor(
    private readonly connections: Map<string, { url: string; password?: string }>,
    private readonly options: OpenCodeAdapterOptions = {},
  ) {}

  private connection(member: Member): client.Member {
    const connection = this.connections.get(member.key);
    if (connection === undefined) {
      throw new Error(`no opencode connection configured for member ${member.key}`);
    }
    return { ...member, url: connection.url, password: connection.password };
  }

  private get deadline(): number | undefined {
    return this.options.requestTimeoutMs;
  }

  async listSessions(member: Member): Promise<HarnessSession[]> {
    return client.listSessions(this.connection(member), this.deadline);
  }

  async listActiveSessionIds(member: Member): Promise<string[]> {
    const active = await client.listActiveSessions(this.connection(member), this.deadline);
    return active.map((session) => session.id);
  }

  async send(member: Member, sessionID: string, input: SendInput): Promise<void> {
    await client.promptSession(
      this.connection(member),
      sessionID,
      {
        text: input.text,
        delivery: input.mode === "interrupt" ? "steer" : "queue",
        metadata: input.metadata,
        wake: input.wake,
        messageID: input.messageId,
      },
      { timeoutMs: this.options.promptTimeoutMs },
    );
  }

  async ask(member: Member, sessionID: string, question: string): Promise<string> {
    const answer = await client.generateText(
      this.connection(member),
      sessionID,
      question,
      this.deadline ?? client.GENERATE_TIMEOUT_MS,
    );
    return answer.text;
  }

  async fork(member: Member, sessionID: string): Promise<HarnessSession> {
    return client.forkSession(this.connection(member), sessionID, undefined, this.deadline);
  }

  async create(member: Member, input: CreateInput): Promise<HarnessSession> {
    return client.createSession(
      this.connection(member),
      {
        title: input.title,
        parentID: input.parentId,
        agent: input.agent,
        model: input.model,
        metadata: input.metadata,
        location: input.directory === undefined ? undefined : { directory: input.directory },
      },
      this.deadline,
    );
  }

  async remove(member: Member, sessionID: string): Promise<void> {
    await client.deleteSession(this.connection(member), sessionID, this.deadline);
  }

  async setSessionMetadata(
    member: Member,
    sessionID: string,
    metadata: Record<string, unknown>,
  ): Promise<void> {
    await client.setSessionMetadata(this.connection(member), sessionID, metadata, this.deadline);
  }

  async listMessages(
    member: Member,
    sessionID: string,
    query?: { order?: "asc" | "desc" },
  ): Promise<HarnessMessage[]> {
    const connection = this.connection(member);
    return client.listMessages(connection, sessionID, query, this.deadline) as Promise<
      HarnessMessage[]
    >;
  }

  async exportTranscript(member: Member, sessionID: string): Promise<Transcript> {
    return client.exportSession(
      this.connection(member),
      sessionID,
      this.deadline ?? client.TRANSFER_TIMEOUT_MS,
    );
  }

  async importTranscript(member: Member, input: ImportInput): Promise<HarnessSession> {
    return client.importSession(
      this.connection(member),
      {
        info: input.info,
        messages: input.messages,
        location: input.directory === undefined ? undefined : { directory: input.directory },
      },
      this.deadline ?? client.TRANSFER_TIMEOUT_MS,
    );
  }

  async profile(member: Member): Promise<HarnessProfile> {
    const connection = this.connection(member);
    const info = await client.getServerInfo(connection, this.deadline);
    const profile: HarnessProfile = { hostname: info.hostname, version: info.version, shells: [] };
    try {
      const shells = await client.listShells(connection, this.deadline);
      profile.shells = shells.map((shell) => shell.name);
    } catch (error) {
      // Part of the profile failed; what the harness did answer is still
      // shown, next to the note (see HarnessProfile.partialError).
      profile.partialError = (error as Error).message;
    }
    return profile;
  }

  freshSessionId(): string {
    return client.freshSessionID();
  }

  remapMessageIds(messages: HarnessMessage[]): HarnessMessage[] {
    return client.remapMessageIDs(messages);
  }
}
