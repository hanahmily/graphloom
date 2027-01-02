# Built-in and plugin-owned executors

Status: accepted design, 2026-09-24; implemented: the executor contract, the
packaged GitHub executor, the coding-agent harness with its child-operation
protocol, and supervisor recovery through executors. Pins currently cover executor
identity and code digest; schemas, runtime, and grants are not yet part of the pin.
This specializes the [TypeScript core design](design-typescript-core.md).

## Driver scope

The coding-agent harness described here launches worker sessions under standalone
controller ownership. Proposed [agent-host mode](design-agent-host.md) instead
binds compatible implementation jobs to an existing session using durable work
offers and claims. Built-in/custom executors, child-operation evidence, validation,
and independent reviewers still use this design's lifecycle. Its host-facing MCP
service is separate from the existing MCP bridge serving tools to a launched job.
Native host actions have only the enforcement and accounting coverage explicitly
negotiated at attachment; they do not inherit isolation from this job protocol.

## Ownership

Plugins own domain execution logic. The controller owns admission, durable
lifecycle, budgets, cancellation, and acceptance. GraphLoom supplies built-in
executors for common needs, including GitHub. Plugins may reuse them, compose
their results, or supply their own implementations through the same interface.
The controller does not implement GitHub queries or label classification rules.

| Module | Responsibility |
|---|---|
| Graph callbacks | Decide what work to run and interpret recorded results; filter issues and classify known labels using ordinary pure functions |
| Executor | Perform actual I/O or computation, including API requests, commands, and agent invocation; return typed results |
| Controller | Admit work, record intent/result, enforce scope and limits, manage execution processes, and supply recovery evidence |
| Supervisor | Diagnose failures and request retries, alternative executors, or qualified repairs within fixed steps and authority |

An executor is an implementation of a bounded job, not another graph step.
Fetching issues, filtering them, and classifying labels can support one existing
stage. Ambiguous labels may call for an agent job as normal domain behavior.

## Built-in and custom implementations

Provide built-ins as versioned packages included with the standard installation,
starting with common GitHub access alongside existing agent/command execution.
Their implementation runs outside the controller process, just like custom code.
Built-ins are conveniences, not a privileged or closed catalog of allowed work.

The initial GitHub interface should support listing/fetching issues and pull
requests, bounded pagination, and normalized results. Follow with explicitly
requested writes such as creating a PR or adding a comment. Query and label
policies remain plugin code. Return pagination cursors and completeness metadata;
a page of results must not masquerade as every matching issue. Surface rate limits
and retry timing rather than hiding unbounded retries inside the executor.

Use distinct qualified identities, for example `graphloom.github/list-issues`
and `acme.github/select-candidates`. Resolve them through explicit imports or
bindings; a custom executor must never silently shadow a built-in name. A plugin
can explicitly select a custom implementation when the built-in cannot satisfy it.
Both receive only their admitted inputs, credential bindings, and execution scope.
Installing code does not grant permission to use new accounts or perform writes.

### Built-in executor packages

Built-in executor packages live under `executors/<name>/`, one npm workspace
each. A package depends only on `@graphloom/sdk`, the same boundary a graph
plugin has. The host composes it; the package never imports the runner,
controller, or supervisor. To add one:

1. Create `executors/<name>/` exporting `executors: ExecutorDefinition[]` from
   an entry module. Qualify every id as `graphloom.<name>/<operation>`.
2. Export an `ExecutorPackageManifest` that lists the entry module, the executor
   ids, the credential binding names it reads, and the non-secret `configEnv`
   names it accepts. Optionally export a helper that turns package-specific
   operator settings into an `ExecutorBinding`, like `githubBinding`.
3. Test executors in-process through the SDK contract. Put tests that need the
   executor process, the controller, or a live service in the host
   (`apps/graphloom/test`).

The coding-agent package drives Claude Code, Codex, and Pi through the shared
`@graphloom/agent-harness` library (process groups, stream protocols, session
capture, failure classification). Its build vendors the library into
`dist/vendor/agent-harness/`, so the package digest a run pins also covers the
harness code. A harness change is therefore an executor change that needs
`--update-executors` on a run that pinned the earlier bytes
([supervisor harnesses](design-supervisor-harnesses.md) §3.2).

The operator serves packages through `createBuiltinExecutorRunner` in
`@graphloom/runner`:

```ts
createBuiltinExecutorRunner({
  packages: [{ manifest: githubExecutorPackage, ...githubBinding({ token, allowWrites: true }) }],
  fallback: agentRunner,
});
```

The runner rejects ids outside `graphloom.`, ids served by two packages, and
credentials or configuration a manifest did not declare. Each package gets its
own executor process. That process receives only its bound credentials over
stdin, its declared configuration, and its effect grant, which defaults to
`read`. Every non-empty bound credential is redacted from job results, and an
empty credential is rejected. A job that outlasts the binding's `timeoutMs`,
or the runner's default of 30 seconds when the binding sets none, fails.
A job may ask for its own wall clock with `JobSpec.timeoutMs`; the runner
clamps it to the binding's `maxTimeoutMs` (default: `timeoutMs`, so a job may
ask for less but not more) and passes the result to the executor as
`ctx.timeoutMs`, so an executor with its own watchdogs keeps them shorter.

