// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * Test doubles for the host this package talks to: a hub that answers HTTP on a
 * Unix socket, and a `docker` program that is a shell script. Tests only; the
 * real hub and the real Docker are never called from unit tests.
 */
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import os from "node:os";
import path from "node:path";

export interface FakeHubRequest {
  method: string;
  url: string;
  body: unknown;
}

/** What a fake hub route answers: a JSON body with a status, or raw bytes, or nothing at all (a hung hub). */
export type FakeHubReply = { status?: number; body: unknown } | { raw: string | Buffer; status?: number } | { hang: true };

export interface FakeHub {
  /** The socket path (short enough for a Unix socket). */
  socket: string;
  requests: FakeHubRequest[];
  close(): Promise<void>;
}

/** A hub on a fresh socket under a short temporary directory, answering each request with `handler`. */
export async function startFakeHub(handler: (request: FakeHubRequest) => FakeHubReply): Promise<FakeHub> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hm-"));
  const socket = path.join(dir, "h.sock");
  const requests: FakeHubRequest[] = [];
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      const request: FakeHubRequest = { method: req.method ?? "GET", url: req.url ?? "/", body: text === "" ? undefined : JSON.parse(text) };
      requests.push(request);
      const reply = handler(request);
      if ("hang" in reply) return;
      if ("raw" in reply) {
        res.writeHead(reply.status ?? 200, { "content-type": "application/json" });
        res.end(reply.raw);
        return;
      }
      res.writeHead(reply.status ?? 200, { "content-type": "application/json" });
      res.end(JSON.stringify(reply.body));
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socket, resolve);
  });
  return {
    socket,
    requests,
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(dir, { recursive: true, force: true });
    },
  };
}

/** What a fake hub holds for its list route: live submissions, the archive index and each live submission's request summary. */
export interface FakeHubData {
  submissions: Record<string, any>[];
  archive: Record<string, any>[];
  summaries?: Record<string, { graph?: string; digest?: string; firstLine?: string }>;
  /** The hub's answer to `unpurged=true`; absent: a hub older than that parameter, which refuses it. */
  unpurged?: { total: number; refused: { id: string; reason: string }[]; unindexed: { id: string; runId: string; archivedBy: string }[] };
}

const LIST_PARAMS = ["state", "graph", "repo", "key", "since", "until", "grep", "limit", "archived"];
const LIST_LIMIT_MAX = 10_000;
const HUB_STATES = ["queued", "starting", "running", "exiting", "stopping", "waiting", "paused", "blocked", "succeeded", "failed", "canceled"];

/**
 * `GET /v1/submissions?...` as the real hub answers it (apps/graphloom/src/hub-history.ts
 * `parseListQuery` and `searchHub`): unknown or malformed parameters are a 400; live
 * submissions and (with `archived=true`) archive entries are filtered by state, graph
 * and the inclusive `since`/`until` bounds on `acceptedAt`, merged newest acceptance
 * first, cut to `limit`, and `matched` counts the rows before the cut. Archive entries
 * stay in the answer after a purge (their `purgedAt` is just a field), and an entry whose
 * submission is still live is skipped.
 */
