# pr-maintain: keeping an open pull request current

Status: built in pr-maintain 0.1.0 (`examples/plugins/pr-maintain`), §1–§12.
pr-maintain 0.2.0, which also prepares other authors' pull requests, is designed
in §13; its first slice (§13.8, row 0.2.0) is built in 0.2.0, the changelog slice
(§13.5) in 0.3.0, and the later slices are designed. §20 (local verification of
small pull requests in place of green checks, decided 2026-12-30) is designed and not built.
§21 (CI only after the approval) is built in 0.26.0, §23 (reminding an author who does not answer) in 0.29.0 and 0.30.0.

## 1. Problem and scope

Once an issue-fix run's branch is a pull request, the base branch keeps moving.
Under branch protection with "require branches to be up to date" (strict status
checks) the pull request goes behind after every merge, and sometimes it conflicts.
Auto-merge then waits until somebody rebases it, and a rebase that is clean as text
can still break the build (two changes each adding a function of the same name).
issue-fix's Integrate node ([issue-fix design](design-issue-fix-graph.md#integrate-0320))
fixes this before a run delivers. After delivery nothing does.

`pr-maintain` is a graph for one pull request. If the pull request is behind or
conflicts with its base branch, the graph:

1. rebases it onto the base branch's current head;
2. resolves conflicts as the change's implementer would, keeping both sides'
   intent, with issue-fix's resolver;
3. runs the issue-fix profile's checks again on the result: the pull request's own
   regression tests, each through the runner the profile selects for it (integration
   wrappers included), and the profile's cheap, full and final command tiers;
4. force-pushes the result to the pull request's head branch. The push uses a lease:
   it goes through only if the branch is still at the head the run started from.

The run stops for the operator in three cases only: a conflict it cannot resolve
(the formal question `integration-conflict`), a failing check (a final stop with
the evidence), and a push it may not make (pushing not enabled, or the push was
refused). It merges only through the Merge node of §14 (0.7.0, off unless the profile's `merge.enabled`), and
only a pull request the maintainer approved, under that section's rules. A pull request
that is already up to date costs one read, one fetch and one local comparison.

A loop runs the graph for the open pull requests that issue-fix runs produced
(§8). Some repositories have a merge queue. That removes the behind churn but not
real conflicts, so the profile can ask for conflicting pull requests only
(`when: "conflicting"`, §5).

Out of scope for 0.1.0:
- The loop does not fetch a fork's head. A pull request from a fork runs through
  `task new` (§4).
- pr-maintain does not fix a pull request whose checks fail on the rebased change.
  It stops with the evidence, and the operator decides. A later version could send
  the failure to an implementer, as issue-fix's Integrate re-enters Fix.
- Other authors' pull requests, labels, milestones, CI approval and the
  changelog: §13 (0.2.0 and later slices).

## 2. What the controller, SDK and CLI learn

Nothing about pull requests. pr-maintain uses only generic pieces:

| Piece | Where | Generic meaning |
|---|---|---|
| `refresh_base` with `branch` | controller ([core §21](design-typescript-core.md#21-refreshing-a-runs-base)) | Fetch a named branch of the base's remote; with `rebase`, move the run onto it |
| `StopSpec.nothingToDeliver` | SDK, controller, hub | A success that leaves nothing on the run's branch to deliver; the hub's event shows "nothing to deliver" instead of `git log … graphloom/<run>` |
| `HubObservation.runBase` | SDK, controller, hub | The run's current base commit once a refresh moved it; the success event's `git log` starts there, so it lists only the run's own commits (also fixes issue-fix's events after Integrate moved the base) |
| `graphloom.github/push-branch` | `executors/github`, its own unrestricted package | A narrow write: move a pull request's own head branch to a commit, with a lease (§9) |
| `graphloom.github/list-pull-states` | `executors/github` | Read the open pull requests with GitHub's merge state, one GraphQL query per page (since 0.2.0 also labels, milestone, files and check suites, §13.6) |
| `graphloom.github/update-pull-branch` | `executors/github`, the push package | GitHub's own branch update of a pull request, on the push grant (§13.4) |
| `graphloom.github/list-check-suites` | `executors/github` | Read a commit's check suites (runs awaiting approval; Approve's read until 0.3.x) |
| `graphloom.github/list-workflow-runs` | `executors/github` | Read a head commit's workflow runs with event, conclusion and workflow path (§13.7, since 0.4.0) |
| `graphloom.github/approve-workflow-run` | `executors/github`, on the write token | Approve one workflow run waiting for a maintainer, bound to an expected head (§13.7, since 0.4.0) |
| `github.pushTokenEnv` | runner config | The operator's grant of pushes (§9) |
| `JobSpec.onFailure: "return"` | SDK, controller ([core §4](design-typescript-core.md#a-failure-the-graph-handles)) | A job's definite failure (the executor declared it changed nothing) comes back to the graph as its result instead of starting recovery; Describe's jobs use it (§13.3, since 0.2.1), and Approve's (§13.7, since 0.4.0) |

What a pull request is, when one needs maintenance, and how the graph picks its
subjects all belong to the plugin. The plugin declares them as data, in its
`loopCandidates` hook, its `prepareTask` hook and its validators.

## 3. The graph

Four nodes in a chain: `inspect` (start, terminal) → `integrate` → `check` → `push`
(terminal). Inspect is terminal so a run with nothing to do ends there. Since 0.2.0 the
definition is the whole cut of §13.2 for both loops; the author loop passes `describe`
(no job, no write) between Inspect and Integrate and never reaches the other new nodes.

| Node | Requirement | What it does |
|---|---|---|
| Inspect | `inspected` | Reads the pull request (`get-pull`). If the head branch is in the base repository, fetches it (`refresh_base` with `branch: <head ref>`, `rebase: false`). Fetches the base branch (`refresh_base` with `branch: <base ref>`, `rebase: false`). Then `pr-status` (a local git job) compares the two. The run ends here, a success with an outcome, when the pull request is closed or merged (`closed`), when it moved past the head the task names or moved during the read (`superseded`), when its head already contains the base's head (`up-to-date`), or when it is behind without a conflict and the profile asks for conflicts only (`mergeable`). The receipt rests on the status job's result (`identityArtifactSchema: pr-inspect-v1`), so the later change of the worktree does not invalidate it. |
| Integrate | `integrated` | Moves the run onto the base's head (`refresh_base` with `rebase: true`; the change is still empty). Carries the pull request's change onto it (`pr-apply`). Has the resolver settle any conflict. Refreshes again until the change sits on what the latest refresh found, at most 3 moves, as in issue-fix. |
| Check | `checked` | Runs the checks in prepared checkouts of the rebased change, in issue-fix's tiers (§7). |
| Push | `pushed` | Composes the commits (`pr-compose`), then pushes them with the lease (`push-branch`, §9). |

There are no back edges. A check that fails on the rebased change stops the run (§7).
The base moving while the run checks is left for the next run: the next loop tick
sees the pull request behind again, under a new head.

The validators recompute what the graph routes on, from the evidence alone
(`flow.ts`), so a requirement holds exactly when the graph would move on.

## 4. How a task names a pull request

The request is `Keep <owner>/<repo>#<N> current.` or, with the head commit the
task was written for, `Keep <owner>/<repo>#<N> at <40-hex> current.` The URL of the
pull request may stand in for `owner/repo#N`. With a head commit, a pull request
that has since moved is not this task's work: the run ends `superseded` without
touching anything. The loop also writes the suffixes of its checks: `(re-review check)` (§16) and `(re-approval check)` (§14.6) after the
head, `(author reminder check)` (§23) after the pull request.

`graphloom task new pr-maintain <owner/repo> <N> --profile <profile>` (also
`<owner/repo#N>`, or the URL) runs the plugin's `prepareTask` plan:

1. fetch `refs/pull/<N>/head` from the clone's remote for the repository (else its
   URL) into `refs/graphloom/pr-maintain/<owner>/<repo>/<N>/head`;
2. resolve it as `headSha`, and pin it as `…/heads/<headSha>`;
3. write `pr-maintain/<repo>-<N>/task.yaml` with `base: <headSha>` and the request
   naming that head.

The run's worktree therefore starts at the pull request's head. GitHub serves
`refs/pull/<N>/head` in the base repository for a fork too, so this is how a fork's
pull request is maintained (§8).

A loop start (§8) has no plan. It writes the request with the head the hook saw,
the hub captures the base as usual (the remote's default branch, run hub §3.5), and
Inspect fetches the head branch by name.

**Why the run's base is the base branch, not the pull request's head.** The
controller measures every candidate, checkout and receipt from the run's base. It
treats the run's change as the uncommitted worktree on that base, and it carries
that change onto a moved base with a three-way merge ([core §21](design-typescript-core.md#21-refreshing-a-runs-base)).
So the change the graph checks and pushes has to be the pull request's change
sitting on the base branch's head. Integrate's first refresh moves the run onto
the base's head while the change is still empty. `pr-apply` then writes into the
worktree the three-way merge of the merge base, the base's head and the pull
request's head. Its conflicts come out in the same shape as a refresh record's.
Every later move of the base is then the controller's own carry-over, which is
what issue-fix's Integrate uses.

## 5. Profile

The task's config is the issue-fix profile the pull requests were made with. pr-maintain
reads it with issue-fix's own parser, which lives in the review kit
(`kit/fixprofile.ts`, §12). A profile set can put pr-maintain's own settings beside
it:

```json
{
  "graphs": {
    "issue-fix": { "…": "the issue-fix profile, unchanged" },
    "pr-maintain": {
      "when": "behind",
      "loop": { "author": "<login>", "base": "main", "headPrefix": "fix/", "labels": { "none": ["hold"] }, "drafts": false }
    }
  }
}
```

- `when`: `behind` (the default; strict status checks) or `conflicting` (a merge
  queue). With `conflicting`, a pull request that is behind but merges cleanly is
  left alone (`mergeable`).
- `loop` (needed only to loop): `author` is the login the issue-fix pull requests
  are opened as. `base`, `headPrefix` (such as `fix/`, the branch issue-fix delivers),
  `labels.any`/`labels.none` and `drafts` narrow the selection.
  `includeAuthor: true` (with `holds: "label"`, 0.5.1) lists `author`'s own pull
  requests like everybody else's: the maintainer's pull requests get the same labels,
  milestone, changelog merge and approval, and a conflict outside the changelog holds
  rather than starting a resolver. To keep those pull requests out of intake and
  code review and nothing else, set `route.includeAuthor: false` (§15.8):
  `"loop": { "author": "<login>", "includeAuthor": true }` with
  `"route": { "enabled": true, "includeAuthor": false }`.
- The pull requests are in the issue-fix profile's `project` (`owner/name`).
- The definition uses the issue-fix profile's budgets (over pr-maintain's own small
  defaults), implementer harness (the resolver) and supervisor preference. In the
  author loop (`holds: "stop"`) it also uses the profile's environment (checks,
  preparation, teardown and pinned files) and toolchains, which Check needs; it
  leaves out the `ocr` check, which is issue-fix's code reviewer's tool, found
  beside issue-fix's own plugin; pr-maintain never runs it. The contributor loop
  (`holds: "label"`) declares no environment and no toolchains (§13.1).

The contributor loop's own settings (`holds`, `routing`, `areas`, `documents`,
`milestone`, `update`, §13.9, and `ci`, §13.7) sit beside these.
`examples/plugins/pr-maintain/profiles/example.json` is an example set for a Go
repository, with a `ci` section that leaves approving off.

## 6. The git jobs

There are three command jobs, each a `sh` script with only local git. They run
with hooks off and fsmonitor and gc off. None fetches or pushes. Each writes a line
report, with paths and diffs in base64 (a path may hold any byte), and puts the
summary lines last, because the command executor keeps the report's tail:

- **`pr-status <base> <head>`** (read-only): the merge base, whether the head is
  behind, the incoming count, and the files a rebase would leave conflicted
  (`git merge-tree --write-tree --name-only -z`, nothing written to the worktree).
  A head that is not in the repository is reported as `head-missing`, and the run
  stops telling the operator to use `task new`.
- **`pr-apply <base> <head> <diff budget> -- <test suffixes>`** (writes the worktree,
  `writeScope: ["."]`): checks that the worktree is at the run's base, merges three
  ways, writes the merged tree with `read-tree --reset -u`, and resets the index to
  the base. The pull request's change is then the run's uncommitted change, exactly
  as a base move leaves one. It reports both sides of each conflict as diffs from
  the merge base (at most 32 files, 16,000 bytes of diff in all), the commits the
  base brought, the pull request's commits, and the lines its test files add. A file
  the change adds that the repository ignores (a force-added fixture) would drop out
  of an uncommitted change, so it is reported and the run stops for the operator
  rather than push the pull request without it.
- **`pr-compose <base> <head> <committer date> <branch prefix> <title>`** (writes
  git objects and one local branch): builds a tree of the worktree's whole state,
  which is what the run's candidate is (nothing of the graph's own lives there). It replays the pull
  request's commits onto the base (`merge-tree` per commit, author and message
  kept). If every commit applies cleanly and the result is exactly the checked
  tree, it keeps the replayed commits. Otherwise it writes one commit with the
  checked tree: the head's message when the pull request has one commit, else the
  title and the list of squashed subjects. The committer date is when the base was
  last refreshed, so a retry composes the same commit. The local branch
  `pr-maintain/<N>-<12-hex>` is left for the operator. A rebased change that is
  empty (the base already holds it) stops the run.

**The push publishes exactly the tree the checks ran on.** Either the replayed
commits end in that tree, or one commit carries it.

## 7. The checks

These are issue-fix's checks, from issue-fix's own code, not a copy of it:

