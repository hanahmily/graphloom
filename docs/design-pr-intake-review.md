# PR intake review graph (`pr-intake-review`)

Status: implemented, `pr-intake-review` 0.9.0 (`examples/plugins/pr-intake-review`).
This is round 1 of a pull request's review: the design-level review. Round 2, the
detail review, is the [PR-review graph](design-pr-review-graph.md) (`pr-review`
1.x). The two graphs are independent plugins that share the review kit
([PR review §14](design-pr-review-graph.md#14-the-review-kit)): Fetch, the change
report, the measurements, the ledger and the post of one review are described
once, in the PR-review document, and this document links to them. It describes
what differs: the questions and their answers, the gate, what is posted and the
run's result.

## 1. Purpose and decisions

`pr-intake-review` asks, about an incoming pull request: is the change necessary,
what is each high-level change for, and does the codebase already have it? It
writes a neutral, cited change report, then questions and their answers, then
decides by plugin code whether round 1 leaves anything open for the author. It
needs no Docker: it runs no contributor code.

| Decision | Consequence |
|---|---|
| Round 1 is its own graph | Fetch → Report → Answers → Publish ([§2.1](#21-the-graph-at-a-glance)). A run of this graph is round 1; a run of `pr-review` is round 2. No run starts another ([§2](#2-the-run)) |
| Design-level questions only | N1 (is the change necessary) first, then `purpose` and `existing-feature` per high-level change, all in the plugin's own wording: no model asks the questions, and there is no `other` question. Detail questions (missing tests, splits, CRAP, per-symbol reuse) are `pr-review`'s leads |
| Reporter and answerer are two agents | Separate sessions; each is checked by a session on another harness only when the profile names a checker ([§10](#10-roles-budgets-and-sessions)) |
| Plugin code decides what reaches the author | The gate is computed from `necessity.json` and `qa.json` ([§8](#8-the-gate)) |
| Every head gets one review, clean or not | A clean round 1 posts one `COMMENT` review too: `Intake review: no open items`, a 3–5 line summary and the report link (0.12.0; `comments.designPassedNote` is accepted and ignored). The run's result names the `pr-review` command; the operator, or the `graphloom-run` skill on the user's request, starts it ([§9](#9-publish-and-the-runs-result)) |
| Static measurements only | Complexity and nesting, as facts; coverage, CRAP and mutation are `pr-review`'s ([§6](#6-measurements-in-round-1)) |
| One ledger per pull request | This graph advances the ledger's `design` section only ([PR review §9.1](design-pr-review-graph.md#91-where-the-ledger-lives)) |

## 2. The run

```sh
graphloom task new pr-intake-review apache/skywalking-banyandb#1234 --repo ../skywalking-banyandb --profile banyandb
graphloom check reviews/skywalking-banyandb-1234-design/task.yaml
graphloom run reviews/skywalking-banyandb-1234-design/task.yaml --on-stop '…'
# ends complete: "intake review: changes requested: 2 open on apache/skywalking-banyandb#1234 at 9ab2c41; posted (<url>)", or
# "intake review clean at 9ab2c41; the clean intake review is posted (https://github.com/…). Next: graphloom task new pr-review apache/skywalking-banyandb#1234 --profile banyandb"
```

1. **Fetch** reads the pull request, materializes the head and reads the ledger's
   `design` section ([PR review §5](design-pr-review-graph.md#5-stages-and-requirements)).
   It probes no Docker image.
2. **Report** writes the change report and the static measurements and has the
   report checked ([PR review §6](design-pr-review-graph.md#6-the-change-report)).
3. **Answers** answers N1 first and has it checked, then answers the other
   questions in batches of at most 15 ([§5](#5-questions-and-answers)), writes
   `qa.json`, `review.md` and the HTML report, advances the ledger's `design`
   section, and ends with the open-item gate, plugin code with no model
   ([§8](#8-the-gate)), which writes `round1/round1.json`.
4. **Publish** posts the review of this head as one `COMMENT` review: the open
   items, or, when there are none, the verdict and the summary ([§9](#9-publish-and-the-runs-result)).

Nothing in a run waits for a person, with one exception (*decided 2026-12-29,
0.19.0*, #568): when N1 gives a `rare-edge-case` or `over-strict-scope` finding and the
answer checker supports it (or, with no answer checker, the finding is cited), the run stops on the declared approval `pr-validity`
before it asks another question or posts anything, and the maintainer decides
whether the pull request is valid ([§5.6.2](#562-findings-and-the-maintainers-validity-decision)).
A run without a supported finding never waits.

**Chaining is outside the graphs.** Nothing in the controller, the SDK or the CLI
knows that the two graphs are two rounds of one review. A clean run's result
names the next command as data; the `graphloom-run` skill relays it and starts
the `pr-review` task only when the user asks for the PR review, never because a
intake review was clean. `pr-review` reads what this graph left in the ledger
and nothing else, and runs the same way whether an intake review ran a minute
earlier, on another head, or never.

### 2.1 The graph at a glance

*Decided 2026-12-20 (0.6.0).* Four stages. `[agent]` is a model job (role,
harness), `[code]` is plugin code or a command job, `[check]` an optional
checker (off in the shipped profile, [§10.1](#101-running-without-the-checkers)).

```
Fetch ─────────────────────────────────────────────────────────────────────
  [code] read the pull request, materialize the head, read the ledger
         (a loop start: refresh_base on refs/pull/<N>/head, align, supersede)
Report ────────────────────────────────────────────────────────────────────
  [code]  measure functions (static tools, bwrap, no network)
  [agent] reporter (claude-code opus) writes the change report
  [agent] diagrammer (the reporter's harness) draws the data flows
  [check] report-checker judges every item        [code] quote verification
Answers ───────────────────────────────────────────────────────────────────
  [code]  groundwork: base export, dependencies, symbols (read-only commands)
  [agent] answerer (claude-code opus) answers N1
  [check] answer-checker re-checks N1             [code] citation verification
  [code]  N1 has a supported finding -> stop on the approval pr-validity (§5.6.2)
  [code]  record N1 in necessity.json; N1 unnecessary and supported -> stop here
  per batch of at most 15 questions (purpose, existing-feature per change):
    [agent] answerer, one continuing session      [code] citation verification
    [check] answer-checker                        [code] record the batch
  [code]  write qa.json, review.md, review.html, review-appendix.html
  [code]  advance the ledger's design section (compare-and-swap)
  [code]  the open-item gate: round1/round1.json (no model)
Publish ───────────────────────────────────────────────────────────────────
  [code] open items -> one COMMENT review (create-pull-review, idempotency
         key design-<head12>), clean or not
  [code] with stageLabels.transition: gl:intake-review ->
         gl:code-review (clean) | gl:awaiting-author (open items) |
         gl:needs-maintainer (N1 not necessary), bound to the head
  [code] verdict invalid -> the same review, then close-pull (close grant),
         then gl:intake-review -> gl:invalid; outcome invalid-closed (§9)
```

Jobs of a run, before 0.4.0 and now (agent jobs on a clean first pass; command
jobs are cheap and barely change): a typical pull request (one batch, such as
apache/skywalking-banyandb#1552) went from 8 agent jobs (reporter, diagrammer,
report checker, N1 answerer, N1 checker, questioner, answerer, answer checker)
to **4** (reporter, diagrammer, N1 answerer, answerer); a large pull request
with `b` batches from `6 + 2b` to **3 + b**, with N1's batch answers on one
session. A trial of 0.2.2 on #1552 made 104 agent calls in 46 jobs, 19 minutes,
mostly Opus; the checkers and the questioner were 5 to 6 of its 13 agent jobs.
A fix asks no per-change questions, so its answer batch holds N1's companions `B1` and `B2` only: the same job count as a feature, with one longer answerer job for the reproduction. With a checker named, its jobs come back: +1 for the report, +1 for N1, +1
per batch.

## 3. Inputs

### 3.1 Task

`graphloom task new pr-intake-review <owner/repo#N or URL> --profile <name or path> [--base <branch>] [--all-questions] [--repo <clone>]`
runs the plugin's `prepareTask` plan, the two-phase head plan of
[PR review §3.1](design-pr-review-graph.md#31-task) under this graph's own refs,
`refs/graphloom/pr-intake-review/<owner>/<repo>/<N>/` (`head`, `base`,
`heads/<sha>`), and writes `reviews/<repo>-<N>-design/task.yaml` with the request

```text
Intake review on <owner>/<repo>#<N> at <40-hex>[, asking every question].
```

- `--all-questions` appends `, asking every question`: every question is asked
  even when N1 judges the change unnecessary ([§5.6](#56-the-necessity-question-n1)).
- `--no-report` and `--review` are refused, each with a message naming
  `graphloom task new pr-review …`. Any other request is refused as an
  incompatible task.
- The task lives in its own directory because a task directory holds one
  `task.yaml` and one `profile.json` link
  ([core §16](design-typescript-core.md#16-preparing-a-task-graphloom-task-new)).
- The ledger ref is the shared one, `refs/graphloom/pr-review/<owner>/<repo>/<N>/ledger`,
  written by a command job, which the task-plan namespace rule does not bind.

**Started by a loop.** The loop of [pr-triage-loop §2](design-pr-triage-loop.md#2-the-four-loops)
starts the same graph with no `prepareTask` plan: the task holds the loop's repository and
the request `Intake review on <owner>/<repo>#<N> at <40-hex>.`, and the run starts at the
remote's default branch head. Fetch does what the plan would have done, from what its
first command, the head guard, reports:

| Guard exit | Meaning | What Fetch does |
|---|---|---|
| 0 | the head is in the repository and the run's base is its merge base (`task new`) | nothing extra |
| 4 | the head commit is not in the repository | `refresh_base` with `ref: refs/pull/<N>/head`, read only: the controller fetches the ref into its own tracking ref (which keeps the objects) and records where it stands. Since 0.17.0 a ref that stands at another commit than the request names is no reason to stop: the review pins the commit the request names ([triage loop §6.2](design-pr-triage-loop.md#62-a-review-pins-the-commit-it-started-on)), which came with the fetch when the head only moved on. The guard runs again after the fetch, and only a pinned commit it still cannot find (force-pushed away) ends the run `succeeded (superseded)` (0.15.5; before that it stopped `complete` from an unaccepted Fetch and landed blocked), a successful no-op with nothing read or posted |
| 5 | the run's base (the default branch head) is not the head's merge base: the pull request is behind | the worktree's HEAD is moved to the merge base with `git reset --soft` (a writer job, no file changes), so `HEAD` is what every prompt and measurement calls the base |
| 6 | no merge base | the supervisor is asked |

The head's tree is then checked out over HEAD as always. After two fetches or two moves
that did not settle, the supervisor is asked. The kit holds this (`loopfetch.ts`).

### 3.2 Profile

The profile is parsed by the kit's parser for this graph
([PR review §3.2](design-pr-review-graph.md#32-profile), keys per graph in
[§3.2.2](design-pr-review-graph.md#322-keys-per-graph)). One profile file may
serve both graphs. This graph reads `name`, `description`, `project`,
`baseBranch`, `issues`, `environment` (`prepare` and `pinnedFiles` refused),
`report` (`sections` and, since 0.16.0, `glossary`), `design` (`paths`, since 0.16.0), `symbols`, `questions.excludeRoots`, `designDocs`, `principles` and
`incremental`, `metrics.generated` and the languages' `files`, `context`,
`privateRepos`, `harnesses` (its roles, [§10](#10-roles-budgets-and-sessions)),
`supervisor`, `budgets`, `limits`, `agent.timeoutMs`, and `comments.footer` and
`comments.designPassedNote` (accepted and ignored since 0.12.0: a clean round 1 always posts, [§9](#9-publish-and-the-runs-result)), `toolchains` (name to exact version or `from:<file>`; `{ "go": "from:go.mod" }` gives the bug check the target repository's Go, [toolchains](design-toolchains.md#2-declaration-the-task-file-and-the-graph)), `comments.reportPages` (off by default, §9),
and the loop's two keys: `loop` (`author`, the maintainer, whose own pull requests the loop does
not review unless `includeAuthor`; `documents`, path globs such as `docs/design/**`: a pull
request every changed file of which matches is never reviewed) and `stageLabels.transition`
(default `false`; [§9](#9-publish-and-the-runs-result)).
It accepts `pr-review`'s keys unread and refuses `rounds` and
`comments.questions`, each with its reason.

Two keys serve the newcomer reader and the design check (0.16.0):

- `report.glossary`: an object of project term to meaning, at most 80 terms. The meaning is
  one plain sentence of 3 to 30 words with no code identifier. The reporter, the answerers and
  the diagrams are told these definitions, and the plugin adds a glossary term to the report's
  `terms` itself when the first page uses it ([§6.13](design-pr-review-graph.md#613-written-for-a-newcomer)).
  Without it the reporter explains terms from the code it reads.
- `design.paths`: repository-relative globs of the design documents. A pull request is linked to
  a design when it changes one, or its title, body or a commit message names one
  ([§5.1.2](#512-is-the-pull-request-linked-to-a-design)). The default is
  `docs/design/**`, `design/**`, `docs/**/design-*.md` and `docs/**/*-design.md`; an empty list
  turns the design question off.

## 4. Stages and requirements

| Stage | Requirement | Statement (abridged) | Validator |
|---|---|---|---|
| Fetch | `pr-snapshot`, `head-checked-out` | As in [PR review §5](design-pr-review-graph.md#5-stages-and-requirements), with the issue the pull request says it fixes when it may be read ([PR review §6.14](design-pr-review-graph.md#614-a-report-a-newcomer-can-read)) | `pr-snapshot`, `head-tree` |
| Fetch | `prior-ledger` | The ledger was read or recorded absent, its `design` section (a v1 ledger migrated in memory). When the section holds the Q&A of an earlier head, N1's carry inputs were read ([§7](#7-a-later-head)), or the reason N1 is asked again was recorded. No Docker image is probed | `review-scope` |
| Report | `change-report` | As in PR review §5, with N1 and the Q&A pending until Answers | `change-report` |
| Report | `measurements` | Complexity and nesting at the head and, for a modified function, at the base, by the pinned static tools under bwrap; no coverage, CRAP or mutation ([§6](#6-measurements-in-round-1)) | `measurements` |
| Report | `claims-checked` | An independent report checker judged every item | `claims-checked` (`independence: separate-reviewer`) |
| Answers | `questions-complete` | N1 was asked first and checked, and recorded in `necessity.json`; unless it skipped the rest, every required question of [§5.1](#51-questions) was asked, in the plugin's wording | `questions-complete` (`independence: separate-reviewer` with an answer checker) |
| Answers | `answers-complete` | Every question has an answer with evidence and a status; no answer proposes a split, a test outline or an assertion; `qa.json`, `review.md` and the HTML report are written; the ledger's `design` section was advanced by compare-and-swap (the check of the write is part of this validator) | `answers-complete` |
| Answers | `answers-grounded` | An independent answer checker re-checked N1, every cited equivalent, mechanism and library, and every "none found" | `answers-grounded` (`independence: separate-reviewer`) |
| Answers | `round1-gated` | The open-item gate, the last step of the stage: the open items equal what plugin code computes from `necessity.json` and `qa.json`, and `round1/round1.json` holds them ([§8](#8-the-gate)); the validator replays the same function over the recorded evidence | `round1-gated` |
| Publish | `review-published` | One `COMMENT` review posted for the head (open items, or the clean verdict with its summary); the `design` section records the head ([§9](#9-publish-and-the-runs-result)) | `review-published` |

A reentered stage runs its own jobs again
([PR review §5.1](design-pr-review-graph.md#51-convergence-after-a-reentry)); the
record of the report's claim checks lets a reentry to Fetch with the candidate
unchanged accept the Report stage again.

## 5. Questions and answers

One agent role, the **answerer**, answers every question from the report, the diff
and the **whole base codebase**, its dependencies included. The questions are the
plugin's own: no model asks or phrases them (0.6.0 removed the questioner).

The Answers stage orders them: N1 first, answered and checked on its own; when
N1 concludes unnecessary and the checker supports it, the other questions are
skipped; otherwise the rest follow in batches ([§5.7](#57-answers-in-batches)),
and the stage ends with the gate ([§8](#8-the-gate)). Because one stage holds
all of it, its requirements are validated once, at the end; a validator sees only
the newest review, which is then a batch's, so N1's recorded answer in
`necessity.json` stands as written (the graph recomputed it from N1's own check
before recording it).

### 5.1 Questions

A **high-level change** is a capability of the briefing's `whatsNew` (`W1`…`W5`,
each with its cites). When the claim check kept no capability, the report's
coarsest change items stand in, at most five, the features section's first,
numbered `W1`… with their text marked "(report item R<n>; the claim check kept no
capability)". The required set is the same in standard and large mode.

| Type | Asked for |
|---|---|
| `necessity` | Always, first, id `N1` ([§5.6](#56-the-necessity-question-n1)) |
| `purpose` | Every high-level change. The answerer answers from a cited code comment, design document or call site, or from the linked issue, or the pull request's title, body or a commit message when it states it: `stated` then has the source and a quote that must lie in that text, whitespace collapsed ([§5.8](#58-short-answers-and-the-description-as-a-claim)); with neither it answers `needs author` |
| `existing-feature` | Every high-level change: does the codebase already have this feature or mechanism, or does a declared library do it? One question, one answer |
| `bug-real`, `design-decision`, `test-gap` | A fix (or an unsure kind): `B1`, `B2`, `B3`, below |
| `design-match` | A feature (or an unsure kind) linked to a design: `D1`, [§5.1.2](#512-is-the-pull-request-linked-to-a-design). Absent when no design is linked |

A feature therefore asks N1 and two questions per high-level change, at most
ten more, and `D1` when a design is linked; a fix asks N1, `B1`, `B2` and `B3` ([§5.1.1](#511-the-question-set-depends-on-the-kind-of-change)). Questions carry no severity or verdict; N1 is the one answer that
concludes, on evidence. Missing tests, splits, CRAP, surviving mutants and
per-symbol reuse are not asked: `pr-review` computes them as leads.

#### 5.1.1 The question set depends on the kind of change

*Decided 2026-12-20 (0.7.0); `B3` added 2026-12-28 (0.16.0).* The feature questions above suit a new capability. A bug
fix is judged by three others, asked after N1:

| Id | Type | Asks | Open item |
|---|---|---|---|
| `B1` | `bug-real` | Is the bug real? The answerer writes a reproducing test case in the repository's own style and a command that runs only it, runs it on the **base** (a scratch copy of the base export, never the head) and records the case, the command and what it printed. | The finding is not `fails-on-base`: `passes-on-base` (the bug is not shown) or `not-run` (it could not be run, with why), kind `not-reproduced` |
| `B2` | `design-decision` | Is the behavior it fixes a design decision or a compromise (documented, intentional, a trade-off)? The answerer searches the design documents, comments, history and issues and quotes any statement. | The finding is `design-decision` or `compromise`: the bug may not need fixing, kind `by-design`, like N1 |
| `B3` | `test-gap` | Why did the existing tests not catch this bug? The answerer looks at the repository's tests near the changed code (the same package, neighbouring test files, the tests of its callers), cites the nearest and says which test, or which kind of test, should have caught it and what it does not check, or that none covers the code. It then says what the test this pull request adds checks: the cause, or only the symptom. | The finding is `symptom-only` (the added test would pass on a different cause) or `not-closed` (no test covers it and the pull request adds none), kind `test-gap`. `gap-closed` (the added test fails on the base because it exercises the cause) and `unclear` with a complete answer stay in the report |

All three are PR-level (item empty, fixed ids `B1`, `B2`, `B3`, stable keys `bug-real|B1`,
`design-decision|B2`, `test-gap|B3`). Each answer carries a structured `finding` in `qa.json`
(`outcome`, `case`, `command`, `observed`, `statement`; outcome `none` on every other
answer), which the validators check: an answered B1 shows the failing run, a case that
passes on the base is not "answered", a decision is quoted and cited, "not a decision"
lists whole-repository searches. The kinds appear in the posted review as "the bug is not
shown to fail on the base" and "the behavior may be a design decision or compromise",
with the command and its output, or the quoted statement, and "the tests would still miss this bug" with why the existing tests missed it and what the added test checks.

**B3 is published only when it needs the author** ([§8](#8-the-gate), as in #478): a bug fixed with
a test that checks the cause is a verified good practice, so `gap-closed` is shown in the
report's bug check and nothing is posted; a fix whose test only asserts the symptom, or that adds
no test, asks the author to add or sharpen one. The plugin cross-checks the outcome against the
files the pull request changes: `gap-closed` or `symptom-only` with no test file that gains a line
(none changed, or only deleted ones) is sent back, and the test it judged is cited at the head.
`not-closed` is never refused for a changed test file, which may be unrelated to the bug.

**Which set.** The kind is read from the pull request's own labels against the profile's
`kind` key, the shape of pr-maintain's `routing`:
`"kind": { "feature": ["enhancement"], "fix": ["bug"] }` (the shipped banyandb profile).

| Labels | Kind | Asked |
|---|---|---|
| only a `fix` label | fix | N1, `B1`, `B2`, `B3` |
| only a `feature` label | feature | N1, `D1` when a design is linked, `purpose` and `existing-feature` per high-level change |
| both, neither, or a profile with no `kind` lists | mixed | all of them: N1, `B1`, `B2`, `B3`, `D1` when a design is linked, then the feature questions |

N1 is asked for every kind: its machinery (`necessity.json`, the skip rule, the carry on a
later head, the gate) is the intake review's first question everywhere, and for a fix it is
the cheap check of the problem's trace and the design fit that B1 and B2 then test by
running and by search. Documentation-only pull requests are not reviewed at all (the loop
skips them). The `kind` list is the only place the graph learns the kind; the loop's
earlier stage (pr-maintain's Describe) is what puts the label on.

**Limit.** B1 needs the answerer to run a test on the base. The answerer's job is a confined
agent session; where it has no writable scratch directory or no toolchain it reports `not-run`
and why, which is an open item rather than a silent pass.

#### 5.1.2 Is the pull request linked to a design

*Decided 2026-12-28 (0.16.0).* A feature that has a design should be judged against it. `D1`
(`design-match`, fixed id `D1`, key `design-match|D1`) asks: *does the pull request match its
design?* It exists only when plugin code finds a link, from what Fetch read, and is **absent**
otherwise: no "not applicable" answer is asked or shown.

The link is, in order, a design document (a file under `design.paths`) that the pull request
**changes or adds**, or whose repository path, or link into this repository's tree, the title,
body or a commit message **names**. At most four documents, the changed ones first. Round 1 reads no
linked issue or pull request body (Fetch holds none), so a design that is only referred to by an
issue number is not found; that is a stated limit, and the maintainer's remedy is to name the
document's path in the pull request or add it to `design.paths`.

The answerer reads each linked document, compares it with the diff and writes three labelled
lines in `finding.statement`: `Implements:` (the requirements the pull request meets), `Deviates:`
(where it does otherwise, and whether that is reasonable) and `Leaves out:` (requirements it does
not meet, or none). The outcome is `matches` (everything is met, or every deviation and omission is
reasonable and named), `deviates` (at least one is not shown reasonable; `finding.observed` lists each
as the requirement, what the pull request does instead and why it needs the author, and the answer
cites the deviating code at the head), `design-not-found` (the named document is not in the
repository) or `unclear`. The answer always cites the design document.

**Published only when it needs the author:** `deviates` is an open item of kind `design-mismatch`;
`design-not-found` and `unclear` follow the generic needs-author or partially-answered rule;
`matches` stays in the report's "Design check" and nothing is posted.

### 5.2 The `other` question (removed)

Until 0.5.x the questioner could add at most five design-level `other` questions
and phrase the required ones, and a purpose the pull request's text states was
recorded with a quote and not asked. Both are gone (0.6.0, decided 2026-12-20):
the added questions cost a model job per run and, on #1552, were repeats of
`existing-feature`; the stated-purpose shortcut moved into the answer, which
quotes the text. A profile that still names `harnesses.questioner` keeps working:
the key is accepted and not read, and the doctor lists no such role. A ledger of an
earlier head holding `other` questions is read as before; they are not asked again.

### 5.3 Groundwork

Plugin code and read-only command jobs over the pinned trees prepare what the
answerer receives: the dependency inventory, the purpose
lookup and the symbol extraction of
[PR review §7.2](design-pr-review-graph.md#72-deterministic-groundwork) (the
symbols feed the report's digest). The per-symbol searches and the test map are
not run: the answerer of `existing-feature` runs its own searches, recorded and
re-run ([§5.4](#searches-and-their-counts)). The first groundwork command,
`base-export`, exports the base tree ([§5.4](#54-answers)).

### 5.4 Answers

The **answerer** runs one read-only job (`answers-v1`), confined
`untrusted-read` with the dependency directories mounted read-only. It gets the
report, the questions, the groundwork and the pull request's text (untrusted). It
searches the whole base tree itself, with `git grep <base>` and `git show
<base>:<path>` in its shell (a read-only job under bwrap has one, with the
workspace mounted read-only;
[core design](design-typescript-core.md#a-jobs-own-confinement)), or with Read,
Grep and Glob over the exported **base tree** (below), and reads library source in
the mounted caches. It runs on Claude Code or Codex. Every answer has three parts, and a short form of the
first for the report's first page ([§5.8](#58-short-answers-and-the-description-as-a-claim)):

- **The answer:** what exists, in factual terms, for example "`ParseDuration`
  (pkg/timestamp/duration.go:30) parses the same `<n><unit>` grammar and is called
  from 7 places".
- **Evidence:** `path:line` citations and quotes; each search run, as a structured
  record ([Searches](#searches-and-their-counts)) that the plugin re-runs; and
  dependency inventory entries, with their version.
- **Status:** `answered` (the code and its dependencies settle the question),
  `partially answered` (part is settled; the rest is stated, with what was
  searched) or `needs author` (it depends on intent the code cannot show).

A **"none found"** answer lists the whole-repository searches it ran (at least
three over the whole base tree, `tree` `base` with no `paths`), so an absence
rests on **measured** zero counts. A search scoped to paths, over the head or a
dependency is supplementary. A dependency marked `source unavailable` is a limit
of the inventory, recorded as a note on the answer (`qa.json` `notes`, shown under
the answer), not of the answer's status; an answer is `partially answered` only
when it relies on a dependency whose source the answerer could not read.

The `existing-feature` answer is one statement with one status and its evidence,
and the checker judges it as a whole. It carries `none_found` (the
whole-repository searches found nothing) and `reusable`: true only when it names
an equivalent feature, mechanism or library **outside the code the pull request
changes** that the change could use; false when it found none, even if it cites
related code. `none_found` true with `reusable` true is sent back. An answer that
names an existing feature, mechanism or library cites it. No answer carries a
proposal (a split, a test outline or an assertion): `proposal.kind` must be
`none`.

**Equivalents and reuse.** An `existing-feature` answer with `reusable` true also
lists each equivalent it names in `equivalents` (empty for every other answer,
and when `none_found` is true or `reusable` false):

| Field | Meaning |
|---|---|
| `name` | The one symbol or library, as the code writes it (`setup.PauseDataNodeWatch`) |
| `cites` | The 1-based numbers of the answer's citations that show it: its definition and the code under or around it |
| `reusedByPullRequest` | True only when the pull request's own added code already calls or imports it, instead of adding its own |
| `uses` | When true: the head lines the pull request adds that call or import it (`path`, `start`, `end`, `quote`); empty when false |
| `justification` | When `reusedByPullRequest` is false: why the pull request keeping its own is fine, when the code or the change shows a reason (it behaves differently in a way the answer names, or a comment or the description says why), at most 400 characters; empty when the pull request duplicates it with no reason the answer can show, and empty when it uses the equivalent (0.12.3) |

A reuse claim is verified twice, and holds only when both agree:

- **Deterministically**, with the answer's other checks: every line of a use lies
  in a hunk of the file's patch at the head, at most 20 lines, and a line the pull
  request **adds** among them names the equivalent (it holds the name as written or
  its last identifier, at identifier boundaries: `PauseDataNodeWatch(addr)` names
  `setup.PauseDataNodeWatch`, `setup.PauseDataNodeWatchLocal(addr)` does not). A use in
  a file the pull request does not change, on a context line, outside every hunk,
  or in a file whose patch GitHub did not give fails, and the answer is sent back
  (cite the added lines, or set `reusedByPullRequest` false). An equivalent's
  `cites` must be numbers of the answer's citations.
- **By the checker**, in its verdict's `reuse` (`{ equivalent, verdict, note }`,
  one per claimed equivalent by its number; empty for every other answer and for
  N1): `supported` only when the cited head lines really call or import that same
  equivalent (not a namesake, a local copy or a comment). A claim left unjudged
  sends the check back, like an unjudged principle; a refuted claim does not make
  the answer's own verdict unsupported. `qa.json` records the judgments under the
  answer's `check.reuse`, and the Q&A shows each equivalent with its uses and the
  checker's judgment.

An answer recorded before 0.1.9 has no `equivalents`, and a check no `reuse`: the
gate then reads every outside citation as an equivalent the pull request does not
use, as before ([§8](#8-the-gate)).

#### Ids

Every id field of a Q&A contract names one of the ids the job lists: the
answerer's `answers[].question`, the checker's `verdicts[].question`, the claim
checker's `verdicts[].item`. The contract declares each as a reference path
(`ResultContract.references`), and the plugin passes the job's ids in
`knownReferences`, so the harness narrows the field to a JSON-schema `enum` of
exactly those ids and the controller records a result off it as an invalid
contract result (`checkReferences`). A tolerant read (`kit/ids.ts`) accepts an id
that begins with exactly one listed id token followed by a character that is not
alphanumeric (`Q1 [purpose]` reads as `Q1`), never an unknown or ambiguous one,
and the normalization is recorded as a note on the answer.

#### Searches and their counts

An agent's own hit count is a claim, not a fact. A search is a structured,
re-runnable record, in `answers-v1`, `necessity-v1` and the checker's
`answer-check-v1`:

| Field | Meaning |
|---|---|
| `pattern` | A POSIX extended regular expression, as `git grep -E` reads it: one line, at most 300 characters |
| `tree` | `base` (the pinned base commit), `head` (the working tree) or `dependency` (a dependency's mounted source) |
| `paths` | Pathspec globs relative to the tree's root, at most 8; empty is the whole tree. For a dependency, absolute directories inside the inventory's source directories |
| `ignoreCase` | Whether `-i` was used |
| `hits` | The number of matching lines the agent counted |

A pattern that is not a valid ERE, or a path that leaves its tree, is refused
without running anything. The plugin then re-runs every `base` and `head` search
in a read-only command job (`git grep -I -E -c`), once per distinct search
(content-addressed command ids), and records the measured count:
`54 hits (measured)`, `measured 54 hits in 9 files (reported 0: mismatch)`, or
`reported N, not measured (<why>)` for a dependency search or one past the bound.
A search an answer reports as finding nothing that measures hits sends the answer
back with the measured count. At most 200 distinct searches are re-run per answer
set and per checker result, the searches behind "none found" answers first, and
each answer reports at most 12 searches. The checker's searches are measured the
same way, for display only.

**The checks.** Deterministic checks first: every question has an answer with
evidence and a status; every search is valid and none that reports nothing
measures hits; every citation resolves in its tree; no proposal. Failures go back
to the answerer as one correction, then to the supervisor. Then the **answer
checker**, on a harness other than the answerer's (`claim-check-v1`), re-checks
each cited equivalent, mechanism and library against the trees, searches for
each "none found" with its own queries, and returns `supported`, `partial` (kept,
with its note) or `unsupported`. An unsupported answer goes back to the answerer
once with the checker's note; still unsupported, it becomes `needs author`, with
both statements recorded, so a disputed absence never shows as settled.

**The base tree.** The working tree is the head, so an agent that estimated a
base line from the head would cite a wrong one. The first groundwork command,
`base-export`, exports the pinned base commit into `.graphloom/review/base/` once
per run (a temporary index and `git checkout-index` with hooks and configuration
off, never `git archive` or `git worktree add`), checks that every entry arrived,
leaves out repository agent configuration (`CLAUDE.md`, `AGENTS.md`, `.claude`,
`.codex`, `.agents`, `.pi`, `.mcp.json`, `.opencode`, at any depth), and records
the base tree's object id as its evidence. The N1 answerer, the answerer and
the checkers get its absolute path; a citation
still names a repository-relative path and its tree.

### 5.5 Output: one file

The graph writes one human-readable file, `.graphloom/review/review.md`, with the
**Briefing** first and then the **Appendix**: **Necessity** (N1's answer), the
**Report**'s change items, **Measurements** and the **Q&A**
([PR review §6.6](design-pr-review-graph.md#66-output),
[§6.11](design-pr-review-graph.md#611-the-html-report)). The machine-readable
copies are `report.json` (`pr-change-report-v1`), `qa.json` (`pr-qa-v1`) and
`necessity.json` (`pr-necessity-v1`); the ledger's `design` section keeps the
latest head's three, which is what `pr-review` reads as its context.

The briefing's verdict says **Open items for the author: n**, and its open list
names those items, each with its kinds, its answer and a link
into the appendix; every other question is a count. They are round 1's open
items ([§8](#8-the-gate)), not a separate rule: the Answers stage writes the
briefing before the gate runs, so it calls the gate's own pure function
(`openItems` in `src/round1.ts`) on the `qa.json` and `necessity.json` it writes
and the pull request's changed files. `review.md`, `review.html` (a tile of the
summary), `review-appendix.html` and the posted review's first line
(`Changes requested: <n> open`) therefore count the same items; a `partially
answered` answer, an `existing` item and N1 when it is not `necessary` count, as
the gate counts them. The question grid and the Q&A headings still count answers
by status. The Q&A part is grouped by high-level change. Every search shows the
count the plugin measured.

### 5.6 The necessity question N1

The first question is whether the pull request is necessary: did it fix a real
thing? A live example is
[apache/skywalking-banyandb#1443](https://github.com/apache/skywalking-banyandb/pull/1443):
it replies to a write only after the groups are flushed, so the write waits on
flushing, and BanyanDB's write path design has a write return once it is
buffered, with a background worker flushing it.

| Part | The answerer must |
|---|---|
| 1. **Is the problem real on the base?** | Say the claimed problem in its own words, and quote where it is stated: the linked issue, the pull request's title, body or a commit message (the quote must match the pinned text; one of the body is then recorded as a digest, [§5.8](#58-short-answers-and-the-description-as-a-claim)). Trace the base behavior through the **base code**, each step citing `path:line` in the base tree, and say whether the claimed failure can happen on the base (`yes`, `no`, `unclear`). This graph runs no test, so the answer says `not attempted` and rests on the trace |
| 2. **Does the fix fit the system's design?** | Search the repository's design and architecture documents (the profile's `questions.designDocs` globs, its `context` documents and `docs/`) and the code comments that state intent, listing every search as a structured record. Cite the **design statement** and the **changed lines** and say whether the change `preserves` or `breaks` them, is `unrelated`, or that no design statement is `not stated`. When the profile names a principles file, also one verdict per applicable principle ([§5.6.1](#561-project-design-principles)) |
| 3. **Is there a simpler or existing way?** | Say whether the caller, another layer or an existing mechanism already handles it, or the fix belongs elsewhere, and cite where |

**Conclusion**, one line with its rationale: `necessary`, `questionable`,
`unnecessary` or `needs author`. The deterministic rules (`src/necessity.ts`) hold
it to its evidence: `unnecessary` needs a ground it cites (the failure cannot
happen, traced; the change breaks a cited design statement; or an existing way is
cited); `necessary` needs the failure shown possible, no broken design statement
and no existing way; neither is allowed when the pull request states no problem to
quote. Every quote matches the pinned text and every citation resolves in its tree.

**The checker**, on a harness other than the answerer's, verifies each cited design
statement, each trace step, the changed lines, the alternatives and the
conclusion, with searches of its own, and returns `supported`, `partial` or
`unsupported`. An `unsupported` N1 goes back once; still unsupported, its
conclusion becomes `questionable` (status `needs author`, both statements
recorded).

**The skip rule.** When N1 concludes `unnecessary` and the checker supports it
(`partial` does not count), no further question is asked: the answerer does not
run again, Answers completes with N1 alone, and
`review.md` says "Remaining questions skipped: the change was judged unnecessary
(see N1)." `questionable` and `needs author` never skip. `--all-questions`
(request suffix `, asking every question`) overrides the skip; the record says so.
It is a request option, not an approval: the skip is decided mid-run from
evidence, and the request is where the operator's intent is recorded before the
run starts.

**Where it runs.** N1 is answered and checked first in the Answers stage, before the
other questions, so a skipped run never pays for the rest. Its checked answer and the
decision are written by a graph command as `necessity.json`, whose bytes are
evidence; `questions-complete` is bound with `independence: separate-reviewer`, so
the controller admits it only from a read-only review job (with an answer checker).
`graphloom session open <run> --stage answers` opens the answerer's session
(N1's, or the batches' continuing one).

#### 5.6.2 Findings and the maintainer's validity decision

*Decided 2026-12-29 (0.19.0), #568.* Two kinds of pull request are not worth a
reviewer's time and no rule of the gate can say so: a change that fixes a case the
project's callers never reach, and a change stricter than the design asks. N1 gains
two optional findings, each with a claim, an explanation and citations:

| Finding | Needs, or it is dropped |
|---|---|
| `rare-edge-case` | The trigger is so rare that real callers do not hit it. At least one citation in the **base** tree for what the callers do, which shows it |
| `over-strict-scope` | The change restricts more than the project's design asks. A cited design statement (or a principle the answer judges `breaks`) **and** at least one citation of the changed lines |

No citation, no finding: `src/necessity.ts` drops an uncited finding in code and the
answer records that it did; an uncited finding never stops the run, with or without a
checker. What stops the run depends on the profile:

- **With an `answer-checker`:** the checker judges each finding separately, `supported`,
  `partial` or `unsupported`. **Only a `supported` finding stops the run**; a `partial` or
  `unsupported` one is recorded in `qa.json`, `review.md` and the HTML report and changes
  nothing.
- **Without one** (the shipped profile, [§10.1](#101-running-without-the-checkers)): a
  finding whose citations pass the deterministic checks (quotes located, citations
  resolved, searches re-run, the kind's required citations present) stops the run, and the
  question, the report and the posted review say `unchecked (no answer checker ran)` for it.
  The stop only asks the maintainer; their answer is the independent check, and nothing
  happens to the pull request without their `invalid`.

**The stop.** The graph declares the approval `pr-validity` (stage Answers, inputs
`verdict=valid|invalid` and `reason`, both required). In the Answers stage, after N1
is answered and checked and before `necessity.json` is written, a supported finding
makes the graph stop with `needs: "decision"`, reason `pr validity needs the
maintainer`, a blocker that gives the two commands, then each finding with its evidence
inline and bounded (the trigger condition and its cited quotes, or the design statement
and the changed lines; at most three quotes of 160 characters per list), so the
maintainer can judge from `hub inspect` or the inbox without opening a file. Nothing is posted and no remaining question is asked while it waits. The
stop sits there, and not after the report is complete, because an accepted Answers
stage cannot be reopened: the maintainer's decision changes what the stage writes.
The change report (`review.md`, `report.json`) is in the run's worktree; the Pages
link does not exist yet, since publishing happens in Publish.

```sh
graphloom resume <run> --approve pr-validity --input verdict=invalid --input reason="..."
graphloom resume <run> --approve pr-validity --input verdict=valid   --input reason="..."
graphloom hub resume <submission> --approve pr-validity --input verdict=invalid --input reason="..."
```

A decline, or an answer without a verdict or reason, keeps the run waiting (the blocker says
why). The controller records the answer as `operator-approval` evidence and reads
nothing of it; the graph reads it, and writes it into `necessity.json` as
`decision.validity`.

- **`valid`:** the run goes on as a run without the finding would: the rule decision on
  N1, the remaining questions, the gate, Publish as today.
- **`invalid`:** the other questions are skipped (Answers completes with N1 alone), round 1
  has one open item, N1, whatever N1 concluded, and Publish posts, then closes
  ([§9](#9-publish-and-the-runs-result)).

N1 is asked again on a later head: a carried N1 that had a supported finding is not
carried, so the maintainer's earlier decision about another commit does not stand for it.
A loop with `hold: "subject"` (the shipped intake loop) keeps selecting other pull
requests while one waits: the stopped run is a blocked run of its subject only.

#### 5.6.1 Project design principles

A project can keep its design principles in its own repository as an agent skill,
so the same file guides contributors' agents and this review. The profile names it
(`questions.principles`: `{ "path": "<repo-relative .md>", "ref"?: "<git ref>" }`);
BanyanDB's is `skills/design-principles/SKILL.md`.

**Format** (`kit/principles.ts`): YAML frontmatter, a title and an intro, which are
skipped, then one `## <id>` per principle (`^[a-z0-9][a-z0-9-]*$`), its statement
paragraph, and optional `- Why:`, `- Applies to: <glob>, …` (absent: every change)
and `- Source:` bullets. Bounds: at most 50 principles, a statement of at most
1,000 characters, at most 20 globs; what is over a bound is cut with a note.

**Where it is read from.** `questions.principles.ref`, or else the task's pinned
base commit, never the head, so a pull request cannot change the rules it is
judged by. Fetch reads it with one read-only command (`principles-read`); its
output is evidence and the parse recomputes from it. A missing file is recorded
`absent` and N1 proceeds without principles. When the pull request changes the
file, `review.md` says so.

**What N1 does with it.** A principle applies when it names no globs or a changed
file matches one. N1's result (`necessity-v1`) carries one `principles` entry per
applicable principle: its `id` (a per-job `enum`), a `verdict` (`preserves`,
`breaks` or `not-applicable`), an `explanation` and `citations` (required for
`preserves` and `breaks`). The checker judges each verdict on its own. **When the
checker supports a `breaks`**, N1's conclusion becomes at most `questionable` and
names the broken principle ids; a principle break never skips a question. An
unsupported break is recorded with both statements and changes nothing.
`necessity.json` and `qa.json` record the file, its commit, the parse, the
verdicts, the checker's judgments and the supported breaks.

`pr-review`'s aspect reviewers get the same principles, with round 1's verdicts
beside them ([PR review §8.1](design-pr-review-graph.md#81-review)).

### 5.7 Answers in batches

*Decided 2026-12-20 (0.5.0).* The `answerer` role answers every question after N1
in batches of at most 15 ([`QUESTION_BATCH_SIZE`]), in standard mode as in large
mode, with one continuing session for the run: the first batch starts it, each
later batch continues it. A typical pull request has one batch, a large one
several (one per few high-level changes; consecutive questions of an item stay
together). N1 keeps its own job on the same role. The answer checker, when the
profile names one, checks each batch in a fresh session. Each answered batch is
recorded as evidence, and `qa.json` and `review.md` are written once, after the
last batch.

There is no `batch-answerer` role. A profile that still names
`harnesses["batch-answerer"]` keeps working: the parser accepts the key and the
graph does not read it (the answerer's harness, model and effort answer every
batch; no doctor note, since the profile parser cannot tell a named role from its
fallback). Choosing a cheaper answerer for the batches is now the answerer's
setting, which also answers N1; Sonnet at high effort is the cheaper option, at
the cost of N1's judgment.

### 5.8 Short answers, and the description as a claim

*Decided 2026-12-29 (0.20.0, [#575](https://github.com/hanahmily/graphloom/issues/575)).* The report's rules
([PR review §6.14](design-pr-review-graph.md#614-a-report-a-newcomer-can-read)) hold for the answers too: nothing is
cut, nothing repeats the pull request's description, and the first page is in everyday words with no code.

- **A short form.** Every answer has `short`, one or two sentences of at most 45 words that a reader who has never seen the
  project understands: no name from the code, path, command or id, and no word of the project the sentence does not explain. N1's
  is the conclusion with its reason. `review.html` and the published summary show it; the whole answer, with its names, citations, searches and
  reproduction, is in the appendix and in `review.md`. The checker is given both and refuses a short form that says more than the answer.
- **The description is a claim to check.** The answerers and their checker are the only agents given it, so that an author is not asked
  for something already written there: a purpose the description states is `answered`, and N1 may rest on a problem it states. They never repeat it.
- **Where it is stated.** `stated` (`{source, quote}`, `source` one of `none`, `title`, `body`, `commit`, `issue`) and N1's `problem.quotes` are checked against the pinned
  text as before. A quote of the description is then not kept: the record holds its source, an empty `quote` and `digest`, the first 16 hexadecimal digits
  of the SHA-256 of the description it was found in. The appendix says "The pull request itself says this; its words are not repeated here." A quote of the title, a commit or the issue is kept.
- **Sent back once, then settled** (`answerwords.ts`). An answer that is otherwise valid goes back once for its words. After that a sentence that
  shares a run of eight words with the description is dropped whole, a short form that still holds code is said in words, and a missing one is the
  answer's opening sentences when they are plain, else one sentence that says how the question stands. The run never stops for a word. The evidence is not touched: citations, quotes of the code, searches and the reproduction are
  validated and recorded as before. Words an answer shares with a document it cites are that document's, not the description's.
- **Older records.** `qa.json`, `necessity.json` and a ledger an earlier version wrote load as they are: an answer with no `short` gets one the same way.

## 6. Measurements in round 1

The kit's parser sets `metrics.staticOnly` for this graph and turns coverage and
mutation off. The static tools run as in
[PR review §6.8](design-pr-review-graph.md#68-measurements), batched and split,
over the head and, for a modified function, the base, so the table keeps
`base → head` and the inherited, made-worse and introduced labels.

- The table has the columns Function, Change, Complexity and Nesting. The line
  under the heading says "Coverage, CRAP and mutation are measured by the PR review
  (`pr-review`)."
- The briefing's hotspots are the five functions with the highest complexity,
  then nesting (test files excluded), a modified function that got worse shown as
  `base → head`.
- No measurement makes a question or a round-1 item. A sandbox probe is never
  dispatched.

## 7. A later head

Every question but N1 is per high-level change, whose ids the briefing rewrites
every head, so a later head asks **every question** again (a full round 1, at most
N1 and 15). Question ids continue by stable key
([PR review §9.1](design-pr-review-graph.md#91-where-the-ledger-lives)): `necessity|N1`,
else `<type>|item|<the change's first cited path>`, a repeat suffixed `#2`….

**N1 is carried** from the `design` section's latest head L when all of these
hold, and asked again otherwise (with the reason recorded):

- L's `qa.json` and `necessity.json` are in the section and of L;
- N1 concluded `necessary` (after any principle break), asked every question, and
  was not an earlier open item;
- the checker's verdict was `supported` or `partial`;
- the principles record is the same commit and parse, and the pull request's text
  still holds every quote N1 used;
- no citation changed: head citations by the head delta from L (`git diff -U0`
  over N1's head paths, reduced to hunk headers), base citations by whether the
  file differs between the two bases, dependency citations by the declared
  dependencies ([PR review §9.2](design-pr-review-graph.md#92-mapping-a-new-head-to-the-last-reviewed-one));
- `questions.incremental` is not `false`.

A carried N1 is recorded in `necessity.json` with `carried: { head }`, and no N1
job runs.

**Earlier open items** are judged against the new round 1 by their stable key: an
item is still open when an open item of this head has its key or a merged item
covers it, open and "not re-checked" when only N1 was asked (the skip), and
`fixed` otherwise. Items a v1 ledger closed as `moved` or
`superseded` ([PR review §9.4](design-pr-review-graph.md#94-section-writes-markers-and-migration))
are listed once, with their reason, in the next review this graph posts, and
never again.

### 7.1 The author's replies (0.21.0)

An author may answer an open item in words, without a commit, and the intake review then runs again, often on the same head
([triage loop §2](design-pr-triage-loop.md#a-trigger-label-set-again-on-a-reviewed-head)). On a later head its questions are asked again as
[§7](#7-a-later-head) says, on the same head only the open ones ([§7.2](#72-the-same-head-after-a-reply-0220)), and the jobs now see what the author wrote (kit `replies.ts`).

- **Where they are read.** In the thread of an item's inline comment, and, because an item in the review's body has no
  thread, in the pull request's conversation since the earliest review that posted a still-open item. Fetch reads the conversation
  only when the ledger holds an item of an earlier review, open or closed: the question of a closed one is asked again too, and the reply
  may be why it was closed. A read that fails does not stop the review: the jobs are told that it is missing.
- **Whose.** Only the pull request's author's, not empty and without a GraphLoom marker. Before 0.21.0 anyone's reply in the thread was given.
- **How much.** The newest five of a thread and ten of the conversation, 2,000 characters each, 20,000 in all. Every cut is said.
- **What they are.** Untrusted data and a lead: the answerer and the answer checker look at what a reply points to and let the code
  decide. An answer still rests on its own citations.
- **When a reply closes an item.** The answer checker says for each question with a reply whether it `settles` it: the reply gives
  what the question asks for (the intent, the reason, the decision), it is specific, and the code agrees with everything in it that the
  code can show. "Done", a promise or a claim the code contradicts is `does-not-settle`. A settled question is recorded under
  `noted`, its earlier item is closed with `settledBy: "reply"`, and the posted review says "settled by the author's reply".
- **Without an answer checker** ([§10.1](#101-running-without-the-checkers)) one small read-only job, the reply judge, gives that verdict by the
  same standard (`src/replyjudge.ts`, contract `reply-judgment-v1`, since 0.22.0). Before, only the new answer's outcome counted, and some outcomes
  are facts about the code that no reply changes: a `compromise` was a `by-design` item every time, so no reply could ever close it (found on
  apache/skywalking-banyandb#1654). The answerer does not judge, since it would judge its own answer.
  - It runs only when a replied question, N1 aside, would still be an item. It gets the questions, the new answers, why each would stay open and the replies,
    and runs in a fresh session on the answerer's harness.
  - A question without a verdict stays open, and so does every one when the job fails. A failure known to have had no effect comes
    back to the graph at once; any other first takes the run's normal recovery.
  - Its notes stay in the run's evidence and are not published.
- **N1** never closes by a reply. Its jobs read the replies, and its conclusion decides.
- **The public report repeats none of it.** The check that keeps the description's words out of the report ([PR review §6.14](design-pr-review-graph.md#614-a-report-a-newcomer-can-read))
  covers the author's replies too, and the report says only that the author replied and what the code shows.

On the same head nothing was pushed, so the posted review says an item is "no longer open", not "fixed in `<sha>`".

### 7.2 The same head after a reply (0.22.0)

Two answers to one question from the same code may differ. Until 0.21.0 a second review of a head asked every question again, so an
unchanged pull request could get a new open item because its author had replied (B3 on apache/skywalking-banyandb#1654). Now such a review only
looks at the earlier open items (`src/recheck.ts`), which is the convergence rule of [triage loop §7](design-pr-triage-loop.md#7-re-review).

**When.** All of these hold, decided on the first ledger value Fetch read:

- the ledger's latest head is this commit, over the same base, and its review left items open;
- the author replied to at least one of them: in its thread, or in the conversation since the earliest review that posted a still-open item;
- that review asked every question, and its `report.json`, `qa.json` and `necessity.json` read back;
- `questions.incremental` is not `false`, the operator did not ask for every question, and the profile has no report checker. The controller accepts
  the Report stage of a graph with that checker only on a fresh independent check, which a carried report has not.

Every other case is a full review as before: a new head, and a label set again with no reply. A reply counts as long as the item it may answer is open,
also when a later review has seen it, so a full review of that commit then needs the operator's request for every question.

**What it does.**

| Part | From |
|---|---|
| The questions the open items stand for | asked again, and judged with the reply ([§7.1](#71-the-authors-replies-0210)) |
| Every other question and its answer | carried from the earlier round, marked with the commit it was given on |
| N1 | carried with its decision, unless it is an open item: then it is asked again, and its conclusion decides. An `unnecessary` ends none of the other answers here; only the maintainer's `invalid` does |
| The report, its briefing and drawings | carried whole from the ledger's `report.json`; no reporter or diagram job runs |
| The title, the checks on GitHub and the measurements | read again |

The items of the new round are the asked questions that stay open. No other question can become one, whatever its carried answer says, so the verdict
counts nothing new. The posted review, the report's first page and its questions say that only the open questions were looked at again. The ledger
keeps the earlier review's ids for the head until the new one is posted.

## 8. The gate

The last step of the Answers stage, after the ledger write, computes the open items from `necessity.json` and `qa.json`
(`src/round1.ts`, plugin code, no model) and records `round1/round1.json`
(`pr-intake-review-round1-v1`). The kinds are `necessity`, `needs-author`,
`partial` and `existing`; one question may carry several.

- **`necessity`:** N1's effective conclusion is not `necessary` (`questionable`,
  `unnecessary` or `needs author`, a supported principle break included).
- **`needs-author`, `partial`:** every question whose answer needs the author or
  is partially answered.
- **`existing`:** every `existing-feature` answer that names an equivalent
  **outside the code the pull request changes**: a citation in a `dependency` tree,
  or in a base or head file the pull request does not add, modify, rename or
  delete (a renamed file's old path counts as changed). An answer that is
  `none_found`, or says `reusable: false`, is recorded under `noted` and is never
  an `existing` item; one whose citations all lie in changed files names the
  change itself and is `noted` too. An answer with no citation that does not say
  `reusable: false` is an item. Answers whose only kind is `existing` and that cite
  one outside equivalent merge into one item, hosted by the lowest id, which lists
  the others in `covers`.
- **Reuse is not an `existing` item.** An equivalent is **reused** when its entry
  in the answer's `equivalents` says `reusedByPullRequest` (whose uses passed the
  deterministic diff check, [§5.4](#54-answers)) and the checker's `check.reuse`
  judgment of it is `supported` (without a checker the deterministic check alone
  stands, as `check.reuse` records); nothing else counts, and the answer's words
  never do. Since 0.12.3 an `existing` item asks the author about **duplication**
  only: an outside citation stays open when an equivalent that is not reused and
  has no `justification` lists it. An equivalent the pull request does not use but
  whose `justification` gives a reason (it behaves differently, or the change says
  why) is set aside and recorded under `noted` as `the answer shows a reason the
  pull request keeps its own: <names>`; a citation that no equivalent lists is
  related code the answer read, not something to reuse, and raises nothing (an
  answer recorded before 0.1.9, with no `equivalents`, keeps every outside citation
  open, and one before 0.12.3, whose equivalents carry no `justification`, counts
  every equivalent it does not use as a duplicate). When nothing remains the answer
  is not an item and is recorded under `noted` as `the pull request already reuses
  it: <names>`; when some remain it is an `existing` item for those, its text naming
  the reused ones, and only the remaining citations merge it with other answers. On
  apache/skywalking-banyandb#1496, Q1 answered that the base's
  `setup.PauseDataNodeWatch`, `setup.ResumeDataNodeWatch` and the cluster setup
  helpers already existed and that the new suite calls them, and was still an
  `existing` item, because the gate never asked whether the pull request used the
  equivalent it found; on #1555 the answers of Q2, Q4 and Q8 said the pull request
  reuses and extends the trace machinery and were published as open items because
  of the citations no equivalent listed.
- **An answered question is not an item.** Only what needs the author is published
  on the pull request, in the body or inline: `needs-author`, `partial`, N1's
  `questionable`/`unnecessary`, a fix's B1 `passes-on-base` (`not-reproduced`),
  B2 `design-decision`/`compromise` (`by-design`), B3 `symptom-only`/`not-closed`
  (`test-gap`), a linked design's D1 `deviates` (`design-mismatch`), and an `existing`
  duplicate. B3 `gap-closed` and D1 `matches` are answered and stay in the report.
  Every other answered question stays in the report. A B1 reproduction that was
  **not run** (`finding.outcome` `not-run`, whose answer is always partial or needs
  the author because of that) is the environment's to settle: it is recorded under
  `noted`, raises no item, and the review's summary says `Not verified: the bug
  reproduction was not run (B1)`. The summary also says `Answered in the report: N
  questions`, so a review with no open item still points at the report.

A missing test is not a round-1 item. Each item has its id (`N1`, `Q<n>`), kinds,
status, text and, when its place lies inside a hunk at the head, its anchor. The
record recomputes from the recorded Q&A and must equal what was written.

A question's item is placed where its answer's evidence lies in the diff, by plugin
code and no model: the answer's citations are read in their own order, and the
first `head` citation with a line inside a hunk of its file's patch at the head
anchors the item at its first such line. Base, dependency and unchanged-line
citations never anchor. When no citation reaches the diff, the item is placed as
before: at the first head cite of the change it is about (the high-level change or
change item), inline when that lies in a hunk, else in the review body. N1 is placed
at the first head line of its `design.changed`. On #1485 both `other` items had
been anchored at the doc comment of the change item's first cite, though one was
about the aggregation query in the docs the answer cited first.

## 9. Publish and the run's result

Publish uses the kit's post of one review
([PR review §8.5](design-pr-review-graph.md#85-publish)) with this graph's marker.

- **Open items: one review.** One `COMMENT` review carries the open items, whole,
  inline when anchored (at most 50), the rest in the body. An item is whole: when a body has no room it loses its proposal, then the last
  sentences of its answer, never part of one, and says where the rest is. Its first line is
  `Changes requested: <n> open` (earlier items included), its second the head
  marker `<!-- graphloom-intake-review: <head> <nonce> -->`, its third says it is
  the intake review (round 1) and that the PR review (`pr-review`) reviews the
  details. On a later head the body has an `Earlier items` section: each earlier
  item fixed or still open with a link (a still-open item whose thread is outdated
  is posted again at its place), and the items the split closed. The idempotency
  key is `design-<head12>`; reconcile looks for a review of this head with this
  graph's marker and this run's nonce, and a review carrying `graphloom-review` is
  never this graph's.
- **Clean: one review all the same** (0.12.0; the review is how the report reaches the
  pull request). A clean round 1 posts one `COMMENT` review with no item: first line
  `Intake review: no open items`, the head marker, a summary of a few lines
  from the report and the Q&A (kind and verdicts: needed, bug reproduced, by design;
  the problem; one example; what the change does; size and GitHub checks), each text whole, in
  everyday words and with nothing of the pull request's description ([§5.8](#58-short-answers-and-the-description-as-a-claim)), the `[Full report](<url>)` line
  when the report is published, and a line saying the PR review follows. Open items,
  when there are any, are listed below the same summary. It is posted, reconciled and
  recorded like any review of this graph: one per head (the idempotency key and the head
  marker stop a second post), and the ledger's `design` section records the head, so a
  head is never reviewed again. A clean run therefore needs the write grant.
  `comments.designPassedNote` is accepted and ignored.
- **An invalid pull request** (0.19.0, [§5.6.2](#562-findings-and-the-maintainers-validity-decision)).
  After a `pr-validity` answer of `invalid`, one `COMMENT` review is posted: first
  line `Intake review: invalid`, the head marker, the round line, the maintainer's
  reason, each supported finding with its evidence, the `[Full report](<url>)` line
  when Pages is on, and the sentence that the maintainer's judgment closes the pull
  request. No inline comments. It is posted, reconciled and recorded like any review
  of this graph (key `design-<head12>`; the ledger records N1 as the open item).
  Then, in this order:
  1. **Close.** One `graphloom.github/close-pull` write on the runner config's
     `github.closeTokenEnv`, its own token. It reads the pull request first: merged
     is `refused` (a merge is never undone here; the run stops for the operator),
     already closed is `reconciled`, otherwise it sends `PATCH state: closed`; an
     ambiguous failure reads the pull request again before anything is sent twice. It
     binds no head: the judgment is about the change's purpose, so **a head that moved
     since the review started does not stop the close** (the review still names the
     commit it covers, [triage loop §6.2](design-pr-triage-loop.md#62-a-review-pins-the-commit-it-started-on)).
     Without the grant the review is already posted and the run stops
     `closing not enabled` (`needs: authority`), naming `github.closeTokenEnv`; a
     resume after the grant closes.
  2. **Label.** The guarded `transition-stage-label` moves `gl:intake-review` to
     `gl:invalid` (the profile's `stageLabels.invalid` names another `gl:` label),
     bound to the head the review covers, so a moved head leaves the label alone.
  3. The run ends `complete` with the outcome `invalid-closed` and nothing to deliver:
     `intake review: invalid at <sha7> on the maintainer's judgment; the review is posted (<url>) and <owner>/<repo>#<N> is closed`.
- **Posting not enabled.** With a review to post (every head has one) and no
  `github.writeTokenEnv`, the run stops final with `posting not enabled`, naming
  the report and the round-1 record; a resume after the grant posts.
- **Stage label** (`stageLabels.transition: true`, for the loop of
  [pr-triage-loop §6](design-pr-triage-loop.md#6-outcome-labels-and-transitions)). After the
  review is posted and the ledger records the head, one guarded
  `graphloom.github/transition-stage-label` write bound to the head moves the pull
  request's stage label: nothing open → `gl:code-review`; N1 open → `gl:needs-maintainer`;
  else `gl:awaiting-author`. The write is by (graph, head, target): a retry finishes it or
  sees it done. A head that moved on (`stale`) or a label someone else changed (`moved`)
  leaves the label alone and the run ends `complete`. The label is never touched by a run that
  did not finish (a stop, a failed post, posting not enabled); with the runner's write
  withheld the run stops `posting not enabled` naming the stage label. The profile key is
  off by default, so a manual `task new` run moves no label.
- **The report page, by choice.** With `comments.reportPages` (`{ repo, branch?, keep?, baseUrl? }`),
  a review that is posted first publishes `review.html` and its appendix to that
  reports repository on GitHub Pages and carries one more line, `[Full report](<url>)`,
  after its first section; the first three lines are unchanged. The runner config's
  `github.reportTokenEnv` grants the write; without it, or when the publication
  fails twice, the review is posted unlinked and the result says so. Nothing
  blocks the review ([PR review §6.11.1](design-pr-review-graph.md#6111-publishing-the-report)).
- **Ledger.** `ledger-published` advances the `design` section (from this run's
  Answers write) with the head's `round1` (`items` or `clean`), `open`, and any
  review and comment ids. The `review` section is never written.

**The result.** The run ends `complete`, the line in its result:

- with open items: `intake review: changes requested: <n> open on <owner>/<repo>#<N> at <sha7>; posted (<url>)`;
- clean: `intake review clean at <sha7>; the clean intake review is posted (<url>). Next: graphloom task new pr-review <owner>/<repo>#<N> --profile <name>`, with the profile's `name`;
- with `comments.reportPages` and a review posted: the line ends `; report <url>`, or `; the report was not published (<why>), and the review does not link it`.

The line is data; no run is started by it ([§2](#2-the-run)).

## 10. Roles, budgets and sessions

| Role | Default harness | Constraint |
|---|---|---|
| `reporter` | `claude-code` | Writes the neutral report |
| `diagrammer` | the reporter's | Optional; the diagram job only ([PR review §6.10](design-pr-review-graph.md#610-features-and-their-data-flow)) |
| `report-checker` | none | Optional; `distinctFrom: ["reporter"]` when named. Absent in the shipped profile ([§10.1](#101-running-without-the-checkers)) |
| `answerer` | `claude-code` | Claude Code or Codex only, so its session can be opened. Answers N1, then the other questions in batches of at most 15 ([§5.7](#57-answers-in-batches)) |
| `answer-checker` | none | Optional; `distinctFrom: ["answerer"]` when named. Absent in the shipped profile ([§10.1](#101-running-without-the-checkers)) |

### 10.1 Running without the checkers

*Decided 2026-12-20 (0.4.0).* The claim checker and the answer checker are
independent second-harness passes over the reporter's and answerer's output. On
`apache/skywalking-banyandb#1552` they were 13 of the 46 jobs of a 19-minute run and a
large share of its tokens, and they need a second harness that not every machine has.
Both roles are now optional, like `diagrammer`; the shipped profile names neither.

When a role is absent:

- the job is skipped, with its requirement (`claims-checked`, `answers-grounded`)
  and validator, and the "independent checker on another harness" distinctness
  rule for it;
- the plugin's own deterministic checks stay: quotes are located in the trees,
  searches are re-run, and every citation is verified. What is lost is the second
  model's judgment of whether a claim follows from its evidence;
- nothing unchecked is relied on, with one exception: **a cited finding**
  ([§5.6.2](#562-findings-and-the-maintainers-validity-decision)). Its consequence is a
  question for the maintainer, never an automatic action: the run waits on `pr-validity`,
  and nothing negative happens without the maintainer's `invalid` answer, so the human is
  the independent check. The finding is said to be `unchecked (no answer checker ran)`
  in the question, the report and the posted review;
- nothing unchecked is called verified: `review.md`, `review.html` and the posted
  review say "not checked (no answer checker ran)", and each answer's
  `check.verdict` is `unchecked`;
- whether the author's reply settles an open item is judged by one small job instead ([§7.1](#71-the-authors-replies-0210));
- **N1 stays questionable.** An answerer's `unnecessary` is its own word; without
  a checker it is not relied on to skip the other questions, so the conclusion is
  `questionable` and every question is asked (decision `ask-all`). Its `breaks`
  statements count as the answerer's own, noted "as the answerer says; unchecked".

A profile that still names a checker keeps today's behavior for that role. The
trade-off is cost against a second opinion: the open items a clean-looking review
posts are the answerer's reading, so the maintainer reads them as that.

A `harnesses.<role>` entry is a harness id or `{ harness, model?, effort? }`
([PR review §13.1](design-pr-review-graph.md#131-roles)). The `reviewer-<aspect>`
and `verifier-<aspect>` keys are `pr-review`'s, accepted unread. The supervisor
preference is Pi, then Claude Code, then Codex. The default budgets are
`agentInvocations` 1,200, `jobs` 220, `decisions` 240, `corrections` 12,
`activeMs` 4 h and `waitMs` 6 h.

`graphloom session open <run> --stage answers` forks the answering session, and `--stage
report` the reporter's, as in
[PR review §17](design-pr-review-graph.md#17-discussing-a-run-graphloom-session-open).
Nothing said there reaches the run.

## 11. Rehearsal scenarios

Scenario data in `src/rehearsal.ts`, with offline GitHub reads and canned
commands; none probes Docker. `report`, `report-corrections`, `injection`,
`large-pull-request`, `state-lifecycle`, `feature-data-flow`, the diagram variants
and `large-artifacts` exercise the shared report. The intake review's own:

| Scenario | Expect |
|---|---|
| `design-clean` | Round 1 finds nothing: Publish posts the clean review with its summary and records the head as clean; the run ends `complete` |
| `answer-finds-existing-feature` | The `existing-feature` answer cites `ParseDuration` outside the change: an `existing` item |
| `answer-reuses-existing-feature` | The base's `schedule` does what the change needs and the line the pull request adds calls it: the answer claims the reuse at that line, the checker supports it, round 1 notes it and is clean |
| `answer-no-library-with-whole-repo-search` | "None found", with the whole-repository searches and every go.mod entry with its source status |
| `answer-checker-contradicts` | The checker's own search finds an equivalent in a vendored directory: one correction |
| `needs-author-purpose`, `purpose-stated` | A purpose nobody states is `needs author`; a stated one is recorded with where it is stated and not asked |
| `linked-issue` | The body names the issue it fixes and a design document: Fetch reads the issue, the reporter gets it and not the body, D1 is asked, and the purpose the body states is not asked of the author |
| `wording-corrected`, `wording-settled` | A report and answers that copy the body or name code on the first page go back once; what is left after that is settled by plugin code and the run goes on |
| `bug-fix-clean` | A fix whose added test checks the cause: B1 fails on the base, B2 finds no decision, B3 `gap-closed`; clean |
| `bug-fix-test-symptom-only`, `bug-fix-no-test` | B3 `symptom-only` (the added test asserts only the symptom) and `not-closed` (a fix with no test): one `test-gap` item each |
| `feature-design-matches`, `feature-design-deviates` | The body names `docs/design/README.md`: D1 is asked, a match is clean, a deviation is a `design-mismatch` item; a feature that names no design (`design-clean`) asks no D1 |
| `necessity-unnecessary`, `necessity-disputed`, `necessity-necessary` | The skip; the downgrade to `questionable` after two refutations; every question after `necessary` |
| `necessity-principles`, `necessity-principle-broken`, `necessity-principle-unsupported` | Principle verdicts; a supported break makes N1 `questionable`; an unsupported one changes nothing |
| `incremental-round1` | A later head: N1 carried, every other question asked |
| `re-review-after-reply` | The same head after the author's reply: one question asked again, the reply judged, the rest carried ([§7.2](#72-the-same-head-after-a-reply-0220)) |
| `finding-rare-edge-case`, `finding-over-strict-scope` | A supported finding: the run stops on `pr-validity` after Report; `valid` continues with every question, `invalid` posts the verdict and closes; a decline keeps waiting |
| `finding-partial`, `finding-uncited` | With a checker, a partial finding is recorded and changes nothing (without one, a cited finding stops like any); an uncited one is dropped and never stops |

## 12. Version history

- **0.1.0:** round 1 as its own graph, split out of the two-round `pr-review`
  0.26/0.27 ([PR review §18](design-pr-review-graph.md#18-version-history)): the
  narrowed questions, the `other` rules, static-only measurements, N1 carried on a
  later head, the gate without a missing-test kind, the clean review posted and
  the optional note, the result naming `pr-review`, and the ledger's `design`
  section.
- **0.1.1:** the kit's record of the report's claim checks, so a reentry to Fetch
  with the candidate unchanged accepts the Report stage again
  ([PR review §5.1](design-pr-review-graph.md#51-convergence-after-a-reentry)).
- **0.1.2:** the briefing counts round 1's open items with the gate's own
  function, labelled **Open items for the author** in `review.md`, `review.html`
  and `review-appendix.html`, so it always agrees with `round1.json` and the
  posted verdict (it counted only `needs author` answers, and said 0 while
  apache/skywalking-banyandb#1485 had two partially answered items)
  ([§5.5](#55-output-one-file)); an item anchors at the first in-diff line its
  answer cites, before the change's first cite ([§8](#8-the-gate)).
- **0.1.3:** the review kit reads a large pull request's hunk headers in groups of
  files that each fit one command report, and lists a file whose own headers do not
  fit as not measured, rather than failing the Report stage (it blocked
  apache/skywalking-banyandb#1487, 181 files)
  ([PR review §6.8](design-pr-review-graph.md#68-measurements)).
- **0.1.4:** every command the review kit plans fits the command executor's input
  bounds: a diff group whose argv would be over 64 strings (a path each, two for a
  rename) is halved before it is dispatched, where 0.1.3's halves of
  apache/skywalking-banyandb#1487's 181 files were rejected unrun and planned again;
  static batches likewise, jobs packed by count and bytes, and a command job over a
  bound goes to the supervisor rather than the executor
  ([PR review §6.8](design-pr-review-graph.md#68-measurements)).
- **0.1.5:** the static Go tool runs with its own Go environment: `GOROOT` is the
  root of the `go` it runs, not one inherited from the operator's shell that the
  sandbox did not bind (apache/skywalking-banyandb#1487: every `static-go-*` batch
  exited 2 with `go: cannot find GOROOT directory`), and the toolchain, workspace,
  flags and paths settings are the tool's own; the `go-root` check and the host's
  `go env GOMODCACHE` no longer stop on an inherited `GOROOT` either
  ([PR review §6.8](design-pr-review-graph.md#68-measurements)).
- **0.1.6:** a part-set write is sized against the dispatch guard's own bound, so
  each part's job, with its chunks JSON-escaped, stays within the 247,808 bytes the
  guard lets one command take (apache/skywalking-banyandb#1487: the Report stage
  planned `report-json-p1` at 250,050 bytes, which the guard refused, and
  `report.json` was never written); single-command writes, the ledger write and
  the diagram check use the guard's own check too
  ([PR review §6.6](design-pr-review-graph.md#66-output)).
- **0.1.7:** the diagram flow reads the diagram job's runs of the Report stage's
  latest attempt, not the stage's first two runs, so after a reentry or a resume
  that sends the run back to Report the `change-report` validator judges the
  drawings the graph wrote and `report.json` recomputes (apache/skywalking-banyandb#1487:
  the validator replayed the first attempt's drawing and the Report stage could not
  be accepted again); and the answers' replay clears an earlier attempt's revision
  when a new attempt answers afresh
  ([PR review §5.1](design-pr-review-graph.md#51-convergence-after-a-reentry)).
- **0.1.8:** the rehearsal scenarios expect where the graph ends: one with open
  items stops after Round 1 with `posting not enabled` (a rehearsal never posts),
  and a clean one (`design-clean`, `added-other`, `other-corrected`,
  `incremental-round1`) succeeds `complete`; they said `report ready` and
  `stopped`, from before Round 1 and Publish. Every scenario is `ready` with
  `graphloom rehearse --offline`
  ([rehearsal design §4.6](design-graph-rehearsal.md#46-hermeticity-and-time)).
- **0.1.9:** an `existing-feature` answer lists the equivalents it names, each
  with the citations that show it and whether the pull request already uses it,
  at the added head lines that call or import it; the claim is checked against
  the diff and judged by the checker, and an equivalent the pull request is
  verified to reuse is `noted`, not an `existing` item
  ([§5.4](#54-answers), [§8](#8-the-gate)). On
  apache/skywalking-banyandb#1496 the answer said the new suite calls the base's
  cluster setup and watch-pause helpers, and the gate still raised it as "the
  codebase or a declared library already has this". The
  `answer-reuses-existing-feature` scenario rehearses it. An answer recorded
  before 0.1.9 is read as before.
- **0.2.0:** the shared review profile. The kit's parser reads a profile's
  `projectReview`, which issue-fix and pr-review read too: its design document
  globs join `questions.designDocs` and its context documents join `context` for
  N1, its principles file stands for `questions.principles` (both at once are
  refused), and its rules are accepted unread. A config may be a profile set; the
  intake review reads its own entry, or pr-review's when it has none
  ([PR review §3.2.2](design-pr-review-graph.md#322-keys-per-graph),
  [issue-fix: one shared review
  profile](design-issue-fix-graph.md#b-one-shared-review-profile-0230)).
- **0.2.1:** the review kit change of issue-fix 0.24.0 (`leads.ts` and
  `tools/gometrics` moved into the kit, which the vendor step now copies into
  `tools/gometrics`); the intake review's behavior is unchanged.
- **0.2.2:** the review kit change of issue-fix 0.37.0 (`textcut.ts`: a pull request
  body the GitHub read cut is said to be cut in every job's pull request text, as in
  pr-review 1.3.2), and the author's replies the answer checker reads say where they
  are cut at 600 characters, and when the read cut one, instead of ending in a bare `…`.
- **0.3.0:** the loop (docs/design-pr-triage-loop.md stage 2): the `loopCandidates` hook
  (`src/loop.ts`) with its manifest `loop` section; Fetch started by a loop (the guard's exits 4–6,
  `refs/pull/<N>/head` fetched by `refresh_base`, HEAD moved to the merge base, a moved head ends
  `superseded`); the profile keys `loop` and `stageLabels`; the stage-label transition at Publish;
  the shipped `loops/banyandb-intake-review.json`. Review kit: `stagelabels.ts`, `loopfetch.ts`, the
  guard's new exits, the two profile keys (pr-review 1.3.3, pr-maintain 0.8.5, issue-fix 0.37.1).
- **0.4.0:** `report-checker` and `answer-checker` are optional roles, absent from the
  shipped profile: no claim-check or answer-check job, `claims-checked` and
  `answers-grounded` dropped, answers recorded `unchecked`, an unchecked N1 `unnecessary`
  kept `questionable` ([§10.1](#101-running-without-the-checkers)). Review kit: the
  profile's `checkers` flags (pr-review 1.3.4, pr-maintain 0.8.6, issue-fix 0.37.2; 0.6.0: 1.3.5, 0.8.7, 0.37.3).
- **0.5.0:** the `answerer` answers in batches of at most 15 in every mode, one continuing
  session; the `batch-answerer` role is gone, its profile key not read
  ([§5.7](#57-answers-in-batches)).
- **0.6.0:** four stages, Fetch, Report, Answers and Publish: the questioner and the `other`
  question type are removed (the questions are the plugin's own; `purpose` is answered, quoting
  the pull request's text when it states one), Questions and Answers are one stage, and Round 1
  is its last step, the open-item gate ([§2.1](#21-the-graph-at-a-glance)). `harnesses.questioner`
  and `harnesses["batch-answerer"]` are accepted and not read. The topology tests list
  `fetch, report, answers, publish`.
- **0.7.0:** the question set depends on the kind of change ([§5.1.1](#511-the-question-set-depends-on-the-kind-of-change)): a fix asks `B1` (is the bug real: a reproduction run on the base) and `B2` (a design decision or compromise); a feature the feature questions; an unlabelled or both-labelled pull request both. New gate kinds `not-reproduced` and `by-design`; the answer's `finding`; the profile key `kind`. Review kit: `prkind.ts` and the profile key (pr-review 1.3.6, pr-maintain 0.8.8, issue-fix 0.37.4).
- **0.8.0:** renamed from `pr-design-review` to `pr-intake-review` (user decision 2026-12-20): the plugin directory and package (`@graphloom/plugin-pr-intake-review`), graph id, ledger and ref names (`refs/graphloom/pr-intake-review/…`, `pr-intake-review-*-v1`), the loop file (`banyandb-intake-review.json`), the report titles ("Intake review"), the design document, and the stage label `gl:design-review` → `gl:intake-review` (executor-github 0.11.2, pr-maintain 0.8.9). Earlier history entries keep the old names. Nothing was deployed under the old name: no ledger or ref of `pr-design-review` exists on a live pull request.
- **0.9.0:** `comments.reportPages`: the report page is published to a Pages repository (`graphloom.github/publish-report`, executor-github 0.12.0, the runner config's `github.reportTokenEnv`) and linked from the posted review ([PR review §6.11.1](design-pr-review-graph.md#6111-publishing-the-report)). The review kit gained the key and the publication plan (pr-review 1.3.8, pr-maintain 0.8.10, issue-fix 0.37.6).
- **0.10.0:** the report page leads with a summary box (kind, the verdicts, what it does and why, open items, size), then the open items with their evidence (the reproduction run on the base: command, output, the case folded; a quoted design decision), then what changed, the risk folded, and the questions and answers as one table in plain words ([PR review §6.11](design-pr-review-graph.md#611-the-html-report)); `qa.json` gains `kind` and `kindWhy`; `review.md` starts with the kind and the verdicts; the reporter's prompt gains a precision paragraph (review kit: pr-review 1.3.9, pr-maintain 0.8.11, issue-fix 0.37.7).
- **0.11.0:** a leaner Report stage. (1) The diagram job is decided by plugin code (`diagramplan.ts`): a fix draws no data flow, a feature or an unsure kind draws the features that have a path (two stages and a flow), and only a lifecycle with at least two transitions counts as a state machine; when nothing is worth drawing no job is dispatched, and a job that returns no diagram at all is not asked again (the plugin's own drawing stands). (2) The reporter's result is repaired in code before it is validated (review kit `repair.ts`): an overview over six sentences keeps its first four, a change's two sentences are joined into one, a cite's `symbol` hint the patch does not contain is cleared, an item over its bound is cut at a sentence, a feature named by two changes stays with the first, a core file no cite names is left out; before, each of these sent the reporter a correction (every run of #1551 and #1552 had one). What code cannot fix (a cite outside the hunks, no cite for the only core file) still goes back. (3) `areas` is already `[]` outside large mode and costs no work. Review kit: pr-review 1.3.10, pr-maintain 0.8.12, issue-fix 0.37.8.
- **0.22.3:** Carries the review kit change of issue-fix 0.50.0 (the profile keys `lint` and `lintConfig`, [linted pins](design-issue-fix-graph.md#linted-pins-and-findings-that-must-change-one-0500)); nothing in the graph changed.
- **0.22.2:** The answerer's assignment carries the rules of the question types it asks, not of all six. Every agent that writes for a newcomer is told to aim for about 70% of a length limit, since a text over its limit is sent back. No node, edge, outcome or contract changes.
- **0.22.1:** Carries the review kit change of issue-fix 0.45.0 ([model and effort per role](design-issue-fix-graph.md#model-and-effort-per-role-0450)); nothing in the graph changed.
- **0.22.0:** A reply can close an item without an answer checker: one read-only job judges whether it settles the question
  ([§7.1](#71-the-authors-replies-0210)). A second review of the same head after a reply asks only the open questions again, carries the report and every
  other answer, and raises no new item ([§7.2](#72-the-same-head-after-a-reply-0220)). New result contract `reply-judgment-v1`; no node, edge or outcome changes (pr-review 1.11.0).
- **0.21.0:** A review that runs again sees the author's replies ([§7.1](#71-the-authors-replies-0210)): those in an item's thread and, for an item of the review's body, in the conversation. The answer checker judges whether a reply settles a question (`reply` in its verdicts), and a settled one closes its item. The report may not repeat a reply. The loop starts one more review when the trigger label is set again on a reviewed head ([triage loop §2](design-pr-triage-loop.md#a-trigger-label-set-again-on-a-reviewed-head)). Review kit: `replies.ts`, `reviewloop.ts`, `overlap.ts` (pr-review 1.10.0, pr-maintain 0.28.0, issue-fix 0.44.1); executor-github 0.23.0.
- **0.20.1:** Carries the review kit change of issue-fix 0.44.0 (its profile's `pullRequest.releaseNote`, [the release note section](design-issue-fix-graph.md#the-release-note-section-0440)); nothing in the graph changed.
- **0.20.0:** A report a newcomer can read ([PR review §6.14](design-pr-review-graph.md#614-a-report-a-newcomer-can-read), [§5.8](#58-short-answers-and-the-description-as-a-claim), [#575](https://github.com/hanahmily/graphloom/issues/575)). (1) No text a person reads is cut: over its budget `review.html` folds whole blocks in a fixed order, never the problem, the example or what the change does. (2) Nothing of the pull request's description is in a report or a posted review: the reporter and the diagram job are not given it, a text that shares a run of eight words with it is sent back once and then loses the sentence, and the answerers read it only as a claim to check, so an author is not asked for what it states. (3) `review.html` has no path, identifier or code; the appendix has them all, the cards' code, the files to read first and the risk map included. (4) Everyday words, checked against `report.glossary` and the names of the diff; every answer has a `short` form (`answers-v1` and `necessity-v1` gain `short`, answers gain `stated`). Fetch reads the linked issue. The `claims` section, the purpose's source and quote and the **Terms** line of the review are gone. Records and reports of earlier versions still load. Kit: pr-review 1.9.0, issue-fix 0.43.3, pr-maintain 0.22.1.
- **0.19.0:** N1 gives two findings, `rare-edge-case` and `over-strict-scope`; the answer checker judges each, and only a `supported` one stops the run on the declared approval `pr-validity` (`verdict=valid|invalid`, `reason`; `needs: "decision"`), before another question or the post. `valid` goes on as today; `invalid` posts one review (`Intake review: invalid`, the maintainer's reason, the evidence, the report link), then closes the pull request with `graphloom.github/close-pull` (runner config `github.closeTokenEnv`; without it the run stops `closing not enabled`, `needs: authority`), moves `gl:intake-review` to `gl:invalid` (`stageLabels.invalid`) and ends `invalid-closed`. `necessity-v1` and `answer-check-v1` carry a required `findings`, and records without it still read. Without an answer checker (the shipped profile), a cited finding stops the run all the same, said to be unchecked: the stop only asks the maintainer. Kit: `stageLabels.invalid` (pr-review 1.8.1, issue-fix 0.43.2, pr-maintain 0.20.1). executor-github 0.19.0. A run without a stopping finding is unchanged ([§5.6.2](#562-findings-and-the-maintainers-validity-decision)).
- **0.12.0:** A clean round 1 posts one `COMMENT` review too (`Intake review: no open items`, a 3–5 line summary, the report link); `comments.designPassedNote` is ignored. Backticks in the report's prose render as `<code>` in `review.html`. N1's search limit is repaired in code (the first 12 searches kept) so the answers stage does not run twice. The profile gains `toolchains` (the graph declares them; `{ "go": "from:go.mod" }` runs the bug check on the target repository's Go). Kit: profile `toolchains` (pr-review 1.3.11, pr-maintain 0.8.13, issue-fix 0.37.9 vendor it).
- **0.12.1:** The published report carries its appendix: the pages are sent gzipped when the plain pair does not fit one executor input (executor-github 0.12.1 unpacks them), so `review-appendix.html` is published next to `review.html` and the page's links resolve; a pair that does not fit even packed leaves the appendix out, removes the links to it and says so in the result line. Kit: pr-review 1.3.12, pr-maintain 0.8.14, issue-fix 0.37.10.
- **0.12.3:** An answered question is not published. The gate asks the author about duplication only: an equivalent the pull request does not use is an item unless the answer gives a `justification` (the new equivalent field, validated: at most 400 characters, empty for a reused one); a citation no equivalent lists is context; a B1 reproduction that was not run is the environment's (noted, not an item, with a `Not verified` line in the summary); the review summary says `Answered in the report: N questions`. Earlier answers keep their recorded behaviour: with no `justification` an unused equivalent is a duplicate. The review kit is unchanged.
- **0.12.2:** The graph registers its `loopCandidates` hook. 0.11.x and 0.12.x exported it from the package but `createGraph()` did not return it, so a hub loop on this graph stopped at `the plugin has no loopCandidates hook`; a test now reads the hook from the plugin the host loads. No change to the review itself; the review kit is unchanged.
- **0.12.3:** An answered question is not published. The gate asks the author about duplication only: an equivalent the pull request does not use is an item unless the answer gives a `justification` (the new equivalent field, validated: at most 400 characters, empty for a reused one); a citation no equivalent lists is context; a B1 reproduction that was not run is the environment's (noted, not an item, with a `Not verified` line in the summary); the review summary says `Answered in the report: N questions`. Earlier answers keep their recorded behaviour: with no `justification` an unused equivalent is a duplicate. The review kit is unchanged.
- **0.13.0:** A concise, example-driven report ([§6.12 of the PR-review design](design-pr-review-graph.md#612-the-concise-report)). The summary has one quoted before/after example and at most 120 words; `review.html` shows what changed as at most six title-and-one-line cards with the detail folded, three files to read first, the data-flow diagrams right under the summary, three spots to look first above the folded risk map, and, for a pull request stacked on another open one (#1556 over #1555), what it inherits, folded. The reporter result's new fields are validated against the patch and repaired by code; Fetch gains the `list-pulls` read. The report and Q&A schema ids are unchanged (the fields are additive).
- **0.13.1:** The large rehearsal scenarios carry `budgets.jobs: 150` (the large-mode budget pre-check needs 56 jobs with six changes allowed); no behavior change.
- **0.15.2:** The visible-words budget of `review.html` is not a problem of the run. It was a validator problem: a report whose open item carried long evidence (a reproduction's output, a quoted statement, five citations) showed 711 words against 600, went back to the reporter three times and then stopped asking the operator which counting rule applies (apache/skywalking-banyandb#1573). Now the page writer counts that evidence: the limit levels bound the evidence, the citations and a bug check's answer above the fold and the two tightest levels fold all of it, the written page is no longer checked for its words, and a page still over after the tightest level says so in one line. The counting rule is written down (visible body text with closed folds not counted, [§6.12](design-pr-review-graph.md#612-the-concise-report)). No reporter re-run and no operator question for a budget breach.
- **0.18.0:** The loop hook names each candidate's group, `pr:<owner>/<repo>#<N>`, and the shipped loop sets `limits.maxLivePerGroup: 1`: one live intake review per pull request ([triage loop §6.3](design-pr-triage-loop.md#63-several-loops-on-one-pull-request), #537). No node, edge or outcome changes.
- **0.17.0:** A review pins the commit it started on ([triage loop §6.2](design-pr-triage-loop.md#62-a-review-pins-the-commit-it-started-on), #536; [PR review §8.5](design-pr-review-graph.md#85-publish)). Fetch takes the request's commit and, when the head moved, reads the pull request's own diff from the Git objects; the head is read once, at the last step before Publish: unmoved or only base-merged, the review is posted on the pinned commit (with the line "Reviewed at …; the head has since moved to … (no change to the pull request's own diff)"); the author changed the diff, one catch-up by the answerer's harness over the delta, with the design questions as its focus, listed in the review (a clean review stops being clean: its first line follows the new items) and posted on the new head; a second move is said, not followed. The review is posted with `commit_id` of the commit it covers; the trigger label write is bound to the head the review covers. The `superseded` no-op stays only for a commit that cannot be fetched. New result contract `catchup-v1`; no node, edge or outcome changes.
- **0.15.3:** A head that moved only by a merge of the base is the same change ([triage loop §6.1](design-pr-triage-loop.md#61-a-head-that-moved-only-by-a-merge-of-the-base-is-the-same-change)): the run that consumes its trigger label reads the pull request's head after the review is posted and, when it moved, its files at the new head; if their added and removed lines equal the reviewed head's (kit `samechange.ts`, fail closed) the label write is bound to the new head, otherwise it stays bound to the reviewed one and finds it stale.
- **0.15.5:** A review superseded before Fetch is a successful no-op, not a blocked run (found on #1603, s-6ba82221: the head moved before Fetch, the run stopped `complete` from Fetch, which the controller refuses while Fetch is not accepted, so the run landed `blocked` and an operator cancel held the loop). The definition now declares Fetch terminal (explicit chain edges, `terminal: [fetch, publish]`); Fetch's three validators accept the evidence of a head that moved (the guard found the head missing and the refreshed pull ref stands elsewhere: kit `supersededFetch`); the graph then stops `complete` with the outcome `superseded` (`succeeded (superseded)`, nothing to deliver), reading nothing, reviewing nothing and posting nothing. The loop's subject is done for that head, and the new head is a new subject. The reason no longer assumes an author's push (found on #1596 and #1604, whose heads moved by the maintenance loop's own base merge): it names the old and new head and the new head's subject, read from what the refresh already listed. The manifest states `sdkProtocol: 2` (a declared topology, [graph topology §11.2](design-graph-topology.md)): a run started on an earlier version cannot move to this one with `--update-plugin` and finishes where it is.
- **0.16.0:** Written for a newcomer, and two more questions ([PR review §6.13](design-pr-review-graph.md#613-written-for-a-newcomer)). Found on #1555 and #1573: the summary and its example read as jargon to someone who has never seen the project. The reporter now states the problem first, with one worked example with real values and a `terms` list explaining each project word, in sentences of at most 25 words, and the answerers and diagrams are told the same; code checks the sentence length, the problem-first opening, a real value in the example, plain `readFirst` lines and the terms (including those of the profile's new `report.glossary`). Summary budget 120 words (terms not counted), example texts 45 words, page limit levels retuned and still not blocking. Bug fixes ask `B3` ([§5.1.1](#511-the-question-set-depends-on-the-kind-of-change)): why the existing tests did not catch the bug and whether the added test checks the cause (published as `test-gap` only for `symptom-only` or `not-closed`). A feature (or an unsure kind) linked to a design asks `D1` ([§5.1.2](#512-is-the-pull-request-linked-to-a-design)): does it match the design (published as `design-mismatch` only for `deviates`); absent when no design is linked, found by the new profile key `design.paths`. The published review leads with **The problem**, **Before and after**, **What the change does** and **Terms**. Rehearsal scenarios `bug-fix-test-symptom-only`, `bug-fix-no-test`, `feature-design-matches`, `feature-design-deviates`; the bug scenarios now change a test file. pr-review 1.6.0, issue-fix 0.40.2, pr-maintain 0.14.1 carry the kit change.
- **0.15.1:** The profile parser reads `comments.floor` (the PR review's posting floor) and accepts it unread; behavior unchanged.
- **0.15.0:** `stageLabels.consume`: after its review is posted and recorded the run removes the `gl:intake-review` label that triggered it, one guarded `transition-stage-label` (`from` the label, `to` empty) bound to the head; it sets no next stage, so a clean review no longer sets `gl:code-review` (set `stageLabels.transition` for the old moves; the two are exclusive). The loop hook is the kit's shared `reviewLoopCandidates`; behavior is unchanged.
- **0.14.0:** A hard visible budget for `review.html` (about 600 words outside folds, [§6.12](design-pr-review-graph.md#612-the-concise-report)): the summary and the example are in plain words with no code identifier (validated; the quoted evidence is folded), the page is rendered at the lightest of four limit levels that fits, the questions table and every card's detail are folded, open items above the fold are at most six, and the cards' cited code is bounded for the whole page.
