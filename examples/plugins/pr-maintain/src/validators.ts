// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * The eight requirements' validators: each recomputes, from the evidence alone, what the graph routes on (flow.ts), so a
 * requirement holds exactly when the graph would move on. Pure; the profile and the pull request come from the task.
 */
import type { EvidenceRecord, ValidationInput, ValidationResult, Validator } from "@graphloom/sdk";
import { pullSnapshot } from "./evidence.js";
import { approving, type Approving } from "./approve.js";
import { approvalGate, ciApprovalWritten, describing, holding, updatedPull, updating, type ApprovePath, type HoldReason } from "./contributor.js";
import { checking, inspection, integration, pushedPull, pushHold, pushing } from "./flow.js";
import { routing } from "./route.js";
import { reminding } from "./remind.js";
import { rereviewing } from "./rereview.js";
import { reapproving } from "./reapprove.js";
import { triaging } from "./triage.js";
import { merging } from "./merge.js";
import { removalToJudge, removalTriaging } from "./removal.js";
import { loadProfile, type Profile } from "./profile.js";
import { requestedPull, type PullRef } from "./request.js";

const passed = (reason: string, evidenceRefs: string[] = []): ValidationResult => ({ status: "passed", reason, ...(evidenceRefs.length > 0 ? { evidenceRefs } : {}) });
const failed = (reason: string, evidenceRefs: string[] = []): ValidationResult => ({ status: "failed", reason, ...(evidenceRefs.length > 0 ? { evidenceRefs } : {}) });
const inconclusive = (reason: string): ValidationResult => ({ status: "inconclusive", reason });

type Task = { profile: Profile; ref: PullRef; all: EvidenceRecord[] };

/** The task's profile and pull request, and every record of the run in order (superseded candidates' first). */
function task(input: ValidationInput): Task | ValidationResult {
  const loaded = loadProfile(input.config);
  if (!loaded.ok) return failed(loaded.reason);
  const ref = requestedPull(input.request ?? "", loaded.value);
  if ("problem" in ref) return failed(ref.problem);
  return { profile: loaded.value, ref, all: [...(input.history ?? []), ...input.evidence] };
}

export const inspectedValidator: Validator = {
  evaluate(input) {
    const t = task(input);
    if (!("all" in t)) return t;
    const s = inspection(input.evidence, t.ref, t.profile, "if-present");
    if (s.kind === "done") return passed(s.reason, s.refs);
    if (s.kind === "failed") return failed(s.reason, s.refs);
    return inconclusive(`Inspect has not finished: it still needs ${s.kind === "read" ? "the pull request's read" : s.kind === "status" ? "pr-status" : `a ${s.kind}`}`);
  },
};

export const integratedValidator: Validator = {
  evaluate(input) {
    const t = task(input);
    if (!("all" in t)) return t;
    const snap = pullSnapshot(t.all, t.ref.number);
    if (snap === undefined) return inconclusive("the pull request was not read");
    const s = integration(t.all, snap.pull, t.profile, input.candidateDigest);
    if (s.kind === "done") return passed(s.reason, [s.refresh.record.ref, s.apply.run.record.ref]);
    // The contributor loop's Integrate ends in a hold for what it may not do (Hold then labels the pull request).
    if (s.kind === "held") return passed(`${s.reason}: the pull request is held (${s.hold.reason})`, s.refs);
    if (s.kind === "failed") return failed(s.reason, s.refs);
    if (s.kind === "changelog-failed") return failed(s.reason, s.refs);
    if (s.kind === "conflicts") return failed(`the rebase left conflicts in ${s.conflicted.join(", ")} not yet resolved and refreshed on the current change`, [s.carry.record.ref]);
    if (s.kind === "changelog") return inconclusive(`the changelog is not settled yet: ${s.step.reason}`);
    if (s.kind === "head-refresh") return inconclusive("the pull request's head branch was not fetched yet");
    return inconclusive(s.kind === "apply" ? "the pull request's change was not carried onto the base yet" : s.reason);
  },
};

export const checkedValidator: Validator = {
  evaluate(input) {
    const t = task(input);
    if (!("all" in t)) return t;
    const snap = pullSnapshot(t.all, t.ref.number);
    if (snap === undefined) return inconclusive("the pull request was not read");
    const s = checking(input.evidence, input.history ?? [], t.profile, snap.pull, input.candidateDigest);
    if (s.kind === "done") return passed(`${s.ran.length} check(s) passed on the rebased change`, s.refs.slice(-20));
    if (s.kind === "failed") return failed(s.failures.map((f) => f.problem).join("; "), s.failures.map((f) => f.run.record.ref));
    return inconclusive(`${s.job.instruction} have not run on the current change`);
  },
};