- **The pull request's regression tests.** These are the tests that its changed
  test files (the profile's `testPaths`) add, run through the runner the profile
  selects for each test by file and name (`kit/runners/select.ts`, the selection
  issue-fix's RED and GREEN use, `testing.integration` wrappers included). A test is
  named only where its runner can name it from the added lines: a Go test function
  (`func TestX(t *testing.T)`), or a vitest test declared at the top of its file.
  Any other test is covered by the command tiers, which run whole. At most 8.
- **The command tiers.** The first job runs the tests and the `cheap` commands
  (every non-final command when the profile declares no cheap one). The `full`
  commands run once those pass, and the `final` commands last
  (`GRAPHLOOM_KEEP_RESOURCES` and `GRAPHLOOM_RUN_ID` as issue-fix sets them).

Every job runs in a prepared checkout of the rebased change. A command passes when
it succeeds and changes no file. A test also has to pass by its runner's report.

A failure stops the run final (`checks fail on the rebased pull request`), naming
each failing check with its output's tail, and says that nothing was pushed. A
clean text rebase that breaks the build is caught here: the operator's "two
functions of the same name" case is a Go build error in the test's report. If the
failure was recorded before the operator's latest resume, the tier runs once more.

## 8. Which pull requests: the loop

`loopCandidates` (hook protocol 1, one read declared in the manifest:
`graphloom.github/list-pull-states`):

1. Round 0 lists the open pull requests of the profile's project (`base` when set),
   oldest first, up to 300. More than that is refused, never cut.
2. Round 1 keeps the pull requests of `loop.author` that pass `labels` and
   `headPrefix`. A pull request is a **candidate** when GitHub's merge state says
   its head needs bringing up to date:
   - `behind`;
   - `blocked`: GitHub reports a single merge state, and one waiting for a review
     or a check reads `blocked` whether or not it is also behind. Inspect ends such
     a run `up-to-date` cheaply when it is not behind;
   - conflicting (`mergeable: conflicting` or `dirty`).

   With `when: "conflicting"`, only a conflicting one is a candidate. The author's
   other pull requests are returned as `skipped` with a reason: up to date,
   GitHub still computing whether it merges, a draft, or a fork's head (which the
   loop cannot fetch; the reason names the `task new` command).
3. Each candidate's key is `github:<owner>/<repo>#<N>@<12-hex head>`, and its task
   argument is `<owner>/<repo>#<N> at <head>`. A `blocked` one's key also names its
   base's head (`…@<head>-<12-hex base>`, `baseSha` from the listing): its run may end
   `up-to-date` without a new head, and must not keep the same head from being looked
   at again once the base moves.

**At most one live run per pull request.** The loop starts one run per key and the
hub admits one submission per subject, so a pull request is maintained once per
head. A run that pushed gave the pull request a new head; the next time the base
moves it is a new subject. A run that stopped for the operator holds only its own
head's subject, and, like any loop run that fails or blocks, holds the loop until
the operator releases it (loop design §8.1). In a short window two subjects of one
pull request can be live: a run has pushed but not yet ended, and the base moves
again. The second run's lease is the new head, so it cannot overwrite the first.
`maxLiveRuns: 1` closes the window completely.

The operator's loop file:

```json
{
  "name": "pr-maintain",
  "every": "15m",
  "graph": "pr-maintain",
  "profile": "widget",
  "sink": "hub",
  "limits": { "maxStartsPerTick": 2, "maxLiveRuns": 2, "maxStartsPerDay": 40 },
  "task": { "request": "Keep {args} current." }
}
```

Add it with `graphloom loop add <file>` and try it with `loop tick --dry-run`. The
profile named is a profile set with `graphs["pr-maintain"].loop` (§5). Pushing
needs the hub's environment to hold the `github.pushTokenEnv` variable
(`hub service --token-env-file <file> --push-token`).

## 9. Pushing

No executor could push before this graph. `graphloom.github/push-branch` is the
one write, in `executors/github` as its own **unrestricted** package
(`githubPushExecutorPackage`), because it runs `git`; the sandboxed main package
cannot start a process. See the [executors design](design-executors.md) for the
whole contract. In short:

- **Input:** `{ owner, repo, number, headRef, expectedHead, commit,
  idempotencyKey }`, checked strictly.
- **Refusals.** It reads the pull request with the push token and pushes only to
  the pull request's own head branch on its head repository. It refuses
  (definite, nothing pushed) when the pull request is not open, when `headRef` is
  not its head branch, when the branch is the head repository's default branch,
  the base branch, or protected, and when the commit is not in the run's
  repository.
- **Lease.** It pushes `--force-with-lease=refs/heads/<headRef>:<expectedHead>`,
  where `expectedHead` is the head Inspect read. That is the pull request's head
  the run started from.
- **Only that branch.** `--no-follow-tags` and `--recurse-submodules=no`, whatever
  the operator's git configuration says, so no tag or submodule ref rides along.
- **Credential.** The token never appears in argv or a URL. Git gets it through a
  credential helper that reads it from the child process's environment. Hooks are
  off (`core.hooksPath=/dev/null`, `--no-verify`), there is no prompt, and the git
  location variables are removed.
- **Reconciling an ambiguous effect.** It reads the remote head
  (`git ls-remote`) before every push. Already at the commit is `reconciled`. Moved
  off the lease is `lease-lost`, and nothing is pushed. After a failed push it
  reads the remote head again, so an unknown outcome is settled by what the remote
  holds before any retry, and a retry never pushes blindly.
- **A lost lease is a settled outcome, not a failure** (status `ok`, outcome
  `lease-lost`). Nothing changed on the remote, so the graph decides rather than a
  recovery episode: the run succeeds `superseded`, nothing is overwritten, and the
  loop's next tick sees the new head as a new subject. A refused or rejected push
  stops the run final with git's words and the manual command. A push whose
  outcome stays unknown after 2 attempts stops it retryable; a resume reads the
  remote head first.

**The credential: `github.pushTokenEnv`, separate from `writeTokenEnv`.** Pushing
a branch needs a token that may write repository contents ("Contents: read and
write"). Posting a review needs only "Pull requests: read and write", and
`writeTokenEnv` also replaces the read token for every GitHub executor. A separate
grant keeps the stronger token out of every other executor, and the push package
never gets the read or write token: the runner also keeps the push token's variable
out of every other unrestricted package's inherited environment (the command
executor running the repository's checks, the coding agents) and the read and write
tokens' variables out of the push package's (`BuiltinExecutorPackage.withoutEnv`). An
operator whose one token has both
permissions names the same variable twice. The push package is served whenever
`github` is configured, but it is granted `write` only when the variable is set
and non-empty. Push reads the run view's grant (`executors[].effectGranted`)
before it dispatches anything. Without the grant it stops final with `pushing not
enabled`, after Integrate and Check were accepted and the commits were composed.
The blocker names the local branch `pr-maintain/<N>-<12-hex>`, the commit, and
the exact `git push --force-with-lease=…` command for the operator. A resume after
setting the variable pushes: the stop mark records the grants
([core §8](design-typescript-core.md#the-outcome-of-a-success)). The plugin never
sees any token.

## 10. Outcomes and the hub

Every success is `complete` with an outcome label and `nothingToDeliver: true`:
`pushed`, `superseded`, `up-to-date`, `mergeable` or `closed`; in the contributor loop
(§13) also `not-listed`, `documents-only`, `updated`, `approved`, `nothing-to-approve` and `held`, Route's `routed`, `route-waiting`, `route-dry-run` and `route-moved` (§15), Remind's `reminded`, `not-reminded` and `reminder-dry-run` (§23), Re-review's `re-review-requested`, `re-review-dry-run` and `re-review-waiting` (§16), Advance's `advanced` and `advance-dry-run` and the round cap's `round-cap` (§17) (and `pushed` after a changelog merge, §13.5; `update.scope: "all"`, §13.4, ends `updated`, `pushed` or `nothing-to-approve` with "CI not approved: no maintainer approval" when the maintainer's approval is not in force). The hub shows
`succeeded (<label>)` with the result as an info event, "nothing to deliver",
without a `git log` of the run's branch. The stops are `rebase needs the
maintainer` (with the question `integration-conflict`), `checks fail on the rebased
pull request`, `pushing not enabled`, `push refused`, `push outcome unknown`, `pull
request cannot be inspected` and `pull request cannot be integrated` (a fetch or a
git job failed since the operator's latest resume; one that failed before it is
tried once more), `rebased commits cannot be composed`, and `incompatible task`; the contributor loop's are `update outcome unknown`, `approval outcome
unknown` (an approval's outcome stayed unknown twice; a read that fails or an approval
GitHub refuses holds instead, §13.7) and `pull request cannot be held` (a hold write
failed), all retryable.

## 11. Rehearsal and verification

**Rehearsal.** The rehearsal scenarios (`src/rehearsal.ts`) are part of the
shipped-graph hub-rehearsal suite. They replay the pull request's read and stub
the git jobs and the checks. A rehearsal run fetches nothing: Inspect and
Integrate refresh from where the run's base came from. It never pushes either,
because `--offline` withholds writes. A rehearsal judges a declared contract only
where an agent answers one (B5), so the two scenarios are the resolver's:

- `happy` (a conflict resolved, checked, then `pushing not enabled`; the smoke tier runs this one);
- `clash-after-resolution` ends with failing checks.

The paths without an agent are the end-to-end tests'.

**Tests:**
- `apps/graphloom/test/pr-maintain-e2e.test.ts`, full tier, group `pr-maintain`. Its cases share one Go build cache (about 40 s for all eight).
  The real controller loads the plugin in its child host against a Go repository
  whose remote is a local bare repository. It uses the real command and GitHub
  executors against the fake GitHub, the real push executor pushing to that bare
  repository, a temporary HOME, and no network. The cases:
  - a behind pull request rebased, its own test and the tiers run, and the two
    commits replayed and pushed with the lease;
  - up to date: a no-op;
  - a text conflict resolved by the scripted resolver, checked, and pushed as one
    commit with the head's message;
  - a semantic clash caught by the checks: a stop with the evidence, nothing
    pushed;
  - an unresolvable conflict: the `integration-conflict` question;
  - the head moved just before the push: lease lost, nothing overwritten,
    `superseded`;
  - no push credential: `pushing not enabled`, with the rebased branch left
    locally;
  - a task written for another head: `superseded`.
- `executors/github/src/push.test.ts`: the push executor's refusals, lease and
  reconciliation, and that the token never appears in argv.
- The plugin's own tests: the git scripts on real repositories, the profile, the
  request and `task new` plan, test selection per runner, and the loop's selection
  (`test/loop.test.ts`).

## 12. Shared code

Following AGENTS.md's vendor procedure, these moved into the review kit
(`examples/plugins/review-kit/src`). issue-fix, pr-review and pr-intake-review
vendor them too:

- `fixprofile.ts` and `fixconstants.ts`: issue-fix's profile parser, unchanged.
  `issue-fix/src/profile.ts` re-exports it.
- `runners/`: the regression runners (`go-test`, `vitest`) and their per-test
  selection. `issue-fix/src/runners/*` re-export them.
- `integration.ts`: the resolver's contract (`integration-resolution-v1`), how its
  answer is read, conflict markers, how a base's source and its incoming commits
  are named, and `resolutionAssignment`, which issue-fix's Integrate and pr-maintain
  both wrap with their own description of the change (a decision record, a pull
  request). issue-fix's assignment text is unchanged.
- `changelog.ts` (since pr-maintain 0.3.0, issue-fix 0.33.0): the changelog merge,
  its relocation of an entry a release stranded, its check, and the step both
  Integrate nodes take (§13.5).

## 13. pr-maintain 0.2.0: other authors' pull requests (first slice built)

0.2.0 extends the graph from "keep the issue-fix loop's own pull requests current"
to the whole preparation of any open pull request: its branch, its kind labels and
milestone, and its CI approval. It is the first stage of the PR triage design
(proposal) (its §4 states the work; this section fixes the graph). The first slice
(§13.8, row 0.2.0) is built in pr-maintain 0.2.0: the whole cut, the `holds` switch,
Describe from deterministic sources, documents-only, Hold, Update with
`update-pull-branch`, Approve as a no-op or hold, and the `list-pull-states` extension.
The changelog slice (§13.5) is built in pr-maintain 0.3.0, and approving under the
trust policy (§13.7) in pr-maintain 0.4.0, and a fork's changelog-only conflict (fork
heads fetched by `refs/pull/<N>/head`, §13.5) in pr-maintain 0.5.0. The classifier is
designed and not built; §13.9 records how the first slice was
built where this section leaves a choice, §13.5 how the changelog slice was, and §13.7
how Approve is.

### 13.1 Two loops, one switch

The profile's `holds` switch picks the rules:

| | Author loop, `holds: "stop"` (the default) | Contributor loop, `holds: "label"` |
|---|---|---|
| Whose pull requests | `loop.author`'s, as in 0.1.0 | every other author's, forks included; never the maintainer's or a draft |
| A conflict | the resolver agent; one it cannot resolve is the hub stop `integration-conflict` (0.1.0) | **the resolver agent never runs.** Only the deterministic changelog merge (§13.5), when the changelog is the only conflicting file; any other conflict ends the run `held` |
| Local checks (`check`) | run, as in 0.1.0 | **never run**: the contributor's own CI is the check |
| Behind and clean | rebase, check, push (0.1.0) | `update` through GitHub (§13.4): by default only when the pull request is about to merge (the maintainer approved its head, or it carries `gl:review-passed`, 0.5.2); with `update.scope: "all"` (0.12.0) every behind one |
| Something it cannot do | a hub stop, which holds the loop until the operator releases it | the `hold` node: one comment naming the reason (0.13.0: no label), then success `held`; the loop goes on |

The author loop behaves exactly as 0.1.0 does; `hold` and `update` are never
reached there. A contributor-loop run never executes the contributor's code in a
local command job and never gives a model a contributor's conflict to resolve: its
only local git work is fetching, comparing and the changelog merge, all with hooks
off. Since it builds and runs none of the repository's code, it also prepares no
environment (0.3.2): its definition declares none of the issue-fix profile's
environment, so no check, preparation, teardown or pinned file, and none of its
toolchains. A change in the base those were written against (a Go bump that
rewrites a pinned `CONTRIBUTING.md`, a generator that no longer builds) therefore
cannot stop a contributor run in setup; only git (which every run needs) and the
GitHub executors are used. Toolchains a loop's own `task.toolchains` names (such as
`go: from:go.mod`) still resolve and pin at intake as for any task, harmlessly,
since nothing in the run uses them; a contributor loop need not name any. The author
loop keeps the whole environment, since its Check runs the profile's checks in
prepared checkouts. That removes the untrusted-code question for that loop except for Describe's
later classifier, which reads a bounded diff summary and only picks labels
(§13.3). The author loop keeps both the resolver and Check; before any document
claims a boundary for running untrusted code there, it is verified that the read
and write token variables, `~/.config/gh` and the agents' logins are masked from
command jobs (the push token already is, §9).

### 13.2 The graph's cut

The whole topology is cut in 0.2.0, including nodes that do nothing until a later
slice (§13.8), so later slices never change it and a run is never stranded by
"topology changed, `--update-plugin` refused". The run's outcome is its terminal
node's; the evidence lists every step's result.

| Node | Terminal | Outcome when it ends the run |
|---|---|---|
| `inspect` (start) | yes | `closed`, `superseded`, `not-listed` (a draft or the maintainer's, re-checked) |
| `describe` | yes | `described`, `documents-only` |
| `integrate` | no | |
| `check` | no | |
| `push` | yes | `pushed` (also when CI is not approved, §13.4, or no run of the pushed head appeared in time), `superseded` (lease lost) |
| `update` | yes | `updated` (also when no new head was seen or no run of it appeared in time, §13.7, or CI is not approved for want of the maintainer's approval, §13.4), `superseded` |
| `approve` | yes | `approved`, `nothing-to-approve`, `superseded` (the head moved before approving) |
| `hold` | yes | `held` |

Edges:

- `inspect → describe`.
- `describe → integrate`: the pull request conflicts (author loop: or is behind and
  due, §8), and it is not documents-only. In the contributor loop only a conflict
  that may be the changelog's alone goes here: the profile names a changelog, the
  pull request's file list (read whole) changes it, and its head is a branch of the
  base repository, which the run can fetch (§13.5). Any other conflict goes
  `describe → hold` without touching the worktree; Integrate holds a conflict it
  finds is not the changelog's alone.
- `describe → update`: contributor loop, behind, no conflict, and due (it carries
  `gl:review-passed`, or the maintainer, `loop.author`, approved its head, §13.6; with
  `update.scope: "all"` (0.12.0) every behind pull request is due, §13.4; Describe
  reads the reviews for a behind pull request, a changelog conflict, and under `scope: "all"` every one).
- `describe → approve`: no branch work is due or possible, and the pull request is
  not documents-only.
- `describe → hold`: contributor loop, a conflict that is not changelog-only.
- `integrate → check → push` (author loop) and `integrate → push` (contributor
  loop: the changelog merge, then the push, with no local check).
- `update → approve` (0.10.0): the update made a new head GitHub reported (outcome
  `updated` with a `newHead`); Approve goes on with that head in the same run (§13.7).
  Every other end of `update` (`superseded`, `requested` and `reconciled`, which name no
  new head, a hold) stays terminal or goes to `hold` as before, except one:
- `update → integrate` (0.12.0): GitHub's branch update answers a 422 conflict
  (`update-conflict`) for a pull request Inspect read as merely behind (GitHub computes
  `mergeable` lazily, so a base that just moved often hides the conflict until then). When the
  conflict can only be the changelog's (the pull request changes the changelog, its head
  allows the push, as for `describe → integrate`), the same run goes on to Integrate and
  Push (§13.5); any other conflict holds as before. A conflicting pull request is never sent
  to the update at all: Describe routes on GitHub's merge state, so `describe → integrate`
  or `→ hold` comes first.
- `push → approve` (0.12.0): after a changelog merge pushed (outcome `pushed`, not `superseded`),
  Approve goes on with the commit the push put on the head branch, as after an update, with
  the same bounded wait for its runs and the same head binding (§13.7), when the
  maintainer's approval is in force (§13.4); without it the run ends `pushed`.
- `integrate`, `check`, `push`, `update`, `approve` `→ hold`.

Rules the cut encodes:

- **Describe comes first**, so labels and milestone land even when the branch work
  holds. It needs only the pull request's file list, which the GitHub files read
  gives for a fork without a fetch.
- **Approve follows the head it approves.** Approval is per workflow run, and a run is
  per head. Approving and then pushing or updating wastes it, since the write replaces
  the head, so Approve never comes before a branch write. After a push the run ends
  `pushed`, the next tick sees a new head (a new key, §13.6), and if its runs await
  approval that run goes `describe → approve`. After an **update** (0.10.0) the run goes
  on to Approve itself, with the head the update made: the new head's runs are created a
  little after GitHub moves the branch, so Approve waits for them (§13.7). Under
  "branches must be up to date" protection, each cycle (update, approve, CI, merge) then
  takes one tick and one start fewer; with main moving several times a day the extra
  tick and the loop's daily start cap had kept a pull request from ever merging
  (apache/skywalking-banyandb#1527). Being behind does not make approving pointless: a
  `pull_request` run tests the merge ref with the current base.
- **`hold` is a node, not a stop**, so it can write the label and the loop is not
  held. In the author loop it is never reached.
- **Every node's requirement holds on its no-op path**: Describe with "classifier
  failed, nothing set", Approve with "nothing to approve", so a node that does
  nothing in a slice, or fails a best-effort write, still succeeds.
- **Documents-only** (§13.3) ends at `describe`: no `integrate`, `check`, `update`
  or `approve`, even when the pull request conflicts.

### 13.3 Describe

Describe sets what a maintainer would set by hand, from the repository's existing
labels only (`list-labels`), never overwriting a person: it only adds labels and sets
a milestone on a pull request that has none, and on a later head it reads the
current state first, so a correction is not undone. Each choice is recorded in the
evidence with its rule.

- **Kind**, first match: a kind label already present; the labels of the issue the
  pull request closes, mapped through the profile's `routing` lists; the title's
  conventional-commit type (0.11.0, below); the classifier
  (0.6.0, §13.11, when the profile turns it on). **Area** labels from the profile's `areas` path globs over the
  changed files.
- **The title rule** (0.11.0). A title of the form `type(scope)!: subject` or
  `type: subject` states its kind, so a pull request the closing issue gave no kind
  is labelled from it without asking the classifier (a title such as
  `feat(query): stream groups incrementally` was left unlabelled when the classifier
  was only medium-confident). The parse is strict: the type is letters only and read
  case-insensitively (`Feat:` is `feat`), the optional scope is non-empty
  parentheses, the optional `!` follows, then `:`, a space and a subject; leading
  whitespace is allowed. `WIP feat: x`, `Revert "feat: x"`, `feat:x`, `feat(): x` are
  not prefixes. The built-in map is `feat` to the feature kind and `fix`, `perf`,
  `refactor`, `test`, `build`, `ci`, `chore`, `docs`, `style`, `revert` to the fix
  kind. A kind resolves to the first label of the profile's `routing.feature` or
  `routing.fix` the repository has (`list-labels`), so with `enhancement` and `bug`
  listed `feat` gives `enhancement` and `docs` gives `bug`. The optional
  `routing.titleTypes` maps a lower-case type to `"feature"`, `"fix"` or a label name
  (for example `{ "docs": "documentation", "deps": "dependencies" }`, which also adds
  types); its entries win over the built-in map type by type and the other types keep
  theirs. A label name is used as written, if the repository has it. A type that maps
  to nothing, or to a label the repository lacks, is recorded and Describe goes on to
  the classifier. A `!` is noted in the evidence and does not change the kind. The
  rule needs `routing` (or a `titleTypes` naming labels) and, like every source,
  never replaces a kind label that is there. Evidence line:
  `enhancement: the title's conventional-commit type feat`.
- **Milestone**, first match: one already set; the closing issue's;
  `milestone.default`; the classifier's pick among open milestones (later slice).
  Otherwise none, recorded as "no milestone: none fits".
- **Documents-only**: every changed file (a rename by both paths) matches the
  profile's `documents` globs. For BanyanDB that is `docs/design/**` only. A
  `CHANGES.md` change alone is **not** documents-only, nor are other `docs/` pages or
  `README.md`. Describe labels such a pull request `documentation` and the run ends
  `documents-only`; Route (§15) gives it to the maintainer. A pull request with more
  files than the read returns (100) is never called documents-only.
- **Never fails the run**: a failed classifier or label write is recorded and the node
  succeeds; Route (§15) keeps waiting for the pull request's kind label.
  Describe's jobs carry `onFailure: "return"`
  ([core design §4](design-typescript-core.md#a-failure-the-graph-handles)), so a
  definite failure (a read that failed, a write GitHub refused) comes back to the
  graph as the job's result instead of starting recovery, and a contributor-loop run
  is not held by it. A write whose outcome is unknown still goes to recovery, which
  reconciles it first.
- Writes: the existing `add-labels` and `update-issue` (`milestone`), both idempotent,
  on the write token.

### 13.4 Update: GitHub's branch update for a contributor

A contributor's clean, behind pull request is brought up to date by GitHub itself
rather than by a local rebase and force-push: no contributor code runs here, the
contributor's history is kept (a merge commit, which a squash merge discards), and
GitHub's CI checks the result.

The node, in order, ends:

1. `hold` ("the author does not allow edits from maintainers") when the listing's
   `maintainerCanModify` is false and the head is in a fork. Nothing is written.
2. Otherwise it calls `graphloom.github/update-pull-branch` and ends by the
   executor's outcome: `updated`, `superseded`, or `hold` for `conflict` and
   `refused`. An `updated` with a `newHead` (not `reconciled`, nothing to update, nor
   `requested`, no head seen) goes on to Approve with that head in the same run
   (0.10.0, §13.7); with no new head the run ends `updated` as before.

**`graphloom.github/update-pull-branch`** (write, new):

- **Input**: `{ owner, repo, number, expectedHead, method: "merge" | "rebase",
  idempotencyKey }`. `method` is `merge` unless the profile says
  `update: { method: "rebase" }`. A merge uses
  `PUT /repos/{o}/{r}/pulls/{n}/update-branch` with `expected_head_sha`. A rebase uses
  the GraphQL mutation `updatePullRequestBranch` with `expectedHeadOid` and
  `updateMethod: REBASE`, since the REST call has no method.
- **Before**: it reads the pull request. If it is not open, `refused`. If its head
  is not `expectedHead`, `superseded` and nothing is written. If its head already
  contains the base's head, `reconciled` (a retry after a write that went through).
- **The write is asynchronous**: GitHub answers 202 and moves the head a little
  later. The executor reads the head again, bounded at 60 s: a new head whose
  history contains `expectedHead` is `updated` (with the new head); any other new
  head is `superseded`; no change within the bound is `requested`, which the graph
  ends as `updated` with the note "accepted by GitHub, new head not seen yet". The
  next tick sees whichever head results.
- **Typed failures, never retried**: 422 with a merge conflict is `conflict`; 422
  "expected head sha didn't match" is `superseded`; 403 and 404 (the token may not
  write the head repository, or the author does not allow maintainer edits) are
  `refused`. `conflict` and `refused` are settled outcomes (status `ok`), so the graph
  holds rather than a recovery episode retrying.
- **Ambiguous failures** (a timeout, a 5xx, a dropped connection): it reads the head
  again before deciding. A moved head is judged as above; an unchanged head is
  retried once with the same `expected_head_sha`, which cannot apply twice. Still
  unknown after that is a retryable failure.
- **Token**: the same grant as `push-branch`, `github.pushTokenEnv`, served by the
  push package (`githubPushExecutorPackage`, §9), never the read or write token. It
  moves a branch of a repository that may be the contributor's fork, the same
  authority as a push. Without the grant the node holds ("updating branches is not
  enabled"). Which token permissions GitHub requires for a fork with maintainer
  edits allowed (expected: contents and pull requests write on the base repository,
  through the maintainer's access) is checked with the real token on the scratch
  fork before the contributor loop is enabled.

**Keeping every pull request current (0.12.0).** With `update: { "scope": "all" }` the contributor
loop keeps every open pull request current all the time and approves CI only for those the
maintainer approved, the maintainer's rule: "update each PR all the time, but only approve the PR with
my review approved". The default, `update: { "scope": "approved" }`, is the behavior above (update only
a pull request about to merge). Under `all`:

- **Listing (§13.6).** A behind pull request is due whether or not it is approved or
  `gl:review-passed`; a held one is listed again when its head or base moves (0.13.0: a hold applies no label, so nothing keeps it out); the subject key stays `…@<head12>-<base12>`, so each move of the base lists every
  behind pull request once more.
- **One run does what the pull request needs, in order.** Clean and behind: GitHub's update (this
  section). Conflicting where only the changelog conflicts: the changelog merge (§13.5), fetched by
  the head's branch or `refs/pull/N/head`, merged by plain code, checked for each entry exactly
  once, pushed with the lease; any other conflict holds. A pull request GitHub only reports
  conflicting on the update's 422 takes the same path (`update → integrate`, §13.2). Then Approve for
  the new head (the `update → approve` and `push → approve` edges), only where the maintainer's
  approval is in force. Merge stays its own run, after CI (§14).
- **The approval rule (decided 2026-12-23).** The maintainer is `loop.author`, the login Merge and
  `merge.selfApproval` already use. His approval is in force when his latest decision on the pull
  request (an approval, a request for changes or a dismissal; a plain comment decides nothing) is an
  approval, **on any commit**. An update or a push replaces the head, and GitHub keeps an approval
  across a push unless the repository dismisses stale approvals, in which case it records a
  dismissal and the approval is no longer in force: the rule follows GitHub's state. The review of the
  head is still what Merge requires (§14): an approval of an older head keeps the pull request
  current and its CI approved, never merges it. With `merge.selfApproval: "committer"`, for the
  maintainer's own pull request, another committer's approval counts the same way. The trust
  policy (§13.7) applies on top: an approved pull request whose runs it refuses is held, naming the
  condition.
- **Without the approval, update or push only.** The run ends `updated` (or `pushed`) and its result
  says `CI not approved: no maintainer approval (…why…)`; no approve write is made, and the next tick
  does not approve the new head's runs either: under `scope: "all"` a pull request whose runs await
  approval is listed, and Approve reached, only where the approval is in force (a clean, unapproved one
  ends `nothing-to-approve` with the same words, or goes on to Route when routing is on).
- Describe reads the reviews (`list-pull-reviews`, up to 300) to decide this; a read that fails or
  does not return every review counts as no approval, never as one. After an update or a push
  replaced the head, Approve reads them **again** before approving (a repository that dismisses
  stale approvals records the dismissal then; a request for changes may have come meanwhile), and
  GitHub's state at that moment decides: `approvalGate` in `contributor.ts`, one function the graph
  and the Approve validator share. When that read shows the approval gone, fails or does not return every
  review, no run is approved, and that is Approve's own outcome (0.22.0): the validator accepts it only on the
  reviews recorded in Approve after the write, and only when no approval was written there; the run then ends
  `updated` or `pushed`, naming whose approval is gone (the maintainer's, or the other committer's under
  `merge.selfApproval`). Before, the run asked to end with Approve entered and not accepted, which the
  controller does not admit, and stopped as a possible defect (found on apache/skywalking-banyandb #1611). By default (`scope: "approved"`) an update is not gated (it ran
  because the pull request was about to merge) and a push is.

#### 13.4.1 A pending review pauses the branch work (0.14.0; off by default since 0.16.0)

The review loops are started by the maintainer's labels `gl:intake-review` and `gl:code-review`, and a review run removes its
trigger label only after posting (`stageLabels.consume`). Until pr-review 1.7.0 and pr-intake-review 0.17.0 a review followed the
pull request's head: a new head made while one was queued (GitHub's update, or a changelog merge pushed by Integrate) superseded
that review, found on #1596 and #1604 (2026-12-28), whose queued reviews ended superseded by this graph's own base merges. 0.14.0
answered with a pause: a pull request that carries a label of `update.skipWhileLabels` gets **no branch update and no changelog
merge**; a label match is case-insensitive.

**Since 0.16.0 the default is `[]`: no pause, and no lock between the loops** (decided 2026-12-28, #536). The reasons:

- A lock between two loops is the wrong direction. The pause kept a branch behind its base for as long as its review waited in the
  queue, which can be days, and each loop's own pace then depended on the other's backlog.
- It is no longer needed. A review pins the commit it started on and finishes it, whatever happens to the head
  ([triage loop §6.2](design-pr-triage-loop.md#62-a-review-pins-the-commit-it-started-on)): a base merge before Fetch, mid-run or
  before Publish leaves the review of the pinned commit intact (published with the line that the pull request's own diff did not
  change), and an author's push before Publish gets one catch-up over the delta. A review of a commit that is no longer the head
  still carries real information.
- The option stays, for an operator who wants the pause anyway: list the labels (`["gl:intake-review", "gl:code-review"]` is the
  0.14.0 default); `[]`, or leaving it out, is no pause.

With labels listed, the pause behaves as 0.14.0 built it:

- **Listing (§13.6).** A behind pull request whose only branch work is the update is skipped with
  `not updated: a review is pending (gl:code-review); updated after it posts`, and is listed again by the next tick once the label is
  gone (the run consumed it). A conflicting one is still listed, under its own subject `…@<head12>-<base12>-review-pending` (Describe decides; a run that paused a changelog merge must not stand for the merge once the label is gone, which is the plain `…@<head12>-<base12>` subject).
- **Describe.** Route `update` and route `integrate` (a changelog-only conflict, which Integrate would merge and push) become `approve`,
  with the same decision text. Any other conflict still holds for its author (a hold writes one comment, not a head), and Merge is
  untouched: a clean pull request approved on its head still goes to Merge with the label, under Merge's own requirements.
- The pause is not a fault: the run ends as any run with no branch work due, and CI approval follows its own rules.

### 13.5 The changelog (built in 0.3.0)

Two pull requests that each add a changelog line conflict on every merge, and a
release on the base can leave a pull request's entry, after a clean text rebase,
under a released version. Before this slice the resolver had no changelog rule (its
"keep both sides' intent" is prompt text) and pr-maintain did not read the profile's
`changelog`. The slice adds, for the profile's `changelog` with
`rule: "first-release-section-entry"`:

- **A deterministic merge**, run before any agent. When the changelog conflicts and
  both sides only add list lines in its first `## ` section, it writes the base's
  section plus the pull request's added entries not already present (compared after
  trimming and collapsing whitespace), in the matching subsection. In the contributor
  loop this is the only conflict resolution there is, and only when the changelog is
  the only conflicting file. When the merge cannot apply (both sides edited one entry
  differently, or the file is not sectioned bullets), the author loop hands the file to
  the resolver and the contributor loop holds.
- **A check after every integration**, conflicted or not, as plugin code (no command
  job): every entry the pull request added and every entry the base added appear
  exactly once, inside the current first section. A failure is a correction in the
  author loop and a hold in the contributor loop.

The merge and the check are the review kit's `changelog.ts`, shared with issue-fix's
Integrate ([issue-fix design](design-issue-fix-graph.md#the-changelog-after-an-integration-0330)).
How 0.3.0 builds them, where the paragraphs above leave a choice:

- **What an entry is.** A top-level list item (`- `, `* `, `+ `, `1. `) with its
  indented continuation lines, so a multi-line entry moves whole. The sides' entries
  are what each side's diff of the changelog since the merge base adds: `pr-apply`
  reports both diffs (`-U0`, at most 8,000 bytes each, with their whole sizes, so a
  diff cut short is known).
- **When the merge applies.** The pull request's diff only adds entries, `### `
  headings and blank lines (a removed or rewritten line is an edit: both sides edited
  one entry, and the merge does not apply), the diff is whole, the conflict markers
  read (git's `merge-tree` writes the base's side first; a diff3 section is skipped),
  the file has a `## ` section, and the first section holds only headings, entries and
  blank lines. Otherwise it reports why and does not apply.
- **What it writes.** The base's side of every conflict, then each of the pull
  request's entries not already in the first section, after the last entry of the
  subsection the pull request put it in (the `### ` heading above it in the pull
  request's side). An entry both sides added is kept once; a duplicate of the pull
  request's entry within the first section is dropped.
- **A missing subsection** is created only when the file already uses that heading in
  some section, or the pull request's diff adds it: the merge never invents a heading.
  It goes before the first subsection that follows it in the order the pull request's
  section has them, else at the end of the first section.
- **The relocation is the same step.** With no conflict, the same placement runs on the
  clean rebase: an entry the pull request added that is not in the current first
  section but sits under a released one (the base released and opened a new first
  section meanwhile) moves into the current first section, same subsection. Only the
  pull request's own copy moves; an identical line in an older release is history and
  stays.
- **The write.** Plugin code computes the file; one command job of Integrate
  (`changelog-write`, writing only the changelog) writes it, its bytes as base64 in the
  job's arguments decoded by `base64 -d`. It runs no repository code and no git. A
  changelog over 150,000 bytes is not merged (the job's input bound). The file is then
  observed and must be exactly what was written.
- **The check** reads the file as observed on the current change: every entry the pull
  request added is in the current first section exactly once (one the base also added
  is the base's); every entry the base added to its own first section appears there as
  often as the base has it, nothing dropped or doubled. After a resolver resolved the
  changelog (the merge did not apply, author loop), its resolution is checked the same
  way.
- **The author loop.** The merge runs before the resolver; a changelog-only conflict
  runs no agent, and with other conflicts the resolver gets only the rest (its
  assignment names only those files). A failed check stops the run `changelog check
  fails on the rebased pull request`, final, with the evidence, as a failing check
  does.
- **The contributor loop.** Describe routes a conflict to Integrate only as §13.2 says;
  a fork's goes there too when its author allows maintainers' edits (the merge is pushed
  to the fork's branch), and holds before anything is fetched when not
  (`maintainer-edits`). Integrate fetches the head, by its branch name when it is a
  branch of the base repository (`refresh_base` with the head's `branch`, `rebase`
  false) and by the ref GitHub serves it under in the base repository for a fork
  (`refresh_base` with `ref: refs/pull/<N>/head`, read only, §13.10), moves the run onto the base
  branch's head, carries the change over (`pr-apply`, git only, hooks off), and holds
  when any other file conflicts, the merge does not apply, the check fails, or the head
  cannot be rebased. Then Push, with no Check: `pr-compose` and `push-branch` with the
  lease on the head the run read; without the push grant Push holds ("pushing not
  enabled"), and a push GitHub refuses holds too. An outcome that stays unknown still
  stops the run, retryable, as in the author loop.

### 13.6 The loop

`list-pull-states` is extended so one paged GraphQL query returns, per pull request,
labels, milestone, `isCrossRepository`, `maintainerCanModify`, author, draft state,
the head commit's check suites (`conclusion: ACTION_REQUIRED` marks runs awaiting
approval), and `files(first: 100)`.

The contributor loop lists a pull request when any of these holds (0.13.0: it no longer
skips one for carrying `gl:needs-maintainer`; a hold applies no label, and a person's
leftover label is excluded, if wanted, through `loop.labels.none`):

- it conflicts with its base;
- it is behind and about to merge (with `update.scope: "all"`, 0.12.0, simply behind: see §13.4; its
  runs then also await approval only where the maintainer's approval is in force): the maintainer's latest review is an approval given on
  the current head (`list-pull-states` returns user, state and commit; see "Which review is the approval" below; a push after it, a later request for changes, or someone else's approval does
  not count), or it carries `gl:review-passed`. A documents-only pull request is listed for
  that too, so an approved design document is brought up to date like any other (it never
  gets other branch work), and under `update.scope: "all"` when simply behind; with that
  update due it is listed under the branch-work key `…@<head12>-<base12>`, not routing's
  `-route-docs` (0.12.1). It is not listed
  for being behind alone: under strict status checks every merge puts every open
  pull request behind, and updating all of them would rewrite contributors' branches
  and rerun their CI after every merge;
- its runs await approval;
- it lacks a kind label or a milestone.

**Which review is the approval (0.26.1).** A person's latest decision: an approval, a request for changes or a dismissal; a
comment decides nothing. `list-pull-states` gives two lists, and GitHub's documentation does not say what either does with a
dismissal, so this is what it answers on public repositories (read 2026-12-30):

| Field | GitHub's | Holds | Leaves out |
| --- | --- | --- | --- |
| `reviews` | `latestReviews` | each person's last review of any kind; `dismissed` when that one was dismissed | an approval the person commented after; a person asked to review again |
| `opinionatedReviews` | `latestOpinionatedReviews` | each person's latest approval or request for changes, commented after or not | a person whose latest decision was dismissed |

Everything that asks whether the pull request is approved (its update, its CI, Merge and the queue, CI triage, re-approval) reads
`opinionatedReviews`, and after it the dismissals of `reviews`, which win: re-approval (§14.6) needs to see them. What looks for
GraphLoom's own comment review (Re-review and Advance, §16, §17.2) reads `reviews`. A listing without `opinionatedReviews` (an older executor)
is read from `reviews` alone, as before 0.26.1. The run reads every review (`list-pull-reviews`) and skips the comments itself.

**Subject keys.** The loop runs one key once and never resubmits a key whose
submission ended, archived included (loop design §7), so a key per head is a
"once per head" rule with no marker on GitHub:

- **Describe work only**: `github:<o>/<r>#<N>@<head12>`. A pull request
  that only lacks a milestone that none fits is looked at once per head.
- **Approve work**: `…@<head12>-ci-approval-<version12>-<policy8>` (§22.4), once per head,
  version of the base's `.github/` and trust policy.
- **Branch work due** (conflicting, or behind and due): `…@<head12>-<base12>`, so a
  moved base lists it again. Such a run repeats Describe; its deterministic sources
  keep what is set.

The author loop's listing and keys are 0.1.0's (§8).

### 13.7 Approve (built in 0.4.0)

Approve is in the topology from the first slice, where it ended `nothing-to-approve`
or, with runs awaiting approval, `hold` (the maintainer approves in the GitHub UI).
pr-maintain 0.4.0 approves under the trust policy below. It is the PR triage design's
(proposal) §4.3, copied here so this document stands alone; where that proposal and
this section differ, this section is what is built.

**Why a policy.** Approving a first-time contributor's workflow run executes their code
with the repository's CI. A path exclusion (`.github/**` and the like) is not a
boundary: a change to an ordinary test or source file runs under unchanged CI. Approve
therefore approves only when **all** of these hold, each checked by plugin code;
otherwise the run goes to Hold (one comment, no label) naming the
first condition that failed and the run or workflow it failed on:

1. **The profile enables it**: `ci.autoApprove: true` (off by default). It is the
   operator's statement that the repository's CI is safe to run on untrusted code.
2. **Only `pull_request` runs.** Every pending run's `event` is `pull_request`. A run
   triggered by `pull_request_target`, `workflow_run` or any other event (these run
   with the base repository's secrets) is never approved.
3. **Trusted workflows, provably on GitHub-hosted runners.** Every pending run's
   workflow path is in the profile's `ci.trustedWorkflows`; a run of any other
   workflow is not approved. Each such workflow file is read from the **base** branch
   and from every other version of it the run may use (§22.1, 0.27.0), and in each every job either runs on a literal
   GitHub-hosted label (or a matrix or inputs expression that provably resolves to one,
   below), or calls a reusable workflow of this repository
   (`uses: ./.github/workflows/<file>`), which is read from the same commit and judged
   the same way, recursively, at most 4 levels deep on every call chain and 32 files in
   all. A waiting run runs the workflow as its event found it, not as the base has it now:
   §22.1 says which versions that may be. No
   `self-hosted` label and no runner group; any other expression in `runs-on` (a matrix
   that is not fully literal included) is not provable and holds; a job that calls a reusable workflow of
   another repository (or one named by an expression) fails. For a `pull_request` run
   GitHub actually runs the workflow from the merge ref, not the base branch: the two
   are the same only because condition 4 bans `.github/**`.
4. **No protected change.** The diff, read whole, touches no path under `.github/`,
   none under the protected paths (`ci.protectedPaths` when set, 0.13.1, else the issue-fix
   profile's `protectedPaths`), and no file the trusted workflows read as a script.
5. **Bound to the head.** The run ids and their `head_sha` are read at Approve time (not
   at Inspect), and only runs whose head equals the inspected head are approved; a run
   for another head is left alone.

When condition 1 is off, every pending first-time-contributor run is the maintainer's to
approve in the GitHub UI, and the pull request waits for the maintainer (the run's Hold comment says so; no label, 0.13.0).
Approving makes no new head; it only lets CI start. Approve comes after no branch write
of its own head, except the update below (§13.2).

**After a push (0.12.0).** A changelog merge pushed by Integrate and Push (§13.5) goes on to
Approve in the same way: the head is the composed commit the push put on the branch (`pushed`, or
`reconciled` when it was already there), the first `list-workflow-runs` read waits for its runs, every
condition above applies to it, and an approval is bound to it. It is made only where the maintainer's
approval is in force (§13.4); without it the run ends `pushed`. No run of the pushed head within the
wait ends the run `pushed` too, and the next tick decides.

**After an update (0.10.0).** Under "branches must be up to date" protection and
first-time-contributor CI, a cycle used to be: run A updates the branch (GitHub merges the
base, a new head) and ends `updated`; the next tick's run B describes the new head and
approves its runs; CI runs; merge. The `update → approve` edge folds run B's approval
into run A:

- Approve takes the head the update made (`newHead` of the executor's `updated`
  outcome) as the inspected head, so every condition above applies to it, read at Approve
  time, and each approval is bound to it (`expectedHead`). The pull request is read
  again as for any approval: if it is no longer open at that head (the author pushed
  again), the run ends `superseded` and writes nothing.
- The new head's workflow runs appear after the push, not with it. The first
  `list-workflow-runs` read therefore carries `waitMs` and `pollMs` (executor-github
  0.13.0): it reads again every `APPROVE_RUNS_POLL_MS` (5 s) until a run of the head
  shows, for at most `APPROVE_RUNS_WAIT_MS` (120 s, in `constants.ts`; the executor
  clamps it to three quarters of the job's timeout, which the job asks as
  `APPROVE_RUNS_JOB_TIMEOUT_MS`, 180 s, up to the runner's `maxTimeoutMs` for the
  GitHub package, `GITHUB_MAX_JOB_TIMEOUT_MS`), and once more a few seconds after the
  first run showed, so runs created one by one are mostly all there. That read is the
  only one that waits; the later reads of Approve are plain.
- **No run of the new head within the wait**: the run ends `updated`, nothing
  approved; the next tick treats the new head like any other (`describe → approve`).
  **Runs appear, none waiting** (CI started on its own): the run ends
  `nothing-to-approve`, with no Route after an update. **Waiting runs the policy
  refuses, or an approval GitHub refuses**: the hold rules above, naming the
  condition, written about the new head. An approval whose outcome stays unknown is
  retried once, then stops the run `retryable` as before.
- Nothing else changes: the author loop has no Update, a run that does not update
  goes `describe → approve` as before, and Merge still reads everything again at its
  own time (if it needs a tick after the approval, it takes one).

**How 0.4.0 checks each condition**, where the list above leaves a choice:

- **Order.** Approve first reads the head's workflow runs (`list-workflow-runs`, up to
  10 pages of 100; a list that is not complete, by its pages or by GitHub's total
  count, which GitHub caps for a filtered list, holds, since not every run could be
  bound). The pending runs are those with conclusion (or status) `action_required` and
  `head_sha` equal to the inspected head; none is `nothing-to-approve`, whatever other
  heads have waiting. Then conditions 1 to 5 in order, and the first failure holds; no
  approval is written unless every pending run passes every condition.
- **GitHub-hosted labels (condition 3).** A label, compared case-insensitively, is one of
  `ubuntu-latest`, `ubuntu-NN.NN` and their `-arm` forms (`ubuntu-24.04-arm`);
  `windows-latest`, `windows-NNNN` (`windows-2025`) and `windows-11-arm`;
  `macos-latest`, `macos-NN` and their `-large`, `-xlarge` and `-intel` forms. A list
  `runs-on` passes when every entry does; a mapping only as `{ labels: ... }` (a `group`
  fails). Larger runners an organization names itself (`ubuntu-24.04-16core`) are not on
  the list, so they hold. The check is on labels: a self-hosted runner an organization
  gave a GitHub-hosted label's name would not be told apart, which condition 1's
  statement covers.
- **Matrix and inputs expressions (condition 3).** A `runs-on` that is exactly
  `${{ matrix.<key> }}`, `${{ matrix.<key>.<field> }}` or either with `|| '<label>'` is
  resolved against the job's `strategy.matrix` as the base-branch file has it, only when
  the matrix is fully literal: every key a literal list, `include` and `exclude` lists of
  literal mappings, no expression anywhere. The combinations are GitHub's: the product of
  the keys' lists, less every combination an `exclude` entry matches (exclude only
  removes), then each `include` entry merged into every combination whose original values
  it does not change, or added as a combination of its own when it fits none (with no
  original keys, each entry is one combination); each include entry's own value counts
  too, so where an entry lands can only add values. Every value `runs-on` can take must
  be an allowed label; where a combination lacks the key (or it is empty) the `||`
  fallback applies, which must itself be allowed, and with no fallback the job holds. A
  matrix from `fromJSON(...)` or another expression, a `needs`/outputs-derived matrix, an
  expression inside a `runs-on` list or mapping, and any other expression form hold. A
  reusable workflow's `runs-on: ${{ inputs.<name> }}` (with or without a fallback) is
  resolved against every caller's `with:`: each must pass a literal allowed label, or
  omit it with an allowed fallback; a caller passing an expression holds, and a trusted
  workflow run by its own event has no inputs. All files are read before any is judged,
  so every caller is known. At most 256 combinations per job are resolved.
- **Reading the workflow file.** A small YAML reader in the plugin (`src/yaml.ts`, no
  dependency) reads the subset workflows use (block mappings and sequences, plain,
  quoted and block scalars, flow collections, comments) and **refuses** anything else
  with its line: anchors, aliases and merge keys (which could bring a `runs-on` in from
  elsewhere), tags, complex keys, directives, several documents, tabs in indentation,
  duplicate keys. A refused file is not provable and holds. A double-quoted scalar's
  escaped line break joins its lines with nothing between, as YAML does.
- **The workflows as the runs found them (condition 3).** Every version of the files a run
  may use is checked (§22.1). Before 0.27.0 any commit to the base's `.github/` since the
  oldest pending run was created held the pull request, found by committer date
  (`list-commits`), which misses a commit that a merge queue made before the run and landed
  after it. A workflow with no `jobs`
  mapping, a job with neither `runs-on` nor `uses`, and a job with both hold too.
- **Scripts the workflows read (condition 4).** Mechanically: a changed path (a rename by
  both paths) that a trusted workflow's `run:` script names verbatim, with or without a
  leading `./`, or that lies inside a local action a trusted workflow's step uses
  (`uses: ./path`, normalized: `.` and `..` resolved, `./` the repository's root, which
  holds every change; a path that leaves the repository is not provable). A file a
  script reaches without naming it (a `Makefile` behind
  `make`) is not caught; that is condition 1's statement again. The diff is read whole
  (`list-pull-files`, up to 10 pages of 100); one that is not complete holds.
- **Binding (condition 5).** After the diff is read, Approve reads the pull request again
  (`get-pull`, in the Approve node; it never replaces the snapshot Inspect read): closed or
  at another head is `superseded` and nothing is approved. Each approval is then
  `approve-workflow-run` with the inspected head as `expectedHead`, one job per pending
  run in id order; the executor reads the run first, so a run that moved is `superseded`
  (the run ends `superseded`, approving no more) and one approved already is
  `reconciled`.
- **Failures.** Every Approve job carries `onFailure: "return"`: a read that failed holds
  (`approval-unread`), and an approval GitHub refused (a 403, a 422, a rate limit) holds
  (`approval-refused`), naming what was approved before it. Without the write grant the
  node holds before approving anything (`approval-not-enabled`). An approval whose outcome
  stayed unknown (the executor's own re-read and one retry did not settle it) is not
  returned: it goes to recovery, the graph tries it once more (the executor reads the run
  first), and then the run stops `approval outcome unknown`, retryable.
- **Outcomes.** `approved` (every pending run approved or already approved),
  `nothing-to-approve`, `superseded`; all `nothingToDeliver`. The next tick sees no
  `action_required` suite for an approved head, so the loop does not list it again.
- **Hold ids** (the comment marker's): `approval` (condition 1), `approval-event` (2),
  `approval-workflow`, `approval-runner` and `approval-version` (3), `approval-diff` (4), `approval-unread`,
  `approval-refused`, `approval-not-enabled`.

**Profile.** `graphs["pr-maintain"].ci`:

```json
"ci": {
  "autoApprove": true,
  "trustedWorkflows": [".github/workflows/ci.yml", ".github/workflows/dependency-review.yml"],
  "protectedPaths": ["go.mod", "go.sum", ".github"]
}
```

`autoApprove` is a boolean, false when absent; `trustedWorkflows` lists at most 64 paths
of the form `.github/workflows/<file>.yml` (or `.yaml`), exactly as GitHub's workflow runs
name them. A workflow a trusted one calls (`uses: ./.github/workflows/...`) need not be
listed; it is judged with its caller. Condition 4 reads `ci.protectedPaths` when it is set
(0.13.1; at most 256 paths, a path and everything under it; an empty list is allowed) and the
issue-fix profile's `protectedPaths` otherwise. The issue-fix list also keeps the implementer
agent out, so a path that only the agent needs kept out (BanyanDB's `api/proto`, whose generated
code a maintainer reviews) stays there and is left out of `ci.protectedPaths`. The list only
replaces the profile's: a change under `.github/`, in a local action a trusted workflow uses, or
named by one of their `run:` scripts holds the pull request whatever it says.

**Tests.** `test/approve.test.ts` in the plugin drives Approve through each condition
failing alone (a `pull_request_target` or other event, an untrusted workflow, a
self-hosted runner, a runner group, an unresolvable expression `runs-on`, a matrix
`runs-on` in every form (include-added combinations, exclude, `||` fallback, nested keys,
`fromJSON` and other non-literal matrices held), an inputs `runs-on` and its callers, a
remote reusable workflow, a too-deep local one, a `.github/` or protected change, a scripted file, a moved
head, a run list GitHub
capped, a root or escaping local action, a script path split by an escaped line break)
and all holding, and the approvals' outcomes (superseded, refused, unknown twice, no
grant); `test/yaml.test.ts` covers the reader and the label set;
`executors/github/src/workflows.test.ts` covers both executors against the fake GitHub
(403, 422, a rate limit, a 404, a dropped connection, a 5xx retried, unknown after two);
`pr-maintain-contributor.test.ts` runs a hold with `ci.autoApprove` off, an approval, and
a `pull_request_target` run held, through the real controller.

**Executors** (`executors/github`, the main package; design-executors.md):
`graphloom.github/list-workflow-runs` (read) and `graphloom.github/approve-workflow-run`
(write, on the write token, which needs `actions: write`), `graphloom.github/get-commit` and
`graphloom.github/list-branch-versions` (reads, 0.27.0, §22.5), with the existing
`compare-commits`, `list-pull-files` and `get-pull`.

### 13.8 Slices

| Slice | Builds |
|---|---|
| 0.2.0 (built) | The whole cut (§13.2) with the `holds` switch (default `stop`, 0.1.0 unchanged); the contributor loop with Describe from deterministic sources only, documents-only, `hold`, `update` with `update-pull-branch`, and `approve` as a no-op or hold; the `list-pull-states` extension. Contributor branch work is `update` only: conflicts hold |
| 0.3.0 (built) | The changelog merge and check (§13.5), also for the author loop: the review kit's `changelog.ts`, shared with issue-fix 0.33.0's Integrate |
| 0.5.0 (built) | `refresh_base { ref }` (any `refs/…` of the base's remote into a controller-owned tracking ref, read only, no pull-request notion; core design §21) and fork heads in the contributor loop: the changelog-only conflict of a fork is merged and pushed to the fork's branch. The author loop still skips a fork's head, which it never lists in practice (§13.10) |
| 0.5.1 (built) | `loop.includeAuthor`: the contributor loop treats the maintainer's pull requests like any author's (selection and Inspect no longer skip them) |
| 0.5.2 (built) | The update trigger is the maintainer's approval of the head (or `gl:review-passed`); `list-pull-states` returns `reviews` (executor-github 0.8.0); an approved documents-only pull request is updated too |
| 0.8.4 (built) | The stage label `gl:review-ready` is renamed `gl:code-review` (executor-github 0.11.1), parallel to `gl:design-review`: the stage whose graph runs next. Nothing had written the old label yet (Route is still dry-run) |
| 0.12.2 (built) | The run's own pull request snapshot is Inspect's read only: Route's (and Merge's) read again no longer takes its place. Route's read, made after GitHub had computed the merge state as `behind`, turned Describe's route from Approve to Update, and the graph asked for the Update node from a tail Route, an edge it does not declare (apache/skywalking-banyandb #1564 blocked) |
| 0.14.0 (built) | `update.skipWhileLabels` (§13.4.1): no branch update and no changelog merge for a pull request carrying a review trigger label (default `gl:intake-review`, `gl:code-review`; `[]` is off): a pending review is not superseded by the maintenance loop's own base merge. Listing skips it with `not updated: a review is pending (<label>); updated after it posts`; Describe routes `update` and `integrate` to `approve`; hold and Merge are unchanged. Kit change: the superseded reason of the review graphs names the old and new head and the new head's subject |
| 0.16.0 (built) | `update.skipWhileLabels` defaults to `[]` (§13.4.1): no lock between the loops. A review pins the commit it started on and finishes it ([triage loop §6.2](design-pr-triage-loop.md#62-a-review-pins-the-commit-it-started-on)), so the branch update and the changelog merge no longer wait for a queued review; the option stays for an operator who wants the pause. Carries the review kit change of pr-review 1.7.0 |
| 0.18.0 (built) | Re-approval (§14.6): `merge.reapproveAfterUpdate` (default off), `graphloom.github/approve-pull` on `github.approveTokenEnv` (executor-github 0.16.0, with `list-review-dismissals` and `compare-commits`), the `reapprove` node, the loop's `(re-approval check)` subject |
| 0.18.1 (built) | Fix: the contributor loop with `route.reReview` or `route.advance` re-reads the listing in round 1 under its own id `pulls-again` (round 0 keeps `pulls`); the loop evaluator blocks a tick that repeats a read id (`duplicate read id "pulls" in this tick`) |
| 0.20.1 (built) | Carries the review kit change of pr-intake-review 0.19.0 (`stageLabels.invalid`, [intake review §5.6.2](design-pr-intake-review.md#562-findings-and-the-maintainers-validity-decision)); nothing in the graph changed |
| 0.19.0 (built) | CI triage (§18): `ci.triage {enabled, dryRun, maxRerunsPerDay}` (default off, needs `holds: "label"` and `route.enabled`), the `triage` node before Route's red path, a deterministic signature table (`triage-classify.ts`), `graphloom.github/rerun-failed-jobs` on the existing `github.writeTokenEnv` grant (executor-github 0.18.0, with `updatedAt` on the listing's check suites), outcomes `ci-rerun` and `ci-triage-dry-run` |
| 0.29.0 (built) | Reminding an author who does not answer (§23): `reminder` (default off, needs `holds: "label"`), the `remind` node, present only when it is on, the loop's `(author reminder check)` subject, outcomes `reminded`, `not-reminded` and `reminder-dry-run`. The steps at 14 and 30 days are reasons in the loop's decisions. executor-github 0.24.0: `events` of `list-pull-activity`, `committer` of `list-pull-commits` |
| 0.30.0 (built) | The steps at 14 and 30 days as notices in the hub's inbox, one per waiting period and step (§23.4), and no reminder or notice for a pull request a bot opened (§23.2). executor-github 0.25.0: `authorIsBot` of `list-pull-activity` (with `events`) and `get-pull` |
| 0.30.4 (built) | Carries the review kit change of issue-fix 0.50.0 (the profile keys `lint` and `lintConfig`, [linted pins](design-issue-fix-graph.md#linted-pins-and-findings-that-must-change-one-0500)); nothing in the graph changed |
| 0.30.3 (built) | Fix: a registry that closes the connection during an image pull (`Get "https://ghcr.io/v2/...": EOF`) is the `registry-pull` row (§18.1), so the job is rerun, or the pull request queued again, instead of returned to its author. A missing image stays the author's |
| 0.30.2 (built) | Carries the review kit change of pr-intake-review 0.22.2 (a writer aims for about 70% of a length limit); nothing in the graph changed |
| 0.30.1 (built) | Carries the review kit change of issue-fix 0.45.0 (a role of its profile may set its [model and effort](design-issue-fix-graph.md#model-and-effort-per-role-0450)): such a profile is accepted, and the graph still takes only the role's harness |
| 0.28.1 (built) | Fix: a pull request GitHub calls `UNSTABLE` only for a leftover waiting run is merge-ready (§22.3). 0.27.0 ignored the run's suite, but the loop, Describe and Merge still asked GitHub for `CLEAN` |
| 0.28.0 (built) | Re-review when the author answers without a commit (§16.6): `route.reReview.onReply` (default off). Their replies since GraphLoom's latest review, in an open item's thread or in the conversation, count as a response; every other gate stays. executor-github 0.23.0: `list-pull-activity`, `authorActivity` of `list-pull-states`. Carries the review kit change of pr-review 1.10.0 and pr-intake-review 0.21.0 |
| 0.27.0 (built) | The workflow version a waiting run uses (§22). Every version it may use is checked, by the merge commit it names or by when each landed on the base, in place of holding on any change to `.github/`; that also closes a gap with merge queues. `ci.freshRun` with `merge.reapproveBaseMerge` (both default off): a run held only for an older version gets a fresh one through a merge of the base. A leftover waiting run, whose workflow the base no longer runs for pull requests, blocks nothing. The subject of Approve work names the base's `.github/` version and the policy, so a hold is looked at again when they change. executor-github 0.22.0: `get-commit`, `list-branch-versions` and a few fields (§22.5). No new node, edge or outcome |
| 0.26.2 (built) | Fix: an installed app that never reports leaves an empty check suite queued on the head for ever, and an approved, green pull request was then never merged or queued (and with `route.ci: "wait"` never routed). Such a suite no longer counts (§14.1); a merge run's reason says how many were left out. `list-check-suites` and `list-pull-states` give each suite's `app` and `checkRuns` (executor-github 0.21.2) |
| 0.26.1 (built) | Fix: a comment review after an approval hid the approval from the contributor loop, so its CI was not approved, its branch not updated and it was not merged or queued. GraphLoom's own reviews are comments, posted from the maintainer's account where that is the write token's. The loop now reads each person's latest decision (`opinionatedReviews` of `list-pull-states`, executor-github 0.21.1; §13.6). The run always did |
| 0.26.0 (built) | CI only after the approval (§21): `route.ci: "ignore"` (default `"wait"`) takes CI out of Route, Re-review and Advance, and `ci.approveWhen: "approved"` (default `"policy"`) approves waiting workflow runs, on every path, only while the maintainer's approval is in force. No new node, edge or outcome; a profile without them has the same definition, reads, keys and behaviour as before |
| 0.25.1 (built) | Carries the review kit change of issue-fix 0.44.0 (the profile's `pullRequest.releaseNote`, [the release note section](design-issue-fix-graph.md#the-release-note-section-0440)): a profile with it is accepted; nothing in the graph changed |
| 0.25.0 (built) | Answering a removal from the merge queue (§19.5, `merge.via: "queue"` only): a head removed for `failed_checks` is judged by Triage on the queue's own workflow run. The first time, with every failed job unrelated, Merge queues it once more over the new edge `triage -> merge`; otherwise it gets one comment naming the failed job and test and moves to `gl:awaiting-author` (outcome `queue-returned`). Any other reason is never queued again at that head. The edge is declared in queue mode only, so every other profile's definition is unchanged |
| 0.24.1 (built) | Fix (#585): a run resumed after a write of unknown outcome is judged by its validators as the graph judged it. A validator sees no resume, so Triage's refused the receipt after the second rerun, and Approve and Re-approval read a failure from before the resume as their result (a run that approved ended `held` or `not-reapproved`). A failure that a later result of the same executor follows was tried again and no longer decides; job logs are matched by the job they name. A merge or an approval of unknown outcome, resumed on a runner without the grant, stops as unknown and no longer ends as "not enabled". Route and Re-review read only the latest result of each executor and needed no change |
| 0.24.0 (built) | `merge.via: "queue"` (§19; default direct, whose selection, keys, reads and behaviour are unchanged): a merge-ready pull request is added to GitHub's merge queue instead of squash-merged, at most `merge.queue.maxQueued` (3) at a time, `merge.queue.firstLabel`'s first, one start per tick; the run ends `queued` without waiting. A queued pull request is left alone by every node. One the queue removed at its current head is not added again (answering a removal is part 3). No new node or edge |
| 0.23.0 (built) | `ci.triage.scope: "approved"` (§18.7; default `"all"`, selection, keys and behaviour unchanged): only a pull request whose head is approved, as Merge counts it, has an unrelated failure rerun, with or without `gl:review-passed`, the approval read again right before the rerun; it is listed under its own key `…@<head12>-triage-approved…` and never reaches Route, so nothing is labelled or asked of its author. One that is not approved is never rerun: an unrelated failure ends its run with nothing written, a related one takes Route's red path. No new node or edge. Route also takes Describe's documents-only verdict for an approved documents-only pull request that reaches it through Approve or Triage, as its validator does: it is not routed |
| 0.22.1 (built) | Carries the review kit change of pr-intake-review 0.20.0 (the rules of a report a newcomer can read, [PR review §6.14](design-pr-review-graph.md#614-a-report-a-newcomer-can-read)); nothing in the graph changed |
| 0.22.0 (built) | A pull request behind its base with no update due on it is routed when its CI is green (§15.1, §15.4; found on apache/skywalking-banyandb with `update.scope: "approved"`, where none got its first review); red CI on such a head is not routed, by the loop's selection or by the node. Fix: an approval the run's own update or push lost ends the run `updated` or `pushed` with Approve accepted on the reviews it read again (§13.4), where it stopped as a possible defect (found on apache/skywalking-banyandb #1611); the reason names whose approval is gone, another committer's under `merge.selfApproval` included |
| 0.21.0 (built) | `route.includeAuthor` (§15.8, default `true`): `false` keeps `loop.author`'s own pull requests out of routing, advance and re-review, in the loop hook and in the nodes; CI triage, updates, labels, CI approval, Re-approval and Merge still apply to them |
| 0.20.0 (built) | `route.unknownKind` (§15.7): `wait` (default), `lean` (route on Describe's recorded classifier lean, else as a feature) or `feature`; the outcome text names the guess; no kind label is written |
| 0.17.0 (built) | The review pipeline (§17): `ci.approveBeforeReview` (CI approved before any review, §17.3), `route.intakeFirst` (every kind to `gl:intake-review`), `route.advance` (a clean review of the head advances to `gl:code-review`, then `gl:review-passed`, §17.2), the round cap per stage with `route.reReview.maxIntakeReviews` and a hold comment (§17.4), and Re-review asking again for the stage that raised the items. Everything off by default |
| 0.16.3 (built) | Carries the review kit change of pr-review 1.8.0 (the review loops' candidates name a group); pr-maintain's own loop sets none: it is a writer and waits for no review ([triage loop §6.3](design-pr-triage-loop.md#63-several-loops-on-one-pull-request)). Nothing in the graph changed |
| 0.15.0 (built) | Re-review (§16): with `route.reReview.enabled` (default off; `dryRun` first), the contributor loop lists a pull request GraphLoom's review left open items on once the author committed, CI is green and `quietMinutes` passed (`…@<head12>-rereview-<reviewedHead12>[-live]`); the run's Re-review node (edge `describe → rereview`) checks the gates again, asks a read-only judge per item (addressed, answered, not addressed), and with every item answered moves the pull request to `gl:code-review` with one guarded `transition-stage-label`. An open necessity question `N1` waits for the maintainer. Loop reads `list-pull-reviews` and `list-pull-commits`. No kit change |
| 0.14.1 (built) | Carries the review kit change of pr-review 1.6.0 ([PR review §6.13](design-pr-review-graph.md#613-written-for-a-newcomer)); pr-maintain's own graph is unchanged |
| 0.13.4 (built) | Carries the review kit change of pr-review 1.5.3 (a review superseded before Fetch ends as a successful no-op); pr-maintain does not run a review Fetch, so its behaviour is unchanged |
| 0.13.2 (built) | The contributor loop starts at most one `-merge-live` run per tick (lowest pull request number first, counting only one that can start); the other merge-ready pull requests are deferred by the loop engine (candidate field `exclusive`, SDK and loop) with the reason `deferred: one "merge-live" start per tick` (§14.2). Found on #1563: two merges in one tick, the second refused with 405. (The handoff named 0.12.2; main was at 0.13.1.) |
| 0.13.1 (built) | Optional `ci.protectedPaths` (§13.7): replaces the issue-fix profile's `protectedPaths` for the CI-approval diff check (condition 4) only; unset, behaviour is unchanged. `.github/`, local actions and scripts the trusted workflows run hold regardless. No kit change |
| 0.13.0 (built) | pr-maintain applies no `gl:needs-maintainer` label any more (decided 2026-12-24; the label stayed after its cause was gone, kept the pull request out of the loop, and with a second stage label made the loops skip it as ambiguous, found on #1575). **Hold** posts its one comment per head and reason (idempotent by its marker) and nothing else; the run still ends `held`. **Route** does not route a documents-only pull request (`route-waiting`, no write). The contributor loop no longer skips a pull request for carrying the label: a later head or base is a new subject and is re-evaluated; `loop.labels.none` excludes a label the operator wants out. The label stays in `STAGE_LABELS` (a maintainer may still set it by hand; the other graphs still count it as a stage label) and the profile value `holds: "label"` keeps its name |
| 0.12.3 (built) | Kit change only: the review kit gained `samechange.ts` (a head that moved by a merge of the base alone is the same change; [triage loop §6.1](design-pr-triage-loop.md#61-a-head-that-moved-only-by-a-merge-of-the-base-is-the-same-change)) and `transitionJob` a `reviewedHead` argument; pr-maintain uses neither |
| (tests) | `pr-maintain-contributor.test.ts` sweeps every shape of contributor run (approved or not, up to date, behind, conflicting, or behind only on a later read; `update.scope` default or all; route on or off; code or documents-only; runs waiting or none; CI green, or red where Route decides) through the real controller, whose own traversal (`forwardRefusal`, `runTopology`) refuses a node the tail's edges do not reach: every shape must end `succeeded` with every visit on a declared edge. The fake GitHub's `mergeStateLater` makes a later read of the pull request say `behind`, the shape of 0.12.2's bug |
| 0.12.1 (built) | The contributor loop lists a behind documents-only pull request whose update is due (`update.scope: "all"`, or approved) under the branch-work key `…@<head12>-<base12>`, not routing's `-route-docs`, which never names the base: once one routing run succeeded for the head, every later tick skipped it as already succeeded and it was never brought up to date (found on apache/skywalking-banyandb #1524, #1563, #1566) |
| 0.12.0 (built) | `update.scope: "all"` (§13.4): every behind pull request is kept current, approved or not; the `update → integrate` edge (a changelog-only conflict GitHub's update reports on its 422) and the `push → approve` edge (a pushed changelog merge goes on to Approve); CI is approved after an update or push, and at all under `scope: "all"`, only where the maintainer's approval is in force (the latest decision of `loop.author` is an approval on any commit). The hub's loop engine gains `retick` (loop design §6.2) so a `merged` run brings the next tick forward. Topology change: a run in flight on 0.11.x keeps its topology |
| 0.11.0 (built) | Describe's title rule (§13.3): a conventional-commit title prefix sets the kind label after a present label and the closing issue's, before the classifier; optional `routing.titleTypes` |
| 0.10.1 (built) | Review kit change only (`comments.floor` parsing); behavior unchanged |
| 0.10.0 (built) | The `update → approve` edge (§13.7): after an update that made a new head, the same run waits (at most `APPROVE_RUNS_WAIT_MS`, 120 s) for the head's workflow runs and approves them under the trust policy, bound to the new head; executor-github 0.13.0 adds `waitMs`/`pollMs` to `list-workflow-runs` and the runner config's GitHub package may ask 180 s per job. Topology change: a run in flight on 0.9.x keeps its topology |
| 0.9.2 (built) | Review kit change only (`stageLabels.consume`, the shared review loop hook); behavior unchanged. Route stays dry run for the review stages: reviews are maintainer-triggered ([triage loop update 2026-12-22](design-pr-triage-loop.md)) |
| 0.9.1 (built) | Review kit change only (the concise report's visible budget); behavior unchanged |
| 0.9.0 (built) | `merge.selfApproval: "committer"`: another committer's approval of the head counts for the maintainer's own pull request (§14.1); executor-github 0.12.2 returns the reviewer's association |
| 0.8.15 (built) | Review kit change only (the concise report); behavior unchanged |
| 0.8.14 (built) | Review kit change only (the report packing); behavior unchanged |
| 0.8.13 (built) | Review kit change only (the intake profile's `toolchains`); behavior unchanged |
| 0.8.12 (built) | Review kit change only (the reporter result repair); behavior unchanged |
| 0.8.11 (built) | Review kit change only (the reporter's precision paragraph); behavior unchanged |
| 0.8.10 (built) | Review kit change only (`comments.reportPages`); behavior unchanged |
| 0.8.9 (built) | The stage label `gl:design-review` is renamed `gl:intake-review` (executor-github 0.11.2), with its graph `pr-design-review` → `pr-intake-review`. Route is still dry-run, so nothing had written the old label |
| 0.8.8 (built) | Review kit change only (the profile key `kind`); behavior unchanged |
| 0.8.7 (built) | Review kit change only (the profile's distinctness rules); behavior unchanged |
| 0.8.6 (built) | Review kit change only (the profile's `checkers` flags); behavior unchanged |
| 0.8.5 (built) | Review kit change only (the head guard's loop exits, the loop's Fetch steps, the stage-label transition, the profile keys `loop` and `stageLabels` accepted unread); pr-maintain's behavior is unchanged |
| 0.8.3 (built) | The maintainer's approval of the head answers a documents-only or held pull request: a documents-only one is then kept current (Approve, Update, Merge) like any other and its CI runs are approved (they need no code review); `gl:needs-maintainer` no longer keeps the loop away from a pull request the maintainer approved on its head (the trust policy still holds a protected change). Routing sends a behind or CI-waiting documents-only pull request to the maintainer too (found on #1546, approved, behind, CI never approved) |
| 0.8.2 (built) | `pr-apply`'s report is bounded under the command executor's 64 KiB tail: the added test lines stop at 24 KB in all and the conflict rows come last, so a large change (#1547: 127 files, 121 KB of added lines) no longer loses its conflict row and gets held as "conflicts in  and more" |
| 0.8.1 (built) | Describe reads a pull request's files up to 1000 (10 pages of 100) instead of one page of 100, so a large conflicting pull request that changes the changelog still goes to Integrate and not to a `conflict` hold (found on #1547, 127 files) |
| 0.8.0 (built) | The Route node (§15; `pr-triage` folded in): a prepared pull request is moved to its next stage label by one guarded `transition-stage-label` (executor-github 0.11.0, with `list-commit-statuses` and `ciState` in `list-pull-states`). Profile `route { enabled, dryRun }`; routing's own loop subject `…@<head12>-route-<docs|ok|red>[-live]` |
| 0.7.3 (built) | A pull request's description in the classifier's, the summarizer's and the conflict resolver's assignments says where it is cut and when the GitHub read cut it (executor-github 0.10.0 flags a cut; an older one cut at 4,000 silently), instead of a bare `…`; a hold's comment marker is found in a comment past 4,000 characters, since the read returns comments whole |
| 0.7.2 (built) | The squash message's `Co-authored-by` lines skip the maintainer (GraphLoom's own branch updates are authored by that account) as well as the pull request's author (found on #1541) |
| 0.7.1 (built) | A merge-ready pull request's subject key is `…@<head12>-merge` while merging is not real (dry run or `merge.enabled` off) and `…@<head12>-merge-live` once `merge.enabled` is true and `merge.dryRun` is off, so a dry run's success does not stand for the real merge (found on #1541); an approved, clean pull request that is not merge-ready is skipped with the reason (GitHub's state, a check suite not passed) instead of "nothing to prepare" |
| 0.7.0 (built) | The Merge node (§14): `merge` route, `merging()` re-reads the pull request, the maintainer's reviews and the head's check suites, the optional summarizer agent (`pr-commit-message-v1`), and `graphloom.github/merge-pull-request` (executor-github 0.9.0, granted only by `github.mergeTokenEnv`). Profile `merge { enabled, dryRun, blockLabels, summarizer }`; a merge-ready pull request's subject key is `…@<head12>-merge`. Without `enabled` it ends `merge-ready`; with `dryRun` it composes the message and writes nothing |
| 0.6.1 (built) | Only GitHub's `behind` state is branch work due: `blocked` (checks pending or awaiting approval) is not behind, so an approved pull request whose CI awaits approval goes to Approve instead of an update that finds nothing to do (found by running 0.5.2 on #1540) |
| 0.6.0 (built) | Describe's kind classifier (§13.11): a read-only agent job, off unless the profile has `classify`. Area fallback and the milestone pick stay later |
| 0.4.0 (built) | Approve with the trust policy (§13.7): `list-workflow-runs`, `approve-workflow-run`, `list-commits` (executor-github 0.7.0), the profile's `ci` section and the workflow-file reader |

Before the first contributor-loop run: the push-package token check on a scratch
fork (§13.4), and squash authorship. When replay does not reproduce the checked
tree, the author loop's squash commit takes the head commit's author; 0.2.0 adds a
`Co-authored-by:` trailer for every other author it squashes.

### 13.9 How the first slice is built

Where §13.1–§13.8 leave a choice, pr-maintain 0.2.0 does this (0.2.1 makes Describe's failures the graph's own, below):

- **Profile.** `graphs["pr-maintain"]` takes, beside `when` and `loop`: `holds` (`stop`,
  the default, or `label`; `label` needs `loop.author`, the maintainer's login, whose pull
  requests the contributor loop leaves to the author loop); `routing`
  (`{ "feature": [...], "fix": [...] }`, the kind labels); `areas` (path glob → area
  label); `documents` (path globs); `milestone.default` (an open milestone's title); and
  `update.method` (`merge`, the default, or `rebase`) and, since 0.12.0, `update.scope` (`approved`, the default, or `all`, §13.4) and, since 0.14.0, `update.skipWhileLabels` (§13.4.1); since 0.4.0 also `ci` (§13.7). Globs are repository-relative, and
  `**` crosses directories. Each field's problem is refused with its name.
- **Inspect in the contributor loop fetches nothing.** It reads the pull request
  (`get-pull`, which now carries `mergeable`, `mergeableState`, `maintainerCanModify` and
  the closing references) and ends `closed`, `superseded` or `not-listed` (a draft, or
  `loop.author`'s); otherwise GitHub's merge state is where the branch stands: a conflict
  is `mergeable: false` or `dirty`, behind is `behind` or `blocked` (Update's executor
  then finds an up-to-date head `reconciled`). The author loop's Inspect is 0.1.0's and
  still ends `up-to-date` and `mergeable` there.
- **Describe in the author loop** is a pass-through with no job and no write, so the
  author loop's runs, outcomes and writes are 0.1.0's.
- **Describe in the contributor loop** reads `list-labels`, `list-pull-files` (one page
  of 100), the closing issue (`get-issue`, the first closing reference in the
  repository, only while a kind or milestone is still missing) and, for
  `milestone.default`, `list-milestones`; then `add-labels` (never `createMissing`) and
  `update-issue` with `milestone` and `expectedMilestone: null`, so a milestone somebody
  set after Inspect read the pull request is left alone (`skipped`). A choice and its rule are in the node's receipt reason
  and the run's outcome. Since 0.2.1 every Describe job (its four reads, `add-labels` and
  `update-issue`) carries `onFailure: "return"`: a definite failure (every read's failure;
  a write that failed before writing or that GitHub refused, such as a 403 or 422) is
  handed back as the job's result, recorded in the reason ("the labels … could not be
  added: …", "no milestone: the open milestones could not be read"), not tried again,
  and Describe goes on to its route; the run ends with its normal outcome and the loop is
  not held. A write whose outcome stayed unknown (a 5xx or a dropped connection the
  executor's re-read does not settle), and a failure that is not the job's own (the
  write credential missing, the executor not served), still take the controller's
  failure path: a recovery episode that reconciles it, or a stop without a supervisor.
  A recorded failure stays an accepted node's result across a resume: only a node not
  yet accepted runs a step whose failure the resume postdates again, so a run that
  stopped in Hold resumes into Hold, not into Describe.
  The `described` outcome is part of the
  cut but not reached in this slice: a run that is not documents-only goes on to Update,
  Approve or Hold.
- **Update** checks the push grant in the run view before it dispatches anything, as
  Push does; without it the node holds ("updating branches is not enabled"). A validator
  does not see the grant, so it reads "no update dispatched" as that hold. The executor
  judges a head that moved before it writes instead of calling it `superseded` outright:
  a head that holds this update (an earlier attempt's) is `updated`. An outcome
  that stayed unknown is tried once more (the executor re-reads the head first), then the
  run stops `update outcome unknown`, retryable.
- **Approve** read the head's check suites (`list-check-suites`) in 0.2.0 and 0.3.x; one
  whose conclusion was `action_required` held, else the run ended `nothing-to-approve`.
  Since 0.4.0 it reads the head's workflow runs and approves under the trust policy
  (§13.7).
- **Hold** (0.13.0: it applies no label) reads the comments (page by page, up to 5,000) and
  posts one comment unless one carries the marker `<!-- graphloom-pr-maintain-hold: <head12>
  <reason> -->` for this head and reason, so a second tick on the same head posts nothing. A
  hold write that fails stops the run (`pull request cannot be held`, retryable). Hold's
  jobs are deliberately not best-effort (no `onFailure: "return"`): the comment is the hold.
  A run that ended `held` without it would tell the loop the maintainer has the pull request
  when nobody was told; stopping keeps the failure in front of the operator, and a resume
  tries again. There is no label to remove: the subject key is per head (and base), so a
  later head or a moved base is a new subject and is evaluated afresh. Update and Approve keep
  the default too: their failures are not settled answers.
- **The loop**: a documents-only pull request (every listed file matches `documents`, the
  listing holds all of them, and none is a rename, whose old path the listing does not
  name) is listed only for Describe's work, never for branch work; one with nothing to
  prepare is reported skipped.
- **Squash authorship**: when `pr-compose` squashes several commits, the commit keeps the
  head commit's author and adds a `Co-authored-by:` trailer for every other distinct
  author (by e-mail) of the squashed commits.
- **Tests** (the changelog slice): `test/changelog.test.ts` in the plugin covers the
  merge, the relocation and the check, `test/scripts.test.ts` a real git conflict in a
  changelog through `pr-apply`, the merge and the write; `pr-maintain-e2e.test.ts` runs
  the author loop's changelog-only conflict and a release on the base, and
  `pr-maintain-contributor.test.ts` the contributor loop's changelog-only conflict
  (pushed), a code conflict (held), a fork's changelog-only conflict (fetched by ref and pushed to the fork), a fork without maintainers' edits (held) and a missing push grant (held).
- **Tests**: `apps/graphloom/test/pr-maintain-contributor.test.ts` (group `pr-maintain`)
  runs the contributor loop through the real controller, the GitHub executors and the push
  package against the fake GitHub; `test/contributor.test.ts` and `test/loop.test.ts` in
  the plugin cover Describe's sources, the routes and the listing;
  `executors/github/src/update.test.ts` covers `update-pull-branch`.

### 13.10 Fork heads (0.5.0)

A fork's head is not a branch of the base repository, so it cannot be fetched by name,
and a fork's branch is often named like the base's (`main`). GitHub serves every pull
request's head, fork or not, in the base repository as `refs/pull/<N>/head`.
`refresh_base` therefore takes a `ref` (core design §21): any `refs/…` name of the
base's remote, fetched read only into the controller-owned
`refs/graphloom/fetched/<remote>/<ref without refs/>`, with no meaning attached to it
by the core. The record carries `ref` where a branch refresh carries `branch`.

- **Which head is fetched how.** `headFetch` (in `flow.ts`): by `branch` when the head
  repository is the base repository, else by `ref: refs/pull/<N>/head`. Only the
  contributor loop's Integrate fetches a head; the author loop's Inspect fetches a
  same-repository branch as before.
- **Before the fetch.** A fork whose author does not allow maintainers' edits holds
  (`maintainer-edits`) before Integrate, since the merge could not be pushed.
- **The push.** `push-branch` already targets the head repository: the merge goes to
  the fork's branch with the lease on the head the run read. The push token's reach into
  a fork is the check of §13.4, done on a scratch fork before this is relied on.
- **What is not done.** The head the ref serves is not compared with the head the pull
  request was read at before Integrate (a branch fetch is not either): `pr-apply`
  names the head by its commit, and the lease on the push is what stops a moved head.

## 14. Merge (decided 2026-12-17, built in 0.7.0)

The maintainer's decision: a pull request the maintainer approved, whose CI is green on its
current head, is merged by GraphLoom, whoever wrote it and whether or not GraphLoom
touched it, with a squash commit whose message an agent rewrites to be short and exact.
This reverses "never merges" (§1, `AGENTS.md`) for exactly the case below.

On a base branch with GitHub's merge queue, `merge.via: "queue"` replaces the last step, §14.4 and its message: the
pull request is added to the queue (§19), and one whose checks fail there is judged by Triage, queued once more or
returned to its author (§19.5).

### 14.1 Merge-ready

All of these hold on the head the run reads, each recorded in the evidence:

1. Open, not a draft, into the loop's `base`, and GitHub says it merges cleanly
   (`mergeStateStatus` is `CLEAN`, or `UNSTABLE` when leftover waiting runs are all that causes it, §22.3; behind
   with strict checks is *Update*'s work first).
2. **The maintainer's approval.** The latest review by the maintainer (`loop.author`) is
   `APPROVED`, and the head it was given on is the current head, or every commit since
   is GraphLoom's own (the changelog merge of §13.5 or an update-branch merge commit,
   told apart by `list-commits` authorship and by the run records of the push). Any
   later `CHANGES_REQUESTED` by the maintainer overrides it. A review is read only as
   state; **GraphLoom never submits an approving review** except the opt-in
   re-approval of §14.6 (0.18.0), which carries a marker and is not the person's decision
   but a restoration of it; otherwise an `APPROVED` by the
   maintainer is the person's even though GraphLoom writes with the same account
   (its reviews are `COMMENT`s, `design-pr-review.md`).
   **`merge.selfApproval: "committer"`** (0.9.0, default off) is the answer for the
   maintainer's *own* pull request, which he cannot approve: for a pull request whose
   author is `loop.author`, an `APPROVED` review on the current head by another
   reviewer whose `author_association` is OWNER, MEMBER or COLLABORATOR counts in the
   maintainer's place, provided no reviewer's latest decision is `CHANGES_REQUESTED`
   (a dismissed review decides nothing). It applies wherever the maintainer's approval
   does: Merge, the update trigger of a behind pull request, the answer to a hold and
   the loop's selection (`list-pull-reviews` returns `authorAssociation`, and
   `list-pull-states` `association`, since executor-github 0.12.2). Another
   author's pull request keeps the maintainer's approval alone, and a pull request
   so approved skips Route (Describe routes it straight to Merge or Update), so a
   merge-ready pull request is never held for a missing kind label. Everything else
   in §14.1 holds. A repository that wants this sets it in its profile.
3. **CI is green and settled** on the head, by the contract of `design-pr-triage-loop.md`
   §5: every check suite completed, none failing, none awaiting approval or pending.
   **An empty suite of another app does not count** (0.26.2). GitHub may open a check suite for
   an app installed on the repository that never reports to it: it stays `queued` with no check
   run, while GitHub calls the pull request clean. A suite is left out only when all three hold:
   it is not completed, it has zero check runs, and its app is known and is not `github-actions`.
   An empty suite of GitHub Actions is waited for (its jobs may not have appeared yet), a suite
   with check runs counts whatever its app, and one whose app or count is not known counts, as
   does every suite an older executor lists. At least one suite that counts must be there. Nor does the
   suite of a waiting run count whose workflow the base no longer runs for pull requests (§22.3). The
   loop's listing, Merge and §15.3 share the rule (`suites.ts`), and the reason of a merge run
   says how many suites it left out.
   The profile's `merge.requiredChecks` (default: whatever GitHub's branch protection
   requires) must be among the passing ones.
4. No label in the profile's `merge.blockLabels` (such as `do-not-merge`), and none of the
   hold labels of §13.3.

When 2 and 3 hold, the run sets `gl:review-passed` if missing (the stage label that says
the review is done), then merges. Documents-only pull requests are included: the
approval is the maintainer's, and that is the whole policy for them.

If the repository dismisses approvals on a push, a head GraphLoom moved is no longer
approved to GitHub, and its protection refuses the merge; the run records "approval
dismissed: waiting for the maintainer" and does nothing. GraphLoom does not re-approve,
unless `merge.reapproveAfterUpdate` is on and the dismissal qualifies (§14.6), or
`merge.reapproveBaseMerge` is and the push was a fresh run's (§22.2).

### 14.2 The node and the order

`describe → merge` joins the topology (pr-maintain 0.7.0, a new topology version: the
runs of earlier versions keep theirs). Merge never waits for CI inside a run: after Push
or Update the run ends and CI starts; the loop lists the pull request again at its new
head (a new subject key) and, once §14.1 holds, that run ends in Merge. The loop's
selection gains one reason, "approved by the maintainer and green: ready to merge", from
`list-pull-states` gaining the latest maintainer review (state, commit) and the checks'
aggregate.

**One real merge per tick (0.13.2).** Every merge moves the base, and a repository that
requires up-to-date branches refuses the next merge of the same tick (HTTP 405, found on
apache/skywalking-banyandb#1563). The contributor loop lists its `-merge-live` subjects in one
exclusivity group (`exclusive: "merge-live"`, a generic candidate field the loop engine reads only
to compare; lowest pull request number first), and the engine starts the first candidate of a
group that can actually start: a subject the hub already ran to completion (for instance a merge
that ended `merge-waiting` on a block label) or one that failed does not use the slot, so it
cannot starve the others. The rest are deferred, not stopped: each is skipped with the decision
reason `deferred: one "merge-live" start per tick (<subject> started first); offered again next
tick` (`loop decisions`), is never marked succeeded, and is offered again on the next tick, which
the loop's retick after a `merged` run brings forward: on the new base it is behind, so it is
updated, and merged once CI is green (or merged as it is when the base did not move). Update,
Approve, Describe and Route work is in no group and not limited. `-merge` (a dry run or merging
off) writes nothing and is not grouped. A merge run still live from an earlier tick is held back
only by the loop's own caps (`maxLiveRuns`, a skip, never a stop).

### 14.3 The commit message

An agent job (role `summarizer`, read only, no checkout, no tokens, the same
untrusted-text rules as §13.3's classifier) is given the title, description, commit
subjects, the changed files with their sizes and the closing issues, and returns
`{ subject, body }`: a subject of at most 72 characters in the repository's style, a
body of at most 12 lines wrapped at 72 that says what changed and why, without the
contributor's chatter. What the agent never decides, Merge adds itself: the
`(#N)` suffix, every `Fixes`/`Closes` reference the pull request had, and a
`Co-authored-by` trailer for each commit author other than the account that merges. The
validator rejects `@` mentions, URLs not already in the pull request, an empty subject
and anything over the limits; a rejected or failed answer falls back to GitHub's own
squash message (title and `(#N)`, no body), recorded, and the merge goes on.

### 14.4 The merge

A new executor `graphloom.github/merge-pull-request`, granted only by the runner config's
`github.mergeTokenEnv` (separate from `writeTokenEnv` and `pushTokenEnv`; the plugin
never sees it). It calls `PUT /pulls/{n}/merge` with `merge_method: "squash"`,
`sha: <the head the run read>` (GitHub refuses if the head moved), `commit_title` and
`commit_message`. Without the grant the run ends `merge-ready` with the rule's evidence
and merges nothing (not a stop, not a hold). The write is idempotent by reconciliation:
an unknown outcome re-reads the pull request, and a merged one is a success.

### 14.5 Limits and verification

- `merge.enabled` defaults to false and `merge.dryRun` records "would merge" with the
  composed message and writes nothing, so the first live use is read-only.
- A run merges at most one pull request; the loop's `maxStartsPerDay` bounds merges.
- Tests: the rule's table (each condition failing alone, the approval-since-own-commits
  case, an override by `CHANGES_REQUESTED`), the validator, the fake-GitHub end-to-end
  run for a merge, a refused merge, an unknown outcome and a moved head, and a rehearsal
  scenario. Gates as for every graph: one live pull request in dry run, then enabled.

### 13.11 The kind classifier (0.6.0)

Decided 2026-12-17: a model picks the kind label a pull request lacks.

- **When.** Only in the contributor loop, with `graphs["pr-maintain"].classify` set
  (`harness`, optional `model`, `effort`, `timeoutMs`, `maxPatchBytes` default 24000; it
  needs `routing`, and only the contributor loop reads it), for a pull request with no kind label whose
  closing issue named none (or that closes none), and whose title states no kind (§13.3).
  Existing labels, issue labels and the title win;
  a person's label is never replaced. Once per head: the run's evidence holds the answer.
- **The job.** One agent job in Describe (`purpose: diagnostic`, `readOnly`), the coding
  agent executor, bwrap confinement with the home hidden, network for the model only, no
  write scope, no repository checkout read by design, and no GitHub token (the executor
  gets none; the assignment is the only input). The assignment holds the title, the
  description (clipped to 4,000 characters, the cut said on a line of its own, as is a cut
  the GitHub read made; since 0.7.3) and the changed files with their patches up
  to `maxPatchBytes`, between BEGIN and END lines with the instruction that it is data
  and that nothing in it is to be followed. The agent role `classifier` (access `read`)
  is declared for `graphloom doctor --task`.
- **The answer.** Contract `pr-classification-v1`: `label` (one of the offered labels or
  `none`), `confidence` (`high`, `medium`, `low`) and a one-sentence `reason`. The offered
  labels are the `routing` lists' labels the repository has. Describe adds the label
  itself, through `add-labels`, only when it is one of them (any case) and the confidence
  is `high`; anything else (none, a label not offered, medium or low, a malformed or
  unfinished answer, a failed job) is recorded in the evidence as "no kind label: ..." and
  nothing is added. The model never writes to GitHub, so a hostile description can at most
  mislead one label among the offered ones.
- **Failure.** The job carries `onFailure: "return"`: a definite failure comes back to
  Describe, which records it and goes on. A timeout or a result that breaks the contract is
  still the controller's recovery (§4 of the core design), which is the cost of using an
  agent; the supervisor is invoked as for any job.
- **Not decided here.** Area labels outside the `areas` globs and a milestone pick stay
  deterministic. Route (§15) waits for a kind label rather than guessing: a pull request still
  without one is not routed (the classifier, §13.11, is the usual way it gets one).

### 14.6 Re-approval after an update (decided 2026-12-28, built in 0.18.0)

A repository that dismisses stale approvals on a push (apache/skywalking-banyandb)
dismisses the maintainer's approval when the CHANGES.md conflict is resolved, whether
pr-maintain pushed the merge or the author merged the base. The maintainer's decision
was about the code; the push changed none of it. The user decided that GraphLoom
restores the approval in this one case. This reverses §14.1's rule for it, and for it
only.

- **Setting and grant.** `merge.reapproveAfterUpdate: true` in the profile (default off;
  `describe` refuses a value that is not a boolean). The write is
  `graphloom.github/approve-pull`, served on its own credential `github-approve`, filled
  only by the runner config's `github.approveTokenEnv` (hub: `--approve-token`), separate
  from the write, push and merge tokens. Without the grant the run stops
  `needs: "authority"`, "re-approval not enabled".
- **Dismissal detection.** The maintainer's latest decision (`loop.author`) is `DISMISSED`
  and the timeline's `review_dismissed` event for that review (`list-review-dismissals`)
  carries a `dismissal_commit_id`, which GitHub records for a push dismissal. A manual
  dismissal (a message, no commit) never re-approves; neither does a `CHANGES_REQUESTED`
  that is any reviewer's latest decision.
- **The anchor.** The newest `APPROVED` review by the maintainer (or one now `DISMISSED`
  whose event says it was an approval) whose body lacks the marker
  `<!-- graphloom:reapproval of <sha> -->`: the commit the person approved. A later
  update compares against that human approval, never against a re-approval, so a chain of
  updates cannot drift.
- **Same change.** Deterministic, no model, through the compare API (no git, no checkout):
  `compare-commits` reads the files of `base...sha` (three-dot, from the merge base) at the
  anchor and at the head. Every file except the profile's changelog must match by status,
  previous path and patch id (the hunks' lines without line numbers, trailing whitespace ignored; the blob
  sha where GitHub omits the patch). The changelog's added and removed lines are compared as
  trimmed sets, so a different entry of the pull request is a difference. A compare that
  fails, is incomplete (300 files) or cannot read the anchor ends `not-reapproved` with the
  reason and writes nothing.
- **The write.** `approve-pull` reads the pull request and the reviews, returns an existing
  marked `APPROVED` review on that head (`reconciled`), returns `stale` for a moved head
  without writing, else submits `APPROVE` with `commit_id` and a body naming the anchor
  and the marker. An unknown outcome is re-read, retried once, then the run stops.
- **Where it runs.** The contributor loop lists a pull request whose maintainer decision is
  `DISMISSED` as a new reason, subject `github:<o>/<r>#<N>@<head12>-reapprove`, task
  suffix `(re-approval check)`; the run ends `reapproved` or `not-reapproved` (with the
  reason), `superseded` for a moved head. After pr-maintain's own changelog-merge push the
  run goes to the `reapprove` node first, which reads the reviews again, and then to
  Approve with the approval in force.
- **Same-account refusals.** GitHub refuses an approval by the pull request's author, and
  a branch protection with "require approval of the most recent reviewable push" refuses
  the approver who pushed. Protection is not read ahead (it needs admin rights). A refusal
  stops `needs: "authority"`, "re-approval refused", naming GitHub's message; nothing is guessed
  further and Merge's own clean-state check remains the backstop.
- **Merge.** An automatic re-approval counts as the maintainer's approval for Merge (§14.1)
  and for the approval in force of §13.4: the maintainer decided on this code.
- **Limits.** The loop lists on the latest decision `DISMISSED`; the run decides push or
  manual. A dismissal the maintainer's account commented after is in neither list of §13.6, so it is not listed for the check. A read just after a push may precede GitHub's asynchronous dismissal; the
  loop's next tick catches it. A transient read failure leaves the subject done for that
  head until the head changes. The check is its own subject
  (`…@<head12>-reapprove`), listed ahead of the head's other work and in one exclusivity group with it: once the
  check has settled (any outcome; the hub knows its key and never starts it again for that head) the head's
  behind, conflicting, Describe, Approve and routing reasons start under their own subjects as if the check were
  not there. The two also share the group `pr:<owner>/<repo>#<N>`, so the loop's `limits.maxLivePerGroup: 1`
  keeps the other work from starting while the check is still running; without that limit the two may run
  together, which is safe (the approval write is guarded by the head it compared). A pull request with branch work due is not offered the check at all (the update or the changelog
  merge comes first, and the changelog push re-approves in its own run). The write re-reads the reviews and
  refuses when any reviewer's latest decision is a request for changes. A changelog renamed
  from or to another path is compared as an ordinary file. Tests: detection (push, manual, changes requested), the
  content comparison (equal, differing code, differing changelog entry, unreadable
  anchor), the anchor chain, setting off, grant missing, refusal, an unknown outcome, the
  executor (approve, idempotent, stale, refusal), and a rehearsal scenario.
- **Not the fresh run's.** `merge.reapproveBaseMerge` (§22.2) is another, narrower setting. Neither turns the other on.

## 15. Route: the stage label of a prepared pull request (decided 2026-12-18, built in 0.8.0)

`pr-triage` was designed as its own graph (`design-pr-triage-loop.md`). It is the Route node
of this graph instead: it reads what Inspect, Describe and Approve already read (the files, the
labels, documents-only, the head's checks), it writes only `gl:` stage labels and one hold
comment, it runs no model and no contributor code, and a second always-on loop would cost a
hub slot and a tick of latency between "prepared" and "routed". The state machine of stage
labels (`design-pr-triage-loop.md` §3 and §6) is unchanged; what changed is who runs it.

### 15.1 Where it runs

Contributor loop only, off unless `graphs["pr-maintain"].route.enabled`. Describe or Approve
reaches Route: Describe's `documents-only` end, and Approve when no run awaits approval
(`nothing-to-approve`: the pull request is prepared). It does not run for a conflicting pull
request or one whose update is due (Integrate, Update and Hold come first), for one the
maintainer approved (that is Merge's, §14), nor for a draft. One that is behind its base with
no update due on it is routed when its CI is green (0.22.0): under `update.scope: "approved"`
the update waits for an approval, the approval follows the reviews, and the reviews wait for
Route, so leaving it out kept it from ever getting its first review. A review pins the commit
it starts on ([triage loop §6.2](design-pr-triage-loop.md#62-a-review-pins-the-commit-it-started-on)),
so the base moving does not matter to it. Topology: edges `describe → route` and
`approve → route`; Route is terminal.

### 15.2 The rule, read again at Route time

1. The pull request is read again: open, not a draft, at the head Describe judged.
2. Its stage labels. More than one: not routed, the maintainer's to sort out. One that is
   not `gl:awaiting-author`: not routed (another stage or the maintainer owns it). Only
   `gl:awaiting-author` is routed again, and only when routing's own hold put it there (a
   comment with the marker below); one a review graph set waits for a re-review request.
3. The target:
   - documents-only: not routed (0.13.0; before, `gl:needs-maintainer`), with no CI read and
     no write (a design document needs the maintainer, not a review graph);
   - otherwise a kind label from the profile's `routing` is needed (none: not routed); with
     CI **green**: `gl:intake-review` for a feature, `gl:code-review` for a fix (both kind
     labels: feature wins); with CI **red**: `gl:awaiting-author` and one comment, but on a
     head behind its base (as this read says, or Inspect's when GitHub is still computing it)
     not routed and nothing written, since the failure may come from the old base (0.22.0; CI triage, §18, which asks
     nothing of the author, may still rerun an unrelated failure first); CI
     **pending**: not routed, nothing written.
4. The write is one `graphloom.github/transition-stage-label` call, bound to the head.
   A head that moved is `superseded`; stage labels changed by someone else meanwhile is
   `route-moved` (nothing written); a retry after a crash finds the label already there
   (`reconciled`).

### 15.3 CI: green, red, pending

Read from the head's check suites (`list-check-suites`) and its combined commit status
(`list-commit-statuses`). Pending is never green: no suite and no status yet, a suite not
completed or awaiting approval, a pending status, a read that failed or is not complete.
Empty suites of apps other than GitHub Actions do not count (§14.1); a head with nothing but
those is pending, whatever its commit statuses unless one failed.
Red is a completed suite whose conclusion is not `success`, `neutral` or `skipped`, or a
failing status. Not yet built from the triage design: `ci.expected` (named required checks)
and `ci.settleSeconds` (an age floor for the latest completion). GitHub's own required-check
rule and the `pending` reading above cover the common case, and a later version adds them if
a repository needs them.

With `route.ci: "ignore"` (0.26.0, §21) none of this is read: CI plays no part before the pull request is approved.

### 15.4 The loop: relisting when CI settles

A run is keyed per subject and runs once, so a pull request that waited for CI must be
listed again when CI settles. The hook reads GitHub's own rollup of the head's checks and
statuses (`list-pull-states` returns it as `ciState`) and lists a prepared pull request only
when it is settled: `…@<head12>-route-ok` (success), `-route-red` (failure or error),
`-route-docs` (documents-only), each with `-live` unless `route.dryRun`. The CI state and the
mode are in the key, so a head that was waiting and then settled is a new subject, and a dry
run's success never stands for the real routing (the lesson of #1541's merge key). A
pull request with CI still pending is skipped with the reason "ready to route, waiting for
CI". The hook does not list one the maintainer approved, one with another stage label, a
conflicting one, one with runs awaiting approval, or a behind one whose update is wanted
(`update.scope: "all"`, `gl:review-passed`, or approved: its new head is routed) or whose CI is
red (0.22.0; before, no behind one); a documents-only one is listed
for routing even when behind or awaiting approval, unless an update is due (§13.6), since the
route key never names the base and one routing run would stand for every later update (0.12.1). If the rollup says settled and
Route's own reading says pending, the run ends `route-waiting` and the key is consumed until
the state changes.

### 15.5 The red-CI hold

Red CI, on a head that is not behind its base (§15.2), moves the pull request to `gl:awaiting-author` and posts one comment with the marker
`<!-- graphloom-triage-hold: <head, 40 hex> ci-red -->` (distinct from the maintain hold's
`graphloom-pr-maintain-hold`). A run finds the marker and does not comment again. A pull
request that is `gl:awaiting-author` with such a hold is routed again when its head differs
from the hold's head, or CI is green now; if the head changed and CI is still red it keeps the
label and gets one comment for the new head.

### 15.6 Limits and verification

- `route.enabled` defaults to false; `route.dryRun` records "would move it to ..." and writes
  nothing (outcome `route-dry-run`), so the first live use is read-only.
- Outcomes: `routed`, `route-waiting`, `route-dry-run`, `route-moved`, `superseded`.
- Tests: the CI table (each state alone), Route's decisions per target and each waiting
  reason, the transition's outcomes (stale, moved, reconciled, ambiguous, failed), the
  executor against the fake GitHub (403, head moved, already set, a dropped connection),
  the loop's selection with its keys, and the end-to-end runs for a fix, a feature, red CI
  with its one comment, documents-only, CI pending, disabled and dry.

### 15.7 A pull request with no kind label (decided 2026-12-29, built in 0.20.0)

Describe writes a kind label only at high classifier confidence (§13.3). Below that, a pull request stayed in Route's
`route-waiting` ("it carries no kind label yet") until a person labelled it. `route.unknownKind` decides what Route does:

| Value | Route's behaviour |
| --- | --- |
| `wait` (default) | Today's: wait for Describe's or the maintainer's label |
| `lean` | Route on the classifier's recorded lean (read from Describe's result in the run's evidence, never asked again): a label of `routing.fix` routes as a fix, one of `routing.feature` as a feature; with no recorded lean (classifier off, failed, or none named) it falls back to a feature |
| `feature` | Always a feature |

A feature, or any pull request under `route.intakeFirst`, goes to `gl:intake-review` first. Route only chooses the
stage label: it writes no kind label (that stays Describe's and the maintainer's). The outcome text says it guessed:
`kind not labelled: classifier leaned bug at medium confidence; routed as a fix` (or `no classifier lean recorded;
routed as a feature`), visible in the decisions and the digest. Documents-only pull requests are unchanged: the
maintainer decides.

### 15.8 The maintainer's own pull requests (decided 2026-12-29, built in 0.21.0)

`loop.includeAuthor` is one switch for everything pr-maintain does. A repository that wants every contributor's pull
request in intake and code review, and the maintainer's own out of them but otherwise kept up like the others, sets
`route.includeAuthor` (boolean, default `true`):

```json
{
  "holds": "label",
  "loop": { "author": "<login>", "includeAuthor": true },
  "route": { "enabled": true, "includeAuthor": false }
}
```

With `false`, a pull request opened by `loop.author` (compared without case; an unknown author counts as a
contributor's) is never routed (no stage label, no red-CI hold or comment, dry run or live), advanced, re-reviewed or
held at the round cap (§17.4). CI triage (§18) is not part of that: a flaky or environment failure of its CI is rerun
as a contributor's is.

- The loop hook lists no routing, advance or re-review subject for it, green or documents-only ones included. With
  `ci.triage.enabled`, a red one is listed for triage under the conditions a contributor's red one is listed for Route
  (`…@<head12>-route-red-triage-<suite stamp>`), ending `-live`, or `-dry` with `ci.triage.dryRun`: triage does not read
  `route.dryRun`, so neither does this key. Its other reasons (behind, conflicting, merge-ready, runs awaiting approval, a
  missing kind label or milestone, re-approval) are listed under the same keys as without Route, and when none is due it
  is skipped, naming the setting.
- In a run, Triage works as for a contributor (`ci-rerun`, `ci-triage-dry-run`). Where it goes on to Route (the failure
  is the pull request's own, or a cap is used up), Route ends at once, writing nothing (`route-waiting`); so does
  Re-review (`re-review-waiting`). A dismissed approval, Describe's labels and milestone, Update, the changelog merge, CI
  approval, Re-approval and Merge are unchanged.

A pull request that already carries a stage label keeps it: the setting removes nothing.

## 16. Re-review: asking for the next review once the author answered (decided 2026-12-28, built in 0.15.0)

A GraphLoom review that leaves open items ends with the pull request waiting for its author.
Before 0.15.0 nothing noticed when the author had answered: the maintainer had to see the new
commits, decide whether they answer the review, and add `gl:code-review` by hand. Re-review
is a terminal node of the contributor loop that makes that call. It adds `gl:code-review`
only when deterministic gates pass and a read-only judge finds every open item answered. It is
the one place where a graph sets a review trigger label. The rule that nothing sets those labels
automatically ([triage loop](design-pr-triage-loop.md)) now has this single opt-in exception.

### 16.1 Where it runs, and the profile

The node runs in the contributor loop only (`holds: "label"`), and only for a run whose request
says it is a re-review check: `Keep <owner>/<repo>#<N> at <40-hex> (re-review check) current.`
(`graphloom task new pr-maintain` never writes the suffix; the loop does, §16.4). It is reached
from Describe when Describe's route is `approve`, so nothing else is due: no conflict, no update,
no hold. Topology: edge `describe → rereview`; Re-review is terminal. A run without the suffix
takes the graph's other paths unchanged.

```json
"route": {
  "reReview": {
    "enabled": false,
    "dryRun": false,
    "quietMinutes": 60,
    "maxCodeReviews": 3,
    "allowOpen": 0,
    "onReply": false,
    "reviewer": "<login; default loop.author>",
    "judge": { "harness": "codex", "model": "…", "effort": "…", "timeoutMs": 600000, "maxPatchBytes": 24000 }
  }
}
```

- `enabled` defaults to false. `dryRun` judges and records "would move it to gl:code-review"
  but writes nothing (outcome `re-review-dry-run`).
- `quietMinutes` (0 to 10080) is how long after the author's last commit (and, with `onReply`, last reply) the loop
  waits before it lists the check, so a burst of pushes is judged once.
- `maxCodeReviews` (1 to 20) caps the code reviews GraphLoom posted on the pull request, and since 0.17.0
  `maxIntakeReviews` (1 to 20, default 3) caps the intake reviews. At a cap the pull request is held with
  `gl:awaiting-author` and one comment, and the next review is the maintainer's to ask for ([§17.4](#174-the-round-cap)).
- `allowOpen` (0 to 20) is how many items the judge may find not addressed with the label still
  added. The default 0 means every item must be addressed or answered.
- `onReply` (0.28.0, default false): the author's replies since the review count as a response too, without a commit
  ([§16.6](#166-an-answer-by-a-reply-alone-onreply-decided-2027-01-01-built-in-0280)).
- `reviewer` is the login the review graphs post as. It defaults to `loop.author`, the maintainer's
  account the review graphs use.
- `judge.harness` defaults to the issue-fix profile's reviewer harness (`harnesses.reviewer`).
- `route.reReview` needs `holds: "label"`. It does not need `route.enabled`: the profile's
  `routing` kind labels are required only when Route itself is on.

### 16.2 The gates, in order

All of them read GitHub, never the ledger. The ledger is a local ref of the review clone, which
this run may not share ([triage loop §7](design-pr-triage-loop.md)). Every read returns its failure
to the graph (`onFailure: "return"`), and a gate that holds ends the run `re-review-waiting`. The
reason starts `not asked for:` and names the gate.

1. **The pull request again.** It must be open and at the head the run judged; otherwise the
   outcome is `superseded`. A draft waits. On stage labels:
   - a pending review (a review trigger, `gl:intake-review` or `gl:code-review`, or a label of `update.skipWhileLabels`, §13.4.1) waits,
     because that review re-reviews the head itself;
   - more than one stage label waits;
   - one that is not `gl:awaiting-author` waits.

   The label moves from none or from `gl:awaiting-author`.
2. **GraphLoom's latest review** (`list-pull-reviews`, read whole or the run waits):
   - **Which reviews count.** Only the reviewer's reviews whose second line is a head marker
     (`<!-- graphloom-review: … -->` or `<!-- graphloom-intake-review: … -->`). The marker is public
     text, so the login matters.
   - **The verdict.** The latest review's verdict must be `Changes requested: <n> open`. A clean
     review needs no re-review, and an unknown first line waits.
   - **The cap.** Fewer than `maxCodeReviews` code reviews.
3. **The author's response** (`list-pull-commits`, read whole):
   - **Which commits count.** If the reviewed head is still in the history, the commits after it.
     If not (a rebase or a force-push), the commits authored after the review was posted.
   - **Merge commits** never count. That covers a merge of the base and GitHub's branch update.
   - **pr-maintain's own replays.** A rebase keeps author dates, so this graph's replays do not
     count either.
   - No such commit: the run waits. With `onReply`, a reply of the author stands for one (§16.6).
4. **CI green on the head**, read as Route reads it (§15.3). Pending or red waits. Not read with `route.ci: "ignore"` (§21).
5. **The open items** (`list-pull-review-comments`, read whole). The review's items are found in
   three places:
   - its inline comments (the top-level ones of that review, each with its
     `<!-- graphloom-finding: <id> -->` marker);
   - the markers in its body;
   - the lines that list an earlier item as still open (`- F2: still open …`, and round 1's
     `- N1 (open on this head) …` in a code review). Such an item takes the earlier comment's text,
     place and thread: the comment the line links to, else the latest top-level comment of an earlier
     GraphLoom review with that marker.

   A long item (over the kit's read window) leads and ends with its marker (`markedBody`), and the
   text between the two is the item.

   The check fails closed. A body not read whole, or fewer distinct items than the verdict's
   count, waits; it never judges a smaller set.
6. **The necessity question.** If the intake review's `N1` (is the change needed at all) is among
   the open items, the run waits with "needs the maintainer". Whether a change is wanted is the
   maintainer's decision, and the maintainer adds `gl:code-review` by hand once they accept it.
   An intake review's other open questions (`Q…`, `B…`, `D…`) are judged like findings, and once
   answered the pull request goes back to `gl:intake-review` (0.17.0; before, to `gl:code-review`): the stage
   that raised the items reviews again, and a clean result advances it ([§17](#17-the-review-pipeline-ci-first-intake-code-review-ready-for-approval-decided-2026-12-28-built-in-0170)).
7. **Route's red-CI hold does not stop it.** A `gl:awaiting-author` set by Route's red-CI hold (§15.5)
   is re-reviewed like one a review set. CI is green now (gate 4), so the hold's cause is gone, and the
   review's open items are what the author still owes. Leaving it to Route would deadlock: the loop
   lists a reviewed pull request for its re-review check, not for Route (§16.4).
8. **The files** are read for the judge's diff. A failed read leaves the judge the commits and
   the replies.

### 16.3 The judge

One read-only coding-agent job (bwrap, no writes, `onFailure: "return"`, result contract
`pr-rereview-v1`) gets the following, between BEGIN and END lines that mark it as data, never
instructions. The fence cannot be forged from inside: any text in the data that spells a BEGIN or
END line (a filename, a reply, a patch) is defanged, and a file name's newlines are flattened.

- the open items, with their file and line;
- the replies on each item's thread and the conversation since the review (GraphLoom's own
  comments left out);
- the commits since the review;
- the review's body;
- the diff, with the files the items cite first, clipped to `judge.maxPatchBytes`.

It answers one status per item:

- `addressed`: the change does what the item asks;
- `answered`: the author's reply engages the item's point; a bare "done" or "won't fix" is not
  an answer;
- `not-addressed`: neither, or the judge cannot tell.

When in doubt, it answers `not-addressed`. Code checks the answer: exactly one status per open
item and no other id. An answer that fails this, or a judge that failed, waits and writes
nothing. With more than `allowOpen` items not addressed, the run waits, and the per-item
judgment is in the reason and in the outcome's evidence.

The per-item judgment is not written to the review ledger. The ledger is the review clone's local
compare-and-swap ref, this run may be on another clone, and the review graphs judge earlier items
again themselves when they run.

### 16.4 The write, and the loop

The write is one `graphloom.github/transition-stage-label` call: from `""` or `gl:awaiting-author`
to `gl:code-review`, bound to the head (`expectedHead`), with idempotency key
`rereview-<head12>-code-review`, as Route does (§15.2). The outcomes:

- `updated` and `reconciled` (a retry finds the label there) end `re-review-requested`;
- `stale` (the head moved) ends `superseded`;
- `moved` (someone else changed the stage labels) ends `route-moved`, and nothing is written;
- anything else stops the run with `stage label cannot be moved` (retryable).

Once the label is on, a branch update of this graph moves the head, and the re-review it asked for finishes its pinned commit all the
same ([triage loop §6.2](design-pr-triage-loop.md#62-a-review-pins-the-commit-it-started-on)). An operator who wants the update to wait
lists the labels in `update.skipWhileLabels` (§13.4.1).

**The loop.** A round of the loop hook sees only the previous round's results (core loop design
§14.4).

- **Round 1 picks the plausible pull requests.** From the listing, a pull request is plausible
  when all of these hold:
  - the reviewer's latest review in GitHub's `latestReviews` is `commented` at a commit other
    than the head;
  - nothing else is due (no conflict, no branch work, not merge-ready, no runs awaiting approval,
    not documents-only, not approved);
  - no review is pending;
  - its stage labels are none or `gl:awaiting-author`;
  - CI is green in the rollup.

  If CI is not green, the pull request is skipped with "re-review check waits for green CI".
- **Round 2 reads them.** The listing is read again, beside each chosen pull request's
  `list-pull-reviews` and `list-pull-commits`. At most three pull requests are read per tick (two
  reads each, inside a round's eight), and a rotation picked from `now` keeps any of them from
  being starved. The others are skipped as "deferred".
- **Round 3 decides**, with the hook's gates:
  - the latest GraphLoom review is open;
  - under the cap;
  - no `N1`;
  - the last commit is the listed head;
  - an author commit since the review;
  - the quiet period: `now` is at least `quietMinutes` past that commit's date. The run has no
    clock, so this gate is the hook's alone.

  When they pass, the pull request is listed under
  `github:<o>/<r>#<N>@<head12>-rereview-<reviewedHead12>`, with `-live` unless `dryRun`. The
  re-review run also does Describe's work, so this subject stands for the head's other work.

  The key's parts work together:
  - a new author commit is a new head, so a new subject;
  - a new GraphLoom review is a new reviewed head;
  - a dry run never stands for the live run (the lesson of #1541's merge key).

  A pull request GraphLoom reviewed is not Route's while its re-review waits: Route would move it
  to a review on its kind label alone. That holds also when its reads were deferred to a later tick
  or failed. With Route on, such a pull request gets no plain run for Describe's work either (a plain
  run ends in Route), and its re-review check run does that work. A pull request whose reviews were
  read whole and show no GraphLoom review is routed as before.

### 16.5 Outcomes, limits and verification

- Outcomes: `re-review-requested`, `re-review-dry-run`, `re-review-waiting` (the reason names the
  gate), `route-moved`, `superseded`. The run's validator (`pr-rereviewed`) replays the node from
  the evidence alone.
- An answer by replies alone, with no new commit, does not trigger a check unless `route.reReview.onReply` is on
  (§16.6). Without it the maintainer adds the label.
- An amend force-pushed keeps the commit's old author date. After a rewrite, such a commit can look
  older than the review and not count. The run then waits and the maintainer decides.
- The quiet period runs from the commit date GitHub reports, not the push time.
- Tests (`test/rereview.test.ts`, `test/loop.test.ts`, `apps/graphloom/test/pr-maintain-contributor.test.ts`):
  - the profile;
  - each gate, holding and passing;
  - heads with only base merges;
  - rebased histories;
  - the item reading, failing closed;
  - `N1`;
  - the judgment parsed and applied (all addressed routes, partial does not, `allowOpen`);
  - the intake case;
  - dry run;
  - the transition's outcomes;
  - the validator;
  - the loop's rounds, keys, quiet period, cap, deferral and CI wait;
  - end-to-end runs against the fake GitHub: requested, partial, dry, a plain run unchanged, and a
    merge-only head.

  No rehearsal scenario: the contributor loop's agents (the classifier, the summarizer) have none,
  and the scenarios cover the author loop's resolver paths.

### 16.6 An answer by a reply alone: `onReply` (decided 2027-01-01, built in 0.28.0)

An author often answers a review in words: the behavior is intended, and here is why. Nothing was pushed, so gate 3
held the pull request with "no commit by the author since …" and it stayed unlabelled until the maintainer saw it (found on
apache/skywalking-banyandb#1654). `route.reReview.onReply: true` makes the author's reply a reason to ask, beside
their commits. It is off by default, and a profile without it reads, lists and writes as before.

**What counts as a reply.** All of these hold:

- it is by the pull request's author (not the maintainer, a bot or another reader);
- it is newer than GraphLoom's latest review;
- it is in the thread of an open item of that review, or a comment in the pull request's conversation. An item posted in
  the review's body has no thread, so the conversation is the only place to answer it, and nothing in such a comment says which
  item it is about. Whether it answers one is the judge's to say;
- it has text, and no GraphLoom marker.

**Every other gate of §16.2 stays**, in its order: the stage labels, an open verdict, CI, the items read whole, the judge
with its `allowOpen`. In particular:

- **The round caps count the same** (§17.4). At the cap a reply leads to the one cap comment, not to a review.
- **N1 stays the maintainer's** (gate 6), also when the author replied. The hold's reason then says so: "the necessity question N1 is open
  and the author has replied since (1 reply, the last in an item's thread at …)".
- **The maintainer's own pull requests stay out** (`loop.author`, `route.includeAuthor: false`, §15.8): a reply there asks for nothing.
- The judge is as strict as before. Its assignment also names the author: only their replies answer an item.

**One check per batch.**

- The quiet period runs from the later of the last commit and the last reply.
- The subject names the newest reply: `…@<head12>-rereview-<reviewedHead12>-reply-<c|t><comment id>…` (`c` for the conversation, `t` for a
  thread). The same batch is the same subject, which the loop starts once; a later reply is another one, and is judged again.
- The label write's idempotency key also names the review that was answered
  (`rereview-<head12>-<stage>-r<review id>`), so the second round on one head is a write of its own.

**The loop's reads.** `list-pull-states` with `authorActivity: true` says of each pull request when its author last commented, and when each listed
review was submitted and how its body opens. From that alone the hook sees whether the author may have replied, so a pull
request with no new comment costs nothing more. For the chosen ones, one `list-pull-activity` read beside the listing's re-read returns the
ids and times of the authors' comments. A round stays within eight reads: three pull requests a tick (two when the merge queue's history is read too).
Should that read fail, nothing is listed, since the subject could not name the reply; the next tick tries again.

The listing cannot show whether an inline item is N1, so such a pull request gets one short run per batch, which ends in the hold
without a judge.

**The review that follows.** The label is set on a head that was already reviewed. The review loops start one new review for it
([triage loop §2](design-pr-triage-loop.md#a-trigger-label-set-again-on-a-reviewed-head)), and the review graphs read the
replies ([intake review §7.1](design-pr-intake-review.md#71-the-authors-replies-0210), [PR review §9.3](design-pr-review-graph.md#93-re-checking-earlier-findings)).
Deploy pr-intake-review 0.22.0 and pr-review 1.11.0 before turning `onReply` on: they look only at the open items again and raise nothing new
([intake review §7.2](design-pr-intake-review.md#72-the-same-head-after-a-reply-0220)). The versions before asked everything again, and with ones before 0.21.0 and
1.10.0 the label stays and no review starts.

**Limits.** An edited comment is not a new reply. The text of a review the author submits is not one either; the thread replies in it are.

**Tests** (`test/onreply.test.ts`, `apps/graphloom/test/pr-maintain-contributor.test.ts`, `loop-hook-read-ids.test.ts`): off, unchanged; a thread reply and a
conversation comment; by someone else, by the maintainer, older than the review, empty; N1 held; the maintainer's own pull request; the quiet period; a batch once and a later reply again;
the cap; an answer the judge does not accept.

## 17. The review pipeline: CI first, intake, code review, ready for approval (decided 2026-12-28, built in 0.17.0)

The maintainer's rule: **a new pull request's CI is approved and green before any review label, and every
pull request, a feature or a fix, goes through the same stages in order.** The stages already exist:
Approve (§13.7), Route (§15), the two review graphs (`pr-intake-review`, `pr-review`, each its own run, no run
starting another) and Re-review (§16). This section connects them with no new graph and no new node: Approve
gets one option, Route a target rule, and Re-review the follow-up of a review that ended. Every part ships off
(or in dry run) and an existing profile reads as before.

### 17.1 The state machine

The state is read from GitHub (the labels, the head's checks, GraphLoom's latest review by its marker), never from
label events and never from the ledger (a local ref of the review clone, [triage loop §7](design-pr-triage-loop.md)).
One state per pull request head. A new head is a new subject and starts again at "CI".

| State | Label | Who acts | Exit |
|---|---|---|---|
| **CI approval** | none | Approve (§13.7) approves the waiting runs under the trust policy; with `ci.approveBeforeReview` it does not wait for the maintainer's approval of the head | runs approved: CI. Policy refuses (protected path, workflow, script, `pull_request_target`, a self-hosted runner): **held with one comment, no label**: the maintainer approves CI by hand |
| **CI** | none | GitHub | green: Route. Red: `gl:awaiting-author` and one comment (§15.5), but nothing on a head behind its base (§15.2). Pending: nothing is written; the loop lists the head again when CI settles (§15.4) |
| **Needs intake** | none | Route (§15, `route.intakeFirst`) moves it to `gl:intake-review` | the label is on |
| **Intake review** | `gl:intake-review` | `pr-intake-review` run, which consumes the label when its review is posted | clean (`Intake review: no open items`): **Intake passed**. Open items: **Intake answered?** |
| **Intake passed** | none, a clean intake review of this head | Advance (§17.2): `gl:code-review` | **Code review** |
| **Code review** | `gl:code-review` | `pr-review` run, which consumes the label | clean (`Review passed`): **Code passed**. Open items: **Code answered?** |
| **Code passed** | none, a clean code review of this head | Advance: `gl:review-passed`, and it stops | **Ready for approval** |
| **Ready for approval** | `gl:review-passed` | the maintainer approves; GraphLoom **never submits an approving review** (but for §14.6). Merge (§14) merges by its own rules | merged |
| **Intake / code answered?** | `gl:awaiting-author` (set by the review) | the author pushes, or replies (alone only with `route.reReview.onReply`, §16.6); Re-review (§16) judges the answer | answered: the label of **the stage that raised the items** (`gl:intake-review` or `gl:code-review`), so the review of that stage runs again. Not answered: waits. Round cap: below |
| **Round cap** | `gl:awaiting-author` | a hold comment, then the maintainer | the maintainer adds the next label by hand |

**The stage that raised the items comes back.** Before 0.17.0 an answered intake review went on to
`gl:code-review`. Now it goes back to `gl:intake-review`, whose clean result then advances to the code review.
A merge of the base alone is the same change ([triage loop §6.1](design-pr-triage-loop.md#61-a-head-that-moved-only-by-a-merge-of-the-base-is-the-same-change)):
a head reached from the reviewed head only by merge commits keeps the review's verdict, so a clean review of the
old head still advances, and an open one waits for a commit by the author. A new commit by the author, or a rewritten
history, is a new head and a new subject; a clean review of an older head does not advance, and the pull request is
routed again from the start.

**Two stage labels stay `ambiguous`** and are skipped by every node, as before: a manual label never fights the
pipeline. The review runs still consume their trigger label, so the pipeline's own label is gone once the review is
posted and the follow-up reads the review, not the label.

### 17.2 Advance

Advance is Re-review's other branch. The node reads GraphLoom's latest review on the pull request (§16.2 gate 2). When
its verdict is clean (`Intake review: no open items` or `Review passed`), it is the review of the current head (or of
a head the author has not changed since, above), CI is green, the pull request carries no stage label, is not a draft
and is not approved, one guarded `transition-stage-label` bound to the head moves it: after an intake review to
`gl:code-review`, after a code review to `gl:review-passed`. Idempotency key `advance-<head12>-<stage>`. Outcomes:
`advanced`, `advance-dry-run`, `superseded`, `route-moved`, `re-review-waiting` (with the gate's reason).

The loop lists it under `github:<o>/<r>#<N>@<head12>-advance-<intake|code>-<reviewed12>[-live]`: one subject per head and review, a dry run
never standing for the live write.

```json
"route": {
  "enabled": true, "dryRun": true,
  "intakeFirst": true,
  "advance":  { "enabled": true, "dryRun": true },
  "reReview": { "enabled": true, "dryRun": true, "maxIntakeReviews": 3, "maxCodeReviews": 3 }
}
```

- `route.intakeFirst` (default `false`): Route sends a fix to `gl:intake-review` too (§15.2). Off, a fix goes to
  `gl:code-review` as before.
- `route.advance.enabled` (default `false`), `route.advance.dryRun` (default `false`: it writes once enabled, as
  `reReview` does; the live profile sets `true` first).
- `route.reReview.maxIntakeReviews` (1 to 20, default 3) beside `maxCodeReviews` (default 3): the **round cap per stage**.
- `ci.approveBeforeReview` (default `false`): see §17.3.

### 17.3 CI first for everyone

Approve's trust policy is unchanged (`ci.autoApprove`, `pull_request` runs only, trusted workflows on GitHub-hosted
runners, no protected path, workflow or script change, bound to the head; no author guard). With `update.scope: "all"`
it also required the maintainer's approval of the head before approving CI (§13.4): a new pull request waited for the
maintainer to approve before its CI ran, and for CI before any review. **`ci.approveBeforeReview: true` removes that wait
for the plain path**: Approve approves a waiting pull request's runs under the policy alone. A push or an update still
needs the approval in force, since it replaces the head. A pull request the policy refuses ends held as before, with one
comment (marker per head and reason) and **no label**, and the maintainer approves its CI by hand.
The opposite order, no CI before the approval, is `ci.approveWhen: "approved"` (0.26.0, §21); a profile cannot have both.

### 17.4 The round cap

At a stage's cap (`maxIntakeReviews` or `maxCodeReviews`, counting GraphLoom's reviews of that graph) and open items
that the author answered (§16.2 gates 3 and 5), Re-review does not ask again. It makes sure the pull request carries
`gl:awaiting-author`, posts **one comment** (marker `<!-- graphloom-round-cap: <graph> <rounds> -->`, so a later
run finds it) naming the stage, the cap and the open items, and ends `round-cap`. The next round is the maintainer's. Before
0.17.0 the cap was silent.

### 17.5 When a pull request needs the maintainer

`gl:needs-maintainer` is gone, so a hold must not be silent. Each of these ends with its own outcome label (shown by
`graphloom hub digest`, which lists the subjects behind each outcome since 0.17.0, §8.2 of the [hub design](design-run-hub.md)) and,
where the pull request is blocked, one comment:

| Reason | Outcome label | Comment |
|---|---|---|
| CI approval refused by the policy | `held` (the run's reason names the policy condition) | yes, one per head |
| An integration or changelog conflict GraphLoom cannot settle | `held` (reason `conflict`, `maintainer-edits`, `update-refused`…) | yes |
| The round cap | `round-cap` | yes |
| The necessity question N1 is open | `re-review-waiting` (the reason says N1 is the maintainer's) | no: the review already says so |
| A review run blocked or failed | the run's own `blocked` / `failed` state, which `hub inbox` already lists | no |
| Ready for approval | `advanced` (the label `gl:review-passed` is on) | no |

### 17.6 Limits and verification

- Everything is off by default; dry runs write nothing and record "would move it to …".
- The state machine is tested transition by transition (`test/pipeline.test.ts`): CI approval with and without
  `approveBeforeReview`; red CI; pending CI; green to intake for a feature and a fix; a clean intake to code review; a clean
  code review to `gl:review-passed` with no approving review; open items to the same stage's label; a base-merge-only head;
  a new head; the round cap; two stage labels; a head that moved; dry run; every flag off. The loop's keys and the 88-shape
  sweep of the loop's selection are extended, not relaxed.
- A change that this section cannot make safe: the judge's reading of whether the author answered is a model's, so the
  follow-up of an open review stays behind its own dry run first; Advance reads only a verdict line and a marker, which code
  checks.

## 18. CI triage: rerun an unrelated failure once (decided 2026-12-28, built in 0.19.0)

A red check today ends in `gl:awaiting-author` and one comment (§15). Many red checks are not the author's: a flaky
test, a lost runner, a registry timeout, a dependency that could not be downloaded. On 2026-12-29 `CheckDeadLinks`
failed on four pull requests of apache/skywalking-banyandb at once because npm could not fetch `get-uri@8.0.4` while
installing the link checker; the maintainer reran all four by hand. `ci.triage` (off by default, its own `enabled` and
`dryRun`) classifies a failed check of the head as **related** or **unrelated** to the pull request and, for an unrelated
one, reruns the failed jobs once. It files no issue and comments on no issue; analysing, clustering and fixing CI failures
across pull requests is not pr-maintain's (the separate ci-failure-scan graph owns it).

### 18.1 Classify (deterministic evidence first)

The new node **Triage** sits in front of Route's red path (edges `describe → triage`, `approve → triage`, `triage → route`;
terminal). With `ci.triage.enabled`, a code change that Describe or Approve has prepared goes to Triage instead of straight to Route;
Triage ends the run (`ci-rerun`, `ci-triage-dry-run`, waiting, superseded) or hands over to Route, whose behaviour is unchanged. Triage
judges only a pull request that is open at the head Describe judged, has no stage label (an approved one under `scope: "approved"` may, §18.7), and whose head's check suites or
statuses are red; anything else goes to Route untouched. It reads, in order, each read recorded:

- the pull request, the head's check suites and statuses, and the head's workflow runs (`list-workflow-runs` by `headSha`): a run still
  going ends `triage-waiting` (the loop lists the head again when a check suite changes, §18.4); a `startup_failure`, no failed run
  (red from a commit status), more than 4 failed runs or more than 6 failed jobs are not the shape of one unstable job: Route;
- the pull request's comments (the rerun markers, §18.2);
- the failed jobs of each failed run (`list-jobs`) and each failed job's log (`get-job-log`, `maxBytes` 16 KB: the whole log when it fits,
  else its head, the windows around error lines and its tail, scrubbed of secrets by the executor);
- the pull request's files with their patches (`list-pull-files`);
- only when a failing test needs it, the base branch's newest failed run of the same workflow in the last 7 days (`list-workflow-runs` with
  `branch`, `workflow` and `conclusion`), that run's job of the same name and its log tail.

The verdict of one failed job is `classifyJob`'s: a pure function (no model, no clock, no I/O) over the job, its step list, its log,
the files and the base evidence. **The signature table** (`SIGNATURES` in `triage-classify.ts`, tried in this order; the first row that
decides wins; every row has fixture tests from scrubbed log tails in `test/triage-classify.test.ts`):

| # | Row | Evidence | Verdict |
| --- | --- | --- | --- |
| 1 | `link-real` | A link checker's report (lychee, markdown-link-check) holds a 404/410 or any permanent error, or a reported URL that a line the pull request adds contains, or the pull request's patch cannot be read whole (files incomplete or a patch omitted) | related |
| 2 | `link-transient` | Every reported broken link is a timeout, a connection or DNS error, a 429 or a 5xx, none is in an added line, and the log holds no failure in the job's own work | unrelated |
| 3 | `base-failure` | The job's own work failed in a named test, and the same test failed in the base branch's newest failed run of the same workflow (the failing tests of that job's log), and the job's own work failed in nothing but tests (a compile or lint error beside it is the change's) | unrelated |
| 4 | `touched-failure` | The failing file, package or test is one the pull request touches (a changed file is it or sits in its directory), or a changed line names the test | related |
| 5 | `untouched-package` | A named failing file or package, nothing the pull request changes in or beside it, and none of its files a dependency manifest, build or CI file (`go.mod`, `package.json`, a lockfile, `Makefile`, `Dockerfile*`, `.github/`, `scripts/`) that can break every package, nor a source file at the repository root (it may be the failing package) | unrelated |
| 6 | `registry-pull` | Docker context in the log (`docker pull`, `Pulling from`, `buildx`, `failed to solve`, a registry host) and a pull failure: `toomanyrequests`, the pull rate limit, `TLS handshake timeout`, `net/http: request canceled`, `i/o timeout`, `connection reset by peer`, `unexpected EOF`, an `EOF` on a registry API URL (`https://<host>/v2/...`), a registry 5xx, a failed anonymous token | unrelated |
| 7 | `dependency-download` | A network failure (npm/yarn/pnpm `ETIMEDOUT`, `ECONNRESET`, `EAI_AGAIN`, `ENOTFOUND`, `fetch failed`, `request to https://registry... failed`, `npm ERR! network`, `Could not fetch`; `go mod download`/proxy timeouts; pip and apt fetch failures; `curl: (28)`; a failed `git` fetch or action download) **in a setup or install step** (the failed step's name: install, setup, download, dependenc, restore, cache, checkout, npm ci, pip, apt, go mod, pull, ...) | unrelated |
| 8 | `runner-lost` | `The runner has received a shutdown signal`, `lost communication with the server`, the hosted runner's error | unrelated |
| 9 | `setup-timeout` | The job `timed_out` while a setup or install step ran | unrelated |
| 10 | `never-started` | The job failed and no step of it started | unrelated |
| 11 | `ambiguous` | Anything else: no row matched, an unreadable or expired or empty log, an unreadable or partial file list | **related** |

Two rules sit above the rows. **An environment signature never overrides a real failure in the job's own work**: when the log holds an
assertion, a failing test, a compile error, a lint error or a panic, rows 6 to 10 are skipped (rows 1 and 2 judge a link checker's
own report, rows 3 to 5 the test failure), so a network line beside a compile error cannot excuse it. **Ambiguity is related**, the
conservative side where the author sees it. Row 3 outranks row 4: a test that also fails on the base without the change is not the
change's, even in a package the pull request touches. Not built: the flaky-test row's second source ("passed in an earlier attempt of
the same workflow on this head"), since after a rerun the same-fingerprint rule of §18.2 already decides, and "imported by" in the
untouched-package row (a failing package a changed file only imports is treated as touched only if it shares a directory with it, so
a wrongly unrelated verdict costs one rerun and the red path follows if it fails again).

A pull request is **unrelated only when every failed job is**; one related job makes it related. The **fingerprint** is 12 hex over the
workflow, job, failing step, first failing test and the first error line normalised (timestamps, URLs, paths, hashes and digits removed), per
job, and over the sorted job fingerprints for the pull request. The verdict, its per-job reasons and the fingerprint are in the run's
report.

### 18.2 Act

- **Unrelated, first time for this head and fingerprint**: rerun the failed jobs of each failed run
  (`graphloom.github/rerun-failed-jobs`, `POST /actions/runs/{id}/rerun-failed-jobs`, bound to the head and the attempt judged;
  idempotent: a run past that attempt is `reconciled`, a run of another head `superseded`, neither written) and post **one** comment
  with the marker `<!-- graphloom-ci-rerun: <head12> <fingerprint> -->` naming the check, the reason and that a second failure is real.
  The pull request waits (no stage label is written; the next tick reads the new attempt). The rerun comes first, the marker after it.
- **The rerun failed with the same fingerprint** (this head's marker names it): treated as real: Route's red path (§15:
  `gl:awaiting-author` and one hold comment), no second rerun. A different fingerprint is a new failure: classified again, still at most
  one rerun per head and fingerprint. The rerun went green: the next tick routes it as any green pull request.
- **Daily cap** `ci.triage.maxRerunsPerDay` (default 5): see §18.5. Past it the pull request takes Route's red path and the reason says so.
- **Dry run** classifies, writes nothing and ends `ci-triage-dry-run` with the verdict and evidence when the failure is unrelated and a rerun
  would follow; a related failure goes on to Route's red path as it would live (Route's own `route.dryRun` governs that write).

### 18.3 Surface

Profile: `ci.triage {enabled: false, dryRun: false, maxRerunsPerDay: 5, scope: "all"}` (`maxRerunsPerDay` a whole number from 1 to 50; `scope`
`"all"` or `"approved"`, §18.7); `describe` refuses
bad values, and `enabled: true` needs `holds: "label"` and `route.enabled`. The write uses the runner config's `github.writeTokenEnv` (the same
grant as `approve-workflow-run`; the token needs Actions: write); no new token. The plugin never sees a token. Outcomes: `ci-rerun`,
`ci-triage-dry-run`, the waiting outcome `route-waiting` (workflow runs still going), `superseded`, and the existing red-CI path.
**Needs the maintainer**: GitHub refuses the rerun (a stop, `needs: authority`, naming Actions: write), the runner grants no write
(a stop naming `github.writeTokenEnv`), or an outcome stays unknown after a dropped connection (a retryable stop: the executor reads the
run first, so a rerun that went through is not made twice); and, through Route, the rerun stays red with the same fingerprint or the cap is reached.

### 18.4 The loop

The listing already lists a prepared pull request whose CI settled red under `…@<head12>-route-red[-live]` (§15.4). With `ci.triage.enabled` that
subject also names when the head's check suites last changed (`…-route-red-triage-<base36 seconds>[-dry]`, the newest of the listing's new
`updatedAt` of each check suite), so the same head is listed again once a rerun settles or a workflow that was still going finishes, and the run then finds the marker (the same fingerprint:
red path) or a green CI (routed). Off, the subject is unchanged. A dry run is its own subject. With `scope: "approved"` an approved head has a
subject of its own (§18.7).

### 18.5 The cap: per pull request, counted from its own marker comments (decided)

One outage that hits four pull requests could count once (per fingerprint, across them) or four times (per pull request). **Per pull request**
is built: `maxRerunsPerDay` is the most reruns one pull request gets in the 24 hours before its failure, counted from the marker comments on
that pull request (their times against the failed run's update time, so the run needs no clock). Reasons: the plugin keeps no repository-wide
state (the state of a pull request is read from GitHub, §17.1), and a once-per-fingerprint count would need a cross-pull-request read in every
run and would let one wrong fingerprint match suppress a real failure's rerun elsewhere; per pull request an outage that hits four pull
requests spends one rerun of each of four independent budgets, so an outage never exhausts anything, while the repository-wide load stays bounded
by one rerun per head and fingerprint. The cost is that a repository has no hard daily ceiling across pull requests; the loop's concurrency limit
is the bound, and a ceiling across pull requests is a later addition if one is needed.

### 18.6 Verification

`test/triage-classify.test.ts`: a fixture per row, related and unrelated (the `get-uri@8.0.4` CheckDeadLinks install failure, Docker
`toomanyrequests` and `TLS handshake timeout`, a transient link timeout and 503 on a URL the pull request does not add, a 404 on a URL it adds,
an assertion in a touched package, a flaky test that also failed on the base, an ambiguous and an unreadable log), the own-work guard (an
assertion, a compile error and a lint error each beside a network line), fingerprint stability. `test/triage.test.ts`: the reads in order,
the log bound, rerun once and the marker, one rerun per failed run with its attempt, dry run, the same fingerprint again, a different fingerprint,
another head's marker, the cap, the base read, a refusal, ambiguous and superseded. `test/loop.test.ts` and `test/profile.test.ts`: the subject keys and the
profile. `apps/graphloom/test/pr-maintain-contributor.test.ts`: against the fake GitHub, a stubbed failed run reran once and then green (routed), the same
fingerprint failing again (the red path, no second rerun), triage off (unchanged: no job or log read), a related failure, a dry run, no write grant and a
refused rerun. The executor: `executors/github/src/workflows.test.ts`.

### 18.7 Only approved pull requests (`scope: "approved"`, decided 2026-12-29, built in 0.23.0)

The maintainer's rule: rerun flaky CI live, and only for approved pull requests, so a rerun spends CI time only on a change that is about to
merge. With the default `scope: "all"` it is the other way round: Route lists only pull requests that are not approved, so an approved
one whose CI went red waits for a person. `scope: "approved"` changes who is rerun and nothing of §18.1 or §18.5.

**Approved** is what Merge and `update.scope: "approved"` count (`headApproved`): the maintainer's approval of this head, or, with
`merge.selfApproval: "committer"`, another committer's of the maintainer's own pull request. It holds for the maintainer's own pull requests
whatever `route.includeAuthor` says (§15.8).

| | Approved | Not approved |
| --- | --- | --- |
| Unrelated, first time | rerun and marked as in §18.2, whatever stage label it carries | nothing written, the run ends with the reason: the author is not asked to fix it |
| Related, or the same failure again | nothing written, the run ends with the reason | Route's red path, as today |
| Past the daily cap | nothing written, the run ends with the reason | (never rerun) |
| Green, a draft, or a failure Triage does not judge | nothing written, the run ends with the reason | Route, as today |

- **The approval is read in the run, twice.** Triage reads the reviews (`list-pull-reviews`) after the pull request, and again right before
  the first rerun, after the write grant is known, so a run resumed after a missing grant reads it then. An approval that is gone, or reviews that cannot
  be read whole (more than 300), rerun nothing. Reviews that cannot be told at the first read leave the pull request alone altogether: it may be
  approved, so it is not routed either.
- **An approved pull request never reaches Route.** Triage ends the run `route-waiting`; Route's label and comment are for one under review
  (Describe still completes the kind and area labels and the milestone, as on any pull request). The
  marker comment of its rerun says that a second failure is real and is not re-run again, not that it goes back to its author.
- **The loop** lists an approved head whose CI settled red under `…@<head12>-triage-approved-<suite stamp>-live` (`-dry` with
  `ci.triage.dryRun`, which alone decides; `route.dryRun` does not matter, for nothing is routed), once no update is due on it and no run awaits
  approval, documents-only ones included. The key is its own, so a run that judged the same failure before the approval does not stand for it.
  An approval withdrawn during the run and given again at the same head is not triaged again until a check suite changes. After the rerun a green
  head is Merge's (§14). A pull request that is not approved keeps the key of §18.4; the maintainer's own, kept out of Route by
  `route.includeAuthor: false`, is not listed for triage until it is approved, since triage would do nothing.
- **Topology** is unchanged: `approve → triage` and `describe → triage` were declared, and `triage` is terminal.

Verification: `test/triage.test.ts`, `test/loop.test.ts` and `test/profile.test.ts` for the reads, the table above, the keys and the profile;
through the controller, `pr-maintain-contributor.test.ts` reruns an approved pull request (a contributor's, and the maintainer's own) with and
without `gl:review-passed`, then sees the same failure write nothing and a green head reach Merge; an approval dismissed, unreadable or
partly read before the rerun; one that is not approved; a related failure; the cap; and an approved documents-only pull request.

## 19. Merge through GitHub's merge queue (decided 2026-12-29, issue #596; built in 0.24.0 and 0.25.0)

A repository that requires up-to-date branches makes every merge put every other approved pull request behind: each
needs a branch update and a whole CI run before it can merge, one after the other. GitHub's merge queue tests the pull
requests together on the base they will land on, and merges them. With `merge.via: "queue"` pr-maintain adds a
merge-ready pull request to that queue instead of squash-merging it (§14.4), and answers what the queue sends back.
GraphLoom does not test, order or merge anything itself then: GitHub does.

Built in three parts: the executors (executor-github 0.21.0), putting a pull request in the queue (pr-maintain 0.24.0:
§19.2, §19.4, §19.6, §19.7), and answering a removal (0.25.0: §19.5 and the new edge of §19.3). A head that fails in the
queue enters it at most twice through this loop and never goes round. A new head clears it, and a person may add the
pull request again by hand. The controller, SDK, CLI and hub know nothing of merge queues.

### 19.1 What GitHub does (read on public repositories, 2026-12-29 and 30)

| Fact | Evidence |
| --- | --- |
| A removal's `reason` (`RemovedFromMergeQueueEvent`) is a free string with no documented values. Seen: `merged`, `failed_checks`, `manual`, `merge_conflict` | the timelines of apache/arrow-rs, apache/datafusion, bevyengine/bevy #27180 and #27253, matrix-org/matrix-js-sdk #5791 (the last three `merge_conflict`) |
| Other causes exist: a check timeout, branch protection, a cleared queue, an invalid merge commit | the `pull_request.dequeued` webhook lists them in capitals (`CI_TIMEOUT`, `QUEUE_CLEARED`, ...). How the timeline spells them is not known, so each is "any other reason" |
| `beforeCommit` of a `failed_checks` removal is the `head_sha` of the queue's `merge_group` workflow run | arrow-rs #12806: three removals at one head, each run found by it. It is null for `merge_conflict` |
| **A push does not take a pull request out of the queue** | rust-lang/rust-clippy #18263 was force-pushed while queued and its entry stayed until a person removed it. rust-lang/cargo #17953 was force-pushed while queued; GitHub merged the head that had been queued, and the pull request reads merged without the pushed commits |
| Queue events name no head | GraphQL schema. An event belongs to the current head when it is not older than the head's first check suite or force push (`headSince`) |
| An approved, green, unqueued pull request has `mergeStateStatus: CLEAN` | arrow-rs, datafusion |
| Which token permission `enqueuePullRequest` needs is **not documented** beyond "a user with write access" | GitHub's documentation. Known only after the first real call (§19.9) |

The fourth row corrects issue #596, which takes a push to remove the entry. It makes the rule "nothing writes to the
branch while queued" (§19.6) matter more: a push then does not restart anything, it is silently left out of the merge.

### 19.2 The profile

```yaml
merge:
  enabled: true
  dryRun: false
  via: queue            # or "direct"; absent is "direct", which is §14 unchanged
  queue:
    maxQueued: 3        # pull requests this loop keeps in the queue at a time; default 3
    firstLabel: urgent  # optional: pull requests with this label go first
```

`describe` refuses an unknown `via`, a `maxQueued` that is not a positive whole number, and an empty `firstLabel`.
`merge.queue` without `via: "queue"` is checked but unused, so rolling back is one line. `merge.summarizer` is not used with the
queue: GitHub composes the commit from the repository's settings, so no message is composed and no trailer added.
Closing keywords in the pull request's description close issues as they do for any merge. The write uses the existing
`github.mergeTokenEnv` grant; the comment and label of a returned pull request (§19.5) use `github.writeTokenEnv`.

### 19.3 No new node

- **Putting a pull request in the queue is Merge's**: the same conditions, approval, block labels, grant and dry run as
  §14.1; only the last write differs. `describe → merge` exists.
- **Judging a `failed_checks` removal is Triage's** (§18.1): the same reads, `classifyJob` and signature table over the
  jobs of the queue's run. `describe → triage` exists, and Triage is terminal, so a related failure ends there.
- **One edge is new: `triage → merge`**, for an unrelated failure that is queued again. It makes a new topology version
  and no new node. The edge, and the two nodes' statements that go with it, are in the definition only with
  `merge.via: "queue"`: every other profile's definition is the one it was, so its open runs resume and may take the new
  bundle. A run of a queue profile started before 0.25.0 finishes on the bundle it is pinned to and refuses
  `--update-plugin` ([graph topology §7.3](design-graph-topology.md)); the next tick starts one on the new.

Judging a removal is part of `merge.via: "queue"` and does not depend on `ci.triage.enabled`: nothing is rerun, so
`ci.triage.maxRerunsPerDay` does not apply. Its bound is once per head. It is done only while `merge.enabled` or
`merge.dryRun` is on; with both off the loop skips the removed pull request with the reason.

### 19.4 Putting a pull request in the queue

**The loop's selection.** The listing (`list-pull-states`) says for every pull request whether its base has a queue and
what its entry is, at no extra request. One more read, `list-queue-history` for the pull requests that are queued or
could be offered, runs in the hook's second round. In this order:

| The pull request | The loop |
| --- | --- |
| is in the queue | skips it for everything (§19.6), with its position, state and since when |
| does not meet §14.1 | as today |
| carries one of `merge.blockLabels` | skips it, naming the label (a direct merge leaves this to the run) |
| has a base with no queue | skips it: `merge.via is "queue" and <base> has no merge queue` |
| was never removed at this head | offers it |
| was removed at this head | the table of §19.5 |
| is offered, and `maxQueued` entries of this loop are queued | skips it: `queue full: 3 of 3 (#12, #15, #18)` |

Offers are ordered: those with `merge.queue.firstLabel` first, then the lowest number. At most one starts per tick
(`exclusive`), and one runs at a time under the loop definition's `limits.maxLivePerGroup: 1` (`group:
"merge-queue:<owner>/<repo>"`), so two runs do not both take the last place. That limit is the operator's to set and is
off by default: without it, and with `maxLiveRuns` above 1, runs started on two ticks may overlap and exceed `maxQueued`.
One history read takes 50 pull requests; of more, each tick reads others.

**What `maxQueued` counts.** The entries whose `enqueuer` is `loop.author`, the account of the merge token. An entry
another person added does not count, and does not stop this loop. Each base branch has its own queue and its own count.
One the maintainer adds by hand *with that same account* counts: GitHub does not tell the two apart, and counting it
errs on the side of fewer entries. If the token belongs to another account the count would stay 0, so a run whose new
entry names an enqueuer other than `loop.author` says so in its result.

**The run.** Merge reads the pull request, its check suites and the queue history, judges §14.1 and §19.5 again, counts
the queue again (`list-queue-history` with `base`), sets the label, reads the queue once more when it wrote one, reads
the reviews last, and calls `enqueue-pull-request` with the
head it judged and the newest addition it saw. It ends `queued` at once, and never waits for the queue's CI.
`gl:review-passed` is set as in §14.1; from `gl:awaiting-author` it is a guarded transition, so a pull request never has
both. After a stop for an unknown outcome a resume judges everything from the start.

**An unapproved head is never queued.** Each of these alone stops it:

| Between two ticks, or between the read and the write | Stopped by |
| --- | --- |
| A new head | the subject key names the head; the run ends `superseded` when it differs; `expectedHeadOid` makes GitHub refuse it |
| The approval is dismissed or changes are requested | the reviews are read again, for this exact head, as the last read before the write. Branch protection stands behind it |
| A label is removed | no label admits a pull request: §14.1 rests on the review, not on `gl:review-passed`. A block label added is read again in the run |
| Someone queued and lost it meanwhile | `lastAddition` differs: `superseded`, judged again next time. This too is compared right before the write |

GitHub itself checks only the head in the write. For the reviews and the history the time between the last read and the
write remains, as it does for a direct merge: a second person would have to queue the pull request, and the queue to
remove it, within that second. That removal is then in the history, and the count of §19.5 includes it. A run stopped
exactly between the two and resumed later goes on from the reading it has, as a direct merge does; branch protection
stands behind it.

### 19.5 A pull request the queue removed

Everything is read from GitHub: the queue history, the comments and the labels. Only additions and removals of the
**current head** count, whoever made them. A removal belongs to the head its addition was made for: one taken out after
a push, but added before it, is the older head's. If GitHub does not say when the head appeared, or the history is
incomplete, every event read counts, and a pull request with an incomplete one is neither queued nor returned.

| Newest removal at this head | Removals at this head | What happens |
| --- | --- | --- |
| none | 0 | queued (§19.4) |
| `failed_checks` | 1 | Triage judges the failed jobs of the run whose head is `beforeCommit`. **Unrelated** (every failed job is): Merge queues it again. **Related or ambiguous**, which includes a run that cannot be found or read: returned to the author |
| `failed_checks` | 2 or more | returned to the author, not judged again |
| `merge_conflict` | any | never queued again at this head. The conflict path of today (§13.5, Integrate) takes it once GitHub reports the conflict; while GitHub still says clean the loop skips it with that reason |
| `manual`, or anything else | any | never queued again at this head; the loop's reason names who removed it and the reason as GitHub spells it |
| `merged` | any | nothing: it is merged |

**The queue's run** is found by `beforeCommit` among the `merge_group` workflow runs. GitHub removes an entry when the
first required check fails, so other jobs may still be going: the failed ones count already. With none known, or a log
that is not there yet while its run is going, or more than 8 runs to look into, nothing is decided (`merge-waiting`)
and a later run judges. The table's "cannot be found or read" is taken literally: a token that may not read Actions
returns every removed pull request with a comment that says so. What is not known whole is ambiguous: more than 4
failed runs or 6 failed jobs, a workflow that failed to start, no failed job.

**Queued again.** Triage hands Merge the one removal it judged. Merge reads the pull request, its approval, its checks,
the history and the count exactly as for the first time (§19.4), the reviews last, and queues only if that removal is
still the only one at this head.

**Returned to the author**: one comment that names the failed job, the test when the log names one, and the queue's
run, with the marker `<!-- graphloom-merge-queue: <head12> <beforeCommit12> -->` (`none` when GitHub named no commit);
then the guarded transition to `gl:awaiting-author`. The pull request, the queue history and the comments are read once
more right before the first write, and everything is judged again when a write failed and the run is resumed. The run
ends `queue-returned`. Names from GitHub and from a log are in code spans, so they mention nobody.

The comment comes first, so a run interrupted between the two finds its marker and writes the label only. A second
hidden line of the comment names the stage label it was written over, and the label is finished only while that is
still the one there: one a person removed or changed later is not put back. (A pull request that had no stage label is
the exception: there a removed label cannot be told from one never written.) It moves from no stage label or from
`gl:review-passed`; any other is another stage's or the maintainer's, and then the comment alone is written.

**What stops the same head from going round.** A pull request that fails for a real reason keeps its approval, stays
green on its own checks, and is merge-ready by §14.1. Three things on GitHub stop it, and any one is enough: the marker
comment for this head; two removals at this head; one removal that Triage does not find unrelated. The label is shown to
people and is not relied on, nor is the hub's memory of the subject. If a person removes the label, the marker still
holds. The single second try is the count of removals, not a stored flag: after it there are two. A marker only ever
stops, so a forged one queues nothing. A push of a new head clears all of it, and that head needs an approval of its
own. Pushing away and back does not: `headSince` is the first time the head was seen, and null, so that every event
counts, when a force push away from it is older than that. A person may add the pull request again by hand at any time.

### 19.6 Everything else, while a pull request is queued

| | While queued |
| --- | --- |
| Update, Integrate, Push | not started. Describe reads the queue state in the run, and Update and Push read it again right before each write; found queued, the run ends `queued` with the position (`merge-waiting` when Describe finds an entry of an older head). If Update or Push cannot read it, nothing is written and the run stops, retryable: `merge queue cannot be read` |
| Approve (workflow runs), Route, Advance, Re-review | not started: the loop skips the pull request before it looks at any of them |
| `reapproveAfterUpdate` (§14.6) | not started. Before the queue it works as today: the re-approval is on the exact head, so it counts for §14.1. With a queue there are few updates, so it is rarely needed |
| The review loops | not touched: they write comments, never the branch |

The skip reason adds what a person should know: the entry was made for an **older head** (`GitHub will merge the queued
head, without the newer commits`), or the approval is gone. The loop never removes an entry.

The author loop (§1) has its own profile and loop. With `merge.via: "queue"` in that profile, its selection skips a
queued pull request and its Push reads the queue right before it pushes; it has no Describe, so an entry made after the
tick is found there. On a repository with a queue its `when` should be `"conflicting"`: being behind is no longer work.

**An entry that is stuck.** `loop decisions` shows, each tick, `in the merge queue: position 2, unmergeable, since
<time>`; when the stuck entries fill `maxQueued`, each waiting pull request says `queue full` and names them. GitHub
removes an entry whose checks run past the queue's own timeout, for a reason §19.5 does not queue again. An
`UNMERGEABLE` entry stays until GitHub or a person removes it. Nothing notifies: a stuck entry raises no hub event. (A
run that ends as one that needs the maintainer after some hours is a possible addition, not built.)

**Ticking again.** `retick.on: ["merged"]` matches no run in queue mode, and nothing has to replace it: it existed
because each merge put the others behind, and the queue handles that. The next scheduled tick refills the queue. A loop
definition may name `queued` instead, so that three waiting pull requests enter in three quick ticks and not three
scheduled ones.

### 19.7 Subjects, outcomes and dry run

| Subject | When |
| --- | --- |
| `github:<o>/<r>#<N>@<head12>-queue-<base12>-live` | first time at this head |
| `github:<o>/<r>#<N>@<head12>-leftover-queue-<base12>-live` | the same for a head that is `UNSTABLE` only for a leftover waiting run (§22.3) |
| `github:<o>/<r>#<N>@<head12>-queue-r<stamp>-<base12>-live` | after a `failed_checks` removal (`<stamp>`: its time in base-36 seconds) |
| `github:<o>/<r>#<N>@<head12>-queue-r<stamp>-live` | the same while it carries `gl:awaiting-author`: one look per removal, since a returned one needs no more |
| the same without `-<base12>-live` | dry run, or (first time only) `merge.enabled` off |

One subject runs once. A first removal may take a place in the queue again, so it is offered only while there is room
and one starts per tick, like any other; after a second there is nothing to queue, and it is offered at once. The
removal's stamp offers a head again after the queue returned it; the base's commit offers it again after a run that
queued nothing (the queue had filled, the pull request was briefly unsettled) once anything has merged. That repeats a
run, never a write: §19.5 is judged from GitHub each time.

| Outcome | Meaning |
| --- | --- |
| `queued` | added to the queue, or found in it at this head; the result names the position |
| `queue-dry-run` | `merge.dryRun`: "would queue", "would queue again" or "would return to the author", with the evidence; nothing was written |
| `queue-returned` | this run commented for the author, or wrote the label an interrupted one owed |
| `merge-ready` | merging is off, or the runner config has no `github.mergeTokenEnv` |
| `merge-waiting` | a condition no longer holds, the queue is full, the base has no queue, GitHub refused, or this head was returned already; the reason says which. Never a direct merge instead |
| `superseded`, `merged` | the head or the queue history moved; the pull request was merged meanwhile |

Without `github.writeTokenEnv` a return stops for the operator (`returning to the author not enabled`); a write that
fails stops the run, and a resume goes on where it was. A dry run reads and judges everything, writes no label, comment
or entry, and has its own subject, so turning it off offers the head again. A refusal for a permission ends
`merge-waiting` naming the token question; an unknown outcome after the executor's own second look is a retryable stop.

### 19.8 The executors (executor-github 0.21.0)

- **`graphloom.github/enqueue-pull-request`**, in the merge package on `github-merge`. Input `{ owner, repo, number,
  expectedHead, lastAddition, idempotencyKey }`, where `lastAddition` is the id of the newest addition the caller
  judged, or null. No `jump`: an input that has one is refused. It reads the pull request and its history before
  writing, and again after a failure that leaves the outcome open.

  | Outcome | |
  | --- | --- |
  | `enqueued` | added; also when an interrupted write is found to have gone through, even if the pull request was removed, closed or pushed to since |
  | `reconciled` | already merged, or already queued at this head |
  | `superseded` | another head, or an addition since the one judged |
  | `stale-entry` | queued at an older head, or GitHub does not say at which |
  | `no-queue` | the base has no merge queue |
  | `refused` | closed, a draft, or refused by GitHub. `permission: true` for a 401, 403, 404 or `FORBIDDEN`, with a text that names `github.mergeTokenEnv` and says that the permission needed is not documented |
  | `rate-limited` | nothing written; keeps GitHub's retry time |
  | `ambiguous` | still unknown after one retry |

- **`graphloom.github/list-queue-history`** (read): up to 50 pull requests in one GraphQL query, each with its head,
  `headSince`, its entry (`atHead`: whether it was made for the current head) and its additions and removals, oldest
  first; with `base`, that branch's queue too. The newest 100 events of each, older ones up to `maxPages`; `complete`
  says for each whether that was all.
- **`list-pull-states`** gains `mergeQueueEnabled` and `queueEntry` (`state`, `position`, `enqueuedAt`, `enqueuer`; null
  when not queued). Without a queue they are `false` and null. Measured on apache/skywalking-banyandb (35 pull
  requests): 5 points before and after. The history in the listing would have cost a point and one to two seconds more
  on every tick of every loop, so it is a read of its own: 1 point for 20 pull requests, 2 for 50.

### 19.9 Limits, verification, rollout

**Limits.** A first removal that a run could not decide or queue is looked at again when the base moves, not before.
While other jobs of the queue's run are going, a later related failure is not seen; the second try is then the last.
GitHub composes the commit message. The digest shows `queued`, not `merged`, and no run ends when the pull request
lands. One loop per repository is assumed for the count. GitHub records no time for a plain push, so an entry of an
older head is recognised by the new head's first check suite: for a commit of a fork that was checked elsewhere before
(a stacked pull request) the warning of §19.6 may be missing; nothing is queued by that mistake. A repository whose
approvals GitHub does not dismiss on a push relies on the run's own reading, as today.

**Verification.** Part 1: `executors/github/src/enqueue.test.ts` has every outcome above, and the history in the shape
of arrow-rs #12806. Part 2: `examples/plugins/pr-maintain/test/queue.test.ts` has the tables of §19.2, §19.4 and §19.6,
and that a profile without `merge.via` gives the same candidates, reads and definition as before on a repository with a
queue. `apps/graphloom/test/pr-maintain-contributor.queue.test.ts` and its neighbours run it through the controller
against the fake GitHub's queue: queued, already queued, removed at this head, full, no queue, dry run, no token, a
head moved, an approval dismissed, refused, Update and Push held, an unreadable queue. Part 3: `test/removal.test.ts`
has the table of §19.5, each of the three stops with the other two absent, the interrupted return, and what changes
before a write; the CLI's `pr-maintain-contributor.queue.test.ts` runs unrelated then queued again, a second removal,
related, an interrupted return, the dry run and an approval withdrawn meanwhile. No rehearsal scenario: the rehearsal
scripts the agent's answers, and putting a pull request in the queue asks no agent.

**Rollout** (apache/skywalking-banyandb; live profiles are not part of the pull requests):

1. The repository's required workflows run on `merge_group`; without it every entry waits until the queue's timeout.
   Then the queue is enabled on the base.
2. `limits.maxLivePerGroup: 1` in the loop definition (§19.4: `maxQueued` relies on it); then `merge.via: "queue"` with
   `merge.dryRun: true`, and `loop decisions` read for some ticks.
3. "Require branches to be up to date" off, since the queue replaces it; otherwise pull requests still go `behind`.
   Consider `update.scope: "approved"`, the author loop's `when: "conflicting"`, and `retick.on: ["queued"]`.
4. One documents-only pull request with `maxQueued: 1`, dry run off. This settles what cannot be tested before: the
   token permission of `enqueuePullRequest`, the `enqueuer` GitHub records, and `mergeStateStatus` on that repository.
5. `maxQueued: 3`.

**Rollback.** Remove `merge.via`: the next tick is §14 again. Entries already queued stay with GitHub, which merges or
removes them; a person can remove them. While the base still has a queue GitHub refuses a direct merge (405,
`merge-waiting`), so turn the repository's queue off too.

## 20. Local verification of small pull requests instead of green checks (decided 2026-12-30, designed, not built)

The maintainer's decision, 2026-12-30: for a very small pull request he wants to skip CI and rely on tests and
verification run on the hub machine, which has plenty of disk. **"No CI on merge is my decision"**: merging without
green CI is the maintainer's own call, made once in the profile and never by the graph, a model or a pull request's
author. §14.1 condition 3 (CI green and settled) is the one rule this section can replace, under the guardrails of §20.3.
Nothing here is built. The design adds data and one node to the contributor loop's Merge path; the controller, SDK, CLI
and hub learn nothing (§2: no pull request, CI or Go notion is theirs).

What exists today, so the gap is exact: Merge requires the maintainer's approval on the head and green GitHub checks
(§14.1). The checks of §7 run only when pr-maintain updates a pull request. The code-review graph's `go test
-coverprofile` is a measurement in a Docker sandbox, not a gate ([PR review §6.8, §12.2](design-pr-review-graph.md#122-confinement)),
and no graph posts a commit status or check run. Whether CI runs at all is the repository's workflow files' decision, not
GraphLoom's (§20.5).

### 20.1 What a local verification is

One new node, **Verify**, joins the contributor loop's definition between Describe and Merge (`describe → verify → merge`;
a new topology version, declared only when `merge.checks` is `"local-small"`, as the queue's edge of §19.3 is declared only
with `merge.via: "queue"`, so every other profile's definition and open runs are untouched). It is plugin code: its jobs
are command jobs and the existing GitHub reads, it asks no model and it holds no token.

1. **What is tested.** The tree Merge would produce, not the head alone. Verify reads the pull request's head sha and the
   base branch's head sha, builds the merge result locally (`git merge-tree --write-tree`, as `pr-status` does, §6) and
   checks that tree out into a fresh, disposable checkout. When the head is already on the base's head the two are
   the same tree. Both shas and the result's tree sha are in the record. A conflict is not Verify's: Integrate, Update
   and Hold come first (§13.2), and Verify never resolves one.
2. **What runs.** The issue-fix profile's checks, **read from the profile the run is pinned to (the operator's config, with the base
   branch's files for anything it reads), never from the pull request's tree**, from the same parser and runners as §7 (the review kit's `fixprofile.ts`
   and `runners/`), selected by data in `merge.localSmall.checks`:
   - the pull request's own regression tests, named by `runners/select.ts` exactly as Check does (at most 8);
   - the profile's `cheap` commands and `full` commands, the same ids the profile declares, minus any listed in
     `localSmall.checks.skip` (a benchmark gate, an end-to-end suite). `final` tier commands never run here unless
     `localSmall.checks.include` names them: they are the profile's release gates, not a pull request's tests;
   - **per-changed-package test selection** for the profile's languages: a runner entry may declare `package`
     selection, where Verify maps each changed file to its package directory (Go: the directory with the `_test.go`
     files and its non-test sources; TypeScript: the workspace of the nearest `package.json`) and substitutes the sorted
     list for `{packages}` in the command's argv. It also runs the packages that import a changed package one level up
     when `localSmall.checks.dependents: 1` (default 0). A changed file under no known package makes the pull request
     not small (§20.2), never "no tests";
   - a build of the whole module or workspace and the profile's lint command, if it declares one (`builds` requirement,
     `kit/fixprofile.ts`), since a small change that breaks a distant package is exactly what package-scoped tests miss.
   A command passes as in §7: it succeeds and changes no file; a test also passes by its runner's report. The checks run the pull request's
   own code by design, so a pull request that changes a file a command runs (a script, a Makefile, a test harness, a generator) could
   change what "pass" means: Verify therefore also treats as protected, besides `protectedPaths`, any changed file that a selected
   command's argv or a Makefile or package script it calls names, and the pull request is then not small. The residue is §20.6.
3. **Where.** Every command runs in the **Docker sandbox of the review kit** ([PR review §12.2](design-pr-review-graph.md#122-confinement)):
   `--network none`, `--read-only` root, `--cap-drop ALL`, `no-new-privileges`, a pinned image by digest, `--cpus`, `--memory`,
   `--pids-limit`, a tmpfs `/tmp`, the checkout and a per-run build cache as the only writable mounts, dependency caches
   read-only, `GOPROXY=off`, a minimal environment with no host variable and no token. The image comes from
   `localSmall.sandbox` (the same `{ image, cpus, memory, pids, tmp, wallClockMs, readOnly, setup }` shape as `metrics.sandbox`).
   Dependency caches are filled by the operator or by a prior run's cache, never by the sandbox: a test that needs the
   network fails, which is the correct verdict. Docker missing, the daemon unreachable, or the image absent
   ends the run `local-verification-unavailable` and merges nothing. There is **no fallback to an unconfined run** on the hub
   host. Images are checked and pulled by digest before the jobs, never during them, as in the review graphs.
4. **Timeouts.** Each command has its profile `timeoutMs` (capped by `localSmall.sandbox.wallClockMs`, default 15 minutes);
   the whole Verify node has `localSmall.budgetMs` (default 30 minutes). A timeout is a failure of the verification, not a pass
   and not a reason to retry.
5. **Exactly this head.** Verify is a node of the existing merge run, not a run of its own: its subject key is the merge run's
   `github:<owner>/<repo>#<N>@<head12>-<base12>-merge-live` (with `local-small` the `-merge-live` key gains the base's 12 hex, so a base move
   is a new subject), in the same `exclusive: "merge-live"` group (§14.2), so one verification starts per tick. The
   result is valid for that head and that base head only. Right before Merge writes, it reads the pull request and the base
   branch again: a head that moved (GitHub's own `sha` guard on the merge call refuses it too, §14.4) or a base that moved since
   Verify ends the run `superseded` and the next tick verifies again on the new pair. The window between that read and
   GitHub's merge cannot be closed from outside; the repository's own "require up to date" setting, when on, closes it,
   and §20.6 names the residue.
6. **Evidence.** One record, contract `local-verification-v1`, in the run's evidence and in its report page: head sha, base
   sha, merged tree sha, the profile's hash, the small rule and the numbers it was judged on (§20.2), each command (id,
   argv, image digest, exit code, duration, and a tail of 8 KB of output plus the hash of the whole log), the resource
   limits, the hub host's name, and start and end times. The validator recomputes "small" from the pull request's own file
   listing and refuses a record whose shas differ from the ones Merge reads.

A failing verification ends the run `local-verification-failed` (a completed run, so the loop does not list the same head and base
again; a new head or a moved base is a new subject) with the failing command and its tail. `local-verification-unavailable` is
also a completed run: it is not retried by the next tick, the hub's inbox reports it, and the operator releases it after fixing
Docker. It writes nothing
to GitHub: no label, no comment, no merge. Verify does not rerun a failing test to see it pass (flaky triage is §18, which is
about GitHub's CI and is not used here); only an infrastructure failure of the sandbox itself (`docker run` could not
start, the daemon died) is retried once, and recorded as such.

### 20.2 What "small" means: profile data

`small` is decided by the profile and read by plugin code over the file listing (`list-pull-files`) and a local
`git diff --numstat` of the merge base to the head, whichever is larger per field. A listing GitHub capped, a binary file, a
submodule, a symlink, a mode change or a rename across directories makes the pull request not small, because the listing
cannot be trusted or the change is not a plain text edit.

```json
"merge": {
  "enabled": true,
  "checks": "local-small",
  "localSmall": {
    "small": {
      "maxFiles": 3,
      "maxChangedLines": 60,
      "maxPackages": 2,
      "rules": [
        { "match": ["**/*_test.go"], "kind": "test" },
        { "match": ["**/*.go"], "kind": "source", "language": "go" },
        { "match": ["docs/**", "**/*.md"], "kind": "documents" }
      ],
      "requireTestChange": true,
      "protectedPaths": ["go.mod", "go.sum", ".github", "Makefile", "scripts", "**/Dockerfile*"],
      "authors": { "associations": ["OWNER", "MEMBER", "COLLABORATOR"], "logins": [], "forks": false }
    },
    "checks": { "skip": [], "include": [], "dependents": 0 },
    "sandbox": { "go": { "image": "golang@sha256:…", "cpus": 4, "memory": "8g", "pids": 512, "tmp": "1g", "wallClockMs": 900000 } },
    "budgetMs": 1800000,
    "evidenceTrailer": true,
    "comment": false
  }
}
```

- **Counts.** `maxFiles`, `maxChangedLines` (additions plus deletions) and `maxPackages` (distinct package directories under
  the language's rule) are positive integers; absent means the pull request is not small (there is no built-in size). The
  numbers above are an illustration, not a recommendation: the maintainer chooses them.
- **Rules.** Rules are tried in order and the first match decides a file's kind (so a test rule goes before the source rule that
  would also match it, as above); a file no rule names makes the pull request not small. A rule's `kind` is
  `source`, `test` or `documents`, and `language` selects the sandbox image and the runner. A documents-only pull request
  is small by `maxFiles` and `maxChangedLines` alone and runs no tests (the build and lint still run, if the profile declares
  them), since §14.1 already treats the approval as the whole policy for it.
- **`requireTestChange`** (default false): a `source` change must come with a `test` change in the same pull request. It
  follows the issue-fix discipline that a behaviour change brings its test; with it off, small source-only changes are verified
  by the existing tests of the changed packages alone.
- **Protected paths** replace nothing: the union of `small.protectedPaths`, `ci.protectedPaths` (§13.7) and the issue-fix
  profile's `protectedPaths` makes a pull request not small. They hold everything that decides what a verification means:
  build files, scripts a check runs, dependency manifests, the workflow directory.
- **Authors.** Running a contributor's code, even sandboxed with no network, is a risk CI also takes but on a different
  host. `authors` states who qualifies: an `author_association` in the list, or a login in `logins`, and a head in the
  base repository unless `forks: true`. The maintainer's own pull requests qualify by default through `loop.author`. All
  of this is data; no repository or project name appears in code.
- The rule's numbers and the reason a pull request is or is not small are recorded in Verify's receipt and in
  `loop decisions` (a pull request that is not small keeps the §14.1 rule: it waits for green GitHub checks).
- `describe` refuses an unknown `checks`, `localSmall` with `checks: "github"` is checked but unused (rolling back is one
  line), a `localSmall` without `small.maxFiles`, `maxChangedLines` and at least one rule, and the combination with
  `merge.via: "queue"` (the queue's `merge_group` run is the CI; there is nothing to replace).

### 20.3 What it replaces, and what stays

`merge.checks` is `"github"` (the default, which is §14.1 unchanged) or `"local-small"`. With `"local-small"` and only for a
pull request that is small under §20.2, **a passing local verification takes the place of condition 3's green and settled
GitHub checks. Nothing else in §14.1 or §19 is relaxed:**

| Guardrail | Under `local-small` |
|---|---|
| The maintainer's approval on the head (§14.1 condition 2, `merge.selfApproval` included) | Required, read again right before the write. Never forged: GraphLoom submits no approving review for this (the re-approval of §14.6 is the one existing exception and is separate) |
| Open, not a draft, into `loop.base`, no `merge.blockLabels`, no hold label | Required |
| `mergeStateStatus` (§14.1 condition 1) | `CLEAN` as today. Under `local-small` the loop also lists, and Merge also tries, a small approved pull request whose state is `UNSTABLE` or `BLOCKED` with the approval in force and no red check, because GitHub reports `BLOCKED` when a required check never reported (§20.4). GraphLoom cannot tell that apart from another block (a code-owner review, an unresolved conversation), so GitHub's refusal (405) is the authority: it is recorded as `merge-refused`, costs one write attempt per head and base, and never leads to a retry. Every other guardrail in this table is checked by the graph before that attempt and does not depend on this state |
| Trusted author policy | The `small.authors` rule of §20.2 (stricter than the approval alone, because code is run on the hub) |
| Head binding | `sha` on the merge call, and Verify's record must name the head and base heads Merge reads |
| Lease / no writes while verifying | Verify writes nothing to the branch; the pushes of §9 keep their lease. A pull request GraphLoom updates or pushes is verified at its new head, never at an older one |
| A failing check | **Not overridden.** A check run or status that is red on the head makes `local-small` not apply (§14.1 condition 3 as written, with the red path of §15.5). Only the absence of CI (never ran, skipped by a filter, `action_required` that nobody approved, neutral, skipped) is replaced. A check that is still pending is waited for as today |
| Local verification fails, is unavailable, or the head or base moved | No merge, as §20.1 |
| Dry run, `maxStartsPerDay`, one `merge-live` start per tick (§14.2, §14.5) | Unchanged. A first live use is `merge.dryRun: true`, which records "would merge on local verification" and runs Verify |

Opt-in is only the profile: `merge.checks: "local-small"` is written by the maintainer and read when the loop lists; no label,
comment or pull request text turns it on, and an absent or malformed value is `"github"`. The approval is the other half
of the maintainer's decision: a small, unapproved pull request is never merged, and never verified for merging either
(Verify runs only for a pull request Merge would otherwise take, so the hub does not run code nobody approved).

### 20.4 Visibility, and GitHub's branch protection

**Making the result visible.** Options, weighed:

| Where | For | Against |
|---|---|---|
| The run's outcome, the evidence record and the report page (default) | No write; the maintainer's hub inbox and `inspect` show it; it cannot be mistaken for anything else | Not visible to anybody who reads only the pull request |
| A trailer in the squash commit (`Local-verification: passed <n> checks at <head12> on <base12>`, `evidenceTrailer`, default true) | Durable in git history where a later reader looks for "why did this merge with no CI"; no extra write, it is part of the merge's own message; added by Merge, not composed by the summarizer, like `Co-authored-by` | Only appears after the merge |
| One issue comment on the pull request, with a marker per head (`comment: true`, default false) | Visible before and after | It is a write from the maintainer's account with `writeTokenEnv`, noisy for very small pull requests, and reads as the person's own statement. It is a plain `COMMENT` on the conversation and never a review |
| A commit status on the head (`POST /statuses/{sha}`, context named by the profile) | Can satisfy a required status check without a bypass (below) | A status can read as a green CI check; it is a new kind of GitHub write (no graph posts one today) and needs a permission the write token may lack. Not part of the first phases (§20.7) |

The decision: the run result and the report page always, the squash trailer by default, one comment only when the maintainer sets
`comment: true`, a commit status as an open question (§20.8). In no case does GraphLoom submit an approving review, mark a
review resolved, set a `gl:review-passed`-like label to mean "verified" or write a check run named like CI. A comment, when on, names the
checks, the head and "run locally on the hub, not CI" in the same plain words every time, and is idempotent by its marker.

**Branch protection.** The merge API refuses a pull request whose required status checks did not pass (HTTP 405). GraphLoom
never changes repository settings, never passes an admin-override flag and never searches for another way to merge: a refusal
is recorded as `merge-refused: <GitHub's message>`, the run ends `merge-waiting`, and the loop does not retry the same
head and base. What the maintainer configures, in his own settings, depends on how the repository requires checks:

