import { afterEach, describe, expect, test } from "bun:test";
import {
  loadConfig,
  resolveMembers,
  LOOPBACK_HOSTNAMES,
  ConfigError,
  validateHubAdmission,
} from "../src/core/config.ts";
import {
  getServerInfo,
  listShells,
  promptSession,
  OpenCodeError,
  type Member,
} from "../src/harness/opencode/client.ts";
import { createToolHandlers, type ToolHandlers } from "../src/core/tools.ts";
import { RateLimiter } from "../src/core/limits.ts";
import { Registry } from "../src/core/registry.ts";
import { OpenCodeAdapter } from "../src/harness/opencode/adapter.ts";
import { startMachine, type Machine } from "./fake-opencode.ts";
import { addressOf } from "./addresses.ts";

const machines: Machine[] = [];
const extraServers: Array<{ stop(closeActiveConnections?: boolean): Promise<void> }> = [];

afterEach(async () => {
  while (machines.length > 0) await (machines.pop() as Machine).fake.stop();
  while (extraServers.length > 0)
    await (extraServers.pop() as { stop(closeActiveConnections?: boolean): Promise<void> }).stop(
      true,
    );
});

const MEMBER = (overrides?: { platform?: string; roots?: string[] }): string =>
  JSON.stringify({
    members: [
      {
        key: "192.168.1.20:4096",
        label: "build-server",
        platform: "windows",
        roots: ["C:\\repos"],
        harness: "opencode",
        opencode: { url: "http://127.0.0.1:4096", passwordEnv: "MARS_PW_A" },
        ...overrides,
      },
    ],
  });

