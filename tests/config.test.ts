import { afterEach, describe, expect, test } from "bun:test";
import {
  DEFAULT_HUB_HOSTNAME,
  DEFAULT_HUB_PORT,
  loadConfig,
  resolveAdmission,
  ConfigError,
} from "../src/core/config.ts";
import { resolveConnections } from "../src/harness/opencode/config.ts";
import { main, startClusterHub, type HubHandle } from "../src/cluster/hub.ts";
import { startMachine, type Machine } from "./fake-opencode.ts";
import { addressOf } from "./addresses.ts";

const machines: Machine[] = [];
const hubHandles: HubHandle[] = [];

afterEach(async () => {
  while (hubHandles.length > 0) await (hubHandles.pop() as HubHandle).stop();
  while (machines.length > 0) await (machines.pop() as Machine).fake.stop();
});

const VALID = JSON.stringify({
  members: [
    {
      key: "192.168.1.20:4096",
      label: "build-server",
      platform: "windows",
      roots: ["C:\\repos\\mars"],
      harness: "opencode",
      opencode: { url: "http://127.0.0.1:4096", passwordEnv: "MARS_PW_A" },
    },
    {
      key: "192.168.1.21:4096",
      platform: "wsl",
      roots: ["/home/dev/repos/mars"],
      harness: "opencode",
      opencode: { url: "http://127.0.0.1:4097", passwordEnv: "MARS_PW_B" },
    },
  ],
});

