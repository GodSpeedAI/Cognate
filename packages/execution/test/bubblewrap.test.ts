import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmod, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PathEscapeError } from "../src/types.ts";
import type { ContainmentShowing } from "../src/types.ts";
import { bubblewrapExecutionWorld } from "../src/bubblewrap.ts";

const runtimeRoots = ["/usr/bin", "/usr/lib", "/lib", "/lib64"];
const runOsTests = process.env.COGNATE_BWRAP_TESTS === "1";
type BubblewrapTestAttestation = {
  readonly executablePath: string;
  readonly provenance: {
    readonly operatorVerified: true;
    readonly binarySha256: string;
    readonly version: string;
    readonly source: string;
    readonly patchedCve202687766: true;
  };
};

async function readOsAttestation(): Promise<BubblewrapTestAttestation | undefined> {
  if (!runOsTests) return undefined;
  const raw = process.env.COGNATE_BWRAP_TEST_ATTESTATION;
  if (!raw) {
    throw new Error("COGNATE_BWRAP_TESTS=1 requires COGNATE_BWRAP_TEST_ATTESTATION to name a host-owned JSON file with reviewed executable provenance; installed versions are not trusted automatically");
  }
  let value: unknown;
  try {
    value = JSON.parse(await readFile(raw, "utf8"));
  } catch {
    throw new Error("COGNATE_BWRAP_TEST_ATTESTATION must name a readable file containing valid JSON");
  }
  if (!value || typeof value !== "object") throw new Error("COGNATE_BWRAP_TEST_ATTESTATION must be a JSON object");
  const candidate = value as Partial<BubblewrapTestAttestation>;
  const proof = candidate.provenance;
  if (typeof candidate.executablePath !== "string" || candidate.executablePath.trim().length === 0 ||
      !proof || proof.operatorVerified !== true || proof.patchedCve202687766 !== true ||
      !/^[a-f0-9]{64}$/.test(proof.binarySha256) || typeof proof.version !== "string" || proof.version.trim().length === 0 ||
      typeof proof.source !== "string" || proof.source.trim().length === 0) {
    throw new Error("COGNATE_BWRAP_TEST_ATTESTATION must include executablePath and reviewed provenance (operatorVerified, patchedCve202687766, binarySha256, version, source)");
  }
  return candidate as BubblewrapTestAttestation;
}

const osAttestation = await readOsAttestation();
// Unit-only placeholder: these tests fail on invalid configuration before resolving or launching
// this executable. It is not evidence of a patched binary and must never enter an OS test fixture.
const unitOnlyProvenance = {
  operatorVerified: true as const,
  binarySha256: "a".repeat(64),
  version: "unit-only-placeholder",
  source: "non-OS invalid-configuration test only",
  patchedCve202687766: true as const,
};
const osWorldOptions = (workspaceRoot: string, worldId = "bwrap-os-test") => {
  if (!osAttestation) throw new Error("OS bubblewrap tests require COGNATE_BWRAP_TEST_ATTESTATION");
  return {
    worldId,
    workspaceRoot,
    executablePath: osAttestation.executablePath,
    provenance: osAttestation.provenance,
    runtimeRoots,
  };
};

