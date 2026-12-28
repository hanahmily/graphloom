---
name: graphloom-triage
description: Diagnose a stopped GraphLoom run before anything else. Reads graphloom inspect, graphloom stats, the stop reason and class, the cited evidence, supervisor episodes and remedies; finds the cause first; only then proposes how to resume (--reconciled after reconciling ambiguous effects, --recheck after an environment fix, --update-executors or --update-plugin, --upgrade, --supervisor) and confirms with the user before resuming. For a hub submission it also reads the hub state and its inbox events (blocked reasons, spent retry allowance, launch failures, initialization-failed) and resumes through graphloom hub resume. Never resets or raises budgets reflexively; when the cause is a GraphLoom or plugin bug, fixes the real bug instead of routing around the stuck run. Never answers a question the run asks the user, and changes nothing without a yes. Use when the user asks why a run stopped, failed, or its controller died.
---

# Triage a stopped run

Diagnose first. A resume is a decision the user makes once the cause is known.

## Hard rules

- **Only when the user asks.** Triage runs when the user asks why a run
  stopped; graphloom-run, graphloom-loop and graphloom-watch never start it on
  their own.
- **A question the run asks is the user's.** A stop that asks for a decision
  (a graph's own stop such as `needs maintainer decision`, a declared
  approval, or a supervisor stop's `openQuestion`) is answered by the user.
  Quote the question; never answer it, never encode an answer in a new task or
  request, and never resume the run to get past it. The user's own answer goes
  in with `--answer <id> --text "<their words>"` (section 3), not a new run.
- **Diagnose; change nothing.** Read state and evidence, then report the cause
  and the resume or fix you propose. Do not change the environment (`PATH`,
  tool versions, config files), the task, the repository or the run until the
  user says yes to that exact change.
- **Cause before cure.** Do not run `graphloom resume` until you can say, with
  evidence, why the run stopped and why the chosen resume addresses it. Then
  ask the user and resume only on a yes.
- **Never reset or raise a budget reflexively.** An exhausted budget is a
  symptom: find what spent it (which stage, which loop). Raising is the
  operator's decision after diagnosis, done by editing the stopped run's
  budget as docs/budgets.md describes; you never edit `state.json` yourself.
- **Fix the real bug.** If the cause is a defect in GraphLoom or in the plugin
  (a validator that rejects correct work, a contract mismatch, a controller
  loop), say so and fix that code with a test, in its repository; do not
  resume repeatedly, swap harnesses, or hand-edit artefacts to push a stuck run
  through. Ask whether the user wants the fix first.
- Ask before anything outward-facing (push, pull request, issue creation,
  release).
- Never print or ask for a token or secret.
- Read run state only through `graphloom inspect`, `graphloom stats` and
  `graphloom wait`, and a hub submission's through `graphloom hub status`,
  `graphloom hub list`, `graphloom hub inspect`, `graphloom hub inbox` and
  `graphloom hub logs`;
  never edit `state.json` or the hub's `scheduler.json`.
- Use only commands and flags `graphloom --help` lists.
- Never decide liveness with `pgrep`/`ps`: use `graphloom wait`.

## 1. Gather

```sh
graphloom wait <run> --until progress --timeout 5s --json
graphloom inspect <run>
graphloom stats <run>
```

From `inspect`: `status`, `stopReason`, `blocker`, `stopRetryable` (retryable:
a resume runs the graph again; final: a resume shows the same blocker until
something it depends on changes), `stopEvidenceRefs`, `mode` and `current`
(stage and attempt), `receipts` (which requirements are valid), `budgets`,
`remedies`, `supervisorOutcomes`, `caseFile` (the supervisor's verified
facts, refuted claims, attempts, the user's answers), `openQuestion` (the
question a supervisor stop waits on, with `answerCommand` and
`declineCommand`), `lastResume`, `executorTransitions`,
`supervisorSelection`. From `stats`: what each stage used, attempts, episodes,
budget use against the run's budget, and what the run cost so far (tokens and
how many jobs reported them, wall time running versus stopped, operator
interventions).

Read the evidence the stop cites (the refs in `stopEvidenceRefs`, the
`receipts[].evidenceRefs`): `inspect` lists them; their artefacts are under
the run's state directory. For a coding agent's failure, look at what the
agent actually did in the run's worktree (`worktreePath`, read only).

Wait exit 3 (state says running, controller dead) is not a stop yet: the
controller died without recording one. Say so; `graphloom resume <run>` takes
it over once the user agrees (for a hub submission the hub drains and
reconciles a crashed controller itself: read its state first, below).

### A hub submission

A run submitted to the hub (`.graphloom-watch/submission` holds its id; its
state directory is `~/.local/state/graphloom/hub/runs/<runId>`) has a second
layer of state: the hub's. Read it as well as the run's:

```sh
graphloom hub inbox --submission <submission>
graphloom hub inspect <submission>
graphloom hub list --json | jq '.submissions[] | select(.id == "<submission>") | {state, blocker, eligibleAt, automaticResumes, failureRepeats, retry, retryStartedAt, launch, observation}'
graphloom hub logs <submission>
```

`hub inbox` lists the submission's unacknowledged events (blocked, failed,
canceled, killed for memory), each with its `next` commands: the blocker in
the hub's words and the resume it names, a starting point, not the diagnosis.
`hub inspect` (overview: status, `Blocker`, `Next eligible`) is the stopped
submission's current state. The `jq` line reads its full record (`hub list`
has no filter by submission id). A loop's run that stopped badly also holds
its loop (`graphloom loop status <name>`); releasing it is graphloom-loop's.

| Hub says | Cause | What to check |
|---|---|---|
| `waiting` or `queued` with `Next eligible` | Nothing to diagnose: the hub continues the run by itself (cooldown, automatic retry, a free slot) | The time; tell the user |
| `blocked`, `automatic retry stopped: <limit>; last cause: <cause>` (the limit: the retry allowance used, the same failure repeated, or the retry window) | The hub's automatic resumes are spent; the underlying stop keeps recurring | The named last cause first, then the run's stop (sections 1 and 2) and its repetition (`automaticResumes`, `failureRepeats`); a renewal (`graphloom hub policy <submission> --renew`) only after the cause is known |
| `blocked`, `launch refused: <reason>` or `resume refused: <reason>; the run still stops on: <earlier blocker>` | The launch refused its request for a deterministic cause (an undeclared approval or input, an unknown rehearsal scenario, an invalid task, a refused upgrade); never retried, and the run is unchanged | The reason and `lastResume` on the record; a resume with the right remedy (a new command ID), or, for a refused task or scenario (captured input is immutable), a new submission |
| `blocked` with a `submission.long-blocked` event, or the mark "blocked again on the same blocker (Nth time)" in `hub list` or `hub inspect` | The block outlasted `longBlockedMinutes` (default 120), or an earlier resume or answer did not clear it | Why the earlier resume or answer did not end it: `hub inspect` (blocker, `lastResume`), `hub logs`, the run's stop; never the same resume again |
| `blocked` with `observation.continuation` `operator` (`approval`, `authority`, `budget`, `pin-drift`, `reconciliation`, `question`, `environment`, `operator-stop`, `plugin-defect`) | The run stopped for a person; the hub never resumes these | The run's stop as in section 2 |
| `blocked` with cause `possible-defect` (`[possible defect]` in `hub list`, `submission.possible-defect`) | The stop names no declared approval, no question to answer, no resource only the operator controls (a final supervisor stop without a question or need, a plugin host crash, a stale job identity, a no-progress loop), or it repeats a blocker the operator already answered (a loop) | Treat it as a bug first: `graphloom inspect`, the cited evidence and the supervisor episodes; a question on a wrong premise (a verdict that predates newer check jobs, `judgedBefore`) is no decision. Fix the cause (`--update-plugin` once fixed); an answer or plain resume only routes around it |
| `blocked` with a `launch.failure` message, or `execution drainage is not verified` | The hub could not prepare or clean up a launch (missing runtime version, cgroup delegation, a bundle or runtime config changed since submission, a leftover process or container) | The message, `graphloom hub logs <submission>`; the run itself may not have done anything |
| `initialization-failed` (blocked, or `failed` when terminal) | The run's intake did not complete; the hub retries the same intake within its allowance | `hub logs` for the intake error; only a plain `hub resume` retries it (remedies are refused before initialization) |
| `owning controller did not authorize automatic continuation` | The controller's continuation said a person must decide | The run's stop as in section 2 |
| `failed` | A terminal controller failure | The run's stop; artifacts are kept |

`graphloom hub status` exiting 3 with a `Fault:` line is the hub's own
persistence or reconciliation fault: report it to the user for the operator;
it is not the run's cause. An archived submission no longer appears in the
queue; `graphloom hub list --archived --key <key>` (or `--grep <text>`) finds
its index entry, whose `stateDir` (with `--json`) is the run to diagnose.

## 2. Classify the cause