export const pushedValidator: Validator = {
  evaluate(input) {
    const t = task(input);
    if (!("all" in t)) return t;
    const snap = pullSnapshot(t.all, t.ref.number);
    if (snap === undefined) return inconclusive("the pull request was not read");
    const s = pushing(t.all, snap.pull, input.candidateDigest);
    if (s.kind === "done") return passed(s.reason, [s.result.record.ref]);
    if (s.kind === "queued") return passed(s.reason, s.refs);
    // The contributor loop holds a push it may not make (docs/design-pr-maintain.md §13.5).
    const held = t.profile.maintain.holds === "label" ? pushHold(s, snap.pull) : undefined;
    if (held !== undefined) return passed(`the push is held: ${held.reason}`);
    if (s.kind === "failed") return failed(s.reason, s.refs);
    return inconclusive(s.kind === "compose" ? "the commits to push were not composed on the current change" : `the push of ${s.compose.commit.slice(0, 12)} has not settled${s.last !== undefined ? ` (last: ${s.last.outcome})` : ""}`);
  },
};

/** The pull request as read, in the contributor loop; or why the validator cannot judge it. */
function contributorPull(t: Task): { pull: NonNullable<ReturnType<typeof pullSnapshot>>["pull"] } | ValidationResult {
  const snap = pullSnapshot(t.all, t.ref.number);
  if (snap === undefined) return inconclusive("the pull request was not read");
  if (t.profile.maintain.holds !== "label") return failed("the author loop (holds: stop) does not reach this node");
  return { pull: snap.pull };
}

export const describedValidator: Validator = {
  evaluate(input) {
    const t = task(input);
    if (!("all" in t)) return t;
    if (t.profile.maintain.holds !== "label") return passed("the author loop sets no labels or milestone (holds: stop)");
    const c = contributorPull(t);
    if (!("pull" in c)) return c;
    const s = describing(t.all, c.pull, t.profile);
    if (s.kind === "done") return passed(s.reason, s.refs);
    return inconclusive(`Describe has not finished: it still needs to ${s.kind === "job" ? s.job.summary : s.request.summary}`);
  },
};

export const updatedValidator: Validator = {
  evaluate(input) {
    const t = task(input);
    if (!("all" in t)) return t;
    const c = contributorPull(t);
    if (!("pull" in c)) return c;
    const s = updating(t.all, c.pull, t.profile);
    if (s.kind === "done" || s.kind === "hold") return passed(s.reason, s.refs);
    if (s.kind === "failed") return failed(s.reason, s.refs);
    return inconclusive(`Update has not settled: it still needs to ${s.job.summary}`);
  },
};

export const mergedValidator: Validator = {
  evaluate(input) {
    const t = task(input);
    if (!("all" in t)) return t;
    const c = contributorPull(t);
    if (!("pull" in c)) return c;
    // A head the queue removed is queued again only when Triage, in this run, judged that removal unrelated (§19.5).
    const judged = removalToJudge(t.all, c.pull, t.profile) ? removalTriaging(t.all, c.pull, t.profile) : undefined;
    if (judged !== undefined && judged.kind !== "requeue") return failed("the merge queue removed this head, and Triage did not judge the failure unrelated: nothing queues it again");
    const s = merging(t.all, c.pull, t.profile, undefined, false, judged);
    if (s.kind === "done") return passed(s.reason, s.refs);
    if (s.kind === "failed") return failed(s.reason, s.refs);
    return inconclusive(`Merge has not finished: it still needs to ${s.kind === "job" ? s.job.summary : s.request.summary}`);
  },
};

export const routedValidator: Validator = {
  evaluate(input) {
    const t = task(input);
    if (!("all" in t)) return t;
    const c = contributorPull(t);
    if (!("pull" in c)) return c;
    const d = describing(t.all, c.pull, t.profile);
    const s = routing(t.all, c.pull, t.profile, d.kind === "done" && d.documentsOnly);
    if (s.kind === "done") return passed(s.reason, s.refs);
    if (s.kind === "failed") return failed(s.reason, s.refs);
    return inconclusive(`Route has not finished: it still needs to ${s.job.summary}`);
  },
};

export const rereviewedValidator: Validator = {
  evaluate(input) {
    const t = task(input);
    if (!("all" in t)) return t;
    const c = contributorPull(t);
    if (!("pull" in c)) return c;
    if (t.ref.reReview !== true) return failed("the task is not a re-review check: its request does not end with (re-review check)");
    const s = rereviewing(t.all, c.pull, t.profile);
    if (s.kind === "done") return passed(s.reason, s.refs);
    if (s.kind === "failed") return failed(s.reason, s.refs);
    return inconclusive(`Re-review has not finished: it still needs to ${s.kind === "job" ? s.job.summary : s.request.summary}`);
  },
};

