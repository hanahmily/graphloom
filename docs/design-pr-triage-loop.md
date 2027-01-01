# PR maintenance, triage and the review loops

> **Update 2026-12-18: `pr-triage` is not a graph.** Its job (§5, the stage labels of §3 and §6) is the
> **Route node of `pr-maintain`** 0.8.0, [design-pr-maintain.md §15](design-pr-maintain.md#15-route-the-stage-label-of-a-prepared-pull-request-decided-2026-12-18-built-in-080).
> Below, "Route" is the node that replaced `pr-triage`, and "the Route loop" is the contributor loop of `pr-maintain`:
> there is no `pr-triage` plugin, loop file or `graphloom task new pr-triage`. Stages 2 to 4 (the two review
> loops and re-review) are unchanged, and so are the labels and their transitions. Where §5 and §15 differ
> (`ci.expected` and `ci.settleSeconds` are not built; the loop subject names the CI state), §15 wins.

> **Update 2026-12-22: reviews are maintainer-triggered, with no chaining.** A review starts only when the
> maintainer labels a pull request: `gl:intake-review` starts `pr-intake-review`, `gl:code-review` starts
> `pr-review` (the maintainer may label a pull request `gl:code-review` directly, skipping the intake review).
> Nothing sets either label automatically: Route in `pr-maintain` stays off or in dry run for the review stages
> (`route.enabled: false`, or `route.dryRun: true`), and a finished review does not set the next trigger (the
> intake review's clean result no longer sets `gl:code-review`, so §3's arrows from Route and from
> `pr-intake-review` into a review stage are what the maintainer does by hand). Instead the run **consumes its
> trigger label** once its review is posted and recorded: one guarded `transition-stage-label` with `from` the
> trigger and `to` empty (the label removed), bound to the head, taken from the profile's
> `stageLabels.consume: true` (off by default; exclusive with the older `stageLabels.transition`). A push or a
> restart therefore never triggers a review again, and the next review needs a new label from the maintainer. The
> `pr-review` loop (stage 3) is built on the same terms: `loops/banyandb-pr-review.json`, subject
> `review:<owner>/<repo>#<N>@<head40>`, the hook shared with the intake review through the kit
> (`kit/reviewloop.ts`), seeded from the intake report in the shared ledger when one exists, else a report-only
> prelude. Where §3, §5 and §6 describe Route or a review graph setting a review label, this update wins.

> **Update 2026-12-28: one opt-in exception, the re-review check.** With `graphs["pr-maintain"].route.reReview.enabled`
> (pr-maintain 0.15.0, off by default, `dryRun` first) pr-maintain adds `gl:code-review` to a pull request whose latest
> GraphLoom review left open items. It does so only when the author committed since that review (merges of the base do not
> count), CI is green, a quiet period has passed, fewer code reviews than the cap were posted, the intake review's necessity
> question N1 is not open (that one needs the maintainer), and a read-only judge finds every open item addressed or
> answered. The write is one guarded `transition-stage-label` bound to the head. This is the only automatic setter of a
> review trigger label. A finished review still sets no trigger, Route stays off or dry for the review stages, and
> `gl:intake-review` is never set automatically (since pr-maintain 0.17.0 it is, for an intake review the author answered; since 0.28.0 an
> answer may be a reply alone, with `onReply`) ([pr-maintain §16](design-pr-maintain.md#16-re-review-asking-for-the-next-review-once-the-author-answered-decided-2026-12-28-built-in-0150)).

Status: proposal, revised after an independent review (§12). `pr-maintain` is built
through 0.4.0: the first 0.2.0 slice ([#442](https://github.com/hanahmily/graphloom/pull/442)),
the changelog merge (0.3.0, #446) and Approve under the trust policy (0.4.0, #456);
[its design §13](design-pr-maintain.md#13-pr-maintain-020-other-authors-pull-requests-first-slice-built) is what is built, and
where §4 differs from it, §13 wins. Not built: `refresh_base { ref }` for fork
heads, the Describe classifier and Route are built since (pr-maintain 0.5 to 0.8); not built: the review graphs' hooks. Three graphs and a node take an incoming pull request from "opened" to "reviewed"
without the maintainer starting a run, each in its own loop on the hub's
[loop](design-loop.md) engine:

| Graph | Job |
|---|---|
| [`pr-maintain`](design-pr-maintain.md) | Gets the pull request in good shape: its branch current, its CI approved and running, its kind labels and milestone set ([§4](#4-pr-maintain-the-pull-requests-housekeeping)) |
| Route (a node of `pr-maintain`) | Decides which review graph runs next, and owns the stage labels ([§5](#5-route-the-handoff-built-as-pr-maintain-15); built as [pr-maintain §15](design-pr-maintain.md#15-route-the-stage-label-of-a-prepared-pull-request-decided-2026-12-18-built-in-080)) |
| [`pr-intake-review`](design-pr-intake-review.md) | Round 1 of the review |
| [`pr-review`](design-pr-review-graph.md) | Round 2 of the review |

`pr-maintain` 0.2.0's first slice is on main (#440, #442), and 0.8.0 adds Route in place of a separate `pr-triage` graph;
the two review graphs gain loop hooks and label handoffs. Each graph is built,
verified live and deployed on its own before the next ([§9](#9-stages-one-graph-at-a-time)).

## 1. Purpose and decisions

The maintainer (`hanahmily`) wants incoming pull requests, from anyone else,
prepared and routed automatically, and a person only where a person is needed.

| Decision | Consequence |
|---|---|
| One loop per graph | Each graph has a loop definition and a profile and lists only the pull requests it should act on. No run starts another; GitHub state and labels are the only handoff ([§2](#2-the-four-loops)) |
| `pr-maintain` prepares, Route routes | The graph that pushes branches and approves CI also sets the kind labels and the milestone; triage reads and sets only `gl:` stage labels. Triage runs no model and no contributor code ([§4](#4-pr-maintain-the-pull-requests-housekeeping), [§5](#5-route-the-handoff-built-as-pr-maintain-15)) |
| A stage label says whose turn it is or which stage runs next | The same rule for every graph; there is no label for "a review happened" ([§3](#3-stage-labels-the-state-machine)) |
| The maintainer's own pull requests and drafts are never listed | Skipped with a recorded reason, so `loop decisions` shows why |
| A documents-only pull request is never reviewed by a graph | Its files are all documents: it is labelled `documentation` and left to the maintainer (pr-maintain 0.13.0 applies no `gl:needs-maintainer`), and no review loop lists it. A design document needs the maintainer, and its content has no uniform policy a graph could check ([§4.5](#45-documents-only-pull-requests)) |
| A subject key names its stage and the full head | `triage:…`, `design:…`, `review:…`, each `@<40-hex head>`; `pr-maintain` keeps its own key form. One stage's success never holds another stage's subject ([§2](#2-the-four-loops)) |
| Hooks read GitHub, never the ledger | The state a hook needs (last reviewed head, graph and round) is in the posted review's markers; CI state is in check runs and statuses ([§7](#7-re-review)) |
| No locks between loops; one live review per pull request and graph | A review loop's candidates carry the group `pr:<owner>/<repo>#<N>` and the loop limits live runs per group; branch updates never wait for a review ([§6.3](#63-several-loops-on-one-pull-request)) |
| Every stage-label change is one guarded transition | One compare-and-set write, bound to the head the result is about ([§6](#6-outcome-labels-and-transitions)) |
| Re-reviews converge | A re-review judges only the previous round's open items and never opens a new one ([§7](#7-re-review)) |
| Approving CI runs only under an explicit trust policy | Off by default; a path exclusion is not the boundary ([§4.3](#43-approve-the-trust-policy)) |
| Deploy one graph at a time | Build, verify live and soak each graph before the next ([§9](#9-stages-one-graph-at-a-time)) |

## 2. The four loops

Each is an ordinary loop definition (design-loop §6) with `sink: "hub"`, stored
under the operator's `~/graphloom-loops/<name>/`, added with `graphloom loop add`,
checked with `loop enable --dry-run` and then enabled.

| Loop | Graph | Lists pull requests |
|---|---|---|
| `pr-maintain` | `pr-maintain` | open, not a draft, not the maintainer's, and any of: conflicting with its base (behind too, when it is about to merge); CI runs waiting for approval; no kind label; no milestone ([§4.1](#41-which-pull-requests)). Forks are described and approved from the start, integrated only once [§4.7](#47-forks-pushing-and-untrusted-code) lands |
| (Route) | `pr-maintain` | the same loop as the first row: a prepared pull request, not a draft, with CI settled ([§5](#5-route-the-handoff-built-as-pr-maintain-15), pr-maintain §15.4), carrying no `gl:` label, or `gl:awaiting-author` in an exit state |
| `pr-intake-review` | `pr-intake-review` | open, labelled `gl:intake-review`, and only that stage label |
| `pr-review` | `pr-review` | open, labelled `gl:code-review`, and only that stage label |

Each graph needs a `loopCandidates` hook and `"loop": { "protocol": 1, "reads": [...] }`
in its manifest, as `issue-fix` and `hub-janitor` have (design-loop §14); the
`pr-maintain` hook exists. A hook is pure: it asks for the reads it needs and
replies with candidates, oldest first, and `skipped` reasons for the rest. A pull
request with more than one `gl:` stage label is `skipped: "ambiguous stage
labels"` by every hook.

**Subject keys.** `triage`, `design` and `review` use
`<stage>:<owner>/<repo>#<N>@<head, 40 hex>`. `pr-maintain` keeps its own key
(`github:<owner>/<repo>#<N>@<12-hex head>`, with its base's head for a blocked
one), so the four never collide. The hub holds a subject for a live submission
and for a succeeded one until it is archived (a failed or canceled one releases
it), so a review key that did not name its stage would let a succeeded triage run
block the intake review of the same head. With the stage in the key, one stage
runs once per head and request: a retry of the same stage on the same head is the same
subject (reserved, never run twice), and a new head is a new subject. So is a trigger label set
again on a head that was reviewed ([below](#a-trigger-label-set-again-on-a-reviewed-head)). The
200-character key limit holds for an owner and repository of up to 100 characters
together; a longer pair is refused by the hook with a reason.

**Task requests.** The loop writes the request, with no `prepareTask` plan
(`taskArgs` reach only `task.request`, design-loop §14.2), so the request names
the head the hook saw: `Triage <owner>/<repo>#<N> at <head>.`,
`Intake review on <owner>/<repo>#<N> at <head>.` and
`Review on <owner>/<repo>#<N> at <head>.` (the forms the review parsers already
require, with the 40-hex head). What `task new` does for the review graphs (fetch
the head, pin it, prepare the base) the graph's **Fetch node** does itself in a
loop start, as `pr-maintain`'s Inspect does: it fetches `refs/pull/<N>/head`,
takes the commit `<head>` the request names, whatever the ref stands at now (the run ends
`superseded`, a successful no-op, only when that commit cannot be fetched,
[§6.2](#62-a-review-pins-the-commit-it-started-on)),
pins it under the graph's ref namespace and computes the merge base. That is a
change in each review graph's Fetch, built in its own stage. Built for the intake review
(0.3.0): the guard reports a missing head (exit 4) or a base that is not the merge base (exit 5);
Fetch then fetches the ref with a read-only `refresh_base` and moves HEAD to the merge base with a
soft reset ([intake review §3.1](design-pr-intake-review.md#31-task)). The hook's profile keys are
`loop.author`, `loop.includeAuthor` and `loop.documents` (the design documents, never reviewed); it skips
with a reason a draft, the maintainer's own, a documents-only one and one with more than one stage label.

Limits are conservative at first (`maxLiveRuns: 1`, `maxStartsPerTick: 1`).

#### A trigger label set again on a reviewed head

*Decided 2027-01-01 (pr-review 1.10.0, pr-intake-review 0.21.0).* A subject per head made a second request on the same head a
no-op: the label was set, and the loop said "already succeeded; not restarted". Such a request is ordinary: the author
answered in words, or the maintainer wants the head looked at again. Now a trigger label set again on a reviewed
head starts one new review, whoever set it.

The subject then names the latest review **this graph** posted on that head: `<stage>:<owner>/<repo>#<N>@<head>-r<review id>`. The hook
reads, for the labelled pull requests only, when the trigger label was last set and the reviews of the head
(`list-pull-activity`, twenty pull requests a read, five reads a tick; of more than a hundred, each tick reads others), and decides:

| What GitHub shows | Subject |
|---|---|
| No review of this head by this graph | `…@<head>`, as before |
| The label was set after the head's latest review | `…@<head>-r<review id>`: one new review |
| The label is no newer than that review | none, skipped with the reason: it is the label the review answered, which a failed removal left behind. Removing it and setting it again asks for another review |
| The label's time or the reviews could not be read | `…@<head>`, which the loop starts at most once |

- **Why the review's id and not the label event's.** The label may be set, removed and set again while one review is queued, running or blocked. Each
  event would be a new subject beside that run. The review's id changes only when a review is posted, so until then every
  label names the same subject, and the loop already knows it.
- **A run that goes on.** A review still running on this head holds its subject. Between its post and its label removal, and for a newer
  head, `maxLivePerGroup: 1` holds the second one ([§6.3](#63-several-loops-on-one-pull-request)).
- **A run that stopped.** One blocked before it posted keeps its subject, and the operator resumes or releases it as before. One
  blocked after it posted (it owes only the label's removal) has done its review: the label left behind starts nothing. Only a person who removes that label and sets it again starts a review beside the blocked run,
  which the hook cannot see (`pr-maintain` never does: to it the label left behind is a review still pending). Settle the blocked run first, since until its ledger is written the next review does not know its items.
- **Which reviews count.** Those whose second line is this graph's head marker, posted by `loop.author` or by an owner, member or
  collaborator who is not the pull request's author. The marker is public text, so nobody else can hold back a review with one. A
  review account with none of these roles (an app) is not recognized, and its pull requests keep one review per head.
- **At the upgrade.** Nothing is converted. A labelled pull request whose head has no review keeps its subject. One whose label was
  set again after a review of that head gets one review on the first tick. One with a label left behind is skipped with the reason.
- **What the second review says.** When the author replied to an open item, it looks only at the open items again, with the
  replies, and raises nothing new (since pr-intake-review 0.22.0 and pr-review 1.11.0: [intake review §7.2](design-pr-intake-review.md#72-the-same-head-after-a-reply-0220),
  [PR review §9.3](design-pr-review-graph.md#93-re-checking-earlier-findings)). With no reply, the label is a request for a full review. The
  published report page of a head has one address, so the new report takes the place of the earlier one.

## 3. Stage labels: the state machine

The `gl:` stage labels are written only by Route, the two review graphs and,
for holds, `pr-maintain`. The graphs create a missing label. (The content labels,
`bug`, `enhancement` and the like, are the repository's own and are
`pr-maintain`'s, [§4.4](#44-describe-kind-labels-area-labels-and-milestone).)

| Label | Meaning | Set by | Cleared by |
|---|---|---|---|
| `gl:intake-review` | The maintainer asks for the intake review: `pr-intake-review` runs | the maintainer (Route only with its review stages enabled, which the live profile does not) | `pr-intake-review` consumes it once its review is posted (`stageLabels.consume`) |
| `gl:code-review` | The maintainer asks for the PR review: `pr-review` runs | the maintainer (never `pr-intake-review`; Route only with its review stages enabled); `pr-maintain`'s re-review check with `route.reReview.enabled` ([pr-maintain §16](design-pr-maintain.md#16-re-review-asking-for-the-next-review-once-the-author-answered-decided-2026-12-28-built-in-0150)) | `pr-review` consumes it once its review is posted (`stageLabels.consume`) |
| `gl:awaiting-author` | The contributor's turn: open questions or findings, red CI, or a head that changed after a pass | `pr-intake-review`, `pr-review`, Route | a re-review request ([§7](#7-re-review)), a recovered CI or a new head ([§5.3](#53-red-ci-and-its-exit)), or the maintainer |
| `gl:needs-maintainer` | The maintainer's decision. Since pr-maintain 0.13.0 pr-maintain applies it nowhere (a documents-only pull request, a branch it cannot bring current, protected paths or an untrusted CI configuration get one hold comment and no label, and its loop no longer skips a pull request for carrying it); `pr-intake-review` still sets it for an open N1 (is the change necessary), or three re-review rounds without convergence. No loop lists it | `pr-maintain`, Route, `pr-intake-review`, a re-review | the maintainer |
| `gl:review-passed` | `pr-review` found nothing open: only the maintainer's merge decision is left | `pr-review` | the maintainer, or [§6](#6-outcome-labels-and-transitions) when the head changes |

The picture is [pr-triage-label-states.drawio](pr-triage-label-states.drawio).

```
 opened ─ pr-maintain (branch current, CI approved, kind labels, milestone) ─ Route ───┬─ feature ───▶ gl:intake-review
                                                                                          │      └─ pr-intake-review ─┬─ clean ───────────▶ gl:code-review
                                                                                          │                           ├─ open questions ──▶ gl:awaiting-author
                                                                                          │                           └─ N1 open ─────────▶ gl:needs-maintainer
                                                                                          ├─ bug / tiny ─▶ gl:code-review ─ pr-review ─┬─ clean ──▶ gl:review-passed
                                                                                          │                                             └─ findings ▶ gl:awaiting-author
                                                                                          ├─ red CI ─────────────────────────────────────────────▶ gl:awaiting-author
                                                                                          └─ documents only ──────────────────────────────────────▶ gl:needs-maintainer
 pr-maintain holds: untrusted CI, protected paths, a conflict it cannot resolve ────────────────────────────────▶ gl:needs-maintainer
 gl:awaiting-author ─ author re-requests review, head changed ─ Route relabels ─▶ the stage that posted last
 gl:awaiting-author (red CI) ─ a new head or a recovered CI ─ Route runs again
 gl:review-passed ─ the head changed ─▶ gl:awaiting-author (re-request review to run again)
```

## 4. `pr-maintain`: the pull request's housekeeping

`pr-maintain` 0.1.0 (#440, on main) keeps a pull request current: rebase onto the
base, resolve conflicts as the change's implementer would, run the profile's checks
again, force-push with a lease, stop for the maintainer on a conflict it cannot
resolve. This design extends it, as `pr-maintain` 0.2.0, to do the rest of a pull
request's preparation. The graph's cut is in [§4.6](#46-the-graphs-cut); the facts that
shape it follow.

What 0.1.0 does **not** cover, and this design needs:

- **Other authors and forks.** Its loop lists only `loop.author`'s pull requests and
  skips a fork's head. `refresh_base { branch }` fetches only `+refs/heads/<branch>`,
  so a fork's `refs/pull/<N>/head` is reachable only through `task new`'s plan.
  Contributors' pull requests are mostly forks ([§4.7](#47-forks-pushing-and-untrusted-code)).
- **A stop writes nothing and holds the loop.** In 0.1.0 an unresolvable conflict, a
  failing check, a refused push and "pushing not enabled" are hub stops. After a stop
  no node runs, so nothing can write a label, and a blocked run holds its loop until
  the operator releases it (design-loop §8.1): one contributor's conflict would stop
  maintenance of every other pull request. A contributor loop therefore ends such a
  pull request with a **hold**, not a stop ([§4.6](#46-the-graphs-cut)).
- **No label, milestone or approval work at all**, and no read of the profile's
  `changelog`.

### 4.1 Which pull requests

The loop's `list-pull-states` read is extended so one paged query returns, per pull
request: labels, milestone, `isCrossRepository`, `maintainerCanModify`, author, the
head commit's check suites (`conclusion: ACTION_REQUIRED` marks runs awaiting
approval) and `files(first: 100)` (a pull request with more files is refused for
documents-only, never cut). The hook lists a pull request when it is behind or
conflicting (see "Behind or conflicting" below), has runs awaiting approval, has no kind label, or
has no milestone. Since 0.13.0 the loop does not skip a pull request for a label: a hold is one comment
per head and reason (idempotent by its marker), and a later head or base move is a new
subject, evaluated afresh. `loop.labels.none` excludes a label the operator wants out.

**Subject keys.** The loop engine already runs one key once: a run key is
`loop:<name>:<subject>:<generation>` and the loop never resubmits a key whose
submission ended, archived included (design-loop §7). So:

- **Describe or Approve work only** (a missing label or milestone, runs awaiting
  approval): `github:<o>/<r>#<N>@<head, 12 hex>`. A milestone that "none fits" is
  looked at once for that head; the next push is a new key.
- **Branch work due** (behind and due, conflicting, or blocked and behind; integration or `update`):
  `github:<o>/<r>#<N>@<head12>-<base12>`, so a moved base lists it again. That run
  repeats Describe; its deterministic parts keep what is set, and the bound below
  limits how often a "none fits" milestone runs the classifier.

**Behind or conflicting.** 0.1.0 lists every `blocked` pull request, and a
contributor's open pull request is almost always `blocked` (waiting for review).
With `when: "behind"`, every merge to the base would force-push every contributor's
branch and rerun their CI. For other authors the default is therefore
`when: "conflicting"`; a behind pull request is due only when it is about to merge
(it carries `gl:review-passed`), which is when strict status checks need it.

### 4.2 Branch currency and changelog conflicts

The changelog merge and its check are built in `pr-maintain` 0.3.0 (#446), shared with
issue-fix 0.33.0's Integrate; the text below is the reasoning.

Rebase and conflict resolution are `pr-maintain`'s existing work. Two pull requests
that each add a `CHANGES.md` line conflict on every merge and the resolution is "keep
both, once", but nothing guarantees that today: the resolver (the kit's
`integration.ts`) has no changelog rule, "keep both sides' intent" is prompt text, a
conflict counts as settled when the agent says `resolved` and no markers remain, and
`pr-maintain` does not read the profile's `changelog` at all. A release on the base
adds a new first `## ` section, and a clean text rebase leaves the pull request's
entry under the released version, which breaks `first-release-section-entry` with no
conflict. The changelog merge is its own slice after 0.2.0 ([§9](#9-stages-one-graph-at-a-time)); it adds, ahead of any agent:

- **A deterministic changelog merge.** When the changelog path conflicts and both
  sides only add list lines in the first section, write the base's section plus the
  pull request's added entries that are not already present (compared after trimming
  and collapsing whitespace), in the matching subsection. When that file was the only
  conflict, no agent runs. Where both sides edited the same entry to different text,
  or the structure is not sectioned bullets, it is not resolved: the agent takes it in the author loop, and it holds in the contributor loop.
- **A check after every integration, conflicted or not**: every entry the pull request
  added and every entry the base added appears exactly once, inside the current first
  section. This also protects the issue-fix author loop's parallel pull requests.

Any other conflict is the agent's, under 0.1.0's rules, **in the author loop only**.
In the contributor loop the resolver agent never runs: any conflict the deterministic
changelog merge does not settle ends the run `held` at once (one hold comment naming the conflicting files as the reason, no label since 0.13.0). In the author
loop it stays the hub stop `integration-conflict` ([§4.6](#46-the-graphs-cut)).

### 4.3 Approve: the trust policy

Built in `pr-maintain` 0.4.0; the conditions and how each is checked are
[`design-pr-maintain.md` §13.7](design-pr-maintain.md#137-approve-built-in-040), which is authoritative. In short:
approving a first-time contributor's workflow run executes their code with the
repository's CI, and a path exclusion is not a boundary (a change to an ordinary test
or source file runs under unchanged CI), so Approve approves only when **all** hold,
each checked by plugin code, and otherwise ends `held` (one
comment, no label since 0.13.0, naming the first failed condition):

1. the profile enables it (`ci.autoApprove`, off by default, on for BanyanDB);
2. every pending run is a `pull_request` run (never `pull_request_target` or
   `workflow_run`, which run with the base repository's secrets);
3. every pending run's workflow is in `ci.trustedWorkflows` and is provably on
   GitHub-hosted runners (read from the base branch, with nothing under `.github/`
   changed since the oldest pending run was created);
4. the diff touches nothing under `.github/`, no protected path and no file the trusted
   workflows read as a script;
5. the run ids and `head_sha` are read at Approve time and only runs of the inspected
   head are approved.

With condition 1 off, every pending first-time-contributor run is the maintainer's to
approve in the GitHub UI, and the pull request waits for the maintainer (a hold comment, no label since 0.13.0).
Approving makes no new head; it only lets CI start.

### 4.4 Describe: kind labels, area labels and milestone

Describe gives the pull request the labels and milestone a maintainer would give it
by hand, so the repository's own views (label filters, milestone progress) stay
useful, and so Route can route from labels alone. It needs only the pull
request's file list, which the GitHub files read gives for a fork without any fetch.

- **Labels come only from the repository's existing ones** (`list-labels`), never
  invented. **Kind** (`bug`, `enhancement`, `documentation`, ...), first match wins:
  a kind label the pull request already has (kept); the labels of the issue it
  closes (`closingReferences` of its body) mapped through the profile's `routing`
  lists (`feature`: `enhancement`, `feature`, `kind/feature`; `fix`: `bug`,
  `kind/bug`, `chore`, `documentation`); a **classifier** job otherwise (a later
  slice, [§9](#9-stages-one-graph-at-a-time)). Area labels (`area/...`, `component/...`) come from the profile's
  `areas` map of path globs to labels over the diff's files, so they are
  deterministic (empty for a repository with no area labels); the classifier may pick
  area labels from the same list when no glob matches, and its picks outside the
  list are dropped.
- **The classifier** is one agent job over a report-sized diff summary (paths, hunk
  counts, a bounded patch excerpt) answering `feature` or `fix` with a one-line
  reason. A new package, public API, CLI flag, wire or storage format, or a new
  capability is a feature; a regression fix, a behaviour correction, a test, a
  refactor, a docs or dependency change is a fix. An unclear answer is `feature`
  (intake review is the cautious path). It never sees the repository's tokens or
  the review ledger, its output is bounded by a result contract checked by plugin
  code, and it only picks labels.
  Built in pr-maintain 0.6.0 as `design-pr-maintain.md` §13.11: it picks one of the
  `routing` lists' labels, high confidence only (an unclear answer sets no label, and
  Route then takes the cautious path), and area labels stay glob-only.
- **Milestone**, first match wins: the milestone the pull request already has
  (kept); the milestone of the issue it closes; the one open milestone the profile
  names as `milestone.default`; the classifier's pick among open milestones
  (`list-milestones`: title, due date, description) with a one-line reason.
  Otherwise none is set, recorded as "no milestone: none fits", not guessed.
- **Never overwrite a person.** A label or milestone a human set stays; Describe only
  adds labels and sets a milestone on a pull request that has none. Each choice is
  recorded in the run's evidence (what, why, from which rule), so the maintainer can
  correct it with one edit, and a correction is not undone: on a later head Describe
  reads the current state first.
- **Writes**: `add-labels` and `graphloom.github/update-issue` with `milestone` (it
  works on pull requests, since GitHub treats them as issues); both exist and are
  idempotent.
- **Describe never fails the run.** A failed classifier or a failed label write is
  recorded (for example "classifier failed, nothing set"), the node still succeeds,
  and Route keeps skipping that pull request with the reason "waiting for
  pr-maintain", since a failed loop run would hold branch maintenance for every other
  pull request.

### 4.5 Documents-only pull requests

When **every** changed file matches the profile's `documents` globs (BanyanDB:
`docs/design/**` only, which is where design documents live; a renamed or deleted
file counts by both its paths), the pull request is not routed to a review graph.
`pr-maintain` labels it `documentation` (the repository's own label) and skips
Integrate, Check, Update and Approve, even when the pull request conflicts: there is no code
to test and no CI to approve, and the maintainer handles the rest. Route reads
the same file list and, since 0.13.0, applies no label and routes nothing: a design document always needs the
maintainer, and what it argues has no uniform policy for a graph to apply. This is
plugin code over the file list, with no classifier and no judgement of the text. A
pull request that changes any other file, even one line of code or CI configuration
beside a document, is not documents-only. A changelog file alone is **not** a
document: other `docs/` pages, `README.md` and `CHANGES.md` changes route like any
pull request. Both graphs read the `documents` globs from the shared profile.

### 4.6 The graph's cut

The whole topology is cut in 0.2.0, including nodes that are no-ops until a later
slice, so later slices never change it and runs are never stranded by "topology
changed, `--update-plugin` refused" (as with issue-fix 0.32.0). The overall outcome is
the terminal node's; the run's evidence lists each step.

| Node | Terminal | Outcome when it ends the run |
|---|---|---|
| `inspect` (start) | yes | `closed`, `superseded`, `not-listed` (a draft or the maintainer's, re-checked) |
| `describe` | yes | `described`, `documents-only` |
| `integrate` | no | |
| `check` | no | |
| `push` | yes | `pushed`, `superseded` (lease lost) |
| `update` | yes | `updated`, `superseded` |
| `approve` | yes | `approved`, `nothing-to-approve` |
| `hold` | yes | `held` |

Edges: `inspect → describe`; `describe → integrate` (the author loop, and the
contributor loop only for a changelog-only conflict: the branch needs integrating and
the pull request is not documents-only); `describe → update` (contributor loop: behind,
clean and due, [§4.7](#47-forks-pushing-and-untrusted-code)); `describe → approve` (no branch work needed or possible, and not
documents-only); `describe → hold` (a contributor conflict that is not changelog-only);
`integrate → check → push` (the author loop); `integrate → push` (the contributor path:
changelog merge, then push, with no check); and `integrate`, `check`, `push`, `update`
and `approve` `→ hold`.

- **Describe comes first**, so labels and milestone land even when integration holds.
- **Approve runs only on a path with no push.** Approval is per run per head: approving
  and then pushing wastes it (the push replaces the head), and pushing and then
  approving finds nothing (the new head's runs are created after the push event). A run
  therefore updates the branch or approves, never both. After a push the run ends
  `pushed`; the next tick sees a new head, a new key, and if its runs await approval
  that run goes `describe → approve`. Whether a maintainer's push to a fork branch
  needs approval at all is verified on the scratch fork (stage gate 4); either way the
  design holds.
- **Approval stays useful while a pull request is behind**: `pull_request` CI runs on
  the merge ref with the current base, so being behind affects only strict branch
  protection.
- **`hold` is a node, not a stop.** It writes one comment (no label since 0.13.0)
  naming the reason, then succeeds `held`.
- **A profile switch keeps 0.1.0 as it is.** `holds: "stop"` (the default) keeps
  today's hub stops, including the `integration-conflict` question the operator
  answers, so the issue-fix author loop behaves as before and `hold` is never
  reached. `holds: "label"` is for the contributor loop.
- Each node's requirement must be satisfiable on its no-op path, so a node that does
  nothing in a slice still succeeds.

### 4.7 Forks, pushing and untrusted code

- **Fetching a fork's head** uses the generic controller extension `refresh_base { ref }`
  (built, core design §21): any `refs/…` name of the base's remote, fetched read only into
  a controller-owned tracking ref, with no pull-request notion; the contributor loop asks
  for `refs/pull/<N>/head`, which GitHub serves in the base repository for a fork too.
- **`push-branch` and forks.** It targets the head repository but does not check
  `maintainer_can_modify`; a fine-grained token scoped to the base repository may not
  push to the fork, or read its branch-protection status, which `push-branch` reads
  before every push. Without `maintainerCanModify` a pull request is never worked on:
  a behind-and-due one goes `describe → update → hold` and a conflicting one
  `describe → hold`, before anything is written. Token reach is verified with the real
  token on the scratch fork.
- **A clean behind pull request of a contributor is updated with GitHub's update-branch**
  (`expected_head_sha`), not rebased and force-pushed: done on GitHub's side, no local
  checks, a merge commit that is fine under squash merges, and a smaller write. A rebase
  update, when the profile asks for it, uses the GraphQL `updatePullRequestBranch`
  (the REST call has no rebase option). It is due only when the pull request is about
  to merge ([§4.1](#41-which-pull-requests)). The write is asynchronous (202), so the executor re-reads the head for
  up to 60 s; `conflict`, or 403/404 as `refused`, is settled and never retried and the
  run holds; 422 "head sha didn't match" is `superseded`; an ambiguous failure rereads
  the head and retries once. The executor is `graphloom.github/update-pull-branch`
  ([§8](#8-github-executors)), under the same `github.pushTokenEnv` grant as `push-branch`: it moves a branch that may
  be on the contributor's fork, which is the same authority as a push.
- **Authorship.** Replay keeps each commit's author; when replay does not reproduce
  the checked tree, the squash commit takes the head commit's author, which would lose
  other contributors of a multi-author pull request. For an Apache repository the
  squash adds a `Co-authored-by:` trailer for every distinct author it squashes.
- **Contributor code.** The contributor loop runs neither the resolver agent (any
  conflict beyond the changelog merge holds) nor the local Check node (the
  contributor's own CI is the check), so no contributor code runs in a local command
  job and no model reads a contributor's diff for a conflict; the Describe classifier
  still reads a bounded diff summary ([§4.4](#44-describe-kind-labels-area-labels-and-milestone)). The author loop keeps both. For the
  author loop, and for any later decision to run Check on contributors: the runner
  already keeps the push token out of the command executor and the agents, but
  before this document claims a boundary it is verified that the read and write token
  variables, `~/.config/gh` and the agents' logins are masked from command jobs (not
  verified yet).

## 5. Route: the handoff (built as pr-maintain §15)

One graph, one run per (pull request, head). It reads GitHub, runs no model and no
contributor code, uses no Docker, needs a clone only to read the diff's paths, and
writes only `gl:` stage labels and hold comments. Its nodes are Inspect and Route.

### 5.1 When a pull request is ready for routing

The hook lists a pull request when **all** hold, each from GitHub:

1. its branch is current (`mergeable_state` is neither `behind` nor `dirty`), or it is behind
   with no update due and its CI is green (pr-maintain 0.22.0, [§15](design-pr-maintain.md#151-where-it-runs));
2. no workflow run for the head waits for approval;
3. CI for the head is **settled** ([§5.2](#52-when-ci-is-settled)), or the pull request is
   documents-only (which needs no CI);
4. it carries a kind label of the profile's `routing` lists, or is documents-only.

A pull request that fails 1 to 4 is `skipped` with the first failed condition as the
reason ("branch not current", "CI runs await approval", "CI pending", "waiting for
pr-maintain"), so `loop decisions` shows what each waits for.

### 5.2 When CI is settled

"Green" needs a contract, because a check run read alone says nothing about a
required check that has not been created yet. The profile's `ci` section says:

- `ci.expected`: the check names (check runs and commit status contexts) that must be
  present. When empty, every check present counts and at least one must exist.
- A head is **settled** when both reads are complete (every page), every expected
  check is present, none is queued, in progress or pending, and the latest
  completion is at least `ci.settleSeconds` old (default 120), since a workflow may
  create a later job after an earlier one ends.
- **Green**: every settled check concludes `success`, `neutral` or `skipped`. **Red**:
  any other conclusion (`failure`, `cancelled`, `timed_out`, `action_required`, an
  error status). A missing, empty or unreadable CI state is *pending*, never green. A
  rate-limited read defers the tick (design-loop §14.5).

With pr-maintain's `route.ci: "ignore"` (0.26.0, opt-in) conditions 2 and 3 of §5.1, this section and §5.3 do not apply: CI plays no part
before the maintainer's approval ([pr-maintain §21](design-pr-maintain.md#21-ci-only-after-the-approval-decided-2026-12-30-built-in-0260)).

### 5.3 Red CI and its exit

| Node | Does | Outcome |
|---|---|---|
| Inspect | Reads the pull request (`get-pull`: head, base, `mergeable_state`, author, head repository), its files, its labels and its CI. Ends `skipped` (a successful no-op; the key stays reserved) when the head is no longer the request's (`superseded`), the author is the maintainer, or the pull request is a draft or closed | continue, or `skipped` |
| Route | Documents-only: not routed (0.13.0; no label). Red CI: transition to `gl:awaiting-author` with a hold marker. Green: read the kind label and transition to `gl:intake-review` (a feature label) or `gl:code-review` (a fix label); both present: feature wins | the transition |

Triage can set `gl:awaiting-author` before any review has run, so the re-review path
of [§7](#7-re-review) (which needs a previous review) does not apply. The hold records itself:
one comment from the viewer with the marker `<!-- graphloom-triage-hold: <head, 40 hex>
<reason> -->` (distinct from `pr-maintain`'s `graphloom-pr-maintain-hold`, which marks its own holds), written with the label. The hook lists a `gl:awaiting-author`
pull request that has a hold marker and no review marker for triage again when its
head differs from the hold's head (the author pushed), or when the same head's CI
is now green (a rerun passed); the next Route replaces the label in one transition.
`gl:needs-maintainer` is the maintainer's to clear; no hook lists it.

## 6. Outcome labels and transitions

> Since 2026-12-22 (the update at the top) a review graph with `stageLabels.consume` sets no outcome label: it removes
> the label that triggered it. The outcome transitions below apply only to a profile with `stageLabels.transition`.

- **`pr-intake-review`** after its result is final: `gl:code-review` when every
  question passed and no item is open (its clean review is posted); `gl:needs-maintainer`
  when N1 (is the change necessary) is open, since that is a project decision;
  else `gl:awaiting-author`, since its open items are questions in the one
  `COMMENT` review it posts to the contributor.
- **`pr-review`** after the review is posted (its verdict stays in the review's
  first line): `gl:review-passed` when nothing is open, else `gl:awaiting-author`.

**One guarded transition.** Removing the old stage label and adding the next as two
writes leaves a window with no label (triage reroutes the pull request) or with
both. A stage change is therefore one write by one executor,
`graphloom.github/transition-stage-label` (`number`, `from`, `to`, `expectedHead`; since executor-github 0.12.3 `to` may be empty, which removes the stage label),
which reads the pull request and then replaces the label set in one request
(`PUT /issues/{n}/labels`: the non-`gl:` labels unchanged, the one stage label
`to`). A pull request that has no stage label yet has `from` empty. It reconciles
by the state it reads:

| State read | Result |
|---|---|
| The head differs from `expectedHead` | no change; typed `stale`; the run ends `superseded` |
| Stage labels are exactly `{to}` | already done (a retry); no change |
| Stage labels are exactly `{from}` | write `to` |
| Anything else (a person or another graph moved it) | no change; typed `moved`; the run ends with its result recorded and no label |

So a retry after a crash finishes the transition or sees that it is done, and never
resurrects a label a later stage already consumed. The transition's identity is
(graph, head, outcome), so the write is idempotent. A review that posted for an
older head because the author pushed mid-run is `stale`: its review stays on the
pull request (its marker names the head it reviewed), but no label is set for the
new head.

### 6.1 A head that moved only by a merge of the base is the same change

An author who merges the base branch into the pull request moves the head and leaves
the change alone (#1573: reviewed at `1860797e24a7`, then a plain merge of `main` to
`1642fc99c164`). Treating that as a new head left the review's trigger label on the
pull request (the consume write found it `stale`) and would have made the loop review
the same change again. The review graphs therefore decide it themselves, with the
predicate of the review kit's `samechange.ts`, and the executor's guard stays strict.

- **Identity.** The pull request's own diff as GitHub serves it for each head: for every
  changed file its path, previous path, status and its added and removed lines in
  order. Context lines, hunk headers and line numbers are not part of it (a merge of
  the base shifts them). Two heads are the same change when the two file lists are equal
  under that identity. The identity is content, not ancestry: a rebase or force-push
  whose diff holds the same lines is the same change, one that edits a line is not,
  and a merge that resolves a conflict inside the change is not.
- **Fail closed.** Unsure is changed: a patch GitHub omitted (binary, too large), a
  list not read whole, an empty list, a read that failed twice, or a head that moved
  again while the files were read.
- **Where it applies.** Since pr-review 1.7.0 and pr-intake-review 0.17.0 the one head check is the
  last step before Publish ([§6.2](#62-a-review-pins-the-commit-it-started-on)), and it is the
  predicate's only caller besides the catch-up it decides: a head other than the pinned one makes the
  run read the files at that head (and the metadata once more, which must show the same head) and compare
  them with the files of its own Fetch snapshot. For the same change the review is posted as it
  is, with the line "Reviewed at `<pinned12>`; the head has since moved to `<head12>` (no change to the pull request's own diff)",
  and the trigger label's write is bound to the new head (`expectedHead` is the head the check
  judged, so a push after it still finds the label's head `stale`); the idempotency key
  stays the reviewed head's. Before 1.7.0 the check ran after the post, only to bind the label write.
  The review itself is posted at the reviewed head (its marker names it, unchanged).
- **Not built.** The loop hook does not skip a still-labelled pull request whose last
  review is of the same change: the hook has the listing only (no review marker, no
  patches), the maintainer's label is the trigger, and the consume above removes the
  label after every posted review, so a base merge leaves nothing to re-list. A run
  that did not consume (a failed write) can still review a later head again.

**A head that changes after a pass.** `gl:review-passed` certifies one head. Triage's
hook lists a pull request labelled `gl:review-passed` whose head differs from the
head named in the latest review marker (and is not the same change by
[§6.1](#61-a-head-that-moved-only-by-a-merge-of-the-base-is-the-same-change), the
same predicate, so a merge of the base alone does not clear the pass), and moves it to `gl:awaiting-author` with one
comment ("the head changed after the review of <sha>: re-request review to run
again"). No review runs on a push alone, as agreed ([§7](#7-re-review)); the label
simply stops claiming what it no longer knows. The stage labels `gl:intake-review`
and `gl:code-review` need no sweep: a loop consumes them under a key that names
the head.

### 6.2 A review pins the commit it started on

*Decided 2026-12-28 (maintainer, #536; pr-review 1.7.0, pr-intake-review 0.17.0, review kit).* A review run is started for
one commit (`review:<owner>/<repo>#<N>@<head40>`). Before 1.7.0 its Fetch read `refs/pull/<N>/head`: a head that moved before Fetch
ended the run `superseded` with nothing reviewed, and one that moved mid-run was followed. Heads move often without the
author, since `pr-maintain` merges the base into a behind branch, and the stopgap that paused those updates while a review label
was on (pr-maintain 0.14.0, [§13.4.1](design-pr-maintain.md#1341-a-pending-review-pauses-the-branch-work-0140)) was a lock
between two loops, which is the wrong direction: a branch fell behind its base while its review waited in the queue. There is **no
lock**: a review pins the commit it started on and finishes it, whatever happens to the head. A review of a commit that is no longer
the head still carries real information.

- **Pin.** Fetch takes the pinned commit, not the ref's current commit. The commit comes with the read-only fetch of the pull ref
  whenever the head only moved on (a merge, a later push: the old head is in its history); a head replaced by a force-push is the
  only case the commit may be gone. The base is the merge base of the pinned commit (the guard moves HEAD to it, as before), and the
  pull request's own diff is computed from the Git objects when GitHub's file list no longer describes the pinned commit
  (kit `localdiff.ts`: one manifest command, then a patch per file in read-only batches; the same fields as GitHub's, a patch too
  large for one report omitted as GitHub omits it). The title, body, commits, reviews, threads and checks are read once, at the
  start. The request's head, not the metadata Fetch read, is the pinned commit for every validator.
- **One head check, at the last step before Publish** (kit `catchup.ts`). Publish's first step reads the head once (and its files
  when it moved, then the metadata again, which must show the same head). Where the head stands decides the review:

  | The head | The review |
  |---|---|
  | did not move | the pinned commit, as before |
  | moved, and the pull request's own diff is the reviewed one (only base merges, or a rebase carrying the same lines: [§6.1](#61-a-head-that-moved-only-by-a-merge-of-the-base-is-the-same-change)) | published as it is, on the pinned commit, with the line `Reviewed at <pinned12>; the head has since moved to <head12> (no change to the pull request's own diff).` |
  | moved, and the author changed the pull request's own diff | **one catch-up**: the delta is the files whose own diff at the new head differs from the pinned commit's (a base merge shifts lines and leaves the identity alone, so it is taken out), reviewed by one read-only agent job on the graph's reviewer harness; the review is published on the new head with `Reviewed at <pinned12>, caught up to <head12>.` |
  | moved and the read cannot say whether the diff changed (a failed read, a head that kept moving, a patch GitHub omitted) | fails closed: the pinned review, with the move said |

- **What the catch-up raises.** Only new items, from lines the delta added (anything else the job returns is dropped), at most ten,
  listed in the body under the verdict and counted as open (so `Changes requested: n open` follows; a clean intake review's note stops
  being true and is dropped). They are not recorded in the ledger: the pinned review's findings are, and the next round re-reads.
  The pinned review's inline comments stay inline only when their file is not in the delta and the same line holds the same text at the
  new head; the others are moved into the body, where they are still read (GitHub shows an inline comment against the commit it was
  posted on, and a line that moved would point elsewhere). The reviewers are the graph's own: pr-review's correctness reviewer harness
  with the three aspects as the focus, the intake review's answerer harness with the design questions as the focus.
- **Once.** After the catch-up the head is read once more. If it moved again, the run publishes anyway, on the head the catch-up
  reached, and says where the head now stands (`; the head has since moved again to <head12> (the next round's: there is one catch-up per run)`).
  A later author change is the next round's (the opt-in re-review of pr-maintain 0.15.0 reads the reviewed commit from the review's marker).
- **Publish on a commit.** The review is posted with `commit_id` set to the commit it covers (the pinned one, or the caught-up head),
  its marker (`<!-- graphloom-review: <head> <nonce> -->`) and idempotency key name the same commit, and the trigger label's write is
  bound to the head the review covers or to one that did not change the pull request's own diff; otherwise it stays bound to the
  pinned head, finds it `stale` and leaves the label. The runner's write grant is checked before a catch-up job is dispatched, so a
  run that may not post spends nothing on it.
- **Superseded stays only for a commit that cannot be fetched.** The guard, run again after the read-only fetch of the pull ref, still
  finds the pinned commit missing: a successful no-op with that reason, nothing read or posted. The fetch goes through the
  controller's `refresh_base` `ref` (a `refs/...` name), so a commit GitHub still serves by hash but no longer reachable from the
  pull ref is not fetched by hash; asking the controller to fetch a commit id directly is a follow-up.
- **No new node.** The head check and the catch-up are reads and one job inside Publish; the graphs' nodes, edges and outcomes are
  unchanged ([graph topology](design-graph-topology.md)).

### 6.3 Several loops on one pull request

*Decided 2026-12-28 (maintainer, #537; pr-review 1.8.0, pr-intake-review 0.18.0, pr-maintain 0.16.3, loop and SDK `group`).* Four loops act on one pull
request (the intake review, the code review, `pr-maintain`'s update and its merge), each designed alone, one run per subject and a
subject per head. The rule that joins them is **no locks between loops**: readers (the reviews) never block writers
(`pr-maintain`), and what is left to coordinate is among readers of the same pull request.

- **One live review per pull request and graph.** A review loop's hook gives each candidate the group `pr:<owner>/<repo>#<N>` (kit
  `reviewloop.ts`; opaque to the loop and the hub), and the shipped loop definitions set `limits.maxLivePerGroup: 1`
  ([loop §14.2](design-loop.md)). A second trigger label on a newer head, while the older head's review is queued or running,
  is skipped as `waiting: 1 run of group "pr:o/r#7" is live (s-… (running)) …` in `loop decisions`, and is picked up by the first tick
  after the older run has ended (its label is consumed when its review posts; a re-applied label on the newer head is the maintainer's
  next trigger). It is per loop because each graph has its own loop and the wanted rule is per graph: the intake review and the code
  review of one pull request are different graphs and may run together; a cross-loop limit would give the hub a notion of "the same pull
  request" across graphs, which is plugin knowledge. `maxLiveRuns` still bounds the loop as a whole.
- **Readers never block writers.** Nothing in `pr-maintain` waits for a review: since 0.16.0 `update.skipWhileLabels` defaults to `[]`, the
  branch update, the changelog merge, Integrate, Check and Push do not read the trigger labels (an operator may opt in to the pause by listing them), and a review pins the commit it started
  on ([§6.2](#62-a-review-pins-the-commit-it-started-on)). The one place `pr-maintain` looks at a pending review is Route's re-review
  request ([§7](#7-re-review)): it does not ask for a second review while a first is pending, which writes nothing to the branch and waits
  for nothing the review holds.
- **Label transitions stay compare-and-set.** `transition-stage-label` takes `from`, `to` and `expectedHead`; a label someone else moved
  or a head that moved is `stale` and nothing changes ([§6](#6-outcome-labels-and-transitions)). No change.
- **A review never stands for a newer head.** A review is on the commit it covers (`commit_id`, §6.2), and Merge requires the maintainer's
  approval **on the current head** (`headApproved` against the head Merge read, and the merge call carries `sha: expectedHead`, so GitHub
  refuses a head that moved): a push after the approval withdraws it. No change.
- **Ledger writes are per section and guarded.** The per-pull-request ledger is a Git ref in the review clone, with a section per graph
  (`design/` for the intake review, `review/` for the code review). A write advances only its own section by compare-and-swap: under the
  current ref value it checks that its section is exactly its baseline, carries the other section unchanged, and `update-ref`s with the
  value it read as the expected old one; a lost race re-reads and retries (three times), and a section that moved exits `ledger moved`.
  Two graphs writing at once therefore cannot lose each other's section (checked with real concurrent processes in
  `pr-review/test/ledger-v2.test.ts`). No change was needed.

## 7. Re-review

A pull request leaves the review stage with `gl:awaiting-author` when a review has
open items. When the author has fixed what a review raised, they use GitHub's
**re-request review** on the maintainer.

**State comes from GitHub, not from the ledger.** The ledger is a local Git ref a
confined hook cannot read. Each graph's posted review already carries a marker
(`<!-- graphloom-review: <head> <nonce> -->`, `<!-- graphloom-intake-review: … -->`)
in a review by the viewer, which names the graph and the reviewed head. The kit adds
a second marker line, `<!-- graphloom-round: <N> items: <digest> -->`, so the round
and the open item set are readable the same way. The hook reads the latest such
review (`list-pull-reviews`) for: which graph posted last, the reviewed head, the
round.

**Trigger.** The hook lists a `gl:awaiting-author` pull request for triage when all
hold:

1. a `review_requested` timeline event names the maintainer, was made by the pull
   request's author, and is later than the latest review marker's submission time
   (the `list-issue-timeline` read gains this event; membership in
   `requested_reviewers` alone is not used, since an old request would satisfy it
   after any later push);
2. the head differs from the marker's reviewed head (as built, pr-maintain's `route.reReview.onReply` also takes the author's reply on an unchanged head, [its §16.6](design-pr-maintain.md#166-an-answer-by-a-reply-alone-onreply-decided-2027-01-01-built-in-0280));
3. the round is below the cap (three).

Triage then makes one transition ([§6](#6-outcome-labels-and-transitions)):
`gl:awaiting-author` → the stage label of the graph that posted last. The request is
consumed by that transition: the pull request no longer carries `gl:awaiting-author`,
and the next review's submission is later than the event, so the same event cannot
trigger twice. A request with an unchanged head is skipped with the reason
"re-requested with no new commits". A `gl:awaiting-author` set by a red-CI hold
([§5.3](#53-red-ci-and-its-exit)) has no review marker and takes its own exit.

**Convergence rules.** In a re-review (a run whose ledger section holds a previous
round) both graphs:

- carry the previous round's open items in as the **only** things to judge. Each
  becomes `resolved`, `still open` (with the evidence at the new head) or
  `withdrawn` (the item no longer applies since the code it cited is gone);
- run no new question, lead or aspect reviewer against code that the author did not
  change *for that item*, and add **no new item**. A defect a re-review would
  otherwise raise in changed code is not raised; it is recorded in the report as
  "out of scope for a re-review" with a pointer, so the maintainer can decide;
- post one `COMMENT` review that lists each item with its new status, and an
  `all resolved` verdict when nothing remains, which transitions to
  `gl:review-passed` (or, for a design re-review, `gl:code-review`);
- count rounds in the marker and, from the third round of the same item set,
  transition to `gl:needs-maintainer` instead of looping again, so a disagreement
  ends with a person.

*As built*, these rules hold for a second review of the same head after the author's reply: pr-intake-review 0.22.0 asks only the open questions
again ([its §7.2](design-pr-intake-review.md#72-the-same-head-after-a-reply-0220)) and pr-review 1.11.0 judges only the open findings again
([its §9.3](design-pr-review-graph.md#93-re-checking-earlier-findings)). On a new head both still review the whole change beside the earlier items.

The first-round machinery already counts and lists round 1's open items in
`pr-review`; a re-review reuses the ledger's item records and verification
(findings are checked by a fresh session as today). The change to the graphs is the
"no new item" rule and its enforcement in the result contract: a re-review's result
type has a status per existing item and no slot for a new finding, so the rule
cannot be broken by a model.

## 8. GitHub executors

They belong in `executors/github`, with the read or write effect declared, the
runner's write token binding (plugins never see it), rehearsal stand-ins and
live-test hooks like their neighbours. Branch writes are not new: they are
`pr-maintain`'s `push-branch`.

| Executor | Effect | Used by | Calls |
|---|---|---|---|
| `graphloom.github/get-pull` | read (exists) | maintain, triage | extended to return `mergeable_state`, `author_association`, the head repository and `maintainer_can_modify` |
| `graphloom.github/list-workflow-runs` | read (new) | maintain, triage | runs for a head sha, with `event`, `status`, `conclusion` (including `action_required`) and the workflow path |
| `graphloom.github/list-commit-statuses` | read (new) | triage | the combined status and its contexts for a head, so "green" covers statuses as well as check runs |
| `graphloom.github/list-issue-timeline` | read (exists) | triage | extended to return `review_requested` events (actor, requested reviewer, time) |
| `graphloom.github/approve-workflow-run` | write (new) | maintain | `POST /repos/{o}/{r}/actions/runs/{id}/approve`; rereads the run's status before and after an ambiguous failure |
| `graphloom.github/add-labels`, `update-issue` | write (exist) | maintain | content labels, milestone |
| `graphloom.github/update-pull-branch` | write (new) | maintain | REST `PUT /repos/{o}/{r}/pulls/{n}/update-branch` with `expected_head_sha` (merge), or GraphQL `updatePullRequestBranch` (rebase); rereads the head for up to 60 s after the 202; typed `conflict`, `refused` (403/404) and `superseded` (422), none retried; an ambiguous failure rereads and retries once; the push grant (`github.pushTokenEnv`) |
| `graphloom.github/transition-stage-label` | write (new) | triage, the review graphs | [§6](#6-outcome-labels-and-transitions): the guarded compare-and-set of the stage label |
| `graphloom.github/create-issue-comment` | write (exists) | triage | hold and stale-pass comments |

Tokens: `pr-maintain` needs `actions: write` (approve) and `issues: write` (labels, milestone) on the write
token, and branch-push scope on its separate `github.pushTokenEnv`. Route
needs `issues: write` (stage labels, comments). The review graphs keep
`pull_requests: write` for their one review.

## 9. Stages: one graph at a time

Each stage is its own set of pull requests, verified live and soaked before the next
starts, with the maintainer's go. No stage enables more than one new loop. Merges
follow the repository's gate (the GitHub `test` check, squash).

| Stage | Graph | Builds |
|---|---|---|
| 0 | `pr-maintain` 0.1.0 (#440) | Built and installed |
| 0b | `pr-maintain` 0.2.0 first slice (#442) | Built. The whole topology of [§4.6](#46-the-graphs-cut), the `holds` switch (default `stop`), deterministic Describe, documents-only, `hold`, `update` with `update-pull-branch`, the loop for other authors and the `list-pull-states` extension. **Deployed**: the `banyandb-prs` loop is live on BanyanDB (30 minutes, bundle 0.3.5), and its holds are visible on the real pull requests (`gl:needs-maintainer` with a hold comment per head and reason) |
| 0c | `pr-maintain` later slices | Built: the changelog merge and its check (0.3.0, [§4.2](#42-branch-currency-and-changelog-conflicts)) and Approve with the trust policy (0.4.0, [§4.3](#43-approve-the-trust-policy)). Built in 0.5.0: `refresh_base { ref }` and fork integration (a fork's changelog-only conflict). **Not built**: the classifier. To deploy next: accept 0.4.0 on `banyandb-prs` (`loop add --replace`) with `ci.autoApprove` and `ci.trustedWorkflows` in the BanyanDB profile, after the token check on a scratch fork ([§4.7](#47-forks-pushing-and-untrusted-code)) |
| 1 | Route in `pr-maintain` 0.8.0 (**built**, replaces the Route plugin) | Until the classifier lands, a pull request with no kind label waits (skipped, "waiting for pr-maintain") and the maintainer may label it by hand. The plugin, its hook and loop file, `transition-stage-label`, `list-commit-statuses`. The review loops stay off, so `gl:intake-review` and `gl:code-review` only accumulate |
| 2 | `pr-intake-review` 0.3.0 (**built**) | Its hook (`loop.ts`, `loops/banyandb-intake-review.json`), its loop-compatible Fetch and request ([§2](#2-the-four-loops); [intake review §3.1](design-pr-intake-review.md#31-task)), the transition in its Publish (`stageLabels.transition`, kit `stagelabels.ts`; vendored, manifests regenerated). **Not built:** the stale sweep of [§6](#6-outcome-labels-and-transitions) in triage |
| 3 | `pr-review` 1.4.0 (**built**) | The same for `pr-review`, on the maintainer-triggered terms of the update at the top: its hook and loop file (`loops/banyandb-pr-review.json`, `maxLiveRuns: 1`, and since 1.8.0 `maxLivePerGroup: 1`, [§6.3](#63-several-loops-on-one-pull-request); it had `maxStartsPerDay: 4` until the cap became optional and the review loops dropped it, [loop design §8](design-loop.md#8-safety)), its loop-compatible Fetch, and `stageLabels.consume` in its Publish (the kit's hook and label steps are shared; edit the kit, run the vendor scripts and regenerate manifests, the drift tests check it). Deployed in dry run first |
| 4 | Re-review | The timeline extension, the round marker, the re-request trigger in triage's hook, the no-new-item contract in both review graphs |

**Gates for every stage** before the next:

1. Code and tests merged.
2. `loop evaluate --replay` on recorded GitHub reads.
3. `loop enable --dry-run`, with `loop decisions` read for what it would pick and skip.
4. A live pass on a scratch fork: real labels, milestones, approvals and reviews.
5. Live on the real repository with `maxLiveRuns: 1`, starting from the current
   non-maintainer pull requests.
6. A soak until it has handled a real set correctly (labels and milestones as
   intended, no duplicate posts, no label ping-pong between graphs), reported to the
   maintainer, who says go.

Deployment prerequisites: the runner config's `github.writeTokenEnv` (a recent
`pr-review` run blocked on "posting is not enabled"), and for stages 0 and 0b
`github.pushTokenEnv`; the hub's environment captures both. Loop files go under
`~/graphloom-loops/<name>/` like the existing ones. The hub has two slots and tight
memory, so every loop starts at one live run.

## 10. Verification

- Executors: each against recorded GitHub responses, including 403 (no permission),
  422, a run already approved, a rate limit, and a head that moved between read and
  write. `transition-stage-label`: every row of the §6 table, and a crash between
  the review post and the label write.
- `pr-maintain` 0.2.0: Approve with each trust-policy condition failing alone and
  all holding (a `pull_request_target` run is never approved; a self-hosted
  workflow is not); Describe with each kind and milestone source, a classifier
  failure (the run still succeeds, no label), a human-set label and milestone left
  alone, and a correction not undone on a later head; a documents-only pull request
  (labelled `documentation`, no checks, no approval) and the same with one code file
  added; a fork's head fetched through `refs/pull/<N>/head`; a changelog-only
  conflict resolved with both entries and no duplicate; a fork without maintainer
  edits stopping `push refused`.
- Route: a maintainer-authored pull request (skipped), a draft (skipped), a
  behind branch, runs awaiting approval, pending CI and a missing kind label (each
  skipped with its reason), partial and empty CI (pending, never green), red CI and
  its exit by a new head or a rerun, a documents-only pull request
  (`gl:needs-maintainer`), both kind labels present (feature wins), and no
  classifier call anywhere in the graph.
- Loop hooks: `loop evaluate --replay` transcripts for listing, skipping and key
  stability across a head change; subject keys of two stages for one head are
  distinct and both run; a pull request with two stage labels is skipped; no label
  one graph sets makes another list the pull request in the same tick.
- Review graphs: a loop start with only the request fetches and pins the head and
  ends `superseded` when the head moved; a label written for a stale head is
  refused.
- Re-review: a head change with an old reviewer membership and no new event is not
  triggered; a fresh event with a changed head is; an item gets a status and no new
  item appears, even when the changed code contains a fresh defect; three rounds end
  in `gl:needs-maintainer`; an unchanged head with a re-request is skipped; a head
  change after `gl:review-passed` moves it to `gl:awaiting-author`.
- The live loop check stays opt-in, against a scratch repository, like the existing
  live checks.

## 11. Open questions

1. The label names ([§3](#3-stage-labels-the-state-machine)) are proposals.
2. Settled and built: `pr-maintain`'s resolver does not guarantee "keep both, once"; a
   deterministic changelog merge and check are added ([§4.2](#42-branch-currency-and-changelog-conflicts), 0.3.0).
3. The profile's `routing`, `areas`, `documents`, `milestone` and `ci` sections are
   repository-specific; the first deployment writes them from that repository's own
   labels, milestones and workflows.
4. Decided: `documents` is `docs/design/**` only. Other documentation pull requests
   are routed like code, and the kind classifier calls them a fix.
5. Decided: `ci.autoApprove` is on for the first repository (BanyanDB), under the
   trust policy of [§4.3](#43-approve-the-trust-policy); it stays off by default
   for any other profile.
6. Decided: the first repository is BanyanDB (`apache/skywalking-banyandb`), the maintainer login `hanahmily`.
7. Settled and built ([§4.6](#46-the-graphs-cut)); `docs/design-pr-maintain.md` §13 matches.
8. Decided: contributor conflicts hold directly; the resolver agent never runs on a
   contributor's pull request ([§4.2](#42-branch-currency-and-changelog-conflicts)), and the contributor loop skips the local
   Check (confirmed and built, `design-pr-maintain.md` §13.1).
9. Decided and built: a clean behind contributor pull request uses `update-branch`
   ([§4.7](#47-forks-pushing-and-untrusted-code)).
10. Open: the push-token check on a scratch fork ([§4.7](#47-forks-pushing-and-untrusted-code)) and the token-masking check
    for the author loop's Check and resolver, both before the wider claims of §4.7.

## 12. Review of this design

An independent review (Codex, read-only) of the first version found these, all
accepted and folded in above:

| Finding | Where it is handled |
|---|---|
| Identical subject keys: a succeeded stage holds the subject until archive and blocks the next stage on the same head | [§2](#2-the-four-loops): stage in the key, full head |
| A loop cannot build the review tasks: `taskArgs` skip `prepareTask`, the parsers need `at <40-hex>` | [§2](#2-the-four-loops): request templates, Fetch does the head and base |
| The hook cannot read the ledger | [§7](#7-re-review): state from the posted review's markers |
| Approve starts CI, Wait then ends `waiting` and consumes the only run | [§4](#4-pr-maintain-the-pull-requests-housekeeping), [§5.1](#51-when-a-pull-request-is-ready-for-routing): approval is `pr-maintain`'s; triage lists a pull request only once CI has settled, so it never waits |
| Protected paths are not a boundary for approving CI | [§4.3](#43-approve-the-trust-policy): trust policy, off by default |
| Stage transitions are not atomic or head-bound | [§6](#6-outcome-labels-and-transitions): one guarded compare-and-set |
| An outcome label can certify a head that has moved | [§6](#6-outcome-labels-and-transitions): `expectedHead`, stale sweep |
| Red CI has no exit | [§5.3](#53-red-ci-and-its-exit): hold marker, exit by new head or recovered CI |
| Reviewer membership is not a fresh re-request | [§7](#7-re-review): the `review_requested` event, consumed by the transition |
| "CI green" is undefined | [§5.2](#52-when-ci-is-settled) |
| Branch maintenance and rollout contradicted the decisions | [§4](#4-pr-maintain-the-pull-requests-housekeeping), [§9](#9-stages-one-graph-at-a-time) |

Input from `pr-maintain`'s implementor, checked against main at 08b3d2f5 and folded
in: the graph's cut with a `hold` node (a stop cannot write a label and holds the
loop), key rules and the contributor `conflicting`-only default (§4.1), the changelog
finding (§4.2), the fork-fetch and push findings (§4.7), trust-policy details (§4.3),
and the slice order of §9.
