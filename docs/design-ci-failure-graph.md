# ci-failure-scan: the hourly scan of CI failures

Status: design proposal, 2026-12-28. Nothing here is built; the maintainer reviews
it before any code. The plugin is `examples/plugins/ci-failure-scan` (planned), the
graph `ci-failure-scan`, the loop `examples/plugins/ci-failure-scan/loops/banyandb-ci-failures.json`
(planned). Terms are in [CONTEXT.md](../CONTEXT.md); the contract of a run is the
[core design](design-typescript-core.md).

The request, in the maintainer's words: "We should design another graph to scan the
CI's failure task, not only in the PR, but also in the flaky and the daily run. It
will run once per hour and summarize. The common issues from the different failures
will provide a comprehensive solution and open the PR. You only scan the failures in
this hour; don't scan all of the failures."

## 1. Goal, non-goals, relations

**Goal.** Once an hour, read the CI failures that happened in the last hour, in pull
request runs, base-branch runs, scheduled (daily) runs and the repository's flaky
workflow; group them by what failed and why; write one summary; and, when a group
recurs and a root cause can be shown from evidence, produce one comprehensive fix
with a test that reproduces it and prepare (or, under an explicit gate, open) the
pull request.

**Non-goals.**

- Scanning history. A scan reads one window of failures, never "all failures" (§2).
- Rerunning a failed check. That is [pr-maintain](design-pr-maintain.md) (it
  classifies a pull request's failed check and reruns it) and stays there; this
  graph never reruns, cancels or approves anything.
- Fixing a failure an open pull request caused. That belongs to its author (§7).
- Filing, commenting on or labelling issues, or commenting on pull requests
  (§4: no GitHub issue writes by default; the one new write is the fix PR, §5).
- Reading artifacts (test reports, coverage, binaries) in phase 1. Logs only.
- Replacing the repository's CI. The graph reads what CI already decided.

**Relations.**

| Neighbour | Relation |
|---|---|
| pr-maintain | Both read workflow runs. pr-maintain acts on one pull request's failed check (rerun, hold); this graph looks across failures and never touches a pull request except the fix PR it opens. Neither coordinates with the other: a rerun is a new attempt of the same run id, which this graph's ledger keys on (`runId:attempt`, §2.3). A rerun that passes is the strongest flaky signal this graph has |
| issue-fix | Source of the fixing machinery, reused, not rewritten (§3.2): the implementer and its test-first rule, verification of findings, the review, the profile (checks, protected paths, regression runners, toolchains), delivery acceptance and the base refresh. issue-fix is driven by an issue; this graph is driven by a recorded root cause (the dossier, §3.2) |
| Review kit | The shared review machinery, `examples/plugins/review-kit/src`, copied byte for byte into the plugin's `src/kit/` ([PR-review design §14](design-pr-review-graph.md#14-the-review-kit)). New code that issue-fix and this graph both need goes there, never into a copy |
| Hub loop | The hourly trigger ([loop design](design-loop.md)): `every: "1h"`, a subject per window, `hold: "subject"`, no daily cap (§9) |
| graphloom-deliver | The default hand-off of a fix (`deliver.mode: "branch"`, §5): the skill re-verifies the branch and pushes only on the user's explicit yes |

## 2. The scope of a scan: this hour only

### 2.1 The window

A **window** is a half-open UTC interval `[start, end)` aligned to the hour
(`2026-12-28T14:00Z` to `15:00Z`). A failure belongs to the window in which its
**failing job completed** (`completedAt` of the failed job, from `list-jobs`), not
the window in which its run was created: a run that started at 13:50 and failed at
14:10 is in the 14:00 window. A run still in progress at `end` is not scanned; it is
found by the window in which it fails. So windows do not overlap, and nothing falls
between them.

### 2.2 The watermark: the hub already keeps it

The loop's subject for a window is `window:<yyyy-mm-ddThhZ>` (the window's start;
for example `window:2026-12-28T14Z`). The hub admits one submission per subject
while it is live or succeeded and not archived ([loop design §7](design-loop.md#7-dedup-and-idempotency)),
so **a window that ran is never run again**, and a window that has not run is offered
again. That is the durable watermark; the plugin keeps no cursor of its own.

The `loopCandidates` hook (pure, no clock but the tick's `now`) offers:

- the last **`window.maxWindows`** (default 3) full windows whose `end + window.settleMinutes`
  (default 5, GitHub lists a finished run a little late) is not after `now`,
  oldest first. The engine drops those the hub already knows;
- nothing older. After a downtime of more than three hours the older windows are
  **not** scanned. The next scan's summary names the gap (`unscanned: <windows>`),
  and the operator can scan one by hand (`graphloom task new ci-failure-scan <owner/repo> --window <start>`).
  The lookback is a hard cap, never "all failures".

A window with a run that stopped (`hold: "subject"`) holds only its own subject; later
windows go on. The loop's `retick: { on: ["quiet", "scanned"], after: "1m" }` starts
the next missing window a minute after a scan ends instead of an hour later, so a
three-window catch-up takes minutes. The retick is bounded by the engine's own rules
([loop design §6.2](design-loop.md#62-run-again-soon-retick)).

### 2.3 What is listed

The Scan node reads, per workflow the profile names, the runs that **completed
unsuccessfully** around the window, then keeps the jobs that failed inside it:

| Source | Profile key | Event kinds | Whose failure |
|---|---|---|---|
| Pull request runs | `ci.scan.workflows[].kind: "pull_request"` | `pull_request`, `pull_request_target` | the author's, unless it recurs across unrelated pull requests (§3.4) |
| Base-branch runs | `kind: "base"` | `push`, `merge_group` on the base branch | the repository's |
| Scheduled runs (the daily or nightly run) | `kind: "scheduled"` | `schedule` | the repository's |
| The flaky-test workflow | `kind: "flaky"` | `schedule`, `workflow_dispatch`, as the workflow has them | the repository's |

Which workflow files fill which kind is **profile data**, confirmed with the
maintainer (§14, question 1); the plugin names no BanyanDB workflow.

- `conclusion` counted: `failure` and `timed_out`. Not counted: `cancelled` (a
  superseded run, or the repository's concurrency cancelling), `skipped`, `neutral`,
  `success`. `startup_failure` is counted as `infra` (§3.3).
- A run's `created` filter is wider than the window by `ci.scan.createdMarginHours`
  (default 12, the longest workflow plus its queue), because GitHub filters by creation,
  not completion; the exact membership test is the job's `completedAt` (§2.1).
- **No failure is scanned twice.** The ledger (§2.4) records every analysed
  `runId:attempt`; a listed failure already in it is dropped before Extract. A rerun
  is a new attempt, so a second failure of the same run id is new evidence, and a
  success of a later attempt is the flaky signal.
- Bounds: at most `ci.scan.maxRuns` (default 300) runs listed and `ci.scan.maxJobs`
  (default 60) failed jobs extracted per scan; what a bound cuts is counted in the
  summary (`cut: 12 jobs`), never dropped silently. A scan that hits the run bound
  says so in its headline.

### 2.4 The ledger

A scan has to recognise a failure it has seen, and a cluster that came back. The
plugin keeps **one ledger per repository**, with the mechanism the review graphs use
([PR-review design §9.1](design-pr-review-graph.md#91-where-the-ledger-lives)): a Git
ref in the operator's clone (`refs/graphloom/ci-failures`), advanced by
compare-and-swap, one section for this graph. It holds, bounded:

- `seen`: `runId:attempt` of every failure scanned, with the window and the cluster
  fingerprint; pruned after `ledger.retainDays` (default 14);
- `clusters`: per fingerprint, first and last seen, the count of failures and distinct
  runs, whether each was a pull request, base, scheduled or flaky failure, the class
  (§3.3), at most three recent excerpts (§3.2), the open fix pull request if any, and
  the claim of a live Analyze or Fix run (§7), and its **pull requests** (§6.5): every number ever linked to the cluster, this graph's or anyone's, with its last seen state, head sha and `updatedAt`;
- `windows`: the scanned windows' counts, for the digest.

The ledger is the graph's own memory of what it **already read**. It is not a rescan:
Analyze (§3.5) reads the ledger's stored excerpts of earlier hours, never GitHub's
logs of earlier hours. One bounded exception is §3.3's flaky refresh, which re-reads
the status of at most `ci.refresh.maxRuns` (default 20) run ids that are already in
the ledger and younger than `ci.refresh.maxAgeHours` (24), by id, to see whether a
later attempt passed. That reads no log and lists nothing.

## 3. The graph

### 3.1 Topology

The graph's nodes, edges, names, start and terminal nodes and required outcomes are
fixed for a run ([graph topology](design-graph-topology.md)); each phase of §13 that
adds a node is a new plugin version, and a run on the old version finishes on it.

```
scan -> extract -> cluster -> summarize -> analyze -> covered -> fix <-> review -> deliver
```

| Node | Model | Requirement (validator recomputes from evidence) | Ends the run |
|---|---|---|---|
| `scan` | none | `window-listed`: the window, the workflows read, every listed run and failed job, the cut counts; `complete` false if a page was cut | **`quiet`** when no failure is in the window after the ledger's dedupe: a successful terminal outcome, no model call, no further job |
| `extract` | none | `excerpts-recorded`: one record per extracted failed job (§3.2) | no |
| `cluster` | none (a model only in §3.4's optional merge, phase 3) | `clusters-recorded`: fingerprints, class, ownership; recomputed by the validator from the excerpts | no |
| `summarize` | none in phase 1 | `summary-recorded`: the scan summary (§4), at most 11,500 bytes; ledger advanced | **`scanned`** when no cluster qualifies for Analyze (§3.5, §7) |
| `analyze` | one bounded read-only agent job per qualifying root-cause group (cap §7) | `root-cause-evidenced`: every claim cites an excerpt or a repository file and line, the validator checks each citation exists | **`analyzed`** when no cause is established |
| `covered` | none; a bounded read-only agent job only for an ambiguous candidate (§6.2) | `coverage-recorded`: every analysed cluster has exactly one verdict (`covered-by`, `possibly-covered-by`, `fixed-on-base`, `uncovered`) with its evidence, recomputed from the recorded reads | **`covered`** when no cluster is `uncovered` |
| `fix` | issue-fix's implementer, test-first | the regression test reproduces on the base and passes after; the profile's checks pass | **`unfixed`** when the implementer cannot reproduce (the cluster stays in the summary) |
| `review` | issue-fix's reviewers and verifiers (kit) | review converged | no |
| `deliver` | none (a read-only acceptance agent) | delivery whole, accepted against the dossier; then by `deliver.mode` (§5) | **`proposed`** |

Outcome labels (`StopSpec.outcome`): `quiet`, `scanned`, `analyzed`, `covered`, `unfixed`,
`proposed`. `quiet` and `scanned` are what the loop's `retick` names. No node is
supervisor-only; the supervisor repairs a failing plugin implementation as for any
graph and may not add a node.

**Phase 1 ships `scan`, `extract`, `cluster`, `summarize` only** (§13): the graph is
deterministic, uses no model, and declares the smallest budgets
(`{ agentInvocations: 2, recoveryReserve: 1 }` as the janitor does, plus a jobs
budget sized from the bounds of §2.3).

### 3.2 Extract: the failing piece only

For each failed job (up to `ci.scan.maxJobs`), `graphloom.github/get-job-log`
(§5.3, read) returns a **bounded** view of the log; the plugin's pure code then
keeps the failing piece:

1. The failing step's section (`##[group]` to the next group), if the step is
   identified by `list-jobs`.
2. Around the first `##[error]` line and the first Go or Ginkgo failure marker
   (`--- FAIL:`, `[FAIL]`, `panic:`, `FAIL\t<package>`, `level=fatal`), at most
   40 lines before and 20 after.
3. The last 30 lines of the log (the exit reason).

The excerpt is at most `extract.maxBytesPerJob` (default 6,000) bytes after:

- **Scrubbing.** GitHub already masks registered secrets as `***`; the plugin also
  removes token shapes (`ghp_`, `github_pat_`, `AKIA`, `Bearer `, `Authorization:`),
  URL credentials, and any line of an environment dump (`env`, `printenv`, `set -x`
  traces with `=`), and replaces them with `[scrubbed]`. A job log of a fork's pull
  request is **untrusted text**: it reaches an agent only as quoted data, never as
  instructions (§3.5).
- **Recorded.** The excerpt, the job id and name, the workflow path, the run id and
  attempt, the head sha and branch, the event, the failed step and `completedAt` go
  into the run's evidence and summary. GitHub deletes logs after its retention window
  (90 days by default; shorter if the repository sets it), so after that the recorded
  excerpt is all the evidence there is. The ledger keeps at most three per cluster.

### 3.3 Cluster: fingerprints, class, ownership

**Fingerprint** (pure, 12 hex of SHA-256 over `<kind>|<unit>|<signature>`):

- `kind`: `test`, `build`, `lint`, `generate`, `timeout`, `infra`;
- `unit`: the failing test (`Test<Name>`, or a Ginkgo spec's full text), else the
  failing step name, never the matrix cell (the cell is an attribute: the same test
  failing on two OSes is one cluster);
- `signature`: the first error line, normalised: timestamps, durations, hex ids,
  pointers, ports, temporary paths, UUIDs, run numbers and line numbers removed or
  replaced by a placeholder; at most 200 characters.

Two fingerprints for one cause (different wording) are merged only by Analyze's model
step, with the evidence cited (§3.5), never by the deterministic cluster.

**Class** of a cluster, from evidence only:

| Class | Evidence |
|---|---|
| `infra` | the runner was lost or the job never started, `startup_failure`, a network or registry error before any repository code ran (rate limit, `connection reset` while pulling, action download failure), a GitHub-side incident. Never analysed for a fix; counted and shown |
| `flaky` | a later attempt of the same run id **passed**, or the same test failed and passed on the same head sha, or it failed in the flaky workflow and passed in its next run, or it failed on a base or scheduled run and passed on the following one without a change to the code it names |
| `consistent` | failed on every attempt of its sha, and on the next base or scheduled run |
| `unknown` | none of the above, the default. A scan does not wait to settle it: the optional status refresh (§2.4) may promote it to `flaky` in a later hour |

**Ownership.**

| Owner | Rule |
|---|---|
| `author` | the failure is from a pull request run, and its fingerprint is not in the repository's set below. It is summarised and **never analysed or fixed** (§7) |
| `repo` | a base, scheduled or flaky-workflow failure; or a pull request failure whose fingerprint is also seen on a base or scheduled run in the ledger horizon, or on at least `cluster.crossPullThreshold` (default 3) pull requests with at least 2 distinct authors, which is the signature of a failure that is not the pulls' own |

The second rule is how pull request failures contribute to "common issues across
failures" without the graph fixing a change that is somebody's work in progress.

### 3.4 Summarize and the optional merge

Summarize writes the scan's summary (§4) from the clusters, deterministically: no
model in phase 1. A later optional read-only job (`summarize.agent`, off by default)
may only rewrite the headline in plain language over the recorded clusters; it
cannot add, remove or reclassify a cluster, and the validator compares the counts.

### 3.5 Analyze: the common root cause

Analyze starts only for a cluster group that **recurs** and is the repository's (§7
lists the thresholds: at least `analyze.minFailures` 3 failures in at least
`analyze.minRuns` 2 runs within `analyze.horizonDays` 14, class `consistent` or
`flaky`, owner `repo`, not `infra`, not claimed, not covered by an open fix pull
request). One read-only agent job per root-cause group (at most `analyze.maxPerRun`,
default 1, the rest wait in the ledger for the next scan) receives:

- the stored excerpts (quoted as data in delimited blocks) of every cluster that may
  share the cause, with dates, runs and classes;
- the repository, read-only, at the base head, with the issue-fix profile's
  context documents.

It returns a record (`ci-root-cause-v1`): the clusters it merges (with the reason),
the root cause in a sentence, each claim with its citations (excerpt id, or
`path:line` at the base head), the proposed change in prose, and a `confidence`
(`established`, `likely`, `unknown`). The validator checks that every citation exists
and that the cited line says what is claimed. Only `established` goes on, to the "already covered?" stage (§6) and then Fix; the
rest end as **`analyzed`** and are in the summary with the reasoning, as a lead for
the maintainer. A claim without a citation is not a finding.

**Scope `any` (decided 2026-12-30, built in 0.7.0).** The maintainer's rule: "If a test
fails once, it should be analyzed, to make sure it is not introduced by the PR." The
profile key `analyze.scope` is `recurring` (the default, the rule above) or `any`. With
`any`, a cluster qualifies with one failed job (class `unknown`) and a pull request
author's cluster (owner `author`) qualifies too; `minFailures` and `minRuns` apply as
the profile sets them (they default to 1 and 1 under `any`; the live profile sets 1 and 1), infra never qualifies, and the claim,
the cooldown and the `maxPerRun` and `maxPerDay` caps bound the spend; the repository's
clusters come first, then the most recent. For an author's cluster the graph reads the
files the pull request changed (`list-pull-files`, in the Analyze node, a failed read
is not retried and the agent is told the files are unknown) and the assignment adds
the pull request's head, its changed files and what the graph knows of the base
branch. The result gains `introducedByPull` (`yes`, `no`, `unknown`, or
`not-applicable` for a repository cluster) with a statement and citations, held like
the claims (a `yes` must cite a file the pull request changed and tie it to the failure by a repository line of a changed file or an excerpt with its `path:line`; a pull request's cluster is claimed per pull request, `<fingerprint>-p<number>`; a `yes` or `no` whose
evidence does not hold is `unverified`). Only a repository cluster's established cause
goes on to Already covered? and Fix: a pull request's cause stays a lead in the result
and on the day's page (published again after Analyze, with an `analysis-<window>.html`
beside it), because the author fixes their own change, and the graph writes no issue,
comment or label in any mode. The graph keeps no passing runs, so whether the test
passed on the base branch is judged from the code and the ledger's failure counts, not
from a comparison run; a `no` rests on that cited evidence.

### 3.6 Fix and Deliver: in this graph, not handed to issue-fix

Both run only for a cluster the `covered` stage (§6) found `uncovered`.

Three options:

| Option | For | Against |
|---|---|---|
| A. Hand the cluster to issue-fix: this graph files an issue and the issue-fix loop picks it up | no new fix code | issue-fix starts from an issue, so this needs GitHub issue writes (§4 says no), a second loop, a label protocol, and a run starting a run's work through a third party; the dossier's excerpts would be cut to an issue body's 4,000 characters |
| B. Fix and Deliver in this graph, reusing issue-fix's machinery through the review kit (**recommended**) | the evidence stays in one place (the dossier is the requirement); no issue is written; the maintainer's one gate (§5) covers one PR path; the fixing code is vendored, not copied | the plugin takes a larger kit surface; a fix run is long, so scans must not wait for it (§9) |
| C. A second graph `ci-failure-fix` that reads the ledger | short scan runs, fix runs apart | the loop hook is pure and cannot read a Git ref ledger; it needs a new read executor and a second plugin before there is evidence the fix is wanted |

**Recommendation: B**, in phased steps (§13: no fix at all in phase 1), with C as the
named way out if fix runs prove to starve scans (§14, question 4). Reuse, concretely:
`fixprofile.ts` (the profile and its checks), `runners/` (regression runners),
`integration.ts` (the base refresh and the resolver), the implementer's assignment
and the test-first rule ([issue-fix, test-first fixes](design-issue-fix-graph.md#test-first-fixes-of-behavioral-findings-0180)),
the review aspects and verifiers (`aspects.ts`, `leads.ts`), delivery acceptance
([issue-fix, Delivery acceptance](design-issue-fix-graph.md#delivery-acceptance-0400)).
What is new is the **dossier**: the record Analyze produced, written into the run's
evidence and into `.graphloom/ci/dossier.json` outside the delivered commit (as the
issues file is, [issue-fix](design-issue-fix-graph.md#the-issues-file)), which takes
the place of the issue text. The implementer's job is: reproduce the failure in a
test that fails at the base, fix the cause, make the test pass, with the cluster's
excerpts as the symptom. Delivery acceptance compares the change against the
dossier's cause and acceptance statements instead of an issue's words.

One comprehensive fix per run: a root-cause group that merges several fingerprints is
one change with one test per fingerprint it claims to cover. A change that cannot
cover all of them says which it covers, and the rest stay open in the ledger.

### 3.7 Fixing a flaky failure: reproduce, fix, prove (decided 2027-01-02, built in 0.8.0)

The maintainer's goal is pull requests that merge sooner. A graph that names the failures
and fixes none has not met it, and on a real repository almost every failure is a flaky
test or the platform: analyses come back `likely` (a spec that broadcasts right after
registering two nodes without checking both are active), `unknown` (a cluster that fails
to create) or a single occurrence (class `unknown`). Until 0.8.0 Fix acted only on a
consistent cluster whose cause was `established`, so no fix was ever proposed. 0.8.0 adds
a way to act on the rest that rests on evidence **the graph makes itself**, never on the
agent's claim. It is off unless the profile sets `fix.scope`; every guardrail of §3.6, §5
and §6 stays (no issue, comment or label write; no workflow or agent configuration
edited; a draft pull request at most; an author's cause never fixed; `fix.maxPerDay`,
`fix.maxOpenPulls`, the cooldown, the covered-by check and a reviewer's approval).

**Scope.** `fix.scope` says which clusters Fix may act on:

| `fix.scope` | Fix acts on |
|---|---|
| `established` (default) | only a consistent failure with an established cause: today's rule, unchanged |
| `reproduced` | also a repository failure of a test whose failure **the graph reproduced**, whatever the analysis said (`established`, `likely`, `unverified` or `unknown`) and whatever the class (`flaky`, `consistent` or a single `unknown`) |
| `likely` | also a cause the analysis called `likely` (or `established`) that did **not** reproduce by repetition, when the implementer's regression test fails deterministically at the base |

Never in any scope: a pull request author's cluster; an **infrastructure** failure (class or kind
`infra`; on the routes that reproduce also a signature, excerpt or analysed cause that names a cluster, registry, runner,
download or rate limit: kubeadm, `kind create cluster`, image pulls, name resolution and the
like, "not the repository's code"; an established, consistent cause is exempt from these words and fixed as before); a cluster of a kind with no declared reproduction command;
a unit that is not a test name (a step such as `Run e2e tests`). Only deterministic test and
build flakiness in the repository's own code or tests is in scope, and the result says why
each cluster was left.

**Reproduce (in the Fix node, before the implementer).** A deterministic sequence of commands
in the run's worktree at the base head, per candidate, recorded as evidence (the fixed-size jobs budget counts four for each of at most six candidates):

0. `fixcheck-<fp>`: a dry run of the fix claim (`fix.maxPerDay`, the cooldown): when no fix could follow, nothing is reproduced and the reproduction's slot and cooldown are not spent; a refused day cap ends the candidates of the run.
1. `reproclaim-<fp>`: the reproduction is claimed in the ledger (tree `repros/<day>/<fp>`,
   `fix.repro.maxPerDay` a day, once in `fix.cooldownDays`), so a failure that does not reproduce
   neither repeats its forty runs every scan nor takes a fix's slot (`fix.maxPerDay`).
2. `locate-<fp>` (when the template has `{package}`): the one package whose tracked
   `*_test.go` defines `func <Test>(`; none, or several, is "not fixed" with that reason.
3. `repro-<fp>`: the profile's command for the cluster's kind, with `{test}` (the top-level Go test of the
   unit) and `{package}` filled in, run `fix.flakyReproRuns` times one after another (each with
   `fix.repro.runTimeoutMs`, a hung run counts as a failure, no run starts past the job's deadline). A run
   that exits 0 passed; one that cannot build or finds no test (`[build failed]`, `no tests to run`)
   **errored** (so does exit 126 or 127, a missing toolchain, and a Go module download failure) and is neither a pass nor a failure; any other failed. The result is `runs`, `passed`, `failed`,
   `errored` and the tail of the first failing run. The counts must add up and the measurement
   must come **before** the implementer's result in the evidence; both are checked by the validator.
   `failed >= 1` with at most a quarter of the runs errored is **reproduced**; the cluster then takes the fix claim of §3.6.
   No failure in the runs is "not fixed: did not reproduce in N runs", except in scope `likely` for a `likely` or
   `established` cause, which goes on with a regression test (below).

The graph also compares the first failing run's output with the cluster's signature (lines normalised alike) and tells the implementer and the reviewer whether it holds: a local failure that is another one (a port in use, a leftover file, a missing dependency) is not the CI failure, and a reviewer must then find that the change does not address the cause unless shown otherwise. A mismatch does not end the attempt by itself, since a local log may word the same failure differently.

The command is one run, not `-count=N`: the graph repeats it, so one hung or crashed run cannot
hide the others, and `-count=1` (the profile parser requires it of a `go test` template) keeps Go's test cache out of the
measurement. The job runs in the worktree as `fix.checks` do (read-only: a test that writes into the
worktree fails the job, which is a defect of the test), under the run's own sandbox; the graph adds no
confinement of its own.

**Prove.** For a reproduced failure the implementer needs no regression test that fails at the base:
the measured rate is the base proof. After its change the graph runs all `fix.checks`, then the **same
command** `fix.flakyReproRuns x fix.repro.verifyFactor` times (default 20 x 3 = 60): **none** may
fail or error, and all must finish (a verification the deadline cut short is not proof; the first failure ends the runs early, since it settles the attempt). For a `likely`
cause that did not reproduce, today's rule is the proof (a new test file that fails at the base with
only the tests applied) plus the same verification runs with the change. An established,
consistent cause is proved as before, with no repetition.

**Hard checks on the diff** (read off the staged diff of the whole change before any reviewer is
asked; the attempt ends `unfixed` with the reason): a test, a benchmark or a spec removed, a skip
added to a test file (`t.Skip`, `Skip(`, `XIt`, `.skip(`, `@Disabled`, ...; a line only moved is not one) or a `t.Skip(`/`ginkgo.Skip(` added in any file (a helper can skip its caller), an assertion removed from a
test file (more assertion lines removed than added in it), a test file deleted. The graph also
notices, without ending the attempt, a sleep added, a timeout or duration line changed and a retry
added; these go to the reviewer and into the pull request text.

**Reviewer.** The read-only reviewer of a flaky fix is shown the graph's measurement (failures at the
base, passes with the change) and the notices, and must answer `masksSymptom` in the
`ci-fix-review-v1` result: true when the change hides the failure (a blind sleep, a retry, a skip, a
longer timeout without a reason, a weakened or removed assertion) instead of fixing its cause.
The graph approves only on `approve`, `addressesCause: true`, `masksSymptom: false` and no `high`
finding; an answer without `masksSymptom` is not an approval.

**Delivery** is unchanged (`branch`, or `draft-pr` into the fork). The pull request text states the
evidence (`Evidence: reproduced at the base: 6/20 runs failed; with the change 60/60 runs pass`, the
command, that the analysis called the cause `likely` and not established, the notices). Fixes count
against the same caps, and Already covered? runs for every cluster Fix may act on (not only the
established ones), so an open pull request that already names the test is `covered-by`.

**Result.** Each analysed cluster gets one line saying why it was or was not fixed: `fixed: reproduced at the
base: 6/20 runs failed; with the change 60/60 runs pass`, `not fixed: infrastructure (...)`,
`not fixed: did not reproduce in 20 runs`, `not fixed: covered-by #N (...)`, `not fixed: cause likely, not
established (fix.scope "established")`, `not fixed: no reproduction command for a build failure`, and so on. The lines
end the result text, which keeps its tail whole and cuts the front to fit. (The day's report page is published
before Fix and is not updated with them.)

**Budgets.** At most `fix.repro.maxPerDay` reproductions a day (no other is started once the claim is refused for the day), at most six candidates tried a run (the rest are named "not attempted"), one
fix attempt a run. The jobs budget gains four per candidate and two.

## 4. Where the summary goes

| Option | For | Against |
|---|---|---|
| A. The run's result and the hub's digest and inbox only | no write of any kind; works today (`graphloom hub digest --loop <name> --since 10h`) | a summary lives only on the operator's machine |
| B. One rolling GitHub tracking issue updated per scan | visible to everyone | **an issue write**; the maintainer said pr-maintain must not file issues; an hourly edit notifies subscribers; one more write token scope |
| C. A page in the pr-reports pages repository, through `graphloom.github/publish-report` ([executors](design-executors.md)) | shared and linkable, as the review graphs' reports are; no issue; the executor already exists with its own token | the page repository is public; the executor keeps at most 10 published heads of a parent path |

**Recommendation: A in phase 1, A plus C from phase 2.** The run result always holds the
summary. With `report.publish: true` a non-quiet scan also publishes one page per
UTC day at `ci/<owner>-<repo>/<yyyy-mm-dd>/index.html`: each scan rewrites the day's
page with its section added (rebuilt from the ledger's `windows`), a quiet scan
writes nothing, and the executor's `keep` (at most 10) bounds the days kept. The
digest and inbox carry the headline and the link. **This graph writes no GitHub issue,
comment, label or review, by default and in every mode of §5.** An operator who
wants a tracking issue gets it as a separate decision with its own profile key
(`report.trackingIssue`, not designed here, §14 question 3).

The summary has: the window and workflows read; counts (runs listed, failed jobs,
clusters, by kind: pull request, base, scheduled, flaky); each cluster (fingerprint,
the failing unit, class, owner, count and distinct runs, first and last seen, links to
runs and jobs, the key excerpt of five lines, the open fix pull request); what is
new this hour against what recurs from the ledger; the gaps and cuts; and the
analysis and fix status.

## 5. Opening the pull request

The maintainer wants the graph to open the fix PR. A push or pull request to the
upstream needs explicit authorization, so the graph's reach is a **gate in two
places that must both be set**: the profile's `deliver.mode` and the runner
config's grants. Neither alone can push.

### 5.1 `deliver.mode`

| Mode | What happens | Needs |
|---|---|---|
| `branch` (**default**) | the run ends `proposed` with a local branch `graphloom/ci-fix/<fingerprint>` in the run's repository clone, the commit message, and the prepared pull request text (the body with its marker, the dossier summary, the evidence links, the checks that passed) in the result. Nothing leaves the machine | nothing |
| `draft-pr` | pushes that branch to **`deliver.pushRepo`** (the operator's fork or a branch repository, never the upstream's default or a protected branch) with `graphloom.github/push-new-branch`, then opens a **draft** pull request into the upstream's base with `graphloom.github/create-pull` (`draft: true`) | `deliver.mode`, `deliver.pushRepo`, `github.pushTokenEnv`, `github.writeTokenEnv` in the runner config |
| `pr` | as `draft-pr` with a non-draft pull request | the same, plus `deliver.allowReady: true`; **not proposed for any phase now** (§14, question 6) |

`branch` is the same hand-off as an issue-fix run: the
[`graphloom-deliver`](../skills/graphloom-deliver/SKILL.md) skill re-verifies the
delivered branch (commit message, no private references, the repository's checks on a
clean copy) and pushes and opens the pull request only on the user's explicit yes.
`draft-pr` is that decision made ahead of time, by the operator, for this one path:
it moves the explicit authorization into configuration (`deliver.mode` in the
profile, which is part of the pinned input of the run, and the token variables in
`runner.json`, which only the operator can set). A draft is not a request for review:
a maintainer marks it ready. Delivery acceptance (§3.6) runs before any push, in
every mode; a change that fails it goes back to Fix, never to the operator.

### 5.2 Tokens and the plugin

The plugin never sees a token. Every write is an executor action; the executor reads
its credential from the runner config's variable, which the runner serves only to
that package, and the runner redacts tokens from results
([executors](design-executors.md)). Credentials stay separate, as the executor package
splits them today:

| Credential (runner config) | Scope needed | Used for |
|---|---|---|
| `github.tokenEnv` | read: repository contents and metadata, Actions (read) | every Scan, Extract and ledger read |
| `github.pushTokenEnv` | contents write on **`deliver.pushRepo` only** (a fine-grained token on the fork) | `push-new-branch` |
| `github.writeTokenEnv` | pull requests write on the upstream | `create-pull`; the same variable the review graphs post reviews with |
| `github.reportTokenEnv` | contents write on the pr-reports repository | `publish-report` (§4, phase 2) |

If `pushTokenEnv` or `writeTokenEnv` is unset, the executor is served with its write
effect withheld and the Deliver node ends `proposed` with the local branch (as
issue-fix's delivery and pr-maintain's push do): a missing grant is not a failure.
Whether `create-pull` should have a credential of its own, as push and merge do, is
§14, question 5.

### 5.3 The executor actions the graph needs

Existing, used as they are: `get-pull`,
`get-file`, `list-commits`, `create-pull` (with `draft`), `publish-report`, and the
`list-workflow-runs` / `list-check-runs` reads. New, in `executors/github` (a minor
version of the read package, and one addition to the push package):

| Action | Effect | Purpose |
|---|---|---|
| `list-workflow-runs`, **window filters** | read | the existing read gains `created` (`>=start`, `<end`), `status: "completed"`, `conclusion`, `event`, `branch`, `workflowId` or `path`; still paged, with `complete` and GitHub's `totalCount` |
| `list-jobs` | read | the jobs of a run attempt (`GET /actions/runs/{id}/attempts/{n}/jobs`): `id`, `name`, `conclusion`, `startedAt`, `completedAt`, `runnerName`, the steps with their conclusions; bounded pages |
| `get-job-log` | read | one job's log (`GET /actions/jobs/{id}/logs`, which redirects), **streamed and bounded in the executor**: at most `maxBytes` (default 256 KiB, cap 1 MiB) returned as the head, the tail and up to `errorWindows` windows around `##[error]` lines, with `totalBytes`, `truncated` and `expired` (a deleted log is a result, not an error) |
| `list-pulls` with `files`, `get-pull-diff`, `search-pulls` | read | the reads of §6.6: `list-pulls` gains the `files` and merged-since options; the other two are new |
| `push-new-branch` | write (push package) | push a commit to a **new** branch of `deliver.pushRepo`: the branch must not exist or must be at the commit (idempotent), must start with `graphloom/ci-fix/`, never the default or a protected branch, never any repository but the configured one, hooks off, with the push package's other precautions; a failed push is reconciled by reading the remote |

`push-branch` (which moves an existing pull request's head) is unchanged and unused.
The `--offline` stand-ins record the three reads from fixtures and fail
`push-new-branch` as the other writes do.

## 6. Already covered? The stage before Fix

A pull request takes one to two days to merge. A recurring failure therefore keeps
failing on the base, and in every hourly scan, **after** someone has already opened
its fix. A graph that fixed whatever Analyze established would open a second pull
request on the same failure every day. So between Analyze and Fix the graph asks, for
each cluster with an established cause, whether the failure is already being fixed,
already fixed, or was tried and refused. The stage is deterministic first; a model
is used only for an ambiguous candidate.

### 6.1 Verdicts

| Verdict | Meaning | What follows |
|---|---|---|
| `covered-by #N` | an open pull request fixes this cluster | no fix, no pull request. The summary says "being fixed in #N, waiting for merge", links it, and says how long it has been open (§6.5) |
| `possibly-covered-by #N` | a candidate pull request exists but the evidence is not conclusive, even after the agent step | no fix, no pull request. Flagged in the summary and the digest for the maintainer, with the candidate, the cheap signals found and what was missing |
| `fixed-on-base` | the fix is already on the base: the failing runs are older than a merged fix, or the failure no longer reproduces on the current base head | no action. The cluster is marked `resolved` in the ledger and is reopened only if it fails again **after** the merge (§6.3) |
| `uncovered` | none of the above | proceeds to Fix, subject to the caps of §7 |

A cluster has exactly one verdict per scan. `covered-by` and `possibly-covered-by`
make the stage safe by default: an unsure answer never opens a pull request.

### 6.2 Open pull requests: four signals, cheapest first

For each analysed cluster the stage lists the repository's open pull requests once
per scan (shared by all clusters; `list-pulls` with files, §6.6), then matches in this
order and stops at the first conclusive signal:

1. **This graph's marker.** `<!-- graphloom:ci-failure-scan cluster=<fingerprint> -->`
   in a pull request body (every pull request this graph prepares carries it). A
   match is `covered-by` without further reading, whether or not the pull request is
   still on this graph's branch (a maintainer may have taken it over). One marker
   may list several fingerprints (a comprehensive fix, §3.6).
2. **The diff touches what the cluster points at.** The cluster's target set comes
   from the dossier: the failing test's file and package, the files in the cited
   `path:line` locations, the package of the failing step. A pull request whose
   changed file names (no patches) include a target file, or the failing test's own
   file plus a non-test file of the same package, is a **candidate**. A candidate from
   this signal alone is not conclusive.
3. **Title, body and linked issues name it.** The pull request's title, body, linked
   issues (closing keywords, `closes`) and commit subjects, searched for the failing
   test's name, the fingerprint's signature text (normalised as in §6.7) or an
   excerpt's first error line. A match plus signal 2 is `covered-by`; a match alone is
   a candidate.
4. **The agent step.** Only when there is at least one candidate and signals 2 and 3
   do not agree: one read-only agent job per candidate pull request (at most
   `covered.maxAgentJobs` per scan, default 3) receives the cluster's dossier and the
   pull request's **bounded diff** (§6.6), as quoted data, and answers
   `fixes`, `does-not-fix` or `cannot-tell` with citations: the hunk (path and the
   added or removed lines) and the excerpt line or dossier cause it addresses. The
   validator checks that every cited hunk is in the diff the job was given. `fixes`
   with valid citations is `covered-by`; `cannot-tell`, an uncited `fixes`, a diff cut
   by the bound before the cited area, or a failed job is `possibly-covered-by`.
   `does-not-fix` with citations drops the candidate.

No candidate and no marker is `uncovered` for open pull requests. A cluster whose
target set is empty (the dossier named no file) is `possibly-covered-by` if any
candidate exists by signal 3, else `uncovered`.

### 6.3 Merged pull requests and the base

A fix may already be on the base, merged since the failure. Two checks, both
deterministic:

- **By commit.** The ledger holds each cluster's last failing run's head sha and time.
  `list-commits` on the base branch since that time, restricted to the target files
  (`path`), plus `list-pulls` (state merged, merged since the first failing run, files)
  matched by signals 1 to 3: a merged pull request that carries the marker, names the
  failure or touches the target set makes the verdict `fixed-on-base` **if** the last
  failing run's commit is older than its merge (the failure predates the fix).
  Otherwise it is a candidate for the agent step.
- **By reproduction.** For a `consistent` cluster with no merge to point at, and for a
  merged candidate the commit check cannot settle, the stage asks whether the failure
  still reproduces on the **current base head**: a green run of the same job on the
  base after the last failing run is `fixed-on-base`; else, optionally, the profile's
  reproduction command for the cluster's test (`covered.reproduce`, off by default) runs
  once in a confined checkout of the base head. A flaky cluster is never judged by one
  passing run.

A cluster that is `fixed-on-base` and fails again, on a run **after** the merge
commit, is a regression: `uncovered` again, and the summary names the pull request that
was thought to fix it.

### 6.4 Closed, unmerged pull requests

A pull request for the cluster closed without merging (this graph's marker, or matched
as above) is **not reopened and its attempt is not repeated blindly**. The stage reads
the closing facts, bounded (close time, who closed it, its last review comments and
last maintainer comment, up to `covered.maxCommentBytes`), records the reason as one
line in the ledger (`closed-unmerged: <reason or "no reason given">`) and shows it in
the summary. The cluster is `uncovered` again only after `fix.cooldownDays` (§7) **and**
only if it keeps recurring; a Fix that follows gets the closed pull request's diff
summary and the recorded reason in its assignment as what was already tried. Without a
recorded reason the verdict stays `possibly-covered-by #N` until the cooldown passes.

### 6.5 The ledger: one pull request per cluster, until it is over

The ledger of §2.4 keeps, per cluster, the pull requests linked to it:
`{ number, source: "marker" | "diff" | "text" | "agent", state: "open" | "merged" |
"closed", headSha, updatedAt, closedReason? }`, written the first time a signal
links one and refreshed (`get-pull` on the recorded numbers, bounded by
`covered.maxPullReads`) on every scan that sees the cluster. The rules, checked at
Fix's entry and again in Deliver:

- **Once the graph, or anyone, has a pull request for a cluster, the graph never opens
  a second until that one is merged (then the cluster is re-verified, §6.3) or closed
  (then §6.4).** Open includes draft.
- This holds across hourly scans because it reads the ledger, not the run: a scan that
  sees the cluster again finds the recorded `covered-by #N` before it asks GitHub
  anything but the pull request's state.
- **A stale pull request** (open and not updated for `covered.staleDays`, default 7)
  is reported in the summary and digest ("#N open 9 days, last updated 2026-12-19,
  CI failing") and **still opens nothing**. What to do with it (ping its author, close
  it, replace it) is the maintainer's.
- A pull request the ledger does not know is found by signals 1 to 3 on the next scan,
  so one opened by hand an hour ago covers the cluster by the next scan. The window in
  which two could be opened is bounded by the ledger claim (§7): a run claims the
  cluster before Fix, and Deliver repeats the marker and branch search just before it
  creates a pull request.

### 6.6 Reads, bounds and cost

Reads in `executors/github` (all `read`; §5.3 lists the rest):

| Read | Used for | Bounds |
|---|---|---|
| `list-pulls` with `files` | signals 2 and 3, the open set; merged pull requests since a time | state `open` or `merged`; per pull request the changed file names (not patches) up to 300, title, body (with the existing cut flag), `closes`, labels, `updatedAt`, head sha; `covered.maxPulls` (default 100 open, 50 merged) inspected per scan, newest first, `complete` false when there are more, which the summary states |
| `get-pull-diff` (window) | signal 4 and the closed-pull summary | one pull request's patch for named paths, at most `covered.maxDiffBytes` (default 24,000) in total and 6,000 per file, with `patchOmitted` and `truncated` as `list-pull-files` reports them; never the whole diff |
| `search-pulls` by marker | signal 1 outside the listed set, and Deliver's last check | GitHub issue search (`is:pr "graphloom:ci-failure-scan cluster=<fp>" in:body`), one query per cluster, at most 10 results; search is eventually consistent, so it supplements the listed set and the ledger and is never the only check |
| `list-commits` with `path`, `since` | §6.3 | exists |
| `get-pull`, `list-issue-comments` | the ledger refresh and §6.4 | bounded as today |

**Cost.** Everything above is deterministic and model-free except signal 4, which is
bounded to `covered.maxAgentJobs` (default 3) read-only jobs per scan, each over at
most 24 KiB of diff and one dossier, and runs **only for a candidate the cheap signals
left ambiguous**; a scan with no ambiguous candidate costs no tokens here. The reads
are one `list-pulls` listing per scan plus one `get-pull` per recorded pull request (at
most `covered.maxPullReads`, default 20). A scan with no analysed cluster skips the
stage.

### 6.7 What counts as the same failure

Matching a failure to a cluster, and a cluster to a pull request, uses the fingerprint
of §3.3 and these rules. They are plugin code and data, not model judgment:

- Equal fingerprints are the same failure. Two fingerprints are **the same for
  matching** when they have the same `kind` and `unit` and their signatures are equal
  after a second, looser normalisation (file paths reduced to the base name; quoted
  values, numbers of any kind such as counts, sizes, line numbers, durations, ports and
  ids, hex strings, timestamps and temporary directory names replaced by placeholders;
  whitespace collapsed; case ignored), or their signature token sets have a Jaccard
  similarity of at least `cluster.similarity` (default 0.85).
- Line numbers and column offsets never take part. A panic's goroutine ids, stack
  addresses and offsets never take part; the top three **repository** frames of a stack
  (function names, not lines) may.
- A different failing `unit` (another test, another step) is a different failure even
  with an identical message; an identical `unit` with a different `kind` (timeout
  versus assertion) is a different failure.
- A looser match is never a verdict by itself: it makes a **candidate**, and a
  candidate needs signal 2 or 4 before it is `covered-by`. Merging two fingerprints into
  one cause is Analyze's cited decision (§3.5).

## 7. Cost and safety

**Cost model.** The loop starts a run every hour (24 a day). A quiet hour costs a
hub slot for seconds, the Scan reads (about one `list-workflow-runs` page per
workflow, so under ten requests) and **no model tokens**. A non-quiet scan in phases
1 and 2 is still deterministic: reads of jobs and logs (at most 60 log fetches) and
no model. Model cost starts in phase 3 and is bounded by caps counted in the ledger:

| Cap (profile) | Default | Effect when reached |
|---|---|---|
| `analyze.maxPerRun` | 1 | the other root-cause groups wait in the ledger for the next scan |
| `analyze.maxPerDay` | 3 | the run ends `scanned`; the groups are listed as "waiting for budget" |
| `fix.maxPerDay` | 1 | the run ends `analyzed` with the cause recorded |
| `fix.maxInFlight` | 1 | the ledger's claim (below) refuses a second Fix |
| `fix.maxOpenPulls` | 2 | no new Fix while that many open pull requests carry this graph's marker |
| `covered.maxAgentJobs` | 3 | further ambiguous candidates become `possibly-covered-by` |
| `covered.staleDays` | 7 | a stale pull request is reported, never replaced |
| `fix.cooldownDays` | 7 | a cluster whose fix pull request was **closed unmerged** is not fixed again for that long, and then only if it keeps recurring |

The loop has **no daily start cap** (`maxStartsPerDay` omitted), since a cap would
skip windows and leave gaps; `maxStartsPerTick: 1` and `maxLiveRuns: 3` bound the
speed (one fix run and two scans). A **claim** in the ledger (`runId`, claimed at,
expires after 12 hours) is written by Analyze and read by every later Analyze, so
two live runs never analyse or fix the same cluster; a run that dies leaves a claim
that expires.

**Never fix what an open pull request caused.** Ownership `author` (§3.3) is excluded
from Analyze. A cluster that recurs in a pull request run and also on the base is
`repo`; a cluster only ever seen in pull request runs, in fewer than the
cross-pull threshold, is not. The summary says "author-owned" and links the runs;
the graph never comments on the pull request, and pr-maintain's rerun logic is
unchanged by it.

**Protected paths.** Fix uses the issue-fix profile's rules unchanged: the write
scope excludes `protectedPaths` (for example `api/proto`, `go.mod`, `go.sum`,
`.github`) unless a command declares `writes` or the decision record justifies a
scope exception that the delivery check accepts. A CI failure whose fix would need
`.github` (a workflow file) is **always** a summary item for the maintainer, never an
automatic change: a graph that edits the workflows it is scanning is not allowed
(`ci.scan.workflows` paths are added to the protected paths without exception).

**Duplicates.** The `covered` stage (§6) is the check: before Fix and again before Deliver, the graph searches open
pull requests (and, for `cooldownDays`, closed ones) for the marker
`<!-- graphloom:ci-failure-scan cluster=<fingerprint> -->`, which every pull request
body this graph prepares carries, and for the branch `graphloom/ci-fix/<fingerprint>`
in `deliver.pushRepo`. Either found: no new pull request; the ledger links it and the
summary says "fix pull request open: #N". A race between two runs is closed by the
ledger claim and by `create-pull`'s own reconciliation (it refuses to create a
duplicate for a head and base that already has an open pull request).

**Flaky or real, when unsure.** `unknown` is not a licence to fix. The rules:
`consistent` goes to Analyze when it recurs; `flaky` goes to Analyze when it recurs
and the profile allows it (`analyze.flaky: true`, default true), but Fix needs a
**reproduction**: the test must fail at the base in at least one of
`fix.flakyReproRuns` (default 20) repeated runs (with `-race` if CI used it) and pass
all of them after the change; if the implementer cannot reproduce it, the run ends
`unfixed`, the cluster is "flaky, not reproduced" in the summary and stays open in the
ledger. `unknown` never goes to Fix; it is summarised until a status refresh
resolves it or it recurs.

**When a human is involved.** The loop and the graph never ask the operator
routine questions. The maintainer joins at these points only:

- the **summary** itself (digest, inbox, the page): the human decides what is
  wanted;
- a fix in `branch` mode: the maintainer (with the `graphloom-deliver` skill) decides
  whether the branch goes out;
- a draft pull request: the maintainer reviews and marks it ready;
- a **real decision** of the graph (an unusable task or profile, a cluster needing a
  protected path) is a stop with `needs` per
  [core §8.1](design-typescript-core.md#81-when-a-stop-is-the-operators-real-decisions-possible-defects-loops);
  anything else that fails goes to the supervisor, which repairs the plugin or
  environment and re-enters;
- by hand, `graphloom task new ci-failure-scan <owner/repo> --cluster <fingerprint>`
  asks for the Analyze and Fix of one cluster in the ledger regardless of the
  thresholds, as an operator's explicit request (still bounded by `fix.maxInFlight`).

Logs of fork pull requests are untrusted: the Analyze agent is read-only, confined
(no network beyond its harness), reads excerpts as delimited quoted data, and
nothing it returns is run before the checks and the review have judged the change.

## 8. Profile

The profile is the issue-fix profile (checks, protected paths, regression runners,
toolchains, context) with one added section in a profile set,
`graphs["ci-failure-scan"]`, as pr-maintain's is. Planned shape (the plugin refuses an
unknown key):

```jsonc
{
  "project": "apache/skywalking-banyandb",
  "graphs": {
    "ci-failure-scan": {
      "ci": {
        "scan": {
          "workflows": [            // profile data; paths confirmed with the maintainer
            { "path": ".github/workflows/<pr-ci>.yml",   "kind": "pull_request" },
            { "path": ".github/workflows/<base-ci>.yml", "kind": "base", "branches": ["main"] },
            { "path": ".github/workflows/<daily>.yml",   "kind": "scheduled" },
            { "path": ".github/workflows/<flaky>.yml",   "kind": "flaky" }
          ],
          "conclusions": ["failure", "timed_out"],
          "window": { "maxWindows": 3, "settleMinutes": 5 },
          "createdMarginHours": 12, "maxRuns": 300, "maxJobs": 60
        },
        "refresh": { "maxRuns": 20, "maxAgeHours": 24 }
      },
      "extract": { "maxBytesPerJob": 6000 },
      "cluster": { "crossPullThreshold": 3, "similarity": 0.85 },
      "ledger": { "retainDays": 14 },
      "report": { "publish": false, "pagesBaseUrl": null },
      "analyze": { "enabled": false, "minFailures": 3, "minRuns": 2, "horizonDays": 14,
                   "maxPerRun": 1, "maxPerDay": 3, "flaky": true,
                   "scope": "recurring" },   // "any": also a single failure and a pull request's (§3.5)
      "covered": { "maxPulls": 100, "maxPullReads": 20, "maxAgentJobs": 3, "maxDiffBytes": 24000,
                   "maxCommentBytes": 4000, "staleDays": 7, "reproduce": null },
      "fix": { "enabled": false, "maxPerDay": 1, "maxInFlight": 1, "maxOpenPulls": 2,
               "cooldownDays": 7, "flakyReproRuns": 20,
               "scope": "established",          // "reproduced" | "likely": §3.7, needs repro.commands
               "repro": { "commands": { "test": ["go", "test", "-race", "-count=1", "-run", "^{test}$", "{package}"] },
                          "runTimeoutMs": 300000, "verifyFactor": 3, "maxPerDay": 3 } },
      "deliver": { "mode": "branch", "pushRepo": null, "branchPrefix": "graphloom/ci-fix/", "allowReady": false }
    }
  }
}
```

`analyze.enabled` and `fix.enabled` default to false and are refused unless the
plugin version has the node (a phase 1 profile that enables them fails `graphloom
check`, not the run). `deliver.mode` other than `branch` is refused without
`deliver.pushRepo`.

## 9. The loop

```json
{
  "name": "banyandb-ci-failures",
  "every": "1h",
  "graph": "ci-failure-scan",
  "profile": "banyandb",
  "sink": "hub",
  "limits": { "maxStartsPerTick": 1, "maxLiveRuns": 3 },
  "hold": "subject",
  "retick": { "on": ["quiet", "scanned"], "after": "1m" },
  "task": { "request": "Scan CI failures for {key}." }
}
```

`hook: loopCandidates` returns the window subjects of §2.2 (`window:<start>`,
`taskArgs: [start, end]`). The loop file has **no `maxStartsPerDay`**: the maintainer
asked for an hourly scan, and a daily cap would only ever skip an hour. `hold:
"subject"`: a blocked window waits for the operator and holds nothing else, so one
bad window does not stop the line; the ledger's claim rule and `fix.maxInFlight`
keep a stalled run from being doubled. `maxLiveRuns: 3` lets scans proceed while one
fix run lasts hours; the hub's own concurrency limit still applies, and scans are
short. Enabling is by the usual steps: `graphloom loop add`, `loop enable --dry-run`
(decisions only, no run), `loop enable`.

## 10. Rehearsal and verification

- **Fixtures** (`@graphloom/testkit` style, under the plugin's `test/fixtures`):
  anonymised failed-run logs for a Go test failure, a Ginkgo spec failure, a lint
  failure, a build failure, a timeout, a lost runner, a registry rate limit and an
  expired log; runs and jobs JSON; a flaky run whose attempt 2 passed.
- **Unit tests:** window arithmetic (alignment, settle, lookback cap, the hour that
  contains a daylight-saving change is irrelevant because UTC, a run created before
  the window and failing in it, a run failing at exactly `end`); fingerprint
  stability (the same failure with different timestamps, ports and paths has one
  fingerprint; different tests do not); classification and ownership; scrubbing
  (no token shape survives); the same-failure rules of §6.7 (line numbers and timestamps never matter; another unit always does); excerpt bounds; ledger CAS and pruning; the summary's
  byte bound with its cut rule.
- **Rehearsal scenarios** (`graphloom rehearse --offline`, replaying the stand-ins):
  `quiet` (**zero** model invocations and one `list-workflow-runs` read per
  workflow, asserted), `one-cluster`, `flaky`, `pr-caused` (no Analyze), `repo-wide`
  (the same fingerprint on three pull requests), `catch-up` (three windows),
  `duplicate-pr` (the marker is found: no second pull request), `covered-open` (an open pull request touches the target files and names the test: `covered-by`, no Fix), `covered-merged` (merged after the last failing run: `fixed-on-base`; merged before it, with a new failure: `uncovered`), `uncertain` (a candidate the agent cannot decide: `possibly-covered-by`, nothing opened), `closed-unmerged` (reason recorded, no reopen, cooldown honoured), `ledger-persists` (a scan an hour later finds the recorded pull request and opens nothing), `two-scans-no-duplicate` (two scans and a pull request opened by hand between them: still one), `stale-open` (reported, nothing opened), and, from phase 3, from phase 3,
  `analyze-established`, `analyze-unknown` and the fix path. The scenarios are part of
  the shipped-graph hub-rehearsal suite and its tier entry in
  `apps/graphloom/test/tiers.ts`.
- **Verification of each phase:** `npm run typecheck`, the plugin's tests, the kit
  drift tests, `graphloom check` of the profile, a hub rehearsal through `graphloom hub
  submit --rehearsal` on a temporary hub, then `loop enable --dry-run` against the real
  repository with reads only.
- **Not verifiable without a live run:** the real shape and size of the repository's
  logs, GitHub's listing delay (the `settleMinutes`), and the log retention; phase 1
  records them from its first live days before phase 3 builds on them.

## 11. Rollout

1. Executors (§13, phase 0), then the plugin (phase 1) with no loop.
2. `graphloom task new ci-failure-scan <owner/repo> --window <start>` for a few past
   windows by hand, read the summaries, tune the workflow list and bounds.
3. `loop add`, `loop enable --dry-run` for a day, then `loop enable`.
4. Publishing pages (phase 2) after a week of summaries a person has read.
5. Each later phase is off by profile (`analyze.enabled`, `fix.enabled`,
   `deliver.mode: "branch"`), enabled one at a time, one graph deployed and verified
   before the next, as with the other loops.

**Ownership split with pr-maintain.** pr-maintain keeps classification and rerun of a
pull request's failed checks and the stage labels; it files nothing and does not
read this graph's results. This graph keeps cross-failure analysis and the fix
pull request and never reruns. When pr-maintain reruns a check, this graph sees a
new attempt; when a rerun passes, it learns the failure was flaky. If pr-maintain's
rerun classifier later wants the repository's known fingerprints, that is a read of
the ledger in a separate design, not a coupling now. A pull request this graph opens
is an ordinary pull request: pr-maintain's author loop (`loop.author`) may keep it
current like any other, with no change to either graph.

## 12. Open points that are not decisions

- The ledger as a Git ref in the target repository's operator clone requires the
  clone to be the loop's `repo`, as the review graphs' ledger does; a run on a hub
  without that clone stops with an environment `needs`.
- GitHub's rate limit: a scan's reads are bounded (300 runs, 60 logs), and the
  executors honour rate-limit headers as the loop design requires.
- Artifacts (JUnit, Ginkgo JSON reports) would sharpen fingerprints; not in scope.

## 13. Build plan

Small pull requests, each independently useful. The graph is deterministic until
phase 3.

| Phase | Content | Done when |
|---|---|---|
| 0 | `executors/github`: `list-workflow-runs` window filters, `list-jobs`, `get-job-log`, their `--offline` stand-ins and tests; the design doc for the actions in [executors](design-executors.md) | the three reads pass their tests on fixtures |
| 1 | Plugin 0.1.0: `scan`, `extract`, `cluster`, `summarize`; profile parser; `loopCandidates` hook; loop file; rehearsal scenarios `quiet`, `one-cluster`, `flaky`, `pr-caused`, `catch-up`; no model, no ledger writes beyond the seen-set | a hand-run and a dry-run loop produce summaries on the real repository |
| 2 | The ledger (cross-window recurrence, flaky refresh by id), `report.publish` through `publish-report`, the digest headline | a week of summaries; recurrence visible |
| 3 | `analyze` with `ci-root-cause-v1`, claims in the ledger, the caps; `analyzed` outcome | analyses cite evidence a maintainer agrees with |
| 4 | `covered` (§6: deterministic signals, the pull-request reads, the ledger's pull-request records; the agent step may follow in 4b), then `fix`, `review`, `deliver` in `branch` mode through the kit (the dossier), delivery acceptance, duplicate marker | one reproduced fix on a real recurring cluster, branch only |
| 5 | `deliver.mode: "draft-pr"`: `push-new-branch`, `create-pull` use, the two token grants | one draft pull request opened on a fork and reviewed |
| 6 | `pr` mode, only after a separate decision | decided by the maintainer; **not built** (mode `pr` is refused by the profile; see the history row of phase 5) |

Each phase that changes a graph's shape bumps the plugin's minor version, regenerates
the manifest (`npm run manifest -w <plugin>`), vendors the kit, and adds its version
history line to this document.

## 14. Decisions needed from the maintainer

1. **Which workflows and branches** fill the four kinds (pull request CI, base-branch
   CI, the daily run, the flaky workflow), and whether the base branch is only `main`.
   Recommendation: list them as profile data after a one-time read of
   `.github/workflows` and its schedules; the plugin names none.
2. **Scope of "failure".** Recommendation: `failure` and `timed_out` only; cancelled
   runs and skipped jobs are not failures; `startup_failure` and lost runners are
   counted as `infra` and never analysed.
3. **Summary destination.** Recommendation: run result, hub digest and inbox in
   phase 1; one pr-reports page per UTC day from phase 2; **no GitHub issue writes**
   (no tracking issue, comment or label). Say if you want a rolling tracking issue
   after all, as a separate opt-in.
4. **Fix inside this graph (B)** with the ledger claim and `maxLiveRuns: 3`, rather
   than handing clusters to issue-fix through issues (A) or a second graph (C).
   Recommendation: B, revisited if fix runs starve the hourly scans.
5. **The pull request path.** Recommendation: `deliver.mode: "branch"` by default and
   through phase 4; `draft-pr` in phase 5 with a **fork-only** push token
   (`pushTokenEnv`) and the existing `writeTokenEnv` for `create-pull`; or a
   dedicated credential for `create-pull` like push and merge have (more setup, a
   narrower token). Which?
6. **Never `pr` (ready for review) automatically.** Recommendation: not built; a draft
   is always marked ready by a person.
7. **Thresholds for Analyze and Fix:** 3 failures in 2 distinct runs within 14 days,
   owner `repo`; 1 fix and 3 analyses a day, at most 2 open fix pull requests, a 7-day
   cooldown after a closed pull request. Recommendation: these defaults, in the
   profile, tuned after phase 2's summaries.
8. **Pull request failures that are not the pull request's own** (the same
   fingerprint on 3 pull requests by at least 2 authors, or also on the base):
   treated as the repository's. Recommendation: yes, as §3.3.
9. **Flaky tests:** analyse them, and fix only with a reproduction (fails at least
   once in 20 repeated runs at the base, never after). Recommendation: yes. Or
   summary-only for flaky failures until the maintainer says otherwise?
10. **Lookback cap:** 3 windows (3 hours) after downtime, older windows named as a gap
    and scanned by hand only. Recommendation: 3.
11. **Where the ledger lives:** a Git ref in the loop's clone, as the review graphs'
    ledger. Recommendation: yes.
12. **Workflow files are never edited** by an automatic fix; a failure that needs one
    is a summary item. Recommendation: yes (§7).
13. **What counts as the same failure** (§6.7): equal fingerprint, or same `kind` and
    `unit` with a signature equal after the looser normalisation, or token similarity
    at least 0.85; line numbers, timestamps, ports and ids never matter, another
    failing test or step always does; a looser match is only a candidate. Recommendation:
    these rules, with `cluster.similarity` tunable.
14. **Already covered?** (§6): verdicts `covered-by`, `possibly-covered-by`,
    `fixed-on-base`, `uncovered`; an unsure answer never opens a pull request; once any
    pull request exists for a cluster, no second until it is merged (re-verified) or
    closed (cooldown, reason recorded); a stale pull request (7 days) is reported and
    replaced by nothing. Recommendation: yes, as written. Is 7 days the right staleness,
    and may the optional reproduction command (`covered.reproduce`) run a test on the
    base head?
15. **Approval to build phase 0 and 1** (the three read actions and the deterministic
    graph, no model, no write), in that order, as separate pull requests.
    Recommendation: approve phase 0 and 1 now; hold phases 3 to 6 until the first week
    of summaries has been read.

## History

- 2026-12-28: proposed.
- 2026-12-29: phase 0 built (executor-github 0.17.0): `list-workflow-runs` window filters (`createdFrom`, `createdBefore`, `status`, `conclusion`, `event`, `branch`, `workflow`; `headSha` optional, an unbounded listing refused), `list-jobs` and `get-job-log` (streamed, bounded, scrubbed, `expired` a result), with `--offline` stand-ins ([executors](design-executors.md)). The maintainer approved phases 0 and 1 with decisions 1 to 14 as recommended.
- 2026-12-29: phase 1 built (`examples/plugins/ci-failure-scan` 0.1.0, off until an operator enables its loop): Scan, Extract, Cluster, Summarize, deterministic, no model and no GitHub write; the summary is the run's result, outcomes `quiet` (ends at Scan) and `scanned`; the seen-set ledger is the ref `refs/graphloom/ci-failures` of the loop clone; the shipped loop file `loops/banyandb-ci-scan.json`. Choices the design left open, and where phase 1 is narrower than the design: (1) `task new ci-failure-scan --window` (a `prepareTask` hook) is not built; a window by hand is a task whose request names `window:<yyyy-mm-ddThhZ>`. (2) The `flaky` class is "the same job passed in a later attempt of a listed failed run"; `consistent` is "failed in every attempt read"; recurrence across windows is the ledger's phase 2. (3) Ownership is computed within one scan (a pull request failure is the repository's when it also failed on a base, scheduled or flaky run of the scan, or on `cluster.crossPullThreshold` pull requests by at least two authors). (4) `cluster.similarity` is parsed and reserved. (5) The seen key is `<runId>-<attempt>-<jobId>` under the window's directory, and a read looks at that window's directory only. (6) The summary is recorded by a command that writes its report file, so the evidence holds the whole text (up to 64 KiB). (7) The later phases' profile sections are accepted only in their off state, so a profile written ahead of them is refused when it turns one on. (8) The rehearsal scenarios are `quiet`, `happy` (the design's `one-cluster`, named for the shipped-graph smoke test), `flaky`, `pr-caused`, `repo-wide`, `mixed` and `no-run-twice` (the design's `catch-up` is the window arithmetic of the unit tests, since a scenario is one run). (9) A job that failed while its run went on (another job still running) is not listed in its window, since a run has no failing conclusion until it ends; the window the run ended in takes it, from the failed jobs that completed up to `ci.scan.createdMarginHours` before it, unless the ledger already holds it (a scan of the earlier window that ran after the run ended read it): the ledger read therefore covers the scanned window and the hours before it. (10) A base workflow is also listed once for its merge queue (`event: merge_group`, whose head branches are not the base branch's name), and a pull request workflow that also runs on push may name `branches`: a push to one of them is a base failure, a push to any other branch its author's. (11) Deduplication reads the ledger once at the start of a run, so two scans of overlapping catch-up windows that run at the same time (`maxLiveRuns: 3`) can both summarize a deferred failure that qualifies for both windows; in phase 1 that costs a duplicated line in two summaries, and phase 2's claim rule is the answer before anything acts on a failure. (12) The failure signature of a lint or build step is the first tool diagnostic (`file.go:88:2: message`) when the step's own error line is only an exit code.
- 2026-12-29: phase 2 built (`ci-failure-scan` 0.2.0; the topology is unchanged): the ledger gains `hist/<window>/<fingerprint>-<run>-<attempt>-<job>` (one entry per failed job, so a rescan unions), aggregated by the read script into one line per fingerprint (at most 150 lines, so the report stays within its capacity) over `ledger.retainDays` windows before the scanned one, so each cluster carries a recurrence (`priorWindows`, `priorFailures`, `priorRuns`, `firstWindow`) and the headline says "N new, M recurring"; the day's earlier headlines are read from the ledger's `windows/` tree; `report.publish` (default off, `report.repo` required) publishes the day's page through `graphloom.github/publish-report` (own credential `github.reportTokenEnv`) after the summary and before the ledger write, a failed publication is tried twice and never a stop. Deviations: (1) the flaky refresh by id (`ci.refresh`) is parsed but not built; the page is rebuilt from the ledger's headlines plus the current scan's detail, not from earlier scans' clusters. (2) The claim rule for deferred failures (history row 11) stays open: nothing acts on a failure yet, so it is built with phase 3's claims. (3) The page is one `index.html` of at most 150,000 bytes; a larger one is skipped. (4) The page path is `ci/<owner>/<repo>/<yyyy-mm-dd>` (the design's `<owner>-<repo>` is ambiguous across repositories). (5) Two scans of one day that run at the same time each rewrite the day's page from the ledger as they read it, so the later finisher's page wins; the ledger's headlines, not the page, are the record, and the next scan rebuilds it.
- 2026-12-29: phase 3 built (`ci-failure-scan` 0.3.0; node `analyze`, requirement `root-cause-evidenced`, outcome `analyzed`; off until `analyze.enabled`): after Summarize, a qualifying cluster (the repository's, consistent or flaky, not infra, `minFailures` failed jobs in `minRuns` runs counting the ledger history over `horizonDays`, not claimed) is claimed in the ledger (`claims/<day>/<fingerprint>`, one compare-and-swap with the day's cap `maxPerDay` and the cooldown), analysed by one read-only agent job (`ci-root-cause-v1`, at most `maxPerRun`, at most six candidates tried a run) and its citations are checked by the graph (excerpt quotes against the text the agent was given, repository `path:line` and quote by `git show HEAD:<path>`). Verdicts: `established`, `likely`, `unknown`, and `unverified` (the agent said more than its citations hold; a claim without a citation is not a finding). Deviations: (1) `analyze.cooldownDays` (default 7) is new: the claim's lifetime, standing for "not claimed". (2) The claim day is the scanned window's UTC day, so a catch-up scan spends its own day's cap. (3) The cluster-merge agent step of §3.4 is not built; the agent may list other clusters it finds to share the cause (`merges`, of at most three it is shown). (4) Phase 3 ends every analysed run `analyzed`; routing `established` causes on to Covered and Fix is phase 4. (5) The rehearsal scenarios `analyze-established` and `analyze-unknown` are not shipped: a rehearsal replays the shipped (analyze-off) profile only; the analysis flow is covered by the plugin's simulated-run tests and the validator's qualification cases. (6) The agent's result record is matched to its cluster by the job's dispatch key (`analyze-<fingerprint>`). (7) Without `graphloom.coding-agent/run` on the runner the run ends `scanned` saying Analyze was skipped. (8) A cluster's runs for the threshold are the larger of this scan's and the history's distinct runs (the history keeps no run ids to union with, and a run whose attempts failed in two windows must not count twice): a lower bound, so a claim is never spent on a recurrence that may be one run. (9) `analyze.horizonDays` must not exceed `ledger.retainDays` only when `analyze.enabled`; Pi receives `analyze.model` as `modelId` and no effort. (10) `analyze.maxPerDay` times `analyze.cooldownDays` is at most 100 (the ledger read prints at most 100 active claims); the citation check writes its lines to the report file and reads each line up to 1,200 characters, a quote is at most 400.
- 2026-12-29: phase 4a built (`ci-failure-scan` 0.4.0; node `covered`, requirement `coverage-recorded`, outcome `covered`): after Analyze, each cause Analyze established gets one verdict (§6.1) from the repository's open and closed pull request lists and the files of the likely open ones, recomputed by the validator from the reads. Deviations from §6: (1) `list-pulls` carries no body, so signal 1 (the marker) is this graph's branch `graphloom/ci-fix/<fingerprint>`, and signal 3 reads the title only; `get-pull` is not read for bodies. (2) The "search-pulls" and "get-pull-diff" reads and the agent step (§6.2.4) are not built: a candidate that is not conclusive is `possibly-covered-by`, which opens nothing; `covered.maxAgentJobs`, `maxDiffBytes`, `maxCommentBytes` and `reproduce` are refused. (3) The ledger holds no pull request records (§6.5): coverage is recomputed from GitHub each scan, and the analysis claim (cooldown) keeps a cluster from being analysed again meanwhile. (4) `fixed-on-base` is by a merged pull request naming the cluster (branch or title) merged after the last failing run; the base-head reproduction check is not built. (5) The closed list is the latest `covered.maxPulls` closed pull requests, so an old closed attempt is not seen; closed-unmerged within `fix.cooldownDays` is `possibly-covered-by` (no reason is read). (6) Without a Fix node in this version, an `uncovered` cause ends the run `analyzed` and says so; phases 4b and 5 add Fix, Review and Deliver after this stage. (7) A pull request counts as conclusive only when it targets one of the scan's base branches (the base workflows' branches, else `main`); one that targets another branch is `possibly-covered-by`, and a merge into another branch is not a fix of the base. A cut file list, or a failed read of the files of a pull request that would have been read, makes the verdict `possibly-covered-by`; open pull requests beyond `covered.maxPullReads` are not read, so a fix whose title does not name the failing unit and that is not among the newest is found only by its branch.
- 2026-12-29: phase 4b built (`ci-failure-scan` 0.5.0; nodes `fix`, `review`, `deliver`, requirements `fix-settled`, `review-converged`, `delivery-whole`, outcomes `unfixed` and `proposed`; off until `fix.enabled`): the uncovered, consistent cluster of an established cause is claimed (`fixes/<day>/<fingerprint>` in the ledger, with `fix.maxPerDay` and the cooldown), one implementer agent writes the regression test and the change, the graph proves it with its own commands (§3.6), a read-only reviewer judges the diff, and `branch` mode commits it on the local branch `graphloom/ci-fix/<fingerprint>` with the pull request text (marker included) in the delivery evidence. Deviations: (1) Fix, Review and Deliver are this plugin's own small implementation, not issue-fix's machinery through the review kit (no dossier file, no delivery-acceptance agent: the reviewer's verdict on the whole diff against the cause and the graph's own checks stand for it); the kit is not touched. (2) The proof is the profile's `fix.checks` run by the graph: at the base head with only the new test files applied (at least one must fail) and in the worktree (all must pass), so the implementer's own claim is never the evidence; a flaky cluster is named and not fixed (the repeated reproduction of §3.6 is not built; `flakyReproRuns` is parsed only). (3) The edge review to fix exists for the topology of later versions but is not taken: a review that asks for changes ends the attempt `unfixed` with the findings. (4) `fix.maxInFlight` is parsed and the day cap is what holds; `fix.maxOpenPulls` counts the open pull requests on this graph's branches from the coverage check's listing. (5) A fix refused by the claim or the cap ends `analyzed`, a fix the graph could not prove ends `unfixed`; a delivery ends `proposed` with `delivery { branch, commit }`. (6) Protected paths (`.github/`, `.circleci/`, `.graphloom/`, `.claude/`, `.codex/`, Jenkinsfile, `.gitlab-ci.yml`, `AGENTS.md`, `CLAUDE.md`) are checked twice: the implementer's write scope forbids the first four and the graph reads the changed files back.
- 2026-12-29: phase 5 built (`ci-failure-scan` 0.6.0; off until `deliver.mode: "draft-pr"`): after the delivery is accepted the branch is pushed to `deliver.pushRepo` and a draft pull request is opened into `deliver.baseBranch`. Deviations: (1) the push is the existing `graphloom.github/publish-branch` (issue-fix's: a branch that does not exist or stands at the run's own commit, never the default or a protected branch, reconciled by reading the remote), not a new `push-new-branch`: it already has the guarantees §5.3 asks for, and the executor package is not changed; the fork-only and prefix rules are the plugin's (the profile refuses a `pushRepo` equal to the project, the branch is always `graphloom/ci-fix/<fingerprint>`) and `delivery-whole` fails a push to any other repository, branch or commit. (2) `create-pull` reads the open pull requests for the head and base before it opens one (the duplicate search of the stage before Fix having run in this same run); an open pull request that is not the run's ends `proposed` with the reason. (3) `deliver.baseBranch` is required and must be one of the scanned base branches; the graph cannot see which branch the task's repository ref checks out, so the operator sets that ref to `baseBranch` (a fix proved against another head would open a pull request carrying unrelated commits; it is a draft, and the pull request text names the base commit it was proved on). (4) Never a non-draft pull request: `allowReady` must stay false and mode `pr` is refused (§14, question 6; phase 6 is not built). (5) Missing grants are not a failure: the run ends `proposed` with the local branch, saying which grant is missing. The push and the pull request are separate executor jobs of the Deliver node after its receipt, so a resume reads the results before it writes again.
- 2026-12-29: the fix path rehearsed through the real controller (`ci-failure-scan` 0.6.1, no behavior change): scenario `fix-branch` for the sample profile with `analyze` and `fix` on, replayed with `--commands run` (the claim, citation check, status, base and worktree checks, diff and local commit run for real; the three agents are stand-in replies and the implementer's files its effects). All nine receipts were minted by the real validators and the run ended `proposed` with the branch `graphloom/ci-fix/<fingerprint>` on the base head; no defect found. Stubbed commands cannot rehearse this path (the stand-in writes no report file, which the status, diff and deliver commands use), so it is a `--commands run` scenario in its own test (`apps/graphloom/test/ci-failure-scan-fix-rehearsal.test.ts`, tier group `ci-failure-scan`), not a scenario of the shipped-graph hub suite. A rehearsal leaves the branch and the ledger ref in the repository it ran in. The `draft-pr` delivery is not rehearsed (its two writes need the push and pull request grants).
- 2026-12-30: `analyze.scope: "any"` (`ci-failure-scan` 0.7.0; the topology is unchanged; off unless the profile sets it): the maintainer decided that a test that fails once is analysed, to make sure the pull request did not introduce it. With `any` a single failure (class `unknown`) and a pull request author's cluster qualify (thresholds as the profile sets, infra never, the repository's first then the most recent under the same claims and caps); an author's cluster gets the pull request's head, its changed files (a `list-pull-files` read in Analyze, `onFailure: return`; a pull request's cluster is skipped with a recorded command, not claimed, when the runner does not serve it) and the base-branch facts the graph has, and the `ci-root-cause-v1` result gains `introducedByPull` (`yes` / `no` / `unknown` / `not-applicable`, statement, citations; a new `pull` citation source names a changed file), judged like the claims and checked by `root-cause-evidenced`. Already covered? and Fix take only the repository's established causes (`establishedOf` requires owner `repo`), so no author's cause is fixed or looked up; a repository cluster of class `unknown` is covered-checked and named not fixed. With `report.publish` and `scope: any` the day's page is published a second time after Analyze with an Analysis section and `analysis-<window>.html` (analysis stage, two attempts, never a stop; a profile with the default scope publishes the one page as before). Deviations: (1) the analysis file is the only way the answer survives a later scan of the day, which rewrites `index.html` from the ledger's headlines (deviation 5 of phase 2 stands). (2) No passing-run record exists, so "passed on the base branch" is not read from CI; the agent judges from the code and is told so. Rehearsal scenario `pr-introduced` (`profiles/analyze-any.json`).
- 2027-01-02: fixing flaky failures (`ci-failure-scan` 0.8.0; the topology is unchanged; off unless the profile sets `fix.scope`): the maintainer's goal is pull requests that merge sooner and a graph that cannot fix a failed job has not met it; real results were `likely`, `unknown` or single occurrences, so nothing was ever fixed. `fix.scope` `reproduced` lets Fix act on a repository test failure the graph **reproduced itself** (a repeated run of the profile's `fix.repro.commands.<kind>` template at the base head, `fix.flakyReproRuns` runs, its own ledger claim `repros/`, the package found by a `git grep`), proved after the change by the same command `flakyReproRuns x verifyFactor` times with no failure; `likely` also takes a likely cause that did not reproduce, proved by a regression test that fails at the base plus the same verification. Infrastructure, an author's cluster, a kind with no command and a unit that is no test are never fixed and the result says why, one line per analysed cluster (§3.7). Hard checks on the diff (no test, spec or assertion removed, no skip added) end the attempt before the reviewer, who must also answer `masksSymptom` and is shown the statistics. Already covered? now looks up every cluster Fix may act on. Deviations: (1) reproduction and proof are steps of the Fix node (commands `reproclaim-`, `locate-`, `repro-`, `verify-`), not a new stage: the topology is fixed per run and the node's requirement already covers "the failure is proved fixed". (2) The repeated command is not confined by the graph (as `fix.checks` are not); it runs in the worktree under the run's sandbox and is read-only for the job. (3) The day's page is not updated with the fix lines (it is published before Fix). (4) A cluster whose failure depends on the CI environment (a service container, a cluster, a quota) may not reproduce locally and is then "not fixed: did not reproduce"; that is the intended limit. (5) The proof's strength follows the base rate: a flake that failed 1 of 20 runs passes sixty runs with an unfixed change about 5% of the time, so the proof narrows the doubt and the reviewer and the maintainer decide; a run killed by `runTimeoutMs` counts as a failed run (a hang is a flake's shape), and `sameFailure` is advice to the agents, not a gate. Rehearsal scenario `fix-flaky` (`apps/graphloom/test/ci-failure-scan-fix-rehearsal.test.ts`): a shell stand-in for the test command that fails every third run while the bug is there, twenty runs (six fail) at the base, sixty with the change (none fail), through the real controller.
