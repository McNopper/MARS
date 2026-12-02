// The harness-neutral hub assembly (docs/DESIGN.md §5): wires config →
// members → port → registry → limits → MCP face, and polls every member for
// discovery (the polling of docs/DESIGN.md §7). The composition roots
// (src/local/hub.ts, src/cluster/hub.ts) build the port and the admission
// policy and print the start-up line.

import {
  DEFAULT_HUB_HOSTNAME,
  DEFAULT_HUB_PORT,
  DEFAULT_POLL_MS,
  resolveLimits,
  type MarsConfig,
} from "./config.ts";
import type { AdmissionPolicy } from "./admission.ts";
import { RateLimiter } from "./limits.ts";
import { startMcpServer, type AdmitFn, type McpServerHandle } from "./mcp.ts";
import { recordNames } from "./names.ts";
import type { HarnessPort, Member } from "./port.ts";
import { Registry } from "./registry.ts";
import type { Caller } from "./tools.ts";

export interface HubHandle {
  server: McpServerHandle;
  config: MarsConfig;
  /** Fetch every member's session list and refresh the registry. */
  refreshAll(): Promise<void>;
  /**
   * One discovery tick, what the poll timer does: refreshes every member,
   * unless a refresh is already running - then it returns at once. A member
   * slower than the interval is polled again when it answers, never queued.
   */
  poll(): Promise<void>;
  /** Ephemeral forks whose drop is still scheduled in this hub. */
  pendingDrops(): number;
  /** Stop the poll timer, clear every scheduled drop, and stop the server. */
  stop(): Promise<void>;
  /** The discovery poll timer (undefined until runHub finishes starting). */
  timer?: ReturnType<typeof setInterval>;
}

/** What a composition root supplies: the members, the port to reach them,
 * and the admission decision every request passes through. */
export interface HubAssembly {
  members: Member[];
  port: HarnessPort;
  policy: AdmissionPolicy;
  admit: AdmitFn;
  callerOf: (params: Record<string, unknown>, sourceIP: string | undefined) => Caller;
}

async function refreshMember(
  assembly: HubAssembly,
  member: Member,
  registry: Registry,
): Promise<void> {
  const sessions = await assembly.port.listSessions(member);
  const active = await assembly.port.listActiveSessionIds(member);
  registry.update({ member, sessions, active: active.map((id) => ({ id })) });
  // A name bound just now is recorded on its session, so it outlives the hub.
  await recordNames(assembly.port, registry, member);
}

/** Assemble and start the hub from a loaded config. */
export async function runHub(config: MarsConfig, assembly: HubAssembly): Promise<HubHandle> {
  const { members, policy } = assembly;
  const registry = new Registry();

  // One refresh of every member. A caller that arrives during a run waits for it
  // and then refreshes again: a lookup that missed must see a fetch that started
  // after it asked, not join one that began before the session existed. The
  // poll timer is different: a tick that arrives during a run is dropped, so a
  // slow member is polled again when it answers, never N times at once.
  let refreshInFlight: Promise<void> | null = null;
  const runRefresh = (): Promise<void> => {
    const run = (async () => {
      await Promise.allSettled(
        members.map(async (member) => {
          try {
            await refreshMember(assembly, member, registry);
          } catch (error) {
            console.error(`discovery: member ${member.key} failed: ${(error as Error).message}`);
          }
        }),
      );
    })().finally(() => {
      if (refreshInFlight === run) refreshInFlight = null;
    });
    refreshInFlight = run;
    return run;
  };
  const refreshAll = async (): Promise<void> => {
    for (let running = refreshInFlight; running !== null; running = refreshInFlight) {
      await running;
    }
    await runRefresh();
  };
  const poll = (): Promise<void> => (refreshInFlight !== null ? Promise.resolve() : runRefresh());

  // Ephemeral forks: every drop timer belongs to the hub, and the hub clears
  // them when it stops. A drop is best-effort - it lives in this process, so a
  // hub that stops before the TTL leaves the session in place, and says so.
  const dropTimers = new Set<ReturnType<typeof setTimeout>>();
  const outstandingDrops = new Map<ReturnType<typeof setTimeout>, string>();
  const scheduleDrop = (fn: () => void | Promise<void>, delayMs: number, what: string): void => {
    const timer = setTimeout(() => {
      dropTimers.delete(timer);
      outstandingDrops.delete(timer);
      void fn();
    }, delayMs);
    dropTimers.add(timer);
    outstandingDrops.set(timer, what);
  };

  const context = {
    members,
    port: assembly.port,
    registry,
    limits: new RateLimiter(resolveLimits(config)),
    // A lookup that misses, and every fleet listing, refreshes through this hook
    // instead of trusting a cache that only the poll timer refreshed.
    refreshFleet: refreshAll,
    scheduleDrop,
  };

  const handle: HubHandle = {
    config,
    server: startMcpServer({
      hostname: config.hub?.hostname ?? DEFAULT_HUB_HOSTNAME,
      port: config.hub?.port ?? DEFAULT_HUB_PORT,
      policy,
      admit: assembly.admit,
      context,
      callerOf: assembly.callerOf,
    }),
    refreshAll,
    poll,
    pendingDrops: () => outstandingDrops.size,
    async stop(): Promise<void> {
      if (handle.timer !== undefined) clearInterval(handle.timer);
      for (const timer of dropTimers) clearTimeout(timer);
      if (outstandingDrops.size > 0) {
        console.warn(
          `stopping: ${outstandingDrops.size} ephemeral fork(s) outlived this hub and will not be dropped: ` +
            [...outstandingDrops.values()].join(", "),
        );
      }
      dropTimers.clear();
      outstandingDrops.clear();
      await handle.server.stop(true);
    },
    timer: undefined,
  };

  await handle.refreshAll();
  handle.timer = setInterval(() => {
    void poll();
  }, config.discovery?.pollMs ?? DEFAULT_POLL_MS);

  return handle;
}
