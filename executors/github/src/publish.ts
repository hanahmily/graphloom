// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * `graphloom.github/publish-report` (docs/design-pr-review-graph.md §6.11.1): publishes the files of a review's HTML report
 * into a dedicated reports repository whose Pages site serves them, and answers the page URLs. Its own package on its own
 * credential (`github-report`, the runner config's `github.reportTokenEnv`), never the read, write, push or merge token: it
 * writes to one repository the operator made for it, and the token should reach no other.
 *
 * One call is one commit through the Git Data API: the files under `<path>/` (a directory named by the caller, such as
 * `banyandb/1547/69dfd1f43155`), and `<parent>/index.json`, which the executor keeps: the heads published for that pull
 * request, oldest first, with their time. Heads beyond the newest `keep` are deleted in the same commit, so a pull request
 * keeps a few reports, not one per push. The call settles itself: when every file is already there with the same content it
 * writes nothing (`unchanged`), which also settles an ambiguous earlier attempt; a branch that moved under it (not a
 * fast-forward) is read again and the commit rebuilt, up to three times.
 */
import { gunzipSync } from "node:zlib";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { defineExecutor, jsonSchemaProblem } from "@graphloom/sdk";
import { GITHUB_REPORT_CREDENTIAL } from "./package.js";
import { DEFAULT_GITHUB_API_URL, GITHUB_API_URL_ENV, GitHubHttpError, GitHubRateLimitError, githubRequest, isAmbiguous, type GitHubClientOptions } from "./client.js";

export const GITHUB_PUBLISH_EXECUTOR_VERSION = "1";
export const MAX_REPORT_FILES = 8;
export const MAX_REPORT_FILE_BYTES = 1_048_576;
export const MAX_REPORT_BYTES = 4_194_304;
export const MAX_REPORT_KEEP = 10;
/** The file types a report may hold: nothing a page could run on its own (no `.js`, no `.html` with a script is checked here, the caller's markup is its own). */
const EXTENSIONS = new Set([".html", ".json", ".svg", ".png", ".css"]);
const PATH = /^[a-z0-9._-]+(\/[a-z0-9._-]+){0,3}$/;
const FILE_NAME = /^[A-Za-z0-9._-]{1,80}$/;
const INDEX_NAME = "index.json";

export interface PublishInput {
  owner: string;
  repo: string;
  branch?: string;
  path: string;
  files: Array<{ name: string; contentBase64: string; encoding?: "gzip" }>;
  keep?: number;
  /** The Pages site's base, without a trailing slash; `https://<owner>.github.io/<repo>` when absent. */
  pagesBaseUrl?: string;
  idempotencyKey: string;
}

export type PublishOutcome = "published" | "unchanged" | "refused" | "ambiguous" | "rate-limited";

export type PublishJobOutput = {
  status: "ok" | "failed";
  summary: string;
  evidence?: { kind: "other"; payload: { github: Record<string, unknown> } }[];
  retryAfterMs?: number;
};

const NAME = "^[A-Za-z0-9_.-]{1,100}$";
const SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["owner", "repo", "path", "files", "idempotencyKey"],
  properties: {
    owner: { type: "string", pattern: NAME },
    repo: { type: "string", pattern: NAME },
    branch: { type: "string", pattern: "^[A-Za-z0-9_.-]{1,100}$" },
    path: { type: "string", pattern: PATH.source, description: "The directory the files go in, such as banyandb/1547/69dfd1f43155; at most four lowercase segments." },
    files: {
      type: "array",
      minItems: 1,
      maxItems: MAX_REPORT_FILES,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["name", "contentBase64"],
        properties: {
          name: { type: "string", pattern: FILE_NAME.source },
          contentBase64: { type: "string", maxLength: Math.ceil((MAX_REPORT_FILE_BYTES * 4) / 3) + 8 },
          encoding: { type: "string", enum: ["gzip"], description: "gzip: the base64 holds the file gzipped, which the executor unpacks (up to the file bound) before it writes, so a page past one executor input is sent whole." },
        },
      },
    },
    keep: { type: "integer", minimum: 1, maximum: MAX_REPORT_KEEP },
    pagesBaseUrl: { type: "string", pattern: "^https://[A-Za-z0-9.-]+(/[A-Za-z0-9._~-]+)*$" },
    idempotencyKey: { type: "string", pattern: "^[A-Za-z0-9._:-]{1,100}$" },
  },
};
const KEYS = new Set(Object.keys(SCHEMA.properties));
const extraKey = (v: unknown): string | undefined => (v !== null && typeof v === "object" ? Object.keys(v).find((k) => !KEYS.has(k)) : undefined);