On a timeout or a run stop, the runner sends the executor process SIGTERM.
That aborts the executor's `signal` and refuses the tool and model requests it
is still waiting on, so it can stop processes it started in their own process
groups, such as an agent CLI and its commands. The job settles only when the
process has exited, or after a 10-second grace, when it is killed. Processes an
executor leaves behind after ignoring its signal are not tracked. A timed-out
job settles as `failed` with `failureKind: "timeout"`, whatever the executor
answers while it stops; a `sessionRef` and the evidence of a failed try it
reports within the grace are kept, so the controller can continue the session
([timeout continuation](design-typescript-core.md#job-wall-clock-and-timeout-continuation)).
A success it reports after its wall clock ran out is not accepted: the job
keeps its session but not its evidence. The grace is best effort for that last
report. An executor with a session directory may also report a session as soon
as it is saved there (`ctx.keepSession(ref)`, a `session` message from the
executor process); the job keeps the newest one when the executor is killed
before it reports again. The coding-agent harnesses report theirs this way
during each turn.

The process runs under Node's permission model. It may read only its own
package and the dependencies Node resolves for it. File writes, child
processes, worker threads, native addons, and WASI are denied. The runner
refuses to start built-in packages on a Node release without a stable
permission model (below 22.13) rather than run them unconfined.

The host does not restrict where a built-in package connects. Node's
permission model had no network scope before Node 25; from Node 25 it denies
network unless `--allow-net` is given, so the runner passes `--allow-net` to a
Node that knows the flag (`sandboxNodeArgs`, `packages/runner/src/sandbox.ts`). Built-in packages are first-party code that
contacts only its configured API URL. Untrusted executors that need egress
limits require an OS-level sandbox, which this runner does not provide.

A manifest may declare `isolation: "unrestricted"` for work the sandbox cannot
host, such as a coding agent that edits the worktree and runs commands. Such a
package runs with the user's full permissions and environment, and the runner
refuses to serve it unless the operator's binding sets `allowUnrestricted`.
The controller still admits its tool calls, budgets, cancellation, and
evidence, but it cannot confine what the package does on the machine. It
detects worktree writes outside the job's `writeScope` after the fact, as
described below, but not effects elsewhere on the machine.

`@graphloom/executor-github` (`executors/github`) is the first built-in package:

- Reads (effect `read`): `graphloom.github/list-issues`, `list-pulls` (0.14.0: each item carries `closes`, the issues its title and body close, as `get-pull` does),
  `get-issue`, `get-pull`, `get-viewer` (the authenticated login), `get-file`, `list-issue-comments`, `list-issue-timeline` (the
  `cross-referenced` and `closed` events of an issue, bounded: a cross-reference
  names its source number, state and, for a pull request, whether it merged,
  its title, and `closes`: the issues its title and body close with GitHub's
  closing keywords, read from the whole text as lower-case `owner/repo#N`;
  other events are counted in `excludedEvents`), `list-issue-closing-pulls` (the
  pull requests GitHub records as closing an issue, GraphQL
  `closedByPullRequestsReferences` with closed ones: number, repository, state
  `open`, `closed` or `merged`, head branch), `list-issue-relations` (0.4.0: up
  to 100 issues in one GraphQL query, each with its state, creation time,
  milestone and due date, `blockedBy` total with the first 20 blockers' number,
  repository and state, and its sub-issue count; an unknown issue fails the
  read), `list-milestone-open-issues` (0.4.0: GraphQL milestones, open, closed
  or all, with `dueOn`, their open issues' count, pull requests not counted,
  and the oldest few numbers, bounded pages), `list-labels`, and
  `list-milestones`. `list-issues` also takes an `assignee` (a login, `none` or
  `*`, GitHub's own filter). The pull request snapshot reads are `list-pull-files`
  (status, previous path of a rename, counts, patch, and `patchOmitted` when
  GitHub dropped a patch for size), `list-pull-commits`, `list-pull-reviews`,
  `list-pull-review-comments`, `list-check-runs` (for a commit sha), `list-check-suites`
  (0.6.0: a commit's check suites with status and conclusion; `action_required` marks
  workflow runs waiting for a maintainer's approval, which have no check runs yet; since 0.21.2
  each also has `checkRuns`, how many check runs it has, beside its `app`, null when GitHub does not say),
  `list-commit-statuses` (0.11.0: a commit's combined status and each context, `GET .../commits/{sha}/status`),
  `list-workflow-runs` (0.7.0: a head commit's workflow runs, `GET /actions/runs?head_sha=`,
  each with `id`, `name`, `event`, `status`, `conclusion` (`action_required` while it
  waits for a maintainer), workflow `path`, `headSha`, `headBranch`, `runAttempt`,
  `workflowId`, `headRepository` and `createdAt`; paged, with `complete` and GitHub's
  `totalCount`, which a caller compares since GitHub caps a filtered list; 0.13.0: an
  optional `waitMs` (at most 120 s, and three quarters of the job's timeout) with `pollMs`
  (default 5 s) waits for a head's first run, GitHub creating them a little after a push:
  it reads again until one shows, then once more, and a head with none answers an empty
  complete list, `waited: { reads, appeared }`;
  0.17.0: `headSha` is optional and the read also filters one created window and kind of run
  (docs/design-ci-failure-graph.md §5.3): `createdFrom` (inclusive) and `createdBefore`
  (exclusive; GitHub's range includes its end, so the read drops a run created exactly then
  and says `filteredOut`), `status`, `conclusion` (GitHub filters it through `status`, and
  it is compared again), `event`, `branch` and `workflow` (an id, a file name or a
  `.github/workflows/<file>` path, read through the workflow's own endpoint); a listing
  with none of `headSha`, `createdFrom` and `createdBefore` is refused, and each item also
  carries `updatedAt`, `runStartedAt`, the `actor`'s login and `pullNumbers` (the pull
  requests GitHub links to the run, at most 10)),
  `list-jobs` (0.17.0: a run's jobs, `GET /actions/runs/{id}/jobs?filter=latest` or one
  `attempt`'s `.../attempts/{n}/jobs`, each with `conclusion`, `startedAt`, `completedAt`,
  `runnerName`, `headSha` and its first 100 steps with their conclusions
  (`stepsTruncated`); paged, with `complete` and `totalCount`),
  `get-job-log` (0.17.0: one job's log, `GET /actions/jobs/{id}/logs`, which redirects to
  the stored log; **streamed and bounded in the executor**, never held: the whole log
  when it fits `maxBytes` (default 256 KiB, at most 1 MiB), else its head, its tail and
  up to `errorWindows` (default 5, at most 20) windows of `beforeLines` and `afterLines`
  around `##[error]`, `--- FAIL:`, `[FAIL]`, `panic:`, `FAIL\t` and `level=fatal` lines,
  with `totalBytes`, `totalLines`, `truncated`, `scanTruncated` (the stream was stopped
  after 32 MiB) and the count of markers; a line past 2,000 characters is cut. Secret
  shapes are scrubbed line by line before anything is kept: GitHub tokens, `AKIA` keys,
  JWTs, `Bearer` tokens, credentials in a URL, `Authorization` headers, `*TOKEN*`,
  `*SECRET*` and `*PASSWORD*` assignments, private key blocks and `NAME=value` environment
  lines become `[scrubbed]`. A log GitHub has deleted (410) is the result `expired: true`,
  not an error; the redirect to the storage host is followed by `fetch`, which drops the authorization header on a cross-origin hop. The
  `--offline` stand-in replays all three from a scenario's recorded reads),
  `list-commits` (0.7.0: a ref's commits, `GET /commits?sha=`, optionally only those
  touching a `path` and `since` a time, each with its sha, committer date and subject;
  paged), and
  `list-review-threads`, which uses GraphQL for resolution and outdated state and
  pages with GraphQL's opaque cursors. `list-pull-states` (0.5.0) lists a repository's open
  pull requests oldest first in one GraphQL query per page of up to 100 (an optional
  `base` branch filter, GraphQL cursors), each with its head branch, commit and
  repository, whether it comes from a fork (`crossRepository`), its base branch and that branch's
  commit (`baseSha`, GraphQL `baseRefOid`), author,
  labels and draft flag, and GitHub's merge state: `mergeable` (`mergeable`,
  `conflicting`, or `unknown` while GitHub computes it) and `mergeState`
  (`mergeStateStatus` lower-cased: `behind` when branch protection requires an
  up-to-date head it does not have, `dirty` on a conflict, `clean`, `blocked`, ...);
  a loop that keeps pull requests current reads it. Since 0.6.0 each item also carries
  `maintainerCanModify`, its `milestone` (number and title, or null), the first 100
  changed `files`' paths with `fileTotal` and `fileRenames` (GraphQL names only a
  rename's new path), and the head commit's `checkSuites` (status and
  conclusion, lower-cased), all in the same one query per page; labels are read up to 50.
  Since 0.21.0 each also says whether its base branch has a merge queue (`mergeQueueEnabled`) and
  carries its entry (`queueEntry`: `state` lower-cased, `position`, `enqueuedAt`, `enqueuer`; null
  when it is not queued), in the same query and at the same cost. Its `reviews` (0.8.0) are GitHub's
  `latestReviews`: each reviewer's last review of any kind, so a comment takes the place of an earlier
  approval, and none for a reviewer who is asked to review again. `opinionatedReviews` (0.21.1) are
  `latestOpinionatedReviews`: each reviewer's latest approval or request for changes, whatever they
  commented since, and none for one whose latest decision was dismissed (null when GitHub gives none);
  one more connection in the same query. Since 0.21.2 each of its `checkSuites` names its `app` and
  its `checkRuns` count too (null when GitHub does not say). What a queue did earlier is
  `list-queue-history` (0.21.0): for up to 50 pull requests by number, in one GraphQL query, the
  additions and removals (`reason` as GitHub spells it, `beforeCommit`: the commit the queue tested)
  oldest first, when the current head appeared (`headSince`), whether the entry was made for it
  (`queueEntry.atHead`), and with `base` that branch's queue; the newest 100 events of each, older ones
  up to `maxPages`, `complete` saying whether that was all
  ([pr-maintain §19.8](design-pr-maintain.md#198-the-executors-executor-github-0210)).
  Two reads say which workflow files a run uses (0.22.0, [pr-maintain §22](design-pr-maintain.md#22-the-workflow-version-a-waiting-run-uses-decided-2027-01-01-built-in-0270)).
  `get-commit` returns a commit, or a branch's head, with its parents and, with `directory`, the text files directly in that directory at it (at most 200
  files and 2,000,000 bytes, by the sizes the directory gives, before any text is asked for; `text: null` with a `reason` for one it does not return; `found: false` for no such commit). `list-branch-versions` returns the
  commits a branch pointed to since a time, newest first, by when each **landed** (`GET /repos/{o}/{r}/activity`): a commit's own dates do not say that with a merge
  queue. With `path`, each says which object is there. `page.complete` is true only when the updates follow one another without a gap up to the branch's
  head and back to `since`; at most 200 versions. With them: `list-workflow-runs` items carry `checkSuiteId` and, for a run with reusable workflows,
  `referencedCommits` (repository, sha, ref); `get-pull` `mergeCommitSha` (GitHub's test merge while open);
  `compare-commits` items `exactPatchId` (whitespace counts), `additions`, `deletions` and, with `modes: true`, each file's `mode` at a head commit and `previousMode` at the merge base, which GitHub's compare does not show; an
  `updated` outcome of `update-pull-branch` says with `sent` whether GitHub accepted that job's own request; and `list-pull-states` with `waitingWorkflows: true` names the
  `workflow` (`event`, `path`) of each suite that waits for approval and returns `bases`: each base branch's head, its `.github` object and those workflow files.
  What it cannot read there is left out or named in a `problem`; only a rate limit fails the listing.
  Two reads say what happened on a pull request since a review (0.23.0, [pr-maintain §16.6](design-pr-maintain.md#166-an-answer-by-a-reply-alone-onreply-decided-2027-01-01-built-in-0280)).
  `list-pull-states` with `authorActivity: true` adds `authorCommentedAt` (when the author last commented, in the conversation or a
  review, among the newest 50 of each; null when not there) and, on each of its `reviews`, `submittedAt` and `opening` (the body's first 300 characters).
  `list-pull-activity` takes up to 20 pull requests by number in one GraphQL query. With `label` it says when that label was last set (`labeledAt`) and which
  reviews were posted on the current head (`headReviews`: id, user, association, time, opening). With `authorComments: true` it lists the author's own comments: id, time,
  and whether each is in the conversation or a thread (with the thread's root comment and review). Empty comments and those with a GraphLoom marker are left out, and no comment's text is returned.
  With `events: true` (0.24.0, [pr-maintain §23](design-pr-maintain.md#23-reminding-an-author-who-does-not-answer-decided-2027-01-01-built-in-0290)) it lists who did what: the newest 8 reviews (state, commit, first line;
  none without a body that decides nothing), 15 comments, 10 thread comments and 15 commits, with id, account, time and the GraphLoom markers in each, never the text. A commit names both its author and its committer, as
  `list-pull-commits` does since 0.24.0 (`committer`: `web-flow` for a commit GitHub made). Since 0.25.0 `authorIsBot: true` there, and in `get-pull`, says that GitHub types the author's account `Bot`
  (GraphQL gives an app's login without its `[bot]`).
  `get-pull` (0.6.0) adds `maintainerCanModify`, GitHub's `mergeable` (true, false on a
  conflict, null while GitHub computes it) and `mergeableState`, and `closes`: the issues
  its title and body close with GitHub's closing keywords, as lower-case `owner/repo#N`. GitHub caps a pull request at 3000 files
  and 250 commits; a list that reaches its cap reports `limitReached` and is
  never `complete`, and a thread whose comments could not all be read is named in
  `incompleteThreads`. All are served by the rehearsal stand-in and
  `testing/fake-github.ts`. The package is pinned by digest, so a run started
  before this version needs `--update-executors` to see them.
- Bodies (0.10.0). A graph decides scope and acceptance from an issue's or pull
  request's text, so a read never cuts one silently. `get-issue`, `get-pull` and
  each `list-issue-comments` item return `body` whole up to GitHub's own maximum
  for a body, 65,536 characters (`MAX_BODY_CHARS`), with `bodyTruncated` and
  `bodyLength` (the whole text's length in characters) beside it; past the maximum
  the body is cut there, ends in `…`, and says so. Reviews, review comments and
  review thread comments carry the same `bodyTruncated` and `bodyLength`, a
  commit of `list-pull-commits` `messageTruncated` and `messageLength`, and
  `update-issue`'s `previous.body` adds `bodyTruncated` and `bodyLength` when it cut
  the old body. A timeline event's pull request title, which is never scope, stays
  bounded to 200 characters and reports `titleTruncated`. Before 0.10.0 every one
  of these texts was cut at 4,000 characters; the bodies of `get-issue`, `get-pull`
  and `list-issue-comments` carried no flag (apache/skywalking#14296, a 5,640-character
  issue whose last section assigned required scope, lost it that way, and the run
  said the issue did not mention it). The fields are additive: every older field keeps
  its name and meaning. The review kit's `textcut.ts` reads the flag for every graph,
  and takes a read without it whose text is exactly 4,000 characters and `…` as cut,
  its length unknown; issue-fix stops on a cut requirement with the question
  `issue-text-cut` ([issue-fix design](design-issue-fix-graph.md#a-cut-requirement-stops-the-run-0370)).
- Writes (effect `write`): `create-issue-comment`, `create-pull`,
  `create-pull-review` (request changes, comment, or approve, with optional
  inline comments), `add-labels`, `remove-labels`, `transition-stage-label` (0.11.0: one
  guarded `PUT .../labels` that replaces the `gl:` stage label bound to the head the caller read,
  with the outcomes `updated`, `reconciled`, `stale` and `moved`; [pr-maintain §15](design-pr-maintain.md#15-route-the-stage-label-of-a-prepared-pull-request-decided-2026-12-18-built-in-080)), `update-issue` (title,
  body, and milestone; a `null` milestone removes it), `approve-workflow-run`
  (0.7.0, below) and `rerun-failed-jobs` (0.18.0, below). The label executors and
  `update-issue` accept either an issue or a pull request number.
- `approve-workflow-run` takes `{ owner, repo, runId, expectedHead, idempotencyKey }`
  and approves one workflow run that waits for a maintainer
  (`POST /repos/{o}/{r}/actions/runs/{id}/approve`; the write token needs
  `actions: write`). It reads the run first: a `head_sha` other than `expectedHead` is
  `superseded` and a run that no longer waits (conclusion and status not
  `action_required`) is `reconciled`, neither written (status `ok`). An approval is
  `approved`. GitHub's refusal (a 403, a 404, a 422, a rate limit) is a definite
  failure, outcome `refused` (or `rate-limited`), with `effects: "none"`, so a job
  with `onFailure: "return"` hands it to its graph; a refusal after which a re-read
  shows the run no longer waiting (somebody approved it meanwhile) is `reconciled`.
  After an ambiguous failure (a 5xx, a dropped connection, a body that is not JSON)
  it re-reads the run: one that no longer waits is `approved`; one still waiting is
  approved again once, which cannot apply twice; still unknown, or a retry GitHub
  refuses after an ambiguous attempt (which settles nothing), is a failure with the
  outcome `ambiguous` and no effects declaration, which goes to recovery. Evidence:
  `{ github: { operation: "approve-workflow-run", outcome, run, target, idempotencyKey } }`.
  pr-maintain's Approve uses it ([pr-maintain §13.7](design-pr-maintain.md#137-approve-built-in-040)).
- `rerun-failed-jobs` (0.18.0) takes `{ owner, repo, runId, expectedHead, expectedAttempt, idempotencyKey }`
  and reruns the failed jobs of one completed workflow run
  (`POST /repos/{o}/{r}/actions/runs/{id}/rerun-failed-jobs`; the write token needs `actions: write`, the
  same `github.writeTokenEnv` grant as `approve-workflow-run`). It reads the run first: another `head_sha` is
  `superseded`, a `run_attempt` past `expectedAttempt` is `reconciled` (rerun already), a run that is not a
  completed `failure`, `timed_out` or `startup_failure` is `not-failed`; none of these writes. A rerun is `rerun`.
  GitHub's refusal is a definite failure, outcome `refused` (or `rate-limited`), with `effects: "none"`. After an
  ambiguous failure it re-reads the run: an attempt past `expectedAttempt` is `rerun`; otherwise a failure with the
  outcome `ambiguous` and no effects declaration (never retried inside the executor, since a second rerun is not
  idempotent). pr-maintain's CI triage uses it ([pr-maintain §18](design-pr-maintain.md#18-ci-triage-rerun-an-unrelated-failure-once-decided-2026-12-28-built-in-0190)).

How the package behaves:

- `githubBinding` maps the token, the API URL, and `allowWrites` to the
  package's binding. The token travels over stdin, never argv or the
  environment, and the runner redacts it from job results. Writes stay refused
  unless the operator sets `allowWrites`.
- Custom runners cannot register ids under the reserved `graphloom.` namespace.
  The worker refuses a pinned version other than the installed one, and it
  enforces the input and output schemas.
- List results carry the query, retrieval time, start and next cursors, and
  `complete`. Pages per call are bounded, and pull requests returned by the
  issues endpoint are counted but excluded.
- A rate limit fails the job with retry timing. The executor never sleeps or
  retries on its own.
- Comments, reviews, and pull requests embed
  `<!-- graphloom-op: <runId>/<idempotencyKey> -->`. The executor reconciles by
  that marker, or by an open pull request with the same head and base, before
  posting and again after an ambiguous POST. An unconfirmed outcome is reported,
  never blindly repeated.
- Label and field edits converge on a desired state. The executor re-reads the
  issue first, so labels already present (or already absent, for removal) or
  fields already matching need no write. It re-reads again after an ambiguous
  request. `add-labels` refuses a label the repository does not define unless
  `createMissing` is set, in which case it creates the label explicitly before
  adding it.
  `update-issue` records the prior values it replaced. With `expectedMilestone` (a
  number, or `null` for none) it sets `milestone` only while the issue's milestone is
  that one; otherwise the milestone is left alone and reported `skipped` (status `ok`),
  so a graph that fills in a missing milestone does not replace one a person set after
  it read the issue. With
  `expectedUpdatedAt`, it reports a conflict rather than overwriting an edit
  made after the supervisor read the issue. This check is best-effort: GitHub's
  REST API has no conditional update, so an edit that lands between the
  executor's re-read and its PATCH can still be overwritten. The recorded prior
  values are the recovery path.
- A failure that changed nothing on GitHub is declared definite (`effects: "none"`
  in the result, 0.6.1), which a job with `onFailure: "return"` hands back to its
  graph ([core design §4](design-typescript-core.md#a-failure-the-graph-handles)):
  every read's failure, an `add-labels` or `update-issue` that failed before
  writing or whose write GitHub refused outright (a 4xx or a rate limit), and an
  `approve-workflow-run` that read or approved nothing (0.7.0). A write
  whose outcome is unknown (a 5xx or a dropped connection the re-read cannot settle),
  one that wrote something before failing (a label `createMissing` created), and a
  missing write credential carry no declaration, so they still go to recovery.
- GitHub's validation details are passed through in failure summaries. Examples
  are reviewing your own pull request, an unknown milestone, or an inline comment
  on a line outside the diff.
- With a single GitHub account, GraphLoom usually opened the pull request it is
  reviewing. GitHub refuses `REQUEST_CHANGES` and `APPROVE` from the author, so
  a graph that asks for fixes on its own pull request should post a `COMMENT`
  review. The refusal is a definite failure: nothing is posted, and a retry
  fails the same way.

**The push package.** `executors/github` also declares a second package,
`githubPushExecutorPackage` (`@graphloom/executor-github/push`, entry `push.js`), with
three executors, `graphloom.github/push-branch`, `graphloom.github/publish-branch` and `graphloom.github/update-pull-branch`
(both effect `write`, below). It runs `git`, which the
sandboxed package may not (no child processes), so it declares `isolation:
"unrestricted"`; its binding (`githubPushBinding`) always consents, and it has its own
credential, `github-push`, which only the runner config's `github.pushTokenEnv` fills.
The CLI runner serves it whenever `github` is configured, with the write effect granted
only when that variable is set and non-empty, so a graph reads `effectGranted` and stops
before a push it cannot make. The read token, the write token (`writeTokenEnv`) and the
push token never cross: the main package never gets the push token and the push package
never gets the others. A pull request's branch is often pushed with a token that may
write repository contents ("Contents: read and write"), which posting a review does not
need, so the grant is separate.

`push-branch` takes `{ owner, repo, number, headRef, expectedHead, commit,
idempotencyKey }` (both shas 40 hex; `headRef` a plain branch name, never starting with
`-` or holding `..`) and moves the pull request's own head branch to `commit`, which
must already be in the run's repository (`git cat-file -e` in the worktree):

1. It reads the pull request with the push token and refuses (`failed`, outcome
   `refused`, nothing pushed) a pull request that is not open or is merged, whose head
   repository is gone, whose head branch is not `headRef`, and a `headRef` that is the
   head repository's default branch, the pull request's base branch in the same
   repository, or a protected branch. It pushes to the pull request's **head
   repository** (`head.repo.full_name`), a fork included, never anywhere else.
2. It reads the remote head (`git ls-remote`): already at `commit` is `ok`, outcome
   `reconciled`; off `expectedHead` is `ok`, outcome `lease-lost`, with the
   `remoteHead`, and nothing is pushed (a lost lease is a settled outcome, not a
   failure: nothing changed on the remote, so the graph decides instead of a recovery
   episode); a missing branch is refused.
3. It pushes `git push --no-verify --porcelain --no-follow-tags --recurse-submodules=no
   --force-with-lease=refs/heads/<headRef>:<expectedHead> <url> <commit>:refs/heads/<headRef>`
   to `<git url>/<owner>/<name>.git`, where the git URL is `GRAPHLOOM_GITHUB_GIT_URL`
   (non-secret configuration) or derived from the API URL (`api.github.com` →
   `github.com`, a GitHub Enterprise `<host>/api/v3` → `<host>`). Git runs without a
   shell, in the worktree, with hooks off (`core.hooksPath=/dev/null`, `--no-verify`), no
   prompt, the variables that would point it elsewhere removed, at most 120 s (three
   quarters of the job's clock when shorter), and the operator's credential helpers
   replaced by one that prints the token from the child's environment
   (`GRAPHLOOM_PUSH_TOKEN`): the token is never in argv or a URL, and the runner redacts
   it from results.
4. A failed push is reconciled by reading the remote head again: at `commit` is
   `reconciled`; moved off the lease is `lease-lost`; still at `expectedHead` is a
   definite `failed`, outcome `rejected`, with git's words; a read that fails too is
   `failed`, outcome `ambiguous` ("a retry reads the remote head first"). A retry never
   pushes blindly: step 2 settles what the earlier attempt did.

Evidence: `{ github: { operation: "push-branch", outcome, pull, headRepository, headRef,
expectedHead, commit, remoteHead?, gitError? } }`. The `--offline` stand-in declares
`push-branch` like the other writes and fails it: a rehearsal never pushes.

The push package also serves `graphloom.github/publish-branch` (executor-github 0.15.0)
(effect `write`, the `github-push` credential like the others): it puts a branch the run
made on a repository where none stands, for a pull request the graph then opens with
`create-pull` (issue-fix's `delivery.openPullRequest`). Input `{ owner, repo, branch, commit,
replaces?, idempotencyKey }`, `owner/repo` the repository pushed to (the project, or a fork).
It refuses (`failed`, outcome `refused`, nothing pushed) the repository's default branch and
a protected branch, and reads the remote head (`git ls-remote`) before pushing: already at
`commit` is `ok`, outcome `reconciled`; absent is pushed with
`--force-with-lease=refs/heads/<branch>:` (an empty expectation: the branch must not exist),
outcome `created`; standing at `replaces`, the commit the run left there earlier, is pushed
with that lease, outcome `replaced`; anything else is a foreign branch, `refused`. A failed
push is reconciled by reading the remote again (landed: `reconciled`; moved or deleted
meanwhile: `refused`; unchanged: `rejected` with git's words; unreadable: `ambiguous`). Git
runs as in `push-branch`. Evidence: `{ github: { operation: "publish-branch", outcome,
repository, branch, commit, replaces?, remoteHead?, gitError? } }`. The `--offline` stand-in
declares it a write that fails. `create-pull` (main package, `github` credential, granted by
`github.writeTokenEnv`) already finds a pull request it opened, by its operation marker, and
returns it (`reconciled`) before creating one, and reports an open pull request from the same
head that lacks its marker as `conflict`. Since 0.20.0 each definite no-effect result declares
`effects: "none"` (`publish-branch`'s `refused`, `rejected` and every failure before its push (a rate limit, an unreadable repository or remote), `create-pull`'s `conflict`, and a write GitHub refused with a 4xx), so a
graph that dispatches them with `onFailure: "return"` (ci-failure-scan's `draft-pr` delivery) reads
them as results instead of starting recovery.

The push package's second executor (0.6.0) is `graphloom.github/update-pull-branch`
(effect `write`): GitHub's own "Update branch", which brings a pull request's head up to
date with its base on GitHub's side, so no code of the pull request runs on the host and
its author's history is kept. It moves a branch of the head repository, which may be the
author's fork, the same authority as a push, so it is served by the push package on the
`github-push` credential (`github.pushTokenEnv`) and never gets the read or write token;
without that grant it is served with the write effect withheld, as `push-branch` is.
pr-maintain's contributor loop uses it ([pr-maintain §13.4](design-pr-maintain.md#134-update-githubs-branch-update-for-a-contributor)).

The merge package (0.9.0) is `graphloom.github/merge-pull-request` (effect `write`), served on
its own credential `github-merge`, filled only by the runner config's `github.mergeTokenEnv`;
no other executor gets that token and it gets no other. Input `{ owner, repo, number,
expectedHead, commitTitle, commitMessage, idempotencyKey }`. It reads the pull request first
(merged: `reconciled`; closed or draft: `refused`; head moved: `superseded`), then squash-merges
with `sha: expectedHead`, so GitHub itself refuses a head that moved (409, `superseded`; 405,
403 and 422, `refused`). An ambiguous failure re-reads the pull request: merged means `merged`,
otherwise one retry, then `ambiguous`. Without the grant it is served with the write effect
withheld. pr-maintain's Merge node uses it ([pr-maintain §14](design-pr-maintain.md#14-merge)).

The merge package's second executor is `graphloom.github/enqueue-pull-request` (0.21.0, effect `write`,
the same credential): it adds a pull request at a judged head to its base branch's merge queue, with
GraphQL's `enqueuePullRequest` and `expectedHeadOid`, and does not wait for the queue. Input `{ owner, repo,
number, expectedHead, lastAddition, idempotencyKey }`; `lastAddition` is the id of the newest addition the
caller saw in `list-queue-history`, or null, and an addition since then writes nothing. Outcomes:
`enqueued`, `reconciled` (merged, or already queued at that head), `superseded`, `stale-entry` (queued at an
older head: a push does not take an entry out), `no-queue`, `refused` (with `permission: true` when the token
may be the reason), `rate-limited` and `ambiguous`. It never jumps the queue and never merges directly
([pr-maintain §19.8](design-pr-maintain.md#198-the-executors-executor-github-0210)).

The close package (0.19.0) is `graphloom.github/close-pull` (effect `write`), served on its own
credential `github-close`, filled only by the runner config's `github.closeTokenEnv`; no other
executor gets that token and it gets no other. Input `{ owner, repo, number, idempotencyKey }`:
no head is bound, since its one caller, pr-intake-review's invalid verdict, judges the change's
purpose. It reads the pull request first (merged: `refused`, nothing written; already closed:
`reconciled`), then sends `PATCH state: closed`. A GitHub 4xx is `refused` with its message; an
ambiguous failure re-reads the pull request (closed: `closed`, never written twice), otherwise one
retry, then `ambiguous`. Without the grant it is served with the write effect withheld, and the run
stops `closing not enabled` (`needs: authority`) after its review is posted
([pr-intake-review §9](design-pr-intake-review.md#9-publish-and-the-runs-result)). The same release
lets `transition-stage-label` move to `gl:invalid`, or to the profile's own `gl:` label
(`stageLabels.invalid`), alongside the five stage labels it knew.

The approve package (0.16.0) is `graphloom.github/approve-pull` (effect `write`), served on its
own credential `github-approve`, filled only by the runner config's `github.approveTokenEnv`.
Input `{ owner, repo, number, expectedHead, anchor, body, idempotencyKey }`. It reads the pull
request and its reviews first (a marked `APPROVED` review on the head: `reconciled`; closed or
merged: `refused`; head moved: `stale`, nothing written), then submits `APPROVE` with
`commit_id: expectedHead` and the body plus the marker `<!-- graphloom:reapproval of <anchor> -->`.
A GitHub 4xx is `refused` with its message; an ambiguous failure re-reads the reviews, then one
retry. Two read executors serve it: `list-review-dismissals` (the timeline's `review_dismissed`
events with their `dismissalCommitId`) and `compare-commits` (the files of `base...sha` with a
patch id per file and the added and removed lines of the paths asked for). Without the grant it is
served with the write effect withheld. pr-maintain's re-approval uses it
([pr-maintain §14.6](design-pr-maintain.md#146-re-approval-after-an-update-decided-2026-12-28-built-in-0180)).

The report package (0.12.1) is `graphloom.github/publish-report` (effect `write`), served on its
own credential `github-report`, filled only by the runner config's `github.reportTokenEnv`; no
other executor gets that token and it gets no other. It publishes a review's HTML report to a
reports repository that GitHub Pages serves, in one commit through the Git Data API. Input
`{ owner, repo, branch?, path, files: [{ name, contentBase64, encoding?: "gzip" }], keep?, pagesBaseUrl?, idempotencyKey }`:
`path` is at most four lowercase segments (`^[a-z0-9._-]+(/[a-z0-9._-]+){0,3}$`, none starting with
a dot), at most 8 files of `.html`, `.json`, `.svg`, `.png` or `.css` (1 MiB each once unpacked, 4 MiB in all; a gzip file is unpacked first, never past the bound,
`index.json` reserved). It reads the branch fresh, writes the files that differ and, in the same
commit, deletes the oldest published heads of the same parent directory beyond `keep` (default 2,
at most 10; the bookkeeping is `<parent>/index.json`, `{ heads: [{ name, publishedAt }] }`). The
ref is updated without force; a 422 on it means the branch moved, so it reads again and rebuilds
(three attempts). Outcomes: `published`, `unchanged` (every file already holds these bytes: also
what settles an interrupted earlier write), `refused` (a path or file the executor will not take,
401, 403, 404 or another 4xx), `ambiguous` (an unconfirmed failure) and `rate-limited`; the
evidence carries the Pages URL of each file, `https://<owner>.github.io/<repo>/<path>/<name>`
unless `pagesBaseUrl` names another. Without the grant it is served with the write effect
withheld. The review graphs' Publish stage uses it ([PR review §6.11.1](design-pr-review-graph.md#6111-publishing-the-report)).


`update-pull-branch` takes `{ owner, repo, number, expectedHead, method, idempotencyKey }`
(`expectedHead` 40 hex, `method` `merge` or `rebase`), checked strictly:

1. It reads the pull request with the push token. Not open (or merged) is `refused`; a head
   other than `expectedHead` is judged as in step 3 (an earlier attempt's update is
   `updated`, any other head `superseded`, with the `newHead` it found); a head that
   already contains its base branch's head (GitHub's compare, `behind_by` 0) is
   `reconciled`. Nothing is written in any of these.
2. A merge is `PUT /repos/{o}/{r}/pulls/{n}/update-branch` with `expected_head_sha`; a
   rebase is the GraphQL mutation `updatePullRequestBranch` with `expectedHeadOid` and
   `updateMethod: REBASE` (the REST call has no method).
3. GitHub applies the update asynchronously (202), so it reads the head again, every 2 s
   for at most 60 s (three quarters of the job's clock when shorter): a new head that holds
   the update (it contains the base's head and, for a merge, `expectedHead`; a rebase
   rewrites the commits) is `updated` with the `newHead`; any other new head is
   `superseded`; a new head that cannot be compared is `ambiguous`; no change within the
   bound is `requested`.
4. A 422 merge conflict is `conflict`; a 422 "expected head sha didn't match" is
   `superseded`; a 403, a 404 or any other 422 is `refused`. GraphQL reports every failure
   as one error type, so for a rebase only a conflict, a head mismatch, a missing object
   or a permission error is definite; any other GraphQL error is handled as ambiguous. These, and every outcome
   above, are settled (status `ok`): nothing more can be learned by retrying, so the graph
   decides. A rate limit fails (`rate-limited`) with its retry timing.
5. An ambiguous failure (a timeout, a 5xx, a dropped connection, an unclassified GraphQL
   error) re-reads the head first: a
   moved head is judged as in step 3; an unchanged one is sent once more with the same
   expected head, which cannot apply twice. Still unknown after that, or a head that
   cannot be read, fails with the outcome `ambiguous`.

Evidence: `{ github: { operation: "update-pull-branch", outcome, pull, method,
expectedHead, idempotencyKey, newHead?, error? } }`. The `--offline` stand-in declares it
like the other writes and fails it.

`@graphloom/executor-hub-maintenance` (`executors/hub-maintenance`) serves the
[hub-janitor graph](design-hub-janitor.md) with eleven typed operations on the host
a run hub lives on. None takes a command, a path or a query; every id is
`graphloom.hub-maintenance/<operation>` at version `1`, with capabilities
`host:hub` and `host:docker`. The package talks to the host's Docker and to the
hub's Unix socket, so it declares `isolation: "unrestricted"` and is served only
on the operator's grant, in two keys:

- `hubMaintenance.allowUnrestricted` in the runner config serves the eight read
  ids. Without it a job for any of them fails with `CLI runner does not serve
  executor <id>: set hubMaintenance.allowUnrestricted to true in the runner
  config to serve the hub maintenance executors`.
- `hubMaintenance.allowWrites` additionally serves the three write ids
  (`hub-archive`, `hub-purge`, `docker-remove`) and puts the `write` effect in
  the binding. It needs `allowUnrestricted` (the runner config refuses
  `allowWrites` alone). Without it a write job fails with `... set
  hubMaintenance.allowWrites to true in the runner config to serve the hub
  maintenance write executors (hub-archive, hub-purge, docker-remove)`.
- `hubMaintenance.timeoutMs` is the binding's wall clock for one job (a whole
  batch of removals). The runner's default is 30 seconds, which is too short for
  a batch of 20 purges; **120000 is recommended**. Each hub request gets at
  most 30 seconds, and an executor waits no more than three quarters of the
  job's own clock, so a slow hub leaves `timedOut` items, not a killed job.

| Operation | Effect | Reports | Per-call cap |
|---|---|---|---|
| `hub-health` | read | The hub's health reply (`GET /v1/health`) summarized, and `observedAt`, the only clock a graph has | none |
| `docker-health` | read | Whether the `docker` CLI is present and the daemon answers (`docker info`); absent Docker is a result, not a failure | none |
| `disk-usage` | read | Total and free bytes of the file system holding the hub's state directory (`GRAPHLOOM_HUB_STATE`, `statfs`). With `runFiles: true` also `disk.runFiles`: what the run directories take (`bytes` of the `measured` ones of `runs`, `complete` when all) and, in `worktrees`, how many worktrees the hub's runs have (`count`) and what a sample takes (`bytes` of `measured`), read with `du` | 30 seconds of measuring; 100 worktrees |
| `docker-list` | read | Containers carrying the runner's `graphloom.run` label (`docker ps -a`), with state, creation time and run id | cut to the 16 KiB payload |
| `run-inventory` | read | Hub submissions (`scope: "live"`) or archive entries (`"archived"`) last updated or archived before an instant, filtered by state, rehearsal, `graph`/`notGraph`, oldest first, with whether the hub's window was complete; an optional `notBefore` instant (inclusive) is the cursor for the next page of an oldest-first list, since one call lists only what fits 16 KiB, and with it `afterId` goes on after that id among records sharing the instant. For `archived` only: `unindexed: true` adds the unpurged runs the archive index has dropped (state `unknown`, `unindexed: true`, `archivedAt` a time it was archived at or before), `purgeRefused` leaves out (`false`) or lists alone (`true`) the runs whose last purge the hub refused; with either the result has `unpurged` (`total`, `refused`, up to five `reasons` with their counts, `unindexed`), unless the hub is older and does not say | `limit` 500 (default 100) |
| `hub-purge-preview` | read | A dry run of a purge (`{ dryRun: true }`) per id: `would-remove`, `already-purged` or `refused` (the hub's dry run makes the purge's own checks, so a worktree with uncommitted changes, extra branch commits or a live controller is `refused`, its reason with the hub's `pass force` advice replaced as for `hub-purge`), and bytes | 20 ids |
| `run-lookup` | read | What the hub says each run id is: `live-terminal-drained`, `live-terminal-undrained`, `live-nonterminal`, `archived`, `purged` or `unknown` (with `known` and, for `unknown`, a `reason`), per-state `counts`, `notAttempted` when the hub could not be relied on. The same lookup `docker-remove` makes before every removal (the hub's detail route, which resolves run ids: a live submission, 404 for an archived one and 410 once purged, then the archive index read once per call), so a state it calls drained, archived or purged is one `docker-remove` accepts | 50 run ids |
| `record` | read | Echoes a label and a JSON value into evidence, so a graph can record a computed plan or report | 12,000 bytes, 8 levels |
| `hub-archive` | write | Archives each named submission (`POST /v1/submissions/:id/archive`) after re-reading it: still in the state and at the `updatedAt` the plan saw, terminal, launch drained, and not the janitor's own run | 50 items |
| `hub-purge` | write | Purges each named archived submission's run files (`POST /v1/submissions/:id/purge`, always the body `{}`) when its archive entry exists, or the hub lists it among the unpurged runs the index has dropped, is unpurged and was archived before the plan's cutoff; a purge of an entry whose files are already gone is `purged` (reason "no files on disk"), and `already` only for an earlier `purgedAt` | 20 items |
| `docker-remove` | write | `docker rm -v <id>` of each named container after inspecting it: labelled `graphloom.run`, stopped (exited, created or dead), its run known to the hub as terminal with no live launch, and not the janitor's own | 50 ids |

Every result payload is bounded to 16 KiB; a list that does not fit is cut
keeping its first items, and each cut list is counted under `truncated` so a
graph never mistakes a short list for the whole. A problem with the host (no
Docker, a stopped daemon, no `GRAPHLOOM_HUB_SOCKET`, a hub that does not answer)
is an `ok` result that says so, which the graph reports as a finding; only an
input the schema refuses (unknown properties are refused), or a fault in the
package, fails the job.

The write executors are the authority, not the graph's plan: each re-verifies
every item at the moment of the write, refuses it per item with a reason, and
is idempotent on retry. One item's refusal never stops the others; a hub that
cannot be relied on (a transport fault, or any timeout) stops the batch and the
rest are `notAttempted`. Outcomes, by operation:

| Operation | Outcomes |
|---|---|
| `hub-archive` | `archived`, `already`, `refused`, `timedOut`, `failed`, `notAttempted` |
| `hub-purge` | `purged`, `already`, `refused`, `inProgress`, `timedOut`, `failed`, `notAttempted` |
| `docker-remove` | `removed`, `already`, `refused`, `timedOut`, `failed`, `notAttempted` |

A batch's evidence has the per-outcome counts (always whole), `acted` (every id
the write was done to) and `unknown` (every id whose outcome is not known:
`timedOut`, `inProgress`, or `failed` after the request was sent), which stay
whole when per-item rows are cut. `notAttempted` and an unreachable hub mean
nothing was done; `timedOut` means the write may still have happened, so a
caller reads the host again before concluding and never retries blindly.

**The never-force rule.** No executor accepts or forwards `force`. A purge the
hub refuses for a worktree with uncommitted changes, a branch with extra
commits or a live controller stays a `refused` item; the hub's advice to pass
`force` is replaced in the reason by "the janitor never forces". `docker-remove`
never uses `-f` and never removes an image or a volume.

**Finding the hub.** A launched run gets `GRAPHLOOM_HUB_SOCKET` and
`GRAPHLOOM_HUB_STATE` from the hub ([run hub](design-run-hub.md)); a run started
by `graphloom run` has neither, and the operations report that as a finding.

**Rehearsal stand-in.** `hubMaintenanceRehearsalModule` (the package's
`rehearsal/hub-maintenance-standin`) serves every id, writes included, from the
active scenario's own recorded `reads[id]`: no hub socket is opened, no `docker`
runs and no file is read. It keeps each real id, version, effect and input
check, so a graph's inputs are checked in a rehearsal as for real, and a read
the scenario has no recording for fails the job and is logged. It needs no
`hubMaintenance` grant.

`createCliRunner` (`apps/graphloom/src/cli-runner.ts`) takes it as its last
parameter, `hubMaintenanceModule`: the stand-in's module path, which a
rehearsal always passes. Given one, the runner serves all eleven ids from it,
unrestricted, whatever the runner config says; without one it serves the real
package only per the two keys above. The earlier module parameters
(`commandModule`, `githubModule`) are supported parameters in the same way,
not test hooks ([graph rehearsal §5](design-graph-rehearsal.md#5-interfaces-and-seams)).

`@graphloom/executor-coding-agent` (`executors/coding-agent`) serves
`graphloom.coding-agent/run`. It adapts an agent harness to the executor
protocol:

- A `CodingHarness` opens a session in the run worktree with the job's tools,
  abort signal, credentials, and a `reserveModelCall` hook, then runs the
  assignment. The package ships the harness interface, the Claude Code
  harness (`@graphloom/executor-coding-agent/claude`), the Pi harness
  (`@graphloom/executor-coding-agent/pi`), the read-only Codex harness
  (`@graphloom/executor-coding-agent/codex`), and a scripted harness for tests
  (`@graphloom/executor-coding-agent/testing`).
- The executor process loads the harness named by `GRAPHLOOM_CODING_HARNESS`.
  `codingAgentBinding({ harness })` sets it, grants read and write effects, and
  consents to the package's unrestricted isolation. It also sets the job
  timeout to one hour unless `timeoutMs` says otherwise, because a coding job
  runs far longer than the runner's default, and lets a job ask for up to
  `maxTimeoutMs` (default four hours, the default active-run budget).
- The job result is the agent's claim: its status, structured output, the tool
  calls it made with their child operation ids, and its model request count.
  A job that asked for no structured result records the agent's final message
  as `text` (at most 16,000 characters), so whoever reads the evidence sees
  what the agent concluded. A run that ends "completed" with nothing to show
  (no structured result, no final message, no graph tool call, and no native
  tool use the harness reported) is a failed job, `empty result: …`, never a
  success.

Both production harnesses provide coding tools in the worktree and include
`writeScope` and `readOnly` in the assignment. Claude also checks file-tool
permission requests and denies shell use by reviewers; Pi retains advisory
scope instructions. Writer shell commands remain unrestricted. For every
dispatch, the controller compares the worktree before and after the job:

- It checks tracked and untracked paths that differ from HEAD, by content, and
  skips ignored paths. A `writeScope` entry covers that exact path or, as a
  directory, every file under it.
- A read-only job may change nothing. Restoring a path to HEAD is not a change,
  so a correction may undo an earlier stray edit.
- Any other changed path fails the job, even if the executor reported success.
  The changes stay in the worktree, and the failure lists them for recovery.

Job tools are the one mediated path. Each call goes to
the controller as a child operation with a harness-generated id that is fresh
for every turn, so a continued session never reuses an earlier id, and the
agent sees the recorded `ToolCallResult`.

The Claude Code harness runs the user's `claude` CLI headless
(`createClaudeCodeHarness`, or the module at `claudeCodeHarnessModule`
configured from the environment):

- It runs `claude -p` with stream-json input/output, the built-in tools of the
  job's role (below), and `--permission-prompt-tool stdio` in permission mode `default`. File-tool
  permissions enforce the job's write scope; read-only jobs cannot use file
  mutation tools, and cannot use Bash unless the runner started the job under
  its own bwrap confinement with the workspace mounted read-only (it sets
  `GRAPHLOOM_READONLY_SANDBOX=1` for the executor, never from job input; see
  [a job's own confinement](design-typescript-core.md#a-jobs-own-confinement)),
  where the sandbox, not this policy, keeps the job from writing. Unknown
  permission requests are denied. Writer shell
  commands remain unrestricted; see the [live-mode design](design-claude-live-mode.md).
  Job tools are
  served on a loopback MCP endpoint with a per-run bearer token, as the
  `graphloom` server (`--strict-mcp-config`, so no other MCP servers load).
  The endpoint forwards tool calls to the controller one at a time, even when
  Claude Code sends several at once.
- A job does not get the operator's own context ([#616](https://github.com/hanahmily/graphloom/issues/616),
  0.3.0). The harness passes this on the command line for the one process and
  never writes to the config dir, whose login, gateway settings and hooks still
  apply:
  - Auto memory is off, for reading and writing (`autoMemoryEnabled` and
    `CLAUDE_CODE_DISABLE_AUTO_MEMORY`).
  - The operator's user `CLAUDE.md` (0.3.1) and `rules/` (0.3.2), the config dir's,
    are excluded (`claudeMdExcludes`), so that a result depends on the repository's
    instructions.
  - Project instructions come from the worktree only. `claudeMdExcludes` names
    the `CLAUDE.md`, `CLAUDE.local.md`, `AGENTS.md` and `.claude/rules/` of every
    directory above it. Nested files still load when the agent reads in their
    directory. `instructionFiles` is set whatever the operator chose: a worktree
    with its own `CLAUDE.md` gets Claude Code's default, and one without gets its
    `AGENTS.md` asked for, since an outer `CLAUDE.md` would otherwise suppress it.
    Exclusions the operator's own settings list still apply: Claude Code merges them.
  - `--setting-sources user,project`: a worktree reads `settings.local.json`
    from its main checkout, which is not the job's revision.
  - `--disable-slash-commands` removes every skill, and the plugins that the
    config dir or the worktree enables are turned off. Plugins an organization
    forces on cannot be.
  - Built-in tools: a writer gets `Read`, `Grep`, `Glob`, `Edit`, `Write`,
    `NotebookEdit`, `Bash` and `Agent`; a read-only job `Read`, `Grep` and
    `Glob`, and `Bash` only under the runner's read-only sandbox. A read-only
    job cannot delegate. The job's GraphLoom tools stay.

  The stub's canary tests resolve this by the documented rules
  (`test/claude-context.mjs`); `GRAPHLOOM_CLAUDE_LIVE=1` checks the real CLI.
- Claude Code has no hook before each provider request. The harness reserves
  the first request before launching, and each later one when the stream
  shows it coming: at the first tool result of a response, or at a response it
  has not yet charged. A refusal stops the process, so at most the request
  already in flight runs past the budget. Subagents' responses reach the
  stream (`--forward-subagent-text`, marked with `parent_tool_use_id`) and are
  charged the same way. Subagents run concurrently with the main thread, so
  each running thread can have one request in flight past a refusal.
  Requests Claude Code makes outside the transcript's responses, such as
  context compaction or `WebFetch`'s summarizing, are never charged per
  request; their tokens still appear in the reported usage.
- Cancelling the job first sends an `interrupt` control request, allowing the
  CLI to save the interrupted turn. An unresponsive process receives SIGTERM
  after an interrupt grace period, then SIGKILL. Saved sessions remain resumable.
- Nothing the CLI started outlives the job. When Claude Code exits, after a
  normal turn or a cancellation, the rest of its process group receives
  SIGTERM, then SIGKILL after the grace period. The job settles once the group
  is gone.
- Claude Code gets a minimal environment, not the executor's: `PATH`, `HOME`,
  user, shell, temp, locale (`LANG`, `LC_*`, `TZ`), `SSH_AUTH_SOCK`, XDG
  directories, proxy and CA settings, plus `CLAUDE_CONFIG_DIR` set to the
  binding's config dir. Anything else, such as Bedrock or Vertex settings,
  must be named in `passEnv` (`GRAPHLOOM_CLAUDE_PASS_ENV`, comma-separated). An
  ambient `ANTHROPIC_API_KEY` is never passed, and a `passEnv` naming it is
  refused; bind the credential instead.
  Gateway settings belong in the config dir's `settings.json`.
- A watchdog stops a quiet run. Model output (assistant messages, tool results,
  and `system/thinking_tokens`) is progress. The run fails as stalled when
  none arrives within `startupTimeoutMs` of launch (default 300 s,
  `GRAPHLOOM_CLAUDE_STARTUP_TIMEOUT_MS`) or for `responseTimeoutMs` afterwards
  (default 600 s, `GRAPHLOOM_CLAUDE_RESPONSE_TIMEOUT_MS`). The response timer
  pauses while a tool or subagent is running; 0 disables either timer. A
  stalled run still saves its session, so a later job can continue it.
  Each job's watchdogs are fitted inside its own wall clock (`ctx.timeoutMs`):
  one that would outlast the job is cut to half of it, so a job that asks for
  more keeps the full watchdogs and a shorter one still reports a stall.
  `codingAgentBinding` refuses an explicitly configured timer that is not
  shorter than the default job timeout.
- The run's token totals (input, output, cache read, cache write) and cost are
  reported as `usage` in the job's `codingAgent` evidence. They come from the
  last `result` event's `modelUsage` and `total_cost_usd`, which cover every
  turn and subagent (a background subagent's report adds a turn with its own
  `result`). Those totals span the whole session: on resume Claude Code
  restores them from the transcript's last `cost-state` record, so the harness
  subtracts that record's totals. If the final totals fall below that record's,
  Claude Code did not restore them and they are reported as they are.
- With `resultSchema`, Claude Code validates its final answer against
  `--json-schema`: the inline JSON object schema, or an open object named for
  the schema. A run without structured output fails the job.
- Claude Code keeps its own login, so a Claude subscription works as is.
  `GRAPHLOOM_CLAUDE_BIN` and `GRAPHLOOM_CLAUDE_MODEL` pick the executable and
  model, and a job may pick a model with `harnessOptions.model`. An API key
  bound as the `anthropic-api-key` credential
  (`codingAgentBinding({ harness, claude: { apiKey } })`) reaches Claude Code
  only as `ANTHROPIC_API_KEY` in its environment.
- The config dir holds Claude Code's login and `settings.json`, so it picks
  the account or gateway. `codingAgentBinding({ claude: { configDir } })`
  (an absolute path, `GRAPHLOOM_CLAUDE_CONFIG_DIR`) sets it per binding, so one
  workflow can use a gateway and another a first-party account. The default is
  the executor's `CLAUDE_CONFIG_DIR`, then `~/.claude`.
- Claude Code writes transcripts under its config dir, appending as the turn
  goes. The harness copies the transcript to
  `<sessionDir>/<sessionRef>.jsonl`, with `<sessionRef>.json` naming its
  project directory, model, and system prompt digest: during the run, at once
  on the first streamed event and then at most every two seconds while events
  arrive (complete records only, so a line cut off mid-write is left out), and
  after the run. The first copy reports the `sessionRef` to the host
  (`onSessionSaved`, then `ctx.keepSession`), so a job killed mid-turn, before
  Claude Code answers its interrupt, still leaves a session to resume; Claude
  Code resumes a transcript cut off mid-tool, closing the unanswered call. If
  the copy after the run fails, the copies made during it are removed. The session's side
  directory is mirrored to `<sessionDir>/<sessionRef>/`, regular files only,
  and removed there when the session no longer has one. A transcript that is a
  symlink is not saved, and a file replaced between scanning and copying (by a
  symlink, a special file, or a new file) fails the copy.
  That directory holds subagent transcripts, which a resumed session needs to
  continue a subagent, and tool output spilled to files. A
  resume validates the saved copy, writes the transcript and side files back
  into Claude Code's store, replacing its own, and runs `--resume`. A missing,
  empty, or corrupt copy fails the resume before Claude Code starts; a symlink
  or special file among the side files counts as corrupt. So does a different model or system prompt: Claude Code would
  resume under either, and the earlier turns would pass as continuity.

The Pi harness runs a Pi coding agent in-process (`createPiHarness`, or the
module at `piHarnessModule` configured from the environment):

- Pi's built-in tools are all active: `read`, `bash`, `edit`, `write`, `grep`,
  `find`, and `ls`, next to the job tools.
- Pi runs inside the executor process, but its `bash` commands get the same
  minimal environment as Claude Code (without `CLAUDE_CONFIG_DIR`), not the
  executor's. Other variables must be named in `passEnv`
  (`GRAPHLOOM_PI_PASS_ENV`, comma-separated).
- Every provider request reserves budget through `reserveModelCall()` first. A
  refusal ends the session with `model request budget exhausted`, and cancelling
  the job aborts the session.
- With `resultSchema`, the agent submits its result through a `submit_result`
  tool. An inline JSON object schema is enforced on the call; a schema name is
  only shown to the model. Finishing without submitting fails the job.
- The provider and model come from `GRAPHLOOM_PI_PROVIDER` and
  `GRAPHLOOM_PI_MODEL`, and Pi's `auth.json` and `models.json` from
  `GRAPHLOOM_PI_AGENT_DIR` (default `~/.pi/agent`). A job may choose another
  model of the same provider with `harnessOptions.modelId`. An API key bound as
  the `pi-api-key` credential (`codingAgentBinding({ harness, pi: { apiKey } })`)
  is set on the provider runtime only, never in prompts or the transcript.
- Sessions are saved as `<sessionDir>/<sessionRef>.jsonl`, with
  `<sessionRef>.json` recording the provider, model, and system prompt digest.
  The settings record is written when the session opens, and Pi appends each
  message to the session file as it ends, so the harness reports the
  `sessionRef` (`onSessionSaved`) as soon as the file exists, after the first
  assistant message: a job killed mid-turn still leaves it. On resume, Pi's
  provider transform answers a tool call the killed turn left open with an
  error result before the next request.
  A missing, empty, or corrupt session file fails a resume with a clear reason.
  So do a missing settings record and a different provider, model, or system
  prompt, before any provider request.

The Codex harness runs the user's `codex` CLI headless (`createCodexHarness`,
or the module at `codexHarnessModule` configured from the environment):

- It serves read-only jobs without job tools, and refuses others before
  starting: Codex cannot confine writes to a write scope, and it has no bridge
  to the controller's tools.
- Each job runs `codex exec --json --sandbox read-only` in the worktree, with
  the assignment on stdin; `--ephemeral` too when the job has no session
  directory, so Codex persists nothing that cannot be continued. The model,
  reasoning effort and
  Codex home come from `GRAPHLOOM_CODEX_MODEL`,
  `GRAPHLOOM_CODEX_REASONING_EFFORT` and `GRAPHLOOM_CODEX_HOME` (then
  `CODEX_HOME`). Codex uses its own login. Its environment is the same minimal
  set as Claude Code's, plus `GRAPHLOOM_CODEX_PASS_ENV` names.
- With `resultSchema`, an inline JSON object schema goes to
  `--output-schema`, so it must suit strict structured output: every property
  required, no extra ones. The final message must parse as a JSON object, or
  the job fails.
- The operator's personal instructions, `AGENTS.md` and `AGENTS.override.md` in the
  Codex home, are kept out of a job (0.3.2); the worktree's `AGENTS.md` still loads.
  Codex has no setting for this (`project_doc_max_bytes` and
  `--ignore-user-config` leave them in), so when such a file exists the harness
  starts Codex in a bubblewrap mount namespace in which it is empty. Nothing else
  changes there: the home stays the operator's own, because Codex renews its login
  in it, and Codex's own sandbox runs inside. Where bubblewrap does not work, the
  file is still read.
- Codex has no hook before each provider request. The first is reserved up
  front, and one more after each command whose output goes back to the model;
  a refusal stops the process. Usage comes from `turn.completed`, with cached
  input reported as cache reads.
- `GRAPHLOOM_CODEX_RESPONSE_TIMEOUT_MS` (default ten minutes) stops a Codex
  that emits nothing while no command runs. Cancelling the job stops its
  process group, and, as with Claude Code, the job settles only once
  everything Codex started is gone.
- It is resumable. With a session directory, Codex keeps the thread in its
  home (`sessions/YYYY/MM/DD/rollout-<time>-<thread id>.jsonl`) and names it
  first, in `thread.started`. From then the harness copies the rollout to
  `<sessionDir>/codex-<thread id>.jsonl`, with `codex-<thread id>.json`
  recording its path in the Codex home and the model: during the run (at once,
  then at most every two seconds while events arrive; complete records only),
  reporting the `sessionRef` with the first copy, and after it. A resume
  validates the saved copy, refuses another model, writes the rollout back into
  the Codex home, replacing its own, and runs
  `codex exec --sandbox read-only --cd <worktree> resume --json ... <thread id> -`,
  so it works on a host whose Codex home lost the thread. Codex resumes a
  rollout cut off mid-command, as a job killed mid-turn leaves it.
- A Codex job never changes the worktree, so the controller's
  [timeout continuation](design-typescript-core.md#job-wall-clock-and-timeout-continuation),
  which requires a worktree change as its proof of progress, never applies to
  it: a timed-out Codex job keeps its session (recorded as timed out), but goes
  to recovery, where a supervisor or graph may still continue it with
  `continueFrom`.

### Model and effort in the evidence

Each job's `codingAgent` evidence has `settings`:
`{ model: { value, source }, effort: { value, source } }` (since
executor-coding-agent 0.2.0; older records have none). `source` is `job` when the
job's `harnessOptions` set the value and `inherited` when it came from the
operator's runner configuration or the harness's own default. `value` is what the
harness was launched with; for a model, Claude Code's `init` event replaces it
with the model it really runs, so an alias or a default is resolved. It is `null`
when the harness runs on a default it does not report: Codex's model and effort,
Claude Code's effort, and Pi's thinking level.

### Continuing an agent session

Every agent dispatch gets a controller-owned session directory under the run's
state directory (`ctx.session.dir`). A harness that sets `resumable` saves its
transcript there and returns a `sessionRef`. The controller records the ref
against the run, stage, attempt, generation, and dispatch key. The dispatch key
is the job's `jobId`, or its purpose and executor id. The record is written
whether the job succeeded or failed, because a failed attempt's context is what
a retry lacks. `RunView.agentSessions` lists the recorded sessions without
their refs or paths. Each names the session it continued (`continuedFrom`),
when its last turn settled (`settledAt`: when the job's run ended, which for a
job of a batch is before the batch settles it in index order) and, since the
controller records it, when that turn began (`startedAt`: the dispatch handed
to the runner), so a
graph can bound a continued chain by the wall time its turns ran (issue-fix's
[fresh implementer sessions](design-issue-fix-graph.md#a-fresh-implementer-session-on-a-long-run-0410));
a record from before it was kept has no `startedAt`.

A later dispatch continues a session only when it asks for it explicitly with
`job.continueFrom: <operationId>`. Without that field, the job starts fresh.
The controller admits a continuation only for an agent job, and only when the
operation settled in this run with a recorded session, for the same stage and
dispatch key, in the current
generation or an earlier one, and has not already been continued. It rejects
anything else before the job runs, with `continuation rejected`. A continued
job gets the same directory, and `ctx.session.resume` names the session.

`job.forkFrom: <session id>` is the fork form: the job starts from a copy of
a recorded session, a job's or an operator conversation's, under a fresh
session id in its own directory, and the parent is never written. It may
cross stages and dispatch keys and needs the same harness
([core §15](design-typescript-core.md#15-opening-a-recorded-agent-session)).

The continued session's transcript is context, not authority:

- The assignment starts with a notice that the worktree and services may have
  changed and that earlier tool results belong to an earlier attempt.
- Scopes, tools, credentials, and budget come only from the new dispatch, and
  model requests are charged to the run as usual.
- Tool calls from earlier turns are never replayed. Reusing an earlier call id
  is refused, and the agent must make a new call, which is admitted and
  budgeted like any other.
- An earlier write whose outcome is unknown (`ambiguous`) blocks the same call
  (the same id, or the same tool with the same input) until it is reconciled.

A session that cannot be restored fails the job with `agent session <ref> could
not be restored: <reason>`. A harness that is not resumable fails the job too.
A sandboxed executor cannot write, so the runner gives it no session directory
and fails a continuation sent to it. None of these starts a fresh session in its
place. With a supervisor, the failure
becomes the recovery trigger; without one, the run stops. Records and
transcripts live in the state directory, so a continuation survives a
controller stop and resume. When the run finishes (`succeeded` or `failed`),
the controller deletes its `agent-sessions/` directory, since nothing can
continue those sessions and transcripts with subagents grow large. The records
stay in run state. A `resume` of a finished run deletes any directory a crash
left behind.

Continue when the earlier attempt's reasoning is still useful: the agent was
interrupted, ran out of budget, or needs only a correction to finish. Start
fresh when that context would mislead the agent. For example, the task or plan
changed, a repair replaced the executor or graph behavior, or the transcript is
anchored on an approach the supervisor has rejected. The graph or supervisor
makes this choice; the controller never continues a session on its own. The
Claude Code, Pi, and scripted test harnesses all implement resume.

Built-in packages and plugin bundles can be installed or upgraded independently
of the controller when compatible with its executor protocol. No controller
release is required for another API integration or custom processing function.
A new lifecycle primitive or unsupported isolation capability may require host
changes; arbitrary new permissions are not granted by an executor implementation.

## Invocation and lifecycle

The SDK should expose one executor interface with input/output schemas, an
implementation entry point, requested capabilities, and effect/reconciliation
metadata. The following is an illustrative target interface, not shipped SDK:

```ts
// Plugin-owned implementation: this code performs the actual GitHub request.
export const listIssues = defineExecutor({
  id: "acme.github/list-issues",
  inputSchema: issueQuerySchema,
  outputSchema: issuePageSchema,
  effect: "read",
  async execute(input, ctx) {
    return github.listIssues(input, {
      token: await ctx.credentials.get("github"),
      signal: ctx.signal,
    });
  },
});

// Normal graph decision: use this implementation or an imported built-in.
return dispatch({
  executor: listIssues,
  input: { repo: "apache/skywalking", labels: ["bug"], pageSize: 50 },
});
```

The SDK serializes a pinned executor reference and bounded input; it does not
send functions, closures, or secrets over IPC. Graph decision callbacks remain
pure, and executors run in separately scoped processes. Plugin code is executing
the operation; the controller only manages its lifecycle. A convenience execution
wrapper must use this same admission protocol, never call untracked I/O from a
decision callback or pretend a JavaScript stack can survive process restart.

For each execution:

1. Resolve the pinned implementation and validate input, current stage/attempt,
   authority, and remaining budget. Record durable intent before starting effects.
2. Start the execution process with scoped credentials, filesystem/network access,
   cancellation, deadline, and operation identity. The executor implements the work.
3. Capture bounded progress, result, error, and artifact references; validate the
   envelope and record settlement. Redact secrets from logs and durable inputs.
4. Supply the recorded result to normal routing or supervisor recovery. Executor
   success is an observation, not an accepted stage receipt.

Pure local filtering needs no separate operation. Independent external writes
need separate operation identities unless a composite executor supplies durable
checkpoints and reconciliation for every partial effect. The minimal version
uses separate jobs for such writes. Wrapping many effects in one function must
not hide them from cancellation, budgets, or recovery. Agent/model requests retain
the core design's actual-request accounting, including inside custom executors.

## Example: graph, executor, and coding agent

Consider a plugin with fixed stages **Select → Implement → Review**. This is an
integration example; the minimal Hello graph remains Write → Review. The names
and helpers below illustrate the target interface and are not a shipped SDK.

```text
Select:    GitHub executor fetches issue pages
           → plugin filters candidates and classifies labels
           → controller validates selection evidence and accepts Select
Implement: coding-agent executor invokes the selected harness
           → agent edits the isolated worktree
           → test executor collects results for the submitted candidate
           → validators evaluate evidence; controller accepts Implement
Review:    independent read-only reviewer executor examines that candidate
           → review validator evaluates the report
           → controller accepts Review and completes the run
```

Requirements belong to their owning stage. Implement acceptance can require its
relevant tests to pass; the independent issue-resolution/scope review belongs to
Review. Implement must not wait for a later Review receipt, which would create a
cycle. A failed review may request reentry to Implement with fresh downstream
validation, and the reentered dispatch may
[continue the earlier agent session](#continuing-an-agent-session). Executor
jobs neither insert steps nor bypass this ordering.

The graph constructs a job using the selected issue from accepted Select evidence:

```ts
// Inside advance(view), for the current Implement attempt.
if (!view.results.implementation) {
  return dispatch({
    key: "implementation",
    executor: codingAgent.run,
    input: {
      assignment: buildAssignment(view.accepted.select.issue),
      resultSchema: implementationResultSchema,
    },
    scope: { workspace: "run-worktree", access: "write" },
  });
}
// Subsequent decisions request observed candidate evidence, relevant tests,
// and validation; the implementation result alone cannot accept the stage.
```

A key identifies work within its run/stage/attempt; it is not a global cache key.
The controller supplies only current, settled results in that view, so a repeat
of the same decision does not launch another implementation job. An intentional
retry receives a new admitted attempt and retains the previous result.

The coding-agent executor adapts the chosen harness to the executor interface:

```ts
const run = defineExecutor({
  id: "graphloom.coding-agent/run",
  inputSchema: codingAssignmentSchema,
  outputSchema: implementationResultSchema,
  async execute(input, ctx) {
    const session = await harness.createSession({
      cwd: ctx.workspace,
      credentialBinding: ctx.credentialBinding,
      tools: ctx.admittedTools,
    });
    try {
      return await session.run({
        prompt: input.assignment,
        resultSchema: input.resultSchema,
        signal: ctx.signal,
        onEvent: ctx.reportProgress,
      });
    } finally {
      await session.dispose();
    }
  },
});
```

The harness adapter resolves only authorized credentials and enforces tool scope;
secrets are never assignment text. It maps agent events, tool activity, errors,
cancellation, and structured output into the common execution protocol. The agent
chooses investigation, edits, and tests within that scope. Controller-observed
workspace evidence and recorded test execution establish what happened; an agent's
self-reported success or test summary alone is insufficient for acceptance.

This does not require workers to share the supervisor's Pi session. Worker and
reviewer sessions remain separate; the supervisor retains one logical session for
exceptional recovery across the run.

## Agent tools invoking executors

A coding agent may need a supporting operation such as fetching issue comments.
An explicitly exposed harness tool can invoke the same GitHub executor used by
the graph:

```text
Agent calls read_issue_comments
  → harness tool submits a child executor request
  → controller admits and journals the child operation
  → GitHub executor fetches comments
  → recorded result returns as tool output to the waiting agent
```

The tool binding selects an installed, pinned executor and validates arguments.
The agent cannot invent an executor implementation, broaden its grants, or obtain
credentials merely by naming a tool. Controller admission applies to each request.
Pure local computation inside the agent needs no executor dispatch of its own.

Child execution requires an explicit protocol extension; it is not achieved by
letting an executor recursively launch untracked jobs. Record parent job ID,
harness tool-call ID, child operation ID, owning stage/attempt, generation,
implementation identity, and outcome. Child grants cannot exceed the parent's
delegable scope or the run grants. Model calls and child jobs spend the same global
budgets; creating a child must not reset counters or extend the parent's deadline.

The initial child model permits one leaf executor at a time while the parent agent
waits. Suspend the parent's execution slot while servicing the child so serial
scheduling does not deadlock. Do not allow recursive child agents or graph routing
through this interface. The graph's decision owner and stage cursor remain fixed
while the parent job is outstanding.

Stop cancels both processes and fences late results. On restart, reconcile the
child operation before resuming/retrying the parent. Replaying a persisted tool
call returns its existing result; a new harness session must not replay an
ambiguous external write without reconciliation. A lost JavaScript promise is not
a durable continuation. An unavailable parent session becomes an explicit recovery
case with its settled/ambiguous children preserved.

The implemented protocol works as follows:

- A dispatched job declares `tools`: a name, a pinned executor, and the declared
  effect for each. The SDK validates them at admission. The executor sees only
  names and effects, and the runner refuses a pinned executor whose effect
  differs from the declaration.
- The executor worker protocol is two-way. While the job runs, the executor
  sends `tool_call` and `model_call` messages and waits for the replies. The
  runner forwards them to the controller and kills the process when the run
  stops.
- For each call, the controller checks the run is still running, the parent
  is still the outstanding job at its generation, and one job remains reserved
  for the parent. It then journals a child operation record and runs the child
  as a leaf `command` job with the parent's worktree scope. The child gets no
  tools of its own. A parent without a write scope may call only `read` tools.
- Protocol messages need a positive integer sequence number. The runner ignores
  any message that arrives after the job settled.
- On settlement, the child spends one job, and its evidence is recorded with
  the child operation, parent operation, and tool-call ids.
- A model call reserves one agent invocation. A parent that reserved any calls
  is not charged the flat per-dispatch invocation.
- Calls are serviced one at a time; a concurrent call from the same parent is
  refused rather than queued.
- Replay is keyed by stage, attempt, and tool-call id. A settled call returns
  its recorded result; reusing the id with different input is refused. A new
  attempt runs the call fresh.
- Stop aborts the parent and child. Once the parent returns, for any reason
  including a timeout, the loop cancels a child still running and waits for it
  to settle before it settles the parent. A child that finished after the fence
  keeps its result for replay. A write cut short is recorded `ambiguous` and is
  never replayed.
- On restart, a pending read child is marked `abandoned` and may run again. A
  pending write child is marked `ambiguous`, and the run stops once with
  `reconcile required`. The parent is reconciled after its children.
- Agent jobs cannot produce validation evidence about their own work. `command`,
  `file`, and `workspace` evidence from an agent job is recorded as `other` with
  a `selfReported` claim. So is `review` evidence from anything but a read-only
  review job. Command evidence from the agent's tool calls counts, because a
  command executor produced it.

## Validation ownership

The graph plugin declares stage requirements and selects validator bindings.
Validator implementations live in plugin code or versioned reusable packages.
Executors collect evidence; validators evaluate that evidence; the controller
checks provenance and required coverage and records acceptance. Tests run through
a command executor, and semantic review runs through an independent agent
executor. Neither an executor nor an agent creates an accepted receipt.

See [validation declarations](design-typescript-core.md#where-validation-is-defined)
for the requirement, evidence, validator, and controller responsibilities. The
supervisor can qualify repairs to an executor or validator implementation while
preserving pinned outcomes and review independence.

## Restart, versions, and recovery

Pin built-in dependencies and custom executor artifacts at intake: identity,
version, digest, protocol, schemas, runtime, grants, and nonsecret credential
references. Resume resolves that exact committed version, not the newest installed
package. Missing pinned artifacts are a concrete blocker, not a silent upgrade.
Changes for an active run follow qualified repair and recorded activation; built-in
repairs use a run-local source copy or authorized substitute, never mutate the
shared installation. Preserve fixed steps, requirements, and authority.

Completed operation IDs return their recorded result. An intentional fresh read
or retry creates an admitted new attempt; replay must not accidentally refetch
changing GitHub data and alter a past decision. Record query, retrieval time,
pagination state, and relevant remote identities with the observed result.

If execution may have reached GitHub before a crash, its outcome is ambiguous.
A write executor needs an idempotency key where supported, or reconciliation using
stable remote identities and observed state before retry. Creating a PR should
check for the matching repository/head/base and operation evidence; local intent
alone is not proof it was created. If the outcome cannot be established, retain
uncertainty for recovery/operator resolution. Do not promise exactly-once remote
effects or blindly repeat a comment/PR creation. Stop fences results and terminates
local processes; it cannot undo a request already accepted by a remote service.

Both executor kinds surface failures, progress, inputs, and observations through
the same protocol so the supervisor can diagnose, retry, or repair them without a
plugin-specific recovery branch. Rate-limit waits and retries are bounded by run
limits. Source availability and operator authority still constrain repair.

As implemented, the controller pins the runner's executor catalog when a run
starts: each executor's id, where it is served from, its isolation, and a SHA-256
digest of the code it runs. A package's digest covers its tree without
`node_modules`; a single-module executor's covers the module file. Every dispatch,
including an agent's child tool call, carries the pinned digest, and the runner
refuses to run different bytes. A dispatch naming an executor outside the catalog
is refused. Resume stops with `executor pin mismatch` when a pinned executor's
digest, source, isolation, or built-in status changed, or it is no longer
installed. `resume --update-executors` re-pins executors whose bytes or source
changed and records old -> new digest (core design, "Moving a run onto upgraded
executors"); it refuses a changed isolation or built-in status, a missing
executor, and an executor with an active run-local repair.

A failed executor job records its evidence plus an `executorFailure` record
(operation, stage, attempt, pinned executor, status, summary, and any requested
wait). The shape is the same for built-in and custom executors. With a supervisor, the run then
enters recovery with trigger `executor_failed`; without one it stops as before.
In recovery the supervisor may dispatch work for the current stage only, through
an executor the run pinned or a built-in agent/command default. When the runner
cannot describe its executors, only those defaults are allowed. It can retry the
same executor or switch to another one, but cannot add graph steps. An executor
that returns `retryAfterMs` (clamped to 30 days) runs again no earlier than that.
The wait is charged to the run's `waitMs` budget (15 minutes by default); a wait
larger than what remains stops the run with `wait budget exhausted` instead of
sleeping. Stop interrupts the wait. A dispatch stopped or crashed during its
wait never reached the runner, so resume drops it, refunds the unspent wait, and
keeps the retry time.

An executor can also declare a failure transient by returning `retryLimit` (a
positive integer, capped at 10) with `status: "failed"`. The controller then runs
the same job again, unchanged, before the graph or the supervisor is asked
anything: after the executor's `retryAfterMs` when given, otherwise after an
exponential backoff (1s, 2s, 4s, up to 60s). Waits are charged to `waitMs`, and
each retry is a job charged like any other. The retry is recorded in the run's
`remedies` (shown by `inspect`). When the limit is spent, or the next wait does
not fit the wait budget, the failure reaches recovery as `executor_failed`, and
the trigger message says why it was not retried again. A success clears the
count for that stage, purpose, and executor. A continued agent job whose failed
attempt saved a session is retried from that attempt's session, keeping the
session chain linear. A retry that has not started when the run stops or
crashes (during its wait) is queued again on resume. The resumed run starts with
that retry, before the graph or the supervisor is called. A failure the
controller finds itself, such as a write outside the job's scope, is never
retried.

A harness that has run out of its usage allowance is an environment condition,
not something recovery can fix. The coding-agent executor recognizes each
harness's own usage-limit text (Claude Code's "You've hit your session limit
· resets 12:20pm (UTC)", Codex's usage-limit message, a Pi provider's quota
error) and returns `failureKind: "quota"` with `resetAt` (an ISO time parsed
from the stated clock time and zone; a clock time already past means
tomorrow) when the text gives one. It does not retry such a failure itself.
The controller reads only those two fields, never the harness text. It
records the `executorFailure` evidence but opens no recovery episode:

- `resetAt` plus a 30 s margin fits the run's remaining `waitMs`: the job runs
  again unchanged after the reset, the wait charged to `waitMs` and
  interrupted by stop, recorded as a `harness quota` remedy (shown by
  `inspect` and `stats`). At most three consecutive pauses per job.
- It does not fit, no reset was stated, or the limit persists after the
  pauses: the run stops retryable with `harness quota exhausted until
  <resetAt>` (`unknown` when none was stated). `--on-stop` fires as for any
  stop, and `graphloom resume` after the reset continues.

A usage limit can cut a job off after effects (graph tool calls, native tool
use, worktree changes; the executor reports `effects` as `none`, `some` or
`unknown`). After the reset the job runs again unchanged only for `none`. With
possible effects it continues the failed agent session when one is saved;
otherwise the controller records `reconciliationRequired` in the run state and
opens one `quota_partial` recovery episode (or, with no supervisor, stops
retryable). The record survives a stop: `resume` with a supervisor re-enters that
episode instead of running the graph, which would replay the job; without one it
stops again until the operator reconciles and passes `graphloom resume --reconciled`.
The record is cleared when the supervisor returns the run to its graph.

A failed tool call from an agent writes the same `executorFailure` record and
sets the same retry time. The agent receives the failure, including
`retryAfterMs`, as its tool result. Further calls to that executor are refused
without running until the retry time passes. The parent agent handles its tool
results; the run enters recovery only if the parent job itself fails.

Executor repair uses the qualified repair lifecycle with target `executor` and
requires the task grant `executorRepair: true` (off by default). Qualification
copies the pinned package into the run's state directory, links the dependencies
the installed package resolves, and lets the supervisor patch the copy. The copy
must still define the same executor ids, versions, and effects, then pass
preflight and independent review. Activation serves the copy for every executor
of that package in this run, re-pins them to the copy's digest, and re-checks the
current stage. The shared install is never modified, and resume serves the same
reviewed copy. In-process executors cannot be repaired this way.

## Enforcement

Production executor code runs outside the controller through the declared execution
profile. The runner enforces the restrictions supported by that profile; the
current unrestricted coding profile and Node-based package profile do not provide
general OS/network confinement. A wrapper or TypeScript declaration alone cannot
enforce it. Explicitly distinguish allowed unrestricted execution from executions
requiring confinement: reject the latter when unavailable. Agent-host attachments
must disclose the same distinction and their model-accounting coverage.
A GitHub read grant cannot authorize
creating a PR; neither built-in status nor plugin installation expands that grant.

Publication remains an explicit task/operator permission. The minimal Hello graph
still delivers a local diff with no automatic external writes.

## Delivery and checks

1. Add the SDK executor contract, pinned resolver, child execution protocol, and
   durable admission/results handling. Adapt existing execution paths to this
   interface; do not introduce a second job ledger or budget model.
2. Ship the common GitHub executor package and a custom example. Initially qualify
   read operations and pagination, then explicitly authorized write operations and
   ambiguous-effect reconciliation. Package updates are independent of controller
   releases within the supported protocol.
3. Add the coding-agent harness adapter and explicit child-operation protocol,
   including waiting-parent scheduling, durable tool results, inherited scopes,
   accounting, cancellation, and restart reconciliation.
4. Connect supervisor dispatch and qualified executor repair to the existing
   recovery/version lifecycle. Changes cannot add or remove graph steps.

Verify built-in/custom parity through the public interface, installing a new
executor without rebuilding the controller, schema rejection, scope enforcement,
credential redaction, process timeout/stop, partial pagination, rate-limit bounds,
replay versus fresh reads, crash after remote write, pinned-version resume, and
qualified replacement without changing required outcomes. Also verify graph →
executor → agent execution, agent-tool → child-executor result delivery, serial
parent/child scheduling without deadlock, parent/child stop and restart, shared
budgets, and rejection of stale, missing, or self-reported validation evidence.
Use fake services for
repeatable crash and duplicate-effect tests. Live GitHub writes require an
explicitly authorized test target. These checks are planned, not results of this
documentation change.
