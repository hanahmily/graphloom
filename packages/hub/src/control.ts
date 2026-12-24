// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { timingSafeEqual } from "node:crypto";
import { chmod, mkdir, unlink } from "node:fs/promises";
import net from "node:net";
import path from "node:path";

/**
 * The control channel of a managed launch (docs/design-hub-run-separation.md §3.2): a Unix socket the launch listens
 * on and any hub can connect to, protocol version 2. A hub says hello with the launch ID and the launch's secret; the
 * launch answers with a `status`, then carries `grant` and `stop` from the hub and `created` and `settled` from the launch.
 * Losing the channel never stops a launch.
 */
export const CONTROL_PROTOCOL = 2;
export const CONTROL_LIMIT = 16 * 1024;

export interface LaunchStatusMessage {
  protocolVersion: 2; type: "status"; launchId: string;
  granted: boolean; created: boolean; settled: boolean;
}
export type LaunchControlMessage = Record<string, unknown> & { protocolVersion: 2; type: string };

/** Splits a stream into newline-delimited JSON frames, each bounded; a malformed or oversized frame fails it. */
export function frameReader(onFrame: (frame: LaunchControlMessage) => void, onError: (error: Error) => void): (chunk: string) => void {
  let buffer = "";
  return (chunk) => {
    buffer += chunk;
    let newline: number;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      if (Buffer.byteLength(line) > CONTROL_LIMIT) { onError(new Error("oversized managed control message")); return; }
      try {
        const frame = JSON.parse(line) as LaunchControlMessage;
        if (typeof frame !== "object" || frame === null || frame.protocolVersion !== CONTROL_PROTOCOL || typeof frame.type !== "string") throw new Error("unsupported managed protocol");
        onFrame(frame);
      } catch (error) { onError(error instanceof Error ? error : new Error(String(error))); return; }
    }
    if (Buffer.byteLength(buffer) > CONTROL_LIMIT) onError(new Error("oversized managed control message"));
  };
}

export function encodeFrame(frame: Record<string, unknown>): string {
  const bytes = `${JSON.stringify(frame)}\n`;
  if (Buffer.byteLength(bytes) > CONTROL_LIMIT) throw new Error("managed control message exceeds 16 KiB");
  return bytes;
}

/** A hub's connection to one launch. */
export interface LaunchChannel {
  readonly status: LaunchStatusMessage;
  send(frame: Record<string, unknown>): Promise<void>;
  readonly closed: boolean;
  close(): void;
}

/**
 * Connects to a launch's control socket and completes the hello. Rejects when the socket is absent or refuses, when the
 * launch refuses the secret (it closes without a status), or when no status arrives in `timeoutMs`.
 */
export function connectLaunch(options: { socket: string; launchId: string; secret: string; timeoutMs?: number; onMessage?: (frame: LaunchControlMessage) => void; onClose?: () => void }): Promise<LaunchChannel> {
  return new Promise((resolve, reject) => {
    const connection = net.createConnection(options.socket);
    connection.setEncoding("utf8");
    let done = false;
    let closed = false;
    const timer = setTimeout(() => fail(new Error("the launch did not answer its hello")), options.timeoutMs ?? 5000);
    const fail = (error: Error) => {
      if (done) return;
      done = true; clearTimeout(timer); connection.destroy();
      reject(error);
    };
    const read = frameReader((frame) => {
      if (!done) {
        if (frame.type !== "status" || frame.launchId !== options.launchId) { fail(new Error("the launch answered its hello with an unexpected message")); return; }
        done = true; clearTimeout(timer);
        resolve({
          status: frame as unknown as LaunchStatusMessage,
          get closed() { return closed || connection.destroyed; },
          send: (message) => new Promise<void>((ok, bad) => {
            if (closed || connection.destroyed) { bad(new Error("the launch control channel is closed")); return; }
            let bytes: string;
            try { bytes = encodeFrame(message); } catch (error) { bad(error as Error); return; }
            connection.write(bytes, (error) => error ? bad(error) : ok());
          }),
          close: () => connection.destroy(),
        });
        return;
      }
      options.onMessage?.(frame);
    }, (error) => { if (!done) fail(error); else connection.destroy(); });
    connection.on("data", read);
    connection.once("connect", () => { connection.write(encodeFrame({ protocolVersion: CONTROL_PROTOCOL, type: "hello", launchId: options.launchId, secret: options.secret })); });
    connection.on("error", (error) => { if (!done) fail(error); });
    connection.on("close", () => {
      closed = true;
      if (!done) fail(new Error("the launch refused the connection (wrong secret or launch)"));
      else options.onClose?.();
    });
  });
}

/** What the launch side of the channel reports at each connect. */
export interface LaunchControlServer {
  /** Sends a frame to every connected hub. */
  broadcast(frame: Record<string, unknown>): void;
  close(): Promise<void>;
}

/**
 * The launch's listener: mode 0700 directory, mode 0600 socket, one hello per connection checked against `secret`.
 * Every accepted connection first receives `status()`.
 */
export async function serveLaunchControl(options: {
  socket: string; launchId: string; secret: string;
  status(): Omit<LaunchStatusMessage, "protocolVersion" | "type" | "launchId">;
  onMessage(frame: LaunchControlMessage): void;
}): Promise<LaunchControlServer> {
  await mkdir(path.dirname(options.socket), { recursive: true, mode: 0o700 });
  await unlink(options.socket).catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error; });
  const connections = new Set<net.Socket>();
  const expected = Buffer.from(options.secret);
  const server = net.createServer((connection) => {
    connection.setEncoding("utf8");
    let authenticated = false;
    const hello = setTimeout(() => connection.destroy(), 5000);
    connection.on("error", () => undefined);
    connection.on("close", () => { clearTimeout(hello); connections.delete(connection); });
    connection.on("data", frameReader((frame) => {
      if (!authenticated) {
        const given = Buffer.from(typeof frame.secret === "string" ? frame.secret : "");
        if (frame.type !== "hello" || frame.launchId !== options.launchId || given.length !== expected.length || !timingSafeEqual(given, expected)) { connection.destroy(); return; }
        authenticated = true; clearTimeout(hello); connections.add(connection);
        connection.write(encodeFrame({ protocolVersion: CONTROL_PROTOCOL, type: "status", launchId: options.launchId, ...options.status() }));
        return;
      }
      options.onMessage(frame);
    }, () => connection.destroy()));
  });
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(options.socket, () => { server.off("error", reject); resolve(); }); });
  await chmod(options.socket, 0o600);
  return {
    broadcast(frame) {
      const bytes = encodeFrame(frame);
      for (const connection of connections) if (!connection.destroyed) connection.write(bytes, () => undefined);
    },
    async close() {
      // A frame just broadcast (`settled`) is flushed before the connection goes.
      for (const connection of connections) connection.end();
      const forced = setTimeout(() => { for (const connection of connections) connection.destroy(); }, 500);
      await new Promise<void>((resolve) => server.close(() => resolve()));
      clearTimeout(forced);
      await unlink(options.socket).catch(() => undefined);
    },
  };
}
