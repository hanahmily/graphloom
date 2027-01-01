# GraphLoom loop (research and proposal)

Status: research draft, partly implemented. Implemented: the SDK's
`validateLoopReply`, the `packages/loop` skeleton (definition, pure engine,
durable store), the evaluator core, the runner-backed read host, the
plugin-host `loopCandidates` callback and `graphloom loop evaluate` with its
confined hook, and the first loop's graph, the [hub janitor](design-hub-janitor.md)
(plugin `hub-janitor`, executors `graphloom.hub-maintenance`, repository mode
`none`), and the hub-hosted timer (all five slices) ([section 15](#15-open-items)
item 1): `graphloom loop add|list|status|rm|enable|disable|tick|decisions|unpark`, which
capture a definition in the hub, evaluate it in a contained child on request, and
(for a loop enabled live) submit its starts to the hub
([section 6.1](#61-storage-capture-routes-and-the-tick-path-slices-1-to-4)),
tick enabled loops on a schedule, disable them all with one switch and run them in
rehearsal mode. The janitor runs as a loop on the hub (the shipped
`hub-housekeeping` definition, which replaces the operator's systemd timer, see the janitor design's
[operating section](design-hub-janitor.md#9-operating-the-janitor)). Not built: the issue-fix hook. It extends the
[run hub](design-run-hub.md) and [`task new`](design-typescript-core.md#16-preparing-a-task-graphloom-task-new)
without changing graph topology, acceptance or supervisor authority. Companions:
[hub janitor](design-hub-janitor.md) (the first loop, implemented) and the
[issue-fix "Looping" section](design-issue-fix-graph.md#looping-designed-not-implemented) (a draft).
Prior-art notes are from memory, not re-verified. Open items are collected in
[section 15](#15-open-items).

## 1. Problem

An operator wants "keep running graph G on every work item that matches rule R":
for example issue-fix on the BanyanDB issues assigned to `hanahmily`. Today a
human runs `task new` then `hub submit` per item. A loop automates that, and the
hard part is not the timer. It is **triage**: decide, per candidate, whether a run
should start at all.

## 2. Terms

- **Candidate**: one work item a bundle lists for a loop, with a stable **subject
  key** the bundle chooses (`github:apache/skywalking-banyandb#1234`, or
  `day:2026-11-26` for housekeeping). The loop treats it as an opaque string.
- **Tick**: one pass of a loop: ask the bundle for candidates, apply the loop's
  own checks, submit the survivors.
- **Loop checks**: decisions made from runs and counts only (live run for this
  key, limits, preflight). Output `start | skip(reason)`.
- **Graph triage**: decisions that need the forge, made by the graph's own first
  step in a run (section 5).

## 3. Requirements

Who owns each is in section 5.

1. **Selection** by operator rule (assignee, labels, state, age): the graph's
   profile, listed by the bundle. Not the loop.
2. **No duplicate run**: no start while a non-terminal run exists for the key;
   a terminal run keeps the key reserved (sections 7 and 13).
3. **No start when the work is already delivered or in flight** (an issue with a
   PR, or closed): the graph's Triage step, not the loop.
4. **Capacity**: respect hub `maxConcurrentRuns`, plus a loop-level live cap and
   a per-tick start cap.
5. **Failure policy**: the loop never reruns a failed or blocked run; the graph
   owns its own retry. The key stays reserved until the operator acts.
6. **Explainable**: every loop skip records a one-line reason and evidence; a
   graph refusal is the run's own result. Operators read both with
   `loop status`.
7. **Crash-safe and idempotent**: a tick that dies halfway repeats without
   starting a second run.

The controller-plugin boundary applies: the hub, SDK, CLI and loop must not
learn what an "issue" or "assignee" is. Whatever knows GitHub vocabulary lives in
the bundle and its profile.

## 4. Where the loop lives: modes

| # | Mode | Description | Verdict |
|---|---|---|---|
| A | Hub component | Loop definitions are stored by the hub, one directory per loop, `<hub dir>/loops/<name>/` (not in `scheduler.json`, whose validator and capacity rules count submissions only; section 6.1); the daemon ticks them and submits internally | Gets durable state, one serialized writer, the existing idempotency keys and concurrency for free. Not usable without a daemon |
| B | Standalone executable | `graphloom loop run ./loop.yaml` polls, triages, and starts `graphloom run` directly, with its own state file | Works anywhere, but needs its own lock, state, capacity accounting and duplicate guard, and it bypasses the hub limit |
| C | Standalone core, hub as a sink | One loop engine library with a pluggable **sink**: `hub` (submit) or `direct` (spawn `graphloom run`). Run as `graphloom loop tick/run` externally, or hosted by the hub | Both of your ideas, one implementation |
| D | External scheduler drives one-shot ticks | systemd timer or cron runs `graphloom loop tick` and exits; no long-lived loop process | Simplest operationally; state lives in the loop's file, the timer lives in the OS |
| E | Event-driven (webhook) | GitHub webhook calls the loop on `issues.assigned`, so polling is unnecessary | Needs network exposure; the hub is a Unix socket only. Treat as a later *source* kind, not a loop mode |
| F | The loop is itself a graph | A "dispatcher" graph whose run lists candidates and submits child runs | Contradicts "no run starting another" in `AGENTS.md`, and a run is not a good long-lived daemon. Rejected |
| G | Plugin-owned loop | Each graph plugin declares its own source and triage as data | Right for the vocabulary (see 5), not for scheduling |

### Recommendation: C; first release is hub-hosted, the engine is a shared library

The hub already has the durable queue, concurrency limit, idempotent keys,
crash recovery, retention and archive search, so the hub-hosted loop is the
only first-release host; `direct` below is later work, kept as a seam. Ticks are level-triggered, like a
Kubernetes reconcile loop, not event-driven.

The engine is a pure function plus a small durable store:

```text
tick(loop, now, source, runs, store) -> decisions[]   // pure given inputs
apply(decisions, sink)                               // the only side effect
```

- **Core** (`packages/loop`, new): definition schema, tick, triage pipeline,
  store (`loops/<name>/state.json`, kernel lock, write-temp-fsync-rename as in
  the hub), decision log. No GitHub or graph vocabulary.
- **Sink `hub`**: `hub submit` with key `loop:<name>:<subjectKey>:<generation>`.
  The hub's existing idempotency makes a repeated tick harmless. Hub hosts the
  timer (mode A) so `hub serve` ticks enabled loops; `graphloom loop` talks to the
  hub socket for add/list/status/rm (built) and enable/disable/tick/decisions/unpark (built).
- **Sink `direct`** (later, not in the first release): spawns `graphloom run` detached with the same key recorded
  in the loop store, for machines with no hub. It needs the loop's own duplicate
  guard (the run directory for that key exists, so refuse). This keeps B/D usable
  without drifting from the hub's semantics.
- **One-shot**: `graphloom loop tick ./loop.yaml [--dry-run]` runs a single tick
  and prints decisions. `--dry-run` is the first thing an operator uses to
  check a rule, and it is the main test seam.

Why not only A: a pure engine is easier to test and can be reused by a later
standalone host. Why not only B: it duplicates the hub's queue, limit and restart
guarantees.

## 5. Where triage lives

The loop owns only what it can decide from runs and counts. Everything that
needs the forge belongs to the graph and its profile.

| Question | Owner | Where |
|---|---|---|
| Is it mine (assignee, labels, repo)? | issue-fix | Its profile's `loop` section; the loop does not read it |
| Does it already have an open PR or pushed branch? | issue-fix | A step in the graph (see below); the loop does not check |
| Is it actionable, small, well specified? | issue-fix | A step in the graph |
| Is a run for this key already live, or blocked/failed/canceled? | loop | Run ledger, hub submission state |
| Capacity, per-tick starts, preflight | loop | `limits` |

**The open-PR check is a graph step, not a loop gate.** Consequence to accept
knowingly: an item the graph will refuse still costs a hub submission, a run
record and a slot while the step runs. The step needs no model, but the run is initialised first, which creates a
worktree and a branch in the task repository, so a refused issue leaves one
worktree behind until the janitor archives and purges its run (janitor design,
open point 3). The key stays reserved, so it is one per issue, not
one per tick. The cost is otherwise small, and it means one implementation of "is
this delivered" that also protects a hand-started `graphloom run`. The loop
must then treat the refusal as a terminal, successful no-op: the key stays
reserved, so the next tick returns the same submission and does not start
another. The item becomes eligible again only when an explicit generation bump
says so (section 7), for example the PR was closed unmerged and the operator
unparks it.

### The plugin contract (keeps the boundary)

The loop needs a list of candidate keys from somewhere, and listing needs forge
vocabulary, so it is a bundle hook, a sibling of `prepareTask`:
`loopCandidates({ profile, now }) -> { candidates: [{ key, taskArgs }] }`; the
hook is pure, so `now` is an input (housekeeping needs it for its daily key).
It lists by the profile's `loop` section only (assignee, labels, state, and
issue-fix's optional selection rules: blocked issues, umbrella issues,
milestones in order) and does not judge delivery; that stays in the graph step.
A subject the section's rules hold back is returned as `skipped` with its
reason, so `loop decisions` shows why it waits (section 14.2). The hook reads nothing and has no network like `prepareTask`, so listing GitHub
issues needs a request and response protocol: the CLI performs the reads the
hook requests, with the runner config's read token, and hands the results back.
The protocol is section 14. The loop never sees the word
"issue". An optional `observedState` digest (issue `updatedAt`, comment count)
is reserved in the shape for later; v1 does not use it (section 7).

## 6. Definition file

There is no separate `selector`. A loop definition refers to a **graph
profile**, and the graph's profile schema, already validated by the bundle,
gains an optional `loop` section that holds the discovery fields.

```yaml
# loops/banyandb-issues.yaml        (generic; owned by packages/loop)
name: banyandb-issues
every: 15m                      # between 1m and 24d (the timer limit); shorter is refused
graph: issue-fix
profile: banyandb               # the issue-fix profile, as for `task new`
sink: hub                       # first release: hub only
limits:
  maxStartsPerTick: 1
  maxLiveRuns: 2
  maxStartsPerDay: 5            # optional: omit it for no daily cap (section 8)
  maxLivePerGroup: 1            # optional: live runs of one candidate group (section 14.2); omit it for no group limit
version: ">=0.17 <0.18"          # optional guard on the bundle (parsed, not checked yet; section 11)
task:                           # how a tick builds a submission's task
  request: "Fix {key} ({args})"  # 1 to 2000 characters; one line; {key} and {args} only
  grants: { sourceRepair: true } # optional: sourceRepair, validatorSubstitution
  toolchains: { go: "1.27.4", node: "24.22.3" } # optional: exact versions (or "from:go.mod"), as a task file's toolchains block
  baseSource: local              # optional: remote (the default: fetched at each start) or local (the clone's HEAD)
retick: { on: [merged], after: 1m }  # optional: tick again soon after a run ends `merged` (section 6.2)
hold: loop | subject              # optional, default loop: what a blocked run does (section 8.1)
```

`loop add` reads the definition as JSON in this release (the YAML above shows the
fields; there is no YAML parser yet), at most 64 KiB, and refuses an unknown
property anywhere in it.

The graph is found through `<loop dir>/plugins/issue-fix` (section 11), where the
loop dir is the directory of the definition file.

**`task`** is how a tick turns a candidate into a submission's task. `request`
is the task's request text, written on one line: no control character (a
newline or tab included) is allowed. `{key}` is replaced by the candidate's
subject key and `{args}` by its `taskArgs` joined with spaces; `{{` and `}}` are
a literal `{` and `}`; any other brace, nested or unbalanced, is refused when
the definition is read, naming its position. `expandTaskRequest` in
`packages/loop` expands a template in one left-to-right pass: substituted text is
inserted literally and never scanned again, a key or argument with a control
character throws (the tick records that candidate as blocked), and an expansion
over 4000 characters is refused. `grants` are the grants
the task carries (`sourceRepair`, `validatorSubstitution`). A graph's
`prepareTask` is not the route: `task new` refuses a graph that needs no
repository, issue-fix has no `prepareTask`, and a task plan cannot set grants.
The tick builds the task from it.

`toolchains` (optional) names the toolchains every task of the loop declares, a
map of name to exact version (`go: "1.27.4"`), the shape a task file's
`toolchains:` block has once parsed ([per-run toolchains](design-toolchains.md)).
It is validated with the task file's own name and version rules (a lower-case
name; an exact version, so no range and no path; a string; the two regular
expressions are shared in effect and a test keeps them equal) and, for the
loop only, at least one and at most eight entries. The hub process resolves them
against the operator's toolchains config (`~/.config/graphloom/toolchains.json`,
or the file `GRAPHLOOM_TOOLCHAINS_CONFIG` names, in the hub service's
environment, not the shell's) the way `graphloom check` does, at `loop
add`, at `loop enable` (any mode) and at every tick, dry runs included: a version
the config does not map is refused (add, enable) or blocks the tick, with the
mapped versions listed, before the evaluator runs and with nothing submitted. The
resolved directories are not stored; each run pins them at its own intake, as for
a hand-written task. `graphloom loop evaluate` takes a graph and a profile, not
a definition, so it has no task block to resolve. A value may instead be
`from:<file>` (`go: "from:go.mod"`), the repository file that holds the version
([per-run toolchains §2.1](design-toolchains.md#21-a-version-the-repository-names-fromfile)):
it names no version until a run's base is known, so the hub process checks only its
shape; the live tick's preflight reads it at the remote's default branch and each
run at its own base at intake. The declaration, not a resolved version, is what
the capture records and a `--replace` compares, so a repository that bumps its Go
needs no `loop add --replace`.

**Safety requirement for the tick that does.** `taskArgs` are bundle-controlled
text, and intake's `parseTaskYaml` is line-based with the last value winning, so
a request that reached `task.yaml` by string concatenation could write fields
(`grants:`, `repo:`). The request must therefore reach the task only through
`composeLoopTask` (`apps/graphloom/src/hub-loops.ts`), which writes it through
`composeTask` (quoted, or a block scalar), parses the text again, and refuses
unless the task has exactly the expected fields (graph, the repository link when
the graph needs one, the config, the grants, the toolchains, the request), the
toolchains equal the definition's and the parsed request equals the expanded
string. A candidate's `taskArgs` reach only the request, so they can never write
or alter the toolchains block. The tick never
builds a task any other way.

```jsonc
// profiles/banyandb.json          (owned by issue-fix; documented in its design)
{
  "project": "apache/skywalking-banyandb",
  "issues": { "owner": "apache", "repo": "skywalking-banyandb", "context": [ ... ] },
  "loop": {                       // optional; absent means the profile cannot be looped
    "assignee": "hanahmily",
    "labels": { "none": ["wontfix", "needs-design"] }
  }
}
```

The issue repository is not repeated: it is the profile's existing `issues`
field, and `loopCandidates` reads it from there. The loop validates nothing
inside the profile; it asks the bundle (already done by `check`) and refuses
`loop add` with "profile `<p>` has no `loop` section" when the bundle says the
profile cannot be looped.

| Field | Owner |
|---|---|
| `name`, `every`, `graph`, `profile`, `sink`, `limits.*`, `retick`, `hold`; optional `repo` override | loop |
| `issues.*`, `loop.*` (assignee, labels, state), PR check | issue-fix profile and graph |

**A loop is not bound to a repository**, because a graph is not (the janitor
needs none: the bundle's manifest declares `repository: "required" |
"none"`, built; `"optional"` (a plain folder snapshotted at intake) is refused
until a graph needs it, see the
[janitor design](design-hub-janitor.md#6-decisions-and-open-points)). For a graph that needs one, the local checkout is not in
the profile: a profile names the GitHub
`project`, which is shared and checked in; a local path differs per machine. The
loop resolves the task repository in this order, the first source that exists
being the only one tried (a source that is named but invalid is refused, never
passed over for the next):

1. the loop file's optional `repo`, absolute or relative to the loop file's
   directory;
2. the runner config's per-machine `repositories` map (project slug to absolute
   path, `~/` allowed), keyed by the profile's **top-level `project` string**.
   The rule is generic on purpose: the hub reads one conventional key of the
   profile JSON and knows nothing else about it; a profile without a string
   `project` has no key and skips this step. The runner config is read again at
   every tick (the hub's own run environment);
3. the loop file's directory, only when it is itself a git repository's top
   level (not merely inside one), as `task new --repo .` does; inside an
   enclosing repository it is refused ("the loop directory is inside repository
   X but is not its top level").

> **Hazard: editing the runner config.** Adding or changing a `repositories`
> entry edits the runner config file, whose digest every hub submission pins
> (`hub-input.ts`). Any edit therefore makes every unfinished run unresumable
> (`pinned runtime configuration changed`). This is true of every runner-config
> edit, not only this map. Edit it when no run is unfinished, or cancel the
> unfinished runs and resubmit after; keep the map entries of looped projects
> stable, and add them before the loop's first run.

**Known deviation and open item.** The profile key `project` that looks up
`repositories` is a conventional key read by the host: the one place the CLI
interprets a profile field. The plugin-owned alternative is a manifest-declared
key; it is not built.

Protected directories: besides the hub's state directory, a repository inside the
runtime GraphLoom runs from (an installed version's directory, or a git checkout)
is refused. The socket's directory is not added (it may be a shared one such as
`/tmp`), and a runtime root that is neither an install nor a checkout, or is a
shared root such as `/usr`, is not derived. A hub run from a clone therefore
cannot loop that same clone.

`loop add` refuses when none resolves, naming what it tried. Every candidate is
checked as intake checks a repository (the directory exists, is inside a git
repository, which has a commit) and the git top level's real path is taken; one
inside the hub's own directory is refused. The resolved path and its source are
recorded in `definition.json` (`repository`), shown by `loop status`, and a
`loop add --replace` that moves it sends an enabled loop back to disabled like any
other widening. At every tick (dry runs and rehearsals included) the resolution is
repeated before the evaluator runs: a tick whose path or source differs from the
record is `blocked: repository changed since add ...`, and one that no longer
resolves is `blocked: repository: ...`; the hub never follows a change silently,
and the operator accepts it with `loop add --replace`.

The task of a repository graph has a `repo: repo` line naming a symbolic link
`repo` in its task directory (intake takes `repo:` relative to the task, as `task
new` links it) to the recorded path, and no `base:`. `captureHubInput` then
fetches the repository's remote and pins its default branch's current head, as
for any hub submission ([run hub §3.5](design-run-hub.md#35-where-a-run-starts-the-remotes-default-branch)),
so a start never works on the clone's stale local branch; a fetch that fails
blocks that start, naming the remote and git's error. The definition's
`task.baseSource: "local"` writes `baseSource: local` into each task, which keeps
the clone's checked-out `HEAD` instead (a loop in rehearsal mode starts there by
default). `captureHubInput` reads the task like a hand-submitted one, the
captured `repoPath` must equal the recorded one, and the run gets its worktree and
branch per run as any hub submission does; two runs of one loop on the same
repository use separate worktrees, and `maxLiveRuns` still caps them. The preflight
(the `hub doctor --task` equivalent) runs against the first start's composed task,
with its repository. `repo:` is written only by `composeLoopTask`, never from a
request.

`loop` commands: `loop add|list|status|rm|enable|disable|tick [--dry-run]|decisions|unpark|release`
(section 6.1; `release` lifts a hold, section 8.1). `loop status` prints the
capture and, per subject, its latest decision and reason.
It also names the loop's blocked submissions that stopped final on a plugin defect (a line `plugin defect: <submission>…`, from the hub's `pluginDefects(prefix)`), the same runs `submission.plugin-defect` raised in the inbox ([run hub §8.1](design-run-hub.md)).

A manifest that declares `"optional"` is refused by the manifest check itself
(only `required` and `none` exist), so `loop add` accepts exactly the graphs whose
manifest declares `none` (no repository) or `required` (resolved as above).

### 6.1 Storage, capture, routes and the tick path (slices 1 to 4)

The hub keeps each loop in `<hub dir>/loops/<name>/` (mode 0700, every file
written temp, fsync, rename):

| File | Holds |
|---|---|
| `definition.json` | The capture record: the definition as written (a task's declared toolchains included, never resolved directories), the sha256 of the source bytes, the source path, the loop dir, the **unresolved** plugin link `<loop dir>/plugins/<graph>`, the profile's name, source path and sha256, the bundle's manifest sha256 and version, the resolved task repository (path and source) for a graph that needs one, the capture time |
| `profile.json` | The profile's bytes as they were at `loop add` (at most 256 KiB, a JSON object) |
| `loop.json` | The control file, schema `graphloom-loop-control-v1`: `enabled` (false when added), `mode` (`live`, `dry-run` or `rehearsal`) and the schedule: `lastTickStartedAt`, `nextTickAt`, `deferredUntil` and `lastTick` (`tickId`, `at`, `dryRun`, `result`, `reason?`), all optional; read strictly, no other property. `loop enable` and `loop disable` rewrite it atomically and change nothing else; the scheduler and a finished tick write only the schedule fields (and a pending kill switch's `enabled: false`) |
| `state.json` | The loop store (generations, run ledger of intents and runs, each run's `settled` outcome once seen, the `hold` and the `lastRelease` of section 8.1); `loop add` and a dry-run tick never write it, a live tick, intent recovery, `unpark` and `release` do, `loop rm` keeps it |
| `rehearsal/` | A loop in `rehearsal` mode uses `rehearsal/state.json` (and its lock) and `rehearsal/tasks/` instead of `state.json` and `tasks/`: its generations and ledger are apart from the real ones, as the hub keeps rehearsal keys apart; `loop rm` keeps it |
| `eval/` | Rebuilt for each evaluator run: `plugins/<graph>` linked to the tick's **resolved** bundle and a copy of `profile.json`; the evaluator child's `--out` |
| `tasks/<sha256(key)[:16]>/` | One per start: `task.yaml`, `profile.json` (the config it names) and `plugins/<graph>` linked to the resolved bundle (0700; at most 5000 per loop); a graph with no repository takes this directory as its input, so the task has no `repo:` line; a graph that needs one has `repo: repo` and a `repo` symlink to the resolved repository |
| `decisions.ndjson`, `ticks/` | The decision log and the tick files (below); `loop rm` keeps them |

Every file the hub reads for a caller (the definition, the profile, the bundle's
manifest, `state.json`, the files above) is opened without blocking, `fstat`ed on
the open descriptor, and refused unless it is a regular file within its bound (the
definition 64 KiB, the profile 256 KiB, the manifest 1 MiB, `state.json` 16 MiB),
before a byte is read: a FIFO, a device such as `/dev/zero`, or a huge sparse file
is a clear error, never a wait or a large allocation. The same reader guards
`hub submit`'s task, config and manifest. A profile must be UTF-8 without a byte
order mark, and the definition's `profile` is a plain name (no dot), so
`profiles/<name>.json` is the only file it can name.

`loop add <file>` resolves the profile as `task new --profile` does (the loop
dir's `profiles/<name>.json`, then the bundle's own `profiles/`), and refuses,
before writing anything, a missing bundle, a manifest without a `loop` key (or
at a protocol other than 1), a repository graph that resolves no repository, a missing profile, or one that
is not a JSON object. The profile and the definition are therefore pinned at
add; changing either needs `loop add --replace`. The same bytes for an existing
loop change nothing (`unchanged`); different bytes are refused with 409 unless
`--replace`, which keeps `state.json` (generations must survive) and replaces the
definition, profile and bundle record. A new loop starts disabled. A replace keeps
the control file (enabled, mode) when it changed only the schedule (`every`) and
the limits, raised or lowered: the operator who raises `maxLiveRuns` keeps the
loop running. Anything else sends it back to disabled: a different `graph`, loop
directory, profile name or contents, `task` (request, grants, toolchains or
`baseSource`), `sink`, `version` guard, task repository (path, source or the
definition's `repo`), a different bundle manifest, or any other difference in the
definition. A bundle whose manifest differs but which is a **version-only change**
of the captured one (section 11) keeps the control file like a limits change: the
reply lists `the bundle's version 0.35.0 -> 0.35.1 (code unchanged)`; a capture
without a version-independent digest (made before it existed) counts any manifest
change as before. Then the control file is written back to `enabled: false`, mode
`live`, before anything else is written, and the reply says `disabled: true` with
the reason, so a loop never goes live on a changed task or bundle without passing
through disabled. A repair of an incomplete loop keeps the control file. The reply
lists every change (`changes`: `maxLiveRuns 2 -> 3`, `every 1h -> 30m`, `the
task`, ...), and `loop add` always prints whether the loop is enabled now and why:
`a new loop starts disabled; ...`, `the loop stays enabled (live): the replace
changed only its schedule or limits`, `the loop stays disabled, as it was`, the
same for an unchanged definition, or `DISABLED: the replace changed ..., so the
loop is disabled again`. `loop status` shows a task's declared toolchains on a
`toolchains: go 1.27.4, node 24.22.3` line.

**The ledger.** The first add writes `ledger.json` (`graphloom-loop-ledger-v1`: the
loop's graph and creation time) beside `state.json`; `loop rm` keeps both. An add
for a name whose ledger names another graph is refused (409): the old ledger holds
that graph's keys and generations (issue-fix and pr-review would both use
`github:owner/repo#N`), so the operator picks a new loop name. The same graph may
be added again; a missing ledger is created from the new definition.

**Authority.** The socket is owner-only and a caller with it has the operator's
authority: the hub reads any file the caller names, as `hub submit` does, and a
hand-edited `loop.json` with `enabled: true` is accepted as the operator's
decision. Error text may quote the first keys of a JSON file the hub could not
accept, so do not name a file you would not show the operator.

A capture is written profile, then definition, then control. A loop is complete
only when the definition record parses and names the loop, `profile.json` hashes
to the digest the record holds, and the control file parses; anything else (a
crash between files, a file removed or edited by hand) reads as **incomplete**:
`loop list` and `loop status` show the reason, `loop add` without `--replace`
refuses it, and `loop add --replace` or `loop rm` repairs or clears it. A crash
therefore never leaves a loop that looks valid with a missing or mismatched
profile.

`loop status` reports the definition digest, `enabled` and `mode`, the captured
bundle, and whether the plugin link still resolves to the captured manifest
(`bundle: unchanged`, `version-only`, `changed` or `missing`; never an error;
`version-only` is a version-only change of the captured bundle, section 11, that
the next tick accepts, and a move a tick accepted shows as `bundle: version-only
change 0.35.0 → 0.35.1 (code unchanged); accepted automatically at <time>`), the starts whose
intent was written today (UTC) and the per-subject generations, both read from
`state.json` without its lock (`LoopStore.peek`), `liveRuns` (the hub's non-terminal
submissions whose key starts with `loop:<name>:`, `Hub.countLive`; `null` on a host
with no hub) and `latest`, the newest decision per subject from the tail of the
decision log (the newest 50 entries, at most 1 MiB read, 100 subjects). `loop rm`
forgets the loop and keeps `state.json`, so a loop added again does not reuse a
generation; it keeps the decision log and the tick files too, and is refused (409)
while a tick is in flight.

**The tick path.** `POST /v1/loops/<name>/tick {"dryRun": true|false}` (absent
`dryRun` is a live tick) claims the loop's one tick slot (a second request while
one runs is 409), checks the loop (404 unknown, 409 incomplete), answers **202
`{ tickId }`**, and runs the tick in the host, because a request times out after
30 s. A **live** tick (`dryRun: false`) is refused (409) unless the loop is
enabled in mode `live`: a disabled loop, and one enabled with `--dry-run`, allow
only dry-run ticks; 503 when the host cannot submit. The tick is read back at
`GET /v1/loops/<name>/ticks/<tickId>`: `{ status: "running" }`, then `{ status:
"done", tickId, dryRun, now, result, decisions, droppedDecisions, submissions?,
bundleDigest, version }` (or `failed` with an error). The host keeps the newest 50
finished ticks per loop (200 in all) in memory; after a restart a tick is read from
its file. One tick:

0. (live only) **recover** the loop's unfinished intents first (below);
1. resolve the plugin link **once** (`realpath`; a link that does not resolve is
   `blocked: bundle missing`), read the manifest from the resolved directory and
   compare its digest with the captured one (section 11: `blocked: bundle changed
   since add ...`). A manifest that differs only by a version-only change
   (section 11) is accepted instead: the capture moves to it and the tick goes on
   with it. The evaluator is handed that resolved, verified bundle
   (`bundle: { path, manifestDigest, version }`) and **must evaluate that path,
   never the link**. When the evaluator returns, the link is resolved and hashed
   again: any change of path or digest (an identical copy elsewhere included) makes
   the tick `blocked: bundle changed during the tick`, the candidates are
   discarded and never reach `tickDecisions`, and nothing is started;
2. ask the **evaluator** `evaluate(loop, now)` for an outcome. Production's is the
   contained `__loop-evaluate` child (section 14.9); tests inject a stand-in
   (`HubLoopsOptions.evaluate`, `serveHub`'s `loopEvaluate`). One that cannot run
   (a driver that cannot contain it, a timeout, an OOM kill, too much or malformed
   output, an exit it does not explain) is a `blocked` tick (`evaluator failed:
   <reason>`), except a child the hub itself killed because it is stopping, which is an
   `interrupted` tick (below); a hub built with no evaluator at all answers 503;
3. `tickDecisions` (packages/loop, pure) maps the outcome: `candidates` go through
   `decide()` with the hub's answer for each candidate's run key (`Hub.lookupKey`,
   the same key scoping as `knowsKey`; a live state maps to queued, running or
   waiting, starting, exiting and stopping to running, paused to waiting, a tombstone to
   archived), the loop's live count and today's starts (abandoned intents are not
   starts), and the generations from the loop store (`peek` for a dry run, the
   writer-locked store for a live tick); `refused`, `blocked` and `deferred`
   outcomes are the tick's result as they are. A candidate whose run key would
   exceed the hub's 256-byte key limit is skipped with `run key too long`, never
   truncated, and spends no cap. Before deciding, the tick scans its runs' outcomes
   and, a live tick, records them and any hold (section 8.1); a held loop's
   candidates are skipped `held by <subject> (<outcome>)`, and one whose subject
   another hub submission holds is skipped `held by <submission> (<state>)`
   ([run hub §3.4](design-run-hub.md#34-one-submission-per-subject)). The order is:
   a duplicate, a key the hub knows, a held subject, a held loop, the caps;
4. (live only) the **starts**, below;
5. write the tick's file, then append the log line; a failed append removes a dry
   run's tick file again (a live tick's file stays: its submissions happened).
   `ticks/` is checked with `lstat` first and created 0700 when
   absent: a link or a non-directory there makes the tick
   `blocked: loop directory is not safe` (nothing is written through it, the
   evaluator is not asked), pruning deletes only regular files named like tick
   files and keeps the newest 50 **by file age** (never the file just written, so a
   clock that stepped back cannot prune the newest tick), and this module's stray
   `*.tmp` files older than a minute are removed at the start of a tick.

**Live starts (slice 3).** The tick holds the loop's in-flight flag from before the
first lookup through the last `started`, and the loop store's writer lock from its
lookups on, so `unpark`, `rm`, `enable`, `disable` and another tick are refused (409)
meanwhile (`disable` is refused, not waited for: a tick can take minutes, and a
change that lands halfway would not be the one the tick started under). With
decisions made:

1. each `start` decision's task text is built and checked **without writing**: the
   definition's `task.request` through `expandTaskRequest` and `composeLoopTask`
   (written with `composeTask`, parsed back and compared field by field). A candidate
   whose key or arguments hold a control character, or whose request is too long,
   becomes `skip: unsafe candidate: ...` and the tick goes on (it frees no cap).
   A loop whose definition has no `task` cannot be enabled live, and a live tick of
   one is `blocked`;
2. **preflight once**, against the first start's task, written to
   `tasks/<sha256(key)[:16]>/` with its profile copy and `plugins/<graph>` link:
   the hub's submit preflight (`hub submit`'s: the hub's doctor for the task in
   the hub's environment, a pass cached 5 minutes). A failing (or crashing)
   preflight is `blocked: preflight: <failing checks>`: every start is reported
   `not started`, and **no intent and no submission** is made;
3. for each start, in order: `intent(subject, key, now)` in the loop store (fsynced),
   write the task directory again to the same bytes, `captureHubInput` on the task
   (the hub's own intake, as `hub submit` does), the hub's own `submit` in process
   with the key `loop:<name>:<subject>:<generation>` and the candidate's key as the
   submission's subject (through the same retention guard as the submit route),
   then `started(key, runId)`. The submission's plugin source (`pluginLink`) is
   the loop's own link `<loop dir>/plugins/<graph>`, unresolved, while its pin is
   the bundle the tick checked: an explicit `hub resume --update-plugin` of the run
   follows the loop's link to the plugin it names then ([hub §4.2](design-run-hub.md#42-moving-a-run-to-a-newer-plugin)). The subject lock is asked again just before the
   intent, and a submit the hub refuses for the lock (a submission took the subject
   since the decision) leaves nothing to recover: the intent is abandoned and the
   candidate reported `held by <submission> (<state>)`, not a failure. Any other
   failure after the intent **keeps the intent** for recovery, ends the tick (`blocked: start failed
   for <key>: ...`) and reports the later candidates `not attempted`. The hub never
   resumes, approves, cancels or archives a loop's runs, never passes
   `--update-plugin`, writes no token into a task, and never submits after a failed
   preflight, a blocked tick or a refused tick.

**Recovery.** For each unfinished intent (no run id, not abandoned), the hub's key
lookup (`lookupKey`, live or tombstone) says whether its submit landed: a key the hub
holds is recorded `started` with the hub's run id; a key it does not hold is
`abandoned` (`LoopStore.abandon`: the record stays as the audit of the attempt, is
not counted as a start, no longer blocks `unpark`, and a later tick that starts the
key again revives it). **Recovery never submits**: the content digest of a submission
includes the task path, the bundle and the runtime, so a rebuilt task would conflict
with the one that landed. It runs once when the hub starts, before the socket
listens (`HubLoops.recover()`, which never throws: a loop it could not recover is
reported and its live ticks `blocked: recovery failed`), and again at the start of
every live tick of that loop. Each recovery is one line in the decision log
(`result: recovered`, with `recovery: [{ key, action, runId? }]`).

**A tick the hub's stop cuts off.** A stop or restart of the hub does not wait for a
tick, and says nothing about the loop, so a tick it cuts off is `interrupted`, never
`blocked`: no `loop.blocked` mark and no event (section 8.2), and `lastTick`,
`deferredUntil` and an earlier blocked mark stay as they were. Its log line and tick file
say `interrupted: the hub stopped ...`.

- *Who says so.* The hub, which knows it is closing, never the signal's name. Closing the
  driver kills a contained child that still runs and `runContained` then fails with
  `HubClosingError`, as it does for a child asked for once the driver is closing (it is not
  started). A child that ended first, or for another reason (a timeout, too much output,
  an OOM kill, somebody's `SIGKILL`), is reported as it ended and blocks the tick as before.
- *Where it lands.* Before the evaluation, no evaluator is asked. In the live starts, the
  preflight and the capture of a task are not waited for, no further intent is written, and
  a start between its intent and its submit is not submitted: its intent stays, and startup
  recovery settles it as after a crash. A submit already asked for is always waited for (the
  hub finishes it or refuses it), and one that landed is recorded `started`. A real failure
  found meanwhile (a failed preflight, a bundle that is gone) is still `blocked`.
- *The next tick.* A tick that counts for the schedule moves `nextTickAt` up to one minute
  after **its own start** (the loop's `retick.after` when it declares one, section 6.2;
  never later than the time already set), so the restarted hub ticks at its first beat past
  that, and however often a hub restarts, a loop ticks no faster than that spacing. A tick
  that had already started something keeps its interval: the next one would start up to
  `maxStartsPerTick` more within it. A manual dry run moves nothing, as always.
- *The caller* of a manual `loop tick` (live or dry run) is told the hub stopped before the
  tick answered, with the `loop decisions` command that shows how it ended, and exits 1.

A hub that is killed (SIGKILL, a crash, its stop timeout) records nothing: the tick's start
is on disk, so the loop ticks again at its interval, and a tick that crashes the hub is not
repeated at once.

A dry-run tick **reads only**: it takes no store lock, writes no intent, creates no
`state.json` and submits nothing.

| File | Holds |
|---|---|
| `decisions.ndjson` | The decision log, one JSON line per tick (at most 64 KiB: reasons cut to 512 characters, at most 500 decisions, fewer when their text is long, `droppedDecisions` counting the rest), appended with `O_APPEND` and one bounded write, mode 0600. At 4 MiB it is renamed to `decisions.ndjson.1`, replacing the previous one, so at most two files exist |
| `ticks/<tickId>.json` | The tick's full decisions and the evaluator's transcript (at most 1 MiB; over it the transcript is replaced by a note), written atomically, mode 0600; the newest 50 are kept. A tick id is `t-<UTC compact time>-<8 hex>` |

A log line holds `tickId`, `at`, `dryRun`, `result` (`decided`, `refused`,
`blocked`, `deferred`, `interrupted` or, for a recovery line, `recovered`, with `reason` or
`until`), the candidate, start and skip counts, the decisions (`subject`,
`action`, `key`, `generation`, `reason`; never the task arguments), a live tick's
`submissions` (`subject`, `key`, `submissionId`, `runId`), and the bundle's
`bundleDigest` and `version`.

**Unpark.** `POST /v1/loops/<name>/unpark {subject}` opens the store as its writer
for the call, refuses (404) a subject the store never recorded, refuses (409) while
the subject's current key is live in the hub (queued, running or waiting; a
blocked, failed, canceled, succeeded or archived key may be unparked), and while a
tick is in flight, then bumps the generation and answers `{ name, subject,
previousKey, key, generation, warnings? }`. The hub never resubmits the old key.
When the old key's submission is `blocked` it can still be resumed, so the reply
(and the CLI) warns and names `hub cancel <id>` to run first; while it (or a
succeeded one not yet archived) holds the subject in the hub, the new key does not
start, and the warning says so. Unpark first records any bad outcome no tick has
recorded yet (section 8.1), so it never lifts a hold: only `release` does.

**Still to keep (not built):**

- build one key-to-submission map per tick from the hub's snapshot instead of a
  linear `lookupKey` scan per candidate;
- the tick id's time part can repeat or step back with the clock; keep the id's
  random suffix and, if ids must order, add a monotonic counter (pruning already
  orders by file age, not by id).

**The schedule (slice 4).** The hub starts one timer, after startup recovery has
finished and the socket is up, and stops it at close. Every 30 seconds it looks at
each loop (a pass never overlaps the next beat) and, for each **enabled** loop, asks
the pure `nextDue(definition, control, now, random)` (`packages/loop/src/schedule.ts`)
whether a tick is due:

- a loop that never ticked is due at once;
- otherwise a loop is due at `nextTickAt`, fixed when its last tick started as
  `lastTickStartedAt + every + jitter`, jitter being `random` times
  `min(10% of every, 5 minutes)`; the jitter is drawn once, so it does not move the
  time at every beat;
- after downtime an overdue loop is due **once**: the tick records its own start,
  and the next time is one interval after that start, so there is no burst of
  catch-up ticks;
- `deferredUntil` (a tick's `deferred` outcome) holds scheduled ticks back until that
  instant; a later tick that is not deferred clears it. A manual `loop tick` is not
  held back.

A due loop ticks in the mode it is enabled in: `dry-run` records decisions only,
`live` and `rehearsal` submit. The tick is the same code as a manual one (an
asynchronous tick with an id, `ticks/<id>.json`, a decision log entry), with these
rules: at most one tick per loop is in flight (the loop's in-flight slot); no
scheduled tick starts while the hub is closing or has a persistence fault; a scheduler
pass waits for startup recovery; the hub's `loopEvaluators` setting (default 1) caps
the evaluator children at once across all loops, first come, first served (the
evaluator's own semaphore, so a manual tick queues in the same line); a tick's failure
is recorded in `loop.json` (`lastTick`) and its tick status and never reaches the hub,
and a tick that cannot even start (for example a host that cannot submit) is recorded
as `lastTick` `failed` and the schedule moves on, so it is not retried at every beat.
Scheduled ticks, live ticks and a manual tick of a loop enabled live count for the
schedule (they write `lastTickStartedAt` and `nextTickAt` when they start and
`lastTick` when they end); a manual `--dry-run` tick of a loop that is not itself
dry-run does not. Enabling a loop that has ticked before does not reset its times: a
loop that was disabled for longer than its interval ticks on the next beat, once.
`loop status` shows `nextTickAt`, `lastTickStartedAt`, `deferredUntil`, `lastTick` and
`disablePending` under `schedule`; `GET /v1/health` carries
`loops: { total, incomplete, enabled, live, dryRun, rehearsal, ticking, scheduler,
next? }`, `next` being the loop with the earliest next tick.

**The kill switch.** `POST /v1/loops-all/disable` (a route of its own: `/v1/loops/disable`
would be the loop named `disable`) and `loop disable --all` disable every loop and
answer `{ disabled, alreadyDisabled, pending, incomplete }` (loop names). A tick in
flight is **not** interrupted and the request does not wait for it: its loop is listed
as `pending`, no scheduled tick starts for it, and the loop is disabled under its lock
when that tick finishes (its submissions are made and recorded as usual). The pending
mark is memory only: if the hub restarts first the loop is still enabled, and running
the switch again settles it. An incomplete loop is reported and not changed (it
cannot tick).

**Rehearsal mode.** `loop enable --rehearsal` (body `{ rehearsal: true }`, exclusive
with `dryRun`, and like live it needs a `task`) sets mode `rehearsal`. Its ticks
are live in every respect (the evaluator and its reads, decisions, preflight, intents,
task files, the in-process submit) except that the loop's store is `rehearsal/state.json`
(its own generations, intents and ledger, never the real `state.json`), tasks are written
under `rehearsal/tasks/`, and every submission carries rehearsal settings (`{}`: the
bundle's default scenario on the stand-ins, no model calls), so the hub keeps its key
apart: `lookupKey(key, true)` and `countLive(prefix, true)` see only rehearsal submissions
and a real run of the same subject is not blocked by, and does not block, its rehearsal.
Recovery covers both stores; `unpark` acts on the store of the loop's current mode.
Tick reports and log entries carry `rehearsal: true`. Switching a loop between rehearsal
and live changes which store and which hub scope it uses; nothing is copied between them.

**Enable and disable.** `POST /v1/loops/<name>/enable {dryRun?}` sets `enabled: true`
and mode `live` (plain), `dry-run` (`dryRun: true`: the scheduler ticks the loop but
only records decisions) or `rehearsal` (`rehearsal: true`, above); `POST
/v1/loops/<name>/disable` sets `enabled: false`. Both change only `loop.json`,
atomically, are refused (409) for an incomplete loop and while a tick of the loop is in
flight, and answer the loop's status. A loop without a `task` cannot be enabled live or
as a rehearsal. `loop add --replace` still sends a widened loop back to disabled.

Routes, on the hub's socket (bodies are JSON, at most 64 KiB):

| Route | Does |
|---|---|
| `GET /v1/loops` | `{ loops }`: each complete loop's summary or an incomplete one's reason |
| `POST /v1/loops` `{ definitionPath, replace? }` | Capture; `definitionPath` is absolute on the hub's machine and the hub reads it itself. 201 new, 200 unchanged or replaced, 400 refused, 404 no such file, 409 different definition or incomplete |
| `GET /v1/loops/:name` | The status above |
| `POST /v1/loops/:name/remove` | `{ name, removed, stateKept }`; 404 unknown, 409 tick in flight |
| `POST /v1/loops/:name/tick` `{ dryRun? }` | 202 `{ tickId }`; a live tick (`dryRun` false or absent) needs the loop enabled live; 404 unknown, 409 incomplete, disabled, not live or a tick in flight, 503 no evaluator or no submit path |
| `POST /v1/loops/:name/enable` `{ dryRun?, rehearsal? }` | The loop's status with `enabled: true`, mode `live`, `dry-run` or `rehearsal`; 400 both flags or a non-boolean, 404 unknown, 409 incomplete, a tick in flight, or no `task` for a live or rehearsal enable |
| `POST /v1/loops/:name/disable` | The loop's status with `enabled: false`; 404 unknown, 409 incomplete or a tick in flight |
| `GET /v1/loops/:name/ticks/:tickId` | The tick's status or result (above); 404 unknown, 400 a malformed id |
| `GET /v1/loops/:name/decisions?limit=n` | `{ entries }`: the newest `n` log entries, newest first (`n` from 1 to 50, default 10), across the rotated file |
| `POST /v1/loops-all/disable` | The kill switch: `{ disabled, alreadyDisabled, pending, incomplete }`; a tick in flight is not interrupted (`pending`: disabled when it finishes) |
| `POST /v1/loops/:name/unpark` `{ subject }` | `{ name, subject, previousKey, key, generation }`; 404 unknown loop or subject, 409 live key, tick in flight or incomplete |
| `POST /v1/loops/:name/release` `{ by? }` | Lifts the hold (section 8.1): `{ name, released, by, at, acknowledged }`; 404 unknown, 409 not held, tick in flight or incomplete |

A name that is not a plain directory name (a path, a `.`-leading name, more than
64 characters) is 400, and a loop directory that is a symbolic link or a file is
409. A hub holds at most 256 loops; the count and the directory it raises are one
step under a short hub-wide lock, so concurrent adds cannot pass the cap.

### 6.2 Run again soon: `retick`

A loop ticks every `every`. Some graphs change what the next tick would do: when a pull request
merges, the base has moved, so every other open pull request is behind and the loop's next tick
(pr-maintain's contributor loop, with `update.scope: "all"`) updates each of them. Waiting up to a
whole interval for that is the cost this option removes. It is generic: the engine knows nothing of
pull requests, only that a run of the loop ended with an outcome label the definition names.

```json
"retick": { "on": ["merged"], "after": "1m" }
```

- `on` (1 to 8 labels, each 1 to 64 characters of `[A-Za-z0-9._-]`) names outcome labels a
  succeeded run ends with, the plugin's `StopSpec.outcome` the hub shows as `succeeded (<label>)`.
  A failed, blocked or canceled run never asks for an extra tick (it holds the loop, section 8.1),
  nor does a succeeded run with another label or none.
- `after` (default `1m`, at least `1m`, at most `every`) is the **minimum spacing**: the extra tick
  starts no sooner than `after` past the start of the loop's last tick.
- **Mechanism.** The scheduler already polls every 30 s. On a poll that finds an enabled loop with
  `retick` not yet due, it reads the loop's outcome scan (the runs ended that no tick has recorded,
  section 8.1). If one matches, the next tick moves up to `max(now, lastTickStartedAt + after)`
  (written to `loop.json`'s `nextTickAt`, so `loop status` shows it), and the poll reports it
  (`reticked`). The tick that follows is an ordinary scheduled tick: it records the outcomes it saw
  (`store.observe`), so those runs never ask again, and it moves `nextTickAt` back to `every` after
  its own start.
- **Bounded.** One ended run asks at most once (the scheduler remembers the keys it already
  answered until a tick records them), and a tick is at least `after` apart, so extra ticks
  come no oftener than runs end and never faster than once per `after`. A tick that ends no run
  with a named outcome asks for nothing. A dry-run loop records no outcomes, so it never reticks. The loop's own limits (`maxStartsPerTick`, `maxLiveRuns`, `maxStartsPerDay` when declared), the
  hold and the subject lock apply to the extra tick as to any other; a deferral (`deferred until`)
  still holds it back.
- **Changing it** with `loop add --replace` keeps an enabled loop enabled, like `every`.

## 7. Dedup and idempotency

Reuse the hub's semantics: the same key and task returns the same submission.

- **Subject key**: chosen by the bundle, stable (`github:owner/repo#N`).
- **Run key**: `loop:<name>:<subject>:<n>` (the hub's key limit is 256 bytes, so
  a candidate whose key would exceed it is skipped, not truncated), where `n` is a *generation* that
  increases only when an operator unparks the subject. Same generation means the
  same hub submission, so a crashed or doubled tick cannot create a second run.
- **Never auto-resubmit** a key whose last submission is `blocked` or `failed`:
  the hub already blocks after its retries, and resubmitting would loop on the
  same failure. It needs the operator (`loop unpark`, which bumps the
  generation). `canceled` and archived are respected, not resubmitted. Such an
  end also stops the whole loop until the operator releases it (section 8.1), so
  a fault that fails every run fast cannot walk the loop through every subject.
- **One submission per subject across submitters.** Every loop submission carries
  the candidate's key as its hub **subject**, and the hub admits no second
  submission of a subject while one is live or succeeded and not archived
  ([run hub §3.4](design-run-hub.md#34-one-submission-per-subject)). A hand
  `hub submit --subject github:owner/repo#N` and a loop, or two loops whose
  profiles overlap, therefore never run one issue at once: the second is skipped
  `held by <submission> (<state>)`, which is not an error and does not hold the
  loop. A failed, canceled or archived holder releases the subject.
- **No automatic re-run on item change in v1.** An updated issue or new comment
  does not bump the generation: with decision 13.1 (an issue with a PR is
  skipped) and a failed key never rerun, an automatic bump could only restart
  refused or failed work at the cost of a slot and a worktree per change. The
  operator unparks. An `observedState`-driven bump may follow with its own
  rules.
- **Write-ahead order**: record `intent(subject, key)` in the loop store, fsync,
  submit with that key, record `started(runId)`. Recovery settles intents: the
  hub's key lookup answers whether the submit landed (`started`), and a key the
  hub does not hold is `abandoned`, never resubmitted by recovery (section 6.1).
  This is the same reconcile-before-retry rule the controller follows.
- **Delivery is the graph's check** (section 5), not the loop's. The loop only
  guarantees the key: a graph refusal is a terminal no-op that keeps the key
  reserved, so it is not re-run each tick. Whether a closed-unmerged PR makes an
  issue eligible again is the operator's call: they unpark the key.

## 8. Safety

- **Preflight before submitting.** The hub runs in its own systemd environment
  (tools, logins and tokens come from `hub service --capture-env` and a 0600
  token file, not the shell). Each tick runs the `hub doctor --task` equivalent
  for the loop's task first; a failing preflight skips the tick with the doctor's
  reason. Otherwise a loop mass-produces blocked submissions.
- **The hub stays read-only.** No GitHub write token; runs stop at delivery for
  the owner's approval. The loop never changes that.
- **Respect the queue, do not burst.** Concurrency limit (currently 2) and
  per-launch memory limits (#365) stand; `maxStartsPerTick` defaults to 1.
  Polling shares the frozen token in `hub.env`, so cap GitHub requests per tick,
  honour rate-limit headers, and back off.
- **issue-fix tasks the loop writes carry `grants: sourceRepair: true`** (owner
  rule), supplied by the loop definition's `task.grants` (a task plan cannot set
  grants).
- A new loop starts **disabled**; `loop enable --dry-run` records decisions only, and a plain `loop enable` makes it live (its ticks submit runs).
- Hard caps: `maxStartsPerTick` and `maxLiveRuns` (required), `maxStartsPerDay` (**optional**) and `maxLivePerGroup` (**optional**, a per-group live limit, section 14.2); also a global
  kill switch (`loop disable --all`: it does not interrupt a tick in flight). A loop that omits `maxStartsPerDay` has no daily
  cap and `loop status` shows only `starts today: n`; a loop that declares it behaves as before. The daily cap protects an
  unattended loop that picks its own work (issue-fix, pr-maintain, the housekeeping loop) from burning through everything it
  matches in a day. The review loops (`pr-review`, `pr-intake-review`) omit it: a maintainer's label triggers each review, so the
  cap only delayed work somebody asked for (#1576 and #1598 waited about ten hours each behind `maxStartsPerDay: 4`), while
  `maxStartsPerTick: 1` and `maxLiveRuns: 1` already bound how fast they run. A cap that does skip is not quiet: when the latest live
  tick of today skipped subjects for `maxStartsPerDay reached`, `loop status` prints `DAILY CAP: N subject(s) skipped …`, `hub doctor`
  warns `daily cap` with the count, and the skips are in `loop decisions`; the subjects start after 00:00 UTC, or when the cap is raised
  or removed (`loop add <file> --replace`).
- The loop never answers a run's approvals, resumes, or raises budgets. Stopped
  runs stay the supervisor's and operator's concern; a run that is still live
  counts as live, and the first that becomes blocked or ends badly stops the line
  (section 8.1).
- The graph's own delivery rules apply (graphloom-deliver still needs an
  explicit yes to push).
- Discovery abuse: only items the profile's `loop` section matches are listed, so a
  stranger cannot trigger a run by filing an issue unless it is assigned to the
  operator. Issue text is untrusted input, as the graph already treats it.

### 8.1 Stop the line

Without it, a run that fails fast (a broken toolchain, a GraphLoom fault, a
memory limit too low) frees its slot, and the next tick starts the next issue,
which fails the same way: one tick at a time the loop burns through every issue
its profile matches. So the first bad outcome of any run a loop started **holds
the loop** until a human has looked.

**The trigger.** A live tick looks at each run it started whose outcome it has not
recorded yet (its subject's current generation; an older generation was unparked,
so the operator has seen it), by the hub's key lookup, oldest intent first:

| Hub state of the run's submission | Loop's reading |
| --- | --- |
| `queued`, `starting`, `running`, `exiting`, `stopping`, `waiting`, `paused` | Live: looked at again next tick. `exiting` is a run that ended whose launch still exits; its end is read once it settles. A memory kill the hub retries automatically is `waiting`, still live |
| `succeeded`, `succeeded (<label>)` (such as issue-fix's `skipped`) | Success: recorded, no hold |
| `blocked` | Bad: the hub needs the operator. Shown `blocked (killed for memory)` when its last launch was OOM-killed |
| `failed`, `canceled` | Bad, live or archived (with `hold: "subject"`, a cancel of a run that was blocked is not: see *By subject*) |
| Archived, final state unknown (the index dropped it) | Recorded as `archived`, no hold |

The hold triggers when a run **becomes blocked or ends** failed or canceled, not
only when it ends: a blocked run waits for the operator, and its slot is not the
issue; the next subject would meet the same fault. A run still live keeps counting
as live, as before. Each run's outcome is recorded once (`settled` on its ledger
record), so one bad run holds the loop once; a blocked run the operator later
resumes is not looked at again.

**The hold.** The first bad outcome is written to the loop store as `hold`
(`subject`, `key`, `runId`, `submissionId`, `outcome`, `at`), in the same durable
write that records the outcomes, so it survives a hub restart. While held, ticks
still run on their schedule (the evaluator, the decisions, the log) and every
candidate that would have started is skipped `held by <subject> (<outcome>)`; the
tick report and its log line carry `held`. A dry-run tick reads the same hold
without writing. A bad outcome no tick has recorded yet already shows as a hold
(`recorded: false`) in `loop status`, `loop list` and the hub's health.
`loop disable`, `loop enable` (any mode) and `loop unpark` do not lift it; unpark
records an unrecorded one first. A loop in rehearsal mode keeps its hold in its
rehearsal store, apart from the real one.

**Release.** `graphloom loop release <name>` (`POST /v1/loops/<name>/release`)
lifts the hold: refused (409) when the loop is not held, while a tick is in flight,
or incomplete. It records `lastRelease` (`at`, `by`: the CLI's login name, the
hub's own user otherwise, and the hold it lifted) and settles every run that had
ended badly by then as acknowledged, listing them in the reply, so the next tick
is not held again by a failure the operator was just shown. A run that ends badly
after the release holds the loop again.

**A hold that outlived its cause.** Release was manual only, and a hold from a run that was `blocked` stayed after the operator
resumed it and it succeeded (apache/skywalking-banyandb: `banyandb-prs` held ~90 minutes by #1564, `banyandb-intake-review` by #1573), silently
stopping a whole loop. The rule behind "until a human has looked" is that the operator has dealt with the run, so the live tick lifts the
hold itself when that is plain: the held run was **blocked** (its recorded outcome starts `blocked`) and the hub now says it `succeeded`
(any label), `canceled`, or archived with its final state succeeded, canceled or unknown. The lift is recorded as `lastRelease` with `by` =
`hub (auto: held submission <s> <why>)`, written to the tick's log line and report (`autoReleased`, printed `released: held submission …`),
raised as the `loop.released` event, and the same tick then starts what it would have started. The hold stays for: a run still blocked or
live; a hold from a run that ended `failed` or `canceled` (terminal when held, the operator's to look at); an archived `failed` run; a key the
hub does not know; and any hold while another run ended badly after the hold (the operator has not been shown that one), so that a loop
is never freed by one run's success over another's failure. `loop release` is unchanged and still the way out for those.

**Shown.** `loop status` prints `HELD by <subject> (<outcome>)` with the key,
submission, run and time, and the last release; `loop list` marks a held loop;
`loop decisions` prints `held by ...` on each tick's line and each skip's reason;
`hub status` prints a `Loop held:` line per held loop (`loops.held` in its JSON).

**By subject (`hold: "subject"`).** The whole-loop hold exists because a fault that fails fast
recurs for every subject, and the loop has no way to tell that from one bad subject. A *blocked* run is different from a
failed one: the hub is waiting for the operator, its slot is not the issue, and for review loops the cause is usually the
one subject (a head that moved, a PR the run cannot validate: #1575 held `banyandb-pr-review` for 18 hours). So a loop file may
say `"hold": "subject"`. Then:

- a run that becomes **blocked** holds nothing. Its subject's key is known to the hub, so every later tick skips that
  subject with `blocked: waiting for the operator, subject skipped (resume or cancel the run, or unpark the subject)`, and
  starts no new run at that key until the operator resumes, cancels or archives the run (or `loop unpark`s the subject); the
  other subjects start normally. A new head is a new subject, so a pull request with a pushed head is looked at again;
- a blocked run holds no slot of the loop: `maxLiveRuns` does not count it (the hub's own concurrency slot it occupies is the
  hub's, unchanged), so a loop with `maxLiveRuns: 1` is not stopped by it;
- the run is not recorded as settled while it is blocked, so its later end is read when it comes: resumed and `succeeded` it is
  recorded as success. **An operator's cancel of a run that was blocked resolves its subject and holds nothing**: the hub records
  that the cancel found the submission `blocked` (`canceledWhileBlocked`, kept in the archive entry too), the loop reads it as
  `canceled while blocked`, a settled outcome that is not bad, and the key stays reserved so the subject is not started again
  (`loop unpark` gives it a new generation). Every other end still holds the whole loop in either mode (the systemic-fault
  signal; the per-tick, per-day caps bound the rest): a run that ends **failed** (also one that was blocked and was resumed
  first), and a **cancel of a run that was not blocked** (queued, running, waiting or paused, so a launch was stopped), also a
  cancel after a resume. A run canceled while blocked but archived before the hub recorded this (an older archive entry) reads
  as an ordinary cancel. With `hold: "loop"` nothing changes: a blocked run holds the loop at once, and its later cancel lifts
  that hold itself (above);
- nothing is silent: `loop status` prints `SUBJECT BLOCKED: <subject>: run …` (with the submission and the commands), `loop list`
  `N subject(s) BLOCKED`, a tick's output and its decision log (`blockedSubjects`) name them, `hub status` prints a
  `Loop subject blocked:` line, `hub doctor` warns `subject blocked`, and the hub raises one `loop.subject-blocked` attention event
  (once per change of the set of blocked subjects). The state is read from the hub at each look, never stored, so a resolved
  run drops out by itself.

The default, for a file that does not say (and `"hold": "loop"`), is the whole-loop hold above: **issue-fix and any loop whose
failures may be systemic keep it** (a plugin defect, an undeclared edge or a broken token blocks every subject alike, and
an issue-fix loop may run in strict milestone order, where starting the next issue past an unresolved one would break the order). The shipped
review loops set `"hold": "subject"`: `examples/plugins/pr-review/loops/banyandb-pr-review.json` and
`examples/plugins/pr-intake-review/loops/banyandb-intake-review.json`. The pr-maintain loop (`banyandb-prs`) has no shipped file;
its live file wants the same line. A live loop file is a captured copy: after editing the file, `graphloom loop add <file> --replace`
(then `loop enable` as before) captures the new definition; the engine and the hub that read `hold` must be a release that knows
it, and an older hub refuses the file (`unknown property "hold"`), so release first and edit the file second.

**Events.** A hold, and its release, are also hub events (below), so a session
listening with `graphloom hub wait --loop <name>` hears of it without reading
`loop status`.

**Upgrade note.** The ledgers of loops that ran before this rule record no
outcomes, so the first tick after an upgrade reads every run of a subject's
current generation once: a run that had already failed or blocked holds the loop
once, and one `loop release` acknowledges them all.

### 8.2 Events a loop emits

Every live tick (the loop enabled live or in rehearsal mode; a dry run emits
nothing) tells the hub its result, and the hub records these events in its event
log ([run-hub design §8.1](design-run-hub.md#81-events-waiting-and-the-inbox)),
each with a severity and the exact commands the operator runs next:

| Event | Severity | When | `next` |
| --- | --- | --- | --- |
| `loop.started` | info | A tick submitted a run: one per start, with the loop, the subject, the submission and the run | `graphloom hub wait --submission <s>`, `graphloom hub inspect <s>` |
| `loop.blocked` | attention | A tick was blocked (preflight failed, bundle changed (not a version-only change, section 11) or missing, the repository or a toolchain no longer resolves, recovery, the evaluator or `state.json` failed) or the tick itself failed. Raised once per reason: a loop blocked again for the same reason raises nothing until a tick that is not blocked. A tick the hub's own stop cut off (`interrupted`, section 6.1) raises nothing and leaves the mark as it is | `graphloom loop status <name>`, then `graphloom hub doctor` (a preflight) or `graphloom loop add <definition> --replace` (a bundle change), then `graphloom loop tick <name>` |
| `loop.held` | attention | A tick found the loop held (section 8.1), naming the loop, the subject, the held submission and its blocker. Raised once per hold: a tick still held by the same run raises nothing. `hub status` prints `Loop held:` and `hub doctor` warns `loop held` for every held loop | `graphloom loop status <name>`, `graphloom hub inspect <s>`, `graphloom loop release <name>` |
| `loop.subject-blocked` | attention | A run of a loop with `hold: "subject"` is blocked: the subject is skipped and the loop goes on. Raised once per change of the set of blocked subjects (not while the loop is also held) | `graphloom loop status <name>`, `graphloom hub inspect <s>` |
| `loop.released` | info | The operator released the hold, or a tick lifted it because the blocked run that held it succeeded or was canceled or archived (`by` is `hub (auto: …)`) | `graphloom loop status <name>` |
| `loop.notice` | attention | The hook reported a notice (section 14.2) this loop has not raised yet, in the hook's own words. It holds nothing, is no failure and needs no answer: acknowledging it is enough | `graphloom hub inbox --ack <event>` |

**Notices.** The hub remembers the ids it raised per loop, in the same atomic write
of its event log as the event itself, so a crash leaves both or neither; the hook
still reports the notice, and the next tick raises what was lost. An id is not raised
again while it is remembered: not by a later tick, a restart, another text, or after
it was acknowledged.

- *Forgetting.* A tick whose hook answered without the id starts a clock; a tick at
  least 24 hours later that still does not see it forgets the id and resolves its
  event. A tick that sees it meanwhile stops the clock. The day is for hooks that look
  at a part of their subjects per tick or had a read fail, which would otherwise raise
  the same thing again and again; the price is that a notice may stay open for a day
  after its cause ended. An id that comes back after that is news and is raised again.
- *Ticks without an answer of the hook* (blocked, interrupted or failed before it
  came, refused, deferred) say nothing about notices: none is raised, forgotten or
  resolved. A tick that got the answer and was then blocked or cut while it started
  runs did look, and its notices count. A held loop's ticks still ask the hook, so its notices come.
- *Dry runs and rehearsals* raise nothing and remember nothing. Their output
  and the decision log list the notices (`would show in the inbox, once: <id>: <text>`), so the
  first live tick raises them.
- *A disabled or replaced loop* keeps what it raised: nobody looked, so nothing
  ended. The next live ticks decide. The notices of a removed loop are resolved
  when the hub next starts.
- *Bounds.* 20 notices per tick, and 200 remembered per loop and 2000 on the hub (the event
  log stays readable); past that a new one waits
  for room (it stays in `loop decisions`) and none is raised twice.

A skip whose reason did not change raises nothing; skips are in `loop decisions`.
The hub marks `loop.held`, `loop.blocked` and `loop.subject-blocked` resolved when
their condition ends (a release, a tick that is not blocked, no subject blocked;
[run-hub design §8.1](design-run-hub.md#81-events-waiting-and-the-inbox)): a tick
report's `holdRead` says the tick read the hold and the blocked subjects, so a tick
blocked before it read them leaves their events open.
The submissions a loop started carry its name (their key is
`loop:<name>:<subject>:<generation>`), so their own events (blocked, succeeded,
failed, canceled, killed for memory) are in the loop's scope too: `hub wait --loop
<name>` hears both. The loop never reads these events; they are the operator's.

## 9. Prior art (from memory)

- **Prow/Tide, GitHub Actions schedule and concurrency groups**: label-gated
  queues and per-key concurrency; informs caps and the one-live-run-per-subject rule.
- **Kubernetes controllers / Argo Events**: level-triggered reconcile with
  idempotent names. We copy level-triggered ticks and deterministic keys.
- **Dependabot/Renovate**: schedule plus "one open PR per dependency" dedup by
  branch name. Matches the Triage step.
- **GitHub Copilot coding agent, OpenHands resolver, Sweep**: assignment or label
  triggers a run. Our profile `loop` section is the same idea, but polling because the hub has
  no inbound network.
- **Probot/Actions `issues.assigned`**: event-driven; our mode E.
- **Merge queues/bots (bors, Mergify)**: serialize and gate; informs the caps.

## 10. Verification plan

- Pure tick tests: table of (candidate, runs, PRs) to decision; every skip reason.
- Crash points: kill between intent, submit and started; no duplicate, no loss.
- Same-key double tick against a fake hub.
- Two loops with overlapping subjects (same issue, two graphs) are independent by
  design (decision 13.2); the key includes the loop name.
- Rehearsal: a loop enabled with `--rehearsal` submits rehearsals into its own store and key scope (every
  shipped scenario rehearses offline through the hub, #359/#363); no model calls
  before any real run.
- Preflight failure produces a recorded skip, not a submission.
- Upgrade: link repointed mid-run (old runs keep their pin, new ones get the new
  digest, one digest per tick); profile rejected by the new bundle (tick blocked,
  zero submissions); version range violated; restart between intent and submit.
- Skills: a `graphloom-loop` skill; every command named must be in `--help`
  (`skills-drift.test.ts`).

## 11. Versions and upgrades

A **loop refers to a graph the way a task does**: by the plugin link
`<loop dir>/plugins/<graph>`, a directory or symlink to a bundle version. It
never names a version by itself. `loop add` records the manifest digest and
version it saw, and `loop status` says whether the link still resolves to them
(`unchanged`, `changed`, `missing`). A tick follows the link once, records the
digest and version it found in its log entry, and **fails closed**: a manifest
that differs from the captured one is a `blocked` tick (`bundle changed since add
(loop add --replace to accept)`), a link that does not resolve is `blocked: bundle
missing`, and the evaluator is not asked in either case. The one exception is a
version-only change, below. Pinning
stays where it is: at acceptance, the hub resolves the link and pins that
bundle's digest into the submission ([hub §4.2](design-run-hub.md#42-moving-a-run-to-a-newer-plugin)).
So a loop is a producer of ordinary submissions, each pinned on its own. Each
records the loop's link as its plugin source, so a run a loop started moves to a
newer plugin the way a hand-submitted one does: a new install changes no run,
and `hub resume <s> --update-plugin` follows the loop's link to the bundle it
names then, under the core's plugin-update rules. That resume does not consult
the loop's captured digests; they gate the loop's next starts, not a run already
started.

**Version-only changes.** A local snapshot bumps every component's version in
lockstep (release design §3), which changes every bundle's manifest even when its
code did not change. A loop does not block on that. `loop add` records, beside
the manifest digest and version, the bundle's **version-independent digest**
(`bundle.versionlessDigest`, `v1:<sha256>`, `apps/graphloom/src/bundle-versionless.ts`):
a digest over every file of the resolved bundle directory (path, executable bit
and the sha256 of its normalized bytes; a symbolic link by its target, not
followed; `node_modules` and `.git` skipped, the files the hub's submission
bundle digest covers), with exactly the bundle's own version stamps normalized:

- `graphloom.manifest.json` without `version` and `digests` (its digests are of
  files the digest hashes itself), re-serialized as parsed (layout does not
  count; key order does, since Node resolves conditional `exports` in order);
- the top-level `package.json` without `version`;
- the top-level `package-lock.json` without its own `version`, the root entry's
  (`packages[""]`), and that of the local entry of GraphLoom's own SDK (a key
  not under `node_modules/` whose `name` is `@graphloom/sdk`: the install
  supplies it, and its version is the product's, release design §3.1). Every
  other entry keeps its version: a registry entry with its `resolved` and
  `integrity`, and any other local (`file:`) dependency, whose files the bundle
  does not hold, so its version is the only evidence of a change to it;
- in a JavaScript or TypeScript file (`.js`, `.mjs`, `.cjs`, `.ts`, `.mts`,
  `.cts`, `.d.ts`, `.jsx`, `.tsx`), a line that is a version stamp and nothing
  else: a declaration ending in `;` (`export const GRAPH_VERSION = "0.35.0";`,
  `export declare const ...`, `let` or `var`, an optional `: string`) or a
  property ending in `,` or followed by a line that starts with `}`
  (`version: "0.1.3",`, `"version": "0.1.3"`), whose name contains `version` in
  any case and whose value is a whole quoted string literal equal to the
  bundle's own (manifest) version. Whole, terminated lines only: the version
  inside a regular expression, a call, a longer string or an expression that
  continues on the next line is never replaced. These are the
  stamps the release bump writes ("What the bump writes", release design §6),
  in the sources, the built JavaScript and the declarations.

Everything else is hashed as it is: the built JavaScript, the sources, the
manifest's topology, contracts, requirements and `loop` reads, the profiles, the
tests, the vendored kit, skills and tools, and an added, removed or renamed file.
The digest is therefore stronger than the manifest digest it sits beside, which
does not cover the built JavaScript. The SDK's own code is not the bundle's: like
the rest of the install it changes with a GraphLoom upgrade, which no loop blocks
on, and each run records the host build it ran on. A version stamp is code that may show in a
run's outputs or evidence (the plugin's own version); counting its move as
version-only is the point, and a run still records the bundle version it used.
A literal under another name, or a stamp line left at the old version (a sample
quoting a hub version that happens to equal the bundle's), keeps the bundles
different, which errs towards blocking. The one thing the rule cannot tell from
a stamp is a line of that exact shape that moves from the old version to the new
one in the same bump, for example inside a multi-line template string; it then
says the new version where it said the old, which is what a stamp does. The digest names no plugin or graph
notion: it is generic bundle handling in the CLI's hub host, computed by the hub
from the installed files, not read from the manifest.

When a tick finds a manifest that differs from the captured one, the hub computes
the current bundle's version-independent digest; when it equals the captured one
the change is **version-only**: the tick rewrites the capture's bundle record
(under the loop's lock: the new manifest digest and version, the same
version-independent digest, and `previous: { version, manifestDigest,
acceptedAt }`), logs `versionOnly: { from, to }` in its decision log entry and
report, and goes on as an unchanged tick on the installed version; nothing raises
an attention event. A capture a tick accepted is checked again on every later
tick (and by `loop status`): its files must still hash to the accepted
version-independent digest, so a bundle edited in place whose new manifest was
written before the rest of its files cannot pass as version-only and change
afterwards; a mismatch blocks as `bundle changed since add` with the detail
`the bundle's files changed since its version-only change ... was accepted`,
until `loop add --replace` makes a fresh capture. The same check runs after the
evaluator returns, beside the link's path and manifest, so code that lands while
a tick evaluates is never started (`bundle changed during the tick`). Any other difference, a bundle the digest cannot walk (a FIFO
or device, more than 20 000 files, a file over 64 MiB or 512 MiB in all), and a
capture without the digest still block exactly as before. Every tick does this,
dry runs and rehearsals included (the capture is not the ledger). `loop add
--replace` uses the same comparison (section 6.1). Each run pins the bundle it
started on as before.

**Release-accepted changes (11.1).** A hub that was installed from a GraphLoom
release (`scripts/install.sh`, `versions/<V>/`) moves every loop's bundle with
the release, so a tick also accepts a differing bundle when the installed
release vouches for it: the link resolves to
`<install home>/versions/<V>/examples/plugins/<graph>`, and
`<install home>/versions/<V>/release.json` lists that plugin with a
`manifestSha256` equal to the bundle's manifest digest. The tick then rewrites
the capture exactly as for a version-only change (under the loop's lock, with
`previous: { version, manifestDigest, acceptedAt, release }`), keeps the
version-independent digest and leaves `loop.json` alone, so an enabled loop
stays enabled in its mode; its decision log entry and report say
`releaseAccepted: { from, to, release }` and `loop status` prints
`bundle: accepted X -> Y from release R`. The release file is the user's own
installed release, so the security property holds: a bundle changed on disk by
anything else (edited in place, a link pointing elsewhere, a plugin the release
does not list or lists with another digest, files changed after the acceptance)
still blocks as `bundle changed since add`. The rule names no plugin or graph
notion. A loop that needs a profile change after a release (the evaluator
rejects the profile) still blocks, fail closed, and is never silent: see
"Blocked loops are visible".

**Blocked loops are visible (11.1).** An enabled loop whose last counted tick
blocked appears in `loop list` (`BLOCKED: <reason>`), `loop status` (`BLOCKED
since <time>`), `hub status` (`Loop blocked: ...`), the hub's loops summary
(`blocked`) and `graphloom doctor` (a `loop blocked` warning per loop with the
fix; a `loops` pass otherwise), beside the existing once-per-reason
`loop.blocked` attention event in the inbox. The blocked loop starts nothing
until the reason is fixed (the profile, or `loop add --replace`).

*Migration.* A capture made before this release has no version-independent
digest, so its first manifest change still blocks (`loop add --replace` to
accept, which disables an enabled loop as before); that replace, or any add,
records the digest, and later version-only changes are accepted. A hub that
reads a capture with the new fields is this release or later; an older release
reads such a `definition.json` as incomplete (its parser refuses unknown fields),
and `loop add --replace` repairs it after a downgrade.

| Thing | Pinned to | Changes when |
|---|---|---|
| A started run | Bundle digest at its submission | Only by the operator's `hub resume --update-plugin`; the loop never does this |
| A tick's new submissions | The bundle the link resolves to, resolved **once per tick**, so one tick never mixes versions | The operator repoints the link or installs a newer bundle |
| The profile and the definition | An immutable copy captured at `loop add` (`profile.json`, `definition.json`), then again per submission by the hub | Only `loop add --replace`; edits to the source files affect nothing until then |
| The loop store and definition | `schema: graphloom-loop-v1`; migrations run exclusively before ticks, unknown newer format refuses to start, as the hub's `scheduler.json` | A GraphLoom upgrade |

**Upgrade strategy**

1. *Upgrading the plugin or GraphLoom changes only future submissions.* In-flight
   and finished runs keep their pin. The key does not contain the plugin
   version, so an upgrade never re-runs an issue that already has a key.
2. *A stopped run is not moved by the loop.* A failed or blocked key stays
   reserved (decision 13.4). The operator moves it with
   `hub resume <s> --update-plugin`, or unparks the key for a fresh run on the
   new version.
3. *Compatibility check on every tick, before listing.* The loop loads the
   resolved bundle, then asks it to validate the loop's profile and confirm it
   has `loopCandidates` and the profile's `loop` section. A bundle or profile
   the new version rejects makes the tick **fail closed**: no submissions, loop
   state `blocked: <the bundle's reason>`, visible in `loop status`. It does not
   disable itself; fixing the profile or repointing the link clears it on the
   next tick.
4. *Optional guard against surprise upgrades* (parsed by the definition, not
   checked by anything yet, and the repository has no semver range code). A
   loop file may say
   `version: ">=0.17 <0.18"` (a range over the bundle's manifest version). A
   resolved bundle outside it blocks the tick the same way, so an unattended
   loop does not begin using an unreviewed major change when a link is
   repointed.
5. *Hook contract changes.* `loopCandidates` carries a protocol level like
   other plugin callbacks; the loop refuses a bundle whose level it does not
   support, the same fail-closed block.
6. *Service restart or GraphLoom upgrade.* The loop store is durable and the hub
   is the only writer. On start, unfinished intents (section 7) are reconciled by
   key against the hub before the first tick, so an upgrade restart cannot
   duplicate or lose a start.

**Not designed here:** automatically moving live runs to a newer plugin
(`--update-plugin`), and per-run canarying of a new bundle. Both stay operator
actions.

## 12. First loop: hub housekeeping

Status: the graph, its executors, its rehearsals and its loop definition
(`examples/plugins/hub-janitor/loops/hub-housekeeping.json`) are built and shipped
([hub janitor](design-hub-janitor.md)); the hub's timer starts it daily. The text below is the design; where the code differs the janitor
design is the authority.

Finding (checked in the code and `design-run-hub.md`): the hub has **no Docker
daemon of its own**. It uses the host's `docker` from the service `PATH`, only
for docker-confined jobs; `doctor` reports a missing CLI or daemon as a warn.
Around Docker the hub does per-launch work only: run-labelled container cleanup
when a launch drains, and `docker.maxMemory`. Nothing periodic checks the hub's
or Docker's health, and nothing removes what accumulates: stopped containers and
dangling images and volumes from graph jobs, worktrees and run artifacts of
finished runs, rotated logs beyond their caps, installed versions (`self prune`
is manual), terminal queue records (`hub archive` is manual). I found no prune
code in the sources.

So the first loop should be a **housekeeping loop**, which needs no GitHub, no
write token and no model:

- **Graph**: `hub-janitor` ([design](design-hub-janitor.md)), no agent; the host
  effects run in a narrow built-in executor, since ordinary command jobs are
  confined to a run worktree and cannot reach host Docker. It has the
  same shape as any graph, so the loop needs no special case.
- **Candidates**: a time-bucket subject key, `day:<yyyy-mm-dd>`, so the run key
  is `loop:hub-housekeeping:day:<yyyy-mm-dd>:0`. `loopCandidates` returns one
  candidate per day, from `now`, instead of one per issue.
  This means a candidate need not be a forge item; the key is whatever the
  plugin says, so the loop stays generic.
- **Inspect node** (health): the hub's health reply (reachable, submission
  counts and slots), disk headroom where the hub keeps its state, Docker CLI
  and daemon reachable, GraphLoom-labelled containers, and per-category lists of
  terminal and archived submissions. (The first draft also read `doctor` for the
  hub's captured environment; it does not.) A failed probe is recorded as a
  finding in the report; it is not a graph failure.
- **Plan and Apply nodes**, report first, then removal only with `apply: true`:
  stopped GraphLoom-**labelled** containers older than a threshold whose run the
  hub lists as terminal, and terminal hub submissions archived past a per-state
  age so loops cannot fill the hub's queue (design-hub-janitor 7; archiving
  keeps the idempotency tombstone, so a loop key stays reserved). It then purges
  archived runs' files (state directory, worktree and branch) through the hub's
  `hub purge` after a longer age. Old installed versions are not handled
  (`versions-prune` is not built). Defaults to report-only until the profile
  sets `apply: true`. Never touches unlabelled Docker objects, a run that is
  live, blocked or waiting, or a failed run's evidence before its age.

Decided (operator): (1) a housekeeping run takes one of the hub's run slots like
any run, with no exemption; with limit 2 it queues behind a full hub, and the
daily key means a missed day is not caught up in bursts. (2) The first version is
report-only: `apply` defaults to false, and enabling it is a separate profile
change after the reports have been reviewed. Docker cleanup stays in a graph, not
the hub core, since that keeps the hub from growing a housekeeping duty.

## 13. Decisions (operator)

1. An issue that has any PR (open, merged, or closed) is skipped: the graph's
   delivery step refuses it, and the key stays reserved.
2. The same subject under two loops is not "the same": loop name is part of the
   key, and the loop does not coordinate across loops.
3. First release: the loop is hosted by the hub. The engine is a shared library
   (`packages/loop`) with the sink as a seam, so a standalone host (direct sink,
   one-shot `loop tick`) can follow later. Not in the first release.
4. The graph handles its own failure and retry (supervisor, hub automatic
   resume). The loop never reruns a failed or blocked run, and has no
   failure-count parking: a failed key stays reserved until the operator acts.
5. The first loop is hub housekeeping (section 12): a `hub-janitor` graph that
   uses a normal run slot and starts report-only.

## 14. The `loopCandidates` hook protocol

A bundle's `loopCandidates` hook answers "what could this loop start now?". It is
a pure callback in the bundle's isolated plugin-host child, as `prepareTask` and
`advance` are: no files, no processes, no network, no clock. Because listing
needs forge reads whose results steer the next read, the call is **stateless and
multi-round**: the hook may answer "I need these reads first", the loop's
evaluator performs them, and the hook is called again with the results.

### 14.1 Ownership

| Part | Owns |
|---|---|
| `@graphloom/sdk` | The types and `validateLoopReply`; no forge vocabulary |
| Bundle | The hook; which reads it may ask for (manifest); what a candidate is |
| Evaluator (`graphloom loop evaluate`, a CLI child) | Loads the bundle in the plugin host, runs the reads, enforces limits, records the transcript |
| `packages/loop` engine | Applies the loop checks to the candidates (section 7); never sees a read |
| Hub | Runs one evaluator child per tick under the launch containment rules; never loads plugin code |

### 14.2 Shapes

```ts
interface LoopCandidatesInput {
  protocol: 1;
  profile: unknown;           // the parsed profile JSON, unread by the loop
  now: string;                // one UTC instant per tick, the same in every round
  round: number;              // 0 first
  results: LoopReadResult[];  // the previous round's reads, same order; [] at round 0
  notices?: true;             // this GraphLoom takes notices (below)
}

type LoopCandidatesReply =
  | { refused: string }                              // profile or usage error, shown as is
  | { reads: LoopRead[] }                            // call me again with these results
  | { candidates: LoopCandidate[]; skipped?: LoopSkipped[]; notices?: LoopNotice[] };

interface LoopRead { id: string; executor: string; input: Record<string, unknown> }
interface LoopReadResult { id: string; ok: boolean; output?: unknown; error?: string }
interface LoopCandidate { key: string; taskArgs: string[]; observedState?: string; exclusive?: string; group?: string }
interface LoopSkipped { key: string; reason: string }
interface LoopNotice { id: string; text: string }
```

- `key`: at most 200 characters from `[A-Za-z0-9:._#/@-]`, unique in the reply.
  The loop treats it as opaque; it is the `<subject>` of the run key.
- `taskArgs`: at most 16 strings of at most 512 characters, substituted for
  `{args}` (joined with spaces) in the definition's `task.request`. They are not
  passed to `prepareTask`, which cannot serve a graph that needs no repository.
- `observedState`: reserved, ignored in v1 (section 7).
- `exclusive`: an exclusivity group name. At most one candidate of a group starts per tick, in candidate order, and only one that can start (a key the hub already knows, a held subject or a cap does not use the slot); the others are skipped as `deferred: one "<group>" start per tick (<subject> started first); offered again next tick`, not stopped. The loop compares the name and knows nothing else about it (pr-maintain puts its real merges in one group, so a repository that requires up-to-date branches gets one merge per tick).
- `group`: an opaque group name of 1 to 200 characters from the key alphabet (the review graphs use `pr:<owner>/<repo>#<N>`), naming the one resource several subjects share. With the definition's `limits.maxLivePerGroup: n`, the loop starts no candidate while `n` runs of its group are live or queued **for this loop**, counting the starts of the same tick; the candidate is skipped, not stopped, as `waiting: 1 run of group "<group>" is live (<submission> (<state>)); maxLivePerGroup 1; offered again when it has ended`, and the next tick offers it again once the older run has ended. The loop records the group with the intent (`state.json`, `group`), so the runs that count are found across ticks and restarts: a record counts while the hub knows its key as queued, running or waiting (or while its submit has not landed yet); a blocked run waits for the operator and holds nothing (as in `maxLiveRuns` under `hold: "subject"`), and an ended or archived one is over (a recorded settlement does not matter: a blocked run the operator resumed is live again). The check comes after a held loop and a held subject and before the exclusivity group and the caps, so a waiting candidate uses no slot. The loop compares the name and knows nothing else about it: the plugin's hook supplies it as data, the hub learns nothing (a submission still has its one subject, [run hub §3.4](design-run-hub.md)). The limit is **per loop**, not across loops: each review graph has its own loop, and the rule wanted is one live review per pull request *and graph* (a pull request's intake review and code review are different graphs and may run side by side, as may a branch update, [PR triage §6.3](design-pr-triage-loop.md#63-several-loops-on-one-pull-request)); a limit across loops would need the hub to relate submissions of different graphs, which is exactly the plugin notion the hub must not have. Without `maxLivePerGroup` a candidate's group is ignored.
- **Order is priority.** The engine starts the first survivors up to
  `maxStartsPerTick`; the hook should return the oldest work first.
- At most 500 candidates per reply. Beyond that, the reply is refused as
  malformed, so a profile that matches too much fails visibly.
- `skipped` (optional, only beside `candidates`): subjects the hook looked at
  and does not offer this tick, each with its reason, so an operator sees why
  a subject waits. At most 500; `key` as a candidate's, unique, and never also
  a candidate; `reason` one line of 1 to 512 characters. The engine records
  each as a skip decision with that reason, after the candidates' decisions
  (in the decision log, the tick file and `loop status`'s latest decision per
  subject); it never starts one and it uses none of the caps. The bundle owns
  what a reason says; the loop shows it as is. Being optional, it leaves
  protocol 1 as it was: a hook that names no skips replies as before. An
  evaluator older than this field refuses a reply that carries it as
  malformed (a blocked tick naming `unknown property "skipped"`), so a bundle
  that uses it needs this GraphLoom or later.
- `notices` (optional, only beside `candidates`): things the operator should look
  at for which there is no run to start, at most 20. `id` is 1 to 200 characters
  from the key alphabet, unique in the reply; `text` is one line of 1 to 1000
  characters with no control or invisible formatting character (an escape, a line
  separator, a direction override), since it reaches the operator's terminal as it
  is. Anything else is a malformed reply. The loop compares the id, shows the text
  and knows nothing else about either. The hook repeats a notice on every tick for
  as long as it holds; the hub raises it once (`loop.notice`, section 8.2).
  The hook sends notices only when its input has `notices: true`: a GraphLoom older
  than the field does not set it and refuses a reply that carries it, so a bundle
  written that way runs there as before, without the notices, and its ticks are not
  blocked. A bundle that never sends any is unaffected by a GraphLoom that takes
  them. The transcript records `notices: true`, and a replay tells the hook what the
  recorded tick told it, so an older transcript still reproduces.

### 14.3 Reads

- `executor` must be listed in the manifest's `loop.reads` and be a
  **read-effect** executor (`effect: "read"` in its definition, such as
  `graphloom.github/list-issues`). The evaluator refuses a declared executor
  that is not read-only, so a hook can never write.
- `input` is checked by the executor's own `inputSchema`; a rejection becomes
  `ok: false` with its message, not a thrown error.
- `id` is unique in the tick. The evaluator returns results in request order and
  runs a round's reads sequentially, so the transcript is deterministic.
- The hook child is **confined** (section 14.9), so "the hook never receives
  credentials" is enforced, not promised.
- Credentials come from the runner config's `github.tokenEnv`, read by the
  evaluator from its own environment (the hub service's captured one). The hook
  never receives them, and a result never contains them.
- **The evaluator must not reuse `cli-runner.ts` unchanged.** There,
  `github.writeTokenEnv`, when set and present in the environment, *replaces*
  the read token and allows write executors for the whole runner. The evaluator
  builds its own GitHub-only runner from the config with `writeTokenEnv` (and
  `pushTokenEnv`, the push executor's token) ignored, so no write token is ever read and `allowWrites` is never set,
  whatever the runner config holds. The job it submits also carries
  `effect: "read"`, which the runner enforces against the executor's declared
  effect (`packages/sdk/src/executor.ts`), a second guard.

### 14.4 Limits (fail closed)

| Limit | Default | On exceed |
|---|---|---|
| Rounds | 5 | Tick blocked: "no candidates after 5 rounds" |
| Reads per round | 8 | Reply refused as malformed |
| Reads per tick | 20 | Tick blocked |
| One result's bytes | 256 KiB | That read's result becomes `ok: false, error: "result too large"`, for the hook to handle |
| All hook replies' and results' bytes | 1 MiB (counted once each, in bytes of their JSON form) | Tick blocked |
| One hook reply's bytes | 256 KiB | Tick blocked ("hook reply too large"); a legitimate reply is far smaller, and 500 candidates with long args can exceed it by design, so a profile that matches that much fails visibly |
| Wait a read may ask for (`retryAfterMs`) | capped at 24 h | The cap applies; see 14.5 |
| One hook call | 10 s | Tick blocked with the plugin host's timeout message |
| One read | the executor's own timeout (30 s) | `ok: false`, for the hook to handle |
| The whole evaluation | 5 min | Tick blocked |

"Tick blocked" means: no submissions this tick, loop state `blocked: <reason>`,
shown by `loop status`, cleared by the next tick that succeeds. A thrown error,
a malformed reply, or a failed `validateLoopReply` block this way and name the
bundle's message (the hook's own timeout reads "hook timed out after N ms at
round R"). A `refused` reply is a separate outcome, `refused`, with the
bundle's reason cut to 4096 characters; the loop shows it as `blocked: <reason>`
in `loop status`. Any other failure inside an evaluation, including a value
too deeply nested to copy, is a blocked tick `evaluation failed: <message>`.

### 14.5 Rate limits

There is no GitHub-specific class for the loop to match, and none is needed. A
rate-limited GitHub read already comes back as a failed `JobResult` with the
generic `retryAfterMs` ("a failed executor's requested wait before retrying it,
e.g. a rate limit", `packages/runner/src/types.ts`); the executor sets it from
GitHub's `retry-after` or `x-ratelimit-reset` headers
(`executors/github/src/client.ts`, `failure()` in `executors.ts`). The
evaluator therefore treats **any failed read that sets `retryAfterMs`** as a
deferral signal for any executor, not just GitHub's:

- The tick ends `deferred until now + min(retryAfterMs, 24 h)`, with no submissions. The
  hook is not called again that tick, and the next tick before that time does
  not read.
- Other failures reach the hook as `ok: false` with the summary, and the hook
  decides.

Pagination bounds the reads per tick (a profile's `since` and `labels.none` apply
after listing and do not narrow it; only a single `labels.any` label or the
assignee does on GitHub's side, and the 800-item cap counts pull requests); each
tick lists the full matching set again, since the hook is stateless and the engine drops
keys it already has (section 7). Passing known keys to the hook to save reads is
a later optimisation.

### 14.6 Transcript and replay

The evaluator records, per tick, `rounds: [{ reads, results (bounded), reply }]`
and `now` in its transcript; the transcript does not hold the bundle digest. The
hub's per-tick log entry does, with the manifest version (section 6.1), and
`loop status` cites its latest decision per subject.

- `loop evaluate --replay <transcript>` runs the hook on recorded results with no
  network and fails if its replies differ, which is how a plugin update's effect
  is checked.
- Tests use recorded transcripts as fixtures, as rehearsal replays recorded
  GitHub reads.
- The hook must be deterministic in its input; `now` is the only clock.

### 14.7 Bundle declaration and protocol level

```json
"loop": { "protocol": 1, "reads": ["graphloom.github/list-issues"] }
```

in the manifest, generated from `describe()` like other capabilities. No `loop`
key means the bundle cannot be looped. The engine supports protocol levels it
lists; a bundle at another level blocks the tick (section 11, item 5). Adding a
read to `loop.reads` changes the manifest digest, so a bundle update that widens
what a loop may read is visible to the operator.

### 14.8 Worked examples

- **hub-janitor:** round 0 replies `{ candidates: [{ key: "day:<date from now>",
  taskArgs: [] }] }`. No reads.
- **issue-fix:** round 0 replies `reads: [{ id: "first", executor:
  "graphloom.github/list-issues", input: { owner, repo, state, assignee, perPage: 100,
  maxPages: 1 } }]` from the profile's `issues` and `loop` sections (`labels` only when
  `loop.labels.any` has one label). A round sees only the previous round's results, so
  pages cannot be accumulated one a round: round 1 replies candidates when the first page
  is complete, else reads pages 1 to 8 afresh (four reads of two pages), and round 2
  replies with them all, or refuses a listing that still is not complete. Candidates:
  pull requests dropped, `labels.any`/`none` and `since` applied, oldest first, key
  `github:<owner>/<repo>#<n>`, `taskArgs` the issue reference `owner/repo#N`.
- **issue-fix selection rules (0.27.0):** with any of the profile's
  `loop.skipBlocked`, `loop.skipUmbrellas` or `loop.milestones: "in-order"`
  set, the round that has the complete listing replies `reads` instead of
  candidates: `graphloom.github/list-issue-relations` for the listed issues
  (more than 700 after the filters is refused, never cut, since a skipped
  issue stays listed and one past a cut could be what the rest wait for) in
  reads of 100 (`rel1`..`rel7`: each issue's state, creation
  time, milestone, `blockedBy` and sub-issue count, one GraphQL query per read)
  and, for the milestone rule, `graphloom.github/list-milestone-open-issues`
  (`milestones`: every milestone with its due date, its open issue count and
  its five oldest open issues). The next round answers from those reads alone,
  in the listing's order:

  ```json
  { "candidates": [{ "key": "github:acme/app#44", "taskArgs": ["acme/app#44"] }],
    "skipped": [
      { "key": "github:acme/app#10", "reason": "blocked by #20 (open)" },
      { "key": "github:acme/app#11", "reason": "umbrella: 15 sub-issues" },
      { "key": "github:acme/app#42", "reason": "milestone M3 waits for M2 (open: #44, #41)" },
      { "key": "github:acme/app#43", "reason": "no milestone: waits for M2 (open: #44, #41)" } ] }
  ```

  Four rounds and at most 13 reads with a wide listing, within the limits of
  14.4; a failed, incomplete or malformed rules read throws (a blocked tick),
  and a rate-limited one defers, so a rule never picks on a partial answer
  ([issue-fix design](design-issue-fix-graph.md#looping-listing-built-in-0190-triage-built-in-0200)).
- **Refusal:** a profile with no `loop.assignee` replies `{ refused: "profile
  <p> has no loop.assignee" }`.

### 14.9 Where it runs

The evaluator is an internal CLI subcommand, so the hub runs it as a child and
receives one JSON result. The hub core stays free of plugin code and GitHub
vocabulary: the child loads the bundle, never the hub.

**Built (slice 3): `runContained`.** The Linux hub driver's `runContained(spec)`
runs one one-shot child in **its own cgroup** `<cgroupRoot>/e-<uuid>`, holding no run
slot: it creates the cgroup, writes `memory.max` (default 512M, hub.json
`loopEvaluatorMemory`; `max` for none) and `memory.oom.group=1` with the same
`applyMemoryLimits` a launch uses, spawns the child, **moves it into the cgroup, and
only then writes its start line** (the same gated start as a launch's bootstrap: the
child blocks on stdin and does no work, reads no bundle and loads no config before
the line, and exits when stdin ends without one). After a wall-clock timeout (6
minutes) or more than 8 MiB of stdout the hub writes `cgroup.kill`, and after every
run it kills the group again (a grandchild holding a pipe cannot outlive the child),
verifies the cgroup is no longer populated, reads `memory.events` (`oom_kill`,
`oom_group_kill`) and removes it. The result is `{ exitCode, signal, stdout,
stderrTail (8 KiB), timedOut, outputTooLarge, oomKilled }`. It **fails closed**: a
host without a writable delegated cgroup (or without the memory controller when a
limit is asked) throws `containment unavailable`, nothing runs, and the tick is
`blocked: evaluator failed: containment unavailable: ...`; a driver without the
method is the same. `hub.json` `loopEvaluators` (1 to 8, default 1) caps the
children running at once across all loops (a FIFO semaphore in the host); the
evaluator's memory counts against the service's `MemoryMax`, which `hub service
--limits` derives from the launch limits plus a fixed headroom, so a deployment that
raises `loopEvaluators` or `loopEvaluatorMemory` should set `serviceMemoryMax`.
**The statement that the hub's other CLI children (the doctor, observe, cleanup) run
with the same memory limit and containment is false and stays so**: they are plain
`execFile` calls inside the hub's own leaf cgroup. Only the evaluator child is contained this
way; a launch's bootstrap is no longer a hub child at all but a systemd unit of its own
([run hub §6](design-run-hub.md#6-launch-containment-and-restart)).

The hook's confinement binds the bundle, node, the worker and **two package closures**: the
worker's (the hub's own version) and the plugin entry's (its resolved dependencies). A hub still
running version N while an install has moved `current` to N+1 loads the N+1 bundle, whose
`@graphloom/sdk` lives only in the N+1 tree; without the entry's closure the tick would be
`blocked: ... Cannot find package '@graphloom/sdk'` until the hub restarts.

A hub that stops kills its evaluator child, and the tick is `interrupted`, not blocked (section 6.1, "A tick the hub's stop cuts
off"). A hub that is killed (SIGKILL, a crash) cannot kill its evaluator child. The child polls its parent process id once a second
after its start line and exits when it changes (`watchParent`), so it does not run beside the evaluator of the restarted hub. The
child's cgroup directory is left empty and is not removed by a restart.

**The child, `graphloom __loop-evaluate`** (internal: in no help and no skill):
`__loop-evaluate <graph> --out <dir> --profile <file> --now <iso> --bundle <resolved
dir> --bundle-digest <sha256> --loop-name <name> --json`. It waits for the start
line, then runs `loop evaluate` on `<out>/plugins/<graph>`, **refusing to start**
unless that link resolves to `--bundle` (never another path, an identical copy
included) and the manifest read there hashes to `--bundle-digest`. It prints exactly
one line of JSON, `{ outcome, transcript }` (or `{ error }`), with `loop evaluate`'s
exit codes (0 candidates, 1 could not run, 2 refused, 3 blocked, 4 deferred); the
host checks the outcome against the exit code and bounds the candidates. `--loop-name`
names the loop for the read host (it was the graph id). Its environment is the hub's
run environment (the runner config's path, the read token its `github.tokenEnv` names)
**without the variables `github.writeTokenEnv` and `github.pushTokenEnv` name**, without the hub's socket and
state variables; an unreadable runner config blocks the tick, since the write
token's name would then be unknown. The hook child inside it stays bubblewrap-confined
as below.

**A host for read executors outside a run exists** (checked in
`apps/graphloom/src/cli-runner.ts`, `apps/graphloom/test/github-runner.ts`):
`createBuiltinExecutorRunner` with `githubExecutorPackage` and `githubBinding`
gives a `Runner`, and `runner.runJob(job, ctx)` runs a read. The test helper
`runGitHub` submits it as a `command` job with `readOnly`, an
`executor: { id, version }`, the `input`, and a context of `runId`,
`operationId`, `generation`, `worktreePath` and `artifactDir`. For the evaluator:

- It builds a GitHub-only runner (section 14.3): the CLI runner as composed
  today needs a runner config with `allowUnrestricted: true` for its coding-agent
  harnesses, which a read does not need.
- The context fields are required but a read touches no workspace: the
  evaluator makes one empty scratch directory per tick for both paths and a
  synthetic `runId` (`loop-<name>-<tick>`); `operationId` counts reads.
- A `JobResult` maps to a `LoopReadResult`: `status: "ok"` gives `ok: true` and
  `output` the first evidence item's payload (the `github` object, as
  `githubEvidence` reads it); anything else gives `ok: false` with `summary`.
- The real GitHub package runs sandboxed (read-only closure, no writes), so
  reads keep that confinement. **Still to confirm at build time:** that the
  sandbox does not need the scratch directory mounted for a read-only job.

**The hook child runs confined.** A plain plugin-host child is not a scope: it
runs as the operator, so a hook could read `/proc/<parent>/environ` (the
evaluator's token), token files in the home directory, or open a socket
(verified by a hostile fixture). `graphloom loop evaluate`, and only it, spawns
the hook child under bubblewrap through an opt-in `launcher` on
`createChildPluginHost` (the controller and `task new` are unchanged):

- Own pid, net, ipc, uts and cgroup namespaces; a private `/proc` and `/dev`; an
  empty tmpfs `/tmp` as the working directory; the root remounted read-only;
  `--cap-drop ALL`, no new privileges, `--new-session`, `--die-with-parent`.
- Read-only binds of only: `/usr` and the library links, `/etc/ld.so.cache`, the
  node binary, the worker module with its package closure, and the bundle.
  Nothing else exists in the sandbox: not the home directory, `/etc`, the
  working directory, the bundle's siblings, or inherited file descriptors.
- Environment cleared to `PATH` (its value is visible; a P2 information leak).
- It is not `confineWorker`, which binds `/` read-only and so leaves every file
  readable; the repo's `confinementUnsupported` and `packageClosure` are reused.
- **Fail closed:** where bubblewrap is missing or cannot create the namespaces,
  `loop evaluate` exits 1 naming the cause. There is no flag to run unconfined.
  `--replay` is confined too, since the hook runs there. The probe proves a
  mount and pid namespace can be created, not `--unshare-net`; a bwrap that
  fails at spawn time still exits 1 and never runs unconfined.
- Not limited: memory and process count inside the sandbox (the host's timeout
  of 10 s and the pid namespace bound a fork or memory bomb), and nested user
  namespaces are allowed. Candidates for later hardening.
- The read host's GitHub executor keeps its own runner sandbox; this
  confinement is for the evaluator's hook child.

**Command surface.** `graphloom loop evaluate <graph> [--out] [--profile]
[--runner-config] [--now] [--replay <file>] [--json]`. Exit codes: 0 candidates
(or a replay that reproduced), 1 could not run (usage, bundle not loopable, no
runner config or token, confinement unsupported, replay differs), 2 refused,
3 blocked, 4 deferred. `--json` prints `{ outcome, transcript }`, a replay
verdict `{ replay: { ok, ... } }`, or `{ error }`; human text goes to stderr.
A bad `--now` is a usage error. `--replay` accepts a transcript or a `--json`
output, a regular file up to 16 MiB; profiles are size-checked before reading.
SIGTERM and SIGINT close both hosts and exit 143 or 130.

### 14.10 Verification

- `validateLoopReply`: every refusal (extra property, bad key, duplicate id,
  over a limit, non-listed or non-read executor).
- Evaluator with a scripted hook and fake executors: multi-round, pagination,
  result-too-large, rate-limit deferral, each limit, `refused`.
- Replay: a recorded transcript reproduces; a changed hook fails the replay.
- Credentials: a hook that echoes its environment or input sees no token.
- Issue-fix and janitor hooks against fake GitHub and no reads respectively;
  issue-fix's selection rules against the fake's `blockedBy`, sub-issues and
  milestones, and the engine recording a hook's `skipped` as skip decisions.

## 15. Open items

Done: the hook protocol (`validateLoopReply`, the stateless multi-round
`loopCandidates`), the evaluator and `graphloom loop evaluate`, the runner-backed
read host, the hook's bubblewrap confinement, repository mode `none` with the
controller-owned private repository, worktree release by archive followed by
`hub purge`, and the first loop's graph, the hub janitor, with its executors,
runner grant and rehearsals.

Remaining:

1. **Hub-hosted timer** (done: all five slices). The definition's `task`
   field, the on-disk layout, capture and status, and `loop add|list|status|rm`
   through the hub's routes (slice 1); the dry-run tick path with an injected
   evaluator, `Hub.lookupKey` and `Hub.countLive`, the decision log and tick
   files, `loop tick --dry-run|decisions|unpark` (slice 2, section 6.1); the real
   evaluator as a contained child (`runContained`, `__loop-evaluate`, section
   14.9), live ticks with write-ahead intents, task building, preflight, the
   in-process submit and startup recovery, and `loop enable|disable`
   (slice 3); the scheduler (`nextDue`, a 30 s timer, the evaluator cap, the
   schedule in `loop.json`), the kill switch (`loop disable --all`, `POST
   /v1/loops-all/disable`), rehearsal mode (`loop enable --rehearsal`, a separate
   store `loops/<name>/rehearsal/state.json`, rehearsal submissions) and the
   `loops` summary of `/v1/health` (slice 4, section 6.1); and the janitor as the
   first loop, the shipped definition `hub-housekeeping.json` (slice 5, section 12;
   the operator's migration off the systemd timer is in the
   [janitor design](design-hub-janitor.md#daily-the-hub-loop)). A loop and a
   systemd timer submitting the same day skip whichever submits second (the
   key's idempotency: the loop sees the key and starts nothing, the timer's
   submit is refused as a key conflict), after which the timer is removed.
   Loops for repository graphs: built (section 6, runner config `repositories`).
2. **The issue-fix hook** (partly done: `loopCandidates` for issue-fix, with the
   profile `loop` section and the `assignee` read, in issue-fix 0.19.0, tested
   through the real evaluator against a fake GitHub; and the Triage step, in
   issue-fix 0.20.0, which ends a run for an issue with a pull request, open,
   merged or closed, as a successful skip, decision 1). The loop file and `graphloom loop add`
   for issue-fix work now (item 6); remaining: the run ledger and the sink.
3. **Hook protocol follow-ups**: generate the manifest `loop` key from
   `describe()` (today a bundle author writes it; only the CLI validates it, the
   controller and intake do not), and harden the hook sandbox with memory and
   process limits (section 14.9). A sandboxed read needs no mounted scratch
   directory (checked).
4. **Repository mode `optional`** (a folder as the workspace, snapshotted):
   refused until a graph needs it, janitor design open point 1.
5. **New `graphloom.github` reads** (done): `assignee` on `list-issues` and
   `list-issue-timeline`, for the issue-fix Triage step (issue-fix "Looping").
6. **Runner config `repositories` map** (done: slug to local path, section 6).
   Remaining: enforcement of the loop file's `version` guard.
7. **Worktree of a Triage-skipped issue** stays until its run is purged by the
   janitor on age.
