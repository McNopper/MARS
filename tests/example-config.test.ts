// The example configuration is what a new user copies, so it must always
// load, resolve, and satisfy every rule the loaders enforce. Its format
// changed once without any test noticing; this is that test.
import { describe, expect, test } from "bun:test";
import { loadConfig, resolveAdmission, resolveLimits, resolveMembers } from "../src/core/config.ts";
import { resolveConnections } from "../src/harness/opencode/config.ts";

// Resolved from this file's directory, so the test runs from any working
// directory the gate is started from.
const text = await Bun.file(`${import.meta.dir}/../mars.example.json`).text();

/** Every environment variable the example names. */
function namedVariables(config: ReturnType<typeof loadConfig>): Set<string> {
  const names = new Set<string>();
  for (const member of config.members) {
    const block = member.opencode as { passwordEnv?: unknown } | undefined;
    if (typeof block?.passwordEnv === "string") names.add(block.passwordEnv);
  }
  const admission = config.admission;
  if (admission?.joinPasswordEnv !== undefined) names.add(admission.joinPasswordEnv);
  for (const entry of admission?.allow ?? []) {
    if (typeof entry !== "string" && entry.tokenEnv !== undefined) names.add(entry.tokenEnv);
  }
  return names;
}

describe("mars.example.json", () => {
  test("loads, and every member declares a platform, roots, and its harness", () => {
    const config = loadConfig(text);
    expect(config.members.length).toBeGreaterThan(0);
    for (const member of config.members) {
      expect(member.platform).toBe(member.platform.toLowerCase());
      expect(member.roots.length).toBeGreaterThan(0);
      expect(member.harness).toBe("opencode");
    }
    expect(resolveMembers(config).map((member) => member.key)).toEqual(
      config.members.map((member) => member.key),
    );
  });

  test("its connections, admission policy, and limits resolve with the named variables set", () => {
    const config = loadConfig(text);
    const names = namedVariables(config);
    expect(names.size).toBeGreaterThan(0); // the example names variables; it holds no secret itself
    const getEnv = (name: string): string | undefined =>
      names.has(name) ? "value-for-the-test" : undefined;
    expect(resolveConnections(config, getEnv).size).toBe(config.members.length);
    expect(() => resolveAdmission(config, getEnv)).not.toThrow();
    expect(resolveLimits(config).inbound.max).toBeGreaterThan(0);
    expect(resolveLimits(config).perPair.max).toBeGreaterThan(0);
  });

  test("with a named variable missing, it says which one, and where", () => {
    const config = loadConfig(text);
    let message = "";
    try {
      resolveConnections(config, () => undefined);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain("is not set");
    expect(message).toContain("config.members[0].opencode.passwordEnv");
  });
});
