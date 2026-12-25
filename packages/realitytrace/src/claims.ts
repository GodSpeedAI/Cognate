// A claim put to RealityTrace. The person states what should be true and what would show it; RealityTrace writes
// that down first, runs the check itself, and derives the direction of the evidence. Nothing here decides the
// outcome: the direction is read back from RealityTrace's ledger each time it is shown.
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join } from "node:path";

/** What can be put to a check. A closed list: a page cannot name a program to run. */
export type ClaimCheck =
  | { readonly kind: "passage"; readonly words: string; readonly subject: ClaimSubject }
  | { readonly kind: "model"; readonly source: string };
export type ClaimSubject = { readonly path: string; readonly rootId?: string; readonly environmentId?: string };
export type ClaimDirection = "supports" | "contradicts" | "unknown";
export type ClaimFinding = {
  readonly id: string; readonly claim: string; readonly check: ClaimCheck; readonly at: string;
  /** From RealityTrace's ledger, never from the page or from the row kept beside it. */
  readonly direction: ClaimDirection; readonly reliability: string; readonly position: string;
  readonly digest: string;
  /** What has happened to the thing that was checked since then. */
  readonly now: "same" | "changed" | "gone" | "unread";
};
export type ClaimPorts = {
  /** RealityTrace's CLI. Absent, nothing can be checked, and that is said. */
  readonly bin: string | undefined;
  /** DomainForge's CLI, for checking a model. */
  readonly domainforge?: string | undefined;
  /** This person's own folder for the ledger and the texts that were checked. */
  readonly home: string;
  /** Read a file as this person may read it. Null when there is no such text. */
  readonly read: (subject: ClaimSubject) => Promise<string | null>;
};

const MAX = 2_000_000, HEADERS = { "cache-control": "no-store", "x-content-type-options": "nosniff" };
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
/** One line, so that wrapping and indentation do not decide whether words are there. */
const line = (text: string) => text.replace(/\s+/gu, " ").trim() + "\n";
const str = (v: unknown, max: number) => typeof v === "string" && v.length <= max && !v.includes("\0");
class Refused extends Error { constructor(readonly status: number, message: string) { super(message); } }

type Row = Omit<ClaimFinding, "direction" | "reliability" | "position" | "now"> & { question: string };
type Entry = { ledger_id: string; append_ordinal: number; record_kind: string; payload: { evidence?: { evidence_id: string; direction?: string; reliability?: string; question_ref?: string }[] } };

async function run(bin: string, args: string[], cwd: string, env: Record<string, string | undefined>): Promise<unknown> {
  const child = Bun.spawn([bin, ...args], { cwd, env, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 30_000 });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  if (code !== 0) throw new Error(`realitytrace ${args.slice(0, 2).join(" ")} failed (${code}): ${(err || out).slice(0, 300)}`);
  return JSON.parse(out);
}

/** One person's checks. Writes run one after another, because the ledger has a single writer. */
const queues = new Map<string, Promise<unknown>>();
function inTurn<T>(home: string, work: () => Promise<T>): Promise<T> {
  const next = (queues.get(home) ?? Promise.resolve()).then(work, work);
  queues.set(home, next.catch(() => {}));
  return next;
}

