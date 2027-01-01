// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * Which pull requests a review loop starts (docs/design-pr-triage-loop.md §2), as the hook protocol's pure, multi-round
 * `loopCandidates` (design-loop.md §14), shared by the intake review (trigger `gl:intake-review`, subjects `design:…`) and the PR
 * review (trigger `gl:code-review`, subjects `review:…`). A review starts only when the maintainer labels a pull request with
 * the graph's trigger label; the run removes the label once its review is posted (`stageLabels.consume`), so a push or a restart
 * never triggers it again and no review chains into the next. Round 0 asks for one read, the open pull requests of the profile's
 * project; when one of them is to be reviewed, round 1 reads the listing again beside what happened on those (a round sees only the
 * results of the one before), and round 2 decides. The selection is the open, non-draft ones labelled with the trigger and carrying no other `gl:` stage label, not the
 * maintainer's own (`loop.author`, unless `loop.includeAuthor`) and not documents-only (every changed file matches
 * `loop.documents`, the design documents, which no review graph reads). Whatever the loop looked at and does not start is
 * skipped with its reason.
 *
 * The subject is `<prefix>:<owner>/<repo>#<N>@<40-hex head>`: one review per head, a new head a new subject, and the stage in the
 * key so a succeeded run of another graph on the same head never holds it. The request names the head; Fetch fetches it itself
 * (kit/loopfetch.ts).
 *
 * The trigger label set again on a head this graph has already reviewed asks for one more review, whoever set it. The subject then
 * also names the latest review posted on that head, `…@<head>-r<review id>`: a label set after that review is a new request, and
 * setting it once more before the next review is posted is the same one. A label no newer than that review is the one the review
 * answered, left behind when its removal failed: skipped, with the reason. So a run that is going or stopped before it posted keeps
 * its subject, and no second one starts beside it. What could not be read gives the subject without the suffix, which the loop
 * starts at most once.
 *
 * Each candidate also names its group, `pr:<owner>/<repo>#<N>` (an opaque string to the loop): a loop whose definition sets
 * `limits.maxLivePerGroup: 1` runs one review of a pull request at a time, so a second trigger on a newer head waits for the
 * older head's review to end (docs/design-pr-triage-loop.md, "One live review per pull request"). The graph name is not in the
 * group: the limit is per loop, and each review graph has its own loop.
 */
import type { LoopCandidate, LoopCandidatesInput, LoopCandidatesReply, LoopReadResult, LoopSkipped } from "@graphloom/sdk";
import { globToRegExp } from "./metrics/generated.js";
import { parseProfile, ProfileError } from "./profile.js";
import { STAGE_LABELS } from "./stagelabels.js";

export const LIST_PULL_STATES = "graphloom.github/list-pull-states";
export const LIST_PULL_ACTIVITY = "graphloom.github/list-pull-activity";

const PER_PAGE = 100;
const MAX_PAGES = 3;
const MAX_CANDIDATES = 500;
const REASON_CHARS = 512;
const MAX_KEY = 200;
/** The listing's read ids: a read id is used once in a tick. */
const LISTING_ID = "pulls";
const LISTING_AGAIN_ID = "pulls-again";
const ACTIVITY_ID = /^activity-\d+$/;
/** Pull requests one activity read covers, and how many such reads a round makes beside the listing. */
const ACTIVITY_PULLS = 20;
const MAX_ACTIVITY_READS = 5;

interface PullState {
  number: number;
  author: string | null;
  draft: boolean;
  labels: string[];
  headSha: string;
  files: string[];
  fileTotal: number | null;
  fileRenames: number;
}

const clean = (text: string): string => text.replace(/[\r\n\0]+/g, " ").slice(0, 300);

/** What differs between the review graphs' loops. */
export interface ReviewLoopKind {
  graph: "pr-intake-review" | "pr-review";
  /** The maintainer's label that starts the graph: `gl:intake-review` or `gl:code-review`. */
  trigger: string;
  /** The subject key's prefix: `design` or `review`. */
  prefix: string;
  /** What the loop is called in a refusal. */
  title: string;
}

