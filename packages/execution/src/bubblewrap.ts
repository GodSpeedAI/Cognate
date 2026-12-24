// Linux child-process containment behind the native execution-world ports. The host application
// remains trusted. This provider is opt-in and never falls back to local execution.
import { randomUUID } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { readFile, readlink, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, posix, relative, resolve, sep } from "node:path";
import { askBeforeSend } from "./ask.ts";
import { commandFileSystem } from "./command.ts";
import { assembleShowing, launchProfileId, noProcessShowing, observeContainment, type KernelReader, type ShowingBinding } from "./containment.ts";
import { openCheckedProgram, type CheckedProgram } from "./openProgram.ts";
import { PathEscapeError, WorldUnavailableError, type ContainmentFact, type ContainmentShowing, type ExecOptions, type ExecResult, type ExecSpec, type ExecutionStatus, type ExecutionWorldProvider, type FileSystemPort } from "./types.ts";

export interface BubblewrapReadOnlyMount {
  readonly hostPath: string;
  /** Target path inside the sandbox; must live under /opt/ and never overlap /opt/cognate/bin, /home, or /workspace. */
  readonly sandboxPath: string;
  /** When true, adds `sandboxPath` to the sandbox PATH. */
  readonly addToPath?: boolean;
}

export interface BubblewrapExecutionWorldOptions {
  readonly worldId?:string;
  readonly workspaceRoot:string;
  readonly executablePath:string;
  /** Operator-controlled provenance, checked against the actual binary on every launch. */
  readonly provenance:{readonly operatorVerified:true;readonly binarySha256:string;readonly version:string;readonly source:string;readonly patchedCve202687766:true};
  /** Explicit public runtime directories. /, /home, /etc and arbitrary directory mounts are refused. */
  readonly runtimeRoots:readonly string[];
  /** Optional regular Bun executable, exposed at /opt/cognate/bin/bun. No containing home is mounted. */
  readonly bunExecutable?:string;
  /** Optional operator-configured read-only tool directories mounted under /opt/... (never /home or /workspace). */
  readonly readOnlyToolMounts?:readonly BubblewrapReadOnlyMount[];
  readonly timeoutMs?:number;
  readonly maxOutputBytes?:number;
  /**
   * A runtime-registered listener called with each measured execution's showing. It is a property
   * of the provider the runtime builds, not a field of an execution request the agent fills. A
   * listener that throws does not change the execution, whose result still carries the showing.
   */
  readonly onShowing?:(showing:ContainmentShowing)=>void;
}
const PUBLIC_ROOTS=new Set(["/usr/bin","/usr/lib","/usr/lib64","/bin","/lib","/lib64"]);
const FORBIDDEN_TOOL_HOST_ROOTS=new Set(["/","/etc","/home","/root","/proc","/sys","/dev","/var","/run","/tmp"]);
const ENVIRONMENT=new Set(["LANG","LC_ALL","TZ","TERM"]);
/**
 * Holds a measured command inside the finished sandbox until the host has read the kernel's record of it. Without this the
 * reading races the command, and a short check ends before its showing is read. A closed pipe never starts the command.
 */