export function claimChecks(ports: ClaimPorts) {
  const repo = join(ports.home, "checked"), kept = join(ports.home, "findings.jsonl");
  const env = { ...process.env, XDG_DATA_HOME: join(ports.home, "data"), XDG_STATE_HOME: join(ports.home, "state") };
  const rt = (args: string[]) => run(ports.bin!, [...args, "--json"], repo, env) as Promise<any>;

  async function enrolled(): Promise<string> {
    const mark = join(ports.home, "ledger.json");
    const known = await readFile(mark, "utf8").catch(() => "");
    if (known) return (JSON.parse(known) as { repo: string }).repo;
    await mkdir(repo, { recursive: true, mode: 0o700 });
    await Promise.all([mkdir(env.XDG_DATA_HOME, { recursive: true, mode: 0o700 }), mkdir(env.XDG_STATE_HOME, { recursive: true, mode: 0o700 })]);
    for (const args of [["init", "-q"], ["-c", "user.email=realitytrace@cognate.local", "-c", "user.name=realitytrace", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "--no-verify", "-qm", "realitytrace enrollment"]]) {
      const git = Bun.spawnSync(["git", ...args], { cwd: repo, env });
      if (git.exitCode !== 0) throw new Error(`the evidence folder could not be prepared: ${git.stderr.toString().slice(0, 200)}`);
    }
    const id = (await rt(["repo", "enroll", repo])).repo_id as string;
    await writeFile(mark, JSON.stringify({ repo: id }), { mode: 0o600 });
    return id;
  }

  async function check(claim: string, asked: ClaimCheck): Promise<string> {
    const text = asked.kind === "model" ? asked.source : await Promise.resolve(ports.read(asked.subject)).catch(() => { throw new Refused(422, "This file could not be read whole, so nothing was checked."); });
    if (text === null) throw new Refused(404, "This file could not be read, so there is nothing to check.");
    if (text.length > MAX) throw new Refused(413, "This file is too large to check.");
    if (asked.kind === "model" && !ports.domainforge) throw new Refused(409, "DomainForge is not installed here, so a model cannot be checked.");
    if (asked.kind === "passage" && !asked.words.trim()) throw new Refused(400, "Give the words that should be there.");
    return inTurn(ports.home, async () => {
      const id = await enrolled(), digest = sha(text);
      const put = async (name: string, body: string) => { await writeFile(join(repo, name), body, { mode: 0o600 }); return name; };
      // The names carry the digests, so the recorded command says exactly which texts were compared.
      const argv = asked.kind === "model"
        ? [ports.domainforge!, "validate", await put(`${digest}.sea`, text)]
        : ["grep", "-F", "-q", "-f", await put(`${sha(asked.words)}.words`, line(asked.words)), await put(`${digest}.text`, line(text))];
      const scratch = async (name: string, value: object) => join(repo, await put(name, JSON.stringify(value)));
      const target = "concept:claim";
      const question = (await rt(["question", "declare", "--repo", id, "--file", await scratch("question.json", { question_form: "is_true", question_type: "declared_semantics", target_entities: target, title: claim })])).question_id as string;
      const threshold = (await rt(["threshold", "declare", "--repo", id, "--question", question, "--file", await scratch("threshold.json", { threshold_id: "claim", kind: "AllEvidenceSupports", minimum_reliability: "medium" })])).threshold_id as string;
      const turn = (await rt(["run", "begin", "--repo", id, "--snapshot", "snapshot:genesis", "--question", question, "--threshold", threshold])).run_id as string;
      await rt(["plan", "create", "--run", turn, "--verifier", "command", "--target", target, "--timeout-s", "20", "--argv-json", JSON.stringify(argv)]);
      const seen = (await rt(["verify", "run", "--run", turn])).observations?.[0] as { observation_id: string; completed_at: string; exit_code: number | null; crashed: boolean } | undefined;
      // Exit 1 is the check's own "no". Anything else means the check did not run, which is not evidence against a claim.
      if (!seen || seen.crashed || (seen.exit_code !== 0 && seen.exit_code !== 1)) throw new Refused(502, "The check did not finish, so it says nothing about the claim.");
      const evidence = (await rt(["evidence", "create", "--run", turn, "--observation", seen.observation_id, "--derive"])).evidence_id as string;
      await appendFile(kept, JSON.stringify({ id: evidence, claim, check: asked, at: seen.completed_at, digest, question } satisfies Row) + "\n", { mode: 0o600 });
      return evidence;
    });
  }

  async function findings(ids?: ReadonlySet<string>): Promise<ClaimFinding[]> {
    const raw = await readFile(kept, "utf8").catch(() => "");
    const rows = raw.split("\n").filter(Boolean).map((l) => JSON.parse(l) as Row).filter((r) => !ids || ids.has(r.id));
    if (!rows.length || !ports.bin) return [];
    const ledger = await inTurn(ports.home, async () => (await rt(["ledger", "export", "--repo", await enrolled()])) as Entry[]);
    const recorded = new Map(ledger.filter((e) => e.record_kind === "evidence.created").flatMap((e) => (e.payload.evidence ?? []).map((v) => [v.evidence_id, { v, position: `${e.ledger_id}:${e.append_ordinal}` }] as const)));
    // Many findings look at one file: it is read once.
    const texts = new Map<string, Promise<string | null | undefined>>();
    const textOf = (s: ClaimSubject) => { const k = JSON.stringify([s.environmentId, s.rootId, s.path]); if (!texts.has(k)) texts.set(k, Promise.resolve(ports.read(s)).catch(() => undefined)); return texts.get(k)!; };
    return Promise.all(rows.flatMap((r) => {
      const found = recorded.get(r.id);
      // A row without its record, or beside a record of another question, is not evidence.
      if (!found || found.v.question_ref !== r.question) return [];
      const { question: _, ...rest } = r, d = found.v.direction;
      return [(async (): Promise<ClaimFinding> => {
        const text = r.check.kind === "model" ? r.check.source : await textOf(r.check.subject);
        return { ...rest, direction: d === "supports" || d === "contradicts" ? d : "unknown", reliability: found.v.reliability ?? "unknown", position: found.position, now: text === undefined ? "unread" : text === null ? "gone" : sha(text) === r.digest ? "same" : "changed" };
      })()];
    }));
  }
  return { check, findings };
}

