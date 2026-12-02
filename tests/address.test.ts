import { describe, expect, test } from "bun:test";
import {
  formatAddress,
  formatServerKey,
  parseAddress,
  parseServerKey,
} from "../src/core/address.ts";

describe("parseAddress — acceptance cases ", () => {
  test("canonical form parses into ip, port, name", () => {
    // Acceptance: parseAddress("192.168.1.20:4096/worker-1") returns
    // { ip: "192.168.1.20", port: 4096, name: "worker-1" }
    expect(parseAddress("192.168.1.20:4096/worker-1")).toEqual({
      ip: "192.168.1.20",
      port: 4096,
      name: "worker-1",
    });
  });

  test("the name is everything after the first slash, within the name grammar", () => {
    expect(parseAddress("10.0.0.5:4096/mslug-champion-lane-7f3a")).toEqual({
      ip: "10.0.0.5",
      port: 4096,
      name: "mslug-champion-lane-7f3a",
    });
  });

  test("invalid inputs yield null", () => {
    const invalid: Array<[string, string]> = [
      ["1.2.3.4/worker-1", "missing port"],
      ["1.2.3.4:/worker-1", "empty port"],
      ["1.2.3.4:0/worker-1", "port below 1"],
      ["1.2.3.4:65536/worker-1", "port above 65535"],
      ["1.2.3.4:99999/worker-1", "port far above range"],
      ["1.2.3.4:4096/", "empty name"],
      ["1.2.3.4:4096", "missing slash"],
      ["/worker-1", "empty host part"],
      ["1.2.3.4:40x/worker-1", "non-numeric port"],
      ["1.2.3.4: 4096/worker-1", "space in port"],
      ["1.2.3.4:04096/worker-1", "leading-zero port breaks exact round-trip"],
      [":4096/worker-1", "empty ip"],
      ["a:b:c:4096/worker-1", "colon in ip would break the key format"],
      ["1.2.3.4:4096/my worker", "space in a name"],
      ["1.2.3.4:4096/worker (fork #1)", "the fork title that motivated the name grammar"],
      ["1.2.3.4:4096/Worker-1", "upper-case letter in a name"],
      ["1.2.3.4:4096/worker_1", "underscore in a name"],
      ["1.2.3.4:4096/worker/phase-2", "slash in a name"],
      ["1.2.3.4:4096/名前", "non-ASCII name"],
    ];
    for (const [input, _why] of invalid) {
      expect(parseAddress(input)).toBeNull();
    }
  });

  test("port boundaries 1 and 65535 are valid", () => {
    expect(parseAddress("1.2.3.4:1/x")).toEqual({ ip: "1.2.3.4", port: 1, name: "x" });
    expect(parseAddress("1.2.3.4:65535/x")).toEqual({ ip: "1.2.3.4", port: 65535, name: "x" });
  });
});

describe("formatAddress round-trips ", () => {
  test("every valid input survives parse → format → parse", () => {
    const valid = [
      "192.168.1.20:4096/worker-1",
      "127.0.0.1:9377/hub",
      "10.0.0.5:80/mslug-champion-lane-7f3a",
      "172.16.0.9:65535/session-e4a3",
      "1.2.3.4:1/x",
    ];
    for (const input of valid) {
      const parsed = parseAddress(input);
      expect(parsed).toBeDefined();
      const again = parseAddress(formatAddress(parsed as NonNullable<typeof parsed>));
      expect(again).toEqual(parsed);
      expect(formatAddress(parsed as NonNullable<typeof parsed>)).toBe(input);
    }
  });
});

describe("parseServerKey (member keys, docs/DESIGN.md §7)", () => {
  test("IP:PORT parses", () => {
    expect(parseServerKey("192.168.1.20:4096")).toEqual({ ip: "192.168.1.20", port: 4096 });
  });

  test("invalid server keys yield null", () => {
    for (const input of ["192.168.1.20", "192.168.1.20:", ":4096", "192.168.1.20:0", "x:y"]) {
      expect(parseServerKey(input)).toBeNull();
    }
  });

  test("formatServerKey round-trips", () => {
    expect(formatServerKey({ ip: "192.168.1.20", port: 4096 })).toBe("192.168.1.20:4096");
  });
});
