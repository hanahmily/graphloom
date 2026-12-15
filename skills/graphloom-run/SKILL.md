---
name: graphloom-run
description: Start a GraphLoom run. Writes task.yaml (graph, repo, config profile, request), checks it with graphloom check, submits it to the run hub with graphloom hub submit when the hub is reachable (with --subject for an issue) and then listens with graphloom hub wait --submission until it needs the user, else starts graphloom run fully detached (setsid nohup) with an --on-stop hook that writes a marker file, captures the run id from the start line, and listens with graphloom watch. Listening is one blocking command (background in Claude Code, foreground and silently repeated in Codex, Cursor and opencode), never a polling loop. Use when the user wants to run a graph (for example issue-fix on an issue, or pr-design-review or pr-review on a pull request) on a repository; for issues a loop picks, see graphloom-loop.
---

# Start a GraphLoom run

## Hard rules

- **Start and monitor; never fix.** Your job is to start the run and report its
  progress. When it stops, for any reason, summarize why (the stop reason, its
  blocker and any question it asks, quoted) and ask the user what to do next.
  Do nothing more: no `graphloom resume`, no change to the environment, the
  task or the repository, no new run, no answer to a question the run asks, and
  no reading of GraphLoom's or the target repository's source to work around
  the stop. The user decides every next step.
- **No placeholder reaches a run.** Before writing the task, read the request
  the user gave: an unfilled template value (`<...>`, `TODO`, `TBD`, `...`
  standing for a choice) is a question, not an answer. Ask the user for the
  value and never start a run with a placeholder in it.
- Ask before anything outward-facing (push, pull request, issue creation,
  release). Starting a run is local, but confirm the task with the user first:
  a live run spends real model calls against its budgets.
- Never print or ask for a token or secret. If the graph reads GitHub, the
  runner config's `github.tokenEnv` names a variable; the user exports it in
  the shell that starts the run (for example
  `export GRAPHLOOM_GITHUB_LIVE_TOKEN="$(gh auth token)"`, run by the user).
  Never echo it.
- Read run state only through `graphloom inspect`, `graphloom stats`,
  `graphloom wait`, `graphloom watch` and `graphloom hub wait|inbox|inspect`;
  never edit `state.json`.