describe("loadConfig — acceptance cases ", () => {
  test("a valid config parses: canonical IP:PORT key, harness block with url and passwordEnv, optional label", () => {
    const config = loadConfig(VALID);
    expect(config.members).toHaveLength(2);
    expect(config.members[0]?.key).toBe("192.168.1.20:4096");
    expect(config.members[0]?.label).toBe("build-server");
    expect(config.members[0]?.harness).toBe("opencode");
    const block = config.members[0]?.opencode as { url?: string; passwordEnv?: string };
    expect(block.url).toBe("http://127.0.0.1:4096");
    expect(block.passwordEnv).toBe("MARS_PW_A");
  });

  test('harness is required, and this build speaks "opencode" only', () => {
    const noHarness = JSON.stringify({
      members: [
        {
          key: "192.168.1.20:4096",
          platform: "windows",
          roots: ["C:\\repos"],
          opencode: { url: "http://127.0.0.1:4096" },
        },
      ],
    });
    let missing = "";
    try {
      loadConfig(noHarness);
    } catch (error) {
      missing = (error as Error).message;
    }
    expect(missing).toContain("harness is required");
    expect(missing).toContain("opencode");

    const wrongHarness = JSON.stringify({
      members: [
        {
          key: "192.168.1.20:4096",
          platform: "windows",
          roots: ["C:\\repos"],
          harness: "claude-code",
          opencode: {},
        },
      ],
    });
    let wrong = "";
    try {
      loadConfig(wrongHarness);
    } catch (error) {
      wrong = (error as Error).message;
    }
    expect(wrong).toContain('must be "opencode"');
    expect(wrong).toContain("the only harness this hub speaks");
  });

  test("a literal password in the file is rejected — secrets live in the environment", () => {
    const literal = JSON.stringify({
      members: [
        {
          key: "192.168.1.20:4096",
          platform: "windows",
          password: "hunter2",
          harness: "opencode",
          opencode: { url: "http://127.0.0.1:4096" },
        },
      ],
    });
    expect(() => loadConfig(literal)).toThrow(ConfigError);
    const joinLiteral = JSON.stringify({
      members: [],
      admission: { mode: "open", password: "required", joinPassword: "hunter2" },
    });
    expect(() => loadConfig(joinLiteral)).toThrow(ConfigError);
    const tokenLiteral = JSON.stringify({
      members: [],
      admission: {
        mode: "allowlist",
        password: "none",
        allow: [{ ip: "192.168.1.20", token: "tok" }],
      },
    });
    expect(() => loadConfig(tokenLiteral)).toThrow(ConfigError);
    const literalInBlock = JSON.stringify({
      members: [
        {
          key: "192.168.1.20:4096",
          platform: "windows",
          roots: ["C:\\repos"],
          harness: "opencode",
          opencode: { url: "http://127.0.0.1:4096", password: "hunter2" },
        },
      ],
    });
    expect(() => loadConfig(literalInBlock)).toThrow(ConfigError);
  });

  test("hub defaults: hostname 127.0.0.1 (and the built-in default port)", () => {
    const config = loadConfig(VALID);
    expect(config.hub?.hostname ?? DEFAULT_HUB_HOSTNAME).toBe(DEFAULT_HUB_HOSTNAME);
    expect(config.hub?.port ?? DEFAULT_HUB_PORT).toBe(DEFAULT_HUB_PORT);
  });

  test("invalid values are rejected", () => {
    const cases: Array<[unknown, string]> = [
      [
        {
          members: [
            {
              key: "localhost:4096",
              platform: "windows",
              harness: "opencode",
              opencode: { url: "http://x" },
            },
          ],
        },
        "non-canonical member key (not IP:PORT)",
      ],
      [{ admission: { mode: "magic", password: "none" }, members: [] }, "unknown admission mode"],
      [{ admission: { mode: "open", password: "maybe" }, members: [] }, "unknown password mode"],
      [{ members: "nope" }, "members not an array"],
      [{}, "members missing"],
      ["{ broken", "not JSON"],
    ];
    for (const [text, why] of cases) {
      const json = typeof text === "string" ? text : JSON.stringify(text);
      let threw = false;
      try {
        loadConfig(json);
      } catch (error) {
        threw = true;
        expect(error).toBeInstanceOf(ConfigError);
      }
      expect(threw).toBe(true);
      void why;
    }
  });

  test("invalid opencode blocks are rejected when the connections resolve", () => {
    const member = (block: Record<string, unknown>): string =>
      JSON.stringify({
        members: [
          {
            key: "192.168.1.20:4096",
            platform: "windows",
            roots: ["C:\\repos"],
            harness: "opencode",
            opencode: block,
          },
        ],
      });
    const cases: Array<[Record<string, unknown>, string]> = [
      [{}, "url required"],
      [{ url: "notaurl" }, "invalid url"],
      [{ url: "ftp://x" }, "non-http scheme"],
      [{ url: "http://x", passwordenv: "A" }, "misspelled passwordEnv is an unknown field"],
      [{ url: "http://x", passwordEnv: "not a name!" }, "passwordEnv is not an env var name"],
      [{ url: "http://opencode:pw-secret@127.0.0.1:4096" }, "user info: a password in a URL"],
      [{ url: "http://opencode@127.0.0.1:4096" }, "user info: a user name"],
      [{ url: "ftp://opencode:pw-secret@127.0.0.1:4096" }, "wrong scheme with user info"],
    ];
    for (const [block, why] of cases) {
      let threw = false;
      try {
        resolveConnections(loadConfig(member(block)), () => undefined);
      } catch (error) {
        threw = true;
        expect(error).toBeInstanceOf(ConfigError);
      }
      expect(threw).toBe(true);
      void why;
    }
    // a member whose harness is opencode without any opencode block at all
    let threw = false;
    try {
      resolveConnections(
        loadConfig(
          JSON.stringify({
            members: [
              {
                key: "192.168.1.20:4096",
                platform: "windows",
                roots: ["C:\\repos"],
                harness: "opencode",
              },
            ],
          }),
        ),
        () => undefined,
      );
    } catch (error) {
      threw = true;
      expect(error).toBeInstanceOf(ConfigError);
    }
    expect(threw).toBe(true);
  });

  test("limits validation rejects bad values at load time", () => {
    const bad = JSON.stringify({
      members: [],
      limits: { inbound: { max: 0, windowMs: 1000 } },
    });
    expect(() => loadConfig(bad)).toThrow(ConfigError);
    const badWindow = JSON.stringify({
      members: [],
      limits: { perPair: { max: 5, windowMs: -1 } },
    });
    expect(() => loadConfig(badWindow)).toThrow(ConfigError);
  });
});

