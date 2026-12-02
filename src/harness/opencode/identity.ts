// The caller's identity as OpenCode sends it over MCP (verified on
// OpenCode 2.4.3, 2026-12-02): every tools/call carries
// params._meta["ai.opencode/sessionID"] of the calling session.

/** The metadata key OpenCode puts the calling session's ID under. */
export const SESSION_ID_META_KEY = "ai.opencode/sessionID";

/** Read the calling session's ID from a tools/call params object. */
export function callerSessionID(params: Record<string, unknown>): string | undefined {
  const meta = (params._meta ?? {}) as Record<string, unknown>;
  const sessionID = meta[SESSION_ID_META_KEY];
  return typeof sessionID === "string" && sessionID.length > 0 ? sessionID : undefined;
}
