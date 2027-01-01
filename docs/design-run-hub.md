# GraphLoom run hub

Status: implemented in this worktree, with deployment qualification outstanding.
The local CLI, durable scheduler, managed controller/runner contract, reusable
panels and terminal watch are connected. This extends the
[core design](design-typescript-core.md) without changing graph topology,
acceptance, supervisor authority or run budgets.

The [throwaway panel prototype](../apps/graphloom/prototype-monitor-panels/README.md)
remains a fictional visual-review artifact. Production rendering now lives in
`packages/monitor`: text, ANSI, JSON and bounded Markdown/KaTeX, ELK topology with
complete adjacency fallback, and quantitative cell charts. Tests use fake
process drivers, real gated child processes with cgroup filesystem fixtures,
scripted controller runs and renderer fixtures. Real delegated
systemd/cgroup/container stop/restart qualification and deployed HAPI assistant
color qualification remain operational checks; no service was deployed as part
of implementation. Unknown chat hosts use plain output.

## 1. Outcome and scope

An operator starts one daemon and sets `maxConcurrentRuns`. Users submit tasks;
the hub queues them, starts each as a GraphLoom CLI process in a systemd user unit of its own when slots are available,
reports progress and resource use, and schedules eligible resumptions. A submission
keeps the same run ID across every resume. The queue survives daemon and machine
restarts.

The first version serves trusted users acting through one Linux account, on one
machine, through a Unix socket. Separate Unix accounts can run separate hubs with
separate credentials and limits. Network access, tenant isolation, multiple
machines, graph dependencies, and a web interface are later work. Existing direct
`graphloom run` remains available and outside the hub's limit; the limit is global
to one hub, not a machine-wide limit on arbitrary processes.

Monitoring means run status, stage progress, and resource usage: recorded model
calls, tokens and cost when available, budget consumption, elapsed/active time,
and process CPU/memory with explicit measurement coverage.
Usage rates supplement those totals. Provider cooldowns remain visible as waiting
states used by automatic continuation; enforcing provider rate limits is outside
the requested scope. The concurrency limit controls how many runs execute at once.

## 2. Ownership and package seam

```mermaid
flowchart TD
    U[CLI clients] --> H[Hub: durable queue and run slots]
    H --> A[GraphLoom CLI child: run A]
    H --> B[GraphLoom CLI child: run B]
    H --> Q[Queued and waiting submissions]
    A --> CA[Controller, plugin host, runner, supervisor]
    B --> CB[Controller, plugin host, runner, supervisor]
    CA --> SA[Run A state and evidence]
    CB --> SB[Run B state and evidence]
    SA -. observations .-> H
    SB -. observations .-> H
```

| Module | Owns |
| --- | --- |
| New `packages/hub` | Submissions, slot admission, launch journal, retry timing, process lifetime, hub observations |
| `apps/graphloom` | `hub` commands, socket transport, installed-version dispatch, managed child bootstrap |
| `packages/controller` | Run initialization, lock and ownership, evidence, receipts, budgets, reconciliation, structured continuation eligibility |
| `packages/runner` | Jobs, sandboxing, executor children and external execution cleanup |
| `packages/supervisor` | Investigation and recovery within a run |

The hub is a deep module: callers submit, inspect, and control submissions without
coordinating processes, persistence, or timers. Its private scheduler and process
adapter are tested through that interface. Graph plugins never import the hub;
they do not know whether their controller was started by a terminal or a daemon.

The hub never writes `state.json`, synthesizes receipts, edits a stopped run's
budgets, or diagnoses graph failures with another agent. It requests operations
from the CLI version that owns the run. Existing pinning and upgrade rules apply.

## 3. Operator interface

The CLI provides:

```sh
graphloom hub serve --config ~/.config/graphloom/hub.json
graphloom hub service --capture-env --token-env-file ~/.config/graphloom/hub-tokens.env --write
graphloom hub service --refresh
graphloom hub status
graphloom hub doctor --task ./tasks/fix/task.yaml
graphloom hub submit ./tasks/fix/task.yaml --key fix-14169
graphloom hub submit ./tasks/fix/task.yaml --subject github:apache/skywalking-banyandb#14169
graphloom hub submit ./tasks/fix/task.yaml --rehearsal --scenario operator
graphloom hub list
graphloom hub list --state blocked --state failed --since 3d
graphloom hub list --archived --repo widgets --grep "crash" --limit 20
graphloom hub watch
graphloom hub watch <submission> --plain
graphloom hub inspect <submission>
graphloom hub inspect <submission> --panel topology --format text
graphloom hub inspect <submission> --panel topology --format ansi
graphloom hub inspect <submission> --panel overview --format markdown --chat-renderer katex
graphloom hub inspect <submission> --panel topology --stage review
graphloom hub inspect <submission> --panel job --follow-current
graphloom hub watch <submission> --panel usage
graphloom hub logs <submission> --follow
graphloom hub wait --loop issue-fix --timeout 10m
graphloom hub wait --submission <submission> --until done
graphloom hub inbox
graphloom hub inbox --ack <event-id>
graphloom hub inbox --resolved
graphloom hub digest
graphloom hub digest --loop banyandb-prs --since 10h
graphloom hub limit 3
graphloom hub pause <submission>
graphloom hub resume <submission>
graphloom hub cancel <submission>
graphloom hub archive <submission>
graphloom hub purge <submission>
graphloom hub purge --archived --before 30d --dry-run
```

