# pr-maintain: keeping an open pull request current

Status: built in pr-maintain 0.1.0 (`examples/plugins/pr-maintain`).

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
refused). It never merges; auto-merge or a maintainer does that. A pull request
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

## 2. What the controller, SDK and CLI learn

Nothing about pull requests. pr-maintain uses only generic pieces:

| Piece | Where | Generic meaning |
|---|---|---|
| `refresh_base` with `branch` | controller ([core §21](design-typescript-core.md#21-refreshing-a-runs-base)) | Fetch a named branch of the base's remote; with `rebase`, move the run onto it |
| `StopSpec.nothingToDeliver` | SDK, controller, hub | A success that leaves nothing on the run's branch to deliver; the hub's event shows "nothing to deliver" instead of `git log … graphloom/<run>` |
| `HubObservation.runBase` | SDK, controller, hub | The run's current base commit once a refresh moved it; the success event's `git log` starts there, so it lists only the run's own commits (also fixes issue-fix's events after Integrate moved the base) |
| `graphloom.github/push-branch` | `executors/github`, its own unrestricted package | A narrow write: move a pull request's own head branch to a commit, with a lease (§9) |
| `graphloom.github/list-pull-states` | `executors/github` | Read the open pull requests with GitHub's merge state, one GraphQL query per page |
| `github.pushTokenEnv` | runner config | The operator's grant of pushes (§9) |

What a pull request is, when one needs maintenance, and how the graph picks its
subjects all belong to the plugin. The plugin declares them as data, in its
`loopCandidates` hook, its `prepareTask` hook and its validators.

## 3. The graph

Four nodes in a chain: `inspect` (start, terminal) → `integrate` → `check` → `push`
(terminal). Inspect is terminal so a run with nothing to do ends there.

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
touching anything.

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
- The pull requests are in the issue-fix profile's `project` (`owner/name`).
- The definition uses the issue-fix profile's environment (checks and preparation),
  toolchains, budgets (over pr-maintain's own small defaults), implementer harness
  (the resolver) and supervisor preference. It leaves out the `ocr` check, which is
  issue-fix's code reviewer's tool, found beside issue-fix's own plugin; pr-maintain
  never runs it.

`examples/plugins/pr-maintain/profiles/example.json` is an example set for a Go
repository.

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
`pushed`, `superseded`, `up-to-date`, `mergeable` or `closed`. The hub shows
`succeeded (<label>)` with the result as an info event, "nothing to deliver",
without a `git log` of the run's branch. The stops are `rebase needs the
maintainer` (with the question `integration-conflict`), `checks fail on the rebased
pull request`, `pushing not enabled`, `push refused`, `push outcome unknown`, `pull
request cannot be inspected` and `pull request cannot be integrated` (a fetch or a
git job failed since the operator's latest resume; one that failed before it is
tried once more), `rebased commits cannot be composed`, and `incompatible task`.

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
(`examples/plugins/review-kit/src`). issue-fix, pr-review and pr-design-review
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