export function reviewLoopCandidates(input: LoopCandidatesInput, kind: ReviewLoopKind): LoopCandidatesReply {
  let profile;
  try {
    profile = parseProfile(input.profile, kind.graph);
  } catch (err) {
    if (err instanceof ProfileError) return { refused: clean(err.message) };
    throw err;
  }
  if (profile.loop === undefined) return { refused: `profile ${clean(profile.name)} has no loop: name the maintainer, { "author": "<login>" }, whose own pull requests the loop does not review` };
  const { owner, repo } = profile;
  const pulls = { owner, repo, perPage: PER_PAGE, maxPages: MAX_PAGES };
  if (input.round === 0) return { reads: [{ id: LISTING_ID, executor: LIST_PULL_STATES, input: pulls }] };
  const listed = listing(input.results);
  if (!listed.complete) return { refused: `more than ${PER_PAGE * MAX_PAGES} open pull requests in ${profile.owner}/${profile.repo}: the ${kind.title} loop does not read a listing it would have to cut` };
  const activity = input.results.some((r) => r.id === LISTING_AGAIN_ID) ? activityOf(input.results) : undefined;
  const { reply, numbers } = select(owner, repo, profile.loop, listed.items, kind, activity);
  if (activity !== undefined || numbers.length === 0) return reply;
  const asked = rotate(numbers, input.now, MAX_ACTIVITY_READS * ACTIVITY_PULLS);
  const chunks = Array.from({ length: Math.ceil(asked.length / ACTIVITY_PULLS) }, (_, i) => asked.slice(i * ACTIVITY_PULLS, (i + 1) * ACTIVITY_PULLS));
  return {
    reads: [
      { id: LISTING_AGAIN_ID, executor: LIST_PULL_STATES, input: pulls },
      ...chunks.map((c, i) => ({ id: `activity-${i + 1}`, executor: LIST_PULL_ACTIVITY, input: { owner, repo, numbers: c, label: kind.trigger } })),
    ],
  };
}

/** `count` of `numbers` (all, in their order, when there are no more), from a place `now` picks, so each is read on some tick. */
function rotate(numbers: readonly number[], now: string, count: number): number[] {
  if (numbers.length <= count) return [...numbers];
  let h = 0;
  for (const ch of now) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return Array.from({ length: count }, (_, i) => numbers[((h % numbers.length) + i) % numbers.length]!);
}

/** What happened on a pull request: when the trigger label was last set, and the reviews posted on its head. */
interface Activity {
  headSha: string;
  author: string | null;
  labeledAt: number | undefined;
  reviews: Array<{ id: number; user: string; association: string; at: number; opening: string }>;
}

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const timeOf = (v: unknown): number | undefined => (typeof v === "string" && !Number.isNaN(Date.parse(v)) ? Date.parse(v) : undefined);
/** A read's own output, or the executor payload's `github` part. */
const payloadOf = (r: LoopReadResult): unknown => (isObject(r.output) && "github" in r.output ? r.output.github : r.output);

/** The activity reads of a round, by pull request; one that failed or is not in the shape is left out. */
function activityOf(results: readonly LoopReadResult[]): Map<number, Activity> {
  const out = new Map<number, Activity>();
  for (const r of results) {
    const output = ACTIVITY_ID.test(r.id) && r.ok ? payloadOf(r) : undefined;
    for (const raw of isObject(output) && Array.isArray(output.items) ? (output.items as unknown[]) : []) {
      if (!isObject(raw) || typeof raw.number !== "number" || typeof raw.headSha !== "string" || !Array.isArray(raw.headReviews)) continue;
      const reviews = (raw.headReviews as unknown[]).flatMap((v) => {
        const at = isObject(v) ? timeOf(v.submittedAt) : undefined;
        return isObject(v) && at !== undefined && Number.isSafeInteger(v.id) && typeof v.user === "string" && typeof v.opening === "string" ? [{ id: v.id as number, user: v.user, association: typeof v.association === "string" ? v.association : "", at, opening: v.opening }] : [];
      });
      out.set(raw.number, { headSha: raw.headSha, author: typeof raw.author === "string" ? raw.author : null, labeledAt: timeOf(raw.labeledAt), reviews });
    }
  }
  return out;
}

const TRUSTED = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);

/**
 * This graph's latest review of the head: its head marker on the body's second line, posted by the maintainer's account or another the
 * repository trusts. The marker is public, so the pull request's author, or a stranger, cannot post one that counts.
 */
function latestReview(a: Activity, maintainer: string, graph: ReviewLoopKind["graph"]): Activity["reviews"][number] | undefined {
  const marker = graph === "pr-review" ? "graphloom-review" : "graphloom-intake-review";
  const mine = (r: Activity["reviews"][number]): boolean => {
    const user = r.user.toLowerCase();
    return (r.opening.split("\n")[1] ?? "").startsWith(`<!-- ${marker}: ${a.headSha} `) && (user === maintainer.toLowerCase() || (user !== a.author?.toLowerCase() && TRUSTED.has(r.association)));
  };
  return a.reviews.filter(mine).reduce<Activity["reviews"][number] | undefined>((last, r) => (last === undefined || r.at > last.at || (r.at === last.at && r.id > last.id) ? r : last), undefined);
}