| The repository | What to configure (the maintainer's, not the graph's) |
|---|---|
| No required status checks; CI is advisory | Nothing. Merge goes through |
| Required checks, and a pull request that CI skips would leave one **pending forever** (a path-filtered workflow whose required job never reports) | Prefer making the skip a success: let the workflow always run and report, with a first job that detects the small change and lets the required job conclude `skipped` (GitHub counts a skipped required job as passing). That is a workflow-file change, §20.5, and keeps CI the single gate for everyone else |
| Required checks that a small pull request cannot satisfy | Either add the merging account to a **ruleset's bypass list** (or to "allow specified actors to bypass required pull requests" in classic protection), with the account's token scope the maintainer already granted `github.mergeTokenEnv`; or exempt the paths from the rule with the ruleset's file path restrictions |
| A **required status context** that GraphLoom posts (phase 4 only, if the maintainer decides it) | He marks the context `graphloom/local-verification` required; it then passes by the commit status of §20.8 without a bypass. The graph posts the status only after §20.1 succeeded and §20.3's approval holds |
| Merge queue | `local-small` does not apply (§20.2) |

If the repository dismisses approvals on a push, or requires a review from code owners or conversation resolution, those stay
GitHub's and the graph does not work around them (§14.1, §14.6).

### 20.5 Skipping CI is the repository's, not GraphLoom's

