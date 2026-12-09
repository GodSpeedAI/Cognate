import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { loadReleaseTargets, PUBLIC_NPM_REGISTRY, verifySdkPublication } from "../scripts/verify-sdk-publication.mjs";

const version = "0.5.0";
const head = "a".repeat(40);
const response = (metadata, status = 200) => new Response(JSON.stringify(metadata), {
  status,
  headers: { "content-type": "application/json" },
});
// What a real registry returns for a published tarball; the gate now requires it.
// Encode a scoped name the way the registry URL does: one "@scope%2fname", not a blanket replace.
const encodedName = (name) => (name.startsWith("@") ? `${name.slice(0, name.indexOf("/"))}%2f${name.slice(name.indexOf("/") + 1)}` : name);
const integrity = `sha512-${"A".repeat(86)}==`;
const meta = (fields) => ({ ...fields, dist: { integrity } });
const entries = (count = 45) => Array.from({ length: count }, (_, index) => ({ name: `@godspeedai/release-test-${index}` }));

// Partial publication: one package of the closure never appears, or appears without usable integrity metadata, or at
// the wrong source revision. A release must never be reported complete in any of those states — this is the exact
// failure that left 0.13.0 on the registry with an unreleased-looking closure.
test("an incomplete dependency closure fails the gate and names the missing package", async () => {
  const packages = entries(3);
  const absent = packages[1].name;
  // A clock that advances past the retry window after the first pass, so the gate settles instead of retrying forever.
  let clock = 0;
  const error = await verifySdkPublication({
    packages, version, head, now: () => (clock += 10), sleep: async () => {}, retryWindowMs: 1, initialRetryDelayMs: 1,
    async fetchImpl(url) {
      if (url.includes(encodedName(absent))) return response({}, 404);
      const target = packages.find((item) => url.endsWith(`${encodedName(item.name)}/${version}`));
      return response(meta({ name: target?.name, version, gitHead: head }));
    },
  }).catch((failure) => failure);
  expect(error).toBeInstanceOf(Error);
  expect(error.message).toContain(absent);
});

test("a package published without tarball integrity metadata is not a complete release", async () => {
  const packages = entries(2);
  const error = await verifySdkPublication({
    packages, version, head,
    async fetchImpl(url) {
      const target = packages.find((item) => url.endsWith(`${encodedName(item.name)}/${version}`));
      const bare = { name: target?.name, version, gitHead: head };
      // The version endpoint answers, so "the package exists" is true — but it cannot be installed reproducibly.
      return response(target?.name === packages[1].name ? bare : meta(bare));
    },
  }).catch((failure) => failure);
  expect(error).toBeInstanceOf(Error);
  expect(error.message).toContain("integrity");
});

test("a package published from a different source revision is not a complete release", async () => {
  const packages = entries(2);
  const otherHead = "b".repeat(40);
  const error = await verifySdkPublication({
    packages, version, head,
    async fetchImpl(url) {
      const target = packages.find((item) => url.endsWith(`${encodedName(item.name)}/${version}`));
      return response(meta({ name: target?.name, version, gitHead: target?.name === packages[0].name ? otherHead : head }));
    },
  }).catch((failure) => failure);
  expect(error).toBeInstanceOf(Error);
  expect(error.message).toContain("gitHead");
});

test("public npm receipts verify all 45 packages with no more than five in flight", async () => {
  let active = 0;
  let peak = 0;
  const seen = [];
  const receipt = await verifySdkPublication({
    packages: entries(), version, head,
    async fetchImpl(url) {
      active++;
      peak = Math.max(peak, active);
      seen.push(url);
      await new Promise((resolve) => setTimeout(resolve, 1));
      active--;
      const expected = entries().find((item) => url.endsWith(`${encodedName(item.name)}/${version}`));
      return response(meta({ name: expected?.name, version, gitHead: head }));
    },
  });
  expect(receipt).toMatchObject({ registry: PUBLIC_NPM_REGISTRY, version, gitHead: head, verifiedCount: 45 });
  expect(receipt.packages).toHaveLength(45);
  expect(new Set(seen).size).toBe(45);
  expect(peak).toBeLessThanOrEqual(5);
  expect(peak).toBe(5);
});

test("temporary registry 404 retries and accepts the exact version once visible", async () => {
  let now = 0;
  let attempts = 0;
  const receipt = await verifySdkPublication({
    packages: [{ name: "@godspeedai/late-visible" }], version, head,
    now: () => now,
    sleep: async (ms) => { now += ms; },
    retryWindowMs: 100,
    initialRetryDelayMs: 10,
    maxRetryDelayMs: 20,
    async fetchImpl() {
      attempts++;
      return attempts === 1 ? response({}, 404) : response(meta({ name: "@godspeedai/late-visible", version, gitHead: head }));
    },
  });
  expect(attempts).toBe(2);
  expect(receipt.packages[0]).toEqual({ name: "@godspeedai/late-visible", version, gitHead: head, integrity });
});

