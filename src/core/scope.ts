// Scope: which sessions of a member are addressable (docs/DESIGN.md §7,
// "Scope"; R14). Each member declares project roots in its own path syntax; a
// session is in scope when its working directory lies under a root, or when
// its NATIVE parent is in scope, followed transitively — so a lane in a
// worktree stays reachable. Only the native `parentID` confers scope: the
// server validates it and places the child at the parent's location. The
// lineage edge the hub records in a session's metadata is display-only, since
// any client of the member's API can write that metadata. Pure logic — no I/O.

import type { HarnessSession } from "./port.ts";

/** Platforms whose file systems fold case. Declared per member, never inferred. */
const CASE_INSENSITIVE_PLATFORMS: ReadonlySet<string> = new Set(["windows", "cygwin", "msys2"]);

export function isCaseInsensitivePlatform(platform: string): boolean {
  return CASE_INSENSITIVE_PLATFORMS.has(platform);
}

const WINDOWS_DRIVE = /^[A-Za-z]:[\\/]/;
const UNC = /^\\\\[^\\]/;
const POSIX = /^\//;

/**
 * Is `path` absolute as the given platform sees it? A drive or UNC path is
 * absolute only for a Windows-family member (a Linux server never reports
 * `C:\…`); a POSIX path is absolute everywhere except on native Windows;
 * Cygwin and MSYS2 accept both forms.
 */
export function isAbsolutePath(path: string, platform: string): boolean {
  const windowsFamily = platform === "windows" || isCaseInsensitivePlatform(platform);
  if (WINDOWS_DRIVE.test(path) || UNC.test(path)) return windowsFamily;
  return POSIX.test(path) && platform !== "windows";
}

/** Does the path contain a `.` or `..` segment? Such a path is never compared; it is refused. */
export function hasDotSegment(path: string): boolean {
  return path
    .replace(/\\/g, "/")
    .split("/")
    .some((segment) => segment === "." || segment === "..");
}

/**
 * Fold a path for comparison: one separator, no trailing separator, and
 * lower-case where the platform folds case. `C:\Repos\Mars\` and
 * `c:/repos/mars` become the same string; a bare root such as `C:\` becomes
 * `c:`; a UNC path keeps its leading `//`, so that it can never read as a
 * POSIX one. The hub does not resolve a path: one with a `.` or `..` segment
 * is refused before it gets here.
 */
export function normalizeDirectory(path: string, platform: string): string {
  const slashes = path.replace(/\\/g, "/");
  const isUnc = slashes.startsWith("//");
  const body = isUnc ? slashes.slice(2) : slashes;
  const collapsed = (isUnc ? "//" : "") + body.replace(/\/{2,}/g, "/").replace(/\/+$/, "");
  return isCaseInsensitivePlatform(platform) ? collapsed.toLowerCase() : collapsed;
}

/**
 * Lies `directory` under a root (or is it the root itself)? A root boundary is
 * a separator, never a string prefix. A directory or root with a `.` or `..`
 * segment is never under anything: `C:\repos\..\secrets` is not under
 * `C:\repos`.
 */
export function isUnderRoot(
  directory: string | undefined,
  roots: readonly string[],
  platform: string,
): boolean {
  if (directory === undefined || directory.length === 0) return false;
  if (hasDotSegment(directory)) return false;
  const target = normalizeDirectory(directory, platform);
  for (const root of roots) {
    if (hasDotSegment(root)) continue;
    const base = normalizeDirectory(root, platform);
    if (target === base || target.startsWith(`${base}/`)) return true;
  }
  return false;
}

/**
 * The IDs of the sessions that are in scope. Each session is judged by its
 * own member's roots and platform (the `judge` function supplies them), and a
 * session whose directory is outside every root is in scope when its native
 * parent is — transitively, with a cycle guard. A session without a directory
 * and without an in-scope parent is out of scope.
 */
export function scopedSessionIDs(
  sessions: readonly HarnessSession[],
  judge: (session: HarnessSession) => { roots: readonly string[]; platform: string },
): Set<string> {
  const byID = new Map<string, HarnessSession>();
  for (const session of sessions) byID.set(session.id, session);
  const memo = new Map<string, boolean>();

  const inScope = (id: string, seen: Set<string>): boolean => {
    const known = memo.get(id);
    if (known !== undefined) return known;
    const session = byID.get(id);
    if (session === undefined) return false;
    const { roots, platform } = judge(session);
    let ok = isUnderRoot(session.location?.directory, roots, platform);
    if (!ok) {
      const parentID = session.parentID;
      if (parentID !== undefined && parentID !== id && byID.has(parentID) && !seen.has(id)) {
        seen.add(id);
        ok = inScope(parentID, seen);
        seen.delete(id);
      }
    }
    memo.set(id, ok);
    return ok;
  };

  const scoped = new Set<string>();
  for (const session of sessions) {
    if (inScope(session.id, new Set())) scoped.add(session.id);
  }
  return scoped;
}
