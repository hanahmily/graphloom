// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * Publishing a delivery (docs/design-issue-fix-graph.md, "Opening the pull request"): with the profile's
 * `delivery.openPullRequest`, once the delivery is accepted, Integrate's tail pushes the branch (`publish-branch`, the push
 * package, on the `github-push` grant) and opens the pull request (`create-pull`, on the `github` write grant). This module
 * holds the pure parts: reading what those two writes left in the evidence, and the jobs' inputs.
 */
import type { EvidenceRecord } from "@graphloom/sdk";
import type { ExecutorPin } from "@graphloom/sdk";
import { producer } from "./evidence.js";

/** Attempts of one write (a push or a pull request) whose outcome stayed unknown or failed, before the run stops. */
export const MAX_PUBLISH_ATTEMPTS = 3;

/** `owner/name`, as GitHub names a repository. */
export const REPO_FULL_NAME = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;

/** A failure that says the write may not happen here: no credential, or the package not served. */
export const NOT_ENABLED = /is not granted|github\.pushTokenEnv|github\.writeTokenEnv|does not serve executor|credential binding|github-push credential|no executor/i;

export function splitRepo(full: string): { owner: string; repo: string } {
  const [owner = "", repo = ""] = full.split("/");
  return { owner, repo };
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

/** What one write job of an executor reported: its outcome, and its summary, or the controller's failure record. */
export interface GithubResult {
  record: EvidenceRecord;
  /** Where it sits in the run's evidence. */
  index: number;
  outcome: string;
  summary: string;
  github: Record<string, unknown>;
}

/** The results of `operation` by `executor`, oldest first; a job that failed without the executor's own report is one `failed` result. */
export function githubResults(evidence: readonly EvidenceRecord[], executor: ExecutorPin, operation: string): GithubResult[] {
  const out: GithubResult[] = [];
  const reported = new Map<string, GithubResult>();
  evidence.forEach((record, index) => {
    const by = producer(record);
    if (by?.executorId !== executor.id) return;
    const payload = object(record.payload) ?? {};
    const github = object(payload.github);
    const failure = object(payload.executorFailure);
    const summary = typeof payload.summary === "string" ? payload.summary : typeof failure?.summary === "string" ? failure.summary : "";
    if (github !== undefined && github.operation === operation) {
      const result: GithubResult = { record, index, outcome: String(github.outcome ?? "failed"), summary: summary || String(github.gitError ?? ""), github };
      reported.set(by.operationId, result);
      out.push(result);
    } else if (failure !== undefined) {
      // The controller's failure record carries the job's summary: it completes the executor's own report of the same job.
      const own = reported.get(by.operationId);
      if (own === undefined) out.push({ record, index, outcome: "failed", summary, github: {} });
      else if (own.summary === "") own.summary = summary;
    }
  });
  return out;
}

/** The outcomes of a push that left the branch at the commit. */
export const PUBLISHED = ["created", "replaced", "reconciled"] as const;

/** The pull request a `create-pull` result names, when it holds one: its number and address. */
export function pullOf(result: GithubResult): { number: number; url: string; headRef?: string } | undefined {
  const pull = object(result.github.pull);
  const number = pull?.number;
  const url = pull?.url;
  if (typeof number !== "number" || typeof url !== "string" || url === "") return undefined;
  const head = object(pull?.head);
  return { number, url, ...(typeof head?.ref === "string" ? { headRef: head.ref } : {}) };
}
