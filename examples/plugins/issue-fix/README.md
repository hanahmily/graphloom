# issue-fix graph plugin

Source-repairable Fix → Review bundle that fixes one bug issue in any
repository, written only against the public `@graphloom/sdk`. Everything
repository-specific comes from a *profile*: a JSON file the task names with
`config:`. The graph has a plan, implementation, RED/GREEN proof, scope check, optional changelog check,
open-code-review sweep with independent verification, and local `fix/<issue>`
delivery. The reviewer may raise new findings in the first three review
rounds only; after that it verifies the known findings, and new comments
become follow-ups in the pull request. It replaced the BanyanDB-only
banyandb-fix graph, which has been removed; its banyandb profile carries that
graph's requirements, checks, prompts and commands. Since 0.4.0 the run tracks its
critical and high findings as issues in `.graphloom/issues.json` in the run's
worktree, with a readable `.graphloom/issues.md`: the verifier opens or
dismisses them, the fixer marks them fixed, and the reviewer verifies each one
done or reopens it. The graph owns the file and rejects any other edit, Git
ignores it, and the pull request lists the table. From Fix's second visit on and at
delivery the file also lists [what each review pass produced](../../../docs/design-issue-fix-graph.md#yield-per-review-pass-0510)
(`reviewPasses`, 0.51.0). The
[design](../../../docs/design-issue-fix-graph.md) gives the profile schema,
how the config reaches the plugin, the
[discovery rounds](../../../docs/design-issue-fix-graph.md#review-discovery-rounds)
and the [issues file](../../../docs/design-issue-fix-graph.md#the-issues-file).

## Profiles

| Profile | Repository | Regression runner | Build checks | Changelog |
|---|---|---|---|---|
| [`profiles/banyandb.json`](profiles/banyandb.json) | apache/skywalking-banyandb, issues in apache/skywalking | `go-test` | `make test-ci` for the changed packages, lint (cheap tier); build, check (full tier; `make check` includes license-check) | none: the pull request body carries a "Release note" section instead ([0.44.0](#the-release-note-section-0440)) |
| [`profiles/graphloom.json`](profiles/graphloom.json) | hanahmily/graphloom (this repository) | `vitest` | `npm run typecheck`, `npm run build`, `npm test` | none |
| [`profiles/canopy.json`](profiles/canopy.json) | apache/skywalking-banyandb, issues in apache/skywalking; Node/TypeScript changes under `canopy/` | `vitest` | the changed workspaces' tests, typecheck, lint (cheap tier); build, `npm test`, `make license-dep` (full tier) | `CHANGES.md` |
| [`profiles/banyandb-ql.json`](profiles/banyandb-ql.json) | apache/skywalking-banyandb; the Measure QL tickets R01 to R06, tracked in the private hanahmily/banyandb-ql-design | `go-test` | banyandb's, plus the `bench-gates` final step | `CHANGES.md` |

Since 0.5.0 the code review covers every changed file (ocr's exclusions put
back, `.graphloom/` left out) and then checks the change as a whole across
files.

The banyandb profile declares BanyanDB's contributor checklist, and the
controller runs it before any job, on every resume, and after a repair
activation:

| Command | Checks |
|---|---|
| `go` | `go env GOVERSION` equals the `go` line of `go.mod` |
| `git` | Git 2.41 or later (open-code-review needs it; BanyanDB needs 2.30) |
| `ocr` | [`scripts/ocr-path.sh`](scripts/ocr-path.sh) finds an open-code-review with delegation mode, the [bundled](#bundled-open-code-review-0140) one first, and prints the absolute path the code reviewer is told to run |
| `codex` | `codex --version` and `codex login status`: Codex is installed and logged in, with the command and home the runner configures for the harness (`GRAPHLOOM_CODEX_BIN`, `GRAPHLOOM_CODEX_HOME`, then `CODEX_HOME`) |
| `claude` | `claude --version` and `claude auth status`: Claude Code is installed and logged in, with the command and config directory the runner configures for the harness (`GRAPHLOOM_CLAUDE_BIN`, `GRAPHLOOM_CLAUDE_CONFIG_DIR`, then `CLAUDE_CONFIG_DIR`) |
| `make` | GNU make |
| `check-req` | `make -C scripts/ci/check test`: BanyanDB's Go version and architecture test |
| `node` | Node.js >= 24.6.0: `make generate` and `make build` need it for every task |
| `generate-*` (prepare) | `make generate`, split into separately cached steps, leaves no tracked or unignored file changed |

It also pins the SHA-256 of `CONTRIBUTING.md`. A missing tool stops the run and
names it. A changed guide blocks normal jobs until a qualified repair updates
the declaration; without a supervisor, the run stops.

Since 0.8.0 the banyandb profile differs in two more ways. It no longer runs
`license-check` as a command of its own, because `make check` already runs it
and `check-format`. And it checks in two tiers: a command's `tier` is `cheap`
or `full` (default `full`). When a profile declares any `cheap` command, one
checkout job runs GREEN and the cheap commands (banyandb: `make test-ci`,
`make lint`); the full commands (`make build`, `make check`) run in a second
job only when the cheap tier passed on the same candidate digest and no other
requirement already fails. A cheap failure goes back to the implementer with
its evidence and skips RED and the full tier. A command that did not run never
counts as passed, and Fix is accepted only when both tiers passed on the same
digest. A profile with no `cheap` command runs every check in one job, as
before. The profile's `implementation.selfCheck` lists the commands the
implementer runs before returning `ready` (banyandb: `go vet` and
`golangci-lint run` on the changed packages) and lists in the record's
`selfChecks`; the graph does not trust that report.

## Run it

From `examples`:

```yaml
graph: issue-fix
repo: skywalking-banyandb
config: plugins/issue-fix/profiles/banyandb.json
request: "Fix apache/skywalking#14092."
```

The run's budgets come from the profile's `budgets`, which the graph declares
as its default budgets (since 0.6.0): about twice what the measured runs
used, per [docs/budgets.md](../../../docs/budgets.md). A `budgets:` block in
the task overrides them key by key; `graphloom stats <run>` shows what a run
used against them.

The toolchains a repository needs at exact versions (since 0.22.0) go in the
profile's optional `toolchains`, name to version, written without a leading `v`:

```json
"toolchains": { "go": "1.27.4", "node": "24.22.3", "java": "25.0.4", "kind": "0.31.0", "helm": "4.1.1", "kubectl": "1.35.0" }
```

The graph declares them as its `toolchains`; a `toolchains:` block in the task
overrides them name by name. Each version resolves only through the operator's
`~/.config/graphloom/toolchains.json` (`{ "kind": { "0.31.0": "~/kind-0.31.0" } }`,
each directory holding `bin/<name>`), and `graphloom check` refuses one it does not
map, naming the mapped versions ([per-run toolchains](../../../docs/design-toolchains.md)).
Since 0.35.0 a version may instead be the repository file that holds it,
`"go": "from:go.mod"` (also `.nvmrc`, `.node-version`, an exact `package.json`
`engines.node`, `.java-version`, `.tool-versions`): GraphLoom reads it at each
run's base commit and pins the version it names, so a `go.mod` bump needs no
profile edit (design [§2.1](../../../docs/design-toolchains.md#21-a-version-the-repository-names-fromfile)).

The repository's formatters, testing rules and integration tests (since 0.30.0)
go in the optional `format` and `testing` sections, for example (a Go repository
whose integration tests carry a build tag and need a database):

```json
"format": [{ "paths": ["**/*.go"], "argv": ["gofmt", "-w", "{file}"] }],
"testing": {
  "rules": ["Tests of database behaviour run against the repository's database, never a substitute."],
  "integration": {
    "names": "^TestIT",
    "wrapper": ["sh", "-c", "start the database; export DB_URL=...; export GOFLAGS=-tags=it; \"$@\"; rc=$?; stop the database; exit $rc", "it"],
    "convention": "Integration tests are TestIT* functions in files with the it build tag; they read the database address from DB_URL."
  }
}
```

The graph formats every generated test before it runs and pins it, compares a
pinned regression test with the change's file through the formatter, checks every
proof test against the rules, and runs every test whose name matches `names`
through the wrapper with the regression runner's argv appended
([formatting, testing rules and pinned tests](../../../docs/design-issue-fix-graph.md#formatting-testing-rules-and-pinned-tests-0300)).

To lint a generated test before it is pinned, and to keep the change from
loosening the linter instead of fixing what it reports (since 0.50.0), add, for
golangci-lint:

```json
"lint": [{ "paths": ["**/*_test.go"], "argv": ["golangci-lint", "run", "--fix", "--new-from-rev=HEAD", "./{dir}"] }],
"lintConfig": [".golangci.yml"]
```

Only an answer of yours with the line `allowEdit: .golangci.yml` opens that file
([linted pins](../../../docs/design-issue-fix-graph.md#linted-pins-and-findings-that-must-change-one-0500)).
A pinned test the change cannot keep stops for the `regression-test` approval
(`--input finding=I2,I9` names several); since 0.34.0 an approved finding's pin
moves to the change's version only once it fails by assertion with the finding's
fix reverted (the implementer's `pinReverts` patch) and passes on the change
([an approval moves the pin to a proven version](../../../docs/design-issue-fix-graph.md#an-approval-moves-the-pin-to-a-proven-version-0340)).

A repository whose tests need more than one runner (since 0.31.0) lists them in
`regression.runners` instead of `regression.runner`, each selected by the test's
file path (`paths`, globs), its name (`names`, a regular expression) or both; a
test runs with the first entry that selects it, so a narrower entry goes first
and an entry with neither, which selects every test, goes last. An integration
runner is an entry with a `wrapper` (and `testing.integration` is then left out).
For a Go repository with a Vitest package under `ui/`:

```json
"testPaths": { "suffixes": ["_test.go", ".test.ts"], "directories": ["testdata"] },
"regression": {
  "timeoutMs": 1800000,
  "runners": [
    { "runner": "vitest", "paths": ["ui/**/*.test.ts"],
      "convention": "UI behaviour is tested with Vitest beside the component, in ui/src." },
    { "runner": "go-test", "paths": ["**/*_test.go"], "names": "^TestIT",
      "wrapper": ["sh", "-c", "start the database; export DB_URL=...; \"$@\"; rc=$?; stop the database; exit $rc", "it"],
      "convention": "Integration tests are TestIT* functions; they read the database address from DB_URL." },
    { "runner": "go-test", "paths": ["**/*_test.go"] }
  ]
}
```

The vitest runner runs one test from its file's package directory (`ui/`) with the
vitest installed there, so the profile's preparation installs `ui/`'s dependencies
(`pnpm install --frozen-lockfile` in `ui/`, say); a repository command such as
`make ui-test` cannot stand in for it, because the graph needs exactly one test's
result in the runner's own report. The agents are told every runner, its selection
and its convention; a test no runner selects comes back as a correction
([several runners](../../../docs/design-issue-fix-graph.md#several-runners-selected-per-test-0310)).

[`../../issue-fix-banyandb-task.yaml`](../../issue-fix-banyandb-task.yaml) and
[`../../issue-fix-graphloom-task.yaml`](../../issue-fix-graphloom-task.yaml)
are ready to use; the GraphLoom one runs on the checkout it lives in
(`repo: .`). Intake pins the profile's bytes and digest; editing the file
later does not change a running or resumed run.

A resume retries what failed (since 0.6.1): candidate checks that failed, and a
RED that could not build or run, before the operator's latest resume run again
once, instead of sending the implementer a correction for a fault that may
have been the environment. Checks that passed stay valid, and a failure
recorded after the resume is corrected as before.

The commit message and the pull request summary come from the decision
record's `change` (since 0.7.0, contract `decision-record-v2`): what the change
does against the base, kept current every round. The round's `summary` is the
implementer's report to the graph and is never delivered. Sentences naming
review issue ids, `.graphloom/` or the implementer in the first person are
dropped, the Test plan names only the pinned checks the evidence shows passed,
and follow-ups about the environment or a pinned check are left out. A record
without `change` falls back to the plan's text.

The runner config enables Claude Code, Codex and Pi, the GitHub reads, and
command jobs long enough for the profile's checks:

```json
{
  "harness": "claude-code",
  "harnesses": ["claude-code", "pi", "codex"],
  "allowUnrestricted": true,
  "pi": { "provider": "minimax-cn", "modelId": "MiniMax-M3", "agentDir": "~/.pi/agent" },
  "codex": { "reasoningEffort": "high" },
  "github": { "tokenEnv": "GRAPHLOOM_GITHUB_LIVE_TOKEN" },
  "command": { "timeoutMs": 10800000 }
}
```

Claude Code and Codex must be installed and logged in (`claude auth status`,
`codex login status`); the environment checks stop the run before any job
otherwise, naming the tool. For the graphloom profile the full suite takes
about ten minutes; its commands allow 45.

```sh
GRAPHLOOM_GITHUB_LIVE_TOKEN="$(gh auth token)" node ../apps/graphloom/dist/main.js run issue-fix-graphloom-task.yaml
```

## Delivery acceptance (0.40.0)

A run no longer ends the moment the deliver command exits 0. It first checks the
delivery without a model (the branch `fix/<issue>` holds a commit over the
integrated base with a different tree, the files the change touches and the
changelog, no `.graphloom/` file, the commit message's closing line; the pull
request body, `artifacts/reports/<operation>/deliver.out`, is not empty and carries
the closing reference the profile's `pullRequest` settings imply). Then, unless
the profile says `"delivery": { "acceptanceCheck": false }`, one read-only agent
on the verifier's harness judges every acceptance criterion and required scope
item of the issue, as the run fetched it, against the delivered diff: met, not
met (with file and line), or out of scope by the issue's own words. A failure of
either step sends the run back to Fix with the reason, silently, within the review
reentry cap and the corrections budget; past them the supervisor decides. The
reader costs one agent invocation per read. The run's outcome is then `delivered`
with `delivery` `{ branch, commit, bodyArtifact }`, which the run hub's success
event names. Design: [delivery acceptance](../../../docs/design-issue-fix-graph.md#delivery-acceptance-0400).

## The release note section (0.44.0)

With `"releaseNote": { "heading": "Release note" }` under the profile's `pullRequest` (off
by default), the pull request body carries a section that says what the project's users
notice, or `NONE`, for a repository whose release script collects the notes from merged
pull requests. The implementer writes it as `releaseNote` in its decision record; the
graph checks it without a model and the delivery check covers the section. A missing or
unusable note never stops the run: the section is left out and the result says why.
Independent of `changelog`. Design:
[the release note section](../../../docs/design-issue-fix-graph.md#the-release-note-section-0440).

## Opening the pull request (0.43.0)

With `"delivery": { "openPullRequest": true }` in the profile (off by default; optional
`"headRepository": "owner/name"` for a fork), the run pushes `fix/<issue>` and opens a ready
pull request itself once the delivery is accepted, and its delivery names the pull request's
URL and number. It needs the runner config's `github.pushTokenEnv` (the branch) and
`github.writeTokenEnv` (the pull request); without either it stops `publishing not enabled`
with the local branch intact. Design: [opening the pull request](../../../docs/design-issue-fix-graph.md#opening-the-pull-request-0430).

## A fresh implementer session on a long run (0.41.0)

Every implementer job continues the implementer's own session, so on a long run
one session grows for hours and its harness compacts it, which can silently drop
constraints. Past a bound on that continued session (by default 120 minutes of
agent time over its turns, or 6 continuations, whichever comes first) the next
implementer job starts a fresh session instead, handed the run's durable state:
the issue snapshot and the operator's request, the candidate change's files against the base and how to read
it, the previous session's last report (and whether its last turn ended without a
result), the regression tests pinned to the change, the review issues still open,
and the decision record, rulings and operator answers every pass already gets.
The dispatch's decision summary says why ("fresh implementer session: the
continued session ran 134 min over 7 continuation(s); …"), visible in
`hub inspect`. Set the bounds with `"implementer": { "freshSession": {
"afterMinutes": 90, "afterContinuations": 4 } }`, or turn it off with
`"implementer": { "freshSession": false }`. Agent time needs a controller that
records each turn's start; an older one bounds the session by its continuations
alone. Design: [fresh implementer sessions](../../../docs/design-issue-fix-graph.md#a-fresh-implementer-session-on-a-long-run-0410).

## A maintainer's answer binds the run (0.36.0)

A planner or implementer that returns `blocked` stops with the question
`maintainer-decision`; `graphloom resume <run> --answer maintainer-decision --text "…"`
(or `hub resume`) records the answer. Since 0.36.0 every later planner and
implementer assignment quotes each answer verbatim, with the question it
answers, as a binding decision. A blocked record from before the answer is
continued with it, without waiting for the supervisor. A later blocked record
whose question quotes no answer asks an answered question again: the graph
sends it back with the answer once, and then hands the run to the supervisor,
never asking the operator twice. A genuinely new question still stops for the
operator, and must say what is new and quote the answer it builds on. A
`scopeExceptions` entry may also name files under a protected directory
(`api/proto/v1/query.proto` under `api/proto`): the write scope opens exactly
those files ([design](../../../docs/design-issue-fix-graph.md#a-maintainers-answer-binds-the-run-0360)).

## Integrate: onto the base's current head (0.32.0)

After Review accepts the change, Integrate refreshes the run's base from where it
came from (a hub run: the remote's default branch, fetched by GraphLoom itself
with your git configuration, never inside a job; `graphloom run`: the clone's
checked-out HEAD) and carries the change onto the new head. A conflict goes to a
resolver on the implementer's harness that keeps both sides' intent; the checks
(Fix's, a verify-only code review pass and the final tier) run again on the
integrated change, and a check that now fails sends Fix back with the failure. A
conflict the resolver cannot settle stops with the question `integration-conflict`:

```sh
graphloom hub resume <submission> --answer integration-conflict --text "keep the new base's deadline and report running before it"
```

A base that has not moved is one cheap refresh. `graphloom inspect <run>` shows
`runBase` (every move), `hub inspect` an `Integrated onto:` line, and the pull
request's test plan names the base it was checked on
([design](../../../docs/design-issue-fix-graph.md#integrate-0320)).

Since 0.33.0 the profile's changelog is settled without an agent where it can be: a
conflict in it where both sides only added entries is merged by the graph (both
entries, once, in the current release section), so a changelog-only conflict runs no
resolver, and an entry a release on the base left under the released version is moved
into the new one. The changelog is checked after every move; a failed check sends Fix
back with it ([design](../../../docs/design-issue-fix-graph.md#the-changelog-after-an-integration-0330)).

## Shared review profile and medium findings (0.23.0)

A profile may carry `projectReview`, the project's review rules and documents,
which pr-review and pr-intake-review read too: `context` (documents pinned and
handed over like `issues.context`, that list first), `designDocs` (globs the code
reviewer reads from the base), `principles` (the arbiter's principles file, in
place of `review.principles`; naming both is refused) and `rules` (per aspect,
`[{ path, rule }]`, listed in the code reviewer's assignment in the discovery
rounds). Its parser is the review kit's (`src/kit/projectreview.ts`, a vendored
copy: edit `examples/plugins/review-kit/src`, then `npm run vendor -w
@graphloom/plugin-issue-fix`; `test/kit-drift.test.ts` fails when they differ).
A config may also be a profile set, `{ description?, projectReview?, graphs: {
"issue-fix": {…}, "pr-review": {…} } }`: each graph reads its own entry with the
set's `projectReview`, so one file holds the section once. Profiles without
either read as before.

In the last discovery round (round 3) a medium comment is a finding: verified,
tracked in the issues file at P2, and, once confirmed, fixed before delivery
like a critical or high one. Rounds 1 and 2 leave medium comments out unless they pass (0.24.0, below)
([design](../../../docs/design-issue-fix-graph.md#review-aligned-with-pr-review)).

## Aspects and leads (0.24.0)

Each discovery round reviews the change for the correctness, maintainability and
security aspects in turn, as pr-review does, each in a fresh read-only session on
`harnesses.reviewer` with its own sweep and verifier. The graph writes the
aspects' rule files to `.graphloom/review/rules/<aspect>.json` (pr-review's
shipped rules, `projectReview.rules` over them, and the profile's `review.rules`
as correctness rules of its language's files) and gives each pass its rule
groups. Before the passes it lists and reads the change with read-only commands,
runs the review kit's groundwork (the base's declarations and the
whole-repository searches for the new symbols) and the static tools (gometrics
from `tools/gometrics`, vendored from `review-kit/tools`, and tsmetrics; confined
with no network), and computes the leads: `missing-test`, `split-function`,
`crap` (complexity of 10 or more, since no coverage is measured) and `reuse`.
The maintainability reviewer's first pass judges each lead; a confirmed finding
raised from a `reuse`, `split-function` or `crap` lead is critical and blocks,
and Fix resolves it directly (not test-first), while a behavioral correctness or
security finding is still fixed test-first. Findings are numbered `F1`, `F2`, …
across the aspects. A round that passes is the last discovery round: its medium
comments are verified and fixed before delivery, and later rounds only verify,
with one pass of every aspect and no leads. The result contract is
`code-review-v3`
([design](../../../docs/design-issue-fix-graph.md#a-as-built-0240)).

## Arbitrate: design rulings (0.17.0)

The graph declares its topology (`sdkProtocol: 2`): Fix and Review joined by
the edges `fix → review` and `review → fix`, and **Arbitrate**, a node only
the supervisor enters and leaves, along `arbitrate → fix` or
`arbitrate → review`
([design](../../../docs/design-issue-fix-graph.md#arbitrate-designed-for-0170),
[graph topology](../../../docs/design-graph-topology.md)). A run started on
0.16 cannot move to 0.17 with `--update-plugin`; start a new run.

A **design conflict** is a finding the verifier could not settle or judged at
the design level (`finding-verification-v2` adds `designLevel` and
`designBasis`), or an issue the fixer contests by moving it to
`design-conflict` in `.graphloom/issues.json` with its argument. The graph
hands the review's conflicts to the supervisor from Review, and the fixer's
from Fix once Fix is accepted on its other work. The supervisor may `enter`
Arbitrate, where an independent arbiter (`harnesses.arbiter`, default Codex,
with `review.arbiter`'s model and effort, default `gpt-6-astra` at `high`;
`harnesses.arbiter` may name its own)
rules in a fresh read-only session with `design-ruling-v1`: design statements
quoted from the issue, its comments, the pinned context documents or
`review.principles`, code citations that match the candidate, and up to two
proof tests the graph runs in a checkout of the candidate. A ruling the graph
cannot verify gets one revision; an `undecidable` ruling, a second failure,
or a point past `review.maxRulings` (default 3) arbiter rulings stops the run
for the operator:

```sh
graphloom resume <run> --approve design-ruling --input finding=F5 --input ruling=review-stands --input note="…"
graphloom resume <run> --decline design-ruling --reason "…"
```

`finding` and `ruling` are required (since 0.28.0): an approve without them
is refused and records nothing, and `graphloom hub inspect <submission>` lists
the approval's inputs. `review-stands` sends the run back to Fix with the
finding confirmed; `implementation-stands` dismisses it and moves on to
Review. A decline defers the point. Rulings (`R1`, …) persist in the findings ledger, reach later
review passes, the verifier and the fixer, and are listed in the pull
request's "Design rulings"; deferred points under "Open design questions".
The go-test profiles' rehearsal adds the scenarios `arbitrate-review`,
`arbitrate-fixer`, `arbitrate-fixer-stands` and `arbitrate-operator`.

Since 0.21.0 a design-conflict handover leads with its instruction (enter
Arbitrate) and offers Arbitrate as required before a stop: while it has
visits left the controller refuses the supervisor's stop, so the arbiter
rules first and the operator is asked only from inside Arbitrate, as above.
Arbitrate is entered only from such a handover
([graph topology §5.6](../../../docs/design-graph-topology.md#56-offers-when-a-node-may-be-entered-and-an-entry-required-before-a-stop)).
The verifier is given the plan's acceptance items and the pinned issue text,
so a finding that cites `A6` is judged against what `A6` says.

## Triage (0.20.0)

The graph's first node reads the issue, its timeline (`graphloom.github/list-issue-timeline`), the pull
requests GitHub records as closing it (`graphloom.github/list-issue-closing-pulls`, since 0.26.0) and the
task repository's (the profile's `project`) pull requests of every state (`graphloom.github/list-pulls`, 300 newest) with the read
executors alone, and decides with no model. An issue that is closed, or that a pull request (open, merged or
closed) *closes*, is skipped. Since 0.26.0 a pull request closes the issue when:

- its title or body names it with a GitHub closing keyword (`close`, `closes`, `closed`, `fix`, `fixes`,
  `fixed`, `resolve`, `resolves`, `resolved`, any case, optionally with a colon) followed by `#N` (an issue of
  the pull request's own repository), `owner/repo#N` or the issue's URL; the GitHub executor reads the whole
  text and reports the issues each pull request closes;
- GitHub records it as closing the issue (a closing keyword it honoured, or a link in the issue's Development
  section); or
- its head branch is `fix/<issue>` (of the newest 300 pull requests, from the project's owner, not a fork).

A plain mention or cross-reference never skips: a pull request that delivered another issue and lists this one
among its follow-ups is named as context (`mentioned only by #37 (merged)`) and the run goes on to Fix, which
reuses the issue read. Before 0.26.0 any referencing pull request skipped the issue.

A skipped run ends `succeeded` with the outcome `skipped` and the result
`skipped (nothing delivered): pull request #N (merged, closing keyword) already closes <issue>`, and no agent
runs; `hub list`, `hub inspect`, `graphloom inspect` (`outcome`), `graphloom watch` and the launch log show it
as `succeeded (skipped)` with that result, so it never reads as delivered work.

To run an issue a pull request closes but did not actually fix, override Triage for that one run with a line
of its own in the task's `request`:

```yaml
request: |
  Fix apache/skywalking#40.
  ignorePullRequests: [37]
```

`ignorePullRequests: [37, 39]` leaves those pull requests (by number, `#` optional) out of the decision: the
run goes on unless another pull request closes the issue or the issue is closed. `force: true` goes on to Fix
whatever Triage found, a closed issue included. A line that starts with either key and has another form is
refused (`incompatible task`), never ignored; the lines are not shown to the agents. The controller reads
nothing in the request.

A failed read is retried and then handed to the supervisor, and an incomplete timeline or closing-reference
read with no closing pull request in it is too: a read that was not made never counts as "no pull request".
So is a timeline read from an executor-github older than 0.3.0, which does not report what a pull request
closes (resume with `--update-executors`). A hand-started run is protected the same way. The delivered pull
request carries no marker in its body today. Under a private tracker reference the body may name no issue, so
only the head branch `fix/<issue>` or a Development link can catch it. A supervisor `stop complete` right after
a proceed would still succeed with nothing delivered (a known limit, see the design). The rehearsal replays
Triage's reads in every scenario and adds `triage-no-pull-request-proceeds` (a plain issue cross-reference and
a merged pull request that only mentions the issue). Design:
[the delivery step](../../../docs/design-issue-fix-graph.md#looping-listing-built-in-0190-triage-built-in-0200).

## The loop hook (0.19.0)

A profile may carry a `loop` section, and the plugin then answers
`loopCandidates` for a [loop](../../../docs/design-loop.md) (the manifest's
`loop` key declares protocol 1 and the reads it may ask for,
`graphloom.github/list-issues` and, since 0.27.0, `list-issue-relations` and
`list-milestone-open-issues`):

```jsonc
"loop": {
  "assignee": "hanahmily",   // required: a GitHub login; the loop runs only for this user's issues
  "state": "open",           // open (default), closed or all
  "labels": { "any": [], "none": ["wontfix", "needs-design"] },  // at least one of any (when non-empty); none of none
  "since": "2026-11-01",     // optional: ignore issues created before this date or UTC instant
  "skipBlocked": true,       // optional (0.27.0): skip an issue any open issue blocks ("blocked by")
  "skipUmbrellas": true,     // optional (0.27.0): skip an issue that has sub-issues
  "milestones": "in-order"   // optional (0.27.0): only the earliest milestone with an open issue supplies candidates
}
```

The issue repository is the profile's `issues`. `graphloom check` refuses a bad
section (`loop` with no `assignee`, an unknown key, a malformed `since`); a
profile with no `loop` is as valid as before, and the shipped profiles have
none. `issues.owner` and `issues.repo` must be plain names (letters, digits,
`_`, `.`, `-`). The hook lists the first page, and a longer listing (more than
100 matches) as eight pages in one wide round; it drops pull requests, applies
the label and `since` rules, and returns the oldest issues first (at most 500,
the protocol's limit; the engine skips issues it already started, so later ones
follow as earlier ones leave the selection) as
`github:<owner>/<repo>#<n>` with the issue reference as the task argument. It
refuses a profile with no `loop.assignee`, and a listing of more than 800
issues and pull requests (pull requests count toward the 800; only a single
`labels.any` label, or fewer open issues assigned to the user, narrows what
GitHub lists; `since` and `labels.none` apply after listing) rather than cut it. Try it with
`graphloom loop evaluate issue-fix --profile <file> --runner-config <file>`.

The three selection rules (0.27.0) are each off unless set, so a profile
without them behaves as before. A candidate passes every rule that is on:
`skipBlocked` skips an issue with an open "blocked by" issue (a closed blocker
does not count; it is picked again once its blockers close); `skipUmbrellas`
skips an issue with sub-issues (its sub-issues are candidates themselves);
`milestones: "in-order"` orders milestones by due date, then number, undated
ones last, and lets only the earliest that still has any open issue (anyone's,
eligible or not) supply candidates, oldest first, and issues with no milestone
only once no milestone has an open issue. Each skipped issue is returned with
its reason (`blocked by #20 (open)`, `umbrella: 15 sub-issues`, `milestone M2
waits for M1 (open: #5, #7)`, `no milestone: waits for M1 (open: ...)`), which
`graphloom loop decisions` and `loop status` show. The rules read each listed
issue's relations (GraphQL, 100 issues a read) and the milestones with their
open issues; a failed read blocks the tick rather than picking. Design:
[selection rules](../../../docs/design-issue-fix-graph.md#looping-listing-built-in-0190-triage-built-in-0200).
After upgrading, a loop added over an earlier version needs `graphloom loop add
<file> --replace`, since the manifest's reads changed.

The graph step that makes a loop safe, [Triage](#triage-0200), is described next.

## Test-first fixes of behavioral findings (0.18.0)

The verifier also judges whether a finding is **behavioral**: about runtime
behaviour a test can show (wrong output, a crash, a race, a leak, error
handling), not about the design, documentation, style or naming, or a missing
test (`finding-verification-v2` adds `behavioral`). When Review sends Fix back
with a confirmed behavioral finding, the implementer first returns a test for
it in a read-only job (`finding-reproduction-v1`). The graph runs the test on
the reviewed change with only that file added (`finding-test`), where it must
fail by assertion. The fix must then carry the file byte for byte and pass it,
on every later candidate as well. Tests waiting for a run share one checkout
job, and a test whose shared run proves nothing runs alone (0.49.0). A test that
does not fail there does not
count. A finding the implementer cannot reproduce is reported with its
attempt and disputed, and no code changes for it. The graph hands it over from
the accepted Fix, the supervisor can enter Arbitrate, and the arbiter rules:
`review-stands` sends it back to Fix with the arbiter's failing proof test as
its regression test, and `implementation-stands` dismisses it. The issues file
shows each `regressionTest`, and the pull request lists them under
"Regression tests"
([design](../../../docs/design-issue-fix-graph.md#test-first-fixes-of-behavioral-findings-0180)).
A 0.17 run moved onto 0.18 with `--update-plugin` keeps its pinned
verification schema, and so the handling it had.

## Supervisor preference (0.16.0)

Each profile declares which supervisor harness its runs prefer for recovery,
in order: `"supervisor": { "harnesses": ["pi", "claude-code", "codex"] }`
(also the default when a profile names none). The graph returns it as
`GraphDefinition.supervisor`. `graphloom run` picks the first of these that
the operator's `supervisor.json` enables and that is available here, unless
`run --supervisor` or the operator's `select` says otherwise, and pins it for
the run ([supervisor harnesses §7](../../../docs/design-supervisor-harnesses.md#7-selection-and-pinning)).
`graphloom check` and `doctor --task` report the choice. A profile may add
`models` hints per harness and `"required": true` to refuse a run instead of
falling back. The supervisor preference is independent of `harnesses`, which
assign the jobs' agents.

## Agent roles for `graphloom doctor --task` (0.15.0)

Each role may also set its model and effort (since 0.45.0):
`"implementer": { "harness": "claude-code", "model": "claude-sonnet-5-6", "effort": "high" }`
([design](../../../docs/design-issue-fix-graph.md#model-and-effort-per-role-0450)).

The graph declares the roles its profile assigns harnesses to, in
`GraphDefinition.agentRoles`: the implementer (write, `harnesses.implementer`),
the reviewer (read, `harnesses.reviewer`), the verifier (read,
`harnesses.verifier`, which must differ from the reviewer's), and since 0.17.0
the arbiter (read, `harnesses.arbiter`; its independence is its session's, so
it may share a harness with any role). The controller
never reads them. `graphloom doctor --task <task.yaml>` reports, per role,
whether its harness is enabled in the runner config, available on this machine,
and able to give the access, and lists the harnesses that could take the role
instead ([release design §4.4](../../../docs/design-release.md#44-graphloom-doctor)).

## Bundled open-code-review (0.14.0)

You don't need to install open-code-review. The plugin depends on
`@alibaba-group/open-code-review` at exactly 1.15.7. `npm ci` at the
repository root installs it, and the release tree ships it. npm installs the
native binary from the platform package, `@alibaba-group/ocr-linux-x64` and
so on, so no install step needs the network. `npm ci --ignore-scripts` gives
the same result. Every profile's `ocr` check runs
[`scripts/ocr-path.sh`](scripts/ocr-path.sh). The script prints the absolute
path of the first open-code-review that has delegation mode, in this order:

1. A path passed as the script's argument.
2. `$GRAPHLOOM_OCR_BIN`.
3. The bundled binary.
4. `ocr` on `PATH`.

The controller tells the check where the plugin is through
`$GRAPHLOOM_PLUGIN_ROOT`. The code reviewer runs the native binary directly,
so it needs no `node` on `PATH`. If no open-code-review is found, the check
stops the run and says that both the bundled copy and `ocr` on `PATH` are
missing. The
[design](../../../docs/design-issue-fix-graph.md#bundled-open-code-review)
gives the details. To pin another open-code-review, change the dependency and
both lockfiles, the repository root's and this plugin's.

## The Measure QL tickets: the banyandb-ql profile (0.12.0)

[`profiles/banyandb-ql.json`](profiles/banyandb-ql.json) runs the graph on the
Measure QL relational tickets R01 to R06 ([#197](https://github.com/hanahmily/graphloom/issues/197)).
They are tracked in the private `hanahmily/banyandb-ql-design` and implemented
in apache/skywalking-banyandb. The profile is banyandb's (same project,
regression runner, build checks, budgets and harnesses; its environment adds a
`docker` check) with three additions, each described below: the issue tracker
and its three design documents as context, delivery text that keeps the private
repository out, and a `bench-gates` final step.

- **Issues and context.** `issues` is `hanahmily/banyandb-ql-design`, and
  `issues.context` lists `docs/relational-design.md`,
  `docs/relational-tickets.md` and `docs/catalog-b-context.md` of that
  repository. The run reads them once (the GitHub token needs read access to the
  private repository) and gives them to the planner, the implementer and the
  reviewers, so a ticket that defers to them is planned against the real
  contract.
- **Delivery.** `pullRequest.reference` is `{ "style": "implements", "subject":
  "the Measure QL" }`. The commit's last line and the pull request's heading say
  "Implements the Measure QL <issue title>"; there is no `Fixes
  hanahmily/banyandb-ql-design#N`, the footer has no `{issue}`, and any mention
  of the private repository the agents wrote (a reference, a link, a context
  document's name) is dropped from the commit message and the body. The planner
  and implementer are also told to write public text that stands alone.
- **The `bench-gates` final step.** One `final` tier command, requirement
  `bench-gates`, runs once after code review converged. It
  - picks the Go image from `go.mod`'s `go` line (`golang:<version>`; override
    with `GRAPHLOOM_BENCH_IMAGE`);
  - mounts the checkout read-write at `/src` and the host's Go module cache
    read-only at `/go/pkg/mod`: `GRAPHLOOM_BENCH_GOMODCACHE`, else the
    operator's cache named by the `file://` proxy a confined job is given (a
    confined job's own `GOMODCACHE` is a run-scoped copy), else `go env
    GOMODCACHE`, the standard Go module cache; module downloads
    are off (`GOPROXY=off`, `GOTOOLCHAIN=local`);
  - runs `make bench-ql-report` in `docker run --rm --cpus=4 --memory=8g
    --memory-swap=8g`, as the invoking user, with every user-level directory
    (`HOME`, `GOCACHE`) inside the container's own `/tmp`, so the step needs
    nothing outside the checkout, the module cache and the run's report file.
    It also runs under the bubblewrap confinement of supervisor-originated jobs
    (whole filesystem read-only but the checkout and the run's scratch directory,
    a private `/tmp`, a redirected module cache), reaching the docker daemon
    through its socket; when it cannot reach the daemon or find a module cache
    it fails saying which;
  - expects `build/bench/ql-report.json` afterwards and wraps it in
    `{ "harness": { image, imageGo, cpus, memory, memorySwap }, "report": ... }`
    as the command's report file, refusing one over 60,000 bytes (a run keeps
    at most 64 KiB of a report).

  The make target is the ticket's own: its implementation adds it, together with the
  runner behind it. A checkout without the target fails the step with a message
  naming it, what it must write and how the step runs it, and the change goes
  back to the implementer. The planner's and implementer's guidance (the profile's
  `planning.notes`, which are `BENCH_GUIDANCE` in `src/bench.ts`) states the
  target, the report schema and the benchmark rules, citing
  `docs/relational-tickets.md`, "Benchmark rules for every ticket".

### The report: `ql-bench-report/v1`

```json
{
  "schema": "ql-bench-report/v1",
  "ticket": "R01",
  "environment": { "goVersion": "go1.26.10", "commit": "<sha>", "baseCommit": "<sha>", "seed": 20261024, "cpus": 4, "memoryBytes": 8589934592, "swapBytes": 0 },
  "budgets": { "queryBytes": 268435456 },
  "preflight": [
    { "facts": 1024, "dimensions": 64, "fits": true, "peakAccountedBytes": 1000000, "budgetBytes": 268435456 },
    { "facts": 16384, "dimensions": 1024, "fits": true, "peakAccountedBytes": 2000000, "budgetBytes": 268435456 }
  ],
  "gates": {
    "exactResults": { "checked": 52224, "mismatches": 0 },
    "failedTimedCalls": { "count": 0 },
    "accountedMemory": { "peakBytes": 2000000, "budgetBytes": 268435456 },
    "outstandingResources": { "count": 0 }
  },
  "cases": [
    {
      "name": "join-unique",
      "size": { "facts": 1024, "dimensions": 64 },
      "samples": [
        { "pair": 1, "order": "AB", "variant": "operator", "nsPerOp": 803, "allocBytesPerOp": 4096, "allocsPerOp": 12, "retainedBytes": 65536, "rpcP50Ns": 900000, "rpcP95Ns": 1400000, "rpcCpuNs": 700000 }
      ],
      "effects": [{ "metric": "nsPerOp", "comparison": "operator-vs-reference", "estimate": -0.97, "ciLow": -0.98, "ciHigh": -0.96, "confidence": 0.95 }]
    }
  ]
}
```

(`samples` lists every raw sample: five paired repetitions with alternated
`order`, for each variant; the example shows one.) The `bench-gates` validator
passes only when the command exited 0, changed no file, and the report is
complete and every **hard gate** holds, read from the counts and bytes, never
from a boolean the report carries:

| Hard gate | Holds when |
|---|---|
| exact results | `checked` > 0 and `mismatches` = 0 |
| zero failed timed calls | `failedTimedCalls.count` = 0 |
| bounded accounted memory | `accountedMemory.peakBytes` <= `budgetBytes` |
| zero outstanding owned resources | `outstandingResources.count` = 0 |
| preflight fits both sizes | an entry for 1,024/64 and for 16,384/1,024, each with `peakAccountedBytes` <= `budgetBytes` |

Complete means: the schema, the frozen environment (toolchain, commit, base
commit, seed, CPUs, memory), the effective budgets, a case at each of the two
sizes, exactly five alternated pairs per case (each holding every variant once, one `order` per pair, alternating) with `nsPerOp`,
`allocBytesPerOp` and `retainedBytes`, and an interval (`ciLow` <= `ciHigh`) on
each paired effect. **No latency is ever judged**: the timings (medians of the
samples, the effect estimates with their intervals, RPC p50/p95/CPU) go in the
pull request's `Benchmark` section, labelled reported only, and a result that
passes every gate passes whatever its timings.

### Running R01 to R06

1. Check out the base the ticket builds on. R01 builds on
   apache/skywalking-banyandb#1438's head (which contains #1432): `git fetch
   origin pull/1438/head:pr-1438`, then a worktree or clone at that branch is
   the task's `repo`. A later ticket stacks on the branch the earlier run
   produced: point `repo` at a checkout of that branch (the run's `fix/<issue>`
   branch, pushed or not), so its change is part of the base the ticket sees.
2. Copy [`examples/issue-fix-banyandb-ql-task.yaml`](../../issue-fix-banyandb-ql-task.yaml),
   set `repo` and name the ticket (`request: "Implement hanahmily/banyandb-ql-design#N."`).
3. Check it, with a token that can read the private repository:
   `GRAPHLOOM_GITHUB_LIVE_TOKEN="$(gh auth token)" graphloom check task.yaml`.
   The environment checks need docker, a module cache, the Go toolchain `go.mod`
   names, Node.js 24.6 and the other banyandb tools.
4. Run it as any issue-fix task (`graphloom run task.yaml`). The pull request
   body is the delivery command's report, with the Benchmark section.
5. To refresh the timings on an idle machine, run the same target outside a run, in the
   same container, from a clean checkout of the delivered branch:
   `docker run --rm --cpus=4 --memory=8g --memory-swap=8g --user "$(id -u):$(id -g)" -e HOME=/tmp -e GOCACHE=/tmp/gocache -e GOMODCACHE=/go/pkg/mod -e GOFLAGS=-buildvcs=false -e GOPROXY=off -e GOTOOLCHAIN=local -v "$PWD:/src" -v "$(go env GOMODCACHE):/go/pkg/mod:ro" -w /src golang:<go.mod's version> make bench-ql-report`,
   then read `build/bench/ql-report.json`. Gates are re-checked by the report; do
   not move a threshold after seeing results.

The rehearsal scenarios for this profile (`happy`, `bench-gate-fails` in
`src/rehearsal.ts`) are self-contained, so `graphloom rehearse task.yaml
--scenario happy --commands run` works in a real checkout of the base (set
`GRAPHLOOM_REHEARSAL_GITHUB_TOKEN` to a token that reads the private
repository). The stand-in's change adds a marker file and a test to
`pkg/timestamp`, and a `GNUmakefile` that includes the `Makefile` and adds a stub
`bench-ql-report` target writing a report (GNU make reads `GNUmakefile` first;
the rehearsal's checkout is thrown away). In `happy` the report passes and the
run reaches delivery with the Benchmark section. In `bench-gate-fails` the first
candidate's report fails a hard gate, the graph reenters Fix, and the corrected
candidate's report passes. The plugin's tests walk both reports through the
real validator.

## The final command tier (0.12.0)

A command may declare `tier: "final"` with `requirement: "final-checks"` (the
two go together). Final commands are for checks too slow to repeat every
round, such as a benchmark. They run once per candidate digest, in a checkout
of the candidate, after code review has converged on it and before delivery,
and Review's `final-checks` requirement is met only when every one passed and
changed no file. A failure is a real defect: the graph reenters Fix with the
failing output, under the same cap and corrections budget as a review
reentry (`review.maxReentries`; a candidate that the last pass left unchanged
goes to the supervisor instead), and the next candidate runs the cheap tier,
RED, the full tier, code review and the final tier again. A final failure from
before the operator's latest resume is run once more, as for any check. A
final command's optional `section` names a pull request section that shows
the `summary` its JSON report carries (a line or a list of lines), labelled as
reported. Profiles without final commands behave as before
([#196](https://github.com/hanahmily/graphloom/issues/196); see
[the design](../../../docs/design-issue-fix-graph.md#the-final-command-tier)).

Since 0.25.0 a final command may declare `inputs`, Git pathspec globs of the
files its result depends on (a leading `!` excludes). When every final command
declares them, each candidate first gets a read-only input digest job
(`final-inputs-<id>` commands, in the worktree); a candidate with no final run
of its own whose inputs match those of an earlier candidate's latest passing
final run reuses that pass instead of running the tier again. A failure is
never reused, any final job runs every final command, and a recheck runs the
e2e again ([reuse](../../../docs/design-issue-fix-graph.md#reusing-a-passed-final-check-0250)).
A final command may also declare `keepResources: true`: it then runs with
`GRAPHLOOM_KEEP_RESOURCES=1` (every final command gets `GRAPHLOOM_RUN_ID`) and
keeps what it creates across rounds; the profile must then declare
`environment.teardown`, which GraphLoom runs when the run ends
([kept resources](../../../docs/design-issue-fix-graph.md#keeping-a-final-checks-resources-across-rounds-0250)).

## Context documents (0.12.0)

A profile may declare `issues.context`, a list of `{ repo?, path, ref? }`:
documents the issue defers to, such as a design kept in another repository.
The graph reads each once, in the Fix step that reads the issue, records it as
evidence (path, blob sha, bytes) and gives it to the planner, the implementer
and the code reviewers under a heading naming its source. A document with
`repo` comes from the read-only `graphloom.github/get-file` executor; one
without is a file of the target repository at the base commit. Later edits do
not change a running or resumed run. Documents longer than 12,000 characters
together are written as read-only files below `.graphloom/context/` (which Git
ignores, so the delivered commit omits them) and listed in the prompts, because
an executor's assignment is limited (the coding agent's is 64,000 characters);
every agent job's input is checked against its executor's declared input shape.
A missing document, or more than 200,000 bytes of them, stops the run before any agent
([#195](https://github.com/hanahmily/graphloom/issues/195); see
[the design](../../../docs/design-issue-fix-graph.md#context-documents)).

## Agent wall clock and timeout continuation (0.13.0)

A profile's optional `agent` settings size the coding agents' jobs:

- `timeoutMs` is the wall clock every coding-agent job (plan, implement, code
  review, verification) asks for instead of the operator's default of one hour.
  The runner clamps it to the operator's `maxTimeoutMs` (default four hours),
  and the run's `activeMs` budget still bounds every job. `banyandb-ql` asks for
  three hours, because its feature tickets outgrow one; the other profiles keep
  the operator's default.
- `timeoutContinuations` (default 1, at most 3, 0 turns it off) is how many
  times per implement attempt the controller continues the implementer's own
  session when its job runs out of time after changing the worktree, telling
  the agent to check what is done and finish the rest. Each implement dispatch
  the graph makes (a first attempt, or a reentry after review feedback) gets
  its own allowance, which the continuations chained from it share. A timeout
  that changed nothing, kept no session, or comes after the attempt's last
  continuation still opens a supervisor episode. Each continuation is a
  dispatch charged to the run's budgets, and continues, rather than repeats,
  the correction it belongs to. The allowance became per attempt (it was per
  Fix generation) in the controller, with no change to this plugin; the
  harnesses now also keep the implementer's session when it is killed before
  it can save it while stopping.

## Rehearsal findings (0.12.1)

- `bin/buf` is an output of the BanyanDB profiles' `generate-proto` step. `make lint` and
  `make format` (under `make check`) run it from `api/` without installing it, so a prepare-cache
  hit must restore it. The other tools in `bin/` install themselves where they are used.
- Candidate checkouts commit their changes with the new objects in their own store (the
  controller packs them), because an object the shared source repository already holds is
  otherwise left there, and BanyanDB's `license-eye` (go-git) cannot read it through alternates
  ("object not found"). The banyandb-ql rehearsal no longer needs a per-run nonce.
- A rehearsal's run (id `rehearsal-<id>`) delivers to `rehearsal/<run id>/fix-<issue>`, which the CLI
  removes when it discards a `ready` rehearsal; a real run still delivers to `fix/<issue>`
  ([#199](https://github.com/hanahmily/graphloom/issues/199)).

## Review failures reenter Fix (0.11.0)

When code review fails only because findings are confirmed, the graph
reenters Fix itself instead of starting a supervisor episode: on the first
failing round, or when this round has fewer confirmed findings than before the last correction,
and while fewer than `review.maxReentries` (default 4) review reentries have
happened and the run has at least two corrections left. A disputed finding, a
round that is not converging, the cap, a low corrections budget, or any other
failure (incomplete passes, missing statuses, issues-file or contract
problems) still goes to the supervisor
([#193](https://github.com/hanahmily/graphloom/issues/193); see
[the design](../../../docs/design-issue-fix-graph.md#review-failures-the-graph-reenters-fix-or-the-supervisor-decides)).
The rehearsal scenario `review-reenters` (go-test profiles) covers it.

## Work runs without a decision record (0.10.3)

Review and delivery use the latest *valid* decision record from any work run. A
work job that carries no decision-record contract, such as one a supervisor
dispatches, is not the implementer's answer; when no work run recorded a valid
record the graph asks the supervisor for one instead of failing
([#191](https://github.com/hanahmily/graphloom/issues/191)).

## Generated files, duplicate findings and acceptance coverage (0.10.0)

- A profile command may declare `writes`: the files it regenerates, such as
  canopy's `canopy/LICENSE` and `canopy/licenses/**` for `make license-dep`.
  The implementer's write scope covers them even when `protectedPaths` lists
  them, so a correction for a failed license check is not refused for scope.
  A `writes` path below a protected directory is a `+path` exception in the
  scope (the rest of the directory stays excluded).
- A problem the code reviewer raises twice (per file and in the whole-change
  check or a sweep pass) is one finding when the lines overlap on the same
  path in the same round; a comment marked `distinct` stays separate. Only
  passes whose result carries `contract: "dedupe-1"` merge, so evidence from
  before 0.10.0 replays with its original finding ids.
- The planner lists the issue's acceptance items (`acceptance`) and the
  implementer maps each to files and tests (`coverage`); the graph checks the
  map before code review and sends the change back for anything uncovered. A
  plan without `acceptance` runs as before. The contract is
  `decision-record-v2` with these two optional fields.

### Refreshing the pinned CONTRIBUTING.md

The banyandb profile pins `CONTRIBUTING.md` by sha256 (`environment.pinnedFiles`),
and a different file in the repository blocks a run with `environment_changed`.
With the task's `grants: sourceRepair: true`, the supervisor re-pins it for that
run (`qualify_repair` target `environment`: the digest at the run's base, kept
only if the environment checks then pass, so a Go version the host lacks still
stops the run; see the
[core design](../../../docs/design-typescript-core.md#re-pinning-a-drifted-environment-pin)).
Without the grant the run stops. Either way, refresh the pin for future runs
and the fixture the tests use:
`git -C <skywalking-banyandb> show origin/main:CONTRIBUTING.md | sha256sum` gives
the digest; put it in `profiles/banyandb.json`, copy the file to
`examples/skywalking-banyandb/CONTRIBUTING.md`, rebuild, and regenerate the
manifest (`npm run manifest`). The pin was refreshed in 0.10.0.

## The canopy profile

[`profiles/canopy.json`](profiles/canopy.json) (since 0.9.0) checks changes
under `canopy/` in apache/skywalking-banyandb, an npm workspace (`web`,
`server`, `shared`) tested with Vitest. Select it with
`config: plugins/issue-fix/profiles/canopy.json` and a request such as
`Fix apache/skywalking#14001.`; [`../../issue-fix-canopy-task.yaml`](../../issue-fix-canopy-task.yaml)
is a ready task. The banyandb profile cannot check such a change: its
`make test-ci` command fails when the change touches no Go package.

- **Environment.** `node` must equal `canopy/package.json`'s `engines.node` (an
  exact pin, as the repository's `make check-node-version` requires), plus
  `git`, `license-tools` (`make`, and `go` or `bin/license-eye`, for
  `make license-dep`), `ocr`, `codex` and `claude`. Prepare runs
  `npm ci --include=dev` in `canopy/` (dev dependencies matter: an agent shell
  often has `NODE_ENV=production`), cached on the lock file and the
  workspaces' `package.json` files, with the `node_modules` directories as its
  outputs.
- **Cheap tier**, run beside GREEN: `test-changed` runs `npm run -w <ws> test`
  for each workspace the change touches (`shared/` and canopy's root files run
  both; a change touching no workspace fails), then `npm run typecheck` and
  `npm run lint`, each in `canopy/`.
- **Full tier**, only once the cheap tier and GREEN passed: `npm run build`,
  `npm test` for all workspaces, and `make license-dep` with
  `make check-license-outputs` from the repository root. `license-dep`
  reinstalls the canopy dependencies it prunes, and runs last. The Playwright
  tests (`canopy/e2e`, `npm run e2e`) are not run; the planner marks a change
  that needs them `needsE2E`.
- **Self check.** The implementer runs `npm run -w <ws> typecheck` and `lint`
  for the workspaces it changed (all three when `shared/` changed).
- **Regression test.** A Vitest test, named by its path from the repository
  root (`canopy/server/test/config.test.ts`,
  `canopy/web/src/components/Pager.test.tsx`) and its full name. The `vitest`
  runner runs it from the nearest `package.json` (the workspace) with the
  hoisted `canopy/node_modules/.bin/vitest`, so nothing in the profile selects
  a directory. Two changes to the runner came with the profile and apply to
  every `vitest` profile. It forces `NODE_ENV=test`: under `production`, React
  loads its production build and every component test fails in setup (the
  profile's test commands set it too). And its reporter and name pattern work
  with vitest 5, which canopy uses: vitest 5 no longer calls `onFinished`, and
  joins a test's titles with ` > ` where vitest 3 uses a space.
- **Budgets** are banyandb's scaled down for a single-workspace UI change
  (3,000 agent invocations, 150 jobs, 250 decisions, 50 corrections, 10 hours of
  active time). They are unmeasured: no live run has used this profile yet.
  Measure one with `graphloom stats` and revise them ([budgets](../../../docs/budgets.md)).
- Not run: `license-check` (the license-header scan, slow on the whole
  repository). A new source file still needs the Apache header.

## Another repository

Copy a profile beside your task, adjust it, and name it with `config:`. A
profile selects one of the built-in regression runners (`go-test`, `vitest`);
another test framework needs a new runner in `src/runners/`.

## Build and repair

```sh
npm run build -w @graphloom/plugin-issue-fix
npm test -w @graphloom/plugin-issue-fix
npm run manifest -w @graphloom/plugin-issue-fix   # after build
node <installed>/scripts/qualify.mjs <candidateRoot>  # repair preflight
```

The manifest declares `taskConfig: "required"` and pins the source,
profile, test and lock digests, but no requirements: they depend on the
profile, and each run pins the ones `describe(config)` returns.
`src/qualification.ts` holds positive and negative cases for every validator
under both shipped profiles.
