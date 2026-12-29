# Hub janitor graph

Status: implemented and report-only by default. The first loop in
[the loop design](design-loop.md#12-first-loop-hub-housekeeping): a graph that
checks the hub's health and reports, then optionally archives, purges and
removes, what the hub and graphs leave behind. It uses no model, no GitHub and
no write token, and runs in a normal hub slot. Built by PR #375 (a graph can
work without a repository), #379 (rehearsal B5 without contracts, the hub
socket for runs, the `hubMaintenance` runner config), #380 and #381 (the
`graphloom.hub-maintenance` read and write executors), #382 (the plugin) and
the PR that registered it as a shipped graph and wrote [section 9](#9-operating-the-janitor).

**Verified:** the plugin's tests (plan, profile, report, validators, graph
driver, loop hook, rehearsal, a plan fuzz), the executors' tests against a fake
hub and a fake `docker`, a CLI test that runs the plugin against the real
executors on that fake hub and fake `docker`, the rehearsal scenarios (`happy`,
`degraded`, `hub-down`, and with `apply: true` the write scenarios) reaching
`ready` directly, and the same verdict through `graphloom hub submit
--rehearsal` on a temporary hub (the shipped-graph hub-rehearsal suite).
**Not verified here:** removal against a live Docker daemon and a live hub (a
separate end-to-end run reports that), a long unattended daily schedule (the hub loop
is built and tested in rehearsal, see [section 9](#9-operating-the-janitor)). The confinement gap of issue
#378 is narrowed, not closed; section 2 lists what is masked and what is not.

## 1. Decisions already made

- A graph, not hub core; takes one of the hub's run slots, no exemption.
- **Report-only first.** `apply` is false until the profile sets it.
- Only GraphLoom-owned things are ever removed.
- **Run history is part of the job** (operator, 2026-11-27): the janitor keeps the
  hub's terminal run records from piling up (section 7).
- The loop is meant to start it daily: run key
  `loop:hub-housekeeping:day:<yyyy-mm-dd>:0` (the loop's `<subject>` is
  `day:<yyyy-mm-dd>`). The hub's loop scheduler (loop design §6.1) starts it from the shipped definition
  `loops/hub-housekeeping.json` ([section 9](#9-operating-the-janitor)); a systemd timer that submitted the same key before it is replaced by the loop.

## 2. The real constraint: where the effects run

A graph plugin is pure, and ordinary command jobs are meant to run confined in a
run's own worktree, with no host authority (Docker, the hub, other runs'
worktrees). **That is only partly true, and less so than it was** (issue #378): the bubblewrap
confinement now hides the host's container-runtime sockets (Docker, containerd, Podman,
LXD), the hub's control socket (`$GRAPHLOOM_HUB_SOCKET` and the default location), the
session and system buses and systemd's private sockets (a job that reached the session bus
could start a unit outside the sandbox), and the credential agents (`gpg-agent` with its
ssh, extra and browser sockets, `dirmngr`, `keyboxd`, `ssh-agent`), unless the runner config's
`confinement.exposeHostSockets` lists `docker`, `hub`, `bus` or `agents`
([core design](design-typescript-core.md#3-plugin-package-and-trust)). A directory that holds only
sockets (`/run/docker`, `<runtime>/gnupg`, `<runtime>/graphloom`, ...) is hidden whole, so a socket
created or replaced there during a job is hidden too; the others are file masks of the socket that
exists when the job starts, so `/run/docker.sock` and the like replaced during a job are not
covered. Not masked: `snapd` and other tools' sockets (in `/tmp` or elsewhere); abstract Unix sockets
and localhost TCP services when a job has network; sockets at paths no list names. Supervisor and
`session open` launches are masked without an opt-out. The design does not
rely on the mask for correctness: host authority is given to one explicitly granted executor and is never something an
ordinary job is expected to have. So the janitor is not "a graph of
`docker system prune` command jobs". The split is:

| Part | Owns |
|---|---|
| Graph plugin `hub-janitor` | Decides, from observations, what is a candidate and what to remove; records the plan; checks the apply matched it. Pure |
| Executor `graphloom.hub-maintenance` (`executors/hub-maintenance`, built-in package) | Performs a small set of **typed, fixed operations** on the host. No arbitrary argv |
| Runner config | Grants the executor in two keys. There is no per-package grant besides this one (the top-level `allowUnrestricted` is for the coding agents): a section `hubMaintenance: { allowUnrestricted?, allowWrites?, timeoutMs? }`, parsed in `apps/graphloom/src/runner-config.ts` (`allowWrites` needs `allowUnrestricted`) and served by `createCliRunner` (`apps/graphloom/src/cli-runner.ts`): the read ids only when `allowUnrestricted` is true, the write ids also when `allowWrites` is true. See [executors](design-executors.md) |

The executor's narrowness is the safety property. The graph cannot ask it to run
a command or to delete a path outside the hub's own directories.

### Executor operations (each reports a bounded, structured result)

Eleven ids, `graphloom.hub-maintenance/<operation>`: eight read, three write. The
full catalog (caps, outcome words, the never-force rule) is in
[executors](design-executors.md); in short:

| Operation | Effect | Notes |
|---|---|---|
| `hub-health` | read | The hub's `GET /v1/health` reply summarized (counts, slots, warnings) and `observedAt`, the graph's only clock. An absent socket or an unreachable hub is a result |
| `docker-health` | read | CLI present, daemon reachable (`docker info`); absent Docker is a result, not an error |
| `disk-usage` | read | Total and free bytes of the file system holding the hub's state directory (`GRAPHLOOM_HUB_STATE`) and, asked with `runFiles: true` as the janitor does, what the run files take: the run directories, and a sample of the runs' worktrees, measured with `du` for at most 30 seconds together (section 7, "What the run files take") |
| `docker-list` | read | GraphLoom-labelled **containers** (`graphloom.run` label), with state, creation time and run id. Images are pinned by digest and never pulled by the runner, so removing one breaks docker-confined jobs; volumes are bind mounts. v1 cleans up containers only |
| `run-inventory` | read | The hub's submissions (`scope: "live"`) or archive entries (`"archived"`) older than an instant, by state, rehearsal and graph, oldest first, from the hub's read API (`GET /v1/submissions`, the hub's whole window), not by scanning files. For archived runs also those the archive index has dropped (`unindexed`), with or without the ones the hub refused to purge before (`purgeRefused`), and how many are not purged in all |
| `hub-purge-preview` | read | A purge dry run for up to 20 ids, which makes every check the purge makes (a worktree with uncommitted changes, a branch with extra commits and a live controller are refused, with the hub's reason). The janitor previews its oldest purge candidates, so a candidate the hub refuses never takes a slot (section 7) |
| `run-lookup` | read | What the hub says each of up to 50 run ids is: `live-terminal-drained`, `live-terminal-undrained`, `live-nonterminal`, `archived`, `purged` or `unknown`, from the same lookup `docker-remove` repeats before every removal. The janitor asks about the runs of its candidate containers |
| `record` | read | Puts a label and a JSON value (at most 12,000 bytes) into evidence: how the plan, the apply record and the report are recorded |
| `hub-archive` | write | Archive named submissions through `POST /v1/submissions/:id/archive`. The executor re-reads each submission first: it must still be in the planned state at the planned `updatedAt`, terminal, with its launch drained, and not the janitor's own run. No command id is sent (the server ignores one); archiving an already archived id returns its tombstone, reported `already`, so a retry is safe |
| `docker-remove` | write | `docker rm -v` of named containers, after inspecting each at that moment: it must carry the GraphLoom label, be stopped (exited, created or dead), and its run must be known to the hub as over: terminal with no live launch, archived or purged (the same lookup as `run-lookup`); never `-f`, never an image or a volume. An unknown run is refused, since the container may belong to another hub |
| `hub-purge` | write | Purge named archived submissions' run files through `POST /v1/submissions/:id/purge` with the body `{}`: never `force`, never `dryRun`. The item must be in the archive index, or among the unpurged runs the hub says the index has dropped, unpurged, archived before the plan's cutoff; an entry whose run files are already gone from the disk is `purged` (this call sets `purgedAt`), and `already` only when the hub's reply carries an earlier `purgedAt`; the hub itself refuses a live submission, a run a live controller owns, a worktree with uncommitted changes or a branch with extra commits (section 7, layer 2) |
| `versions-prune` | not built | The installer's `self prune` rules; deferred to a later version of the janitor |

Every removal operation takes the ids from the plan and **re-verifies the
precondition itself**; the plan is advice, the executor is the authority.

## 3. Graph

One node, `housekeeping`, both start and terminal. No edges, no supervisor-only node. The graph has
four phases, but they are jobs inside that node, run in this order, and the node
has four requirements, all of which must hold for the node to be accepted:
a phase's requirement is checked on the evidence before the next phase starts (a
requirement that does not hold goes to the supervisor), and the node is validated
once, on all four, after the report is recorded.

| Phase (jobs in `housekeeping`) | Requirement | Behaviour |
|---|---|---|
| Inspect | `observations-complete` | At most about 131 read jobs (about 33 when little is due): `hub-health` first (its `observedAt` is the only clock), `docker-health`, `disk-usage`, `docker-list`, then, with the hub reachable, one `run-inventory` per category (succeeded, canceled, failed, rehearsal, the janitor's own, archived for purge, asked for up to `history.purgePreviewLimit` entries, 500 a call, oldest first), then further `run-inventory` pages of the categories to archive from while an unlisted run could still be in the plan (at most 30, section 7), then the purge phase: `hub-purge-preview` calls (20 ids each) for the oldest purge candidates, one after another, with a further `run-inventory` page (`notBefore` the newest candidate so far) whenever the candidates in hand are all previewed and the hub listed more, until `maxPurgesPerRun` purgeable candidates are found, the candidates run out or `purgePreviewLimit` have been previewed; then one or two `run-lookup` calls (50 runs each) for the runs of the stopped containers old enough to go (at most `2 x maxRemovalsPerRun` runs). A failed probe (daemon down, disk low) is recorded **as a finding**, not a graph failure; the run still advances |
| Plan | `plan-recorded` | One `record` of the plan (or one per part, when it holds more archives and purges than a record carries), a pure function of the observations and the profile (`plan(observations, profile)`): archive candidates by state and age, over the profile's high-water mark also succeeded runs before their age, archived runs older than `history.purgeAfterDays` that the hub's own purge preview says it would purge (the first `maxPurgesPerRun` of the oldest-first candidates previewed, paging past refused ones), and stopped containers older than `docker.minAgeHours` whose run the hub's lookup says is over (terminal and drained, archived or purged), each capped. The validator recomputes the plan from the inspect evidence and compares |
| Apply | `apply-matches-plan` | `apply: false`: one `record` saying "report-only: nothing archived, purged or removed", and the requirement fails if any write job ran. `apply: true`: `docker-remove`, then `hub-archive`, then `hub-purge` (planned ids only, in batches within the executors' caps, purges only with the plan's cutoff), then one `record`. The requirement passes when every planned item has exactly one outcome in the executor's own vocabulary (acted on, already, refused, timed out, failed, not attempted) and nothing outside the plan was touched; an item that was refused, failed or has an unknown outcome is reported, not a failed requirement |
| Report | `report` | One `record` of the report, at most 11,500 bytes: the headline, the hub's reachability, findings, candidate counts per category (matched, listed, eligible and the category's oldest age in days; the purge category also how many were previewed, would be purged, are blocked and are unknown), what is planned, in report-only the ids it would archive, purge and remove, otherwise the ids archived, purged and removed and the unknown, refused and failed ones with reasons, `bytesFreed` of purges, `runFiles` (what the run files take, and how many archived runs are not purged, section 7), the queue figures (retained, the high-water mark if the profile sets one, afterwards) and notes (containers skipped and why, container runs counted by lookup state, what a cap cut). `purgeBlocked` lists the purges the hub refused, each an id and the hub's reason (clipped), with one note that an operator who has looked can run `graphloom hub purge <id> --force` deliberately; the janitor never forces. The report carries ids and the oldest age per category, **not an age per item**: with real-length ids and up to 200 listed ids per list an age each would not fit the record. When the record is over 11,500 bytes the informational lists (`purgeBlocked.items`, the would-do ids, refusals) are cut first, their counts kept; ids that were purged, removed or have an unknown outcome are never cut unless nothing else is left to cut. Archived ids are cut only after the informational lists, to what fits beside the findings and notes (some 200 of real length): an archive keeps the run's files, and the recorded plan and the executors' results hold every id. Of more than one batch of purges the purged ids may be cut too, after the archived ones; their count is kept. Either way the report says so (`actedCut`). It has no duration, and no byte estimate in report-only |

**Findings are results.** A degraded hub (Docker down, low disk) should reach the
operator as a report, not as a stopped run that wakes the supervisor to "repair"
a plugin that did nothing wrong. A run stops only for what stops any graph: an
executor that is not granted (`hubMaintenance.allowUnrestricted`, or
`allowWrites` for a write id, missing: the plugin's first decision checks the run's
executor view and stops before any job, naming the key and saying to fix
`runner.json` and **submit a new run**, see below), budgets exhausted, or a
profile the plugin refuses. Any other failed job
goes to the supervisor. The graph has
no agent jobs, but budgets cannot be zero: every budget is a positive integer and
`recoveryReserve` must be smaller than `agentInvocations`, so the smallest
declaration is `{ agentInvocations: 2, recoveryReserve: 1 }` (the janitor declares `{ agentInvocations: 2, recoveryReserve: 1, jobs: 240 }`
as its default budgets. The longest run a profile allows is about 195 jobs: 131 inspect jobs (4 probes, 6 inventories, up to 30 further pages of
runs to archive and 19 of purge candidates, about 70 previews at the largest `purgePreviewLimit` of 1,000, a partial batch per page included, 2 run lookups), up to 15
parts of a plan of 1,000 archives and 500 purges, 46 write batches, the apply record and the report record. Archiving 500 runs takes about 45, purging 500 about 75, a run with little to do about 40; the rest is room after a resume). A plugin cannot turn the supervisor
off, only state a preference; with no agent job nothing spends the allowance, so
an unexpected stop reaches the operator. **Rehearsal:** a graph that declares no
result contracts and scripts no agent replies passes boundary B5 with a note, so
it can rehearse `ready` ([graph rehearsal](design-graph-rehearsal.md#47-evaluation-and-verdict);
added by #379). **Finding the hub:** every launched run gets `GRAPHLOOM_HUB_SOCKET` and
`GRAPHLOOM_HUB_STATE` (paths only, never captured into the service's saved environment). **The clock:**
the plan, validators and hook have none, so "now" is the `observedAt` the
`hub-health` operation returns (the loop hook's own `now` only names the day).

**A missing grant stops the run before any job, and it is a final stop.** The
controller refuses a job for an executor the runner does not serve ("is not
pinned for this run") before the runner can name the key, and the unserved ids are
simply absent from the run's executor view. So the plugin's first decision checks
that view: the read ids always, the write ids with `apply: true`, and stops
naming `hubMaintenance.allowUnrestricted` (and `hubMaintenance.allowWrites` for
the write ids with apply on) in `runner.json`. The stop is **not retryable**
(`retryable: false`): a hub pins `runner.json` (its digest) when it accepts a
submission and refuses `hub resume` once the file changed (`pinned runtime
configuration changed`); no resume flag lifts that (`--update-executors` re-pins
executor code, not the runner config), so a retryable stop would promise a resume
that cannot succeed. A stopped submission stays `blocked` (non-terminal), so the
janitor never archives it. The remedy is to fix `runner.json`, run
`graphloom hub cancel <run id>` on the blocked run (the stop text carries the run's own id; the hub resolves a run id on every command) and **submit a new run**; for the daily housekeeping run use a
different key suffix (`loop:hub-housekeeping:day:<yyyy-mm-dd>:1` instead of
`:0`) for a same-day retry. A runner that describes no executors says nothing
about them, and the controller's own refusal then applies.

**Where the operator reads the result.** The run completes with the controller's
reason `complete` (the controller keys completion on that word), so the
graph's final decision carries the report's one-line headline in its stop
`blocker` and its own reason, prefixed `janitor report:`, for example `janitor report: report-only: would archive 5,
purge 2 and remove 3 container(s); 1 purge(s) blocked by the hub; findings:
docker-unavailable`. `graphloom inspect` prints it as the run's `blocker`. A
succeeded run's blocker is hidden in the hub's overview panel (nothing blocks
it), so the hub's activity panel ends with one line, `complete: <headline>`
(a generic line for any run that completed with a stop blocker other than
`none`). The `record` jobs' instructions state their counts. The full report is
the report record's data in the run's evidence (`hub logs --stream stdout` shows
the raw JSON). **Limitation:** a completed run has no summary field of its own
(the stop spec has `reason`, `blocker`, `evidenceRefs` and `retryable`, and a decision's reason is not
persisted), so the headline shares the stop's `blocker` field, which `graphloom inspect` prints as
`"blocker": "janitor report: ..."`. It is not an error: the run succeeded, and the marker
`janitor report:` says so. Core API was not extended for it.

## 4. Profile

`profiles/default.json` in the plugin (a task names one with `config:`; the
manifest's `taskConfig` is `"required"`):

```jsonc
{
  "name": "hub-janitor",                  // required, any non-empty string
  "apply": false,                         // report-only until the operator sets true
  "docker": { "minAgeHours": 24 },        // whole hours, 1 to 8760; counted from the container's creation
  "health": { "minFreeDiskGiB": 10 },     // a positive number; below it is a finding
  "limits": { "maxRemovalsPerRun": 50 },  // 1 to 50 (the executor's cap); a byte cap is refused: nothing enforces one
  "history": {                            // section 7; each age in whole days, 1 to 3650
    "archiveSucceededAfterDays": 14,
    "archiveCanceledAfterDays": 14,
    "archiveFailedAfterDays": 30,         // failed runs keep their evidence for triage longest
    "archiveRehearsalsAfterDays": 1,
    "archiveJanitorRunsAfterDays": 7,
    "purgeAfterDays": 90,                 // layer 2: an archived run's files, counted from archivedAt; 2 to 3650
    "maxArchivesPerRun": 500,             // 1 to 1000, in batches of 50; absent: 50
    "highWaterSubmissions": 2000,         // 1 to 10000; over it, succeeded runs are archived before their age (section 7); absent: never
    "maxPurgesPerRun": 500,               // 1 to 500, in batches of 20; absent: 20
    "purgePreviewLimit": 1000             // 1 to 1000, at least maxPurgesPerRun: most oldest-first purge candidates previewed (the hub's dry run) while looking for maxPurgesPerRun purgeable ones; absent: 200, or twice maxPurgesPerRun when that is more
  },
  "loop": {}                              // present, so the profile can be looped; it must be empty: the schedule is the loop file's `every: 1d`
}
```

Every key but `name` is optional and defaults to the value above (`apply`
defaults to false), except the four the shipped profile raises: without `maxArchivesPerRun`
a run archives at most 50, without `highWaterSubmissions` nothing before its age, without
`maxPurgesPerRun` it purges at most 20 and without `purgePreviewLimit` it previews at most 200, as before
0.3.0 and 0.4.0, so a profile written earlier keeps its behaviour. Unknown keys are refused, at the top level and in each
section, so a misspelling cannot leave a default in force. `history.purgeAfterDays`
must be greater than every archive age, so a run is never purged sooner than it
could have been archived. A profile the plugin refuses stops the run as an
incompatible task naming the first problem (`hub-janitor profile: ...`).

`loopCandidates({ profile, now })` returns one candidate per day: subject
`day:<yyyy-mm-dd>` from `now` (UTC), `taskArgs` empty. It refuses a profile with
no `loop` section or one the plugin would refuse, and a `now` that is not an
ISO UTC instant. Because the key is time-based, a failed or blocked day stays
reserved and the next day gets a fresh one; it is not rerun (loop design,
decision 4).

## 5. Safety

- **Ownership by label.** Docker objects are removed only if they carry the
  runner's `graphloom.run` label, are stopped, and the run id resolves to a
  terminal, drained run the hub knows (the executor checks the label, the state
  and the run again at the moment of removal). Unlabelled objects, `docker system prune`
  and `docker image prune -a` are never used.
- **Never remove evidence of an unfinished story.** Live, blocked, waiting,
  paused and **failed** runs keep their worktrees until archived and then
  purged on age; failed evidence is for the operator's triage, so a failed run is
  archived after 30 days and purged `purgeAfterDays` later, never sooner.
- **Caps** per run (`maxRemovalsPerRun`, `history.maxArchivesPerRun`,
  `history.maxPurgesPerRun`), enforced in the plan; a plan over a cap is cut and
  the report says "more remains". There is no byte cap: `limits.maxBytesPerRun`
  is refused by the profile validator, because nothing enforces it and a limit
  that only looks like protection misleads an operator.
- **Two keys to delete.** Removal needs `apply: true` in the profile *and* the
  runner config's `hubMaintenance.allowWrites` (with `allowUnrestricted`); either
  alone does nothing: without the grant the write jobs stop the run naming the
  key, and with `apply: false` the plan never reaches them.
- **Never itself.** The executors refuse to archive the janitor's own
  submission or remove a container of its own run, and the plan leaves out its
  own runs younger than `archiveJanitorRunsAfterDays`.
- **Never forced.** No executor accepts `force`; a purge the hub refuses (a
  worktree with uncommitted changes, extra commits, a live controller) is
  reported as refused, and the hub's dry run refuses it too, so the plan does
  not include it (section 7). An operator can force it deliberately with
  `graphloom hub purge <id> --force`; the janitor never does.
- **Idempotent and re-runnable.** Removal of an already-gone object is a success
  with a note. A run killed mid-Apply is reconciled by re-observing, not by
  retrying blindly, as the controller does.
- **No secrets.** It receives no credentials; reads only local state.

## 6. Decisions and open points

1. **Task repository (built, `none`; `optional` not built).** A graph is not
   bound to a repository, but `repoPath`, `pinnedHead` and `worktreePath` run
   through about twenty-five source files and are persisted in `state.json` and
   the hub's `scheduler.json`, so making them optional was rejected. Only the
   operator-facing rule was loosened (PR #375): the manifest declares
   `repository: "required" | "none"` (default `required`), and for `none` the
   controller makes a private repository with one fixed empty commit in the
   run's state directory and pins that, so downstream code sees an ordinary
   repository and the persisted formats did not change. `hub-janitor` declares
   `none`; its task names no `repo:`. Intake, the refusal messages, the hub's
   `repoPath`/`baseCommit` and `task new`/`loop evaluate` are specified in the
   [core design](design-typescript-core.md#2-task-and-operator-experience).
   **`optional` (a folder as the workspace) is not built**, and a manifest that
   declares it is refused. The design for it, for when a graph needs one: the
   task names `repo:` as any directory; a git repository behaves as today; a
   plain folder is snapshotted, copied into the run's state directory under the
   controller's own private repository and committed once, with explicit caps
   that refuse rather than truncate (file count, total bytes, symlinks never
   followed, nothing outside the folder), and the snapshot's digest pinned like
   `HEAD`. Mounting the live folder read-only is not proposed: it needs a new
   confinement scope, is not replayable and weakens the pinned-input rule. A
   graph that needs live host state uses an unrestricted executor like
   `graphloom.hub-maintenance`, granted by the operator.
2. **Run inventory source (built).** `run-inventory` reads the hub's read API
   (`GET /v1/submissions`, with `archived=true` for the archive index): the
   hub's whole list window (at most 10,000 rows) in one request, filtered and
   sorted oldest first locally, because the hub's `limit` keeps the newest rows
   and a cleanup needs the oldest. `windowComplete` says whether the hub
   returned every row it matched, and an incomplete window is a finding. It
   gives `runId`, scheduling state (`succeeded`, `failed`, `canceled` are
   terminal), launch and blocker, and archive entries with `archivedAt`,
   `purgedAt` and `stateDir`; it does not give a live submission's worktree
   path. Docker candidates are matched to runs by the `graphloom.run` label's
   run id. Archiving and purging go by submission id through the hub, so no
   path is needed and nothing scans files.
3. **Removing a worktree (resolved).** A run's worktree is a registered git
   worktree plus a branch in the task repository, not a plain directory, and
   `graphloom delete` refuses hub-managed runs. `hub purge` (#373, run hub §4.3)
   is the supported operation for a finished managed run once it is archived:
   it removes the worktree, branch, ownership record and state directory under
   the run's lock and refuses uncommitted changes or extra commits without
   `force`. The janitor archives first (layer 1), then purges after a longer
   age (layer 2). Nothing here reimplements deletion. A finished run's worktree
   therefore lives `archive age + purge age`, and a Triage-refused issue's run
   (loop design, open item 3) is cleaned the same way. For the janitor's own
   runs, which have a private repository in their state directory, the purge
   removes that directory too.
4. **Archived runs' artifacts (resolved).** `hub archive` keeps run artifacts by
   design, and `graphloom hub purge`
   ([run hub §4.3](design-run-hub.md#43-purging-an-archived-submissions-run-files))
   removes an archived run's state directory, worktree and branch (per
   submission, with a dry run). The janitor calls it through `hub-purge`
   rather than reimplementing it (section 7, layer 2), never passes `force`,
   and never removes `state.json` history from the archive index or an
   idempotency tombstone.
5. **Docker rootless vs rootful (open).** Rootful needs the `docker` group, which
   is root-equivalent; the executor's grant is then as strong as that. Prefer
   rootless.
6. **Confinement gap (narrowed, issue #378).** Bubblewrap-confined jobs have the
   Docker, hub and bus sockets masked by default, but other sockets stay reachable
   (section 2). The janitor does not depend on that being complete; it does mean the two-key grant protects the janitor's own
   executors, not the sockets they use.

## 7. Run history cleanup

What piles up in the hub: terminal submissions stay in the queue record until an
operator archives them (design-run-hub 4: "an explicit archive operation");
rehearsals, the janitor's own daily runs and every loop-started run add to it.
The queue record is bounded, and when it is full the hub refuses new submissions, so
unattended loops need this cleanup to keep running. How many it holds depends on their
size and on how many are live ([run hub §4.4](design-run-hub.md#44-how-many-submissions-the-hub-holds):
about 3,400 finished ones, or 716 live), which the hub itself reports
(`graphloom hub status`); the janitor counts submissions and compares them with the
profile's own mark, never with a limit it would have to guess. Three layers, by risk:

| Layer | What | Effect | When |
|---|---|---|---|
| 1. Archive | A terminal, drained submission older than its age in `history` | Moves its record out of the queue into the bounded archive index; **keeps** run artifacts (worktree, evidence, state) and the idempotency tombstone | v1, uses the hub's existing `archive` command |
| 2. Purge | An archived run's worktree, branch, evidence and state directory, `history.purgeAfterDays` (default 90) after it was archived | Frees disk; the hub marks the archive index entry `purgedAt` and keeps the idempotency tombstone | v1, uses the hub's existing `hub purge` (run hub §4.3); the hub's refusals stand, and the plan asks the hub's own dry run first (see below) |
| 3. Bounds | The archive index (5,000 entries, 8 MiB) and tombstones | The hub's own retention evicts the oldest index entries; a run whose entry went is still found by its tombstone and purged (see "How age, cap and index size relate") | Not the janitor's job |

**Never touched, by design.**
- **Tombstones.** An archived key stays reserved for the life of the hub store
  (design-run-hub 4), "no automatic retention policy makes an old submission
  eligible to run again". The loop's duplicate guard depends on it: the engine
  skips a key that is archived ("archived; not restarted"). Archiving does not
  free a key, so it cannot make a loop restart an old issue. A janitor feature
  that pruned tombstones would break the loop and is out of scope.
- Non-terminal submissions: `queued`, `starting`, `running`, `exiting`, `stopping`,
  `waiting`, `paused` and `blocked` (a blocker needs the operator).
- A submission whose launch has not drained.

**Per-state ages** (profile `history`): succeeded and canceled 14 days, **failed
30 days** (its evidence is what triage reads; the longest), rehearsal
submissions 1 day (they exist to be thrown away), the janitor's own **succeeded or
canceled** runs 7 days (a failed janitor run follows the failed rule, 30 days; a
run whose summary names no graph counts as "everything else"). Age is the
submission's `updatedAt` (live) or `archivedAt` (archived), which
`run-inventory` compares as instants; the terminal record's last update. Failed runs that an
operator has not looked at are the case to watch: 30 days is a default, and an
operator who wants failed runs kept longer raises it.

**A backlog, and the pace.** One run must archive at least what a day adds, or the queue
grows until the hub is full. With 160 to 235 submissions a day, 50 archives a run leave more
than a hundred behind every day; the shipped profile takes 500. `history.maxArchivesPerRun`
(1 to 1,000) is what one run archives, in `hub-archive` calls of at most 50 (the executor's own cap, unchanged),
oldest first across the categories. One inventory call lists what fits 16 KiB, about
75 entries, so Inspect pages: it reads the next page of the category whose unlisted runs could still be among
those the plan takes, the one furthest behind first (`notBefore` its newest entry, inclusive,
duplicates dropped), until none could, a category is listed whole, a page adds nothing
new or 30 pages are read. The `observations-complete` validator replays it. More runs
sharing one instant than a page holds end that category's paging for this run; the
listed ones are archived, so the next run sees the others.

**Over the high-water mark.** Ages alone cannot bound the queue when the volume grows:
235 submissions a day kept for 14 days are 3,290. When a profile sets
`history.highWaterSubmissions` and the hub's counts add up to more, the succeeded
inventory asks from one day old instead of the configured age, and after every run past its
age the plan takes succeeded ones before it, **oldest first, never younger than a day**, only
until the hub is back at the mark and within `maxArchivesPerRun`. Failed, canceled, rehearsal and
the janitor's own runs keep their ages, whatever the mark. The report has an
`over-high-water` finding with the counts, `planned.archiveEarly`, and the headline
says `archived 112 (102 early)`. An early archive keeps the run's files like any other, but
its purge counts from the archive time, so the files go up to that much earlier. The mark is a count, not a
share of the hub's room: the shipped 2,000 leaves room for about 290 live submissions.
While submissions of an older GraphLoom are live, the hub holds about 700
(run hub §4.4); a lower mark, 500 say, suits that time.

**How it runs.** Plan lists the candidates from `run-inventory`, called once per
category with its own cutoff (`before`), so each call returns only what the
graph can act on, oldest first. The recorded plan is compact (archive items
`{id, expectState, expectUpdatedAt}`, purge ids with one `purgeBefore`, container
ids; reasons are recomputed, not stored) so that 50 archives with one batch of each other kind (20
purges, 50 container removals, with 38-character submission ids and 64-hex
container ids) fit the plan's 11,500-byte bound, under the `record` executor's
12,000-byte input: the worst case measures about 11,100 to 11,300 bytes (the
previews' counts and the lookup note added about 190). A plan with more
archives than one record carries goes on in further `plan` records, each `{part, parts,
archive}`: six for 500 archives. More than 20 purges follow the archives in the same way (`purge` in
the parts that hold any). The `plan-recorded` validator checks every part, in order.
Removals, and purges of one batch, that alone cannot fit are cut round-robin, oldest first, with notes
written after the cut; an archive, or a purge of more than one batch, is never dropped for size. Containers are removal candidates only when the hub's lookup of
their run says it is over.

**Purges the hub refuses must not starve the rest.** The hub refuses a purge for
a worktree with uncommitted changes that are not a succeeded run's own, a branch with extra commits and a run a live controller owns,
and the janitor never forces. The hub's dry run (`hub-purge-preview`) makes the
same checks, so Inspect previews the purge candidates oldest first, in calls of
at most 20 ids, and the plan takes the first `maxPurgesPerRun` of them the hub says
it would purge. Refused ones at the front must not hide the clean ones behind
them, and dozens can pile up, so the graph **pages**: after each preview it decides the next
job from the evidence. It previews the next 20 candidates while fewer than
`maxPurgesPerRun` purgeable ones are found; when the candidates in hand are all
previewed and the hub listed more (a `run-inventory` call lists what fits 16 KiB,
about 75 entries), it reads the next page (from the newest candidate so
far on: `notBefore` its time and `afterId` its id, so entries sharing a time are neither lost nor repeated); it stops
when enough purgeable ones are found, the candidates run out, a page adds nothing
new, twenty pages are read, or `history.purgePreviewLimit` (at most
1,000) candidates have been previewed. The `observations-complete` validator
replays this state machine from the evidence, and `plan-recorded` recomputes the
plan including the paging. A candidate the hub refuses is not planned; the
report's `purgeBlocked` section lists them (the list is cut like the others, the
`total` is the count of all blocked) with the hub's reason, and says that an operator
who has looked can run `graphloom hub purge <id> --force` deliberately. A preview
that timed out, or a hub that did not answer, makes that candidate unknown: it is
not planned this run and not counted as blocked. A files-less entry (state
directory already gone) previews as `already-purged` and is planned, since the
purge only marks it. When the limit is reached with candidates left and fewer than
`maxPurgesPerRun` purgeable ones, the plan and the report (`purgeNotPreviewed`) say
"N purge candidates were not previewed; if blocked entries persist, review them with
`graphloom hub purge <id> --dry-run` and purge them deliberately with --force".
Time: previews cost about 3.5 s per 60 worktrees of 21 MB (measured), so 200 are
about 12 s and 1,000 about a minute; worktrees of 90 MiB took 0.8 s each, so 1,000 are about 13 minutes.

**Asking the refused ones last (0.4.0).** Paging past the refused runs is enough while there are dozens.
But the hub refuses a run whose worktree holds uncommitted changes, unless the run succeeded and the change is
still exactly its own ([run hub §4.3](design-run-hub.md#43-purging-an-archived-submissions-run-files)). Before it made that exception every review run was refused, some 45 a day,
since Fetch checks the pull request's head out over the pinned base and leaves it staged; canceled reviews, and runs somebody edited, still are. Such runs
fill any limit in time, and nothing behind them would be purged. So
the hub remembers that it refused a run's last purge or dry run, and why
([run hub §4.3](design-run-hub.md#43-purging-an-archived-submissions-run-files)), and Inspect asks
in two rounds: first the candidates not refused before, oldest first, then, with what is
left of the cap, the pages and the preview limit, the refused ones, oldest first, so a refusal
somebody has dealt with is noticed (`hub purge <id> --dry-run` makes the hub forget it at once). Refused runs
get only the previews nothing else needs. This holds for every profile; it changes the order of asking, never what may go:
that is still the age in the profile and the hub's answer at that moment. The report counts the
refused ones with the reason (`runFiles.refusedBefore`, `refusedReasons`), asked about again or not.

**How age, cap and index size relate.** Three figures decide whether purging keeps up. With `r`
runs a day, an archive age `A` and a purge age `P` in days:

- **The cap must be above `r`.** Below it the backlog grows by the difference every day, however short the ages are. The shipped
  500 is one day of the busiest hub measured (235) and as much again to catch up. At the old 20 a hub with 235 a day kept 215 more every day.
- **Disk: about `r x (A + P + 1)` runs are on the disk**, each with its run directory and its **worktree** (the added day is what
  a run waits, on average, for the two daily janitor runs). The worktree is a checkout of the task's repository, lies there and not under the hub, and
  usually takes the larger part. The hub refuses some purges, and those runs stay on top.
- **Index: `r x P` archived runs wait for their purge**, against an index of 5,000 entries. Beyond that the hub
  drops the entry of a run whose files are still there. That is allowed, and the run is still purged on time (below), but its graph, state and
  request can no longer be searched: `r x P` under 5,000 keeps every waiting run in the list.

Worked example: a hub that takes 160 to 235 runs a day. A run directory takes 15 MiB (without a Go build cache, which a succeeded run no
longer keeps). A worktree took 90 MiB for a pull request's upkeep, 181 MiB for a review and 400 to 450 MiB for an issue's fix (averages of a few sampled
runs of each kind), 110 MiB over all of them. That is 125 MiB a run, 20 to 29 GiB more every day, of which the worktrees are 17 to 25.

| Ages (succeeded + purge) | Runs on the disk | Disk | Waiting in the index | |
|---|---|---|---|---|
| 14 + 90 days, the shipped ages | 16,800 to 24,700 | 2.0 to 2.9 TiB | 14,400 to 21,200 | Neither the disk nor the index holds it |
| 7 + 14 days | 3,500 to 5,200 | 430 to 630 GiB | 2,200 to 3,300 | The index holds it; a large disk is needed |
| 2 + 5 days | 1,300 to 1,900 | 160 to 230 GiB | 800 to 1,200 | Fits 200 GiB at 160 a day, not at 235 |
| 2 + 3 days | 960 to 1,400 | 120 to 170 GiB | 480 to 700 | Fits 200 GiB |

So on such a hub the disk decides the ages, not the cap, and the profile for a volume with about 200 GiB free is:

```json
"history": {
  "archiveSucceededAfterDays": 2, "archiveCanceledAfterDays": 2, "archiveFailedAfterDays": 2,
  "archiveRehearsalsAfterDays": 1, "archiveJanitorRunsAfterDays": 2,
  "purgeAfterDays": 3,
  "maxArchivesPerRun": 500, "highWaterSubmissions": 2000,
  "maxPurgesPerRun": 500, "purgePreviewLimit": 1000
}
```

A failed run's evidence is then gone after five or six days, like any other's (`purgeAfterDays` must be above every archive age). At 160 a day
`purgeAfterDays: 5` with `archiveFailedAfterDays: 4` fits too.

**The refused runs come on top, and no age or cap frees them.** A succeeded review goes like any other run, but a canceled one, or a failed run with a change in its
worktree, stays until the operator purges it with `--force`. At 200 MiB each, ten a day are 2 GiB a day: read `refusedReasons` in the report now and then
(section 9, "Upgrading to 0.4.0").

With more disk, take the largest `A + P + 1` that fits `disk / (r x size of a run)`, less room for the refused ones. The
sizes to put in are in the report (`runFiles`). The shipped ages suit a hub of some 10 runs a day and are not changed: how long evidence is kept is the operator's decision.

**How long a large purge takes.** Measured with the real hub and executors in a temporary repository with 720 worktrees, 20 runs with a 90 MiB
worktree of 4,000 files and a 15 MiB run directory each: a call of 20 previews took 16 s and a call of 20 purges 14 s, so about 1.5 s a run. 300 purges take about 7 to 8 minutes and
500 about 13, in one hub slot. That was with the files in the disk cache; a cold disk is slower and was not measured. With `timeoutMs`
120000 a call of 20 may take 90 s, on average 4.5 s a purge. A purge the hub answers too late is `timedOut` (it may still have gone through) and ends the
call, the rest of which is `notAttempted`; the next day's run takes up both. At the default 30 seconds only some 22 s
are left for a call, too close, so set `timeoutMs`. 500 purges take about 75 jobs of the budget of 240.

**A run the index has dropped is still purged.** The index is history and bounded; the tombstone is what reserves the key,
and it stays. So the hub keeps the time of the archive in the tombstone too (some 40 bytes), and an archived run
is unpurged while its index entry says so or, without an entry, while its run directory exists. `run-inventory` lists such runs with state `unknown`,
`hub-purge` finds them there, and both judge them by the same cutoff. A tombstone written before the time was kept takes the time of the next later
one that is known, else the present: never earlier than the truth, so such a run is purged on time or later, never too early.
The other rule, keeping an entry while its files exist, was not chosen: the index would no longer be bounded (21,200 entries at the shipped ages above, over 20 MB
rewritten at every archive), and a run the hub refuses to purge would hold its entry for good.

**What the run files take.** Every report says it in one line, `runFiles.text`, for example `at least 5.1 GiB in the 310 of 951 run
directories measured in time, about 15.6 GiB in all; about 81.0 GiB in 890 worktrees (60 measured); 45 archived run(s) not
purged; the hub had refused to purge 12 before this run (12: its worktree has uncommitted changes)`, with the figures beside it. Reading every file of a thousand runs takes
over a minute, so `du` runs for at most 15 seconds over the run directories and 10 over up to 100 worktrees, picked by run id (random, so no age or
repository is favoured), and what it finished is scaled up and called "about". The worktrees lie in the tasks' repositories, at `<repository>/graphloom/<run id>`,
and are counted for the runs the hub still lists; when they cannot be counted in time the line says that they were not measured and come on top. The daemon measures nothing itself.

**Containers and purged runs.** The plan used to find a container's run in the
two inventories (live and archived), which drop purged runs and cut their lists
to the hub's window and 16 KiB, so a purged or newly archived run's container was
never removed. Inspect now calls `run-lookup` for the runs of the stopped
containers old enough to go (at most `2 x maxRemovalsPerRun` distinct runs, 50 per
call, oldest container first) and the plan removes a container only when its run
is `live-terminal-drained`, `archived` or `purged`. The plan's note counts the
containers by lookup state exactly (`container runs by hub lookup: 3
live-terminal-drained, 1 purged, 2 live-nonterminal, 1 unknown`) and the number
beyond the lookup cap. Apply calls
`hub-archive` for each planned id, at most `maxArchivesPerRun` per run; the
executor re-reads the submission's state immediately before and the hub refuses
anything not terminal and drained, so a plan made earlier cannot archive a run
that was resumed since. No command id is sent (the hub's archive route ignores
one): a retry is idempotent because archiving an archived id returns its
tombstone, which the executor reports `already`. Report-only first, as everything else here: with
`apply: false` the report lists what it would archive (ids; the oldest age per category).

**What the operator reads.** The report lists, per category, how many
submissions the hub matched, how many the inventory listed and how many were
eligible, and the age in days of the oldest (an age per item is not carried: the
record would not fit it); in report-only the ids it would
archive, purge and remove; the purges the hub refused (`purgeBlocked`, with its
reasons); the notes name what was skipped and why (containers
not stopped, younger than `docker.minAgeHours`, with an unreadable creation time,
and the runs counted by lookup state) and what a cap cut ("more
remains", the rest waits for a later run); and the `queue` figures: submissions
retained, the profile's high-water mark, and the count afterwards. A submission that
is not terminal, not drained or too young is never a candidate.

**Cost to remember.** Each janitor run is itself a hub submission, so it adds a
record daily and archives its own predecessors after 7 days.

## 8. Verification

What exists, and where:

- Plan: table-driven pure tests (age, label, run state, caps, per-state ages,
  rehearsal and janitor-run ages, drained or not) and a fuzz of the plan, with no
  Docker (`examples/plugins/hub-janitor/test`).
- Executors: `executors/hub-maintenance/src/executors.test.ts` and
  `writes.test.ts` against a fake hub (a model that keeps state and answers as
  the real one) and a fake `docker`: every refusal (no label, live or
  undrained run, unknown run, running container, the janitor's own run), the
  re-verification at the moment of the write, retry safety, timeouts and
  `unknown` outcomes, the caps and the 16 KiB bound; `run-lookup` against the same
  fake hub and its agreement with `docker-remove`; the hub's dry run (preview) refusing a
  dirty worktree as the real hub does (`apps/graphloom/test/hub-purge.test.ts`).
- Graph: a scripted driver for each phase of the node, report-only versus apply, findings not
  stopping the run, the missing-grant stop (also through the real controller, with a
  runner whose executor view lacks the ids), the headline of the finished run
  (through the real controller and the hub's own activity projection), and positive and negative
  qualification cases for every validator.
- Plugin against the real executors: `apps/graphloom/test/hub-janitor-integration.test.ts`
  runs the plugin's decisions through the real executors on the fake hub and
  fake `docker`, so the two agree on every field.
- CLI: `hub-janitor.test.ts` (task directory, profile, `loop evaluate`, the
  refusals) and the rehearsal scenarios (`hub-janitor-rehearsal.test.ts`).
- Shipped rehearsal: `hub submit --rehearsal` through a temporary hub on the
  stand-ins, in the shipped-graph hub-rehearsal suite
  (`apps/graphloom/test/hub-rehearsal-shipped.*.test.ts`), whose recorded verdict
  equals the direct one and is `ready`.
- Loop engine: it treats an archived key as reserved (`packages/loop`).

Not covered by an automated test: removal against a live Docker daemon and a
live hub (an end-to-end run is reported separately), and a scheduled daily run.

## 9. Operating the janitor

### Grant

The janitor needs the runner config the hub's launches read (the hub's
`runnerConfig`, default `~/.config/graphloom/runner.json`):

```json
{ "hubMaintenance": { "allowUnrestricted": true, "allowWrites": true, "timeoutMs": 120000 } }
```

`allowUnrestricted` runs the package outside the executor sandbox, with the
user's full permissions on the host: it can talk to the host's Docker and to the
hub's socket, which is what the janitor is for. It serves the read ids, enough
for `apply: false`. `allowWrites` additionally serves `hub-archive`, `hub-purge`
and `docker-remove`, and needs `allowUnrestricted`. Granting only the first key
is the safe way to start: the janitor reports and cannot change anything, and an
`apply: true` profile then stops the run naming `hubMaintenance.allowWrites`.
`timeoutMs` bounds each job; the default of 30 seconds is too short for a batch
of 20 purges, so 120000 is recommended.

**A missing key cannot be mended by a resume.** Without the grant the run stops,
before any job, naming the key in `runner.json`. A hub pins `runner.json` (its
digest) when it accepts a submission and refuses `hub resume` after the file
changes (`pinned runtime configuration changed`), and no resume flag lifts that.
So: fix `runner.json`, cancel the blocked submission (`graphloom hub cancel
<run id>`, the id the stop text names: it stays `blocked`, so the janitor never archives it), and **submit a
new run**. The daily key is `loop:hub-housekeeping:day:<yyyy-mm-dd>:0`; for a same-day
retry submit with a different key suffix such as `:1`.

### A task and a profile

A janitor task names no `repo:`. A directory such as `~/graphloom-janitor`:

```text
graphloom-janitor/
  task.yaml
  profile.json
  plugins/hub-janitor -> $(graphloom version --root)/examples/plugins/hub-janitor
```

```yaml
graph: hub-janitor
config: profile.json
request: "Hub housekeeping: report what is stale."
```

```json
{
  "name": "hub-janitor",
  "apply": false,
  "loop": {}
}
```

Every other profile key has the default of section 4, and a profile may copy the
plugin's `profiles/default.json` and edit it. `graphloom check task.yaml` checks
the task; `graphloom hub submit task.yaml --key <key>` queues it. The submission
records the task's directory as its repository and the constant private
repository commit ([core design §2](design-typescript-core.md#2-task-and-operator-experience));
a standalone `graphloom run` of it needs `--state-root <dir>`, and then the
hub socket and state variables are unset, so every operation reports a finding.

### First run

1. Grant only `allowUnrestricted`, submit the task with `apply: false`.
2. Read the report. The run's last decision carries the report's headline
   (`janitor report: report-only: would archive N, purge M and remove K container(s); B
   purge(s) blocked by the hub; findings: <codes>`): `graphloom inspect <run>`
   prints it as the `blocker`, and `graphloom hub inspect <submission> --panel
   activity` ends with a `run-complete` line (`complete: janitor report: ...`). The full report is the
   evidence of the housekeeping node's report `record` job (label `report`), kept in the run's
   state under the hub's runs directory (`<hub directory>/runs/<runId>`:
   `state.json`, and `evidence/` for large parts); `hub inspect <submission>`
   lists the job and its evidence references, and `hub logs --stream stdout`
   shows the raw JSON. The report names ids and the oldest age per category, not
   an age per item.
3. Check the findings (Docker down, low disk, a hub window that hides older
   runs), the candidate counts per category and the ids it would archive,
   purge and remove. Use `hub list --state succeeded --until 14d` and `hub
   inspect` on a few of them to confirm they are what you expect.
4. Then add `allowWrites`, set `"apply": true` and submit again (a new key). The
   next report says what was archived, purged and removed, and what was
   refused or has an unknown outcome. Raise or lower `history` ages and caps in
   the profile as you see fit; a first apply is bounded by the caps (`maxArchivesPerRun`,
   `maxPurgesPerRun`, 50 removals per run), and the rest waits for the next day.

### Daily: the hub loop

The hub starts the janitor itself, from the loop definition the plugin ships,
`examples/plugins/hub-janitor/loops/hub-housekeeping.json` (every `1d`, graph `hub-janitor`,
profile `default`, sink `hub`, at most one start per tick, one live run and one start per
day, request `Hub housekeeping for {key}.`; its task names the profile as its config and
needs no grants of its own: the runner config's `hubMaintenance` grant above is what the
run needs). Its run key is `loop:hub-housekeeping:day:<yyyy-mm-dd>:0`. A day with a run of
that key is never started again, so a restart, a second tick or a catch-up cannot run a day
twice, and a failed day stays reserved (the loop's rule; use `:1` by hand for a retry).

A definition is captured from the directory that holds `plugins/<graph>` (the hub's `--out`
directory: `loop add` reads the bundle at `<definition dir>/plugins/hub-janitor` and the
profile from the dir's `profiles/` or the bundle's), so copy the file next to the bundle:

```sh
cp <install>/examples/plugins/hub-janitor/loops/hub-housekeeping.json ~/graphloom-janitor/
graphloom loop add ~/graphloom-janitor/hub-housekeeping.json   # captures definition, profile and bundle
graphloom loop enable hub-housekeeping --dry-run               # ticks daily, decides, starts nothing
graphloom loop decisions hub-housekeeping                      # the day's decision: start day:<date>
graphloom loop enable hub-housekeeping                         # live: submits the run
```

`graphloom loop enable hub-housekeeping --rehearsal` instead submits rehearsals under their
own key scope (no Docker, no write), to see the schedule work first. The loop is report-only
because the profile is (`apply: false`); edit the profile and add the loop again with
`--replace` to change it (a replace sends the loop back to disabled).

**Migrating off the systemd timer.** (1) `loop add`. (2) `loop enable --dry-run` and read
`loop decisions` for a day or run `loop tick --dry-run`. (3) `loop enable`. (4) Once a day's
run exists under the loop's key, `systemctl --user disable --now graphloom-hub-janitor.timer`
and remove the two units. Until step 4 both may submit the same day, and the day is skipped
by whichever submits second: the key is the same but the task is not, so the hub refuses
the timer's later submit as an idempotency key conflict (the unit fails once, harmlessly), and
the loop's later tick sees the key, skips it (`live: already queued`) and starts nothing.
One run per day either way. `loop disable hub-housekeeping` (or `loop disable --all`)
stops the loop at once; a hub restart resumes an enabled loop and ticks once if it is overdue.

The retired timer, kept for a hub without the loop (a hub older than the loop scheduler):

`~/.config/systemd/user/graphloom-hub-janitor.service`:

```ini
[Unit]
Description=GraphLoom hub janitor: submit today's housekeeping run
After=graphloom-hub.service

[Service]
Type=oneshot
WorkingDirectory=%h/graphloom-janitor
ExecStart=/bin/sh -c 'exec %h/.local/bin/graphloom hub submit task.yaml --key "loop:hub-housekeeping:day:$$(date -u +%%F):0"'
```

`~/.config/systemd/user/graphloom-hub-janitor.timer`:

```ini
[Unit]
Description=Submit the GraphLoom hub janitor once a day

[Timer]
OnCalendar=*-*-* 03:00:00
Persistent=true
RandomizedDelaySec=10min

[Install]
WantedBy=timers.target
```

Enable with `systemctl --user daemon-reload && systemctl --user enable --now
graphloom-hub-janitor.timer`. In a unit file `%%` is a literal `%` and `$$` a
literal `$`, so the shell sees `date -u +%F` and `$(...)`. The service needs the
hub's socket: the default (`$XDG_RUNTIME_DIR/graphloom/hub.sock`) is right for a
user timer, and a `socket` set in `hub.json` needs `--socket <path>` on the
command. The timer only submits; the hub runs the janitor in one of its slots,
behind whatever else is running. The hub is the operator's service, and the timer
does not start it: a submit while it is down fails and the next day tries again.

**Upgrading to 0.3.0.** An existing profile keeps its behaviour: at most the archives it
names, or 50. To clear a backlog, set `history.maxArchivesPerRun` (500) and, if wanted,
`history.highWaterSubmissions` (2000) in the profile, install the plugin version, then `graphloom loop
add <file> --replace` and `loop enable` (a definition captures its profile and bundle). A
profile that sets `maxArchivesPerRun: 50` itself, as the shipped one did, stays at 50
until it is edited.

**Upgrading to 0.4.0.** Install the GraphLoom that ships it and restart the hub on it first: the plugin asks the
executors for things older ones refuse. (New executors on a hub that was not restarted work, without the dropped runs.) An existing
profile keeps its ages and caps: at most the purges it names or 20 a run. What changes for it is that runs the hub refused before are asked about last. To clear a backlog:

1. Set `history.maxPurgesPerRun` (500) and `history.purgePreviewLimit` (1000), and choose the ages with the formula in
   [section 7](#7-run-history-cleanup). A shorter `purgeAfterDays` deletes files sooner, for good: a run with `apply: false` lists what would go first.
2. `graphloom loop add <file> --replace` and `loop enable`.
3. Look at the refused ones (`purgeBlocked`). The hub lets a succeeded run's own uncommitted change go, a review's for one, and the janitor asks again about
   runs refused before, so earlier ones follow by themselves. Those canceled or stopped with changes stay, since the janitor never forces: `graphloom hub purge --archived --state canceled --graph pr-review --before 30d --dry-run --force`
   shows what would go, the same without `--dry-run` removes it.

### What it never touches

- Docker images, volumes, networks and any container without the `graphloom.run`
  label; `docker system prune` and `docker image prune -a` are never used; a
  container that is not stopped; one whose run the hub's lookup does not say is
  over (terminal and drained, archived or purged).
- A submission that is queued, starting, running, exiting, stopping, waiting, paused or
  blocked, or whose launch has not drained, and its own run.
- A succeeded run younger than a day, whatever the high-water mark.
- A failed run before `archiveFailedAfterDays`, and any archived run before
  `purgeAfterDays` after it was archived.
- Idempotency tombstones and the archive index (an archived key stays reserved,
  so archiving cannot make a loop restart an old issue), and `state.json`
  history.
- A worktree with uncommitted changes that are not a succeeded run's own, or a branch with extra commits: the hub
  refuses the purge (and its dry run, which the plan asks first) and the janitor
  never forces it; the report's `purgeBlocked` names it, and an operator who has
  looked can run `graphloom hub purge <id> --force` deliberately.
- Installed versions (`self prune` is manual), logs, and anything outside the
  hub's own directories.

### Known gaps

- Removal has been verified against a fake hub and fake `docker`, and by a
  separate end-to-end run reported elsewhere; it has not had a long unattended
  history on a live Docker daemon. Start report-only.
- Bubblewrap-confined jobs have the Docker, hub and session-bus sockets masked
  by default (issue #378), but not every socket (section 2 lists the rest).
  The janitor does not rely on the mask being complete, but the grant's safety is the
  executors' narrowness, not the sockets' privacy.
- The loop is new: it has had rehearsal and a temporary-hub test, not a long unattended history on a live hub; keep the first weeks report-only.
- A `loop` file for the janitor, the manifest `loop` key's generation from
  `describe()`, and sandbox memory limits for the hook are open in the loop
  design ([section 15](design-loop.md#15-open-items)).
- `versions-prune` is not built, and `repository: "optional"` is refused.