export function hubListReply(data: FakeHubData, url: string): FakeHubReply {
  const query = new URL(`http://hub${url}`).searchParams;
  const bad = (error: string): FakeHubReply => ({ status: 400, body: { error } });
  for (const name of query.keys()) if (!LIST_PARAMS.includes(name) && !(name === "unpurged" && data.unpurged !== undefined)) return bad(`unknown list parameter: ${name}`);
  const states = query.getAll("state");
  for (const state of states) if (!HUB_STATES.includes(state)) return bad(`state must be one of ${HUB_STATES.join(", ")}`);
  const time = (name: string): number | undefined => {
    const value = query.get(name);
    return value === null ? undefined : Date.parse(value);
  };
  for (const name of ["since", "until"]) if (query.has(name) && !Number.isFinite(time(name))) return bad(`${name} must be an ISO time`);
  const limitText = query.get("limit");
  const limit = limitText === null ? undefined : Number(limitText);
  if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1 || limit > LIST_LIMIT_MAX)) return bad(`limit must be an integer from 1 to ${LIST_LIMIT_MAX}`);
  const archivedFlag = query.get("archived");
  if (archivedFlag !== null && !["true", "false"].includes(archivedFlag)) return bad("archived must be true or false");
  const graph = query.get("graph");
  const since = time("since");
  const until = time("until");
  const keep = (row: { state: string; acceptedAt: string; graph?: string }): boolean => {
    if (states.length > 0 && !states.includes(row.state)) return false;
    if (graph !== null && row.graph !== graph) return false;
    const accepted = Date.parse(row.acceptedAt);
    if (since !== undefined && accepted < since) return false;
    if (until !== undefined && accepted > until) return false;
    return true;
  };
  const summaries = data.summaries ?? {};
  const live = data.submissions.filter((item) => keep({ state: item.state, acceptedAt: item.acceptedAt, ...(summaries[item.id]?.graph !== undefined ? { graph: summaries[item.id]!.graph! } : {}) }));
  const liveIds = new Set(data.submissions.map((item) => item.id));
  const archived = archivedFlag === "true" ? data.archive.filter((entry) => !liveIds.has(entry.id) && keep(entry as { state: string; acceptedAt: string; graph?: string })) : [];
  const rows = [
    ...live.map((item) => ({ at: item.acceptedAt as string, id: item.id as string, live: item as Record<string, any> | undefined, entry: undefined as Record<string, any> | undefined })),
    ...archived.map((entry) => ({ at: entry.acceptedAt as string, id: entry.id as string, live: undefined, entry })),
  ];
  rows.sort((a, b) => Date.parse(b.at) - Date.parse(a.at) || b.id.localeCompare(a.id));
  const kept = limit !== undefined ? rows.slice(0, limit) : rows;
  const submissions = kept.flatMap((row) => (row.live ? [row.live] : []));
  return {
    body: {
      hubId: "fake", maxConcurrentRuns: 2, occupiedSlots: 0,
      submissions,
      summaries: Object.fromEntries(submissions.flatMap((item) => (summaries[item.id] !== undefined ? [[item.id, summaries[item.id]]] : []))),
      matched: rows.length,
      ...(archivedFlag === "true" ? { archived: kept.flatMap((row) => (row.entry ? [row.entry] : [])) } : {}),
      ...(query.get("unpurged") === "true" ? { unpurged: data.unpurged } : {}),
    },
  };
}

const TERMINAL = ["succeeded", "failed", "canceled"];
const SUBMISSION_ROUTE = /^\/v1\/submissions\/([^/?]+)(?:\/(snapshot|pause|resume|cancel|archive|policy|logs|purge))?$/;

/** A live submission as the hub's detail route answers it (the fields the executors read, plus the ones the list route filters on). */
export function fakeSubmission(fields: { id: string; state: string; updatedAt: string } & Record<string, unknown>): Record<string, any> {
  return {
    runId: `run-${fields.id}`, acceptedAt: "2026-10-01T00:00:00.000Z", queueSequence: 1, requestDigest: "d", contentDigest: "c",
    input: { repoPath: "/repo", taskPath: "/t.yaml" }, ...fields,
  };
}

/** An archive-index entry as the hub keeps it. */
export function fakeArchiveEntry(fields: { id: string; state: string; archivedAt: string } & Record<string, unknown>): Record<string, any> {
  return {
    archived: true, runId: `run-${fields.id}`, acceptedAt: "2026-10-01T00:00:00.000Z", settledAt: fields.archivedAt,
    repoPath: "/repo", taskPath: "/t.yaml", requestDigest: "d", ...fields,
  };
}

export interface FakeHubModelOptions {
  /** The clock `archivedAt` and `purgedAt` are stamped with. */
  now?: () => string;
  /** Purge refusals by submission id: what the hub's purge, and its dry run, answers (409) unless the request carries `force: true`. */
  purgeRefusals?: Record<string, string>;
  /** Submission ids whose run files are already gone from the disk (the hub answers `alreadyPurged`, and a first purge still marks `purgedAt`). */
  purgeNoFiles?: string[];
  /** Bytes a real purge of an id frees (default 4096). */
  purgeBytes?: Record<string, number>;
  /** Submission ids whose list/detail/archive/purge calls fail with a 503, as a hub shutting down answers. */
  unavailableAfter?: { requests: number };
}

/**
 * A hub that keeps state, mirroring the routes the write executors use as apps/graphloom/src/hub-server.ts
 * and packages/hub/src/hub.ts answer them:
 * - `GET /v1/submissions/:id` (a live submission by id or run id; an archived one is a 404 that says it is
 *   archived, or a 410 once purged; an unknown id is a 404) and the list route (`hubListReply`);
 * - `POST /v1/submissions/:id/archive`: body keys `commandId` only (else 400); an already archived id (by id or
 *   run id) answers its tombstone; a live submission that is not terminal and drained is a 400; an unknown id a 404;
 *   a successful archive moves the record from `data.submissions` to `data.archive`;
 * - `POST /v1/submissions/:id/purge`: body keys `dryRun` and `force` only, both boolean (else 400); a live
 *   submission is a 409, an unknown id a 404; an archived one is purged (or, with `dryRun`, measured), marks
 *   `purgedAt` in the index and a repeat answers `alreadyPurged` with the first time; a refusal in
 *   `purgeRefusals` is a 409 unless `force` is true, for a dry run too (the real hub's dry run makes the same
 *   checks); an id in `purgeNoFiles` has no files on disk: a dry run and a first purge answer `alreadyPurged`
 *   (the first purge with the `purgedAt` it has just set).
 * An empty request body is `{}`, as it is on the real hub (so an empty purge body is a REAL purge).
 */