function listing(results: LoopReadResult[]): { items: PullState[]; complete: boolean } {
  const result = results.find((r) => r.id === LISTING_AGAIN_ID) ?? results.find((r) => r.id === LISTING_ID);
  if (result === undefined || results.some((r) => r !== result && !ACTIVITY_ID.test(r.id))) throw new Error(`expected the one pull request listing, got ${results.length} result(s)`);
  if (!result.ok) throw new Error(`listing pull requests failed: ${(result.error ?? "no reason given").slice(0, 300)}`);
  const output = payloadOf(result) as { items?: unknown; page?: { complete?: unknown } } | undefined;
  if (output === undefined || output === null || typeof output !== "object" || !Array.isArray(output.items) || typeof output.page?.complete !== "boolean") throw new Error("listing pull requests returned no items and page");
  const items: PullState[] = [];
  for (const raw of output.items as Record<string, unknown>[]) {
    if (raw === null || typeof raw !== "object" || !Number.isSafeInteger(raw.number) || typeof raw.headSha !== "string" || !/^[0-9a-f]{40}$/.test(raw.headSha)) continue;
    items.push({
      number: raw.number as number,
      author: typeof raw.author === "string" ? raw.author : null,
      draft: raw.draft === true,
      labels: Array.isArray(raw.labels) ? raw.labels.filter((l): l is string => typeof l === "string") : [],
      headSha: raw.headSha,
      files: Array.isArray(raw.files) ? raw.files.filter((f): f is string => typeof f === "string") : [],
      fileTotal: typeof raw.fileTotal === "number" ? raw.fileTotal : null,
      // Unknown counts as a rename: the listing cannot then call the pull request documents-only.
      fileRenames: typeof raw.fileRenames === "number" ? raw.fileRenames : 1,
    });
  }
  return { items, complete: output.page.complete };
}

/** The candidates in the listing's order (oldest first), and the labelled pull requests that are not started, with why. `numbers`: those to be reviewed, by what the listing says. */
function select(owner: string, repo: string, loop: NonNullable<ReturnType<typeof parseProfile>["loop"]>, items: PullState[], kind: ReviewLoopKind, activity: ReadonlyMap<number, Activity> | undefined): { reply: LoopCandidatesReply; numbers: number[] } {
  const numbers: number[] = [];
  const documents = (loop.documents ?? []).map(globToRegExp);
  const candidates: LoopCandidate[] = [];
  const skipped: LoopSkipped[] = [];
  const seen = new Set<number>();
  for (const p of items) {
    if (seen.has(p.number)) continue;
    seen.add(p.number);
    const labels = p.labels.map((l) => l.toLowerCase());
    // Only the maintainer's trigger label starts a review; every other pull request is not mentioned.
    if (!labels.includes(kind.trigger)) continue;
    const ref = `${owner}/${repo}#${p.number}`;
    const key = `${kind.prefix}:${ref}@${p.headSha}`;
    // The longest key it may get names a review too (ids are far below 20 digits).
    if (key.length + 22 > MAX_KEY) { skipped.push({ key: key.slice(0, MAX_KEY), reason: `the subject key would be over ${MAX_KEY} characters: the owner and repository names are too long` }); continue; }
    const skip = (reason: string): void => {
      if (skipped.length < MAX_CANDIDATES) skipped.push({ key, reason: reason.length <= REASON_CHARS ? reason : `${reason.slice(0, REASON_CHARS - 3)}...` });
    };
    const stages = labels.filter((l) => STAGE_LABELS.includes(l));
    if (stages.length > 1) { skip(`ambiguous stage labels: ${stages.join(", ")}`); continue; }
    if (p.draft) { skip("draft"); continue; }
    if (loop.includeAuthor !== true && p.author !== null && p.author.toLowerCase() === loop.author.toLowerCase()) { skip(`opened by the maintainer (${loop.author}); loop.includeAuthor reviews those too`); continue; }
    // A rename's old path is not in the listing, so a listing with one never calls it documents-only.
    const documentsOnly = documents.length > 0 && p.fileRenames === 0 && p.fileTotal !== null && p.fileTotal > 0 && p.fileTotal <= p.files.length && p.files.every((f) => documents.some((re) => re.test(f)));
    if (documentsOnly) { skip("documents-only (loop.documents): no review graph reads it; the maintainer decides"); continue; }
    numbers.push(p.number);
    const read = activity?.get(p.number);
    // Read of another head (a push in between): nothing is known of this one, which is then new.
    const last = read !== undefined && read.headSha === p.headSha ? latestReview(read, loop.author, kind.graph) : undefined;
    if (last !== undefined && read!.labeledAt !== undefined && read!.labeledAt <= last.at) { skip(`this head was already reviewed (review ${last.id}), and ${kind.trigger} was set before that review was posted: for another review of it, remove the label and set it again`); continue; }
    // A review of this head and a label whose time GitHub did not say: the head's own subject, which the loop starts at most once.
    const again = last !== undefined && read!.labeledAt !== undefined ? `-r${last.id}` : "";
    if (candidates.length < MAX_CANDIDATES) candidates.push({ key: `${key}${again}`, taskArgs: [`${ref} at ${p.headSha}`], group: `pr:${ref}` });
  }
  return { reply: skipped.length > 0 ? { candidates, skipped } : { candidates }, numbers };
}
