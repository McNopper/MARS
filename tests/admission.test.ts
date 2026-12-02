import { describe, expect, test } from "bun:test";
import {
  admit,
  ipMatches,
  validateAdmissionPolicy,
  type AdmissionPolicy,
} from "../src/core/admission.ts";

const OPEN: AdmissionPolicy = { mode: "open", password: "none" };
const SHARED_SECRET: AdmissionPolicy = {
  mode: "open",
  password: "required",
  joinPassword: "join-secret",
};
const IDENTITY_ONLY: AdmissionPolicy = {
  mode: "allowlist",
  password: "none",
  allow: ["192.168.1.20", "10.0.0.0/24"],
};
const LOCKED: AdmissionPolicy = {
  mode: "allowlist",
  password: "required",
  joinPassword: "join-secret",
  allow: ["192.168.1.20", "10.0.0.0/24"],
};

describe("the 2×2 admission matrix ", () => {
  test("open + no password: any server is admitted", () => {
    for (const ip of ["192.168.1.20", "192.168.1.99", "10.0.0.66"]) {
      const decision = admit(OPEN, { ip });
      expect(decision.allowed).toBe(true);
    }
  });

  test("open + join password: only the right token is admitted (shared-secret cell)", () => {
    expect(admit(SHARED_SECRET, { ip: "192.168.1.20", token: "join-secret" }).allowed).toBe(true);
    expect(admit(SHARED_SECRET, { ip: "192.168.1.99", token: "join-secret" }).allowed).toBe(true);
    expect(admit(SHARED_SECRET, { ip: "192.168.1.20" }).allowed).toBe(false); // missing token
    const wrong = admit(SHARED_SECRET, { ip: "192.168.1.20", token: "wrong" });
    expect(wrong.allowed).toBe(false);
    expect(wrong.reason).toContain("wrong");
  });

  test("allowlist + no password: only listed servers are admitted (identity-only cell)", () => {
    expect(admit(IDENTITY_ONLY, { ip: "192.168.1.20" }).allowed).toBe(true);
    expect(admit(IDENTITY_ONLY, { ip: "10.0.0.66" }).allowed).toBe(true); // inside 10.0.0.0/24
    const unlisted = admit(IDENTITY_ONLY, { ip: "192.168.1.21" });
    expect(unlisted.allowed).toBe(false);
    expect(unlisted.reason).toContain("not allowlisted");
  });

  test("allowlist + join password: the locked cell needs BOTH axes", () => {
    expect(admit(LOCKED, { ip: "192.168.1.20", token: "join-secret" }).allowed).toBe(true);
    // listed but no token
    expect(admit(LOCKED, { ip: "192.168.1.20" }).allowed).toBe(false);
    // token but not listed
    expect(admit(LOCKED, { ip: "192.168.1.21", token: "join-secret" }).allowed).toBe(false);
    // listed, wrong token
    expect(admit(LOCKED, { ip: "10.0.0.5", token: "nope" }).allowed).toBe(false);
  });
});

describe("ignore always beats allow ", () => {
  const policy: AdmissionPolicy = {
    mode: "allowlist",
    password: "none",
    allow: ["192.168.1.20", "10.0.0.0/24"],
    ignore: ["10.0.0.66"],
  };
  test("an ignore entry denies even when allow lists the range", () => {
    const decision = admit(policy, { ip: "10.0.0.66" });
    expect(decision.allowed).toBe(false);
    expect(decision.reason).toContain("ignore");
  });

  test("ignore denies in open mode too", () => {
    const openIgnored: AdmissionPolicy = { ...OPEN, ignore: ["192.168.1.20"] };
    expect(admit(openIgnored, { ip: "192.168.1.20" }).allowed).toBe(false);
    expect(admit(openIgnored, { ip: "192.168.1.21" }).allowed).toBe(true);
  });

  test("a CIDR ignore range overrides the allow list", () => {
    const cidrIgnore: AdmissionPolicy = {
      mode: "allowlist",
      password: "none",
      allow: ["10.0.0.0/24"],
      ignore: ["10.0.0.128/25"],
    };
    expect(admit(cidrIgnore, { ip: "10.0.0.5" }).allowed).toBe(true);
    expect(admit(cidrIgnore, { ip: "10.0.0.200" }).allowed).toBe(false);
  });
});