describe("bubblewrap execution-world contract", () => {
  const roots: string[] = [];
  afterEach(async () => {
    for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
  });
  const world = async () => {
    const root = await mkdtemp(join(tmpdir(), "cognate-bwrap-"));
    roots.push(root);
    return {
      root,
      provider: await bubblewrapExecutionWorld(osWorldOptions(root, "bwrap-test")),
    };
  };

  test("requires operator-verified executable provenance", async () => {
    const root = await mkdtemp(join(tmpdir(), "cognate-bwrap-"));
    roots.push(root);
    await expect(bubblewrapExecutionWorld({
      workspaceRoot: root,
      executablePath: "/nonexistent/unit-only-bubblewrap",
      provenance: { ...unitOnlyProvenance, operatorVerified: false },
      runtimeRoots,
    } as never)).rejects.toThrow(/operator-verified/);
  });

  test("requires explicit runtime roots and rejects host-root mounts", async () => {
    const root = await mkdtemp(join(tmpdir(), "cognate-bwrap-"));
    roots.push(root);
    await expect(bubblewrapExecutionWorld({
      workspaceRoot: root,
      executablePath: "/nonexistent/unit-only-bubblewrap",
      provenance: unitOnlyProvenance,
      runtimeRoots: ["/"],
    })).rejects.toThrow(/runtime root/);
  });

  test("rejects a runtime root that overlaps the writable workspace", async () => {
    await expect(bubblewrapExecutionWorld({
      workspaceRoot: "/usr/lib",
      executablePath: "/usr/bin/true",
      provenance: unitOnlyProvenance,
      runtimeRoots: ["/usr/lib"],
    })).rejects.toThrow("Runtime root and writable workspace must not overlap");
  });

  test("rejects a launcher inside the writable workspace before executing it", async () => {
    const root = await mkdtemp(join(tmpdir(), "cognate-bwrap-"));
    roots.push(root);
    const marker = join(tmpdir(), `cognate-bwrap-launched-${crypto.randomUUID()}`);
    const launcher = join(root, "bwrap");
    const contents = `#!/bin/sh\nprintf launched > '${marker}'\nexit 1\n`;
    await writeFile(launcher, contents);
    await chmod(launcher, 0o755);
    const binarySha256 = createHash("sha256").update(contents).digest("hex");
    await expect(bubblewrapExecutionWorld({
      workspaceRoot: root,
      executablePath: launcher,
      provenance: { ...unitOnlyProvenance, binarySha256 },
      runtimeRoots,
    })).rejects.toThrow("launcher must be outside the writable workspace");
    await expect(readFile(marker, "utf8")).rejects.toThrow();
  });

  test("rejects a Bun runtime file inside the writable workspace", async () => {
    const root = await mkdtemp(join(tmpdir(), "cognate-bwrap-"));
    roots.push(root);
    const bunExecutable = join(root, "bun");
    await writeFile(bunExecutable, "unit placeholder");
    await expect(bubblewrapExecutionWorld({
      workspaceRoot: root,
      executablePath: "/usr/bin/true",
      provenance: unitOnlyProvenance,
      runtimeRoots,
      bunExecutable,
    })).rejects.toThrow("Bun executable must be outside the writable workspace");
  });

  test.skipIf(!runOsTests)("filesystem rejects symlink traversal outside the workspace", async () => {
    const { root, provider } = await world();
    const outside = await mkdtemp(join(tmpdir(), "cognate-bwrap-outside-"));
    roots.push(outside);
    await writeFile(join(outside, "secret.txt"), "host secret");
    await symlink(outside, join(root, "escape"));
    expect(() => provider.fileSystem.resolve(root, "escape/secret.txt")).toThrow(PathEscapeError);
    await expect(provider.fileSystem.readText(join(root, "escape/secret.txt"))).rejects.toThrow(PathEscapeError);
  });

  test.skipIf(!runOsTests)("filesystem writes only through workspace-contained paths", async () => {
    const { root, provider } = await world();
    const outside = await mkdtemp(join(tmpdir(), "cognate-bwrap-outside-"));
    roots.push(outside);
    const target = join(outside, "sentinel.txt");
    await writeFile(target, "untouched");
    await symlink(target, join(root, "escape.txt"));
    await expect(provider.fileSystem.writeText(join(root, "escape.txt"), "changed")).rejects.toThrow(PathEscapeError);
    expect(await readFile(target, "utf8")).toBe("untouched");
    const allowed=provider.fileSystem.resolve(root,"normal.txt");
    await provider.fileSystem.writeText(allowed,"native filesystem receipt");
    expect(await provider.fileSystem.readText(allowed)).toBe("native filesystem receipt");
    expect((await provider.fileSystem.stat(allowed))?.kind).toBe("file");
    expect((await provider.fileSystem.list(root)).some(entry=>entry.name==="normal.txt")).toBe(true);
  });
});

