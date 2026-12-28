---
name: graphloom-hub
description: Drive GraphLoom runs through the run hub, the operator's systemd user service that queues submissions under a concurrency limit and continues them automatically. Checks the hub is reachable (never starts it), submits a checked task with graphloom hub submit (and rehearsals with --rehearsal), reports status with hub list and hub inspect panels, reads the events that need the user (hub inbox, one hub wait) and acknowledges them, summarizes a stretch of time with hub digest ("how did the loops do"), pauses, cancels, resumes (with --approve, --decline, --answer, --reconciled, --recheck, --update-plugin, --upgrade remedies the user chose), reads launch logs, sets the concurrency limit, archives and purges, searches past submissions with hub list filters, and runs one-shot loop commands (status, decisions, tick, release, unpark, enable, disable). Every control action only on the user's yes; never diagnoses, fixes or answers a run's questions. Use when the user wants to submit, check, stop, resume or find runs on the hub.
---

# Drive runs through the GraphLoom hub

The hub (`graphloom hub serve`) is the operator's systemd user service. It
keeps a durable queue of **submissions**, runs at most `maxConcurrentRuns` at
once (one **run slot** each), and continues a run by itself after a provider
cooldown or transient failure, within its retry policy. A submission keeps one
run id across every resume.
Every `graphloom hub` command talks to it over a Unix socket
(`$XDG_RUNTIME_DIR/graphloom/hub.sock`; `GRAPHLOOM_HUB_SOCKET` names another).

## Hard rules

- **Never start, stop or restart the hub.** No `graphloom hub serve`, no
  `systemctl --user start|stop|restart`: it is the operator's service; when
  unreachable, say so and give the operator the command (section 1).
  Nor `graphloom hub drain` (stops every run, then the hub).
- **Control only on a yes.** `hub submit`, `hub pause`, `hub cancel`,
  `hub resume`, `hub limit`, `hub policy`, `hub archive`, `hub purge`,
  `hub inbox --ack` and the loop commands other than `status`, `decisions`
  and `tick --dry-run` change what runs or what is pending. Show the exact command and run it only after the user
  says yes to it. `hub cancel` and `hub purge` cannot be undone. `hub limit`
  affects every queued run.
- **Report; never diagnose, fix or answer.** On a blocked, failed or paused
  submission, quote its blocker and ask the user what to do; offer
  graphloom-triage for a diagnosis. Never answer an approval or a question the
  run asks, never pass `--reconciled` without the user having reconciled,
  never renew a retry allowance or raise a budget on your own.
- **No placeholder reaches a run.** Task-writing rules are graphloom-run's
  (an unfilled `<...>`, `TODO`, `TBD` is a question for the user).
- Ask before anything outward-facing (push, pull request, issue, release).
- Never print or ask for a token or secret. A hub run gets its tokens from
  the hub service's environment, not from your shell.
- Read run state only through `graphloom hub status|list|inspect|inbox|wait|digest`,
  `graphloom inspect`, `graphloom stats` and `graphloom wait`;
  never edit `state.json` or the hub's `scheduler.json`.
- Use only commands and flags `graphloom --help` and `graphloom hub --help` list.
- Never decide liveness with `pgrep`, `ps | grep` or `kill -0`: the hub's
  and the run's recorded states are the truth.

## 1. Is the hub reachable?

```sh
graphloom hub status
```