export const remindedValidator: Validator = {
  evaluate(input) {
    const t = task(input);
    if (!("all" in t)) return t;
    const c = contributorPull(t);
    if (!("pull" in c)) return c;
    if (t.ref.reminder !== true) return failed("the task is not an author reminder check: its request does not end with (author reminder check)");
    const s = reminding(t.all, c.pull, t.profile);
    if (s.kind === "done") return passed(s.reason, s.refs);
    if (s.kind === "failed") return failed(s.reason, s.refs);
    return inconclusive(`Remind has not finished: it still needs to ${s.kind === "job" ? s.job.summary : s.request.summary}`);
  },
};

export const reapprovedValidator: Validator = {
  evaluate(input) {
    const t = task(input);
    if (!("all" in t)) return t;
    const c = contributorPull(t);
    if (!("pull" in c)) return c;
    if (t.profile.maintain.merge?.reapproveAfterUpdate !== true) return failed("the profile does not set merge.reapproveAfterUpdate: nothing re-approves");
    // Re-approval follows the changelog merge's push in the same run (§14.6): then it is about the head the push made.
    const d = describing(t.all, c.pull, t.profile);
    const pushed = d.kind === "done" && (d.route === "update" || d.route === "integrate") ? pushedPull(t.all, c.pull, input.candidateDigest) : undefined;
    if (pushed === undefined && t.ref.reApproval !== true) return failed("the task is not a re-approval check and no changelog merge was pushed: its request does not end with (re-approval check)");
    const s = reapproving(t.all, pushed ?? c.pull, t.profile);
    if (s.kind === "done") return passed(s.reason, s.refs);
    if (s.kind === "job") return inconclusive(`Re-approval has not finished: it still needs to ${s.job.summary}`);
    return failed(s.reason, s.refs);
  },
};

export const triagedValidator: Validator = {
  evaluate(input) {
    const t = task(input);
    if (!("all" in t)) return t;
    const c = contributorPull(t);
    if (!("pull" in c)) return c;
    // A head the merge queue removed, on its way to Merge (§19.5), is not ci.triage's.
    const d = describing(t.all, c.pull, t.profile);
    if (d.kind === "done" && d.route === "merge" && removalToJudge(t.all, c.pull, t.profile)) {
      const r = removalTriaging(t.all, c.pull, t.profile);
      if (r.kind === "done" || r.kind === "requeue") return passed(r.reason, r.refs);
      return r.kind === "job" ? inconclusive(`Triage has not finished: it still needs to ${r.job.summary}`) : failed(r.reason, r.refs);
    }
    if (t.profile.maintain.ci?.triage?.enabled !== true) return failed("the profile does not enable ci.triage: nothing reruns a failed check");
    const s = triaging(t.all, c.pull, t.profile);
    if (s.kind === "done" || s.kind === "route") return passed(s.reason, s.refs);
    if (s.kind === "job") return inconclusive(`Triage has not finished: it still needs to ${s.job.summary}`);
    return failed(s.reason, s.refs);
  },
};

export const approvedValidator: Validator = {
  evaluate(input) {
    const t = task(input);
    if (!("all" in t)) return t;
    const c = contributorPull(t);
    if (!("pull" in c)) return c;
    // Behind Update, Approve goes on with the head Update made (§13.7), waiting for its runs.
    const d = describing(t.all, c.pull, t.profile);
    const updated = d.kind === "done" && (d.route === "update" || d.route === "integrate") ? updatedPull(t.all, c.pull, t.profile) : undefined;
    const pushed = d.kind === "done" && (d.route === "update" || d.route === "integrate") && updated === undefined ? pushedPull(t.all, c.pull, input.candidateDigest) : undefined;
    const after = updated ?? pushed;
    // The same gate the graph applies (§13.4): CI is never approved where the maintainer's approval is not in force.
    if (d.kind === "done") {
      const path: ApprovePath = updated !== undefined ? "update" : pushed !== undefined ? "push" : "plain";
      // A changelog merge's push that Re-approval then re-approved (§14.6) has the maintainer's approval in force again, as the graph's Approve takes it.
      const re = path === "push" && t.profile.maintain.merge?.reapproveAfterUpdate === true ? reapproving(t.all, after!, t.profile) : undefined;
      const before = re?.kind === "done" && re.outcome === "reapproved" ? { inForce: true, read: true, text: "the maintainer's approval was re-approved after the push" } : d.approval;
      const gate = approvalGate(t.all, after ?? c.pull, t.profile, path, before);
      if (gate.kind === "closed") {
        // Not approving is an outcome only on the reviews Approve itself read after the branch write, and only when nothing was approved (#578).
        if (gate.refs.length > 0 && !ciApprovalWritten(t.all)) return passed(`CI was not approved: no maintainer approval (${gate.text})`, gate.refs);
        return failed(`CI may not be approved: no maintainer approval (${gate.text})`, gate.refs);
      }
      if (gate.kind === "job") return failed("the maintainer's approval was not read again after the branch write, so CI may not be approved");
    }
    const s = approving(t.all, after ?? c.pull, t.profile, undefined, false, after !== undefined);
    if (s.kind === "done" || s.kind === "hold") return passed(s.reason, s.refs);
    if (s.kind === "failed") return failed(s.reason, s.refs);
    return inconclusive(`Approve has not finished: it still needs to ${s.job.summary}`);
  },
};