test("temporary registry request timeout retries before accepting the exact receipt", async () => {
  let attempts = 0;
  const receipt = await verifySdkPublication({
    packages: [{ name: "@godspeedai/retry-after-timeout" }], version, head,
    now: (() => { let value = 0; return () => value++; })(),
    sleep: async () => {},
    async fetchImpl() {
      attempts++;
      return attempts === 1 ? response({}, 408) : response(meta({ name: "@godspeedai/retry-after-timeout", version, gitHead: head }));
    },
  });
  expect(attempts).toBe(2);
  expect(receipt.packages[0]).toEqual({ name: "@godspeedai/retry-after-timeout", version, gitHead: head, integrity });
});

test("public receipt requests omit credentials and reject registry redirects", async () => {
  let requestOptions;
  const receipt = await verifySdkPublication({
    packages: [{ name: "@godspeedai/no-redirect" }], version, head,
    async fetchImpl(_url, options) {
      requestOptions = options;
      return response(meta({ name: "@godspeedai/no-redirect", version, gitHead: head }));
    },
  });
  expect(receipt.verifiedCount).toBe(1);
  expect(requestOptions.redirect).toBe("error");
  expect(requestOptions.credentials).toBe("omit");
  expect(requestOptions.headers).not.toHaveProperty("authorization");
});

test("a missing version fails at the bounded retry deadline", async () => {
  let now = 0;
  let attempts = 0;
  await expect(verifySdkPublication({
    packages: [{ name: "@godspeedai/not-published" }], version, head,
    now: () => now,
    sleep: async (ms) => { now += ms; },
    retryWindowMs: 35,
    initialRetryDelayMs: 10,
    maxRetryDelayMs: 10,
    async fetchImpl() { attempts++; return response({}, 404); },
  })).rejects.toThrow("did not become verifiable before the retry deadline");
  expect(now).toBe(35);
  expect(attempts).toBe(4);
});

test("permanently missing first-wave packages do not starve later registry checks", async () => {
  let now = 0;
  const checked = new Set();
  await expect(verifySdkPublication({
    packages: entries(), version, head,
    now: () => now,
    sleep: async (ms) => { now += ms; },
    retryWindowMs: 35,
    initialRetryDelayMs: 10,
    maxRetryDelayMs: 10,
    async fetchImpl(url) {
      const target = entries().find((item) => url.endsWith(`${encodedName(item.name)}/${version}`));
      checked.add(target?.name);
      if (Number(target?.name?.split("-").at(-1)) < 5) return response({}, 404);
      return response(meta({ name: target?.name, version, gitHead: head }));
    },
  })).rejects.toThrow("Public npm verification failed for 5/45 package(s)");
  expect(checked.size).toBe(45);
  expect(now).toBe(35);
});

test("wrong version, wrong gitHead and malformed registry metadata fail closed", async () => {
  const packageName = "@godspeedai/wrong-receipt";
  await expect(verifySdkPublication({
    packages: [{ name: packageName }], version, head,
    async fetchImpl() { return response(meta({ name: packageName, version: "0.4.0", gitHead: head })); },
  })).rejects.toThrow("different package name or version");
  await expect(verifySdkPublication({
    packages: [{ name: packageName }], version, head,
    async fetchImpl() { return response({ name: packageName, version, gitHead: "b".repeat(40) }); },
  })).rejects.toThrow("gitHead did not match");
  await expect(verifySdkPublication({
    packages: [{ name: packageName }], version, head,
    async fetchImpl() { return new Response("not json", { status: 200 }); },
  })).rejects.toThrow("malformed package metadata");
});

test("release target loading derives the complete linked package set and exact version", async () => {
  const root = fileURLToPath(new URL("../", import.meta.url));
  const targets = await loadReleaseTargets(root);
  // The expected size comes from the config, not a literal: a hard-coded count is a hand-kept inventory that goes
  // stale the moment a package is added, which is the defect this gate exists to prevent.
  const config = JSON.parse(await readFile(new URL("../release-please-config.json", import.meta.url), "utf8"));
  const expected = Object.keys(config.packages).length;
  expect(targets.version).toMatch(/^\d+\.\d+\.\d+/);
  expect(targets.packages).toHaveLength(expected);
  expect(new Set(targets.packages.map((item) => item.name)).size).toBe(expected);
});

