// ESLint configuration. The project has no dependencies (AGENTS.md), so
// typescript-eslint is installed globally — on the development machine and on
// CI alike. It is resolved from a local install when there is one, else from
// next to the ESLint that is running, which is where a global install puts it.
import { realpathSync } from "node:fs";
import { createRequire } from "node:module";

/** Load a package: locally when it is installed there, else next to ESLint. */
function load(name) {
  // A global install may put a symlink on the PATH (eslint in /usr/local/bin on
  // Linux); resolve from where the module really lives, not from the link.
  const bases = [import.meta.url];
  if (typeof process.argv[1] === "string") {
    try {
      bases.push(realpathSync(process.argv[1]));
    } catch {
      bases.push(process.argv[1]);
    }
  }
  for (const base of bases) {
    try {
      return createRequire(base)(name);
    } catch {
      // not resolvable from this base: try the next one
    }
  }
  throw new Error(
    `${name} could not be resolved: install it locally, or globally next to ESLint (npm install -g ${name})`,
  );
}

const tseslint = load("typescript-eslint");

export default tseslint.config({ ignores: ["**/*.d.ts"] }, ...tseslint.configs.recommended, {
  files: ["**/*.ts"],
  rules: {
    // A name that starts with an underscore is unused on purpose (a parameter
    // that a signature requires, a destructuring remainder).
    "@typescript-eslint/no-unused-vars": [
      "error",
      { argsIgnorePattern: "^_", varsIgnorePattern: "^_", caughtErrorsIgnorePattern: "^_" },
    ],
  },
});