GraphLoom decides nothing about CI running: not `[skip ci]` in a commit message, not a workflow's `paths-ignore`, not a label
condition, not whether a run is approved (§13.7's `ci.autoApprove` approves a first-time contributor's run; it is separate, and
under `local-small` a run left at `action_required` counts as "CI did not run", §20.3). The merge decision is the only
thing this design moves. If the maintainer wants CI not to run for small pull requests, the ways are the repository's own
and are offered as a suggestion list, not as something the graph does or checks:

- `paths-ignore` or `paths` filters on the workflow's `pull_request` trigger for documents and other directories with no
  code, when the workflow's checks are not required, or are made to pass as in §20.4;
- a `changes` job that tests the pull request's file list and lets later jobs be skipped, so CI itself never costs a
  runner for a small change;
- a label-conditioned job (`if: !contains(github.event.pull_request.labels.*.name, 'ci-skip')`), set by the maintainer by hand;
- `[skip ci]` in the head commit's message, which only the author or the maintainer can write; `pr-maintain` never adds it
  to a commit it composes;
- `concurrency` with `cancel-in-progress` and drafts excluded, for the cost of the CI that does run.

A repository that skips CI by one of these and has no required check leaves `mergeStateStatus` clean, which is the case this
section handles best; with required checks, §20.4 applies.

