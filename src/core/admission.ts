// The admission matrix as a pure decision function (docs/DESIGN.md §9, R9).
//
// | Admission ↓ / Credentials → | no password | join password required |
// | any server accepted         | fully open  | shared-secret admission |
// | only listed servers         | identity-only (trusted tailnet) | locked |
//
// `ignore` always beats `allow`. Per-member tokens (X6): an allow entry may
// carry a token so members behind one shared address can be told apart —
// a request from that IP must present the entry's token. Pure logic — no I/O.

export type AdmissionMode = "open" | "allowlist";
export type PasswordMode = "none" | "required";

/** An allowlist entry: a bare IP/CIDR string, or an IP with a per-member token. */
export interface AllowEntry {
  ip: string;
  token?: string;
}

export interface AdmissionPolicy {
  mode: AdmissionMode;
  password: PasswordMode;
  /** Accepted IPs or CIDR ranges (allowlist mode). */
  allow?: Array<string | AllowEntry>;
  /** Denied IPs or CIDR ranges; beats allow and open mode. */
  ignore?: string[];
  /** The hub's join password (resolved from the environment). Required when password is "required". */
  joinPassword?: string;
}

export interface AdmissionInput {
  ip?: string;
  token?: string;
}

export interface AdmissionDecision {
  allowed: boolean;
  reason: string;
}

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^[0-9]+$/.test(part)) return null;
    const n = Number(part);
    if (n > 255) return null;
    value = value * 256 + n;
  }
  return value >>> 0;
}

/** Exact IP or CIDR match (IPv4). */
export function ipMatches(pattern: string, ip: string): boolean {
  if (pattern === ip) return true;
  const slash = pattern.indexOf("/");
  if (slash < 0) return false;
  const base = pattern.slice(0, slash);
  const prefixText = pattern.slice(slash + 1);
  if (!/^[0-9]+$/.test(prefixText)) return false;
  const prefix = Number(prefixText);
  if (prefix > 32) return false;
  const baseInt = ipv4ToInt(base);
  const ipInt = ipv4ToInt(ip);
  if (baseInt === null || ipInt === null) return false;
  if (prefix === 0) return true;
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  return (baseInt & mask) === (ipInt & mask);
}

function entryIP(entry: string | AllowEntry): string {
  return typeof entry === "string" ? entry : entry.ip;
}

function validatePattern(pattern: string, field: string): void {
  const slash = pattern.indexOf("/");
  const base = slash < 0 ? pattern : pattern.slice(0, slash);
  if (ipv4ToInt(base) === null) {
    throw new Error(`${field}: not a valid IPv4 address or CIDR range: ${JSON.stringify(pattern)}`);
  }
  if (slash >= 0) {
    const prefixText = pattern.slice(slash + 1);
    if (!/^[0-9]+$/.test(prefixText) || Number(prefixText) > 32) {
      throw new Error(`${field}: not a valid CIDR prefix: ${JSON.stringify(pattern)}`);
    }
  }
}

/** Configuration validation — throws on any invalid value. */
export function validateAdmissionPolicy(policy: AdmissionPolicy): void {
  if (policy.mode !== "open" && policy.mode !== "allowlist") {
    throw new Error(
      `admission.mode must be "open" or "allowlist" (got ${JSON.stringify(policy.mode)})`,
    );
  }
  if (policy.password !== "none" && policy.password !== "required") {
    throw new Error(
      `admission.password must be "none" or "required" (got ${JSON.stringify(policy.password)})`,
    );
  }
  if (
    policy.password === "required" &&
    (policy.joinPassword === undefined || policy.joinPassword.length === 0)
  ) {
    throw new Error(
      `admission.joinPassword must be set (from the environment) when password is "required"`,
    );
  }
  for (const entry of policy.allow ?? []) {
    validatePattern(entryIP(entry), "admission.allow");
    if (typeof entry !== "string" && (entry.token === undefined || entry.token.length === 0)) {
      throw new Error(
        `admission.allow entry for ${entry.ip}: token must be a non-empty string when present`,
      );
    }
  }
  for (const entry of policy.ignore ?? []) {
    validatePattern(entry, "admission.ignore");
  }
}

/** Match ALL allow entries for an IP — members can share one address. */
function matchingAllowEntries(policy: AdmissionPolicy, ip: string): Array<AllowEntry | string> {
  const matches: Array<AllowEntry | string> = [];
  for (const entry of policy.allow ?? []) {
    if (ipMatches(entryIP(entry), ip)) matches.push(entry);
  }
  return matches;
}

/**
 * Decide one join request. Throws on an invalid policy (configuration error);
 * returns { allowed, reason } for every valid one. Fail-closed: a request
 * without a source IP is never admitted.
 */
export function admit(policy: AdmissionPolicy, input: AdmissionInput): AdmissionDecision {
  validateAdmissionPolicy(policy);

  const ip = input.ip;
  if (ip === undefined || ip.length === 0) {
    return { allowed: false, reason: "source IP unavailable — request not admitted (fail closed)" };
  }

  // 1. Ignore always beats allow (and beats open mode).
  for (const pattern of policy.ignore ?? []) {
    if (ipMatches(pattern, ip)) {
      return { allowed: false, reason: `ignored: ${ip} matches ignore entry ${pattern}` };
    }
  }

  // 2. Admission axis.
  let matches: Array<AllowEntry | string> = [];
  if (policy.mode === "allowlist") {
    matches = matchingAllowEntries(policy, ip);
    if (matches.length === 0) {
      return { allowed: false, reason: `not allowlisted: ${ip}` };
    }
  }

  // 3. Credentials axis. Allow entries may carry per-member tokens (X6):
  //    a request from that IP must present one of that IP's tokens (or the
  //    global join password when one is configured).
  const entryTokens = matches
    .map((e) => (typeof e === "string" ? undefined : e.token))
    .filter((t): t is string => t !== undefined);
  if (policy.password === "required") {
    const ok =
      input.token !== undefined &&
      (input.token === policy.joinPassword || entryTokens.includes(input.token));
    if (!ok) {
      return {
        allowed: false,
        reason:
          input.token === undefined
            ? "join password required: no CLUSTER_TOKEN presented"
            : "join password required: wrong CLUSTER_TOKEN",
      };
    }
  } else if (entryTokens.length > 0) {
    if (input.token === undefined) {
      return {
        allowed: false,
        reason: `per-member token required for ${ip}: no CLUSTER_TOKEN presented`,
      };
    }
    if (!entryTokens.includes(input.token)) {
      return { allowed: false, reason: `per-member token required for ${ip}: wrong CLUSTER_TOKEN` };
    }
  }

  // 4. Both axes pass.
  const credentialNote = policy.password === "required" ? ", join password accepted" : "";
  return policy.mode === "open"
    ? { allowed: true, reason: `open admission for ${ip}${credentialNote}` }
    : { allowed: true, reason: `${ip} is allowlisted${credentialNote}` };
}