const HELD_COMMAND=["/usr/bin/bash","-c",'read -r _ && exec -- "$@" </dev/null',"held-command"];
/** How long the host waits for the sandbox to settle. The command's own time limit starts when it is released. */
const SETTLE_LIMIT_MS=10_000;
const inside=(root:string,path:string)=>{const rel=relative(root,path);return rel==="" || (rel!==".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));};

export async function bubblewrapExecutionWorld(options:BubblewrapExecutionWorldOptions):Promise<ExecutionWorldProvider>{
  const worldId=options.worldId ?? "linux-bubblewrap";
  const unavailable=(reason:string):never=>{throw new WorldUnavailableError(worldId,reason);};
  if(process.platform!=="linux")unavailable("bubblewrap requires Linux namespaces; no local fallback is permitted");
  const proof=options.provenance;
  if(!proof?.operatorVerified || proof.patchedCve202687766!==true || !/^[a-f0-9]{64}$/.test(proof.binarySha256))unavailable("bubblewrap requires operator-verified patched binary provenance and SHA-256");
  if(!Array.isArray(options.runtimeRoots) || options.runtimeRoots.length===0 || options.runtimeRoots.some(path=>!PUBLIC_ROOTS.has(path)))unavailable("Invalid runtime root: only explicit public executable/library directories are supported");
  const workspace=await realpath(options.workspaceRoot);
  if(workspace==="/" || !statSync(workspace).isDirectory())unavailable("A dedicated workspace directory is required");
  const mounts: string[]=[];
  for(const root of [...new Set(options.runtimeRoots)]){
    let source:string;
    try{source=await realpath(root);}catch{continue;}
    if(inside(source,workspace) || inside(workspace,source))unavailable("Runtime root and writable workspace must not overlap");
    mounts.push("--ro-bind",source,root);
  }
  if(!mounts.length)unavailable("No usable runtime roots");
  const bunExecutable=options.bunExecutable ? await realpath(options.bunExecutable):undefined;
  if(bunExecutable && inside(workspace,bunExecutable))unavailable("Bun executable must be outside the writable workspace");
  if(bunExecutable && !statSync(bunExecutable).isFile())unavailable("Bun executable must be a regular file");
  // Validate optional read-only tool directories: never whole home/system roots, never overlapping workspace,
  // and always mounted strictly under /opt/... outside /opt/cognate/bin so /home and /workspace remain untouched.
  const hostHome=await realpath(homedir()).catch(()=>homedir());
  const normalizedToolMounts: {readonly hostPath:string;readonly sandboxPath:string;readonly addToPath:boolean}[]=[];
  const seenSandboxPaths=new Set<string>();
  for(const entry of options.readOnlyToolMounts ?? []){
    if(!entry || typeof entry.hostPath!=="string" || !isAbsolute(entry.hostPath) || entry.hostPath.includes("\0"))
      unavailable("Invalid read-only tool mount hostPath");
    if(typeof entry.sandboxPath!=="string" || !entry.sandboxPath.startsWith("/") || entry.sandboxPath.includes("\0"))
      unavailable("Invalid read-only tool mount sandboxPath");
    const normSandbox=posix.normalize(entry.sandboxPath);
    if(normSandbox!==entry.sandboxPath || normSandbox.endsWith("/") || !normSandbox.startsWith("/opt/") ||
        normSandbox==="/opt/cognate/bin" || normSandbox.startsWith("/opt/cognate/bin/"))
      unavailable("Read-only tool mounts must target a normalized path under /opt/ outside /opt/cognate/bin");
    for(const prev of seenSandboxPaths){
      if(inside(prev,normSandbox) || inside(normSandbox,prev))
        unavailable("Read-only tool mount targets must not overlap");
    }
    const realHost=await realpath(entry.hostPath).catch(()=>unavailable(`Read-only tool mount hostPath does not exist: ${entry.hostPath}`));
    if(FORBIDDEN_TOOL_HOST_ROOTS.has(realHost) || realHost===hostHome || !statSync(realHost).isDirectory())
      unavailable("Read-only tool mount must be a specific directory outside broad system or home roots");
    if(inside(realHost,workspace) || inside(workspace,realHost))
      unavailable("Read-only tool mount and writable workspace must not overlap");
    seenSandboxPaths.add(normSandbox);
    const addToPath=Boolean(entry.addToPath);
    normalizedToolMounts.push({hostPath:realHost,sandboxPath:normSandbox,addToPath});
    mounts.push("--ro-bind",realHost,normSandbox);
  }
  const timeoutMs=options.timeoutMs ?? 30_000;
  const outputLimit=options.maxOutputBytes ?? 1_048_576;
  if(!Number.isSafeInteger(timeoutMs) || timeoutMs<1 || timeoutMs>300_000 || !Number.isSafeInteger(outputLimit) || outputLimit<1024 || outputLimit>16_777_216)unavailable("Invalid process resource limits");
  // Open the launcher executable once, check metadata and digest from that descriptor, and execute that same
  // descriptor on every launch so path swaps between check and exec cannot substitute another binary.
  let program:CheckedProgram;
  try{
    const preliminaryPath=await realpath(options.executablePath).catch(()=>undefined);
    if(preliminaryPath && inside(workspace,preliminaryPath))unavailable("bubblewrap launcher must be outside the writable workspace");
    program=await openCheckedProgram(options.executablePath,proof.binarySha256,worldId);
  }catch(error){
    throw error;
  }
  let handedOff=false;
  try{
    if(inside(workspace,program.canonicalPath))unavailable("bubblewrap launcher must be outside the writable workspace");
    const executable=program.canonicalPath;
    const sandboxPathEnv=["/opt/cognate/bin",...normalizedToolMounts.filter(m=>m.addToPath).map(m=>m.sandboxPath),"/usr/bin","/bin"].join(":");
    let disposed=false;
    const live=new Set<ReturnType<typeof Bun.spawn>>();
    const verifyBinary=async()=>{await program.verify();};
  const toVirtual=(path:string):string=>{
    const absolute=resolve(path);
    if(inside(workspace,absolute))return "/workspace"+absolute.slice(workspace.length);
    if(inside("/workspace",absolute))return absolute;
    throw new PathEscapeError(path);
  };
  const assertHostPath=(path:string):string=>{
    const virtual=toVirtual(path);
    let probe=workspace+virtual.slice("/workspace".length);
    for(;;){
      try{const actual=realpathSync(probe);if(!inside(workspace,actual))throw new PathEscapeError(path);break;}
      catch(error){if(error instanceof PathEscapeError)throw error;const code=(error as {code?:string}).code;if(code!=="ENOENT" && code!=="ENOTDIR")throw error;const parent=dirname(probe);if(parent===probe)throw new PathEscapeError(path);probe=parent;}
    }
    return virtual;
  };
  const kernelReader:KernelReader={
    read:async path=>{try{return await readFile(path,"utf8");}catch{return undefined;}},
    readLink:async path=>{try{return await readlink(path);}catch{return undefined;}},
  };
  // The measured execution is bubblewrap's enclosed process: the direct child of the monitor Bun
  // spawned (the monitor itself stays outside the namespaces). Reading the monitor would describe a
  // different execution, so a child that cannot be located reads as unsupported, never as refuted.
  const childrenOf=async(pid:number):Promise<readonly number[]|undefined>=>{
    const raw=await kernelReader.read(`/proc/${pid}/task/${pid}/children`);
    return raw===undefined ? undefined : raw.trim().split(/\s+/).filter(Boolean).map(Number);
  };
  // bubblewrap's init is PID 1 in the new namespace; it forks the (held) workload and only then drops its
  // capabilities. Only that settled sandbox is read: an earlier reading would describe a half-built one.
  const locateSandbox=async(monitorPid:number,running:()=>boolean):Promise<number|undefined>=>{
    const deadline=performance.now()+SETTLE_LIMIT_MS;
    while(running() && performance.now()<deadline){
      const init=(await childrenOf(monitorPid))?.[0];
      if(init!==undefined && (await childrenOf(init))?.length){
        const status=await kernelReader.read(`/proc/${init}/status`);
        const capEff=status?.split("\n").find(line=>line.startsWith("CapEff:"))?.slice("CapEff:".length).trim();
        if(capEff!==undefined && /^0+$/.test(capEff))return init;
      }
      await Bun.sleep(2);
    }
    return undefined;
  };
  const profileId=launchProfileId({executable,binarySha256:proof.binarySha256,workspace,runtimeRoots:[...new Set(options.runtimeRoots)],bunExecutable,...(normalizedToolMounts.length ? {readOnlyToolMounts:normalizedToolMounts} : {}),timeoutMs,maxOutputBytes:outputLimit});
  const deliver=(showing:ContainmentShowing)=>{try{options.onShowing?.(showing);}catch{}};
  // `measure` marks an execution the caller is measuring (process.exec), which carries a showing.
  // The preflight and the filesystem helper launches are provider plumbing, not measured executions.
  const launch=async(spec:ExecSpec,sendOptions?:ExecOptions,measure=false):Promise<ExecResult>=>{
    if(disposed)unavailable("Execution world is disposed");
    const signal=sendOptions?.signal;
    if(signal?.aborted)throw new DOMException("Execution cancelled","AbortError");
    if(!spec.argv.length || spec.argv.some(arg=>typeof arg!=="string" || arg.includes("\0")))throw new Error("Invalid process argv");
    if(spec.readOnlyWorkspace!==undefined && typeof spec.readOnlyWorkspace!=="boolean")throw new Error("Invalid readOnlyWorkspace");
    for(const key of Object.keys(spec.env ?? {}))if(!ENVIRONMENT.has(key))unavailable(`Environment variable is not allowed: ${key}`);
    await verifyBinary();
    const cwd=assertHostPath(spec.cwd);
    const args=[program.runPath,"--unshare-all","--unshare-user","--disable-userns","--assert-userns-disabled","--new-session","--die-with-parent","--cap-drop","ALL","--clearenv",...mounts,
      "--tmpfs","/tmp","--proc","/proc","--dev","/dev","--dir","/opt/cognate/bin",
      ...(bunExecutable ? ["--ro-bind",bunExecutable,"/opt/cognate/bin/bun"]:[]),
      ...(spec.readOnlyWorkspace ? ["--ro-bind",workspace,"/workspace"] : ["--bind",workspace,"/workspace"]),"--chdir",cwd,"--setenv","PATH",measure ? sandboxPathEnv : "/opt/cognate/bin:/usr/bin:/bin","--setenv","HOME","/nonexistent",
      ...Object.entries(spec.env ?? {}).flatMap(([key,value])=>["--setenv",key,value]),"--",...(measure ? HELD_COMMAND : []),...spec.argv];
    const binding:ShowingBinding={executionId:randomUUID(),invocation:spec.invocation,world:{id:worldId,kind:"linux-bubblewrap"},providerName:"linux-bubblewrap",binarySha256:proof.binarySha256,profileId};
    const answer=await askBeforeSend(sendOptions,spec.timeoutMs===undefined ? timeoutMs:Math.min(timeoutMs,spec.timeoutMs));
    if(disposed)unavailable("Execution world is disposed");
    if(answer==="timedOut")return {stdout:"",stderr:"",exitCode:-1,timedOut:true};
    if(answer==="aborted" || signal?.aborted)throw new DOMException("Execution cancelled","AbortError");
    let proc:ReturnType<typeof Bun.spawn>;
    try{proc=Bun.spawn(args,{env:{},stdin:measure ? "pipe" : "ignore",stdout:"pipe",stderr:"pipe"});}
    catch(error){if(measure)deliver(noProcessShowing(binding,"spawn_failed"));throw error;}
    live.add(proc);
    // Read the kernel's record for this execution while its command is held, then let the command start.
    let facts:readonly ContainmentFact[]=[];
    if(measure){
      const running=()=>proc.exitCode===null && proc.signalCode===null && !signal?.aborted;
      facts=await observeContainment(await locateSandbox(proc.pid,running),kernelReader);
      if(running()){const gate=proc.stdin as import("bun").FileSink;gate.write("\n");await gate.end();}
    }
    const finish=(status:ExecutionStatus):ContainmentShowing|undefined=>{
      if(!measure)return undefined;
      const showing=assembleShowing(binding,status,"pid_namespace",facts);
      deliver(showing);
      return showing;
    };
    let timedOut=false,overflow=false;
    const stop=()=>{try{proc.kill("SIGKILL");}catch{}};
    const limit=spec.timeoutMs===undefined ? timeoutMs:Math.min(timeoutMs,spec.timeoutMs);
    if(!Number.isSafeInteger(limit) || limit<1){stop();throw new Error("Invalid process timeout");}
    const timer=setTimeout(()=>{timedOut=true;stop();},limit);
    signal?.addEventListener("abort",stop,{once:true});
    if(signal?.aborted)stop();
    let size=0;
    const consume=async(stream:ReadableStream<Uint8Array>)=>{
      const chunks:Uint8Array[]=[];
      for await(const chunk of stream){size+=chunk.length;if(size>outputLimit){overflow=true;stop();break;}chunks.push(chunk);}
      return Buffer.concat(chunks).toString("utf8");
    };
    try{
      const [stdout,stderr]=await Promise.all([consume(proc.stdout as ReadableStream<Uint8Array>),consume(proc.stderr as ReadableStream<Uint8Array>)]);
      const exitCode=await proc.exited;
      if(signal?.aborted)throw new DOMException("Execution cancelled","AbortError");
      if(overflow)throw new Error("Execution output limit exceeded; sandbox terminated");
      const showing=finish(timedOut ? "timed_out" : "completed");
      return {...(showing ? {showing} : {}),stdout,stderr,exitCode,timedOut};
    }catch(error){
      // An interrupted execution still carries its showing: cancelled and terminated are not silently lost.
      if(error instanceof DOMException && error.name==="AbortError")finish("cancelled");
      else if(error instanceof Error && error.message.includes("output limit"))finish("terminated");
      throw error;
    }finally{clearTimeout(timer);signal?.removeEventListener("abort",stop);live.delete(proc);}
  };
  // All filesystem effects also execute in the namespace. Host path checks improve errors;
  // they are not the containment boundary and cannot remove all host-side TOCTOU races.
  const commandFs=commandFileSystem((script,options)=>launch({argv:["/usr/bin/bash","-c",script],cwd:workspace},options));
  commandFs.resolve("/workspace",".");
  const fileSystem:FileSystemPort={
    resolve(root,path){return assertHostPath(resolve(assertHostPath(root),path));},
    stat:async path=>commandFs.stat(assertHostPath(path)),exists:async path=>commandFs.exists(assertHostPath(path)),
    readText:async path=>commandFs.readText(assertHostPath(path)),list:async path=>commandFs.list(assertHostPath(path)),
    writeText:async(path,content,options)=>commandFs.writeText(assertHostPath(path),content,options),version:async path=>commandFs.version(assertHostPath(path)),
  };
  // File access and held commands both need bash in the sandbox, so a world without it is refused here.
  const probe=await launch({argv:["/usr/bin/bash","-c",":"],cwd:workspace,timeoutMs:5000});
  if(probe.exitCode!==0 || probe.timedOut)unavailable("bubblewrap namespace preflight failed: "+probe.stderr.slice(0,500));
  handedOff=true;
  return {worldId,kind:"linux-bubblewrap",metadata:{containment:"linux-child-process-namespaces",network:"denied",workspace:basename(workspace),binarySha256:proof.binarySha256,resourceLimits:"wall-time-and-output-only"},fileSystem,
    process:{exec:(spec,execOptions)=>launch(spec,execOptions,true)},async dispose(){if(disposed)return;disposed=true;for(const proc of live){try{proc.kill("SIGKILL");}catch{}}await Promise.all([...live].map(proc=>proc.exited));await program.close();}};
  }finally{
    if(!handedOff)await program.close();
  }
}