interface TreeEntry {
  path: string;
  type: string;
  sha: string;
}
interface HeadsIndex {
  heads: Array<{ name: string; publishedAt: string }>;
}

const packageIdentity = readPackageIdentity();

/** The problem with a path or files that the schema cannot say, or undefined. */
export function publishProblem(input: { path: string; files: Array<{ name: string; contentBase64: string; encoding?: "gzip" }> }): string | undefined {
  if (!PATH.test(input.path) || input.path.split("/").some((s) => s.startsWith("."))) return `path ${JSON.stringify(input.path)} is not a report directory (lowercase segments of letters, digits, . _ -; at most four; none starting with a dot)`;
  const seen = new Set<string>();
  let total = 0;
  for (const f of input.files) {
    const ext = f.name.includes(".") ? f.name.slice(f.name.lastIndexOf(".")).toLowerCase() : "";
    if (!EXTENSIONS.has(ext)) return `file ${f.name} is not a report file type (${[...EXTENSIONS].join(", ")})`;
    if (f.name === INDEX_NAME) return `${INDEX_NAME} is the executor's own file`;
    if (seen.has(f.name)) return `file ${f.name} is listed twice`;
    seen.add(f.name);
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(f.contentBase64) || f.contentBase64.length % 4 !== 0) return `file ${f.name} is not base64`;
    const unpacked = unpack(f);
    if (typeof unpacked === "string") return `file ${f.name}: ${unpacked}`;
    const size = unpacked.length;
    if (size === 0 || size > MAX_REPORT_FILE_BYTES) return `file ${f.name} is ${size} bytes (1 to ${MAX_REPORT_FILE_BYTES})`;
    total += size;
  }
  if (total > MAX_REPORT_BYTES) return `the files total ${total} bytes (at most ${MAX_REPORT_BYTES})`;
  return undefined;
}

/** A file's bytes: the base64 as is, or unpacked when it is gzipped (never past the file bound); a string is the problem with it. */
export function unpack(f: { contentBase64: string; encoding?: "gzip" }): Buffer | string {
  const raw = Buffer.from(f.contentBase64, "base64");
  if (f.encoding !== "gzip") return raw;
  try {
    return gunzipSync(raw, { maxOutputLength: MAX_REPORT_FILE_BYTES });
  } catch {
    return `it is not gzip data, or it unpacks to more than ${MAX_REPORT_FILE_BYTES} bytes`;
  }
}

/** The git blob id of `content`, so a file already in the tree is recognised without sending it. */
export function blobSha(content: Buffer): string {
  return createHash("sha1").update(`blob ${content.length}\0`).update(content).digest("hex");
}

