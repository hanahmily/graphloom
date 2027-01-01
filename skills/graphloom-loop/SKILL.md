---
name: graphloom-loop
description: Run issues through a GraphLoom loop on the run hub. For "run issue N", "assign issue N", "run my ready issues" or "start the loop" - checks the loop with loop status, explains its selection (the issue-fix profile's loop section - assignee, labels, skipBlocked, skipUmbrellas, strict milestone order) and why an issue would or would not be picked (loop tick --dry-run, loop decisions), assigns an issue with gh only on the user's yes, enables the loop live only on yes, runs loop tick to start now, then listens with graphloom hub wait --loop until something needs the user. Relays each event in one or two lines with its next commands and proposes one step - an answer or recheck for a blocked run (the user's words), graphloom-deliver for a success, loop release for a held loop after the user decided, loop add --replace or hub doctor for a blocked tick. Never answers a run's questions, raises budgets or pushes. Use when the user wants issues worked by the loop or asks what the loop is doing.
---

# Run issues through a GraphLoom loop

A **loop** lives in the run hub. Every `every` (and on `graphloom loop tick`)
it asks a graph's bundle for candidates, for issue-fix the issues its
profile's `loop` section selects, and submits one hub run per issue under the
key `loop:<name>:<subject>:<generation>`, the issue (`github:<owner>/<repo>#<n>`)
as the submission's subject. The hub admits one submission per subject, so a
loop never runs an issue that a hand `hub submit --subject` already holds.

## Hard rules

- **Control only on a yes.** `gh issue edit`, `loop enable`, `loop disable`,
  `loop tick` (live), `loop release`, `loop unpark` and `loop add --replace`
  change what runs. Show the exact command; run it only after the user says
  yes to it. Assigning an issue is outward-facing (GitHub).
- **Never answer, resume or raise.** Never answer a run's question or
  approval, resume, cancel, renew a retry allowance or raise a budget; show
  the command an event names and let the user decide and word it.
  graphloom-triage diagnoses; graphloom-hub runs a resume the user chose.
- Ask before anything outward-facing (push, pull request, issue creation or
  edit, release). Delivery is graphloom-deliver's, on its own yes.
- Never print or ask for a token or secret.
- Read state only through `graphloom loop status|list|decisions`,
  `graphloom hub status|list|inspect|inbox|wait` and `graphloom inspect`;
  never edit `state.json`, `loop.json` or the hub's `scheduler.json`. Never
  start, stop or restart the hub.
- Use only commands and flags `graphloom --help` and `graphloom hub --help` list.
- **Listen, never poll.** No polling loop, sleep, heartbeat or timed wake-up:
  section 5's one blocking command waits in the hub.

## 1. The loop

```sh
graphloom hub status
graphloom loop list
graphloom loop status <name>
```

`hub status` must exit 0 (else graphloom-hub section 1). `loop list` names
each loop with its graph, profile and `every`, `enabled (live|dry-run|rehearsal)`
or `disabled`, and a held mark. `loop status` adds:

- `HELD by <subject> (<outcome>)`: stop the line, section 6; it starts nothing
  until `graphloom loop release <name>`.
- `bundle: unchanged|changed|missing`: a changed bundle blocks every tick until
  `graphloom loop add <definition> --replace` (the definition path is on the
  `definition ... from <file>` line).
- `schedule:` the next tick, `last tick ...: <result> (<reason>)`.
- `starts today`, `live runs`, and the latest decision per subject.

No loop for the repository: adding one is the operator's (a JSON definition
beside `plugins/<graph>`, docs/design-loop.md section 6, then
`graphloom loop add <file>`; a new loop starts disabled). Or run the one issue
by hand with graphloom-run.

## 2. Why an issue is or is not picked

The profile is `profiles/<profile>.json` beside the definition (the hub runs
the copy captured at `loop add`; an edit applies only after
`graphloom loop add <definition> --replace`). Its `loop` section:

| Setting | Selects |
|---|---|
| `assignee` | Only issues assigned to this GitHub login (required) |
| `state`, `labels.any`, `labels.none`, `since` | Open by default; at least one `any` label, no `none` label; created on or after `since` |
| `skipBlocked: true` | Skips an issue with an open "blocked by" issue; picked again once its blockers close |
| `skipUmbrellas: true` | Skips an issue with sub-issues (the sub-issues are candidates) |
| `milestones: "in-order"` | Strict: only the earliest milestone (by due date, then number) that still has any open issue supplies candidates; issues with no milestone come last |
| `maxAwaitingReview: N` | While N or more of the loop's delivered pull requests (open, not draft, by the `assignee`, closing a tracker issue) await review, every candidate is skipped `review backlog: 2 delivered pull requests await review (#1577, #1592), limit 2`; the loop resumes once reviews or merges bring the count under N |

Then the loop: a subject it already started is not started again (a new run
needs `loop unpark`, section 6); a subject another submission holds is skipped
`held by <submission> (<state>)`; a held loop skips everything; the
definition's `limits` cap starts per tick (default 1), live runs and, when
declared (`maxStartsPerDay` is optional; the review loops omit it), starts
per day. A daily-cap skip shows as `DAILY CAP:` in `loop status` and a
`daily cap` warning in `hub doctor`. At run time issue-fix's Triage ends a closed issue, or one a pull
request already closes, as `succeeded (skipped)`.

To see it, read only:

```sh
graphloom loop tick <name> --dry-run
graphloom loop decisions <name> --limit 5
```

The dry run evaluates now and prints each candidate's `start` or `skip` with
its reason (`blocked by #20 (open)`, `umbrella: 15 sub-issues`, `review backlog: ...`, `milestone M2
waits for M1 (open: #5, #7)`, `held by ...`), writing and submitting nothing;
it works on a disabled loop. An issue missing from it entirely failed the
listing's filters: compare `gh issue view <n> -R <owner>/<repo> --json
assignees,labels,state,milestone,createdAt` with the table and say which.
Explain in a sentence or two; do not change the profile or the issue unasked.

## 3. Assign an issue (on a yes)

"Run issue N" for an issue not assigned to the profile's `assignee`: offer

```sh
gh issue edit <n> -R <owner>/<repo> --add-assignee <login>
```

with `<login>` the profile's `assignee`, then repeat the dry run. When a rule
still holds it back (a strict milestone, an open blocker), say so: the user
may wait, change the issue, or run it now by hand (graphloom-run, which
submits with `--subject github:<owner>/<repo>#<n>`, so the loop then skips it).

## 4. Start

`loop status` says `enabled (live)`: the loop runs on its schedule. Otherwise,
on a yes each (a dry-run first is worth it for a new loop: the schedule
records decisions only):

```sh
graphloom loop enable <name> --dry-run
graphloom loop enable <name>
```

To start now instead of at the next tick, on a yes:

```sh
graphloom loop tick <name>
```

A live tick needs the loop enabled live. It prints each decision and
`submitted <key>: submission <s>, run <runId>`; report what started and what
was skipped, and why. Do not tick again and again to start more: the limits
and the schedule pace the loop. "Run my ready issues" is enabling it (and one
tick); the rest follow, tick by tick.

## 5. Listen

Once something was started (or the loop is live), listen to the loop; its
runs' events are in its scope. A first wait starts at "now", so read the
loop's inbox once first (handle any event in it, section 6) and start the
first wait from its JSON `cursor`; later waits drop `--since`:

```sh
graphloom hub inbox --loop <name> --json
graphloom hub wait --loop <name> --until attention --since <cursor> --timeout 9m
```

It blocks in the hub and exits 0 with the event, 3 with `nothing yet` at the
timeout, 1 on an error (show it; stop listening). Without `--since` each wait
resumes where the last one on this scope ended, so nothing is lost between
waits.

- **Claude Code** (a background command re-invokes you when it exits): run it
  as a background command, with the command's time limit at its maximum and
  `--timeout` a little under it (`--timeout 110m` under a 2-hour limit), and
  stay available to the user. One listener per scope.
- **Codex, Cursor, opencode** (no background re-invocation): run it in the
  foreground with `--timeout 9m` (under the shell tool's limit; shorter if
  yours is lower). On exit 3 run it again at once, saying nothing. The user
  interrupts to talk; resume on "keep listening".

Never wrap it in a loop of your own, add `sleep`, or check `loop status` on a
timer.

## 6. On an event

Each event is `[attention] <id> <time> <type>: <message>` and `next:` lines.
Relay it in one or two lines with its `next` commands, propose the one next
step, and act only on the user's yes. Then acknowledge it, and listen again:

```sh
graphloom hub inbox --ack <event-id>
```

- `submission.blocked` with a question or approval: quote the question; show
  the `next` command (`graphloom hub resume <s> --answer <q> --text
  "<answer>"`, `--approve`, `--decline`) for the user to fill in their own
  words, and run it on their yes. Never answer it. A recheck or any other
  blocker: quote it, offer graphloom-triage. A blocked run also holds the
  loop (below).
- `submission.possible-defect`: the stop names no decision, or repeats an answered blocker; quote it, propose graphloom-triage as a bug first, no answer.
- `submission.plugin-defect`: the run stopped final on a defect of its plugin (the graph acted outside its declared edges). Quote the
  blocker, say a resume stops the same way until a fixed plugin version is installed, offer graphloom-triage; the loop is held by it as by any blocked run.
- `submission.succeeded`: offer graphloom-deliver for its branch. A success
  with nothing to deliver (`succeeded (skipped)`, a graph with no repository,
  a rehearsal) is only `info` and never wakes this wait; nothing to act on.
- `submission.failed`, `submission.canceled`, `submission.memory-killed`:
  quote the cause, offer graphloom-triage. A memory kill reaches this wait only
  once the run's retries are spent (it is blocked); one the hub retries by
  itself is `info`.
- `loop.held`: the loop's first bad run (blocked, failed or canceled) stopped
  the line; it starts nothing more. Say which run and why (`graphloom hub
  inspect <s>`). Once the user has dealt with that run (answered, resumed,
  canceled, or accepted the failure), offer `graphloom loop release <name>`.
  To run that issue again under a new generation: `graphloom loop unpark
  <name> <subject>` (a blocked run is canceled first, `graphloom hub cancel
  <s>`, on its own yes).
- `loop.subject-blocked`: a loop with `hold: "subject"` has a blocked run; only that
  subject waits and the loop goes on. Say which run (`graphloom hub inspect <s>`);
  resume or cancel it on the user's yes (a cancel of a blocked run resolves the subject and
  does not hold the loop), or `graphloom loop unpark <name> <subject>` for a new generation.
  No `loop release` is needed.