/**
 * Why the run holds, as the node before Hold decided it: Describe's conflict, Update's or Approve's hold, and the pull
 * request Hold writes about (the head Update made, when Approve held after an update).
 */
export function holdReason(all: EvidenceRecord[], pull: NonNullable<ReturnType<typeof pullSnapshot>>["pull"], profile: Profile, digest?: string): (HoldReason & { pull: typeof pull }) | undefined {
  const d = describing(all, pull, profile);
  if (d.kind !== "done") return undefined;
  const of = (hold: HoldReason | undefined, at: typeof pull = pull) => (hold === undefined ? undefined : { ...hold, pull: at });
  const approveHold = (a: Approving, at: typeof pull) => (a.kind === "hold" ? of(a.hold, a.pull ?? at) : undefined);
  if (d.route === "hold") return of(d.hold);
  // A changelog-only conflict, whether Describe saw it or GitHub's branch update reported it: Integrate, Push, then Approve for the pushed head.
  const integrate = (): (HoldReason & { pull: typeof pull }) | undefined => {
    const i = integration(all, pull, profile, digest);
    if (i.kind === "held") return of(i.hold);
    if (i.kind !== "done") return undefined;
    const held = pushHold(pushing(all, pull, digest), pull);
    if (held !== undefined) return of(held);
    const after = pushedPull(all, pull, digest);
    if (after === undefined) return undefined;
    const a = approving(all, after, profile, undefined, false, true);
    return approveHold(a, after);
  };
  if (d.route === "integrate") return integrate();
  if (d.route === "update") {
    const u = updating(all, pull, profile);
    if (u.kind === "hold") return u.hold.id === "update-conflict" && d.changelogConflict ? integrate() : of(u.hold);
    const after = updatedPull(all, pull, profile);
    if (after === undefined) return undefined;
    const a = approving(all, after, profile, undefined, false, true);
    return approveHold(a, after);
  }
  if (d.route === "approve") {
    return approveHold(approving(all, pull, profile), pull);
  }
  return undefined;
}

export const heldValidator: Validator = {
  evaluate(input) {
    const t = task(input);
    if (!("all" in t)) return t;
    const c = contributorPull(t);
    if (!("pull" in c)) return c;
    const reason = holdReason(t.all, c.pull, t.profile, input.candidateDigest);
    if (reason === undefined) return failed("nothing before Hold decided to hold this pull request");
    const s = holding(t.all, reason.pull, t.profile, reason);
    if (s.kind === "done") return passed(s.reason, s.refs);
    if (s.kind === "failed") return failed(s.reason, s.refs);
    return inconclusive(`Hold has not finished: it still needs to ${s.job.summary}`);
  },
};

export function validatorById(id: string): Validator | undefined {
  switch (id) {
    case "pr-inspected":
      return inspectedValidator;
    case "pr-integrated":
      return integratedValidator;
    case "pr-checked":
      return checkedValidator;
    case "pr-pushed":
      return pushedValidator;
    case "pr-described":
      return describedValidator;
    case "pr-updated":
      return updatedValidator;
    case "pr-approved":
      return approvedValidator;
    case "pr-merged":
      return mergedValidator;
    case "pr-routed":
      return routedValidator;
    case "pr-rereviewed":
      return rereviewedValidator;
    case "pr-reapproved":
      return reapprovedValidator;
    case "pr-triaged":
      return triagedValidator;
    case "pr-reminded":
      return remindedValidator;
    case "pr-held":
      return heldValidator;
    default:
      return undefined;
  }
}