describe("resolveConnections — the hub reads secrets only from the environment ", () => {
  test("passwordEnv resolves through the injected env lookup", () => {
    const config = loadConfig(VALID);
    const connections = resolveConnections(config, (name) =>
      name === "MARS_PW_A" ? "secret-a" : "secret-b",
    );
    expect(connections.get("192.168.1.20:4096")?.password).toBe("secret-a");
    expect(connections.get("192.168.1.21:4096")?.password).toBe("secret-b");
    expect(connections.get("192.168.1.20:4096")?.url).toBe("http://127.0.0.1:4096");
    // the config object itself never carries the secret
    expect(JSON.stringify(config)).not.toContain("secret-a");
  });

  test("a declared but unset environment variable is an error", () => {
    const config = loadConfig(VALID);
    expect(() => resolveConnections(config, () => undefined)).toThrow(ConfigError);
  });

  test("a member without passwordEnv has no password (passwordless member)", () => {
    const config = loadConfig(
      JSON.stringify({
        members: [
          {
            key: "192.168.1.20:4096",
            platform: "windows",
            roots: ["C:\\repos"],
            harness: "opencode",
            opencode: { url: "http://127.0.0.1:4096" },
          },
        ],
      }),
    );
    const connections = resolveConnections(config, () => undefined);
    expect(connections.get("192.168.1.20:4096")?.password).toBeUndefined();
  });
});

describe("resolveAdmission ", () => {
  test("defaults to fully open when the section is omitted", () => {
    const policy = resolveAdmission(loadConfig(VALID), () => undefined);
    expect(policy.mode).toBe("open");
    expect(policy.password).toBe("none");
  });

  test("joinPasswordEnv resolves and the locked cell validates", () => {
    const config = loadConfig(
      JSON.stringify({
        members: [],
        admission: { mode: "allowlist", password: "required", joinPasswordEnv: "MARS_JOIN" },
      }),
    );
    const policy = resolveAdmission(config, (name) =>
      name === "MARS_JOIN" ? "join-secret" : undefined,
    );
    expect(policy.password).toBe("required");
    expect(policy.joinPassword).toBe("join-secret");
    // required without the env var set → configuration error
    expect(() => resolveAdmission(config, () => undefined)).toThrow(ConfigError);
  });

  test("per-member tokenEnv resolves (X6)", () => {
    const config = loadConfig(
      JSON.stringify({
        members: [],
        admission: {
          mode: "allowlist",
          password: "none",
          allow: [{ ip: "192.168.1.21", tokenEnv: "MARS_TOK" }],
        },
      }),
    );
    const policy = resolveAdmission(config, (name) => (name === "MARS_TOK" ? "tok-b" : undefined));
    const entry = policy.allow?.[0] as { ip: string; token?: string };
    expect(entry.ip).toBe("192.168.1.21");
    expect(entry.token).toBe("tok-b");
  });
});

