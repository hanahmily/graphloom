---
name: graphloom-watch
description: Listen for what needs the user in GraphLoom work, cheaply, the same in every agent. For a hub submission or a loop, one blocking command, graphloom hub wait --until attention or done, waits in the hub and returns only with an event (a question, an approval, a blocked or failed run, a success to deliver, a held or blocked loop) and its exact next commands; Claude Code runs it as a background command, the others in the foreground and silently again on exit 3. On "check GraphLoom" it reads graphloom hub inbox once; offers graphloom hub digest for a summary of past hours. Relays each event in one or two lines, proposes one next step, acts only on the user's yes, acknowledges it with hub inbox --ack, and listens again. For a detached run outside the hub it uses graphloom watch. No polling loops, heartbeats or stage-move chatter. Never diagnoses, fixes or resumes a run, answers its questions, or changes a budget. Use after graphloom-run or graphloom-loop, or when the user asks how their GraphLoom work is doing.
---

# Listen for GraphLoom work

Listening is one blocking command that waits in code and returns only when
something needs the user. You never poll, sleep, re-check status on a timer,
send heartbeats or relay stage moves. Events are durable in the hub, so a
session that closes misses nothing: the next one catches up from the inbox.

## Hard rules

- **Listen only.** Never resume, stop, pause, cancel, answer a run's question
  or approval, renew a retry allowance or change a budget on your own. On an
  event, relay it and propose one step; act only on the user's yes to that
  exact command. Diagnosis is graphloom-triage's, delivery graphloom-deliver's.
- Ask before anything outward-facing (push, pull request, issue creation,
  release).
- Never print or ask for a token or secret; do not dump environment variables.
- Read state only through `graphloom hub wait`, `graphloom hub inbox`,
  `graphloom hub digest`, `graphloom hub status|list|inspect`, `graphloom watch`, and on request
  `graphloom inspect` and `graphloom stats`; never edit `state.json` or the
  hub's `scheduler.json`.
- Use only commands and flags `graphloom --help` and `graphloom hub --help` list.
- Never decide liveness with `pgrep`, `ps | grep` or `kill -0`: a `pgrep -f`
  pattern matches its own shell and hid a stop for two hours once. The hub's
  and the run's recorded states are the truth.
- No polling loop, `sleep`, heartbeat or timed wake-up of your own, and no
  `/loop`-style scheduling: the commands below do the waiting.

## 1. What to listen to

| Work | Command |
|---|---|
| A hub submission (`.graphloom-watch/submission` beside its task holds the id) | `graphloom hub wait --submission <s> --until done` |
| A loop and every run it starts | `graphloom hub wait --loop <name> --until attention` |
| Everything on the hub | `graphloom hub wait --until attention` |
| A run started detached, outside the hub | `graphloom watch <run>` (section 5) |

`--until attention` returns for what waits on the user: a submission blocked
(a question, an approval, a recheck, spent retries, a refused launch),
succeeded with a branch to deliver, failed, canceled, or killed for memory
with its retries spent; a loop tick blocked, a loop held, or a notice of a
loop's plugin. A memory kill the hub
retries by itself is `info`, and an event whose condition already ended (the
hub resolved it: the run was resumed, the loop released) is never handed out.
A success that leaves nothing to deliver (a
`succeeded (skipped)`, a graph with no repository such as the hub-janitor's,
a rehearsal) is an `info` event: `--until done` adds it, so listening to one
submission ends whenever it does.
`--loop` and `--submission` repeat. Without `--since` each wait resumes where
the last wait on the same scope and `--until` ended (the cursor is kept per
scope), so an event between two waits is printed by the second. A first wait
on a scope starts now, so an event raised between submitting (or a tick) and
that wait would be missed: before the first wait, read the scope's inbox once
with `--json` (`graphloom hub inbox --submission <s> --done --json`), handle
any event in it, and pass its `cursor` to the first wait as `--since
<cursor>`.

Exit 0: events were printed. Exit 3: `nothing yet` at `--timeout`. Exit 1:
the hub is unreachable or refused: show the error, and `graphloom hub status`
says why (graphloom-hub section 1); stop listening.

## 2. Run it: background or foreground

- **Claude Code** (a background command re-invokes you when it exits): run the
  command as a background command, with the command's time limit at its
  maximum and `--timeout` a little under it (`--timeout 110m` under a 2-hour
  limit), and stay available to the user meanwhile. On exit 3, or if the tool
  ended it, start it again, saying nothing. Keep one listener per scope.
- **Codex, Cursor, opencode** (no background re-invocation): run it in the
  foreground with `--timeout 9m` (under the shell tool's time limit; shorter if
  yours is lower):

  ```sh
  graphloom hub wait --submission <s> --until done --timeout 9m
  ```

  On exit 3 run it again at once, with no prose and no other command. The user
  interrupts to talk; when they say "keep listening", run it again.

## 3. On an event

