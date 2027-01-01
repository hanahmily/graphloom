// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * The testing-rules check of an arbiter's proof tests (docs/design-issue-fix-graph.md,
 * "Testing rules"): when the profile declares `testing.rules` (or integration
 * tests), an independent read-only agent, on the verifier's harness, reads
 * each proof test against them before the graph runs it. A proof test that
 * breaks a rule is a problem of the ruling, which goes back to the arbiter for
 * its one revision like a citation that does not match. The rules are the
 * repository's, as data: this module names none.
 */
import type { EvidenceRecord, JobSpec } from "@graphloom/sdk";
import { ARBITRATE_STAGE, CODING_AGENT } from "./constants.js";
import { agentRuns, type AgentRun } from "./evidence.js";
import { hasRunnerList, runnerGuidance, testingGuidance, type Profile } from "./profile.js";
import { clip } from "./review-common.js";
import { roleInput } from "./roles.js";
import type { ProofTest } from "./rulings.js";

export const PROOF_RULES_CONTRACT = "proof-rules-v1";

const str = { type: "string" };
const strict = (properties: Record<string, unknown>) => ({ type: "object", additionalProperties: false, required: Object.keys(properties), properties });

/** `proof-rules-v1`: one verdict per proof test. */
export const PROOF_RULES_SCHEMA = JSON.stringify(strict({ tests: { type: "array", items: strict({ path: str, complies: { type: "boolean" }, rule: str, why: str }) } }));

export interface ProofRulesVerdict {
  path: string;
  complies: boolean;
  /** The rule a test breaks, quoted; empty when it complies. */
  rule: string;
  why: string;
}

/** Whether the profile gives proof tests rules to check. */
export const hasTestingRules = (profile: Profile): boolean => profile.testingRules.length > 0 || profile.runner.entries.some((e) => e.convention !== undefined);

/** The checks' runs: Arbitrate's read-only `verify` agent jobs, oldest first. */
export const proofRulesRuns = (evidence: EvidenceRecord[]): AgentRun[] => agentRuns(evidence, ARBITRATE_STAGE, "verify");

/** The verdicts a run returned, or why it cannot be read. */
export function parseProofRules(run: AgentRun): { verdicts: ProofRulesVerdict[] } | { problem: string } {
  if (run.status !== "completed") return { problem: `the testing-rules check of the proof tests did not finish (${run.status})` };
  const o = run.output as { tests?: unknown } | null | undefined;
  if (o === null || typeof o !== "object" || !Array.isArray(o.tests)) return { problem: "the testing-rules check of the proof tests returned no verdicts" };
  const verdicts = o.tests.flatMap((raw): ProofRulesVerdict[] => {
    const t = raw as Record<string, unknown> | null;
    if (t === null || typeof t !== "object" || typeof t.path !== "string" || typeof t.complies !== "boolean") return [];
    return [{ path: t.path.trim(), complies: t.complies, rule: typeof t.rule === "string" ? t.rule.trim() : "", why: typeof t.why === "string" ? t.why.trim() : "" }];
  });
  return { verdicts };
}

/**
 * What a check says about `tests`: undefined when every test complies, else
 * the problems, one per test that breaks a rule or has no verdict.
 */
export function proofRulesProblems(run: AgentRun, tests: readonly Pick<ProofTest, "path" | "name">[]): string[] | undefined {
  const parsed = parseProofRules(run);
  if ("problem" in parsed) return [parsed.problem];
  const problems = tests.flatMap((t) => {
    const v = parsed.verdicts.find((x) => x.path === t.path);
    if (v === undefined) return [`the testing-rules check gave no verdict on proof test ${t.name} (${t.path})`];
    if (v.complies) return [];
    return [`proof test ${t.name} (${t.path}) breaks the repository's testing rule ${v.rule !== "" ? `"${clip(v.rule, 300)}"` : "(not named)"}: ${clip(v.why || "no reason given", 600)}. Rewrite it so it follows the rule, or give no proof test`];
  });
  return problems.length > 0 ? problems : undefined;
}

/** The check's assignment: each proof test, whole, against the repository's testing rules. */
export function proofRulesInstruction(profile: Profile, tests: readonly ProofTest[]): string {
  return [
    `You check tests an independent arbiter wrote for ${profile.project} against the repository's testing rules. You did not write them. Do not modify any file in the worktree; read the code with your file tools when a test's meaning depends on it.`,
    "",
    ...testingGuidance(profile),
    ...(hasRunnerList(profile) ? ["", ...runnerGuidance(profile)] : []),
    "",
    "For each test below, decide whether it follows every rule above. A test breaks a rule when what it does contradicts the rule's words: judge what the test does (what it runs, what it connects to, what it substitutes for the real thing), not its style. When the rules do not speak to what a test does, it complies.",
    "",
    ...tests.flatMap((t) => [`Test ${t.name} in ${t.path} (it must ${t.expect} on the change; it shows: ${clip(t.shows, 400)}):`, "```", t.content.replace(/\n$/, ""), "```", ""]),
    `Your result, \`${PROOF_RULES_CONTRACT}\`: \`tests\`, one entry per test above, each \`{path, complies, rule, why}\`: the test's path as given, whether it follows every rule, the rule it breaks quoted from the list (empty when it complies), and why in a sentence or two.`,
  ].join("\n");
}

/** The check's job: a fresh read-only session on the verifier's harness. */
export function proofRulesJob(profile: Profile, assignment: string): JobSpec {
  return {
    stageId: ARBITRATE_STAGE,
    kind: "agent",
    purpose: "verify",
    readOnly: true,
    instruction: "Check the arbiter's proof tests against the repository's testing rules",
    resultSchema: PROOF_RULES_CONTRACT,
    executor: CODING_AGENT,
    input: roleInput(profile, "verifier", assignment),
    ...(profile.agent?.timeoutMs !== undefined ? { timeoutMs: profile.agent.timeoutMs } : {}),
  };
}