`graphloom --help` lists every hub command; `graphloom hub --help` lists them
alone, and `graphloom hub <command> --help` prints one command's usage and a
short description. `inspect` and `watch` take `--stage <stage>` (narrow the
topology and job panels to one stage's neighbourhood) and `--follow-current`
(select the current stage's running job instead of naming one with `--job`).

`submit` returns immediately after durable acceptance with `submissionId`, the
reserved `runId`, queue position, and a reference usable by `hub inspect`.
`--key` is an optional idempotency key: the same key and request return the same
submission; different input with that key is a conflict. Without a key, submitting
the same task twice deliberately creates two runs. The CLI always generates and
prints a key **before its first request** unless `--key` supplies one, and reuses
it after an uncertain response. A new invocation gets a new key. Raw API clients
may omit a key, but cannot safely retry an uncertain unkeyed submission.
`--subject <s>` names the work, so a second submission of it is refused while
this one holds it ([§3.4](#34-one-submission-per-subject)); `--force-subject`
overrides that.
`--rehearsal` makes a rehearsal submission, whose run runs on stand-ins with no
model calls ([§12](#12-rehearsal-submissions)). Before it queues anything, the
hub runs the submission's preflight ([§3.3](#33-submit-preflight));
`--no-preflight` skips it.

`pause` records a hold and requests a cooperative stop if active. It returns the
new desired state immediately; `inspect` shows `stopping` until cleanup finishes.
`resume` removes a hold or requests another attempt and joins the queue. It never
bypasses capacity. `cancel` permanently withdraws the submission and drains any
active execution; it retains run state and worktree. Continuing a canceled task
requires a new submission. `archive` moves a terminal, drained submission out of
the queue into the archive index ([§4.1](#41-archive-index)) and keeps its run
files; `purge` removes an archived submission's run files
([§4.3](#43-purging-an-archived-submissions-run-files)). `limit 0` stops new admissions and lets current runs
finish. Lowering a limit never kills an existing run.

`hub resume` also accepts explicit operator remedies already supported by ordinary
resume: approval inputs, the answer to a supervisor stop's question (`--answer
<id> --text <answer>`, [core §19](design-typescript-core.md#19-questions-a-supervisor-stop-asks-the-operator);
the run's observation names such a stop with the operator cause `question`),
a recheck of a requirement's check (`--recheck <requirement>`, run again on the
current candidate before anything else,
[core §6](design-typescript-core.md#re-running-a-check)),
reconciliation acknowledgement, and plugin, executor or product upgrades. They
are stored as a typed, single-use command of at most 8 KiB and applied by the
owning CLI under the run lock. `--update-plugin` follows the operator's task's
plugin link to the bundle it names at acceptance ([§4.2](#42-moving-a-run-to-a-newer-plugin)). Automatic resume supplies none of these.
Replies distinguish an accepted command from a completed run transition; what
became of the latest resume is in the submission's `lastResume`
([§3.2](#32-what-became-of-a-resume)).

Example configuration:

```json
{
  "maxConcurrentRuns": 2,
  "retry": {
    "automatic": true,
    "maxAutomaticResumes": 5,
    "maxElapsedMs": 86400000,
    "baseDelayMs": 30000,
    "maxDelayMs": 1800000
  },
  "pollIntervalMs": 5000,
  "shutdownGraceMs": 60000,
  "minFreeDiskGiB": 10,
  "diskGateExemptLoops": ["hub-housekeeping"],
  "longBlockedMinutes": 120,
  "watchdog": {
    "ownerExitGraceMs": 120000,
    "memoryPressureMs": 600000,
    "memoryPressureFullPercent": 50
  }
}
```

The elapsed retry window starts at the first automatic-resume-eligible failure.
Limits and defaults are copied into each submission at acceptance. Changing the
hub default affects future submissions; an explicit policy update is required for
existing ones. `hub limit` persists the global limit immediately. The config seeds
it on first creation; subsequent starts use the durable value and report it.

Two more `hub.json` settings belong to the loop evaluator child (§6.2, [loop design
§14.9](design-loop.md#149-where-it-runs)), neither stored per submission:
`loopEvaluatorMemory` (bytes or a size such as `512M`, at least 256M; `max` for no
limit; default `512M`), its cgroup's `memory.max`, and `loopEvaluators` (1 to 8, default
1), how many evaluator children run at once across all loops, the rest waiting in order.
`watchdog` holds the launch watchdog's thresholds ([§6.3](#63-the-launch-watchdog)).
`minFreeDiskGiB` (default 10, `0` off) is the free-disk gate on a launch, and `diskGateExemptLoops` (default none) the loops it never holds ([§6.4](#64-the-free-disk-gate)).
`longBlockedMinutes` (integer, default 120, `0` off) is how long a submission may stay blocked before the hub raises its `submission.long-blocked` event ([§8.1](#81-events-waiting-and-the-inbox)).

### 3.1 Status and history search

`graphloom hub status [--json]` reads `GET /v1/health`: hub ID, socket, the running
hub's GraphLoom version, the limit, occupied slots, per-state submission counts
(and, apart, the rehearsal submissions' per-state counts, [§12](#12-rehearsal-submissions)),
how full its state is (`Storage 43% full (...)`, [§4.4](#44-how-many-submissions-the-hub-holds)), an `Exiting:` line per `exiting` submission ([§6.3](#63-the-launch-watchdog)), a `Loop held:` line per
loop held by a run that ended badly ([loop design §8.1](design-loop.md#81-stop-the-line);
`loops.held` in the JSON), a `Loop subject blocked:` line per blocked subject of a loop that holds by subject (`loops.blockedSubjects`), the archive index's size, and any fault, retention, monitoring or archive-index
error. It is the reachability check for scripts and agent skills: exit 0 when the
hub answers without a fault, 1 when nothing answers on the socket, 3 when it
answers with a persistence fault or is shutting down. A retention, monitoring or
archive-index error is printed but keeps exit 0; admission still works. `--json`
prints the health object with `reachable` and `healthy` booleans and the
submission count in place of the records; unreachable prints
`{"reachable": false, "healthy": false, "socket", "error"}`.

Status also reports the hub process's **environment**, which its runs inherit
(§9): the first five `PATH` entries and how many follow, where `claude`,
`codex`, `git`, `gh`, `docker` and `bwrap` resolve on that `PATH` (the
runner config's `claude.command`/`codex.command` or `GRAPHLOOM_CLAUDE_BIN`/
`GRAPHLOOM_CODEX_BIN` when set; an enabled supervisor harness's own
`claude.command`/`codex.command` is looked up separately), and whether the
runner config's `github.tokenEnv`, `github.writeTokenEnv` and `github.pushTokenEnv` variables and `CLAUDE_CONFIG_DIR`
and `CODEX_HOME` are set: names and `set`/`unset` only, never a value but
`PATH`. A `Warning:` line names each CLI a configured harness needs (the runner
config's or the supervisor config's enabled harnesses; `git` for every run)
that the hub cannot find; it does not change the exit code. `--json` carries
the same summary as `environment`.

`graphloom hub doctor [--task <task.yaml>] [--json]` runs `graphloom doctor`'s
checks (platform, git and flock, the harness CLIs and their logins, docker,
confinement, the runner and supervisor configs and the token variables they
name, and with `--task` the plugin's environment checks, supervisor selection
and agent roles) **inside the hub**: `POST /v1/doctor` makes the hub run its
own installation's `graphloom doctor --json` as a child with the hub's
environment and the hub config's runner/supervisor paths, exactly what a run
it launches would find, not what the caller's shell has. The CLI resolves the
task path; the hub accepts only an absolute one and runs one doctor at a time.
The hub adds its own checks (memory, systemd, loops, free disk, and how full its state
is, §4.4). Exit codes are doctor's: 0 when no check failed, 1 when one did, and 1 when no
hub answers. `graphloom doctor` in a shell and `graphloom hub doctor` can
disagree; the second is what hub runs see.

A succeeded run whose completing stop named an outcome
([core design, the outcome of a success](design-typescript-core.md#the-outcome-of-a-success),
such as issue-fix's `skipped`) stays in the scheduling state `succeeded`; its
observation carries the outcome, which the submission keeps and its archive entry
copies, and `hub list`, its search and `hub inspect`'s overview show the state as
`succeeded (<label>)` with the result (`result: ...`, `Result: ...`). The hub never
reads the label.

`graphloom hub list` without flags lists the retained queue in queue order. Any
search flag turns it into a history search over the same records, newest
acceptance first:

| Flag | Matches |
| --- | --- |
| `--state <s>` | Repeatable; any of the scheduling states (an archived entry's final state). `exiting` is apart from `running`: `--state running --state exiting` lists every launch that holds a slot |
| `--graph <id>` | The task's graph, read from the captured task |
| `--repo <path-or-substring>` | An argument starting with `/`, `.` or `~` is resolved (and real-pathed) by the CLI and matches the repository exactly; anything else is a substring of its path |
| `--key <substring>` | A substring of the idempotency key |
| `--since`, `--until` | Inclusive bounds on acceptance time: an ISO time, or a duration before now (`90s`, `10m`, `2h`, `3d`, `1w`) resolved by the CLI |
| `--grep <text>` | Case-insensitive text in the request, the blocker, or a success's outcome label and result; a live submission's whole request, an archived entry's first line |
| `--limit <n>` | At most `n` rows (1 to 10,000) after sorting; `matched` reports the count before it |
| `--archived` | Also search the archive index (§4.1) |

The filters combine with AND. The search runs in the hub
(`GET /v1/submissions?state=…&graph=…&archived=true`); the reply keeps the list
shape, with live matches in `submissions`, a `summaries` map of each match's
graph, request digest and request first line, archive matches in `archived`, and
`matched`. The plain reply without parameters is unchanged. The hub reads each
captured task once (they are immutable) to know its graph and request; an
unreadable task matches no graph and no request text.

### 3.2 What became of a resume

An accepted resume is never dropped silently. The submission's `lastResume`
records the latest one by command ID with its status:

| Status | Meaning |
| --- | --- |
| `pending` | Accepted, waiting for a slot, or held by a pause; the next launch carries it |
| `launched` | The current launch carries it |
| `applied` | The run took it: the launch returned a run report, or the controller recorded the command applied under the run lock |
| `refused` | The run refused it before changing anything (`reason`, [§6.1](#61-a-launchs-report-of-its-end)) |
| `withdrawn` | It ended unapplied (`reason`): a cancel, a crash, a service interruption, a failed plugin reconciliation |

A pause keeps an accepted resume. A pause that lands before the launch carrying
a resume applied it (the launch's grant is withdrawn) puts the command back as
the submission's pending command; so does a launch that never started its run,
or a plain resume accepted while the launch drained. The next resume releases
the hold and its launch applies the held command: a plain `hub resume` does not
replace a held remedy, while a new remedy replaces it. A withdrawn command is
not kept, since the next launch may be an automatic continuation, which carries
no remedy.

A retried command ID with a different request is a conflict. A retry of the
same request is answered from the record, except for a resume the run never
applied: one held by a pause, or withdrawn. Its retry applies it (the hub
queues it again; `--update-plugin` resolves the plugin link again), so a
retry never reports success for a command that did nothing. A refused resume
is answered from the record with its reason: the same request is refused the
same way, and a corrected remedy needs a new command ID. The controller's own
per-command record keeps a reapplied command from applying twice.

### 3.3 Submit preflight

A task whose environment check fails in the hub's environment (a toolchain or
token the service lacks) would otherwise be accepted and block at its first
launch. `hub submit` therefore asks the hub to run the doctor for the task
first: `POST /v1/submissions` with `"preflight": true` runs the same doctor as
`hub doctor --task` (§3.1), in the hub's environment, before the task is
captured. Any `fail` among the checks the submission needs refuses it with
`422` and nothing is queued; the CLI prints each failing check with its fix
(at most six, then a count), how to see every check (`graphloom hub doctor
--task <file>`) and that `--no-preflight` submits anyway, and exits 1.
Warnings never refuse; a passing preflight prints one line on stderr naming
the warnings, and stdout stays the submission.

| Submission | Checks that refuse it |
| --- | --- |
| Real | Every check the doctor fails: host, agents, configuration, setups and the task's (plugin, environment checks, supervisor selection, agent roles) |
| Rehearsal, `--commands stub` (default) | The host checks and the task's plugin; the stand-ins replace the agents, supervisor, runner config and commands |
| Rehearsal, `--commands run` | Those, and the task's toolchains and environment checks, since its commands run for real |

A failing check a rehearsal does not need is named in the passing line (`not
needed by a rehearsal: ...`). A submit whose `--key` the hub already holds
(a retry after a lost reply, or an archived key) skips the preflight: the hub
answers it with the existing submission or a conflict, as before. Doctor runs
are serialized in the hub, the endpoint's and the preflights', so concurrent
submits wait in turn rather than fail. A passing verdict is kept in memory for
5 minutes, keyed by the task file's bytes and path, the mode (real, rehearsal
with stubbed or real commands) and a fingerprint of the hub's environment and
its runner, supervisor and toolchains config files; the same task submitted again in that
time is not checked twice (the line says `cached`). A failure is never kept:
after a fix, the next submit checks again. A hub older than the preflight
refuses the unknown field; the CLI then runs the preflight itself against
`POST /v1/doctor` with the same rules, and submits without the field.
`--no-preflight` is for an operator who knows better (a check that fails for
a reason the run does not meet); it prints `preflight: skipped`.

The doctor the preflight runs (and `hub doctor --task`) reads the task at the
base its submission will start from: the hub runs `doctor --task <file>
--base-source remote` (a rehearsal's preflight `local`, the base a rehearsal
starts from), so for a task without `base:` or `baseSource:` the environment
checks and a `from:<file>` toolchain (`go: from:go.mod`,
[per-run toolchains §2.1](design-toolchains.md#21-a-version-the-repository-names-fromfile))
see the remote's default branch (§3.5), not a clone's HEAD that nobody moves;
the checks run in a temporary detached checkout of that commit when the clone's
HEAD is elsewhere, never in the stale working tree and never moving the clone. A
version read there resolves through the hub's toolchains config like a literal
one; one it does not map fails the preflight naming the version, the file and how
to register it. The run's own intake reads the file again at the captured base and
is the authority: a bump between the preflight (or a cached pass) and the capture
is refused there, an intake error that blocks the submission at once.

### 3.4 One submission per subject

A key dedups one submitter's retries; it does not stop two submitters (a hand
`hub submit` and a loop, two loops whose profiles overlap) from running the same
work at once. A submission may therefore carry a **subject**: `hub submit
--subject <s>`, the submit route's `subject` field, and a loop's submissions,
whose subject is the candidate's key ([loop design
§7](design-loop.md#7-dedup-and-idempotency)). The hub treats it as an opaque
string (one line, 1 to 256 bytes, no control character; anything else is `400`)
and stores it with the submission (`subject`); it knows nothing of what it names.

The hub refuses a new submission (`409`, `subject <s> is already held by
submission <id> (<state>, key <key>)`) while another submission of the same
subject is live (queued, starting, running, exiting, stopping, waiting, paused or
blocked) or succeeded and not archived, that is not yet delivered or cleared. A
failed or canceled submission, and an archived one, releases the subject; a
`hub resume` or `hub pause` of a failed one is refused (`409`) while another submission holds
its subject since, naming it (cancel or archive that one first). The
check runs in the hub's serialized writer, after the key check (a retry with a
known key returns its submission whatever holds the subject), and once more in
the route before the preflight and the capture, so a refused submit costs no
doctor run. `--force-subject` (`forceSubject: true`) is the operator's override:
the submission is admitted beside the holder and records the subject, so later
ones see it held. A rehearsal's subject is scoped apart from a real one's, as its
key is (§12). `Hub.lookupSubject` answers the holder (the oldest live one); `hub
list` shows a submission's `subject`.

**Inference.** `hub submit` without `--subject` carries none, and no lock
applies: nothing is inferred. A subject could only be read from the request text
("Fix owner/repo#N.") or from a format the graph declares, and no graph declares
one (a manifest's `loop` key names only its protocol and reads), so inferring
would put a plugin's notion of its work into the CLI or the hub. The skills that
submit an issue's task (graphloom-run, graphloom-hub) pass `--subject
github:<owner>/<repo>#<n>`, the subject issue-fix's loop uses.

**Out of scope.** A detached `graphloom run` outside the hub takes no lock and is
not seen by it: the lock covers hub submissions only.

### 3.5 Where a run starts: the remote's default branch

A clone the hub runs on is rarely kept current by hand: a loop's clone sat 14
commits behind its remote once, its runs were written against old code, and one
stopped "blocked on #N" an hour after #N had merged. So a hub submission (`hub
submit`, and every start of a loop, which submits through the same capture)
starts from the **remote's default branch at its current head**, fetched when
the submission is captured, not from the clone's local branch.

**How.** `captureHubInput` (`apps/graphloom/src/hub-input.ts`) intakes the task
with the remote as its default base source; `resolveRunBase`
(`packages/controller/src/run-base.ts`) then, in the clone:

1. picks the remote: the one the checked-out branch tracks
   (`branch.<b>.remote`), else `origin`, else the only remote; several remotes
   and none of those refuse, naming them;
2. finds its default branch: `refs/remotes/<remote>/HEAD`, else what the remote
   itself says (`git ls-remote --symref <remote> HEAD`);
3. fetches it: `git fetch --quiet --no-tags --no-write-fetch-head <remote>
   +refs/heads/<branch>:refs/remotes/<remote>/<branch>`, one fetch per clone at
   a time in the hub, with one retry when another fetch holds the ref lock;
4. pins `refs/remotes/<remote>/<branch>`'s commit as the submission's
   `baseCommit`, and records where it came from as `base` (`RunBase`, in
   `@graphloom/sdk`): `{ source: "remote", commit, remote, branch, fetchedAt }`.

The fetch adds objects and moves that one remote-tracking ref; it never touches
the clone's working tree, index or local branches, and pushes nothing. Git runs
with hooks (`core.hooksPath=/dev/null`), fsmonitor, automatic gc and maintenance
and submodule fetching off, `GIT_TERMINAL_PROMPT=0` and a 120 s limit, and with
the variables that would point it at another repository (`GIT_DIR`,
`GIT_WORK_TREE`, ...) removed. Unlike `task new` (core design §16), which runs a
plan a bundle proposed and so turns off the user's and the system's
configuration and credential helpers, this is the operator's own clone fetched
for the operator: the clone's and the user's git configuration (remote URL,
`insteadOf`, credential helper, SSH) apply as the hub's environment has them.
The hub holds no GitHub write token, and a read fetch needs none.

**Where it runs.** In the hub's own process, while it captures the submission
(the submit request, or a loop's tick before it submits), never in a confined
job: a run's jobs get no network the design does not grant them, and this fetch
is not a job's. It adds to what `hub submit` already did (read the files its
caller names, with the operator's authority) one read from the remote the
operator configured for the clone.

**The launch.** The captured task is materialized with `base: <baseCommit>`
(and without the task's `baseSource:`), so the run's own intake pins exactly
the captured commit; the managed launch hands the captured `base` to the
controller (`RunRequest.base`), which records it on the run (`IntakePin.base`)
when its commit is the pinned head. Queueing never moves it: a submission that
waits an hour still starts from what was fetched when it was captured. A
`from:<file>` toolchain is read at that same captured commit by the launch's
`graphloom run`, so a hand-submitted task that says `go: from:go.mod` gets the Go
the base's `go.mod` names, not the hub's own default
([per-run toolchains §2.1](design-toolchains.md#21-a-version-the-repository-names-fromfile)).

**Shown.** `graphloom inspect <run>` reports `base` (`source`, `commit`, and
`remote`, `branch`, `fetchedAt` or `requested` or `note`); `hub inspect`'s
overview shows a `Base:` line (`3f1c9e2a7b10 (origin/main, fetched
2026-12-05T10:00:00.000Z)`); a run's success event names `baseCommit` in its
`git log` command as before, or the run's current base once a refresh moved it
(§8.1).

**Failure.** A fetch that fails refuses the submission (and blocks a loop's
start, whose intent recovery settles as for any failed start), naming the
remote, the branch and git's own error, and saying how to fix the remote or opt
out; it never falls back to the local branch silently. A clone with no remote
starts from its checked-out `HEAD`, and the base says so in its `note` ("the
repository has no remote, so the run starts from its checked-out HEAD").

**Defaults and opt-outs.**

| Started by | Default | Opt-out |
|---|---|---|
| `hub submit`, a loop's start (live) | `remote` | `baseSource: local` in the task, or `task.baseSource: "local"` in the loop file |
| a rehearsal submission (`hub submit --rehearsal`, a loop in rehearsal mode) | `local` (it runs on stand-ins and may be offline) | `baseSource: remote` in the task |
| `graphloom run`, `check`, `rehearse` | `local` (the operator runs from the clone they are in, local commits included) | `baseSource: remote` in the task |

A task's `base: <commit>` always wins and is pinned as named (`source: "task"`);
`base:` and `baseSource:` together are refused. A submission captured before
this release has no `base` record and runs as captured.

**Later in the run.** The base captured here is where the run starts, not where it
must end: a graph may refresh it before it succeeds, with the same fetch, in the
controller's process (the hub launch's, for a hub run), and move the run onto the
remote's current head ([core design §21](design-typescript-core.md#21-refreshing-a-runs-base);
issue-fix's [Integrate](design-issue-fix-graph.md#integrate-0320) does). The
submission's `base` stays the captured one; `hub inspect` adds an `Integrated
onto:` line once the run's base has moved.

## 4. Submission inputs and durable state

Submission captures task bytes, config bytes, canonical repository and bundle
paths, the resolved base commit, bundle identity/digests, and the chosen runtime
configuration reference and non-secret digest. The hub materializes a private task
with valid relative paths or links, using the same intake rules as `task new`.
Queueing must not silently change the requested base when repository HEAD moves.
The task/config copies are immutable; a bundle or runtime configuration that has
changed before initial admission blocks the submission for explicit replacement.
Intake rechecks identities before any graph job starts. Credentials remain in the
operator's existing stores; the queue does not copy secret values.

Read-only input preparation can run before slot admission. Plugin callbacks,
rehearsals, worktree creation and all execution belong inside the reservation.
The hub does not prepare a graph-specific task from a forge reference: the user
can use the existing `graphloom task new` before submitting it.

Use a local filesystem and one versioned `scheduler.json` containing configuration,
submissions, idempotency keys, queue sequence, command records and launch intents.
The hub holds a kernel lock for its whole lifetime; every mutation goes through
one serialized writer. Write a complete temporary snapshot, fsync it, rename it,
and fsync its parent before acknowledging a command or allowing a child to work.
Do not inherit the lock descriptor into children. This follows the project's
existing file-based persistence without introducing a database for one writer.

Immutable submission inputs are written and synced before the snapshot references
them. Orphan input directories can be reported after a crash; they are never
treated as accepted submissions. Mutable telemetry and rotated process logs live
separately. Snapshot schema migrations run exclusively before scheduling; a newer
unknown format refuses startup. Invalid state is a reported fault, not an empty
queue. Bound the snapshot to 16 MiB and 10,000 retained submissions. Admission
accounts for the maximum bounded operational record size, not the current size, of
each submission that can still change on its own, so every accepted entry has space
for a launch, a pending operator command, and its cleanup/result state; a finished
one counts at its size ([§4.4](#44-how-many-submissions-the-hub-holds)).
All strings, command inputs and history summaries have schema bounds. Completed
launch/command history is checkpointed into per-submission journals, with only
bounded summaries and a committed cursor in the snapshot. Journal bytes are
synced before the snapshot advances its cursor; unreferenced suffixes after a
crash do not count as accepted commands. Old command IDs remain deduplicated from
the committed journal. Refuse new submissions before consuming lifecycle reserves,
and never discard unsettled intent to compact history. Pause, cancel, drainage
and settlement remain writable at the admission cap. Actual disk exhaustion stops
new work and reports the persistence failure; it cannot be solved by a logical
capacity reservation. An explicit archive operation removes
terminal queue records while retaining run artifacts (until an explicit purge,
§4.3, removes them), compact idempotency
tombstones in the snapshot, and a history entry in the archive index (§4.1). A tombstone records the key, request digest and original
submission/run IDs: a matching request returns an archived result, never a new run.
The same 16 MiB cap applies; refuse new keys if it is reached. Keys remain reserved
for the lifetime of this hub store. No automatic retention policy makes an old
submission eligible to run again.

The scheduling record has two independent axes:

| Field | Values and meaning |
| --- | --- |
| Desired action | `execute`, `hold`, `cancel`; only an operator command changes a hold/cancel |
| Scheduling state | `queued`, `starting`, `running`, `exiting`, `stopping`, `waiting`, `paused`, `blocked`, `succeeded`, `failed`, `canceled` |
| Run observation | Controller status, revision, stage, attempts, stop/continuation information; read-only and timestamped |
| Launch | Generation, reservation, process identity, cgroup, command identity, launch/exit/cleanup observations |

`exiting` is a granted launch whose run's state is already final while its
processes have not exited (§6.3): it holds its slot, counts as live, and settles
like `running` once the launch drains. `blocked` means a human decision, changed input, reconciliation, or renewed retry
allowance is needed, or (with the launch still holding its slot) confirmation that
a run's out-of-cgroup work stopped (§6). `failed` is a terminal controller failure or unrecoverable
initialization failure. Waiting and blocked submissions can have no live process.
A scheduling label alone never releases a reservation.

### 4.1 Archive index

Archiving a submission first adds one entry to `archive-index.json` beside
`scheduler.json`, then commits the snapshot without the queue record. The entry
holds the submission and run IDs, idempotency key, graph, repository path,
original task path, the submission's request digest, the request's own SHA-256
and first nonblank line (at most 200 characters), acceptance, settlement (the
terminal record's last update) and archive times, the final state, the run's
state directory (`<hub directory>/runs/<runId>`) and the last blocker (at most
512 characters; none for a succeeded submission, whatever its completion stop
recorded). Graph, request and state directory come from the captured task
and the hub runtime; when they cannot be read the entry omits them and the
archive still proceeds. An entry that still exceeds 16 KiB keeps only its
identity, times, state and clipped paths.

The index is history, not authority. Tombstones alone reserve keys and answer
repeated submissions; evicting an index entry never makes a request runnable
again, nor does it lose the run's files: the tombstone keeps the time of the archive, so a purge by age still finds the run (§4.3). Retention is bounded: the newest 5,000 entries and at most 8 MiB, the
oldest evicted first when either bound is exceeded. Each archive rewrites the
file through the same temporary-file, fsync and rename sequence as the snapshot.
A crash between the index write and the snapshot commit leaves an entry for a
still-live submission; searches skip entries whose submission is still in the
queue, and the retried archive replaces the entry. A missing index (every hub
store created before the index existed) starts empty: submissions archived
earlier are not listed, and their runs remain findable only by run ID under
`<hub directory>/runs/`. An unreadable or foreign index is renamed aside to
`archive-index.json.damaged-<time>`, the hub starts with an empty index and
reports `archiveIndexError` in health, and admission continues.

`hub purge` (§4.3) marks an entry `purgedAt` in place: the entry keeps its
position and every other field, so a purged submission stays findable with its
ids, key, final state, rehearsal verdict, times, recorded memory and blocker.
`hub list --archived` shows it as `<state> (archived, purged)`; `--json`
carries `purgedAt`.

### 4.2 Moving a run to a newer plugin

Submission records the plugin twice: the bundle the run is pinned to (resolved,
`bundlePath`/`bundleDigest`) and the run's plugin source, the link an
`--update-plugin` follows, unresolved (`pluginLink`). For a hand-submitted task
it is the operator's task's plugin link, `<task dir>/plugins/<graph>`
(submissions made before it existed derive it from the task path). For a
[loop](design-loop.md)'s start it is the **loop's own link**,
`<loop dir>/plugins/<graph>`, not the link of the task directory the tick
materialized: that one names the bundle version the tick resolved (a
`versions/<v>` directory) and never moves, so following it would find nothing
newer after an install. A loop's submission recorded before this (its
`pluginLink` is a materialized task link under the hub's
`loops/<name>/[rehearsal/]tasks/`) follows the loop's link as the loop's
definition records it now, or its recorded link when the loop is gone. The
run reads its plugin through the hub's
private link `submissions/<s>/plugins/<graph>`, which the controller pins as the
bundle path and which names the recorded bundle. Recording a link is not
pinning: a new install that moves the link (`current`) changes no run; only an
accepted `--update-plugin` moves one.

`hub resume <s> --update-plugin` does what `graphloom resume --update-plugin`
does from the task directory: it takes the plugin the operator's task names
now. At acceptance the hub resolves the operator's link and refuses, with the
reason, a link that is gone, points nowhere, or names no bundle of the run's
graph; the reply names the link to repoint. When the link names the very
bundle the run is pinned to (same digest), nothing is newer: the resume is
accepted as asked (its other remedies, an answer say, still apply), and the
reply carries a `notice`, which `hub resume` prints on stderr: `--update-plugin:
no newer plugin: the run's plugin source <link> still names <bundle> (<graph>
<version>), the bundle the run is pinned to; ...` (a retried command ID gets it
from the record until its resume settles). The resolved bundle and its digest
travel with the single-use command (a client cannot supply them; a retried command
ID is answered from the record without resolving again), and the hub
pins that bundle's installed version before acknowledging. Before the launch
starts its child, the hub checks the bundle has not changed since acceptance and
points the private link at it; the owning CLI then applies `--update-plugin`
under the run lock with the core's rules unchanged (same graph, unchanged
stages and topology, protocol level; see the core design's plugin update).
With `--upgrade` the same resolution applies: install the newer GraphLoom,
repoint the task's link at its plugin if the link names a version directory
(a loop's link that names `current/...` follows the install by itself),
restart the hub service, then `hub resume <s> --update-plugin --upgrade`.

When the launch drains, the hub compares the run's plugin pin (manifest and entry
digests) with the bundle at the private
link. If the controller accepted the update, the hub records the new bundle as
the submission's plugin, and retention releases the old version's pin unless
something else (for example the captured runtime) still references it. If it
refused, the hub points the private link back at the recorded bundle, so the
run stays on its pinned plugin and the stop reason says why. The refusal
replaces the run's recorded stop with the pin mismatch, while the stop the
resume answered (an approval the run waits on, say) is still in force, so the
blocker shows both: `plugin update refused: <mismatch>; the run still stops on:
<earlier blocker>`, and the resume's `lastResume` is `refused` with the mismatch.
The earlier blocker is the one recorded when the launch was reserved
(`launch.priorBlocker`): polling replaces the submission's observation with the
run's own pin mismatch before the launch drains. Any other resume,
including a plain `hub resume`, keeps the recorded bundle exactly; it also
repairs a private link an interrupted update left behind. A failure of this
reconciliation blocks the submission with `plugin reconciliation failed: …`
(unless the run succeeded), dropping a resume accepted while the launch drained.

Once a launch drained, and at once for a submission canceled with no launch, the
hub runs the run's [run-end teardown](design-typescript-core.md#20-run-end-teardown)
in the background through the run's pinned GraphLoom (`__hub-teardown`), outside the
launch and its watchdog: for a canceled submission always, otherwise when the run's
own state says it ended (it succeeded, or a final stop). A hub launch's controller
leaves it to the hub, since the owner-exit watchdog would stop a launch whose final
run is still tearing down. A teardown it could not run stays owed for the purge. The same
call then removes the scratch directory of a run that succeeded
([core design §22](design-typescript-core.md#22-how-long-a-runs-scratch-directory-lives)).

### 4.3 Purging an archived submission's run files

Archiving keeps the run's files: its state directory `<hub directory>/runs/<runId>`
(state, evidence, agent sessions, and the scratch directory unless the run succeeded:
[core design §22](design-typescript-core.md#22-how-long-a-runs-scratch-directory-lives)), its worktree
`<repo>/graphloom/<runId>` and its branch. They stay until the operator purges them; nothing removes them
automatically. Plain `graphloom delete` refuses a managed run, archived or not, and
names `hub purge`.

```sh
graphloom hub purge <submission>...                       # named archived submissions
graphloom hub purge --archived --before 30d --dry-run     # what would go, and its size
graphloom hub purge --archived --key widgets --rehearsal  # hub list filters select in bulk
```

`hub purge` accepts submission or run ids, or `--archived` with `hub list`'s
filters (`--state`, `--graph`, `--repo`, `--key`, `--since`, `--until`, `--grep`;
§3.1) plus `--before <iso|duration>` (archived before) and `--rehearsal`
(rehearsal submissions only). A bulk purge reads the archive index. A
submission the index no longer lists has only its age to be found by: a bulk purge takes it with no filter or with
`--before` alone, and any other filter leaves it out (its id always works). Entries already
purged are skipped. Each submission is one request
(`POST /v1/submissions/:id/purge`, body `{"dryRun"?, "force"?}`), so one refusal
never stops the rest; the command exits 1 when any was refused.

For each submission the hub:

1. Refuses a live one (any submission still in the queue: `409`, naming what to do
   first, archive it or cancel it), an unknown one (`404`), and a second purge of
   the same submission while one runs (`409`). Only this hub's tombstones are
   purgeable, and only their run directory under this hub's `runs/`.
2. Deletes the run through the controller's run deletion, the code `graphloom
   delete` uses: under the run's lock, it refuses a run a live controller owns, a
   worktree with uncommitted changes that are not the run's own (below) and a branch with commits beyond the pinned
   head unless `--force` discards them, and a run whose binding names another hub
   or submission, even with `--force`. It removes the worktree (`git worktree
   remove`, then `git worktree prune`), the branch at the tip it checked, the
   repository's record of the branch's state directory, then the state directory
   with `state.json` last. Read-only directories, such as a Go module cache in
   scratch or the worktree, are made writable and removed. The hub drained the
   run before archiving it, so a `running` status a killed controller left is not
   a refusal here.
   Before it removes anything it runs the run's [run-end
   teardown](design-typescript-core.md#20-run-end-teardown) when the graph declares
   one and it is still owed, with the hub's runner (a rehearsal submission's is
   skipped: its run tore down on stand-ins); a teardown that fails refuses the purge,
   naming the command, unless `--force`.
3. Removes the run's ownership record (`<install home>/runs/<runId>.json`, in the
   home the run's state names and in the hub's own home) when it names this state
   directory.
4. Marks the archive index entry `purgedAt` (§4.1) and refreshes retention.

**A run's own uncommitted change.** The refusal is there so that nobody's work is lost, but many runs end with a
change they never commit: a review checks the reviewed head out over the pinned base, a rehearsal leaves its files. So a purge
without `--force` asks whose the uncommitted changes are. The run's state records a digest of its change (`candidateDigest`: every
path that differs from the run's base, new files included, with its content and mode). The purge computes it again, and the changes go with the worktree when

- the run **succeeded**, and
- the digest is the recorded one, so nobody has edited, added or removed a file since.

Everything else is refused as before, and the refusal says why: the run did not succeed (stopped, failed or canceled: its change may be the only copy of unfinished work); no digest
was recorded; it cannot be computed; it differs. So is whatever could hold work the digest
does not see: content that is only staged; a worktree no longer on the run's branch; files marked assume-unchanged or
skip-worktree; a changed submodule, a nested repository, a special file or a file or link target whose name is not valid text. The dry run asks the same, and the purge asks again right
before it removes the worktree, after a teardown it may have run; a teardown that changes such a file therefore ends in a refusal.
What stays open is the moment between that last look and the removal: no lock keeps an editor out, as with the plain check for a clean worktree.
Commits on the run's branch are refused whatever the digest says. Three consequences:

- **Files Git ignores go too.** They are not in the digest. In a succeeded run they are build output and dependencies; a file somebody put there under an ignored name is not
  protected.
- **For a graph whose only product is an uncommitted change, the purge removes that product.** It does so only after the submission was archived, and
  by the janitor only once its purge age has passed: take the change out of the worktree before that, or commit it on the run's branch, which keeps the purge out.
- `graphloom delete`, for a run outside a hub, keeps refusing every uncommitted change. There no archive and no age come first, only
  one command, and its author may not know that the change was never committed.

**What is not purged yet.** `GET /v1/submissions?...&unpurged=true` also answers, whatever the other filters:
`unpurged: { total, refused, unindexed }`: how many archived submissions still have their files, the ones whose last purge or dry run
the hub refused (`{ id, reason }`), and the ones the archive index has dropped (`{ id, runId, archivedBy }`, at most 10,000, those not refused
before the refused). An archived submission counts while its index entry has no `purgedAt` or, without an entry, while `runs/<runId>`
exists. `archivedBy` is the time of the archive from the tombstone; a tombstone written before that was kept takes the next later known time, so it is
never earlier than the truth. A refusal is remembered in `purge-refusals.json` beside `scheduler.json` (at most 10,000, the kind of refusal in at most 120 characters, without the files it lists), written only when it changes and
dropped by the next purge, or dry run without `--force`, that goes through. It is a hint: a lost or damaged file starts empty, and it is not in the tombstone, where it would take
room older GraphLooms count. It decides nothing here: it lets whoever clears a backlog, the
[hub janitor](design-hub-janitor.md#7-run-history-cleanup), ask about the others first.

A purge is idempotent and finishes one that failed partway: the controller removes
`state.json` only after the worktree and branch, so a state directory without it
is removed as is; a run that never saved state but whose worktree or branch the
repository records for its state directory needs `--force`. A missing state
directory reports `alreadyPurged` and still removes a leftover ownership record and
marks the entry. When the index no longer lists the submission the files are
removed anyway and the reply carries `indexError`. `--dry-run` removes nothing and
reports, per submission, the state directory, worktree, branch and their disk use;
it makes every check the purge makes, so a worktree with somebody's uncommitted changes, a
branch with extra commits or a live controller is refused in a dry run as it would be in the purge (with `--force` it reports what a forced purge would remove). A
dry run can therefore print `refused` lines and exit 1, as the purge does.
Failures after those checks (removing the worktree, an update-ref race,
permissions while removing the tree) cannot be previewed. A run whose repository
directory no longer exists has nothing to unregister: the dry run and the purge
skip the git steps and never recreate the directory;
`--json` prints the replies.

After a purge, `hub inspect` (and `GET /v1/submissions/:id`) answers `410` with
the time the run files were purged; for an archived submission that was not
purged it names the run's state directory. `graphloom inspect <runId>` no longer
finds the run.

What a purge releases. An archived submission holds no hub retention marker
(§9.1): its captured runtime, plugin and executors were released when it left the
queue. What still kept its versions installed was the run's ownership record,
which `self prune` and `self list` honour while the record's state directory
exists, for the owning version and for the version the run's plugin link (the
hub's private `submissions/<s>/plugins/<graph>`) resolves into
([release design §4.3](design-release.md#43-shim-commands-graphloom-upgrade-graphloom-self)). Purging removes
the state directory and the record, so both versions become prunable unless
something else keeps them. The submission's own `submissions/<s>/` directory
(captured task, launch logs, command journal) stays; it pins nothing.

### 4.4 How many submissions the hub holds

The hub promises that whatever happens to a submission it accepted can be recorded:
a launch, a retry, a pause, a cancel, the settlement, an archive. So admission sets
room aside, and nothing else is ever refused for lack of it.

**What each figure protects** (`packages/hub/src/store.ts`):

| Figure | Protects |
| --- | --- |
| 16 MiB, the snapshot (`SNAPSHOT_LIMIT`) | A bounded file for everything that reads it: the hub at start, and each launch, which checks its grant and looks for a stop request there. A hard bound: no write passes it |
| 16 KiB, a record (`RECORD_LIMIT`) | What one submission may grow to: its input (4 KiB), the run's last observation (8 KiB), blockers, a pending command. A hard bound |
| 20 KiB, a live submission's reserve (`RECORD_RESERVE`) | The growth of a record to its bound, whatever its size now, with room for its key in the file and the tombstone it leaves |
| 1 KiB beside a finished record (`FINISHED_HEADROOM`) | Its key in the file, and what is still noted on a finished submission: a retry policy, a recorded memory figure. An archive only shrinks it (its tombstone holds a part of the record) |
| 2 MiB, never handed out (`LIFECYCLE_RESERVE`) | The hub's own fields (the configuration, the queue sequence) and any slack the figures above missed |

**The rule.** A submission is **live** until it is `succeeded`, `failed` or `canceled`
with no launch: queued, starting, running, exiting, stopping, waiting, paused and
blocked ones are all live. Admission takes 20 KiB for each live submission, the
record's size and 1 KiB for each finished one, and the tombstones and the
configuration at their size; together at most 14 MiB, and at most 10,000 retained
submissions. It is checked for a new submission, and for a `hub resume` or `hub pause`
of a `failed` one, which makes it live again: checked before anything is recorded, so a
refused one leaves no trace and the same command ID works later. A live submission
only ever turns into something smaller, so every other change (a tick, a settlement,
a resume of a blocked submission, a cancel, an archive, a limit) is written against
the two hard bounds alone, and those cannot be reached by the room others took.

With finished records of the size measured in use (3.2 KiB on average) and no archived
submissions the hub holds about 3,400 finished ones, or 716 live ones, or 2,000
finished and about 290 live. Each archived submission keeps a tombstone (some 390
bytes, its key and the time of the archive included) for the life of the store, which no archive or purge frees:
10,000 of them take over a quarter of the room, and the store takes at most some 36,000.

**A submission of an older GraphLoom.** A launch runs the GraphLoom its run is pinned
to, and reads `scheduler.json` with that version's rule. Before this rule there was one
reserve for all, 20 KiB for every retained submission within the 14 MiB, and besides 1 KiB
per retained submission and the tombstones within 2 MiB: at most 716 retained
submissions, fewer as the archive grew (about 510 with 4,600 archived, none from some
6,100), and reading a larger state failed. So a submission carries `stateBounds: 2` when its run's GraphLoom
reads by the size alone (every one accepted since, and one whose `hub resume --upgrade`
the run applied; a queued or running one does not count, since it can still be replaced
or fail), and while a live one does not, admission also keeps to the older bounds. The refusal, `hub status` and `hub doctor` then say how many live submissions
hold the hub back, and that they do until they end or move with `hub resume <s>
--upgrade`. A hub that starts on a state an older one wrote changes nothing in it.

**An older hub on a newer state.** The state format is unchanged and an older hub
ignores the new fields, but its own rule applies when it loads the file: with more than
its bounds allow it refuses to start (`hub durable capacity reached`), having changed
nothing. Before going back to a version older than this rule, archive finished
submissions until its bounds hold. Once a `hub.storage-high` event was recorded, an older
hub also does not know that event's type and so refuses the whole `events.json`: runs go
on, but it reports `durable event history unavailable` and keeps events in memory only,
so the inbox starts empty, and what is raised or acknowledged under the older version is
gone after its next restart. The file is left as it is, and a hub with this rule reads it
again.

**What the operator sees.** The hub's list and health replies carry `storage`: the bytes
set aside and their limit, `usedPercent` (of the tightest bound), `room` (how many more
submissions fit now), and the counts of live, finished and archived submissions. `hub
status` prints it. `hub doctor`'s `hub storage` check warns from 80% and fails once a new
submission is refused. The hub raises one `hub.storage-high` attention event at 80%
(§8.1), and clears it below 75%, so a hub that wavers around the mark raises one. A
refused submission names the oldest finished submission and the command that archives it.
The marks are fixed; there is no setting.

**Cost.** A commit copies and serializes only the submissions it changes, and one that
changes nothing (a poll that saw nothing new) does not rewrite the file, so each live
launch reads it again only when something changed.

## 5. Concurrency contract

One run slot covers a whole run execution, including its plugin process, agents,
commands, supervisor, startup and cleanup. Resuming an existing run needs the same
kind of slot as starting a new one. Jobs within a run do not consume extra slots.

The scheduler may reserve a launch only when:

```text
occupiedSlots < maxConcurrentRuns
and desiredAction == execute
and eligibleAt <= now
and no unsettled launch exists for this submission
```

Reservation and launch intent are one durable mutation, before spawn. Starting,
running and draining launches occupy slots. An uncertain launch also occupies a
slot until reconciled. Child exit, stale heartbeat, a stopped state file, or loss
of a monitoring connection alone is insufficient to release it.

After decreasing the limit below occupancy, show both values, for example
`running/draining 4, limit 2, new starts held`. Existing occupancy may temporarily
exceed the new limit; no new reservation is admitted until occupancy drops below
it. Increasing the limit wakes scheduling immediately. Concurrent submit/resume/
limit requests serialize through the same writer, so none races the capacity check.

Choose the oldest eligible entry by a monotonically increasing queue sequence.
Future-dated entries do not block ready work. A retry or manual resume gets a new
sequence when it becomes ready, behind work already waiting. Runs are
non-preemptive; fairness requires running jobs eventually release slots. The
existing per-run finite budgets bound execution, while operator controls handle
long-running work. A paused or safely yielded submission consumes no slot.

For example, with limit 2 and A/B/C queued, A and B start. A safely yields until
14:00, drains, and C starts in its slot. At 14:00 A becomes ready; if B and C are
still active, A waits. Its reset time makes it eligible, not entitled to bypass
the limit.

At most one unsettled launch exists per submission and per managed run ID. Duplicate
resume commands coalesce rather than creating another execution. Different runs
against one repository may use their existing isolated worktrees; repository
locks still serialize shared Git mutations. If two tasks intentionally write the
same external resource, that remains a task-level coordination concern; global
run capacity does not make those writes safe to overlap.

## 6. Launch, containment and restart

Each launch is a transient systemd user unit of its own, started with a fixed
executable and argv, no shell expansion, noninteractive stdin, and log files the
unit appends to itself. A launch inherits the hub process's environment, which
under systemd is the unit's, not the operator's shell profile
([§9.1](#91-the-services-environment)); `hub status` summarizes it and `hub
doctor` checks it. Pin the executable for initial launch. Resume resolves the
owning installed version, retaining its existing dispatch rules. A missing version
or an unsupported managed-launch protocol blocks the submission; it never silently
upgrades a run. A run pinned to an older GraphLoom (managed protocol 1, which
speaks the descriptor protocol of fd-3 children) cannot launch under a hub on
protocol 2: the refusal names the pinned version and says to resume it with
`--upgrade`.

**Runs outlive the hub.** Stopping, restarting, upgrading or crashing the hub
service does not stop, pause or slow a running run; the next hub re-attaches to
every launch still live. A host reboot still ends every process and follows the
durable recovery below, Docker containers already live outside the hub, and the
hub's own short children (observe, cleanup, teardown, loop evaluators) stay hub
children, idempotent and tried again after a restart. The decision record is
[the run-separation design](design-hub-run-separation.md).

**A launch is a unit.** The hub starts it as

```text
systemd-run --user --unit=graphloom-launch-<hub id 8>-<launch id> --collect --quiet \
  --slice=graphloom-launches.slice \
  --property=Type=exec --property=Delegate=yes --property=KillMode=control-group \
  --property=TimeoutStopSec=60 --property=OOMPolicy=kill --property=UMask=0077 \
  --property=MemoryMax=<launchMemoryMax> --property=MemoryHigh=<launchMemoryHigh> \
  --property=StandardOutput=append:<log dir>/<launch>.stdout.log \
  --property=StandardError=append:<log dir>/<launch>.stderr.log \
  --setenv=<names only> -- <graphloom executable> __hub-managed <hub dir> <submission id>
```

The launch's cgroup is the unit's own, a sibling of the hub's unit rather than a
child of it, so stopping the hub touches neither the launch nor its jobs. All
launch units join one slice, `graphloom-launches.slice`, which is no child of the
hub's unit either (stopping the hub leaves the slice) and carries the launches'
aggregate memory limits (§6.2). The unit names are unchanged, so the start-up
reconcile (`list-units 'graphloom-launch-<hub id 8>-*'`) finds them in the slice. The hub ID's
first 8 hex digits are in the unit name, so two hubs of one user never share
one. The environment goes by name, the values from `systemd-run`'s own environment,
so no secret is in argv. Every launch is a unit: there is no child-process mode. The
hub needs a systemd user manager, which the service already runs under; `graphloom
hub serve` from a terminal uses it too. The start probe refuses to start the hub
without `systemd-run` on `PATH` or a reachable user manager, naming what is missing
(log in with a user session or enable lingering), and a running hub, which `hub
doctor` talks to, has therefore passed it.

A trusted bootstrap (`__hub-managed`) serves the launch's control socket, then waits
for a start grant before loading graph code or creating the worktree. The hub
writes the launch record as `starting` (the unit name, socket path, per-launch
secret), runs `systemd-run`, reads the unit's `InvocationID`, main PID and cgroup
(`systemctl --user show`), writes them into the record with the process's Linux boot
ID, PID and start time and the launch generation, and only then grants execution.
A launch is the same launch only when the boot ID and the unit's `InvocationID` both
match. A unit with no record, or whose record never reached a grant (a crash between
`systemd-run` and the record), never loaded graph code, so at start the hub stops it
and requeues the submission; a unit of another hub ID is left alone. A bootstrap
that gets no grant within 15 minutes exits without work.

**The control channel.** The bootstrap listens on a Unix socket,
`<hub dir>/launches/<launch id>/control.sock` (directory 0700, socket 0600), and any
hub can connect. A hello carries the launch ID and the per-launch secret, which the
hub wrote to the launch record (0600) before the start; the launch closes a
connection with a wrong secret without answering. Messages are newline-delimited JSON
under `protocolVersion: 2`, each at most 16 KiB: `grant` and `stop` from the hub,
`created` and `settled` from the launch. On every connect the launch first sends
`status` (granted, created, settled), so a hub that missed messages while away
catches up from one message, besides the launch report and run state it already
reads. Logs are never parsed as acknowledgements. Worker, plugin and executor
processes do not hold the socket. The socket path must be at most 104 bytes (the
Unix socket limit): `prepare` refuses a longer one with an error naming the path, and
the fix is a shorter hub directory.

**Losing the channel is not a stop.** The launch carries on and accepts the next
connection; `recoverStop` remains only for a durable stop request. Pause, cancel and
an operator's drain must still arrive when no hub is connected, so a stop reaches the
controller by two routes: the channel's `stop`, and the durable request in
`scheduler.json`, which the launch bootstrap polls every second, parsing the file only
when its identity (inode, size, mtime) changed, and which the controller's grant
verify also reads at its safe points (between decisions, while it waits on a job). A
stop request thus yields the run at its next safe point either way. A SIGTERM to the
launch (the unit's own stop) is a cooperative stop of the same kind once granted. If
a stop goes unanswered past its grace, the hub stops the unit with `systemctl --user
stop`, and kills its control group when that does not empty it.

**Logs.** The unit's stdout and stderr append straight to the launch's log files, so no
pipe passes through the hub and a missing hub cannot cause EPIPE. The 1 MiB per-stream
bound is enforced in the bootstrap by wrapping `process.stdout` and `process.stderr`
writes (the file descriptors stay the unit's): a stream stops appending at the bound,
writes one `graphloom: log cut at 1048576 bytes` line, and a write to a closed stream
is dropped, never thrown. Output a child process writes to the inherited descriptor
directly, bypassing the wrapper, is not counted.

If preparation fails after starting a bootstrap, the unit is stopped (nothing was
granted, so nothing of the run exists) and the failure is persisted on the launch
record.
 Live process observations, cleanup messages and daemon restart cannot
clear that failure. Keep the reservation until drainage is verified, then block
the submission; an unsuccessful preparation is never silently requeued.

The controller must reserve initialization exclusively by run ID and persist an
intake journal before worktree side effects. Repeating the same initial request
with the same submission binding reconciles partial intake or reports the existing
run; it cannot overwrite state or create a second worktree. A different binding
for that run ID is refused. A new launch generation cannot work while an earlier
launch remains live or unaccounted for.

New controller bindings declare `initializationProtocol: 1`. After the first state
save, and before reporting creation or admitting supervisor/graph execution, the
controller syncs `managed-execution-started.json`; resume also establishes this
marker before admitting work. Missing state is eligible for initial replay only
with verified pre-execution provenance: an untouched pre-intake directory, or a
matching protocol-bound intake without the execution marker or unexpected
artifacts. Legacy bindings and missing state after the marker require recovery.
The automatic `initialization-failed` observation schedules the same initial
intake under the normal retry allowance and backoff, preserving the run ID,
captured inputs and owned worktree. Every attempt needs a fresh slot and grant
after complete drainage. A plain manual retry is allowed; resume remedies require
initialized run state and are rejected before initialization.

For the supported Linux daemon deployment, require a delegated cgroup v2 subtree
and one cgroup per launch, which is the launch unit's own (`Delegate=yes`). The hub
itself sits in a separate leaf of its `cgroupRoot`, which now holds only the hub and
its contained one-shot children (§6.2). Ordinary descendants inherit membership even
when they change process group. Use the unit's cgroup populated state to verify
drainage, and `systemctl --user kill` of the unit (its `cgroup.kill`) when graceful
termination expires. Probe these capabilities before accepting runnable work;
PID polling alone is not a supported substitute.

Inside a launch, each executor job runs in a child cgroup of the launch's own,
`<launch cgroup>/j-<uuid>`. The hub names the launch cgroup to the launch in
`GRAPHLOOM_LAUNCH_CGROUP` (the bootstrap derives it from its own `/proc/self/cgroup`
when the unit starts it); the runner uses it only when its own process is in
that cgroup and may write its children's control files. The job's worker moves
itself into its cgroup before it executes, so everything the job starts is in it,
a background shell that started its own session (`setsid`, `nohup … &`) included,
and when the job settles (success, failure, timeout, cancellation) the runner
writes `cgroup.kill`, waits up to 5 s for the cgroup to empty, and removes it. A
cgroup that does not empty in time stays until the launch drains, when the hub
kills the launch's unit and systemd removes its cgroup with any job cgroups left in it. Job cgroups
get no controllers of their own: their memory counts against the launch's limits.
Without a usable launch cgroup (a plain `graphloom run`) the runner falls back to
an environment marker ([core design, "A job's processes end with
it"](design-typescript-core.md#a-jobs-processes-end-with-it)). These facilities are documented
in the [kernel cgroup v2 interface](https://docs.kernel.org/admin-guide/cgroup-v2.html)
and [systemd delegation](https://www.freedesktop.org/software/systemd/man/latest/systemd.resource-control.html#Delegate=).

Docker processes can live outside this subtree. Extend the runner's existing
run-labelled container cleanup to return a verifiable success/failure result.
Custom executors that launch external work must provide equivalent termination
and inspection, or be refused in managed mode. A reservation releases only after
the launch cgroup is empty, no live controller owner remains, and runner-managed
external execution is confirmed stopped. Cleanup failure holds the slot and
reports the resource; it never gets a replacement run on an assumed-free slot.
When the run's state is final and its controller has exited but the cleanup
cannot be confirmed, the submission is `blocked` (not `running`) with a blocker
naming what is left (`the run is <status> and its controller exited, but cleanup
outside the launch is not confirmed, so the launch keeps its slot: <resources>`);
every poll tries the cleanup again, and the first that confirms it settles the
launch as the run's state says, as does an operator who removed the resources by
hand. The watchdog (§6.3) does not stop such a launch: nothing of it runs.
Uncertainty about a completed external effect can block resume even after all
execution has drained and its slot has been released.

On daemon start, acquire the hub lock, then reconcile **all** unsettled launches
before admitting anything. The hub's own durable launch records are the authority;
`systemctl --user list-units 'graphloom-launch-<hub id 8>-*'` is a cross-check that
finds units with no record or never granted (above). For each launch:

| Observation | Action |
| --- | --- |
| Reserved, no child ever granted, no execution/artifacts | Return to ready queue |
| Unit active, same boot ID and `InvocationID` | Re-attach (below): keep its slot; observe it, or stop/drain it before replacement |
| Unit active, but the socket refuses or the secret does not match, or another invocation | Keep its slot, report `launch <id> is running but cannot be re-attached: <why>`, and stop it only on the operator's `hub cancel` |
| Controller gone, descendants/container still active, or unit inactive with its cleanup unconfirmed | Drain and verify; retain slot |
| State exists, execution drained | Read terminal result or evaluate continuation of the same run |
| Partial intake with matching protocol-bound journal and no execution marker | Retry initial intake with bounded backoff through the owning CLI inside a new slot |
| Failed launch preparation, now drained | Preserve its recorded failure and block until an explicit retry |
| Conflicting identity, unreadable state, unknown external work | Block admission for that reservation and report the uncertainty |

The same rules apply after reboot; old PIDs are not identities. A missing startup
acknowledgement never justifies spawning another independent run. Control-channel
reconnection does not itself create a launch generation. Old-generation messages
cannot release a slot, overwrite a result, or authorize a retry.

**Re-attach.** A hub that stops or crashes leaves its launches running: its SIGTERM
(§9) closes only its control connections, never a launch, and losing the kernel hub
lock does not kill them either: the hub that holds the lock re-attaches. A crash and
an orderly stop therefore re-attach the same way, and a crash no longer becomes
`controller-crash`, because the controller never noticed. For a live unit the new hub
connects to the control socket, reads `status`, puts the launch back among its
observed launches, and slot, watchdog, pause and cancel work again. A launch that
ended while the hub was away has written its launch report and exited; its unit is
inactive and the next hub settles it from the report and the run's state. While the hub
is away the kernel keeps enforcing the unit's memory limits, but the
memory-pressure and owner-outlived-run watchdogs (§6.3), settling, cleanup and
admissions wait for the next hub; pressure counters start from zero on re-attach, as
they do on every hub start.

Persist a managed-run binding at intake. Ordinary `graphloom resume` for such a
run routes through its hub, and direct controller entry requires a current hub
grant. Ordinary `stop` records a hub hold before requesting the stop, avoiding an
automatic-resume race. Read-only commands remain available without the hub.
Explicit offline detachment requires the hub to be stopped, all execution drained,
and the binding reconciled under both locks; deletion does not bypass ownership.
Older runtimes without this protocol cannot manage bound runs. This is lifecycle
coordination for trusted users, not a security boundary against the owning account.

### 6.1 A launch's report of its end

A managed launch that gets its grant writes how it ended to
`<hub>/submissions/<s>/launches/<launchId>.json` before it exits
(`HubLaunchReport`): `completed` when its command returned a run report,
`refused` when it refused its request before changing the run, `error` for any
other failure (its message, for display only), and, for a launch that carried an
operator command, whether the run applied it. It is a report, never authority:
drainage is still verified as above, the hub reads it only once the controller
owner is gone, and one that names another launch or generation is ignored. A
killed launch writes none.

A refusal has a structured cause, the error's type, never its text:
`RequestRefusedError` with `invalid-remedy` (an approval or decline the run
refuses: an undeclared approval ID, an input that does not fit, a finished run)
or `invalid-scenario` (a rehearsal scenario the bundle does not declare),
`IntakeError` (`invalid-task`: the task, its config or the bundle manifest) and
`UpgradeRefusedError` (`upgrade-refused`). Retrying the same request is refused
the same way, so the hub does not retry it: the submission blocks at once with
`launch refused: <reason>` (an initial launch) or `resume refused: <reason>;
the run still stops on: <earlier blocker>` (a resume, whose run is unchanged),
and the resume's `lastResume` is `refused`. The submission stays recoverable: a
corrected remedy under a new command ID applies, and a plain `hub resume`
retries an initial launch (captured input is immutable, so a refused task or
scenario needs a new submission). Any other failure follows the continuation
rules of §7.

### 6.2 Memory containment

The host the hub shares is finite, and one run's agents, builds and tests can
take all of it: a global out-of-memory kill then picks a victim anywhere, the
user's systemd manager included, which takes the hub and its socket down with
it. So every launch runs under memory limits, and an OOM kill is a recognised
outcome, not a crash.

**The launches slice.** A launch is a systemd unit beside the hub's, not in it, so the
hub service's `MemoryHigh`/`MemoryMax` never bounded the launches: only each launch's
own limit applied, and two slots of 6 GiB could take 12 GiB under a service limited to
8. Every launch unit therefore runs in `graphloom-launches.slice`
(`systemd-run --slice=`), and the slice carries the aggregate `MemoryHigh`/`MemoryMax`
(`hub.json`'s `launchesMemoryHigh`/`launchesMemoryMax`; default: what the service's
limits would be, §9.1). The service's own limits bound the hub process and its
observe and doctor children. Before a hub starts its first launch it makes sure the
slice has limits (§9.1 "Memory limits"): with none yet, the slice takes the
service cgroup's current `memory.high`/`memory.max`, so a deployment that limited the
service stays protected. The memory-pressure watchdog (§6.3) reads each launch's own
cgroup, not the service's or the slice's, so it keeps working unchanged, and pauses
while the hub is away like the other watchdogs.

**Launch limits.** `hub.json`'s `launchMemoryHigh` and `launchMemoryMax`
(bytes, or a systemd-style size: `512M`, `4G`, `1.5G`; `max` for none) are
unit properties of each launch (`MemoryHigh=`, `MemoryMax=`, with
`OOMPolicy=kill`), so the kernel enforces them whether or not the hub is up and the
hub writes no cgroup file for them. An OOM inside a launch (at its
own limit, or a global one that chose one of its processes) kills the launch's
whole group (`OOMPolicy=kill` sets `memory.oom.group`), controller included,
never one random process of it, so the run resumes from its last accepted state instead of continuing with a job's
process missing. The defaults are 6 GiB for the max and two thirds of the max
(4 GiB) for the high, where the kernel throttles and reclaims before it kills.
A launch holds its controller and plugin worker (a few hundred MiB), the agent
CLIs of its parallel jobs (each several hundred MiB), and command jobs' builds
and tests run on the host (a Go or Node test suite takes a few GiB); 6 GiB
holds that with room, and two default slots (12 GiB) leave most of a 32 GiB
host to everything else on it. The limits are per launch, not per job: the runner
config's `maxConcurrentAgentJobs` (default 1) lets a graph's batch of read-only jobs
([core design](design-typescript-core.md#batch-dispatch)) run side by side, and each
running job is an agent session of several hundred MiB inside the same launch, so
raising it multiplies that part of a launch's memory and the hub does not count it:
raise the launch limits with it. A limit needs the memory
controller delegated to the user manager: with a limit configured, the probe
refuses to start the hub (naming the cgroup and its controllers) when `memory` is
not delegated to `cgroupRoot`, and a launch whose unit cannot start with its limits
fails before anything of it runs and is never granted. With both set to `max` the
unit gets `infinity` and needs no memory controller.

**Contained one-shot children.** The loop evaluator ([loop design
§14.9](design-loop.md#149-where-it-runs)) is not a launch and holds no run slot: the
driver's `runContained` runs it in its own cgroup `<cgroupRoot>/e-<uuid>` with
`memory.max` from `hub.json`'s `loopEvaluatorMemory` (default 512M; `max` for none),
`memory.oom.group=1`, a start line written only after the child is in the cgroup, a
6-minute wall clock and 8 MiB of stdout, after which the hub writes `cgroup.kill`,
checks the cgroup is empty and removes it. A host that cannot create the cgroup (or has
no memory controller when a limit is asked) runs nothing: containment is not optional.
A child the closing hub killed itself, or no longer started, is a `HubClosingError`; every
other end is reported as it was.
`hub.json`'s `loopEvaluators` (1 to 8, default 1) caps how many such children run at
once. The hub's other CLI children (the doctor, observe, cleanup) are not contained
this way; they run as plain children in the hub's own leaf cgroup.

**An OOM-killed launch.** A `--collect` unit's cgroup is gone once the unit
ends, so there is nothing to read when the launch drains. Instead the hub reads the
launch cgroup's `memory.events` and `memory.peak` on each poll while the launch
runs (5 s) and records the latest durably
(`<hub>/submissions/<s>/launches/<launchId>.memory.json`); the drained launch
settles from that record, and a hub that was away reads it at its next start. An
OOM kill between two polls, or a peak reached since the last one, can therefore be
missed: the record is as fresh as the last poll, and a kill it did not see reads as
the second row below, an out-of-memory kill outside the launch's own limit, or as an
ordinary crash. A granted launch that
wrote no report of its end (§6.1) and whose cgroup records an OOM kill
(`oom_kill` or `oom_group_kill`) ended on memory:

| Record | Cause | Hub behaviour |
| --- | --- | --- |
| `oom` > 0: the cgroup reached its own `memory.max` | `memory limit reached (<limit>): the kernel killed the launch at its cgroup's memory.max (launchMemoryMax); peak <peak>` | One automatic retry; reached again with no accepted progress between, it blocks with that cause and what to change |
| `oom` = 0 | `killed by the out-of-memory killer outside the launch's own limit (the launches slice's MemoryMax, or the host out of memory)` | An ordinary crash retry, under the normal allowance (§7) |

One retry, not none: the run resumes from its last accepted state, and a peak
made of concurrent jobs that happened to overlap need not recur. Not more: a
second kill at the same limit with no progress between says the run's working
set does not fit, and another attempt would only spend time (and, with agent
jobs, tokens) to reach it again. Accepted progress between kills resets that
count, as for any repeated failure fingerprint; every retry still spends the
submission's allowance. The blocker reads `memory limit reached (6 GiB): ...;
reached again on its automatic retry with no accepted progress, so the hub
does not retry it: raise launchMemoryMax in hub.json and restart the hub (or
lower the run's parallel jobs), then graphloom hub resume <submission>`. A run
that recorded an operator stop keeps that stop, with the memory cause before
it. The launch's log gets the cause as its closing line (§8). `hub inspect
--panel usage` shows the launch's peak against its limit, its high, and any
OOM-killed processes, read from the launch cgroup while it runs; a launch that
reported its own end is settled by its report, whatever its record holds.

**The recorded peak.** The hub also keeps the record (peak, `memory.high`,
`memory.max`, `oom`, OOM-killed processes, the launch id and when it settled)
with the submission as `lastLaunchMemory`, replaced each time a launch drains;
a hub that finds a submission without one (settled before it was kept) reads
the newest `<launchId>.memory.json` on start. So the peak to retune
`launchMemoryMax` by outlives the cgroup: with no launch running, `--panel
usage` (text, Markdown, JSON) shows that launch's recorded peak, limits and OOM
kills, labelled with the launch id and time and named in the panel's coverage
line as recorded at the launch's end; while a launch runs, the live cgroup view
stays and the previous launch's recorded peak is shown beside it. `hub list
--json` and `GET /v1/submissions/<id>` carry `lastLaunchMemory`, and an archive
entry keeps it. Text `hub list` stays one short line per submission and adds
`OOM-killed: peak <peak> of <max> (launch <id>)` only when that launch had an
OOM-killed process, the one memory fact that calls for action. `hub status`
gives the distribution (§9.1).

**Docker-confined jobs.** A docker-confined command job's containers run in
Docker's cgroups, outside the launch's and the service's, so neither limit
covers them. Each container gets its confinement's `memory` as `--memory` and
an equal `--memory-swap` (no swap beyond it); the runner config's
`docker.maxMemory` (a docker size such as `6g`) caps every container: a job
declaring more runs with the ceiling, and its command evidence records both
(`sandbox.memory`, `sandbox.declaredMemory`). Containers run without `--rm`,
so that once one exits on its own the wrapper reads Docker's `OOMKilled`; a
container that exited 137 with `OOMKilled` is reported as `<command>: the
container was killed at its memory limit (--memory <size>; exit 137,
OOMKilled)` in the job's summary and as `sandbox.oomKilled` with
`sandbox.oomBasis: "docker"` in its evidence, then removed (as before, the
runner removes the job's containers afterwards, and resume cleanup removes any
the run left).

Docker can miss an OOM kill (#371). containerd's shim records one only when it
reads a higher `oom_kill` count in the container cgroup's `memory.events`; the
kernel sends that file's change notifications at most once per 10 ms, and a
container whose last process dies soon after the kill has its cgroup removed
before the shim reads it, so the container ends 137 with `OOMKilled` false. Exit
137 means SIGKILL, which only the kernel or the host can send to a container's
PID 1, and the wrapper's own kills (a stop, the wall clock) end with 143 or 124
before it reads anything. So a container with a memory limit whose `docker run`
exited 137 while `OOMKilled` stayed false after the wrapper's re-reads is
reported as `<command>: the container was killed at its memory limit (--memory
<size>; inferred: exit 137 with a memory limit and no stop requested; Docker
did not record OOMKilled)`, with `sandbox.oomBasis: "inferred-exit-137"`. The
inference has false positives: a SIGKILL from the host (an operator's `kill -9`
or `docker kill`), or the host's own OOM killer taking the container's process,
is reported as a memory kill too, and so is a PID 1 that itself exits with
status 137 (a shell whose last command was SIGKILLed). The basis tells the two
apart, and a `docker run` client that was itself killed, with no exit code,
infers nothing.

### 6.3 The launch watchdog

A launch the hub cannot settle holds its run slot until something ends it.

**A run that ended before its launch.** The first poll of a granted launch that reads
its run's state as final (`stopped`, `succeeded`, `failed`) while the launch has not
drained records `runEndedAt` on the launch, durably in the hub's state, and the
submission becomes `exiting` (§4) until the launch drains: `hub list` shows `run
<status> at <runEndedAt>; launch still exiting` on its line, `hub status` an
`Exiting: <submission> <run>: …` line, and `hub inspect`'s overview an `Exiting:`
line beside the run's own final status. A final state at or below the revision the
run had when the launch was reserved (`priorStateRevision`) is the run's earlier
stop, which a resumed run reads until its first save, and counts for nothing; a later
non-final state clears the record. Most launches drain within a poll or two of their
run's end and never show it. An `exiting` launch holds its slot and is live for loops
(`maxLiveRuns`) and the janitor alike; `--state running` does not match it.

Two states are then recognised on each poll of a granted launch that has no stop
requested yet:

| Condition | Default | Seen as |
| --- | --- | --- |
| The launch has a `runEndedAt` and its processes are still running, its controller among them | `ownerExitGraceMs`, 2 minutes | `owner-outlived-run`: a controller that did not exit after saving its final state (a cleanup step stuck in the kernel, say); a controller's exit-time scan is bounded at 30 s |
| The launch cgroup is under memory pressure on every poll: at or above its `memory.high` with its `memory.events` `high` count rising, or its `memory.pressure` `full avg60` at least `memoryPressureFullPercent` | `memoryPressureMs`, 10 minutes; 50 % | `memory-pressure`: a launch thrashing at its throttle, where nothing it runs makes progress |

The owner-exit time runs on the wall clock from the launch's durable `runEndedAt`, so a
hub restart does not start it over. The
pressure time runs from the first poll that saw the condition and restarts when a poll does
not, when a poll could not read the cgroup's pressure, and when the hub restarts (the
watchdogs do not run while the hub is away, §6). Past it, the hub records `watchdog` on the launch
(`kind`, `detectedAt`, `detail`), shows the detail in `hub list`, as the submission's
blocker and on the `hub` source while the launch drains, appends `graphloom: hub
watchdog: <detail>` to the launch's log, and requests the stop through the ordinary
drain path: a `service-interruption` stop, then `cgroup.kill`. For `memory-pressure`
the kill waits `shutdownGraceMs`, so the run can yield; for `owner-outlived-run` it
comes in the same poll, since the run already saved its final state. A launch whose
controller has exited but whose out-of-cgroup cleanup is not confirmed is not stopped:
it is `blocked` until the cleanup is (§6). Settling then reads the run's state:

- a run that completed or failed settles as it ended; a run whose stop waits on the
  operator keeps that stop;
- `owner-outlived-run` with a retryable stop of the run's own continues as that stop
  says (its backoff, its allowance), with the watchdog's detail as the last failure;
- otherwise the launch is retried like a crashed one, under the normal allowance: the
  run resumes from its last accepted state (a yield it recorded for the stop, or a
  killed controller's `running` state), as after a kill at the memory limit; a run
  killed with effects in flight (its stop asks for reconciliation), or one the hub
  could not observe, reconciles first. Stopped again for the same cause
  with no accepted progress between, the submission blocks with the detail and what
  to change, as a second kill at the memory limit does (§6.2).

`hub.json`'s `watchdog` sets the three thresholds; a duration of `0` turns its check
off. Jobs whose processes are killed when they settle (§6) make both conditions rarer;
the watchdog covers what job cleanup cannot, a controller stuck outside any job.

### 6.4 The free-disk gate

A build that meets `no space left on device` halfway fails a run, and a hub that meets it
exits (issue #508: a large run stopped for 40 minutes on a full root volume; the janitor's
`health.minFreeDiskGiB` was only a finding, nothing acted on it before a run started).
So the hub looks before it grants. In the admission step that picks the next queued
submission (the same one for an initial launch and a resume), it reads the free space
(`statfs`, what an unprivileged process can use) of the volumes the launch will write: the
hub's state directory (run state, evidence, artifacts), the submission's repository (its
checkouts) and the temp directory. A volume with fewer than `minFreeDiskGiB` GiB free
(`hub.json`, default 10, aligned with the janitor's `health.minFreeDiskGiB`; `0` turns the
gate off) holds the launch.

A held submission stays `queued`: it takes no slot and burns no retry allowance, and
it is not `blocked`, since nothing is asked of the operator beyond freeing space. The hub
records the hold on the submission (`diskHold`: the path, the free GiB with one decimal, the
threshold, the time the hold began) and sets its `blocker` to `free disk on <path> is <X> GiB,
below minFreeDiskGiB <Y>; the launch waits and starts when space is back (free space or lower
minFreeDiskGiB in hub.json)`. Every poll looks again, so the launch starts on the first poll
after space is back, with the hold and its blocker cleared. The record is rewritten only when
the hold begins, the volume changes or the free space moves by a GiB, so a long hold neither
rewrites the snapshot every poll nor raises an event each time. A submission on another volume
is not held by this one: the gate decides per submission. An unreadable volume never holds.
Cancelling or pausing a held submission clears the hold. The gate is checked before the automatic-retry allowance, and when a hold ends the time it lasted is added to the submission's `retryStartedAt`, so a retrying submission held longer than its retry window starts when space returns instead of finding the window spent.

The gate must not stop the run that frees the space. `hub.json`'s `diskGateExemptLoops` lists loops (by name, matched on the
submission's `loop:<name>:` key) whose submissions it never holds: list the housekeeping loop (the shipped
`hub-housekeeping` of the [hub janitor](design-hub-janitor.md)) there. The default is none, since the hub names no plugin's loop;
without the entry a janitor run waits behind the same low disk it exists to relieve, and `hub purge` / `hub archive` by hand
are the way out.

The operator sees it in three places. The inbox gets one `submission.disk-low` attention event when the
hold begins (§8.1). `hub status` lists each held launch as `Held for disk: <submission> <run>: <reason> (since
<time>)`. `hub doctor` has a `hub free disk` check in the host section: a warn naming each low volume with the
reason, the count of launches held and the fix (free space, with `hub archive`/`hub purge`, the hub-janitor graph
or `docker system prune`, or lower `minFreeDiskGiB`), and a pass naming the threshold otherwise. It is a warn, never a fail,
since the hub itself is healthy and recovers alone.

The gate decides only at admission. A run already running that fills its volume still fails its
job with the operating system's error; reporting that as an environment blocker naming the volume is a separate change.
The threshold is the operator's, not a prediction of what a run needs: a large build can still exhaust 10 GiB.
Tests stub the free-space reader (`OpenHubOptions.freeDiskBytes`, `HubServiceOptions.freeDiskBytes`).

## 7. Automatic continuation

The controller currently exposes stop retryability, quota/retry timing, and
reconciliation state. Retryability answers whether an operator's resume can try
again. Its fallback for an unrecognized stop is retryable, so the hub must not
use that boolean as automatic-resume authorization.

Add a controller-owned, versioned observation for continuation:

```ts
type Continuation =
  | { kind: "complete" }
  | { kind: "automatic"; cause: string; notBefore?: string;
      fingerprint: string; stateRevision: number }
  | { kind: "operator"; cause: string; evidenceRefs: string[] }
  | { kind: "terminal"; cause: string };
```

The observation (at most 8 KiB) also carries the run's
blocker, bounded at a line boundary to 4 KiB, and `approvals`: the declared
approvals the stop's blocker names, as their declarations say them
([core §17](design-typescript-core.md#17-operator-approvals-and-their-inputs)).
The hub keeps its own copy of an operator stop's blocker, bounded at a line
boundary to 3 KiB with a marker naming `hub inspect`, which shows the whole
blocker and the pending approvals with their inputs. An `--approve` that
leaves out an input a pending approval declares required is refused at
acceptance.

`cause` is a closed set of controller classifications, not free-form log matching.
The implementation must enumerate it and validate it on the wire. Unknown values
require operator action. The fingerprint binds the failed operation, cause and
relevant input/version identities; advancing timestamps or inventing another
operation ID alone cannot reset the repetition counter. The owning controller
rechecks eligibility under the run lock when a queued resume actually starts.

| Condition | Default hub behavior |
| --- | --- |
| Owning controller reports succeeded/complete after final acceptance and delivery checks | Mark succeeded after execution drains |
| Safe provider cooldown with structured reset time | Wait until reset plus margin and jitter, then queue the same run |
| Known transient launch/provider failure with no ambiguous effects | Bounded exponential backoff |
| Verified incomplete initialization | Retry the same initial intake under the automatic allowance; never resume absent state |
| Controller crash | Drain; request controller reconciliation, then continue only if safe |
| Hub service shutdown interrupted execution | Reconcile and requeue only when the recorded desired action is still execute |
| Explicit reconciliation debt or ambiguous external effect | Block for operator; never add `--reconciled` automatically |
| Approval, missing authority, exhausted run budgets, pin drift, product decision, unknown stop | Block for operator |
| User pause/cancel | Hold/cancel wins over any eligible retry |
| Terminal controller failure | Mark failed; retain artifacts |

For a crash whose safety cannot be determined read-only, launch a reconciliation
pass inside a slot. The owning CLI runs the existing reconciliation procedure and
emits either eligibility or an operator blocker before dispatching any new work.
A reconciliation pass cannot approve effects on the operator's behalf.

Every failure-driven automatic resume spends one of the submission's five default attempts,
durably before launch. The default backoff is 30 seconds, doubling to 30 minutes,
with nonnegative jitter up to 20%. A provider `notBefore` is a lower bound and is
never shortened by the backoff cap. Three repetitions of one failure fingerprint
without accepted progress block further automatic resumes. The blocker names the
limit reached and the last cause, for example `automatic retry stopped: retry
allowance used (5/5 automatic resumes); last cause: initialization-failed: <the
launch's error>`, or `the same failure repeated 3 times without accepted
progress`, or the elapsed retry window; the cause is the continuation's, with
the launch's reported error, the run's blocker, or `the launch ended without
reporting its end (killed or crashed)`. A launch's refusal (§6.1) is never
retried. Neither progress nor
a daemon restart resets the total attempt count or 24-hour retry window. A manual
resume does not replenish these limits; renewal is an explicit policy change.
No hub policy increases the controller's remaining budgets.
If a required `notBefore` lies beyond the retry deadline, block with that reason
instead of scheduling a launch outside the window. Recheck the deadline on launch,
not just when creating a timer. Persist wall-clock deadlines for restarts and use
elapsed monotonic time for in-process delays; a backward clock jump cannot trigger
an early provider retry.

Current controllers can sleep through a quota/retry wait while still owning the
run. Such a process continues to occupy its slot. To free capacity, add a managed
scheduling yield: only at a durable wait point with no executing operation, the
controller saves the continuation and queued retry, settles accounting, returns
`stopped`, and exits. Cleanup must finish before the hub records `waiting` and
releases the slot. This is distinct from an operator stop. The wait's `notBefore`
and remaining wait charge survive resume; yielded time follows existing wait
budget rules and consumes no active execution time. If the wait budget cannot
cover it, emit a budget blocker. Ordinary standalone execution keeps its current
wait behavior. The hub never frees a slot by simply observing a sleeping process.
For a planned interruption (`graphloom hub drain`; a plain hub stop or restart
interrupts nothing, §9), persist a `service-interruption` command before
signalling children. Unlike a wait yield, it may request cancellation of an active
operation: the controller stops admission, cancels/drains execution and preserves
any pending dispatch for its normal reconciliation path. The durable controller
reason and hub command ID distinguish it from a user hold; explicit user hold or
cancel always takes precedence. Restart first reconciles the interrupted operation
inside its reservation. Continuing a matched planned interruption does not spend
a failure-resume attempt or reset failure counters/deadlines. An unplanned crash
does spend an attempt; a failure during planned-interruption recovery follows the
ordinary bounded failure policy. If a crash leaves an ordinary operator stop
without a matching interruption identity, the hub requires operator action.

No automatic global provider throttling is inferred from one run's quota error:
different harnesses may use different accounts. A later extension can define
operator-named credential pools and admission cooldowns. A strict requests/tokens
per minute limit would also require runner/harness cooperation inside active runs.

## 8. Monitoring

Expose one versioned `MonitorSnapshot` per submission and aggregate it for the hub.
Each snapshot carries run/submission identity, observation time, controller
revision, hub observation identity, an event cursor, and freshness/availability
for each source. Controller, hub and process observations have their own source
timestamps; the snapshot does not claim they were captured in one atomic read.

| Scope | Fields |
| --- | --- |
| Hub | Configured limit, occupied slots, ready/waiting/blocked counts, daemon health, last reconciliation |
| Submission | Desired action, queue position, eligible time, run ID, launch generation, resume count, latest blocker |
| Run | Controller status/revision, topology identity, live path/tail, current stage/attempt, side visit, receipt validity and acceptance, normal/recovery mode, last meaningful progress |
| Usage | Granted/used/remaining budgets with existing exactness labels, recorded model calls, tokens when reported, usage deltas per minute; process CPU/memory with coverage and sample time |
| Lifetime | Queue time, active time, cooldown time, restart count, bounded log references |

Reuse `progress.ts` and `stats.ts` semantics through an owning-version observation
interface; extract their pure projections to a shared controller monitoring module
instead of duplicating them in the hub. Poll changed durable state every five
seconds with bounded parallelism; process/control events wake an earlier read.
Watch output remains useful for people but does not drive scheduling. Do not
spawn one permanent `graphloom watch` process per submission.

The topology implementation's live path and side visits determine what work is
currently owed. All-node completion counts are inventory, not a run-completion
denominator: an unvisited branch or supervisor-only node need not complete.
Completion always comes from the owning controller. Legacy ordered runs retain
their stage counts, with no estimated duration percentage. Reentry can invalidate
receipts. Rates use actual sample
elapsed time and nonnegative deltas, include a sample timestamp and window, and
become unavailable after counter resets or insufficient data. A missing token or
cost measurement is unknown, not zero. Cost is shown only when a harness supplies
it or an explicit pricing source is configured; no billing accuracy is implied.
Recorded calls may arrive only when jobs settle, so reported rates can lag work.

A launch's state wins over a controller record that predates it. Before an
initial launch's first state save the owning runtime has no `state.json`; the
overview says `Status: starting` with the controller source `starting: run
state not written yet`, not `unknown` and the read error. While a launch is
starting or running and the controller's last record says otherwise (a
resumed run reads `stopped` until its first save), the overview shows the
hub's state, the controller source notes `last recorded <status>`, and the
earlier blocker is not repeated. With no launch active nothing runs, so the
overview's status is the hub's (`waiting`, `paused`, `blocked`, `queued`,
`succeeded`...), never a killed controller's last `running`; the controller
source notes `last recorded <status>; no launch is active`, and the blocker is
the hub's, else the run's (an approval it waits on). Before the run's state
exists, the overview's graph is the captured task's. A succeeded submission has
no blocker in any view: plugins often record `none` on their completion stop.
The jobs panel lists every job the run recorded, as `stats` counts them (the
usage panel's jobs): agent sessions, and command and other jobs by the producer
of their evidence (`settled`, with their evidence), leaving out environment
checks and an agent's own tool calls.

Each managed launch starts its stderr log (`hub logs`) with `graphloom: run <id>
starting|resuming|resuming automatically|reconciling (launch <launchId>,
generation <n>)[: <remedy flags>]` and ends it with `graphloom: run <id>
<status>[: <stop reason>][; blocker: <blocker>][ (retryable|final)]`; a launch
that refused or failed ends it with `graphloom: run <id> refused: <reason>
(final)` or `graphloom: run <id> error: <message>`. When a launch ends without
reporting its end (§6.1: killed, or crashed), the hub appends the closing line
as it settles it: `graphloom: run <id> <hub state>: the launch ended without
reporting its end; the hub settled it[; blocker: …|; next attempt at …]`.
`hub logs` without `--launch` reads the active launch's log while one runs,
else the latest written.

Read failures retain the last observation with a stale marker. Silence reports
possible lack of progress; it never proves death or authorizes a replacement.
Cap log retention per launch and event-reader buffers; a slow viewer cannot block a
controller or grow the daemon without bound. Logs and run artifacts remain visible
only to users authorized for the daemon's Unix account.

### Terminal and agent-chat output

Both are required outputs. The daemon produces versioned snapshots and bounded
events. One semantic panel projection selects typed facts from a `MonitorSnapshot`;
terminal and chat renderers consume that projection. The
[panel design](design-monitor-panels.md) maps the reference
screenshot to topology, overview, stages, jobs, activity, job details, usage and
output. A full dashboard is optional composition, not the required interface.
Presentation code never owns execution or decides whether a run can resume.
Closing a viewer or losing the chat connection leaves the daemon and runs running.

```text
controller state + owner identity + hub queue
                 |
          monitoring projection
                 |
   MonitorSnapshot + cursor events
                 |
       semantic panel projection
        /          |           \
      JSON      cell frame    chat layout
                 /    \        /     \
               ANSI  plain  Markdown KaTeX
```

Proposed `graphloom hub inspect <submission> --panel <kind> --format
text|markdown|json|ansi` returns a standalone panel. Text is uncolored character
output, ANSI is an explicit terminal color format, and JSON retains typed panel
facts. Markdown accepts `--chat-renderer auto|plain|katex`; `auto` uses only a
verified host capability profile and otherwise chooses plain Markdown. The
[panel interface](design-monitor-panels.md#5-terminal-and-chat-delivery) owns the
full command and capability contract. Repeated `--panel` selects several panels
from the same observation frame. Proposed `graphloom hub watch
[<submission>] [--panel <kind>]` follows those panels. With no selection, the
hub-wide view shows a run/queue list and capacity; a selected run shows its
overview and topology. Details and recent output are separate panels, accessible
directly or through interactive selection. Explicit commands request pause/resume
through the hub interface. Ctrl-C detaches the viewer and restores the terminal;
it does not stop runs. Resize, narrow windows, `NO_COLOR` and Unicode display
width must work. Child logs never write directly over the viewer.

Without a TTY, or with `--plain`, print append-only human-readable reports by
default. Explicit ANSI inspection is useful for an ANSI-aware consumer; it is
never the automatic chat or redirected-output format. `--json` watch emits bounded
NDJSON events without terminal controls or animation. Keep initial snapshot and
reconnect behavior explicit in every mode.
The daemon's own stdout/stderr remain structured service logs; it never takes
over a terminal. Current GraphLoom has text/JSON monitoring but no TUI framework
dependency. See the [library research](research/run-hub-monitoring-ui.md).

The recommendation is **one semantic panel projection with separate terminal and
chat renderers**. A small character-cell renderer follows Troupe's approach for
ANSI/plain panels and bounded area plots; ELK.js is the proposed complex-graph
layout engine. Input and live redraw belong to the CLI adapter. Ink is an optional
shell, not a required rendering dependency. Troupe's bespoke tree layout is not
suitable as the general graph router. Chat KaTeX consumes semantic panel data,
not ANSI strings or a promise of exact terminal cell geometry. See the
[panel design](design-monitor-panels.md#3-complex-topology-and-execution-overlays)
and [source research](research/troupe-monitoring-reference.md). These are design
recommendations, not installed dependencies or verified release integrations.

An illustrative topology panel, not output from an implemented hub:

```text
fix-14169 · issue-fix · running · observed 12:21:05 UTC
Declared: Fix -> Review; Review -> Fix
Supervisor-only: Arbitrate -> Fix, Review
Live path: Fix #3 -> Review #3
Current work: Review #3 · side visit: none · hub occupied: 2/3
```

The example uses the issue-fix topology described in the graph topology design.
Production consumes the pinned definition and the SDK's normalized topology,
including directed cycles, live path and supervisor-only nodes. The reference
contracts are in the [topology design](design-graph-topology.md) and
[panel design](design-monitor-panels.md). An absent newer
runtime observation is unknown, not an invented visit. Keep declared edges,
observed traversal and active jobs distinct. Rendering must retain multiple
incoming edges and return directions. A labelled legacy stage view is only a
compatibility fallback. The monitor never infers routing by reading plugin source
or asking a model, and never decides completion from animation or process exit.
If the viewport, chat renderer or message budget cannot show a graph legibly, use
a bounded, paginated adjacency view with explicit hidden-node/edge counts and
continuation references. Every edge remains retrievable; a decorative compact
diagram must not silently drop relationships. A usage panel retains numeric
values, units, time window and sample gaps even when its plot is unavailable.

HAPI's inspected Markdown implementation already registers `remark-math` and
`rehype-katex`. That permits an optional **static colored KaTeX snapshot** using
an allowlisted subset such as `\textcolor`, `\texttt`, `array` and `\boxed`,
inside a Markdown math block. No HAPI source change, screenshot or MCP connection
is needed for that path. It does not make HAPI an ANSI terminal, preserve arbitrary
cell alignment, supply interactions, or update an earlier message automatically.
Use a checked palette and escape all data as text; labels, status words and
values carry meaning without color. Never pass graph/output strings through as
KaTeX commands. Keep long output as bounded plain text and unsupported glyphs or
oversized topology in the plain/adjacency fallback.

Choose a rendering profile from a verified host capability or explicit user
choice and record its version. A host name, MCP connection, or an accepted tool
response alone does not establish that a particular message surface renders
math. Unknown hosts use plain Markdown. If a selected KaTeX profile cannot encode
a panel safely, fall back to plain Markdown with the same observation identity
and a short reason; JSON stays available. Host compatibility checks cover the
actual Markdown delivery surface, light/dark themes, narrow widths and error
fallback, rather than treating one successful colored example as full support.
KaTeX is an optional enhancement and cannot gate v1 hub launch or basic monitoring.

Chat panels are requested on demand. The user or invoking agent runs `hub inspect`
and includes its canonical text or Markdown in the reply. The hub stores no chat
destinations and does not send or retry session messages. A tool result can show
the generated source; native colors require a supported assistant Markdown
surface. The existing standalone `graphloom watch` notification workflow remains
separate from hub monitoring.

Chat reports use plain Markdown/text or the explicitly supported static KaTeX
profile. Ordinary chat messages never receive raw ANSI escape sequences.
Screenshots and image attachments are exports only when requested; they are not
the normal panel delivery path. A future MCP Apps adapter may offer rich HTML
panels for hosts that support the extension, but neither MCP Apps nor a HAPI/MCP
client modification is a v1 prerequisite. A regular MCP tool can return structured
panel data and a canonical text/Markdown representation; it does not add host
rendering capability by itself. Hub watch/events expose queue admission, graph
progress, waiting/requeue, final success and failure. Distinguish an automatically
handled cooldown from an operator blocker:
the former reports the next eligible time without asking the user to resume.
Hub retries remain controlled solely by the recorded submission policy. The
existing standalone watch skill keeps its current watch-only rules.

For example: `fix-14169 accepted Plan and entered Build #2. Calls 12/40; last
accepted progress 2m ago. Hub occupancy 2/3.` Reports carry enough context for the
agent to relay them without loading the entire run or polling a model every tick.
Execution polling caches the owning runtime's small continuation observation while
`state.json` retains the same file identity. Owner and cgroup liveness are checked
every poll, and cleanup reuses that observation. A changed state invalidates the
cache. Full topology, jobs and usage projections are requested only for panel
reads, including terminal watch refreshes, with a short refresh interval; cgroup
counter sampling continues independently. Older owning runtimes without the
execution-only capability still use their versioned observer, with the same cache.

The canonical report can be printed even when no language model is available;
agent prose is optional presentation, never scheduling evidence. Rendering and
sampling run as ordinary code; metric samples do not invoke an LLM. On-demand
chat rendering uses a surface whose support is known; a tool result does not
inherit the assistant-message renderer merely because both appear in one session.

Keep three views distinct: an inspection or chat message is a timestamped
snapshot; retained events and prior attempts are bounded history; a connected
terminal watch is a live view with explicit stale/disconnected status. A new
snapshot reply does not rewrite old chat history. Message replacement or
continuous rich-UI refresh requires a separate verified host capability and is
outside the baseline. Color, panel size and rendering success are never evidence
that a graph advanced or succeeded.

Expose a snapshot with an event cursor, then a bounded resumable event stream.
Each event has a hub-local monotonic sequence, submission/run identity, observation
time and controller revision when present. Clients retain their event cursors.
Reconnect replays retained events; an expired cursor returns an explicit gap and
a fresh snapshot. Clients deduplicate replayed events by sequence. Bound event
buffers and retention, and surface stale data or disconnected viewers. Event
production reflects recorded facts and observed changes; it is not a complete
trace of every intermediate controller transition between samples.

### 8.1 Events, waiting and the inbox

A coding session that starts work, whatever agent runs it, listens for what needs
the operator with one blocking command that waits in code on the hub, never with a
polling loop or a heartbeat of its own. Events are durable, so a session that
closes misses nothing: the next one reads them from its cursor or from the inbox.
The hub, the controller and the CLI know no agent: every surface is a command, its
text output and its JSON.

**The event log.** `<hub>/events.json` (owner-only, written atomically, version 2;
a version 1 file is read as moves) holds the hub's sequenced events. Each has a
stable `id` (`e<sequence>`), its `sequence` (hub-local, monotonic: the cursor), the
time, a `type`, a `severity` (`attention`: a decision waits for the operator;
`info`: news, nothing waits for the operator) and `next`, the exact commands the operator runs next, plus the
submission and run, the loop (a loop event, or a submission whose key is
`loop:<name>:...`), the subject, a succeeded run's outcome label and the
controller revision when present; `ackedAt` once the operator acknowledged it, and
`resolvedAt`, `resolvedReason` and `resolvedBy` once the hub resolved it (below). The hub
interrupts the operator only for a decision; everything else is rolled into the
digest (§8.2) they read when they choose. The hub records:

| Type | Severity | When | `next` |
| --- | --- | --- | --- |
| `submission.blocked` | attention | A submission becomes blocked, or its blocker changes while blocked: a question, an approval, a recheck, a refused launch, spent retries | `hub inspect`, then, for each approval the run's observation lists as pending (`approvals`, which the event carries too: id, description, each input's name, pattern, description and required flag), the approve and decline commands built from its declaration (`--input <name>=<pattern>`, an optional input in brackets); then the other resume commands the blocker names (`graphloom hub resume <s> --answer <q> --text "<answer>"`, `--recheck`, `--reconciled`; a plain `graphloom resume <run>` is shown as the hub's resume), else `hub logs` and `hub resume` |
| `submission.plugin-defect` | attention | A submission becomes blocked on a final stop the controller classes as the plugin's own defect (its observation's continuation is `operator` with cause `plugin-defect`: an undeclared edge, a supervisor-only node, an unsupported action, `enter` decided by a graph, a graph's question; [core §8](design-typescript-core.md), [graph topology §4.3](design-graph-topology.md)). No resume changes it until the plugin does, and the supervisor was not asked, so it is named instead of left as an ordinary `blocked`. The message carries the controller's blocker (which names the node and the declared out-edges); the event names no plugin notion, only the class. `hub status` marks the row `[plugin defect]`, `hub list` prefixes the blocker `plugin defect:`, and `loop status` of a loop-started run lists the submission. | `hub inspect`, `hub logs`, `hub resume <s> --update-plugin` (once a fixed plugin version is installed), `hub cancel` |
| `submission.possible-defect` | attention | A submission becomes blocked on a stop the controller classes a possible defect (continuation `operator`, cause `possible-defect`; [core §8.1](design-typescript-core.md#81-when-a-stop-is-the-operators-real-decisions-possible-defects-loops)): a stop that names no declared approval, no question to answer and no resource only the operator controls (`StopSpec.needs`), or one that repeats a blocker the operator already answered (a loop). It is not a question: answering or resuming routes the bug around, so the event leads to triage. The message carries the blocker; it names the class only, no plugin notion. `hub list` marks the row `[possible defect]` and prefixes the blocker `possible defect:`, `hub inspect`'s overview prefixes its blocker too, and the digest counts it under "needs you", listed first | `hub inspect`, `graphloom inspect <run>`, `hub logs`, `hub cancel` |
| `submission.succeeded` | attention | A success of a task with a repository, not a rehearsal, that reported no delivery: the run's branch to deliver. `<base>` is the run's current base when a refresh moved it (the observation's `runBase`, core §21), else the captured `baseCommit`, so the log lists only the run's own commits | `graphloom inspect <run>`, `git -C <repo> log --oneline <base>..graphloom/<run>`, `graphloom hub archive <s>` |
| `submission.succeeded` | attention | A success whose completing stop reported its delivery as data (`StopSpec.delivery`, carried as the outcome's `delivery`: `branch`, `commit`, optional `bodyArtifact`; core §8). The message names that branch and commit (and the report reference) of the repository instead of the run's own `graphloom/<run>` branch, which a graph may leave at the base with the change uncommitted (issue #522) | `graphloom inspect <run>`, `git -C <repo> log --oneline <base>..<branch>`, `git -C <repo> show --stat <commit>`, `graphloom hub archive <s>` |
| `submission.succeeded` | info | A success that leaves nothing to deliver: its outcome is `skipped` (`outcome: "skipped"`), its completing stop said so (`StopSpec.nothingToDeliver`, carried as the outcome's `nothingToDeliver`, such as pr-maintain's `pushed`; the message ends "nothing to deliver"), its graph has no repository (such as the hub-janitor loop's), or it is a rehearsal. Failed, canceled and blocked stay attention for every graph | `hub inspect`, `hub archive` |
| `submission.failed`, `submission.canceled` | attention | The submission ended so | `hub inspect`, `hub logs`, `hub archive` |
| `submission.memory-killed` | attention when the submission is blocked, else info | Its latest launch was OOM-killed (§6.2). Attention only when the submission is `blocked` (its retries are spent: the operator raises the limit and resumes). When the hub retries the launch by itself (`waiting`) nothing waits for the operator: info, and if the retries run out the submission's `submission.blocked` raises attention | `hub inspect`, `hub status`, and `hub resume` when blocked |
| `submission.long-blocked` | attention | A submission has been blocked longer than `longBlockedMinutes` (hub.json, default 120; `0` off). One per block, not per poll: a block is the submission's continuous time in `blocked` on one blocker text, and a resume or a new blocker text starts another. The message gives how long, since when, the blocker and, when it repeats one, the repeat mark (below). The event carries `blockedSince` and `repeat`; it names no plugin notion, only times, the blocker text and the resume history. A block already past the threshold when the setting is turned on, or when the hub first sees the submission, is raised at the next capture | `hub inspect`, `hub logs` |
| `submission.disk-low` | attention | A queued launch is held because a volume it writes has less than `minFreeDiskGiB` free (§6.4); raised once per hold, not per poll, and the launch starts by itself when space is back | `hub status`, `hub doctor`, `hub inspect` |
| `submission.moved` | info | Any other observed change: queued, starting, running, a new progress or controller revision, waiting, paused | none |
| `hub.storage-high` | attention | The hub's state is 80% full or more ([§4.4](#44-how-many-submissions-the-hub-holds)): at 100% it refuses new submissions, a loop's too. Raised once, hub-wide, until it is below 75% again; on the first capture of a log too, since it is a condition of now | `hub status`, `hub list`, `hub archive <the oldest finished>` |
| `hub.capacity` | info | The limit, the occupied slots or the fault changed | none |
| `loop.started`, `loop.blocked`, `loop.held`, `loop.subject-blocked`, `loop.released`, `loop.notice` | info, attention, attention, attention, info, attention | A loop's live tick (a `loop.notice` is something the loop's hook wants the operator to look at, in the hook's words; the event carries its id as `notice`, and the hub compares that id and knows nothing else about it) and the operator's release ([loop design §8.2](design-loop.md#82-events-a-loop-emits)) | as there |

**Severity review** (2026-12-28, against "a decision waits for the operator"). One
change: `submission.memory-killed` is info unless its submission is blocked, because
an automatic retry asks nothing of the operator. Reviewed and left as they were:
`submission.blocked`, `.plugin-defect` and `.possible-defect` (a resume, a cancel or a triage waits);
`submission.succeeded` with a delivery (the delivery is the operator's);
`submission.failed` (a diagnosis waits); `submission.canceled` (the hub cannot tell
who canceled, and a cancel of a running loop run holds its loop);
`submission.disk-low` (space rarely comes back by itself: the operator frees it);
`loop.blocked` (the hub cannot tell a transient reason from a lasting one);
`loop.held` (only the operator releases a hold that is not lifted by itself);
`loop.subject-blocked` (a run waits for the operator; it repeats the run's own
`submission.blocked` in the loop's scope, but repeating is not "nothing waits", so it stays).

**Resolution.** An attention event that reports a *condition* is marked resolved by
the hub when the condition ends: `resolvedAt`, `resolvedReason` (a few words:
`submission s-1 is queued`, `loop nightly is no longer held`) and `resolvedBy`, the
later event that ended it or took its place when there is one (`e<sequence>`).
Resolution is a separate state from acknowledgement: it never sets `ackedAt`, an
operator can still acknowledge a resolved event, and an event is still never
acknowledged by the hub. The conditions and what ends them:

| Event | Resolved when |
| --- | --- |
| `submission.blocked`, `submission.plugin-defect`, `submission.possible-defect` | The submission is no longer `blocked` (resumed: queued, starting, running...; canceled; failed; succeeded) or is archived; or a later block of it (a new blocker) takes its place |
| `submission.memory-killed` (attention: raised while blocked) | As a block: the submission leaves `blocked` or is archived |
| `submission.long-blocked` | The block it reports ended: the submission is no longer `blocked` (resumed, canceled, ended) or is archived, or it blocked on another blocker text (another block) |
| `submission.disk-low` | The submission's launch is no longer held for disk (it started, or left the queue) or it is archived |
| `hub.storage-high` | The hub's state is below 75% full |
| `loop.held` | The loop's hold is lifted: `loop release`, or a tick that lifted it by itself (`resolvedBy` is the `loop.released` event), or a tick that read the hold and found none; or another hold takes its place. A tick blocked before it read the hold (a bundle change, a preflight, recovery, the evaluator, `state.json`; its report has no `holdRead`) says nothing about it. At start the hub squares the hold marks with the loops' own state, so a release whose event was never written (the hub stopped in between) resolves the hold's event then |
| `loop.blocked` | A tick that is not blocked (one the hub's own stop cut off changes nothing); or a block for another reason takes its place |
| `loop.subject-blocked` | A tick that read the subjects found none blocked; or a changed set takes its place |
| `loop.notice` | The loop's hook has not reported it for a day of ticks it answered, or the loop was removed ([loop design §8.2](design-loop.md#82-events-a-loop-emits)). Until then, and after an acknowledgement, the same id raises nothing |

An end is a fact, not a condition, and is never resolved: `submission.succeeded`
(a success to deliver waits for the operator's delivery, whatever happens to the
submission afterwards), `submission.failed` and `submission.canceled` stay open until
the operator acknowledges them. The hub decides from the state it keeps with the log
(each submission's last seen state, each loop's marks), after every change to the log
and in the same atomic write, so a resolution survives a restart, a condition that
ended while the hub was down is resolved at the first capture after it starts, and an
event an older hub left open (a `loop.held` released hours ago) is resolved at the first
change after an upgrade. A submission's conditions are read only once the log is
seeded. A resolved event leaves the inbox, is never handed out by a wait, and falls under
the ordinary retention: only open attention events are kept for 30 days.

**Long and repeated blocks.** The same capture keeps, per submission and with the seen-state, when the current block began (`blockedSince`: the time the hub saw it begin, or the submission's last update when it first saw it already blocked), whether its `submission.long-blocked` event was raised (so a restart does not raise it twice) and how many blocks carried each blocker text (the latest 16 texts, kept across resumes and answers). A submission that blocks again on a blocker text it blocked on before is a **repeated blocker**: its `submission.blocked` event carries `repeat` (the count) and says `blocked again on the same blocker (2nd time)`; the hub's list reply (`blocks`, by submission id: `since`, `occurrences`, `repeated`, `longBlocked`) carries the same, so `hub list` appends `[blocked for 3h 00m]` (once long) and `[blocked again on the same blocker (2nd time)]` to the row (`hub list --json` has the data), `hub inspect`'s overview says `Blocked: ...`, and the inbox and the digest show the events. All of it is generic hub data: times, blocker text, resume history.

Submission events come from the hub's own state, compared at each capture (at most
every second, and before each event request); the states each submission was last
seen in are kept with the log, so a restart raises nothing twice. The first capture
of a log (a new one, or one upgraded from version 1) records the states it finds
without raising them as news. Loop events come from the tick's result: a block and
a hold are raised once per reason and per hold.

The log is read strictly: a GraphLoom older than an event type (`loop.notice` is the newest) that is installed over a log
holding one reports the event history as unavailable and keeps its events in memory; runs and loops go on, and the log is
read again after the next upgrade.

**Retention.** Every open attention event (unacknowledged and unresolved) is kept for 30 days (at most
the newest 1024); everything else, an acknowledged or resolved attention event included, the
newest 512. A cursor below what was dropped reports `gap`; the inbox still lists
every open attention event retention kept.

**Waiting.** `GET /v1/events/wait?since=<cursor>&hubId=<id>&loop=<name>&submission=<s>&all=1&until=<attention|done|moves>&timeoutMs=<ms>`
answers as soon as an event after the cursor is in scope and matches `until`, and at
the latest after `timeoutMs` (at most 25 s) with none: a long-poll, woken by the
append itself. Scope: `loop` and `submission` (repeatable; a submission by its id or
its run id), else the whole hub. `until=attention` matches attention events;
`done` adds a submission's end that is info (a skip); `moves` matches every event.
An event already resolved when the reply is built is never in it, in any mode: a
session that missed a block the run has since left behind hears neither (`GET
/v1/events`, which `hub watch --json` reads, still carries it, marked).
The reply is `{hubId, cursor, gap, hubChanged?, timedOut, events}` (at most 100
events; the cursor is then the last one returned); its `cursor` is where the next
wait resumes, and every matching event up to it is in the reply. A `hubId` that is
not this hub's (another hub, a reset history) starts at the current position. At
close the hub answers waits at once and closes their connections.

`graphloom hub wait [--loop <name>... | --submission <s>... | --all] [--until
attention|done|moves] [--since <cursor>] [--timeout <duration>] [--json]` asks again
from each reply's cursor until an event arrives, prints it (a line per event:
severity, id, time, type and message, then a `next:` line per command, then
`cursor <n>`; with `--json`, the reply) and exits 0. At `--timeout` it prints
`nothing yet` and the cursor with the command that resumes from it, and exits 3.
Without `--since` it starts where the last wait on the same scope and `--until`
ended: the cursor each reply gives is saved, with the hub's id, in a file of its
own per scope and hub socket under `$XDG_STATE_HOME/graphloom/hub-wait/` (the CLI's state,
owner-only, replaced atomically, so waits on different scopes never overwrite each
other's), and an event between two waits is printed by the second; a first wait on
a scope starts now, and `hub inbox` lists what came before. Its first request
answers at once, so a hub it cannot reach is an error (exit 1, naming the socket
and `graphloom hub status`), and a hub that goes away after that (a restart, mid
wait) is reconnected to, with backoff up to 5 s, for up to 2 minutes, then an error
naming the cursor to resume from. Sessions that want their own position pass
`--since`; two sessions waiting on one scope share its saved cursor.

**The inbox.** `GET /v1/inbox` (same scope parameters, `done=1` to add a skip)
lists the unacknowledged attention events the hub has not resolved, oldest first,
with `resolvedHidden`, how many resolved ones it left out; `resolved=1` lists those
too. `graphloom hub inbox [--resolved]` prints them with their next commands (a
resolved one marked `(resolved <time>: <reason>, <event>)`). `POST /v1/inbox/ack` with `{"ids": [...]}`,
or `{"all": true, "loops"?, "submissions"?, "done"?}` for every one in a scope,
acknowledges them (`graphloom hub inbox --ack <id>...`, `--ack-all`, which takes the
resolved ones in scope too), answering
what it acknowledged, what already was and what it does not know. An event's id is
`e<sequence>`; the CLI also reads a bare sequence number as its id, and splits one
`--ack` argument holding several ids (separated by whitespace or commas, as an
unquoted `$ids` reaches it from zsh) before it asks the hub. Acknowledgement
is the hub's, durable and the same for every session; it changes no submission or
loop, and an event is never acknowledged by the hub itself.

### 8.2 The digest

The operator's attention is the scarce resource: the hub interrupts only for a
decision (an attention event a wait hands out) and rolls everything else into a
digest the operator reads when they choose: "how did the loops do since this
morning". `GET /v1/digest?since=<iso>&until=<iso>` with the inbox's scope parameters
(`loop`, `submission`, `all=1`) answers the digest of the window `(since, until]`
(`until` defaults to now, `since` to 24 hours before it; a `since` after a defaulted
`until` is an empty window, two explicit bounds the wrong way round a 400).

It is built from the **submission history**, the live submissions and the archive
index (§4.1, 5,000 entries), never from the events alone, which retention bounds to
512. A submission belongs to the loop its key names (`loop:<name>:...`, a rehearsal's
too), else to the group of submissions started outside loops. Per group:

| Field | What it counts |
| --- | --- |
| `started` | Submissions accepted in the window |
| `ended` | Submissions that ended in the window (a live record's last update, an archive entry's `settledAt`): `succeeded` by outcome label (`subjects` lists, per label, up to 20 subjects of those runs, newest first, so the operator sees *which* pull requests sit behind `held` or `advanced`; the hub still never reads the label), (`byOutcome`, the plugin's label verbatim, never read or interpreted; `withoutOutcome` for a success that named none), `failed`, `canceled` |
| `blocked` | Submissions now `blocked` that stopped for the operator in the window |
| `inFlight` | Live submissions now neither ended nor blocked |
| `wallTimeMs` | The ended submissions' time from acceptance to end, summed |
| `rehearsals` | Rehearsal submissions started and ended, apart from the counts above |
| `needsYou` | The open attention events (unacknowledged, unresolved), whenever raised, each with its `next` |
| `resolvedWithoutYou` | Attention events the hub resolved in the window before the operator acknowledged them |
| `otherEvents` | Every other retained event of the window, counted by type, not listed |
| `cost` | What the ended runs cost (§8.3), each run's `HubRunCost` as its observation or archive entry carries it (`HubDigestCostReader`, which the hub wires to the run's own): `tokens`, reported `costUsd` (with `runsWithCostUsd`) and `interventions`, each summed over the runs that know it, and `runs`: how many are `complete` (whole run, every execution reported usage), `partial` (whole run, some did not), `lowerBound` (the ledger began mid-run) or `unknown` (no figure; never counted as zero) |

Long and repeated blocks and possible defects lead the list: within a group's `needsYou`, `submission.long-blocked` and `submission.possible-defect` events and events with `repeat` of 2 or more come first (otherwise in the order raised), and a group holding one is listed before the groups that hold none.

The reply also carries the totals `needsYou` and `resolvedWithoutYou`, the
hub-wide events of the window (`hubEvents`: capacity changes), the hub's own open attention
events (`hubNeedsYou`: its storage, counted in `needsYou`) and, when retention
dropped events in the window, `eventsCompleteFrom`: the event counts are complete
from then on, the run counts always. A loop the scope names is listed even when
nothing happened; otherwise a group with nothing to say is left out.

`graphloom hub digest [--since <duration|iso>] [--loop <name>... | --all] [--json]`
prints it (`--json`: the reply): the window and what needs the operator, then a few
lines per group, the open events with their next commands. Without `--since` the
window starts where the last digest on the same scope and hub socket ended: the
reply's `until` is saved, with the hub's id, in a file of its own per scope and socket
under `$XDG_STATE_HOME/graphloom/hub-digest/` (owner-only, replaced atomically, as
`hub wait` keeps its cursor); a first digest on a scope covers the last 24 hours.
`--since` (`10h`, `2d`, an ISO time) sets the start and the saved position still moves
to the reply's `until`.

### 8.3 The run's cost

What a run truly cost comes from the controller's cost ledger
([core design §10.1](design-typescript-core.md#101-what-a-run-cost)): the
hub reads it, never computes it. Three views show it, and the digest sums
it per loop (§8.2).

**`hub list --json`.** Each observation the owning runtime returns carries
`cost` (`HubRunCost`), which the hub keeps with the submission, so every entry
of `hub list --json` has it at `submissions[].observation.cost`, flat numbers a
digest sums; archiving a submission copies it into its archive index entry
(`archived[].cost`), as it copies the outcome:

```json
{
  "tokens": { "input": 6200, "output": 1000, "cacheRead": 49000, "cacheWrite": 2000, "total": 58200 },
  "tokensComplete": false,
  "costUsd": 0.42,
  "costComplete": false,
  "interventions": 2,
  "wallMs": 3600000,
  "runningMs": 1800000,
  "since": "intake"
}
```

`tokens` sums every agent job and supervisor turn that reported usage;
`tokensComplete` says every one since intake did. `costUsd` is only what
harnesses reported (`null` when none did, `0` for a run that made no model
call), `costComplete` that every one did. `interventions` counts the
operator's resumes and stops. `wallMs` runs from intake to the run's end (now
while it runs), `runningMs` is the part the controller ran the graph (while it
runs, as booked at its last save). `since`
is `intake` when the figures cover the whole run, else when the run began
keeping the ledger (each figure then a lower bound). `null` is unknown: a run
that predates the ledger has `tokens`, `costUsd`, `interventions` and `since`
`null`, never `0`. An entry without `cost` comes from an owning runtime that
predates it. The hub drops a malformed `cost` rather than block the launch:
it is reporting, not scheduling input.

**The usage panel.** `hub inspect --panel usage` shows `All-job token usage`
(agent jobs and supervisor turns together), `Agent job tokens`, `Supervisor
tokens`, `Reported cost`, `Operator interventions`, `Wall time`, `Running` and
`Not running (stopped, queued or down)`, each sourced with its coverage
(`usage reported by 2 of 3 agent jobs and 1 of 1 supervisor turns (lower
bound)`); a run that predates the ledger shows them `null` with the source
`not recorded: the run predates the cost ledger`. The per-harness supervisor
metrics stay.

**`submission.succeeded`.** A success's event message ends with
` · 1.2M tokens, 3 interventions` (`at least 1.2M` when not every execution
reported usage), leaving out a figure that is unknown.

## 9. Transport and deployment

Use HTTP/JSON over an owner-only Unix socket in `$XDG_RUNTIME_DIR/graphloom/`.
The CLI is its first client. Keep private scheduler state under
`$XDG_STATE_HOME/graphloom/hub/` (default `~/.local/state/graphloom/hub/`).
Resolve submission paths on the local host, validate bounded inputs and enum
values, and accept typed operations rather than arbitrary commands/environment.
The daemon socket remains local and owner-only regardless of renderer. A browser
or phone opening `localhost` cannot directly reach that Unix socket, and rendering
requirements do not authorize a public HTTP listener or a socket proxy. A future
MCP bridge would run as an authorized local client; its host transports only the
bounded panel/tool data through the host's supported channel. Remote access and
its authentication remain a separately designed feature.

| Request | Meaning |
| --- | --- |
| `POST /v1/submissions` | Durable task submission; body `{taskPath, key?, rehearsal?, preflight?}`; the optional body `key` is the idempotency key (a repeat answers with the existing submission) |
| `GET /v1/submissions` and `GET /v1/submissions/:id` | Bounded list and detail; search parameters `state` (repeatable), `graph`, `repo`, `key`, `since`, `until`, `grep`, `limit`, `archived` (§3.1), and `unpurged` (§4.3) |
| `POST /v1/submissions/:id/{pause,resume,cancel,archive,policy}` | One route per typed command; body `{commandId?}`, and `remedy` for resume, `retry`/`renew` for policy; `GET /v1/submissions/:id/snapshot` is the monitor snapshot |
| `POST /v1/submissions/:id/purge` | Remove an archived submission's run files, or report them with `dryRun`; body `{"dryRun"?, "force"?}` (§4.3) |
| `POST /v1/limit` | Change the global concurrency limit; body `{limit}` |
| `GET /v1/loops`, `POST /v1/loops`, `GET /v1/loops/:name`, `POST /v1/loops/:name/remove`, `POST /v1/loops/:name/enable`, `POST /v1/loops/:name/disable`, `POST /v1/loops/:name/tick`, `GET /v1/loops/:name/ticks/:tickId`, `GET /v1/loops/:name/decisions`, `POST /v1/loops/:name/unpark`, `POST /v1/loops-all/disable` | Loop definitions and ticks: capture (`{definitionPath, replace?}`), list, status, remove; `enable` (`{dryRun?, rehearsal?}`: live, dry-run or rehearsal) and `disable`, which set the loop's flag (an enabled loop ticks on its schedule: the hub checks every 30 s, started after recovery and stopped at close); `loops-all/disable`, the kill switch for every loop (a tick in flight is not interrupted; its loop is `pending` and disabled when the tick finishes; the route is not `/v1/loops/disable`, which is a loop named `disable`); a tick (`{dryRun}`, 202 and a tick id; a live one needs the loop enabled live) that evaluates the loop in a contained child, and for a live tick submits each start in process under the key `loop:<name>:<subject>:<generation>`; its result, the decision log and unpark. A rehearsal-mode loop submits rehearsals under their own key scope ([loop design §6.1](design-loop.md#61-storage-capture-routes-and-the-tick-path-slices-1-to-4)) |
| `GET /v1/health` | Health and aggregate scheduling state: version, socket, counts, faults, archive index size, the hub's environment summary (§3.1), and a `loops` summary (counts by mode, ticks in flight, the earliest next tick) |
| `POST /v1/doctor` | Doctor's checks run by the hub in its own environment; body `{"taskPath"?}` (absolute); one at a time (§3.1) |
| `GET /v1/events?since=<cursor>` | Bounded NDJSON observation stream; reconnect cursor and explicit retention gaps |
| `GET /v1/events/wait?since=&hubId=&loop=&submission=&all=1&until=&timeoutMs=` | Long-poll for the next event in scope that `until` (`attention`, `done`, `moves`) matches; at most 25 s, then an empty reply with the cursor (§8.1) |
| `GET /v1/inbox?loop=&submission=&all=1&done=1`, `POST /v1/inbox/ack` | Unacknowledged attention events in scope; acknowledge by `{"ids"}` or `{"all": true, "loops"?, "submissions"?, "done"?}` (§8.1) |
| `GET /v1/submissions/:id/logs` | Bounded log read/follow with offset |

Submissions are idempotent by their body `key` and submission commands by their body `commandId`. Resume remedies use a command ID
persisted both by the hub and the controller under the run lock, so a crash after
applying an approval/upgrade cannot apply it twice. `202 Accepted` means queued
or being drained, never that a controller already completed the requested action.

Run the daemon in the foreground under a user systemd service, with explicit
runner/supervisor config paths and installed runtime. No self-daemonization,
terminal setup prompts, or automatic installation occurs in the serving process.
`graphloom hub service` prints the unit; its `ExecStart` is the install home's
version-independent launcher ([§9.2](#92-upgrades-the-launcher-and-restarts)):

```ini
[Unit]
Description=GraphLoom run hub

[Service]
Type=exec
ExecStart=/home/me/.local/share/graphloom/current/bin/graphloom hub serve --config /home/me/.config/graphloom/hub.json
Restart=on-failure
RestartSec=5
# 78: the hub's state is newer than the installed GraphLoom reads.
RestartPreventExitStatus=78
Delegate=yes
KillMode=mixed
TimeoutStopSec=15
UMask=0077

[Install]
WantedBy=default.target
```

`UMask=0077` keeps what the hub and its runs write (state, logs, evidence) private to the
operator's user. The trees a run checks a repository out into (its worktree and each job's
checkout) are the exception: they are created with umask 022, the modes of a developer's
clone, so an image built from them can run as another user (core design
[§9](design-typescript-core.md#9-worktree-communication-and-durable-state)).

On SIGTERM the hub stops admitting work and stops its timers and loop scheduler,
records `shutdown` in its own state, closes its control connections and exits. It
does not ask runs to yield: every launch is a unit of its own outside this unit's
kill scope (§6), so a `systemctl --user stop` or `restart` of the hub, a crash or a
`hub.env` change leaves every run running, its `desiredAction` stays `execute`, its
slot stays occupied (slots are persisted), and the next hub re-attaches to it. Only
the hub's own children (the observe, cleanup and loop-evaluator one-shots) go with
it, and are tried again (a loop tick cut off this way is `interrupted`, not blocked, and
runs again about a minute after it started: [loop design
§6.1](design-loop.md#61-storage-capture-routes-and-the-tick-path-slices-1-to-4)).
`TimeoutStopSec=15` bounds that. `KillMode=mixed` is kept
for those children; it never reaches a launch. See [systemd's termination
rules](https://www.freedesktop.org/software/systemd/man/latest/systemd.kill.html).
User pause remains held. External execution still requires runner reconciliation
after a launch ends while the hub is away. A host reboot ends every process and
follows the durable queue recovery of §6. Enabling lingering for startup without a
login is an operator deployment choice, and a user manager is required: the hub
refuses to start without one (§6).

**`graphloom hub drain [--timeout <ms>]`** is the stop that does ask for yielding,
before host maintenance for example. The hub stops admitting, asks every launch to
yield at its next safe point (each run records `service-interruption`), waits up to
`--timeout` (default `shutdownGraceMs`, 60 s), kills what has not yielded, and then
the hub exits: it does not restart, so start it again to resume the drained runs,
which continue without spending their retry allowance (§7). `drain` answers once
the launches have yielded and exits 3 when some still hold a slot after the
timeout (the next hub settles them). `hub status` shows `Draining` meanwhile and the
hub answers new requests `503`. `POST /v1/drain` (body `{timeoutMs?}`) is the route.

**Closing the hub in the process** (`hub.close()`, tests and `hub serve`'s own
shutdown) detaches by default: it stops the timers, writes `shutdown.json` and
releases the lock, leaving launches exactly as they are; `close({ drain: true })`
is `hub drain`'s interrupt-and-kill.

### 9.1 The service's environment

Besides what it inherits, the hub sets two variables on every run it launches
(initial, resume, reconcile, upgrade and rehearsal launches alike):
`GRAPHLOOM_HUB_SOCKET`, the socket this hub listens on, and `GRAPHLOOM_HUB_STATE`,
its state directory. They are paths only (never a token), they override any
inherited value, and they are not captured into the service's saved
environment. An executor that talks to the hub (the janitor's
`graphloom.hub-maintenance`, see [the janitor design](design-hub-janitor.md))
finds it through them, since a `socket` set in `hub.json` is otherwise unknown to
a run. Any process of the run sees them, command jobs included.

The loop evaluator child (§6.2) gets the same environment, so the read token a loop's
reads use comes from the service environment too, but without the variable the runner
config's `github.writeTokenEnv` and `github.pushTokenEnv` name (the evaluator never writes) and without the hub's
socket and state variables above.

A systemd user service reads no shell profile. Its runs inherit the unit's
environment, so a toolchain the profile puts on `PATH` (a Go or nvm Node, say),
`CLAUDE_CONFIG_DIR` or `CODEX_HOME` (without which an agent job gets a `401`
from its provider), and the runner config's token variables are missing unless
the unit provides them, while `graphloom doctor` in the operator's shell still
passes. `graphloom hub service` writes that environment explicitly, as two
drop-ins beside the unit `graphloom-hub.service` (a third, `--limits`, holds
its memory limits, and the launches slice gets one of its own; below), under
`$XDG_CONFIG_HOME/systemd/user/graphloom-hub.service.d/` (default
`~/.config/systemd/user/...`):

- `--capture-env` starts a clean login shell of `$SHELL` (`-l -i -c` with only
  `HOME`, `USER`, `LOGNAME`, `SHELL` and `TERM=dumb`, stdin closed, 20 s) and
  keeps an allowlist: `PATH`, Go's variables (`GO` followed by capitals or
  digits only, so never `GOOGLE_API_KEY`), `CLAUDE_CONFIG_DIR`, `CODEX_HOME`,
  `LANG`, `LC_ALL`, the proxy variables (`HTTP_PROXY` ... `NO_PROXY`, either
  case), and GraphLoom's own non-secret settings, named one by one, never by
  prefix (`CAPTURED_GRAPHLOOM_VARIABLES`): `GRAPHLOOM_DISABLE_AUTOUPDATE` and
  `GRAPHLOOM_RELEASE_REPO`, `GRAPHLOOM_HOME`, `GRAPHLOOM_RUNNER_CONFIG`,
  `GRAPHLOOM_SUPERVISOR_CONFIG` and `GRAPHLOOM_TOOLCHAINS_CONFIG`, `GRAPHLOOM_MAX_WIRE_BYTES`, the harness CLIs,
  logins, models and timeouts (`GRAPHLOOM_CLAUDE_*`, `GRAPHLOOM_CODEX_*`,
  `GRAPHLOOM_PI_*`, but not the `*_PASS_ENV` lists), the coding agents' retry
  policy (`GRAPHLOOM_CODING_RETRY_*`) and `GRAPHLOOM_OCR_BIN`; so a profile that
  turns auto-update off keeps it off for the hub's runs. A variable a runner
  config names as a token (the hub config's `runnerConfig`, else the one the
  profile names, and the caller's) is never captured, whatever its name; when
  one cannot be read, no `GRAPHLOOM_*` setting is captured. A value holding a URL with user information (a proxy's or `GOPROXY`'s
  credentials, a user name alone included) and a value spanning lines are
  left out and named. They become `Environment=` lines of `environment.conf`.
- `--token-env-file <file>` writes `tokens.conf`, `EnvironmentFile=-<file>`,
  and fills `<file>` owner-only (mode 0600, written through a renamed temporary
  file) with the runner config's `github.tokenEnv` (the hub config's
  `runnerConfig`, else the default runner config): from that variable in the
  caller's environment, else `gh auth token`. The write token is opt-in:
  `--write-token` adds `github.writeTokenEnv` the same way, and `--push-token`
  adds `github.pushTokenEnv` (the push executor's own token), and `--approve-token`
  adds `github.approveTokenEnv` (the re-approval executor's own token), and `--close-token`
  adds `github.closeTokenEnv` (the close executor's own token, for pr-intake-review's invalid
  verdict). A secret is never
  captured anywhere but this file, and never printed.
- Without `--write` the drop-ins are printed and nothing is written; with it,
  the token file and the drop-ins are written (mode 0600). Either way only
  variable names go to stderr. Plain `graphloom hub service` still prints the
  unit and installs nothing.

```sh
graphloom hub service --capture-env --token-env-file ~/.config/graphloom/hub-tokens.env --write
systemctl --user daemon-reload && systemctl --user restart graphloom-hub.service
graphloom hub status     # the environment summary
graphloom hub doctor --task ./tasks/fix/task.yaml
```

The captured `PATH` is every run's default. A run that needs another Go or Node
names it in its task (`toolchains:`), and gets it first on its own processes'
`PATH` without changing the service's ([per-run toolchains](design-toolchains.md)).

Re-run it after changing the shell profile or a toolchain, and after `gh auth
login` or a token rotation (the token file is a copy), then reload and restart
the service; running runs keep running across the restart and the new hub
re-attaches to them, but a launch keeps the environment it started with, so the
change applies to launches started afterwards. The drop-ins are independent: refreshing the tokens leaves the captured
environment and the limits alone, and the reverse.

**Memory limits.** `--limits` adds the limit drop-ins, `10-limits.conf` for the service
and `10-limits.conf` for the launches slice, each with `MemoryAccounting=yes`,
`MemoryHigh=` and `MemoryMax=` (§6.2). The service's (beside `graphloom-hub.service`)
bounds the hub process and its observe and doctor children: `hub.json`'s
`serviceMemoryHigh`/`serviceMemoryMax` when given, else each launch limit times
`maxConcurrentRuns` (at least one) plus 1 GiB (9G/13G with the defaults and two
slots); a launch limit of `max` derives `infinity`, and a derived MemoryHigh above
an explicit `serviceMemoryMax` becomes three quarters of it. The slice's (in
`graphloom-launches.slice.d/`, a `[Slice]` section) bounds all launches together:
`hub.json`'s `launchesMemoryHigh`/`launchesMemoryMax` when given, else the same
values the service's would be. Printed without `--write`, written (0600) with it,
like the other two. Values set with
`systemctl --user set-property graphloom-hub.service MemoryHigh=... MemoryMax=...`
(or on `graphloom-launches.slice`) live in
`~/.config/systemd/user.control/<unit>.d/50-Memory*.conf` and take precedence:
systemd applies drop-ins of every directory in file-name order, and
`10-limits.conf` sorts first, so a set-property value wins until its file is
removed (`--limits` says so). A `MemoryMax` change applies on
`systemctl --user daemon-reload`, to a slice already running too; a launch limit
change in `hub.json` applies to launches started after the hub restarts.

**Migration.** A hub makes sure the slice has limits at start, before any launch
(`ensureLaunchesSlice`). With `launchesMemoryHigh`/`launchesMemoryMax` in `hub.json`
it writes them when the slice's drop-in differs. Without them, an existing
slice drop-in stays as it is (the operator's); with none, the first start under this
version writes one from the service cgroup's current `memory.high`/`memory.max`
(however they were set, drop-in or `set-property`), else from the derived limits, and
runs `systemctl --user daemon-reload`; every start reloads, so a reload that failed
after a write is retried. A reload that fails stops the start: a slice without
limits would leave the launches unbounded. Launches already running when the
version is installed stay where they are (outside the slice) until they restart.

`hub status` shows a `Launches slice:` line (the slice's MemoryHigh, MemoryMax,
current and peak use, read from systemd and the slice's cgroup), the hub service's
MemoryHigh, MemoryMax, current and peak use (read from the delegated cgroup), the
launch limits and concurrency, and each live launch's current and peak use against
its limit, and a `Recorded launch
peaks:` line over each live and archived submission's latest finished launch
(§6.2): the highest recorded peak (its submission, launch and time), how many
came within 80% of the current `launchMemoryMax`, and how many had an
OOM-killed process; `hub status --json` carries them as `memory` (the slice as
`memory.slice`, the distribution as `memory.recorded`). Both `hub status` and `hub
doctor` (a `hub memory` check among its host checks) warn when the launches slice has no
MemoryMax (or a MemoryMax but no MemoryHigh), when `launchMemoryMax` is `max`, when it
exceeds the slice's MemoryMax, and when `launchMemoryMax` times the concurrency
limit exceeds the slice's MemoryMax: launches together can then reach the slice's
limit, where the kernel kills one that is under its own (the warning names the `hub
limit` that would fit). The service's own limit is not compared with the launches. Docker
containers are in none of these (§6.2).

```sh
graphloom hub service --limits --write
systemctl --user daemon-reload
graphloom hub status     # Launches slice:, Hub service: and Launch limits: lines, and any warning
```

The hub must not use the daily-update shim as the running daemon executable.
Runtime upgrades take effect at a service restart, which `graphloom upgrade`
arranges ([§9.2](#92-upgrades-the-launcher-and-restarts)); existing runs retain
their owning version. Installation must preserve versions referenced by queued tasks
as well as active runs. An unhealthy scheduler store or failed reconciliation
prevents new admissions and appears in health output.

Installed hubs register durable per-version markers at
`hub-retention/<version>/<hub-directory-hash>.json` under the installer's short-lived lock
before accepting references to installed runtimes or bundles. Pruning protects
only those versions, including with `self prune --force`. The version lives in
the marker's path, so missing hub state or corrupt marker contents cannot expose
its inputs or retain unrelated future installations. Legacy global records are
migrated under the same lock to a finite snapshot of currently installed versions.

Acceptance and retention refresh are serialized: add and sync new pins before
acknowledging a submission, then release references only from an authoritative
queue/owner snapshot. A launch retains its inputs until drainage, even when its
scheduling label is terminal. Queued, waiting, paused, blocked and failed runs
remain resumable and retain their captured inputs, current owning runtime, plugin
and executor pins across daemon shutdown. A pending or launched `--update-plugin`
also retains the bundle it moves to; once the hub records it (§4.2), the
replaced bundle is no longer a captured input. Drained succeeded/canceled submissions
and archived submissions release their hub pins; normal run ownership records
continue to protect retained run artifacts until `hub purge` removes the run's
files and its record (§4.3). Shutdown releases the daemon's own
runtime reference when no remaining submission needs it. Missing or unreadable
run state prevents release and reports a retention error; it never pins versions
installed later. A private list of known install homes lets a restarted hub
remove stale markers after its last submission in a home is archived.

### 9.2 Upgrades: the launcher and restarts

Before the launcher, `hub service` pinned `ExecStart` to one version's Node and
CLI (`versions/<v>/node/bin/node versions/<v>/apps/graphloom/dist/main.js`), so
after every upgrade the operator regenerated the unit, reloaded systemd and
restarted the hub, and a forgotten step left the hub on the old
version. Three pieces remove those steps; and since a restart no longer touches
running runs, none of them waits for the hub to be idle.

**The launcher.** For an installed GraphLoom, `ExecStart` is
`<home>/current/bin/graphloom hub serve --config <file>`: the release's own
launcher reached through the `current` link, which systemd resolves when it
starts the hub; the launcher then runs the version's bundled Node on the real
path of that version's CLI ([release design §4.1](design-release.md#41-layout)),
so the hub loads every module from `versions/<v>/` and a later switch of
`current` never changes a running hub. A hub start after an install therefore
runs the new version with no new unit. It is not the user shim: the hub never
starts the daily update check. A clone has no install home; its unit stays
pinned to the clone's Node and CLI. What runs a submission does not change: a
submission's runtime is the hub's own at acceptance (§4), retained by the
per-version markers below, and a resume dispatches to the run's owning version
(§6), so a running or queued submission keeps its runtime across a hub
restart onto a newer version.

**The refresh.** `graphloom hub service --refresh` brings an installed unit and
the hub it runs onto the version that runs the command, and `install.sh` runs
it, with the newly switched version's CLI, after `graphloom upgrade` or an
install that switches `current` (not with `--no-switch`), when
`$XDG_CONFIG_HOME/systemd/user/graphloom-hub.service` exists. It releases
`install.lock` first, since a starting hub takes it (retention below).

1. A unit whose `ExecStart` is pinned to one of this home's
   `versions/<v>/` (that version's Node and CLI, or its `bin/graphloom`) gets
   the launcher's `ExecStart` with the same arguments, once. Every other line,
   and every drop-in, stays (a unit written by an earlier version keeps its
   exit-75 lines, which nothing uses any more). A unit that starts anything else (a clone, another home) is the
   operator's own: left alone and not restarted.
2. The environment is not captured again: `environment.conf`, `tokens.conf`
   and the token file (§9.1) are the operator's deliberate choice, and an
   upgrade that silently re-read the login shell could change what runs see.
   Instead the refresh reports the new version's `hub doctor` in the hub's
   environment once the hub runs it: `ok`, or each failing check with its fix.
3. `systemctl --user show` decides reachability. When systemd's user manager
   does not answer (no user bus, a container, `ssh` without lingering), the
   refresh restarts nothing and prints the commands: `systemctl --user
   daemon-reload && systemctl --user restart graphloom-hub.service`. Otherwise
   it always runs `systemctl --user daemon-reload` (so a retry also applies an
   edit an interrupted refresh made), asks the hub (`GET /v1/health`, on the
   unit's `--socket`, else its `--config`'s socket) which version it runs and how
   many launches hold slots, and restarts it:

| The hub | The refresh |
| --- | --- |
| Not active | Restarts nothing; the next start runs the new version |
| Already on this version | Reports its doctor |
| Active, idle or busy | `systemctl --user restart graphloom-hub.service` at once; the refresh waits up to 90 s for the new hub to answer on the new version and reports its doctor; with launches running it says how many kept running and that the new hub re-attaches |
| Active but not answering on its socket | Prints the restart command |

**Restarts are immediate.** Running runs are not touched by the restart: each
launch is a unit of its own (§6), the new hub re-attaches to every one still live,
and a run keeps its pinned version as before. So the former restart-when-idle (a
`POST /v1/restart {"when": "idle"}` that held new launches until none ran, then
exited 75) is removed, with the 75 exit status, the `restart` health
field and `hub status`'s `Restart pending` line. The new hub must
speak the control protocol of every launch still live (version 2): it refuses one it
cannot, reporting `cannot be re-attached` and keeping its slot (§6). A queued
submission loses nothing and starts on the new version. Runs pinned to an older
GraphLoom (managed protocol 1) cannot launch under the new hub and are resumed with
`--upgrade` (§6).

**Migration.** Launches started by a hub before this change are fd-3 children inside
the hub unit, with no unit of their own. The first restart onto the new version drains
them as before (a cooperative stop, then continuation under the same run ID without
spending retries): the last time a restart stops runs.

**Automatic updates.** The daily update check ([release design
§5.4](design-release.md#54-automatic-updates)) installs and switches `current`
but leaves the running hub alone: `install.sh --auto` prints `hub: keeps its
version until restarted` to `update/log`, and the update notice says the hub
keeps its version until `graphloom hub service --refresh`. No surprise
restarts come from the daily trigger. An operator who wants them sets
`GRAPHLOOM_HUB_RESTART_ON_AUTO_UPDATE=1` in the shell the shim runs from;
`install.sh --auto` then runs the refresh as `graphloom upgrade` does (the hub
restarts at once and re-attaches to its running runs). `GRAPHLOOM_DISABLE_AUTOUPDATE=1`
starts no check at all, so it installs and restarts nothing. Because `current`
moved, any later restart of the hub (a reboot, a crash) runs the new version.

**State format.** `scheduler.json`'s `schemaVersion` is the hub state format
(1 today). Before it writes anything (the state directory, retention markers,
the store), a starting hub reads that field: a newer format than it reads
means a newer GraphLoom wrote the state, for example after `graphloom self
rollback` or `self use` with a hub that the newer version ran, and the hub
refuses to start, naming the directory and both formats, and exits 78; the
unit's `RestartPreventExitStatus=78` keeps systemd from looping on it. Nothing
is changed: the operator starts the newer version again (`graphloom self use
<v>`, then `systemctl --user restart graphloom-hub.service`). An older format
is read by a newer hub, which migrates it forward when it next saves; none
exists yet. A state the hub cannot parse at all stays a corrupt-store refusal
(§10), never an empty queue.

**First upgrade.** `graphloom upgrade` runs the installer of the version being
left. Upgrading from a version before the refresh therefore runs no refresh;
run `graphloom hub service --refresh` once after it. `hub status` names the
gap meanwhile: `Installed: GraphLoom <current> is current, the hub runs
<version>: graphloom hub service --refresh restarts it`. A switch to a version
without the refresh (an older one) prints that the hub restarts by hand.
`graphloom self use` and `self rollback` switch `current` without a refresh;
the hub moves at its next restart (`systemctl --user restart
graphloom-hub.service`).

## 10. Implementation and verification

The implementation follows these layers; production-host qualification remains separate:

1. **Managed execution contract.** Exclusive/idempotent intake journal, run binding,
   launch protocol, controller continuation observation, runner drainage result,
   version compatibility. Test independently of the daemon transport.
2. **Queue and concurrency.** Durable submissions and commands, serialized slot
   reservation, fair readiness order, manual pause/resume/cancel, crash recovery.
3. **Automatic continuation and observations.** Bounded retry policy, safe wait
   yields, versioned snapshots and reused progress/usage projections, independent
   panels with JSON/plain/Markdown and ANSI terminal rendering, an optional
   terminal composition, and on-demand chat snapshots. Qualify the optional
   static KaTeX profile on supported HAPI message surfaces separately; it does
   not block the baseline. MCP Apps remains later
   work for compatible hosts.
4. **Deployment.** Unix transport, delegated cgroups, user service packaging,
   release retention and clean-install/restart verification.

Use scripted graphs, stub CLI children, temporary repositories/homes and an
injectable clock. No live provider or real login is needed for core verification.
Test observable admission and process behavior, not just queue implementation.

| Scenario | Required result |
| --- | --- |
| Submit 20 runs with limit 3 | At most 3 reserved/executing runs; remaining tasks eventually start |
| Parallel submit/resume/limit commands | Durable ordering; no duplicate execution or admission race |
| Limit 3 → 1 → 0 → 4 | Drain without killing on decrease, no new launch at 0, fill capacity on increase |
| Retrying run alongside new work | Retry joins behind already-ready submissions; same run ID and budgets |
| Kill hub before/after every reservation, spawn, grant, intake and ack write | One submission maps to at most one run/worktree; uncertain launch keeps its slot |
| Kill controller with surviving grandchild or Docker container | Slot retained until verified cleanup; no replacement overlaps |
| Restart with expired owner lease but original process alive | Original execution stays fenced; no duplicate controller |
| Reused PID, old boot ID or delayed control message | No unrelated process signaled; stale messages cannot settle launches |
| Quota yield versus live sleeping controller | Yield releases only after drain; sleeping process remains occupied |
| Stop during cooldown or simultaneous retry admission | Hold/cancel wins once recorded; already-reserved child is revoked or drained |
| Crash, reconciliation debt, exhausted budget or unknown stop | No unsafe automatic replay, budget increase or implicit acknowledgement |
| Repeated transient failure across daemon restarts | Durable backoff, repetition and total limits eventually block |
| Same idempotency key with same/different payload | Same submission/conflict respectively, including lost response |
| Crash after operator remedy applies but before hub acknowledgement | Command result reconciles without applying remedy twice |
| Pause lands right after a remedy resume is accepted | The remedy is held and applies on the next resume, or a retry of its command ID applies it; never reported applied when it was not |
| A remedy or launch input the run refuses (wrong approval ID, unknown scenario) | Blocked at once with the refusal and the earlier stop, not retried; a corrected command still applies |
| Automatic retries run out | The blocker names the limit reached and the last cause |
| Task/config/base/bundle changes while queued | Captured inputs used or explicit drift blocker; no silent substitution |
| Slow log reader, disk full, corrupt/newer snapshot | Bounded memory; no unpersisted launch; explicit health failure |
| Admission capacity filled with existing runs active | Pause, cancel, resume, retry, drainage, settlement and archive still persist within reserved capacity; a new submission and a resume of a failed one are refused with the command that makes room, recording nothing |
| Upgrade with live submissions of an older GraphLoom | The state stays within what their launches read until they end or are upgraded |
| Planned restart versus repeated unplanned daemon crashes | Planned continuation preserves retry allowance; unplanned recovery exhausts its bounded allowance |
| Managed direct resume or second hub instance | Cannot bypass the slot scheduler or the hub lock |
| Missing runtime version, cgroup delegation or cleanup capability | Refuse managed launch with an actionable explanation |
| Service environment lacks a tool or variable the operator's shell has | `hub status` warns for an enabled harness's missing CLI; `hub doctor` fails the check runs would fail; `hub service --capture-env` prints only allowlisted names, tokens only into the 0600 file |
| Submit a task whose check fails in the hub's environment | Refused before capture with each failing check and its fix; warnings pass; a rehearsal needs only the host checks, the plugin and, with `--commands run`, its environment checks; `--no-preflight` skips |
| Upgrade with a pinned unit, an idle or busy hub, or no reachable systemd | Unit migrated once to the launcher, drop-ins untouched; the hub restarted at once and its running launches re-attached; unreachable restarts nothing and prints the commands |
| Hub SIGTERM or SIGKILL with a launch running | The launch keeps running; the next hub re-attaches (same launch ID, no resume, slot held) with no `controller-crash`; a pause, cancel or `hub drain` sent while no hub is connected arrives through `scheduler.json`; a launch that ended meanwhile settles from its report; a stale `InvocationID` or wrong secret keeps the slot and refuses re-attach; a unit with no record or never granted is stopped and requeued; a host without a user manager refuses to start |
| Hub state written in a newer format | Refused at start with exit 78, nothing written |
| Same run in terminal and chat | Same snapshot facts and controller revision; no client-owned scheduling |
| Single panel or several panels requested | Independent rendering or shared observation frame; same facts and stable job selection |
| TTY resize, narrow view, Unicode labels, redirected output | Readable panels or append-only plain/JSON; no stray control sequences |
| Known KaTeX host, unknown host, or changed host version | Explicit profile selection; auto is plain when capability is unverified; no inference from MCP connectivity |
| KaTeX syntax characters, unsupported glyphs, large graph or renderer failure | Escaped data and bounded plain fallback; no arbitrary commands; every graph edge remains retrievable through paginated adjacency |
| HAPI assistant message versus tool result | Qualify the actual rendering surface; success in one surface does not claim support in all |
| Static inspection, retained history and connected watch | Timestamps, history scope and live/stale state remain distinct; old snapshots do not appear live |
| ANSI, Markdown/KaTeX and JSON for the same panel | Same identities, values, units, unknown/gap markers and status words; color/layout adds no acceptance claim |
| Viewer exits or watch connection disconnects | Runs continue; reconnect resumes or reports an explicit event gap |
| High-frequency metric updates | Bounded code-driven sampling; no per-sample model calls or unsolicited chat output |
| Browser/phone preview or future MCP client | No public hub listener or implicit bypass of the local socket boundary |
| UI marks a stage or run complete | Completion comes from controller evidence/status, never animation or job exit alone |
| Real systemd stop/restart/reboot-equivalent test | Queue restored, descendants accounted for, user holds preserved |

Document checks cover relative links and consistency with the core design.
Implementation checks must include affected workspace tests, typecheck and build;
cgroup/systemd/container qualification runs in a Linux integration environment
where those capabilities are required, not silently skipped.

## 11. Existing code to build on

| Existing code | Reuse or required extension |
| --- | --- |
| [CLI entry](../apps/graphloom/src/main.ts) | Run/resume composition; add managed bootstrap and hub commands |
| [Controller lifecycle](../packages/controller/src/controller.ts) | Optional caller-chosen run ID, creation callback, stop/resume; add exclusive intake journal and managed binding |
| [Run ownership](../packages/controller/src/owner.ts) | Linux process identity and conservative live-owner detection |
| [Stop classification](../packages/controller/src/stop-class.ts) | Operator resume semantics; add separate unattended-continuation classification |
| [Execution loop](../packages/controller/src/loop.ts) | Quota/retry waits, final acceptance and delivery checks; add safe scheduling yields |
| [Reconciliation](../packages/controller/src/reconcile.ts) | Interrupted dispatch handling; controller retains all decisions about effects |
| [Version ownership](../apps/graphloom/src/ownership.ts) | Dispatch to the installed version that owns the run |
| [Progress](../apps/graphloom/src/progress.ts) and [statistics](../apps/graphloom/src/stats.ts) | Existing stage, budget, waiting and usage projections |
| [Docker confinement](../packages/runner/src/sandbox-docker.ts) | Run-labelled external process cleanup; require a verifiable drainage result |

## 12. Rehearsal submissions

A **rehearsal submission** exercises the hub, and a graph's journey through
it, without a model call: the hub queues, reserves, launches, contains,
observes, continues, stops, remedies and retains it exactly as it does a real
submission, but its managed launch runs the run on the stand-ins
[`graphloom rehearse`](design-graph-rehearsal.md) uses: scripted agents for
Pi, Claude Code and Codex, the scenario's scripted supervisor, quick mode's
command stub (or the real commands with `--commands run`), and with
`--offline` the GitHub stand-in replaying the scenario's recorded reads.
Nothing in the scheduler, the controller or the plugin host changes for it;
the hub never learns a plugin notion, and a plugin cannot tell a hub rehearsal
from a `graphloom rehearse` run (both carry the `rehearsal-` run-ID prefix
that keeps a plugin's refs under `rehearsal/<runId>/`).

```sh
graphloom hub submit task.yaml --rehearsal [--scenario <name>] [--commands stub|run] [--offline] [--stop-at <stage>] [--key <id>]
```

### 12.1 Captured input and identity

The settings are part of the captured input (`HubInput.rehearsal`:
`scenario`, `commands`, `offline`, `stopAt`; only what was given), so of the
request digest and the snapshot: they are durable, immutable and checked on the
wire (a scenario name of at most 128 safe characters, `commands` `stub` or
`run`, `offline` true, `stopAt` a node id or name of at most 128 characters,
letters, digits, spaces, `.`, `_` or `-`; anything else is refused). A rehearsal submission's
idempotency key is scoped apart: the hub stores `rehearsal:<key>`, and a
real submission's key may not start with that prefix, so a rehearsal and a
real submission of the same task and `--key` are always two submissions,
never a conflict. Its run ID is `rehearsal-hub-<uuid>`. Intake captures the
runner config when there is one (B2 probes the operator's real agent CLIs
named there) but does not require it, and pins no supervisor config: the
scenario's script is the supervisor. `--scenario`, `--commands`,
`--offline` and `--stop-at` without `--rehearsal` are refused by the CLI
before any request.

### 12.2 Launch, scope of the stand-ins, continuation

The managed bootstrap reads the mode from the stored submission, never from a
client: an initial launch runs `rehearse <launch task> --state-root <hub>/runs
<settings>`, a resume `resume <stateDir> --rehearsal <remedies>`, and a
reconciliation pass `__hub-reconcile <stateDir> --rehearsal`; a real
submission gets `run`, `resume` and `__hub-reconcile` without it. Each entry
re-reads the stored submission and refuses a command of the other mode, so a
real submission never runs on stand-ins and a rehearsal never on the
operator's harnesses. `graphloom resume <run> --rehearsal` on a hub run routes
to the hub only when the run is a rehearsal submission's, and a rehearsal
submission's run refuses a plain `graphloom resume`.

The stand-ins are scoped to the rehearsal launch's own process. The launch
writes its scratch (scenario, options, stand-in home, launchers, reply
cursors, call log, verdict) to `<hub>/rehearsals/<runId>/`, builds the
stand-in runner config in memory, and sets the stand-in variables
(`GRAPHLOOM_REHEARSAL_SCENARIO`, `_HOME`, `_SYNTHESIZED`, `_ADVERSARIAL`) in
that process only while the run executes. The hub service's environment is
never modified. Every managed launch first drops any stand-in variable it
inherited from the service (a real launch also drops
`GRAPHLOOM_REHEARSAL_GITHUB_TOKEN`, which a rehearsal's online reads may use),
so a stray variable in the service's environment cannot make a real run
answer from a scenario. The rehearsal's task (`rehearsal-task.yaml`, the
captured request with the rehearsal's small budgets) sits beside the
materialized launch task and is kept, so a retried initial launch intakes the
same bytes under the same binding. Cleanup after a launch drains the runner
the run used: the pinned runner config when there is one, else the built-in
executors' own cleanup contract.

`hub resume` continues a rehearsal as a rehearsal: the scripted supervisor
starts at the scenario's next unused decision, counted from the run's
recorded supervisor episodes, as `resume --rehearsal` does
([rehearsal design](design-graph-rehearsal.md), decided 2026-11-19).
`--approve`, `--decline`, `--reconciled`, `--update-plugin`,
`--update-executors` and `--upgrade` behave as for a real run;
`--supervisor` and `--answer` are refused, since the supervisor is the script, and so is
`--recheck`, since a rehearsal replays its scenario. Automatic
continuation, pause, cancel, service interruption, retention and archive are
unchanged.

With `stopAt` the initial launch runs `rehearse --stop-at <stage>`'s run: it
stops as an operator stop once that node (id or name) is accepted on the live
path, before the graph is asked for its next step, and the submission shows
`blocked`. A plain `hub resume` continues it on the stand-ins to the run's end,
as `resume --rehearsal` continues a direct `rehearse --stop-at`. The stop point
holds for the initial launch only: a launch interrupted before the node was
accepted leaves the verdict pending, and its continuation runs on to the end.

Every shipped graph's scenarios run offline (`--offline`) with no GitHub at
all: each scenario records the reads its run makes, and the offline GitHub
stand-in declares the write executors too, so the binding withholds a write
exactly as online. A review graph's Publish therefore stops with `posting not
enabled` where online it would post, and a clean intake review succeeds
without a write. The issue-fix scenarios are meant for `--commands run`, on a
task naming the issue they replay (`rehearsalRequest` of the plugin's
rehearsal entry); quick mode cannot stand in for the command jobs whose output
that graph reads back ([rehearsal design](design-graph-rehearsal.md#46-hermeticity-and-time)).
`hub-rehearsal-shipped.<tier>.test.ts` submits them to a temporary hub and
checks each recorded verdict equals the direct `rehearse` verdict.

### 12.3 Verdict

The launch evaluates the rehearsal as `rehearse` does (the controller's
boundary checks with the CLI's B2 capability probe and B3 call-log check
merged in) and records it once, after the first launch whose run stopped for
its own reasons: succeeded, failed, a stop that needs the operator, such as
a graph's declared approval, or the submission's own stop point. A launch the
hub or the operator interrupted (a pause, a scheduling yield, a crash) leaves
it pending, and a later launch takes it. Under `stopAt` the verdict is the
stop's, as `rehearse --stop-at` judges it: `ready` exactly when the run
stopped once the node was accepted with no node after it on the live path
accepted, else `not-ready` with the blocker `stop-at`; it carries no B-checks,
names the node (`stoppedAt`), and `report.json` holds the stop report
`rehearse --stop-at` prints. A continuation of a recorded rehearsal keeps the recorded verdict:
for a scenario that expects an approval stop, the verdict is the stop's, and
the approved continuation's success does not re-grade it, unless the scenario
rehearses the answer the resume carried
([rehearsal §4.4](design-graph-rehearsal.md#44-scenarios)): the scenario then
continues with the answer's own expectation, and the answer supersedes the
recorded verdict: it is pending again, and the launch whose run stops on its
own records the continuation's.
`<hub>/rehearsals/<runId>/verdict.json` holds the compact verdict (`verdict`,
each B-check's status, the blocker, convergence, the run's status and stop
reason, the launch and time), `report.json` the full report beside it.

The hub service reads the verdict file; it is never part of the scheduler's
snapshot or a controller observation. `hub list --json` carries
`rehearsals.<submission>` for each listed rehearsal with a verdict, `GET
/v1/submissions/<id>` adds `rehearsalVerdict`, the overview panel of `hub
inspect` adds a `Rehearsal:` line (scenario, commands, offline, the stop
point, verdict and the checks that did not pass), `hub list` marks a row `[rehearsal <scenario>:
<verdict>]`, `hub status` counts rehearsal submissions by state
(`rehearsalCounts`), and an archive index entry keeps the settings and the
verdict. A rehearsal takes a slot like any submission: the limit covers
rehearsals and real runs together.

| Scenario | Required result |
| --- | --- |
| Rehearsal of `hello`'s happy scenario through a hub | Succeeds through the real managed bootstrap; verdict `ready` recorded and shown |
| Topology fixture's `operator` scenario | Blocks waiting on the approval with verdict `ready`; `hub resume --approve` continues with the script's next decision to `succeeded` |
| Rehearsal and real submission of one task and key | Two submissions, two run IDs, distinct digests; each key idempotent in its own scope |
| Rehearsal settings without `--rehearsal`; `--supervisor` on a rehearsal | Refused |
| Stand-in variables planted in the service's environment | Absent from a real launch's environment; a rehearsal sets its own |
| Every scenario of every shipped graph, offline, through a hub | The recorded verdict equals the direct `rehearse` verdict, and every one is `ready` |
| issue-fix's `arbitrate-operator`, answered with each answer its blocker names (`review-stands`, `implementation-stands`, a decline), directly and through a hub | Each continues as the scenario's answer scripts it to `succeeded`, with a `ready` verdict |
| `--stop-at` on `hello`'s happy scenario, by id and by name | Blocks at the node with the stop's verdict, equal to `rehearse --stop-at`'s; `hub resume` continues to `succeeded` and keeps the verdict |
