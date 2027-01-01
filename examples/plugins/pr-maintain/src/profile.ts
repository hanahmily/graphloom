// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * pr-maintain's profile (docs/design-pr-maintain.md §5): the task's config is the issue-fix profile the pull request's
 * run used, or a profile set holding it. The issue-fix profile is read by issue-fix's own parser, shared through the
 * review kit (kit/fixprofile.ts), so the checks pr-maintain runs again are exactly the ones issue-fix declares; a set
 * may add pr-maintain's own settings under `graphs["pr-maintain"]`. Nothing here is read by the controller.
 */
import { parseProfile, ProfileError as FixProfileError, type Profile as FixProfile } from "./kit/fixprofile.js";

/** When a pull request needs its head brought up: `behind` (strict status checks), or only when it `conflicting` (a merge queue). */
export type MaintainWhen = "behind" | "conflicting";

/** Which open pull requests a loop keeps current (`graphs["pr-maintain"].loop`). */
export interface MaintainLoop {
  /** The login whose pull requests the loop keeps: the one the issue-fix runs' pull requests are opened as. */
  author: string;
  /** Only pull requests into this base branch. */
  base?: string;
  /** `any`: at least one of these labels (when non-empty); `none`: none of these. */
  labels?: { any?: string[]; none?: string[] };
  /** Only pull requests whose head branch starts with this, such as `fix/`. */
  headPrefix?: string;
  /** Keep draft pull requests too; default false. */
  drafts?: boolean;
  /** Contributor loop only: treat `author`'s pull requests like everybody else's (default false: they are the author loop's). */
  includeAuthor?: boolean;
}

/**
 * Who the graph keeps current and how it handles what it cannot do (docs/design-pr-maintain.md §13.1): `stop` (the
 * default) is the author loop, `loop.author`'s pull requests, a stop for the operator on anything the graph cannot do;
 * `label` is the contributor loop, every other author's pull requests, which ends what it cannot do with the `hold`
 * node (one comment, no label; the name `label` is historical) and never runs a resolver or a local check.
 */
export type Holds = "stop" | "label";

export interface MaintainSection {
  when: MaintainWhen;
  holds: Holds;
  loop?: MaintainLoop;
  /** Reminding a contributor who does not answer (§23, 0.29.0), contributor loop only: off unless `enabled`. */
  reminder?: ReminderConfig;
  /**
   * Kind labels by kind (`feature`, `fix`): a closing issue's labels in these lists are the pull request's kind labels.
   * `titleTypes` maps a conventional-commit type of the title to `"feature"`, `"fix"` (then the first label of that routing
   * list the repository has) or a label name; its entries override the built-in map type by type (§13.3).
   */
  routing?: { feature?: string[]; fix?: string[]; titleTypes?: Record<string, string> };
  /** Area labels: a path glob (`**` crosses directories) over the changed files, and the label it gives. */
  areas?: Array<{ glob: string; label: string }>;
  /** Path globs of document files: a pull request every changed file of which matches is documents-only. */
  documents?: string[];
  /** The open milestone's title a pull request gets when it has none and its closing issue none either. */
  milestone?: { default?: string };
  /**
   * How GitHub updates a contributor's behind branch: a merge commit (the default) or a rebase; and which behind branches are
   * kept current (§13.4): `approved` (the default) only one the maintainer approved or `gl:review-passed` marks as about to
   * merge, `all` every behind one, with CI approved only for a pull request the maintainer's approval is in force on.
   * `skipWhileLabels` (0.14.0): a pull request carrying one of these labels has a review queued or running, and neither the
   * branch update nor the changelog merge moves its head meanwhile. Since 0.16.0 the default is `[]`: a review pins the commit it
   * started on and finishes it whatever happens to the head (docs/design-pr-maintain.md §13.4.1), so there is no lock between the
   * loops; an operator who wants the pause names the labels. See `pendingReviewLabel`.
   */
  update?: { method: "merge" | "rebase"; scope: "approved" | "all"; skipWhileLabels?: string[] };
  /**
   * Approving contributors' workflow runs (docs/design-pr-maintain.md §13.7): off unless `autoApprove` is true, the
   * operator's statement that the repository's CI is safe to run on untrusted code; then only runs of the workflow files
   * `trustedWorkflows` lists, and only under every other condition of the trust policy. `protectedPaths` (0.13.1,
   * optional) replaces the fix profile's `protectedPaths` for condition 4 (the diff check) only; unset, that list is
   * used. `.github/` and what the trusted workflows run hold the pull request whatever it says.
   */
  ci?: { autoApprove: boolean; trustedWorkflows: string[]; protectedPaths?: string[]; /** 0.17.0 (§17.3): approve a waiting pull request's runs under the trust policy without the maintainer's approval of the head, so CI runs before any review. */ approveBeforeReview?: boolean; /** 0.26.0 (§21): `"approved"`: runs are approved, on every path, only while the pull request's approval is in force; absent for `"policy"`, the default. */ approveWhen?: "approved"; /** 0.27.0 (§22.2): a run held only because it uses an older version of the workflow files gets a fresh one, by merging the base into the branch. */ freshRun?: boolean; /** 0.19.0 (§18): rerun the failed jobs of a failed check that is unrelated to the pull request, once per head and failure fingerprint. */ triage?: TriageConfig };
  /**
   * Describe's classifier (§13.3): a read-only agent job that picks the kind label a pull request lacks, among the labels
   * `routing` names, from its title, description and a bounded diff. Off unless this section is present.
   */
  classify?: { harness: string; model?: string; effort?: string; timeoutMs?: number; maxPatchBytes: number };
  /**
   * Merging a pull request the maintainer approved (docs/design-pr-maintain.md §14), contributor loop only: absent, the graph
   * never routes to Merge. `enabled` false records "merge-ready" without merging; `dryRun` composes the message and records
   * "would merge" without writing; `blockLabels` are labels that stop a merge; `summarizer` is the agent that rewrites the
   * squash commit's message (without it the pull request's own title is used).
   */
  merge?: { enabled: boolean; dryRun: boolean; blockLabels: string[]; /** `"committer"`: a pull request the maintainer wrote counts as approved when another committer approved its head (0.9.0). */ selfApproval?: "committer"; /** 0.18.0 (§14.6): approve again, as the maintainer, a pull request whose approval a push dismissed and whose change is unchanged. */ reapproveAfterUpdate?: boolean; /** 0.27.0 (§22.2): restore the maintainer's approval of the exact previous head that a fresh run's own merge of the base dismissed, the diff being exactly the same; nothing else. */ reapproveBaseMerge?: boolean; /** 0.24.0 (§19): `"queue"` adds a merge-ready pull request to GitHub's merge queue instead of squash-merging it; absent for `"direct"`, the default. */ via?: "queue"; /** With `via: "queue"` only. `maxQueued`: entries this loop keeps in a base's queue at a time; `firstLabel`: pull requests with it are added first. */ queue?: { maxQueued: number; firstLabel?: string }; summarizer?: { harness: string; model?: string; effort?: string; timeoutMs?: number } };
  /**
   * Routing a prepared pull request to the stage that acts next (docs/design-pr-maintain.md §15; it folds in pr-triage),
   * contributor loop only: absent or `enabled` false, the graph never routes. `dryRun` reads and decides and records
   * "would move it to ..." without writing a label or a comment.
   */
  route?: { enabled: boolean; dryRun: boolean; /** 0.26.0 (§21): `"ignore"`: Route, Re-review and Advance neither wait for CI nor read it; absent for `"wait"`, the default. */ ci?: "ignore"; /** 0.17.0 (§17): a fix goes to `gl:intake-review` first too. */ intakeFirst?: boolean; /** 0.17.0 (§17.2): a clean review of the head advances the pull request to the next stage. */ advance?: AdvanceConfig; reReview?: ReReviewConfig; /** 0.20.0 (§15.7): what Route does with a pull request Describe left without a kind label. */ unknownKind?: UnknownKind; /** 0.21.0 (§15.8): false keeps `loop.author`'s own pull requests out of intake and code review, not out of CI triage (absent: true). */ includeAuthor?: boolean };
}

