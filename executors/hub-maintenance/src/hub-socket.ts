// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { request } from "node:http";

/**
 * The most bytes of a hub reply this package reads. The hub's own snapshot is
 * capped at 16 MiB and `GET /v1/health` carries every submission, so this is
 * generous; a larger reply is a finding, never memory held without bound.
 */
export const MAX_HUB_REPLY_BYTES = 24 * 1024 * 1024;

/** Longest wait for one hub request when the host gives no shorter wall clock. */
export const DEFAULT_HUB_REQUEST_TIMEOUT_MS = 30_000;

/**
 * What one hub request came to. Nothing here throws: a hub that cannot be
 * reached, answers an error, or answers nonsense is a fact about the host for
 * the graph to report, so each case says whether the hub was reached and why not.
 */
export type HubReply =
  | { ok: true; status: number; body: unknown }
  | { ok: false; reachable: boolean; problem: string; status?: number; /** The request outlived its own timeout (the hub may be slow, not gone). */ timedOut?: true };

export interface HubCall {
  socket: string;
  method: "GET" | "POST";
  route: string;
  body?: unknown;
  timeoutMs: number;
  maxBytes?: number;
  signal?: AbortSignal;
}

/** Local owner-only transport over the hub's Unix socket (the same protocol as the CLI's hub client); never a TCP endpoint. */
export function hubCall(call: HubCall): Promise<HubReply> {
  const maxBytes = call.maxBytes ?? MAX_HUB_REPLY_BYTES;
  const payload = call.body === undefined ? undefined : JSON.stringify(call.body);
  return new Promise<HubReply>((resolve) => {
    let settled = false;
    const finish = (reply: HubReply): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      call.signal?.removeEventListener("abort", onAbort);
      resolve(reply);
    };
    const req = request(
      {
        socketPath: call.socket,
        path: call.route,
        method: call.method,
        headers: { "content-type": "application/json", ...(payload !== undefined ? { "content-length": Buffer.byteLength(payload) } : {}) },
      },
      (response) => {
        const status = response.statusCode ?? 500;
        const chunks: Buffer[] = [];
        let bytes = 0;
        response.on("data", (chunk: Buffer) => {
          bytes += chunk.length;
          if (bytes > maxBytes) {
            finish({ ok: false, reachable: true, status, problem: `hub reply exceeds ${maxBytes} bytes` });
            req.destroy();
            return;
          }
          chunks.push(chunk);
        });
        response.on("error", () => finish({ ok: false, reachable: false, problem: "hub reply was cut off" }));
        response.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let body: unknown;
          let parsed = true;
          try {
            body = text === "" ? {} : JSON.parse(text);
          } catch {
            parsed = false;
          }
          if (status >= 400) {
            const error = parsed && typeof body === "object" && body !== null ? (body as { error?: unknown }).error : undefined;
            finish({ ok: false, reachable: true, status, problem: `hub answered ${status}${typeof error === "string" ? `: ${error.slice(0, 300)}` : ""}` });
          } else if (!parsed) {
            finish({ ok: false, reachable: true, status, problem: "hub reply is not valid JSON" });
          } else {
            finish({ ok: true, status, body });
          }
        });
      },
    );
    const onAbort = (): void => {
      finish({ ok: false, reachable: false, problem: "hub request was aborted" });
      req.destroy();
    };
    const timer = setTimeout(() => {
      finish({ ok: false, reachable: false, timedOut: true, problem: `hub request timed out after ${call.timeoutMs} ms` });
      req.destroy();
    }, call.timeoutMs);
    if (call.signal?.aborted) onAbort();
    else call.signal?.addEventListener("abort", onAbort, { once: true });
    req.on("error", (error) => finish({ ok: false, reachable: false, problem: `cannot reach hub at ${call.socket}: ${error.message}` }));
    req.end(payload);
  });
}
