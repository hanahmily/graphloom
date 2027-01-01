# Working on GraphLoom

Read [README.md](README.md) and the current
[TypeScript core design](docs/design-typescript-core.md) before architectural work.
Use [CONTEXT.md](CONTEXT.md) for terminology. The core design owns behavior, public
interfaces, package seams, verification, and migration. Native Go plugin documents
are superseded.

## Packages

| Path | Package | Role |
|---|---|---|
| `packages/sdk` | `@graphloom/sdk` | Public value/wire contracts, operations, scripted GraphPlugin |
| `packages/controller` | `@graphloom/controller` | Durable state, admission, receipts |
| `packages/plugin-host` | `@graphloom/plugin-host` | Isolated child process adapter |
| `packages/supervisor` | `@graphloom/supervisor` | Recovery supervisor: harness-neutral host (`createSupervisorHost`) with the Pi harness (any Pi provider/model: Anthropic, OpenAI, Gemini, DeepSeek, Kimi, MiniMax, custom `models.json` endpoints), the Claude Code harness (your own `claude` login, under bwrap), and the Codex harness (your own `codex` login, under bwrap); the plugin's preference selects one per run ([supervisor harnesses](docs/design-supervisor-harnesses.md)) |
| `packages/runner` | `@graphloom/runner` | Jobs and scopes |
| `packages/agent-harness` | `@graphloom/agent-harness` | Agent session drivers (Claude Code, Codex, Pi): processes, stream protocols, session capture, failure classification; vendored into `executors/coding-agent` |
| `packages/testkit` | `@graphloom/testkit` | Unpublished test fixtures (repos, tasks, bundles, scripted agents, fake provider); tests only |
| `apps/graphloom` | `@graphloom/cli` | CLI: run, resume, check, doctor, setup, rehearse, task, session and more |

```sh
npm ci
npm test
npm run typecheck
npm run build
```

