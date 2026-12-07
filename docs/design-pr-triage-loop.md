# PR maintenance, triage and the review loops

Status: proposal, revised after an independent review (§12). `pr-maintain`'s
first 0.2.0 slice is built ([#442](https://github.com/hanahmily/graphloom/pull/442),
[its design §13](design-pr-maintain.md#13-pr-maintain-020-other-authors-pull-requests-first-slice-built)); everything else here is not
implemented. Four graphs take an incoming pull request from "opened" to "reviewed"
without the maintainer starting a run, each in its own loop on the hub's
[loop](design-loop.md) engine:

| Graph | Job |
|---|---|
| [`pr-maintain`](design-pr-maintain.md) | Gets the pull request in good shape: its branch current, its CI approved and running, its kind labels and milestone set ([§4](#4-pr-maintain-the-pull-requests-housekeeping)) |
| `pr-triage` | Decides which review graph runs next, and owns the stage labels ([§5](#5-pr-triage-the-handoff)) |
| [`pr-design-review`](design-pr-design-review.md) | Round 1 of the review |
| [`pr-review`](design-pr-review-graph.md) | Round 2 of the review |

`pr-maintain` 0.2.0's first slice is on main (#440, #442); `pr-triage` is new;
the two review graphs gain loop hooks and label handoffs. Each graph is built,
verified live and deployed on its own before the next ([§9](#9-stages-one-graph-at-a-time)).

## 1. Purpose and decisions

The maintainer (`hanahmily`) wants incoming pull requests, from anyone else,
prepared and routed automatically, and a person only where a person is needed.

| Decision | Consequence |
|---|---|
| One loop per graph | Each graph has a loop definition and a profile and lists only the pull requests it should act on. No run starts another; GitHub state and labels are the only handoff ([§2](#2-the-four-loops)) |
| `pr-maintain` prepares, `pr-triage` routes | The graph that pushes branches and approves CI also sets the kind labels and the milestone; triage reads and sets only `gl:` stage labels. Triage runs no model and no contributor code ([§4](#4-pr-maintain-the-pull-requests-housekeeping), [§5](#5-pr-triage-the-handoff)) |
| A stage label says whose turn it is or which stage runs next | The same rule for every graph; there is no label for "a review happened" ([§3](#3-stage-labels-the-state-machine)) |
| The maintainer's own pull requests and drafts are never listed | Skipped with a recorded reason, so `loop decisions` shows why |
| A documents-only pull request is never reviewed by a graph | Its files are all documents: it is labelled `documentation` and `gl:needs-maintainer`, and no review loop lists it. A design document needs the maintainer, and its content has no uniform policy a graph could check ([§4.5](#45-documents-only-pull-requests)) |
| A subject key names its stage and the full head | `triage:…`, `design:…`, `review:…`, each `@<40-hex head>`; `pr-maintain` keeps its own key form. One stage's success never holds another stage's subject ([§2](#2-the-four-loops)) |
| Hooks read GitHub, never the ledger | The state a hook needs (last reviewed head, graph and round) is in the posted review's markers; CI state is in check runs and statuses ([§7](#7-re-review)) |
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
| `pr-triage` | `pr-triage` | open, not a draft, not the maintainer's, ready for routing ([§5](#5-pr-triage-the-handoff)), carrying no `gl:` label, or `gl:awaiting-author` in an exit state |
| `pr-design-review` | `pr-design-review` | open, labelled `gl:design-review`, and only that stage label |
| `pr-review` | `pr-review` | open, labelled `gl:review-ready`, and only that stage label |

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
block the design review of the same head. With the stage in the key, one stage
runs once per head: a retry of the same stage on the same head is the same
subject (reserved, never run twice), and a new head is a new subject. The
200-character key limit holds for an owner and repository of up to 100 characters
together; a longer pair is refused by the hook with a reason.

**Task requests.** The loop writes the request, with no `prepareTask` plan
(`taskArgs` reach only `task.request`, design-loop §14.2), so the request names
the head the hook saw: `Triage <owner>/<repo>#<N> at <head>.`,
`Design review on <owner>/<repo>#<N> at <head>.` and
`Review on <owner>/<repo>#<N> at <head>.` (the forms the review parsers already
require, with the 40-hex head). What `task new` does for the review graphs (fetch
the head, pin it, prepare the base) the graph's **Fetch node** does itself in a
loop start, as `pr-maintain`'s Inspect does: it fetches `refs/pull/<N>/head`,
checks it is still `<head>` (else the run ends `superseded`, a successful no-op),
pins it under the graph's ref namespace and computes the merge base. That is a
change in each review graph's Fetch, built in its own stage.

Limits are conservative at first (`maxLiveRuns: 1`, `maxStartsPerTick: 1`).

## 3. Stage labels: the state machine

The `gl:` stage labels are written only by `pr-triage`, the two review graphs and,
for holds, `pr-maintain`. The graphs create a missing label. (The content labels,
`bug`, `enhancement` and the like, are the repository's own and are
`pr-maintain`'s, [§4.4](#44-describe-kind-labels-area-labels-and-milestone).)

| Label | Meaning | Set by | Cleared by |
|---|---|---|---|
| `gl:design-review` | Triaged as a new feature: `pr-design-review` runs next | `pr-triage` | `pr-design-review` when its result is final |
| `gl:review-ready` | `pr-review` runs next | `pr-triage` (a bug or tiny improvement) or `pr-design-review` (nothing open) | `pr-review` when its result is final |
| `gl:awaiting-author` | The contributor's turn: open questions or findings, red CI, or a head that changed after a pass | `pr-design-review`, `pr-review`, `pr-triage` | a re-review request ([§7](#7-re-review)), a recovered CI or a new head ([§5.3](#53-red-ci-and-its-exit)), or the maintainer |
| `gl:needs-maintainer` | The maintainer's decision: a documents-only pull request, a branch `pr-maintain` cannot bring current, protected paths or an untrusted CI configuration, an open N1 (is the change necessary), or three re-review rounds without convergence. No loop lists it | `pr-maintain`, `pr-triage`, `pr-design-review`, a re-review | the maintainer |
| `gl:review-passed` | `pr-review` found nothing open: only the maintainer's merge decision is left | `pr-review` | the maintainer, or [§6](#6-outcome-labels-and-transitions) when the head changes |

The picture is [pr-triage-label-states.drawio](pr-triage-label-states.drawio).

```
 opened ─ pr-maintain (branch current, CI approved, kind labels, milestone) ─ pr-triage ─┬─ feature ───▶ gl:design-review
                                                                                          │      └─ pr-design-review ─┬─ clean ───────────▶ gl:review-ready
                                                                                          │                           ├─ open questions ──▶ gl:awaiting-author
                                                                                          │                           └─ N1 open ─────────▶ gl:needs-maintainer
                                                                                          ├─ bug / tiny ─▶ gl:review-ready ─ pr-review ─┬─ clean ──▶ gl:review-passed
                                                                                          │                                             └─ findings ▶ gl:awaiting-author
                                                                                          ├─ red CI ─────────────────────────────────────────────▶ gl:awaiting-author
                                                                                          └─ documents only ──────────────────────────────────────▶ gl:needs-maintainer
 pr-maintain holds: untrusted CI, protected paths, a conflict it cannot resolve ────────────────────────────────▶ gl:needs-maintainer
 gl:awaiting-author ─ author re-requests review, head changed ─ pr-triage relabels ─▶ the stage that posted last
 gl:awaiting-author (red CI) ─ a new head or a recovered CI ─ pr-triage runs again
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
has no milestone. The loop never lists a pull request labelled `gl:needs-maintainer`,
so a held pull request does not come back with each tick or each base move; the
maintainer clears the label after acting.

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
changelog merge does not settle ends the run `held` at once (labelling the pull
request `gl:needs-maintainer` with the conflicting files as the reason). In the author
loop it stays the hub stop `integration-conflict` ([§4.6](#46-the-graphs-cut)).

### 4.3 Approve: the trust policy

Approving a first-time contributor's workflow run executes their code with the
repository's CI. A path exclusion (`.github/**` and the like) is not a boundary: a
change to an ordinary test or source file runs under unchanged CI. Approve therefore
approves only when **all** of these hold, each checked by plugin code; otherwise the
run ends `held`, labelling the pull request `gl:needs-maintainer` and naming the
failed condition:

1. The profile enables it (`ci.autoApprove: true`, off by default, on for BanyanDB),
   which is the operator's statement that the repository's CI is safe to run on
   untrusted code.
2. Every pending run's `event` is `pull_request`. A run triggered by
   `pull_request_target`, `workflow_run` or any other event (these run with the base
   repository's secrets) is never approved.
3. Every job of every pending run is provably on GitHub-hosted runners: the workflow
   file read from the **base** branch (`get-file`) names no `self-hosted` label and no
   runner group, every `runs-on` is a literal (an expression or a matrix value is
   "not provable" and holds), no job calls a reusable workflow from another
   repository, and the profile lists the workflow paths allowed
   (`ci.trustedWorkflows`); a run of any other workflow is not approved. For a
   `pull_request` run GitHub actually runs the workflow from the merge ref, not the
   base branch: the two are the same only because condition 4 bans `.github/**`.
4. The diff touches no protected path (the profile's `protectedPaths` and
   `.github/**`), and no file the trusted workflows read as a script.
5. The approval binds to the run: the run id and `head_sha` are read at Approve time
   (not at Inspect) and the head equals the inspected head; a run for another head is
   left alone.

When condition 1 is off, every pending first-time-contributor run is the maintainer's
to approve in the GitHub UI, and the pull request waits under `gl:needs-maintainer`.
Approving makes no new head; it only lets CI start.

### 4.4 Describe: kind labels, area labels and milestone

Describe gives the pull request the labels and milestone a maintainer would give it
by hand, so the repository's own views (label filters, milestone progress) stay
useful, and so `pr-triage` can route from labels alone. It needs only the pull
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
  (design review is the cautious path). It never sees the repository's tokens or
  the review ledger, its output is bounded by a result contract checked by plugin
  code, and it only picks labels.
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
  and `pr-triage` keeps skipping that pull request with the reason "waiting for
  pr-maintain", since a failed loop run would hold branch maintenance for every other
  pull request.

### 4.5 Documents-only pull requests

When **every** changed file matches the profile's `documents` globs (BanyanDB:
`docs/design/**` only, which is where design documents live; a renamed or deleted
file counts by both its paths), the pull request is not routed to a review graph.
`pr-maintain` labels it `documentation` (the repository's own label) and skips
Integrate, Check, Update and Approve, even when the pull request conflicts: there is no code
to test and no CI to approve, and the maintainer handles the rest. `pr-triage` reads
the same file list and sets `gl:needs-maintainer`: a design document always needs the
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
- **`hold` is a node, not a stop.** It writes `gl:needs-maintainer` and one comment
  naming the reason, then succeeds `held`.
- **A profile switch keeps 0.1.0 as it is.** `holds: "stop"` (the default) keeps
  today's hub stops, including the `integration-conflict` question the operator
  answers, so the issue-fix author loop behaves as before and `hold` is never
  reached. `holds: "label"` is for the contributor loop.
- Each node's requirement must be satisfiable on its no-op path, so a node that does
  nothing in a slice still succeeds.

### 4.7 Forks, pushing and untrusted code

- **Fetching a fork's head** needs a generic controller extension, `refresh_base { ref }`:
  any `refs/…` name of the base's remote, fetched into a controller-owned tracking ref,
  with no pull-request notion. It is a small core change and its own slice.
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

## 5. `pr-triage`: the handoff

One graph, one run per (pull request, head). It reads GitHub, runs no model and no
contributor code, uses no Docker, needs a clone only to read the diff's paths, and
writes only `gl:` stage labels and hold comments. Its nodes are Inspect and Route.

### 5.1 When a pull request is ready for routing

The hook lists a pull request when **all** hold, each from GitHub:

1. its branch is current (`mergeable_state` is neither `behind` nor `dirty`);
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

### 5.3 Red CI and its exit

| Node | Does | Outcome |
|---|---|---|
| Inspect | Reads the pull request (`get-pull`: head, base, `mergeable_state`, author, head repository), its files, its labels and its CI. Ends `skipped` (a successful no-op; the key stays reserved) when the head is no longer the request's (`superseded`), the author is the maintainer, or the pull request is a draft or closed | continue, or `skipped` |
| Route | Documents-only: transition to `gl:needs-maintainer`. Red CI: transition to `gl:awaiting-author` with a hold marker. Green: read the kind label and transition to `gl:design-review` (a feature label) or `gl:review-ready` (a fix label); both present: feature wins | the transition |

Triage can set `gl:awaiting-author` before any review has run, so the re-review path
of [§7](#7-re-review) (which needs a previous review) does not apply. The hold records itself:
one comment from the viewer with the marker `<!-- graphloom-triage-hold: <head, 40 hex>
<reason> -->` (distinct from `pr-maintain`'s `graphloom-pr-maintain-hold`, which marks its own holds), written with the label. The hook lists a `gl:awaiting-author`
pull request that has a hold marker and no review marker for triage again when its
head differs from the hold's head (the author pushed), or when the same head's CI
is now green (a rerun passed); the next Route replaces the label in one transition.
`gl:needs-maintainer` is the maintainer's to clear; no hook lists it.

## 6. Outcome labels and transitions

- **`pr-design-review`** after its result is final: `gl:review-ready` when every
  question passed and no item is open (it posts nothing); `gl:needs-maintainer`
  when N1 (is the change necessary) is open, since that is a project decision;
  else `gl:awaiting-author`, since its open items are questions in the one
  `COMMENT` review it posts to the contributor.
- **`pr-review`** after the review is posted (its verdict stays in the review's
  first line): `gl:review-passed` when nothing is open, else `gl:awaiting-author`.

**One guarded transition.** Removing the old stage label and adding the next as two
writes leaves a window with no label (triage reroutes the pull request) or with
both. A stage change is therefore one write by one executor,
`graphloom.github/transition-stage-label` (`number`, `from`, `to`, `expectedHead`),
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

**A head that changes after a pass.** `gl:review-passed` certifies one head. Triage's
hook lists a pull request labelled `gl:review-passed` whose head differs from the
head named in the latest review marker, and moves it to `gl:awaiting-author` with one
comment ("the head changed after the review of <sha>: re-request review to run
again"). No review runs on a push alone, as agreed ([§7](#7-re-review)); the label
simply stops claiming what it no longer knows. The stage labels `gl:design-review`
and `gl:review-ready` need no sweep: a loop consumes them under a key that names
the head.

## 7. Re-review

A pull request leaves the review stage with `gl:awaiting-author` when a review has
open items. When the author has fixed what a review raised, they use GitHub's
**re-request review** on the maintainer.

**State comes from GitHub, not from the ledger.** The ledger is a local Git ref a
confined hook cannot read. Each graph's posted review already carries a marker
(`<!-- graphloom-review: <head> <nonce> -->`, `<!-- graphloom-design-review: … -->`)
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
2. the head differs from the marker's reviewed head;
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
  `gl:review-passed` (or, for a design re-review, `gl:review-ready`);
- count rounds in the marker and, from the third round of the same item set,
  transition to `gl:needs-maintainer` instead of looping again, so a disagreement
  ends with a person.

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
token, and branch-push scope on its separate `github.pushTokenEnv`. `pr-triage`
needs `issues: write` (stage labels, comments). The review graphs keep
`pull_requests: write` for their one review.

## 9. Stages: one graph at a time

Each stage is its own set of pull requests, verified live and soaked before the next
starts, with the maintainer's go. No stage enables more than one new loop. Merges
follow the repository's gate (the GitHub `test` check, squash).

| Stage | Graph | Builds |
|---|---|---|
| 0 | `pr-maintain` 0.1.0 (#440, merged) | Built. Not yet installed; its install and its push token (`github.pushTokenEnv`) are the maintainer's |
| 0b | `pr-maintain` 0.2.0, first slice (built, #442; to deploy) | The whole topology of [§4.6](#46-the-graphs-cut) (including the no-op `approve` and `hold` nodes and the `holds` switch, default `stop`, so 0.1.0 behaves as before); Describe with deterministic sources only (existing labels, the closing issue's labels and milestone, `areas`, `milestone.default`); documents-only from the GitHub file list; the loop for other authors listing every pull request for Describe, integrating same-repository heads with `maintainerCanModify` and `conflicting` only; the `list-pull-states` extension; `approve` ends `nothing-to-approve`, or `hold` when runs await approval (the policy-off behaviour). Only `add-labels` and `update-issue` are written. Deployed and soaked before stage 1 |
| 0c | `pr-maintain` later slices | Each on its own, each with its own gates: the changelog merge and its check ([§4.2](#42-branch-currency-and-changelog-conflicts), also useful to the issue-fix loop at once); `update-pull-branch` and the `update` node for clean behind contributor pull requests ([§4.7](#47-forks-pushing-and-untrusted-code)); `refresh_base { ref }` and fork integration; the classifier; Approve with the trust policy and `list-workflow-runs` / `approve-workflow-run`, last, since it is the riskiest, after the token-masking check of [§4.7](#47-forks-pushing-and-untrusted-code) |
| 1 | `pr-triage` | Until the classifier lands, a pull request with no kind label waits (skipped, "waiting for pr-maintain") and the maintainer may label it by hand. The plugin, its hook and loop file, `transition-stage-label`, `list-commit-statuses`. The review loops stay off, so `gl:design-review` and `gl:review-ready` only accumulate |
| 2 | `pr-design-review` | Its hook, its loop-compatible Fetch and request ([§2](#2-the-four-loops)), the transition in its Publish (kit change, vendor, manifests), the stale sweep of [§6](#6-outcome-labels-and-transitions) in triage |
| 3 | `pr-review` | The same for `pr-review` (the kit's transition step is shared; edit the kit, run the vendor scripts and regenerate manifests, the drift tests check it) |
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
- `pr-triage`: a maintainer-authored pull request (skipped), a draft (skipped), a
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
2. Settled: `pr-maintain`'s resolver does not guarantee "keep both, once"; a
   deterministic changelog merge and check are added ([§4.2](#42-branch-currency-and-changelog-conflicts)).
3. The profile's `routing`, `areas`, `documents`, `milestone` and `ci` sections are
   repository-specific; the first deployment writes them from that repository's own
   labels, milestones and workflows.
4. Decided: `documents` is `docs/design/**` only. Other documentation pull requests
   are routed like code, and the kind classifier calls them a fix.
5. Decided: `ci.autoApprove` is on for the first repository (BanyanDB), under the
   trust policy of [§4.3](#43-approve-the-trust-policy); it stays off by default
   for any other profile.
6. The first repository and its maintainer login are the operator's choice.
7. Settled by `pr-maintain`'s implementor ([§4.6](#46-the-graphs-cut)); that design document
   (`docs/design-pr-maintain.md`) is to be updated to match.
8. Decided: contributor conflicts hold directly; the resolver agent never runs on a
   contributor's pull request ([§4.2](#42-branch-currency-and-changelog-conflicts)). Consequence still to confirm with
   `pr-maintain`'s implementor: the contributor loop also skips the local Check.
9. Decided: a clean behind contributor pull request uses `update-branch`
   ([§4.7](#47-forks-pushing-and-untrusted-code)).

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