/**
 * `ci.triage.scope` (0.23.0, §18.7): whose unrelated failures are rerun. `"all"` (absent: the same): every prepared pull request's.
 * `"approved"`: only one whose head is approved, as `update.scope: "approved"` and Merge count it.
 */
export type TriageScope = "all" | "approved";

/** `ci.triage` (§18): off unless `enabled`; `dryRun` classifies and records "would rerun" without writing; at most `maxRerunsPerDay` reruns per pull request per 24 hours. */
export interface TriageConfig {
  enabled: boolean;
  dryRun: boolean;
  maxRerunsPerDay: number;
  scope?: TriageScope;
}

/** `route.advance` (§17.2): off unless `enabled`; `dryRun` records "would move it to ..." without writing. */
/** `route.unknownKind` (§15.7). */
export type UnknownKind = "wait" | "lean" | "feature";
export interface AdvanceConfig {
  enabled: boolean;
  dryRun: boolean;
}

/**
 * Asking for a re-review once the author answered a review's open items (docs/design-pr-maintain.md §16, 0.15.0), contributor
 * loop only, off unless `enabled`. `dryRun` judges and records "would add gl:code-review" without writing. `quietMinutes`: the
 * loop lists a pull request only this long after the author's last commit (default 60). `maxCodeReviews`: no request once
 * GraphLoom posted this many code reviews on the pull request, however started (default 3). `allowOpen`: items the judge may
 * call not addressed and still route (default 0: every open item addressed or answered). `onReply` (0.28.0, §16.6): the author's replies
 * since the review count as a response too, without a commit; off, the default, only commits do. `reviewer`: the login GraphLoom's
 * reviews are posted as (default `loop.author`). `judge`: the read-only agent that judges each open item (harness default the
 * issue-fix profile's `harnesses.reviewer`).
 */
export interface ReReviewConfig {
  enabled: boolean;
  dryRun: boolean;
  quietMinutes: number;
  maxCodeReviews: number;
  /** 0.17.0 (§17.4): the round cap of the intake stage, beside `maxCodeReviews` (default 3). */
  maxIntakeReviews: number;
  allowOpen: number;
  /** 0.28.0 (§16.6): true only when the profile asks for it. */
  onReply?: true;
  reviewer?: string;
  judge: { harness?: string; model?: string; effort?: string; timeoutMs?: number; maxPatchBytes: number };
}

/**
 * Reminding an author who does not answer (docs/design-pr-maintain.md §23, 0.29.0), contributor loop only, off unless `enabled`.
 * `dryRun` decides and records the comment it would post, and writes nothing. `remindDays`, `reportDays` and `readyToCloseDays`: the
 * waiting period's ages in days (defaults 7, 14 and 30) at which the author gets the one reminder, and the loop says that the pull
 * request is the maintainer's to decide, and that it is ready to close. `holdLabels`: labels that put a pull request on hold, beside
 * `gl:needs-maintainer` and `merge.blockLabels`. `text`: the reminder, with `{author}`, `{what}` (review or comment) and `{link}`.
 * `judge`: the read-only agent that says whether a maintainer's plain comment asks the author for something (harness default the
 * issue-fix profile's `harnesses.reviewer`).
 */
export interface ReminderConfig {
  enabled: boolean;
  dryRun: boolean;
  remindDays: number;
  reportDays: number;
  readyToCloseDays: number;
  holdLabels: string[];
  text: string;
  judge: { harness?: string; model?: string; effort?: string; timeoutMs?: number };
}

/** The reminder's default text: public, for a contributor who knows nothing of GraphLoom; it names no deadline and no closing. */
export const REMINDER_TEXT =
  "Hi @{author}, thank you for your work on this pull request! [This {what}]({link}) is still waiting for an answer from you. Do you plan to continue with it, or would some help be useful? A short reply is enough.";

export interface Profile {
  /** The issue-fix profile, as issue-fix reads it. */
  fix: FixProfile;
  maintain: MaintainSection;
  /** The repository the pull requests are in: the issue-fix profile's `project`. */
  owner: string;
  repo: string;
}

export class ProfileError extends Error {
  constructor(message: string) {
    super(`pr-maintain profile: ${message}`);
    this.name = "ProfileError";
  }
}

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const NAME = /^[A-Za-z0-9_.-]{1,100}$/;
const LOGIN = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}(\[bot\])?$/;
/** A branch name git accepts as a plain name: no leading `-`, no `..`, no trailing `/` or `.lock`. */
export const isBranchName = (b: string): boolean => /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/.test(b) && !b.includes("..") && !b.endsWith("/") && !b.endsWith(".lock") && !b.includes("//");

function need(ok: boolean, message: string): void {
  if (!ok) throw new ProfileError(message);
}

function onlyKeys(o: Record<string, unknown>, where: string, allowed: readonly string[]): void {
  for (const key of Object.keys(o)) need(allowed.includes(key), `${where}.${key} is not a field; the fields are ${allowed.join(", ")}`);
}

