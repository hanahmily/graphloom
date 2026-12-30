# ci-failure-scan

The hourly scan of a repository's CI failures ([design](../../../docs/design-ci-failure-graph.md), phase 1). One run
scans one UTC hour: it lists the failed workflow runs, reads the failing piece of each failed job's log, groups the
failures by fingerprint and records one summary as the run's result. It is deterministic: **no model, no GitHub write, no
fixing**. Every dispatched job is a read (`list-workflow-runs`, `list-jobs`, `get-job-log` of `executors/github`) or a
command in the run's clone (the ledger and the summary record).

| Node | What it does |
|---|---|
| Scan | The ledger read, then the window's listings (each profile workflow, each failing conclusion), then the jobs of the failing runs still active in the window. A failure belongs to the window its failing job completed in; a job that failed while its run went on belongs to the window the run ended in (unless the ledger already holds it). A window with none ends the run `quiet` here, at zero model cost |
| Extract | One bounded, scrubbed excerpt per failed job (around the first error and the last lines) within `extract.maxBytesPerJob` |
| Cluster | Fingerprints (`kind|unit|signature`, 12 hex), a class (`infra`, `flaky`, `consistent`, `unknown`) and an owner (`repo`, or the pull request's `author`) per cluster |
| Summarize | The summary recorded as the result (at most 11,500 bytes), then the ledger advanced. Outcome `scanned` |

The ledger of failed jobs already read is the Git ref `refs/graphloom/ci-failures` in the run's clone, advanced by
compare-and-swap, one directory per window, trimmed to `ledger.retainDays`. A window scanned again drops what it holds.

## Profile

A profile set: the top-level `project` (`owner/repo`) and `graphs["ci-failure-scan"]` ([`profiles/example.json`](profiles/example.json)).
Read the repository's `.github/workflows` once and list the workflows to watch.

| Key | Default | Meaning |
|---|---|---|
| `ci.scan.workflows[]` | required, 1 to 12 | `{ path: ".github/workflows/<file>.yml", kind: pull_request \| base \| scheduled \| flaky, branches?: [..] }` (`branches`: a base workflow's branches, default `main`, one listing each plus one for its merge queue; on a `pull_request` workflow that also runs on push, the branches whose pushes count as base failures) |
| `ci.scan.conclusions` | `failure`, `timed_out`, `startup_failure` | Conclusions listed |
| `ci.scan.window.maxWindows` | 3 | The lookback cap: a tick offers at most this many windows |
| `ci.scan.window.settleMinutes` | 5 | A window is offered when its end plus this has passed |
| `ci.scan.createdMarginHours` | 12 | How far before the window a run may have been created and still fail in it |
| `ci.scan.maxRuns`, `maxJobs` | 300, 60 | Bounds on runs read for jobs and failed jobs read; a cut is counted and the summary says incomplete |
| `extract.maxBytesPerJob` | 6000 | Excerpt bound |
| `cluster.crossPullThreshold` | 3 | Pull requests (and at least 2 authors) that make a pull request failure the repository's |
| `cluster.similarity` | 0.85 | Parsed, reserved for a later phase |
| `ledger.retainDays` | 14 | |
| `loop` | absent | `{}` marks the profile loopable (the schedule is the loop file's) |

`report` (0.2.0, off): `publish` (default false), `repo` (`owner/name` of the pages repository, required when publishing), `branch`, `keep` (1..10, default 10), `pagesBaseUrl` (https). When on and the runner grants `graphloom.github/publish-report` (`github.reportTokenEnv`), Summarize publishes the day's page `ci/<owner>/<repo>/<yyyy-mm-dd>/index.html` after the summary and before the ledger write; the link ends the run's result. A failed publication is tried twice and is never a stop. Each cluster carries its recurrence (windows, failures and runs of the same fingerprint in the retained windows before this one, from the ledger's `hist/` tree).

`analyze` (0.3.0, off): `enabled` (default false), `minFailures` 3, `minRuns` 2, `horizonDays` 14 (not above `ledger.retainDays`; it is also how far back the history read reaches when Analyze is on), `maxPerRun` 1, `maxPerDay` 3, `flaky` true, `cooldownDays` 7 (a cluster analysed within it is claimed and not analysed again), `harness` (`claude-code`, `codex` or `pi`), `model`, `effort`, `timeoutMs`. After Summarize, for each repository-owned, consistent or flaky, non-infra cluster with `minFailures` failed jobs in `minRuns` runs over the horizon and no claim, the graph claims it in the ledger (`claims/<day>/<fingerprint>`, compare-and-swap, with the day's cap), runs one read-only agent job (`ci-root-cause-v1`) in the run's checkout, and checks every citation: an excerpt quote against what the agent was given, a repository `path:line` and quote against `git show HEAD:<path>`. The run then ends `analyzed` with each cause as established, likely, unknown or unverified (it said more than its citations hold). It needs the runner to serve `graphloom.coding-agent/run` (without it the run says Analyze was skipped); an agent failure is the analysis's result, never a stop.

`analyze.scope` (0.7.0): `"recurring"` (default, the rule above) or `"any"`. The maintainer's rule is that a test that fails once is analysed, to make sure the pull request did not introduce it. With `"any"` a cluster qualifies with a single failed job (class `unknown`) and a pull request author's cluster qualifies too (owner `author`); `minFailures` and `minRuns` still apply as set (they default to 1 and 1 under `any`, 3 and 2 under `recurring`; the live profile sets 1 and 1), infra never qualifies, and the claims, `cooldownDays`, `maxPerRun` and `maxPerDay` bound the spend as before. A pull request's cluster is claimed per pull request (`claims/<day>/<fingerprint>-p<number>`), so a second pull request failing the same test within the cooldown is analysed too, inside the day cap. When more clusters qualify than the caps allow, the repository's go first, then the most recent. For a pull request's cluster the graph reads the files the pull request changed (`list-pull-files`, up to two pull requests, in the Analyze node; without that read grant a pull request's cluster is skipped, not claimed, with a recorded `pullskip-<fingerprint>` command, and the result says it was not analysed; the node goes on with the rest) and gives the agent the pull request's head, its changed files, the failing excerpt and what the graph knows of the base branch (this scan's failures of the same fingerprint by kind, the ledger's earlier count; it holds no record of passing runs, and says so). The `ci-root-cause-v1` result gains `introducedByPull`: `{ verdict: yes | no | unknown | not-applicable, statement, citations }`, cited and checked like the claims: `yes` needs a `pull` citation (a file the pull request changed, checked against the list the agent was given) and a tie of it to the failure (a repository line of a changed file that holds, or an excerpt that names a changed file), with every quote holding, `no` needs an excerpt or repository citation that holds, `unknown` needs none, and a `yes` or `no` whose evidence does not hold is `unverified`. A repository cluster answers `not-applicable`. A pull request's cause is never looked up for coverage and never fixed: Already covered?, Fix, Review and Deliver take only the repository's established causes (a repository cluster of class `unknown` goes through the coverage check and is named "not fixed: one failure does not show it is consistent"), because the pull request's author fixes their own change. The graph still writes no issue, comment, label or review. With `report.publish` the day's page is published a second time after Analyze with an Analysis section (root cause, the answer to the question, open problems) and a file `analysis-<window>.html` beside it that a later scan of the day does not overwrite; a failed publication is tried twice and never a stop. The result line of each such cluster reads `[pull request #N: introduced by its change: yes|no|unknown|unverified (reason)]`. Limits: the answer rests on the changed file list and the code, not on a comparison run (the graph keeps no passing runs), and the agent works in the base head's checkout, not the pull request's head. `profiles/analyze-any.json` is an example. The live profile sets `"analyze": { "enabled": true, "scope": "any", "minFailures": 1, "minRuns": 1, "maxPerRun": 1, "maxPerDay": 3 }`.

`covered` (0.4.0, runs after Analyze for every cause it established): `maxPulls` 100 (the open and the closed listing each), `maxPullReads` 20 (the files of that many open pull requests, titles that name a cluster first), `staleDays` 7 and `fix.cooldownDays` 7 (read here). Each established cluster gets one verdict: `covered-by #N` (a pull request on this graph's branch `graphloom/ci-fix/<fingerprint>`, or whose title names the failing unit and whose files touch a path the analysis cited), `possibly-covered-by` (a title alone or a cited file alone, a closed attempt within the cooldown, a cut or failed read: an unsure answer is never `uncovered`), `fixed-on-base` (a pull request that names it merged after the last failing run) or `uncovered`. The run ends `covered` when none is `uncovered`, else `analyzed` (nothing acts on an uncovered cause yet). It needs the runner to serve `list-pulls` and `list-pull-files` (the read token); without them the run says so and ends `analyzed`. A stale open pull request is reported, never replaced.

`fix` (0.5.0, off; needs `analyze.enabled` and at least one check): `enabled`, `checks` (up to four `{ id, argv, timeoutMs }`: the repository's own commands the graph runs itself), `maxPerDay` 1, `maxInFlight` 1 (parsed; the day cap is what holds), `maxOpenPulls` 2 (no new fix while that many open pull requests are on `graphloom/ci-fix/` branches), `cooldownDays` 7, `flakyReproRuns` 20 (parsed; a flaky cluster is named, not fixed), `harness`, `model`, `effort`, `timeoutMs`. For the first uncovered, consistent cluster of an established cause: the graph claims it in the ledger (`fixes/<day>/<fingerprint>`), one implementer agent (write scope everything but `.github`, `.graphloom`, `.circleci` and agent configuration) writes a regression test and the fix, and the graph proves it itself: the changed files are read back (no protected path, a test file among them, no test deleted), every check passes in the worktree, and at least one fails at the base head with only the new test files applied. A read-only reviewer judges the whole diff against the cause. A verified, approved change is committed on the local branch `graphloom/ci-fix/<fingerprint>` (hooks off, `.graphloom/` left out) with the pull request text, which carries the marker `<!-- graphloom:ci-failure-scan cluster=<fingerprint> -->`, in the delivery evidence; the run ends `proposed` with the branch and commit as its delivery. Anything else ends `unfixed` with the reason.

`deliver` (0.6.0): `mode` `branch` (default: nothing leaves the machine) or `draft-pr`, with `pushRepo` (the fork, `owner/name`, never the project itself), `baseBranch` (one of the scanned base branches: the branch the task's repository ref checks out, which the pull request is opened into) and the fixed `branchPrefix` `graphloom/ci-fix/` and `allowReady` `false` (a ready pull request is never opened by this graph; mode `pr` is refused). `draft-pr` needs `fix.enabled`. After the delivery is accepted, `graphloom.github/publish-branch` puts the branch on `pushRepo` (a branch that does not exist there or stands at the commit; the default and protected branches are refused) and `graphloom.github/create-pull` opens a **draft** pull request from `pushRepo` into `baseBranch` (it reads the open pull requests for that head and base first, and never opens a second). The pushes need the runner config's `github.pushTokenEnv` (contents write on the fork only) and the pull request `github.writeTokenEnv`; without both the run ends `proposed` with the local branch and says what is not granted, and a refused push, an open pull request that is not the run's, or an outcome that stays unknown ends `proposed` the same way.



## The loop

[`loops/banyandb-ci-scan.json`](loops/banyandb-ci-scan.json): `every: "1h"`, `hold: "subject"`, `maxStartsPerTick: 1`,
`maxLiveRuns: 3`, no `maxStartsPerDay`, a `retick` after a `quiet` or `scanned` run. `loopCandidates` offers the last
`maxWindows` settled windows as the subjects `window:<yyyy-mm-ddThhZ>` (oldest first), so a hub that was down catches up
three windows and no more; the hub's one-submission-per-subject rule is the watermark. Enable it by the usual steps:
`graphloom loop add`, `loop enable --dry-run`, `loop enable`.

## By hand

`graphloom hub submit` a task whose request names the window, for example `Scan CI failures for window:2026-12-28T14Z.`, with
`config:` the profile set and `repo:` a clone of the project. The runner config needs `github.tokenEnv` (a token that reads the
repository's Actions); the graph stops before any job, naming that key, when it is not set.

## Rehearsal

`graphloom rehearse` with `--scenario` `quiet`, `happy`, `flaky`, `pr-caused`, `repo-wide`, `mixed` or
`no-run-twice`, on the shipped example profile and the request above. The scenarios are recorded by driving the graph against
sample worlds (`src/samples.ts`), so the replayed reads are what the executors would answer.

Rehearsal (0.6.1; 0.7.0 adds `pr-introduced`: `profiles/analyze-any.json` rehearses a pull request's single failure read, analysed with the pull request's changed files and ended `analyzed` with no covered check, fix or write, `apps/graphloom/test/ci-failure-scan-fix-rehearsal.test.ts`): the shipped example profile rehearses the scan scenarios; the sample profile with `analyze.enabled`, `fix.enabled` and one check (`fixRehearsalConfig()` in `src/rehearsal.ts`) rehearses `fix-branch`, an established cause through Fix, Review and Deliver in branch mode, with `graphloom rehearse --offline --commands run` (the graph's commands run for real in the task's repository; `apps/graphloom/test/ci-failure-scan-fix-rehearsal.test.ts`). A rehearsal of it leaves the local branch `graphloom/ci-fix/<fingerprint>` and the ledger ref in the repository it ran in: rehearse it in a scratch clone.