describe("bubblewrap OS containment (explicit privileged integration gate)", () => {
  test.skipIf(!runOsTests)("runs argv inside workspace-only writable namespace with no inherited env or host home", async () => {
    const root = await mkdtemp(join(tmpdir(), "cognate-bwrap-os-"));
    try {
      const provider = await bubblewrapExecutionWorld(osWorldOptions(root));
      await expect(provider.process.exec({argv:["/usr/bin/true"],cwd:root,env:{COGNATE_SECRET:"must-not-cross"}})).rejects.toThrow("not allowed");
      const result = await provider.process.exec({
        argv: ["/usr/bin/bash", "-lc", "printf '%s|%s' \"${COGNATE_SECRET-unset}\" \"$(pwd)\"; touch /workspace/wrote.txt; test ! -r /tmp/host-only-secret"],
        cwd: root,
      });
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe("unset|/workspace");
      expect(await Bun.file(join(root, "wrote.txt")).exists()).toBe(true);
      await provider.dispose();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test.skipIf(!runOsTests)("denies networking and prevents workspace symlinks from writing outside", async () => {
    const root = await mkdtemp(join(tmpdir(), "cognate-bwrap-os-"));
    const outside = await mkdtemp(join(tmpdir(), "cognate-bwrap-outside-"));
    try {
      const sentinel = join(outside, "sentinel");
      await writeFile(sentinel, "unchanged");
      await symlink(sentinel, join(root, "escape"));
      const provider = await bubblewrapExecutionWorld(osWorldOptions(root));
      const write = await provider.process.exec({ argv: ["/usr/bin/touch", "/workspace/escape"], cwd: root });
      expect(write.exitCode).not.toBe(0);
      expect(await readFile(sentinel, "utf8")).toBe("unchanged");
      const host=Bun.serve({hostname:"127.0.0.1",port:0,fetch:()=>new Response("host listener")});
      try{
        expect(await (await fetch(`http://127.0.0.1:${host.port}`)).text()).toBe("host listener");
        const network = await provider.process.exec({ argv: ["/usr/bin/bash", "-c", `echo > /dev/tcp/127.0.0.1/${host.port}`], cwd: root, timeoutMs: 1_000 });
        expect(network.exitCode).not.toBe(0);
      }finally{host.stop(true);}
      await provider.dispose();
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(outside, { recursive: true, force: true });
    }
  });

  test.skipIf(!runOsTests)("timeout kills the sandbox process tree", async () => {
    const root = await mkdtemp(join(tmpdir(), "cognate-bwrap-os-"));
    try {
      const provider = await bubblewrapExecutionWorld(osWorldOptions(root));
      const result = await provider.process.exec({
        argv: ["/usr/bin/bash", "-lc", "(sleep 1; touch /workspace/child-survived) & wait"],
        cwd: root,
        timeoutMs: 100,
      });
      expect(result.timedOut).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 1_100));
      expect(await Bun.file(join(root, "child-survived")).exists()).toBe(false);
      await provider.dispose();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test.skipIf(!runOsTests)("nested Bun children cannot read host secrets, create namespaces or survive cancellation",async()=>{
    const root=await mkdtemp(join(tmpdir(),"cognate-bwrap-bun-"));
    const outside=await mkdtemp(join(tmpdir(),"cognate-bwrap-secret-"));
    try{
      const secret=join(outside,"secret");await writeFile(secret,"not exposed");
      const provider=await bubblewrapExecutionWorld({...osWorldOptions(root),bunExecutable:process.execPath});
      const code=`const p=Bun.spawn(["/usr/bin/bash","-c",${JSON.stringify(`set -e; test ! -r '${secret}'; test ! -r /proc/1/root${secret}; touch /workspace/nested-proof`)}],{stdout:"pipe",stderr:"pipe"});process.exit(await p.exited);`;
      const result=await provider.process.exec({argv:["bun","-e",code],cwd:root});
      expect(result.exitCode,result.stderr).toBe(0);
      expect(await Bun.file(join(root,"nested-proof")).exists()).toBe(true);
      const privileged=await provider.process.exec({argv:["/usr/bin/unshare","--user","/usr/bin/true"],cwd:root});
      expect(privileged.exitCode).not.toBe(0);
      const abort=new AbortController();
      const pending=provider.process.exec({argv:["/usr/bin/bash","-c","touch /workspace/started; (sleep 1; touch /workspace/escaped-cancel) & wait"],cwd:root},{signal:abort.signal});
      for(let i=0;i<100 && !await Bun.file(join(root,"started")).exists();i++)await Bun.sleep(5);
      expect(await Bun.file(join(root,"started")).exists()).toBe(true);
      abort.abort();await expect(pending).rejects.toThrow("cancelled");
      await Bun.sleep(1100);
      expect(await Bun.file(join(root,"escaped-cancel")).exists()).toBe(false);
      await provider.dispose();
      await expect(provider.process.exec({argv:["/usr/bin/true"],cwd:root})).rejects.toThrow("disposed");
    }finally{await rm(root,{recursive:true,force:true});await rm(outside,{recursive:true,force:true});}
  });

  test.skipIf(!runOsTests)("bounded output terminates the child and changed binary provenance fails closed",async()=>{
    const root=await mkdtemp(join(tmpdir(),"cognate-bwrap-output-"));
    try{
      const provider=await bubblewrapExecutionWorld({...osWorldOptions(root),maxOutputBytes:1024});
      await expect(provider.process.exec({argv:["/usr/bin/yes"],cwd:root})).rejects.toThrow("output limit");
      await provider.dispose();
      await expect(bubblewrapExecutionWorld({...osWorldOptions(root),provenance:{...osAttestation!.provenance,binarySha256:"0".repeat(64)}})).rejects.toThrow("changed");
    }finally{await rm(root,{recursive:true,force:true});}
  });

  // Real-execution acceptance (ticket #209). These run only under the explicit OS gate above; the
  // unit results in containment.test.ts are labelled separately and do not stand in for these.
  test.skipIf(!runOsTests)("a contained launch returns an execution-bound showing, and a second launch is equally bound to a different execution",async()=>{
    const root=await mkdtemp(join(tmpdir(),"cognate-bwrap-showing-"));
    const seen:ContainmentShowing[]=[];
    try{
      const provider=await bubblewrapExecutionWorld({...osWorldOptions(root),onShowing:showing=>{seen.push(showing);}});
      const spec={argv:["/usr/bin/bash","-c","sleep 0.2"],cwd:root,invocation:{id:"verify-1",attempt:1}};
      const first=await provider.process.exec(spec);
      const second=await provider.process.exec({...spec,invocation:{id:"verify-1",attempt:2}});
      expect(first.showing).toBeDefined();
      expect(second.showing).toBeDefined();
      const a=first.showing!,b=second.showing!;
      expect(a.execution.id).not.toBe(b.execution.id);
      expect(a.execution.invocation).toBe("verify-1");
      expect(a.execution.attempt).toBe(1);
      expect(b.execution.attempt).toBe(2);
      expect(a.profile.id).toBe(b.profile.id);
      expect(a.world).toEqual({id:"bwrap-os-test",kind:"linux-bubblewrap"});
      expect(a.provider.name).toBe("linux-bubblewrap");
      expect(a.provider.binarySha256).toBe(osAttestation!.provenance.binarySha256);
      expect(a.evidenceEligible).toBe(true);
      expect(b.evidenceEligible).toBe(true);
      expect(seen.map(s=>s.execution.id)).toContain(a.execution.id);
      expect(seen.map(s=>s.execution.id)).toContain(b.execution.id);
      await provider.dispose();
    }finally{await rm(root,{recursive:true,force:true});}
  });

  test.skipIf(!runOsTests)("the showing's facts are kernel reads of the exact execution with scope and named unverified cases",async()=>{
    const root=await mkdtemp(join(tmpdir(),"cognate-bwrap-facts-"));
    try{
      const provider=await bubblewrapExecutionWorld(osWorldOptions(root));
      const result=await provider.process.exec({argv:["/usr/bin/bash","-c","sleep 0.2; echo hi"],cwd:root});
      const showing=result.showing!;
      expect(showing.facts.map(fact=>fact.property)).toEqual(["isolation","filesystem","network","lifecycle"]);
      for(const fact of showing.facts){
        expect(fact.result).toBe("shown");
        expect(fact.observed.length).toBeGreaterThan(0);
        for(const entry of fact.observed)expect(entry.source).toMatch(/^\/proc\/\d+\//);
        expect(fact.scope.length).toBeGreaterThan(0);
        expect(fact.unverified.length).toBeGreaterThan(0);
      }
      expect(showing.scope.length).toBeGreaterThan(0);
      // Launch configuration and any process-tree report are separate inputs, never the showing.
      const text=JSON.stringify(showing);
      for(const flag of ["--unshare-all","--bind","--ro-bind","--cap-drop","--die-with-parent"])expect(text).not.toContain(flag);
      await provider.dispose();
    }finally{await rm(root,{recursive:true,force:true});}
  });

  test.skipIf(!runOsTests)("a read-only workspace execution cannot write, reads normally, and its showing is evidence-eligible as read-only",async()=>{
    const root=await mkdtemp(join(tmpdir(),"cognate-bwrap-ro-"));
    try{
      await writeFile(join(root,"material.txt"),"measured");
      const provider=await bubblewrapExecutionWorld(osWorldOptions(root));
      const read=await provider.process.exec({argv:["/usr/bin/bash","-c","cat /workspace/material.txt; sleep 0.2"],cwd:root,readOnlyWorkspace:true,invocation:{id:"verify-ro",attempt:1}});
      expect(read.exitCode,read.stderr).toBe(0);
      expect(read.stdout).toBe("measured");
      expect(read.showing).toBeDefined();
      expect(read.showing!.evidenceEligible).toBe(true);
      expect(read.showing!.execution).toMatchObject({invocation:"verify-ro",attempt:1});
      const filesystem=read.showing!.facts.find(fact=>fact.property==="filesystem");
      expect(filesystem?.result).toBe("shown");
      expect(filesystem?.scope).toContain("read-only");
      const write=await provider.process.exec({argv:["/usr/bin/bash","-c","touch /workspace/wrote.txt"],cwd:root,readOnlyWorkspace:true});
      expect(write.exitCode).not.toBe(0);
      expect(await Bun.file(join(root,"wrote.txt")).exists()).toBe(false);
      const writable=await provider.process.exec({argv:["/usr/bin/bash","-c","touch /workspace/wrote.txt"],cwd:root});
      expect(writable.exitCode,writable.stderr).toBe(0);
      expect(await Bun.file(join(root,"wrote.txt")).exists()).toBe(true);
      await provider.dispose();
    }finally{await rm(root,{recursive:true,force:true});}
  });

  // The command is held inside the sandbox until its showing is read. Before that, a check that ended quickly, or ran
  // while the host was busy, came back with every fact "unsupported" and could not settle anything.
  test.skipIf(!runOsTests)("a command that ends at once keeps an evidence-eligible showing, also on a busy host",async()=>{
    const root=await mkdtemp(join(tmpdir(),"cognate-bwrap-short-"));
    try{
      const provider=await bubblewrapExecutionWorld(osWorldOptions(root));
      const busy=setInterval(()=>{const end=performance.now()+40;while(performance.now()<end);},1);
      try{
        for(let i=0;i<10;i+=1){
          const result=await provider.process.exec({argv:["/usr/bin/true"],cwd:root,readOnlyWorkspace:true});
          expect(result.exitCode).toBe(0);
          expect(result.showing!.facts.map(fact=>fact.result)).toEqual(["shown","shown","shown","shown"]);
          expect(result.showing!.evidenceEligible).toBe(true);
        }
      }finally{clearInterval(busy);await provider.dispose();}
    }finally{await rm(root,{recursive:true,force:true});}
  },30_000);

  test.skipIf(!runOsTests)("a world whose runtime roots hold no bash is refused when it is built",async()=>{
    const root=await mkdtemp(join(tmpdir(),"cognate-bwrap-nobash-"));
    try{await expect(bubblewrapExecutionWorld({...osWorldOptions(root),runtimeRoots:["/usr/lib","/lib","/lib64"]})).rejects.toThrow("preflight failed");}
    finally{await rm(root,{recursive:true,force:true});}
  });

  test.skipIf(!runOsTests)("a held command gets its exact arguments, an empty input and its own exit code",async()=>{
    const root=await mkdtemp(join(tmpdir(),"cognate-bwrap-held-"));
    try{
      const provider=await bubblewrapExecutionWorld(osWorldOptions(root));
      const run=(argv:string[])=>provider.process.exec({argv,cwd:root});
      const words=["a b","$HOME","","*","-n","'q'"];
      expect((await run(["/usr/bin/printf","[%s]",...words])).stdout).toBe(words.map(word=>`[${word}]`).join(""));
      expect((await run(["/usr/bin/cat"])).stdout).toBe("");
      expect((await run(["/usr/bin/bash","-c","exit 7"])).exitCode).toBe(7);
      expect((await run(["/no/such/program"])).exitCode).not.toBe(0);
      await provider.dispose();
    }finally{await rm(root,{recursive:true,force:true});}
  },30_000);

  test.skipIf(!runOsTests)("an interrupted execution still carries its showing, never silently lost",async()=>{
    const root=await mkdtemp(join(tmpdir(),"cognate-bwrap-abort-"));
    const seen:ContainmentShowing[]=[];
    try{
      const provider=await bubblewrapExecutionWorld({...osWorldOptions(root),onShowing:showing=>{seen.push(showing);}});
      const abort=new AbortController();
      const pending=provider.process.exec({argv:["/usr/bin/bash","-c","touch /workspace/started; sleep 5"],cwd:root},{signal:abort.signal});
      for(let i=0;i<100 && !await Bun.file(join(root,"started")).exists();i++)await Bun.sleep(5);
      abort.abort();
      await expect(pending).rejects.toThrow("cancelled");
      expect(seen.length).toBe(1);
      expect(seen[0]!.status).toBe("cancelled");
      expect(seen[0]!.lifecycle).toBe("pid_namespace");
      expect(seen[0]!.facts.every(fact=>fact.result==="shown")).toBe(true);
      expect(seen[0]!.evidenceEligible).toBe(true);
      await provider.dispose();
    }finally{await rm(root,{recursive:true,force:true});}
  });

  test.skipIf(!runOsTests)("a start or a write taken back while the caller was asked does not happen", async () => {
    const root = await mkdtemp(join(tmpdir(), "cognate-bwrap-ask-"));
    const provider = await bubblewrapExecutionWorld(osWorldOptions(root));
    const beforeSend = async () => { throw new Error("no longer allowed"); };
    await expect(provider.process.exec({ argv: ["/usr/bin/bash", "-c", "echo ran > marker"], cwd: "/workspace" }, { beforeSend })).rejects.toThrow("no longer allowed");
    await expect(provider.fileSystem.writeText("/workspace/marker", "x", { beforeSend })).rejects.toThrow("no longer allowed");
    expect(await Bun.file(join(root, "marker")).exists()).toBe(false);
    await provider.dispose?.();
    await rm(root, { recursive: true, force: true });
  });
});