Exit 0: the hub answers with no fault: `Hub <id> · healthy`, version,
`Limit <n> · occupied <n>/<limit> · queued <n>`, per-state counts. Quote any
`... error:`, `Installed: ...` (the operator's `graphloom hub service
--refresh` is due), `Restart pending ...` or `Loop held:` line.

Exit 3: the hub is `FAULTED` (persistence or reconciliation, `Fault: ...`) or
shutting down, and admits nothing new until the operator fixes it; quote it.

Exit 1 (`cannot reach hub at <socket>`): no hub serves that socket; the
operator starts the service, for example:

```sh
systemctl --user status graphloom-hub.service
systemctl --user start graphloom-hub.service
```

(`journalctl --user -u graphloom-hub.service` says why it stopped).
Meanwhile a run can start directly with graphloom-run; the user chooses.
`--json` gives `reachable` and `healthy`.

## 2. Submit a run

**Write and check the task** as graphloom-run sections 1 and 2 say (fresh
base, `graphloom task new` for graphs that prepare their own task,
`graphloom check task.yaml`, `graphloom doctor --task task.yaml`); confirm it
with the user.

**The hub does not take your shell's environment.** Command jobs, agent CLIs
and logins, and the runner config's token variables (`github.tokenEnv`,
`writeTokenEnv`, `pushTokenEnv`) come from the **hub service's environment** (its `PATH` is
the default toolchain; a task's `toolchains:`, such as `go: from:go.mod`, overrides it per run). `graphloom hub doctor --task task.yaml` runs the doctor's
checks inside the hub: exit 1 means one fails there even if `graphloom
doctor` passes in your shell. `graphloom hub status` names the hub's `PATH`
head, where `claude`/`codex` resolve, the token variables set, a `Warning:`
per missing agent CLI. On a failure, quote it: the operator refreshes the
service's environment (`graphloom hub service --capture-env`,
`--token-env-file` for tokens, then a restart; never you), or the run starts
directly with graphloom-run. A missing `CLAUDE_CONFIG_DIR`/`CODEX_HOME`
fails agent jobs with `401 … OAuth access token is invalid`; name it, don't
retry.

**Submit** with a key that names the work, so a retry after an uncertain
reply never makes a second run, and record the submission beside the task:

```sh
graphloom hub submit task.yaml --key fix-widgets-42
mkdir -p .graphloom-watch
printf '%s\n' <submission-id> > .graphloom-watch/submission
```

First the hub runs that doctor for the task (**preflight**): a failing check
refuses the submission (exit 1, `preflight refused ...`, each check with its
`fix:`), queuing nothing; quote it as above. `--no-preflight` only when the
user asks. stdout is the submission as JSON (`id`, `runId`, `state`). After a lost reply, rerun with the
same key: the same task returns the same submission; another task with it is
refused. Without `--key` every submit is a new run. For an issue add
`--subject github:<owner>/<repo>#<n>`, as loops do: while another submission
holds it the hub refuses, naming it; report that (`--force-subject` only on a
yes). Inputs are captured at submission; later edits change nothing.

**Listen** as graphloom-watch says (`graphloom hub wait --submission <s>
--until done`). The run's state directory is
`~/.local/state/graphloom/hub/runs/<runId>` (`$XDG_STATE_HOME` or the hub
config's `directory` moves it).

### 2.1 Rehearse through the hub

To exercise the hub or a graph's journey with no model call, submit a
**rehearsal** (on a yes), queued and run on `graphloom rehearse`'s stand-ins:

```sh
graphloom hub submit task.yaml --rehearsal --scenario operator --commands stub --offline
```

`--scenario`, `--commands`, `--offline` (no GitHub: recorded reads) and
`--stop-at <stage>` need `--rehearsal`. Its key is scoped apart; it takes a
slot. `hub list` marks it `[rehearsal <scenario>: <verdict>]`; quote the
blocker of a `not-ready`. A rehearsal never posts. `--stop-at` stops once that
stage is accepted (`blocked`, verdict `ready`); a plain `hub resume` on a yes
continues it on the stand-ins.

## 3. Status

| State | Means |
|---|---|
| `queued` | Waiting for a slot (or its eligible time) |
| `starting`, `running` | Holds a slot; the run is launching or working |
| `exiting` | Holds a slot; run final, launch still exiting (killed after 2 min); not `--state running` |
| `stopping` | A pause or cancel is draining the run |
| `waiting` | Stopped safely; the hub continues it at `Next eligible` by itself (cooldown or automatic retry). Nothing to do |
| `paused` | Held by an operator `hub pause`; holds no slot |
| `blocked` | Needs a person: an approval or question, reconciliation, budget, pin drift, a failed launch, a spent retry allowance, or cleanup it cannot confirm; the blocker says which |
| `succeeded`, `failed`, `canceled` | Terminal; `succeeded (skipped)`: nothing delivered, quote `result:` |

```sh
graphloom hub inspect <submission>
graphloom hub inspect <submission> --panel overview --panel topology
graphloom hub inspect <submission> --panel usage
graphloom hub inspect <submission> --panel stages --panel jobs --panel activity
graphloom hub inspect <submission> --panel job --job <operation-id> --attempt 2
graphloom hub inspect <submission> --panel output --job <operation-id>
```

`<submission>` is the submission or run id. Default panel `overview` (status,
graph, stage and attempt, `Blocker`, `Next eligible`, slots);
`topology`: live path and declared graph; `stages`, `jobs`: progress; `usage`:
budgets, model calls, tokens, CPU/memory; `activity`: recent events; `job`,
`output`: one job (`--job`, an operation id from `jobs`). In chat use
`--format markdown`; `--format json` for `jq`. A truncated panel names the
`--cursor <cursor>` that continues it. `hub list`'s line is usually enough;
open panels on request.

`graphloom hub watch [<submission>]` is the user's live view and never exits:
suggest it. One snapshot: `graphloom hub watch <submission> --once --plain`.

## 4. Logs

```sh
graphloom hub logs <submission>
graphloom hub logs <submission> --stream stdout
```

The running (else latest) launch's stderr (default) or stdout, bounded;
`--launch <id>` names an earlier one. `--follow` never exits: suggest it to
the user, never run it.

## 5. Stop: pause or cancel

| | `graphloom hub pause <submission>` | `graphloom hub cancel <submission>` |
|---|---|---|
| Running work | Stopped cooperatively at a safe point, drained | Stopped and drained |
| Afterwards | `paused`; no slot; no automatic resume | `canceled`, permanently |
| Continue | `graphloom hub resume <submission>` | Only with a new submission, which is a new run |
| Kept | Run state, worktree, budgets | Run state and worktree (no run continues them) |

Pause is what the user usually means by "stop". Both reply at once (stderr:
`command id: <id>`), show `stopping` until drained, and win over a scheduled
automatic retry. On a hub run `graphloom stop` is `hub pause`.

## 6. Resume

```sh
graphloom hub resume <submission>
graphloom hub resume <submission> --approve <approval-id> --input <name>=<value>
graphloom hub resume <submission> --decline <id> --reason "<why>"
graphloom hub resume <submission> --answer <question-id> --text "<answer>"
graphloom hub resume <submission> --reconciled
graphloom hub resume <submission> --recheck <requirement>
graphloom hub resume <submission> --update-plugin
graphloom hub resume <submission> --update-executors
graphloom hub resume <submission> --upgrade
graphloom hub resume <submission> --supervisor <harness>
```

A plain resume lifts a pause or asks for another attempt, queued behind ready
work, never past the limit. A remedy means what it means for `graphloom
resume` (graphloom-triage), applied once by the run's owning GraphLoom under
the run lock:

- `--approve <id>` (with each declared `--input <name>=<value>`),
  `--decline <id>` and `--answer <id> --text` record the user's decision on a
  declared approval or the user's answer to the question a supervisor stop
  asked (`openQuestion`; the run continues from its state). Only the user
  decides and words the answer. Never guess.
- `--reconciled` only after the user reconciled the worktree and external
  state; `--recheck`, `--update-plugin`, `--update-executors`, `--upgrade`,
  `--supervisor` only for the cause triage found.
- `--update-plugin` takes the plugin the task's `plugins/<graph>` link names
  when the hub accepts it, as `graphloom resume --update-plugin` does. To move
  a blocked run to a newer plugin, on the user's yes: install the newer
  GraphLoom (`graphloom upgrade` restarts the hub on it; runs keep running); repoint the link if it names the old `versions/<old>/...`; then
  `graphloom hub resume <submission> --update-plugin` (`--upgrade` moves the
  run's GraphLoom too); a loop's run follows the loop's link. A `notice`
  says when nothing is newer. A refused update keeps the pinned plugin.
- A rehearsal (2.1) resumes only as a rehearsal, at its script's next
  decision; it refuses `--supervisor` and `--answer`.
- A remedy needs a drained submission with no pending command and a run that
  initialized; one blocked by `initialization-failed` takes only a plain
  `hub resume`. `succeeded` and `canceled` submissions cannot resume.

The reply is the accepted command, not the result; follow it with `hub list`
or graphloom-watch. `lastResume` says what became of it (`refused` with the
run's reason; a pause keeps an unapplied one).
`graphloom resume` on a hub run is routed to the hub and refuses `--on-stop`.

**Retry allowance.** Automatic resumes are bounded per submission (default 5
in 24 hours; three identical failures without progress block). One blocked
with `automatic retry stopped: <limit>; last cause: <cause>` stays so until
the user decides; renewing is a policy change, only once the cause is known
(graphloom-triage) and on the user's yes:

```sh
graphloom hub policy <submission> --renew
graphloom hub policy <submission> --automatic false
```

A blocker `memory limit reached (<limit>)`: the launch hit `launchMemoryMax`
(retried once); `--panel usage` shows peak vs limit. Raising it in `hub.json`
is the operator's.

## 7. Concurrency limit

```sh
graphloom hub limit 3
```

Sets the hub-wide `maxConcurrentRuns` at once, durably. Lowering never kills
a run (`occupied 4/2 · new starts held`); `0` admits nothing new; raising
starts queued runs at once.

## 8. Archive

```sh
graphloom hub archive <submission>
```

Only a `succeeded`, `failed` or `canceled` submission whose run has drained.
It leaves `hub list`'s queue; run state, worktree and branch stay; its key
stays reserved; `hub list --archived` still finds it. `graphloom hub purge <submission>` (or
`--archived` with list filters, `--before <iso|duration>`; `--dry-run` first)
deletes its run directory, worktree and branch, keeping the entry marked
purged.

## 9. Search past submissions

`graphloom hub list` with any filter searches, newest first; `--archived`
adds archived submissions (marked `(archived)`):

```sh
graphloom hub list --state blocked --state failed
graphloom hub list --repo widgets --since 3d
graphloom hub list --graph issue-fix --grep "flaky test" --archived
```

| Flag | Matches |
|---|---|
| `--state <s>` | Any of the given states (repeat it); an archived entry's final state |
| `--graph <id>` | The task's graph |
| `--repo <path-or-text>` | A path (starting with `/`, `.` or `~`) is the exact repository; other text is part of its path |
| `--key <text>` | Part of the idempotency key |
| `--since`, `--until` | An ISO time, or a duration ago (`2h`, `3d`, `1w`) |
| `--grep <text>` | Text in the request or the blocker, any case |
| `--limit <n>` | The newest `n` matches |

`--json` has the full records (`submissions`, `archived` with `stateDir`);
use `jq` only for a field the flags miss:

```sh
graphloom hub list --state blocked --json | jq '.submissions[] | {id, automaticResumes, failureRepeats, launch}'
```

One run's history: `graphloom inspect <runId>` and `graphloom stats <runId>`
(a bare run id is found under the hub's runs).

## 10. Events and loops

The hub keeps a durable event log; each event has an id, a severity
(`attention` waits for the user) and `next`, the exact commands to run next.

```sh
graphloom hub inbox
graphloom hub inbox --loop <name> --submission <s> --done
graphloom hub inbox --resolved
graphloom hub inbox --ack <event-id>
graphloom hub wait --submission <s> --until done --timeout 9m
graphloom hub digest
graphloom hub digest --loop <name> --since 10h
```

`hub inbox` lists the unacknowledged attention events, oldest first (`--done`
adds the `info` successes with nothing to deliver: skipped, no repository, a
rehearsal); relay each with its `next`. It leaves out the events the hub
resolved because their condition ended (a blocked run resumed, canceled or
archived; a loop released or ticking cleanly; a disk hold cleared); `--resolved`
lists them too, marked. Resolving is not acknowledging: `--ack <id>...`
(`--ack-all` for a scope) marks them seen for every session, changing no run;
ack once the user has decided. `hub wait` blocks until an event in
scope arrives (exit 0), or `nothing yet` at `--timeout` (exit 3); listening
with it is graphloom-watch's.

For "how did the loops do", "what happened overnight" or "a summary of the last
10 hours", run `hub digest` (read-only) instead of building a summary from
`hub list --json`: per loop and for runs started outside loops, how many
started and ended (successes by the run's outcome label, quoted verbatim,
failed, canceled), how many are blocked or in flight, the wall time, what
still needs the user (with `next`) and how many events the hub resolved
without them. Without `--since` it covers the time since the last digest on
that scope (a first one: 24 hours); `--json` gives the hub's reply.

One-shot loop reads, and actions on a yes (graphloom-loop explains a loop's
selection and listens to it):

```sh
graphloom loop status <name>
graphloom loop decisions <name> --limit 5
graphloom loop tick <name> --dry-run
graphloom loop tick <name>
graphloom loop release <name>
graphloom loop unpark <name> <subject>
graphloom loop enable <name> --dry-run
graphloom loop disable <name>
```

`tick --dry-run` writes and submits nothing; a live `tick` needs the loop
enabled live (`loop enable <name>`). `release` lifts a hold (stop the line)
once the user dealt with the run that caused it; `unpark` lets the loop run a
subject again under a new generation. `loop disable --all` stops every loop
starting runs; running ones go on.
