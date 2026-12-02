// Load and validate mars.json (docs/DESIGN.md §5).
// The member configuration is harness-neutral: a member names its harness and
// keeps the harness-specific connection details in that harness's block, which
// this loader passes through untouched (it is `unknown` here). Secrets live
// only in the environment: the config names environment variables
// (`passwordEnv`, `tokenEnv`, `joinPasswordEnv`); a literal secret in the file
// is rejected.

import { parseServerKey } from "./address.ts";
import type { AdmissionPolicy, AllowEntry } from "./admission.ts";
import { validateAdmissionPolicy } from "./admission.ts";
import type { LimitsConfig } from "./limits.ts";
import type { Member } from "./port.ts";
import { hasDotSegment, isAbsolutePath } from "./scope.ts";

export type EnvLookup = (name: string) => string | undefined;

/** The only harness this build speaks. Another value is a configuration error. */
export const ONLY_HARNESS = "opencode";

export interface MemberConfig {
  key: string;
  label?: string;
  /** REQUIRED, free-form, lower-case: "windows", "wsl", "cygwin", "msys2",
   * "linux", … Declared by the owner, never inferred from paths — a WSL or
   * Cygwin instance looks POSIX while running on Windows, and one physical
   * machine can host several such instances side by side. */
  platform: string;
  /** REQUIRED, not empty: absolute directories as this member sees them. Only
   * sessions under a root — or descended from one — are addressable
   * (docs/DESIGN.md §7, "Scope"). The hub never falls back to "everything". */
  roots: string[];
  /** REQUIRED. This build speaks "opencode" only. */
  harness: typeof ONLY_HARNESS;
  /** The member's harness block, passed through untouched; its harness
   * validates it (src/harness/opencode/config.ts). */
  opencode?: unknown;
}

export interface AllowEntryConfig {
  ip: string;
  /** Name of the environment variable holding this member's join token. */
  tokenEnv?: string;
}

export interface AdmissionConfig {
  mode: "open" | "allowlist";
  password: "none" | "required";
  allow?: Array<string | AllowEntryConfig>;
  ignore?: string[];
  /** Name of the environment variable holding the hub's join password. */
  joinPasswordEnv?: string;
}

export interface HubConfig {
  hostname?: string;
  port?: number;
}

/** Hostnames that mean loopback. Anything else needs an explicit admission
 * policy before the hub may listen on it. */
export const LOOPBACK_HOSTNAMES: ReadonlySet<string> = new Set(["127.0.0.1", "localhost", "::1"]);

/**
 * Safety rule (X8a): the admission policy defaults to open/none, which is
 * fine on loopback but would expose the hub — and with it every member
 * credential — to the network. A config that binds the hub to a non-loopback
 * hostname while omitting the `admission` section is therefore a
 * configuration error; the operator must opt in explicitly, even if only
 * with `{ "mode": "open", "password": "none" }`.
 */
/** Is this host name a loopback address? Accepts the bracketed form a URL parser returns for IPv6. */
export function isLoopbackHostname(hostname: string): boolean {
  const bare =
    hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
  return LOOPBACK_HOSTNAMES.has(bare.toLowerCase());
}

export function validateHubAdmission(config: MarsConfig): void {
  const hostname = config.hub?.hostname ?? DEFAULT_HUB_HOSTNAME;
  if (!LOOPBACK_HOSTNAMES.has(hostname.toLowerCase()) && config.admission === undefined) {
    throw new ConfigError(
      `hub.hostname ${JSON.stringify(hostname)} is not a loopback address and no admission ` +
        `section is configured — the hub would be open to the network with no member ` +
        `verification. Add an admission section (even explicit ` +
        `{ "mode": "open", "password": "none" } if you really mean it), or bind the hub to ` +
        `${DEFAULT_HUB_HOSTNAME}.`,
    );
  }
}

export interface LimitRuleConfig {
  max?: number;
  windowMs?: number;
}

export interface DiscoveryConfig {
  /** Poll cadence for registry refresh in ms (default 10000). */
  pollMs?: number;
}

export interface MarsConfig {
  hub?: HubConfig;
  admission?: AdmissionConfig;
  members: MemberConfig[];
  limits?: {
    inbound?: LimitRuleConfig;
    perPair?: LimitRuleConfig;
  };
  discovery?: DiscoveryConfig;
}

export const DEFAULT_HUB_HOSTNAME = "127.0.0.1";
export const DEFAULT_HUB_PORT = 9377;
export const DEFAULT_POLL_MS = 10_000;
export const DEFAULT_LIMITS: LimitsConfig = {
  inbound: { max: 20, windowMs: 60_000 },
  perPair: { max: 10, windowMs: 60_000 },
};

