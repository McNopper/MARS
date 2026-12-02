// A session carries its own cluster name (docs/DESIGN.md §7, "Address names").
// When the hub binds a name it records it in the session's metadata, so the
// name survives a hub restart without any state on the hub. The registry stays
// pure; this is the one place that writes for it.

import type { HarnessPort, Member } from "./port.ts";
import type { Registry } from "./registry.ts";

/**
 * Record the names that a member's in-scope sessions do not carry yet. Best
 * effort: the registry keeps every name in memory either way, a session is
 * tried three times in all, and only the last failure is logged.
 */
export async function recordNames(
  port: HarnessPort,
  registry: Registry,
  member: Member,
): Promise<void> {
  for (const write of registry.pendingNameWrites(member)) {
    let recorded = false;
    let failure = "";
    try {
      await port.setSessionMetadata(member, write.sessionID, write.metadata);
      recorded = true;
    } catch (error) {
      failure = (error as Error).message;
    }
    registry.nameWritten(member.key, write.sessionID, recorded);
    if (!recorded && write.finalAttempt) {
      console.error(
        `names: the address name ${write.name} of a session on ${member.key} could not be recorded on it ` +
          `(${failure}); it lasts until the hub restarts`,
      );
    }
  }
}