### 20.6 Risks

- **The hub is not the CI runner.** Another OS (a CI matrix with Windows and macOS), another architecture, another Go or Node
  version, other system packages and environment, a different cache state. A pull request that passes here and fails there
  would have been caught. Mitigation is data and the maintainer's judgement: the sandbox image is pinned to the version the
  repository's CI uses (a documented step, not checked automatically in phase 2, the first to run the sandbox), and `small.rules` restrict "small" to
  platform-neutral file kinds; a repository whose CI matrix is the point should not enable `local-small`.
- **Flaky local runs.** No rerun-to-pass, so a flaky test blocks a merge rather than letting a bad one through; the cost is the
  maintainer's time. A repeating failure of the same test across pull requests is evidence to read, not something
  this graph classifies.
- **Secrets and the host.** The sandbox has no network and no environment, so a malicious test cannot read the host's tokens or
  send them out; it can still burn the CPU and the disk until the limits and the budget stop it, and an escape of the container
  would reach a host that holds the operator's tokens. That is why the author rule, the protected paths and the maintainer's
  approval all apply first, and why Verify never runs unconfined. A test that needs credentials (a cloud or registry
  integration) cannot pass and is not run: it belongs in `checks.skip`, or the pull request is not small.
- **Merge result versus the moment of merge.** The base may move between Verify's last read and GitHub's merge when the repository
  does not require up-to-date branches; the merged tree was then verified against the older base. The head is bound by `sha`,
  the base is not bound by the API. The window is seconds and the loop's one merge per tick (§14.2) bounds it.