const SECRET_KEYS = new Set(["password", "joinPassword", "token", "secret", "apiKey"]);
const ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const IPV4_PATTERN = /^([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})$/;

/** Canonical member key: a dotted-quad IPv4 host and a port in 1..65535. */
function isCanonicalServerKey(key: string): boolean {
  const parsed = parseServerKey(key);
  if (parsed === null) return false;
  if (!IPV4_PATTERN.test(parsed.ip)) return false;
  return parsed.ip.split(".").every((octet) => Number(octet) <= 255);
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

export function expectObject(value: unknown, where: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ConfigError(`${where} must be an object`);
  }
  return value as Record<string, unknown>;
}

/** Reject literal secrets anywhere in the parsed config. The admission
 * `password` field is an enum ("none"/"required"), not a secret, so those
 * exact values pass; anything else under a secret-shaped key is rejected. */
function rejectSecretKeys(value: unknown, path: string): void {
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) rejectSecretKeys(value[i], `${path}[${i}]`);
    return;
  }
  if (typeof value === "object" && value !== null) {
    for (const [key, child] of Object.entries(value)) {
      const isEnumPassword = key === "password" && (child === "none" || child === "required");
      if (SECRET_KEYS.has(key) && !isEnumPassword) {
        throw new ConfigError(
          `literal secret in config file at ${path}.${key}: the hub reads secrets only from the environment — name an environment variable with the *Env fields instead`,
        );
      }
      rejectSecretKeys(child, `${path}.${key}`);
    }
  }
}

export function onlyKeys(obj: Record<string, unknown>, allowed: string[], where: string): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) {
      throw new ConfigError(
        `unknown field ${JSON.stringify(key)} in ${where} (allowed: ${allowed.join(", ")})`,
      );
    }
  }
}

export function optionalString(
  obj: Record<string, unknown>,
  key: string,
  where: string,
): string | undefined {
  const value = obj[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length === 0) {
    throw new ConfigError(`${where}.${key} must be a non-empty string`);
  }
  return value;
}

export function envName(
  obj: Record<string, unknown>,
  key: string,
  where: string,
): string | undefined {
  const value = optionalString(obj, key, where);
  if (value === undefined) return undefined;
  if (!ENV_NAME_PATTERN.test(value)) {
    throw new ConfigError(
      `${where}.${key} must name an environment variable (got ${JSON.stringify(value)})`,
    );
  }
  return value;
}

/** Look an environment variable up for `where`; unset or empty is a configuration error. */
export function lookupEnv(
  getEnv: EnvLookup,
  envNameStr: string | undefined,
  where: string,
): string | undefined {
  if (envNameStr === undefined) return undefined;
  const value = getEnv(envNameStr);
  if (value === undefined || value.length === 0) {
    throw new ConfigError(`environment variable ${envNameStr} is not set (needed for ${where})`);
  }
  return value;
}

/** Parse and validate a mars.json text. Throws ConfigError on any problem.
 * The harness blocks are NOT validated here: each harness validates its own
 * block (see src/harness/opencode/config.ts). */
