// Where a simulated machine keeps its sessions, by declared platform. Shared
// by the in-memory port, the fake server, and the port contract suite, so the
// three cannot disagree about it.

const WINDOWS_FAMILY: ReadonlySet<string> = new Set(["windows", "cygwin", "msys2"]);

/** A simulated machine's default working directory and its default root. */
export function defaultLocationFor(platform: string): { directory: string; roots: string[] } {
  if (WINDOWS_FAMILY.has(platform)) return { directory: "C:\\repos\\mars", roots: ["C:\\repos"] };
  return { directory: "/home/dev/repos/mars", roots: ["/home/dev/repos"] };
}