describe("X8 — platform is required and never inferred (config)", () => {
  test("a member without platform is a configuration error", () => {
    const noPlatform = JSON.stringify({
      members: [
        {
          key: "192.168.1.20:4096",
          harness: "opencode",
          opencode: { url: "http://127.0.0.1:4096" },
        },
      ],
    });
    let message = "";
    try {
      loadConfig(noPlatform);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain("platform is required");
    expect(message).toContain("never infers it from paths");
  });

  test("platform must be lower-case", () => {
    let threw = false;
    try {
      loadConfig(MEMBER({ platform: "Windows" }));
    } catch {
      threw = true;
    }
    expect(threw).toBe(true);
  });

  test("free-form lower-case platforms are accepted (windows, wsl, cygwin, msys2, custom)", () => {
    for (const platform of ["windows", "wsl", "cygwin", "msys2", "linux", "freebsd-13-in-a-vm"]) {
      // roots are absolute as the declared platform sees them
      const roots = platform === "windows" ? ["C:\\repos"] : ["/srv/repos"];
      const config = loadConfig(MEMBER({ platform, roots }));
      expect(config.members[0]?.platform).toBe(platform);
    }
  });

  test("resolveMembers carries the declared platform onto the Member", () => {
    const members = resolveMembers(loadConfig(MEMBER({ platform: "cygwin" })));
    expect(members[0]?.platform).toBe("cygwin");
  });

  test("path shapes never decide the platform: the same POSIX-looking url can declare wsl or cygwin", () => {
    // The url and directory-looking fields carry no platform meaning; only
    // the declared string does.
    const a = loadConfig(MEMBER({ platform: "wsl", roots: ["/mnt/c/repos"] }));
    const b = loadConfig(MEMBER({ platform: "cygwin" }));
    expect(a.members[0]?.platform).not.toBe(b.members[0]?.platform);
    const urlOf = (m: (typeof a.members)[0]) => (m?.opencode as { url?: string })?.url;
    expect(urlOf(a.members[0] as (typeof a.members)[0])).toBe(
      urlOf(b.members[0] as (typeof b.members)[0]),
    );
  });
});

describe("X8a — non-loopback bind without an admission policy refuses to start", () => {
  const HUB = (hostname: string | undefined, withAdmission: boolean): string =>
    JSON.stringify({
      hub: hostname === undefined ? { port: 9377 } : { hostname, port: 9377 },
      members: [
        {
          key: "192.168.1.20:4096",
          platform: "windows",
          roots: ["C:\\repos"],
          harness: "opencode",
          opencode: { url: "http://127.0.0.1:4096" },
        },
      ],
      ...(withAdmission ? { admission: { mode: "open", password: "none" } } : {}),
    });

  test("loopback without admission still starts: unset, 127.0.0.1, localhost, ::1", () => {
    expect(LOOPBACK_HOSTNAMES.has("127.0.0.1")).toBe(true);
    for (const hostname of [undefined, "127.0.0.1", "localhost", "::1"]) {
      const config = loadConfig(HUB(hostname, false));
      expect(config.members).toHaveLength(1);
    }
  });

  test("a non-loopback hostname without admission is rejected with a clear message", () => {
    for (const hostname of ["0.0.0.0", "192.168.1.5", "mars.tailnet", "10.0.0.3"]) {
      let message = "";
      try {
        loadConfig(HUB(hostname, false));
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).toContain("not a loopback address");
      expect(message).toContain("admission");
    }
  });

  test("an explicit admission section (even open/none) unlocks a non-loopback bind", () => {
    const config = loadConfig(HUB("0.0.0.0", true));
    expect(config.hub?.hostname).toBe("0.0.0.0");
    expect(config.admission?.mode).toBe("open");
  });

  test("the check is exported and reusable: direct call on a hand-built config", () => {
    expect(() => validateHubAdmission({ members: [], hub: { hostname: "0.0.0.0" } })).toThrow(
      ConfigError,
    );
    expect(() =>
      validateHubAdmission({ members: [], hub: { hostname: "127.0.0.1" } }),
    ).not.toThrow();
  });
});

describe("X8 — the self-reported profile is information only", () => {
  test("GET /api/info parses version, hostname; GET /api/config/shell parses names", async () => {
    const machine = await startMachine({
      key: "192.168.1.20:4096",
      platform: "windows",
      password: "pw",
      version: "2.4.3",
      hostname: "BUILD-PC",
      shells: [
        { path: "C:\\Program Files\\PowerShell\\7\\pwsh.exe", name: "pwsh", acceptable: true },
        { name: "cmd", acceptable: false },
      ],
    });
    machines.push(machine);
    const info = await getServerInfo(machine.member);
    expect(info.version).toBe("2.4.3");
    expect(info.hostname).toBe("BUILD-PC");
    const shells = await listShells(machine.member);
    expect(shells.map((s) => s.name)).toEqual(["pwsh", "cmd"]);
  });
});

describe("X8 — cluster_servers and cluster_sessions show the declared platform and profile", () => {
  async function setup(): Promise<{ handlers: ToolHandlers; build: Machine; laptop: Machine }> {
    const build = await startMachine({
      key: "192.168.1.20:4096",
      platform: "windows",
      label: "build-server",
      password: "pw-build",
      hostname: "BUILD-PC",
      version: "2.4.3",
      sessions: [{ id: "ses_1", title: "worker-1" }],
    });
    const laptop = await startMachine({
      key: "192.168.1.21:4096",
      platform: "wsl",
      label: "laptop",
      password: "pw-laptop",
      hostname: "LAPTOP",
      version: "2.4.2",
      shells: [
        { name: "bash", acceptable: true },
        { name: "zsh", acceptable: true },
      ],
      sessions: [{ id: "ses_2", title: "reviewer" }],
    });
    machines.push(build, laptop);
    const registry = new Registry();
    for (const machine of [build, laptop]) {
      registry.update({
        member: machine.member,
        sessions: machine.fake.sessionsState(),
        active: [],
      });
    }
    const handlers = createToolHandlers({
      members: [build.member, laptop.member],
      port: new OpenCodeAdapter(
        new Map([
          [build.member.key, { url: build.fake.url, password: "pw-build" }],
          [laptop.member.key, { url: laptop.fake.url, password: "pw-laptop" }],
        ]),
      ),
      registry,
      limits: new RateLimiter({
        inbound: { max: 50, windowMs: 60_000 },
        perPair: { max: 50, windowMs: 60_000 },
      }),
    });
    return { handlers, build, laptop };
  }

  test("cluster_servers lists platform, hostname, version, and shells per machine", async () => {
    const { handlers } = await setup();
    const result = await handlers.cluster_servers({}, { sessionID: undefined });
    const text = result.content[0]?.text ?? "";
    expect(text).toContain("192.168.1.20:4096 (build-server)");
    expect(text).toContain("platform=windows hostname=BUILD-PC version=2.4.3");
    expect(text).toContain("shells=pwsh, powershell, cmd");
    expect(text).toContain("platform=wsl");
    expect(text).toContain("hostname=LAPTOP version=2.4.2");
    expect(text).toContain("shells=bash, zsh");
  });

  test("urls from /api/info are NEVER shown — not even a fragment of the tunnel address", async () => {
    const { handlers } = await setup();
    const result = await handlers.cluster_servers({}, { sessionID: undefined });
    const text = result.content[0]?.text ?? "";
    // the fake's default urls carry a tunnel address; none of it may leak
    expect(text).not.toContain("trycloudflare");
    expect(text).not.toContain("http");
    expect(text).not.toContain("url");
  });

  test("cluster_sessions shows platform= on every entry, next to agent and depth", async () => {
    const { handlers } = await setup();
    const result = await handlers.cluster_sessions({}, { sessionID: undefined });
    const text = result.content[0]?.text ?? "";
    expect(text).toContain(
      `${addressOf("192.168.1.20:4096", "worker-1", "ses_1")} platform=windows`,
    );
    expect(text).toContain(`${addressOf("192.168.1.21:4096", "reviewer", "ses_2")} platform=wsl`);
  });

  test("a member whose profile endpoints fail still lists, with the health line intact", async () => {
    // A server that serves /api/session but breaks /api/config/shell.
    const broken = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const url = new URL(request.url);
        if (url.pathname === "/api/session") {
          return new Response(JSON.stringify({ data: [{ id: "ses_x", title: "lonely" }] }), {
            headers: { "Content-Type": "application/json" },
          });
        }
        if (url.pathname === "/api/info") {
          return new Response(JSON.stringify({ version: "9.9.9", hostname: "weird" }), {
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response("shell endpoint exploded", { status: 500 });
      },
    });
    extraServers.push(broken);
    const member: Member = {
      key: "192.168.1.30:4096",
      url: `http://127.0.0.1:${broken.port}`,
      platform: "msys2",
      roots: ["C:\\repos"],
    };
    const registry = new Registry();
    registry.update({
      member,
      sessions: [
        { id: "ses_x", title: "lonely", location: { directory: "C:\\repos\\mars\\lonely" } },
      ],
      active: [],
    });
    const handlers = createToolHandlers({
      members: [member],
      port: new OpenCodeAdapter(
        new Map([[member.key, { url: `http://127.0.0.1:${broken.port}` }]]),
      ),
      registry,
      limits: new RateLimiter({
        inbound: { max: 50, windowMs: 60_000 },
        perPair: { max: 50, windowMs: 60_000 },
      }),
    });
    const result = await handlers.cluster_servers({}, { sessionID: undefined });
    const text = result.content[0]?.text ?? "";
    expect(text).toContain("192.168.1.30:4096 — ok"); // health intact
    expect(text).toContain("platform=msys2"); // declared platform wins
    expect(text).toContain("hostname=weird"); // whatever /api/info still served
    expect(text).toContain("profile unavailable"); // the broken shell endpoint degrades
    expect(text).toContain("500"); // and says why
  });
});

describe("X8b — the fake rejects unknown delivery values with HTTP 400", () => {
  test("delivery 'broadcast' and 'STEER' are rejected; steer, queue, and omitted pass", async () => {
    const machine = await startMachine({
      key: "192.168.1.20:4096",
      platform: "windows",
      password: "pw",
      sessions: [{ id: "ses_1", title: "worker-1" }],
    });
    machines.push(machine);

    for (const delivery of ["broadcast", "STEER", "queue ", null]) {
      let status: number | undefined = 0;
      try {
        await promptSession(machine.member, "ses_1", {
          text: "hi",
          delivery: delivery as never,
        });
      } catch (error) {
        status = (error as OpenCodeError).status;
      }
      expect(status).toBe(400);
    }

    // nothing was recorded as delivered for the rejected calls
    expect(machine.fake.messagesFor("ses_1")).toHaveLength(0);

    // the three valid forms deliver
    await promptSession(machine.member, "ses_1", { text: "a", delivery: "steer" });
    await promptSession(machine.member, "ses_1", { text: "b", delivery: "queue" });
    await promptSession(machine.member, "ses_1", { text: "c" });
    expect(machine.fake.messagesFor("ses_1")).toHaveLength(3);
  });
});