`npm run typecheck` checks test files too, through each workspace's
`tsconfig.test.json`; builds use `tsconfig.json`, so `dist/` never contains tests.
`npm test` also runs `npm run check:headers`: hand-written `.ts`, `.js`, `.mjs`,
and `.sh` files start with the two-line SPDX header (after any shebang); run
`node scripts/check-headers.mjs --fix` to add it to new files. CI runs the tests
in two tiers ([core design §11.1](docs/design-typescript-core.md#111-ci-test-tiers)):
a pull request runs the PR tier (all but the CLI suite's full-tier groups, plus
the groups with path triggers it touches; the slow rehearsal groups have none and
never run on a pull request), split over parallel jobs and vitest shards
whose aggregate check is named `test`; every push to `main`, a daily schedule and
a manual dispatch run the full tier, and a failing full run on `main` opens an
issue. The groups and their path triggers are listed only in
`apps/graphloom/test/tiers.ts`; a new slow CLI test goes there, and
`GRAPHLOOM_TEST_TIER=pr` reproduces a pull request's selection locally. After editing an
example plugin's sources, regenerate its manifest with `npm run manifest -w <plugin>`.

Agent skills for driving GraphLoom from Claude Code, Codex or opencode live in top-level
`skills/<name>/SKILL.md` ([design](docs/design-agent-skills.md)); every
`graphloom` command and flag they name must be in `graphloom --help`
(`skills-drift.test.ts`), and `graphloom skills` installs them.

`graphloom task new <graph> <args...>` asks a bundle's optional `prepareTask`
hook for a task plan and runs it with Git hooks and user configuration off
([core design §16](docs/design-typescript-core.md#16-preparing-a-task-graphloom-task-new));
`graphloom session list|open` forks a recorded Claude Code or Codex session in
the operator's terminal and records the conversation
([§15](docs/design-typescript-core.md#15-opening-a-recorded-agent-session));
`graphloom resume <run> --approve <id> [--input name=value ...]|--decline <id>` records an operator decision on
an approval a graph declared as data. Tests of these use stub `claude`/`codex`
binaries and a temporary `HOME`, never the real login; the one live check of
Claude Code's fork is opt-in (`GRAPHLOOM_LIVE_CLAUDE_FORK=1`).

A pull request is reviewed by two graphs, each its own plugin and its own run, with
no human in a run and no run starting another. `pr-intake-review`
(`examples/plugins/pr-intake-review`, round 1) writes a neutral change report and
asks design-level questions with their answers, the first being whether the change
is necessary; it needs no Docker, posts one `COMMENT` review for every head (a clean one too: the verdict, a short
summary and the report link; open items listed when there are any, only what needs the author: an answered question stays in the report), and its clean result names the `graphloom task new pr-review …`
command, which the `graphloom-run` skill starts only when the user asks
([intake review](docs/design-pr-intake-review.md)). The one stop it has: when N1 gives a `rare-edge-case` or `over-strict-scope` finding the answer checker supports, or, with no answer checker, any cited one (0.19.0), the run waits on the declared approval `pr-validity` (`graphloom resume <run> --approve pr-validity --input verdict=valid|invalid --input reason="..."`) before it asks or posts anything; `valid` goes on, `invalid` posts the verdict and reason, then closes the pull request (`graphloom.github/close-pull`, only on `github.closeTokenEnv`; without it the run stops `closing not enabled` after the review) and moves `gl:intake-review` to `gl:invalid` ([§5.6.2](docs/design-pr-intake-review.md#562-findings-and-the-maintainers-validity-decision)). `pr-review` 1.x
(`examples/plugins/pr-review`, round 2) runs alone or after an intake review: three
aspect reviewers with verified findings and deterministic leads, seeded with the
intake review's report, a report-only prelude, or, with `task new pr-review …
--no-report`, the pull request alone; it always posts one `COMMENT` review whose
first line is the verdict ([PR-review design](docs/design-pr-review-graph.md)). Both
are **maintainer-triggered**: the maintainer's `gl:intake-review` or `gl:code-review` label starts one
(each in its own loop, `pr-review`'s since 1.4.0; the loop limits one live review per pull request with the candidates' `group` and `limits.maxLivePerGroup: 1`, and no loop waits for another, [triage loop §6.3](docs/design-pr-triage-loop.md#63-several-loops-on-one-pull-request)), nothing sets those labels
automatically (Route stays dry run for them, no review sets the next trigger) except
pr-maintain's opt-in re-review (0.15.0, `route.reReview`: `gl:code-review` once the author
answered a review's open items, and with `onReply`, 0.28.0, off by default, also when they answered by a reply alone; [design §16](docs/design-pr-maintain.md)), and the run
removes its trigger label once its review is posted (`stageLabels.consume`)
([triage loop](docs/design-pr-triage-loop.md)). A review pins
the commit it started on and finishes it whatever happens to the head (no lock between the loops: `pr-maintain`'s
`update.skipWhileLabels` is off by default); the head is checked once, at the last step before Publish, with at most one catch-up over the
author's change ([triage loop §6.2](docs/design-pr-triage-loop.md#62-a-review-pins-the-commit-it-started-on)). Both
share one ledger per pull request, a section per graph. Their one write, the review,
needs the runner config's `github.writeTokenEnv`; the plugins never see the token.
With the profile's `comments.reportPages`, `pr-intake-review` first publishes its HTML report to a
Pages repository (`graphloom.github/publish-report`, granted only by `github.reportTokenEnv`;
[§6.11.1](docs/design-pr-review-graph.md#6111-publishing-the-report)) and links it in the review;
`examples/pr-reports-repo` is that repository's expiry workflow.
Both plugins vendor the third-party diagram-design agent skill
(`examples/plugins/<plugin>/vendor/diagram-design`, MIT, unmodified, with its
`LICENSE` and a `VENDORED.md` naming source and commit; design
[§12.4](docs/design-pr-review-graph.md#124-the-vendored-diagram-design-skill)),
which their diagram jobs draw with; `vendor/` directories are exempt from the SPDX
header check and listed in `THIRD_PARTY_NOTICES`.
The review machinery the two graphs share (Fetch, the ledger, the change
report, measurements, groundwork, the profile parser, posting a review, the
`task new` plan) is the review kit, `examples/plugins/review-kit/src`, a plain
source tree copied byte for byte into each plugin's `src/kit/` (design
[§14](docs/design-pr-review-graph.md#14-the-review-kit)): edit the kit, never
a copy, then `npm run vendor -w @graphloom/plugin-pr-review`,
`npm run vendor -w @graphloom/plugin-pr-intake-review`,
`npm run vendor -w @graphloom/plugin-issue-fix` and
`npm run vendor -w @graphloom/plugin-pr-maintain` and regenerate the four
manifests; each plugin's `kit-drift.test.ts` fails, naming the file, when they differ.
issue-fix vendors the kit too for the shared review profile (`projectReview`,
and profile sets holding every graph's profile in one file) that it reads with
the review graphs, and since 0.24.0 for pr-review's aspects, rule files, groundwork
and leads (`leads.ts`), which its Review stage runs
([design](docs/design-issue-fix-graph.md#review-aligned-with-pr-review)). The kit's
static Go tool is `examples/plugins/review-kit/tools/gometrics`; the vendor step
copies it into each consumer's `tools/gometrics`, and the drift tests check it.

The `pr-maintain` graph (`examples/plugins/pr-maintain`,
[design](docs/design-pr-maintain.md)) keeps an open pull request current: Inspect
reads it and where its head stands, Integrate moves the run onto the base branch's
head (`refresh_base` with a `branch`) and carries the pull request's change onto it,
issue-fix's resolver settling conflicts, Check runs the issue-fix profile's checks
again (its regression tests per runner, the cheap, full and final tiers), and Push
force-pushes with a lease on the head the run started from. With `route.enabled` (0.8.0) its Route node, which replaces the separate `pr-triage` graph, moves a prepared pull request to its next `gl:` stage label with one guarded `transition-stage-label` ([design](docs/design-pr-maintain.md#15-route-the-stage-label-of-a-prepared-pull-request-decided-2026-12-18-built-in-080)). It merges only through the Merge node (0.7.0, `merge.enabled`, the maintainer's approval on the head, green checks, `github.mergeTokenEnv`; [design](docs/design-pr-maintain.md#14-merge)); with `merge.via: "queue"` (0.24.0, default direct) that node adds the pull request to GitHub's merge queue instead, at most `merge.queue.maxQueued` at a time, a queued one is left alone, and one the queue removed because its checks failed there is judged by Triage: queued once more when the failure is unrelated, else returned to its author with one comment and `gl:awaiting-author` (0.25.0; any other removal is not queued again at that head; design §19); with `merge.reapproveAfterUpdate` (0.18.0, off by default, `github.approveTokenEnv`) it re-approves a maintainer approval a push dismissed when the change is otherwise unchanged ([§14.6](docs/design-pr-maintain.md#146-re-approval-after-an-update-decided-2026-12-28-built-in-0180)); with `ci.triage` (0.19.0, off by default, `github.writeTokenEnv`) a red check whose failure is not the pull request's (an environment failure or a known flaky test, judged by a deterministic signature table) has its failed jobs rerun once per head and failure fingerprint, before Route's red path ([§18](docs/design-pr-maintain.md#18-ci-triage-rerun-an-unrelated-failure-once-decided-2026-12-28-built-in-0190)); with `route.ci: "ignore"` and `ci.approveWhen: "approved"` (0.26.0, off by default) CI plays no part in the review stages and waiting workflow runs are approved only once the maintainer approved the pull request ([§21](docs/design-pr-maintain.md#21-ci-only-after-the-approval-decided-2026-12-30-built-in-0260)); a waiting run is approved only when every workflow version it may use passes the trust policy, and with `ci.freshRun` and `merge.reapproveBaseMerge` (0.27.0, off by default, `github.pushTokenEnv` and `github.approveTokenEnv`) one that only an older version holds gets a fresh run through a merge of the base ([§22](docs/design-pr-maintain.md#22-the-workflow-version-a-waiting-run-uses-decided-2027-01-01-built-in-0270)); with `reminder` (0.29.0, off by default, `github.writeTokenEnv`) an author who left a review or a maintainer's question unanswered for 7 days gets one friendly comment, and the maintainer one inbox notice each at 14 and 30 days (0.30.0, the loop hook's generic `notices`, [loop design §8.2](docs/design-loop.md#82-events-a-loop-emits)) ([§23](docs/design-pr-maintain.md#23-reminding-an-author-who-does-not-answer-decided-2027-01-01-built-in-0290)), and stops
for the operator only on an unresolvable conflict (`integration-conflict`), a failing
check, or a push it may not make. Its config is the issue-fix profile (a set may add
`graphs["pr-maintain"]`: `when`, `loop`); `graphloom task new pr-maintain <owner/repo>
<N>` starts the run at the pull request's head, and its loop picks the author's behind
or conflicting pull requests, one subject per head (`github:<owner>/<repo>#<N>@<12-hex>`). The contributor loop's `update.scope: "all"` (0.12.0) keeps every behind pull request current in one run (update or changelog merge, then CI approved only where the maintainer's approval is in force), and the loop definition's `retick` brings the next tick forward after a `merged` run ([design](docs/design-pr-maintain.md#134-update-githubs-branch-update-for-a-contributor), [loop §6.2](docs/design-loop.md)).
The push is `graphloom.github/push-branch`, an unrestricted package of
`executors/github` granted only by the runner config's `github.pushTokenEnv` (separate
from `writeTokenEnv`; without it the run stops `pushing not enabled`, leaving the
rebased branch); the plugin never sees a token. issue-fix's profile parser, its
regression runners, the resolver and the changelog merge live in the review kit for it
(`fixprofile.ts`, `runners/`, `integration.ts`, `changelog.ts`).

The `hub-janitor` graph (`examples/plugins/hub-janitor`) is the hub's housekeeping,
a single-node graph (`housekeeping`: inspect, plan, apply, report as jobs) with no model and no repository (its manifest declares
`repository: "none"`, so its task names no `repo:`): it inspects the hub, Docker and
the disk, plans, and reports, and with `apply: true` archives old runs, purges
archived runs' files and removes finished containers. Every host effect goes
through the unrestricted `graphloom.hub-maintenance` executors
(`executors/hub-maintenance`), served only on the runner config's `hubMaintenance`
grant (`allowUnrestricted` for the reads, plus `allowWrites` for the writes,
`timeoutMs` 120000 recommended); the janitor starts report-only and never forces
a purge; one run clears a backlog of up to 500 purges (0.4.0, `history.maxPurgesPerRun`, absent: 20), and section 7 of its
[design](docs/design-hub-janitor.md) works out which ages and cap a busy hub's disk allows (operating notes in its section 9). One run archives
up to `history.maxArchivesPerRun` in batches of 50, and with `history.highWaterSubmissions` (0.3.0, off unless
the profile sets it) succeeded runs before their age while the hub retains more than that.
Its rehearsal scenarios replay the executors' stand-in and are part of the
shipped-graph hub-rehearsal suite; the hub's loop scheduler
(`loop enable`, a 30 s timer) runs it daily as the shipped loop
`examples/plugins/hub-janitor/loops/hub-housekeeping.json` (`graphloom loop add`, then
`loop enable --dry-run` and `loop enable`; it replaces the operator's systemd timer, see the
design's section 9).

The `ci-failure-scan` graph (`examples/plugins/ci-failure-scan`,
[design](docs/design-ci-failure-graph.md), phase 1) scans one UTC hour of a repository's CI
failures per run, with no model, no GitHub write and no fix: Scan lists failed runs and jobs
(`executors/github`'s `list-workflow-runs`, `list-jobs`, `get-job-log`, read-only), Extract keeps a
bounded scrubbed excerpt per failed job, Cluster fingerprints them, Summarize records the summary as
the run's result (outcomes `quiet`, which ends at Scan, and `scanned`). The seen-set ledger is a Git
ref in the loop clone. It needs the runner config's `github.tokenEnv` (a token that reads Actions),
a profile set whose `graphs["ci-failure-scan"].ci.scan.workflows` names the workflows, and runs from
the shipped loop `examples/plugins/ci-failure-scan/loops/banyandb-ci-scan.json` (`graphloom loop
add`, `loop enable --dry-run`, `loop enable`); it ships disabled.

Installable releases (tarball, install layout, upgrade, local release
procedure) follow the [release design](docs/design-release.md).
`scripts/release.sh build <version>` builds the release assets locally into
`release-out/<version>/` (gate on the pinned Node, license and content checks,
smoke tests with no `node` on `PATH`); it publishes nothing. It reuses the gate
`release.sh prepare` passed (recorded in `release-out/gate/v<version>.json`) when its
tree is the gated one or differs only by what the version bump writes, and `--gate`
forces the gate; a local snapshot (`prepare --no-pr --snapshot`,
`build --unsigned --snapshot`) may trust the full-tier CI run on the `main` commit
instead (design §6 "Reusing a gate result"). Its smoke tests install
from the npm cache offline, so it checks the cache before the gate and names the
missing packages; `scripts/release/warm-caches.sh` (with network) fills it.
`scripts/install.sh` (installer, `upgrade`, `self ...`) and `scripts/shim.sh`
(the user shim and the daily update trigger) are POSIX sh; their tests
(`apps/graphloom/test/install.test.ts`, `auto-update.test.ts`) use a temporary
`HOME` and a stub `gh`, never the real install home or the network.

## Principles

- Graphs are executable TypeScript plugins. Task YAML selects a graph; plugin code
  owns normal task construction and routing. The controller owns accepted receipts.
- One logical supervisor session owns exceptional recovery. Its core job is to
  make the graph advance successfully: investigate, repair, and reenter until the
  run can finish or a hard blocker/budget remains. Do not stop early for a single
  failure. The controller can invoke it without a plugin repair branch and admits
  its decisions without veto.
- The supervisor may repair any failing plugin implementation, but the graph's
  nodes, edges, identities, names, start and terminal nodes, and required
  outcomes are fixed for a run ([graph topology](docs/design-graph-topology.md)).
  Repair jobs and retries are executions within existing nodes, not new nodes.
  Code and validator changes use the qualified repair procedure in the core design.
  Each qualification forks an immutable snapshot of the base plugin version into
  its own candidate tree so concurrent repairs cannot clobber each other or the
  live pin; activation admits one candidate under the run lock.
- Source repair needs available source, build inputs, tests, and operator authority.
  Opaque dependencies retain explicit limits; TypeScript alone is not repairability.
- Run plugins outside the controller process. Process separation does not replace
  enforced filesystem, credential, network, and process scopes.
- The controller owns persistence, evidence, permissions, finite budgets, and
  version transitions. Reconcile ambiguous effects before retrying.
- Show concise decision reasons and evidence, not private model reasoning.

## Scope and verification

Implement against the TypeScript packages above.
Implement the requested scope and verify affected behavior. Documentation-only
edits need consistency, link, and formatting checks; runtime changes need meaningful
behavior tests. Do not commit, push, publish, deploy, or alter external resources
unless the user authorizes those actions.

Historical research is context, not proof of implemented GraphLoom capability.
