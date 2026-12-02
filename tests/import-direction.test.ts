// The dependency direction of the designed structure (docs/DESIGN.md §5):
//   core    → nothing outside core
//   harness → only core (types and errors) — plus itself
//   local   → core and harness, never cluster
//   cluster → local, core, and harness
// Resolved from every relative import in every .ts file under src/, in any
// path form ("./harness/…", "../harness/…", dynamic import) — the standard
// tool for this, dependency-cruiser, cannot be installed here.
import { describe, expect, test } from "bun:test";

const LAYERS = ["core", "harness", "local", "cluster"] as const;
type Layer = (typeof LAYERS)[number];

/** What a layer may import, besides its own layer. */
const MAY_IMPORT: Record<Layer, readonly Layer[]> = {
  core: [],
  harness: ["core"],
  local: ["core", "harness"],
  cluster: ["local", "core", "harness"],
};

const COMPOSITION_ROOTS: ReadonlySet<string> = new Set(["src/local/hub.ts", "src/cluster/hub.ts"]);

function layerOf(path: string): Layer | null {
  const normalized = path.replaceAll("\\", "/");
  for (const layer of LAYERS) {
    if (normalized === `src/${layer}` || normalized.startsWith(`src/${layer}/`)) return layer;
  }
  return null; // e.g. src/types/*.d.ts — ambient shims, no layer
}

/** Resolve a relative import specifier against its file, to a src-relative path. */
function resolveImport(file: string, spec: string): string {
  const parts = file.split("/");
  parts.pop();
  for (const segment of spec.split("/")) {
    if (segment === "." || segment === "") continue;
    if (segment === "..") parts.pop();
    else parts.push(segment.replace(/\.ts$/, ""));
  }
  return parts.join("/");
}

/** Every import specifier of a source text, in any form. */
function importedSpecifiers(text: string): string[] {
  const specifiers: string[] = [];
  const patterns = [
    /from\s*["']([^"']+)["']/g, // import … from "…" / export … from "…"
    /import\s*\(\s*["']([^"']+)["']\s*\)/g, // dynamic import("…")
    /import\s*["']([^"']+)["']/g, // bare side-effect import
  ];
  for (const pattern of patterns) {
    for (const match of text.matchAll(pattern)) {
      const spec = match[1] as string;
      if (spec.startsWith(".")) specifiers.push(spec);
    }
  }
  return specifiers;
}

describe("the dependency direction of src/", () => {
  test("every file under src/ sits in a designed layer (or is a types shim)", async () => {
    const files = [...new Bun.Glob("**/*.ts").scanSync({ cwd: "src", onlyFiles: true })].map(
      (f) => `src/${f.replaceAll("\\", "/")}`,
    );
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const layer = layerOf(file);
      if (layer === null) {
        expect(file.startsWith("src/types/")).toBe(true); // ambient shims only
      }
    }
    // the two composition roots exist and are the only files allowed to import the adapter
    expect([...COMPOSITION_ROOTS].every((root) => files.includes(root))).toBe(true);
  });

  test("no layer imports across the designed boundary, in any path form", async () => {
    const files = [...new Bun.Glob("**/*.ts").scanSync({ cwd: "src", onlyFiles: true })].map(
      (f) => `src/${f.replaceAll("\\", "/")}`,
    );
    const violations: string[] = [];
    const adapterImporters: string[] = [];
    for (const file of files) {
      const from = layerOf(file);
      if (from === null) continue;
      const text = await Bun.file(file).text();
      for (const spec of importedSpecifiers(text)) {
        const target = resolveImport(file, spec);
        const to = layerOf(target);
        if (to === null) continue;
        // Only the composition roots may import the adapter — including from
        // inside the harness layer itself, so this is checked before the
        // same-layer shortcut below.
        if (target.endsWith("/adapter")) adapterImporters.push(file);
        if (to === from) continue;
        if (!MAY_IMPORT[from].includes(to)) {
          violations.push(`${file} imports ${spec} → ${target} (${from} → ${to})`);
        }
      }
    }
    // core imports nothing from harness, local never imports cluster, harness
    // never imports local or cluster — and only the two composition roots
    // import the adapter (the cluster root reaches it through the local one).
    expect(violations).toEqual([]);
    for (const file of new Set(adapterImporters)) {
      expect(COMPOSITION_ROOTS.has(file)).toBe(true);
    }
  });
});
