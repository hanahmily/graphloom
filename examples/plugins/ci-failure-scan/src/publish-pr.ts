// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * `deliver.mode: "draft-pr"` (design §5.1): after the delivery is accepted, the local branch is pushed to the operator's fork
 * (`publish-branch`: a branch that does not exist there or stands at the commit; the default and protected branches refused) and
 * a **draft** pull request is opened into the upstream's base (`create-pull`, `draft: true`, which reads the open pull requests
 * for that head and base first and never opens a second). The plugin holds no token: each write is an executor served only on its
 * own grant. This module reads the writes' results out of the evidence and says what is next; it never dispatches anything.
 */
import type { EvidenceRecord, ExecutorPin } from "@graphloom/sdk";
import { CREATE_PULL, PUBLISH_BRANCH } from "./constants.js";
import { isObject } from "./evidence.js";

/** The outcomes of a push that left the branch at the commit. */
const PUBLISHED = new Set(["created", "replaced", "reconciled"]);
/** Most failed or unknown attempts of one write before the run stops trying. */
export const MAX_WRITE_ATTEMPTS = 2;

export interface WriteResult {
  record: EvidenceRecord;
  outcome: string;
  summary: string;
  github: Record<string, unknown>;
}

/** The results of one write executor, oldest first: its own report, or the controller's failure record of the job. */
export function writeResults(evidence: readonly EvidenceRecord[], pin: ExecutorPin, operation: string): WriteResult[] {
  const out: WriteResult[] = [];
  // The controller records a failed job twice, the executor's own report and its failure record, under one operation id: one result.
  const reported = new Map<string, WriteResult>();
  for (const record of evidence) {
    const payload = record.payload;
    if (!isObject(payload) || !isObject(payload["producer"]) || payload["producer"]["executorId"] !== pin.id) continue;
    const operationId = String(payload["producer"]["operationId"] ?? record.ref);
    const github = payload["github"];
    const failure = payload["executorFailure"];
    const summary = typeof payload["summary"] === "string" ? payload["summary"] : isObject(failure) && typeof failure["summary"] === "string" ? failure["summary"] : "";
    if (isObject(github) && github["operation"] === operation) {
      const result: WriteResult = { record, outcome: String(github["outcome"] ?? "failed"), summary: summary !== "" ? summary : String(github["gitError"] ?? ""), github };
      reported.set(operationId, result);
      out.push(result);
    } else if (failure !== undefined) {
      const own = reported.get(operationId);
      if (own === undefined) out.push({ record, outcome: "failed", summary, github: {} });
      else if (own.summary === "") own.summary = summary;
    }
  }
  return out;
}

export type PublishState =
  | { kind: "push"; input: Record<string, unknown> }
  | { kind: "pull"; input: Record<string, unknown> }
  | { kind: "done"; pull: { number: number; url: string }; pushed: string }
  /** The writes ended without a pull request, for a reason the operator reads; the local branch stands. */
  | { kind: "ended"; reason: string };

export interface PublishPlan {
  pushRepo: string;
  project: string;
  baseBranch: string;
  branch: string;
  commit: string;
  fingerprint: string;
  title: string;
  body: string;
}

const split = (repo: string): { owner: string; repo: string } => {
  const [owner, name] = repo.split("/");
  return { owner: owner!, repo: name! };
};

export const pushKey = (fp: string, commit: string): string => `ci-fix-push-${fp}-${commit.slice(0, 12)}`;
export const pullKey = (fp: string): string => `ci-fix-pull-${fp}`;

/** Where the two writes stand: the next one to run, the pull request they opened, or why they ended. `stale` is a failure the operator has resumed past. */
export function publishState(plan: PublishPlan, evidence: readonly EvidenceRecord[], stale: (r: EvidenceRecord) => boolean): PublishState {
  const head = split(plan.pushRepo);
  const upstream = split(plan.project);
  const live = (rs: WriteResult[]): WriteResult[] => rs.filter((r) => r.outcome !== "failed" || !stale(r.record));
  const pushes = live(writeResults(evidence, PUBLISH_BRANCH, "publish-branch"));
  const pushed = pushes.filter((r) => PUBLISHED.has(r.outcome) && r.github["commit"] === plan.commit && r.github["branch"] === plan.branch && r.github["repository"] === plan.pushRepo).at(-1);
  if (pushed === undefined) {
    const last = pushes.at(-1);
    if (last !== undefined && (last.outcome === "refused" || last.outcome === "rejected")) return { kind: "ended", reason: `pushing ${plan.branch} to ${plan.pushRepo} was ${last.outcome}: ${last.summary.slice(0, 300)}` };
    if (pushes.filter((r) => !PUBLISHED.has(r.outcome)).length >= MAX_WRITE_ATTEMPTS) return { kind: "ended", reason: `pushing ${plan.branch} to ${plan.pushRepo} failed or stayed unknown ${MAX_WRITE_ATTEMPTS} times: ${(last?.summary ?? "").slice(0, 300)}` };
    return { kind: "push", input: { owner: head.owner, repo: head.repo, branch: plan.branch, commit: plan.commit, idempotencyKey: pushKey(plan.fingerprint, plan.commit) } };
  }
  const pulls = live(writeResults(evidence, CREATE_PULL, "create-pull"));
  const opened = pulls.filter((r) => r.outcome === "created" || r.outcome === "reconciled").at(-1);
  const pull = opened !== undefined && isObject(opened.github["pull"]) ? opened.github["pull"] : undefined;
  if (pull !== undefined && typeof pull["number"] === "number" && pull["draft"] !== true) return { kind: "ended", reason: `pull request #${pull["number"]} is not a draft (it was marked ready, or opened as one): the run claims no draft` };
  if (pull !== undefined && typeof pull["number"] === "number" && typeof pull["url"] === "string") return { kind: "done", pull: { number: pull["number"], url: pull["url"] }, pushed: plan.commit };
  const last = pulls.at(-1);
  if (last !== undefined && last.outcome === "conflict") return { kind: "ended", reason: `an open pull request for ${plan.pushRepo.split("/")[0]}:${plan.branch} already exists and this run did not open it: ${last.summary.slice(0, 200)}` };
  if (pulls.filter((r) => r.outcome !== "created" && r.outcome !== "reconciled").length >= MAX_WRITE_ATTEMPTS) return { kind: "ended", reason: `opening the draft pull request failed or stayed unknown ${MAX_WRITE_ATTEMPTS} times: ${(last?.summary ?? "").slice(0, 300)}` };
  return { kind: "pull", input: { owner: upstream.owner, repo: upstream.repo, head: `${head.owner}:${plan.branch}`, base: plan.baseBranch, title: plan.title.slice(0, 250), body: plan.body, draft: true, idempotencyKey: pullKey(plan.fingerprint) } };
}
