# Issue-fix graph

Status: implemented, 2026-10-15, as
[`examples/plugins/issue-fix`](../examples/plugins/issue-fix/). No live run has
been made with it yet; its banyandb profile replaced the BanyanDB-only
banyandb-fix graph, since removed, whose live runs it inherits.
Version 0.4.0, 2026-10-17, adds the [issues file](#the-issues-file).
Version 0.5.0, 2026-10-19, has the code reviewer review [every changed
file and the change as a whole](#every-changed-file-and-the-change-as-a-whole).
Version 0.6.0, 2026-10-19, declares the profile's measured `budgets` as the
graph's default budgets ([budgets](budgets.md)).
Version 0.7.0, 2026-10-20, delivers the decision record's `change`, not the
implementer's last-round `summary`, as the commit message and pull request
summary ([#161](https://github.com/hanahmily/graphloom/issues/161)).
Version 0.8.1 splits the BanyanDB profile's `make generate` into separately
cached steps (proto, mcp npm install, mocks) with declared inputs and outputs,
so checkouts of a run reuse each output while its own inputs are unchanged
([#174](https://github.com/hanahmily/graphloom/issues/174)).
Version 0.9.0 adds the [`canopy` profile](../examples/plugins/issue-fix/README.md#the-canopy-profile)
for Node/TypeScript changes under `canopy/` in skywalking-banyandb, and makes the
`vitest` runner force `NODE_ENV=test` and work with vitest 5
([#179](https://github.com/hanahmily/graphloom/issues/179)).
Version 0.10.0 lets a profile command declare `writes`, the files it regenerates,
which the implementer may then write even under a protected path
([#181](https://github.com/hanahmily/graphloom/issues/181)); records one review
finding per problem across passes ([#182](https://github.com/hanahmily/graphloom/issues/182));
and checks, before code review, that the implementer's `coverage` covers each of the
planner's `acceptance` items ([#183](https://github.com/hanahmily/graphloom/issues/183)).
Version 0.10.3 reads the latest valid decision record in review and delivery, so a
supervisor-dispatched work run without one no longer crashes the graph
([#191](https://github.com/hanahmily/graphloom/issues/191)).
Version 0.10.4 declares a 6 h `waitMs` in every profile, so a coding-agent harness's usage-limit reset can be waited out instead of stopping the run ([#189](https://github.com/hanahmily/graphloom/issues/189)).
Version 0.11.0 reenters Fix itself when code review fails only on confirmed findings and the loop is converging, instead of handing every such failure to the supervisor ([#193](https://github.com/hanahmily/graphloom/issues/193); see [review failures](#review-failures-the-graph-reenters-fix-or-the-supervisor-decides)).
Version 0.12.0 reads the profile's [context documents](#context-documents) once and gives them to the planner, the implementer and the code reviewers ([#195](https://github.com/hanahmily/graphloom/issues/195)), runs a profile's [`final` tier commands](#the-final-command-tier) once after review converged ([#196](https://github.com/hanahmily/graphloom/issues/196)), and ships the [banyandb-ql profile](#the-measure-ql-profile-and-benchmark-gates) with its `bench-gates` requirement and a delivery option that keeps a private tracker out of the commit and the pull request ([#197](https://github.com/hanahmily/graphloom/issues/197)).
Proposed for a later version (0.18.0 took test-first fixes): [code quality gates](#code-quality-gates) on the functions a change adds or modifies (complexity, nesting, CRAP, mutation), with the metrics defined in [code quality metrics](design-code-quality-metrics.md).
Version 0.17.0, 2026-11-19, adds [Arbitrate](#arbitrate-designed-for-0170), a supervisor-only node in which an independent arbiter, or the operator, rules on design conflicts between review and implementation, and declares the Fix⇄Review loop as edges of the [graph topology](design-graph-topology.md) (`sdkProtocol: 2`; a 0.16 run cannot move to it with `--update-plugin`).
Version 0.17.2, 2026-11-24, records the GitHub reads every rehearsal scenario makes, so `graphloom rehearse --offline` asks no GitHub: the issue the scenarios replay (`REHEARSAL_ISSUE`, apache/skywalking#14111 in the profile's issue repository), its comments, and a stand-in text for each context document the profile names in another repository; `rehearsalRequest(config)` in the rehearsal entry is the request a rehearsal task carries. The scenarios are designed for `--commands run` ([rehearsal design §8](design-graph-rehearsal.md#8-decisions-and-open-questions)).
Version 0.17.3, 2026-11-24, rehearses every answer `arbitrate-operator`'s blocker names: `ruling=review-stands` (back to Fix), `ruling=implementation-stands` (to Review) and a decline (to Review), each a scenario answer ([rehearsal design §4.4](design-graph-rehearsal.md#44-scenarios)) that runs to a `ready` verdict; before, only implementation-stands was scripted, and the first answer the blocker suggests exhausted the scripted supervisor.
Version 0.18.0, 2026-11-28, fixes behavioral review findings [test-first](#test-first-fixes-of-behavioral-findings-0180): the verifier judges whether a finding is behavioral; before Fix changes code for a confirmed behavioral finding, the implementer's test must fail on the reviewed change, and the fix must carry it unchanged and pass it; a finding the implementer cannot reproduce goes to the arbiter. A 0.17 run moved onto it with `--update-plugin` keeps its pinned verification schema, and so today's handling.
Version 0.19.0, 2026-11-30, adds the [`loopCandidates` hook and the profile `loop` section](#looping-listing-built-in-0190-triage-built-in-0200); the graph is unchanged.
Version 0.20.0, 2026-11-30, adds [Triage](#looping-listing-built-in-0190-triage-built-in-0200), a first node that reads the issue, its timeline and the repository's pull requests and ends the run as a successful skip when the issue is closed or already has a pull request; the topology gains the node `triage` and the edge `triage → fix`, starts at `triage` and ends at `triage` or `review`. A 0.19 run moved onto it with `--update-plugin` is refused (the topology differs); runs pinned to 0.19 are unaffected.
Version 0.21.0, 2026-12-01, makes design conflicts reach the arbiter: a design-conflict handover leads with its instruction (enter Arbitrate) and offers Arbitrate as required before a stop, Arbitrate is entered only on that offer ([topology §5.6](design-graph-topology.md#56-offers-when-a-node-may-be-entered-and-an-entry-required-before-a-stop)), and the verifier is given the plan's acceptance items and the pinned issue text ([the supervisor judges](#when-the-graph-hands-a-design-conflict-to-the-supervisor), [verifying findings](#verifying-findings)). The topology is unchanged, so a 0.20 run may move onto it with `--update-plugin`.
Version 0.21.1, 2026-12-01, checks before a run that the profile's documents in the target repository (its `issues.context` files and a principles file read at the base) exist at the base commit: an environment check, `context-documents`, that `graphloom check`, `graphloom doctor --task` and the hub's preflight run, naming each missing document and the commit ([context documents](#context-documents)). The topology is unchanged.
Version 0.22.0, 2026-12-02, adds the optional profile section [`toolchains`](#what-is-generic-and-what-the-profile-supplies): the exact Go, Node, Java, kind, Helm and kubectl versions the repository needs, which `describe` declares as `GraphDefinition.toolchains` and every run resolves through the operator's toolchains config and pins at intake ([per-run toolchains §2](design-toolchains.md#2-declaration-the-task-file-and-the-graph)). The graph is unchanged.
Version 0.23.0, 2026-12-02, begins [aligning the review with pr-review](#review-aligned-with-pr-review): the shared review profile `projectReview`, which pr-review and pr-intake-review read too, and profile sets that hold every graph's profile in one file ([B](#b-one-shared-review-profile-0230); issue-fix now vendors the review kit), and medium findings verified and fixed in the last discovery round instead of dropped ([C](#c-medium-findings-in-the-last-discovery-round-0230)). Nothing pinned changes, so a 0.22 run may move onto it with `--update-plugin`.
Version 0.24.0, 2026-12-02, completes [aligning the review with pr-review](#review-aligned-with-pr-review) ([A as built](#a-as-built-0240)): each discovery round reviews the correctness, maintainability and security aspects in turn with pr-review's rule files, each with its sweep and verifier, and the maintainability reviewer judges the leads the review kit computes from the change's static measurements, test map and whole-repository searches; a confirmed `reuse`, `split-function`, `crap` or `weak-test` finding is critical and blocks; a review round that passes is the last discovery round, so its medium findings are verified and fixed; the result contract is `code-review-v3`, so a 0.23 run keeps its version.
Version 0.24.1, 2026-12-02, fixes the reverted RED for a change that adds files (hub run `hub-9b7f061d`, a new Go package whose test cannot build at the base): RED runs again when the implementer's decision record replaces its `revertPatch` on an unchanged candidate, instead of judging the earlier patch's run forever; and a patch written with only `---`/`+++` headers, which `git apply` takes, no longer fails as having "reverted no file". Nothing pinned changes. A hotfix 0.22.2, the same fix on 0.22.1, lets a run pinned to 0.22.1 on GraphLoom 0.2.22 take it with `--update-plugin`.
Version 0.24.2, 2026-12-02, makes the graph's needs of the environment one check, `issue-fix` (the context documents at the base commit, then where the plugin and Go live), in place of 0.24.0's three (`context-documents`, `plugin-root`, `go-root`), which took a profile of 15 checks to 18 commands, over the SDK's bound of 16, so `graphloom check` refused it as `environment declares more than 16 commands`; a profile declares at most 15 commands, checks and preparation together, and the profile parser refuses a 16th by name ([why](#context-documents)). The topology is unchanged.

Version 0.25.0, 2026-12-03, speeds up the final tier: a final command may declare `inputs`, and when every final command does, a candidate whose inputs match those of an earlier candidate's passing final run [reuses that pass](#reusing-a-passed-final-check-0250) instead of running the e2e again (never a failure; a recheck always runs it); and a final command may declare `keepResources`, so its cluster [stays across review rounds](#keeping-a-final-checks-resources-across-rounds-0250) until the profile's `environment.teardown`, which GraphLoom runs when the run ends ([run-end teardown](design-typescript-core.md#20-run-end-teardown)). The topology is unchanged.

Version 0.26.0, 2026-12-03, makes [Triage](#looping-listing-built-in-0190-triage-built-in-0200) skip only an issue a pull request *closes* (a closing keyword in its title or body, GitHub's closing reference, or the head branch `fix/<issue>`), never one a pull request only mentions; adds a fourth read, `graphloom.github/list-issue-closing-pulls` (executor-github 0.3.0, which also reports what each timeline pull request closes); lets the request override Triage for its one run (`ignorePullRequests: [n, ...]`, `force: true`); and ends a skip with the outcome `skipped` ([`StopSpec.outcome`](design-typescript-core.md#the-outcome-of-a-success)), shown as `succeeded (skipped)`. The topology is unchanged; the requirement statement changed, so a 0.25 run keeps its version.

Version 0.27.0, 2026-12-03, adds three optional [loop selection rules](#looping-listing-built-in-0190-triage-built-in-0200) to the profile's `loop` section, each off unless set: `skipBlocked` (skip an issue an open issue blocks), `skipUmbrellas` (skip an issue with sub-issues) and `milestones: "in-order"` (only the earliest milestone, by due date, that still has an open issue supplies candidates; issues with no milestone come last). Their reads are `graphloom.github/list-issue-relations` and `graphloom.github/list-milestone-open-issues` (executor-github 0.4.0), and a skipped issue reaches `loop decisions` with its reason through the hook protocol's new `skipped` list ([loop design §14.2](design-loop.md#142-shapes)). The graph is unchanged; the manifest's `loop.reads` grows, so a loop over 0.26 needs `loop add --replace` to accept it.

Version 0.29.0, 2026-12-05, [fits every agent assignment](#every-assignment-fits-the-executors-bound-0290) to the coding agent's 64,000 characters: the implementer's assignment after many review rounds keeps inline what the pass acts on and moves the decision record, the complete feedback, the regression test files and the rulings to files under `.graphloom/review/` that it names, and any other assignment over the bound is a file with its start inline. A run that stopped "incompatible task" on a 0.28.0 assignment resumes with `--update-plugin` and builds the job again.

Version 0.30.0, 2026-12-05, makes pinned tests, formatters and the repository's testing rules work together ([formatting, testing rules and pinned tests](#formatting-testing-rules-and-pinned-tests-0300)): the optional profile field `format` names the repository's formatters, and the graph formats an arbiter's proof test before it runs and pins it, and compares a pinned regression test with the change's file through the formatter, so a layout-only difference is not a conflict; `testing.rules` are given to the planner, the implementer and the arbiter and an independent check holds every proof test to them; `testing.integration` runs the repository's integration tests through a wrapper the profile declares, so a reproduction or a proof test can run against a real service; a pinned test the implementer cannot keep together with the checks stops for the new `regression-test` approval instead of a prose question; and every Fix and Review handover offers Arbitrate while a design conflict has no ruling, so a supervisor question answered "rule on it first" can be carried out. The topology is unchanged; the approvals and result contracts grow, so a 0.29 run keeps its version.

Version 0.31.0, 2026-12-06, lets a profile declare [several regression runners](#several-runners-selected-per-test-0310), each selected by what the test is (its file's path, its name, or both): `regression.runners` lists them in order, each a built-in runner kind with optional `paths`, `names`, `wrapper` and `convention`, and a test runs with the first that selects it. A Go repository with a ui/ Vitest package can then prove a UI finding with a Vitest test while its database tests still run through the integration wrapper. Every run of a named test (RED, GREEN, a reproduction, a finding's regression test, a proof test) goes through the selection, and the planner, the implementer, the reproduction, the arbiter and the testing-rules check are told the runners; a test no runner selects is a correction. A profile with `regression.runner` (and `testing.integration`) is read as the equivalent list and runs the same argv; its requirements, statements, contracts and topology are unchanged.

Version 0.32.0, 2026-12-06, adds [Integrate](#integrate-0320), a node between Review and the end: once Review accepted the change, the run's base is refreshed from where it came from (the remote's default branch, fetched by GraphLoom outside every job, or the clone's HEAD; [core §21](design-typescript-core.md#21-refreshing-a-runs-base)) and the change is carried onto the new head; a conflict goes to a resolver that keeps both sides' intent, Fix's and Review's checks run again on the integrated change (the profile's commands of every tier, the regression test through its runner, and a verify-only code review pass), a check that now fails re-enters Fix with the failure as its task, and a conflict that cannot be resolved with confidence stops as the formal question `integration-conflict`. The topology gains the node `integrate` and the edges `review → integrate` and `integrate → fix`, and ends at `triage` or `integrate`, so a 0.31 run cannot move onto it with `--update-plugin`.

Version 0.33.0, 2026-12-07, settles [the changelog after an integration](#the-changelog-after-an-integration-0330) without an agent where it can: a conflict in the profile's `changelog` that only adds entries on both sides is merged by the graph itself before any resolver (the base's side, plus the change's entries not already present, in their subsections), so a changelog-only conflict runs no resolver and with other conflicts the resolver gets only the rest; after every move, conflicted or not, an entry a clean rebase left under a version the base released meanwhile is moved into the current first section, and the changelog is checked (each of the change's entries and the base's once in the current first section); a failed check re-enters Fix with it as the task. The topology is unchanged.

Version 0.34.0, 2026-12-09, makes the [`regression-test` approval](#when-a-pin-conflicts-with-the-checks) move a pin only to a proven version (hub run `hub-a8de8d2b`, where approving a regression test the base's removed API forced the implementer to port changed nothing): the approval no longer takes the file as last observed before it, which there was the pinned bytes the implementer had put back when it reported blocked, but the change's version once it fails by assertion with the finding's fix reverted (a patch the implementer gives in the decision record's new `pinReverts`) and passes on the change; the approval's `finding` input takes a list (`I2,I9,I12`), each approved finding's pin moves on its own so the next stop names only those left, and its proof has its own bound instead of waiting on the spent Fix corrections. The topology is unchanged; the approval's declaration and the decision record's contract grow, so a 0.33 run keeps its version.

Version 0.35.0, 2026-12-15, lets the profile's [`toolchains`](#what-is-generic-and-what-the-profile-supplies) name the repository file that holds a version instead of the version (`{ "go": "from:go.mod" }`): GraphLoom reads it at each run's base commit at intake and pins the version it names ([per-run toolchains §2.1](design-toolchains.md#21-a-version-the-repository-names-fromfile)); the graph is unchanged.

Version 0.36.0, 2026-12-16, makes [a maintainer's answer bind the run](#a-maintainers-answer-binds-the-run-0360) (hub run `hub-25f4ea1f`, where the operator's answer to `maintainer-decision` was recorded and the next implementer pass asked the same question again): every later planner and implementer assignment quotes each `operator-answer` verbatim with its question as a binding decision; a blocked record from before the answer is continued with it; a later blocked record whose question quotes no answer goes back with the answer once and then to the supervisor, never to the operator a second time; and a `scopeExceptions` entry may name files under a protected directory, which the write scope then opens one by one. The topology and the contracts are unchanged, so a 0.35 run moves onto it with `--update-plugin`.

Version 0.37.0, 2026-12-18, never plans from [a cut requirement](#a-cut-requirement-stops-the-run-0370) (an issue-fix run on apache/skywalking#14296, a 5,640-character issue whose last section, from character 4,728, assigned required scope: executor-github cut every body at 4,000 characters with no flag, the run recorded that the issue did not mention the scope, left it out and delivered "Fixes #14296"). executor-github 0.10.0 returns a body whole up to GitHub's 65,536 characters and flags a cut; Triage (the body) and Fix (the comments) stop with the formal question `issue-text-cut` on a text a read cut, flagged or cut silently by an older executor, and go on once the operator answers. The code reviewer's background says where it cuts the issue. A long, complete issue reaches the agents whole through the [assignment fitting](#every-assignment-fits-the-executors-bound-0290) of 0.29.0.

Version 0.37.19, 2026-12-24, takes the reverted RED's patch from a file (hub run `hub-11943f77`, an enhancement whose test cannot build at the base: the implementer checked its revert patch with `git apply -R --check`, then retyped it into its decision record with one word of a trailing context line changed, so RED's `git apply -R` failed and a correction went on writing the patch again): the graph asks for the patch in `.graphloom/revert.patch`, which Git ignores, with the record's `revertPatch` naming that file; it reads the file back after the implementer's run and RED applies exactly its bytes, and a record naming a file that is missing or empty is asked again, saying so. An inline diff is still taken as before. The topology is unchanged.

Version 0.37.20, 2026-12-24, tells the implementer to run only targeted tests (an issue-fix run on apache/skywalking#14397, 8 Fix attempts: the implementer's session spent about 48 minutes in `sleep` on its own background `ginkgo --race` runs, 58 minutes in whole-package `go test` and 21 in `go vet` and `golangci-lint`, all of which the cheap, full and final tiers run on every candidate anyway and feed back): its instructions now say to run only its regression test and the findings' tests, in the foreground, to leave lint, race and full-suite runs to the graph's tiers, and never to start a command in the background and then sleep or poll it. The profile's `implementation.selfCheck` commands are the optional quick set and stay the exception; `planning.notes` still follow. The topology is unchanged.

Version 0.37.21, 2026-12-24, asks for a fix of the whole class when a finding comes back twice (an issue-fix run on apache/skywalking#14397: one finding survived four Fix attempts and another was reopened three times, each Fix patching the path in the reviewer's example while the next review found another path past the same rule, at 30 to 90 minutes a Fix and 25 to 30 a review round): from an issue's second `reopened` event in the issues file's history (the reviewer found its fix still present, or the verifier confirmed it again) the Fix feedback for that issue also asks the implementer to state the rule the finding enforces, to route every path that can break it through one helper and make the other paths impossible, and to add a test that covers the class, not only the reported example. The first reopening keeps the wording. The topology is unchanged.

Version 0.38.0, 2026-12-25, [verifies a round's findings in parallel](#verifying-findings-in-parallel-0380) (an issue-fix run on apache/skywalking#14397: each review round took 25 to 30 minutes, most of it verification sessions that ran back to back): the pending findings are split by finding order into at most `verification.concurrency` (default 1, so nothing changes until it is raised) read-only verification jobs sent as one `dispatch_batch` ([core design §4.8](design-typescript-core.md#batch-dispatch)), whose verdicts are joined in finding order. The runner's `maxConcurrentAgentJobs` (default 1) decides how many run at once, so nothing runs side by side until the operator raises both it and `verification.concurrency`. The topology is unchanged.

Version 0.38.1, 2026-12-26, makes [a decision record follow a supervisor's repair](#a-decision-record-follows-a-supervisors-repair-0381) (hub run `hub-f1a4ff6e`: the implementer's valid records belonged to the first candidate, the supervisor's free-form work jobs then rewrote files, and `decisions-recorded` stayed inconclusive with "the result is not an object" through four rechecks, because nothing dispatched the implementer again): the validator says that no implementer answered on the current change and what would satisfy it, and Fix asks the implementer to confirm or update its record for the change as it is, outside the corrections budget. The topology and the contracts are unchanged, so a 0.38.0 run moves onto it with `--update-plugin`.

Version 0.39.0, 2026-12-27, adds the [review backlog](#looping-listing-built-in-0190-triage-built-in-0200) rule to the profile's `loop` section: `maxAwaitingReview` starts no new issue while that many delivered pull requests (open, not draft, by `loop.assignee`, closing a tracker issue) await review (executor-github 0.14.0 adds `closes` to `list-pulls`); the graph is unchanged. The manifest's `loop.reads` grows by `graphloom.github/list-pulls`, so a loop over 0.38 needs `loop add --replace`.

Version 0.40.0, 2026-12-27, adds [two-step delivery acceptance](#delivery-acceptance-0400): a mechanical check of the delivered branch (always on) and a read-only agent that judges the delivered change against the issue's own words (`delivery.acceptanceCheck`, default on); either sends what fails back to Fix without interrupting the operator. The run reports its delivery (`branch`, `commit`, the pull request body artifact) as data, which the hub's succeeded event prints ([#522](https://github.com/hanahmily/graphloom/issues/522)).

Version 0.40.1, 2026-12-28, carries the review kit change of pr-review 1.5.3 (a review superseded before Fetch ends as a successful no-op; issue-fix runs neither review Fetch, so its behavior is unchanged).

Version 0.40.2, 2026-12-28, carries the review kit change of pr-review 1.6.0 (the reporter's newcomer rules and `terms`, the profile keys `report.glossary` and `design.paths`, [PR review §6.13](design-pr-review-graph.md#613-written-for-a-newcomer)); issue-fix's own graph is unchanged, and `report.sections` is optional in the shared profile parser.

Version 0.41.0, 2026-12-28, starts [a fresh implementer session on a long run](#a-fresh-implementer-session-on-a-long-run-0410) (an issue-fix run on apache/skywalking#14397, whose implementer ran one continued session for 563 minutes): every implementer job continued the newest implementer session, so on a long run one session grew for hours and the harness's compaction of it could silently drop constraints. The profile's new `implementer.freshSession` (default on: 120 minutes of the continued chain's agent time or 6 continuations, whichever comes first; `false` turns it off) makes the next implementer job, past either bound, start fresh with a hand-off rebuilt from the run's durable state: the issue snapshot, the operator's request, the candidate change's files against the base and how to read it, the predecessor's last report and whether its last turn ended without a result, the regression tests pinned to the change, the review issues still open, and the decision record, rulings and operator answers every pass already gets, said to bind. The decision summary says why. The controller now records when each job's turn began (`AgentSessionView.startedAt`, generic) and dates a batch job's session by the end of its own run; on an older controller the chain is bounded by its continuations alone. The topology and the contracts are unchanged, so a 0.40 run moves onto it with `--update-plugin`.

Version 0.41.1, 2026-12-28, makes [the acceptance coverage follow a supervisor's record](#acceptance-coverage-on-a-record-recovery-work-gave-0411) (hub run `hub-a48bc99c`: after Fix spent its two corrections, the supervisor's work jobs, held to the decision-record contract, returned records without `acceptance` or `coverage`; the coverage check read the newest of them, found A1 to A3 uncovered, and with no correction left handed the run to the supervisor until the stalled trigger stopped it, though the candidate had the tests): when the record the check reads came from recovery work, not from the implementer (told by the controller's session key, `implementer` against `work:<executor>`, not by the contract), Fix asks the implementer to restate its record for the current change with the coverage, once per candidate and outside the corrections budget; a restated record that still lacks it takes the correction or supervisor path as before. The controller's `RunView.recheckJobs` now dates each requirement's latest recheck outcome (`latest.at`) and names the stage's check jobs that settled after it (`latest.judgedBefore`), so the supervisor can tell a stale verdict from a current one (generic: operation ids and times only). The topology and the contracts are unchanged, so a 0.40 or 0.41.0 run moves onto it with `--update-plugin`.

Version 0.41.2, 2026-12-28, counts [a correction whose assignment is written to files](#every-assignment-fits-the-executors-bound-0290) once (found while fixing 0.41.1): when an implementer job's assignment did not fit inline, the write of its files carried the private state the job's dispatch set (`corrections + 1`), and the next call, reaching the same branch from that state, counted the correction again, so one correction spent two of Fix's two and the run reached the supervisor (`Fix still fails after 2 corrections`, or the acceptance coverage's, the revert patch's or a pinned regression test's) after one. A write before an agent job, and the escalation of a failed one, now keep the state as the decision found it, in the one place every agent dispatch goes through, so the counted correction, the coverage mark of 0.41.1 and any other bookkeeping of the dispatch are committed only with the job. The topology and the contracts are unchanged, so a 0.41 run moves onto it with `--update-plugin`.

Version 0.41.3, 2026-12-28, tells the implementer's records from recovery work by [the controller's evidence origin](design-typescript-core.md#evidence-origin) (`EvidenceRecord.origin`, `graph` or `supervisor` with the job's dispatch key) instead of by session records alone: `answeredAsImplementer` (the acceptance-coverage restatement of 0.41.1) takes a record as the implementer's when it was stamped `graph` with the `implementer` key, and falls back to the session key (and, with no session listed, the result contract) for a record without an origin, a state recorded before. `latestImplementerRecord`, the RED and GREEN readers and the decision-record validators keep reading any work run's record, as before: a supervisor's record of the change it repaired still describes the change, and the restatement is what asks the implementer for its own. The topology and the contracts are unchanged, so a 0.41 run moves onto it with `--update-plugin`.

Version 0.41.4, 2026-12-28, carries the review kit change of pr-review 1.7.0 (a review pins the commit it started on, [triage loop §6.2](design-pr-triage-loop.md#62-a-review-pins-the-commit-it-started-on)); issue-fix does not run a review Fetch or Publish, so its behavior is unchanged, and a 0.41 run moves onto it with `--update-plugin`.

Version 0.41.6, 2026-12-28, declares what its operator stops wait on (`StopSpec.needs`: `environment` for an unusable task, profile, delivery or base refresh, `decision` for `cannot reproduce`; [core §8.1](design-typescript-core.md#81-when-a-stop-is-the-operators-real-decisions-possible-defects-loops)); a stop it gives up on stays a possible defect.

Version 0.41.7, 2026-12-28, carries the review kit change of pr-review 1.8.0 (the review loops' candidates name a group, [triage loop §6.3](design-pr-triage-loop.md#63-several-loops-on-one-pull-request)); issue-fix's behavior is unchanged, and a 0.41 run moves onto it with `--update-plugin`.

Version 0.42.0, 2026-12-28, lets the operator's answers reach the delivery ([#552](https://github.com/hanahmily/graphloom/issues/552)): the acceptance reader judges the delivered change and the pull request body against the issue and the operator's answers (`RunView.operatorAnswers`, [core §19](design-typescript-core.md#19-questions-a-supervisor-stop-asks-the-operator)), and a miss on the body's words alone goes back as a [body-only correction](#a-miss-on-the-pull-request-bodys-words-alone) that spends no reentry and no correction.

Version 0.43.0, 2026-12-28, can [open the pull request itself](#opening-the-pull-request-0430) ([#552](https://github.com/hanahmily/graphloom/issues/552)): the profile's `delivery.openPullRequest` (off by default, so a delivery stays local) makes Integrate's tail push `fix/<issue>` with the new `graphloom.github/publish-branch` (executor-github 0.15.0, the push package, `github.pushTokenEnv`) and open a ready pull request with `graphloom.github/create-pull` (`github.writeTokenEnv`); the delivery reports the pull request's address and number. A missing grant stops `needs: authority`.

Version 0.43.1, 2026-12-29, fixes the loop's wide round: with `loop.maxAwaitingReview` and a listing of several pages it asked the review-backlog read again under the id `pulls`, which the loop evaluator blocks (`duplicate read id "pulls" in this tick`); the second ask is now `pulls-again`.

Version 0.43.3, 2026-12-29, carries the review kit change of pr-intake-review 0.20.0 (the rules of a report a newcomer can read, [PR review §6.14](design-pr-review-graph.md#614-a-report-a-newcomer-can-read)); issue-fix writes no change report and its behavior is unchanged.

Version 0.43.2, 2026-12-29, carries the review kit change of pr-intake-review 0.19.0 (the profile's `stageLabels` accepts `invalid`); issue-fix's behavior is unchanged.

Version 0.44.0, 2026-12-30, can write [a release note section](#the-release-note-section-0440) into the pull request body: with the profile's `pullRequest.releaseNote` (`{ "heading": "Release note" }`), the implementer's decision record says in `releaseNote` what the project's users notice, or `NONE`, for repositories whose release script collects the notes from merged pull requests instead of from a changelog each change edits. The note is checked without a model, the delivery check covers the section, and a missing or unusable note leaves the section out and is named in the run's result; it never stops a finished fix. Absent (the default), the body is unchanged. The shipped `banyandb` profile uses it in place of its `changelog`, since apache/skywalking-banyandb takes no change of `CHANGES.md` in a pull request any more. A 0.43 run moves onto it with `--update-plugin`.

Version 0.45.0, 2027-01-01, lets the profile set [the model and effort of each role](#model-and-effort-per-role-0450): a `harnesses` entry is a harness id, as before, or `{ harness, model?, effort? }`, which every job of the role gets as its `harnessOptions`; executor-coding-agent 0.2.0 records in each job's evidence the model and effort it ran with and whether the job set them. The topology and the contracts are unchanged, so a 0.44 run moves onto it with `--update-plugin`.

Version 0.28.0, 2026-12-04, makes the `design-ruling` approval's `finding` and `ruling` inputs [required](design-typescript-core.md#17-operator-approvals-and-their-inputs), so an `--approve design-ruling` that leaves either out is refused before anything is recorded (a decline still takes none), and makes [Arbitrate](#the-operator) ask the operator again, saying what was missing, when the approval it holds for the waiting point gives no ruling (one recorded before 0.28.0), instead of validating it and failing forever; the newer complete approval then settles the point. The operator stop's blocker now names its two commands before the two cases, so a view that bounds it keeps them whole.

Version 0.46.0, 2027-01-01, gives [the read-only readers](#what-a-read-only-reader-can-see-0460) the exact change as a file the controller writes, and the code reviewer and the verifier the whole issue and the controller's own check results instead of the implementer's pass report. A judgement whose evidence could not be read is `inconclusive`, never a pass. A 0.45 run moves onto it with `--update-plugin`.

Version 0.47.0, 2027-01-01, hands every agent job after the plan [the run's context](#the-runs-context-0470), the same for a fresh and a continued session: the issue with its comments, the operator's request and answers, the design documents, the rulings and the test rules. Before, the conflict resolver got the implementer's summary and no issue, and the acceptance reader no design document and no ruling. A 0.46 run moves onto it with `--update-plugin`.

Version 0.48.0, 2027-01-01, checks [the evidence of an acceptance judgement](#evidence-of-an-acceptance-judgement-0480): a quote and an exclusion must hold, and a behavioral item counts as met only with a check the controller ran on the delivered change; anything else is reported as `unverified`. A test named only in a comment no longer covers an item. A run moved with `--update-plugin` keeps the result contract it pinned, whose reads are judged as before.

Version 0.48.1, 2027-01-02, changes two assignments. The code reviewer reports every issue it finds and says in `evidence` what it is unsure of, instead of dropping likely false positives: the independent verifier is what rejects a finding. The arbiter is told that it cannot run its proof tests, which its read-only session never could; the controller runs them. No node, edge, outcome or contract changes.

Version 0.48.2, 2027-01-02, lets a second review sweep report issues of any severity, as the first pass does since 0.48.1; which ones are tracked in a round is unchanged. It also carries the review kit change of pr-intake-review 0.22.2.

Version 0.49.0, 2027-01-02, runs [the findings' regression tests in batches](#regression-tests-in-batches-0490): the tests waiting for a run share one checkout job, on the reviewed change and on each Fix candidate, instead of one job each. What counts as proof is unchanged. No node, edge, outcome or contract changes, and runs recorded one test per job still count, so a 0.48 run moves onto it with `--update-plugin`.

Version 0.50.0, 2027-01-02, keeps a pinned test and the repository's linters from working against each other, and a pinned test and a later finding too ([linted pins and conflicting findings](#linted-pins-and-findings-that-must-change-one-0500)): a generated test is formatted and linted (the profile's new `lint`) before it is proven and pinned; the linters' configuration (`lintConfig`) may be edited only after an answer of the operator allows it; and a confirmed finding that must change a pinned test asks for the `regression-test` approval before the implementer is sent round. No node, edge, approval or contract name changes, and without the new settings only the formatting is new, so a 0.48 or 0.49 run moves onto it with `--update-plugin`.

Version 0.51.0, 2027-01-02, shows [what each review pass produced](#yield-per-review-pass-0510) in the round summary and the issues file, and asks the implementer to [check its change's failure paths](#failure-paths-before-the-first-review-0510) before the first review. No node, edge, outcome, contract, limit or reviewer assignment changes, and the yield of a run recorded earlier is read from its evidence, so a 0.49 run moves onto it with `--update-plugin`.

## Purpose

`issue-fix` resolves one issue, a bug or an
[enhancement](#enhancement-issues), in any repository, given a repository
*profile*. It began as the BanyanDB-only banyandb-fix graph with everything
BanyanDB-specific moved into the profile, so the same graph runs on BanyanDB
and on GraphLoom itself. The stages, requirements, RED and GREEN checks
(including the revert patch), scope checks, delivery and outcomes came from
that graph, and its review rules are kept below as
[review convergence](#review-convergence). banyandb-fix has since been
removed.

## What is generic and what the profile supplies

The graph keeps, in code:

- the stages Triage, Fix, Review and Integrate (and the supervisor-only Arbitrate) and the requirement ids;
- the issue snapshot, the unclear-issue policy and the decision record
  (`decision-record-v1`);
- RED in a base checkout with only test files, its revert-patch retry, GREEN
  and the further checks in a committed candidate checkout, and the clean-run
  rule (prepared, no file changed);
- the write scope with protected paths and recorded exceptions;
- the open-code-review delegation workflow, the findings ledger, independent
  verification, the sweep, the [discovery rounds](#review-discovery-rounds),
  the [issues file](#the-issues-file) and the acceptance rule;
- corrections, supervisor handoffs, and delivery to a local `fix/<issue>`
  branch with a pull request body.

The profile supplies, as data:

| Field | Meaning | banyandb | graphloom |
|---|---|---|---|
| `name`, `project` | Names for messages; the repository agents are told they work in | `apache/skywalking-banyandb` | `hanahmily/graphloom` |
| `issues` | Where issues live; the request names `owner/repo#N`. Optional `context`: [documents](#context-documents) the issue defers to | `apache/skywalking` | `hanahmily/graphloom` |
| `environment` | The SDK `EnvironmentDeclaration`: checks, preparation, pinned files; at most 15 commands, checks and preparation together, since the graph adds one check of its own ([why](#context-documents)); optional `teardown`, the commands GraphLoom runs when the run ends ([since 0.25.0](#keeping-a-final-checks-resources-across-rounds-0250)), which do not count toward the 15. Must include an `ocr` check that prints open-code-review's path; the shipped profiles run the plugin's `scripts/ocr-path.sh`, which finds the [bundled copy](#bundled-open-code-review) first | BanyanDB's checklist, `make generate`, `CONTRIBUTING.md` pinned | Node.js 22+, npm, flock, git, ocr, codex, claude; `npm ci --include=dev`, `npm run build`; nothing pinned |
| `regression` | `runner` (a built-in, below) and `timeoutMs`; or, since 0.31.0, `runners` in place of `runner`: an ordered list of `{ runner, paths?, names?, wrapper?, convention? }` a test selects from ([several runners](#several-runners-selected-per-test-0310)) | `go-test`, 30 min | `vitest`, 20 min |
| `commands` | GREEN's further checks and the build checks, run in order in the committed candidate checkout. Each has `id`, `argv`, `timeoutMs`, `requirement` (`passes`, `builds`, or `final-checks`/`bench-gates` for a `final` tier command), and optional `tier` (`cheap`, `full` or `final`, default `full`; a `final` command runs once, after review, see [the final tier](#the-final-command-tier), and has optional `section`; once any command is `cheap`, GREEN and the cheap commands run first in one checkout job and the full commands run in a second job only after those passed on the same candidate digest, and Fix needs both) and optional `label`, `statement` and `summary` wording, and optional `writes` (repository-relative files or directories, a trailing `/**` allowed, that the command regenerates and a failure tells the author to commit, such as license artifacts: the implementer's write scope covers them even under a protected path); a `final` command may also declare `inputs` (globs of the files its result depends on, so a pass is [reused](#reusing-a-passed-final-check-0250) while they are unchanged) and `keepResources` (its resources [stay across rounds](#keeping-a-final-checks-resources-across-rounds-0250) until the run-end teardown) | `test-ci` (passes); `build`, `lint`, `check` (builds; `make check` already runs license-check); `test-ci` and `lint` are cheap | `npm run typecheck`, `npm run build`, `npm test` (builds; the full suite takes about ten minutes, so 45 min) |
| `testPaths` | `suffixes`, and `directories` whose contents count as test files; RED applies only these | `_test.go`, `testdata/` | `.test.ts`, `test/`, `fixtures/` |
| `protectedPaths` | Excluded from the write scope unless the record justifies one, or a command's `writes` declares it regenerated (since 0.10.0) | `api/proto`, `go.mod`, `go.sum`, `.github` | `package-lock.json`, `.github`, `legacy` |
| `changelog` | Optional `{ path, rule }`; absent means no `changelog-entry` requirement. The one rule, `first-release-section-entry`, needs a new list entry inside the first `## ` section. Independent of `pullRequest.releaseNote` | none since 0.44.0: its pull requests carry a release note instead (`canopy` and `banyandb-ql`: `CHANGES.md`) | none: the repository keeps no changelog |
| `planning` | `reach` (the reach question for the plan), optional `e2e` (what `needsE2E` means) and optional `notes` (guidance the planner and implementer both get) | Go lifecycle wording, Kind tests, no notes | TypeScript lifecycle wording, live-provider tests, [enhancement issues](#enhancement-issues) |
| `implementation` | `conventions`, optional `selfCheck` (cheap commands the implementer runs and reports in `selfChecks` before returning ready; the graph still runs its own checks), optional `checks` (what the implementer is told is checked; generated from the commands when absent) and `cleanCheckHint` | `run.Go`, `make format` | AGENTS.md rules; generated checks text |
| `review` | `language`, `testFiles` and `rules`: the extra "what does the change break" rule | the Go rule | the same questions for TypeScript: resume, AbortSignal, rejected promises, locks, persisted state and wire formats, plugin notions in the controller |
| `projectReview` | Optional shared review profile (since 0.23.0): `context` documents (pinned with `issues.context`), `designDocs` globs, the `principles` file (instead of `review.principles`) and per-aspect `rules`, which pr-review and pr-intake-review read too; a config may also be a profile set ([one shared review profile](#b-one-shared-review-profile-0230)) | none | none |
| `pullRequest` | `checklist` after the title, `footer` (`{issue}` becomes the reference), optional `e2eNote`, and optional `reference` (`{ "style": "implements", "subject": "..." }`: the commit and the pull request say "Implements <subject> <issue title>" and carry no reference to the issues repository; the footer may not use `{issue}`), and optional `releaseNote` (since 0.44.0; `{ "heading": "Release note" }`: the body carries a section of that heading with what users notice, [the release note section](#the-release-note-section-0440); the heading is its words alone, at most 80 characters, without `#`) | BanyanDB's template, `releaseNote` with the heading `Release note` | a short checklist and `Fixes {issue}.` |
| `harnesses` | Optional `implementer`, `reviewer`, `verifier`, `arbiter`, each a harness id or, since 0.45.0, `{ "harness", "model"?, "effort"? }` ([model and effort per role](#model-and-effort-per-role-0450)); the verifier's harness must differ from the reviewer's | Claude Code, Codex, Claude Code | same |
| `supervisor` | Optional supervisor preference: `harnesses` (an order of `pi`, `claude-code`, `codex`), optional `models` hints per harness, optional `required`. `describe` declares it as `GraphDefinition.supervisor`; the CLI resolves it against the operator's enabled harnesses and pins one at intake ([supervisor harnesses §7](design-supervisor-harnesses.md#7-selection-and-pinning); since 0.16.0). Independent of `harnesses` | `pi`, `claude-code`, `codex` | same |
| `agent` | Optional `timeoutMs`: the wall clock every coding-agent job asks for instead of the operator's default (one hour), clamped to the operator's `maxTimeoutMs` (default four hours); optional `timeoutContinuations` (default 1, at most 3, 0 off): how many times per implement attempt (each implement dispatch and the continuations chained from it) the controller continues the implementer's own session after a timeout that changed the worktree, before a supervisor episode (since 0.13.0; see [timeout continuation](design-typescript-core.md#job-wall-clock-and-timeout-continuation)) | operator default (`banyandb-ql`: 3 h), 1 continuation | operator default, 1 continuation |
| `delivery` | Optional (since 0.40.0): `acceptanceCheck`, `true` (the default) or `false`: whether, after the mechanical check of the delivered branch (always on), one read-only agent judges the delivered change against the issue's own words, and sends any item not met back to Fix ([delivery acceptance](#delivery-acceptance-0400); costs one agent invocation per read). `openPullRequest` (since 0.43.0), `true` or `false` (the default): whether the run pushes the delivered branch and opens the pull request itself ([opening the pull request](#opening-the-pull-request-0430)); `headRepository` (since 0.43.0), `owner/name`: the repository the branch is pushed to (a fork), the profile's `project` when absent. `parseProfile` does not know the section; the graph checks it, and `describe` refuses any other key, a non-boolean switch, a `headRepository` that is not `owner/name`, and `openPullRequest` for a `project` that is not `owner/name` | on, no publishing | on, no publishing |
| `implementer` | Optional (since 0.41.0): `freshSession`, `true` (the default), `false`, or `{ "afterMinutes": 120, "afterContinuations": 6 }` (whole numbers, 1 to 1,440 and 1 to 64; one left out keeps its default): past either bound on the implementer's continued session (the agent wall time its turns ran, the times it was continued), the next implementer job starts a [fresh session with a hand-off](#a-fresh-implementer-session-on-a-long-run-0410). `parseProfile` does not know the section; the graph checks it, and `describe` refuses any other key or value | on (120 min or 6 continuations) | on (120 min or 6 continuations) |
| `verification` | Optional (since 0.38.0): `concurrency`, a whole number from 1 to 8, how many verification jobs a round's pending findings are split over ([verifying in parallel](#verifying-findings-in-parallel-0380)); the runner's `maxConcurrentAgentJobs` decides how many run at once | 1 | 1 |
| `budgets` | Optional run budgets (`agentInvocations`, `jobs`, `decisions`, `corrections`, `waitMs`, `activeMs`, `recoveryReserve`, `probes`), positive integers. `describe` declares them as `defaultBudgets`; intake applies them over the controller's defaults and under the task's own `budgets` ([budgets](budgets.md)) | 6,000 agent calls, 250 jobs, 500 decisions, 100 corrections, 20 h active | 1,800, 250, 350, 30, 10 h |
| `format` | Optional formatters (since 0.30.0): a list of `{ paths, argv }`, `paths` repository-relative globs (`**` crosses directories; a glob without a slash also matches the base name) and `argv` a command naming `{file}`, which formats that file in place in a prepared checkout. Every matching entry runs, in order. Used on [pinned tests](#formatting-testing-rules-and-pinned-tests-0300); absent, a pin compares exact bytes | none | none |
| `lint` | Optional linters for test files (since 0.50.0): a list of `{ paths, argv, findingsExit? }`, `paths` and `argv` as in `format`, `argv` naming `{file}` or `{dir}` (the test's directory, `.` at the root); `findingsExit`, the exit codes that mean findings (absent: `[1]`). Every matching entry runs on a generated test [before it is proven and pinned](#linted-pins-and-findings-that-must-change-one-0500), its own fixes kept | none | none |
| `lintConfig` | Optional list of the files or directories that configure the linters (since 0.50.0). A change to one fails the write scope, whatever the record's scope exceptions say, until an answer of the operator has the line `allowEdit: <path>` ([why](#linted-pins-and-findings-that-must-change-one-0500)) | none | none |
| `testing` | Optional (since 0.30.0): `rules`, the repository's testing rules (at most 32 texts), which the planner, the implementer and the arbiter follow and an independent check holds every proof test to; `integration`, `{ names, wrapper, convention }`: a regular expression an integration test's name matches, the argv the regression runner's argv is appended to for such a test (it starts the services the test needs and cleans up), and how integration tests are written, for the agents ([testing rules](#testing-rules-and-integration-tests)); with `regression.runners`, an integration runner is an entry of that list instead | none | none |
| `toolchains` | Optional exact versions of the toolchains the repository's runs need first on `PATH`, name to version (`{ "go": "1.27.4", "kind": "0.31.0" }`; names in lower case, versions exact and written without a leading `v`, at most 8), or, since 0.35.0, the repository file that holds the version (`{ "go": "from:go.mod", "node": "from:.nvmrc" }`), read by GraphLoom at each run's base commit at intake ([§2.1 there](design-toolchains.md#21-a-version-the-repository-names-fromfile)), so a repository's version bump needs no profile edit. `describe` declares them as `GraphDefinition.toolchains`; the task's own `toolchains:` block overrides them name by name, and each resolves only through the operator's toolchains config, which `check` refuses naming the mapped versions when it does not ([per-run toolchains](design-toolchains.md#2-declaration-the-task-file-and-the-graph)) | none | none |

`parseProfile` checks every field and names the first problem; `describe`
refuses a missing or unusable profile, so a run cannot start on one.

### Requirements from the profile

`describe(config)` builds the definition from the profile:

- Fix always has `decisions-recorded`, `reproduces`, `passes` and `in-scope`;
  `builds` when the profile has `builds` commands; `changelog-entry` when it
  names a changelog. Review has `code-review`, and `final-checks` or `bench-gates` when the profile has `final` tier commands that count toward them.
- Statements name what is checked for this repository, built from the profile:
  the runner's evidence for `reproduces` ("go test -json reports it failed, and
  the package built", or "vitest reports it failed with an assertion error in
  its own body, its file loaded, and no hook, suite or file around it
  failed"), the `passes` commands' statements,
  the `builds` commands' labels, the protected paths, the changelog path and
  the reviewer's harness. Qualification derives its cases from these
  statements, so they stay meaningful per repository.

The banyandb profile was written to give exactly banyandb-fix's stages,
requirements, statements, validator bindings, result contracts and
environment, and the same prompts and commands; while banyandb-fix was in the
repository, a test compared them with its build. Beyond the graph id, version
and private-state schema, the differences were deliberate: the
[issues file](#the-issues-file); since 0.5.0 a code review that [reviews every
changed file](#every-changed-file-and-the-change-as-a-whole) and then the
change as a whole; and since 0.8.0 no separate `license-check` command, which
`make check` already runs.

### Model and effort per role (0.45.0)

```json
"harnesses": {
  "implementer": { "harness": "claude-code", "model": "claude-sonnet-5-6", "effort": "high" },
  "verifier": { "harness": "claude-code", "model": "claude-sonnet-5-6", "effort": "medium" },
  "reviewer": { "harness": "codex", "model": "gpt-6.3-astra", "effort": "medium" },
  "arbiter": "codex"
}
```

A role's entry is a harness id, which means what it did before 0.45.0, or an
object with the harness and optionally its model and effort; another key is
refused. Every job of the role gets them as `harnessOptions`:

| Role | Its jobs |
|---|---|
| `implementer` | the plan, the implementation and its corrections, the reproduction of a finding, the resolution of an integration's conflicts |
| `reviewer` | the review passes |
| `verifier` | the verification of findings, the check of proof tests against the testing rules, the delivery acceptance |
| `arbiter` | the ruling on a design conflict |

- **Options per harness.** `effort` is `low`, `medium`, `high`, `xhigh` or `max`
  on `claude-code` and `minimal`, `low`, `medium`, `high` or `xhigh` on `codex`;
  `pi` takes a model of the operator's provider and no effort. The model's name
  is not checked against the harness's catalog.
- **What is left out** stays out of the job, so the role inherits the operator's
  runner configuration, then the harness's own default.
- **Independence** is still the harness's: the verifier and the reviewer may not
  share one, whatever their models.
- **The arbiter.** `harnesses.arbiter`'s `model` and `effort` each win over
  `review.arbiter`'s, and what neither names is the default (`gpt-6-astra` at
  `high`), which stands in only when the arbiter runs on `codex`. With a plain
  harness id, `review.arbiter` and its default apply as before.
- **What ran** is in the evidence of each job: `codingAgent.settings`
  ([design](design-executors.md#model-and-effort-in-the-evidence)).
- The settings reach no other graph: `pr-maintain`, which reads the same
  profile, takes only the harness of a role. The [supervisor's](design-supervisor-harnesses.md#7-selection-and-pinning)
  harness and models stay the `supervisor` section's. A job the supervisor
  writes itself runs on the operator's settings unless it names `harnessOptions`,
  and a session is continued only under the model (on Claude Code also the
  effort) it ran with.

### Regression runners

The parts that cannot be data are built-in runners the profile selects by
name: one for every test, or since 0.31.0 [several, each for the tests it
selects](#several-runners-selected-per-test-0310). A runner gives the argv that runs exactly one named test and writes its
report, the report parser, the planner's description of `test.package`,
`test.name` and `test.focus`, the rule for which tests it can run, and the
report's own error lines for corrections.

| Runner | `test` | Outcome |
|---|---|---|
| `go-test` | `package` a `./` Go package, `name` a `TestXxx`, optional Ginkgo `focus` | a `go test -json` and Ginkgo report parser, carried over from banyandb-fix |
| `vitest` | `package` the test file relative to the repository root, `name` the test's full name (describe titles and title joined by spaces); no `focus` | Runs `vitest run <file> --testNamePattern ^name$` from the file's package directory with the nearest installed vitest and a small reporter the command installs, which writes one line naming the requested file and test, its result, and any failed hook, suite or file around it. A failed `beforeEach`/`afterEach` of the test, or a failed hook or error of an enclosing suite or the file (such as `afterAll`), is `setup-failed` whatever the test's own state; otherwise an `AssertionError` is `failed`; a missing export or module (`is not a function`, `Cannot find module`, …) or a file that does not load is `build-failed`, which sends RED to the revert patch as a Go build failure does; any other error is `panicked`; a skipped test with a file error is `setup-failed` |

vitest's file argument is a substring filter, relative to its root even when
given absolute, so `src/a.test.ts` also selects `other/src/a.test.ts`. The
reporter keeps only the file whose real path is the requested one, and the
command exits with that test's own status, not vitest's: 0 only when it
passed with no hook, suite, file or unhandled error failing around it, 1
otherwise, and non-zero when it has no result. Another file's failure can
neither satisfy RED nor block GREEN, and a failed cleanup cannot pass GREEN.

The reporter replaces vitest's JSON reporter, which loses exactly what RED and
GREEN need: it reports a test whose `beforeEach` threw an assertion as an
assertion failure of the test, though its body never ran, and it drops an
`afterAll` failure entirely, so a passing test there looks clean. vitest
leaves a hook's state at `run` when the hook throws, so the reporter reads any
hook state other than `pass` as a failure. The go-test runner has no such gap
for GREEN, which also needs `go test` to exit 0, so a failing `TestMain` or
package cleanup fails it; a `TestMain` that fails before the tests leaves no
result, so RED is not satisfied either. A Go `t.Cleanup` that fails marks the
test itself failed, which `go test -json` does not tell apart from its body.

**A run counts only for the test it ran.** The regression command names its
test only in its argv, and the candidate digest does not change when a
decision record renames the test or moves it to another package. RED and
GREEN therefore count only runs whose recorded argv is exactly the one the
runner builds for the record's current test; for any other, the graph runs
the checks again. This closes the hole for both runners: a Go run's argv
names its package, test and focus. The vitest report also records the test
it was run for, and `vitestOutcome` reads a report for any other test as
`not-run`.

### Several runners, selected per test (0.31.0)

Status: implemented in issue-fix 0.31.0, 2026-12-06, after a live run on a Go
repository with a Vue UI. That profile selected the `go-test` runner and wrapped
its `^TestIT` tests in a database wrapper (`testing.integration`), so the Go
integration command was the only way to run any test. A behavioral finding about
the UI (a page that must keep polling until a receipt link shows) could not be
proven by a test, and the run stopped asking whether the finding could use a
Vitest proof instead.

**The profile.** `regression.runners` replaces `regression.runner`:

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

Each entry is a built-in runner kind (`runner`, from the table above) with
optional fields:

- `paths`: test-file globs, repository-relative, as `format` takes them (`**`
  crosses directories; a glob without a slash also matches the base name);
- `names`: a regular expression the test's name matches (a Go `TestXxx`, a
  vitest full name);
- `wrapper`: the argv the runner's own argv is appended to, as
  `testing.integration.wrapper` was: it starts what the test needs, runs the
  appended command (`"$@"`), keeps its exit status and its report file, and
  cleans up;
- `convention`: how such tests are written and what they are for, in the
  repository's words, for the agents.

At most 16 entries. An entry with neither `paths` nor `names` selects every
test, so it must be last: `parseProfile` refuses an entry after it ("can never
be selected"). `regression.runner` and `regression.runners` are exclusive, and
`testing.integration` cannot be combined with `runners` (the integration runner
is an entry). Every problem is named as the other profile fields' are
(`regression.runners[1].names "(" is not a regular expression`).

**Legacy profiles.** `regression.runner` alone is the one-entry list
`[{ runner }]`; with `testing.integration` it is
`[{ runner, names, wrapper, convention }, { runner }]`. Both build exactly the
argv they built before, the `reproduces` statement is the runner's own, and the
assignments name the single runner as before; with an integration entry, the
agents get the runner list below where they got the integration line.

**Selection.** A test runs with the *first* entry, in declared order, whose
`paths` (when set) match the test's path and whose `names` (when set) match its
name. Declared order settles any overlap, so a narrower entry goes first. The
test's path is:

- its file, for a test given by its file: a proof test, a reproduction, a
  vitest test of the decision record (whose `package` is its file);
- for a Go test the decision record names by its package (`./pkg/store`), the
  path `pkg/store/_test.go`: a glob for Go test files (`**/*_test.go`) or a
  directory (`internal/**`) selects it, a glob naming one Go file does not. A
  proof test or reproduction of a Go file keeps its file in its reference
  (`TestRunners.ref`), so an entry naming one file selects it there.

The code is `src/runners/select.ts`. `Profile.runner` is the list as one
runner-like object (`TestRunners`) whose per-test methods (`argv`, `outcome`,
`label`, `testProblems`, `missingOnGreen`) select first; every place that
builds a regression argv or reads a regression report goes through it: RED and
GREEN (`redCommands`, `candidateCommands`, the `reproduces` and `passes`
validators), a reproduction and a finding's regression test (`findingTestJob`,
`redRun`, `greenRun`), and a proof test (`proofTestRef`, `proofRun`,
`proofProblem`, the `design-ruling` validator). Pins and the formatter are
unchanged: they work on the test's file and its bytes, whatever its runner.
`reportOutput` asks every kind the profile has; each finds only its own report.
With several kinds, the `reproduces` statement names each kind's evidence
("for a vitest test, …; for a go-test test, …").

**A test no runner selects** is a correction, never a crash. In the decision
record, `decisions-recorded` fails naming the test and every runner with its
selection, and the implementer gets it back; `reproduces` and `passes` fail
with the same text. A reproduction's test is not run and counts as an attempt
that did not reproduce the finding, saying why; an arbiter's proof test is a
problem of the ruling, for its one revision. The argv built for such a test is
a command that fails printing the same message, and its outcome is `not-run`,
so no run can count for it.

**A run counts only for the test it ran, per runner.** The argv names the test
and, through the wrapper and the kind's own command, the runner. RED and GREEN
count only runs whose argv is exactly the one the selected runner builds for
the record's current test; moving a test from a Go file to a ui/ Vitest file
(or renaming it into or out of `^TestIT`) changes the argv, so the checks run
again. A report read with the wrong kind is `not-run`.

**What the agents are told.** The planner and the implementer (with the
planning notes), the reproduction, the arbiter and the testing-rules check get
the list: for each entry in order, its kind, its selection, whether it runs
through the wrapper (which starts the services such a test needs, so it runs
against the real service), its `convention`, and how that kind's tests are
named (`package`, `name`, `focus`); with the rule that the first matching
runner runs a test, a test no runner selects cannot run, and each test is
written as the kind of test that can show the behaviour it asserts. The
planner's `test` field refers to the list. These are facts about the runners,
not rules: the repository's testing rules are still `testing.rules` only, and
the testing-rules check runs when the profile has rules or an entry with a
`convention`. A profile with one entry and no selection, wrapper or convention
keeps the single sentence it had.

**Why no command override or working directory.** A runner must run exactly
one test and write its report in the form its parser reads (go-test's JSON
events and Ginkgo summary, vitest's reporter marker); a repository command such
as `make ui-test` or `pnpm vitest run <file>` runs a file or a suite and writes
neither. The built-in vitest runner already runs one test from the test file's
package directory (the nearest `package.json`, so `ui/`) with the nearest
installed vitest (`ui/node_modules/.bin/vitest`, which pnpm and npm both
create), so the profile's `environment.preparation` only has to install `ui/`'s
dependencies, and `testPaths.suffixes` must name `.test.ts` so RED applies the
test; a wrapper can set the environment a test needs. A Go module in a
subdirectory (its `go.mod` under `backend/`) is not supported yet: go-test runs
`go test` from the repository root with a `./` package.

**Verification.** `test/runners.test.ts`: parsing the list and its errors, the
legacy forms as their equivalent list with the same argv and statement, the
shipped profiles' unchanged single-runner guidance, selection by path and name
in declared order, Go package paths, references of proof tests, per-runner
argv and outcome, the no-runner correction, the agents' runner list; and, in a
fixture repository with a Go module and a ui/ Vitest package, a ui/ test run
by vitest, a `TestIT` test passing only through the wrapper and a plain Go test
run plainly. `test/arbitrate.test.ts` ("regression runners selected per test")
runs the controller stand-in through RED and GREEN of a `TestIT` record test
through the wrapper together with a UI finding's Vitest reproduction and
regression test in one run, an arbiter's Vitest proof test pinned as the
regression test, and a reproduction no runner selects, which goes to the
arbiter saying so.

### Enhancement issues

GraphLoom's issues are mostly enhancements, not bug reports. The graph treats
both the same way: the regression test is a new test of the behaviour the
issue asks for, RED shows it fails without the change, and GREEN shows it
passes with it. The graphloom profile's `planning.notes` tell the planner and
the implementer that:

- the expected value comes from the issue's acceptance criteria;
- the public surface the issue itself specifies (a new export, option, field
  or flag) is what was asked for and is recorded as a behaviour decision; only
  points the issue leaves open stay product decisions, so the
  unclear-issue policy does not block every enhancement;
- a new test usually calls code the base lacks, so RED's base checkout fails
  to load it (`build-failed`). The graph then asks for a revert patch, and the
  implementer supplies one that keeps the new names and signatures but
  restores the old behaviour behind them, so RED fails by assertion on the
  candidate with that patch reversed. The candidate checkout holds every file
  the change adds, so the patch may revert a rule in a file or package the
  change itself adds. RED counts only when it ran after the decision record
  that gave the current patch: a record that replaces its patch leaves the
  candidate's digest as it was, so RED runs again for the new patch. The files
  the patch reverts are read from its `diff --git` headers, or from its
  `---`/`+++` headers when it has none, as `git apply` reads them (since
  0.24.1). The graph asks for the patch as a file, `.graphloom/revert.patch`,
  that the implementer saves from a diff tool and checks with
  `git apply -R --check`, naming it as the record's `revertPatch`; the graph
  reads the file back and RED applies its bytes, so a hand-typed copy that
  differs from the checked diff never reaches RED (since 0.37.19);
- `cannot_reproduce` is only for an issue that does not say what the new
  behaviour must be.

The example task requests `Fix hanahmily/graphloom#119.`

## The final command tier

Some checks are too slow for the cheap and full tiers, which run again for every
candidate: a benchmark that takes an hour is paid once per round. A profile
command may declare `tier: "final"`, and then its `requirement` is
`final-checks` (a final command cannot count toward Fix's `passes` or `builds`,
which Fix needs before review, and only a final command may count toward
`final-checks`). Review gains the requirement `final-checks` only when the
profile has such commands; a profile without them has the definition and the
behaviour it had before.

Final commands run in one job, in a prepared checkout of the candidate, once
per candidate digest, at the moment code review has converged on that digest
(the review's own acceptance rule passed) and before the Review stage is
validated, so before delivery. The `final-checks` validator passes when every
final command ran in a prepared checkout of this candidate, succeeded and
changed no file; a command that did not run is not a pass.

- **Failure.** A final failure is a defect, not a flake. The graph reenters Fix
  itself with the failing requirement and the command's output, drawing on the
  same cap (`review.maxReentries`, default 4) and corrections budget as a
  [review reentry](#review-failures-the-graph-reenters-fix-or-the-supervisor-decides),
  since both count the implementer runs after the first review pass. If the
  last implementer pass left the candidate unchanged, the same candidate would
  fail the same way, so the supervisor gets it instead, as it does at the cap.
  The implementer is told that review passed and the final checks failed. The
  corrected candidate is a new digest, so the cheap tier, RED, the full tier,
  code review and the final tier all run again.
- **What a failure leaves.** A final command is often an end-to-end run whose
  cleanup deletes what would name the cause (a kind cluster and its pod logs).
  It saves that first to `$GRAPHLOOM_ARTIFACT_DIR`, a directory of the command's
  own that GraphLoom keeps with the run and cites in the command's evidence, each
  file with its size, digest and a text tail
  ([core design](design-typescript-core.md#a-commands-output-and-artifacts)), so
  the supervisor reads the failure instead of the command's progress output.
- **Resume.** As for every check ([#154](https://github.com/hanahmily/graphloom/issues/154)),
  a final failure recorded before the operator's latest resume is run once
  more; a failure recorded since then is acted on, so a failing command cannot
  loop. A final run that passed before the resume stands.
- **Pull request.** A final command's optional `section` names a pull request
  heading. The graph puts the `summary` of the command's JSON report there (a
  line, or a list of markdown lines), under a line saying it is reported and the
  run gated only on the exit status. The command's summary also joins the test
  plan's list of checks that passed.

### Reusing a passed final check (0.25.0)

An end-to-end final command is often the longest step of a run (one repository's
takes about 12 minutes: image builds, a kind cluster, a Helm install, the
scenarios), and every review round that changes the candidate pays it again,
also when the round changed only unit tests or documents the e2e never reads.
A final command may therefore declare `inputs`: the files its result depends on,
as repository-relative globs.

```json
{ "id": "e2e", "argv": ["make", "e2e"], "timeoutMs": 2700000, "tier": "final", "requirement": "final-checks",
  "inputs": ["**/*.go", "go.mod", "go.sum", "Makefile", "test/e2e/**", "deploy/**", "!**/*_unit_test.go"] }
```

The globs are Git pathspec globs (`**` crosses directories, `*` and `?` do not
cross `/`); a leading `!` excludes; 1 to 64 of them, at least one not excluding,
none absolute or with `..`.

- **The input digest.** When every final command declares `inputs`, Review runs,
  before the final tier on a candidate, one read-only diagnostic job in the
  worktree, `final-inputs`, with one command per final command
  (`final-inputs-<id>`). It lists the files Git tracks or does not ignore
  (`git ls-files -c -o --exclude-standard`) that the globs match, and hashes each
  one's path, kind (file, executable, link, or a submodule by its checked-out
  commit; anything else fails the digest, so nothing is reused) and content, together with the
  SHA-256 of the command's definition as the profile states it (every field of
  the command entry) and the job's `PATH`, which names the run's toolchains. It
  prints `digest=<hex>` and `files=<n>`. The record carries the candidate digest
  it was computed on, like any job's evidence. A file outside the repository (a
  pulled image, a host setting) is not in it: the profile lists what it can, and
  a [recheck](#reuse-and-a-recheck) runs the command regardless.
- **Reuse.** When no final command has run on the current candidate and, for
  every final command, the latest final run among earlier candidates whose input
  digest equals the current one passed (prepared, clean, succeeded, and for a
  `bench-gates` command its hard gates hold), the graph runs no final job: it
  validates Review, naming each reused run in the decision's reason. The
  `final-checks` and `bench-gates` validators accept the earlier pass, which they
  read from the validation's history, together with the current candidate's
  `final-inputs` record, which is current evidence, so a receipt never rests on
  history alone. Their reason names the reused run:
  `e2e: reused the pass of <evidence ref> on candidate <digest> (inputs <digest> unchanged)`.
  The pull request's section for the command and its test plan line say it was
  reused from an earlier round with its inputs unchanged.
- **A failure is never reused.** The run that decides is the latest one with
  the same input digest: if it failed, the command runs again, even when an
  older run with the same inputs passed.
- **All or nothing.** Whenever the final job runs, it runs every final command,
  as before 0.25.0; there is no partial reuse. A final command without `inputs`
  is never reused, so a profile in which one final command declares none never
  reuses any. This keeps the newest final job a run of the whole tier, which a
  recheck depends on (below).
- **Failure of the digest job.** The `final-inputs` job is a diagnostic: if it
  fails, the graph runs the final job without reuse rather than stopping.
- **Resume.** A reused pass is a pass: one recorded before the operator's latest
  resume stands, as a final run that passed does.

#### Reuse and a recheck

A recheck (`validate` with `rerun` from the supervisor, `resume --recheck
final-checks` from the operator; [core design](design-typescript-core.md#re-running-a-check))
runs the newest settled read-only check job of Review again, unchanged, on the
current candidate. The `final-inputs` job is a diagnostic, which a recheck never
picks, so it picks the newest final job, which holds every final command (all or
nothing, above). Its runs are on the current candidate, and a final run on the
current candidate always takes precedence over reuse: the validators judge it,
and reuse is considered only for a candidate with no final run at all. A recheck
therefore always runs the e2e again.

### Keeping a final check's resources across rounds (0.25.0)

The same e2e spends minutes creating a kind cluster, loading images and
installing charts, and deletes it all at its end; the next round creates it
again. A final command may declare `keepResources: true`:

- The final job gives every final command `GRAPHLOOM_RUN_ID` (the run's id), and
  a command with `keepResources` also `GRAPHLOOM_KEEP_RESOURCES=1`. The command
  (the repository's own script) then names what it creates from the run id,
  reuses it when a later round finds it, and leaves it at its end, also when it
  fails, so its state stays for diagnosis. What to keep and how to reuse it is the
  script's; GraphLoom only says so.
- A profile that keeps resources must declare how they go: `parseProfile`
  refuses `keepResources` unless `environment.teardown` names at least one
  command. The teardown is the SDK's [run-end
  teardown](design-typescript-core.md#20-run-end-teardown): GraphLoom runs it when
  the run ends (it succeeded, it stopped with a final stop, its hub submission was
  canceled, or it was deleted or purged) and the graph is not involved. It sees
  `GRAPHLOOM_RUN_ID`, so it removes exactly the run's resources, and it must
  succeed when there is nothing to remove.
- A retryable stop keeps the resources: the run may resume, and the supervisor or
  the operator may read the cluster first.
- A job's processes end with it ([core design §3](design-typescript-core.md#a-jobs-processes-end-with-it)),
  but a kind cluster's nodes are Docker containers, outside the job's cgroup and
  its marker sweep, and they carry no `graphloom.run` label, so the runner's
  container cleanup leaves them too. The teardown is what removes them.

```json
"environment": {
  "checks": [ ... ],
  "teardown": [{ "id": "e2e-cluster", "argv": ["make", "e2e-teardown"], "timeoutMs": 300000 }]
}
```

## Context documents

An issue sometimes defers to a design or a plan kept elsewhere, in a repository
the agents cannot be relied on to read. A profile declares them as
`issues.context`: a list of `{ repo?, path, ref? }`. Without `repo` the path is a
file of the target repository, observed in the run's worktree at the base
commit; with `repo` (`owner/name`) it is read from GitHub at `ref` (default: the
repository's default branch) by the read-only `graphloom.github/get-file`
executor, under the same read scope and token handling as the other GitHub
reads. The executor returns the text whole with git's blob sha and its size; a
path that is missing, a directory, too large for the contents API or not UTF-8
text is an `ok` result with `found: false` and a reason, so the graph can name
the problem instead of entering a recovery episode.

Fix reads the documents in the same step that reads the issue snapshot and its
comments, once, before the first agent job: one observation for the target
repository's files, one `get-file` job per file of another repository. The
evidence is the pin: it records each document's path, blob sha (or SHA-256 for
an observed file) and bytes, and every later step, a resume and a reentry
included, reads the documents back from it, so an edit to a document never
changes a running run. The planner, the implementer and the code reviewer get
each document under a heading that names its source, and the planner is told an
acceptance item may cite a document by that name.

How a document reaches an agent depends on its length. Documents of at most
12,000 characters together go into the prompt under those headings. Longer ones
cannot: an executor declares what its input may be (the coding agent's
`assignment` is at most 64,000 characters, the issue and the instructions
included), and a design document is read, not recited. They are handed over as
files instead. A read-only command job writes each pinned document, from the
evidence and never fetched again, to `.graphloom/context/NN-<name>` in the run's
worktree and makes it read-only. `.graphloom/` is ignored by Git, so the
candidate and the delivered commit leave the files out, and a confined job
(supervisor-originated jobs run in a bubblewrap sandbox over the worktree) reads
them like any file of its worktree. The prompt then lists the files, with each
document's source name, blob sha and size, and says to read them in full before
starting. The planner, implementer, code reviewer and verifier all get the same
list. The files are written again after an implementer run, which may have
touched them, and after a resume or reentry, as the issues file is; a write that
fails goes to the supervisor, and a document too long for one command to write
(the argument count and the 256,000 byte serialized input, escapes included)
stops the run, naming it.

A document of the target repository that the base commit lacks is caught
before the run (since 0.21.1): when the profile names any such file (a context
document or a principles file without `ref`), the graph's own environment
check, `issue-fix`, after the profile's own, checks them (0.21.1 to 0.24.1 did
this in a check of its own, `context-documents`). It asks Git whether each
path is a file at `$GRAPHLOOM_BASE_COMMIT`, the commit the run starts from,
which GraphLoom sets for every environment check (also in `graphloom check` and
`graphloom doctor --task`, which run the checks in the repository as it stands,
so a task whose `base` is not `HEAD` is still checked at its base), and fails
naming every missing document and the commit. `graphloom check`, `graphloom
doctor --task` and the hub's submit preflight therefore refuse the task; the
run's own stop at the start of Fix remains for a document lost after the check.
A profile may not declare a check or preparation command of that id. Documents of another repository
are read from GitHub during the run and are not checked before it.

The graph's needs of the environment are that one command, never one per need
(since 0.24.2): the same `issue-fix` check then prints `plugin-root=<dir>` and
`go-root=<dir>` for the review's confined static tools
([Review aligned with pr-review](#review-aligned-with-pr-review)). The SDK
refuses at describe an environment of more than 16 commands, checks and
preparation together, because the controller runs them as one job of the
command executor, which takes at most 16 commands
([core design](design-typescript-core.md#14-prepare-cache)). So a profile
declares at most 15, and the profile parser refuses a 16th by that bound;
0.24.0 and 0.24.1 added three checks (`context-documents`, `plugin-root`,
`go-root`) and so broke a profile of more than 13 at describe, which
`graphloom check` reported only as `environment declares more than 16 commands`.

Three bounds apply, each a stop with reason "incompatible task" before the job
runs: the documents together may be at most 200,000 bytes; every agent job's
input is checked against the input shape its executor declares (the runner hands
the declared shapes to the graph in `RunView.executors`), so an assignment over
the executor's limit stops naming the field and the limit instead of being
refused at admission; and the input, serialized, must fit the 256,000 byte bound
on any executor input. A document that cannot be read is the same kind of stop,
naming it and why. Since 0.29.0 the graph [fits every assignment](#every-assignment-fits-the-executors-bound-0290)
before that check, so the second bound stops only an executor that declares a
smaller one.

### Every assignment fits the executor's bound (0.29.0)

The coding agent accepts an assignment of at most 64,000 characters. Before
0.29.0 the implementer's assignment after a review grew with every round: the
decision record, every confirmed finding with its verifier's and reviewer's
notes, the regression test files of test-first findings inline, and the design
rulings. A live run's fifth Fix visit built 64,488 characters (the decision
record 28,574, the feedback 23,284 of which 12,768 were four test files inline,
the rulings 3,092, the instructions about 9,500; the issue itself is not part of
that assignment), and the run stopped "incompatible task", blaming the issue.

Every agent job is now fitted in the order the review kit's `fit.ts` sets (the
[PR-review design](design-pr-review-graph.md), "Every assignment fits the
executor's bound"), by `src/fit-assignment.ts`. An assignment that fits is sent
as it always was. One that does not:

- The implementer's pass and the planner's revision are fitted part by part,
  shrinking the parts' budgets until the whole is within 62,000 characters
  (the bound less a 2,000 character margin). What the pass acts on stays inline:
  the open and reopened findings and the failing checks, each clipped to 4,000
  characters, together to 24,000. Findings the implementer marked fixed that the
  reviewer has yet to verify are an index of one line each. The complete
  feedback is `.graphloom/review/fix-feedback-<digest>.md`; each test-first
  regression test is a file of its own, `test-<finding>-<digest>.<ext>`, the
  exact bytes to copy; past 14,000 characters the decision record is
  `decision-record-<digest>.json` with an index of its title, test, caller,
  acceptance items and decisions inline; past 6,000 the rulings are
  `design-rulings-<digest>.md`, each clipped inline.
- Any other agent job (the plan with a very long issue, a code review with many
  known findings, a verification, an arbiter, a reproduction) is fitted whole:
  the complete assignment is `.graphloom/review/assignment-<digest>.md`, and the
  assignment sent says so first and carries its start, cut with a note.

The assignment opens with the files it names and what each holds. A read-only
command job writes them, from the plan's own text, before the agent job, like
the context documents: once since the last implementer run in the generation, a
failed write going to the supervisor; `.graphloom/` is ignored by Git, so the
files never reach the change. The files are named by their content's digest, so
a later round never reads an older file. A file too long for one command is
written in parts under `.graphloom/review/.parts/` and joined, whole, by one
more command; at most 16 commands go in one job. The write dispatches no agent
job, so it keeps the graph's private state as the decision found it: what the
dispatch itself changes (a correction counted, the once-per-candidate
[coverage mark](#acceptance-coverage-on-a-record-recovery-work-gave-0411)) is
committed with the agent job, on the next call (before 0.41.2 the write
committed it too, and the next call, reaching the same branch, counted again: a
correction whose assignment did not fit inline spent two of Fix's two). The stop remains only for an executor whose declared bound is
smaller than the one the graph fits to; it names the parts the assignment was
built from with their sizes, and since a resume builds the same input, says to
install an issue-fix version or an executor whose bounds agree, or to start a new
run.

### A cut requirement stops the run (0.37.0)

The issue's body and its comments are the run's authority, and later comments
take precedence, so a prefix of any of them cannot stand for it. Before
executor-github 0.10.0 every body a read returned was cut at 4,000 characters,
with `…` appended and no flag: an issue-fix run on apache/skywalking#14296 (5,640
characters, its last section, "BydbQL streaming delivery", from character 4,728)
planned from the start of the issue, recorded that the issue did not mention the
streaming scope that section assigned, left it out and delivered "Fixes #14296".

Since executor-github 0.10.0 a read returns a body whole up to GitHub's own
maximum, 65,536 characters, with `bodyTruncated` and `bodyLength` beside it
([executors design](design-executors.md), "Bodies"). The review kit's
`textcut.ts` reads that flag, and takes a read without it whose text is exactly
4,000 characters and `…` as cut by an older executor, its whole length unknown.

- **Triage** checks the issue's body once its reads decide to proceed (a skipped
  issue is skipped whatever its body). A body a read cut stops the run with reason
  `issue text cut` and the formal question `issue-text-cut`
  ([core §19](design-typescript-core.md#19-questions-a-supervisor-stop-asks-the-operator)):
  it names the text, how many characters the read kept and how long the whole is
  (or that an older executor cut it silently), and the stop cites the read. No
  agent runs.
- **Fix** checks the comments the same way when it reads them, before the
  snapshot is built: a cut comment is the same question.
- **The answer.** `resume --answer issue-text-cut --text …` (the missing text, or
  how to treat it) covers every text cut by a read recorded before it. The run goes
  on; every later planner and implementer assignment quotes the answer under
  Operator decisions as binding, and the snapshot marks each cut text with a line
  saying it is cut, how much is missing and that the answer stands for the rest. An
  answer to `issue-text-cut` answers no question an agent asked, so it never sends a
  blocked plan or implementer back as asking an answered question. A decline leaves
  the run stopped; the blocker says to shorten the text (split the issue, or move
  detail into a document `issues.context` names) or, after an older executor's cut,
  to start a new run with executor-github 0.10.0 or later, which reads the issue
  again.

A long issue that the read returned whole is not cut anywhere on the way to an
agent: the snapshot (at most 200,000 characters, else the existing "incompatible
task" stop) goes into the plan's assignment, which, past the coding agent's bound,
is [fitted whole](#every-assignment-fits-the-executors-bound-0290) into
`.graphloom/review/assignment-<digest>.md`. The code reviewer's and the verifier's
background carries it whole too, past 12,000 characters as a file of its own
(`.graphloom/review/issue-snapshot-<digest>.md`, since 0.46.0).

### A decision record follows a supervisor's repair (0.38.1)

`decisions-recorded` judges the implementer's decision record on the current
candidate's evidence. A record is evidence of the candidate it ended on, so a
supervisor's repair that changes the files moves the candidate and leaves every
earlier record in the history, which a validator may not pass from
([core design](design-typescript-core.md)). The supervisor's own work jobs carry
no `resultSchema`: they are not the implementer's answer, and the validator
skips them. After such a repair no contract-bound work run is left on the
candidate, and before 0.38.1 the requirement said "the implementer's decision
record is invalid: the result is not an object", which described the free-form
run's missing output, not what was missing, and a recheck, which only reruns a
check, could never satisfy it (hub run `hub-f1a4ff6e`: four identical rechecks).

- The validator names the gap: "no implementer decision record for the current
  change: only free-form work ran on it", the latest record's evidence ref when
  it belongs to an earlier version of the change, and what satisfies the
  requirement: a work job with `resultSchema decision-record-v2` asking the
  implementer to confirm or update its record, or a reentry of Fix.
- In normal mode Fix does that itself. When a valid record is on record, the
  validator is inconclusive and only free-form work ran on the candidate, Fix
  dispatches the implementer's work job (the decision-record contract, the
  implementer's session) with an assignment saying that recovery work changed the
  files after the record: read the change, keep the decisions that hold, update
  what the edits made stale, change files only if the edits broke something.
  Nothing failed, so it spends no correction. Its answer is a contract-bound run
  stamped with the candidate it ended on, so the step cannot repeat for one
  candidate; a failed or invalid answer is judged as any implementer pass is.
- In recovery the supervisor has the same two actions: `reenter` Fix, or a
  `dispatch` of a work job naming the `decision-record-v2` contract (the
  supervisor's `dispatch` already takes `resultSchema`). The controller and the
  supervisor learn nothing plugin-specific: the reason text is the plugin's.

### Acceptance coverage on a record recovery work gave (0.41.1)

The acceptance-coverage check reads the newest valid decision record on the
current candidate. A supervisor's work job may be held to the decision-record
contract too (hub run `hub-a48bc99c`: three of them, after the implementer's
last record), so the contract does not tell whose record it is; the controller's
session key does: the implementer's jobs are keyed `implementer`, a supervisor's
`work:<executor>` (`RunView.agentSessions`; a run with no session listed is the
implementer's when it carried a result contract, as before). A supervisor's
record that leaves out `acceptance` and `coverage` is not a gap in the
implementer's work, and before 0.41.1 it was judged as one: with the corrections
spent, the run went to the supervisor, which could not satisfy a check of a
record it did not owe, until the stalled trigger stopped the run.

- When the check finds a gap in a record recovery work gave, Fix dispatches the
  implementer's work job (the decision-record contract, the implementer's own
  session, or a fresh one with the hand-off past the
  [session bounds](#a-fresh-implementer-session-on-a-long-run-0410)) asking it to
  restate its record for the change as it is: the gaps found, the coverage its
  own last record gave, one coverage entry per acceptance item naming files and
  tests that exist in the change, and no file changed unless an item is really
  not done. Nothing the implementer did failed, so it spends no correction.
- Once per candidate: the private state keeps the digest it asked on, set by
  the job's own dispatch (a write of its assignment's files before it does not
  set it; since 0.41.2 no such write commits any of the dispatch's state). The
  restated record is the implementer's, so a gap in it is a correction, or with
  none left the supervisor, as before; so is a later supervisor record on the
  same candidate.
- The other readers of the newest record (the fresh session's hand-off, the
  code reviewer's background, the integration resolver, the commit message and
  the pull request body) keep reading the newest one: they need the record that
  describes the change as it is, and none reads `acceptance` or `coverage`; the
  code reviewer's coverage block comes from a record that passed this check.

## A fresh implementer session on a long run (0.41.0)

Every implementer job (the plan, a [reproduction](#reproduction), each implement
pass and correction, a confirmation after a supervisor's repair) continues the
newest implementer session (`continueFrom`), so a revision keeps what the planner
read and a correction keeps what the last pass did. On a long run that is one
session for the whole run: on apache/skywalking#14397 the implementer ran one
continued session for 563 minutes, 30 to 90 minutes a Fix pass. A session that
long is compacted by its harness, more than once, and a compaction keeps what
the model judged important then, not what the run requires: a pinned test's
bytes, a ruling, a maintainer's answer, an acceptance item can drop out silently.
GraphLoom already keeps all of these as durable state, so past a bound the
graph rebuilds the implementer's context from that state instead of continuing.

### The policy

The profile's `implementer.freshSession` bounds the *continued chain*: the newest
implementer session (stage `fix`, dispatch key `implementer`, recorded in this
generation or an earlier one) and every session it continued, back to the one
that started fresh. Two measures, both read from `RunView.agentSessions` alone:

- **Agent wall time**: the sum over the chain's turns of `settledAt − startedAt`,
  each turn's dispatch to the end of its run (a job of a batch is dated by its
  own run, not by when the batch settled it in index order). The controller records `startedAt` since
  this version (generic session data, no plugin notion); a turn recorded without
  it adds nothing, so on an older controller the chain is judged by its
  continuations alone, and the decision summary says the time is not recorded.
  Time between turns (checks, reviews, an operator's stop) is not agent time and
  is never counted.
- **Continuations**: the chain's sessions less one. The controller's own
  [timeout continuations](design-typescript-core.md#job-wall-clock-and-timeout-continuation)
  count like the graph's.

The next implementer job continues the chain while it is below both bounds, and
starts fresh at or past either. The default is on, at **120 minutes or 6
continuations, whichever comes first**. A short run (a plan, an implement pass
and a few corrections: about 30 to 90 minutes, two to four continuations) never
reaches it; a run in its third or fourth heavy Fix pass does, which is where the
#14397 run had long since compacted. `false` turns it off (every job continues,
as before 0.41.0); `{ "afterMinutes": n, "afterContinuations": m }` sets either
bound (one left out keeps its default). The fresh session starts a new chain,
which the next jobs continue as before.

Token usage is not a measure. A job's reported usage (the [run cost](design-typescript-core.md#101-what-a-run-cost))
sums every model request's whole prompt, cache reads included, so it grows with
the number of calls times the context, not with the context a fresh session would
shed; the context of a job session's last call is not recorded (only an operator
conversation's `contextTokens` is).

### The hand-off

A continued session's assignment leans on what the session remembers. A fresh
one is told it, from the run's evidence (handoff.ts), ahead of the rest of its
assignment:

- **Why**: the chain's agent time and continuations, against the bounds.
- **The candidate change**: the base commit and the files the change touches, from
  the newest candidate checkout (an earlier candidate's when the current one has
  not been checked yet, saying so), and to run `git status --short` and
  `git diff HEAD` and read the change before changing anything: build on it,
  keep what passes. A read-only session, which has no shell, reads the change's
  diff file (a reproduction) or the files (a plan revision) instead.
- **The predecessor's last report**: its decision record's `summary` and status
  (plan, implement pass) or that its reproduction returned; and, when its last
  turn ended without a result (a timeout or a failure), the controller's failure
  summary and that its unfinished edits are in the worktree. The report is
  labelled as its own, unverified words.
- **The regression tests pinned to the change** (test-first findings, approved
  pins), to keep as they are.
- **The review issues still open** (open, reopened, contested) with their place
  and title, and that the issues file holds them all with their history.
- That the decision record, the design rulings and the operator's answers, which
  every implementer assignment carries, were settled earlier in the run and bind.

A fresh plan revision also gets the plan it revises, and a fresh reproduction the
decision record. The rest is in every such assignment, for a continued session
too: [the run's context](#the-runs-context-0470), the feedback to act on, the
decision record, the write scope, the checks.

The hand-off is fitted like the other parts ([assignment fitting](#every-assignment-fits-the-executors-bound-0290)):
inlined whole while the assignment fits the 62,000 characters; past that, its
lists are cut with a note of where the rest is. A reproduction's assignment is fitted whole, as before.

### The run's context (0.47.0)

One builder (`run-context.ts`, `contextPart`) hands the same context to a plan
revision, an implementer pass, a reproduction, the code reviewer, the verifier, the
conflict resolver and the acceptance reader, whether the session is fresh or
continued:

| Part | Inline up to | Past it |
|---|---|---|
| The issue as the run pinned it, with its comments; a later comment takes precedence | 12,000 characters | `.graphloom/review/issue-snapshot-<digest>.md` |
| The operator's request, its `Decisions:` block among it | 6,000 | `operator-request-<digest>.md` |
| The operator's answers | 6,000 | `operator-answers-<digest>.md` |
| The design documents (`issues.context`) | 12,000 together | `.graphloom/context/` |
| The design rulings that hold | 6,000 | `design-rulings-<digest>.md` |
| The testing rules and the regression runners | whole | |

Nothing is cut: a long part is a file, and the assignment names it with its size.
What the run needs and does not hold is listed under `MISSING CONTEXT`, and the
agent says so where its work depends on it. An implementer pass, a plan revision,
the code reviewer and the verifier carry some of these parts in places of their
own, with the same content.

Nothing the implementer wrote stands in for any of it. The resolver gets the
record's title, `change`, decisions and test labelled as unverified words, no longer
its `summary`.

The RED run and every check that counts are the controller's. An agent with a shell
(the implementer, the resolver) may run targeted tests of what it changed, in the
foreground, and is told not to stash, revert or check out files to show a test
failing. A read-only one runs nothing.

### What is recorded

The dispatch's decision summary, which `hub inspect` and `graphloom inspect`
show, ends with the choice, for example "correct the change with the failing
evidence; fresh implementer session: the continued session ran 134 min over 7
continuation(s); bounds: 120 min or 6 continuations; handing off the decision
record, the plan, the open findings and the worktree's change". A continued job's
summary is unchanged. The fresh session is a session record like any other, so
`graphloom session list|open` lists and opens it.

### Timeouts

Within one implement attempt nothing changes: a job that runs out of time after
changing the worktree is continued by the controller (`agent.timeoutContinuations`),
in its own session, before any recovery. That continuation finishes the same
assignment, and the work in progress lives in that session, so the plugin does
not interpose. Once the attempt's allowance is spent and recovery returns the run
to the graph, the graph's next implementer job is judged like any other: below
the bounds it continues the timed-out session, keeping its work in progress;
past them it starts fresh, and the hand-off says the last turn ended without a
result and points the agent at the worktree. A session that keeps running out of
time is the strongest sign that its context is the problem, so a timeout is no
exemption.

### Invariants kept

- The arbiter never runs in the implementer's session: its jobs continue only
  their own session (`arbiter` dispatch key), the implementer's only theirs, and
  the [independence check](#the-arbiter) refuses a ruling given in another role's
  session as before (the qualification case "an arbiter that ran in the
  implementer's session").
- A decision record is asked again after a supervisor's repair
  ([0.38.1](#a-decision-record-follows-a-supervisors-repair-0381)); a fresh
  session gets that ask with the hand-off.
- A resume continues the chain where it stands: a fresh session started before
  the resume is the one continued after it; a chain past a bound when a run moves
  onto 0.41.0 with `--update-plugin` starts fresh at its next implementer job.

### Tests

`test/fresh-session.test.ts`: the profile section (defaults, `false`, each bound,
every refusal), the chain (back through what continued it, untimed turns, a
fresh session starting it over, a later generation's sessions), the choice at and
around each bound, and the hand-off's text and fitting. `test/issue-fix.test.ts`:
a run that starts fresh at 140 minutes and continues the fresh session; the
continuation bound without times; a short run and `false` never starting fresh;
a timed-out pass kept below the bounds and handed off past them; a resume across
the boundary; a fresh plan revision; the 0.38.1 ask in a fresh session.
`test/arbitrate.test.ts`: a fresh reproduction, and the arbiter separate from
fresh implementer sessions.

## Review convergence

These rules come from the banyandb-fix graph's design, which issue-fix
replaced; they apply to every profile. Without them, the loop between Fix and Review ends only through its
limits. Every review is fresh and has no memory, so a later review can raise new
findings, raise a finding again that earlier work settled, or block on a false
positive that sends the run back to Fix until the budget runs out. Every
blocking comment also went to the implementer, so a false positive could make
it change correct code. This design makes the loop monotone and settles false
positives with evidence. The ledger keeps its own `F1`, `F2`, … names; the
[issues file](#the-issues-file) shows the same findings as `I1`, `I2`, ….

Terms: a *P0* is a critical comment and a *P1* a high one; a comment without a
severity counts as P1. A *round* reviews one candidate digest. A *pass* is one
Codex review job on a candidate.

### Evidence from earlier generations

A reentry and a resume both start a new generation, and the controller shows
validators only the current generation's evidence. The graph sees all of it,
but acceptance would not. `ValidationInput.history` therefore carries the
evidence of earlier generations, oldest first. It is context: a receipt still
rests on current evidence, and a validator must not pass a requirement from
history alone. The code review validator rebuilds the findings ledger from
history and current evidence together, and still requires a pass on the
current candidate in the current generation.

### The findings ledger

The ledger is a pure function of the run's review passes, verification jobs and
file observations, in evidence order. It holds no private state, so a resume
or a supervisor decision cannot lose it.

**Identity.** The plugin names findings `F1`, `F2`, … in the order they first
appear, so the names are the same every time the ledger is rebuilt. A pass sees
the known findings with their names. A comment matches a known finding only
when its `finding` field names one; anything else is a new finding and is
verified. Nothing is matched by path, line or text, so an ambiguous comment
never inherits a closed state. The cost is that a reviewer who repeats a known
finding without its name creates a duplicate, which verification judges again.

**States.**

| State | Meaning |
|---|---|
| pending | Awaits verification on a named candidate |
| confirmed | Verified as a defect; open until fixed |
| disputed | The verifier could not decide, gave no verdict, or refuted it with quotes that do not match the candidate |
| fixed | A pass marked it resolved on a candidate other than the one it was last confirmed on |
| dismissed | Refuted with quotes that match the candidate |

**How a pass on candidate D changes it.** The pass reports a status for each
open finding it was shown: `resolved`, `still_present` or `withdrawn` (never a
defect), with a reason. A comment that names an open finding counts as
`still_present` for it. A pass that leaves an open finding without a status is
incomplete. Only critical and high comments, and comments without a severity,
become findings, and, since 0.23.0, medium comments of the last discovery
round ([C](#c-medium-findings-in-the-last-discovery-round-0230)).

| Finding | Pass says | Result |
|---|---|---|
| confirmed | resolved, on a candidate other than the one it was last confirmed on | fixed |
| confirmed | resolved, on that same candidate | unchanged: a read-only pass cannot fix code |
| confirmed | still_present | confirmed, last seen on D |
| confirmed | withdrawn | pending on D: verification decides whether it was a defect |
| pending or disputed | resolved, on another candidate | fixed |
| pending or disputed | still_present or withdrawn | pending on D |
| fixed | raised again with its name | pending on D, as a regression |
| dismissed | raised again with its name | still dismissed while every line its refutation quoted matches D; otherwise pending on D |

A dismissal rests on the refutation's quoted lines, the code that made the
claim false, not on the line the comment pointed at. When a later change removes
the lock a refutation quoted, the quote no longer matches, and the finding is
verified again.

### Searching until no new P0 or P1

On each candidate, passes run until one raises nothing that survives
verification:

1. A pass reviews the whole change with open-code-review's delegation
   workflow. Its assignment lists the open findings, which need a status, and
   the settled ones (fixed and dismissed), which it must not report again
   unless the defect is back, and then with its name.
2. Every finding the pass raised, whether new, a regression, or a dismissal
   whose quotes broke, is verified (below).
3. When any of them was confirmed or disputed, another pass runs, in a fresh
   Codex session. It gets every known finding as already reported, must still
   review every changed file, and looks for P0 and P1 issues outside the list.
4. The sweep ends at the first pass whose raised findings were all dismissed,
   or when none were raised. It is capped at four passes per candidate. A sweep
   that reaches the cap ends unsaturated and fails the round.

Since 0.24.0 a discovery round runs this sweep once per aspect
(correctness, maintainability, security), and a verify-only round runs one pass
of every aspect ([A as built](#a-as-built-0240)).

The sweep collects every defect it can find before the run returns to Fix,
which saves round trips. A passing round needs only one pass, since its first
pass raises nothing that survives verification. A resume starts a new
generation, so the first pass after it runs again with the ledger intact.

### When the code review passes

The code review requirement passes when all of these hold:

1. The latest pass on the current candidate ran in the current generation,
   read-only, finished, returned a readable result, reviewed every file on its
   list, skipped none, and gave a status for every open finding it was shown.
2. No finding awaits verification or a file observation.
3. Every finding that pass raised is dismissed.
4. No finding is confirmed or disputed: every confirmed finding became fixed
   on a later candidate.

These four conditions are the only acceptance rule; the graph calls the same
validator before it asks the controller to validate. Because fixing needs a
different candidate, a sweep that confirmed a new finding on a candidate cannot
pass on that candidate.

### Monotone rules

1. The ledger only grows. Every finding keeps its name and history.
2. A closed finding stays closed. A dismissal holds while its quoted lines
   match; a fix holds until a regression is confirmed.
3. Only confirmed and disputed findings block. A dismissed finding never blocks,
   and it never reaches the implementer.
4. Delivery needs saturation: the last pass on the delivered candidate raised
   nothing that survived verification, and nothing confirmed is still open.
5. Each failed round reports its progress to the supervisor, for example:
   "review round 2 (discovery round, 3 at most); passes on this change: 2
   (sweep saturated); 2 fixed, 1 dismissed, 1 new confirmed, 0 regressions,
   0 disputed". A verify-only round also counts its follow-ups. A round that fixed nothing and ended
   without saturating is reported as not converging.

The supervisor still decides whether to reenter Fix or stop, and the
controller's correction budget is still the hard limit. The rules guarantee
that settled work stays settled, and that every block was confirmed or honestly
disputed by an independent verifier. They cannot bound how many real defects a
change has: a run that finds a new confirmed defect every round is working, and
its budget decides how far it goes.

### Verifying findings

After each pass that raised findings, the graph dispatches one read-only
verification job for every finding pending on the candidate. That covers new
findings, regressions, withdrawn confirmations, dismissals whose quotes broke,
findings a resume left unverified, and disputed findings on a new candidate.
The job runs on another model family from the reviewer (Claude Code), in a
fresh read-only session that has never written the change, uses a strict
`finding-verification-v1` result, and is bound to the candidate digest. For
each finding it returns:

| Verdict | Must include | Effect |
|---|---|---|
| `confirmed` | Its own call path or reproduction with `file:line`, not the reviewer's restated | The finding blocks and goes to Fix |
| `refuted` | Quotes of candidate lines, each copied from one line, that disprove the claim, such as the lock that is held or the caller that does not exist | Dismissed once the quotes match the candidate; listed in the pull request body |
| `uncertain` | Both arguments | Disputed; goes to the supervisor |

Since 0.21.0 the verifier's assignment also carries the plan's acceptance
items (`A1`, `A2`, …, at most 40, each clipped to 400 characters), the ids a
finding may cite, and the issue as the run pinned it, with its comments when
the run has them all (whole since 0.46.0, in the background): the texts the
arbiter reads. A finding that cites a criterion is judged against that criterion's
text, a question about the code, not about the design. Before, the verifier saw
only the first 2,000 characters of the issue's body in the background, could
not read what `A6` said, and kept a finding citing it design-level.

Nothing is downgraded. A P0 or P1 with thin evidence still goes to the
verifier, and one it cannot decide is disputed, so a real defect cannot slip
through on a malformed comment. A finding the verification job gives no verdict
for is disputed too, so one verification per pass is enough and the graph never
loops on it.

Since 0.18.0 every verdict also says whether the finding is `behavioral`
(runtime behaviour a test can show). A confirmed behavioral finding is fixed
[test-first](#test-first-fixes-of-behavioral-findings-0180).

A refutation pins at most three quotes, and a confirmation without a `file:line`
witness is disputed. The graph observes the files a refutation quotes; a quote
matches when its text, with whitespace collapsed and at least eight characters
long, appears within three lines of the cited line. Only a relative path
without `.` or `..` segments, outside `.git`, that names a file by its
extension is observed, since observing a directory or an escaping path stops
the run; any other quoted path never matches. A refutation whose quotes do not
match is disputed.

For a disputed finding the supervisor can reenter Fix, where the next pass
gives the finding a status and a new candidate verifies it again, or stop for a
maintainer with the finding in the pull request body. It cannot dismiss a
finding by itself: a dismissal is always verification evidence.

Only confirmed findings return to Fix, each with the verifier's witness.
Dismissed findings never reach the planner or the implementer. The pull request
body lists each dismissed P0 or P1 with its refutation, so a human can overrule
a wrong dismissal.

### What a read-only reader can see (0.46.0)

The verifier, the reproduction job and the acceptance reader are `readOnly` agent
jobs. A read-only Claude Code session gets Read, Grep and Glob, no subagents, and the
shell only when the job runs in the bwrap sandbox, and the runner says so only for a job that
declares `confinement: { kind: "bwrap" }`. None of these jobs declares it, so their
shell was never there: it was no sandbox failure. The acceptance assignment told its
reader to run `git diff` all the same, and a removed line was visible to nobody.

The permissions stay as they are. Before such a job the graph runs the read-only
command `change-diff`, which writes the exact change to
`.graphloom/review/change-<id>.diff`: the base against the worktree (untracked files
included) for the verifier and the reproduction, the base against the delivered
commit for the acceptance reader; additions, deletions and renames. The assignment
names the file, its size and the files Git shows no content for (binary ones), and
says that the session has no shell. Without a diff the job does not run, and the
supervisor gets the reason as inconclusive. A reader that cannot read what a
judgement needs answers `uncertain` (verifier), `cannot-reproduce` (reproduction) or
`inconclusive` (acceptance); an inconclusive acceptance read is asked once more, then
goes to the supervisor.

The background of the code reviewer and the verifier is built from the pinned issue
with its comments, the operator's answers and one line per pinned check, as the
controller observed it on the current candidate (passed, failed with the output's
end, or not run). The implementer's `summary` and `selfChecks` are not in it. What the
record states as its test, decisions and open questions stays, labelled as
unverified claims, and so does a fixer's note on an earlier finding.

### Verifying findings in parallel (0.38.0)

One verification job per round made the wall clock grow with the findings. From
0.38.0 the pending findings (`toVerify`) are split into groups by their order
alone: `verification.concurrency` groups at most (optional profile field, a whole
number from 1 to 8, default 1), of consecutive findings, the earlier groups taking
the extra finding when they do not divide evenly, and never more groups than
findings. Each group is one read-only `diagnostic` verification job with its own
assignment, and the groups go out as one `dispatch_batch`. A split that gives a
single group keeps the single `dispatch` of before. Neither timing nor the
runner's capacity enters the split, so the same pending findings always give the
same jobs.

The controller settles a batch's jobs in job order, whatever order they finish
in, so the evidence is the same on every run and every replay. Each job carries a
`tag` (`verify:F1-F2,F4`, runs of consecutive ids as ranges) that the controller copies unread into its evidence
producer; the ledger reads from it which findings a job was given, and judges
only those: a finding another job of the round was given is not disputed for a
missing verdict here. A verification run from before the tag was given every
pending finding, and the ledger still reads it so.

How many jobs run at once is the operator's: the runner config's
`maxConcurrentAgentJobs` (default 1) bounds a batch, so with the default the jobs
run in turn. Raising it multiplies the
run's memory by the sessions at once, which the hub's per-launch accounting does
not count (see [the hub design](design-run-hub.md)). The jobs budget is charged
per job, so a round that splits into three costs three jobs and three agent
invocations where one verification job cost one, with no wall-clock gain unless the
runner runs them side by side. That is why the default is 1: raise
`verification.concurrency` and the runner's `maxConcurrentAgentJobs` together.

### Executable confirmations (second phase)

For a behaviour defect, the verifier can write a Go test that the controller
runs in a candidate checkout with the test file added. Such a test confirms the
finding only under the RED contract: go test reports the named test failed by
assertion, the package built, no panic, no timeout, and the check changed no
file. The expected value must come from the issue or the code's documented
contract, never from the candidate's output, and the verifier states its
source. A confirmed reproduction becomes part of the finding: after Fix, GREEN
runs it by name with the file's bytes pinned, so it cannot be dropped or
weakened to close the finding. This needs the controller to add an
agent-written file to a checkout: `CheckoutSpec.write`, as implemented below.

**Scope of the missing controller capability.** `CheckoutSpec` (`packages/sdk/src/types.ts`)
is `{ from: "candidate" }` or `{ from: "base"; paths: string[] }`; `selectPaths`
and `commitPaths` (`packages/controller/src/checkout.ts`) both source bytes
only from the *live worktree's* current change (`candidateChange`), keyed by a
path already in `change.fingerprints`. A verifier's proposed test never
reaches the worktree — it is read-only and returns the file as `{path, bytes}`
in its structured result — so no existing `CheckoutSpec` variant can place it.
Closing this needs, at minimum:

- A new `CheckoutSpec` field, for example `write?: Array<{ path: string; bytes: string }>`,
  applied in `runInCheckout` before `commitPaths` commits the checkout, for
  both `from: "candidate"` and `from: "base"` (RED needs `base` plus the
  verifier's test file and nothing else; a later GREEN pin needs `candidate`
  plus that same file, unmodified).
- The same path safety already enforced for observed quotes in [review
  convergence](#review-convergence) (relative, no `.` or `..` segment, outside
  `.git`, a real file extension — see `observablePath` in the plugin's
  `findings.ts`) — worth promoting to a shared SDK guard so the controller can
  enforce it once, not trust each plugin to. A written path must not collide
  with a path the candidate's own change already touches, so a verifier cannot
  overwrite production code or existing tests under the guise of adding one.
- A stable way to "pin" the written bytes across two checkouts (RED, then
  GREEN after Fix): the finding already carries the verifier's file as
  evidence, so GREEN's `write` would replay that same evidence rather than
  re-deriving it, keeping the earlier "cannot be dropped or weakened" property
  from evidence alone, not from re-running the verifier.
- Evidence and receipts already bind to `candidateDigest` and record
  `checkout.paths`; a written file should appear there the same way, so a
  refutation or a later pass can still observe it like any other checkout
  path.

This is a `packages/sdk` and `packages/controller` change, not a plugin change:
every graph that uses checkouts would gain the capability, but only a graph
that opts into executable confirmations (like issue-fix) would use it.

**As implemented** ([topology plan](design-graph-topology.md#13-implementation-plan)
item 5). Both variants take `write?: Array<{ path: string; content: string }>`
(`content`, as the arbiter's proof tests name it, rather than `bytes`; UTF-8
text, written with mode 0644). A base checkout's `paths` may be empty when
`write` adds a file. Admission (`checkoutWriteProblem` in the SDK) refuses a
path that is empty, absolute, has an empty, `.` or `..` segment, has a `.git`
segment in any case, or holds a backslash or control character; a path listed
twice or that is another written path's directory; more than 16 files; and a
file over 64 KiB. The checkout refuses, as a failed job whose summary names the
path: a path the workspace change touches; a path a candidate's `revertPatch`
names or alters (the bytes are compared again after the patch); anything
already at the path (file, directory or symbolic link); and a symbolic link or
file on the way. The `check_checkout` probe reports a clash with the change, a
`revertPatch` header or the pinned base, and a non-directory on the way, ahead
of time. Written files are committed even where ignore rules would leave them
out. The checkout record keeps `paths` as the changed paths only and lists the
added files in `written: [{ path, digest, bytes }]`, `digest` being
`checkoutWriteDigest` (`sha256:<hex>` of the content), so a validator
recomputes it from the `write` it asked for. The file-extension rule of
`observablePath` stays the plugin's: a generic checkout also adds files such
as a `Makefile` fragment.

### Cost and budgets

A clean round costs one pass. A failed round costs up to four passes and four
verification jobs (up to `4 × verification.concurrency` since 0.38.0, default 1, which splits
a round's findings over jobs), all read-only. The controller's `agentInvocations` budget
counts model requests, not jobs: harnesses reserve each request, Codex once at
the start and once after each command it runs, and supervisor calls draw from
the same budget. A small Codex review used 7 requests at low effort; a review of
the banyandb-fix design used about 20 at high effort. The controller's default
64 is therefore likely to run out within one failing round with planning and
implementation, so every profile declares its own measured `budgets`
([budgets](budgets.md)). The round summary shows
the remaining budget so the supervisor can stop before it runs out.

### Where it lives

- Controller and SDK: `ValidationInput.history`, checked on the wire like
  `evidence`.
- `ocr.ts`: the `code-review-v2` result (comments add `finding` and
  `evidence`; the report adds `prior`) and the pass assignment.
- `findings.ts`: the ledger, quote matching, the verification job's result and
  assignment, and the round summary.
- `validators.ts`: `code-review` evaluates the acceptance rule above.
- `graph.ts`: passes, observations, verification and the sweep; reentry
  feedback sends confirmed findings only; the pull request body lists
  dismissed findings.

## Review failures: the graph reenters Fix, or the supervisor decides

A failing code review is usually the normal Fix and Review loop, a known
correction, and the design assigns that to the graph (the core design's
[operations table](design-typescript-core.md#4-public-interface-and-process-protocol):
"Reenter: graph for known correction"). Since 0.11.0, when review fails the
graph returns `reenter` for Fix, with a reason naming the confirmed findings
and the review pass as evidence. The controller invalidates the receipts,
charges one `corrections` and bumps the generation. Fix's assignment is built
from the same confirmed findings as after a supervisor reentry, so the
implementer sees no difference. The graph reenters only when all of these hold:

- the failure is **only** confirmed findings: the last pass is usable, every
  open finding is confirmed (none disputed or awaiting verification), and the
  issues file has no unsettled issue beyond those findings;
- the loop is **converging**: it is the first failing round, or this round's
  open confirmed findings are fewer than the previous round's;
- the **reentry cap** is not reached: `review.maxReentries` in the profile
  (default 4) against the review reentries so far;
- the run still has at least two `corrections`, so the supervisor keeps one.

Otherwise the graph hands the run to the supervisor as before: any disputed
finding, a round with as many or more confirmed findings, the cap reached or
the corrections budget low, and any other reason review did not pass (missing
or incomplete passes, missing statuses, issues-file problems, contract
problems). Reentering is a graph decision inside the existing stages; no
step, stage or requirement changes.

The reentry count is not private state. It is the number of implementer work
runs after the first review pass (graph or supervisor reentries alike), read
from evidence, so a resume cannot reset it and a pass that leaves the candidate
unchanged still counts. The previous count is the confirmed findings in the
findings ledger rebuilt on the evidence before the last correction, so a
correction that changed nothing, with the same findings open, is not converging
and goes to the supervisor.

Since 0.17.0 this reentry follows the declared edge `review → fix`, and a
disputed or design-level finding, or one the fixer contests, can reach
[Arbitrate](#arbitrate-designed-for-0170) through the supervisor.

## Review discovery rounds

The reviewer may raise new findings for at most three rounds
(`MAX_DISCOVERY_ROUNDS`). After that, it only verifies that the findings
already raised are fixed. The rule extends [review
convergence](#review-convergence).

- A **round** is the review of one candidate digest. The sweep's passes on
  that candidate belong to the same round. The round of a pass is the number
  of reviewed candidates the run had reached by then, this one included. Each
  candidate counts from its first record, ordered by generation, so the graph
  and the validator agree on the round when the run returns to an earlier
  candidate. The round never goes back, and it needs no private state.
- **Discovery rounds** are rounds 1 to 3. They behave as before, except that
  since 0.24.0 a round that passes is the last one: its medium comments are
  tracked, and the rounds after it only verify ([A as built](#a-as-built-0240)).
- **Verify-only rounds** are round 4 onward. The assignment says the round is
  a verification round: report a status for every open finding, check that
  fixed ones stay fixed, and raise nothing new. A new critical or high
  comment becomes a non-blocking follow-up: it is not verified, and the pull
  request lists it under "Follow-ups". A known finding still present blocks
  and returns to Fix with the reviewer's latest note. A fixed finding named
  again reopens as a regression. There is no sweep. The round passes once
  every finding from the discovery rounds is fixed or dismissed.

A candidate counts from its first record of any kind, such as the implementer
run that produced it, not from its first review pass, because the controller
shows a validator only the current candidate's latest pass, after the other
candidates' history. A candidate that Fix reached but did not hand to review
counts from its first record once a later return gets it reviewed.

The rule comes from the #119 dogfood run (`4c70ff66-dd9`). It had 24 high
findings over 11 review attempts on nine candidates. Each was fixed in the
next Fix round, but each review round raised new P1s in code the previous fix
had just written (F13 to F16, F17 to F19, F20 to F22, F23, F24). The run
needed 11 Fix-to-Review round trips to converge. Under this rule, F17 to F24,
all raised from round 4 on, would have been follow-ups. A run that adopts the
rule after round 3 rebuilds its ledger under it: high comments it first
raised in round 4 or later become follow-ups, even ones already confirmed.

Medium and low comments are unchanged, except that since 0.23.0 the last
discovery round (round 3) tracks medium comments as findings
([C](#c-medium-findings-in-the-last-discovery-round-0230)). The requirement statement, the
validator binding and the private state are unchanged, so a running run can
adopt the rule with `resume --update-plugin`.

### Every changed file, and the change as a whole

Since 0.5.0 the code reviewer reviews every changed file, under every
profile. After `ocr delegate preview`, it adds back every file preview
excluded, whatever the reason: tests, docs, fixtures, generated files. It
leaves out only `.graphloom/`, the run's own bookkeeping. It then runs
`ocr delegate rule` on the whole list. Before 0.5.0 only the profile's test
files went back on the list. In #143, ocr's default selection reviewed 8 of
16 changed files; the tests, a doc and the fixtures were left out.

In a discovery round the same pass, after the per-file review, checks the
change as a whole, across files:

- data passed between modules;
- promises one file makes that another breaks;
- budget and limit invariants on every path, resume, retry and replay
  included;
- changed paths that no test in the change covers.

That is where the bugs were that a review of the delivered pull request still
found after the graph's own review had passed (#134, #143). Verify-only
rounds still cover every file and raise nothing new, and the profile's extra
rule is kept. The stages, requirements and statements, validator bindings,
result contracts and private-state schema are unchanged, so a running run can
adopt this with `resume --update-plugin`.

### One entry per problem

Since 0.10.0 a problem the code reviewer raises twice is one finding. Run
c44b4ae7-5d1 recorded about 8 problems as 14 entries: the whole-change check and
the sweep pass raised again, in other words, what the first pass had, and the
twins were verified, fixed and re-verified separately. Now:

- The reviewer is told to report each problem once: the cross-file check adds
  only problems that no per-file comment of the pass and no issue listed (the
  round's earlier passes included) describes, or reports one again with
  `finding` set to that issue's id, a duplicate of I<n>.
- The ledger merges deterministically. A new critical or high comment on the
  same path with an overlapping line range as a finding of the same round (not
  already fixed) joins that finding, and its text is kept in the finding's
  `merged` list, in the issue's description and in the verifier's assignment.
  The default is to merge; a comment the reviewer marks `distinct` (a field of
  the result, since 0.10.0) is a different problem and stays its own finding.
  Comments in later rounds are not merged: they name the finding or are new.
- One finding is one verdict, one issue and one row in `issues.json` and the
  pull request's table. A pair that sits in different files (run
  c44b4ae7-5d1's I4/I10, a source file and its test, and I6/I12) is not merged by
  location; the reviewer names the earlier issue instead.

### Yield per review pass (0.51.0)

Status: implemented in issue-fix 0.51.0, 2027-01-02. In two live runs all five
correctness sweeps spent their four passes while still raising findings, and
the fourth passes found 4 of the 24 bugs. Working that out took a hand count of
the evidence; whether the limits are right needs the numbers of more runs. This
section only shows them: the limits and the reviewer's effort are unchanged.

`passYields` (`src/findings.ts`, text in `src/review-yield.ts`) derives one
entry per review pass from the findings ledger, so it also works on evidence
recorded before 0.51.0:

- **New findings** by the reviewer's category: `bug`, `test` (a test request)
  and everything else. A comment merged into a finding of its round is not new.
  A medium comment tracked once its round passed is credited to the pass that
  made it, although it was not a finding when the sweep ended.
- **The verifier's verdict** on those findings: confirmed, uncertain, refuted,
  or not judged. It is the last verdict given on the change the finding was
  raised on; a verdict on a later regression does not replace it, and neither
  does a ruling. It is the verifier's word, so a refutation whose quotes do not
  match counts as refuted although the finding is then disputed.
- **Known findings**, counted apart: `reopened` (fixed or dismissed and raised
  again, or marked fixed by the implementer and still there) and `stillPresent`
  (the other open ones the pass still saw).
- **The kind of pass.** A verify-only pass is a `verification` and never has new
  findings; its follow-ups are not findings. The verifier's jobs are no passes.
- **How a sweep ended**, on its latest pass: `dry` (nothing it raised survived
  the verifier) or `limit` (four passes without that). Neither while a finding
  waits or the sweep goes on.

It is shown in two places that exist already. The round summary, which the
supervisor gets with a handed-over round, ends with it in words. The issues
file gets it as `reviewPasses`, one line per pass, for a script, and
`issues.md` as the table "Review passes". The graph writes that file as a
command, so each version is in the run's evidence too. It carries the list when
Fix starts again and at delivery, which costs a run with issues one more
command job. The write before a review pass leaves it out: a reviewer should
not search less because earlier passes found little. A run that never had an
issue has no file, and no list. When the file would be too large to read back,
issue texts are cut first, and the list is dropped before an issue is. The pull
request body does not show it.

### Failure paths before the first review (0.51.0)

Status: implemented in issue-fix 0.51.0, 2027-01-02. The 24 bugs of the same
two runs were of two kinds: memory allocated without being reserved against its
budget first, and cleanup, panic, cancellation or error paths. The implementer
can look for both before a reviewer does, and each one found in review costs a
round.

The implementer's assignment therefore asks it to read its change once for its
failure paths (`FAILURE_PATHS_NOTE`, `src/prompts.ts`): resources released
exactly once on every way out, no final error caused by unrelated input, and,
where the repository accounts for memory or a quota, allocations reserved
before they are made. It is given until an implementer has returned a `ready`
record, and not in corrections after that. It names no project: what a
repository's accounting is called belongs in the profile's `planning.notes`.

## Acceptance coverage

Since 0.10.0 the planner's decision record may carry `acceptance`, `[{id,
text}]`, one item per acceptance-criteria checkbox and oracle line of the issue
(a planner may group); the implementer's record carries `coverage`, `[{id,
files, tests: [{file, name}]}]`, where `name` is the test's own title as written
in its file. Both are additive to `decision-record-v2`: a record without them
(from before 0.10.0, or for an issue that states no criteria) is judged as
before.

When every Fix requirement passes and the plan lists acceptance items, the
graph checks, without a model, before it accepts Fix and so before code review:
each item has a coverage entry naming a file or a test; every named file exists
in the candidate (observed from the worktree; a file the controller cannot
observe must be among the change's paths); every named test file exists and
contains the test's title outside its comments (0.48.0). A gap sends the implementer a correction naming the
items, counted as a normal correction (`MAX_FIX_CORRECTIONS`, then the
supervisor), and code review does not run. The code reviewer then receives the
acceptance list and the coverage map, so it verifies what the items demand
rather than rediscovering them (run c44b4ae7-5d1: about 9 of round 1's 14
findings were requirements the implementer had skipped).

## The issues file

Since 0.4.0 the run tracks its critical and high findings as issues in a
file: the reviewer reports new issues, the fixer marks them fixed, and the
reviewer verifies each one and either closes it or reopens it. Only issue-fix
knows the file. The controller, the SDK and the CLI read none of it.

### Where it lives and how it stays out of the change

The graph writes `.graphloom/issues.json` in the run's worktree, and a
readable copy, `.graphloom/issues.md`, beside it. In the same command it
writes `.graphloom/.gitignore` containing `*`, so Git ignores the directory
in any repository, whatever the repository's own `.gitignore` says. Every
controller view of the change follows Git's ignore rules:

- the candidate digest (`candidateChange`) hashes `git diff` against the base
  and `git ls-files --others --exclude-standard`;
- the per-job scope check (`worktreeChangeFingerprints`, used for read-only
  jobs and write scopes) reads `git status --porcelain -uall` without
  `--ignored`;
- checkouts for RED and GREEN, and the `in-scope` validator, use the same
  change list.

The file therefore never changes the candidate digest, never counts as a
change by a read-only job, and never reaches a checkout. The deliver command
also adds the change with `git add -A -- . ':(exclude).graphloom'`, so the
directory stays out of the delivered commit even if the fixer deletes its
`.gitignore`. The next read puts the `.gitignore` back.

### Entries

```json
{
  "schema": "graphloom-issues-v1",
  "protocol": ["…the rules below, for the agents…"],
  "round": 2,
  "phase": "discovery",
  "issues": [
    {
      "id": "I1",
      "severity": "P1",
      "location": { "path": "pkg/timestamp/scheduler.go", "startLine": 88, "endLine": 95 },
      "title": "Close now waits forever for an action that ignores cancellation.",
      "description": "…the reviewer's comment and failure scenario…",
      "status": "fixed",
      "round": 1,
      "history": [
        { "actor": "verifier", "from": null, "to": "open", "note": "…", "round": 1, "candidate": "<digest>", "evidence": "ev-41" },
        { "actor": "fixer", "from": "open", "to": "fixed", "note": "Bounded Close's wait (scheduler.go:5).", "round": 2, "candidate": "<digest>", "evidence": "ev-57" }
      ]
    }
  ]
}
```

- `id`: issue `In` tracks finding `Fn` of the findings ledger. The numbers are
  the same, so the mapping needs no state and every view of the evidence
  agrees on it. Findings that never reach a verdict (a disputed one, or one
  resolved before verification) have no issue, so the ids can have gaps. The
  reviewer is told the `I` ids and may answer with either form. A run
  recorded before 0.4.0 used `F` ids, and they still work.
- `severity`: `P0` critical, `P1` high or unlabelled (an unlabelled comment
  blocks), `P2` medium, `P3` low. Only critical and high findings are tracked,
  because only they are findings in the ledger. Medium and low comments stay
  as they were: counted in the pull request and left for the maintainers.
  Numbering them would shift the `F` numbers of runs already recorded.
- `round`: the review round the finding was raised in. The history's `round`
  is the round of the candidate each event applies to.
- `history`: every move, with the actor (`reviewer`, `fixer`, `verifier` or
  `graph`), the statuses, a note, the candidate digest and the evidence
  record it comes from.

### The flow

| From | To | Actor | When |
|---|---|---|---|
| (new) | `open` | verifier | the verifier confirms a finding the reviewer raised in a discovery round |
| (new) | `dismissed` | verifier | the verifier refutes it with quotes that match the change |
| `open`, `reopened` | `fixed` | fixer | the fixer's edit to the file, with a history entry saying what it changed |
| `fixed` | `done` | reviewer | the reviewer's `resolved` on a later candidate, which also makes the ledger's finding fixed |
| `fixed` | `reopened` | reviewer | the reviewer's `still_present`, with its reason as the note |
| `open`, `reopened` | `fixed`, then `done` | graph, then reviewer | the reviewer finds an issue resolved that the fixer did not mark; the graph records the missing `fixed` step so no state is skipped |
| `fixed`, `done`, `dismissed` | `reopened` | verifier | the verifier confirms the finding again: a regression the reviewer reported, a withdrawn confirmation, or a dismissal whose quotes no longer match |
| `open`, `reopened`, `fixed` | `dismissed` | verifier | the verifier refutes a finding the reviewer withdrew |

A refuted regression of a `done` issue leaves it `done`. Verify-only rounds
add no issues: a new comment there becomes a follow-up, and `issues.md` and
the pull request list it.

### Who writes what

**The reviewer reports in its result and never edits the file.** The review
job stays read-only for every file. The controller's read-only check
(`packages/controller/src/loop.ts`, `pathsOutsideWriteScope`) fails a
read-only job that modifies a file that existed before it ran. An ignored
file is exempt only because the fingerprint skips ignored paths. Letting the
reviewer edit the file would rest the review's integrity on that exemption
and on the `.gitignore` the reviewer could itself remove. The reviewer
already gives a status for every open finding in its `code-review-v2` result
(`resolved`, `still_present`, `withdrawn`) and reports new findings as
comments, so the graph applies those to the file. Its assignment points at
the file and explains the protocol, and it shows each issue's id and status,
with the fixer's note on a `fixed` one. The result contract does not change.

**The fixer edits the file.** It is a writer anyway. Its assignment explains
the protocol: set an `open` or `reopened` issue's `status` to `fixed` and
append one history entry `{"actor": "fixer", "from": …, "to": "fixed",
"note": …}`. Its feedback on reentry is driven by the file: the open and
reopened issues first, each with the reviewer's latest note, then the ones it
marked fixed that the reviewer has yet to verify. The decision record does
not change.

### How the graph validates and restores it

The table is rebuilt from evidence on every call, in the same pass as the
findings ledger. Verifications, review passes and fixer reads move it in
evidence order. It needs no private state.

- **Write.** Before every implementer job, every review pass and the
  delivery, the graph writes the file unless the newest issues command in
  this generation, after the last implementer run, already shows the table's
  exact JSON. The write is a read-only command job in the worktree,
  `issues-write`. Its argv carries the whole JSON and markdown, so the last
  accepted version is itself evidence.
- **Read.** After every implementer run, once the graph has written the file
  at least once, a read-only command job, `issues-read`, copies the file into
  the command's report. The graph does not use `observe`, because the
  controller's admission requires every observed file to still match its
  observation when a stage is validated. A file the graph rewrites without a
  change to the candidate would make every later validation fail with
  "workspace file changed since observe". Only a read that succeeded
  consumes the fixer's run. A read that fails or times out is retried once.
  After two failed reads the graph hands the run to the supervisor. Until a
  read succeeds the graph never writes the file, because a write would
  replace the fixer's unread edits with the previously accepted table.
- **Diff.** The read is compared with what the graph last wrote, which is
  what the fixer started from. An `open` or `reopened` issue moved to
  `fixed` with a new fixer history entry is accepted. Everything else is
  rejected: any other status (done, dismissed, reopened, open), `fixed`
  without a note, a deleted issue, a new issue, a changed `severity`,
  `location`, `title`, `description` or `round`, a deleted file, a file that
  is not JSON, and a file larger than the 64 KiB a command report keeps. A
  legal move on an issue is kept even when another field of the same issue is
  rejected. A rejection goes on the issue's history as a `graph` event, and
  the next implementer assignment lists it. The next write restores the
  accepted file.
- **Resume, reentry and `--update-plugin`.** A resume or a reentry starts a
  new generation, so the next agent job is preceded by a write from evidence,
  whatever the worktree holds. The same evidence always gives the same file.
  A run moved onto 0.4.0 has no issues commands yet. Its first write builds
  the table from the findings it already has, and its first read comes after
  the next implementer run.
- **Size.** A table that would not fit in a read is written with shorter
  descriptions and notes, then with only each issue's latest events. The
  evidence keeps the full text. The write command must also fit the SDK's
  256,000-byte executor input bound. The graph measures the serialized
  command input in bytes, so multi-byte text counts in full. It splits the
  text into argv chunks that never break a UTF-16 surrogate pair. When the
  command would not fit, it cuts `issues.md` short and never the JSON. A JSON
  that cannot fit on its own goes to the supervisor instead of being
  dispatched.

### Acceptance

The code review requirement passes when no P0 or P1 issue is `open`,
`reopened` or `fixed` but not yet verified. This is the ledger's existing
rule: an issue is `done` exactly when the ledger counts its finding fixed, so
an issue the fixer marked fixed still blocks until the reviewer verifies it.
The validator also checks the issues explicitly and names any that are not
done. The stages, requirement ids and statements, validator bindings, result
contracts and private-state schema are unchanged, so a running run can move
onto 0.4.0 with `resume --update-plugin`.

The pull request body gets a "Review issues" section with the table: every
tracked issue, `done` or `dismissed`, with its latest note. Follow-ups stay
under "Follow-ups".

## How the config is pinned and passed

The task file names the profile:

```yaml
graph: issue-fix
repo: skywalking-banyandb
config: plugins/issue-fix/profiles/banyandb.json
request: "Fix apache/skywalking#14092."
```

`config` is a path relative to the task file, resolved like `repo` (no
traversal). It is generic: the controller, SDK and CLI read no field of it.

1. **Intake** reads the file, requires UTF-8 JSON of at most 256 KiB, and pins
   `IntakePin.config = { path, sha256, text }` in run state. A manifest that
   declares `taskConfig: "required"` makes intake refuse a task without one.
2. **Plugin host.** The controller opens every plugin host with the pinned
   value (`taskConfigValue(intake)`, which also refuses a pin whose text no
   longer matches its digest). The host attaches it to every call:
   `describe` (`GraphPlugin.describe(config?)`), `advance` (`RunView.config`),
   `evaluate` (`ValidationInput.config`) and `rehearsal` (a rehearsal entry may
   export `rehearsal(config)`). The in-process host passes it to describe and
   advance; in-process validators get it from the caller (issue-fix's
   `validatorsFor(config)`).
3. **Pinning the definition.** The run pins the definition
   `describe(config)` returns, as for any graph; resume, activation and
   repair qualification compare later describes with it. Every host the run
   opens, including on resume and for a repair candidate, gets the same
   pinned config, so they describe the same graph.
4. **Resume** uses the pinned copy, never the file: editing the file after
   intake does not change a running graph, and a state file whose config
   text was edited stops the resume as a pin mismatch.
5. **Rehearsal and replay.** `graphloom check`, `rehearse` and `probe` open
   their hosts with the task's pinned config, and the temporary task a
   rehearsal writes carries the same `config:` line. Replay uses the recorded
   run's pinned config. The rehearsal gate's fingerprint includes the
   config's digest.
6. **Inspect** shows the config's path and digest.

A plugin that ignores config works as before; a task without `config` gives
it none.

### Manifest

A bundle's manifest normally pins its requirements, which the controller
compares with `describe()` at intake. issue-fix's requirements depend on the
profile, so its manifest declares `taskConfig: "required"` and pins no
requirements or stages; the run's own requirements are pinned in run state
from `describe(config)` at intake. The manifest still pins the source,
profiles, tests and lock digests. A consequence: validator substitution on an
*opaque* bundle needs requirements pinned in the manifest, so a
config-dependent bundle can only use it if it is source-repairable, as
issue-fix is.

## Profiles shipped

- [`profiles/banyandb.json`](../examples/plugins/issue-fix/profiles/banyandb.json):
  BanyanDB, with the behaviour and environment of the former banyandb-fix
  graph, except that the `ocr` check finds the
  [bundled open-code-review](#bundled-open-code-review) first.
- [`profiles/graphloom.json`](../examples/plugins/issue-fix/profiles/graphloom.json):
  this repository. Preparation installs and builds, because the workspaces'
  tests import each other's `dist/`; `--include=dev` keeps a
  `NODE_ENV=production` shell from skipping tsc and vitest. It pins no file:
  `AGENTS.md` and `package.json` change often, and a pinned-file mismatch
  blocks every run until a qualified repair. There is no changelog, so no
  changelog requirement.
- [`profiles/banyandb-ql.json`](../examples/plugins/issue-fix/profiles/banyandb-ql.json):
  the Measure QL relational tickets R01 to R06, [below](#the-measure-ql-profile-and-benchmark-gates).

Since 0.17.0 every shipped profile (banyandb, banyandb-ql, canopy, graphloom)
sets `harnesses.arbiter: "codex"` and `review.arbiter: { "model":
"gpt-6-astra", "effort": "high" }` for [Arbitrate](#arbitrate-designed-for-0170).

The example tasks are
[`examples/issue-fix-banyandb-task.yaml`](../examples/issue-fix-banyandb-task.yaml)
and
[`examples/issue-fix-graphloom-task.yaml`](../examples/issue-fix-graphloom-task.yaml),
with no budgets of their own: the profile's apply. The GraphLoom task uses `repo: .`, the checkout
it lives in. Intake pins the top level of the repository `repo` names, so the
run's worktree and state sit under `graphloom/` and `graphloom-state/` at the
repository root, which Git ignores.

## Bundled open-code-review

Since 0.14.0 the plugin depends on `@alibaba-group/open-code-review` at an
exact version (1.15.7), so operators never install `ocr` themselves. npm
installs the package's native binary from its platform package
(`@alibaba-group/ocr-linux-x64` and so on, optional dependencies with `os` and
`cpu`), so no install step downloads anything. The package's postinstall only
downloads a binary when no platform package is installed, and then skips; an
`npm ci --ignore-scripts` install works the same. The release tree ships the
dependency in its top-level `node_modules`, the platform prune keeps only the
linux-x64 package, and both packages are Apache-2.0 in `THIRD_PARTY_NOTICES`.

Every shipped profile's `ocr` check runs
[`scripts/ocr-path.sh`](../examples/plugins/issue-fix/scripts/ocr-path.sh) from
`$GRAPHLOOM_PLUGIN_ROOT`, which the controller sets to the bundle's root for
every environment check (the SDK's `PLUGIN_ROOT_ENV`). The script prints the
absolute path of the first of these that runs `delegate preview --help`:

1. A path given as its argument: a profile can name its own ocr with
   `exec sh "$r/scripts/ocr-path.sh" /path/to/ocr`.
2. `$GRAPHLOOM_OCR_BIN`, an operator override.
3. The bundled native binary. The script resolves the package from the
   plugin's real directory upward, as Node does. It then resolves the
   platform package from the package's real directory upward. A repair
   candidate links only the declared dependencies, so this is how its check
   still finds the installed tree's platform package. A binary for another host
   does not run, so the next candidate is tried. The binary that the
   postinstall would download is the last candidate.
4. `ocr` on `PATH`.

An explicit path never falls back. When nothing is found, the check fails
with exit code 127 and says that both the bundled copy and `ocr` on `PATH` are
missing. The script uses only shell builtins, so a `PATH` with just `sh` is
enough. The reviewer runs the native binary directly, not open-code-review's
Node launcher. That needs no `node` on `PATH`, which a release does not have,
and the launcher's background update check never runs. The binary sits in the
installed tree, which is read-only, and the reviewer only executes it.
A confined job sees the whole filesystem read-only, so it sees the binary too.
The one exception is a private `/tmp`, which applies only when nothing the job
reads is there. The executors ship in the same tree as the plugin, so a tree
under `/tmp` keeps `/tmp` visible.

## The Measure QL profile and benchmark gates

The Measure QL relational tickets R01 to R06 are tracked in the private
`hanahmily/banyandb-ql-design` and implemented in apache/skywalking-banyandb;
their design documents are the contract the tickets defer to, and their
benchmark rules ("Benchmark rules for every ticket" in `docs/relational-tickets.md`)
are part of every ticket's acceptance. `profiles/banyandb-ql.json` is
`banyandb.json` (same project, runner, build checks, budgets and harnesses; the
environment adds a `docker` check) plus three things that use the
[context documents](#context-documents), the `reference` delivery option and the
[final tier](#the-final-command-tier):

- `issues` names the private repository and its context is the three documents.
- `pullRequest.reference` makes the commit and the pull request say "Implements
  the Measure QL <title>" with no `Fixes` line, no reference to the private
  repository and no `{issue}` in the footer. Because an agent may still write
  the repository's name into a comment or a decision, every reference to the
  issues repository or a context document's repository (`owner/repo#N`,
  `owner/repo:path@ref`, a github.com link) is removed from the commit message
  and the body, and a line that lost one is tidied.
- One `final` command, `bench-gates` (requirement `bench-gates`), runs the
  ticket's benchmark once after review.
- One more prepare output, `bin/buf`: at the base these tickets build on, `make
  check` formats `api/` with `bin/buf`, which only `make generate` installs
  (`api/Makefile` defines `BUF` after `lint-api.mk` reads it, so `format` has no
  rule for it), so a checkout restored from the prepare cache would fail `make
  check` without the binary cached too.

`bench-gates` runs `make bench-ql-report`, a target the ticket's own
implementation adds, in `docker run --rm --cpus=4 --memory=8g --memory-swap=8g`:
a `golang` image matching `go.mod`'s `go` line (or `GRAPHLOOM_BENCH_IMAGE`),
the checkout mounted read-write, the operator's module cache mounted read-only
(`GRAPHLOOM_BENCH_GOMODCACHE`, else the cache a confined job's `file://` proxy
names, else `go env GOMODCACHE`), module downloads and toolchain switching off,
and only the container's `/tmp` for user-level state, so it runs the same under
a graph job and under the confinement of a supervisor job. It expects
`build/bench/ql-report.json` and hands the controller `{ harness, report }` as
its report file. A checkout without the make target fails with a message that
names the target, the report path and the schema, so the implementer can act on it.

The report is `ql-bench-report/v1` (the README gives the full shape): the
environment (toolchain, commit, base commit, seed, CPUs, memory), the effective
budgets, a preflight entry per size, the hard gates, and per case the raw
samples and the paired effects with intervals. The `bench-gates` validator is
the benchmark rules' hard gates and nothing else:

- exact results (`checked` > 0, `mismatches` = 0);
- zero failed timed calls;
- accounted peak memory within its budget;
- zero outstanding owned resources;
- a preflight entry for both 1,024/64 and 16,384/1,024 that fits the budget.

Each is read from counts and bytes, not from a boolean in the report. The report
must also be complete: the frozen environment, the budgets, a case at each size,
exactly five alternated pairs per case, each holding every variant once, and an interval on each effect. The
validator never reads a latency, so no timing can pass or fail it, and the pull
request's `Benchmark` section shows the medians, the effects and the RPC figures
as reported only. A gate or completeness failure is a defect in the change, so
Fix is reentered with the failing gate and its numbers, under the final tier's
rules. The planner's and implementer's guidance carries the schema and the rules
(`BENCH_GUIDANCE` in `src/bench.ts`, the profile's `planning.notes`), citing the
context document.

## Code quality gates

Status: proposed, 2026-10-28, for a later version (moved from 0.17.0, which took [Arbitrate](#arbitrate-designed-for-0170), and from 0.18.0, which took [test-first fixes](#test-first-fixes-of-behavioral-findings-0180)). Not implemented.

The operator's two "ub-mode" rules become hard gates on the code issue-fix's
agents write:

- **Complexity.** Every function the change adds or modifies has cyclomatic
  complexity below 10 and nesting depth at most 3. CRAP is measured too, with
  threshold 30.
- **Mutation.** Mutants of the changed functions that the tests do not kill
  fail the gate.

The metrics, the scope (changed functions only), the counting rules, the
mutation operators and outcomes, the tools and the `graphloom-metrics-v1`
record are defined once in [code quality metrics](design-code-quality-metrics.md),
shared with the pr-review graph. That document lands with PR #227, which
merges before this one. This section covers only what issue-fix does with the
measurements: requirements, jobs, corrections, evidence, delivery and profile
data. The [pr-review graph](design-pr-review-graph.md) reports the same
measurements as facts and never rejects on them.

### Requirements and where they run

All three gates are Fix requirements. They hold before code review, so the
reviewer reads tests that already kill their mutants and functions that are
already small. A gate failing after review would reopen a review round, and
review rounds are what discovery rounds bound.

| Requirement | Validator | Job | Statement (defaults filled in) |
|---|---|---|---|
| `function-complexity` | `function-complexity` v1 | The first candidate job: the cheap job, or the only job of an untiered profile | In the candidate checkout, `gometrics` (Go) or `tsmetrics` (TypeScript) measured every function the change adds or modifies, test files included and generated files excluded. Each has cyclomatic complexity below 10 and nesting depth at most 3, except a [legacy function](#legacy-functions-no-worse) over a limit at the base, whose complexity and nesting are each at most its base value. The measurements recompute from the decision and nesting evidence against the observed files and the base lines. |
| `crap-score` | `crap-score` v1 | The quality job (below) | In the quality job's Docker sandbox, the touched packages' tests ran with coverage (`go test -coverprofile`, or the repository's own `vitest run --coverage` in each touched workspace). Every changed non-test function has CRAP(m) = comp(m)² × (1 − cov(m))³ + comp(m) of at most 30, or, for a legacy function, at most its CRAP measured at the base, recomputed from the coverage reports. |
| `mutants-killed` | `mutants-killed` v1 | The quality job | In the quality job's Docker sandbox, `gomutate` or `tsmutate` applied the shared mutation operators to every changed non-test function within the profile's mutant caps and ran the touched packages' tests against each mutant. No mutant survived, except a legacy function's mutant whose id also survived at the base, or a mutant the decision record claims equivalent and an independent verifier confirmed with quotes that match the change. |

A requirement exists only when its gate is enabled in the profile (below), as
`final-checks` exists only with `final` commands. Adding one changes the
definition, which is pinned at intake. A running run therefore cannot adopt the
gates with `resume --update-plugin`; new runs get them
([core design §5](design-typescript-core.md#5-requirements-validators-and-acceptance-gates):
a new requirement needs a new run).

The commands are the graph's own, like `changes-diff`, not profile `commands`
entries. The plugin builds their argv from the profile's `quality` field and
the regression runner's language: `go-test` means Go and `vitest` means
TypeScript. The order of a candidate's checks becomes:

1. **The cheap job**, or the only job of an untiered profile. GREEN, the cheap
   commands, then `quality-diff` (`git diff -w --ignore-blank-lines
   --unified=0 HEAD~1 HEAD`, reduced to `+++` and `@@` lines),
   `quality-metrics` and `quality-base-lines`. `quality-metrics` measures
   complexity and nesting on the head and the base trees; it only parses, so
   it takes seconds. `quality-base-lines` is described under
   [legacy functions](#legacy-functions-no-worse). A complexity failure is a
   cheap-tier failure. RED, the full tier and the quality job are not paid
   for, as for any cheap failure today.
2. **RED, then the full job**, unchanged.
3. **The base quality job**, only when the change modifies a legacy function
   whose base CRAP and mutation results the run does not have yet
   ([below](#legacy-functions-no-worse)). It runs once per run in practice,
   since the base never changes.
4. **The quality job.** One read-only `command` job in a prepared checkout of
   the candidate, running `quality-tested` in the
   [Docker sandbox](#tools-per-profile-and-confinement). It runs coverage
   first, which also gives the baseline test duration, then mutation. The
   graph dispatches it only when every other Fix requirement passed on the
   same digest. Mutation never runs against failing tests, and it never runs
   twice on one digest except after a resume, as for every check.
5. **The equivalence verification**, when the decision record claims
   equivalent mutants ([below](#equivalent-mutants)).
6. The [acceptance coverage](#acceptance-coverage) check, then Fix is
   validated.

Before the quality job, the graph observes the changed source files on the
digest, so validators can check cited lines against real bytes. It uses the
same `observe` the changelog and acceptance checks use; the files do not change
until the next candidate. More than 60 files or 4 MiB is a stop with reason
"incompatible task", naming the limit. A change that big is not one issue.

### Changed functions

The rules are the shared document's
[§1](design-code-quality-metrics.md#1-scope-changed-functions-only): added or
modified functions; closures as their own functions; generated files never
measured; test files measured for complexity and nesting only. `-w
--ignore-blank-lines` keeps a reformatted legacy function out of scope. A
function is modified only when a non-whitespace line of it changed. A
modified function that was already over a limit at the base must not get
worse ([legacy functions](#legacy-functions-no-worse)).

Each tool reads the hunks and the head files and writes one record per changed
function. It also writes a `functions` index, `[name, startLine, endLine]` for
every function in every changed file, so the validator can check that the
scope is complete: every changed line inside an indexed range belongs to a
record, and every indexed range starts on a line that declares a function in
the observed bytes. Profile `quality.generated` globs are added to the shared
`// Code generated … DO NOT EDIT.` rule; for BanyanDB, `**/*.pb.go`,
`**/*.pb.*.go` and `**/mocks/**`.

### Legacy functions: no worse

A **legacy function** is a modified function that exists at the base, matched
by its qualified name, and is over the complexity or nesting limit there. It
must not get worse. Every other changed function gets the strict limits: new
functions, and modified functions that were within both limits at the base.
For a legacy function:

- complexity at most its base complexity, and nesting at most its base
  nesting;
- CRAP at most its base CRAP;
- no new survivor: every mutant that survives at the head has an id that also
  survived at the base. Ids leave lines out ([below](#mutation-time-budget)),
  so an unchanged expression keeps its id. A head survivor whose id was
  `not-run` or absent at the base counts as new.

Its base and head values are reported side by side, in the correction and in
the pull request.

**Base complexity and nesting** come from the cheap job. `quality-metrics`
also parses each changed file's base version (`git show HEAD~1:<path>` inside
the checkout, whose parent commit is the base) and writes base records for the
changed functions that exist there. It only parses, so it costs nothing worth
capping. `quality-base-lines` is a graph-owned `git show` with fixed argv. It
writes the base lines of every legacy function, each function's line range
from its base record, to `GRAPHLOOM_REPORT_FILE`, at most 60,000 bytes. The
validator recomputes base complexity and nesting against these bytes, as it
does the head's against the observed files. A tool's base numbers are never
taken on trust.

**Base CRAP and mutation** are measured only for legacy functions.

- *Why only those.* A function within complexity 10 and nesting 3 can be
  covered and have its mutants killed at bounded cost, so it gets the strict
  CRAP and mutation rules even when its base was untested. The functions
  where a strict rule could force a large refactor are the complex ones.
- *How.* They need the base's own tests run against the base code, so the
  base quality job runs `quality-tested` in a prepared checkout of the base,
  `{ from: "base", paths: [] }`. It uses the same Docker sandbox, tools, seed
  and caps as the quality job, scoped to the legacy functions by their base
  line ranges. Today a base checkout needs at least one path; the generic
  change in Phase 2 lets an empty list mean the prepared base itself.
- *Reuse.* The base never changes within a run, so a function's base result is
  measured once and read back from evidence, history included, for every later
  candidate. A later candidate that modifies another legacy function dispatches
  the job again for that function only.
- *Cost cap.* At most `quality.legacy.maxFunctions` legacy functions (default
  5) are measured at the base per run, within one `mutation.timeBudgetMs`. A
  change that modifies more is a stop with reason "incompatible task", naming
  the functions and the cap; touching that much legacy code is not one issue.
  `not-run` base mutants are not survivors, so they can only make the head
  stricter.

### Tools, per profile, and confinement

| Profile | Complexity, nesting (cheap job) | Coverage (quality jobs) | Mutation (quality jobs) | Sandbox image |
|---|---|---|---|---|
| `banyandb` | `gometrics` | `go test -coverprofile -covermode=set -coverpkg=<touched> <touched>` | `gomutate` (`go test -overlay`) | `golang@sha256:…` matching `go.mod` |
| `banyandb-ql` | same | same | same | same |
| `canopy` | `tsmetrics` | `vitest run --coverage` with `@vitest/coverage-v8` in each touched workspace (`web`, `server`); **off** until canopy declares the provider upstream (below) | `tsmutate` with the workspace's vitest; **off** with coverage | `node@sha256:…` matching `canopy/package.json` `engines.node` |
| `graphloom` | `tsmetrics` | `vitest run --coverage` with `@vitest/coverage-v8` in each touched workspace; **on** from the GraphLoom release that adds the provider (below) | `tsmutate` with the workspace's vitest; **on** with coverage | `node@sha256:…`, Node 22 |

**Static measurement** (`quality-metrics`) only parses and runs no repository
code. It stays in the cheap job, under that job's confinement, on every
profile.

**The quality job and the base quality job run in Docker on every profile.**
They use the generic `docker` confinement kind
(`JobSpec.confinement: { kind: "docker", … }`) that the pr-review design adds
to the runner
([pr-review §12.2](design-pr-review-graph.md#122-confinement),
[§15](design-pr-review-graph.md#15-generic-platform-changes)). That design
defines the sandbox and this one does not repeat it: no network, CPU, memory
and process limits, a read-only root, a tmpfs `/tmp`, the operator's
uid/gid, all capabilities dropped, `no-new-privileges`, an image pinned by
digest and run with `--pull never`. Only the checkout and a per-run build
cache are writable. The module and npm caches are read-only, with
`GOFLAGS=-mod=readonly`. The plugin's tools are mounted read-only from the
installed tree: `gometrics` and `gomutate` are stdlib-only, so `go run` builds
them offline into the build cache, and `tsmetrics` and `tsmutate` run on the
container's `node` with the `typescript` package GraphLoom ships as a CLI
dependency, mounted read-only with them. Vitest and its coverage provider are
the repository's own, installed offline from the read-only npm cache like its
other dependencies.

- **Limits are profile data:** `quality.sandbox`
  `{ image, cpus, memory, pids, tmp }`. The image is pinned by digest. The
  defaults are banyandb-ql's `bench-gates` limits: 4 CPUs, 8 GiB memory and
  8 GiB memory-swap (no extra swap), plus pr-review's 512 processes and 1 GiB
  `/tmp`. The wall clock is the job's own (below).
- **banyandb-ql's `bench-gates` wrapper** moves onto the same confinement kind
  in Phase 2, with its image and limits as data, so the profile keeps one
  Docker setup.
- **Readiness.** When a quality gate is enabled, the profile gets a
  `quality-sandbox` environment check. It needs the `docker` CLI, a daemon
  reachable by the operator's user, and the profile's image present locally by
  digest. A missing image is pulled there, by digest, before any job runs,
  and never during the run. `graphloom check` and `graphloom doctor --task`
  report each of the three, as for pr-review.
- **No unconfined fallback.** When Docker is missing, the daemon is
  unreachable, the image is absent, or the container cannot start, the quality
  job's report says `not run` with the reason. `crap-score` and
  `mutants-killed` are then **inconclusive**, and the supervisor gets the
  reason; a resume after the operator fixes Docker runs the job again.
  Coverage and mutation never run outside the sandbox. `function-complexity`
  is unaffected.

Go uses the plugin's own `gometrics` and `gomutate` rather than gocyclo with
gremlins or go-mutesting, as the shared
[§3](design-code-quality-metrics.md#3-tools) decides. For issue-fix two more
reasons settle it:

- gremlins has no boolean literal flip, which the rule names, and it brings
  operators the rule does not name;
- go-mutesting rewrites the source file in place, which an interrupted run
  leaves dirty, so the clean-run rule fails. Its MD5 blacklist also changes
  with any edit to the file, so no equivalent-mutant claim could outlive the
  next correction.

`gomutate` gives each mutant a stable id (below) and never writes the
checkout.

TypeScript uses `tsmetrics` and `tsmutate`, the plugin's own tools on the
TypeScript compiler API, and the repository's own vitest coverage, as the
shared [§3](design-code-quality-metrics.md#3-tools) decides. No mutation
framework or coverage wrapper is bundled, and adding one needs the operator's
approval. `tsmutate` never writes the checkout: each mutant is served to the
workspace's vitest by a Vite `load` hook from a generated config under the
job's temporary directory
([§3.1](design-code-quality-metrics.md#31-tsmutate)), and coverage reports and
vitest's cache are written there too.

**The coverage provider is the repository's, never installed by GraphLoom.**
Coverage uses `@vitest/coverage-v8`, the one approved third-party metrics
tool ([metrics §3](design-code-quality-metrics.md#3-tools)), from the
repository's own dependencies at the repository's vitest major version.
GraphLoom never installs it into a target repository, at run time or
otherwise. Where it is missing, coverage is `not run (no vitest coverage
provider in the repository)`, and the two gates cannot pass, so a profile
whose repository lacks it ships them off:

- **`graphloom`.** GraphLoom's implementation adds `@vitest/coverage-v8` as a
  root `devDependency` at the version matching its vitest (^3) (Phase 1). The
  `graphloom` profile turns `crap` and `mutation` on in the same release, so
  they are on from the release that adds the provider.
- **`canopy`.** Canopy's `web` and `server` workspaces use vitest ^5.0.0 and
  declare no provider. Adding one is an upstream change to
  apache/skywalking-banyandb that GraphLoom does not make on its own:
  `@vitest/coverage-v8` at the version matching vitest 5 as a
  `devDependency` in `canopy/web/package.json` and
  `canopy/server/package.json`, with the updated lockfile. The operator may
  file it as a follow-up. Until it lands, the `canopy` profile ships with
  `crap.enabled: false` and `mutation.enabled: false`, the reason `no vitest
  coverage provider in the repository`, and `function-complexity` on; the
  pull request's Quality section states both gates as "not gated" with that
  reason. Enabling them after it lands is a profile change, and new runs get
  them.

When a `vitest` profile enables `crap`, the `quality-tools` check (below)
fails unless `@vitest/coverage-v8` resolves from every workspace the profile
tests at that workspace's vitest major version, so `graphloom check` reports
a missing or mismatched provider before the run rather than as an
inconclusive gate during it.

A run that changes a checkout file fails the clean-run rule like any check. A
second environment check, `quality-tools`, resolves the plugin's tools and
the shipped `typescript` the way `scripts/ocr-path.sh` resolves ocr, and, for
a `vitest` profile with `crap` enabled, the repository's
`@vitest/coverage-v8`.
It exists only when a gate is enabled.

Every tool's version is recorded in the report: the plugin's tools carry the
plugin version, and the report adds `go`, `node`, `typescript`, and the
repository's vitest and `@vitest/coverage-v8`. The validators fail a report whose
plugin tool or `typescript` version differs from the installed plugin's, so a
host tool cannot silently change a gate. The repository's vitest and provider
are recorded, not pinned by the plugin, since the repository pins them; a
provider whose major differs from vitest's fails the report.

### Mutation time budget

Mutants are capped and sampled deterministically, so the same candidate gets
the same mutants on every run, and a correction is checked against the
mutants it was asked to kill:

- **Identity.** A mutant's id is `M` plus the first 8 hex characters of
  SHA-256 over `path`, `function`, `operator`, `original`, `mutated` and the
  occurrence index of that `original` within the function. Lines are not part
  of it, so an edit elsewhere keeps the id.
- **Size.** The shared operators
  ([§2.5](design-code-quality-metrics.md#25-mutation-testing)) are only
  relational inversions and boolean literal flips. Each relational operator or boolean literal
  in a changed function yields exactly one mutant. A function below
  complexity 10 rarely has more than a dozen.
- **Per function.** At most `mutation.maxPerFunction` mutants (default 20).
- **Per change.** At most `mutation.maxMutants` (default 120). That fits the
  default time budget at the shared document's estimate of 10 to 40 seconds a
  mutant. When the changed functions generate more, each function gets an
  equal share, at least 5.
- **Sampling.** Within a function's cap, mutants are taken round-robin over
  the operator families, so every family is tried. Within a family they are
  taken in order of SHA-256(`seed` + id), with `mutation.seed` defaulting to
  `issue-fix`. The report states `generated`, `selected` and `sampled: true`
  per function.
- **Clock.** Each mutant gets three times the baseline test duration, at
  least 30 s; a timeout counts as killed (shared §2.5). The whole job has
  `mutation.timeBudgetMs` (default 30 min). The tool stops
  starting mutants at 90% of it and records the rest as `not-run`.

`not-run` mutants make `mutants-killed` **inconclusive**, not failed. Slow
tests or a large change are not a defect the implementer can be told to fix
the way a survivor is. The supervisor gets the counts and decides: stop with
the blocker, or reenter with guidance to narrow the change. The command's job
wall clock is the time budget plus 10 minutes. A job that times out is
inconclusive the same way.

### Evidence and recomputation

`quality-metrics` and `quality-tested` write `graphloom-metrics-v1` (shared
[§5](design-code-quality-metrics.md#5-records-and-recomputation)) plus the
`functions` index and the tool versions to `GRAPHLOOM_REPORT_FILE`. The
report is at most 60,000 bytes, since the run keeps 64 KiB. A mutant that was
killed is counted, not listed; survivors, timeouts and not-run mutants are
listed by id. A report too large fails the command with a message naming the
size.

Validators judge the report only after recomputing it, and never correct it:

- **`function-complexity`.**
  - The shared §5 checks for complexity and nesting: the head records against
    the observed bytes, the base records against `quality-base-lines`.
  - The scope check against `quality-diff`'s hunks and the `functions` index.
  - The thresholds: a function whose recomputed base complexity is 10 or more,
    or whose base nesting is over 3, is legacy and is held to its base values.
    Every other function gets the strict limits.
- **`crap-score`.**
  - Coverage follows from the covered and total counts. The validator computes
    CRAP itself, and a report's `crap` field that differs beyond rounding
    fails it.
  - A legacy function is compared with its base CRAP, recomputed the same way
    from the base quality job's report. A legacy function with no base
    measurement in evidence is inconclusive, not strict: the graph dispatches
    the base job first, so that means a job is missing.
  - A coverage of `unknown`, or a report that says `not run`, is not a pass.
    Issue-fix always executes the change's tests, so either means the run went
    wrong.
- **`mutants-killed`.**
  - Survivors and `not-run` are counted from the listed mutants.
  - Each survivor's `original` must sit on its line in the observed bytes, and
    its `mutated` must differ by one operator of its family.
  - A changed non-test function with no selected mutant needs `generated: 0`,
    and the validator checks that the function's observed lines hold no
    operator of any family.
  - A legacy function's head survivors are allowed only when their ids are
    listed as survivors in its base report.

No validator reads the implementer's decision record for a number. The
implementer may run the same tools as `implementation.selfCheck` (the shipped
profiles add them when a gate is enabled), but its reported `selfChecks` are
advice to itself, as today.

### Failures go back as corrections

A gate failure is a normal Fix correction, built by `correctionFeedback` like
any other failing requirement. It needs no special tool or job. The assignment
names every offending function with its measurements and the rule. For
complexity it also names the decision and nesting lines, and asks for a
refactor into small, intention-revealing, cohesive functions, pure where
possible, that keeps behaviour and the tests green:

```text
function-complexity: 2 changed functions exceed the limits.
- pkg/query/plan.go schema.newPlanStep (lines 140-188, new): complexity 11 (limit: below 10),
  nesting 4 (limit: 3; for at 152 > if at 157 > switch at 160 > if at 163).
  Split it into small, intention-revealing functions (pure where possible) so
  each is below 10 and nests at most 3; keep the behaviour.
- pkg/query/plan.go schema.(*Planner).Build (lines 40-131, legacy: over the limits at the base):
  complexity 16, base 14 (limit: no worse than the base, 14); nesting 4, base 4 (limit: 4).
  The change added the decisions at 77 (if) and 77 (&&). Keep it at or below its base values,
  for example by moving the new logic into a small function of its own.
mutants-killed: 1 mutant survived.
- M3fa29c01 pkg/query/plan.go:88 schema.clampLimit, relational: `n > max` -> `n <= max`.
  The tests do not fail when it is mutated. Strengthen the assertions
  (for example a case above max and one at or below it), or claim it
  equivalent with a reason.
```

The loop has three bounds:

- **Graph corrections.** The graph sends a gate failure back itself only
  within the existing `MAX_FIX_CORRECTIONS` per Fix attempt, and only while the
  run's corrections budget allows. After that the supervisor decides, as it
  does for every Fix failure.
- **Convergence.** A second or later quality correction is sent only when the
  failure shrank. The previous quality failure on an earlier digest, read from
  evidence, must have more of one of these, with none of them grown: offending
  functions, total excess over the limits, survivors. A refactor that moves the
  complexity around without reducing it goes to the supervisor with both
  measurements, not to another round.
- **Run cap.** `quality.maxCorrections` (default 3) caps quality corrections
  across the run: implementer runs whose feedback carried a quality failure,
  counted from evidence, so a resume or a supervisor reentry cannot reset it.
  At the cap, the supervisor gets a summary such as "quality round 3 of 3:
  schema.newPlanStep complexity 10 (was 12, then 11)". It may reenter,
  charged to corrections as always, or stop with that blocker.

Cost per candidate that reaches it: one quality job and one observation, plus
one verifier job when equivalence is claimed. A run that modifies a legacy
function adds one base quality job, usually once per run. Agent invocations are
unchanged, apart from the corrections themselves. Active time grows by up to
the mutation time budget per candidate. The profiles' `budgets` stay as they
are until a rehearsal and a live run measure them (Phase 4).

### Equivalent mutants

A survivor is never dropped automatically (shared §2.5). The implementer may
claim one equivalent in its decision record, an additive field of
`decision-record-v2` like `coverage`:

```json
"equivalentMutants": [
  { "id": "M7c41e0b2", "reason": "presize only sets the map's initial capacity; lookups return the same values either way.",
    "quotes": [{ "path": "pkg/query/index.go", "line": 31, "text": "if presize { m = make(map[string]int, len(entries)) }" }] }
]
```

- **Bounded.** At most `mutation.maxEquivalent` claims per change (default 3),
  and at most one per function. A record over either bound fails
  `decisions-recorded`, naming the bound.
- **Verified.** For each claim on a survivor of the current digest, the graph
  dispatches one read-only verification job on the verifier harness, the
  family that confirms review findings. The job has a strict
  `mutant-equivalence-v1` result: `equivalent` with at most three quotes of
  candidate lines that make the mutation unobservable; `distinguishable` with
  an input or call that would kill it; or `uncertain`. The quotes are matched
  against the change like a [refutation's](#verifying-findings).
- **Effect.** Only `equivalent` with matching quotes exempts the mutant. A
  `distinguishable` verdict goes back to the implementer with the verifier's
  input, as a normal quality correction. `uncertain`, no verdict, or quotes
  that do not match leave the mutant surviving, and the convergence rule and
  run cap above apply. The claim binds to the mutant id and the digest: a new
  candidate whose survivor keeps its id needs a new verification only when a
  quoted line no longer matches.
- **Visible.** The code reviewer gets the exempted mutants with their reasons
  and may raise one as a finding. The pull request lists them.

### Review, the final tier and bench gates

- **Code review** gets the quality summary of its candidate in its assignment:
  the measured functions with their values, and the exempted mutants. It is
  told the gates already hold, so it does not re-raise complexity or test
  strength the gates measure. Any other defect is a finding as before. A
  review reentry produces a new candidate, which runs every gate again.
- **The final tier and `bench-gates`** are unchanged. A final failure reenters
  Fix, and the corrected candidate passes the quality gates before review and
  the benchmark run again. A performance fix that makes a function too complex
  is therefore caught before the hour-long benchmark is paid for again. Quality
  corrections do not count toward `review.maxReentries`, which counts
  implementer runs after the first review pass. A quality correction inside
  such a reentry is one of those runs, and the review cap still bounds the
  whole loop.

### The pull request's Quality section

The pull request body gets a short `## Quality` section after the test plan,
built from the reports of the delivered digest only:

```markdown
## Quality

7 changed functions measured (gometrics, gomutate; complexity below 10, nesting at most 3, CRAP at most 30;
legacy functions no worse than the base).
- New and within-limit functions: max complexity 6 (`schema.newPlanStep`), max nesting 2, max CRAP 7.4.
- Inherited, no worse: `schema.(*Planner).Build` complexity 14 → 13, nesting 4 → 4, CRAP 41.2 → 33.0,
  surviving mutants 3 at the base, 2 now, none new.
- Mutation: 58 mutants, 53 killed, 2 timed out, 2 inherited survivors, 1 equivalent (verified), 0 new survivors.
- Equivalent: M7c41e0b2 `newIndex(entries, true)` -> `newIndex(entries, false)` in `schema.buildIndex`: the flag only presizes the map.
```

Inherited functions are marked as such, with their base and head values. A
gate disabled in the profile is stated as "not gated", with the reason when
the profile gives one (the canopy profile's CRAP and mutation gates: no
vitest coverage provider in the repository). The
section never shows a number the validators did not recompute.

### Profile switches

An optional `quality` field; absent means no gates and the definition of
0.17.0:

```json
"quality": {
  "generated": ["**/*.pb.go", "**/*.pb.*.go", "**/mocks/**"],
  "complexity": { "enabled": true, "below": 10, "maxNesting": 3 },
  "crap": { "enabled": true, "max": 30 },
  "mutation": { "enabled": true, "maxPerFunction": 20, "maxMutants": 120, "timeBudgetMs": 1800000,
                "maxEquivalent": 3, "seed": "issue-fix" },
  "legacy": { "maxFunctions": 5 },
  "sandbox": { "image": "golang:1.25@sha256:…", "cpus": 4, "memory": "8g", "memorySwap": "8g",
               "pids": 512, "tmp": "1g" },
  "maxCorrections": 3
}
```

`parseProfile` accepts thresholds only at or below the shared rules
(`below` ≤ 10, `maxNesting` ≤ 3, `max` ≤ 30); a profile may tighten them,
never loosen them. A gate may be disabled; its requirement then does not
exist. `mutation.enabled` needs `crap.enabled`, because mutation needs the
coverage run. `sandbox.image` must carry a digest; `parseProfile` refuses a
tag alone. All four shipped profiles enable `complexity` with the defaults
and their own image. `banyandb`, `banyandb-ql` and `graphloom` also enable
`crap` and `mutation` (`graphloom` from the release that adds
`@vitest/coverage-v8`); `canopy` disables them until canopy declares the
provider upstream ([tools](#tools-per-profile-and-confinement)).

### Rehearsal scenarios

These are added to each profile's rehearsal, hand-written like
`bench-gate-fails`, with real tool runs under `--commands run`. A profile
gets only the scenarios its enabled gates exercise: while canopy's CRAP and
mutation gates are off, the `canopy` rehearsal gets
`complex-function-refactored`, the complexity half of `legacy-no-worse`,
and one scenario whose Quality section states the two gates as "not gated"
with the reason.

- **`complex-function-refactored`.** The first implementer pass writes a
  function of complexity 12 and nesting 4. The cheap job fails
  `function-complexity`; RED and the full tier do not run. The correction
  names the function, its decision lines and its nesting path. The second pass
  splits it, and the run reaches delivery with a Quality section. There is no
  supervisor episode.
- **`surviving-mutant-fixed`.** The first pass's test calls a function with
  an `n > max` guard but asserts only a result that does not depend on the
  guard. The quality job reports the `n > max` → `n <= max` survivor by id,
  and the correction quotes it. The second pass adds assertions on both sides
  of the guard, and the same id is now killed.
- **`equivalent-mutant-justified`.** The first pass leaves a `true` → `false`
  survivor on a flag that only presizes a map, and claims it equivalent with
  a quote.
  The scripted verifier returns `equivalent` with matching quotes, the mutant
  is exempt, and the pull request lists it. A variant whose verifier returns
  `distinguishable` sends one correction and then passes.
- **`legacy-no-worse`.** The fixture's base has a function of complexity 12,
  with one surviving mutant at the base. The first pass adds a branch to it
  (complexity 13). The cheap job fails `function-complexity` with "no worse
  than the base, 12", and the base quality job does not run yet. The second
  pass moves the new branch into a small new function, which gets the strict
  limits. The base quality job then runs once, and the quality job finds the
  legacy function's one survivor among its base survivors. The run reaches
  delivery with the function marked inherited (complexity 12 → 12) in the
  Quality section, and the base job is not run again for the review round
  that follows.

### Phases and verification

1. **Tools.**
   - `gometrics` and `gomutate`: stdlib Go, under `tools/` in the plugin.
   - `tsmetrics` and `tsmutate`: Node scripts on the shipped `typescript`,
     under `tools/` in the plugin.
   - The vitest coverage step: `@vitest/coverage-v8` resolution and its
     major-version match, the reporter, include and cache flags, and
     statement attribution from `coverage-final.json`.
   - `@vitest/coverage-v8` added to GraphLoom's root `devDependencies` at the
     version matching its vitest (^3), with the lockfile, and the `graphloom`
     profile's `crap` and `mutation` gates turned on in the same release.

   The shared document's fixtures apply to both mutators: gocyclo agreement
   on a corpus, recomputation, the overlay leaving the checkout unchanged
   (a clean worktree status and no file under the checkout modified,
   `node_modules` included), stable ids across unrelated edits (including
   between a base and a head), and the deterministic sample. `tsmutate` has
   one fixture per inversion (`<`/`>=`, `>`/`<=`, `==`/`!=`, `===`/`!==`,
   `true`/`false`, each direction), and every fixture fails if any mutant
   outside that set appears; literal types are never mutated; a module
   imported through two different specifiers is mutated for both. Coverage
   fixtures: statements attributed by line range from a checked-in
   `coverage-final.json` from `@vitest/coverage-v8`, with a nested
   literal's statements excluded; an unloaded changed file reported at zero;
   a workspace without the provider reported `not run (no vitest coverage
   provider in the repository)` and one with a mismatched major reported
   `not run` with both versions, in both cases with no vitest started.

   Two real-repository verifications:
   - one GraphLoom workspace (vitest ^3, with the provider added above):
     coverage attributed from `coverage-final.json`, then `tsmutate` at the
     covered sites kills one mutant and reports one survivor, and the
     checkout is unchanged;
   - one real canopy test (`web` or `server`, vitest ^5), with nothing added
     to canopy: coverage reports `not run (no vitest coverage provider in the
     repository)`, and `tsmutate` given that test's sites as covered (a
     test-only input in place of a coverage report) kills one mutant and
     reports one survivor with the checkout unchanged, so the vitest 5 path
     is proven before the upstream provider lands.
2. **Sandbox and gates.**
   - The generic `docker` confinement kind
     ([pr-review §15](design-pr-review-graph.md#15-generic-platform-changes)),
     shared with pr-review; whichever design lands first builds it.
   - An empty `paths` list for a `{ from: "base" }` checkout, meaning the
     prepared base. This is generic, in `packages/controller/src/inadmissible.ts`
     and the checkout code.
   - The `quality-sandbox` and `quality-tools` environment checks, with the
     `check` and `doctor --task` reports, and banyandb-ql's `bench-gates` moved
     onto the confinement kind.
   - The profile `quality` field, the three requirements and validators, the
     graph-owned commands, the observation step, the base quality job and its
     reuse and cap, the quality job's ordering, feedback, convergence and the
     run cap.

   Qualification cases for each validator:
   - passes;
   - over a limit, by one;
   - a legacy function no worse (passes) and one worse by one (fails);
   - a legacy function without its base measurement (inconclusive);
   - a head survivor whose id is not among the base survivors;
   - a report that does not recompute (complexity not 1 + decisions, a
     decision line without its keyword in the head or base lines, a survivor's
     text absent);
   - an incomplete function set;
   - foreign tool versions;
   - `not-run`, and a `not run` sandbox (both inconclusive);
   - an exempted mutant with stale quotes.

   Graph tests:
   - complexity fails in the cheap job and skips RED and the full tier;
   - the base job runs once and is reused across candidates and a resume;
   - more legacy functions than the cap stop the run;
   - the quality job waits for the other requirements;
   - Docker unavailable goes to the supervisor and never runs unconfined;
   - a non-shrinking correction goes to the supervisor;
   - the run cap counts across a resume.
3. **Equivalence and delivery.** `equivalentMutants`, its bounds, the
   `mutant-equivalence-v1` job, the reviewer's summary and the Quality
   section with inherited functions marked.
4. **Rehearse and measure.** The four scenarios on banyandb-ql and graphloom
   (L1), then one live run per language. Record the quality jobs' time and
   the correction count, and set each profile's `budgets` and `timeBudgetMs`
   from them, in [budgets](budgets.md).

## Looping (listing built in 0.19.0; Triage built in 0.20.0)

Built: the profile `loop` section, the `loopCandidates` hook (`src/loop.ts`), the
`assignee` input of `list-issues`, the `list-issue-timeline` read, and the Triage
step ([loop design, section 15](design-loop.md#15-open-items)). `loop add` works for
issue-fix: the task repository is the loop file's `repo`, else the runner config's
`repositories` entry for the profile's top-level `project` (`apache/skywalking-banyandb`),
else the loop file's directory when that is a git repository
([loop design, section 6](design-loop.md#6-definition-file)).

A [loop](design-loop.md) starts issue-fix runs on a schedule. The loop knows
nothing about issues; everything below belongs to issue-fix and its profile.

**Profile `loop` section.** Optional; a profile without it cannot be looped.
It selects which issues the bundle's `loopCandidates` hook lists:

```jsonc
"loop": {
  "assignee": "hanahmily",                 // required: the loop runs only for this login
  "state": "open",                         // default open
  "labels": { "any": [], "none": ["wontfix", "needs-design"] },
  "since": "2026-11-01",                   // optional: ignore older issues
  "skipBlocked": true,                     // optional (0.27.0), default off: skip an issue an open issue blocks
  "skipUmbrellas": true,                   // optional (0.27.0), default off: skip an issue with sub-issues
  "milestones": "in-order",                // optional (0.27.0), default off: earliest open milestone first, strictly
  "maxAwaitingReview": 2                   // optional (0.39.0), default off: start nothing while 2 delivered pull requests await review
}
```

The issue repository is the profile's existing `issues` (owner and repo). The
loop passes nothing else. The section is validated with the rest of the profile
(`check`), and `loop add` refuses a profile with no `loop`.

**Listing.** `loopCandidates({ profile })` returns candidate issues as
`{ key: "github:<owner>/<repo>#<n>", taskArgs }`. The hook is pure, so the CLI
performs its GitHub reads through the read executors under the runner config's
read token, under the [hook protocol](design-loop.md#14-the-loopcandidates-hook-protocol)
(multi-round, read-effect executors the manifest lists). Gaps in
`graphloom.github` today (`executors/github/src/executors.ts`): `list-issues`
filters by `state` and `labels` only, with no `assignee`, and GitHub's issue
list includes pull requests. So v1 adds an `assignee` input to `list-issues`
(additive, read-only; a login, `none` or `*`) and drops items that are pull requests
(the executor already excludes them and counts them in `excludedPullRequests`; the hook
drops any that remain). The hook is stateless and sees only the previous round's reads,
so it reads page 1, and for a longer listing re-reads pages 1 to 8 in one wide round
(four reads of two pages), and refuses a listing of more than 800 issues and pull requests (pull requests count;
only a single `labels.any` label or fewer assigned issues narrows it, not `since`)
instead of cutting it. A reply is at most 500 candidates, the oldest; the engine skips
keys it already started.

**Selection rules (0.27.0).** Three optional settings of the `loop` section,
each off unless set, so a profile without them selects exactly as before (and
makes no further read). A candidate must pass every rule that is on, after the
listing's own filters (assignee, state, labels, `since`), which still drop an
issue silently; an issue a rule holds back is returned in the reply's `skipped`
list with its reason ([loop design §14.2](design-loop.md#142-shapes)), which
the loop records as a skip decision, so `loop decisions`, the tick file and
`loop status` show it:

- `skipBlocked: true` skips an issue that has any **open** "blocked by" issue
  (GitHub's issue dependencies); a closed blocker does not count. The reason
  names the open blockers, `blocked by #20 (open)` (another repository's as
  `owner/repo#N`, five at most, then `and N more`). Once its blockers close it
  is a candidate again on the next tick, with nothing to unpark. GitHub lists
  20 blockers per issue with their total; an issue with more blockers than
  that and none of the listed ones open is skipped too (`blocked by: N
  blockers, only 20 read (none of them open)`), since the rest were not seen.
- `skipUmbrellas: true` skips an issue that has sub-issues, any number,
  `umbrella: 15 sub-issues`. Its sub-issues are candidates in their own right
  (they pass the same filters and rules).
- `milestones: "in-order"` orders the repository's milestones, open and
  closed, by due date ascending, then by milestone number, a milestone with no
  due date after every dated one. Only the earliest that still has **any** open
  issue, whatever its labels, assignee or eligibility, may supply candidates:
  the rule is strict, so a milestone waits until every issue of the one before
  it is closed. A candidate from a later milestone is skipped, `milestone M2
  waits for M1 (open: #5, #7 and 3 more)` (the five oldest open issues of the
  earliest milestone, then how many more). Within the active milestone the
  order is the listing's, oldest first. An issue with no milestone comes after
  all milestones: it is a candidate only when no milestone has an open issue,
  else `no milestone: waits for M1 (open: ...)`. A closed milestone that still
  holds an open issue counts, as the rule names any milestone with an open
  issue; close or move that issue to release the next one.

**Review backlog (0.39.0).** `loop.maxAwaitingReview` (a whole number, 0 or more;
absent means no limit, the behaviour before) stops the loop from starting new
issues while the human's review queue is full: the maintainer's review time is
the scarce resource, and a queue that is fed faster than it is drained only
grows. Before choosing candidates the hook reads the **delivery repository's**
open pull requests (`graphloom.github/list-pulls`, `state: open`, the profile's
`project` repository, the same repository Triage searches for the delivered
branch; at most 300 open pull requests are read) and counts those that

- are open and not merged, and **not a draft** (a draft is not yet waiting for a reviewer),
- are authored by `loop.assignee` (compared without case): the account the loop delivers as; no separate author setting exists, and a loop whose delivered pull requests are opened by another account needs the review side of it configured elsewhere, and
- close an issue of the profile's issue repository (`issues`) with a GitHub closing keyword in the title or body (`Fixes apache/skywalking#14111`; the executor's `closes` list, the same reading Triage uses for a cross-referencing pull request). A pull request that only mentions an issue, or closes another repository's, does not count.

When the count reaches the limit the tick starts nothing and every issue that
passed the listing's filters is returned in `skipped` with one reason, shown by
`loop tick --dry-run`, `loop decisions` and `loop status`:
`review backlog: 2 delivered pull requests await review (#1577, #1592), limit 2`
(five pull requests are named, then `and N more`). The rule holds before the
selection rules' further reads. A limit of 0 holds the loop without any read. The
rule fails closed: a failed or malformed read, a pull request of the assignee
with no `closes` (an executor-github older than 0.14.0, which added `closes` to
`list-pulls`; update the executors), or a listing cut short while the count is
still under the limit blocks the tick with the reason; the limit is never
ignored. The loop resumes by itself once reviews, merges or closes bring the
count under the limit. The read adds `graphloom.github/list-pulls` to the
manifest's `loop.reads` (a loop over 0.38 needs `loop add --replace`), runs only
when the setting is on, and uses the loop's existing read token. It is asked in
the same round as the issue listing, again in the wide round when the listing
spans pages, and so adds no round.

Reads. With any rule on, the round that has the complete listing reads
`graphloom.github/list-issue-relations` for the listed issues that pass the
filters, in reads of 100 issues (one GraphQL query each, `issue(number:)` per issue:
state, creation time, milestone with due date, `blockedBy(first: 20)` with
`totalCount` and each blocker's state, `subIssues` `totalCount`), and, with the
milestone rule, `graphloom.github/list-milestone-open-issues` (one GraphQL query
per 100 milestones, at most 3 pages: every milestone with `dueOn` and its open
issues' `totalCount` and five oldest numbers; GraphQL's milestone issues hold
no pull requests, unlike REST's `open_issues`). The next round answers from
those reads alone, in the listing's order, since a round sees only the round
before it. That is at most four rounds and 13 reads (1 + 4 + 7 + 1) within the
protocol's 5 rounds, 8 reads a round and 20 a tick. More than 700 issues
passing the filters is refused (`N issues pass the loop's filters, more than
the 700 the selection rules ... read in one tick; narrow loop.labels or
loop.since`), never cut: a skipped issue stays in the listing, so the same
oldest 700 could be skipped every tick while an issue past them, perhaps the
blocker they wait for, is never read. At most 500 skipped issues are reported
per tick, the oldest. Both reads run under the
runner config's read token, and a rate-limited one defers the tick
([loop design §14.5](design-loop.md#145-rate-limits)). The rules fail closed: a
failed or malformed read, a milestone listing of more than 300 milestones, or a
relations read with no milestone read beside it throws, which blocks the tick
with the reason (`reading issue relations failed (rel1): ...`); an issue whose
milestone the milestone read does not list is skipped. An issue the relations
read shows closed since the listing is left out. The transcript holds every
read and reply, so `loop evaluate --replay` reproduces a tick.

**The delivery step (Triage, built in 0.20.0).** A new first node in the graph,
*Triage* (`src/triage.ts`), runs before Fix and needs no model, no agent job and no
change to the worktree. It skips an issue that is closed or that a pull request,
**open, merged or closed** (loop decision 1), already *closes*, naming the pull
request in the run's final decision. Since 0.26.0 a pull request closes the issue
when its title or body names it with a GitHub closing keyword (`close`, `closes`,
`closed`, `fix`, `fixes`, `fixed`, `resolve`, `resolves`, `resolved`, any case, an
optional colon, then `#N` of the pull request's own repository, `owner/repo#N` or the
issue's URL; each reference needs its own keyword), when GitHub records it as closing
the issue (a keyword GitHub honoured or a link in the issue's Development section), or
when its head branch is `fix/<issue>`. A plain mention or cross-reference never skips:
0.20 to 0.25 skipped on any referencing pull request, so an issue an earlier pull
request listed as a follow-up could never be run (a hub run on a private repository's
issue #40 ended `succeeded` in 30 s on a merged pull request that delivered another
issue and only mentioned #40). Evidence it reads, all with read executors under the
runner's read token (the write token is not involved), in this order:

1. `graphloom.github/get-issue`: the issue's state. A closed issue is skipped, and
   Fix reuses this read as its issue snapshot instead of fetching it again.
2. `graphloom.github/list-issue-timeline` (5 pages of 100 events, in the issues
   repository): the pull requests that cross-reference the issue, through closing
   keywords and plain mentions alike, each with `closes`: the issues its title and
   body close, which the executor reads from the whole text (executor-github 0.3.0,
   `closingReferences`) and reports as lower-case `owner/repo#N`. A pull request
   whose `closes` names the issue closes it; any other only mentions it. A
   cross-reference exists only when the pull request's text names the issue: under
   `pullRequest.reference` (a private tracker) the body may name no issue at all,
   and then the timeline sees nothing. A cross-reference from a plain issue is
   ignored; one from a pull request in another repository counts and is named with
   its repository. A read from an older executor, with no `closes`, is unresolved
   (resume with `--update-executors`), never guessed.
3. `graphloom.github/list-issue-closing-pulls` (GraphQL
   `Issue.closedByPullRequestsReferences`, closed ones included, 2 pages of 50, in
   the issues repository): the pull requests GitHub records as closing the issue,
   including one linked only through the issue's Development section, which no text
   names.
4. `graphloom.github/list-pulls` with `state: all` (3 pages of 100, the 300
   newest), read from the **task repository** (the profile's `project`, where the
   delivered pull request is opened), not the issues repository; a `project` that is
   not an `owner/repo` slug falls back to the issues repository. It matches a pull
   request whose head branch is `fix/<issue>`, the name of the local branch `deliver`
   creates and the delivery skill pushes. The listing has no body field, so the head
   branch is what Triage can match. Limits: only the 300 newest pull requests are
   listed (the proceed decision says so when the listing stopped early), only the
   branch name `fix/<issue>` is recognised, and the head repository is checked by
   the listing's head `label` (`<head owner>:<branch>`), which carries the owner and
   no repository name: a head from another owner (a fork) does not count, a fork
   under the same owner with another repository name cannot be told apart, and a
   row with no label is not held against the match.

**What marks a delivered pull request today.** Nothing in the body: the commit
trailer is `Fixes <issue>` or, under `pullRequest.reference`, a tracker line, and
neither is a delivery marker. The run's worktree branch `graphloom/<run-id>` is
never the pull request's head unless the operator pushes it, and the listing
cannot tie such a head to an issue. So Triage relies on the closing keywords of the
timeline's cross-references, GitHub's closing references and the head branch `fix/<issue>`.
A pull request with neither (a differently named branch whose body leaves out
the issue) is not seen; that is the residual miss, and the loop's `labels.none`
and `assignee` rules remain the guard for it.

**Decision.** Pure over those four records and the request's override
(`triageDecision`): *skip* when the issue is closed or any pull request closes it,
else *proceed*; pull requests that only mention the issue are named in the decision as
context (`mentioned only by #37 (merged)`). The skip is a terminal successful stop
(`complete`) with the outcome `skipped`
([`StopSpec.outcome`](design-typescript-core.md#the-outcome-of-a-success)), whose
decision text, repeated as the run's `blocker` (a delivery's is `none`) and recorded
as the outcome's result, is
`skipped (nothing delivered): pull request #N (open, closing keyword) already closes
<owner>/<repo>#<issue>` (up to three pull requests named, the rest counted; each
with its state, `open`, `merged` or `closed`, and how it was found: `closing keyword`,
`GitHub closing reference`, `head branch`), or
`skipped (nothing delivered): <owner>/<repo>#<issue> is closed`. The run is
`succeeded`, so the loop does not rerun it and the hub does not retry it; `hub list`,
`hub inspect`, `graphloom inspect`, `graphloom watch` and the launch log show it as
`succeeded (skipped)` with the result, so a skip never reads as delivered work.

**The request's override (0.26.0).** An issue a pull request closes without having
fixed it can still be run: the task's `request` may carry, on lines of their own,
`ignorePullRequests: [37, 39]` (pull request numbers, `#` optional, in any
repository), which leaves those pull requests out of the decision, and `force: true`,
which proceeds whatever the reads found, a closed issue included (ignoring a pull
request does not reopen a closed issue). A line that starts with either key in
another form is refused as an `incompatible task`, never ignored. The request is the
task's existing data channel to the plugin: the controller pins it and passes it to
`advance` and every validator without reading it, so no controller, SDK or CLI
change was needed for the override, and the graph and the validator decide from the
same text. The override lines are left out of the request the agents are shown. A hand-started `graphloom run` gets the
same protection, which is the reason it is a graph step. The cost is one hub slot,
a run record, and a worktree with its branch in the task repository per skipped
issue (until worktree release exists, see the loop design's open items), with no
model call.

**A read that failed is never "no pull request".** A failed read is dispatched
again; after two failures of one read since the last resume the graph hands the
run to the supervisor, naming the failure. A timeline that stopped before its last
page, or a closing-reference read that did, with no closing pull request found, is
unresolved and goes to the supervisor too: the missing part could hold one. (A
closing pull request found in a partial read still skips.) The pull request listing is bounded by design; when it did not reach
its last page the proceed decision says only the newest 300 were checked. An
issue state other than `open` or `closed` is unresolved.

**Requirement and validator.** Triage has one requirement, `triaged`, bound to the
validator `triage-decision` v1. It passes only when the four reads are of the one
issue the request names in the profile's repository and the decision recomputes
from them and the request's override (a malformed override fails it); its reason says `skip: ...` or `proceed: ...`, so the receipt records the
pull request a skip rests on. It reads the receipt's own evidence (a resume
rechecks it on exactly what it first saw), and a missing or incomplete read is
inconclusive. The receipt anchors to the pull request listing's content
(`identityArtifactSchema` `triage-read-v1`, a contract that no agent answers under),
not to the workspace, so Fix's changes never invalidate it; without that the
environment's command-kind evidence would tie the receipt to the whole candidate.
Triage is never repeated after acceptance: the graph decides a skip from the
accepted receipt's `evidenceRefs` (a later read, such as a supervisor's, cannot change
an accepted proceed into a skip), and reads Triage's evidence of the current candidate
identity while it is not accepted, so a restart at Triage reads again, and a proceeding run's Fix reads the same
evidence, so a pull request opened later changes nothing for a run in flight.

**A complete stop right after a proceed (known limit).** The graph cannot refuse a
supervisor `stop complete` while Triage is the path's tail, even though the accepted
receipt says proceed: the controller admits the supervisor's stop without a plugin
veto, and completes at a terminal node when every node on the live path is accepted
([topology section 4.6](design-graph-topology.md#46-completion)), so such a stop
succeeds with nothing delivered. Closing it needs a controller change (a plugin
predicate on `complete` stops) that was not made; the graph itself never stops
`complete` there, only the supervisor can.

**Topology.** 0.20.0 adds the node `triage` and the edge `triage → fix`, starts at
`triage`, and declares the terminal nodes `triage` and `review`: a skip completes
at Triage (the controller completes at a terminal node on the live path when every
node on it is accepted, [topology section 4.6](design-graph-topology.md#46-completion)),
so Fix, Review and Arbitrate are simply not on the path and are never required. No
controller change was needed. A pull request stays on the path past Triage only
through Fix; stage selection reads `triage` first, then, once Triage is accepted
as a proceed, Fix. The fixed topology is a plugin version bump (a minor release:
existing runs keep their pinned version, and nothing in the loop depends on it
beyond the hook).

**Rehearsal.** Every scenario replays Triage's reads (`list-issue-timeline`,
`list-issue-closing-pulls` and `list-pulls` beside the issue and its comments), and
`triage-no-pull-request-proceeds` rehearses the proceed decision (a plain-issue
cross-reference and a merged pull request that only mentions the issue do not count)
with the reads counted. The decisions that end a run at Triage have **no rehearsal scenario**: a
scenario that skips scripts no agent reply, and a graph that declares result contracts
and never has an agent result leaves B5 `unexercised`, so the verdict is `inconclusive`
([rehearsal design section 4.7](design-graph-rehearsal.md)), which the shipped rehearsal
suites (every scenario `ready`) do not accept. They are covered by the unit tests, the
qualification cases and the controller e2e test instead; letting B5 pass when the
scenario scripts no reply, whatever the graph declares, would allow them (a change in
`packages/controller/src/rehearsal.ts`, not made here). An online rehearsal asks the
real GitHub for the real apache/skywalking#14111, so if that issue is closed or has a
pull request the scenarios that proceed end in a skip; use `--offline`, which replays
the recorded reads, for the shipped scenarios.

**Tests.** Listing with a fake GitHub (assignee, labels, pull requests
excluded); Triage for no pull request, open, merged, closed-unmerged, a head
branch with no cross-reference, a cross-reference with no number in the body, a
cross-reference from a plain issue, a closed issue, a failed read retried and then
escalated, a failure from before a resume retried, an incomplete timeline,
Triage not repeated and a skip staying a skip after a resume, and the validator's
recomputation; since 0.26.0 a merged pull request that only mentions the issue
(proceeds), closing keywords in any case and as `owner/repo#N` (skip; another
repository's bare `#N` does not), a GitHub closing reference (skip), a timeline read
without `closes` (escalated), `ignorePullRequests` and `force` (graph and validator),
a malformed override (refused), and the `skipped` outcome; the executor's
`closingReferences` and `list-issue-closing-pulls` against a fake GitHub;
qualification cases for `triage-decision`; the proceed rehearsal scenario; and an
e2e run on the real controller and a fake GitHub that skips an issue a pull request
closes (beside one that only mentions it) and completes at Triage, `skipped`, with
no agent job.

## Integrate (0.32.0)

Every pull request the issue-fix loop produced needed a rebase before it could be
merged: parallel loop runs and maintainers merge to the main branch while a run
works, often for hours. Twice the rebase was clean as text but not as code (two
changes each added a function of the same name; one change's test asked for a plan
version another change had moved), and only running the tests after the rebase
found it. Integrate does that before the run reports success: the delivered branch
sits on the base's current head and was checked there.

### A node, not the end of Review

Integrate is its own node after Review (`integrate`, requirement `integrated`),
not the last steps of Review:

- **Its own outcome.** Review's requirements say the change was reviewed and its
  final checks passed; Integrate's says the change sits on the base's current head.
  They hold for different reasons and fail differently (a fetch, a conflict, a
  clash), so a receipt of each says what was established and `inspect` shows which
  is missing.
- **Its own way back.** A failure on the integrated change goes back to Fix along
  the declared edge `integrate → fix`, a reentry like Review's own, rather than as
  Review re-entering itself.
- **Completion follows the change.** The controller's delivery-drift check binds
  the tail's receipts to the change it delivers; with Integrate as the terminal
  node, its receipt is on the integrated change, and Fix's and Review's, which a
  moved base invalidates by identity, must be earned again on it before Integrate
  can validate (the controller's predecessor rule).

A new node changes the topology, so a run pinned to 0.31 keeps its version; a new
run is needed.

### The steps

1. **Refresh.** Once Fix and Review are accepted on the change, the graph asks the
   controller to refresh the run's base with `rebase` (`refresh_base`,
   [core §21](design-typescript-core.md#21-refreshing-a-runs-base)). The fetch runs
   in GraphLoom's own process with the operator's git configuration, never in a
   confined job, and touches nothing of the operator's clone but its
   remote-tracking ref. A base that has not moved is a cheap no-op: one record, then
   Integrate validates and delivery follows.
2. **Carry over.** A moved base moves the run's branch and worktree onto the new
   head with a three-way merge. The candidate is a new one (its identity names the
   base), so stage selection reads Fix's and Review's receipts bound to the old
   candidate as stale and earns them again first: GREEN and every profile command of
   the cheap and full tiers, RED on the new base (each regression test through the
   runner the profile's runner selection picks for it, an integration test through
   its wrapper), the scope and changelog checks, a code review pass, and the final
   tier. The code review of a candidate Integrate made is **verify-only**: the change
   was reviewed already, so one pass gives every known finding its status on the
   integrated change (a resolution that undid a fix shows there) and raises nothing
   new as a finding.
3. **Resolve.** When the merge leaves conflicts, Integrate's own work comes first: a
   resolver (a fresh session on the implementer's harness, result
   `integration-resolution-v1`, writing only the conflicted files) gets the run's context,
   the decision record, the commits the new base brought and both sides of every
   conflict as diffs from the old base, and resolves them keeping both sides'
   intent, or returns `unresolvable` with the question a maintainer must answer.
   The graph observes the conflicted files and, once no conflict marker is left and
   someone resolved them (a resolver that answered `resolved`, or Fix after it: a
   modify/delete or binary conflict leaves no marker, so the absence of one alone
   settles nothing), refreshes the base again (it may have moved on meanwhile), then step 2's checks
   run on the resolved change.
4. **Validate.** `integrated` passes when the latest refresh on the current change
   read the base's source, the change sits on what it found with no conflict left,
   and every file the last move left conflicted was observed on the current change
   without a marker.

### The changelog after an integration (0.33.0)

Parallel runs each add a changelog entry, so their changes conflict in the
changelog on nearly every integration, and the right resolution is always the same:
keep both entries, once. A release on the base meanwhile (a new first `## ` section)
can also leave the change's entry, after a clean text rebase, under the released
version, which Fix's `changelog-entry` check then refuses. For a profile `changelog`
(rule `first-release-section-entry`) Integrate settles both itself, with the review
kit's `changelog.ts`, which [pr-maintain](design-pr-maintain.md#135-the-changelog-built-in-030)
shares (its §13.5 states the merge's rules):

- **Before any resolver.** When the move left the changelog conflicted, the graph
  observes it, merges it when the change's diff of it only adds entries (the move's
  record gives both sides' diffs; the base's side of every conflict is kept, the
  change's entries not already present are added in their subsections), writes it
  with one command job (`changelog-write`, writing only the changelog, no repository
  code), observes it again and checks it. A changelog-only conflict runs no resolver;
  with other conflicts the resolver gets only the rest. When the merge does not apply
  (the change edits an entry, the file is not sectioned bullets), the resolver gets the
  changelog too, told why, and its resolution is checked the same way.
- **After every move.** With no conflict in it, the changelog is observed as the move
  left it: an entry of the change that sits under a released section moves into the
  current first section (same subsection), written the same way. The change's entries
  come from Fix's last changelog diff before the move.
- **The check**: each entry the change added is in the current first section once;
  each the base added to its own first section is there as often as the base has it.
  Integrate's validator includes it. A failure re-enters Fix with the problems as its
  task (the implementer is told to put each entry in the current section once and keep
  the base's), within the reentry cap and the corrections budget; past them, the
  operator is asked.
- Once Fix worked on the change after the move, Fix's own `changelog-entry` check
  covers the changelog, and Integrate does not merge or move anything again until the
  next move.

### When it does not go cleanly

| What happens | What the graph does |
|---|---|
| A check fails on the integrated change (a clash) | Re-enters Fix along `integrate → fix` with the failure as the task: the implementer is told the base the change now sits on, the commits it brought and the failing checks. The same cap (`review.maxReentries`) and corrections budget as a review reentry; past them, the supervisor. |
| A verify-only pass or the final tier fails on it | Review's own reentry and final-check reentry, unchanged. |
| The resolver says `unresolvable` | Stops final with reason `integration needs the maintainer` and the formal question `integration-conflict` ([core §19](design-typescript-core.md#19-questions-a-supervisor-stop-asks-the-operator)): the conflicted files, the resolver's question and the incoming commits. The answer goes to a supervisor episode, which can re-enter Fix with it. |
| Markers remain after 2 resolvers | Re-enters Fix with the conflict as the task, within the cap and the budget; past them, the same question. |
| The changelog fails its check after the move (0.33.0) | Re-enters Fix with the check's problems as the task, within the same cap and budget; past them, the same question. |
| More than 32 files conflict | The same question at once. |
| The fetch fails | Stops retryable `base refresh failed` with git's words; a failure before the operator's resume is tried once more. |
| The base keeps moving | At most 3 moves per run. After the third, a refresh only reports where the base stands, and Integrate accepts the change on the base it last moved to; the pull request says the base has moved on. |

Nothing raises a budget: every resolver, reentry and re-run check is charged as
any other.

### What it records

- The refresh records and `runBase` (core §21): `graphloom inspect` shows the
  base pinned at intake and every move; `hub inspect` and `graphloom watch` show an
  `Integrated onto:` line.
- The pull request's test plan names the base: `Integrated: rebased from
  3f1c9e2a7b10 onto origin/main at 9ab1c2d3e4f5 (fetched …), and the checks above
  ran again on the integrated change` (and the files whose conflicts were resolved),
  or that the base had not moved. The delivered commit's parent is the new base.

The checks are the profile's own: Integrate adds no command and reads no new
profile field, so a profile without `testing.integration` or a final tier still
integrates and runs what it declares.

**Shared with pr-maintain.** The resolver's contract, how its answer is read,
conflict markers, how a base's source is named and the assignment around the
graph's own description of the change (`resolutionAssignment`) are the review kit's
`integration.ts`; the profile parser (`fixprofile.ts`, `fixconstants.ts`) and the
regression runners (`runners/`) moved there too. issue-fix re-exports them from its
own modules, unchanged, and [pr-maintain](design-pr-maintain.md) uses the same code to
rebase an open pull request after delivery.

## Delivery acceptance (0.40.0)

A run used to end `succeeded` the moment the deliver command exited 0. Nothing
looked at what that command left, and nothing asked whether the change did what
the issue said. 0.40.0 adds two steps between the two, both inside the existing
nodes: delivery still belongs to the end of Integrate's tail (the deliver command
is dispatched under Review's stage id, as before), and there is no new node, edge
or requirement. A failure of either step is a reentry of Fix along the declared
edge `integrate → fix`, the same correction the integrated change's failing checks
make: the reason becomes Fix's task, the review reentry cap
(`review.maxReentries`, default 4) and the corrections budget bound it, and past
them the supervisor decides, never the operator.

### Step 1: the delivery is whole (no model, no tokens)

After the deliver command, a read-only command job (`delivery-check`, in the run's
worktree, whose HEAD is the integrated base and which holds the change
uncommitted) checks, with plain Git:

- the delivered branch (`fix/<issue>`, or a rehearsal's own) exists and stands at
  the commit the deliver command printed;
- it holds at least one commit over the integrated base, built on it, whose tree
  differs from the base's;
- the commit holds every path the candidate's checkout recorded as changed
  (the evidence the regression checks ran on), and the changelog file when the
  profile has a `changelog` (its requirement says the entry is there);
- it holds no `.graphloom/` file at any depth;
- its message's last line is the one the graph wrote (`Fixes owner/repo#N`, or
  the `Implements ...` line under `pullRequest.reference`).

The graph then reads the pull request body, the deliver command's report
(`artifacts/reports/<operation>/deliver.out`): it must be non-empty and carry the
closing reference the profile's `pullRequest` settings imply: each footer line
that has `{issue}`, rendered, else the issue reference; under
`pullRequest.reference`, the `Implements <subject>` line. With `pullRequest.releaseNote`
it must also carry [the release note](#the-release-note-section-0440) the decision
record gives.

Every reason goes back to Fix at once (`the delivery check failed: ...`). Once
Fix's work is accepted again, the deliver command runs a second time and replaces
the branch: its first argument after the branch names the commit the run left
there earlier, and the command moves the branch only while it still stands on that
commit (`update-ref` with the old value), so a branch someone else made or moved is
never touched and a first delivery over an existing branch still refuses.

### Step 2: the delivered change against the issue's own words

Unless the profile says `"delivery": { "acceptanceCheck": false }`, one read-only
agent then judges the delivered commit against the issue. It is a fresh session
on the verifier's harness (`harnesses.verifier`, Claude Code by default; Codex if
the profile says so), diagnostic, `readOnly`, with the result contract
`issue-acceptance-v1`. Its assignment holds the issue as Triage and Fix fetched it
(the issue and its comments, the same text the planner got, whole: an assignment
past the executor's bound is fitted by `fit-assignment.ts` to a file, never cut)
the rest of [the run's context](#the-runs-context-0470) (the operator's answers, the design documents, the rulings that hold), and the delivered commit's diff as [a file](#what-a-read-only-reader-can-see-0460). It returns one item per
acceptance criterion, checkbox, expected result and required scope item the issue
states: `requirement` (quoted), `verdict` (`met`, `not-met`, `out-of-scope`, and since
0.46.0 `inconclusive`: the evidence it needs could not be read; since 0.48.0
[`unverified`](#evidence-of-an-acceptance-judgement-0480)) and
`evidence`: file and line for `met` and `not-met`, and for `out-of-scope` the
issue's own sentence that excludes the item. An item without evidence, no item at
all, an unknown verdict, or an `inconclusive` item when none is `not-met` makes the result unusable: the graph asks once more,
then hands it to the supervisor.

Any `not-met` goes back to Fix as that run's task, with the reader's evidence and
nothing else (the `met` and `out-of-scope` items stay out). The correction does not
widen the change. This is a scope check against the issue, not another code review:
Review keeps its own role, ledger and rounds. The next delivery is a new commit and
gets a new read (the job's tag names the commit); an unchanged commit keeps its
earlier verdict.

Cost: one agent invocation per read (the budget `agentInvocations` pays it), a
session that reads the issue text, the diff and the files it needs; with no
rework, one read per run, and each rework adds a read plus Fix's own passes. A
profile that wants the mechanical check only turns the read off.

### Evidence of an acceptance judgement (0.48.0)

The reader is given the controller's checks by id, each with what it observed on
the delivered change, and each item also carries `behavioral`, `quotes`
(`{path, line, text}`), `tests` (`{check, file, name}`) and, for `out-of-scope`,
`source` and `sourceQuote`. The graph checks them without a model
(`acceptance-evidence.ts`):

- **A quote** must be on its line (or within three) of the file as delivered. A
  removed line is quoted from the diff file, a line of the pull request body from
  the body. A quote, and an exclusion's words, hold at least eight characters or the whole line.
- **An exclusion** must be in the text it names: the issue, a comment, the
  operator's request or an answer, or a ruling that holds.
- **A cited check** must have passed on the delivered change. A pass on an
  earlier candidate is no pass. A check made of tests needs the test, named in
  its file outside comments; the regression check runs one test only; a command of
  the final tier (a benchmark, a smoke run) may be cited by its id alone; a build
  check shows no behaviour.

A quote or an exclusion that does not hold makes the read unusable: the graph
asks once more, naming what did not hold, then hands it to the supervisor. An item
of that read that is `not-met` on evidence that holds goes to Fix first.

`unverified` is for missing proof: the reader gives it for a benchmark or an
end-to-end test that did not run, and the graph turns a `met` item into it when the
item is behavioral, or quotes nothing, and no cited check shows it. It does not
block the delivery and is never counted as met: the run's result names it, and the
pull request the run opens lists it under "Not verified". An item that is not
behavioral, such as documentation, is met on a quote alone and is counted as "from
the source alone".

Two things stay the reader's judgement: whether a quoted sentence really excludes
the item, and whether a passing suite ran the test named in it.

### A miss on the pull request body's words alone

The operator may answer a question of the run and, in the same answer, ask for
something the pull request must say. The answers are standing instructions: the
implementer's assignment quotes them (it is told that the body is built from its
record, so an answer about the body is worded into `change`, a decision or an
open question), and from 0.42.0 the acceptance reader gets them too, with the
pull request body the deliver command wrote, and judges the change and the body
against the issue's words and the answers. A `not-met` item carries an optional
`about`: `body` when the change is right and only the body's words fall short.

When every `not-met` item is about the body, the run sends no reentry: Integrate's
tail dispatches the implementer once more, tagged `body-correction`, with the
missing items and the instruction to change no file and restate its decision
record. That is no correction: neither `review.maxReentries` nor the corrections
budget counts it, so a body-only miss is never the reason a run escalates. The
change is delivered again over its own branch with the new body, and read again.
It has its own bound, two per run (`MAX_BODY_CORRECTIONS`); a body still short
after them, or a miss in the change itself, goes back to Fix as any other miss.
Without the reader (`delivery.acceptanceCheck: false`) the body is not judged.

### What the run reports

When both steps pass, the run ends with `outcome: "delivered"` and the stop's
`delivery`: `{ branch, commit, bodyArtifact }`, and its result line (the stop's
blocker) says what was checked (`acceptance: 3 met (2 by a check the controller
ran, 1 from the source alone), 1 out of scope by the issue or a decision, 1
UNVERIFIED, not counted as met: …`, or `delivery checked`). The controller records the outcome opaquely
and the run hub's success event names that branch and commit instead of the run's
own worktree branch, which holds the change uncommitted
([core design §8](design-typescript-core.md), [run hub §8.1](design-run-hub.md);
issue #522).

### Tests

Graph tests (scripted controller) cover each step 1 failure reason (no commit, an
empty diff, `.graphloom` files, a missing changed file, a missing or empty body, a
body without its closing reference): the run reenters Fix with the reason and no
supervisor episode, delivers again over its own branch, and ends; a not-met item
goes back with its evidence only and a later read finds it met; the cap hands the
failure to the supervisor; an unusable read is retried once; the profile switch
removes the read. Tests with real Git run the deliver and check scripts on a
repository (every failing case, a replacement that the lease allows and refuses).
A real-controller test (`issue-fix-e2e`) runs the same loop end to end, and the
delivery it reports is the branch and commit Git shows.

## Opening the pull request (0.43.0)

Until 0.43.0 delivery ended at a local branch `fix/<issue>` and the pull request body
as a report; pushing and opening the pull request was the operator's (the
`graphloom-deliver` skill). With `"delivery": { "openPullRequest": true }` (default
`false`, and then nothing below happens) the run does both once delivery acceptance
passes, in Integrate's tail, inside the existing nodes:

1. **Grants.** `graphloom.github/publish-branch` needs the runner config's
   `github.pushTokenEnv` and `graphloom.github/create-pull` its `github.writeTokenEnv`
   (the grant the review graphs post with; the plugin never sees a token). The run view
   reports each executor's grant; a missing one stops the run `needs: "authority"`,
   reason `publishing not enabled`, the blocker naming the missing grant and the manual
   commands, with the accepted local branch left as it is. Set the grant and resume.
2. **Push.** `publish-branch` sets `fix/<issue>` on the head repository
   (`delivery.headRepository`, a fork; the project repository by default) to the
   delivered commit. It creates the branch with the lease "absent", or moves it only
   while it stands at the commit this run published earlier (a delivery made again);
   it refuses every other branch (an existing foreign one, the default branch, a
   protected one) and the run stops for a decision. It reads the remote before and
   after, so a retry or a resume never pushes blindly ([executors](design-executors.md)).
3. **Open.** `create-pull` opens the pull request on the project repository: head
   `<head owner>:fix/<issue>`, base the run's base branch (the branch of its last
   refresh), ready for review, title the commit's subject, body the delivered body, with a
   "Not verified" section when the acceptance read left an item `unverified`.
   The call is idempotent: its key is the issue's, the executor finds a pull request
   it opened (operation marker) before it opens one, and the graph takes a pull
   request this run opened earlier for the branch instead of opening another. An open
   pull request from that head that this run did not open stops the run for a decision.
   An unknown outcome of either write is retried twice more, then stops retryable.

The run's `delivery` then also carries `url` and `number` of the pull request, and the
hub's success event prints them. The setting adds no node, edge or requirement.

## The release note section (0.44.0)

Some repositories do not let a pull request edit the changelog: each pull request's
description says what its users notice, and a release script collects those sections
(apache/skywalking-banyandb's `scripts/release_notes.py`, which uses the pull request's
title when there is no section). A profile asks for the section with

```json
"pullRequest": { "releaseNote": { "heading": "Release note" }, "checklist": [], "footer": [] }
```

and the body then carries, between the checklist and `## Summary`:

```markdown
### Release note

A scheduled backup that is still running past the time limit is reported as running, not as timed out.
```

Several separate effects make a `- ` list, and `NONE` stands for a change users do not
notice (tests, refactoring, CI). Absent, the body is byte for byte what it was. The
setting is independent of `changelog`: a profile may have either, both or none. It adds
no node, edge, requirement or agent call.

**Who writes it.** The implementer, in one more optional field of the decision record it
returns anyway, `releaseNote`: it knows the change as it stands, and restates the record
every round. The assignment asks for the effect a user notices, not the code change, and
only when the profile has the setting. The field is text (or a list of texts), but its
schema leaves the type open: a harness fails the whole job on a field of the wrong type,
and a bad note must not do that.

**What makes it a note.** Code decides, with no model (`release-note.ts`): one to 5
lines of at most 300 characters each; no heading, code fence, rule, checklist item,
footer line, control or invisible character; `NONE` alone or not at all; nothing of the
run's own bookkeeping (finding ids, `.graphloom/`, first-person narration); and under
`pullRequest.reference` no reference to the private issue: neither its repository nor a
bare `#N`. Then the graph reads the section back from the body the way BanyanDB's script
does (`readSection`, a port of its `release_note`): only a note that comes back line for
line is used, so an HTML comment or tag that would hide or change part of it is refused
whatever its form. The section stands before any text an agent wrote, so a heading, an
open fence or an open comment further down cannot end, hide or replace it.

**Without a usable note the fix is still delivered.** The section is left out, never
filled with a made-up note or a wrong `NONE`: the release script then falls back to the
title, which it lists for the release manager. The run's result says so and why (`the
pull request body has no "Release note" section, so release tooling may use the pull
request's title instead: ...`), and also when the Summary holds a heading of that name,
which a script would then read. With a usable note the result quotes it (`release note:
...`), so the operator sees what users will read.

**The delivery check covers it.** Step 1 reads the section from the body the deliver
command wrote (the whole body, also when its report keeps only the end) and compares it
with the record's note, like the closing reference: a lost or changed section sends the
delivery back. A [body-only correction](#a-miss-on-the-pull-request-bodys-words-alone) is
told to give the note again, and the new body is checked against the new record. When the
run delivers again after it opened the pull request, GitHub keeps the description it was
opened with; if the note changed, the result says to update it.

## Migration from banyandb-fix

`examples/plugins/banyandb-fix` has been removed: BanyanDB runs use
`issue-fix` with the banyandb profile. The two graphs have different ids, so a
run never switched between them, and a stopped run pinned to banyandb-fix can
no longer resume from this repository. To move a task, change
`graph: banyandb-fix` to `graph: issue-fix` and add
`config: plugins/issue-fix/profiles/banyandb.json`. Its recorded run under
`examples/skywalking-banyandb/graphloom-state/` stays as replay input.

To add a repository, copy a profile beside the task, adjust it, and name it
with `config:`. A repository whose tests need another runner needs a new
built-in runner in the bundle, a source change qualified like any other.

## Verification

- The graphloom profile's requirement set (no changelog), protected paths,
  vitest test rules and its GREEN-then-RED commands are tested; the vitest
  runner runs real vitest on a scratch project and classifies passes,
  assertion failures, crashes, missing exports, unloadable files and missing
  tests, judges only the requested file when another file's path ends the
  same way, and reads a report as no result for any other test. Graph and
  qualification cases show that a renamed test, or the same name in another
  package, reruns the checks rather than reusing the old runs, and that an
  enhancement's unloadable RED leads to the revert-patch request.
- Qualification cases cover both shipped profiles.
- The CLI e2e test runs issue-fix with a fixture profile through the
  controller and a child plugin host, and the rehearsal tests rehearse it
  from a task config; controller and plugin-host tests cover pinning, the
  calls the config reaches, resume with a changed file, a tampered pin, a
  plugin without config, and config fields never becoming task settings.
- The code review assignment, under both profiles, puts every file ocr's
  preview excluded back on the list, never `.graphloom/`, runs the rules on
  the whole list, and asks for the whole-change check in discovery rounds
  only.
- The issues file: graph tests run a finding through `open`, `fixed` (the
  fixer's edit) and `done`. They reopen a fixed issue with the reviewer's
  note and show that note to the fixer. They reject a fixer marking an issue
  `done` and restore the file, and they record the `fixed` step when the
  fixer did not mark it. A dismissed issue is listed, a verify-only round
  adds no issue, and a resume rewrites the file from evidence before the
  implementer. Unit tests reject each illegal edit. Tests with real Git, in a
  repository that does not ignore `.graphloom/`, show that the write leaves
  the digest's and the scope check's view of the change unchanged. They also
  show that the delivered commit leaves the file out even after its
  `.gitignore` is deleted. A replay of run 4c70ff66-dd9's evidence (#119,
  recorded on 0.2.0) builds 16 issues, 15 `done` and 1 `dismissed`, each
  history moving one state at a time. The test runs when that run's state is
  present; set `ISSUE_FIX_REPLAY_STATE` to point at it.

Not yet verified: a live run with either profile, a live run with the issues
file, and a full rehearsal (L1) of the graphloom profile, which would run its
real commands.

## Arbitrate (designed for 0.17.0)

Status: designed, 2026-11-18; implemented in issue-fix 0.17.0, 2026-11-19,
on the [graph topology](design-graph-topology.md) (nodes, edges,
supervisor-only nodes) and the generic `CheckoutSpec.write` capability
described under [executable confirmations](#executable-confirmations-second-phase).
Arbitrate is issue-fix's only; no other graph declares it. The code is
`src/arbitration.ts` (a visit as evidence shows it), `src/arbiter.ts` (the
arbiter's assignment), `src/rulings.ts` (`design-ruling-v1`, pinned texts,
proof tests, approvals and which rulings a receipt accepted), the ledger in
`src/findings.ts`, the `design-ruling` validator in `src/validators.ts`, and
`arbitrate()` in `src/graph.ts`.

### What it settles

Two disagreements end today without a judge:

- **The review is in doubt.** The verifier cannot settle a finding (`uncertain`,
  no verdict, or a refutation whose quotes do not match), so the finding is
  disputed and goes to the supervisor, which can reenter Fix or stop for a
  maintainer and cannot dismiss it ([verifying findings](#verifying-findings)).
  A finding about the design, not the code, is the same: two readings of the
  project's design meet, and neither the reviewer nor the verifier is the one
  to choose.
- **The implementer disagrees.** The fixer can only move an issue to `fixed`
  ([the issues file](#the-flow)); a finding it believes contradicts the design
  is either fixed against its judgment or left open until the loop's limits
  end the run.

Arbitrate is a supervisor-only node that hands such a point to an independent
arbiter and turns its answer into a **ruling**: a recorded design decision that
later review passes, the verifier and the fixer must follow. A point the arbiter
cannot decide goes to the operator through an approval; the run waits, it does
not break.

### The graph's topology

0.17.0 declared three nodes and four edges, and 0.20.0 adds Triage in front (the node `triage`, the edge `triage → fix`, start `triage`, terminal `triage` and `review`)
([topology §3.1](design-graph-topology.md#31-nodes-and-edges)):

```text
Triage ──► Fix                    triage → fix       start: Triage (0.20.0)
Fix ─────────────────► Review     fix → review       terminal: Triage (a skip), Integrate (0.32.0; Review before)
Fix ◄───────────────── Review     review → fix
Review ──► Integrate              review → integrate (0.32.0)
Fix ◄───── Integrate              integrate → fix    (0.32.0)
Fix ◄── Arbitrate ───► Review     arbitrate → fix, arbitrate → review
        (entry: supervisor; maxVisits: review.maxRulings + 3; no edge enters it)
```

- The Fix⇄Review loop is the two edges. The graph's own reentry after a failed
  review ([review failures](#review-failures-the-graph-reenters-fix-or-the-supervisor-decides))
  and after failed final checks is the same `reenter` for Fix, now along the
  declared edge `review → fix`; its conditions, cap and correction charge are
  unchanged.
- No edge enters Arbitrate. Only the supervisor enters it, and only the
  supervisor leaves it, to Fix or to Review. Since 0.21.0 it declares
  `enterWhenOffered`: the supervisor enters it only from a handover that
  offers it, that is one naming a design conflict without a holding ruling
  (below), so an episode about anything else cannot spend one of its visits.
- Stage selection reads the live path (`view.topology.path`) and the open side
  visit instead of "the first listed stage that is incomplete or open"
  (`src/graph.ts:332-338`): Arbitrate's work while its side visit is open;
  otherwise the first live-path node that is open or lacks a receipt (Triage, until
  it is accepted); otherwise, when Triage is the last node and its decision is to
  proceed, Fix (a skip has already stopped the run as `complete`); otherwise,
  when Fix is the path's last node, the fixer's design conflicts
  (below) and then Review (the forward move along `fix → review`), or
  delivery when Review's receipts still hold; otherwise delivery. A caller
  that shows no `view.topology` (a unit simulation) gets the first
  graph-entered stage that is incomplete or open, with the same hand-over
  from an accepted Fix.
- The manifest declares `sdkProtocol: 2`. A 0.16 run cannot move to 0.17 with
  `--update-plugin`; a new run is needed.

### When the graph hands a design conflict to the supervisor

**From the review.** The verification result becomes `finding-verification-v2`:
each verdict gains `designLevel` (boolean) and, when it is true, `designBasis`,
the design statement or decision the claim turns on, in one or two sentences.
A finding is a **design conflict** when it is disputed (as today) or its latest
verdict is `confirmed` or `uncertain` with `designLevel: true`. A design-level
confirmation does not go to Fix: it is disputed until ruled on. A design-level
`refuted` whose quotes match is dismissed as today.

**From the fixer.** The fixer may move an `open` or `reopened` issue to
`design-conflict` instead of fixing it, with its argument as the history note
(non-empty, at most 2,000 characters): which design statement or decision the
finding contradicts, quoted, and where. The
[diff](#how-the-graph-validates-and-restores-it) accepts the move only for an
issue with no holding ruling; any other `design-conflict` move is rejected and
restored like any illegal edit. The decision record's `status` stays `ready`.
The fixer may still move a contested issue on to `fixed`: when the supervisor
judges the contest unfounded and reenters Fix with its own instruction rather
than entering Arbitrate, the fixer fixes it and says so the usual way.

**The fixer's conflict goes from Fix.** The graph does not wait for Review.
Fix's other work is checked first: the fixer's run is followed by Fix's own
checks and validation as usual (RED, GREEN, builds, scope, changelog; the
contested finding is not one of Fix's requirements), and a failing check is a
Fix correction as today. Once Fix is accepted and a fixer-raised conflict
without a holding ruling exists, the graph returns `supervise` from Fix instead
of moving to Review, with a reason naming each such issue: its id, location,
title and a clip of the fixer's argument. Fix's receipt keeps the other work:
whichever way the point is ruled, nothing the fixer did besides contesting is
run again unless a later edit changes the candidate.

**The review's conflict goes from Review.** After verification, the graph
returns `supervise` when a design conflict the verifier raised has no holding
ruling, with a reason naming each one: its issue id, location, title and the
verifier's `designBasis` or why it could not settle the claim. It does so
where it handed a disputed finding over before: once the round's sweep has
ended and the code review does not pass, so the sweep still collects every
other finding first. The graph's own reentry of Fix additionally requires
that no design conflict is open.

**The handover leads with what to do.** Both handovers' reasons start with
the instruction, then the details: `Design conflict without a ruling (I1):
enter arbitrate from Review so the independent arbiter rules on I1, then
return. A stop is refused while arbitrate can be entered; …`, then the
out-edges, then each conflict (`describeConflict`, its title clipped to 80
characters and its note to 160). A reader that clips the reason keeps the
instruction; the supervisor host clips a trigger's message in the middle, not
at its start ([topology §10](design-graph-topology.md#10-supervisor)). Before
0.21.0 the instruction came last, and a 1,000-character clip cut it.

**Arbitrate before the operator.** The same handovers offer Arbitrate as data
(`supervise.offers`: `{ stageId: "arbitrate", reason, requiredBeforeStop:
true }`;
[topology §5.6](design-graph-topology.md#56-offers-when-a-node-may-be-entered-and-an-entry-required-before-a-stop)).
While such a handover's episode is open and Arbitrate has visits left, the
controller refuses the supervisor's `stop` in-turn: the supervisor enters
Arbitrate first. The operator is asked only by the graph, from inside
Arbitrate: when the arbiter returns `undecidable` or the run already holds
`review.maxRulings` arbiter rulings ([inside Arbitrate](#inside-arbitrate),
step 7). Once Arbitrate's visits are spent the stop is the supervisor's again.
The controller knows none of this: it enforces "a required entry blocks a
stop" and "a node entered only on offer" over the graph's data. A handover
without a design conflict offers nothing, so its stops are unaffected and
Arbitrate cannot be entered from it.

**The supervisor judges.** When it finds the point a design conflict, it
`enter`s Arbitrate from where the run is, Fix or Review (an `enter` opens the
side visit from the live path's last node, whichever it is;
[topology §5.2](design-graph-topology.md#52-operations)), and returns, so the
graph runs the node. When it does not (the fixer is avoiding work, the claim is
a plain defect), it reenters Fix with its own instruction. It does not stop
for a maintainer while Arbitrate can be entered; that question goes to the
arbiter first. It still cannot dismiss a finding itself: only verification or
a ruling does.

### Inside Arbitrate

One visit settles one **design point**: one finding. On each `advance` while
Arbitrate is current, the graph:

1. **Picks the point**: the first design conflict in ledger order with no
   holding ruling. With none, it returns `supervise` ("nothing to arbitrate"),
   and the supervisor leaves the node. The graph pins the point in the
   evidence at the start of the visit with a read-only `design-point` command
   whose argv names the finding; the validator and the ledger read the point
   from that record, since a validator's view of the evidence (only the latest
   review pass of the current candidate) may lack the pass that raised it.
2. **Checks the cap.** When the run already holds `review.maxRulings` arbiter
   rulings, the arbiter does not run; the point goes to the operator (step 7).
3. **Dispatches the arbiter** (below), once per visit, in a fresh session.
4. **Verifies its citations**: observes the candidate files its code citations
   name (one read-only observation, as for refutation quotes) and matches its
   design quotes against the pinned texts (below).
5. **Runs its proof tests**, when it wrote any: one read-only command job per
   test, in a prepared checkout of the candidate with the test file added
   (`checkout: { from: "candidate", write: [...] }`), running the profile's
   regression runner on the named test, the same runner and checkout
   preparation as RED and GREEN, under the command id `proof-test` (reserved,
   like `regression`). Since 0.30.0 each test is first formatted with the profile's
   formatter and checked against its testing rules
   ([formatting, testing rules and pinned tests](#formatting-testing-rules-and-pinned-tests-0300)). For `go-test` the test's package is its file's
   directory; for `vitest`, its file. The checkout is the controller's; the
   test never reaches the worktree or the candidate.
6. **Revises once.** When a citation does not verify or a proof test does not
   behave as the arbiter claimed, the graph continues the arbiter's session once
   (`continueFrom`) with the mismatches and the recorded runs. A second failure
   makes the ruling `undecidable`.
7. **Asks the operator** for an `undecidable` ruling or a capped point: a final
   stop that waits for the `design-ruling` approval (below).
8. **Validates Arbitrate.** The `design-ruling` requirement passes on a ruling
   whose citations and proof tests verified, or on the operator's answer to
   this point. The receipt settles the node: the controller opens a supervisor
   episode (`supervisor_node_settled`) whose message carries the validator's
   reason, which names the ruling and the out-edge that fits.

### The arbiter

- **Independence.** A separate read-only agent job (`purpose: "review"`,
  `readOnly: true`) in a fresh session that never wrote, reviewed or verified
  the change: never a continued implementer, reviewer or verifier session, and
  never one of their sessions' forks. The harness may be the same as another
  role's; independence is the session's, not the harness's.
- **Harness and model.** `harnesses.arbiter`, default `codex`, with
  `review.arbiter`, default `{ "model": "gpt-6-astra", "effort": "high" }`;
  every shipped profile (banyandb, banyandb-ql, canopy, graphloom) sets both.
  The job passes them as `harnessOptions.model` and `harnessOptions.effort`.
  Both are carried today: the coding-agent executor's Codex harness takes a
  job's `harnessOptions.effort`, checks it against Codex's reasoning efforts
  (`executors/coding-agent/src/codex-harness.ts:45`, `98-102`), and the Codex
  driver passes it as `--config model_reasoning_effort="high"`
  (`packages/agent-harness/src/codex/driver.ts:51`, `103`). The Codex harness
  serves read-only jobs only (`codex-harness.ts:92`), which the arbiter is.
- **Inputs.** The issue snapshot and its comments (the owners' comments
  included); the pinned [context documents](#context-documents) and the
  profile's principles file (`review.principles`, read at the base like a
  context document and handed over the same way); the finding with the
  reviewer's claim, every verifier verdict and witness, the fixer's argument
  when it raised the conflict, and the issue's history; the candidate code (it
  reads the worktree); every holding ruling, so it does not contradict one.
- **Proof tests.** It may write proof tests: at most two files, returned in its
  result as `{ path, content }` with the test's name, whether it must `fail` or
  `pass` on the candidate, and what that shows. It cannot run them: its session is
  read-only (since 0.48.1 the assignment says so), and only the graph's checkout
  run (step 5) counts. A path must be a test path under the profile's
  `testPaths`, relative, without `.` or `..` segments, outside `.git`, at most
  64 KiB, and not a path the candidate changes.
- **Result contract `design-ruling-v1`** (`evidenceKind: "other"`, so it never
  counts as the code review's independent review evidence):

```text
finding:     "F5"                         the point it rules on
ruling:      "implementation-stands" | "review-stands" | "undecidable"
summary:     one paragraph
design:      [{ source, quote, says }]    1 to 5; source is "issue", "comment:<n>" (the nth comment
                                          of the snapshot), "doc:<name>" (a context document by its
                                          source name) or "principles"
code:        [{ path, line, quote }]      1 to 5; lines of the candidate
proofTests:  [{ path, name, content, expect: "fail" | "pass", shows }]    0 to 2
undecidable: { question, implementation, review }   for "undecidable" only: the question for the
                                          operator and the best case for each side
```

- **Rules.** `implementation-stands` and `review-stands` need at least one
  design statement and one code citation, all verified, and every proof test's
  run as claimed. A ruling grounded only in the arbiter's own view of good
  design is not a ruling: a statement must quote the issue, its thread or a
  pinned document. `undecidable` needs the question and both cases.

### Verifying quotes and citations

The checks reuse what the review graphs already do:

- **Design quotes** follow the necessity answer's rule in the PR intake review
  ([N1](design-pr-intake-review.md#56-the-necessity-question-n1)): every quote
  matches the pinned text it names. The texts are already evidence (the issue
  snapshot, the comments, the context documents and principles file pinned
  with their blob sha or SHA-256), so matching is a pure function in the
  validator: the quote, whitespace collapsed, at least eight characters,
  appears in that text. A quote from a source the run did not pin never
  matches.
- **Code citations** use `quoteMatches` (`src/review-common.ts:60`), the rule
  for refutation quotes: the quote appears within three lines of the cited line
  in the observed candidate file, with the same path rules.
- **Proof tests** use the RED contract for `fail` (the named test failed by
  assertion, the package built, no panic, no timeout, no file changed) and, for
  `pass`, the named test ran and passed with the run otherwise clean.

### The operator

The graph declares one approval
([operator approvals](design-typescript-core.md#17-operator-approvals-and-their-inputs)):

```ts
{ id: "design-ruling", stageId: "arbitrate",
  description: "Rule on a design question the arbiter could not decide",
  inputs: [
    { name: "finding", pattern: "[FI][0-9]+", required: true, description: "The design point the blocker names (F<n> or I<n>)" },
    { name: "ruling", pattern: "implementation-stands|review-stands", required: true, description: "Which design stands" },
    { name: "note", description: "The design basis, in a sentence or two" },
  ] }
```

When a point needs the operator, the graph stops with `retryable: false`,
reason `design ruling needs the operator`, and a blocker that states the
question, the two commands, and both cases with their citations:

```text
graphloom resume <run> --approve design-ruling --input finding=F5 --input ruling=review-stands --input note="…"
graphloom resume <run> --decline design-ruling --reason "…"
```

The approval lifts the final stop. An approval naming another finding than the
one waiting stops again, naming the expected one; so does an approval of the
waiting point that gives no ruling (the controller refuses one since 0.28.0,
when `finding` and `ruling` became required, but a run may hold one recorded
before), saying the ruling is missing. The newest approval is the one read, so
the operator's complete approval after it settles the point. The approved answer is the
ruling, decided by the operator, with the note as its basis. A **decline**
defers the point: the finding stops blocking, becomes `deferred`, and the pull
request lists it as an open design question with both cases. Either way the
validator passes and the node settles.

This approval is the graph's question, asked from inside Arbitrate. A question
the supervisor itself still has for the operator (once Arbitrate cannot be
entered, say) is a supervisor stop with a question, answered with `resume <run>
--answer <id> --text "…"`: the run continues from its state and receipts in a
supervisor episode that starts with the answer, with no new run
([core §19](design-typescript-core.md#19-questions-a-supervisor-stop-asks-the-operator)).
The plugin maps nothing from such an answer; a ruling still comes only from
Arbitrate.

### Leaving Arbitrate

The supervisor reads the ruling and leaves along an out-edge:

| Ruling | Out-edge | What happens next |
|---|---|---|
| `implementation-stands` | `arbitrate → review` | Review runs (a reentry of Review runs a new pass even on an unchanged change); the pass gets the ruling and must not raise the point; the finding is dismissed by the ruling |
| `review-stands` | `arbitrate → fix` | A new Fix attempt; the finding is confirmed with the ruling as its witness and goes to the fixer, which may not contest it again |
| declined (`deferred`) | `arbitrate → review` | Review runs; the finding no longer blocks |

What each exit costs depends on where the point came from
([topology §5.2](design-graph-topology.md#52-operations)):

| Entered from | Exit to Fix | Exit to Review |
|---|---|---|
| Fix (the fixer's conflict; the live path ends at an accepted Fix) | A reentry of Fix: one `corrections` | A forward move along `fix → review`: no correction; Review's first visit on this lap, on Fix's receipt |
| Review (the verifier's conflict; the path ends at Review) | A reentry of Fix: one `corrections` | A reentry of Review: one `corrections` |

No new edge is needed for the fixer's path: `arbitrate → fix` and
`arbitrate → review` cover both rulings, and the exit to Review from a Fix-time
entry is admissible because `fix → review` is a route from the path's last
node, Fix, which holds its receipts.

### Rulings in the ledger

The findings ledger stays a pure function of evidence. It gains **rulings**,
`R1`, `R2`, … in the order of the Arbitrate receipts: each names its finding,
its decision, who decided (the arbiter's harness and model, or the operator),
its verified design statements and code citations, its proof tests with their
recorded runs, and the receipt that accepted it. A ruling counts only when a
receipt of `design-ruling` was minted on its evidence under the currently
admitted `design-ruling` binding (receipts and the admitted bindings reach
validators as `ValidationInput.receipts` and `ValidationInput.validatorBindings`,
[topology §5.4](design-graph-topology.md#54-a-supervisor-only-nodes-receipt-as-evidence)).

Rules 6 to 8 join the [monotone rules](#monotone-rules):

6. **A ruling holds while every code line it cites matches the candidate.**
   Under `implementation-stands` the finding is dismissed, citing the ruling;
   raised again with its name, it stays dismissed while the ruling holds. A new
   comment on the same point is verified as usual; the verifier is given the
   rulings and refutes it citing the ruling (`ruling: "R1"` on the verdict),
   and the refutation's quotes are the ruling's code citations, matched as
   usual. Under `review-stands` the finding is confirmed with the ruling as its
   witness. An operator's ruling holds for the rest of the run.
7. **One ruling per design point.** A finding with a holding ruling is never
   arbitrated again. When a ruling's cited lines change, it lapses; the finding
   is verified again, and a new conflict about it may be arbitrated again and
   counts toward `review.maxRulings`.
8. **Only quoted design grounds a ruling** (the arbiter's rules above), and only
   a ruling or verification dismisses a finding.

Every review pass assignment lists the holding rulings beside the settled
findings, and says the reviewer must not raise them again unless their cited
lines changed. The verifier gets them too. The fixer's feedback lists
`review-stands` rulings with the finding they confirm, and
`implementation-stands` rulings as code it must not change for that point.

**The issues file** gains two statuses and two actors:

| From | To | Actor | When |
|---|---|---|---|
| `open`, `reopened` | `design-conflict` | fixer | the fixer contests the issue, with its argument as the note |
| `design-conflict`, or (new) | `dismissed` | arbiter or operator | `implementation-stands` |
| `design-conflict`, or (new) | `open` | arbiter or operator | `review-stands` |
| `design-conflict`, `open`, `reopened`, or (new) | `deferred` | operator | the operator declined the point |
| `design-conflict` | `fixed` | fixer | the supervisor sent Fix back without a ruling and the fixer fixed it |

"(new)" is a disputed finding, which has no issue until it gets a verdict or a
ruling. Each issue gains `ruling` (`R<n>`) when one holds; like `severity`,
only the graph sets it. `deferred` never blocks, and a later pass that names a
deferred finding leaves it deferred. A ruling lapses (the finding and its
issue lose `ruling`) when a pass raises a finding a ruling dismissed and the
cited lines no longer match, when a pass on a later candidate sees a
`review-stands` ruling's cited lines (as observed there) no longer match, or
when a finding a ruling confirmed regresses after a fix. A validator sees only
a candidate's latest review pass; a ruling or deferral on a finding that view
never saw raised waits for the first comment naming the finding and applies
to it then, and a validator orders its `history` and `evidence` by the run's
record sequence, so the graph and the validators read the same rulings.

**The pull request body** gains "Design rulings": each ruling with its finding,
decision, decider, the quoted design statements with their sources, the code
citations, and the proof tests with their results; and "Open design questions":
each deferred point with both cases.

### Profile

| Field | Meaning | Default |
|---|---|---|
| `harnesses.arbiter` | The arbiter's harness; any harness, its session fresh (above). Since 0.45.0 also its model and effort, which [win over `review.arbiter`](#model-and-effort-per-role-0450) | `codex` |
| `review.arbiter` | `{ model, effort? }`: the arbiter's model and reasoning effort, passed as the job's `harnessOptions` | `{ "model": "gpt-6-astra", "effort": "high" }` |
| `review.maxRulings` | Arbiter rulings per run before every further conflict goes to the operator; 0 sends each to the operator | 3 |
| `review.principles` | `{ path, ref? }`: the project's design principles file, read at `ref` or the pinned base | none |

Arbitrate's `maxVisits` is `review.maxRulings + 3`: three more points the
operator rules on after the cap. Past it the supervisor cannot enter, and its
remedies are reentering Fix or stopping for a maintainer. `agentRoles` adds
`{ role: "arbiter", access: "read", setting: "harnesses.arbiter" }`, with no
`distinctFrom`, so `graphloom doctor --task` checks the harness.

### Requirements and validators

- Arbitrate's requirement `design-ruling`: "An arbiter that neither wrote nor
  reviewed the change ruled on the design point with statements quoted from the
  issue, its thread or the pinned documents, code citations that match the
  candidate and proof tests whose recorded runs behave as claimed; or the
  operator ruled on the point or declined it." Validator `design-ruling` v1.
  The requirement declares `identityArtifactSchema: "design-ruling-v1"`: its
  receipt holds while the newest ruling and the files the visit observed stand,
  not only while the whole candidate does, so a fixer's later edit elsewhere
  leaves it valid. Whether a ruling still holds for the code is rule 6's, not
  the receipt's.
- `code-review` declares `prerequisiteRequirementIds: ["design-ruling"]`, so a
  qualified replacement of the ruling validator invalidates code review
  receipts that relied on rulings. Its validator, now `open-code-review` v3,
  honours holding rulings and deferred points in the acceptance rule: a
  dismissal by ruling counts as dismissed, a deferred finding does not block,
  and a design conflict without a ruling blocks.
- Contracts: `finding-verification-v2`, `design-ruling-v1`.
- The requirement set and statements change, so 0.17.0 is a new graph
  definition; existing runs stay on 0.16.

### Budgets

An arbitration costs one arbiter job, at most one continuation, one
observation, up to two proof checkouts, and the supervisor's two episodes
(entering and leaving). The arbiter's model calls draw from
`agentInvocations` like any agent job's. The shipped profiles keep their
measured budgets until a live run measures arbitration.

### Rehearsal and qualification

Rehearsal scenarios, with the scripted supervisor's `enter` and `reenter`:

- `arbitrate-review`: the verifier marks a finding design-level, the graph
  offers Arbitrate as required before a stop, the scripted supervisor's first
  decision, a stop for a user ruling, is refused in-turn (0.21.0), it
  enters Arbitrate, the arbiter rules `implementation-stands`, the supervisor
  leaves to Review, the next pass is clean; expect `succeeded` and
  `expect.path` `["fix", "review"]`.
- `arbitrate-fixer`: the fixer contests a finding and fixes another; Fix is
  accepted and the graph hands over from Fix; the arbiter rules
  `review-stands`, the supervisor leaves to Fix, the fixer fixes it.
- `arbitrate-fixer-stands`: the same hand-over from Fix; the arbiter rules
  `implementation-stands`, the supervisor leaves to Review as a forward move
  (no correction spent), the pass is clean; expect `succeeded`.
- `arbitrate-operator`: the arbiter returns `undecidable`; expect `stopped` with
  reason `design ruling needs the operator`. The stop is final and waits for the
  declared `design-ruling` approval inside Arbitrate, so the rehearsal's B5
  boundary lists Review's passes and the arbiter's result as pending on the
  operator rather than as results that never minted a receipt
  ([rehearsal §4.7](design-graph-rehearsal.md#47-evaluation-and-verdict)), and the
  verdict is `ready`. The scenario scripts the supervisor up to the stop and
  rehearses each answer the blocker names
  ([rehearsal §4.4](design-graph-rehearsal.md#44-scenarios)):
  `ruling=review-stands` leaves to Fix, where the fixer fixes the confirmed
  finding and the next pass resolves it; `ruling=implementation-stands` and a
  decline leave to Review, whose next pass is clean. Each succeeds with a
  `ready` verdict, resumed directly (`resume --rehearsal`) and through the hub;
  the scripted supervisor continues at its leave (it does not replay its
  `enter`).

As implemented, `arbitrate-fixer` and `arbitrate-fixer-stands` start from a
first round that confirms two findings, which the graph sends back to Fix
itself; the fixer fixes one and contests the other. Their issues-file edits
are scenario effects the real diff accepts. The scenarios belong to the
go-test profiles' rehearsal and run with `--commands run`, so the proof test
runs under `go test`.

Qualification cases for `design-ruling`: a verified ruling passes; a quote not
in the pinned text, a code citation that does not match, a missing design
statement, a proof test whose run contradicts its claim, and an arbiter session
that continued another role's each fail; an operator answer for the waiting
finding passes, one for another finding does not. Graph tests cover the
hand-over from Fix (only after Fix is accepted; a failing Fix check is
corrected first) and from Review, the cap, the revision, a ruling's lapse when its
lines change, the issues-file moves and the pull request sections.

### Implementation plan

The core pull requests come first, in the
[topology plan](design-graph-topology.md#13-implementation-plan): SDK and
controller traversal, supervisor-only nodes, resume and repair over a topology,
`CheckoutSpec.write`, the supervisor, then the CLI and rehearsal. Then one pull
request, **issue-fix 0.17.0**:

1. the topology (three nodes, four edges, start, terminal), stage selection by
   the live path, `sdkProtocol: 2`, the graph's reentry along `review → fix`;
2. `finding-verification-v2`, the fixer's hand-over from an accepted Fix and
   the verifier's from Review;
3. the Arbitrate node: the arbiter job and `design-ruling-v1`, quote and
   citation checks, proof checkouts, the revision, the `design-ruling` approval;
4. rulings in the ledger and the issues file, the pass, verifier and fixer
   assignments, the pull request sections, `open-code-review` v3;
5. the profile fields, and `harnesses.arbiter: codex` with `review.arbiter:
   { model: "gpt-6-astra", effort: "high" }` in the banyandb, banyandb-ql,
   canopy and graphloom profiles;
6. rehearsal scenarios, qualification cases, graph tests, the regenerated
   manifest, and this section's status.

All six steps landed in 0.17.0.

### Open questions

None. The version is settled: 0.17.0 takes Arbitrate. The
[code quality gates](#code-quality-gates) moved to 0.18.0, then to a later version when 0.18.0 took [test-first fixes](#test-first-fixes-of-behavioral-findings-0180).

## Test-first fixes of behavioral findings (0.18.0)

Status: implemented in issue-fix 0.18.0, 2026-11-28. The code is
`src/test-first.ts` (the reproduction result, its checks and the job that runs
a regression test), the ledger in `src/findings.ts` (`needsReproduction`,
`applyReproduction`, `regressionHolds`), `testFirstStep` and `regressionStep`
in `src/graph.ts`, the code review validator in `src/validators.ts`, and the
arbiter's assignment in `src/arbiter.ts`.

### The rule

The owner decided it, and it is encoded as stated:

1. **Scope: behavioral findings only.** A finding about runtime behaviour a
   test can show: wrong output, a crash, a race, a leak, error handling.
   Findings about the design, documentation, style or naming, or a missing
   test, keep their handling. Design-level findings keep going to
   [Arbitrate](#arbitrate-designed-for-0170).
2. **Test-first fix.** A confirmed blocking behavioral finding still blocks,
   but Fix first adds a test that fails on the reviewed change and then makes
   it pass. Each fix of such a finding comes with that regression test.
3. **Cannot reproduce.** When the implementer cannot produce a failing test,
   it reports the attempt (what it tried, the test it wrote, what it
   observed) instead of changing code for that finding. The finding then goes
   to the arbiter, along the existing path the supervisor enters, where the
   arbiter may run proof tests. `review-stands` sends it back to Fix;
   `implementation-stands` dismisses it.

No node, edge, requirement, statement, validator binding or route action is
added.

### Who classifies a finding as behavioral

The verifier does, because it judges each finding against the code with its
own witness. `finding-verification-v2` gains `behavioral` (boolean, required
like every property), and the verifier's assignment states the scope above.
The reviewer's `category` reaches the verifier inside the finding's text as a
hint. `parseVerification` keeps `behavioral` only when it is `true` and the
verdict is not `designLevel`, so a design-level finding is never behavioral.
The ledger keeps the latest verdict's value on the finding (`behavioral`),
and a ruling does not change it. A finding verified without the field is not
behavioral and keeps today's handling.

The contract keeps its name. A run keeps the result contracts it pinned at
intake, and `--update-plugin` refreshes neither them nor anything else
outside the plugin's code. A 0.17 run moved onto 0.18 therefore keeps the
`finding-verification-v2` schema without `behavioral`: its verifier never
judges a finding behavioral, and every finding keeps the handling it had.
Renaming the contract would have refused the next verification job of such a
run, because the name would not be declared in its pinned definition. The
requirement statements and validator bindings are unchanged, so the update is
admitted.

### Reproduction

A finding **needs a reproduction** when it is confirmed, behavioral, no
ruling holds for it, and it has no regression test on the change it was last
confirmed on (`needsReproduction`). When Review sends Fix back (the graph's
reentry or the supervisor's), and before the implementer's run that answers
the reentry, the graph:

1. **Asks for the tests.** It dispatches one read-only `verify` job on the
   implementer's harness, continuing its session (job key `implementer`),
   with the findings and their witnesses. The worktree stays the reviewed
   change, whose diff it gets as a file. It has no shell, so it runs no test
   itself (0.46.0), and returns `finding-reproduction-v1`:

   ```text
   reproductions: [{ finding: "I3",
                     outcome: "reproduced" | "cannot-reproduce",
                     test: { path, name, content },   the tried test for cannot-reproduce; empty strings when none
                     attempt,                          what the test shows, or what it tried
                     observed }]                       the assertion it expects to fail, read from the code
   ```

   `path` is a new file at a test path the change does not touch, and `name`
   is the test as the profile's regression runner selects it. The runner is
   picked as for the arbiter's proof tests (`proofTestRef`): the first of the
   profile's runners that selects the file and the name; for `go-test` the
   package is the file's directory, for `vitest` the file.
2. **Runs each test on the reviewed change.** One read-only command job per
   test (since 0.49.0 [per batch of tests](#regression-tests-in-batches-0490)), `finding-test` (a reserved command id), in a prepared checkout of
   the candidate with exactly that file added
   (`checkout: { from: "candidate", write: [{ path, content }] }`). The
   candidate is still the reviewed change, so this checkout is the reviewed
   change with only the test added. The checkout record digests the written
   bytes (`written[].digest`), so the ledger matches the run to the test.
3. **Judges the run** (the ledger, `applyReproduction`), by the RED contract
   the arbiter's proof tests use (`proofProblem`): the test failed by
   assertion, the package built, no panic, no timeout, no file changed. Then
   the test becomes the finding's **regression test** (`reproduction`: the
   test, the reviewed change's digest, the run). A test that passes there, or
   fails any other way, does not reproduce the finding, and neither does a
   test that cannot be added (not a test path, a path the change touches,
   over 64 KiB). Such a test counts as an attempt that did not reproduce the
   finding, with the run's result as what was observed.

Then the implementer's run gets each finding with its regression test and
the file's content, and is told to add the file byte for byte and make it
pass.

### Fails before, passes after: checked, not trusted

- **Before**: the `finding-test` run in step 2, on the reviewed change's
  digest, with the claimed bytes added. The implementer's own `observed` is
  never evidence.
- **After**: on every Fix candidate, once its other checks pass, the graph
  observes each regression test's file and runs the test in a plain checkout
  of the candidate (`regressionStep`). The test holds when the file is part
  of the change with exactly the bytes that failed (the observed bytes
  digest to the written digest) and the run passed clean. A missing, edited
  or failing test is a Fix correction like any failing check
  (`MAX_FIX_CORRECTIONS`, then the supervisor), so code review does not run
  on a change without its regression tests. Fixed findings keep theirs, so
  the delivered change carries every one.
- **The ledger** counts a finding with a regression test as fixed only on a
  candidate where its test holds: a pass that says `resolved` elsewhere
  leaves it confirmed. The `open-code-review` validator (still v3) reads the
  profile from the task config to judge the runs, and fails when a fixed
  finding's regression test does not hold on the current change. Its
  statement already requires that no finding is "confirmed and unfixed".

### Cannot reproduce: the hand-over to the arbiter

A `cannot-reproduce` entry, or a test that does not fail on the reviewed
change, records the attempt on the finding (`unreproduced`) and disputes it.
The implementer's run is told to change no code for it. A disputed finding is
a design conflict (`designConflicts`), raised in Fix like the fixer's own
conflict. Once Fix is accepted on its other work, the graph returns
`supervise` from Fix, with the same hand-over as the fixer's conflict and the
attempt in its reason. The supervisor can enter Arbitrate.

The arbiter's assignment states the test-first rule and the attempt (what was
tried, the test, what was observed). It asks for `review-stands` with a
proof test that must `fail` when the finding is a real defect, and for
`implementation-stands` when it does not hold. The ruling's requirements are
unchanged ([the arbiter](#the-arbiter)), and the arbiter's proof tests run as
before.

- `implementation-stands`: the finding is dismissed by the ruling, and the
  supervisor leaves to Review (a forward move from an accepted Fix).
- `review-stands`: the finding is confirmed with the ruling as its witness,
  and the supervisor leaves to Fix (one correction). Its regression test is
  the ruling's proof test that failed by assertion as claimed: the
  implementer adds it byte for byte and makes it pass, checked as above. A
  ruling without such a test (the operator's, or one with only `pass` proof
  tests) leaves the finding to be fixed as before.
- A decline defers the point, as for any design conflict.

### No loop

- A finding with a holding ruling never needs a reproduction again: Fix sends
  a review-stands finding back once, with the ruling's proof test as its
  failing test, and the review loop's own rules and caps apply from there.
- Reproduction jobs per Fix attempt, on one reviewed change:
  `MAX_REPRODUCTION_RUNS` (2). The second carries why the first could not be
  used (a job that did not finish, a result that cannot be read, a finding
  without an entry). After two, the graph hands the findings to the
  supervisor. A supervisor reentry starts a new attempt.
- A regression-test job that the controller refuses (a path the base already
  holds, for example) goes to the supervisor.
- A reproduction that wrote to the worktree goes to the supervisor: the
  change the test must fail on is gone. A finding confirmed on a change the
  worktree has since left by other means (the supervisor's own work) keeps
  today's handling.
- Arbitrate's existing bounds hold: one ruling per design point,
  `review.maxRulings`, the node's `maxVisits`, and the corrections budget.
- A finding confirmed again on a later change, such as one the reviewer still
  sees after the fix, needs a new reproduction on that change.

### Ledger, issues file and pull request

- Findings carry `behavioral`, `reproduction` (the regression test, the
  reviewed change, the run, and who wrote it: the implementer or the ruling
  `R<n>`) and `unreproduced` (the attempt). A new verdict clears the attempt.
- Each issue of the issues file shows `regressionTest`, set only by the graph
  like `ruling` (a fixer's edit to it is rejected): the test and the change
  it failed on, or `not reproduced: …`.
- The pull request gains "Regression tests": for each behavioral finding,
  either its test that failed on the reviewed change and passes with the fix
  (and, for a ruling's test, which ruling), or the attempt that did not
  reproduce it and the ruling that settled it.

### Budgets

A behavioral finding costs one read-only agent job (shared by every finding
of the round), and two `finding-test` runs per regression test: one on
the reviewed change and one on each Fix candidate, which share checkout jobs
since [0.49.0](#regression-tests-in-batches-0490). The shipped profiles keep
their measured budgets until a live run measures test-first.

### Regression tests in batches (0.49.0)

Status: implemented in issue-fix 0.49.0, 2027-01-02, after one live run spent
118 of its 250 jobs on 59 regression test jobs (21 on reviewed changes, 38 on
Fix candidates): every pin is proven again on each candidate, and a checkout
job costs two of the run's jobs. No test ran twice on the same bytes, so there
was nothing to cache. The code is `testBatch`, `findingTestBatchJob`, `redRun`,
`greenRun` and `ranInBatch` in `src/test-first.ts` and `testRun` in
`src/graph.ts`.

- **The batch.** Every test waiting for a run goes into one checkout job, one
  command each (`finding-test-I<n>`), with `continueOnFailure`. On the reviewed
  change the checkout adds exactly the batch's test files; on a Fix candidate
  it adds nothing. A batch holds at most 16 tests (the command executor's
  commands per job and the checkout's added files) and at most four hours if
  every test timed out, so 8 tests at the shipped 30 minutes each. Two tests
  with the same command, or on the reviewed change with the same or a nested
  path, never share a checkout. A single waiting test runs as before.
- **What the controller gives each command**: its own report file, timeout and
  evidence record. Files left changed accumulate: one test's are on the record
  of every later test in the checkout.
- **Proof on the reviewed change.** A batched run counts only when it is a
  clean proof: the test failed by assertion, finished, and no file was
  changed. After anything else the test runs alone, and only that run can say
  that it does not reproduce the finding: a neighbour that does not build (Go
  compiles a package's test files together) costs nobody a reproduction.
- **Proof on the candidate.** A batched run counts when it passed clean or
  failed clean by assertion, which goes back to the implementer at once. After
  any other (a timeout, files changed, a panic) the test runs alone first.
- **A batch whose job failed** (a file the checkout cannot take, a stopped
  command) is not escalated by the graph, which runs the tests still waiting
  alone; a test that cannot run alone is escalated as before. The controller
  still starts a recovery episode for the failed job, as for any check job.
- **One judgement.** The ledger, the graph and the code review validator all
  read `redRun` and `greenRun`, so they accept the same runs. A run with the id
  `finding-test` (a test alone, and every run before 0.49.0) is judged as it
  always was.

What a clean batched proof on the reviewed change shows is slightly weaker
than a run alone: the other findings' test files are in the checkout too. The
runner selects the test by name, so another file could matter only through
package-level code (an `init`, a `TestMain`). A file Git ignores that one test
leaves behind is not a recorded mutation, so a later test in the checkout could
see it, as it would in the repository's own full test run. The proof that an
operator's approved version fails with the fix reverted stays one job per finding, because
each has its own revert patch.

### Verification

Graph tests (`test/arbitrate.test.ts`, "behavioral findings are fixed
test-first") run the controller stand-in through:

- the classification: `behavioral` is parsed, never together with
  `designLevel`, and the schema requires it;
- a reproduced finding: the read-only reproduction before any code change,
  the test run on the reviewed change with only it added, the fix carrying
  it, its passing run, the fixed finding, the issue's `regressionTest` and
  the pull request section; and the code review validator failing the same
  change without the passing run;
- a fix that leaves the test out, which is sent back;
- a test that passes on the reviewed change, which does not count: the
  finding goes to the arbiter, whose review-stands proof test becomes the
  regression test the next fix carries;
- `cannot-reproduce`, handed over from Fix, with the attempt in the
  arbiter's assignment, ruled implementation-stands and dismissed;
- findings not judged behavioral, and verdicts without the field, which
  keep today's handling;
- two reproductions with no answer, which go to the supervisor.

"Pinned regression tests run in batches" covers 0.49.0: the jobs dispatched for
several findings, the split at both bounds, clashing paths and commands, a file
that does not build, a changed file and a timeout on each half, a failing test
sent back without a second run, a batch whose checkout failed, the validator on
a batch, and evidence recorded one test per job.

The rehearsal scenarios' verdicts declare `behavioral: false`, so they
rehearse the paths they did before. No rehearsal scenario covers test-first
yet.

## Formatting, testing rules and pinned tests (0.30.0)

Status: implemented in issue-fix 0.30.0, 2026-12-05, after two live runs on
one repository. In the first, an arbiter's `review-stands` proof test became a
behavioral finding's regression test byte for byte, but its bytes were not as
the repository's formatter leaves them (padding on struct-field lines); the
repository's lint ran the formatter, so the change could not keep the pin and
pass lint, and the run stopped on the implementer's `blocked` record with the
question in prose and no command to answer it. In the second, the same
conflict reached the operator as a supervisor's question; the answer asked for
the remaining design conflicts to be ruled first, and the next episode could
not enter Arbitrate, because no handover in it offered the node. Both runs'
proofs also tested a service's behaviour against a substitute, which that
repository's rules forbid.

The code is `src/format.ts` (formatter jobs and the formatted form of a
content), `src/proof-rules.ts` (the testing-rules check), `src/pin-conflict.ts`
(the `regression-test` approval), `regressionState` in `src/test-first.ts` (the
pin comparison), `judgeArbiterRun` in `src/arbitration.ts`, and the profile
fields in `src/profile.ts`.

### The formatter

The profile's `format` entries are data: a formatter is whatever command the
repository uses, never one GraphLoom knows. To format a content as the file
`path`, the graph runs a read-only command job in a prepared checkout of the
candidate. Its first command (`pin-format-write`) writes the content beside
`path` under a name of its own that keeps the file's base name
(`<dir>/graphloom-format-<12 hex>-<base>`, so it never collides with a file the
candidate has and keeps the extension a formatter may read); a command, not the
checkout's own `write`, so the copy is not there while the profile's
preparation runs (a preparation that compiles the package would otherwise see
the test twice). The job then runs each matching entry with `{file}` replaced
by that path (`pin-format-1`, `pin-format-2`, …) and copies the file to its
report (`pin-format-read`). The formatted form of a content is a pure function
of evidence: the newest such job on exactly its bytes, on the candidate being
checked (the formatter's configuration and version are the candidate's, so the
pinned content and the change's file are always formatted under the same
ones). A content that a job on that candidate returned as the formatter's
output counts as formatted (formatting it again changes nothing). A formatter
that fails, or output larger than a report, leaves the content as it is.

### Formatted before a proof test is pinned

Inside Arbitrate, after the arbiter's citations verify and before its proof
tests run (step 5), the graph formats each proof test whose path a formatter
matches. The proof test then runs with the formatted bytes, and a
`review-stands` ruling's proof test becomes the finding's regression test with
those bytes, so the bytes the implementer must keep are the bytes that failed.
The arbiter is told the formatter and that it runs; the `design-ruling`
validator is inconclusive until the formatting ran, as for a proof test that
has not run. With no formatter declared, nothing changes.

### A pin compares formatted forms

A behavioral finding's regression test is pinned (its file is part of the
change, and the test passes there). Since 0.30.0, when the change's file
differs from the pinned bytes and a formatter matches the path, the graph
formats both, the pinned content and the change's, and the pin holds when the
two formatted forms are equal: only tokens and values are pinned, never
layout. When they differ, the correction names the first differing line and
says that only formatting may change. With no formatter declared, the bytes
must match exactly, and the correction says so and names the profile field
that would allow a formatter's changes. GraphLoom does not guess at
whitespace: without a declared formatter it cannot know which differences are
layout in a given language.

### Testing rules and integration tests

`testing.rules` are the repository's own words, given to the planner, the
implementer (with `planning.notes`), the reproduction and the arbiter. When
the profile declares rules or integration tests and a ruling has proof tests,
an independent read-only agent on the verifier's harness checks each proof
test against them before it runs (result `proof-rules-v1`: per test, whether
it complies, the rule it breaks, and why). A breach is a problem of the
ruling, which goes to the arbiter's one revision like a citation that does not
match, and a second failure goes to the operator. The check judges what a test
does, not its style; the rules, not the graph, say what is forbidden.

`testing.integration` describes the repository's integration tests (since
0.31.0 the same can be written as a [`regression.runners`](#several-runners-selected-per-test-0310)
entry, which also lets other tests use another runner kind):
`names`, a regular expression a test's name matches when it is one (such as
`^TestIT`), `wrapper`, an argv, and `convention`, how such a test is written.
Every run of a named test whose name matches (RED, GREEN, a finding's
regression test, a reproduction, a proof test) runs the wrapper with the
regression runner's own argv appended: the wrapper starts what the test needs
(a database in a container, say), runs the appended command (`"$@"` in a
`sh -c` wrapper), keeps its exit status and report file, and cleans up after
itself. The agents are told the convention, so a reproduction or a proof test
of a service's behaviour can run against the real service. Containers the
wrapper starts are the wrapper's to remove (a `trap` on exit); a job that
reaches the host's Docker needs the operator's runner config to expose it
(`confinement.exposeHostSockets: ["docker"]`), and such containers run outside
the run's memory limit, so a wrapper should bound them itself.

### When a pin conflicts with the checks

When the change cannot keep a pinned regression test together with the
repository's checks (a lint rule against the test's own tokens, say), the
operator decides through the declared approval:

```ts
{ id: "regression-test", stageId: "fix",
  description: "Take the change's version of a pinned regression test the change cannot keep together with the repository's checks, once it fails by assertion with the finding's fix reverted and passes with it (decline: keep the pinned bytes)",
  inputs: [
    { name: "finding", pattern: "[FI][0-9]+(,[FI][0-9]+)*", required: true, description: "The finding(s) whose regression test the blocker names (F<n> or I<n>), several separated by commas" },
    { name: "note", description: "Why, in a sentence or two; the implementer and the pull request are told" },
  ] }
```

The graph stops for it, final, with reason `regression test pin needs the
operator` and a blocker that names the two commands first, when the
implementer returns `blocked` and its record names a pinned test's file (the
file is observed first), or when the corrections run out on pinned tests whose
files differ from the pin. The approve command names every such finding
(`--input finding=I2,I9,I12`); the operator may name only some. The implementer
is told to do the first rather than change a pinned test's tokens. A decline
keeps the pinned bytes, drops approvals not yet proven, and gives the
operator's reason to the implementer, which continues. Before 0.30.0 a
`blocked` record always stopped with the record's question as prose.

#### An approval moves the pin to a proven version (0.34.0)

From 0.30.0 to 0.33.0 an approval took the file as the graph had last observed
it before the approval, on any candidate, unproven. In hub run `hub-a8de8d2b`
the base removed the API three pinned tests called; the implementer ported
them (they passed, and failed without the fix), was told to keep the pins, put
the pinned bytes back and reported `blocked`. The graph observed those bytes on
that candidate and stopped; the approval of I2 took them, so it moved nothing.
The implementer then went back to its ported version, a candidate whose files
the graph had observed before the approval; with the corrections spent, the
pin check stopped at once naming I2 again. The approval of I9 took the bytes
last observed before it, again that blocked candidate's pinned bytes, and the
run stopped with the same blocker.

Since 0.34.0:

- **Each named finding's approval is pending** until the change's version of
  its file is proven. The `finding` input is one finding or a comma-separated
  list (pattern `[FI][0-9]+(,[FI][0-9]+)*`; the CLI refuses an input given
  twice, so a list is one value). Each finding's pin moves on its own: a stop
  after an approval names only the findings still differing.
- **Proven like the pin was.** A pinned test failed by assertion on the
  reviewed change with only it added and passes on the fix. Once the change
  has moved on (onto a new base, say), the reviewed change cannot run a test
  written for the change's API, so the change's version is proven where the
  finding is not fixed on the change itself: the graph runs the test
  (`finding-test`, by its pinned name, through `sh` with `graphloom-pin-F<n>` as
  its `$0`, so each run names the finding whose proof it is, even when two
  findings share a test file) in a checkout of the current change with the
  finding's fix reverted, and it must fail by assertion. The patch is the
  implementer's: its decision record gives `pinReverts`, one
  `{ finding, patch }` per approved finding, a unified diff that applies in
  reverse to the full candidate and undoes only that finding's fix in
  production code, as the record's `revertPatch` does for the issue's own test
  when RED cannot build on the base. A patch that touches a test file, does not
  apply, or leaves the test passing (or failing any other way) proves nothing.
  Then the version must pass on the change, the pin's usual check, with the
  new bytes.
- **The ledger moves the pin** (`applyPinRed` in `src/findings.ts`) when such a
  run failed by assertion on a candidate whose file is not the pinned bytes:
  the finding's regression test becomes that candidate's file, its
  `approved` records the approval and the run. Until then the pinned bytes
  stand, with the latest refusal and why.
- **Its own bound.** The implementer is asked for missing or unusable patches
  (with the reason) at most twice after the newest approval
  (`MAX_PIN_PROOF_ASKS`), whether or not the Fix corrections are spent; then
  the run stops for the operator again, the blocker naming the findings not
  proven and why. A new approval starts a new count. The proof's runs are
  checks, not corrections.
- **The pull request** says, for a moved pin, that the pinned version failed
  on the reviewed change, that the operator approved the change's version, and
  that it fails by assertion with the fix reverted and passes with it.

The code is `pinProofStep` in `src/graph.ts`, `pinRedRun`, `pinRedProblem` and
`pinRedJob` in `src/test-first.ts`, and `approvedFindings` in
`src/pin-conflict.ts`. Tests: `test/arbitrate.test.ts`, "approving the
change's version of pinned regression tests (0.34.0)".

### Linted pins and findings that must change one (0.50.0)

Decided and built 2027-01-02, after two live runs. In the first a generated
test was pinned with the comment word "cancelled"; the repository's spelling
linter then failed on the file, and the implementer, who may not change it,
added an exception to the linter's configuration, which nothing refused. In the
second I1's pinned test required three injected panics and a later finding,
confirmed and upheld by a ruling, asked to drop the count. The implementer
changed the file, was sent back, restored it and changed it again before the
operator was asked.

**Formatted and linted before it is proven.** A test the implementer returns,
and an arbiter's proof test that is to fail, passes the profile's `format` and
`lint` entries before its RED run (`src/pin-lint.ts`). A linter judges a file
where it lies, so with a matching `lint` entry the file is written at its own
path in a prepared, read-only checkout of the candidate, formatted, linted,
formatted again and read back; what the linters fixed is therefore part of the
bytes that fail and are pinned. With `format` alone the job is the one of
0.30.0.

- **A finding** is an exit code in `findingsExit` together with output that
  names the file. The test is then neither run nor pinned: the implementer gets
  the output with its next reproduction, within the two reproductions a round
  has (the arbiter with its one revision).
- **Anything else is no finding**: another exit code, a timeout, a program that
  is not there, or findings that name only other files. The test goes on as the
  formatter left it, the pin records why no linter judged it, and the
  implementer is told that the repository's own checks are the first to.
- When the tools changed the file, the implementer is handed the pinned one.

For a Go repository that lints with golangci-lint (exit 1 is findings; a
configuration or version problem exits 3):

```json
"format": [{ "paths": ["**/*.go"], "argv": ["gofmt", "-w", "{file}"] }],
"lint": [{ "paths": ["**/*_test.go"], "argv": ["golangci-lint", "run", "--fix", "--new-from-rev=HEAD", "./{dir}"] }],
"lintConfig": [".golangci.yml"]
```

`HEAD` in the checkout is the candidate and the test is not committed there, so
`--new-from-rev=HEAD` reports on the test alone. `{dir}` lints its package: a
linter needs the package to check types.

**The linters' configuration is the operator's.** `protectedPaths` was not
enough, because the implementer opens a protected path itself by giving a reason
(`scopeExceptions`). Whether the issue asks for such an edit is a matter of
reading prose, which the plugin cannot judge, and a model that judges it is the
one that wants the edit. So a changed path under `lintConfig` fails the
write-scope requirement until an `operator-answer` record of the run has a line
`allowEdit: <path>` naming it (several separated by commas). The controller
writes that record only from the operator's own command; no agent, issue or
comment can, and only the exact line counts. When the issue does ask for the
edit, the planner or the implementer returns `blocked` and asks for that answer.
Otherwise the correction tells it to undo the edit, keep the pinned file, and
return `blocked` naming the pinned test, which raises the `regression-test`
approval. The paths are not in the job's own write scope: a breach there fails
the whole job, without a word the implementer could act on.

**A finding that must change a pinned test asks first.** The verifier is given
the pinned files and answers `pinnedTest`: the file that fixing the finding must
change, or "" when the finding only cites it, or can be fixed or added to
elsewhere. It counts only when the finding's comment or a line the verifier
quoted is in that file (`pinDemands` in `src/pin-conflict.ts`), and a ruling that
upholds the finding keeps it.

- On reentry, before any reproduction or work, Fix records the question (a
  read-only command, `pin-conflict`, naming each finding and pin) and stops for
  the existing `regression-test` approval. The blocker names the finding, the
  ruling if one upholds it, and the pin. Review sends such a finding back even
  in a round that did not converge, since the next step is a question.
- **Approved** (`--input finding=` names the pins, not the finding), the
  implementer changes the test, and the [0.34.0 proof](#an-approval-moves-the-pin-to-a-proven-version-0340)
  decides: RED with the pinned finding's fix reverted, then GREEN. An approval
  that leaves out a pin in question is asked again. Nothing approves by itself.
- **Declined**, the finding is `deferred`, as a design point the operator
  declines to rule on: it no longer blocks, nobody is told to change the file,
  and the pull request lists it with the operator's reason. A decline of an
  ordinary conflict with the checks, where no finding was asked about, means what
  it did.
- A review that still sees the finding after an approved change asks again.

`pinnedTest` is a new required field of `finding-verification-v2`, as `behavioral`
was in 0.18.0: a run keeps the contract it pinned, so its verifier never gives
the field. For such a verdict the graph asks when the finding lies wholly in the
pinned file (its comment and every quoted line), or when its comment does and
the implementer changed the file. A pin made before 0.50.0, whose test ran as
it was returned, stays as it is.

### Arbitrate after a supervisor's question

A supervisor's question keeps the offers of the episode that asked it for the
episode that starts with the answer (the controller carries them;
[core §19](design-typescript-core.md#19-questions-a-supervisor-stop-asks-the-operator)).
Before 0.30.0 only the design-conflict handovers offered Arbitrate, so a
question asked from another handover (a Fix that still failed) could offer the
operator "rule on the conflicts first", which the next episode could not do.
Since 0.30.0 every handover from Fix or Review offers Arbitrate while a design
conflict has no ruling, required before a stop only on the conflict's own
handovers, and the supervisor is told to offer only options the next episode
can carry out.

## A maintainer's answer binds the run (0.36.0)

A planner or implementer that returns `blocked` stops `needs maintainer
decision` and asks its draft question as the formal question
`maintainer-decision` ([core §19](design-typescript-core.md#19-questions-a-supervisor-stop-asks-the-operator)).
The operator's `resume --answer maintainer-decision --text "…"` records an
`operator-answer` evidence record and opens a supervisor episode that starts
with the question and the answer. Until 0.36.0 that episode was the answer's
only way back into the run: the plugin read nothing from the record.

### What went wrong (hub run `hub-25f4ea1f`)

The plan named three files under the profile's protected `api/proto` in
`scopeExceptions`. The write scope honoured only an exception naming a
protected path exactly, so the implementer's assignment still said "Do not
change api/proto", and it returned `blocked`: may this run change the three
files, or must they land first? The operator answered that they go in the same
pull request. The supervisor's episode re-entered Fix with the answer in its
reentry reason, but a reentry's reason reaches no assignment: the
implementer's next pass was told only that "the run returned to Fix after a
resume or a supervisor decision", its scope still banned the files, and it
asked the same question again, which the graph asked the operator as a new
`maintainer-decision`.

### The rules

- **Every later assignment quotes the answers.** The planner's first plan,
  its revisions and every implementer pass carry an *Operator decisions*
  block: each answered question and its answer, verbatim (no summary, no
  widening), stated as binding over the plan and the agent's own earlier
  record, with the instruction not to ask it again. A decline answers nothing
  and is not listed. The reentry that follows an answer says the run returned
  to Fix because the operator answered.
- **A record from before the answer is answered by it.** When the newest
  plan or implementer record is `blocked` and predates the operator's latest
  answer, the graph sends that agent back with the answer instead of stopping
  on the record again, whether or not the supervisor re-entered Fix.
- **A re-asked question goes back, not to the operator.** A `blocked` record
  after the latest answer whose question (its draft comment, else its first
  open question, else its summary) quotes no answer, at least eight
  consecutive words of one or all of a shorter one, punctuation around words
  aside, asks an answered question again. The graph sends the agent back with
  the answers once (`MAX_ANSWER_REASKS`); a second such record goes to the
  supervisor with the question and the answer, so the operator is never asked
  the same question twice.
- **A new question is still asked.** A `blocked` record whose question quotes
  an answer stops for the operator as before. The assignment tells the agent
  that such a question must say exactly what is new and quote the answer it
  builds on; the quote is the graph's only test, since whether two questions
  ask the same thing is not decidable from their text.
- **A scope exception may name files under a protected directory.** An entry
  naming a protected path lifts its exclusion, as before; an entry naming a
  path under a protected directory (`api/proto/v1/query.proto` under
  `api/proto`), with a reason, adds that file as a `+path` exception to the
  write scope, so the rest of the directory stays excluded. A path with a
  `..`, `.` or empty segment opens nothing and is a problem of the record.
  The implementer's assignment names the files opened this way apart from
  those a check regenerates.

The topology, the questions and the contracts are unchanged; a run stopped on
an answered question moves onto 0.36.0 with `--update-plugin` together with
the operator's `--answer`.

## Review aligned with pr-review

Status: designed 2026-12-02. Phase 1 (the shared review profile and medium
findings in the last discovery round, decisions B and C below) is built in
0.23.0; phase 2 (decision A) is built in 0.24.0, with the owner's
[answers to the open decisions](#decisions-for-phase-2) and the differences
listed in [A as built](#a-as-built-0240).

### Why

issue-fix's review and [pr-review](design-pr-review-graph.md)'s shared almost
nothing at run time. issue-fix ran one open-code-review pass per round, with
its verifier and the Fix loop, under a profile rule aimed at what the change
breaks that ends "Do not report style". pr-review runs three aspect reviewers
(correctness, maintainability, security) with rule files, gives the
maintainability reviewer deterministic leads (`reuse` from a whole-repository
similarity search, `split-function`, `crap`, `untested-feature`,
`missing-test`), verifies every finding on another harness, reproduces
behavioral ones in a Docker sandbox, and drafts a confirmed `reuse`,
`split-function`, `crap` or `weak-test` finding at P0 by the owner's rule
([pr-review §7.3](design-pr-review-graph.md#73-leads)). The two graphs also
read separate profiles: different rules, and different context documents (in
the case below issue-fix read 4 documents and the intake review 10). And
issue-fix dropped every medium comment: never verified, never tracked.

The evidence is a live pair of runs on a private repository: a pr-review run on
the pull request an issue-fix run had delivered raised about 17
maintainability and duplication findings (3 of them P0 by the lead rule), 2
security judgments, and a medium bug that issue-fix's reviewer had raised
twice and the graph had dropped both times.

### The owner's decisions

Encoded as stated, nothing added:

- **A.** issue-fix's Review stage uses pr-review's leads and aspects
  (correctness, maintainability, security) with the same rules and verifier
  semantics, and the same P0 rule for lead-based findings: a confirmed
  `reuse`, `split-function`, `crap` or `weak-test` finding is P0, and in
  issue-fix it blocks, so Fix resolves it before delivery.
- **B.** One shared review profile: issue-fix and pr-review read the same
  project review rules and context documents instead of two separate profiles.
- **C.** Medium findings are verified and fixed in the last discovery round
  instead of being dropped.

B and C are small and are built first (0.23.0); A is phase 2.

### B: one shared review profile (0.23.0)

**The section.** A profile may carry `projectReview`, the project's review
rules and documents. Its shape is defined once, in the
[review kit](design-pr-review-graph.md#14-the-review-kit)
(`review-kit/src/projectreview.ts`), and every graph that reads it uses that
one parser:

```json
"projectReview": {
  "context": [ { "path": "docs/design/storage.md" },
               { "repo": "owner/design-notes", "path": "docs/plan.md", "ref": "main" } ],
  "designDocs": [ "docs/concept/**/*.md", "docs/design/README.md" ],
  "principles": { "path": "skills/design-principles/SKILL.md" },
  "rules": {
    "correctness": [ { "path": "**/*.go", "rule": "Beyond the diff's own correctness, review what the change breaks: …" } ],
    "maintainability": [ { "path": "banyand/**", "rule": "…" } ],
    "security": []
  }
}
```

| Key | Meaning | Checked as |
|---|---|---|
| `context` | Documents every review of the project defers to: `{ repo?, path, ref? }`, a file of the target repository without `repo`, else one of another repository at `ref` | issue-fix's `issues.context` rules: repository-relative paths, `ref` only with `repo`, no document twice |
| `designDocs` | Globs of the repository's design and architecture documents, read from the base by the agent that needs them | the intake review's `questions.designDocs` rules (repository-relative, at most 3,000 characters together) |
| `principles` | The project's design principles file, `{ path, ref? }` | the kit's `questions.principles` rules (a `.md` path, a ref name) |
| `rules` | Per aspect, `[{ path, rule }]` entries over the shipped aspect rule files | `review.aspects.<aspect>.rules` rules (at most 16 per aspect, a glob, at most 2,000 characters of text) |

**One file for every graph: profile sets.** The section is shared only if
it lives in one place, and a single operator profile cannot simply hold every
graph's keys: issue-fix's `environment.prepare` is refused by the review
graphs (it would run contributor code unconfined), and the graphs' `budgets`,
`harnesses` and `agent` differ. A config may therefore be a *profile set*:

```json
{
  "description": "apache/skywalking-banyandb: every graph's profile",
  "projectReview": { … },
  "graphs": {
    "issue-fix": { "name": "banyandb", "project": "apache/skywalking-banyandb", … },
    "pr-review": { "name": "banyandb", "project": "apache/skywalking-banyandb", … }
  }
}
```

A config with a `graphs` key is a set. Each graph's parser takes its own
entry (`graphs["issue-fix"]`, `graphs["pr-review"]`,
`graphs["pr-intake-review"]`); a review graph without its own entry takes the
other review graph's, since one review profile may already hold both review
graphs' keys ([pr-review §3.2.2](design-pr-review-graph.md#322-keys-per-graph)).
The set's `projectReview` is given to that entry; an entry that has its own
`projectReview` is refused (the section is said once), and so is a set key other
than `description`, `projectReview` and `graphs`, a set with no entry for the
graph (naming the entries it has), and an entry that is not an object. The
task's `config:` names the set file like any profile, `graphloom task new
<graph> … --profile <path>` accepts it, and a run pins the whole file: the
controller, SDK and CLI read no field of it, as before. The graphs' other keys
stay per graph and unchanged.

**How each graph reads it.**

| | issue-fix | pr-review | pr-intake-review |
|---|---|---|---|
| `context` | pinned and handed over with `issues.context` (that list first, a document named in both once): planner, implementer, code reviewer, verifier, arbiter; a target-repository document is in the `context-documents` check | named in each aspect reviewer's assignment | named in N1's assignment, with the top-level `context` |
| `designDocs` | named in the code reviewer's assignment, to read from the base | named in each aspect reviewer's assignment | N1 reads them, with `questions.designDocs` |
| `principles` | the arbiter reads it, as `review.principles` | each reviewer gets the principles that apply to its scope | N1 judges the change against them |
| `rules` | listed in the code reviewer's assignment per aspect and glob, beside the profile's own `review.rules` | the aspects' effective rule files, before `review.aspects.<aspect>.rules` | accepted, unread |

pr-review and the intake review name a document of another repository but do
not fetch it: they have no GitHub file read, and their agents run confined.
issue-fix pins its text as it pins `issues.context`.

**Back-compatibility.** Every existing profile parses as before and reads the
same: `projectReview` and `graphs` are new and optional.

- issue-fix (the shipped banyandb, banyandb-ql, canopy and graphloom profiles,
  and operators' copies): `issues.context`, `review.rules` and
  `review.principles` keep their meaning. A profile that names a principles
  file in both `review.principles` and `projectReview.principles` is refused
  (two files would be ambiguous); context documents from both places are
  read, `issues.context` first.
- pr-review and pr-intake-review: the top-level `context`,
  `questions.designDocs`, `questions.principles` and
  `review.aspects.<aspect>.rules` keep their meaning. Both principles places
  at once are refused; context and design documents from both are read; a
  rule entry whose `path` both `projectReview.rules.<aspect>` and
  `review.aspects.<aspect>.rules` name is refused, otherwise the shared
  entries come first.
- The shipped profiles are not moved into sets: they are examples per graph.
  An operator who wants one place writes a set.

**The boundary.** Profile sets are plugin data: each plugin picks its entry by
its own graph id inside its own parser. Nothing in the controller, SDK or CLI
learns `graphs` or `projectReview`.

**How issue-fix gets the parser.** issue-fix vendors the review kit as the two
review plugins do: `src/kit/` is a byte-for-byte copy of
`examples/plugins/review-kit/src`, written by `npm run vendor -w
@graphloom/plugin-issue-fix`, with a `kit-drift.test.ts`. In 0.23.0 issue-fix
imports only `kit/projectreview.ts` (and what it imports); phase 2 uses the
rest. The copy is inside issue-fix's bundle digest, so a qualified repair in an
issue-fix run cannot change the review graphs, nor theirs issue-fix.

### C: medium findings in the last discovery round (0.23.0)

**The rule.** In the last discovery round (round `MAX_DISCOVERY_ROUNDS`, 3) a
medium comment is a finding like a critical or high one: it gets an `F`/`I`
id, is merged with a same-round comment on overlapping lines, goes to the
verifier, is tracked in the issues file at P2, and, once confirmed, blocks
until a later candidate fixes it. Rounds 1 and 2 still leave medium comments
out, as before, and a verify-only round (4 on) still raises nothing new: a new
medium comment there is not a finding and not a follow-up. Low comments are
unchanged.

- **Identity.** A medium finding named again (by its id) in a later round is
  read like any finding: `still_present` keeps it confirmed, `resolved` on a
  changed candidate fixes it, and a fixed medium finding raised again by name
  reopens as a regression. A medium comment that names a critical or high
  finding keeps today's reading (its status counts; it does not raise it).
- **The assignment.** In round 3 the reviewer is told that this is the last
  discovery round and that medium findings are verified and must be fixed
  too; the sweep pass looks for critical, high or medium issues not yet listed.
- **Blocking and Fix.** A confirmed medium finding blocks like any confirmed
  finding, goes to Fix with the verifier's witness, and, when the verifier
  judges it behavioral, is fixed [test-first](#test-first-fixes-of-behavioral-findings-0180);
  a design-level one goes to [Arbitrate](#arbitrate-designed-for-0170) through
  the supervisor. The acceptance rule, the requirement statement and the
  validator binding are unchanged: the statement already requires that no
  finding of the run is confirmed and unfixed, disputed or awaiting
  verification.
- **When Fix cannot close one.** It is then handled as an unfixed high
  finding: the graph reenters Fix while the loop converges and the
  `review.maxReentries` cap allows, and otherwise hands the run to the
  supervisor, which can reenter Fix, take a design conflict to Arbitrate, or
  stop; it cannot dismiss a finding. The owner kept this: a medium still open
  at the cap blocks ([decision 3](#decisions-for-phase-2)).
- **Cost.** One more verification per round-3 pass that raised mediums (the
  verification job is shared by the pass's findings), and the Fix work of the
  confirmed ones: at most one more Fix-to-Review round trip in a run that
  reaches round 3 with mediums.
- **Running runs.** Nothing pinned changes (stages, requirements, statements,
  bindings, contracts, private state), so a 0.22 run may move onto 0.23 with
  `resume --update-plugin`. Its ledger is rebuilt under the rule: medium
  comments it recorded in round 3 become findings and are verified.

### A: pr-review's review in issue-fix (phase 2, designed)

**What issue-fix takes from the kit.** The vendored kit (B) brings: the
aspects and their rule files (`aspects.ts`), symbol extraction and language
packs (`symbols.ts`, `packs.ts`), the whole-repository searches and the
similarity score (`searches.ts`, `similarity.ts`), test mapping
(`testmap.ts`), the static measurements and CRAP (`measurements.ts`,
`metrics/`), the principles parse and its per-scope selection
(`principles.ts`), and the groundwork state (`groundwork.ts`). Two things move
from pr-review into the kit so both graphs run the same code: `leads.ts` (the
lead kinds, `LEAD_PRIORITY`, `computeLeads`, the lead statuses and their
contract) and the lead P0 rule (`fixedP0Lead`); and `tools/gometrics`, which
pr-review and pr-intake-review already copy, becomes a kit tool the vendor
step copies into each consumer's `tools/`. pr-review's reproducing tests
(`repro.ts`, the Docker sandbox) stay in pr-review: issue-fix proves
behavioral findings test-first (below).

**The Review stage, per round** (one candidate, as today):

1. **Groundwork**, read-only command jobs over the base and the candidate:
   symbols the change adds or modifies, the searches for `reuse` leads (up to
   `limits.maxNewSymbols`), the test map, and the static measurements of the
   changed functions. Coverage needs a sandboxed test run; issue-fix has the
   candidate's own test commands, but no coverage record, so `crap` uses its
   unknown-coverage rule (complexity at least 10) and `weak-test` does not
   occur until mutation is measured (as in pr-review today).
2. **Rule files**: `.graphloom/review/rules/<aspect>.json` written from the
   shipped aspect rules with the profile's `projectReview.rules` over them, and
   `ocr delegate rule --rule … --format json` run on every changed file, with
   the groups asserted by plugin code as pr-review does
   ([pr-review §8.1](design-pr-review-graph.md#81-review)). The profile's
   `review.rules` (what the change breaks) become correctness entries; "Do
   not report style" goes, since maintainability is reviewed.
3. **Three aspect sweeps, one after another** (correctness, maintainability,
   security), each in a fresh read-only session on the profile's reviewer for
   that aspect, each up to `MAX_SWEEP_PASSES` (4) passes, with the
   whole-change check and the one-entry-per-problem rule. The
   maintainability reviewer's first pass gets the leads (at most 60) and
   returns `raised` or `not-an-issue` for each; the correctness reviewer gets
   the untested functions as context. A pass's comments carry `aspect` and
   `kind` as `pr-code-review-v1` does; one ledger numbers findings across
   aspects (`F1`, `F2`, …), so the issues file keeps one `I` sequence.
4. **Verification** after each pass, on a verifier of another harness than
   that aspect's reviewer: `confirmed`, `refuted` with matching quotes, or
   `uncertain`, plus issue-fix's own `behavioral`, `designLevel` and `ruling`,
   and pr-review's `corrections`. A finding raised from a `reuse`,
   `split-function`, `crap` or `weak-test` lead needs no reproduction: its
   proof is the lead, which the code review validator recomputes from the
   groundwork records and finds raised by that finding.
5. **Severity by lead.** A confirmed lead-raised finding of those four kinds is
   critical (P0) whatever the reviewer proposed; `untested-feature` is high
   (P1); `missing-test` is at most medium (P2). In issue-fix critical and high
   findings block, so a P0 lead finding goes to Fix and must be fixed (or
   dismissed by verification or a ruling) before delivery.

**Fix.** A lead finding is non-behavioral (the verifier does not judge a
`reuse` or `split-function` finding behavioral), so it is fixed directly, not
test-first: reuse the named function, split the function, add the missing
test. A correctness or security finding the verifier judges behavioral is
fixed test-first as today. A finding that turns on the design (a `reuse`
finding against a decision the plan recorded, a split the issue rules out) is
design-level, goes to the supervisor, and the supervisor takes it to
Arbitrate, as today.

**Discovery rounds and caps.** Aspects and leads run in the discovery rounds
(1 to 3). Leads are computed on each discovered candidate, for the functions
the change adds or modifies only, so a split the implementer makes is measured
again on the next candidate. A verify-only round (4 on) runs one pass, not
three, that gives every open finding of every aspect its status; it computes
no leads and raises nothing new (a new critical or high comment is a
follow-up, as today). A lead P0 found in round 3 is still fixed, through the
verify-only rounds, under `review.maxReentries`; at the cap the supervisor
decides. C applies per aspect: round 3 tracks mediums in every aspect,
`missing-test` findings included.

**Budgets and time** (estimates until a live run measures them,
[budgets](budgets.md)). Today a clean round is one pass (about 20 to 30 agent
calls) and one verification (about 15). With A a clean round is three passes
and up to three verifications, about 135 calls, as pr-review's
([pr-review §13.3](design-pr-review-graph.md#133-budgets)): about **100 more
calls per discovery round**, so about 300 more for a run that uses all three;
a failing round's worst case grows from about 200 to about 650 calls. Each
confirmed lead finding adds a Fix pass (about 30 to 60 implementer calls) and
a round trip. The groundwork is command jobs only: seconds to a few minutes,
no agent calls. Wall clock per discovery round grows from one pass (about 15
to 20 minutes) to three (about 45 to 60 minutes). The graphloom profile's
`agentInvocations` (1,800) and `activeMs` (10 h) would move to about 2,600 and
14 h; banyandb's 6,000 calls and 20 h already cover it.

**What stays different, on purpose.** issue-fix keeps its candidate loop
(review, Fix, review again), its test-first proof of behavioral findings
instead of pr-review's reviewer-written tests in a sandbox, its issues file,
its Arbitrate, and its delivery. It posts nothing.

**Verification for phase 2.** Graph tests over the controller stand-in: the
three sweeps and their rule groups; a `reuse` lead raised, confirmed, drafted
critical and sent to Fix, then fixed on the next candidate; a lead judged
`not-an-issue`; a lead finding refuted; a `split-function` lead after round 3
not computed; C's mediums per aspect; the validator recomputing a lead. A
rehearsal scenario with a canned `reuse` lead.

### Decisions for phase 2

The owner's answers (2026-12-02), encoded as stated:

1. **Behavioral proof.** Behavioral findings keep issue-fix's test-first fix:
   the implementer writes the failing test. issue-fix runs no Docker
   reproduction.
2. **Leads after round 3.** Not computed: after the last discovery round only
   the verify-only pass, which covers every aspect, runs.
3. **A medium still open at the cap.** It blocks, and the run goes to the
   supervisor (as built in 0.23.0).
4. **Mediums before round 3.** A review round that passes counts as the last
   discovery round: its medium findings are verified and fixed before
   delivery, and later rounds only verify.

Also: one `harnesses.reviewer` serves all three aspects (issue-fix's existing
role), and the shipped profiles' budgets are not raised now (the estimate is
under [Budgets and time](#a-pr-reviews-review-in-issue-fix-phase-2-designed)).
pr-review keeps naming the shared context documents of another repository
without fetching them.

### A as built (0.24.0)

What 0.24.0 implements, and where it differs in detail from the design text
above:

- **The kit.** `leads.ts` (lead kinds, `LEAD_PRIORITY`, `fixedP0Lead`,
  `computeLeads`, the lead statuses and their contract) moved from pr-review
  into the review kit (`review-kit/src/leads.ts`), and `tools/gometrics` into
  `review-kit/tools/gometrics`, which the vendor step copies into each
  consumer's `tools/` (each plugin's `kit-drift.test.ts` checks it too).
  pr-review's behavior is unchanged (1.3.1, pr-intake-review 0.2.1: the kit
  changed). Two kit functions take an option issue-fix needs and the review
  graphs do not pass: `groundworkState({ inventory: false, baseExport: false })`
  reads no dependency inventory and exports no base tree, and
  `measurementState(…, { hunks, base })` takes the changed lines and the base
  from its caller instead of running its own `git diff HEAD` (issue-fix's new
  files are untracked, which that diff does not list).
- **Listing and reading the change.** `change-files`, one read-only command in
  the worktree, lists the changed paths (tracked and untracked, `.graphloom/`
  left out), their sizes, the `git diff -U0 -w` hunk headers against HEAD and
  the base commit, in the same job that writes the three rule files. The
  changed files' bytes are read by read-only `change-text-<n>-<k>` commands
  (45,000-byte chunks in base64, joined as bytes so a multibyte character on a
  boundary survives; at most 160 chunks in all), not observed: an observation would
  anchor every receipt minted on that candidate to those files, so an
  Arbitrate ruling that cites none of them would lapse when Fix edits one. A
  file not read whole has no leads, and the review says so; it is still
  reviewed.
- **Groundwork and leads.** The kit's groundwork reads the base's declarations
  and runs the whole-repository searches for the new symbols (up to
  `limits.maxNewSymbols`, 200); the kit's measurements run gometrics and
  tsmetrics confined with no network (bwrap, the plugin root, Go and Node
  bound read-only; issue-fix's own environment check, `issue-fix`, prints the
  plugin root and Go's root, which 0.24.0 and 0.24.1 declared as two checks,
  `plugin-root` and `go-root` ([why one](#context-documents)), and now depends on `typescript` at run
  time for tsmetrics), over the changed functions and, for a modified one, its
  base. With no coverage `crap` uses its unknown-coverage rule (complexity of
  10 or more). There is no `untested-feature` lead (issue-fix has no change
  report) and no `weak-test` lead (no mutation).
- **Rule files.** `.graphloom/review/rules/<aspect>.json` holds the shipped
  aspect rules with `projectReview.rules.<aspect>` over them; for correctness
  the profile's own `review.rules` are appended to the rule of the profile's
  `review.language` files (`**/*.go` for Go, `**/*.ts` and `**/*.tsx` for
  TypeScript, `**` otherwise). "Do not report style." is dropped from the
  shipped profiles, and from an operator's `review.rules` when it is a rule of
  its own. As in pr-review, plugin code resolves the groups from the written
  bytes and gives them in the assignment; the reviewer still lists the files
  with `ocr delegate preview` and does not run `ocr delegate rule`. When the
  change cannot be listed whole (its hunk headers are over one report), the
  assignment gives every entry of the rule file, for the reviewer to apply by
  glob, first match wins; the change then has no leads.
- **The passes.** In a discovery round the correctness, maintainability and
  security passes run in turn, each with its sweep (up to `MAX_SWEEP_PASSES`)
  and the verification of what each pass raised. The result is
  `code-review-v3`: code-review-v2 plus the pass's `aspect`, each comment's
  `aspect` and `kind`, and `leads`. The ledger takes a pass's aspect from the
  graph's order (`nextAspect`), not from the result, so a crashed pass counts
  against the aspect it was dispatched for. A pass gives a status only to the
  open findings of its own aspect; it is shown the other aspects' open ones not
  to raise them again. Findings are numbered `F1`, `F2`, … across the aspects,
  so the issues file keeps one `I` sequence. A verify-only round runs one pass
  of every aspect (`all`), with no leads and no rule files; a Review the
  supervisor reentered (after Arbitrate, or to retry an aspect) runs the pass
  the order gives next: one of every aspect once each aspect's sweep is done,
  else that aspect's. An aspect whose passes are still unusable at the cap goes
  to the supervisor.
- **Leads in the maintainability pass.** The maintainability reviewer's first
  usable pass of a discovery round gets the leads (at most 60, and only as many
  as fit 16,000 characters whole; the rest are recorded as not given, in the
  assignment and the ledger alike) and gives each one `raised` (the index of
  its comment) or `not-an-issue`; statuses that do
  not read make the pass unusable, and it runs again. The correctness reviewer
  gets the untested functions as context. A comment raised from a `reuse`,
  `split-function`, `crap` or `weak-test` lead is critical whatever its
  proposed severity (so it is tracked even at low), one from a `missing-test`
  lead is at most medium. Such a finding is never behavioral, whatever the
  verifier says, so it is fixed directly; the verifier is told its proof is the
  lead. The code review validator recomputes each lead finding's lead from the
  groundwork recorded on the candidate it was raised on.
- **A passing round is the last discovery round** (decision 4): once every
  aspect of a round has a usable pass, nothing awaits verification and no
  finding is open, that round's medium comments that name no finding become
  findings (tracked at P2), are verified and block like round 3's; the ledger's
  `lastDiscovery` becomes that round, and later rounds only verify. A round
  that passes with no medium comment changes nothing. Round 3 tracks its
  mediums as they come, as in 0.23.0.
- **Contract and binding.** The code review requirement's statement and
  evidence contract (`code-review-v3`) change and its validator binding is
  version 4, so a 0.23 run keeps its pinned version; a new run starts on
  0.24.0. `code-review-v3` is recorded as evidence of kind `other`, not
  `review`: the controller shows a validator only the latest review-kind
  record of a candidate, and each aspect's pass owes only its own aspect's
  statuses, so the validator must see every pass on the candidate, as the
  graph does. It also requires, in a discovery round, a pass of each of the
  three aspects on the candidate, every aspect's latest pass to be usable, and
  each lead finding's lead to recompute.

**Cost, measured or estimated.** No live run of 0.24.0 has been measured yet;
the estimate above stands: a clean discovery round is three passes and up to
three verifications (about 135 agent calls instead of about 45), the
groundwork is command jobs only (a few seconds per round in the tests, with
gometrics built once per Go cache), and each confirmed lead finding costs one
Fix pass and a round trip. The shipped profiles' budgets are unchanged for
now: banyandb's (6,000 calls, 20 h) covers it; the graphloom profile's
(1,800 calls, 10 h) may run short on a run that uses all three discovery
rounds, and would move to about 2,600 calls and 14 h once measured.