export function fakeHubModel(data: FakeHubData, options: FakeHubModelOptions = {}): (request: FakeHubRequest) => FakeHubReply {
  const now = options.now ?? (() => new Date().toISOString());
  let served = 0;
  const err = (status: number, error: string): FakeHubReply => ({ status, body: { error } });
  const archivedOf = (id: string) => data.archive.find((entry) => entry.id === id || entry.runId === id);
  const liveOf = (id: string) => data.submissions.find((item) => item.id === id) ?? data.submissions.find((item) => item.runId === id);
  const noticeOf = (id: string): FakeHubReply | undefined => {
    const entry = archivedOf(id);
    if (entry === undefined) return undefined;
    return entry.purgedAt !== undefined
      ? err(410, `submission ${entry.id} (run ${entry.runId}) is archived and its run files were purged at ${entry.purgedAt}; hub list --archived shows its archive entry`)
      : err(404, `submission ${entry.id} is archived; its run stays at /hub/runs/${entry.runId} (graphloom inspect ${entry.runId}); hub list --archived shows its archive entry`);
  };
  const keysOk = (body: unknown, keys: string[]): string | undefined => {
    if (body !== undefined && (typeof body !== "object" || body === null || Array.isArray(body))) return "request must be an object";
    for (const key of Object.keys((body ?? {}) as object)) if (!keys.includes(key)) return `unknown request field: ${key}`;
    return undefined;
  };
  return (request) => {
    served += 1;
    if (options.unavailableAfter !== undefined && served > options.unavailableAfter.requests) return err(503, "hub is shutting down");
    const url = new URL(`http://hub${request.url}`);
    if (url.pathname === "/v1/submissions" && request.method === "GET") return hubListReply(data, request.url);
    const match = SUBMISSION_ROUTE.exec(url.pathname);
    if (match === null) return err(404, "unknown hub endpoint");
    const id = decodeURIComponent(match[1]!);
    const action = match[2];
    const body = (request.body ?? {}) as Record<string, unknown>;
    if (request.method === "POST" && action === "archive") {
      const bad = keysOk(request.body, ["commandId"]);
      if (bad !== undefined) return err(400, bad);
      const entry = archivedOf(id);
      if (entry !== undefined) return { status: 202, body: { archived: true, id: entry.id, runId: entry.runId, requestDigest: entry.requestDigest, contentDigest: "c" } };
      const live = liveOf(id);
      if (live === undefined) return err(404, `unknown hub submission ${id}`);
      if (!TERMINAL.includes(live.state) || (live.launch !== undefined && live.launch !== null)) return err(400, "only terminal drained submissions can be archived");
      data.archive.push(fakeArchiveEntry({ id: live.id, runId: live.runId, state: live.state, acceptedAt: live.acceptedAt, settledAt: live.updatedAt, archivedAt: now() }));
      data.submissions.splice(data.submissions.indexOf(live), 1);
      return { status: 202, body: { archived: true, id: live.id, runId: live.runId, requestDigest: live.requestDigest, contentDigest: live.contentDigest } };
    }
    if (request.method === "POST" && action === "purge") {
      const bad = keysOk(request.body, ["dryRun", "force"]);
      if (bad !== undefined) return err(400, bad);
      for (const name of ["dryRun", "force"]) if (body[name] !== undefined && typeof body[name] !== "boolean") return err(400, `${name} must be a boolean`);
      const entry = archivedOf(id);
      if (entry === undefined) {
        const live = liveOf(id);
        if (live === undefined) return err(404, `unknown hub submission ${id}`);
        return err(409, `submission ${live.id} is ${live.state}, not archived: hub purge removes only archived submissions' run files; ${TERMINAL.includes(live.state) && !live.launch ? `archive it first (graphloom hub archive ${live.id})` : "cancel it or let it finish, then archive it"}`);
      }
      const report = { id: entry.id, runId: entry.runId, stateDir: `/hub/runs/${entry.runId}` };
      if (entry.purgedAt !== undefined) return { body: { ...report, bytes: 0, alreadyPurged: true, ...(body["dryRun"] === true ? { dryRun: true } : {}), purgedAt: entry.purgedAt } };
      const dry = body["dryRun"] === true;
      // No state directory: nothing to refuse and nothing to remove. A dry run says so; a real purge still marks the entry.
      if (options.purgeNoFiles?.includes(entry.id) === true) {
        if (dry) return { body: { ...report, bytes: 0, alreadyPurged: true, dryRun: true } };
        entry.purgedAt = now();
        return { body: { ...report, bytes: 0, alreadyPurged: true, purgedAt: entry.purgedAt } };
      }
      const bytes = options.purgeBytes?.[entry.id] ?? 4096;
      // A dry run makes the checks the purge makes (a dirty worktree, extra commits, a live controller): the hub refuses it too.
      const refusal = options.purgeRefusals?.[entry.id];
      if (refusal !== undefined && body["force"] !== true) return err(409, refusal);
      if (dry) return { body: { ...report, bytes, dryRun: true } };
      entry.purgedAt = now();
      return { body: { ...report, bytes, purgedAt: entry.purgedAt } };
    }
    if (request.method === "GET" && action === undefined) {
      const live = liveOf(id);
      if (live !== undefined) return { body: live };
      return noticeOf(id) ?? err(404, `unknown hub submission ${id}`);
    }
    return err(404, "unknown hub endpoint");
  };
}