export const publishReport = defineExecutor<PublishInput, PublishJobOutput>({
  id: "graphloom.github/publish-report",
  version: GITHUB_PUBLISH_EXECUTOR_VERSION,
  effect: "write",
  capabilities: ["network:github", "github:write"],
  inputShape: {
    schema: SCHEMA,
    example: { owner: "octo", repo: "pr-reports", path: "banyandb/1547/69dfd1f43155", files: [{ name: "review.html", contentBase64: Buffer.from("<html></html>").toString("base64") }], keep: 2, idempotencyKey: "report-1547-69dfd1f43155" },
  },
  inputProblem: (v) => jsonSchemaProblem(SCHEMA, v) ?? (extraKey(v) !== undefined ? `${extraKey(v)} is not an input of publish-report` : undefined) ?? publishProblem(v as PublishInput),
  inputSchema: (v): v is PublishInput => jsonSchemaProblem(SCHEMA, v) === undefined && extraKey(v) === undefined && publishProblem(v as PublishInput) === undefined,
  async execute(input, ctx) {
    const branch = input.branch ?? "main";
    const keep = input.keep ?? 2;
    const base = (input.pagesBaseUrl ?? `https://${input.owner.toLowerCase()}.github.io/${input.repo}`).replace(/\/+$/, "");
    const target = { repository: `${input.owner}/${input.repo}`, branch, path: input.path, idempotencyKey: input.idempotencyKey };
    const urls = Object.fromEntries(input.files.map((f) => [f.name, `${base}/${input.path}/${f.name}`]));
    const out = (status: PublishJobOutput["status"], summary: string, outcome: PublishOutcome, extra: Record<string, unknown> = {}): PublishJobOutput => ({
      status,
      summary,
      evidence: [{ kind: "other", payload: { github: { operation: "publish-report", executor: packageIdentity, outcome, ...target, files: input.files.map((f) => f.name), urls, ...extra } } }],
    });
    const problem = publishProblem(input);
    if (problem !== undefined) return out("ok", `publish refused: ${problem}; nothing was written`, "refused", { error: problem });
    const token = await ctx.credentials?.get(GITHUB_REPORT_CREDENTIAL);
    if (!token) return { status: "failed", summary: `publishing a report requires the ${GITHUB_REPORT_CREDENTIAL} credential: set the runner config's github.reportTokenEnv` };
    const client: GitHubClientOptions = { baseUrl: process.env[GITHUB_API_URL_ENV] ?? DEFAULT_GITHUB_API_URL, token, ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}) };
    const repoPath = `/repos/${encodeURIComponent(input.owner)}/${encodeURIComponent(input.repo)}`;
    const parent = input.path.includes("/") ? input.path.slice(0, input.path.lastIndexOf("/")) : "";
    const head = input.path.slice(input.path.lastIndexOf("/") + 1);
    const contents = input.files.map((f) => ({ name: f.name, bytes: unpack(f) as Buffer }));
    const rateLimited = (err: GitHubRateLimitError): PublishJobOutput => ({ ...out("failed", `${err.message}; nothing was written`, "rate-limited"), ...(err.rateLimit.retryAfterMs !== undefined ? { retryAfterMs: err.rateLimit.retryAfterMs } : {}) });

    let lastError = "";
    let updatingRef = false;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      updatingRef = false;
      try {
        const ref = (await githubRequest<{ object?: { sha?: string } }>(client, "GET", `${repoPath}/git/ref/heads/${encodeURIComponent(branch)}`)).data;
        const headSha = ref.object?.sha;
        if (headSha === undefined) return out("ok", `publish refused: branch ${branch} has no commit; nothing was written`, "refused");
        const commit = (await githubRequest<{ tree?: { sha?: string } }>(client, "GET", `${repoPath}/git/commits/${headSha}`)).data;
        const treeSha = commit.tree?.sha;
        if (treeSha === undefined) return out("ok", "publish refused: the branch's commit has no tree; nothing was written", "refused");
        const tree = (await githubRequest<{ tree?: TreeEntry[]; truncated?: boolean }>(client, "GET", `${repoPath}/git/trees/${treeSha}?recursive=1`)).data;
        if (tree.truncated === true || !Array.isArray(tree.tree)) return out("ok", "publish refused: the reports repository is too large to list; prune it (docs/design-pr-review-graph.md §6.11.1); nothing was written", "refused");
        const files = new Map(tree.tree.filter((e) => e.type === "blob").map((e) => [e.path, e.sha] as const));

        // The heads index: this pull request's published heads, oldest first.
        const indexPath = parent === "" ? INDEX_NAME : `${parent}/${INDEX_NAME}`;
        let heads: HeadsIndex["heads"] = [];
        const indexSha = files.get(indexPath);
        if (indexSha !== undefined) {
          const blob = (await githubRequest<{ content?: string; encoding?: string }>(client, "GET", `${repoPath}/git/blobs/${indexSha}`)).data;
          heads = parseIndex(blob.encoding === "base64" ? Buffer.from(blob.content ?? "", "base64").toString("utf8") : String(blob.content ?? ""));
        }
        const wasLast = heads.at(-1)?.name === head;
        const nextHeads = [...heads.filter((h) => h.name !== head), { name: head, publishedAt: wasLast ? heads.at(-1)!.publishedAt : new Date().toISOString() }];
        const dropped = nextHeads.length > keep ? nextHeads.slice(0, nextHeads.length - keep) : [];
        const kept = nextHeads.slice(dropped.length);
        const prefix = (name: string): string => (parent === "" ? `${name}/` : `${parent}/${name}/`);
        const removals = [...files.keys()].filter((p) => dropped.some((d) => p.startsWith(prefix(d.name))));
        const indexBytes = Buffer.from(`${JSON.stringify({ heads: kept }, null, 2)}\n`, "utf8");

        const wanted: Array<{ path: string; bytes: Buffer }> = [...contents.map((c) => ({ path: `${input.path}/${c.name}`, bytes: c.bytes })), { path: indexPath, bytes: indexBytes }];
        const changes = wanted.filter((w) => files.get(w.path) !== blobSha(w.bytes));
        if (changes.length === 0 && removals.length === 0) {
          return out("ok", `the report of ${input.path} is already published; nothing was written`, "unchanged", { pruned: [] });
        }

        const entries: Array<{ path: string; mode: string; type: string; sha: string | null }> = [];
        for (const w of changes) {
          const blob = (await githubRequest<{ sha?: string }>(client, "POST", `${repoPath}/git/blobs`, { content: w.bytes.toString("base64"), encoding: "base64" })).data;
          if (blob.sha === undefined) throw new GitHubHttpError("GitHub did not return a blob id", 502);
          entries.push({ path: w.path, mode: "100644", type: "blob", sha: blob.sha });
        }
        for (const p of removals) entries.push({ path: p, mode: "100644", type: "blob", sha: null });
        const nextTree = (await githubRequest<{ sha?: string }>(client, "POST", `${repoPath}/git/trees`, { base_tree: treeSha, tree: entries })).data;
        if (nextTree.sha === undefined) throw new GitHubHttpError("GitHub did not return a tree id", 502);
        const made = (await githubRequest<{ sha?: string }>(client, "POST", `${repoPath}/git/commits`, { message: `report: ${input.path} (${input.idempotencyKey})`, tree: nextTree.sha, parents: [headSha] })).data;
        if (made.sha === undefined) throw new GitHubHttpError("GitHub did not return a commit id", 502);
        updatingRef = true;
        await githubRequest(client, "PATCH", `${repoPath}/git/refs/heads/${encodeURIComponent(branch)}`, { sha: made.sha, force: false });
        return out("ok", `published ${input.files.length} file(s) to ${input.path}${dropped.length > 0 ? `, pruned ${dropped.length} superseded head(s)` : ""}`, "published", { commit: made.sha, pruned: dropped.map((d) => d.name) });
      } catch (err) {
        if (err instanceof GitHubRateLimitError) return rateLimited(err);
        lastError = message(err);
        if (err instanceof GitHubHttpError && !isAmbiguous(err)) {
          // 422 on the ref update: not a fast-forward (the branch moved after the read): read again and rebuild.
          if (err.status === 422 && updatingRef && attempt < 3) continue;
          return out("ok", `publish refused: ${clip(lastError)}; nothing was published`, "refused", { error: clip(lastError), status: err.status });
        }
        // Unknown whether the commit landed: the next attempt reads the tree and settles it (`unchanged`) before writing again.
      }
    }
    return out("failed", `publish outcome unknown: ${clip(lastError)}; a retry reads the repository first`, "ambiguous", { error: clip(lastError) });
  },
});

export const executors = [publishReport];

function parseIndex(text: string): HeadsIndex["heads"] {
  try {
    const parsed = JSON.parse(text) as HeadsIndex;
    if (!Array.isArray(parsed.heads)) return [];
    return parsed.heads.filter((h) => h !== null && typeof h === "object" && typeof h.name === "string" && /^[a-z0-9._-]+$/.test(h.name) && typeof h.publishedAt === "string");
  } catch {
    return [];
  }
}

const clip = (text: string): string => (text.length <= 600 ? text : `${text.slice(0, 599)}…`);
const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));

function readPackageIdentity(): { package: string; version: string } {
  try {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { name?: string; version?: string };
    return { package: pkg.name ?? "@graphloom/executor-github", version: pkg.version ?? "unknown" };
  } catch {
    return { package: "@graphloom/executor-github", version: "unknown" };
  }
}
