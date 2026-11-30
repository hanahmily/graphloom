// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * Test doubles for the host this package talks to: a hub that answers HTTP on a
 * Unix socket, and a `docker` program that is a shell script. Tests only; the
 * real hub and the real Docker are never called from unit tests.
 */
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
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
}

const LIST_PARAMS = ["state", "graph", "repo", "key", "since", "until", "grep", "limit", "archived"];
const LIST_LIMIT_MAX = 10_000;
const HUB_STATES = ["queued", "starting", "running", "stopping", "waiting", "paused", "blocked", "succeeded", "failed", "canceled"];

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
  for (const name of query.keys()) if (!LIST_PARAMS.includes(name)) return bad(`unknown list parameter: ${name}`);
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
    },
  };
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
