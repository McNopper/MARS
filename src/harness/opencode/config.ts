// The opencode harness block of the member configuration (docs/DESIGN.md §5,
// "Harness boundary"). The core loader passes this block through untouched;
// this module validates it and resolves the connections the adapter needs.
// The validation rules and error texts are the loader's former url and
// passwordEnv checks, carried over unchanged.

import {
  ConfigError,
  envName,
  expectObject,
  lookupEnv,
  onlyKeys,
  optionalString,
  type EnvLookup,
  type MarsConfig,
} from "../../core/config.ts";

/** How to reach one member's OpenCode API. */
export interface OpenCodeConnection {
  url: string;
  password?: string;
}

function blockAt(config: MarsConfig, index: number): Record<string, unknown> {
  const raw = config.members[index]?.opencode;
  if (raw === undefined) {
    throw new ConfigError(
      `config.members[${index}].opencode is required — the member's harness is "opencode", so its ` +
        `connection details (url, passwordEnv) live in an "opencode" block`,
    );
  }
  return expectObject(raw, `config.members[${index}].opencode`);
}

/** Does the URL text carry user info (anything before an `@` in the authority)? */
function hasUserInfo(url: string): boolean {
  return /^[a-z][a-z0-9+.-]*:\/\/[^/?#]*@/i.test(url);
}

/**
 * Validate a member URL: http(s), and without user info. A password in a URL
 * is a secret in a file; the message names the host, never the URL, when the
 * text carries user info, so a refused secret is not echoed back.
 */
export function parseMemberUrl(url: string, where: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error(`scheme ${parsed.protocol}`);
    }
  } catch {
    const shown = hasUserInfo(url) ? "a URL with user info" : JSON.stringify(url);
    throw new ConfigError(`${where}.url must be an http(s) URL (got ${shown})`);
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new ConfigError(
      `${where}.url must not carry user info (a user name or a password before the host ${parsed.host}); ` +
        `a password belongs in an environment variable, named by ${where}.passwordEnv`,
    );
  }
  return parsed;
}

/** Validate the opencode block of member `index`. */
export function validateOpenCodeBlock(config: MarsConfig, index: number): void {
  const where = `config.members[${index}].opencode`;
  const block = blockAt(config, index);
  onlyKeys(block, ["url", "passwordEnv"], where);
  const url = optionalString(block, "url", where);
  if (url === undefined) {
    throw new ConfigError(`${where}.url is required`);
  }
  parseMemberUrl(url, where);
  envName(block, "passwordEnv", where);
}

/** Validate every member's opencode block. */
export function validateOpenCodeBlocks(config: MarsConfig): void {
  config.members.forEach((_member, index) => validateOpenCodeBlock(config, index));
}

/**
 * Resolve every member's connection: the block's url, and the password read
 * through the injected environment lookup (a declared but unset variable is a
 * configuration error). Keyed by member key, as the adapter takes them.
 */
export function resolveConnections(
  config: MarsConfig,
  getEnv: EnvLookup,
): Map<string, OpenCodeConnection> {
  const connections = new Map<string, OpenCodeConnection>();
  config.members.forEach((member, index) => {
    const where = `config.members[${index}].opencode`;
    const block = blockAt(config, index);
    onlyKeys(block, ["url", "passwordEnv"], where);
    const url = optionalString(block, "url", where);
    if (url === undefined) {
      throw new ConfigError(`${where}.url is required`);
    }
    parseMemberUrl(url, where);
    const passwordEnvName = envName(block, "passwordEnv", where);
    const password = lookupEnv(getEnv, passwordEnvName, `${where}.passwordEnv`);
    connections.set(member.key, { url, password });
  });
  return connections;
}