- `loop.notice`: the loop's plugin wants the user to look at something; nothing is
  stopped and no answer is needed. Quote it in one line, and acknowledge it on the
  user's yes.
- `loop.blocked`: the tick submitted nothing. `bundle changed since add`:
  offer `graphloom loop add <definition> --replace` (a replace that changes
  more than `every` and `limits`, a bundle change included, disables the loop
  and its output says why; re-enable on a yes). A bundle that changed only its
  version never blocks: the tick accepts it and `loop status` says
  `version-only change ... accepted automatically`. `preflight: ...`: quote the failing
  checks and `graphloom hub doctor`; the hub service's environment is the
  operator's. Then offer `graphloom loop tick <name>`.
  A tick shown `interrupted: the hub stopped ...` in `loop decisions` is not a
  block: the restarted hub ticks the loop again by itself about a minute later.

## 7. Catch up and stop

When a session opens and the user says "check GraphLoom", read the inbox once
and handle each event as in section 6:

```sh
graphloom hub inbox --loop <name>
```

The inbox leaves out what the hub resolved by itself (a hold released, a
blocked run resumed, a tick no longer blocked). When the user asks how the loop
did, or for a summary of a stretch of time, offer the digest (read-only):

```sh
graphloom hub digest --loop <name>
graphloom hub digest --loop <name> --since 10h
```

Relay its line for the loop (started, ended by the run's own outcome label as
printed, blocked, in flight, wall time) and its "needs you" items, handled as in
section 6. Without `--since` it covers the time since the last digest on that
scope (a first one: 24 hours).

To stop the loop starting runs (running ones go on; pausing them is
graphloom-hub's), on a yes: `graphloom loop disable <name>`, or every loop
with `graphloom loop disable --all`.