describe("startClusterHub — starts the face on the configured hostname and port ", () => {
  test("starts on the default hostname and serves /mcp", async () => {
    const machine = await startMachine({
      key: "192.168.1.20:4096",
      platform: "windows",
      label: "build-server",
      password: "pw-a",
      sessions: [{ id: "ses_1", title: "worker-1", agent: "coder" }],
    });
    machines.push(machine);
    const config = loadConfig(
      JSON.stringify({
        // port 0, as every test that starts a server must: the default port is
        // a constant a test never binds (AGENTS.md, hard rule 3). The hostname
        // is left out on purpose, so its default applies.
        hub: { port: 0 },
        members: [
          {
            key: "192.168.1.20:4096",
            label: "build-server",
            platform: "windows",
            roots: ["C:\\repos"],
            harness: "opencode",
            opencode: { url: machine.fake.url, passwordEnv: "MARS_PW_A" },
          },
        ],
        discovery: { pollMs: 60000 }, // no second poll during the test
      }),
    );
    const handle = await startClusterHub(config, (name) =>
      name === "MARS_PW_A" ? "pw-a" : undefined,
    );
    hubHandles.push(handle);
    expect(handle.server.hostname).toBe(DEFAULT_HUB_HOSTNAME);
    expect(handle.server.port).toBeGreaterThan(0);
    expect(DEFAULT_HUB_PORT).toBe(9377);

    // the immediate discovery poll populated the registry
    await handle.refreshAll();
    const response = await fetch(`http://127.0.0.1:${handle.server.port}/mcp`, { method: "GET" });
    expect(response.status).toBe(405);

    const rpc = await fetch(`http://127.0.0.1:${handle.server.port}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        method: "tools/call",
        id: 1,
        params: { name: "cluster_sessions", arguments: {} },
      }),
    });
    const body = (await rpc.json()) as { result?: { content?: Array<{ text?: string }> } };
    expect(body.result?.content?.[0]?.text ?? "").toContain(
      addressOf("192.168.1.20:4096", "worker-1", "ses_1"),
    );
  });

  test("port 0 binds an ephemeral port on the configured hostname", async () => {
    const machine = await startMachine({
      key: "192.168.1.21:4096",
      platform: "windows",
      password: "pw-b",
    });
    machines.push(machine);
    const handle = await startClusterHub(
      loadConfig(
        JSON.stringify({
          hub: { hostname: "127.0.0.1", port: 0 },
          members: [
            {
              key: "192.168.1.21:4096",
              platform: "wsl",
              roots: ["/home/dev/repos"],
              harness: "opencode",
              opencode: { url: machine.fake.url, passwordEnv: "MARS_PW_B" },
            },
          ],
          discovery: { pollMs: 60000 },
        }),
      ),
      (name) => (name === "MARS_PW_B" ? "pw-b" : undefined),
    );
    hubHandles.push(handle);
    expect(handle.server.hostname).toBe("127.0.0.1");
    expect(handle.server.port).toBeGreaterThan(0);
  });
});

describe("main — the entry point reads --config ", () => {
  test("main starts the hub from a config file", async () => {
    const machine = await startMachine({
      key: "192.168.1.20:4096",
      platform: "windows",
      password: "pw-a",
    });
    machines.push(machine);
    // A scratch file next to this test, removed afterwards: no personal or
    // machine-specific path belongs in a test.
    const path = `${import.meta.dir}/.mars-config-${crypto.randomUUID()}.json`;
    await Bun.write(
      path,
      JSON.stringify({
        hub: { port: 0 },
        members: [
          {
            key: "192.168.1.20:4096",
            platform: "windows",
            roots: ["C:\\repos"],
            harness: "opencode",
            opencode: { url: machine.fake.url, passwordEnv: "MARS_PW_A" },
          },
        ],
        discovery: { pollMs: 60000 },
      }),
    );
    let handle: HubHandle;
    try {
      handle = await main(["--config", path], (name) =>
        name === "MARS_PW_A" ? "pw-a" : undefined,
      );
    } finally {
      await Bun.file(path).delete();
    }
    hubHandles.push(handle);
    expect(handle.server.port).toBeGreaterThan(0);
    expect(handle.server.hostname).toBe("127.0.0.1");
  });

  test("main without --config throws with usage", async () => {
    let message = "";
    try {
      await main([]);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain("--config");
  });

  test("main with a missing file throws", async () => {
    let threw = false;
    try {
      await main([
        "--config",
        `${import.meta.dir}/.mars-config-missing-${crypto.randomUUID()}.json`,
      ]);
    } catch {
      threw = true;
    }
    expect(threw).toBe(true);
  });
});