Each event prints as `[attention] <id> <time> <type>: <message>`, then one
`next: <command>` line per command the operator runs next, then `cursor <n>`.

1. Relay it in one or two lines: what happened, quoting any question or
   blocker verbatim, and its `next` commands.
2. Propose the one next step and wait for the user. Run a `next` command only
   on their yes; one that needs their words (`--answer <q> --text
   "<answer>"`, `--input <name>=<value>`) they word, never you.
3. Acknowledge the event once the user has seen it and decided, whether or not
   they act now (acknowledgement is the hub's, durable, the same for every
   session; it changes no run):

   ```sh
   graphloom hub inbox --ack <event-id>
   ```

4. Listen again, unless the work ended: a submission that succeeded, failed or
   was canceled (a loop goes on), or the user said stop.

| Event | Propose |
|---|---|
| `submission.blocked`, a question or approval | The `next` answer, approve or decline command, worded by the user |
| `submission.long-blocked`, or `submission.blocked` marked "blocked again on the same blocker" | A block that outlasted the hub's threshold, or that a resume or answer did not end: say how long or which time in one line; graphloom-triage first, no repeat of the same resume or answer |
| `submission.possible-defect` | A stop that names no decision (or repeats a blocker the operator already answered): a bug to triage, not a question; say so in one line, never offer an answer or a plain resume first; graphloom-triage |
| `submission.plugin-defect` | A final stop the plugin must fix; say so in one line, no resume helps until a fixed plugin version is installed; graphloom-triage |
| `submission.blocked`, anything else | graphloom-triage, then the resume it finds |
| `submission.succeeded`, attention | graphloom-deliver for its branch |
| `submission.succeeded`, info (`[info]`: skipped, no repository, rehearsal) | Nothing to act on: quote its result in one line; at most offer `hub archive` |
| `submission.failed`, `canceled`, `memory-killed` | graphloom-triage |
| `submission.disk-low` | A launch is held on low free disk: name the volume and the numbers in one line; the hub starts it by itself when space is back, and freeing space is the user's to do; offer `graphloom hub doctor` |
| `hub.storage-high` | The hub's state is nearly full and at 100% it refuses new submissions: say the percentage in one line; offer `graphloom hub archive` for finished submissions the user no longer needs, only on their yes |
| `loop.held`, `loop.blocked` | graphloom-loop section 6 |
| `loop.notice` | Something to look at, in the loop's own words: quote it in one line; nothing waits on an answer, acknowledge it on the user's yes |

## 4. Catch up

When a session (re)opens and the user says "check GraphLoom", read the inbox
once, the open attention events oldest first with their next commands, and
handle each as in section 3:

```sh
graphloom hub inbox
graphloom hub inbox --loop <name>
graphloom hub inbox --submission <s> --done
```

The inbox leaves out events the hub resolved (the condition ended without the
user: a blocked run resumed, a hold released); `graphloom hub inbox --resolved`
lists them too, marked. Resolving is not acknowledging: only the user's `--ack`
acknowledges.

When the user asks how the loops did, or for a summary of a stretch of time
("the last 10 hours", "since this morning"), offer the digest instead of
building one from `hub list`:

```sh
graphloom hub digest
graphloom hub digest --loop <name>
graphloom hub digest --since 10h
```

It prints, per loop and for runs started outside loops, what started, what
ended and how (successes by the run's own outcome label, quoted as printed,
never interpreted), what is still blocked or in flight, the wall time, what
still needs the user (with next commands) and how many events the hub resolved
without them. Without `--since` it covers the time since the last digest on the
same scope (the first one: 24 hours). Relay its headline and the "needs you"
items; handle those as in section 3.

Do not start listening afterwards unless the user asks.

## 5. A run outside the hub

A run graphloom-run started detached (no hub) is not in the hub's events.
`graphloom watch` waits on its durable state in code and returns with a report
whose first line is `[graphloom watch] <kind> · run <id> · <status> ·
<stage>#<attempt>`. Run it from the task directory (it keeps its cursor in
`.graphloom-watch/<run id>/`); `<run>` is the state directory recorded in
`.graphloom-watch/run`:

```sh
graphloom watch <run> --until report --heartbeat 24h --timeout 9m
```

Run it background or foreground as in section 2 (in the background with
`--timeout` under the tool's limit). Exit 2 (nothing to report) or a `move`
report: run it again, saying nothing. Exit 0 with an `attention` report (a
stop with its reason, blocker and any question quoted, a reconciliation, a
stall, a budget over 80%, a repeated failure): relay it and propose one step as
in section 3 (an answer the user words with the report's `answer:` command,
graphloom-triage, graphloom-deliver for `succeeded`); after a stop, do not
watch again. Exit 3: the controller died; say so and offer graphloom-triage.
Exit 1: show the error.

`graphloom watch <run> --until stop --notify '<command>' --detach` runs the
same watch detached and pipes each report to any shell command you choose;
GraphLoom knows no agent, so only use it when the user names such a command.