describe("CIDR matching ", () => {
  test("exact IP, /32, /24 and /0 behave as ranges", () => {
    expect(ipMatches("192.168.1.20", "192.168.1.20")).toBe(true);
    expect(ipMatches("192.168.1.20/32", "192.168.1.20")).toBe(true);
    expect(ipMatches("192.168.1.20/32", "192.168.1.21")).toBe(false);
    expect(ipMatches("10.0.0.0/24", "10.0.0.255")).toBe(true);
    expect(ipMatches("10.0.0.0/24", "10.0.1.0")).toBe(false);
    expect(ipMatches("0.0.0.0/0", "203.0.113.9")).toBe(true);
  });

  test("boundary addresses at the range edge", () => {
    expect(ipMatches("10.0.0.128/25", "10.0.0.127")).toBe(false);
    expect(ipMatches("10.0.0.128/25", "10.0.0.128")).toBe(true);
  });
});

describe("per-member tokens ", () => {
  const policy: AdmissionPolicy = {
    mode: "allowlist",
    password: "none",
    allow: [
      { ip: "192.168.1.20", token: "tok-build" },
      { ip: "192.168.1.20", token: "tok-build-2" },
      "192.168.1.30",
    ],
  };

  test("a request from that IP without the matching token is denied", () => {
    const missing = admit(policy, { ip: "192.168.1.20" });
    expect(missing.allowed).toBe(false);
    expect(missing.reason).toContain("per-member token");
    const wrong = admit(policy, { ip: "192.168.1.20", token: "nope" });
    expect(wrong.allowed).toBe(false);
  });

  test("with it, admitted — either of the IP's tokens works", () => {
    expect(admit(policy, { ip: "192.168.1.20", token: "tok-build" }).allowed).toBe(true);
    expect(admit(policy, { ip: "192.168.1.20", token: "tok-build-2" }).allowed).toBe(true);
  });

  test("an untokened allow entry for another IP stays identity-only", () => {
    expect(admit(policy, { ip: "192.168.1.30" }).allowed).toBe(true);
    expect(admit(policy, { ip: "192.168.1.30", token: "whatever" }).allowed).toBe(true);
  });

  test("the global join password also satisfies a tokened entry", () => {
    const withJoin: AdmissionPolicy = {
      mode: "allowlist",
      password: "required",
      joinPassword: "join-secret",
      allow: [{ ip: "192.168.1.20", token: "tok-build" }],
    };
    expect(admit(withJoin, { ip: "192.168.1.20", token: "join-secret" }).allowed).toBe(true);
    expect(admit(withJoin, { ip: "192.168.1.20", token: "tok-build" }).allowed).toBe(true);
  });

  test("per-member tokens ride on allow entries, so open mode does not consult them", () => {
    const open: AdmissionPolicy = {
      mode: "open",
      password: "none",
      allow: [{ ip: "1.2.3.4", token: "x" }],
    };
    expect(admit(open, { ip: "5.6.7.8" }).allowed).toBe(true);
  });
});

describe("fail-closed and configuration errors ", () => {
  test("a request without a source IP is never admitted", () => {
    expect(admit(OPEN, {}).allowed).toBe(false);
    expect(admit(OPEN, { ip: "" }).allowed).toBe(false);
  });

  test("unknown mode or password value is a configuration error", () => {
    expect(() => admit({ ...OPEN, mode: "magic" as never }, { ip: "1.2.3.4" })).toThrow();
    expect(() => admit({ ...OPEN, password: "maybe" as never }, { ip: "1.2.3.4" })).toThrow();
    expect(() => validateAdmissionPolicy({ ...OPEN, mode: "magic" as never })).toThrow();
  });

  test("password required without a joinPassword is a configuration error", () => {
    expect(() => validateAdmissionPolicy({ mode: "open", password: "required" })).toThrow();
  });

  test("malformed allow/ignore patterns are configuration errors", () => {
    expect(() =>
      validateAdmissionPolicy({ mode: "allowlist", password: "none", allow: ["192.168.1.999"] }),
    ).toThrow();
    expect(() =>
      validateAdmissionPolicy({ mode: "allowlist", password: "none", allow: ["10.0.0.0/33"] }),
    ).toThrow();
    expect(() =>
      validateAdmissionPolicy({ mode: "allowlist", password: "none", ignore: ["not-an-ip"] }),
    ).toThrow();
    expect(() =>
      validateAdmissionPolicy({
        mode: "allowlist",
        password: "none",
        allow: [{ ip: "1.2.3.4", token: "" }],
      }),
    ).toThrow();
  });

  test("admit is pure: the same call answers the same way", () => {
    const a = admit(IDENTITY_ONLY, { ip: "192.168.1.20" });
    const b = admit(IDENTITY_ONLY, { ip: "192.168.1.20" });
    expect(a.allowed).toBe(b.allowed);
    expect(a.reason).toBe(b.reason);
  });
});