- Use only commands and flags `graphloom --help` lists.
- **Never use `pgrep`, `ps | grep`, or `kill -0` to decide whether a run is
  alive.** A `pgrep -f <pattern>` started from a shell matches that shell's own
  command line, so it reports "running" forever; that once hid a stopped run
  for two hours. Liveness is `graphloom wait` (it reads the durable state and
  the controller's owner claim) and the `--on-stop` marker.

## 1. Write the task

A task file selects a graph; the plugin does the rest. Put it in a working
directory of its own (the operator's, not the target repository).
Everything needed to write one is here and in `graphloom --help`; do not read
GraphLoom's source or built files to work out a field.

```yaml
graph: issue-fix                                  # a bundle under plugins/<graph>/ beside the task
repo: ./widgets                                   # the target repository, relative to this file
config: profiles/widgets.json                     # the plugin's profile, if it takes one
request: "Fix acme/widgets#42."                   # what to do; issue-fix names one issue
```

- Link an installed bundle by its **versioned** real path, never `current`:
  `mkdir -p plugins && ln -s "$(graphloom version --root)/examples/plugins/issue-fix" plugins/issue-fix`.
- Profiles live beside the task (copy one from `plugins/issue-fix/profiles/`
  and adjust it). Intake pins the profile's bytes; later edits do not change a
  started run.
- A `budgets:` block overrides the profile's defaults key by key. Do not raise
  budgets "to be safe"; the defaults come from measured runs.
- A repository that needs an exact Go, Java, Node, kind, Helm or kubectl names it in a
  `toolchains:` block (`  go: 1.27.4`, `  kind: 0.31.0`), never a path; an issue-fix
  profile may declare them in its `toolchains` section, and the task's block wins per
  name. When the repository already pins the version in a file, name the file
  instead of copying the version, so a bump needs no edit: `  go: from:go.mod`
  (its `go` line), `  node: from:.nvmrc` (or `.node-version`, or `package.json`
  when its `engines.node` is one exact version), `  java: from:.java-version`, or
  `from:.tool-versions`; a subdirectory's file works too (`from:web/.nvmrc`).
  GraphLoom reads it at the run's base commit, not the working tree. The operator maps each version to its install directory in
  `~/.config/graphloom/toolchains.json`, and `graphloom check` fails, naming the
  configured versions (and for `from:` the file and how to register the version),
  when one is not; its `toolchains` list shows what each resolves to now.
- **Paths:** `repo` and `config` are relative to the task file. The run's state
  goes to `<repo>/graphloom-state/<run>` and its worktree to
  `<repo>/graphloom/<run>` on branch `graphloom/<run>`, created from the
  checkout's `HEAD`, which is the base the delivered change sits on.
  Uncommitted changes in the checkout are only recorded, before and after
  (`sourceDirtyBefore`/`sourceDirtyAfter`); the run never uses them.
- A worked example ships with the install:
  `$(graphloom version --root)/examples/issue-fix-banyandb-task.yaml`.
- issue-fix first reads the issue and its pull requests from GitHub (Triage).
  An issue that is closed, or that a pull request (open, merged or closed)
  already closes (a closing keyword or reference, or head branch
  `fix/<issue>`), ends the run as `succeeded (skipped)` with no agent work:
  report that as the result, neither a failure nor a delivery. To
  run it anyway, only on the user's word, add a line of its own to the
  request: `ignorePullRequests: [37]` (those pull requests did not fix it) or
  `force: true`.

### Start from a fresh base

The delivered change sits on the checkout's `HEAD`, so a stale checkout means
a stale pull request (and conflicts at delivery). Before writing the task,
fetch the upstream default branch and compare:

```sh
git -C <repo> fetch <upstream-remote> <default-branch>
git -C <repo> rev-list --count HEAD..<upstream-remote>/<default-branch>
```

If `HEAD` is behind, tell the user by how many commits and ask whether to
start from the current upstream branch (for example a new worktree:
`git -C <repo> worktree add <dir> <upstream-remote>/<default-branch>`) or to
keep this base. Never move or reset the user's branch without a yes.

### The repository's own toolchain

When the repository pins a version in a file (a `go.mod` `go` line, a `.nvmrc`
or `.node-version`, an exact `engines.node` in a `package.json`, often with
`engine-strict`, a `.java-version` or `.tool-versions`) and the profile does not
already declare that toolchain, add it to the task's `toolchains:` block as
`from:<file>` (section 1), for example `  go: from:go.mod`. This is the way for a
**hub submission** (section 3), which never sees your shell: without it the run
gets the hub service's default Go or Node, and a profile check that compares
the version with `go.mod` fails. `graphloom check task.yaml` then shows the
version it resolves to; when the toolchains config does not map it, the message
names the entry to add (for Go also the one-line install `GOTOOLCHAIN=go<version>
go version`); relay that to the user, who registers it.

Only for a run started directly (`graphloom run`, detached, section 3) with no
toolchains declared do the command jobs (builds, tests, `npm ci`) use the `PATH`
of the shell that starts `graphloom run` or `graphloom resume`; GraphLoom itself
always runs on its bundled Node. Then compare the pinned Node with `node
--version` in that shell; if they differ and nvm has the pinned version
(`$NVM_DIR/versions/node/v<version>/bin`), put that directory first on `PATH` in
the start command of section 3; if it is not installed, ask the user. Prefer
`toolchains:` over the `PATH` prefix whenever the toolchains config can map the
version. Do the same for any other toolchain the profile's environment checks
report as the wrong version.

### A graph that prepares its own task

Some graphs fetch refs and pin commits for you (a review of a pull request
needs the head fetched, pinned by hash, and its merge base found).
`graphloom task new` asks the graph's plugin for a plan, validates it, fetches
over https with no hook or user Git configuration, never checks anything out,
and writes the `task.yaml`. A graph that does not prepare tasks says so, and
the task is written by hand as above.

```sh
graphloom task new pr-review apache/skywalking-banyandb#1234 --repo ./skywalking-banyandb --profile banyandb --dry-run
graphloom task new pr-review apache/skywalking-banyandb#1234 --repo ./skywalking-banyandb --profile banyandb
```

- The first line prints the plan and the task it would write and changes
  nothing; show it to the user, then run the second. The bundle is
  `plugins/<graph>/` in the current directory (`--out` changes where), and a
  profile is a name looked up in `profiles/` there and in the bundle, or a path.
- It refuses to replace an existing task unless `--force`; refs it wrote stay
  under `refs/graphloom/<graph>/` in the repository. The last line names the
  next command, `graphloom check` on the new task. Skip the hand-written
  task above and continue with section 2.
- Arguments after the graph name are the graph's own; `graphloom task new`
  passes them to the plugin, which refuses one it does not take.

### Reviewing a pull request: two graphs

A pull request is reviewed by two graphs, each its own run and its own task
directory. Ask the user which one they want; do not run both unasked.

- **`pr-design-review`** (round 1, the design review): is the change necessary,
  what is each high-level change for, does the codebase already have it. No
  Docker. Its task goes to `reviews/<repo>-<N>-design/task.yaml`. The graph
  argument `--all-questions` asks every question even when the change is
  judged unnecessary.
- **`pr-review`** (round 2, the detail review): correctness, maintainability
  and security reviewers with verified findings; it runs whether or not a
  design review ran. Its task goes to `reviews/<repo>-<N>/task.yaml`. The graph
  argument `--no-report` reviews from the pull request's own text and diff
  when no design review report is usable, instead of writing a report first;
  pass it only when the user asks for it.

```sh
graphloom task new pr-design-review apache/skywalking-banyandb#1234 --repo ./skywalking-banyandb --profile banyandb
graphloom task new pr-review apache/skywalking-banyandb#1234 --repo ./skywalking-banyandb --profile banyandb
```

Each then goes through sections 2 to 5 like any task. When a
`pr-design-review` run completes, relay its result line from `graphloom
inspect` as it is. A clean design review posts nothing and its result names
the next command (`Next: graphloom task new pr-review …`); tell the user, and
start that `pr-review` task only when the user asks for it, never by
yourself. A design review with open items posted them on the pull request.

## 2. Check before spending

```sh
graphloom check task.yaml
graphloom doctor --task task.yaml
```

`check` is free: the plugin loads, its declared data is valid, and its
environment checks (toolchains, logins, docker, ...) pass. `doctor --task`
adds the supervisor the run would pin and each agent role's harness. Fix every
failure before starting (see the graphloom-setup skill). For a new profile, a
zero-provider-call rehearsal is worth it: `graphloom rehearse task.yaml`.

## 3. Start it: through the hub, else detached

**Through the hub when it is reachable.** When the operator runs the run hub
(a systemd user service that queues runs under a concurrency limit and
continues them after cooldowns), submit to it instead of starting a process:

```sh
graphloom hub status
```

Exit 0 (healthy): submit as graphloom-hub section 2 says, on the user's yes,
and record the submission id beside the task:

```sh
graphloom hub submit task.yaml --key <name> --subject github:<owner>/<repo>#<n>
mkdir -p .graphloom-watch
printf '%s\n' <submission-id> > .graphloom-watch/submission
```

(`--subject` for an issue: while another submission, a loop's included, holds
it the hub refuses, naming it; report that.) Tell the user the submission id,
run id and queue state, and listen (section 5). Never start the hub yourself.
Start directly instead, as below, when it is unreachable (exit 1, `cannot
reach hub at ...`; say so, and that the operator starts it with `systemctl
--user start`), when it is faulted or shutting down (exit 3; quote its
`Fault:` line), or when the run needs what only your shell
has: a toolchain prefixed on `PATH` that `toolchains:` cannot name (section 1) or a token the user exports.
A hub run takes `PATH` and token variables from the hub service's
environment; ask the user whether it provides them.

**Detached.** Make a watch directory beside the task, write the stop hook as a small script
(so no quote nests inside the start command), then start the run fully detached
with stderr kept in a log (prefix the repository's toolchain on `PATH` first
when section 1 found one, as `PATH=<dir>:$PATH graphloom run ...`):

```sh
mkdir -p .graphloom-watch
rm -f .graphloom-watch/stopped
cat > .graphloom-watch/on-stop.sh <<'EOF'
printf '%s %s %s\n' "$GRAPHLOOM_STATUS" "$GRAPHLOOM_RUN_ID" "$GRAPHLOOM_STOP_REASON" > "$(dirname "$0")/stopped"
EOF
setsid nohup sh -c 'graphloom run task.yaml --on-stop "sh .graphloom-watch/on-stop.sh" > .graphloom-watch/report.json 2> .graphloom-watch/run.log' >/dev/null 2>&1 &
```

Every agent, Claude Code included, starts it this way, never as the agent
tool's own background command: when a tool's time limit (2 hours in Claude
Code) ends that command, `graphloom run` records the signal as `operator
stop`, and an issue-fix routinely takes longer. You learn of stops from the
`--on-stop` marker and `graphloom watch` (section 5), not the process's exit.

The hook runs once when the run leaves `running` (or the CLI crashes), with
`GRAPHLOOM_RUN_ID`, `GRAPHLOOM_STATUS` and `GRAPHLOOM_STOP_REASON` set. The
final report JSON lands in `report.json`.

## 4. Find the run

The CLI prints one line on stderr as soon as the run exists:

```text
graphloom: run 1a2b3c4d-5e6 started; state /path/to/widgets/graphloom-state/1a2b3c4d-5e6
```

Read it from `.graphloom-watch/run.log` (retry for a few seconds; intake and
the environment checks come first). If the log ends with an error and no such
line, the run never started: show the error and stop here.

Confirm it is alive:

```sh
graphloom wait <stateDir> --until progress --timeout 30s --json
```

Exit 0 or 2 with `summary.status` `running` is alive; 3 is a controller that
died (see graphloom-triage).

## 5. Listen

Listen with one blocking command, never a polling loop, heartbeat or timed
wake-up (graphloom-watch has the full rules). A first wait starts at "now",
so read the inbox once first (handle any event in it) and start the first wait
from its JSON `cursor`; later waits drop `--since`:

```sh
graphloom hub inbox --submission <s> --done --json
graphloom hub wait --submission <s> --until done --since <cursor> --timeout 9m
```

For a detached run outside the hub, record the state directory in
`.graphloom-watch/run` and use `graphloom watch <stateDir> --until report
--heartbeat 24h --timeout 9m` instead (graphloom-watch section 5).

- **Claude Code** (a background command re-invokes you when it exits): run it
  as a background command, the command's time limit at its maximum and
  `--timeout` a little under it (`--timeout 110m` under a 2-hour limit), and
  stay available to the user.
- **Codex, Cursor, opencode**: run it in the foreground with `--timeout 9m`
  (under the shell tool's limit). The user interrupts to talk, and says "keep
  listening" to resume.

On exit 3 (`nothing yet`; for `graphloom watch` exit 2 or a `move` report) run
it again at once, saying nothing.

`--until done` returns when the submission needs the user (a question, an
approval, a blocker, a failure) or ends, a success with nothing to deliver
(`[info]`: skipped, no repository, a rehearsal) included: relay it in a
line, offer no delivery.
On an event, relay it in one or two lines with its `next` commands, propose
the one next step (the user's own answer, graphloom-triage, graphloom-deliver),
act only on a yes, acknowledge it (`graphloom hub inbox --ack <event-id>`), and
listen again until the submission ended. A later session catches up with
`graphloom hub inbox`.

## 6. A run that stops for a decision

A graph may declare decisions for you as data and stop, final, with a result for
you to read before anything continues (`graphloom inspect` names them;
pr-design-review and pr-review declare none: each posts its review, or nothing,
and ends without waiting). Read what the stop
names, then decide:

```sh
graphloom session list <stateDir>
graphloom session open <stateDir> --stage answers
graphloom resume <stateDir> --decline <approval-id> --reason "the report is enough"
```

- `session open` forks a recorded Claude Code or Codex session in your own
  terminal, under the job's confinement with the checkout read-only, and
  records the conversation when you exit; it needs a terminal, so ask the user
  to run it themselves. It never changes the recorded session.
- `--decline <id>` and `--approve <id>` record your decision as evidence on the
  stopped run; only the user decides, so never run either without being told
  which. A version that cannot act on an approval refuses it and says why.
  An approval that declares inputs takes `--input <name>=<value>` with
  `--approve`, for example `graphloom resume <stateDir> --approve <approval-id>
  --input <name>=<value>`; ask the user for the values, never guess them.
- For a hub submission the same decisions go through `graphloom hub resume
  <submission>` (graphloom-hub section 6), on the same terms.