/** The task config's pr-maintain settings: a profile set's `graphs["pr-maintain"]`, or none (the defaults). */
function section(config: Record<string, unknown>): MaintainSection {
  const graphs = config.graphs;
  const raw = isObject(graphs) ? graphs["pr-maintain"] : undefined;
  if (raw === undefined) return { when: "behind", holds: "stop" };
  need(isObject(raw), 'graphs["pr-maintain"] must be an object such as { "when": "behind", "loop": { "author": "<login>" } }');
  const s = raw as Record<string, unknown>;
  onlyKeys(s, 'graphs["pr-maintain"]', ["when", "holds", "loop", "routing", "areas", "documents", "milestone", "update", "ci", "classify", "merge", "route", "reminder"]);
  need(s.when === undefined || s.when === "behind" || s.when === "conflicting", 'graphs["pr-maintain"].when must be "behind" (strict status checks) or "conflicting" (a merge queue)');
  need(s.holds === undefined || s.holds === "stop" || s.holds === "label", 'graphs["pr-maintain"].holds must be "stop" (the author loop: loop.author\'s pull requests, a stop for the operator) or "label" (the contributor loop: every other author\'s pull requests, held with one comment, no label)');
  const out: MaintainSection = { when: (s.when as MaintainWhen | undefined) ?? "behind", holds: (s.holds as Holds | undefined) ?? "stop" };
  describing(s, out);
  if (s.merge !== undefined) merging(s, out);
  if (s.route !== undefined) routing(s, out);
  if (s.reminder !== undefined) out.reminder = reminding(s.reminder, out);
  need(out.ci?.triage?.enabled !== true || out.route?.enabled === true, `graphs["pr-maintain"].ci.triage needs graphs["pr-maintain"].route enabled: a rerun happens in place of Route's red-CI path, and an unrelated failure is judged where Route would label it`);
  reviewWithoutCi(out);
  if (s.loop === undefined) {
    need(out.holds !== "label", 'graphs["pr-maintain"].holds "label" needs loop.author: the maintainer\'s login, whose pull requests the contributor loop leaves to the author loop');
    return out;
  }
  const where = 'graphs["pr-maintain"].loop';
  need(isObject(s.loop), `${where} must be an object such as { "author": "<login>" }`);
  const l = s.loop as Record<string, unknown>;
  onlyKeys(l, where, ["author", "base", "labels", "headPrefix", "drafts", "includeAuthor"]);
  need(typeof l.author === "string" && LOGIN.test(l.author), `${where}.author is required: the GitHub login the pull requests are opened as`);
  need(l.base === undefined || (typeof l.base === "string" && isBranchName(l.base)), `${where}.base must be a branch name`);
  need(l.headPrefix === undefined || (typeof l.headPrefix === "string" && l.headPrefix.length > 0 && l.headPrefix.length <= 100 && !/[\s~^:?*[\\]/.test(l.headPrefix)), `${where}.headPrefix must be the start of a branch name, such as fix/`);
  need(l.drafts === undefined || typeof l.drafts === "boolean", `${where}.drafts must be true or false`);
  need(l.includeAuthor === undefined || typeof l.includeAuthor === "boolean", `${where}.includeAuthor must be true or false`);
  need(l.includeAuthor !== true || out.holds === "label", `${where}.includeAuthor needs holds "label": the author loop keeps only loop.author's pull requests`);
  const loop: MaintainLoop = { author: l.author as string };
  if (l.includeAuthor !== undefined) loop.includeAuthor = l.includeAuthor as boolean;
  if (l.base !== undefined) loop.base = l.base as string;
  if (l.headPrefix !== undefined) loop.headPrefix = l.headPrefix as string;
  if (l.drafts !== undefined) loop.drafts = l.drafts as boolean;
  if (l.labels !== undefined) {
    need(isObject(l.labels), `${where}.labels must be { "any": [...], "none": [...] }`);
    const labels = l.labels as Record<string, unknown>;
    onlyKeys(labels, `${where}.labels`, ["any", "none"]);
    for (const key of ["any", "none"] as const) {
      const list = labels[key];
      need(list === undefined || (Array.isArray(list) && list.length <= 20 && list.every((x) => typeof x === "string" && x.trim() !== "" && x.length <= 100)), `${where}.labels.${key} must be a list of at most 20 label names`);
    }
    loop.labels = {
      ...(labels.any !== undefined ? { any: [...(labels.any as string[])] } : {}),
      ...(labels.none !== undefined ? { none: [...(labels.none as string[])] } : {}),
    };
  }
  out.loop = loop;
  return out;
}

const where = (field: string): string => `graphs["pr-maintain"].${field}`;
const isLabel = (x: unknown): x is string => typeof x === "string" && x.trim() !== "" && x.length <= 100 && !/[,\r\n]/.test(x);
/** A repository-relative path glob: no leading or trailing `/`, no `.`, `..` or empty segment. */
const isGlob = (g: unknown): g is string =>
  typeof g === "string" && g.length > 0 && g.length <= 200 && !g.startsWith("/") && !g.endsWith("/") && !g.split("/").some((part) => part === ".." || part === "." || part === "");

/** Describe's deterministic sources (§13.3) and the update method (§13.4), checked, into `out`. */
function describing(s: Record<string, unknown>, out: MaintainSection): void {
  if (s.routing !== undefined) {
    need(isObject(s.routing), `${where("routing")} must be { "feature": [<label>...], "fix": [<label>...], "titleTypes": { <type>: "feature" | "fix" | <label> } }`);
    const r = s.routing as Record<string, unknown>;
    onlyKeys(r, where("routing"), ["feature", "fix", "titleTypes"]);
    const routing: NonNullable<MaintainSection["routing"]> = {};
    for (const key of ["feature", "fix"] as const) {
      const list = r[key];
      if (list === undefined) continue;
      need(Array.isArray(list) && list.length > 0 && list.length <= 20 && list.every(isLabel), `${where(`routing.${key}`)} must list 1 to 20 label names (no comma or line break)`);
      routing[key] = [...(list as string[])];
    }
    if (r.titleTypes !== undefined) {
      const t = r.titleTypes;
      need(isObject(t) && Object.keys(t).length > 0 && Object.keys(t).length <= 32, `${where("routing.titleTypes")} must map 1 to 32 conventional-commit types to "feature", "fix" or a label name, such as { "docs": "documentation" }`);
      const titleTypes: Record<string, string> = {};
      for (const [type, target] of Object.entries(t as Record<string, unknown>)) {
        need(/^[a-z]+$/.test(type), `${where("routing.titleTypes")} key ${JSON.stringify(type)} must be lower-case letters`);
        need(isLabel(target), `${where(`routing.titleTypes.${type}`)} must be "feature", "fix" or a label name (no comma or line break)`);
        titleTypes[type] = target as string;
      }
      routing.titleTypes = titleTypes;
    }
    out.routing = routing;
  }
  if (s.areas !== undefined) {
    need(isObject(s.areas) && Object.keys(s.areas).length > 0 && Object.keys(s.areas).length <= 64, `${where("areas")} must map 1 to 64 path globs to an area label, such as { "server/**": "area/server" }`);
    const areas: Array<{ glob: string; label: string }> = [];
    for (const [glob, label] of Object.entries(s.areas as Record<string, unknown>)) {
      need(isGlob(glob), `${where("areas")} glob ${JSON.stringify(glob)} must be repository-relative, without "..", "." or empty segments`);
      need(isLabel(label), `${where("areas")}[${JSON.stringify(glob)}] must be a label name`);
      areas.push({ glob, label: label as string });
    }
    out.areas = areas;
  }
  if (s.documents !== undefined) {
    need(Array.isArray(s.documents) && s.documents.length > 0 && s.documents.length <= 32, `${where("documents")} must list 1 to 32 path globs of document files, such as ["docs/design/**"]`);
    for (const g of s.documents as unknown[]) need(isGlob(g), `${where("documents")} glob ${JSON.stringify(g)} must be repository-relative, without "..", "." or empty segments`);
    out.documents = [...(s.documents as string[])];
  }
  if (s.milestone !== undefined) {
    need(isObject(s.milestone), `${where("milestone")} must be { "default": "<open milestone's title>" }`);
    const m = s.milestone as Record<string, unknown>;
    onlyKeys(m, where("milestone"), ["default"]);
    need(m.default === undefined || (typeof m.default === "string" && m.default.trim() !== "" && m.default.length <= 200), `${where("milestone.default")} must be an open milestone's title`);
    out.milestone = m.default !== undefined ? { default: m.default as string } : {};
  }
  if (s.update !== undefined) {
    need(isObject(s.update), `${where("update")} must be { "method": "merge" | "rebase", "scope": "approved" | "all" }`);
    const u = s.update as Record<string, unknown>;
    onlyKeys(u, where("update"), ["method", "scope", "skipWhileLabels"]);
    need(u.skipWhileLabels === undefined || (Array.isArray(u.skipWhileLabels) && u.skipWhileLabels.length <= 20 && u.skipWhileLabels.every((l) => typeof l === "string" && l.trim() !== "" && l.length <= 100)), `${where("update.skipWhileLabels")} must be a list of at most 20 label names (default [], no pause; name the review triggers gl:intake-review and gl:code-review to pause the update while a review is queued)`);
    need(u.method === undefined || u.method === "merge" || u.method === "rebase", `${where("update.method")} must be "merge" (GitHub merges the base into the head, the default) or "rebase" (GitHub rebases the head onto the base)`);
    need(u.scope === undefined || u.scope === "approved" || u.scope === "all", `${where("update.scope")} must be "approved" (a behind pull request is updated once the maintainer approved it or it is review-passed, the default) or "all" (every behind pull request is kept current; CI is approved only where the maintainer's approval is in force)`);
    out.update = { method: (u.method as "merge" | "rebase" | undefined) ?? "merge", scope: (u.scope as "approved" | "all" | undefined) ?? "approved", ...(u.skipWhileLabels !== undefined ? { skipWhileLabels: [...(u.skipWhileLabels as string[])] } : {}) };
  }
  if (s.ci !== undefined) {
    need(isObject(s.ci), `${where("ci")} must be { "autoApprove": true, "trustedWorkflows": [".github/workflows/<file>.yml", ...] }`);
    const c = s.ci as Record<string, unknown>;
    onlyKeys(c, where("ci"), ["autoApprove", "trustedWorkflows", "protectedPaths", "approveBeforeReview", "approveWhen", "freshRun", "triage"]);
    need(c.approveBeforeReview === undefined || typeof c.approveBeforeReview === "boolean", `${where("ci.approveBeforeReview")} must be true or false (false, the default: with update.scope "all" the maintainer's approval of the head comes before CI is approved)`);
    need(c.approveWhen === undefined || c.approveWhen === "policy" || c.approveWhen === "approved", `${where("ci.approveWhen")} must be "policy" (the default: waiting workflow runs are approved as update.scope and approveBeforeReview say) or "approved" (only once the pull request is approved, under the same trust policy)`);
    need(c.freshRun === undefined || typeof c.freshRun === "boolean", `${where("ci.freshRun")} must be true or false (true: a pull request whose waiting run uses an older version of the workflow files, which fails the trust policy while the current one passes, has the base merged into its branch for a fresh run; needs merge.reapproveBaseMerge; false, the default: it is held)`);
    need(c.autoApprove === undefined || typeof c.autoApprove === "boolean", `${where("ci.autoApprove")} must be true or false (false, the default: the maintainer approves contributors' workflow runs)`);
    const list = c.trustedWorkflows ?? [];
    need(
      Array.isArray(list) && list.length <= 64 && list.every((w) => typeof w === "string" && WORKFLOW_PATH.test(w)),
      `${where("ci.trustedWorkflows")} must list at most 64 workflow files as .github/workflows/<file>.yml (or .yaml)`,
    );
    out.ci = { autoApprove: c.autoApprove === true, trustedWorkflows: [...new Set(list as string[])], ...(c.approveBeforeReview === true ? { approveBeforeReview: true } : {}), ...(c.approveWhen === "approved" ? { approveWhen: "approved" } : {}), ...(c.freshRun === true ? { freshRun: true } : {}) };
    if (c.triage !== undefined) {
      need(isObject(c.triage), `${where("ci.triage")} must be { "enabled": true, "dryRun": true, "maxRerunsPerDay": 5 }`);
      const t = c.triage as Record<string, unknown>;
      onlyKeys(t, where("ci.triage"), ["enabled", "dryRun", "maxRerunsPerDay", "scope"]);
      need(t.scope === undefined || t.scope === "all" || t.scope === "approved", `${where("ci.triage.scope")} must be "all" (the default: any prepared pull request's unrelated failure is rerun) or "approved" (only one whose head is approved)`);
      need(t.enabled === undefined || typeof t.enabled === "boolean", `${where("ci.triage.enabled")} must be true or false (false, the default: a red check goes to gl:awaiting-author as before)`);
      need(t.dryRun === undefined || typeof t.dryRun === "boolean", `${where("ci.triage.dryRun")} must be true or false (true: classify a failed check and record it, rerun nothing)`);
      need(t.maxRerunsPerDay === undefined || (Number.isSafeInteger(t.maxRerunsPerDay) && (t.maxRerunsPerDay as number) >= 1 && (t.maxRerunsPerDay as number) <= 50), `${where("ci.triage.maxRerunsPerDay")} must be a whole number from 1 to 50 (default 5): the most reruns one pull request gets in 24 hours`);
      need(t.enabled !== true || out.holds === "label", `${where("ci.triage")} needs holds "label": only the contributor loop triages a failed check`);
      out.ci.triage = { enabled: t.enabled === true, dryRun: t.dryRun === true, maxRerunsPerDay: (t.maxRerunsPerDay as number | undefined) ?? 5, ...(t.scope !== undefined ? { scope: t.scope as TriageScope } : {}) };
    }
    if (c.protectedPaths !== undefined) {
      const pp = c.protectedPaths;
      need(
        Array.isArray(pp) && pp.length <= 256 && pp.every((x) => typeof x === "string" && x.trim() !== "" && !x.startsWith("!") && !x.startsWith("/")),
        `${where("ci.protectedPaths")} must list at most 256 repository paths (no leading "/" or "!"); it replaces the fix profile's protectedPaths for the CI-approval diff check only`,
      );
      out.ci.protectedPaths = [...new Set(pp as string[])];
    }
  }
  if (s.classify !== undefined) {
    need(isObject(s.classify), `${where("classify")} must be { "harness": "claude-code", "model": "haiku" }`);
    const c = s.classify as Record<string, unknown>;
    onlyKeys(c, where("classify"), ["harness", "model", "effort", "timeoutMs", "maxPatchBytes"]);
    need(typeof c.harness === "string" && CLASSIFY_HARNESSES.includes(c.harness), `${where("classify.harness")} must be one of ${CLASSIFY_HARNESSES.join(", ")}`);
    for (const key of ["model", "effort"] as const) need(c[key] === undefined || (typeof c[key] === "string" && /^[A-Za-z0-9._:\/-]{1,100}$/.test(c[key] as string)), `${where(`classify.${key}`)} must be a model or effort name`);
    need(c.timeoutMs === undefined || (Number.isSafeInteger(c.timeoutMs) && (c.timeoutMs as number) >= 30_000 && (c.timeoutMs as number) <= 1_800_000), `${where("classify.timeoutMs")} must be 30000 to 1800000 milliseconds`);
    need(c.maxPatchBytes === undefined || (Number.isSafeInteger(c.maxPatchBytes) && (c.maxPatchBytes as number) >= 1_000 && (c.maxPatchBytes as number) <= 40_000), `${where("classify.maxPatchBytes")} must be 1000 to 40000 bytes of patch text`);
    need(out.routing !== undefined, `${where("classify")} needs ${where("routing")}: the labels the classifier chooses among`);
    out.classify = {
      harness: c.harness as string,
      ...(c.model !== undefined ? { model: c.model as string } : {}),
      ...(c.effort !== undefined ? { effort: c.effort as string } : {}),
      ...(c.timeoutMs !== undefined ? { timeoutMs: c.timeoutMs as number } : {}),
      maxPatchBytes: (c.maxPatchBytes as number | undefined) ?? 24_000,
    };
  }
}

/** Describe's `merge` section (§14), checked, into `out`. */
function merging(s: Record<string, unknown>, out: MaintainSection): void {
  need(isObject(s.merge), `${where("merge")} must be { "enabled": true, "summarizer": { "harness": "claude-code", "model": "haiku" } }`);
  const m = s.merge as Record<string, unknown>;
  onlyKeys(m, where("merge"), ["enabled", "dryRun", "blockLabels", "selfApproval", "reapproveAfterUpdate", "reapproveBaseMerge", "via", "queue", "summarizer"]);
  need(m.enabled === undefined || typeof m.enabled === "boolean", `${where("merge.enabled")} must be true or false (false, the default: a merge-ready pull request is recorded, not merged)`);
  need(m.dryRun === undefined || typeof m.dryRun === "boolean", `${where("merge.dryRun")} must be true or false (true: compose the message and record "would merge", write nothing)`);
  const block = m.blockLabels ?? [];
  need(Array.isArray(block) && block.length <= 20 && block.every(isLabel), `${where("merge.blockLabels")} must list at most 20 label names`);
  need(m.selfApproval === undefined || m.selfApproval === "committer" || m.selfApproval === "none", `${where("merge.selfApproval")} must be "committer" (a pull request the maintainer wrote counts as approved when another committer approved its head) or "none" (the default: only the maintainer's approval counts)`);
  need(m.reapproveAfterUpdate === undefined || typeof m.reapproveAfterUpdate === "boolean", `${where("merge.reapproveAfterUpdate")} must be true or false (true: approve again, as the maintainer, a pull request whose approval a push dismissed when its code and changelog entry are unchanged; false, the default: GraphLoom never submits an approving review)`);
  need(m.reapproveBaseMerge === undefined || typeof m.reapproveBaseMerge === "boolean", `${where("merge.reapproveBaseMerge")} must be true or false (true: give the maintainer's approval again when a fresh run's own merge of the base, and nothing else, dismissed it and the diff is exactly the same; needs the runner config's github.approveTokenEnv; false, the default)`);
  const merge: NonNullable<MaintainSection["merge"]> = { enabled: m.enabled === true, dryRun: m.dryRun === true, blockLabels: [...(block as string[])], ...(m.selfApproval === "committer" ? { selfApproval: "committer" as const } : {}), ...(m.reapproveAfterUpdate === true ? { reapproveAfterUpdate: true } : {}), ...(m.reapproveBaseMerge === true ? { reapproveBaseMerge: true } : {}) };
  need(m.via === undefined || m.via === "direct" || m.via === "queue", `${where("merge.via")} must be "direct" (GraphLoom squash-merges, the default) or "queue" (a merge-ready pull request is added to GitHub's merge queue)`);
  let queue: { maxQueued: number; firstLabel?: string } = { maxQueued: 3 };
  if (m.queue !== undefined) {
    need(isObject(m.queue), `${where("merge.queue")} must be { "maxQueued": 3, "firstLabel": "<label>" }`);
    const q = m.queue as Record<string, unknown>;
    onlyKeys(q, where("merge.queue"), ["maxQueued", "firstLabel"]);
    need(q.maxQueued === undefined || (Number.isSafeInteger(q.maxQueued) && (q.maxQueued as number) >= 1), `${where("merge.queue.maxQueued")} must be a whole number of at least 1 (default 3): the pull requests this loop keeps in the merge queue at a time`);
    need(q.firstLabel === undefined || isLabel(q.firstLabel), `${where("merge.queue.firstLabel")} must be a label name: pull requests carrying it are added to the merge queue first`);
    queue = { maxQueued: (q.maxQueued as number | undefined) ?? 3, ...(q.firstLabel !== undefined ? { firstLabel: q.firstLabel as string } : {}) };
  }
  // `merge.queue` without `via: "queue"` is checked and unused, so going back to a direct merge is one line.
  if (m.via === "queue") Object.assign(merge, { via: "queue", queue });
  if (m.summarizer !== undefined) {
    need(isObject(m.summarizer), `${where("merge.summarizer")} must be { "harness": "claude-code", "model": "haiku" }`);
    const c = m.summarizer as Record<string, unknown>;
    onlyKeys(c, where("merge.summarizer"), ["harness", "model", "effort", "timeoutMs"]);
    need(typeof c.harness === "string" && CLASSIFY_HARNESSES.includes(c.harness), `${where("merge.summarizer.harness")} must be one of ${CLASSIFY_HARNESSES.join(", ")}`);
    for (const key of ["model", "effort"] as const) need(c[key] === undefined || (typeof c[key] === "string" && /^[A-Za-z0-9._:\/-]{1,100}$/.test(c[key] as string)), `${where(`merge.summarizer.${key}`)} must be a model or effort name`);
    need(c.timeoutMs === undefined || (Number.isSafeInteger(c.timeoutMs) && (c.timeoutMs as number) >= 30_000 && (c.timeoutMs as number) <= 1_800_000), `${where("merge.summarizer.timeoutMs")} must be 30000 to 1800000 milliseconds`);
    merge.summarizer = { harness: c.harness as string, ...(c.model !== undefined ? { model: c.model as string } : {}), ...(c.effort !== undefined ? { effort: c.effort as string } : {}), ...(c.timeoutMs !== undefined ? { timeoutMs: c.timeoutMs as number } : {}) };
  }
  out.merge = merge;
}

/** The `route` section (§15), checked, into `out`. */
function routing(s: Record<string, unknown>, out: MaintainSection): void {
  need(isObject(s.route), `${where("route")} must be { "enabled": true } (or { "enabled": true, "dryRun": true } to decide without writing)`);
  const r = s.route as Record<string, unknown>;
  onlyKeys(r, where("route"), ["enabled", "dryRun", "ci", "reReview", "intakeFirst", "advance", "unknownKind", "includeAuthor"]);
  need(r.includeAuthor === undefined || typeof r.includeAuthor === "boolean", `${where("route.includeAuthor")} must be true or false (false: loop.author's own pull requests are never routed, advanced or re-reviewed; CI triage still applies)`);
  need(r.unknownKind === undefined || r.unknownKind === "wait" || r.unknownKind === "lean" || r.unknownKind === "feature", `${where("route.unknownKind")} must be "wait" (the default: a pull request without a kind label waits), "lean" (route on the classifier's recorded lean, else as a feature) or "feature"`);
  need(r.intakeFirst === undefined || typeof r.intakeFirst === "boolean", `${where("route.intakeFirst")} must be true or false (true: a fix goes to gl:intake-review first, like a feature)`);
  need(r.enabled === undefined || typeof r.enabled === "boolean", `${where("route.enabled")} must be true or false (false, the default: the graph never routes)`);
  need(r.dryRun === undefined || typeof r.dryRun === "boolean", `${where("route.dryRun")} must be true or false (true: decide and record, write nothing)`);
  need(r.ci === undefined || r.ci === "wait" || r.ci === "ignore", `${where("route.ci")} must be "wait" (the default: a review stage waits for green CI, and red CI goes to gl:awaiting-author) or "ignore" (CI plays no part before the pull request is approved)`);
  // The kind labels decide Route's target; a re-review always asks for gl:code-review, so it needs none.
  need(r.enabled !== true || out.routing !== undefined, `${where("route")} needs ${where("routing")}: the kind labels that say whether a pull request is a feature or a fix`);
  out.route = { enabled: r.enabled === true, dryRun: r.dryRun === true };
  if (r.ci === "ignore") out.route.ci = "ignore";
  if (r.intakeFirst === true) out.route.intakeFirst = true;
  if (r.includeAuthor === false) out.route.includeAuthor = false;
  if (r.unknownKind === "lean" || r.unknownKind === "feature") out.route.unknownKind = r.unknownKind;
  if (r.advance !== undefined) {
    need(isObject(r.advance), `${where("route.advance")} must be { "enabled": true, "dryRun": true }`);
    const a = r.advance as Record<string, unknown>;
    onlyKeys(a, where("route.advance"), ["enabled", "dryRun"]);
    need(a.enabled === undefined || typeof a.enabled === "boolean", `${where("route.advance.enabled")} must be true or false (false, the default: a clean review never advances the pull request)`);
    need(a.dryRun === undefined || typeof a.dryRun === "boolean", `${where("route.advance.dryRun")} must be true or false (true: decide and record, write nothing)`);
    need(out.holds === "label", `${where("route.advance")} needs holds "label": only the contributor loop advances a pull request`);
    out.route.advance = { enabled: a.enabled === true, dryRun: a.dryRun === true };
  }
  if (r.reReview !== undefined) out.route.reReview = reReviewing(r.reReview, out);
}

/** `route.reReview` (§16), checked. */
function reReviewing(raw: unknown, out: MaintainSection): ReReviewConfig {
  const w = (f: string): string => where(`route.reReview${f === "" ? "" : `.${f}`}`);
  need(isObject(raw), `${w("")} must be { "enabled": true, "dryRun": true } (and optionally quietMinutes, maxCodeReviews, maxIntakeReviews, allowOpen, onReply, reviewer, judge)`);
  const r = raw as Record<string, unknown>;
  onlyKeys(r, w(""), ["enabled", "dryRun", "quietMinutes", "maxCodeReviews", "maxIntakeReviews", "allowOpen", "onReply", "reviewer", "judge"]);
  need(r.enabled === undefined || typeof r.enabled === "boolean", `${w("enabled")} must be true or false (false, the default: no re-review is ever asked for)`);
  need(r.dryRun === undefined || typeof r.dryRun === "boolean", `${w("dryRun")} must be true or false (true: judge and record "would add gl:code-review", write nothing)`);
  need(r.onReply === undefined || typeof r.onReply === "boolean", `${w("onReply")} must be true or false (false, the default: only the author's commits ask for a re-review; true: the author's replies to the latest review do too)`);
  const int = (key: string, min: number, max: number, def: number, what: string): number => {
    const v = r[key];
    need(v === undefined || (Number.isSafeInteger(v) && (v as number) >= min && (v as number) <= max), `${w(key)} must be a whole number from ${min} to ${max} (${what})`);
    return (v as number | undefined) ?? def;
  };
  const quietMinutes = int("quietMinutes", 0, 10_080, 60, "minutes since the author's last commit before the loop lists the pull request; default 60");
  const maxCodeReviews = int("maxCodeReviews", 1, 20, 3, "code reviews GraphLoom posted on the pull request after which a re-review is the maintainer's; default 3");
  const maxIntakeReviews = int("maxIntakeReviews", 1, 20, 3, "intake reviews GraphLoom posted on the pull request after which a re-review is the maintainer's; default 3");
  const allowOpen = int("allowOpen", 0, 20, 0, "open items the judge may call not addressed while the re-review is still asked for; default 0");
  need(r.reviewer === undefined || (typeof r.reviewer === "string" && LOGIN.test(r.reviewer)), `${w("reviewer")} must be the GitHub login GraphLoom's reviews are posted as (default loop.author)`);
  need(out.holds === "label", `${w("")} needs holds "label": only the contributor loop asks for a re-review`);
  let judge: ReReviewConfig["judge"] = { maxPatchBytes: 24_000 };
  if (r.judge !== undefined) {
    need(isObject(r.judge), `${w("judge")} must be { "harness": "claude-code", "model": "haiku" }`);
    const j = r.judge as Record<string, unknown>;
    onlyKeys(j, w("judge"), ["harness", "model", "effort", "timeoutMs", "maxPatchBytes"]);
    need(j.harness === undefined || (typeof j.harness === "string" && CLASSIFY_HARNESSES.includes(j.harness)), `${w("judge.harness")} must be one of ${CLASSIFY_HARNESSES.join(", ")} (default the issue-fix profile's harnesses.reviewer)`);
    for (const key of ["model", "effort"] as const) need(j[key] === undefined || (typeof j[key] === "string" && /^[A-Za-z0-9._:\/-]{1,100}$/.test(j[key] as string)), `${w(`judge.${key}`)} must be a model or effort name`);
    need(j.timeoutMs === undefined || (Number.isSafeInteger(j.timeoutMs) && (j.timeoutMs as number) >= 30_000 && (j.timeoutMs as number) <= 1_800_000), `${w("judge.timeoutMs")} must be 30000 to 1800000 milliseconds`);
    need(j.maxPatchBytes === undefined || (Number.isSafeInteger(j.maxPatchBytes) && (j.maxPatchBytes as number) >= 1_000 && (j.maxPatchBytes as number) <= 60_000), `${w("judge.maxPatchBytes")} must be 1000 to 60000 bytes of patch text`);
    judge = {
      ...(j.harness !== undefined ? { harness: j.harness as string } : {}),
      ...(j.model !== undefined ? { model: j.model as string } : {}),
      ...(j.effort !== undefined ? { effort: j.effort as string } : {}),
      ...(j.timeoutMs !== undefined ? { timeoutMs: j.timeoutMs as number } : {}),
      maxPatchBytes: (j.maxPatchBytes as number | undefined) ?? 24_000,
    };
  }
  return { enabled: r.enabled === true, dryRun: r.dryRun === true, quietMinutes, maxCodeReviews, maxIntakeReviews, allowOpen, ...(r.onReply === true ? { onReply: true as const } : {}), ...(r.reviewer !== undefined ? { reviewer: r.reviewer as string } : {}), judge };
}

/** `reminder` (§23), checked. */
function reminding(raw: unknown, out: MaintainSection): ReminderConfig {
  const w = (f: string): string => where(`reminder${f === "" ? "" : `.${f}`}`);
  need(isObject(raw), `${w("")} must be { "enabled": true, "dryRun": true } (and optionally remindDays, reportDays, readyToCloseDays, holdLabels, text, judge)`);
  const r = raw as Record<string, unknown>;
  onlyKeys(r, w(""), ["enabled", "dryRun", "remindDays", "reportDays", "readyToCloseDays", "holdLabels", "text", "judge"]);
  need(r.enabled === undefined || typeof r.enabled === "boolean", `${w("enabled")} must be true or false (false, the default: no author is ever reminded)`);
  need(r.dryRun === undefined || typeof r.dryRun === "boolean", `${w("dryRun")} must be true or false (true: decide and record the comment it would post, write nothing)`);
  need(out.holds === "label", `${w("")} needs holds "label": only the contributor loop reminds an author`);
  const days = (key: string, fallback: number, what: string): number => {
    const v = r[key];
    need(v === undefined || (Number.isSafeInteger(v) && (v as number) >= 1 && (v as number) <= 365), `${w(key)} must be 1 to 365 whole days (default ${fallback}): ${what}`);
    return (v as number | undefined) ?? fallback;
  };
  const remindDays = days("remindDays", 7, "the age of an unanswered review or question at which its author is reminded");
  const reportDays = days("reportDays", 14, "the age at which the pull request is the maintainer's to decide");
  const readyToCloseDays = days("readyToCloseDays", 30, "the age at which the pull request is ready to close");
  need(remindDays < reportDays && reportDays < readyToCloseDays, `${w("")} needs remindDays (${remindDays}) below reportDays (${reportDays}) below readyToCloseDays (${readyToCloseDays})`);
  const holds = r.holdLabels ?? [];
  need(Array.isArray(holds) && holds.length <= 20 && holds.every(isLabel), `${w("holdLabels")} must list at most 20 label names`);
  const text = r.text ?? REMINDER_TEXT;
  need(typeof text === "string" && text.trim() !== "" && text.length <= 2_000 && !text.includes("<!--") && !text.includes("\0"), `${w("text")} must be 1 to 2000 characters without an HTML comment`);
  need((text as string).includes("{link}"), `${w("text")} must hold {link}, the review or comment that waits for an answer`);
  const unknown = [...(text as string).matchAll(/\{([A-Za-z]+)\}/g)].map((m) => m[1]!).find((k) => !["author", "what", "link"].includes(k));
  need(unknown === undefined, `${w("text")} holds {${unknown}}; the placeholders are {author}, {what} ("review" or "comment") and {link}`);
  let judge: ReminderConfig["judge"] = {};
  if (r.judge !== undefined) {
    need(isObject(r.judge), `${w("judge")} must be { "harness": "claude-code", "model": "haiku" }`);
    const j = r.judge as Record<string, unknown>;
    onlyKeys(j, w("judge"), ["harness", "model", "effort", "timeoutMs"]);
    need(j.harness === undefined || (typeof j.harness === "string" && CLASSIFY_HARNESSES.includes(j.harness)), `${w("judge.harness")} must be one of ${CLASSIFY_HARNESSES.join(", ")} (default the issue-fix profile's harnesses.reviewer)`);
    for (const key of ["model", "effort"] as const) need(j[key] === undefined || (typeof j[key] === "string" && /^[A-Za-z0-9._:\/-]{1,100}$/.test(j[key] as string)), `${w(`judge.${key}`)} must be a model or effort name`);
    need(j.timeoutMs === undefined || (Number.isSafeInteger(j.timeoutMs) && (j.timeoutMs as number) >= 30_000 && (j.timeoutMs as number) <= 1_800_000), `${w("judge.timeoutMs")} must be 30000 to 1800000 milliseconds`);
    judge = {
      ...(j.harness !== undefined ? { harness: j.harness as string } : {}),
      ...(j.model !== undefined ? { model: j.model as string } : {}),
      ...(j.effort !== undefined ? { effort: j.effort as string } : {}),
      ...(j.timeoutMs !== undefined ? { timeoutMs: j.timeoutMs as number } : {}),
    };
  }
  return { enabled: r.enabled === true, dryRun: r.dryRun === true, remindDays, reportDays, readyToCloseDays, holdLabels: [...(holds as string[])], text: text as string, judge };
}

/**
 * `route.ci: "ignore"` and `ci.approveWhen: "approved"` (§21), refused where the rest of the profile contradicts them: each such profile
 * would leave a pull request without a review, or keep CI in the review stages.
 */
function reviewWithoutCi(out: MaintainSection): void {
  const [routeCi, approveWhen] = [where("route.ci"), where("ci.approveWhen")];
  if (approvesCiOnApproval(out)) {
    need(out.holds === "label", `${approveWhen} "approved" needs holds "label": only the contributor loop approves workflow runs`);
    need(out.ci?.approveBeforeReview !== true, `${approveWhen} "approved" and ${where("ci.approveBeforeReview")} true contradict each other: the first approves CI only after the approval, the second before any review; remove approveBeforeReview`);
    const routes = out.route?.enabled === true || out.route?.advance?.enabled === true || out.route?.reReview?.enabled === true;
    need(!routes || ignoresCi(out), `${approveWhen} "approved" needs ${routeCi} "ignore": the review stages would wait for green CI, which would wait for the approval, so a pull request whose runs await approval would never be reviewed`);
  }
  if (ignoresCi(out)) {
    need(approvesCiOnApproval(out), `${routeCi} "ignore" needs ${approveWhen} "approved": with "policy" a run that approves a pull request's workflow runs, or holds it because the trust policy refuses them, ends there and never routes that head`);
    need(out.ci?.triage?.enabled !== true || out.ci.triage.scope === "approved", `${routeCi} "ignore" needs ${where("ci.triage.scope")} "approved": with "all" a red CI is triaged before the review, which would then wait for the rerun`);
  }
}

/** Whether the review stages (Route, Re-review, Advance) leave CI out (`route.ci: "ignore"`, §21). */
export const ignoresCi = (maintain: MaintainSection): boolean => maintain.route?.ci === "ignore";

/** Whether waiting workflow runs are approved only while the pull request's approval is in force (`ci.approveWhen: "approved"`, §21). */
export const approvesCiOnApproval = (maintain: MaintainSection): boolean => maintain.ci?.approveWhen === "approved";

/** The harnesses a classifier may run on (the issue-fix profile's own set). */
const CLASSIFY_HARNESSES = ["claude-code", "codex", "pi"];

/** A workflow file's path, as GitHub's workflow runs name it. */
const WORKFLOW_PATH = /^\.github\/workflows\/[A-Za-z0-9_.-]+\.ya?ml$/;

/**
 * Whether a pull request is kept out of intake and code review (§15.8; CI triage still applies): `route.includeAuthor` is false and `loop.author` opened it
 * (compared without case). An unknown author counts as a contributor, as in the loop. The loop hook and the nodes share it.
 */
export function keptFromPipeline(maintain: MaintainSection, author: string | null): boolean {
  return maintain.route?.includeAuthor === false && author !== null && maintain.loop !== undefined && author.toLowerCase() === maintain.loop.author.toLowerCase();
}

/** The reason a kept pull request's run or listing gives. */
export const KEPT_REASON = "route.includeAuthor is false, so the maintainer's own pull request stays out of intake and code review";

/** The kind labels the profile's `routing` names, lower-cased: a pull request carrying one has its kind. */
/**
 * The label that says a review of the pull request is pending, or undefined (docs/design-pr-maintain.md §13.4.1): the first of
 * `update.skipWhileLabels` (default `[]`: no pause, since 0.16.0) the pull request carries. A review loop starts a run only for a
 * labelled pull request and its run removes the label once it posted, so the label means a review is queued or running; an
 * operator who lists the triggers here (`gl:intake-review`, `gl:code-review`) keeps the head still meanwhile.
 */
export function pendingReviewLabel(maintain: MaintainSection, labels: readonly string[]): string | undefined {
  const watched = (maintain.update?.skipWhileLabels ?? []).map((l) => l.toLowerCase());
  return labels.find((l) => watched.includes(l.toLowerCase()));
}

export function kindLabels(maintain: MaintainSection): string[] {
  return [...new Set([...(maintain.routing?.feature ?? []), ...(maintain.routing?.fix ?? [])].map((l) => l.toLowerCase()))];
}

/** The label names `routing.titleTypes` maps a type to directly (not `feature` or `fix`), lower-cased: a title may give such a kind. */
export function titleLabels(maintain: MaintainSection): string[] {
  return [...new Set(Object.values(maintain.routing?.titleTypes ?? {}).filter((t) => !["feature", "fix"].includes(t.toLowerCase())).map((l) => l.toLowerCase()))];
}

/** The profile the task's config holds, checked, or a ProfileError naming the first problem (the issue-fix profile's own with its prefix). */
export function parseMaintainProfile(config: unknown): Profile {
  if (config === undefined) throw new ProfileError("the task names no profile: set config: to the issue-fix profile (or a profile set holding it) the pull request's run used");
  need(isObject(config), "the config must be a JSON object");
  let fix: FixProfile;
  try {
    fix = parseProfile(config);
  } catch (err) {
    if (err instanceof FixProfileError) throw new ProfileError(err.message);
    throw err;
  }
  const [owner, repo, ...rest] = fix.project.split("/");
  need(owner !== undefined && repo !== undefined && rest.length === 0 && NAME.test(owner) && NAME.test(repo), `the issue-fix profile's project ${JSON.stringify(fix.project)} must be "owner/name": the pull requests are in that repository`);
  return { fix, maintain: section(config as Record<string, unknown>), owner: owner!, repo: repo! };
}

/** The profile, or why the task cannot use it. */
export function loadProfile(config: unknown): { ok: true; value: Profile } | { ok: false; reason: string } {
  try {
    return { ok: true, value: parseMaintainProfile(config) };
  } catch (err) {
    if (err instanceof ProfileError) return { ok: false, reason: err.message };
    throw err;
  }
}
