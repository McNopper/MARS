// Canonical addressing: `IP:PORT/session-name` (docs/DESIGN.md §7).
// Pure logic — no I/O.

/**
 * The name part of an address: lower-case ASCII letters, digits, and hyphens
 * (docs/DESIGN.md §7, "Address names"). The grammar is closed — an address
 * that parses is one the hub could have produced.
 */
export const NAME_PATTERN = /^[a-z0-9-]+$/;

/** Longest slug kept from a title. A word is never cut in half. */
const SLUG_MAX_LENGTH = 32;

/**
 * Turn a session title into the slug of an address name. Accented letters lose
 * their accents, everything is lower-cased, and every run of characters
 * outside `a`–`z` and `0`–`9` becomes one hyphen. A title with nothing usable
 * becomes `session`.
 */
export function slugify(title: string): string {
  const plain = title
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
  const full = plain.replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  let slug = full;
  if (slug.length > SLUG_MAX_LENGTH) {
    const head = slug.slice(0, SLUG_MAX_LENGTH);
    const lastHyphen = head.lastIndexOf("-");
    slug = lastHyphen > 0 ? head.slice(0, lastHyphen) : head;
  }
  return slug.length > 0 ? slug : "session";
}

/**
 * FNV-1a, 32 bits, finished with the murmur3 finalizer. Short and
 * dependency-free; the finalizer gives the avalanche that FNV lacks on its
 * own, so session IDs that differ in one character get suffixes that differ
 * in all four digits.
 */
function hash32(text: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  hash ^= hash >>> 16;
  hash = Math.imul(hash, 0x85ebca6b) >>> 0;
  hash ^= hash >>> 13;
  hash = Math.imul(hash, 0xc2b2ae35) >>> 0;
  hash ^= hash >>> 16;
  return hash >>> 0;
}

/**
 * The short suffix that tells same-titled sessions apart: the first `length`
 * hex digits of the session ID's hash. It depends on the session ID alone,
 * so a hub restart gives a session the same name again.
 */
export function nameSuffix(sessionID: string, length = 4): string {
  return hash32(sessionID).toString(16).padStart(8, "0").slice(0, length);
}

/**
 * The address name of a session: a slug of its title plus a short suffix
 * derived from its session ID, for example `mslug-champion-lane-7f3a`. A
 * session without a title is `untitled-…` until its first title arrives. A
 * pure function of title and session ID; the registry keeps names unique on
 * a server.
 */
export function addressName(
  title: string | undefined,
  sessionID: string,
  suffixLength = 4,
): string {
  const slug = title === undefined ? "untitled" : slugify(title);
  return `${slug}-${nameSuffix(sessionID, suffixLength)}`;
}

export interface ParsedAddress {
  ip: string;
  port: number;
  name: string;
}

/**
 * Parse a canonical agent address `IP:PORT/session-name`.
 *
 * The name is everything after the FIRST slash and must match the name
 * grammar (lower-case letters, digits, hyphens). The port is strict decimal
 * digits 1..65535 without leading zeros, so
 * `formatAddress(parseAddress(x)) === x` holds for every valid input. The IP
 * must be non-empty and free of `/`, `:` and whitespace. Returns null for: a
 * missing slash, a missing/empty port, an out-of-range port, an empty name,
 * or a name outside the grammar.
 */
export function parseAddress(input: string): ParsedAddress | null {
  const slash = input.indexOf("/");
  if (slash < 0) return null;
  const hostPort = input.slice(0, slash);
  const name = input.slice(slash + 1);
  if (name.length === 0 || !NAME_PATTERN.test(name)) return null;
  const colon = hostPort.lastIndexOf(":");
  if (colon < 0) return null;
  const ip = hostPort.slice(0, colon);
  const portText = hostPort.slice(colon + 1);
  if (ip.length === 0 || portText.length === 0) return null;
  if (/[/:\s]/.test(ip)) return null;
  // Strict decimal port: digits only, no leading zero (keeps round-trips exact).
  if (!/^[1-9][0-9]*$/.test(portText)) return null;
  const port = Number(portText);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { ip, port, name };
}

/** Format a parsed address back to the canonical `IP:PORT/session-name` string. */
export function formatAddress(address: ParsedAddress): string {
  return `${address.ip}:${address.port}/${address.name}`;
}

export interface ParsedServerKey {
  ip: string;
  port: number;
}

/**
 * Parse a server (member) key `IP:PORT` — the canonical half-address that
 * keys the member registry (docs/DESIGN.md §7). Same port rules as parseAddress.
 */
export function parseServerKey(input: string): ParsedServerKey | null {
  const colon = input.lastIndexOf(":");
  if (colon < 0) return null;
  const ip = input.slice(0, colon);
  const portText = input.slice(colon + 1);
  if (ip.length === 0 || portText.length === 0) return null;
  if (/[/:\s]/.test(ip)) return null;
  if (!/^[1-9][0-9]*$/.test(portText)) return null;
  const port = Number(portText);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { ip, port };
}

/** Format a parsed server key back to `IP:PORT`. */
export function formatServerKey(key: ParsedServerKey): string {
  return `${key.ip}:${key.port}`;
}
