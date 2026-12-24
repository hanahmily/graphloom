// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * A test's hub-side connection to a managed launch's control socket (docs/design-hub-run-separation.md §3.2): reads the
 * launch record (socket and secret) from the hub directory's `scheduler.json`, retries the hello until the bootstrap has
 * bound its socket, and exposes the frames it receives.
 */
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { connectLaunch, CONTROL_PROTOCOL } from "@graphloom/hub";
import type { LaunchChannel, LaunchControlMessage } from "@graphloom/hub";
import type { HubGrantMessage } from "@graphloom/hub";
import type { HubLaunch, HubSubmission } from "@graphloom/sdk";

export interface LaunchControl {
  readonly launchId: string;
  readonly channel: LaunchChannel;
  /** Every frame the launch sent after its `status`. */
  readonly frames: LaunchControlMessage[];
  send(frame: object): Promise<void>;
  /** Waits for a frame of this type (already received or still to come). */
  receive(type: string, timeoutMs?: number): Promise<LaunchControlMessage>;
  close(): void;
}

/** The submission's current launch record, as the hub wrote it. */
export async function storedLaunch(hubDirectory: string, submissionId: string): Promise<HubLaunch> {
  const stored = JSON.parse(await readFile(path.join(hubDirectory, "scheduler.json"), "utf8")) as { submissions: Record<string, HubSubmission> };
  const launch = stored.submissions[submissionId]?.launch;
  if (launch === undefined) throw new Error(`submission ${submissionId} has no launch record`);
  return launch;
}

/** Connects like a hub: retried (default about 10 s) while the bootstrap has not yet bound its socket. */
export async function connectToLaunch(hubDirectory: string, submissionId: string, options: { secret?: string; timeoutMs?: number; retry?: boolean } = {}): Promise<LaunchControl> {
  const launch = await storedLaunch(hubDirectory, submissionId);
  if (launch.unit === undefined) throw new Error("the launch record has no unit");
  const frames: LaunchControlMessage[] = [];
  const waiters: { type: string; resolve: (frame: LaunchControlMessage) => void }[] = [];
  const onMessage = (frame: LaunchControlMessage) => {
    frames.push(frame);
    for (const waiter of waiters.splice(0)) { if (waiter.type === frame.type) waiter.resolve(frame); else waiters.push(waiter); }
  };
  const until = Date.now() + (options.timeoutMs ?? 10_000);
  let last: unknown;
  for (;;) {
    try {
      const channel = await connectLaunch({ socket: launch.unit.socket, launchId: launch.id, secret: options.secret ?? launch.unit.secret, onMessage });
      return {
        launchId: launch.id, channel, frames,
        send: (frame) => channel.send(frame as Record<string, unknown>),
        receive: (type, timeoutMs = 30_000) => {
          const seen = frames.find((frame) => frame.type === type);
          if (seen !== undefined) return Promise.resolve(seen);
          return new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error(`no ${type} frame from the launch in ${timeoutMs} ms`)), timeoutMs);
            waiters.push({ type, resolve: (frame) => { clearTimeout(timer); resolve(frame); } });
          });
        },
        close: () => channel.close(),
      };
    } catch (error) {
      last = error;
      if (options.retry === false || Date.now() > until) throw last;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
}

/** The start grant a hub sends for the submission's current launch. */
export function grantFrame(submission: HubSubmission, launch: Pick<HubLaunch, "id" | "generation" | "automatic">, override: Partial<HubGrantMessage> = {}): HubGrantMessage {
  return { protocolVersion: CONTROL_PROTOCOL, type: "grant", hubId: submission.hubId, submissionId: submission.id, runId: submission.runId, launchId: launch.id, generation: launch.generation, automatic: launch.automatic, ...override };
}

/**
 * Where a hub directory goes: a launch's control socket is `<hub dir>/launches/<launch id>/control.sock`, and a Unix socket
 * path is limited to 107 bytes, so a hub directory in a test is made under a short root.
 */
export function shortTmp(): string { return existsSync("/tmp") ? "/tmp" : os.tmpdir(); }