function checkOf(value: unknown): ClaimCheck | null {
  const c = value as { kind?: unknown; words?: unknown; source?: unknown; subject?: { path?: unknown; rootId?: unknown; environmentId?: unknown } } | null;
  if (c?.kind === "model") return str(c.source, MAX) ? { kind: "model", source: c.source as string } : null;
  const s = c?.subject;
  if (c?.kind !== "passage" || !str(c.words, 20_000) || !s || !str(s.path, 4_096) || (s.rootId !== undefined && !str(s.rootId, 512)) || (s.environmentId !== undefined && !str(s.environmentId, 512))) return null;
  return { kind: "passage", words: c.words as string, subject: { path: s.path as string, ...(s.rootId ? { rootId: s.rootId as string } : {}), ...(s.environmentId ? { environmentId: s.environmentId as string } : {}) } };
}

/** GET lists findings (`?id=` once for each wanted); POST puts one claim to a check. */
export async function serveClaims(request: Request, ports: ClaimPorts): Promise<Response> {
  const say = (body: object, status = 200) => Response.json(body, { status, headers: HEADERS });
  if (!ports.bin) return say({ ok: false, code: "not_connected", message: "RealityTrace is not installed here, so claims cannot be checked." }, 409);
  const checks = claimChecks(ports);
  try {
    if (request.method === "GET") {
      const ids = new URL(request.url).searchParams.getAll("id");
      return say({ ok: true, findings: await checks.findings(ids.length ? new Set(ids) : undefined), can: { passage: true, model: !!ports.domainforge } });
    }
    if (request.method !== "POST" || request.headers.get("content-type") !== "application/json") return say({ ok: false }, 415);
    const sent = await boundedJson(request, MAX * 6);
    if (sent === undefined) return say({ ok: false, message: "This is too large to check." }, 413);
    const body = sent as { claim?: unknown; check?: unknown } | null;
    const asked = checkOf(body?.check);
    if (!asked || !str(body?.claim, 20_000) || !(body!.claim as string).trim()) return say({ ok: false, message: "Say what is claimed and what would show it." }, 400);
    const id = await checks.check((body!.claim as string).trim(), asked);
    const [finding] = await checks.findings(new Set([id]));
    if (!finding) throw new Error("the check it recorded cannot be read back");
    return say({ ok: true, finding });
  } catch (error) {
    if (error instanceof Refused) return say({ ok: false, message: error.message }, error.status);
    console.warn("[claims]", error instanceof Error ? error.message : error);
    return say({ ok: false, message: "RealityTrace could not record this check. Nothing was concluded." }, 502);
  }
}

/** The JSON a request carries, read no further than `max` bytes. `undefined` when there is more, `null` when it is not JSON. */
async function boundedJson(request: Request, max: number): Promise<unknown> {
  const parts: Uint8Array[] = [];
  let size = 0;
  for await (const part of (request.body ?? []) as AsyncIterable<Uint8Array>) {
    if ((size += part.byteLength) > max) return undefined;
    parts.push(part);
  }
  try { return JSON.parse(await new Blob(parts as BlobPart[]).text()); } catch { return null; }
}

/** Where the CLIs are: named by the environment, else on the path. */
export const claimTools = (env: Record<string, string | undefined> = process.env) => ({
  bin: env.COGNATE_REALITYTRACE_BIN || Bun.which("realitytrace") || undefined,
  domainforge: env.COGNATE_DOMAINFORGE_BIN || Bun.which("domainforge") || undefined,
});