- **Protected paths are a list.** A script or manifest a command runs that neither the list nor the argv scan names lets the author shape the
  verdict; the approval of the maintainer who read the change is then the only gate. Keep the list broad.
- **A weaker gate than CI for everything outside the small rule.** Package-scoped tests miss behaviour in distant code;
  `dependents` and the whole-module build narrow that and cannot close it.
- **Disk.** Checkouts and build caches grow with each verification; they live in the run's scratch and follow its lifetime
  ([core design §22](design-typescript-core.md#22-how-long-a-runs-scratch-directory-lives)); the hub-janitor graph reports the rest.
- **Trust in a record.** The evidence says what ran on this host. It is not an attestation GitHub can check, and nothing
  downstream may treat it as one (the commit status of §20.8 is the only place that would, and says so in its words).

### 20.7 Phases and tests

| Phase | Builds | Tests |
|---|---|---|
| 1. The small rule, read only | `merge.checks`, `merge.localSmall.small` in `profile.ts` (refusals named by field); the loop's selection says `local-small: small (2 files, 18 lines)` or why not, and, for a pull request the maintainer approved, "would verify", writes nothing; Merge unchanged | `test/localsmall.test.ts`: the rule's table, each field failing alone (a capped listing, a binary, a rename, a protected path, an unknown file kind, an author association, a fork, `requireTestChange`), refusals of the profile, and that `checks: "github"` or absent gives the same candidates, reads and definition as before |
| 2. Verify without merging | The Verify node and edge, the sandbox jobs, `local-verification-v1` and its validator, `merge.dryRun` records "would merge on local verification"; `local-verification-failed` and `-unavailable` outcomes | Per-package selection table (Go, TypeScript, a file under no package); command jobs through the controller against a fake sandbox with a failing, a timed-out and a changing-files command; Docker unavailable; the head and the base moving between Verify and Merge (superseded); the evidence record is refused when its shas differ; a topology test that a profile without `local-small` has the old definition. One rehearsal scenario with the scripted sandbox. A live run in the Docker sandbox on a small real pull request, dry run |
| 3. Live replacement of condition 3 | Merge accepts the record in place of green checks for a small pull request, under §20.3; the squash trailer; `merge-refused` handling | The table of §20.3 (each guardrail failing alone, a red check not overridden, a pending check awaited, an unapproved pull request never verified), a refused merge (405 from required checks) ending `merge-waiting` once per head, an unknown outcome, one start per tick, `maxStartsPerDay`; the fake GitHub's `mergeStateStatus` and required-check behaviour. Gates as for every graph: one live pull request in dry run, then enabled with `maxStartsPerDay: 1` |
| 4. Optional | The comment (`comment: true`) and, only if the maintainer decides, the commit status (§20.8) | The comment's marker idempotence; the status's context and wording; neither can be written without the grant, and neither without a recorded passing verification |

Verification for the design itself is §20.8's questions answered, and links and formatting of this document. Each phase is its
own pull request, and a version of the plugin with a changed definition is a new topology version.

### 20.8 Decision ledger and open questions

| Date | Decision |
|---|---|
| 2026-12-30 | The maintainer: for very small pull requests, skip CI and rely on local verification on the hub; the merge without green CI is his decision, never the graph's |
| 2026-12-30 | Opt-in is the profile only (`merge.checks: "local-small"`, default `"github"`); it replaces §14.1 condition 3 and nothing else |
| 2026-12-30 | The approval on the head, block labels, head binding, the dry run and the per-tick limits stay; a red check is never overridden; no approving review is ever submitted for it |
| 2026-12-30 | Local verification always runs in the no-network Docker sandbox; an unavailable sandbox merges nothing; no unconfined fallback |
| 2026-12-30 | The result is the run's evidence and report, plus a squash trailer; a comment is opt-in; GraphLoom never alters repository settings or CI |

Open questions for the maintainer:

1. **Bypass or path-filtered required check?** If the repository has required checks, which of §20.4's ways does he choose? The
   graph cannot decide it, and without one a small pull request will end `merge-waiting`.
2. **Commit status.** Is a `graphloom/local-verification` commit status acceptable (it can satisfy a required check but
   can read as CI), or does he prefer a bypass and no status at all?
3. **Comment.** Is the squash trailer enough, or does he want the single comment on each pull request?
4. **Numbers and rules.** The values of `maxFiles`, `maxChangedLines`, `maxPackages`, whether `requireTestChange` is on, which
   paths are protected, and which `author_association`s qualify.
5. **Dependents.** Tests of the packages that import a changed one: `dependents: 0` (fast) or 1.
6. **A failed verification.** Should it only stop the run (as designed), or also move the pull request to `gl:awaiting-author`
   with the failing command in one comment, like a red CI (§15.5)?
7. **Under `scope: "approved"`.** Should `ci.autoApprove` skip approving a small pull request's CI when `local-small` is on, so
   no runner is used for it at all?
8. **Image parity.** Is the sandbox image pinned by hand to CI's toolchain version, or should a later phase read the version from
   the repository's own file (`go.mod`, `.nvmrc`)?

## 21. CI only after the approval (decided 2026-12-30, built in 0.26.0)

The maintainer's rule: "remove ci step from the review workflow. ci only run after approved". Reviews read the change, not its
test results, and CI time is spent only on a change that is about to merge. It is opt-in, by two settings of the profile's
`graphs["pr-maintain"]` section:

```json
"ci": { "autoApprove": true, "approveWhen": "approved", "trustedWorkflows": [".github/workflows/ci.yml"], "triage": { "enabled": true, "scope": "approved" } },
"route": { "enabled": true, "ci": "ignore", "intakeFirst": true, "reReview": { "enabled": true }, "advance": { "enabled": true } }
```

| Setting | Default | Meaning |
| --- | --- | --- |
| `route.ci` | `"wait"`: §15.3, §16.2 gate 4 and §17.2 as they are | `"ignore"`: Route, Re-review and Advance neither read nor wait for CI, whether it is pending, never run, waiting for a workflow approval, cancelled or red. Nothing about CI moves a pull request to `gl:awaiting-author` |
| `ci.approveWhen` | `"policy"`: §13.4, §13.7 and §17.3 as they are | `"approved"`: waiting workflow runs are approved, on every path (plain, after an update, after a push), only while the approval is in force. The trust policy of §13.7 is unchanged and applies on top |

**Approved** is what §13.4 calls in force: the maintainer's latest decision is an approval, on any commit GitHub still counts, or, with
`merge.selfApproval: "committer"`, another committer's of the maintainer's own pull request. `gl:review-passed` is not an approval.

### 21.1 Profiles it refuses

- `ci.approveWhen: "approved"` with `ci.approveBeforeReview: true`: one says CI before any review, the other CI after the approval.
- `ci.approveWhen: "approved"` with Route, Re-review or Advance on and `route.ci` not `"ignore"`: a review stage would wait for CI that nobody
  approves before the review, so a contributor's pull request would never be reviewed.
- `route.ci: "ignore"` without `ci.approveWhen: "approved"`: a run that approves workflow runs, or holds them, ends there and does not route
  the head, so CI would still come before the review.
- `route.ci: "ignore"` with `ci.triage` enabled and its `scope` not `"approved"`: `scope: "all"` triages red CI before Route.
- `ci.approveWhen: "approved"` without `holds: "label"`: the author loop approves no runs.

### 21.2 Route

Route reads the pull request again, then its reviews (`list-pull-reviews`) in place of its checks, and:

- **approved at this head**, or the reviews cannot be read whole: it waits. An approved pull request needs no review stage, and one that may be
  approved is not sent to one.
- **no stage label, not reviewed by GraphLoom at this head**: it moves to its review stage by its kind (§15.2, §15.7, §17.1). Reviewed at this
  head: it waits, since a review graph runs once per head; Re-review and Advance (§16, §17.2) own it.
- **`gl:awaiting-author`** belongs to one of three. It is told from GitHub alone: the red-CI hold comments and GraphLoom's reviews.

| It carries `gl:awaiting-author` because | Then |
| --- | --- |
| Route held it for red CI (a `graphloom-triage-hold` marker of any head), and GraphLoom's latest review, if any, was clean | It is routed on: to its review stage, or, when the clean review is of this very head, its label is removed and the next tick's Advance moves it on |
| GraphLoom's latest review has open items, whatever older hold there is, or there is no hold | It waits for its author; Re-review asks for the next review once they answered |
| The merge queue returned it (§19.5) after the hold, or its comments (more than 1000) cannot be read whole to tell | It waits for its author, as §19.5 says |

The run's reason says that CI was not read, never that it is green. Documents-only pull requests are not routed, as before.

### 21.3 The loop

- An unapproved pull request with no stage label, or on a red-CI hold, is listed for routing at once, under `…@<head12>-route-any` (`-live` unless
  `route.dryRun`). The subject names no CI state, so CI that settles later starts no second run, and it differs from `-route-ok` and
  `-route-red`, so a head that routed or waited before the switch is looked at once more. Re-review's and Advance's subjects (§16.4, §17.2)
  carry `-any` for the same reason. A dry run's success never stands for the live one.
- Runs that await approval do not hold back routing, Re-review or Advance. On an unapproved pull request that nothing else is due on they start
  no run and no comment: `loop decisions` says `runs await approval, and are approved once <author> approved the pull request`.
- With the approval in force, waiting runs are listed under `…@<head12>-ci-approval-…` (§22.4), before the head's review stage. The subject is its own, so
  a run made at the same head before the approval does not stand for it.
- Merge, the merge queue (§14, §19) and CI triage (§18.7) are unchanged: every check must have passed.

### 21.4 Describe and the graph

Describe reads the reviews on every contributor-loop run, for Approve's gate. CI triage runs before Route only on a head that is approved
(§18.7 does nothing on any other), so an unapproved pull request with red CI goes to Route. No node, edge or outcome is new, and the
requirements' text differs only for a profile that sets one of the two.

### 21.5 What follows from it

- **The first tick after the switch.** Each pull request that waited for CI gets its review label. Those that Route put on
  `gl:awaiting-author` for red or cancelled CI are routed on; those that wait on a review's open items stay. The hook reads the reviews of
  a few pull requests per tick (§16.4), so a longer list takes a few ticks.
- **Red CI after the approval** is §18.7, unchanged: an unrelated failure has its failed jobs rerun once with a marker comment; a related one, the same failure
  again, or one past the cap writes nothing, and the pull request waits for a person. The run's `route-waiting` reason and the loop's skip reason
  (`approved by <author>, not merge-ready: …`) say so on the hub; on GitHub only the red checks do.
- **A push or GitHub's branch update after the approval** starts runs that again need approval. If the repository dismisses stale approvals on a push,
  they wait for the maintainer to approve again (or for `merge.reapproveAfterUpdate`, §14.6).
- **An approval kept from an older head** is in force for CI (§13.4), but the new head is not approved: its runs are approved first and it is
  routed on the next tick. If the trust policy refuses the runs, it is held with its comment and is routed once a person approved them.
- **The review graphs** neither wait for CI nor select by it; their report shows the head's check counts as they are, often none.

Verification: `test/ci-after-approval.test.ts` for the profile and its refusals, the loop's subjects in each CI state, Route, Re-review, Advance and
the approval gate; through the controller, `pr-maintain-contributor.approval.test.ts` walks one pull request with red CI and a waiting run from
open through both reviews to the approval, its runs' approval and the merge queue's dry run, and covers red CI after the approval, runs the trust
policy refuses, a red-CI hold routed on and a review's open items left alone.

## 22. The workflow version a waiting run uses (decided 2027-01-01, built in 0.27.0)

A waiting run runs the workflow files of the test merge GitHub made when its event came, not the files the base has now; starting it again later
does not move it to newer ones. Until 0.26.2 Approve held whenever `.github/` on the base had changed since the oldest waiting run was created.
That was wrong in two ways:

- **It held too much.** One harmless change to `.github/` held every approved pull request with a waiting run, and the loop took the held run
  for done, so none was looked at again.
- **It missed a change.** It compared commit dates. A merge queue makes the commit first and moves the branch to it later: a commit dated two hours
  before it landed was not seen by a check for changes since a run created in between, though that run uses the files from before it.

The safety rule stays: a run is never approved unless the workflow files it may use were checked.

### 22.1 Every version a run may use

Approve checks condition 3 of §13.7, and the scripts and local actions of condition 4, on **all** of these. One that fails holds
(`approval-version`), and the reason names the commit and the workflow:

| Version | When |
| --- | --- |
| The base's current one | Always, first, as before (`approval-runner` when it fails) |
| The merge commit the run names | The run uses a reusable workflow of this repository: GitHub then lists it in `referenced_workflows` with the ref `refs/pull/<N>/merge`. Its parents must be a commit of the base branch and this head; the files are read at that commit |
| Every version the base had since the run was created | The run names none. From the version in force 5 minutes before its creation on, by **landing time** (GitHub's repository activity, `list-branch-versions`), every one with another `.github/` than the current |

- **The head bounds it.** A head that already holds a commit of the base gives the head's own files when merged with that commit or an older one. So
  the versions before the head's merge base are left out, when that merge base is itself one of the listed versions. When it is not, it must be an ancestor of the
  version in force when the oldest run was created; a head that holds base commits not shown to have landed by then is held.
- **Uncertain means hold.** An activity list that is cut, has a gap or a forced push, a run that names two merge commits or has no creation time,
  a file that cannot be read whole, or more than 6 versions to check.
- The workflow files are read as a directory, one read per version, not one per file.
- A read counts only for the question it asked: a supervisor's read of another pull request, commit or branch in the same node answers none of Approve's.

### 22.2 A fresh run instead of a hold

When only an older version fails and the current one passes, the run is of no use and a new one would be fine. With both settings on, Approve gets one.

| Setting | Default | Meaning |
| --- | --- | --- |
| `ci.freshRun` | `false`: hold, as above | `true`: merge the base into the pull request's branch, then judge the new head's run as after any update |
| `merge.reapproveBaseMerge` | `false` | `true`: restore the maintainer's approval which that merge dismisses. Without it `ci.freshRun` makes no merge and holds, saying so |

It happens **inside Approve**: the graph has no edge from Approve back to Update, and needs none. In order, each failure holding with its reason:

1. **Before the merge**, all that can be known: both settings; the author allows edits from maintainers; no pending review the new head would supersede
   (`update.skipWhileLabels`); the pull request is open, no draft, at this head, and GitHub says the base merges; the latest decision of `loop.author` is an approval of
   **this very head**, and nobody's is a request for changes; the pull request's own diff is exactly the same in GitHub's test merge; it is not in the
   merge queue; the runner config grants both writes.
2. **The merge**: `update-pull-branch`, always `merge` whatever `update.method` says, bound to the head.
3. **After it**: GitHub accepted this run's own request (an update that was there before, or one whose answer was lost, may be another person's); the new head has exactly two parents, the previous head and a commit of the base; the diff is exactly the same, read again. Otherwise the
   new head is held with neither the approval restored nor its CI approved.
4. **The approval**: once the new head's first run shows, which GitHub starts after it dismissed the approval, the reviews are read again. With
   no run after two waits of 120 s they are read all the same. An
   approval that still stands is left. One is restored only when it is the same review, and GitHub's event says this new head dismissed it. The review's text says why and links the approval it restores.
5. **The runs** of the new head, under the whole policy. A new head is never merged into a second time in one run.

**Exactly the same** is stricter than §14.6: the same files with the same status and file modes, and the same patch, context lines and whitespace included; only line numbers
may move. The changelog is compared like any other file.

**The grants.** The merge needs `github.pushTokenEnv` and the approval `github.approveTokenEnv`. The run sees beforehand which executors the runner config grants,
and holds before the merge when one is missing. A token GitHub refuses is found out only on use: a refused merge changed nothing; a refused approval leaves
the new head held, and its comment says that the approval is gone. The merge brings the base's workflow files into the branch, which GitHub may refuse a token without the permission to
change workflows.

**What it does not do.** It never restores another person's approval (also not one under `merge.selfApproval`), one of an older head, one dismissed by hand, or one on a head with any commit but
this merge. A conflict is not resolved here.

### 22.3 Leftover waiting runs

When a workflow on the base stops running for pull requests, the runs it had started wait on for an approval that nobody will give. GitHub shows each as a
completed `github-actions` check suite, `action_required`, with no check run; it kept an approved, green pull request listed for a CI approval and
Merge waiting.

Such a run, and its suite, is ignored only when the base's current files prove it: the run's event is `pull_request` or `pull_request_target`, and its workflow
file is gone from the base or has neither trigger in its `on:` (a string, a list or a mapping). A file that cannot be read or parsed, a
suite GitHub names no workflow for, one with check runs, and a run of another event still count.

- **The loop** neither lists the pull request for it nor lets it keep a green one from merging.
- **Merge** reads the runs and the base's files only when waiting suites are all that is in the way; its reason says how many it ignored.
- **Approve** neither approves it nor holds for it, and says so. It reads the check suites to see that the run has no check run.

**Such a head is `UNSTABLE`** (0.28.1). GitHub calls a pull request with a leftover run mergeable but `UNSTABLE`, although its rollup of every check and commit
status is a success (read on two approved, green pull requests, 2027-01-01). `UNSTABLE` stands for `CLEAN` only when leftover runs explain it fully:

- at least one leftover run was ignored by the proof above, and every other suite that counts passed, with at least one there;
- nothing else did not pass: for the loop, the rollup is `success`; in a run, `list-commit-statuses` was read whole and no status is pending or failing (none at all is fine);
- every other gate of §14.1 holds. `BLOCKED`, `BEHIND`, `DIRTY` and `UNKNOWN` are refused as before, and so is `UNSTABLE` without a leftover run.

Describe asks this too, from its own reads, because it decides whether the run goes to Merge; a head that fails it goes on as before. Merge proves it again. A clean
head is read as before. The loop lists such a head as `…@<head12>-leftover-queue…` or `…-leftover-merge…`, so an earlier run of the same head, which ended on that state, does
not stand for it. After a removal from the queue the subjects of §19.7 apply unchanged.

The executors do not ask for a merge state, so GitHub decides last. Its documentation has a pull request join a merge queue once the *required* checks passed and says nothing against
`UNSTABLE`; a refusal ends the run as `merge-waiting` with GitHub's reason (§19.4).

Route, Re-review and Advance read CI as before.

### 22.4 The subject, and when a hold is looked at again

`…@<head12>-ci-approval-<version12>-<policy8>`: the object of the base's `.github/`, and a digest of what the policy reads from the profile
(`ci.autoApprove`, `ci.trustedWorkflows`, the protected paths). With `ci.freshRun` the digest also covers `merge.reapproveBaseMerge` and what §22.2 asks of the listing: whether this head
is approved, a request for changes, whether maintainers may edit, and a pending review.

So a pull request held before 0.27.0 is looked at once more, and after that again only when one of these changes, not on every tick. The
name is the same with `ci.approveWhen` `"policy"` and `"approved"`. When the listing cannot say the version, the subject is the one from before 0.27.0.

Not in the subject: a read that failed for a moment (only the next change of any part looks again) and the runner config's grants.

### 22.5 Reads (executor-github 0.22.0)

All read-only and bounded ([executors](design-executors.md)): `get-commit` (a commit's parents and one directory's files), `list-branch-versions` (what a branch pointed to since a time, by landing
time), `referencedCommits` and `checkSuiteId` on `list-workflow-runs`, `mergeCommitSha` on `get-pull`, `exactPatchId`, line counts and, when asked, file modes on
`compare-commits`, and `waitingWorkflows` on `list-pull-states`, which names each waiting suite's workflow and returns those files and the `.github/` version of each base.

### 22.6 Verification

`test/versions.test.ts` (versions, fresh run, leftovers in Approve) and `test/leftover.test.ts` (the trigger, the loop's subjects, Describe and Merge, the unstable head) in the plugin;
`executors/github/src/versions.test.ts` for the reads; through the controller, `pr-maintain-contributor.versions.test.ts`: a change that landed after the run with an older commit
date, a fresh run with its approval restored, the grant missing, a diff that would change, a push on top of the merge, and a leftover run beside a green head; `pr-maintain-contributor.queue.test.ts`: an unstable head with a leftover run, from the listing to the queue, and those refused.

## 23. Reminding an author who does not answer (decided 2027-01-01, built in 0.29.0)

A contributor sometimes does not come back after a review. With `reminder` on, the contributor loop posts one friendly comment after 7 days. After 14 days the pull request is the
maintainer's to decide (finish the change on the same pull request, or announce that it will be closed), and after 30 days it is ready to close. GraphLoom never closes a pull request for this and
never announces that one will be closed. The 14 and 30 day steps are for the maintainer alone: one event each in the hub's inbox (0.30.0, §23.4), and nothing on the pull request.

```json
"reminder": {
  "enabled": true, "dryRun": true,
  "remindDays": 7, "reportDays": 14, "readyToCloseDays": 30,
  "holdLabels": ["on-hold"],
  "judge": { "harness": "claude-code", "model": "haiku" },
  "text": "Hi @{author}, ... [This {what}]({link}) ..."
}
```

It is off by default and needs `holds: "label"`. Everything but `enabled` is optional; the ages are whole days, each larger than the one before; the judge's harness is the issue-fix profile's
`harnesses.reviewer` when not given (a small model is enough). Off, the loop's reads, its subjects and the graph's definition are what they were. The comment is posted with `github.writeTokenEnv`.

### 23.1 The waiting period

**The period starts at the latest review or maintainer's question that the author has not answered.** Any commit, comment, review or thread reply of the author since is an answer. This is read from what
happened on the pull request (`waiting.ts`, shared by the loop and the run), never from `gl:awaiting-author`: most waiting pull requests carry no stage label, and one that carries it may have been answered.

| On the pull request | Asks the author for something |
|---|---|
| GraphLoom's latest review, "Changes requested: n open" | yes; an earlier one no longer counts |
| A clean GraphLoom review, or the maintainer's approval or dismissed decision | no, and it ends what was asked before it |
| The maintainer's request for changes | yes |
| The maintainer's comment, comment review or thread comment without a GraphLoom marker | the judge says (§23.3); the comments of one review count as one |
| GraphLoom's comment that the branch conflicts (holds `conflict`, `update-conflict`, `maintainer-edits`) | yes, while it still conflicts |
| Route's comment that CI is red | yes, while that head's CI is red |
| The merge queue's return to the author (§19.5) | yes, at that head |
| Any other marked comment: holds that wait for the maintainer (`approval-diff`, a missing grant, `changelog`), a CI rerun, a re-approval, the round cap, the reminder itself | no |
| Other reviewers, and bots | no: the rule is about GraphLoom's reviews and the maintainer |

The same hold said again for a head that our merge made does not start the period again.

A **commit** is the author's when they committed it, or when they wrote it and GitHub committed it (its web editor). One of an account GitHub does not know may be theirs and counts as theirs. Our merge of the base names us; our rebase keeps the author's old date. Neither is an
answer, and the author's own merge of the base is one. A commit that comes after the reviewed one in the branch's history is an answer whatever its date. For a plain comment there is no reviewed commit: a
commit made before the comment and pushed after it is not seen as an answer.

### 23.2 What is left out

- the maintainer's own pull requests, always, and those of a deleted account;
- pull requests opened by a bot (0.30.0): one whose account GitHub types `Bot` (`authorIsBot` of `list-pull-activity` and `get-pull`, executor-github 0.25.0), or whose login ends in `[bot]`; no names are listed. The loop and the Remind node both look. Only `reminder` leaves it out; the rest of the contributor loop handles it as before;
- drafts: whoever keeps a pull request a draft does not ask for it to go on;
- on hold: `gl:needs-maintainer`, `merge.blockLabels` and `reminder.holdLabels`. An author who asks for a hold in a comment has answered. No date is read out of a comment;
- where the next step is ours: a review that is pending (`gl:intake-review`, `gl:code-review`, `update.skipWhileLabels`), a place in the merge queue (as the loop lists it), a clean review or an approval with nothing asked since;
- while the intake review's question N1 (is the change needed?) is open in GraphLoom's latest review, whatever else is open and whatever the author replied: the maintainer decides first.

Workflow runs that wait for approval leave nothing out: they are our turn only when no review or question is unanswered.

### 23.3 The Remind node

A reminder check is a run of its own: `Keep <owner>/<repo>#<N> (author reminder check) current.`, Inspect, then **Remind**, a terminal node that exists only with `reminder.enabled`. It is not part of an existing
node because every other path goes through Describe, which sets labels: a reminder check must do nothing else, and its dry run must write nothing. The request names no head, so a merge of the base does
not end it `superseded`.

1. Read the pull request, its reviews, comments, threads and commits, and decide whose turn it is. Nothing old enough, or already reminded: done.
2. Where the newest unanswered messages are the maintainer's plain words, one read-only agent says for each whether it asks the author for something: yes, no or unsure. The newest yes starts the period; after
   a no the message before it counts; **unsure means no reminder**, and the run's result says so; an answer that cannot be used counts as unsure.
3. Read everything again after the judge, after a comment that failed, and when a resume left the reads more than five minutes apart. If the author has answered, or the maintainer wrote something new or edited what was judged, nothing is posted.
4. Post one comment that links the review or comment the period started at, and ends with `<!-- graphloom-author-reminder: <id> -->`.

Outcomes: `reminded`, `not-reminded` (with the reason) and `reminder-dry-run` (with the comment it would post). A read that fails three times, a judge that fails twice, or a comment GitHub refuses, stops the run for the operator; a resume goes on from there.

**Once per period.** The marker names what waits for an answer, and it is looked for on GitHub, in anyone's comment. A reminder that names the newest ask, or was posted after it, has used up the period,
so a second run, a resume or a new installation posts nothing. The comment is GraphLoom's, so it neither answers nor asks. A question the maintainer asks later starts a new period with its own reminder.

The default text, for a review:

> Hi @contributor, thank you for your work on this pull request! [This review](https://github.com/acme/widget/pull/7) is still waiting for an answer from you. Do you plan to continue with it, or would some help be useful? A short reply is enough.

`{what}` is `review` or `comment`. A profile's text must hold `{link}` and may not hold an HTML comment.

### 23.4 The loop

Beside the listing's re-read, one `list-pull-activity` read with `events: true` covers the pull requests that could wait for their author (§23.2, and opened at least `remindDays` ago), 20 a tick; of more, each
tick reads others. The round stays within its eight reads: when the queue's history and the replies of §16.6 are read too, one tick reads two pull requests for a re-review in place of three.

- **A reminder is due:** `github:<owner>/<repo>#<N>@waiting-<newest>-<due>-remind-live` (without `-live` in a dry run), where both parts name a message, such as `r123` or `c456`. So each pair is looked at once, and the
  judge is not asked every tick. One subject starts per tick (an exclusivity group), the longest waiting first.
- **Otherwise a reason:** when the reminder is due, that the author was reminded, that the pull request is the maintainer's to decide (`reportDays`), or ready to close (`readyToCloseDays`). Both later steps come no sooner than
  `reportDays` minus `remindDays` after the reminder.
- **Both later steps are also notices** (0.30.0, [loop design §8.2](design-loop.md#82-events-a-loop-emits)): one `loop.notice` in the hub's inbox per waiting period and step,
  `github:<owner>/<repo>#<N>@waiting-<message>-decide` and `...-close`, where `<message>` is the one the reminder was about. The text says how long the author has not answered, since when, when they were reminded, what the
  maintainer can choose, and links the pull request; it quotes nobody. For example: `acme/widget#7 is yours to decide: its author has not answered for 14 days (since 2027-01-01T12:00:00Z, reminded on 2027-01-08T12:00:00Z).
  Finish the change on the same pull request, or announce that it will be closed: https://github.com/acme/widget/pull/7`. No comment, no label and no close follows. The notice ends by itself about a day after the author answered.
  A GraphLoom older than notices gets the reasons only. With `dryRun` no reminder is posted, and the later steps follow a posted reminder, so a dry run gives no notice; only a pull request reminded
  before `dryRun` was turned on still gets its own.

**First run.** A pull request that is already past 14 or 30 days and was never reminded gets the reminder first. Its later step follows 7 days after that at the earliest, so nothing is posted and reported in one tick.

Limits: when nobody can tell whether a message asks for something, the pull request is looked at again only after the next message. The loop sees only the newest events of a pull request; what a run decides rests on
reads of its own, and a list it cannot read whole means no reminder. A bot's pull request is read like the others and then left out (§23.2), with that reason in `loop decisions`.

### 23.5 Verification

`test/reminder.test.ts` drives the hook and the node over one model of a pull request: every age and its boundary, each kind of answer and each that is none, each exclusion, N1, the holds, the judge, one reminder per
period over a second run and a resume, the notices, a bot's pull request in the loop and in the node, an answer that comes while the run works, old pull requests, dry run and off. `executors/github/src/activity.test.ts` covers the read and its size; `pr-maintain-contributor.reminder.test.ts`
goes from the real tick to the comment through the controller.
