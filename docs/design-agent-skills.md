# Agent skills: driving GraphLoom from a coding agent

Status: implemented (skills, `wait --until progress`, `graphloom watch`, `graphloom skills`,
the `graphloom-hub` skill and hub-aware run, watch and triage, §1.1, the
`graphloom-loop` skill and listening with `hub wait` and `hub inbox`, §1.2).

An operator often drives GraphLoom from an interactive coding agent (Claude
Code, Codex, Cursor or opencode) rather than by hand: set the machine up, shape a
request into an issue, start a run, watch it for hours, diagnose a stop, check
the delivered branch. This design ships that knowledge as agent skills, adds the CLI
features watching needs (`graphloom wait --until progress`, and `graphloom watch` on top of it), and distributes the
skills with the release.

## 1. Skills

Claude Code, Codex and opencode all load `SKILL.md` skills: one directory per
skill, YAML frontmatter with `name` and `description`, then instructions. The
repository holds them in top-level [`skills/`](../skills):

| Skill | Does |
|---|---|
| `graphloom-setup` | `graphloom doctor`, explains each warn/fail, runs the `fix:` commands with the user's consent, then `graphloom setup`; supervisor routes per vendor |
| `graphloom-issue` | Shapes a requirement into an issue one run handles well: one deliverable PR, acceptance criteria, context documents (issue-fix `issues.context`), split or merged to size; the private-tracker option (`pullRequest.reference`) |
| `graphloom-run` | Refuses a request with unfilled placeholders, checks the checkout against the upstream default branch (asks before using a fresh base), writes `task.yaml`, `graphloom check`, submits to the hub (`--subject` for an issue) and listens with `hub wait --submission <s> --until done` (§1.2); without a reachable hub starts the run fully detached (`setsid nohup`, in every agent: a tool's background-command time limit would otherwise stop it as an `operator stop`) with an `--on-stop` marker file and the repository's pinned toolchain on `PATH`, and listens with `graphloom watch` |
| `graphloom-loop` | "Run issue N", "run my ready issues", "start the loop": reads `loop status`, explains the selection (the issue-fix profile's `loop` section: assignee, labels, `skipBlocked`, `skipUmbrellas`, strict milestone order; the loop's own skips and limits) and why an issue is or is not picked (`loop tick --dry-run`, `loop decisions`), assigns an issue with `gh issue edit --add-assignee` and enables the loop live only on a yes, ticks to start now, then listens with `hub wait --loop <name>`; handles a blocked run (the user's answer), a success (graphloom-deliver), a held loop (`loop release` after the user decided, `loop unpark`) and a blocked tick (`loop add --replace`, `hub doctor`) |
| `graphloom-watch` | The listening rules (§1.2): `hub wait` for a submission, a loop or the hub; `hub inbox` once for "check GraphLoom"; `hub digest` for "how did the loops do"; on an event relays it with its `next`, proposes one step, acts on a yes, acknowledges it with `hub inbox --ack`, listens again. `graphloom watch` (§2.1) only for a detached run outside the hub, with the same background/foreground rule |
| `graphloom-triage` | A stopped run the user asks about: diagnose the cause from `inspect`, `stats` and evidence first, then choose the resume form with the user |
| `graphloom-hub` | Drives the [run hub](design-run-hub.md) (§1.1): checks it is reachable (never starts it), submits a checked task, reports status with `hub list` and `hub inspect` panels, pauses, cancels, resumes with the remedies the user chose, reads launch logs, sets the concurrency limit, archives, purges archived run files (`hub purge`), searches past submissions with `hub list` filters (`--state`, `--repo`, `--grep`, `--since`, `--archived`, ...), reads and acknowledges events (`hub inbox`, `--ack`), and runs one-shot loop commands (`status`, `decisions`, `tick`, `release`, `unpark`, `enable`, `disable`) on a yes |
| `graphloom-deliver` | Verifies the delivered branch (commit message, PR body, required sections), rebases onto a newer upstream base only on the user's yes, then runs the repository's checks once on a clean copy of the tree to push (helper files kept outside it), then pushes or opens the PR only with explicit approval |

`graphloom-run` prepares the task with `graphloom task new`
([core §16](design-typescript-core.md#16-preparing-a-task-graphloom-task-new))
for a graph whose bundle implements `prepareTask` (pr-intake-review, pr-review), and still writes
`task.yaml` by hand for the others; it also covers a run that stops for a
decision (`session list`, `session open`, `resume --decline`). The skill
changed in the same change as the CLI, so the drift test (§4) keeps passing.

**Hard rules, in every skill.** Ask before anything outward-facing (push, pull
request, issue creation, release). Never print or ask for a token or secret.
Read run state only through `inspect`, `stats` and `wait` (and, for a hub
submission, `hub list`, `hub inspect` and `hub logs`); never edit
`state.json` or the hub's `scheduler.json`. Name only real CLI commands and
flags (§4 tests this).
Run and watch start and monitor a run and never fix it: on any stop they
summarize why (the stop reason, its blocker and any question it asks, quoted)
and ask the user what to do next, without resuming, changing the environment,
task or repository, or answering the run's questions. Triage runs only when the
user asks; it diagnoses before it proposes a resume, changes nothing without the
user's yes, never answers a question the run asks the user, and never raises a
budget reflexively; a GraphLoom or plugin bug is fixed, not routed around.

**Finding a background run.** `graphloom run` prints
`graphloom: run <runId> started; state <stateDir>` on stderr as soon as intake
created the run (the report JSON still goes to stdout at the end), so a run
started in the background is found without listing state directories.

**Process liveness.** Skills never poll with `pgrep`: a `pgrep -f <pattern>`
run from a shell matches that shell's own command line, which once hid a stop
for two hours. Liveness comes from durable state (`graphloom wait`, which reads
the state and the controller's owner claim) and the `--on-stop` hook.

### 1.1 Driving the run hub

The operator deploys the [run hub](design-run-hub.md) as a systemd user
service; the skills drive it only through the `graphloom hub` CLI and never
start, stop or restart it. A skill learns whether it is reachable from
`graphloom hub status` (design §3.1: exit 0 healthy, 1 unreachable, 3 faulted
or shutting down; `--json` gives `reachable` and `healthy`) and, when it is
not, names the operator's `systemctl --user start` for the user.

- **`graphloom-hub`** covers the operator interface (design §3): `hub submit`
  of a task written and checked by graphloom-run's rules, with an idempotency
  `--key` reused after an uncertain reply; status from `hub list` and `hub
  inspect` panels (`overview` by default; `topology`, `stages`, `jobs`,
  `usage`, `activity`, `job`, `output` on request; `--format markdown` for a
  chat reply); `hub pause` (a hold, resumable, no slot) against `hub cancel`
  (permanent; continuing means a new submission and a new run); `hub resume`
  with exactly the remedies the CLI accepts (`--approve <id> [--input
  <name>=<value> ...]`, `--decline <id> [--reason <text>]`, `--reconciled`,
  `--update-plugin`, `--update-executors`, `--upgrade`, `--supervisor`);
  `hub logs` (never `--follow` as a tool call); `hub limit`; `hub policy
  --renew` for a spent retry allowance, after diagnosis; `hub archive`. Every
  control command runs only on the user's yes. It also warns that a hub run
  takes `PATH` and token variables from the service's environment, not the
  user's shell.
- **History search.** `hub list` filters in the hub (design §3.1):
  `--state` (repeatable), `--graph`, `--repo`, `--key`, `--since`/`--until`
  (ISO or a duration ago), `--grep` over the request and blocker, `--limit`
  (newest first), and `--archived` to include the bounded archive index
  (design §4.1), whose entries name the run id and state directory. The skill
  uses these flags; `hub list --json | jq` remains a fallback for fields the
  flags do not cover (and for a hub older than the flags). One run's history
  is `graphloom inspect` and `graphloom stats` on its state directory under
  the hub (`<hub dir>/runs/<runId>`); a submission archived before its hub
  had the index is found only there, by run id.
- **`graphloom-run`** submits through the hub when `hub status` exits 0, and
  starts the run detached (`setsid nohup`) as before when the hub is
  unreachable or faulted, or when the run needs a `PATH` prefix or an
  exported token only the user's shell has. A hub submission records its id
  in `.graphloom-watch/submission` and is listened to with `hub wait` (§1.2).
- **`graphloom-watch`** listens to a hub submission with `hub wait` (§1.2),
  which knows which stops the hub continues by itself: a submission that is
  `waiting` or `queued` raises no attention event. `hub watch` is a live view
  that never exits; the skill leaves it to the user's terminal. (Before
  `hub wait` the skill polled `hub list --json` while a submission was queued
  or waiting and re-armed `graphloom watch` per launch, with a separate
  detached loop for HAPI sessions; both are gone.)
- **`graphloom-triage`** also reads the hub's state for a hub submission: the
  blocker, a spent retry allowance or repeated failure fingerprint, a launch
  failure or unverified drainage, `initialization-failed` (only a plain `hub
  resume` retries it), and the continuation the controller reported; it
  proposes `hub resume` with the remedy, never `--on-stop`, which the hub and
  `graphloom resume` on a hub run refuse. It starts from the submission's
  `hub inbox` events (the blocker in the hub's words and the resume it names)
  and `hub inspect`, and acknowledges the event once the user resumed.
- **`graphloom-deliver`** is unchanged except for finding a hub run's state
  directory under the hub.

### 1.2 Listening: `hub wait` and `hub inbox`

A coding session that starts work (a submission, a loop) also listens for what
needs the user, cheaply and the same way in every agent. GraphLoom has no
agent-specific mechanism: the hub keeps a durable event log, and the skills
use two commands ([run hub §8.1](design-run-hub.md#81-events-waiting-and-the-inbox)):

- **Listening** is one blocking command that waits in the hub:
  `graphloom hub wait --submission <s> --until done` for one submission
  (`done` so a success with nothing to deliver, an `info` event, ends it too),
  `graphloom hub wait --loop <name> --until attention` for a loop and every
  run it starts. It exits 0 with an event, 3 with `nothing yet` at
  `--timeout`, and keeps its cursor per scope, so an event between two waits
  is not lost. A first wait on a scope starts at the current position, so
  before it the skill reads the scope's inbox once with `--json`, handles any
  event already there, and starts the first wait from the reply's `cursor`
  (`--since`): an event raised between the submit (or tick) and the wait is
  never missed. No polling loop, heartbeat, timed wake-up or stage-move
  chatter.
- **How each agent runs it.** An agent whose background commands re-invoke it
  on exit (Claude Code) runs it in the background, with the command's time
  limit at its maximum and `--timeout` a little under it, and stays usable.
  Codex, Cursor and opencode run it in the foreground with `--timeout 9m`
  (under their shell tool's limit) and, on exit 3, silently run it again; to
  talk, the user interrupts, then says "keep listening".
- **On an event** the skill relays it in one or two lines with the event's
  `next` commands, proposes the one next step, acts only on the user's yes,
  acknowledges it (`graphloom hub inbox --ack <id>`), and listens again (for a
  submission, until it ended). An `info` success (skipped, or a graph with no
  repository, or a rehearsal) is relayed with nothing to deliver.
- **Catch-up.** When a session (re)opens and the user says "check GraphLoom",
  the skill reads `graphloom hub inbox` once (the unacknowledged attention
  events with their next commands, leaving out those the hub resolved because
  their condition ended), relays them, acts on a yes, and acknowledges them.
- **Digest.** For "how did the loops do" or a summary of a stretch of time, the
  skills offer `graphloom hub digest [--loop <name>] [--since <duration>]`
  ([run hub §8.2](design-run-hub.md#82-the-digest)) instead of building one
  from `hub list --json`: what started and ended per loop (successes by the
  run's own outcome label, quoted verbatim), what is blocked or in flight, the
  wall time, what still needs the user, and how many events the hub resolved
  without them. Interrupt only for a decision; everything else is in the digest.

A detached run outside the hub has no hub events; graphloom-watch keeps
`graphloom watch <run> --until report --heartbeat 24h` for it (§2.1), run the
same way, relaying only attention reports.

## 2. `graphloom wait --until progress`

```text
graphloom wait <stateDir|runId> [--state-root <dir>] [--until stop|progress]
               [--since <cursor>] [--timeout <dur>] [--json]
```

`--until stop` (the default) is the existing behaviour. `--until progress`
also returns when something meaningful happens. It is computed in the CLI
(`apps/graphloom/src/progress.ts`) by diffing the run's durable state, read
through the controller's public `loadRunState`, against a *mark* of what was
already reported. No controller event bus is added: every event below derives
from fields the controller already persists, and all of them are generic
controller notions, never plugin ones.

| Event | From |
|---|---|
| `stage_entered` | `current` (stage id and attempt) changed; for a graph that declares edges, `entered` says how a new visit entered the node (`edge`, `carried`, `reenter`, …) |
| `node_entered_by_supervisor` | A new visit (sequence number above the mark's) that the supervisor's `enter` opened, with the node, its attempt and the visit it was entered `from` ([graph topology §8](design-graph-topology.md#8-operator-surfaces)); it stands in for that move's `stage_entered` |
| `node_settled` | A side visit of a supervisor-only node whose settlement the mark has not seen, with its receipts and each requirement's reason |
| `receipt_accepted` | Valid receipts with a sequence number above the mark (`rcpt-<n>`), grouped per stage, with whether the stage is now complete |
| `receipts_invalidated` | Invalid receipts the mark had not seen as invalid (by id), with their stages |
| `episode_started` | `mode: recovery` with a `recoveryEpisodeId` not yet reported, or episode records (`supervisorEpisodes`) of an unreported episode; detail is the recovery trigger |
| `episode_ended` | The reported open episode is no longer open, or an episode started and ended between two looks; detail is its last proposal's action and one-line reason, or its outcome |
| `quota_pause` | A new remedy record whose condition is a quota or usage limit; `resetAt` from `quotaHold.until`, `executorRetryAt`, or the remedy text |
| `recheck` | A new remedy record of a recheck (`validate` with `rerun`, `resume --recheck`): the requirement, who asked, the job run again and what validating its stage found ([core §6](design-typescript-core.md#re-running-a-check)) |
| `budget_threshold` | A metered budget whose use reached 80% of the run's budget (operator raises included); it fires again only after a raise takes it below 80% and use crosses again. For `jobs`, once the run has entered at least three stage visits, its detail adds the average and what it implies: `jobs at 84% (210 of 250); 7 stage visits so far (the latest still running) used about 30 jobs each; at this rate the 40 jobs left cover about 1 more visit`. It is a rate, not a forecast of the total: the ledger does not split jobs by visit (the running visit counts with what it has spent), and the visits a run still needs are unknown, so no total is quoted |
| `run_resumed` | The mark saw the run stopped and it is running again |
| `run_stopped` | The run left `running` (any status), with its stop reason and class |

`--json` prints `{ runId, stateDir, outcome, events, summary, cursor }`.
`summary` is the current status, stop reason and class, mode, stage and
attempt, stages complete, for a graph that declares edges the live path
(`path`, as `["fix#3", "review#3"]`) and an open `sideVisit`, each budget's use against its budget, episode
count, and any waiting state (a quota hold or quota retry with its `until`,
an ordinary executor retry backoff, a reconciliation required). `cursor` is an opaque `p1.` token encoding the mark;
`wait --since <cursor>` starts from that mark, so no event is reported twice
and none that happened between two waits is lost. Without `--since` the mark
is the state when `wait` starts (a run that is not running reports its stop at
once). A cursor names its run; another run's cursor is refused. The poll stats
`state.json` once a second and parses it only when it changed (the first
signature is taken before the first read, so a write in between is not lost).

Exit codes for `--until progress`: 0, events were reported or the run is not
running (read `summary.status`); 2, the timeout elapsed with nothing to report
(with `--json`, the unchanged cursor is still printed); 3, the state says
running but its controller died (as for `--until stop`); 1, an error such as
a malformed or foreign cursor. Text output prints one line per event and the
next command to run.

A run owned by another installed version dispatches to that version (release
design §5.1); a version older than this feature ignores `--until` and waits for
the stop. The mark compares episode and remedy timestamps written by one
controller at a time, so two records within the same millisecond, one on each
side of a look, can merge; budgets at 80% before the first look are part of the
starting mark, and the watch skill's own `stats` snapshot reports them.

### 2.1 `graphloom watch`

```text
graphloom watch <stateDir|runId> [--state-root <dir>] [--dir <path>]
                [--until report|stop] [--timeout <dur>] [--heartbeat <dur>]
                [--notify <command>] [--json] [--detach]
```

Watching with `wait --until progress` left the judgment to the model: each wake
it pulled `inspect` (about 16 KB) and `stats --json` into context, diffed a
snapshot and wrote prose, and every wake is a model turn that re-sends the whole
conversation. `watch` moves that logic into the CLI (`apps/graphloom/src/watch.ts`),
so the agent is woken only when there is something to report. It reuses the
progress machinery (the mark in `<dir>/cursor`, default `.graphloom-watch/<run id>`,
one directory per run so a new run's watch never meets an old run's; a watch an
earlier version kept in `.graphloom-watch` itself for the same run carries on there), keeps
its own bookkeeping in `<dir>/snapshot.json` (when it last reported, when evidence
last grew, which conditions it already raised, moves not yet reported), reads state
only through the same loaders as `wait`, `inspect` and `stats`, and never writes
`state.json`. It knows no plugin notion.

| Kind | Reported when |
|---|---|
| `move` | A stage entered or a new attempt of it (with how, for a graph that declares edges); the supervisor entering a supervisor-only node, and that node settling; a stage accepted (complete); a supervisor episode started or ended, with its trigger and one-line reason; a quota pause started (with `resetAt`) or ended; the run resumed. Not individual receipts or jobs. Moves within 60 seconds of the first are one report |
| `heartbeat` | Nothing reported for `--heartbeat` (default 15m) while running: status, stage and attempt, elapsed wall time, `agentInvocations` used of its budget (and any budget that moved), age of the last evidence |
| `attention` | The run stopped (status, reason, retryable or final, the blocker, and any question it asks quoted); a reconciliation waits for a human; no new evidence for 45 minutes while running and not in a quota wait; a budget over 80% (which, the numbers, the stage spending it); a repeated identical failure (the same stage invalidated again with the same requirements, with why: the validator's reason from a recheck, a resume that sent the run back, or accepted evidence that no longer matched; or consecutive supervisor episodes with the same trigger code and message); the controller died. A receipt invalidated after a re-entry (a `reenter` visit, recorded after the receipt's newest evidence, to its node or one declared before it) is the rework the re-entry asked for and never counts as a failure |

Each condition is raised once when it begins to hold and again only after it
cleared and returned. Evidence records carry no time, so evidence age and the
stall are measured from when the watch first saw the evidence count grow (from its
first look when it has seen none). Pending moves are sent before an attention
report from the same look.

A report is a message under about 1 KB. Its first line is `[graphloom watch] <kind> · run
<id> · <status> · <stage>#<attempt>`, then a few compact lines, then a closing line
for the receiving agent: for a move or heartbeat, `Relay this to the user in one or
two lines. Make no tool calls.`; for attention, `Report this to the user and ask
what to do next. Do not resume, fix, or answer the run's questions.` The message
carries the full summary, so no `inspect` or `stats` is needed.

`--until report` (the default) returns at the first report; `--until stop` keeps
running until the run is no longer running (for a detached watcher with
`--notify`). `--timeout` returns after that long with a one-line "still running,
nothing to report". `--json` prints `{ outcome, reports, summary }` (with `--until
stop`, one report per line as raised). Exit 0: a report was printed, or the run
stopped; 2: the timeout elapsed with nothing to report; 3: the controller died with
the state still running (also an attention report); 1: an error, such as a watch
directory that belongs to another run (the refusal is also appended to that
directory's `watch.log`).

**Detached.** `--detach` opens the watch in the foreground (resolves the run,
checks the directory is this run's) and only then starts the same command in
the background, in its own session, with its output appended to
`<dir>/watch.log`; it prints the pid and exits 0. A refusal therefore reaches
the starting command's stderr with exit 1 instead of vanishing with a
`setsid nohup ... >/dev/null &` watcher.

**Notify.** `--notify '<shell command>'` runs the command for each report with the
message on stdin and `GRAPHLOOM_WATCH_KIND` (`move`, `heartbeat`, `attention`),
`GRAPHLOOM_RUN_ID` and `GRAPHLOOM_STATUS` in its environment, killed after 60
seconds. A failing command is logged to `<dir>/watch.log` and does not stop the
watch. The command is generic shell; the CLI knows no agent host.

**No agent host.** `--notify` and `--detach` are generic: the command is any
shell command the operator names. The skills no longer start a detached
watcher that messages a particular agent host (an earlier version did, for
HAPI sessions); a hub submission is listened to with `hub wait` (§1.2).

## 3. Distribution: `graphloom skills`

The release tree ships `skills/` at its root (`scripts/release/assemble.mjs`;
`check-tree.mjs` requires every skill directory to hold a `SKILL.md`).
`graphloom skills` is the one seam that installs, lists, refreshes and removes
copies; setup, doctor, the installer and uninstall call it rather than
re-implementing it:

```text
graphloom skills list [--agent <a>] [--dir <dir>] [--json]
graphloom skills install [<name>...] [--agent <a>] [--dir <dir>] [--force]
graphloom skills update [--agent <a>] [--dir <dir>] [--quiet]
graphloom skills remove [<name>...] [--agent <a>] [--dir <dir>] [--force]
```

- **Targets.** `--agent` names one; `--dir` names one directory instead.

  | Agent | Directory GraphLoom writes | Override | Found here when |
  |---|---|---|---|
  | `claude-code` | `$CLAUDE_CONFIG_DIR/skills` (default `~/.claude/skills`) | `GRAPHLOOM_CLAUDE_SKILLS_DIR` | `claude` on `PATH`, `GRAPHLOOM_CLAUDE_BIN`, or `$CLAUDE_CONFIG_DIR` (default `~/.claude`) exists |
  | `codex` | `$CODEX_HOME/skills` (default `~/.codex/skills`; codex-cli 0.162's bundled skill installer writes there) | `GRAPHLOOM_CODEX_SKILLS_DIR` | `codex` on `PATH`, `GRAPHLOOM_CODEX_BIN`, or `$CODEX_HOME` (default `~/.codex`) exists |
  | `opencode` | `$XDG_CONFIG_HOME/opencode/skills` (default `~/.config/opencode/skills`; the global config directory `opencode debug paths` prints) | `GRAPHLOOM_OPENCODE_SKILLS_DIR` | `opencode` on `PATH`, `~/.opencode/bin/opencode` (its installer's default), or `$XDG_CONFIG_HOME/opencode` exists |

  `install` defaults to the agents found here; `update`, `list` and `remove`
  default to every target. Besides its own directory, opencode (verified
  against 1.19, `opencode debug skill`) also reads `.../opencode/skill/`,
  project `.opencode/skill(s)/`, and the external `~/.claude/skills` and
  `~/.agents/skills` (`OPENCODE_DISABLE_EXTERNAL_SKILLS=1` turns both off,
  `OPENCODE_DISABLE_CLAUDE_CODE_SKILLS=1` or `OPENCODE_DISABLE_CLAUDE_CODE=1`
  the first); Codex also reads `~/.agents/skills`. GraphLoom never writes
  either shared directory by default, so no agent loads a skill twice.
- **Duplicates.** When a shared directory an agent reads (`~/.agents/skills`
  for Codex and opencode; `~/.claude/skills` for opencode, unless that is
  Claude Code's own target) holds GraphLoom copies (with a marker) of skills
  that are also in that agent's own directory, `skills list` names them and
  the doctor warns (never fails) with a `skills duplicates (<agent>)` row and
  fix `graphloom skills remove <names> --dir <shared dir>`, which removes
  only the duplicated copies there. A shared directory that is
  some agent's own target (`~/.claude/skills` while `CLAUDE_CONFIG_DIR` is
  unset) holds that agent's copies and is not reported; directories without a
  marker are the user's and are never counted.
- **Marker.** Each installed copy holds `.graphloom-skill.json`:
  `{ product, skill, version, digest, installedAt }`. `digest` is the SHA-256
  of the `sha256sum`-style listing (`<sha256>  <relative path>` lines, sorted)
  of every other file in the directory, so the copy can be checked without the
  bundle it came from.
- **States.** `current` (files equal this version's bundle), `outdated`
  (unedited, from another version), `edited` (files differ from the marker's
  digest), `foreign` (a directory of that name without a marker: the user's
  own), and `missing`.
- **Never clobber.** `install` writes `missing` and `outdated` copies and
  skips `current` ones; it replaces an `edited` copy only with `--force`, and
  never touches a `foreign` directory. `update` refreshes only `outdated`
  copies GraphLoom installed, skipping `edited` ones with a notice; in a
  directory that holds any GraphLoom copy (with a marker) it also installs
  this version's skills missing there, so a release's new skill reaches every
  agent that already has GraphLoom's, and it installs none in a directory
  that holds no GraphLoom copy. `remove` removes unedited GraphLoom copies; an edited
  one only with `--force`; never a foreign directory. Each write goes to a
  temporary sibling directory renamed into place.
- **Setup** offers, after it writes the configs, to install the skills for each
  agent it found whose copies are missing or outdated (default yes). `--yes`
  installs nothing outside `~/.config/graphloom` and prints the command.
- **Doctor** reports a `skills (<agent>)` row in its configuration section for
  each agent found: `pass` when every copy is current (edited copies are
  named and kept), `warn` with fix `graphloom skills install --agent <a>` when
  some are missing, or `graphloom skills update` when some are outdated.
- **Upgrade and automatic updates.** After `install.sh` switches `current`
  (manual install, `graphloom upgrade`, or `--auto`), it runs the new
  version's `graphloom skills update --quiet` when that version ships
  `skills/`. Only copies GraphLoom installed are refreshed; edited ones are
  skipped with a notice (in `update/log` for automatic updates); a skill new
  in that version is installed for each agent with GraphLoom's skills.
  `self use` and `self rollback` do not refresh; `graphloom skills update`
  does.
- **Uninstall.** `self uninstall` runs `current`'s `graphloom skills remove`
  before it removes the install home, so unedited copies go and edited ones
  stay with a notice. When `current` cannot start, it names the directories
  that still hold a marker.

A copy installed with `--dir` is found again only with the same `--dir`, or
when that directory is an agent's own target: the state comes from the marker
alone, so copies installed with `--dir ~/.config/opencode/skills` before
opencode was a target are GraphLoom's own copies there and `update`,
`upgrade` and `remove` treat them so.

## 4. Verification

- `apps/graphloom/test/skills-lint.test.ts`: every skill's frontmatter parses,
  `name` equals its directory, `description` is present and within bounds, the
  body is within size bounds, and each skill carries the hard rules.
- `skills-lint.test.ts` also fixes the set of skills (eight, `graphloom-loop`
  included).
- `skills-drift.test.ts`: extracts every `graphloom <command> [<sub>]
  [--flags]` from the skills' code spans and blocks and fails when the built
  CLI's own `--help` lacks the command or the flag. A `graphloom hub <sub>`
  is checked against `graphloom hub --help` (one line per subcommand,
  `pause|cancel|archive` sharing one), and the skills together must name
  every hub operator command (`submit`, `list`, `inspect`, `watch`, `logs`,
  `limit`, `policy`, `pause`, `cancel`, `archive`, `resume`), the listening
  commands (`hub wait`, `hub inbox`) and the loop commands the loop skill
  drives (`status`, `decisions`, `tick`, `enable`, `disable`, `release`,
  `unpark`).
- `skills-install.test.ts`: install, list, update, remove, edit detection,
  foreign directories, `--force`, and the marker digest against `sha256sum`,
  all in a temporary `HOME`; every target with its variables (opencode with
  and without `XDG_CONFIG_HOME`, `GRAPHLOOM_OPENCODE_SKILLS_DIR`), finding
  opencode on `PATH` and at `~/.opencode/bin` (stub binaries), adopting
  copies installed with `--dir` at a default location; setup's offer,
  doctor's row, and the duplicate warning.
- `watch.test.ts`: each move kind and the 60 second batch, the heartbeat, each
  attention rule, both modes, the timeout, `--notify` (stdin, environment, a failing
  command logged), and cursor and snapshot persistence, on recorded run state with a
  fake clock; and the built CLI for the exit codes and output.
- `progress.test.ts`: each event kind from synthetic state, the cursor and
  `--since`, timeout, stop, a foreign cursor; and an end-to-end scripted run of
  the hello graph watched with `wait --until progress` that reports deltas.
- `install.test.ts`: upgrade refreshes installed copies (Claude Code's and
  opencode's), installs a skill new in the release beside them (and for no
  agent without GraphLoom's skills), and skips edited ones; uninstall removes
  them.
