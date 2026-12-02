// dependency-cruiser rules: the import direction of docs/DESIGN.md, "Harness
// boundary", in dependency-cruiser's own form. tests/import-direction.test.ts
// enforces the same rules on every run without any install; this config lets
// the standard tool confirm it (`.github/workflows/lint-extra.yml`, or by hand:
// depcruise "src/**/*.ts" --config .dependency-cruiser.cjs).
module.exports = {
  forbidden: [
    {
      name: "core-imports-nothing-above-it",
      severity: "error",
      comment: "src/core is harness-neutral: it imports nothing from harness, local, or cluster",
      from: { path: "^src/core" },
      to: { path: "^src/(harness|local|cluster)" },
    },
    {
      name: "harness-imports-only-core",
      severity: "error",
      comment: "the harness adapter imports types from core and nothing from local or cluster",
      from: { path: "^src/harness" },
      to: { path: "^src/(local|cluster)" },
    },
    {
      name: "local-never-imports-cluster",
      severity: "error",
      comment: "the local hub runs without the cluster code",
      from: { path: "^src/local" },
      to: { path: "^src/cluster" },
    },
    {
      name: "no-unresolved",
      severity: "error",
      from: {},
      to: { couldNotResolve: true },
    },
  ],
  options: {
    doNotFollow: { path: "node_modules" },
    // TypeScript sources are resolved by file extension; no TypeScript install
    // is needed for that (the project has none).
    enhancedResolveOptions: { extensions: [".ts", ".js"] },
  },
};
