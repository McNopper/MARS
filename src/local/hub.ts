// The local hub: composition root and CLI of the local component
// (docs/DESIGN.md §5, "Product structure"). Sufficient on its own: discovery,
// messaging, side questions, fork, spawn on one machine. It starts the core
// hub bound to loopback only and has NO admission policy — a configuration
// with an admission section, or a non-loopback bind, is refused.
//
// The start-up logic both composition roots share lives here; the cluster root
// (src/cluster/hub.ts) imports it and adds the admission policy.
//
// `bun run src/local/hub.ts --config mars.json`

import {
  ConfigError,
  DEFAULT_HUB_HOSTNAME,
  isLoopbackHostname,
  loadConfig,
  resolveMembers,
  type EnvLookup,
  type MarsConfig,
} from "../core/config.ts";
import { admit as admitFn, type AdmissionPolicy } from "../core/admission.ts";
import { runHub, type HubHandle } from "../core/hub.ts";
import type { AdmitFn } from "../core/mcp.ts";
import type { Caller } from "../core/tools.ts";
import { OpenCodeAdapter } from "../harness/opencode/adapter.ts";
import { resolveConnections } from "../harness/opencode/config.ts";
import { callerSessionID } from "../harness/opencode/identity.ts";

/** How the composition roots read the caller's identity for the MCP face. */
export function opencodeCallerOf(
  params: Record<string, unknown>,
  sourceIP: string | undefined,
): Caller {
  return { sessionID: callerSessionID(params), sourceIP };
}

export interface AdmissionWiring {
  policy: AdmissionPolicy;
  admit: AdmitFn;
  /** How the admission wiring is named on the start-up line ("none", "open/none", …). */
  label: string;
}

/** The start-up both hubs share: build the harness port from the config,
 * assemble the core hub over it, and print the listening line. */
export async function startSharedHub(
  config: MarsConfig,
  getEnv: EnvLookup,
  admission: AdmissionWiring,
): Promise<HubHandle> {
  const members = resolveMembers(config);
  const port = new OpenCodeAdapter(resolveConnections(config, getEnv));
  const handle = await runHub(config, {
    members,
    port,
    policy: admission.policy,
    admit: admission.admit,
    callerOf: opencodeCallerOf,
  });
  // The start-up line is for the operator; under the test runner it is noise.
  if (process.env.NODE_ENV !== "test") {
    console.log(
      `mars hub listening on http://${handle.server.hostname}:${handle.server.port}/mcp ` +
        `(${members.length} members, admission ${admission.label})`,
    );
  }
  return handle;
}

/**
 * Start the local hub from a loaded config. Loopback only, no admission: the
 * open admission matrix is safe exactly because nothing but local processes
 * can reach the loopback bind.
 */
export async function startLocalHub(config: MarsConfig, getEnv: EnvLookup): Promise<HubHandle> {
  if (config.admission !== undefined) {
    throw new ConfigError(
      `the local hub has no admission policy: remove the admission section, or run the cluster hub ` +
        `(bun run src/cluster/hub.ts --config mars.json) for a governed network bind`,
    );
  }
  const hostname = config.hub?.hostname ?? DEFAULT_HUB_HOSTNAME;
  if (!isLoopbackHostname(hostname)) {
    throw new ConfigError(
      `the local hub binds loopback only: hub.hostname ${JSON.stringify(hostname)} is not a loopback address. ` +
        `Bind ${DEFAULT_HUB_HOSTNAME}, or run the cluster hub for a governed network bind.`,
    );
  }
  // One machine: every member's API is on loopback too. A remote member
  // behind an open, loopback-bound hub could be driven by any local process.
  // (A missing or malformed URL is reported by the harness validation.)
  config.members.forEach((member, index) => {
    const block = member.opencode;
    const url =
      typeof block === "object" && block !== null ? (block as { url?: unknown }).url : undefined;
    if (typeof url !== "string") return;
    let hostnameOfMember: string;
    try {
      hostnameOfMember = new URL(url).hostname;
    } catch {
      return;
    }
    if (!isLoopbackHostname(hostnameOfMember)) {
      throw new ConfigError(
        `the local hub talks to this machine only: config.members[${index}].opencode.url names the host ` +
          `${JSON.stringify(hostnameOfMember)}. Run the cluster hub (bun run src/cluster/hub.ts --config mars.json) to reach another machine.`,
      );
    }
  });
  return startSharedHub(config, getEnv, {
    policy: { mode: "open", password: "none" },
    admit: admitFn,
    label: "none",
  });
}

export function parseArgv(argv: string[], usage: string): { configPath: string } {
  const flagIndex = argv.indexOf("--config");
  const configPath = flagIndex >= 0 ? argv[flagIndex + 1] : undefined;
  if (configPath === undefined || configPath.length === 0) {
    throw new Error(usage);
  }
  return { configPath };
}

/** Start the local hub from the path given on the command line. */
export async function main(
  argv: string[] = process.argv.slice(2),
  getEnv: EnvLookup = (name) => process.env[name],
): Promise<HubHandle> {
  const { configPath } = parseArgv(argv, "usage: bun run src/local/hub.ts --config <mars.json>");
  const text = await Bun.file(configPath).text();
  const config = loadConfig(text);
  return startLocalHub(config, getEnv);
}

if (import.meta.main) {
  main().catch((error: Error) => {
    console.error(`mars hub failed to start: ${error.message}`);
    process.exit(1);
  });
}