export function loadConfig(text: string): MarsConfig {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch (error) {
    throw new ConfigError(`mars.json is not valid JSON: ${(error as Error).message}`);
  }
  const root = expectObject(parsed, "config");
  // Every section is spelled out: a misspelled one ("limit", "admision") must
  // be refused, not silently ignored.
  onlyKeys(root, ["members", "hub", "admission", "limits", "discovery"], "config");
  rejectSecretKeys(root, "config");

  const config: MarsConfig = { members: [] };

  if (root.members === undefined) {
    throw new ConfigError("config.members is required (an array, possibly empty)");
  }
  if (!Array.isArray(root.members)) {
    throw new ConfigError("config.members must be an array");
  }
  root.members.forEach((entry, index) => {
    const member = expectObject(entry, `config.members[${index}]`);
    onlyKeys(
      member,
      ["key", "label", "platform", "roots", "harness", "opencode"],
      `config.members[${index}]`,
    );
    const key = optionalString(member, "key", `config.members[${index}]`);
    if (key !== undefined && !isCanonicalServerKey(key)) {
      throw new ConfigError(
        `config.members[${index}].key must be a canonical IP:PORT with a dotted-quad IPv4 host (got ${JSON.stringify(key)})`,
      );
    }
    if (key === undefined) {
      throw new ConfigError(`config.members[${index}] requires key and harness`);
    }
    // One member per session store: a key declared twice would make two
    // connections stand for one machine, and the fleet could not tell which.
    if (config.members.some((declared) => declared.key === key)) {
      throw new ConfigError(
        `config.members[${index}].key ${JSON.stringify(key)} is declared twice - one member per session store`,
      );
    }
    // The member names its harness; this build speaks "opencode" only.
    const harness = optionalString(member, "harness", `config.members[${index}]`);
    if (harness === undefined) {
      throw new ConfigError(
        `config.members[${index}].harness is required — this hub speaks "opencode" only`,
      );
    }
    if (harness !== ONLY_HARNESS) {
      throw new ConfigError(
        `config.members[${index}].harness must be ${JSON.stringify(ONLY_HARNESS)} — the only harness this hub speaks (got ${JSON.stringify(harness)})`,
      );
    }
    // X8: platform is REQUIRED and never inferred. Free-form, lower-case.
    const platform = optionalString(member, "platform", `config.members[${index}]`);
    if (platform === undefined) {
      throw new ConfigError(
        `config.members[${index}].platform is required (free-form, lower-case: "windows", "wsl", ` +
          `"cygwin", "msys2", "linux", …) — the hub never infers it from paths`,
      );
    }
    if (platform !== platform.toLowerCase()) {
      throw new ConfigError(
        `config.members[${index}].platform must be lower-case (got ${JSON.stringify(platform)})`,
      );
    }
    // R14: roots are required. A hub without a scope never falls back to
    // "everything" — it refuses to start.
    const rawRoots = member.roots;
    if (!Array.isArray(rawRoots) || rawRoots.length === 0) {
      throw new ConfigError(
        `config.members[${index}].roots is required and must not be empty: the absolute directories, as this ` +
          `member sees them, whose sessions are addressable — the hub never falls back to "everything"`,
      );
    }
    const roots = rawRoots.map((root, rootIndex) => {
      if (typeof root !== "string" || root.length === 0) {
        throw new ConfigError(
          `config.members[${index}].roots[${rootIndex}] must be a non-empty string`,
        );
      }
      if (!isAbsolutePath(root, platform)) {
        throw new ConfigError(
          `config.members[${index}].roots[${rootIndex}] must be an absolute path as a ${JSON.stringify(platform)} ` +
            `member sees it (got ${JSON.stringify(root)})`,
        );
      }
      // The hub compares paths, it does not resolve them: a root with a dot
      // segment could make an outside directory read as inside.
      if (hasDotSegment(root)) {
        throw new ConfigError(
          `config.members[${index}].roots[${rootIndex}] must not contain "." or ".." segments (got ${JSON.stringify(root)})`,
        );
      }
      return root;
    });
    config.members.push({
      key,
      label: optionalString(member, "label", `config.members[${index}]`),
      platform,
      roots,
      harness: ONLY_HARNESS,
      // The harness block passes through untouched; the harness validates it.
      opencode: member.opencode,
    });
  });

  if (root.hub !== undefined) {
    const hub = expectObject(root.hub, "config.hub");
    onlyKeys(hub, ["hostname", "port"], "config.hub");
    const hostname = optionalString(hub, "hostname", "config.hub");
    let port: number | undefined;
    if (hub.port !== undefined) {
      if (
        typeof hub.port !== "number" ||
        !Number.isInteger(hub.port) ||
        hub.port < 0 ||
        hub.port > 65535
      ) {
        throw new ConfigError("config.hub.port must be an integer in 0..65535");
      }
      port = hub.port;
    }
    config.hub = { hostname, port };
  }

  if (root.admission !== undefined) {
    const admission = expectObject(root.admission, "config.admission");
    onlyKeys(
      admission,
      ["mode", "password", "allow", "ignore", "joinPasswordEnv"],
      "config.admission",
    );
    // Both axes are declared, never defaulted: an admission section that
    // leaves one out must not quietly mean "open" on a network bind.
    if (admission.mode === undefined || admission.password === undefined) {
      throw new ConfigError(
        'config.admission must state both mode ("open" or "allowlist") and password ("none" or "required"): ' +
          "neither is defaulted, so a network bind is never open by omission",
      );
    }
    const mode = admission.mode;
    const password = admission.password;
    if (mode !== "open" && mode !== "allowlist") {
      throw new ConfigError(
        `config.admission.mode must be "open" or "allowlist" (got ${JSON.stringify(mode)})`,
      );
    }
    if (password !== "none" && password !== "required") {
      throw new ConfigError(
        `config.admission.password must be "none" or "required" (got ${JSON.stringify(password)})`,
      );
    }
    const section: AdmissionConfig = {
      mode,
      password,
      joinPasswordEnv: envName(admission, "joinPasswordEnv", "config.admission"),
    };
    if (admission.allow !== undefined) {
      if (!Array.isArray(admission.allow))
        throw new ConfigError("config.admission.allow must be an array");
      section.allow = admission.allow.map((entry, index) => {
        if (typeof entry === "string") return entry;
        const record = expectObject(entry, `config.admission.allow[${index}]`);
        onlyKeys(record, ["ip", "tokenEnv"], `config.admission.allow[${index}]`);
        const ip = optionalString(record, "ip", `config.admission.allow[${index}]`);
        if (ip === undefined)
          throw new ConfigError(`config.admission.allow[${index}].ip is required`);
        return { ip, tokenEnv: envName(record, "tokenEnv", `config.admission.allow[${index}]`) };
      });
    }
    if (admission.ignore !== undefined) {
      if (!Array.isArray(admission.ignore))
        throw new ConfigError("config.admission.ignore must be an array");
      section.ignore = admission.ignore.map((entry, index) => {
        if (typeof entry !== "string" || entry.length === 0) {
          throw new ConfigError(`config.admission.ignore[${index}] must be a non-empty string`);
        }
        return entry;
      });
    }
    config.admission = section;
  }

  if (root.limits !== undefined) {
    const limits = expectObject(root.limits, "config.limits");
    onlyKeys(limits, ["inbound", "perPair"], "config.limits");
    const rule = (value: unknown, where: string): LimitRuleConfig | undefined => {
      if (value === undefined) return undefined;
      const record = expectObject(value, where);
      onlyKeys(record, ["max", "windowMs"], where);
      for (const key of ["max", "windowMs"] as const) {
        const v = record[key];
        if (v === undefined) continue;
        if (typeof v !== "number" || !Number.isFinite(v)) {
          throw new ConfigError(`${where}.${key} must be a number`);
        }
        if (key === "max" && (!Number.isInteger(v) || v < 1)) {
          throw new ConfigError(`${where}.max must be an integer >= 1 (got ${v})`);
        }
        if (key === "windowMs" && v <= 0) {
          throw new ConfigError(`${where}.windowMs must be > 0 (got ${v})`);
        }
      }
      return {
        max: record.max as number | undefined,
        windowMs: record.windowMs as number | undefined,
      };
    };
    config.limits = {
      inbound: rule(limits.inbound, "config.limits.inbound"),
      perPair: rule(limits.perPair, "config.limits.perPair"),
    };
  }

  if (root.discovery !== undefined) {
    const discovery = expectObject(root.discovery, "config.discovery");
    onlyKeys(discovery, ["pollMs"], "config.discovery");
    if (discovery.pollMs !== undefined) {
      if (
        typeof discovery.pollMs !== "number" ||
        !Number.isInteger(discovery.pollMs) ||
        discovery.pollMs < 100
      ) {
        throw new ConfigError("config.discovery.pollMs must be an integer >= 100");
      }
    }
    config.discovery = { pollMs: discovery.pollMs as number | undefined };
  }

  // Safety rule (X8a): non-loopback bind requires an explicit admission policy.
  validateHubAdmission(config);

  return config;
}