| Stop reason | Likely cause | What to check |
|---|---|---|
| `... budget exhausted` (final) | A loop that did not converge, or a budget too small for the work | Which stage spent it (`stats`), repeated attempts or episodes with the same trigger, the case file's settled attempts |
| `harness quota exhausted until <time>` | A harness usage limit; the wait did not fit `waitMs` | The reset time; nothing is wrong. Resume after it |
| `harness quota hit after possible effects; reconcile before resuming` | A usage limit cut a job off mid-change, and its session cannot continue | The worktree and any external state the job may have changed |
| `job failed: ...` | An executor or agent failure | The job's evidence and the agent's output |
| `executor pin mismatch` | Installed executor bytes changed since the run started | `inspect` and what changed (an upgrade?) |
| `toolchain pin mismatch` | A pinned toolchain (Go, Java, Node, kind, Helm, kubectl) now resolves to another directory in the toolchains config | The blocker and `inspect`'s `toolchains`; was the config edited on purpose? |
| an environment check reports the wrong Go or Node after the run's base moved | A toolchain read `from:go.mod` (inspect's `toolchains[].source`) is pinned at intake and kept when the base moves; the new base names another version | `inspect`'s `toolchains` (version, `source.commit`) against the file at the run's current base |
| `pin mismatch` / plugin manifest changed | The plugin bundle changed since intake | Whether the change is intended |
| `environment check failed` / `changed` | A tool, login or pinned file the plugin declares | `graphloom check <task.yaml>` |
| `supervisor provider ...` | The supervisor's model provider failed (quota, auth, transient) | The remedies; the doctor's harness rows |
| `operator stop` | Someone ran `graphloom stop` | Ask the user why |
| a graph's own stop (`stopClass` by graph) | The plugin decided it cannot proceed | Its blocker text and cited evidence |
| a supervisor stop with `openQuestion` (waiting for an operator answer) | Only the user can decide; an older run's final supervisor stop is question `stop` | The question, its cited evidence; ask the user |

Look for a **repeated identical failure**: same stage re-entered for the same
requirement, or several episodes with the same trigger and reason. That is a
bug or a mis-specified task, not bad luck.

## 3. Propose the resume (only after the diagnosis)

Explain the cause in two or three sentences with the evidence, then the
option that addresses it:

| Situation | Command |
|---|---|
| Transient failure, quota reset passed, fixed environment | `graphloom resume <run>` |
| A final check failed on the environment, which the user has since fixed (a host limit raised, a daemon restarted) | `graphloom resume <run> --recheck <requirement>` (inspect lists `recheckable`) |
| Partial effects reconciled by hand (you checked the worktree and external state, the user agreed) | `graphloom resume <run> --reconciled` |
| A GraphLoom upgrade changed a built-in executor | `graphloom resume <run> --update-executors` |
| The user moved a pinned toolchain on purpose (or the base now names another version) | `graphloom resume <run> --toolchain <name>=<version>` |
| The plugin was fixed (same graph id, nodes and edges, requirements, validator bindings) | `graphloom resume <run> --update-plugin` |
| The run belongs to an older installed GraphLoom and should move to this one | `graphloom resume <run> --upgrade` |
| The pinned supervisor harness is unavailable or unsuitable | `graphloom resume <run> --supervisor <harness> --reason "<why>"` |
| The user answered the supervisor's question (`openQuestion`); the run continues from its state, no redo | `graphloom resume <run> --answer <id> --text "<the user's answer>"` |
| The user declines it; the run stays stopped | `graphloom resume <run> --decline <id> --reason "<why>"` |

Add `--on-stop` with the same marker command graphloom-run used, so watch
gets the next stop. With a supervisor configured, a plain resume of a
reconcile stop opens a recovery episode for it; without one, only
`--reconciled` lets the graph run again. Never pass `--reconciled` without
having actually reconciled.

If the right answer is "fix GraphLoom or the plugin first", say that instead,
and offer to make the fix (with a test). After a plugin fix, the resume is
`--update-plugin`.

For a hub submission the same remedies go through the hub, which queues the
resume for a free slot: `graphloom hub resume <submission>`, with
`--reconciled`, `--update-executors`, `--update-plugin`, `--upgrade`,
`--supervisor <harness>` or `--answer <id> --text` as in the table (no `--on-stop`: the hub refuses it,
and so does `graphloom resume` on a hub run). A remedy needs the submission
drained (not `stopping`) with no pending command. Renewing a spent retry
allowance is `graphloom hub policy <submission> --renew`, a separate yes.

## 4. Confirm and hand back

Ask the user to confirm the exact command. Run it only on a yes, fully
detached the way graphloom-run section 3 starts a run (`setsid nohup sh -c
'graphloom resume <run> ... --on-stop "sh .graphloom-watch/on-stop.sh" >
.graphloom-watch/report.json 2> .graphloom-watch/run.log' >/dev/null 2>&1 &`,
with `rm -f .graphloom-watch/stopped` first and the same `on-stop.sh`), never as
an agent tool's background command: its time limit would stop the run as an
`operator stop`. Then hand back to graphloom-watch. A hub resume is not
started detached: run `graphloom hub resume <submission> ...` once (it
returns at once with the accepted command), acknowledge the event that
reported the stop (`graphloom hub inbox --ack <event-id>`), then listen again
as graphloom-watch says.