test("release-created workflow runs the publication gate and fails when publishing was disabled", async () => {
  const workflow = parse(await readFile(new URL("../.github/workflows/release.yml", import.meta.url), "utf8"));
  const job = workflow.jobs["verify-publication"];
  expect(job.if).toContain("always()");
  expect(job.if).toContain("needs.release-please.outputs.cognate_release_created == 'true'");

  const steps = job.steps;
  expect(steps[0]?.name).toMatch(/publication.*gate/i);
  expect(steps[1]?.uses).toBe("actions/checkout@v4");
  const gate = steps[0];
  const invokeGate = (ready, publishResult) => spawnSync("bash", ["-c", gate.run], {
    encoding: "utf8",
    env: { ...process.env, NPM_TRUSTED_PUBLISHING_READY: ready, NPM_PUBLISH_RESULT: publishResult },
  });

  expect(invokeGate("false", "skipped").status).not.toBe(0);
  expect(invokeGate("true", "failure").status).not.toBe(0);
  expect(invokeGate("true", "success").status).toBe(0);
});

// The release is consumable only if a clean install resolves the whole closure at the released version. These model
// resolution without a network: the installer returns what a registry would have produced.
import { closureMismatches, verifyClosureInstall } from "../scripts/verify-closure-install.mjs";

test("a clean install that resolves the whole closure passes", async () => {
  const packages = entries(3);
  const result = await verifyClosureInstall({
    packages, version,
    installer: async () => Object.fromEntries(packages.map((target) => [target.name, version])),
  });
  expect(result).toMatchObject({ version, installedCount: 3 });
});

test("a clean install missing one package of the closure is not a consumable release", async () => {
  const packages = entries(3);
  const installed = Object.fromEntries(packages.slice(1).map((target) => [target.name, version]));
  // A single attempt models the window closing: a genuinely absent artifact must fail, and the retry must not make the
  // gate hang or pass.
  const error = await verifyClosureInstall({
    packages, version, attempts: 1, waitMs: 0,
    installer: async () => installed,
  }).catch((failure) => failure);
  expect(error).toBeInstanceOf(Error);
  expect(error.message).toContain(packages[0].name);
  expect(error.message).toContain("not installed");
});

test("a clean install that resolves a different version is not a consumable release", async () => {
  const packages = entries(2);
  const installed = { [packages[0].name]: version, [packages[1].name]: "0.4.9" };
  expect(closureMismatches(packages, version, installed)).toEqual([`${packages[1].name}: installed 0.4.9 (expected ${version})`]);
});

test("a package that propagates after the first attempt does not fail the release", async () => {
  // npm answers 404 for a just-published tarball for a while. The gate must wait that out rather than report an
  // incomplete release, or it becomes noise nobody reads.
  const packages = entries(2);
  let attempt = 0;
  const result = await verifyClosureInstall({
    packages, version, attempts: 3, waitMs: 0, sleeper: async () => {},
    installer: async () => {
      attempt += 1;
      const visible = attempt === 1 ? packages.slice(1) : packages;
      return Object.fromEntries(visible.map((target) => [target.name, version]));
    },
  });
  expect(result).toMatchObject({ version, attempts: 2 });
});

// The gate must survive the propagation window in the ONE case that actually bit a release: `npm install` failing
// outright with ETARGET while a just-published tarball is still propagating. A throw used to escape the retry loop and
// end the run on attempt one, which is the fail-on-propagation behaviour the retry exists to prevent.
test("an install that fails during propagation is retried, not treated as an incomplete release", async () => {
  const packages = [{ name: "@godspeedai/one", version: "1.0.0" }];
  let calls = 0;
  const result = await verifyClosureInstall({
    packages,
    version: "1.0.0",
    attempts: 3,
    waitMs: 0,
    sleeper: async () => {},
    installer: async () => {
      calls += 1;
      if (calls === 1) {
        const error = new Error("Command failed: npm install");
        error.stderr = "npm error notarget No matching version found for @godspeedai/one@1.0.0";
        throw error;
      }
      return { "@godspeedai/one": "1.0.0" };
    },
  });
  expect(result.attempts).toBe(2);
  expect(calls).toBe(2);
});

test("an install that keeps failing still fails, and says why", async () => {
  const packages = [{ name: "@godspeedai/one", version: "1.0.0" }];
  await expect(verifyClosureInstall({
    packages,
    version: "1.0.0",
    attempts: 2,
    waitMs: 0,
    sleeper: async () => {},
    installer: async () => {
      const error = new Error("Command failed: npm install");
      error.stderr = "npm error notarget No matching version found for @godspeedai/one@1.0.0";
      throw error;
    },
  })).rejects.toThrow(/notarget/);
});
