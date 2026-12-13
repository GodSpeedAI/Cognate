import { describe, expect, test } from "bun:test";
import { governanceFromEnv, isWorldRef, SeaForgeAuthority } from "../src/index.ts";

const WORLD = `world:demo@sha256:${"a".repeat(64)}`;

describe("DomainForge canonical world-reference grammar", () => {
  const digest = "a".repeat(64);

  test("governed worlds accept canonical organizational names including dots, underscores and hyphens", () => {
    for (const name of ["godspeed.org", "godspeed_ai", "godspeed-ai", "a", "a".repeat(64)]) {
      const worldRef = `world:${name}@sha256:${digest}`;
      expect(isWorldRef(worldRef), name).toBe(true);
      const options = governanceFromEnv({
        COGNATE_GOVERNANCE: "sea-forge",
        COGNATE_SEA_FORGE_SOCKET: "/tmp/world.sock",
        COGNATE_WORLD_REF: worldRef,
      });
      expect(options.worldRef).toBe(worldRef);
    }
  });

  test("invalid or unpinned names fail closed under DomainForge's exact grammar", () => {
    for (const ref of [
      "world:org", "world:org@sha256:xyz",
      `world:0org@sha256:${digest}`,
      `world:Org@sha256:${digest}`,
      `world:org..finance@sha256:${digest}`,
      `world:org.-finance@sha256:${digest}`,
      `world:org_@sha256:${digest}`,
      `world:${"a".repeat(65)}@sha256:${digest}`,
    ]) expect(isWorldRef(ref), ref).toBe(false);
  });
});

describe("governanceFromEnv", () => {
  test("nothing set is off", () => {
    expect(governanceFromEnv({})).toEqual({ mode: "off" });
    expect(governanceFromEnv({ COGNATE_GOVERNANCE: "off" })).toEqual({ mode: "off" });
    expect(governanceFromEnv({ COGNATE_GOVERNANCE: "" })).toEqual({ mode: "off" });
  });

  test("sea-forge builds an authority, the pinned world, and the timeout enforcer", () => {
    const options = governanceFromEnv({ COGNATE_GOVERNANCE: "sea-forge", COGNATE_SEA_FORGE_SOCKET: "/tmp/x.sock", COGNATE_WORLD_REF: WORLD });
    expect(options.mode).toBe("sea-forge");
    expect(options.worldRef).toBe(WORLD);
    expect(options.authority).toBeInstanceOf(SeaForgeAuthority);
    expect(Object.keys(options.enforcers ?? {})).toEqual(["timeout_secs"]);
  });

  test("a wrong or incomplete environment throws instead of weakening", () => {
    const bad: Record<string, string>[] = [
      { COGNATE_GOVERNANCE: "shadow" },
      { COGNATE_GOVERNANCE: "sea-forge" },
      { COGNATE_GOVERNANCE: "sea-forge", COGNATE_SEA_FORGE_SOCKET: "/tmp/x.sock" },
      { COGNATE_GOVERNANCE: "sea-forge", COGNATE_SEA_FORGE_SOCKET: "/tmp/x.sock", COGNATE_WORLD_REF: "world:demo" },
      { COGNATE_GOVERNANCE: "sea-forge", COGNATE_WORLD_REF: WORLD },
      // settings that imply governance while the mode says otherwise are a misconfiguration, not "off"
      { COGNATE_SEA_FORGE_SOCKET: "/tmp/x.sock" },
      { COGNATE_GOVERNANCE: "off", COGNATE_WORLD_REF: WORLD },
    ];
    for (const env of bad) expect(() => governanceFromEnv(env), JSON.stringify(env)).toThrow();
  });
});