/** A container the fake docker knows: `labels` as docker inspect reports them, `status` as its `State.Status`. */
export interface FakeContainer {
  id: string;
  name: string;
  labels?: Record<string, string>;
  status: "exited" | "created" | "dead" | "running" | "restarting" | "paused";
}

/**
 * A `docker` that keeps containers on disk and answers what the executors ask of it, as the real CLI does:
 * `inspect [--type container] <ref>` prints a JSON array holding the container (by id or name) or fails
 * with "No such container"; `rm [-v] [-f] <ref>` removes a container, refuses a running one without `-f`
 * and fails with "No such container" for one that is gone. Every call is logged (`calls`).
 */
export async function writeFakeDockerContainers(containers: FakeContainer[]): Promise<FakeDocker> {
  const body = [
    'dir=$(dirname "$0")',
    'lookup() { while read -r ref file; do [ "$ref" = "$1" ] && [ ! -e "$dir/gone/$file" ] && echo "$file" && return 0; done < "$dir/refs.txt"; return 1; }',
    'cmd="$1"; shift',
    'for last in "$@"; do :; done',
    'case "$cmd" in',
    '  inspect) f=$(lookup "$last") || { echo "Error: No such container: $last" >&2; exit 1; }; cat "$dir/c/$f.json" ;;',
    '  rm) f=$(lookup "$last") || { echo "Error response from daemon: No such container: $last" >&2; exit 1; }',
    '      force=no; for a in "$@"; do case "$a" in -f|--force) force=yes ;; esac; done',
    '      if [ -e "$dir/c/$f.live" ] && [ "$force" = no ]; then echo "Error response from daemon: cannot remove container $last: container is running: stop the container before removing or force remove" >&2; exit 1; fi',
    '      mkdir -p "$dir/gone"; : > "$dir/gone/$f"; echo "$last" ;;',
    '  *) echo "fake docker: unsupported $cmd" >&2; exit 2 ;;',
    "esac",
  ].join("\n");
  const fake = await writeFakeDocker(body);
  await mkdir(path.join(fake.dir, "c"), { recursive: true });
  const refs: string[] = [];
  for (const container of containers) {
    const live = ["running", "restarting", "paused"].includes(container.status);
    await writeFile(
      path.join(fake.dir, "c", `${container.id}.json`),
      JSON.stringify([{ Id: container.id, Name: `/${container.name}`, State: { Status: container.status, Running: container.status === "running" || container.status === "restarting" }, Config: { Labels: container.labels ?? {} } }]),
      "utf8",
    );
    if (live) await writeFile(path.join(fake.dir, "c", `${container.id}.live`), "", "utf8");
    refs.push(`${container.id} ${container.id}`, `${container.name} ${container.id}`);
  }
  await writeFile(path.join(fake.dir, "refs.txt"), `${refs.join("\n")}\n`, "utf8");
  return fake;
}

export interface FakeDocker {
  /** A directory holding the fake `docker`; put it first on `PATH`. */
  dir: string;
  /** Every invocation's arguments, space-joined, one invocation per line, in this file. */
  calls: string;
  close(): Promise<void>;
}

/** A `docker` program running `body` (a POSIX shell script; `"$@"` are its arguments). */
export async function writeFakeDocker(body: string): Promise<FakeDocker> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hmd-"));
  const calls = path.join(dir, "calls.log");
  const script = `#!/bin/sh\nprintf '%s\\n' "$*" >> '${calls}'\n${body}\n`;
  await writeFile(path.join(dir, "docker"), script, "utf8");
  await chmod(path.join(dir, "docker"), 0o755);
  return { dir, calls, close: () => rm(dir, { recursive: true, force: true }) };
}