function mergeRule(
  rule: LimitRuleConfig | undefined,
  fallback: { max: number; windowMs: number },
): { max: number; windowMs: number } {
  return {
    max: rule?.max ?? fallback.max,
    windowMs: rule?.windowMs ?? fallback.windowMs,
  };
}

/** Effective limits with defaults applied. */
export function resolveLimits(config: MarsConfig): LimitsConfig {
  return {
    inbound: mergeRule(config.limits?.inbound, DEFAULT_LIMITS.inbound),
    perPair: mergeRule(config.limits?.perPair, DEFAULT_LIMITS.perPair),
  };
}

/** The neutral members of the config: key, label, platform, roots. How to
 * reach a member is harness detail — the harness resolves that (see
 * src/harness/opencode/config.ts). */
export function resolveMembers(config: MarsConfig): Member[] {
  return config.members.map((member) => ({
    key: member.key,
    label: member.label,
    platform: member.platform,
    roots: member.roots,
  }));
}

/** Resolve the admission policy with credentials from the environment, then validate it. */
export function resolveAdmission(config: MarsConfig, getEnv: EnvLookup): AdmissionPolicy {
  const section: AdmissionConfig = config.admission ?? { mode: "open", password: "none" };
  const allow: Array<string | AllowEntry> = (section.allow ?? []).map((entry, index) => {
    if (typeof entry === "string") return entry;
    const token = lookupEnv(getEnv, entry.tokenEnv, `config.admission.allow[${index}].tokenEnv`);
    return token === undefined ? { ip: entry.ip } : { ip: entry.ip, token };
  });
  const policy: AdmissionPolicy = {
    mode: section.mode,
    password: section.password,
    allow,
    ignore: section.ignore,
    joinPassword: lookupEnv(getEnv, section.joinPasswordEnv, "config.admission.joinPasswordEnv"),
  };
  validateAdmissionPolicy(policy);
  return policy;
}