describe("governanceFromEnv: verified receipt relay", () => {
  const base = { COGNATE_GOVERNANCE: "sea-forge", COGNATE_SEA_FORGE_SOCKET: "/tmp/x.sock", COGNATE_WORLD_REF: WORLD };
  const relay = { COGNATE_SEA_FORGE_RECEIPT_RELAY: "/usr/bin/true" }; // any trusted, existing executable; the relay chain is checked at construction

  test("(b) exactly one of the two settings is a configuration error", () => {
    expect(() => governanceFromEnv({ ...base, ...relay })).toThrow(/COGNATE_SEA_FORGE_SERVER_UID/);
    expect(() => governanceFromEnv({ ...base, COGNATE_SEA_FORGE_SERVER_UID: "997" })).toThrow(/COGNATE_SEA_FORGE_RECEIPT_RELAY/);
  });

  test("both set configure the relay with a decimal uid", () => {
    expect(governanceFromEnv({ ...base, ...relay, COGNATE_SEA_FORGE_SERVER_UID: "997" }).authority).toBeInstanceOf(SeaForgeAuthority);
  });

  test("F4: an account name is not resolved (no `id` lookup through PATH); only a decimal uid is accepted", () => {
    for (const name of ["root", "godspeed-sea-forge", "no-such-account-zz9", "0"]) expect(() => governanceFromEnv({ ...base, ...relay, COGNATE_SEA_FORGE_SERVER_UID: name }), name).toThrow(/decimal uid/);
  });

  test("F9: pairing is by presence; an empty or whitespace value is a startup error", () => {
    for (const blank of ["", "   "]) {
      expect(() => governanceFromEnv({ ...base, ...relay, COGNATE_SEA_FORGE_SERVER_UID: blank }), `uid '${blank}'`).toThrow();
      expect(() => governanceFromEnv({ ...base, COGNATE_SEA_FORGE_RECEIPT_RELAY: blank, COGNATE_SEA_FORGE_SERVER_UID: "997" }), `relay '${blank}'`).toThrow();
      expect(() => governanceFromEnv({ ...base, COGNATE_SEA_FORGE_RECEIPT_RELAY: blank, COGNATE_SEA_FORGE_SERVER_UID: blank }), `both '${blank}'`).toThrow();
    }
  });

  test("a relative path, a bad uid, or an unresolvable account fails at startup", () => {
    expect(() => governanceFromEnv({ ...base, COGNATE_SEA_FORGE_RECEIPT_RELAY: "sea-forge", COGNATE_SEA_FORGE_SERVER_UID: "997" })).toThrow(/absolute/);
    expect(() => governanceFromEnv({ ...base, ...relay, COGNATE_SEA_FORGE_SERVER_UID: "-1" })).toThrow();
    expect(() => governanceFromEnv({ ...base, ...relay, COGNATE_SEA_FORGE_SERVER_UID: "1; id" })).toThrow();
  });

  test("R8: the pairing check applies in every governance mode", () => {
    for (const mode of [{}, { COGNATE_GOVERNANCE: "off" }, { COGNATE_GOVERNANCE: "" }]) {
      expect(() => governanceFromEnv({ ...mode, COGNATE_SEA_FORGE_RECEIPT_RELAY: "" }), JSON.stringify(mode)).toThrow();
      expect(() => governanceFromEnv({ ...mode, COGNATE_SEA_FORGE_SERVER_UID: "  " }), JSON.stringify(mode)).toThrow();
      expect(() => governanceFromEnv({ ...mode, COGNATE_SEA_FORGE_RECEIPT_RELAY: "", COGNATE_SEA_FORGE_SERVER_UID: "" }), JSON.stringify(mode)).toThrow();
      expect(() => governanceFromEnv({ ...mode, COGNATE_SEA_FORGE_RECEIPT_RELAY: "/x" }), JSON.stringify(mode)).toThrow();
    }
  });

  test("relay settings without governance are a misconfiguration", () => {
    expect(() => governanceFromEnv({ ...relay, COGNATE_SEA_FORGE_SERVER_UID: "997" })).toThrow();
  });
});
