// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * The four requirements' validators: each recomputes, from the evidence alone, what the graph routes on (flow.ts), so a
 * requirement holds exactly when the graph would move on. Pure; the profile and the pull request come from the task.
 */
import type { EvidenceRecord, ValidationInput, ValidationResult, Validator } from "@graphloom/sdk";
import { pullSnapshot } from "./evidence.js";
import { checking, inspection, integration, pushing } from "./flow.js";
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
    const s = integration(t.all, snap.pull, input.candidateDigest);
    if (s.kind === "done") return passed(s.reason, [s.refresh.record.ref, s.apply.run.record.ref]);
    if (s.kind === "failed") return failed(s.reason, s.refs);
    if (s.kind === "conflicts") return failed(`the rebase left conflicts in ${s.conflicted.join(", ")} not yet resolved and refreshed on the current change`, [s.carry.record.ref]);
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
    if (s.kind === "failed") return failed(s.reason, s.refs);
    return inconclusive(s.kind === "compose" ? "the commits to push were not composed on the current change" : `the push of ${s.compose.commit.slice(0, 12)} has not settled${s.last !== undefined ? ` (last: ${s.last.outcome})` : ""}`);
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
    default:
      return undefined;
  }
}
