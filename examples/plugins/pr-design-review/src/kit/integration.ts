// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * Carrying a change onto a moved base and resolving what git could not carry over: the parts issue-fix's Integrate
 * node (docs/design-issue-fix-graph.md, "Integrate") and pr-maintain (docs/design-pr-maintain.md) share. The resolver's
 * result contract and how it is read, conflict markers, how a base's source and its incoming commits are named, and
 * the resolver's assignment around the graph's own description of the change. Pure: no file, process or network.
 */
import type { BaseRefreshRecord } from "@graphloom/sdk";

/** The resolver's result contract. */
export const RESOLUTION_CONTRACT = "integration-resolution-v1";
/** The question an integration the graph cannot settle asks the operator (`StopSpec.question`). */
export const INTEGRATION_QUESTION = "integration-conflict";

const str = { type: "string" };
const strict = (properties: Record<string, unknown>, optional: string[] = []) => ({
  type: "object",
  additionalProperties: false,
  required: Object.keys(properties).filter((k) => !optional.includes(k)),
  properties,
});

export const RESOLUTION_SCHEMA = JSON.stringify(
  strict(
    {
      status: { type: "string", enum: ["resolved", "unresolvable"] },
      summary: str,
      files: { type: "array", items: strict({ path: str, resolution: str }) },
      question: str,
    },
    ["question"],
  ),
);

export interface Resolution {
  status: "resolved" | "unresolvable";
  summary: string;
  files: Array<{ path: string; resolution: string }>;
  question?: string;
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

/** The resolver's answer, or why it cannot be read. */
export function parseResolution(output: unknown): Resolution | { problem: string } {
  const o = object(output);
  if (o === undefined) return { problem: "the resolver returned no result" };
  if (o.status !== "resolved" && o.status !== "unresolvable") return { problem: "the resolver's status is neither resolved nor unresolvable" };
  const files = (Array.isArray(o.files) ? o.files : []).flatMap((f) => {
    const x = object(f);
    return x !== undefined && typeof x.path === "string" ? [{ path: x.path, resolution: typeof x.resolution === "string" ? x.resolution : "" }] : [];
  });
  return {
    status: o.status,
    summary: typeof o.summary === "string" ? o.summary : "",
    files,
    ...(typeof o.question === "string" && o.question.trim() !== "" ? { question: o.question.trim() } : {}),
  };
}

/** A conflict marker git leaves: a line opening or closing a conflict (`<<<<<<< ours`, `>>>>>>> theirs`). */
const MARKER = /^(?:<{7}|>{7})(?: |$)/m;
export const hasConflictMarkers = (text: string): boolean => MARKER.test(text);

/**
 * What a resolver needs from a carried-over change: the base's source, the commits it brought and every conflict with
 * both sides as diffs from the base the change was written on. A `run-base-refresh-v1` record has this shape, and so
 * has pr-maintain's own report of rebasing a pull request.
 */
export type ConflictSource = Pick<BaseRefreshRecord, "source" | "remote" | "branch" | "incoming" | "incomingTotal" | "conflicts" | "conflictTotal">;

/** Where a refresh read its base from, for messages: `origin/main`, the clone's HEAD, or the task's base. */
export function sourceName(r: Pick<BaseRefreshRecord, "remote" | "branch" | "source">): string {
  return r.remote !== undefined && r.branch !== undefined ? `${r.remote}/${r.branch}` : r.source === "local" ? "the clone's checked-out HEAD" : "the task's base";
}

const short = (commit: string): string => commit.slice(0, 12);

/** The incoming commits a refresh found, one line each, bounded. */
export function incomingLines(r: Pick<BaseRefreshRecord, "incoming" | "incomingTotal">, max = 20): string[] {
  const shown = r.incoming.slice(0, max).map((c) => `${short(c.commit)} ${c.subject}`);
  return r.incomingTotal > shown.length ? [...shown, `(and ${r.incomingTotal - shown.length} more)`] : shown;
}

/**
 * The resolver's assignment: `intro` (what the change is and where it was carried, the graph's own words), which files
 * git could not carry over, how to resolve them (as the change's implementer would, keeping both sides' intent, or
 * unresolvable with the question a maintainer must answer), the commits the new base brought, `about` (the graph's
 * description of the change: a decision record, a pull request), then both sides of every conflict.
 */
export function resolutionAssignment(args: { intro: string; refresh: ConflictSource; about: string[]; retry?: string[] }): string {
  const { refresh } = args;
  const conflicted = refresh.conflicts.map((c) => c.path);
  const more = refresh.conflictTotal > refresh.conflicts.length ? ` (and ${refresh.conflictTotal - refresh.conflicts.length} more files git lists with conflict markers)` : "";
  return [
    ...(args.retry !== undefined && args.retry.length > 0 ? ["Your last resolution did not settle the integration:", ...args.retry.map((r) => `- ${r}`), ""] : []),
    args.intro,
    `Git could not carry ${conflicted.length === 1 ? "one file" : `${conflicted.length} files`} over: ${conflicted.join(", ")}${more}. Each holds both sides between conflict markers in the working tree.`,
    "",
    "Resolve every conflict as the change's implementer would: keep the intent of both sides, the change's fix and what the new base changed. Do not drop the other side's work to make the change apply, and do not rewrite more than the conflicts need. Leave no conflict marker. Do not commit, push or create branches; edit only the conflicted files.",
    "If a conflict cannot be resolved with confidence (both sides change the same behaviour in incompatible ways, or keeping both needs a design decision), change nothing more and return status unresolvable with the question a maintainer must answer.",
    "",
    `The commits ${sourceName(refresh)} brought (newest first):`,
    ...incomingLines(refresh).map((l) => `- ${l}`),
    "",
    ...args.about,
    "",
    "Both sides of each conflict, as diffs from the base the change was written on:",
    ...refresh.conflicts.flatMap((c) => ["", `### ${c.path}`, "The change:", "```diff", c.ours || "(the change deleted the file)", "```", `What ${sourceName(refresh)} changed:`, "```diff", c.theirs, "```"]),
    "",
    `Return the ${RESOLUTION_CONTRACT} result: status (resolved or unresolvable), summary (what you kept from each side), files (each conflicted file with how you resolved it) and, when unresolvable, question.`,
  ].join("\n");
}
