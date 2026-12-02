// The cluster hub: composition root and CLI of the cluster component
// (docs/DESIGN.md §5, "Product structure"). It builds on the local component:
// the start-up logic both roots share lives in src/local/hub.ts, and this root
// adds the admission policy — the 2×2 matrix with its join password, resolved
// from the environment (docs/DESIGN.md §9).
//
// `bun run src/cluster/hub.ts --config mars.json`

import { loadConfig, resolveAdmission, type EnvLookup } from "../core/config.ts";
import { admit as admitFn } from "../core/admission.ts";
import type { MarsConfig } from "../core/config.ts";
import type { HubHandle } from "../core/hub.ts";
import { parseArgv, startSharedHub } from "../local/hub.ts";

export type { HubHandle };

/** Start the cluster hub from a loaded config, with the admission policy. */
export async function startClusterHub(config: MarsConfig, getEnv: EnvLookup): Promise<HubHandle> {
  const policy = resolveAdmission(config, getEnv);
  return startSharedHub(config, getEnv, {
    policy,
    admit: admitFn,
    label: `${policy.mode}/${policy.password}`,
  });
}

/** Start the cluster hub from the path given on the command line. */
export async function main(
  argv: string[] = process.argv.slice(2),
  getEnv: EnvLookup = (name) => process.env[name],
): Promise<HubHandle> {
  const { configPath } = parseArgv(argv, "usage: bun run src/cluster/hub.ts --config <mars.json>");
  const text = await Bun.file(configPath).text();
  const config = loadConfig(text);
  return startClusterHub(config, getEnv);
}

if (import.meta.main) {
  main().catch((error: Error) => {
    console.error(`mars hub failed to start: ${error.message}`);
    process.exit(1);
  });
}
