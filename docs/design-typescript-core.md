# GraphLoom: TypeScript graphs and repairable execution

Status: current design direction, revised 2026-09-27; implementation partial.
This document supersedes the native Go plugin design in [core-design.md](core-design.md)
and its [Go package plan](codebase.md). Active TypeScript packages implement parts
of this design, including durable execution, Pi recovery, executor extensions,
and qualified repair. Live-provider qualification and full local-release
verification remain pending.
[Agent-host mode](design-agent-host.md) is newly designed, not implemented.
[Graph topology](design-graph-topology.md) is implemented: one traversal
engine, in which a graph declares nodes (its stages, also called steps here)
and directed edges, admission follows the live path the run took, and a node
may be supervisor-only. A definition without edges is normalized to an
implicit chain on the same engine, forward to the next stage and back to every
earlier one, which keeps the behaviour of an ordered stage list
([topology §3.3](design-graph-topology.md#33-definitions-without-edges-the-implicit-chain)).

## 1. Decisions and scope

GraphLoom is a graph-native harness for multiple agents. Users implement executable
graphs in TypeScript. The controller and public SDK are also TypeScript, running on
Node.js. Each graph supplies deterministic code around agent judgment. A task file
selects a graph and repository; it does not encode every route or recovery case.

The core has three modules:

| Module | Owns |
|---|---|
| Graph/plugin | Required stages and outcomes, normal task construction and routing, executor implementations, default validators, convenient corrections for known failures |
| Supervisor | One logical supervisor per run, a fresh model session per recovery episode; drive the graph to successful completion under failure—investigate, reenter, repair, and exhaust authorized remedies before stopping |
| Controller | Execution admission and lifecycle, state, artifacts, validation scheduling, accepted receipts, worktrees, budgets, and version transitions |

Plugins own execution logic; the controller owns its durable lifecycle. GraphLoom
provides built-in executors for common needs, including GitHub, and plugins can
supply additional executors using the same public interface. Domain integrations
do not belong in the controller state machine. See the
[executor design](design-executors.md) for extension, invocation, and recovery.

The plugin's declared graph is fixed for a run: its nodes (called stages in the
SDK), its edges, identities, names, start and terminal nodes, and required
outcomes ([graph topology §1](design-graph-topology.md#1-decisions)). The
supervisor may repair any failing implementation inside the plugin, but cannot
add, delete or rename a node, add, delete or redirect an edge, or bypass a node
the live path needs. Required outcomes remain unchanged. The controller applies
decisions from either source; the plugin cannot veto an otherwise admitted
supervisor recovery operation.

Diagnostic, build, test, review-of-repair, and retry jobs are supporting executions
attached to an existing step or its recovery episode. They do not become new plugin
steps. Reentry creates another attempt of an existing step, not a replacement step.
Every plugin step must be declared at intake; dynamically invented or optional
repair steps cannot evade this fixed-step contract.

The first complete release is a local Linux CLI, a Pi SDK supervisor backend with
multiple configured model providers, one job at a time (a graph may send a [batch of read-only diagnostic jobs](#batch-dispatch) that the runner runs side by side, one at a time by default), and an isolated Git worktree.
Claude Code and Codex supervisor harnesses, selected by the plugin as data, are
implemented by the [supervisor harnesses design](design-supervisor-harnesses.md).
The example is **Write → Review**, producing a local file change. It includes bounded recovery and one tested plugin-repair transition.
No RSI, cross-run memory, portal, distributed scheduler, or automatic publication
is part of this release. Multiple roles do not require parallel execution.

### Execution modes

The existing **standalone** mode uses the GraphLoom CLI as driver and Pi as the
supervisor backend (Pi, Claude Code, or Codex; see
[supervisor harnesses](design-supervisor-harnesses.md)). The proposed **agent-host** mode attaches an existing coding
session, which executes admitted implementation work and supplies supervisor
judgment during recovery. It requires no second Pi supervisor. Both use the same
graph, controller state, executor lifecycle, validation, and repair admission.

Mode is selected at invocation and pinned for a run; task YAML remains unchanged.
One primary host can fulfill worker and supervisor roles in normal and recovery
phases, but
cannot fulfill an independent reviewer requirement for its own work. Independent
review uses another session. See [agent-host mode](design-agent-host.md) for the
host protocol, evidence, leases, accounting profiles, and implementation milestones.
Its mode-specific session and accounting rules extend the standalone defaults below.

### Why TypeScript replaces native Go plugins

A third-party `.so` can hide the very gate that needs repair. TypeScript source
packages make inspection, patching, testing, and new-process activation practical.
One language also avoids a Go-to-JavaScript extension seam in this early project.

The language alone is insufficient. A `.d.ts` describes types, not implementation;
minified output, binary dependencies, and remote services can remain opaque.
Repairability is an explicit package and authority contract. See the
[TypeScript declaration-file documentation](https://www.typescriptlang.org/docs/handbook/declaration-files/introduction.html).

## 2. Task and operator experience

Keep the minimal task file:

```yaml
graph: hello
repo: ./test-repo
request: |
  Create GREETING.txt containing exactly "Hello, GraphLoom!" followed by
  one newline. Do not modify other files.
```

```sh
graphloom task new <graph> <args…> [--repo <dir>] [--profile <name|path>] [--out <dir>] [--dry-run] [--force]
graphloom run task.yaml
graphloom inspect <run-id>
graphloom stop <run-id>
graphloom resume <run-id>
graphloom delete <run-id> [--force]
graphloom session list <run-id>
graphloom session open <run-id> [--stage <stageId> [--from-original] | <session>]
```

`session open` starts the agent of a session the run recorded, on a fork of
it, in the user's terminal, and records the conversation when the agent exits
([§15](#15-opening-a-recorded-agent-session)).
`task new` asks the graph's plugin for a declarative plan, executes its
bounded generic steps (fetch a ref, resolve a commit, pin a ref, write the
task) in the task repository, and writes `task.yaml`
([§16](#16-preparing-a-task-graphloom-task-new)). Writing the file by hand
stays valid.

Every command that takes a run (`inspect`, `stats`, `wait`, `watch`, `stop`,
`resume`, `delete`, `replay`, `switch-model`, `session`) takes its state
directory or its run ID. A run ID is looked up under `--state-root` when given;
otherwise under the default state root of the repository the command runs in
(`<repo>/graphloom-state`), then under the run hub's runs directory
(`<hub directory>/runs`, [run hub](design-run-hub.md)). A run found nowhere is
refused with the places looked in and how to name it instead (its state
directory, or `--state-root`). The lookup is the CLI's: the controller is
handed the state directory found.

A task may name the toolchains its run needs, by exact version
(`toolchains:` with `go: 1.27.4`, `java: 25.0.4`, `node: 24.22.3`, `kind: 0.31.0`,
`helm: 4.1.1`, `kubectl: 1.35.0`), and a graph may declare them for its task config
(`GraphDefinition.toolchains`, an issue-fix profile's `toolchains`), the task's
winning per name; the operator's toolchains config maps each to its install
directory, the run pins the result, and every process of the run gets them first on `PATH`
([per-run toolchains](design-toolchains.md)). Instead of a version, an entry may
name the repository file that holds it, `go: from:go.mod` (also `.nvmrc`,
`.node-version`, an exact `package.json` `engines.node`, `.java-version`,
`.tool-versions`, in a subdirectory too): the CLI reads it at the run's base commit
at intake, never the working tree, resolves the version it names like a literal one,
and the pin records the file and commit (`toolchains[].source`), so a repository's
version bump needs no task, profile or loop edit
([§2.1 there](design-toolchains.md#21-a-version-the-repository-names-fromfile)).
`graphloom run` hands the base it read at to the controller, whose intake starts from
that commit (`RunRequest.base`), and the controller refuses a pin read at another;
a later base move keeps the pin, and `resume --toolchain` moves it to a literal.

These are target interfaces. Relative paths resolve from the task file. `hello`
selects an operator-installed bundle at `plugins/hello/` beside that file. Reject
path traversal. Installation and dependency preparation are separate from run
startup; there is no automatic registry download on a run's execution path.

Delete removes a stopped or finished run's worktree, `graphloom/<run-id>` branch,
and state directory, in that order and with `state.json` last, so a delete that
fails partway can be repeated. It refuses a run that is running, owned by a live
controller, or has an active session in this process, and a state file whose
directory, worktree, or branch is not the run's own name. Creating the worktree
records the run's state directory in the repository's git config
(`branch.graphloom/<run-id>.graphloomStateDir`); delete touches a worktree or
branch only when that record names this run, so an edited state file cannot
point it at another run. Uncommitted worktree changes, ignored files included,
and branch commits beyond the pinned head are discarded only with `--force`, and
the branch is deleted only at the tip that was checked.
For agent-host runs, deletion also checks durable host quiescence and execution
reconciliation under the run lock. It refuses while native work may still be
active or effects remain unreconciled, even after the controller service exits.
`--force` does not bypass this check or permit removal of the reconciliation
journal; see the [host lifecycle contract](design-agent-host.md#leases-disconnection-stop-and-resume).

A task may also carry `base: <commit>` (a hash, tag or branch of the task repository). Intake
checks it with `git rev-parse --verify <base>^{commit}`, refuses anything that is not a commit,
and pins that commit instead of `HEAD`: the run's worktree starts at it, and the candidate
digest, `git diff <pinned>` and checkouts all measure the change from it. Without `base:`, the
task's `baseSource: remote | local` (or, when it names none, its caller's default) decides:
`local` pins the clone's checked-out `HEAD`; `remote` fetches the repository's remote and pins its
default branch's current head, refusing the intake when the fetch fails
([run hub §3.5](design-run-hub.md#35-where-a-run-starts-the-remotes-default-branch)). `graphloom
run` defaults to `local`, a hub submission and a loop's start to `remote`; `base:` and
`baseSource:` together are refused. `inspect` shows the commit and where it came from as `base`
(`source` `task` with the `requested` name, `local`, or `remote` with `remote`, `branch` and
`fetchedAt`).

**A graph that needs no repository.** Whether a task names `repo:` is the
bundle's say, not the task parser's. The manifest declares
`repository: "required" | "none"`, as it declares `taskConfig`; absent means
`"required"`, so every graph written before the key keeps its behavior.
`"optional"` (a task's own folder, snapshotted) is reserved and refused until a
folder stage exists: `manifest repository must be "required" or "none", got
"optional"` (the same sentence for any other value). `parseTaskYaml` accepts a
task with no `repo:`, and intake decides after reading the bundle's manifest
(`manifestRepository`, `packages/controller/src/intake.ts`):

- `required`: `repo:` must name a directory in a git repository, as above. A
  task without one is refused with `graph <id> needs a repository: name it
  with repo: in the task file`.
- `none`: `repo:`, `base:` and `baseSource:` are refused, with `graph <id> works without a
  repository; remove repo: from the task file` and `graph <id> works without a
  repository, so base: names nothing; remove it` (likewise for `baseSource:`). The controller makes the
  run's private repository at `<stateDir>/repository`
  (`createPrivateRepository`, `packages/controller/src/private-repository.ts`)
  and pins it. It holds one fixed empty commit, `PRIVATE_REPOSITORY_COMMIT`
  (`92fb572e8a9f58f9d4b978ea898bf900181c8be0`, the empty tree authored and
  committed by `GraphLoom <graphloom@invalid>` at time 0), written with
  `git hash-object` rather than `git commit`, so no user, signing, hook or
  object-format configuration can change its hash, and git runs with no user or
  system configuration. The run, its resume, the hub's request digest and the
  gate fingerprint can therefore depend on that hash. `/graphloom/` (where run
  worktrees go) is excluded in `.git/info/exclude` so the checkout reads as
  clean; a repository marked by the local config key `graphloom.privateRepository`
  is the only kind the creator accepts again (idempotent), and anything else at
  that path is refused as not made by GraphLoom. Downstream code sees an
  ordinary repository, so the persisted formats do not change.

The private repository lives in the run's state directory, so a standalone run
of a `none` graph has no default state root (the default is
`<repo>/graphloom-state`, and there is no repo): `graphloom run` refuses with
`graph <id> works without a repository, so its runs have no default state root;
pass --state-root <dir>`. The hub always supplies one. Through the hub, the
submission records the task file's directory as its `repoPath` and
`PRIVATE_REPOSITORY_COMMIT` as its `baseCommit`, and links no `repo` into the
submission's directory (`apps/graphloom/src/hub-input.ts`).
The mode is fixed at intake like the other pins: `resume --update-plugin` (and
the hub's `--update-plugin` remedy, which is the same resume) refuses a bundle
whose manifest declares another mode, with `the installed bundle declares
repository "<new>" but this run was started with "<old>"; a plugin update
cannot change it`. A repair never re-runs intake, so the run keeps the
repository it started with.
`graphloom task new` refuses a `none` graph (`graph <id> works without a
repository; write task.yaml by hand`, [section 16](#16-preparing-a-task-graphloom-task-new)),
and `graphloom loop evaluate` accepts one, since it reads the bundle and has no
use for a task.

Three messages change for graphs that already existed, with no change of
behavior: a required graph's task without `repo:` now says `graph <id> needs a
repository: name it with repo: in the task file` (a task missing `graph` or
`request` says `task.yaml must declare graph and request`; both were
`task.yaml must declare graph, repo, and request`); an empty or blank `repo:`
counts as absent, so it gets that same message; and a manifest whose JSON is
not an object (`[]`, say) is refused with `manifest is not valid JSON` instead
of a graph id mismatch.

Intake pins the task, repository HEAD (or its `base`), graph definition, plugin bundle, runtime
profile, grants, and finite budgets. A task may also name a JSON `config:` file
relative to it; intake pins its bytes and digest, and the plugin host hands that
pinned value, unread by the controller, to `describe`, `advance` and every
validator, so one graph can serve many repositories. Resume uses the pinned
copy. See the [issue-fix design](design-issue-fix-graph.md#how-the-config-is-pinned-and-passed).
The operator installation policy records whether local source
repair or validator substitution is authorized, avoiding repeated approval for
repairs already within that scope. Plugin metadata alone grants no authority.

Intake applies budgets in layers, after the plugin first describes itself:
the controller's defaults, then the graph's declared `defaultBudgets`, then
the task's own `budgets` ([finite limits](#10-finite-limits)).

Inspect shows the required stages, the topology with the live path, its tail and
every visit ([topology §8](design-graph-topology.md#8-operator-surfaces)), current attempt, normal/recovery mode, active
job and phase, validation evidence, concise decision reasons, correction allowance,
plugin version history, and the evidence a stop cites. Show build/test/review/activation
phases during repair. Expose useful explanations and evidence references, not
private model reasoning.

## 3. Plugin package and trust

A source-repairable plugin ships:

```text
plugins/hello/
  package.json
  package-lock.json
  tsconfig.json
  graphloom.manifest.json       # generated bundle metadata
  src/graph.ts                  # definition and normal routing
  src/validators.ts             # default validation implementations
  src/executors.ts              # optional custom execution implementations
  test/                        # positive, negative, and regression cases
  dist/                        # built JavaScript and source maps
```

The manifest records graph/version, SDK protocol, source/build/dependency digests,
entry points, private-state schema, repair contract, and required runtime profile.
Readable acceptance requirements are exported with the graph definition and
included in the generated manifest. The controller loads metadata as data and
checks it against the loaded definition in a child process before activation.
They cannot disagree silently.

Pin the compiler and Node runtime profile, dependency lockfile, compiler options,
and exact tested build artifacts. Build from the shipped source in an isolated
builder; run the resulting artifact whose digest appears in qualification records.
A source archive unrelated to an opaque executable is not a repairable bundle.
Source maps and type declarations supplement source; they do not replace it.

| Contract | Permitted recovery |
|---|---|
| Source-repairable | Inspect and patch shipped source in a run-local copy, test and independently review, then activate an admitted replacement |
| Opaque | Retry or repair its environment; use an alternative validator only when requirements are independently readable and substitution is preauthorized; otherwise stop for supplier/operator action |

Source repair requires permission to modify the relevant code and usable source,
build dependencies, and tests. A plugin wrapping an unavailable service or binary
must disclose that dependency; calling the wrapper TypeScript does not make the
hidden behavior repairable. The MVP qualifies source-repairable plugins; any opaque
bundle it admits must visibly retain the limited contract above.

The manifest's `repairContract` is `source-repairable` or `opaque`; a bundle that
declares none is opaque, and a patch cannot change it. The run view shows the
contract with the operator's grants, so the supervisor sees the limit before
spending a correction. On an opaque bundle, QualifyRepair refuses a plugin patch.
A validator repair is a substitution only: it needs the `validatorSubstitution`
grant, a `requirementId` whose statement the manifest pins, and a candidate that
adds files without editing or deleting the bundle's own. Any other request stops
the run with reason `opaque gate`. The blocker says what is missing, and the stop
cites the evidence the escalation and the supervisor referenced. No snapshot is
taken and no correction is spent.

Jobs the supervisor originates (every dispatch made in recovery) are confined to
the run's scope: the runner mounts the filesystem read-only except the job's
worktree, its linked-worktree administrative directory, the run's scratch directory
(`<stateDir>/scratch`), and a private `/tmp`, using bubblewrap, and points `TMPDIR`,
`GOCACHE`, `GOTMPDIR`, `GOENV`, `npm_config_cache` and (for executors that keep no
state of their own) `XDG_*` into the scratch directory, which goes once the run succeeded
([§22](#22-how-long-a-runs-scratch-directory-lives)). When Go is installed, the job
also gets a run-scoped `GOMODCACHE` in scratch that reads through the operator's cache
without writing it: the runner reads the operator's effective `go env GOMODCACHE GOPROXY
GOFLAGS` once, host-side, then sets `GOPROXY` to `file://<operator cache>/cache/download`
followed by the operator's proxy list, and adds `-modcacherw` to `GOFLAGS`. The
operator's checksum-database cache (`cache/download/sumdb`, small) is copied into the run
cache (never linked, links in it skipped) so checksum verification works offline. An operator
with `GOPRIVATE` or `GONOPROXY` set keeps the pre-existing behavior instead (their cache
read-only and unredirected, so cached private modules resolve and uncached downloads are
not available), because Go would bypass every proxy for those paths. The private
`/tmp` is used only when nothing the job reads lives under `/tmp`; the runner passes that
launch scope to admission, which accepts a write under `/tmp` only when it is private.
The read-only root is bubblewrap's recursive bind of `/`, which copies the host's
mounts and then remounts each one read-only. A host mount that goes away in between
(containerd mounts `/tmp/containerd-mountNNN` for each `docker exec` or healthcheck)
fails that setup with `Can't bind mount … Unable to apply mount flags: remount "…":
Invalid argument` (or `No such file or directory`). The runner then starts the same
launch again, at most four starts in all, waiting 100, 200 and 400 ms between them,
and only when the job's process provably never ran. bubblewrap reports an `exit-code`
on its `--json-status-fd` only for a command it executed: it writes a byte on a
close-on-exec pipe immediately before `execvp`, and its monitor reports the exit code
only when it reads that byte. So the runner restarts a launch only when no exit code was
reported and bubblewrap's whole standard error is that one message. The command never
holds the status descriptor, so it cannot forge the signal. The bubblewrap probe behind
"can this machine confine" retries the same way. Binding only chosen top-level
directories instead of `/` would not avoid the failure. Container runtimes also mount
under `/var/lib` and `/run`, and a job whose workspace is under `/tmp` needs `/tmp`
bound too. Leaving out what the root shows would change what a confined job can read.
A runner that cannot confine
a job (no bubblewrap, or a non-Linux host) refuses it, in-turn and again at run time,
rather than running it unconfined. This holds whatever `allowUnrestricted` says for
the graph's own jobs. An agent executor's own login and history directories stay
writable. A proposal that visibly changes the host (a `go env -w`, an `rm` of a path
outside the scope) is refused in-turn with "host change needs the operator: report it
as a blocker". The operator's `hostRepair` task grant (off by default) lifts the
confinement; each such job is then recorded in `state.hostChanges`, in `inspect`, and
as `hostChange` evidence. Environment faults outside the run are the operator's: the
supervisor reports them as a blocker with evidence.

### A job's processes end with it

Everything an executor job starts ends when the job settles, whether it succeeded,
failed, timed out or was cancelled: an agent's background shell (`make e2e &`, a
`setsid` or `nohup` process in its own session) must not keep running, and holding
memory, after its job. The runner contains each job it starts in an executor worker:

- **Under the run hub**, the job runs in a child cgroup of its launch's cgroup
  ([run hub §6](design-run-hub.md#6-launch-containment-and-restart)). The worker
  enters it before it executes, so no descendant escapes it by changing session or
  process group, and settling writes `cgroup.kill` and removes the cgroup.
- **Otherwise** (a plain `graphloom run`, a host without a delegated cgroup), the
  job's environment carries `GRAPHLOOM_JOB_MARKER=<run>:<token>`, which the agent
  harnesses pass on to the agent CLIs and their shells, and settling kills (SIGKILL)
  every process of the user whose environment holds the job's marker. The limit: a
  process that clears or replaces its environment (`env -i`, a daemon that resets
  it) is not found. Docker containers are outside both; the runner's run-labelled
  container cleanup covers them as before.

Settling waits for this, bounded (5 s for a cgroup to empty, 5 s for a marker
sweep, which runs in a disposable child process killed on its timeout, since a
`/proc` read can stall under memory pressure), and never fails the job over it. The confined worker's pid namespace
(above) already ended what a bubblewrap-confined job left; containment adds the
unconfined jobs, which are most agent jobs.

A job's model requests are reserved against the run's `agentInvocations` budget, and
a refused reservation says why (`ModelCallRefusal`, through `ExecutorUsage.refusal()`
and the worker protocol's `model_call_result.refusal`): `budget` (the budget is spent,
down to the recovery reserve), `fenced` (the job is no longer current: the run
stopped or moved on), or `unavailable` (the reservation itself failed: the run lock
timed out, the state could not be read or written). Only `budget` reads as
`model request budget exhausted`; the agent harnesses (Claude Code, Codex, Pi) report
`unavailable` as `model request reservation failed (infrastructure failure, retryable;
not a spent budget): …` and `fenced` as `model request refused: the job is no longer
current: …`. An executor without the cause (an older host) reads every refusal as a
spent budget, as before.

The run report's `sourceDirtyAfter` (the source checkout's changed, untracked and
ignored paths after the run) is bounded the same way: it leaves out GraphLoom's own
trees in the checkout (the run worktrees under `graphloom/` and a state root inside
it), and a scan that does not finish within 30 s is abandoned, its `git` killed and
released, with `sourceDirtyAfterSkipped` saying so. The state is final by then, and
nothing may keep the controller from exiting.

### A job's own confinement

**Host control sockets.** A Unix socket is reached through the filesystem, not the network
namespace, so a read-only bind of `/` (and `--unshare-net`) leaves every socket under `/run`
usable. Reaching some of them is a way out of the sandbox: the Docker daemon (root-equivalent
for the `docker` group), the hub's control socket (archive, purge, cancel as the operator), the
session bus or systemd's private socket (a job starts a unit under the user's systemd manager,
which runs outside `bwrap` and reaches Docker, the hub and everything the operator can write),
and the credential agents (gpg-agent, ssh-agent), which sign and decrypt as the operator. So every
launch `confineWorker` builds, for a job under the run scope or its own `bwrap` confinement and
for an agent worker (supervisor harnesses and `session open` included) alike, hides the
well-known sockets of four groups, after the root bind and after every declared bind. Two forms:
- A **directory** that holds nothing but sockets and their state is replaced by an empty read-only
  tmpfs (`--tmpfs <dir> --remount-ro <dir>`), so a socket the host creates or replaces there
  during the job is hidden too. It is applied only when the directory exists at job start and
  neither holds nor sits under one of the job's own paths (writable, read, working directory,
  declared binds, or a socket of a group the operator exposed); then the sockets inside are masked as
  files instead. A link in a hidden directory to a socket outside it has its target masked as a file.
- A **socket file** whose directory also holds things jobs need is replaced by an empty file
  (`--ro-bind /dev/null <path>`) when it exists at job start. `connect()` then fails with
  `ECONNREFUSED`/`ENXIO`.

Paths are resolved through links, and come from the runner's environment and the job's:
- `docker`: directories `/run/docker`, `/run/containerd`, `/run/podman`, `<runtime>/docker`,
  `<runtime>/podman` (`<runtime>` is `$XDG_RUNTIME_DIR` and `/run/user/<uid>`); files
  `/run/docker.sock`, `/var/run/docker.sock` (both directly in `/run`, which stays shared),
  `<runtime>/docker.sock`, `$DOCKER_HOST` when it is a `unix://` path, and the LXD sockets
  (`/run/lxd-installer.socket`, `/var/lib/lxd/unix.socket`, `/var/snap/lxd/common/lxd/unix.socket`;
  LXD group membership is root-equivalent).
- `hub`: directory `<runtime>/graphloom`; file `$GRAPHLOOM_HUB_SOCKET` (a run the hub launches
  carries it; its directory is the operator's choice, so only the file is masked).
- `bus`: directory `/run/dbus`; files `<runtime>/bus`, `<runtime>/systemd/private`,
  `/run/systemd/private` (`/run/systemd` holds name resolution, so it stays) and the `unix:path=`
  of `$DBUS_SESSION_BUS_ADDRESS`.
- `agents`: directory `<runtime>/gnupg` (gpg-agent and its ssh, extra and browser sockets,
  dirmngr, keyboxd) and a `/tmp/ssh-<id>` directory of `$SSH_AUTH_SOCK`; files `$SSH_AUTH_SOCK`,
  `S.gpg-agent`, `S.gpg-agent.ssh`, `S.gpg-agent.extra`, `S.gpg-agent.browser`, `S.dirmngr` and
  `S.keyboxd` in `~/.gnupg` and `$GNUPGHOME`, and `<runtime>/openssh_agent`,
  `<runtime>/ssh-agent.socket`, `<runtime>/keyring/ssh`, `<runtime>/gcr/ssh`. Unless `agents` is
  exposed, `SSH_AUTH_SOCK` and `GPG_AGENT_INFO` are also removed from the job's environment.

`/run` itself is not masked: DNS (`/run/systemd/resolve`), `/run/lock` and a user's runtime
toolchains stay. The runner config's `confinement.exposeHostSockets` lists groups to leave
reachable (`docker`, `hub`, `bus`, `agents`); it is validated strictly (an unknown value is
refused, naming the allowed ones), defaults to none, and is applied by the runner, never the
controller. A job that deliberately runs `docker` inside such a confinement (a
supervisor-originated command in recovery, a graph job with its own `bwrap` confinement) needs
`"confinement": { "exposeHostSockets": ["docker"] }`; one that signs with the operator's key
needs `"agents"`. Docker-confined command jobs are not affected: the `docker run` is made by the
executor process, outside the job's confinement.

What this does **not** cover (issue #378):
- A socket **file** is masked by a bind of the file that exists at job start: `/run/docker.sock`,
  `/var/run/docker.sock`, the systemd and session-bus sockets and the sockets an environment
  variable names are not in a directory of their own, so one the host replaces (unlinks and
  re-creates) or creates during a job is not covered.
- A masked directory that does not exist at job start (Docker not yet running) is not masked,
  and one a job's own paths touch falls back to the file masks above.
- Sockets of other tools: `snapd` and `snapd-session-agent`, other tools' sockets in `/tmp` (a job
  that reads under `/tmp` keeps the host's `/tmp`), and any socket at a path no list names,
  including an `$SSH_AUTH_SOCK` or `GRAPHLOOM_HUB_SOCKET` the job's environment does not name
  and `hub.json` moved.
- Abstract Unix sockets (`unix:abstract=`) and localhost TCP services when a job has network: a
  job with network enabled shares the host network namespace (a broader, older gap).

Two behaviours follow from a mask being a bind mount of the file that exists when the job
starts. A socket created later is not masked. A socket replaced (unlinked and re-created) while a
job runs detaches the mask, so a package upgrade or a hub restart during a directly launched long
job can re-expose it (hub-launched runs are killed on a hub restart). And the supervisor harness
and `session open` launches are masked with no opt-out: a supervisor cannot run `docker logs`.
The CLI tests import the built `dist/`; run `npm run build` before them.

**Shared build caches (#507).** A confined job's `GOCACHE` and module cache otherwise live in the
run's scratch directory, so every checkout starts cold (a lint or build of a large Go repository
costs minutes that a warm cache turns into seconds). The runner therefore gives the confined jobs of
one repository a shared cache directory: `<dir>/<name>-<12 hex of sha256(repository path)>/` holding
`go-build` (`GOCACHE`), `go-mod` (`GOMODCACHE`) and `golangci-lint` (`GOLANGCI_LINT_CACHE`). The
repository is the source repository the controller names in the job's scope
(`JobConfinement.repository`, the run's intake repository path), so every checkout and every run of
one repository shares, and two repositories never do. The directory is created and kept mode 0700,
is bound read-write like the scratch directory (a link in its place is refused), and the module cache
still reads through the operator's cache over the `file://` proxy and keeps `-modcacherw`; a
private-module operator (`GOPRIVATE`) keeps today's unredirected, read-only module cache. These caches are
content-addressed and lock themselves, so concurrent jobs are safe. A cache variable the job's own
environment already sets, naming a path the job can write, is kept; one naming an unwritable path
(the operator's `~/.cache/go-build`) cannot work under confinement and is replaced. Runner config:
`confinement.sharedCaches` is on by default; `false` turns it off (caches stay in the run's
scratch), `{ "dir": "<absolute or ~/ path>" }` moves it. The default directory is
`$GRAPHLOOM_HUB_STATE/caches` for a hub-launched run (beside `runs/`, on the volume that holds the
runs) and `$XDG_STATE_HOME/graphloom/caches` otherwise. The tradeoff is isolation: a job that
poisons the cache can affect a later job of the same repository (a job already runs that
repository's code, and the cache is never shared across repositories). Docker-confined command jobs
are not affected. The directory grows without bound; delete it to reset it.

**Go heap limit under a launch's memory limit.** The hub runs each launch in a cgroup with `memory.high`
(two thirds of `launchMemoryMax` by default) and stops a launch that stays throttled. Go does not read
cgroup limits: a Go program (golangci-lint on a large repository, a `go test` binary) lets its heap grow
past `memory.high`, anonymous memory cannot be reclaimed, and the kernel then throttles every thread of
the program instead of the Go collector working harder. A lint that takes seconds to minutes with a
heap under the limit then runs until its own timeout and winds down for tens of minutes (BanyanDB's
`make lint` in `banyand/`, peak heap 2.9 GiB under a 2.7 GiB `memory.high`: over 28 minutes
throttled, 63 seconds with `GOMEMLIMIT=2000MiB`). A confined job therefore gets `GOMEMLIMIT` set to
75% of the tightest numeric `memory.high` or `memory.max` of the runner's own cgroup and its
ancestors (cgroup v2 only; nothing is set when none is limited). A `GOMEMLIMIT` the job's
environment already carries is kept. The limit is soft, per Go process: two Go processes running at
once each get the whole value. Runner config `confinement.goMemoryLimit`: `false` sets nothing,
`{ "fraction": 0.5 }` changes the share, `{ "limit": "2GiB" }` is used as is (a Go memory limit with
an optional `B`, `KiB`, `MiB`, `GiB` or `TiB` suffix). The Claude Code and Codex supervisors' confined
launches always use the default; `session open` sets none.

A job may also ask for confinement beyond the run's scope with `JobSpec.confinement`, as data
the SDK validates when the job is pinned. The runner enforces it, and refuses the job, in-turn and
again at run time, where the machine cannot (no bubblewrap, no Docker, an executor it does not
apply to), never running it unconfined.

- `{ kind: "bwrap", network, mask, binds }` for an agent or command job: the root is read-only,
  the home directory is an empty tmpfs with holes only for the executor's own state (`ownState`)
  and what it needs to start, `mask` paths (absolute or `~/`) are hidden, `binds`
  (`{ path, readOnly }`) are added, and `network: false` removes the network
  (`--unshare-net`). The workspace stays writable unless the job is `readOnly`. It builds on
  the run-scope confinement above, so the controller gives such a job the run's scope. In a
  rehearsal, where `GRAPHLOOM_REHEARSAL_SCENARIO` names the scenario file, the runner also
  leaves that file's directory writable, since the stand-in model records beside it.
- **Read-only jobs and the shell.** A read-only job under a `bwrap` confinement runs with the
  workspace (and the run's other writable paths) mounted read-only: only its artifacts, its agent
  session, the executor's own state (an agent's login) and the run's scratch directory (the redirected temp and cache directories) stay
  writable. The sandbox, not a permission policy, then keeps the job from changing the workspace,
  so an agent executor may give such a job a shell. The runner says so with one signal: it sets
  `GRAPHLOOM_READONLY_SANDBOX=1` (`READONLY_SANDBOX_ENV` in the SDK) in the environment of the
  executor process it launched, only for a `readOnly` job it actually started under its own
  `bwrap` confinement that declares no read-write bind (one could reopen the workspace), and it removes any inherited value from every other launch. The signal
  is never read from job input, and an agent harness's own child processes do not inherit it. The
  coding-agent executor reads it into `CodingSessionOptions.readOnlySandboxed`; the Claude Code
  permission policy then admits `Bash` for a read-only job. Without the signal (no confinement,
  a docker or writing job, a harness started outside the runner) `Bash` stays denied for a
  read-only job, and `Write`, `Edit`, `NotebookEdit` and write tools stay denied either way. The
  shell can still read what the sandbox shows and use the network the confinement allows; it can
  write the run's scratch directory and the job's artifacts. A Codex job has its own shell
  inside Codex's read-only sandbox and is unaffected. The coding-agent executor's digest changes
  with this behavior, so an existing run needs `--update-executors` to use it.
- `{ kind: "docker", image, cpus, memory, pids, tmp, wallClockMs, writable, readOnly, env }`
  for a command job that runs untrusted code: each command runs as one `docker run` built from
  the data in `packages/runner/src/sandbox-docker.ts`: `--network none`, the memory and pids limits,
  `--read-only` with a `tmp` tmpfs, the operator's uid, `--cap-drop ALL`, `no-new-privileges`
  and `--pull never`. The image must be pinned by `@sha256:` digest. Only the `writable` and
  `readOnly` paths are mounted (each at its own path; `.` is the job's workspace, a relative path
  is under it, `@scratch/<dir>` is under the run's scratch directory), and only `env` is passed:
  no host environment reaches the container. A stop or the container's wall clock ends in
  `docker kill` by name; a resume removes the containers labelled `graphloom.run=<run>`
  (`Runner.releaseRun`). An `env` value may name a scratch directory (`@scratch/<dir>`), which the container sees
  at its host path (a toolchain's build cache, say); and the command's own report file
  (`GRAPHLOOM_REPORT_FILE`) is mounted into the container, the one host file besides the mounts it may write, so
  a report larger than the output tail comes back as the command's report.
  A job's tool calls are the controller's own admitted child operations of executors the graph bound,
  not processes of the confined job; the confinement binds the job's process, and each tool executor
  keeps its own isolation and credentials (a GitHub read needs its token and the network).
  Images are never pulled by a job. `graphloom sandbox pull <image@sha256:...> [--check]` puts one
  in the local store before the run (a graph's environment check calls it), and `graphloom doctor`
  reports the Docker CLI, the daemon, and whether it is rootless (the `docker` group is
  root-equivalent on the host; rootless is recommended).

Plugins, validators, builders, workers, and reviewers run outside the controller
process. A plugin crash or hang becomes an observed child failure; the controller
can terminate the process and ask the supervisor to investigate. Start a fresh
process for every replacement version. Node provides subprocesses and IPC through
[`node:child_process`](https://nodejs.org/api/child_process.html).

Process separation contains ordinary crashes; it is not a malicious-code sandbox.
Execution profiles must distinguish enforced restrictions from cooperative policy
and post-execution checks. The current coding harnesses permit unrestricted native
tools and detect some worktree violations afterward; they do not provide OS
confinement or general network enforcement. A profile requiring those guarantees
must reject unsupported execution. Agent-host mode records these capabilities at
attachment, as defined in its [authority contract](design-agent-host.md#authority-accounting-and-honest-limits).
Plugin callbacks and validators should get only immutable bundle files and explicit
evidence, not controller state or a writable target repository. Builders and repair
authors get a separate candidate tree; a working directory alone does not confine
them. Node's `vm`
is not a security mechanism; do not use it as the isolation claim.
[Node VM documentation](https://nodejs.org/api/vm.html).

### A command's output and artifacts

The command executor (`graphloom.command/run`, `executors/command/src/run.ts`) records one
`command` evidence record per command it ran, and every record carries the command's
`stdoutTail` and `stderrTail` (the last 8 KiB of each), whatever ended it: an exit, its own
`timeoutMs`, a stop, or the job's wall clock. A stopped command is sent SIGTERM, its process group
SIGKILL 5 s later, and its outcome is reported at most 8 s after the stop even if a descendant
still holds its output pipes, within the runner's 10-second stop grace; a job with a stopped command
is `failed`, so the runner keeps that evidence on a job it stopped at its wall clock (it keeps no
evidence from a late `ok`). A tail over the externalize threshold reads as `null` in `state.json`
with the part listed in the record's `externalized` ([Evidence storage](#evidence-storage)); it is
there, and `get_evidence`, `graphloom inspect` and the plugin's view read it back. The record's fields
go in the order a reader of a failure needs them: the outcome (`exitCode`, `signal`, `timedOut`,
`aborted`), the `artifacts`, `stderrTail`, `stdoutTail`, the `report`, and the `argv` last, so a
bounded view (the supervisor's `get_evidence` shows 8,000 characters) shows the failure before a
long script.

Output tails are not enough when the evidence of a failure lives elsewhere and is deleted when the
command ends: a Kubernetes end-to-end check whose cleanup trap deletes its kind cluster also deletes
the pod logs that name the cause. So each command gets a directory of its own,
**`GRAPHLOOM_ARTIFACT_DIR`**, empty when it starts:

- **Where.** `<run state>/artifacts/reports/<operation>/<command id>.artifacts/`, beside the
  command's report file (`GRAPHLOOM_REPORT_FILE`). It is inside the run's artifact directory, which a
  `bwrap`-confined job may write, and a docker-confined command gets it mounted at the same path
  (like its report file, the only other host path it may write besides its declared mounts). A
  command cannot set the variable itself (`env.GRAPHLOOM_ARTIFACT_DIR: reserved`).
- **Kept and cited.** After the command (also after a timeout or stop) the executor keeps the
  regular files in it, in path order, up to 200 files and 64 MiB in all, and removes everything else
  (later files, symbolic links, sockets), so the directory holds exactly what the record cites. The
  record's `artifacts` is `{ dir, files: [{ path, bytes, sha256, tail?, truncated? }], dropped? }`:
  each file's path relative to `dir`, its size and SHA-256, and, for text, its last 2 KiB (8 KiB of
  tails in all per command). A command that saved nothing has no `artifacts`. The files stay with the
  run's state (deleted with the run) and are not copied anywhere else. The artifact directory is
  one a confined job writes, so the executor (which may run unconfined) opens `reports/<operation>/`
  and the command's directory one component at a time without following a link, and reads, keeps
  and removes only through them: a link an earlier job (or the command) left in their place is
  refused, never followed. The docker wrapper's spec files under `docker/<operation>/` are written the
  same way.
- **Readable.** The tails reach the supervisor through `get_evidence` like the rest of the record;
  the whole files are on the host at the cited paths, for the operator, and the supervisor pages
  through them with `read_artifact` ([Reading cited artifacts](#reading-cited-artifacts)).

A check saves what a person would read before its cleanup, for example:

```sh
out="${GRAPHLOOM_ARTIFACT_DIR:-$PWD/.e2e-artifacts}"; mkdir -p "$out"
save() {
  kubectl get jobs,pods -A -o wide > "$out/0-get.txt" 2>&1
  kubectl get jobs -A -o json > "$out/jobs.json" 2>&1
  kubectl get pods -A --no-headers -o custom-columns=NS:.metadata.namespace,NAME:.metadata.name,PHASE:.status.phase |
    while read -r ns name phase; do
      case "$phase" in Running|Succeeded) continue ;; esac
      kubectl -n "$ns" describe pod "$name" > "$out/$ns.$name.describe.txt" 2>&1
      kubectl -n "$ns" logs "$name" --all-containers --tail=500 > "$out/$ns.$name.log" 2>&1
    done
  cp -r test/e2e/output "$out/e2e-output" 2>/dev/null
}
trap 'status=$?; [ "$status" -ne 0 ] && save; cleanup; exit "$status"' EXIT
```

The record carries text tails in file-name order until 8 KiB is spent, so name the summary to sort
first (`0-get.txt` above). The command executor's digest changes with this behavior, so an existing
run gets it with `graphloom resume --update-executors`.

## 4. Public interface and process protocol

The SDK is a small public package. The following is an interface sketch; referenced
value types and wire schemas must be defined and tested during implementation:

```ts
export interface GraphPlugin {
  describe(config?: unknown): GraphDefinition; // config: the task's pinned config
  advance(view: RunView): GraphDecision;       // view.config: the same value
  prepareTask?(input: PrepareTaskInput): TaskPlan | TaskPlanRefusal; // optional; `graphloom task new` (§16)
}

export interface Validator {
  evaluate(input: ValidationInput): ValidationResult;
}
```

`describe` declares stable stage IDs, ordered requirements, readable requirement
statements, evidence schemas, default validator bindings, independence constraints,
and private-state schema. Required outcomes must be understandable without reading
the predicate that checks them. The controller freezes this requirement definition
and the graph: the nodes with their stable IDs and names, the edges, and the start
and terminal nodes ([topology §3](design-graph-topology.md#3-the-definition)).
Every dispatched job references an existing node or a recovery episode associated
with one. There is no operation for inserting or removing nodes or edges during a
run.

`advance` is deterministic over a detached view. It constructs job descriptions
and chooses normal routes; it does not directly call models, launch processes,
mutate files, or own authoritative state. `evaluate` is likewise pure over supplied
observations. A test command or semantic review is a separately executed job;
the validator interprets its observed result. These restrictions apply to graph
decision callbacks, not the whole plugin: plugin-owned executors perform actual
I/O in scoped execution processes. Built-in executors follow the same lifecycle
protocol. The controller records and admits execution without implementing its
domain behavior; see [executor invocation](design-executors.md#invocation-and-lifecycle).

A validator's `ValidationInput` carries the requirement ID and statement, the
evidence it rests on, earlier generations' evidence as `history`, the candidate
identity, and two task values the controller interprets nothing in: `config`,
the task's pinned config, and `request`, the task's request as intake pinned it
(the text `RunView.task.request` shows). The controller passes `request` on
every validator call of a run, on run, on resume and on a resume's receipt
recheck, from the run's state, never from the task file, which may have changed
since intake. Both are optional: a validator that ignores them behaves as it
did, and an evaluation outside a run (the scenario walk of `graphloom check`)
leaves `request` out. An added optional field keeps the protocol version; the
wire check rejects only a `request` that is not a string.

`prepareTask` is optional and runs before any run exists. It is pure over its
input, like `advance`: it returns a plan as data, which the CLI validates and
executes ([§16](#16-preparing-a-task-graphloom-task-new)).

Values crossing processes use a versioned, bounded JSON protocol, with runtime
schema checks. TypeScript types do not validate external data. Requests and replies
bind run ID, operation ID, generation, expected state revision, active version,
and the recovery episode when applicable. Unknown, oversized, stale, or malformed
messages become observations, never state writes. Logs use a separate channel.
Every plugin host child, in a run or outside one (`task new`, `check`, `doctor
--task`, `rehearse`, `probe`, `replay`), starts with the same allowlisted
environment (`PATH`, `HOME`, user, temp-dir and locale variables, the wire bound,
`GRAPHLOOM_PLUGIN_CWD` and the run's evidence store), and a host given none gets it
by default: the GitHub read and write tokens and every other credential in the
operator's shell never reach plugin code. The loop evaluator's `loopCandidates`
host is narrower still: confined, with `PATH` only.

The view contains task inputs, canonical stage/attempt, receipts, evidence,
outstanding operations, recovery history, remaining budgets, current validator
bindings, execution overrides, and bounded serialized private plugin state.
Private state is advisory bookkeeping; the plugin must reconcile it with canonical
facts after recovery. It cannot be a second authoritative stage cursor.

| Operation | Who requests it | Result |
|---|---|---|
| Dispatch | Graph or supervisor | Built-in or plugin executor job (including agent/command jobs) with explicit inputs, schema, and scope |
| Observe | Graph or supervisor | Immutable controller-observed file/command/workspace evidence |
| Validate | Graph, supervisor, or controller when a candidate is ready | Run currently admitted checks for a named stage and candidate |
| Reenter | Graph for known correction; supervisor during recovery | Revisit a node on the live path: the graph along a declared (or implicit) edge from the tail, the supervisor any node on the path or out of a supervisor-only node along its out-edge; truncates the path and invalidates affected receipts by identity |
| Enter | Supervisor during recovery | Open a side visit of a supervisor-only node |
| RefreshBase | Graph | Read where the run's base source stands (a fetch in the controller's process for a remote base) and, with `rebase`, move the run onto it, carrying the change over three-way; records `run-base-refresh-v1` ([§21](#21-refreshing-a-runs-base)) |
| Supervise | Graph; controller may also trigger recovery | Transfer decision ownership to the run supervisor |
| QualifyRepair | Supervisor | Build/test/review a candidate plugin or validator version |
| ActivateRepair | Supervisor requests; controller admits | Recorded, compatible version transition after qualification |
| Return | Supervisor | Resume normal graph routing from canonical facts |
| Stop | Graph or supervisor; operator stop has priority | Preserve state and explain the blocker |

There is **no agent-controlled Accept operation**. The controller issues a receipt
when all required evidence for the current stage passes its admission rules. A
plugin schedules ordinary work and validation but has no final completion veto.
A supervisor can ask for the same validation during recovery; it cannot supply a
passing receipt itself. Completion is derived from receipts along the graph: the
live path ends at a terminal node and every node on it is accepted; nodes off the
path, supervisor-only nodes included, are never required
([topology §4.6](design-graph-topology.md#46-completion),
[§6](design-graph-topology.md#6-operations)).

### Batch dispatch

A decision dispatches one job, and the loop waits for its receipt before it asks the
graph again. `{ type: "dispatch_batch"; jobs: JobSpec[]; limit?: number }` is the one
exception: several independent jobs of one stage, admitted together and settled
together, for work whose wall clock otherwise grows with its parts (issue-fix's
verification of a review round's findings, [design](design-issue-fix-graph.md#verifying-findings-in-parallel-0380)).
The action carries no plugin vocabulary and the controller reads none from it.

- **Shape.** One to eight jobs (`MAX_DISPATCH_BATCH_JOBS`), all for the same stage,
  each `readOnly` with purpose `diagnostic`: concurrent writers would race on one
  worktree. A job of a batch runs in the run's worktree, with no checkout, no tools
  and no session to continue (concurrent jobs would share a tool-call journal and a
  session). The SDK's `dispatchBatch` and the wire check refuse anything else, and
  the controller refuses it again at admission. A batch is a normal-mode decision: a
  recovery episode dispatches one job at a time.
- **Admission is whole.** The controller admits every job's preconditions (executor
  pin, stage, contract), then checks the batch against the budgets together: `jobs`
  for the sum of the jobs' costs, `agentInvocations` for every agent job and the
  recovery reserve above them. A batch that does not fit is refused whole, with the
  blocker a single dispatch gets (`budgets exhausted`, `jobs`, or the agent
  invocation count, or the recovery trigger when the reserve is reached), and
  nothing runs. Nothing is charged at admission, as for one job: each job is
  charged when it settles. An executor's retry time waits once, for the latest, and
  is charged once.
- **One operation per job**, with the ids `<decision operation id>#<index>`: each
  is recorded in `outstanding` and in `pendingBatch`, and its evidence producer
  carries the id. A job's `tag`, an opaque label of at most 4,096 characters, is
  copied into the producer unread, so a graph can tell from the evidence alone what
  a job was given.
- **Running.** At most `min(limit, runner maximum, jobs)` run at once. The runner's
  `maxConcurrentJobs` (the runner config's `maxConcurrentAgentJobs`, 1 to 8) is the
  operator's bound and defaults to 1, so a batch runs its jobs one at a time until
  the operator raises it; a plugin's `limit` can only lower it. Each running job is
  an agent session of its own: the hub's launch memory limits are per launch, so
  raising the maximum multiplies a run's memory by the sessions at once.
- **Receipts in index order.** A job that finishes early waits, in memory, until every
  earlier index has settled; each then settles under the run lock exactly as a single
  dispatch does (budgets, evidence, failure handling), in index order. The next graph
  decision therefore sees the whole batch, and the evidence order is the same on every
  run and every replay. A job that fails settles as its own failure at its index (a
  definite failure of a job that declared `onFailure: "return"` goes back to the graph
  as its result). A settlement that leaves the run anywhere but plainly running (a
  stop, a recovery episode, a retry or session continuation queued for the job, a quota
  hold) ends the batch: the jobs after it are dropped unsettled and the graph
  dispatches what is still owed when the run is back, as it would after one job.
- **Recovery.** An interrupted batch reconciles per operation, as single dispatches
  do: its jobs are read-only, so one with no receipt cannot have changed anything and
  is dropped to run again, a wait it had charged and not used is refunded, and the
  receipts of the jobs that settled stay. The graph's next decision, a function of the
  evidence, asks again for what is still owed.
- **What shows.** The hub's run monitor lists each unsettled job of a batch as a
  job of its own, in index order.

### A failure the graph handles

A job whose executor reports `failed` (or `conflict`) normally takes the
controller's failure path: a retry the executor declared (`retryLimit`), then a
recovery episode (`executor_failed`), or a stop when the run has no supervisor.
Some jobs are best-effort: the graph has a settled answer to their failure, and
recovering from it would only hold the run. A job says so with
`JobSpec.onFailure: "return"` (the default is `"recover"`). The flag is a job-level
contract; the controller reads no executor or plugin notion to apply it.

Under `return`, a **definite** failure is handed back to the graph as the job's
result instead of starting recovery. Definite means all of:

- the executor itself reported `failed` or `conflict` and declared, in its result,
  that the try changed nothing (`effects: "none"`, the field a usage-limit stop
  already uses);
- the failure has no category: not a timeout, a usage limit or a contract
  violation;
- the graph dispatched the job in normal mode (a job the supervisor dispatches in
  a recovery episode recovers as before, flag or not).

The controller records the failure exactly as it does today, the job's own
evidence plus its `executorFailure` record, which now always carries `effects` (the
executor's declaration, `unknown` when it made none, so every executor's failure
has the same record) and here `returned: true`, charges the job to the budgets as any settled job, records a remedy that
names it ("returned to the graph"), and asks the graph for its next decision. The
graph reads the failure from the evidence (`executorFailureOf`), as it reads any
result; its validators recompute the node's requirement from the same records, so
a requirement a node earns on a failed best-effort step (for example "described:
the labels could not be added") is checkable from the failure record. A retry the
executor declared still runs first, unchanged; its last try is judged by the same
rule. The stage's pacing checks still apply.

Everything else recovers, flag or not:

- **An unknown outcome.** A write the executor could not settle (a 5xx, a dropped
  connection, a re-read that does not confirm it) declares no `effects`, so it goes
  to recovery, which reconciles it before anything retries. A flag never skips
  reconciling an ambiguous effect. Neither does a try that wrote something before
  it failed (`effects: "some"`).
- **Infrastructure failures.** A failure the runner or controller produced rather
  than the executor's domain result: the executor crashed, could not launch, timed
  out, is not served, its effect is not granted, its confinement could not be set
  up, or the job changed paths outside its write scope (the scope violation drops
  any declaration). The runner never declares `effects` for a failure it
  synthesizes. These are not the job's answer: recovery, or the operator, fixes
  the environment.

An executor that wants its failures returnable declares `effects: "none"` only
where it knows nothing changed: every failure of a read, and a write that failed
before writing or that the remote refused outright (the GitHub executors since
executor-github 0.6.1, [executors](design-executors.md)).

## 5. Requirements, validators, and acceptance gates

A gate is the admission rule for an outcome. Separate three records:

1. **Requirement:** what must be true, rooted in the pinned user task and graph
   definition, with a stable ID and readable statement.
2. **Validator binding:** the implementation/version selected to verify that
   requirement, plus evidence schema and independence constraints.
3. **Receipt:** the controller's record of the requirement, binding, candidate
   revision, observed evidence, and accepted result.

A gate implementation can be wrong. Replacing it is different from changing what
the task requires. Plugin repair may change routing, prompts, or validators, but
cannot change the nodes, edges, IDs, names, start or terminal nodes, nor requirement statements,
evidence meaning, review independence, or granted authority. A new requirement needs explicit user
clarification and a new task/run in the MVP.

Validators return `passed`, `failed`, or `inconclusive`, with evidence references.
A timeout, crash, or malformed response is inconclusive, not evidence that the
product is defective or that it passed. The supervisor diagnoses the distinction.
Checks must pass against the current candidate and admitted validator bindings;
missing or stale evidence does not count.

The controller checks provenance, candidate/workspace fingerprint, predecessor
receipts, required check coverage, validator version, and independent reviewer
identity before accepting. Predecessor receipts are those of every node before
the validated one on the run's live path (on a chain, every earlier stage;
[topology §4.5](design-graph-topology.md#45-admission)). It cannot prove
arbitrary predicates or prose correct.
Separate tests and review provide evidence against weakening the criterion; they
are not a mathematical guarantee. User ambiguity remains a possible blocker.

Requirement manifests and accepted history live outside plugin writable scope.
Record a disputed gate as such. Freeze acceptance that depends on it until the
defect is resolved, rather than asking a worker to satisfy a known-wrong predicate.

### Where validation is defined

Validation is declared by the graph plugin, not inferred from an executor's exit
status. The plugin may use its own validator code or explicitly bind a compatible,
versioned built-in validator. These remain distinct responsibilities:

| Record or implementation | Owner/location | Example |
|---|---|---|
| Required outcome and evidence contract | Graph stage definition, pinned at intake | Relevant tests pass for the submitted candidate |
| Validator implementation and default binding | Plugin source or imported reusable validator package | Interpret a completed test result against the required suite |
| Evidence production | Scoped executors and controller observation | Test report, observed workspace fingerprint, independent review report |
| Accepted receipt | Controller durable state | The named requirement passed for this candidate and binding |

Illustrative target syntax, not the current SDK:

```ts
const testsPassed = defineValidator({
  evaluate(input) {
    const test = input.evidence.testRun;
    if (!test || !test.completed || !test.reportAvailable) {
      return { status: "inconclusive" };
    }
    if (!coversRequiredTests(test, input.requirement)) {
      return { status: "inconclusive" };
    }
    return {
      status: test.exitCode === 0 && test.failed === 0 ? "passed" : "failed",
      evidence: [test.artifactRef],
    };
  },
});

const implement = defineStep({
  id: "implement",
  requirements: [{
    id: "tests-pass",
    statement: "The relevant tests pass for the submitted candidate.",
    evidenceSchema: testEvidenceSchema,
    validator: testsPassed,
  }],
});
```

Here, `coversRequiredTests` checks the relevant test selection established from
the pinned task and admitted test plan; an empty test run or an unrelated command
exiting zero cannot satisfy the requirement. Planning and collection of that
evidence are executor jobs, not side effects hidden in `evaluate`. A candidate
fingerprint covers the actual working tree, not only Git HEAD when edits are
uncommitted. The controller rejects evidence from a different candidate, attempt,
or inadmissible producer before issuing a receipt.

For semantic requirements, an independent reviewer executor examines the task and
candidate and emits a structured report. A validator interprets that report; the
controller enforces reviewer identity and evidence provenance. The implementation
agent's own approval cannot satisfy an independent review requirement. Checks
belong to their declared stage: for Select → Implement → Review, Implement may
require tests and Review may require issue-resolution/scope approval. Do not make
Implement acceptance depend on the later Review receipt.

Missing, malformed, or interrupted checks are inconclusive. A completed relevant
test that fails is negative evidence. Both can trigger recovery, but the supervisor
must distinguish product defects from broken validation infrastructure. Repairing
validator code uses the existing qualification procedure; it cannot weaken the
pinned requirement or synthesize a passing receipt.

The [executor example](design-executors.md#example-graph-executor-and-coding-agent)
connects these declarations to graph decisions, coding agents, and test/reviewer
executions.

## 6. Supervisor authority and routing

The graph handles normal execution and optional known corrections. The supervisor
owns exceptional recovery. Its **core job is to make the graph advance
successfully**: keep working the run toward accepted required stages, prefer
investigation and repair over early Stop, and spend remaining budgets on the next
plausible remedy within pinned outcomes and granted authority. Stopping is for
exhausted limits, missing indispensable authority, contradictory requirements,
opaque unrepairable gates, or operator cancellation—not for inconvenience or a
single failed trial.

The controller records exactly one active decision
source through durable `normal` and `recovery` modes. Both use the same admission
and execution interface. Workers and reviewers report typed results or conflicts;
they do not route the run or modify receipts.

The run has one logical supervisor identity, continued across recovery episodes
and restored from durable context if its host/provider session is lost. All
supervisor diagnosis, **source repair coding**, repair coordination, and activation
requests use that identity. In standalone mode this is a Pi session created lazily;
workers and the independent patch reviewer use separate sessions. In agent-host
mode the attached primary session performs normal assigned coding and fulfills the
supervisor role during recovery. An explicit host rebind preserves logical identity,
records the new conversation, and resets no budgets. The supervisor writes repairs
itself against admitted candidate trees (see §7); an independent reviewer must use
a different session. No supervisor decision round trip is required on the happy
path. A host acting as a worker does not simultaneously own recovery decisions.

### Standalone Pi SDK session implementation

Superseded as the only backend by the
[supervisor harnesses design](design-supervisor-harnesses.md) (implemented through S6): a harness-neutral
supervisor host drives Pi, Claude Code, or Codex behind the same `Supervisor`
port. The plugin declares its preferred harness in `GraphDefinition.supervisor`;
the operator's `supervisor.json` enables harnesses and may override or forbid
them; the run pins one harness, changed only by `resume --supervisor`. The Pi
details below remain the Pi harness specification.

Use the pinned `@earendil-works/pi-coding-agent@0.87.1` for the supervisor runtime.
The supervisor model is any `<provider>/<modelId>` in Pi's registry, a provider
Pi ships or a custom one in its `models.json`, with that provider's own Pi
credential ([choosing a supervisor model](design-pi-supervisor.md#choosing-a-supervisor-model)).
The first operator setup used `minimax-cn/MiniMax-M3`, through a private command
reference to the existing OpenCode MiniMax CN credential. SDK connectivity and project type
checks have passed. Recovery and model switching are implemented with faux-provider
verification; live recovery/provider qualification remains outstanding. See the
[verified MiniMax setup](design-pi-supervisor.md#the-minimax-operator-setup-history).

Model changes among configured DeepSeek, MiniMax, OpenAI, and Anthropic providers preserve one
logical run-wide supervisor; each recovery episode opens its own Pi session on the
current model. The controller owns model-switch admission,
actual-request accounting, recovery decisions, and the fixed plugin steps.

The [Pi integration design](design-pi-supervisor.md) defines explicit tools,
resource isolation, session restoration, model-switch journaling, and required
verification. Direct Pi Claude access uses API credentials; it must not promise
included Claude Code subscription allowance. Coding agents can instead run the
user's own Claude Code through the coding-agent executor's Claude Code harness,
a separate integration rather than a Pi model setting. See the
[authentication findings](research/pi-claude-auth.md).

### Trigger and repair

The controller starts recovery on an explicit yield, launch failure, timeout,
malformed result, plugin-process failure, invalid decision, or unexplained failure
stop. A definite failure of a job the graph dispatched with `onFailure: "return"` is
not a trigger: it goes back to the graph as the job's result
([§4](#a-failure-the-graph-handles)).
Negative domain results may first use a known correction in graph code.
After two failed correction trials at the same unresolved stage, transfer to the
supervisor before a further trial. Corrections identify their source attempt and
unmet contract, so counting does not require parsing domain error strings.

Two repeated no-progress decisions also trigger recovery. New operation IDs alone
do not establish progress. Keep repetition counters across mode changes until
relevant fresh evidence or stage acceptance resolves the condition. All decisions,
including repeated observations and Return cycles, consume global limits.

The supervisor's repair scope covers every failing plugin implementation surface:
prompts, available model settings, task construction, validation logic, artifact
handling, error handling, and routing between existing steps. It may investigate,
run repair jobs, reenter existing stages, and **write** qualified source patches
through its selected supervisor session against admitted candidate trees. Prefer another
authorized remedy while budget and authority remain; Stop only when further progress
is blocked as above. No plugin-specific repair allowlist is required. This is a
duty to attempt repairs aggressively within bounds—not a guarantee of success when
source, capabilities, or budget are unavailable.
Routing repairs preserve the fixed nodes and edges; retry and reentry cannot be
used to skip an outcome the live path needs or introduce a new node. When the supervisor
retries or reenters a stage, it **generates the job instruction (prompt) itself**
for that recovery trial—it must not be forced to reuse the plugin's original
happy-path prompt. The override still preserves the original user task, evidence
contracts, write scope, and reviewer independence. Persist scoped overrides with
target job/stage, supervisor-authored instruction, reason, source evidence, and
expiry after the named trial; they cannot silently affect unrelated stages.

A denied optional action returns a rejection so the supervisor can choose an
authorized alternative. Missing indispensable authority, contradictory requirements,
unavailable source/dependencies, or exhausted limits can still stop the run. Operator
cancellation always takes precedence. Recovery cannot manufacture permission.

### Reentry and return

Reentry targets a node on the run's live path: the graph reenters along a
declared (or implicit) edge from the path's tail, the supervisor any node on the
path, and a supervisor-only node is entered with Enter and left only by the
supervisor along one of its out-edges
([topology §4.4](design-graph-topology.md#44-reentry-over-a-graph),
[§5](design-graph-topology.md#5-supervisor-only-nodes)); a node ahead of the
path is reached by moving forward, not by reentry. Before admission, quiesce
active children and reconcile ambiguous effects. Under the run lock, reserve a
correction attempt, truncate the live path after the target's earlier visit,
open the target's next attempt, invalidate receipts whose identity no longer
holds and dependent checks, cancel dependent pending jobs, and record
reason/evidence. Retain history and artifacts. Do not reset the worktree or discard
operator edits. Visits and attempts append, so the execution history remains
acyclic even when the walk is not.

The active decision source then dispatches the recovery trial using that reservation.
**In recovery, the supervisor authors the `Dispatch` instruction** (agent prompt or
command description) for that trial. The plugin's prior instruction is diagnostic
context only—it is not binding for the recovery attempt. Graph-authored known
corrections in normal mode may still supply their own coded instructions; that does
not constrain supervisor recovery. Reentry and its first trial consume one
correction attempt, not two. Duplicate operation IDs return recorded settlements
without additional invalidation or reservation.

`Return` requires no active or ambiguous operation. It records recovery results
and atomically restores normal mode. It does not declare success. The plugin sees
current stage, attempts, validation receipts, and admitted repair results; it must
consume valid repaired results before dispatching duplicate work. The controller
can validate and accept a repaired candidate while still in recovery, so an
incorrect normal route cannot withhold acceptance. Routing that remains broken can
itself be patched through the version procedure below.

### Read-only diagnostics

The supervisor runs confined (bubblewrap for Claude Code and Codex, Pi's own
tools), with the container runtime sockets masked: it cannot reach Docker, nor
the kind cluster a check runs, so it cannot read why such a check failed. Docker
socket access is root-equivalent, so it gets neither the socket nor a shell.
Instead it dispatches a **diagnostic job**: a `command` job with
`purpose: "diagnostic"`, `readOnly: true` and executor
`graphloom.diagnose/run` (`BUILTIN_DIAGNOSE_EXECUTOR_ID`). GraphLoom runs it in
the launch process, unconfined, where Docker is reachable, and it runs only a
fixed allowlist, never a command line it was given
(`apps/graphloom/src/diagnose.ts`):

| `input.tool` | Runs | Reaches only |
|---|---|---|
| `inventory` | nothing beyond the lookups below | lists the run's kubeconfigs, containers and their images, each with why it is the run's |
| `kubectl` | `get` (types, comma-separated), `describe` (one type), `logs` (a pod, `job/<name>` and the like, or a selector), with `namespace`/`allNamespaces`, `selector`, `output` (`wide`, `yaml`, `json`), `container`, `allContainers`, `previous`, `tail` (at most 5000) | a kubeconfig the run wrote |
| `docker` | `ps`, `inspect`, `logs` (`tail`), `images` | the run's own containers and their images |

Every value is validated (names, namespaces, resource types and selectors by
pattern, no spaces or shell text, no unknown field); `secrets` are never read.
A request outside the allowlist is refused by the executor's input check before
the job is admitted, in the supervisor's own turn (an `executor input rejected`
rejection); a target that is not the run's own is refused when the job runs,
recorded as evidence that says so.

- **The run's kubeconfig.** A file named `kubeconfig`, `*.kubeconfig`,
  `kubeconfig-*` or `.kube/config` under the run's state directory (its
  checkouts, scratch and artifacts) or its worktree, found by a bounded walk, or
  named by `input.kubeconfig` (which must resolve inside those directories). It
  is read through `kubectl config view --raw -o json`, which runs no credential
  plugin, and used only when every cluster is an `https` server on this
  machine's loopback and every user carries inline credentials only (no `exec`
  or `auth-provider` plugin, no file paths): the run's code cannot make
  `kubectl` run a program or reach another cluster. `kubectl` then reads the
  checked copy, never the run's file again, with `--request-timeout=20s` and a
  cache directory of its own.
- **The run's containers.** A container GraphLoom labelled `graphloom.run=<run
  id>` (a docker confinement's), a node of a kind cluster
  (`io.x-k8s.kind.cluster`) whose own API endpoint accepts a run kubeconfig's
  credentials, or one that mounts a path inside the run's directories; never one
  GraphLoom labelled for another run. The endpoint is the loopback address and port Docker
  says that cluster publishes its API server on (`6443/tcp`; a binding to all IPv4 addresses is `127.0.0.1` only, to all IPv6 ones `::1` only), which only it
  holds; the kubeconfig's `kind-<cluster>` context must name exactly that address and port (`localhost`, which names either, never counts), and
  `kubectl get nodes` with its credentials must succeed there. A kubeconfig the
  run (or the supervisor's own job) wrote proves nothing by naming a cluster, a
  context or a port, nor by pointing at a server of its own: only credentials
  that work against the cluster's own endpoint do, which give no more than the
  run already holds. Their images are the run's images. Nothing else
  is listed, inspected or read.
- **Bounded and recorded.** Each program runs without a shell with a 30-second
  timeout and at most 4 MiB of output read; the job's evidence (kind `other`,
  payload `diagnose`) records the argv, exit, duration and the last 32 KiB of
  stdout and 8 KiB of stderr, and cites the whole output in `artifacts` under
  `<run state>/diagnose/<operation>/`, which `read_artifact` pages through. It is
  under the run's state directory, which no job writes (a confined job writes the
  artifact directory), each directory opened and each file created without
  following a link (`holdDirBelow`, `writeNewFileIn` in `@graphloom/sdk`).

It is a job like any other: admitted by the controller, charged to `jobs`,
recorded with its producer. It is always available, also to a run pinned before
it existed, and its pin carries no digest, so a GraphLoom update never holds a
resume on it; the runner config's `diagnose: { "enabled": false }` turns it off.
A rehearsal's stand-ins never serve it. The supervisor's prompt names it when
the run's executors list it.

### Re-running a check

`validate` re-evaluates recorded evidence; repeating it after an environment fix
(a raised host limit, a restarted daemon) re-reads the same failed run, and a
third identical proposal is refused. A **recheck** runs the requirement's check
again instead:

- **What runs.** By default the newest read-only command job (`kind: "command"`,
  `readOnly: true`, no tools; never a `diagnostic`-purpose or diagnostic-executor job) settled in the stage that
  declares the requirement, dispatched again unchanged on the current candidate
  (a `checkout` of the candidate is made afresh), under a new operation id, with
  its executor pin resolved again against the run's pins and confined as it
  originally ran (a graph's check keeps its unconfined run, so a check that
  needs Docker still reaches it). The controller keeps the last eight such jobs
  (`checkJobs`); which job belongs to a requirement is the graph's declaration
  (the stage that names it) and the run's own record, never a field the
  controller reads in the job. `rerun.operationId` names another of the stage's
  recorded check jobs instead (an evidence-producing job that is not the newest,
  say the lint run of a stage whose newest check was a regression test). Then the
  controller validates the stage, as `validate` would, on the evidence the rerun
  recorded.
- **The supervisor's.** `validate` with `rerun: { requirementId, operationId? }` (the stage
  must be the requirement's and the one it is recovering): queued, it runs
  before the next decision; the settlement the supervisor reads next says what
  ran and what validation found. `RunView.recheckable` lists the requirements a
  rerun can serve now, and `RunView.recheckJobs` gives, per requirement, the job
  it would run exactly as the graph recorded it (instruction and input, each string
  past 600 characters cut and marked with how much is left out), the stage's other
  recorded check jobs (`otherJobs`, newest first, one per instruction), the
  requirement's latest recheck outcome (`latest`, with when it settled, `at`, and
  the stage's check jobs that settled after it, `judgedBefore`: evidence that
  outcome never judged) and, when one applies, why a rerun is
  refused now. The supervisor's prompt shows it. A graph never proposes it (a graph dispatches its own
  checks): its `validate` with `rerun` stops the run as a plugin defect.
- **The operator's.** `graphloom resume <run> --recheck <requirement>` and
  `graphloom hub resume <submission> --recheck <requirement>` queue the same at
  the resume's new generation, before the graph or the supervisor is asked
  anything; it counts as something that changed since a final stop. A
  requirement with no such job, an unknown one, a finished run or a rehearsal is
  refused, changing nothing.
- **Bounded.** A rerun is a re-execution within the existing stage: no new node
  or edge, charged as a job (its checkout's environment setup as another, as for
  any checkout job), with every budget and admission rule of a dispatch. A rerun
  that records new evidence changes the progress mark, so the generic repeat count
  does not see it; the repeat rule below does. A recheck whose dispatch a stop or
  crash cut off (or a managed yield held before it ran) is queued again when its
  pending dispatch is reconciled, so the resume still runs it first.
- **Repeated rechecks.** Each recheck that ran and validated records its *basis*:
  the candidate digest plus the *epoch* (the active plugin version and bundle
  digest, the run's generation, the host build, the environment re-pins and the
  supervisor's host changes). A supervisor's recheck of a requirement's check job
  is refused, with the reason, when the newest recheck of that requirement and job
  was not accepted and ran on the same basis: the same job on the same candidate
  and epoch repeats its outcome. The refusal quotes that outcome's reason and what
  could change it: edit the candidate (work for the cause), a plugin or validator
  repair (`qualify_repair`), or stopping for the operator, whose resume starts a
  new generation. A candidate that changed is never refused, however often the
  outcome repeated before (whether the edit fixed the cause is what the recheck
  tells). Rechecks of different jobs are judged apart, a failed job (no
  validation) is not a verdict, and the operator's `--recheck` is never refused by
  this. A refusal costs nothing, where counting the repeat as no progress would
  only stop it after the job ran.
- **Verbatim checks.** A supervisor needs a graph's check again by rerunning the
  graph's own job, never by composing a command. The controller refuses
  (`graph check recomposed`) a supervisor `dispatch` of a command job on the
  built-in command executor when one of its commands runs the same program as a
  command of a check job recorded for its stage and every other argument is
  either one of that command's arguments or a path at or above one of its paths
  (`make lint` against `make -C api lint`; `go test -v ./...` against `go test
  ./api/...`; the same command again; flags are ignored). The refusal names the graph's job and the
  `rerun` that runs it. `job.justification` (at most 1,000 characters; ignored
  elsewhere) says what the graph's command does not cover and admits the job.
  Diagnostic jobs, agent jobs and other executors are not matched, so editing
  work stays free, and a command wrapped in its own `sh -c` script is another
  command (an argv heuristic, not a proof: the prompt steers the rest); and the check runs in the supervisor's own turn too, as the
  tools run the same admission. A supervisor's agent job (not a retry) also gets,
  appended to its instruction, the graph's own words for its stage: each
  requirement's statement with its latest recheck outcome, and the recorded check
  jobs with their commands, so the work targets what the validators read.
- **Shown.** `graphloom inspect` lists `recheckable` (each requirement with the
  job a recheck would run), `pendingRecheck` and `rechecks` (what each did: the
  job, its evidence, the validation); each is also a remedy record, which
  `graphloom watch` reports as a `recheck` move.

### Reading cited artifacts

`get_evidence` shows a record cut at 8,000 characters. A record that cites files
in an `artifacts` object (`{ dir, files: [{ path, bytes, sha256 }] }`: a check's
kept logs, a diagnostic job's whole output) is read further with the inspection
tool `read_artifact` (`ref`, `path` as the record lists it, `offset` in bytes,
`limit` at most 6,000 bytes), which replies with one JSON header line (`offset`,
`nextOffset`, the file's size, `eof`) and then the page verbatim, never JSON-escaped, so
the reply always fits the tools' 8,000-character bound uncut (a page is read shorter when it
would not) and following `nextOffset` reads every byte once. Only a file the named record cites is read, only under the
run's state directory, never through a symbolic link, and only while its SHA-256
is still the one the record cites (a citation without a SHA-256 is refused), all on one handle opened without following a link
(`packages/controller/src/cited-artifacts.ts`). A page ends on a UTF-8 character boundary (at
least one whole character a page), so the pages join back to the file losslessly.

## 7. Repairing plugin code or a defective validator

The run supervisor **writes the repair** into an isolated candidate copy using
its Pi session in standalone mode, or the attached primary session in agent-host
mode. An **independent read-only reviewer** (separate session/role) evaluates it.
The supervisor remains the patch author; repair is not automatically delegated to
a second coding agent. The original bundle and failure evidence remain immutable.
Repair source lives
outside the target repository, so it cannot accidentally enter the user's
deliverable diff.

**Snapshot base for every qualification.** `QualifyRepair` always starts from an
immutable snapshot of a specific plugin version (normally the run's active pinned
bundle: source, lockfile, build inputs, and digests). The controller materializes
that snapshot into an isolated candidate tree **before** the supervisor session
receives the candidate-edit assignment and its write scope. Concurrent or overlapping
repair
attempts each get their own snapshot and tree; they never share a writable working
copy, and they never mutate the live installed bundle or another candidate. A
revised patch forks again from the recorded base snapshot (or from an explicit
prior candidate digest), not from a half-edited tree. Qualification receipts bind
the base snapshot digest and the candidate digest together so activation cannot
admit a patch whose parent is no longer the intended version.

| Defect | Response |
|---|---|
| Product output is wrong | Repair output and rerun existing validation |
| Validator invocation/environment is wrong | Repair execution and rerun existing validation |
| Readable plugin/validator source is wrong | Qualify a source patch against the unchanged requirement |
| Opaque validator is wrong | Qualify an authorized replacement only if an independent readable requirement exists; otherwise stop |
| Requirement itself is contradictory | Present evidence and request clarification; do not redefine success |

A source repair or validator substitution follows the same bounded procedure:

1. **Diagnose and reserve.** Identify the disputed requirement or route, faulty
   version, candidate revision, failure evidence, repair authority, and one shared
   correction reservation. Snapshot the faulty plugin version into an isolated
   candidate tree before editing. Admit candidate coding for the supervisor session
   **only** against that candidate cwd, under the declared execution profile. A patch
   cannot change the repair policy that
   admits it. Only one activation may proceed at a time under the run lock; other
   in-flight candidates remain durable artifacts until activated, rejected, or
   superseded.
2. **Reproduce.** Add a focused regression case showing the defect in the original
   implementation. Include valid and invalid cases derived from the requirement.
   For an exact-byte gate, include missing newline, wrong content, and extra files.
3. **Patch (supervisor session).** The same logical supervisor patches the isolated
   plugin candidate using Pi coding tools in standalone mode or native host tools
   in agent-host mode. Tools operate under the declared profile, rooted at the
   candidate; exploratory builds/tests do not replace step 4's controller check.
   Agent-host repair uses a durable edit offer and settlement rather than blocking
   a controller callback on the very host that issued it. Preserve the readable
   requirement,
   complete graph (nodes, edges, start and terminal), original test corpus, and
   original failing result.
   A changed old test needs an explicit defect explanation and independent review;
   deleting negative coverage or loosening expected outcomes is not a repair shortcut.
4. **Build and test.** The host builds from pinned source/dependencies and runs
   regression, positive, negative, and affected integration checks. Reproduce the
   defect on the old version and demonstrate corrected behavior on the candidate.
   For crashes, reproduce the failure without requiring the broken validator to
   validate its own replacement. Build/test infrastructure failure is inconclusive.
5. **Independent review.** Give a separate read-only reviewer the original task,
   requirement, patch, old/new observations, and test evidence. It must evaluate
   equivalence to the required outcome and remaining gaps. Its receipt binds the
   exact source/build digests and **cannot be authored by the supervisor session
   that wrote the patch**, regardless of driver mode.
6. **Activate.** The controller admits the exact qualified artifact and records a
   version transition as described below. A rejected or revised patch needs fresh
   qualification; previously failed candidates remain visible.
7. **Revalidate.** Rerun affected checks and downstream review against the real run
   candidate. A patch's test pass is not the product's acceptance receipt. Continue
   the original happy path from the earliest affected stage.

A replacement needs a readable, independently pinned acceptance requirement and
operator-authorized substitution policy. A plugin declaring itself replaceable is
not sufficient authorization. If the only definition of correctness is inside
an opaque binary or remote service, the supervisor cannot establish equivalence;
it must request supplier/operator intervention.

Dependencies and optional network access belong to the builder's granted scope.
The MVP does not auto-upgrade shared dependencies or publish a repaired package.
A patch is local to this run. Reusable upstream fixes are a separate authorized act.

### Re-pinning a drifted environment pin

A graph's environment declaration may pin files (`environment.pinnedFiles`) by
the SHA-256 of their bytes at the run's pinned base commit. Before normal work
the controller compares them; a mismatch blocks jobs and opens a recovery
episode with trigger `environment_changed` (without a supervisor the run stops
`environment changed`). A plugin repair can update a declaration the plugin's
code writes, since activation adopts the candidate's described `environment`.
It cannot update a pin the task config supplies, such as an issue-fix
profile's: the config is pinned at intake and every candidate host describes
the same pinned bytes, so the activated version declares the stale pin again.
Only a hard-coded override in the patched plugin would hide it.

For that case the supervisor proposes `qualify_repair` with target
`environment`. It needs the `sourceRepair` grant (no other grant) and a run
blocked by a changed pinned file; it has no candidate tree, independent review
or activation step, because no code changes. The controller:

1. hashes each pinned file at the pinned base commit and refuses, in-turn, when
   nothing drifted, when a drifted file is missing there, or when the run's own
   change (`candidateChange` against the base) touches a drifted file: only
   drift in the base is re-pinned, never what the run edits;
2. replaces only the drifted `pinnedFiles` digests with the observed ones, then
   runs the declaration's checks and preparation against it (a job, reserved
   before it runs, like the preflight);
3. when they pass, admits the re-pin: the run's `definition.environment` takes
   the new digests, `environmentRepins` records each file's old and new digest,
   the supervisor's reason, the episode, the active version and the evidence
   (the drift and the check results), and the block lifts. When a check fails
   the declaration is unchanged and the run stops with the check's own stop
   reason (`environment check failed`, `environment preparation failed`), so a
   real toolchain change such as a Go version the host lacks still stops the run.

The supervisor then returns, and the checks run again before normal work. The
task config file and its pinned bytes are never edited. A later plugin repair
or `--update-plugin` that describes the environment again keeps each re-pin
wherever the new declaration still pins the digest it replaced; a declaration
pinning some other digest is its own statement and wins.

## 8. Version transitions and crash recovery

Normally resume loads the active pinned version. A qualified repair permits an
explicit version change inside the same run; installing a newer plugin elsewhere
never upgrades a run implicitly. Every transition records old/new digests, source
patch, qualification and review receipts, affected stages, state compatibility,
correction reservation, and activation generation.

The MVP accepts only the same SDK protocol, private-state schema, requirement
manifest, nodes, edges and their IDs and names, and evidence schemas. During
qualification, before independent review, the controller checks the candidate's
manifest and declared dependencies, rejects any `node_modules` or `.git` entry its
digest cannot cover, then loads it in a throwaway host. Its
`describe()` must match the pinned version, private-state schema, stages,
requirement statements, evidence schemas and default validator bindings. A run
started with an in-process plugin or caller-supplied host and no `recreateHost`
hook has no way to load the candidate, so only a definition returned by the
operator's preflight is compared. A mismatch rejects the candidate with a reason
naming what changed; the run stays in recovery on its old version. Activation
repeats the `describe()` check on the host it switches to. An independent review
cannot authorize a structural difference. A
graph's declared edges, start and terminal nodes, and each node's entry and
visit cap are part of this match and of the candidate's stages pin
([topology §7.3](design-graph-topology.md#73-repair-qualification-and-activation)).
Runtime admission also rejects jobs and routes that name undeclared steps.
Arbitrary state migration is deferred. Moving a run's durable state to a newer
GraphLoom release, across ordered state-format migrators that change only how
state is stored, is `resume --upgrade`
([release design §5.2](design-release.md#52-moving-a-run-forward-resume---upgrade)).
Private state is disposable bookkeeping: a compatible patched plugin must reconcile
it against the canonical run view. If it cannot, stop with a compatibility reason;
do not erase authoritative state or start a new run silently.

Activation has these durable phases:

```text
qualified candidate → activation intent → fresh child preflight
                    → atomic version/binding switch and invalidation
                    → affected validation → normal continuation
```

Quiesce jobs first and persist intent before starting a candidate process. Preflight
checks protocol, metadata, unchanged requirement definitions, qualified validator
binding changes, and bounded callback behavior.
Under the cross-process lock, compare generation/state revision, verify the
candidate still descends from the recorded base snapshot (reject if the active
version moved under a concurrent activation), commit active version and validator
bindings together with receipt invalidation, and fence old messages. Resume
reconciles that journal: before the switch, the old version stays active; after it,
the new version stays active. Never execute both as decision owners. Never merge
two candidate trees; activate exactly one qualified artifact or keep the previous
pin. Candidate preflight cannot perform target-repository effects.

A routing-only change preserves already-qualified outcomes if their validator
bindings and evidence remain unchanged. A validator change invalidates its affected
stage and downstream receipts even when the worktree bytes are unchanged. In that
same atomic transition, move the active stage cursor to the earliest invalidated
required stage and cancel its dependent pending jobs/checks. This prevents a run
at Review from remaining there with its accepted Write prerequisite invalidated.
The MVP may conservatively invalidate from the earliest affected stage when
dependencies are uncertain. Reentry and activation share the existing repair
reservation. Activation restarts the live path at the start node, invalidating
every graph-entered node's receipts and closing an open side visit
([topology §7.3](design-graph-topology.md#73-repair-qualification-and-activation)).

A failed candidate does not mutate the original bundle. Before switching, it can
be rejected with the old version still pinned and the run in recovery. After a
switch, rollback is another recorded compatible transition under admission and
remaining limits; it never resurrects invalidated receipts or treats a known-bad
gate as valid. Stop/resume preserves both failed and successful transitions.

### Moving a run onto upgraded executors

A run pins its executor catalog at intake (id, source, isolation, built-in
status, input shape and a digest of the code). Resume checks the pins against what
the runner serves, so an installed executor whose bytes changed stops the run with
`executor pin mismatch`. The blocker adds the way forward: `resume with
--update-executors to pin the installed executor`.

`graphloom resume <run> --update-executors` is the operator's explicit transition,
the executor counterpart of `--update-plugin` (the two combine). For each pinned
executor whose installed digest or source location changed, the controller
replaces the catalog entry with the installed descriptor, taken as data (digest,
input shape, source, entry module), and records the transition: old digest to new
digest (and source, when it moved) and the generation it took effect, in durable state
(`executorTransitions`, shown by `inspect`), as an `executorUpdate` evidence
record, and as a version-history entry. A dispatch admitted before the stop and
not yet started carries the new digest. The run then continues; later resumes
need no flag.

The flag refuses, as an `executor pin mismatch` naming the executor, when the
executor is no longer installed, its `isolation` or `builtin` status changed (the
operator reconfigured how it runs; re-pinning would hide it), or its entry is an
active run-local repair whose base the installed bytes have moved past: the
qualified copy stays pinned and only a repair replaces it. The pinned descriptor
carries no declared effect today, so there is no effect check; one that did would
need to refuse on change.

Accepted receipts and evidence are not rewritten. A receipt's identity binds the
workspace change and artifact digests it was accepted on, and evidence records
the job that produced it, never an executor digest, so evidence produced
before the transition stays valid evidence of what ran then. Only dispatches
after the transition run the new bytes.

### Resume retries what failed

An operator resumes because something changed (code, config, environment,
grants, budgets), so a failure recorded before the resume is not by itself a
reason to stop again. That is one rule for the whole run, not a decision each
part makes on its own: the controller classifies every stop as *retryable* or
*final*, tells the graph about the resume, and plugins count only failures from
after it.

Every stop is classified when the run stops. The controller classifies its own
stop reasons by a fixed table (`stop-class.ts`); a graph or supervisor stop
carries its own class as data, `StopSpec.retryable` (default `true`), so the
controller never learns a plugin's reason strings. Every stop that is not a
success records a stop reason and a blocker: a graph or supervisor stop whose
`StopSpec` names neither records its decision's stated `reason` for both, so an
operator (and the hub) always sees why the run stopped. A blocker is never cut
silently: up to `MAX_STOP_BLOCKER_CHARS` (8,000) characters it is recorded as
given (800 beside a question's answer commands, §19); a longer one is recorded
whole (up to 64 KiB) as `stop-text` evidence the stop cites, and the blocker keeps
its first sentences, cut at a line break or a sentence end, and ends `(clipped at
<n> of <m> characters; full text: evidence <ref>, graphloom inspect <run> shows it
as stopText)`; `inspect` reads it back as `stopText`. Every view that bounds the
blocker again (the hub's observation and stop record) cuts at a line boundary and
names `hub inspect`. On resume:

- after a **retryable** stop, the run runs again: the graph's `advance()` decides
  from current evidence and retries what failed;
- after a **final** stop, the resume surfaces the same stop reason, blocker and
  cited evidence without asking the graph, unless something the stop depends on
  changed: the operator updated the plugin (`--update-plugin`), the active version
  or bundle changed, the workspace change differs from the one the run stopped on,
  or a budget was raised. The held resume is recorded as a remedy; it does not
  start a generation. A resume after a change records what lifted the stop.

| Class | Stop | Who classifies | On resume |
|---|---|---|---|
| retryable | job/executor failure (`job failed: …`, `stale job result identity`, a recovery trigger with no supervisor) | controller | graph retries |
| retryable | delivery failure (`delivery failed`) | plugin (`retryable: true`) | graph retries; a failure since the resume stops again |
| retryable | provider failure (`supervisor provider …`, `supervisor decide failed`, `reviewer_unavailable`, `supervisor_inadmissible`) | controller | graph retries; recovery starts afresh if the failure recurs |
| retryable | memory pressure (`supervisor stalled under memory pressure: …`: a supervisor turn timed out while the launch's cgroup was throttled; [supervisor harnesses §6.4](design-supervisor-harnesses.md#64-quota-timeouts-and-transient-errors)) | controller | graph retries |
| retryable | plugin host failure (`plugin host: …`, `plugin host restart failed`) | controller | graph retries |
| retryable | no-progress loop (`no-progress loop`: 16 consecutive controller steps charged no finite budget; the blocker names the last action) | controller | graph retries |
| retryable | step limit (retired: a run saved with it by an earlier controller) | controller | the recovery episode continues |
| retryable | environment (`environment check failed`, `environment preparation failed`, `environment changed`) | controller | checked again before the graph runs |
| retryable | rechecked on resume (`worktree mismatch`, `pin mismatch`, `executor pin mismatch` (`--update-executors` re-pins changed executors), `reconcile required`, `repair rehydration required`, `delivery changed after acceptance`) | controller | resume checks it again first |
| retryable | any other stop, and a graph or supervisor stop that does not say | controller / default | graph retries |
| final | needs maintainer decision, cannot reproduce, incompatible task | plugin (`retryable: false`) | same blocker until a change |
| final, waiting for an answer | a stop that asks the operator a question (`StopSpec.question`, the supervisor's or the graph's; [§19](#19-questions-a-supervisor-stop-asks-the-operator)), or any final supervisor stop, answered as question `stop` | supervisor, or plugin | same blocker until answered (`--answer <id> --text …`) or another change; `--decline <id>` leaves it final |
| final | budget exhausted (`budgets exhausted`, `<budget> budget exhausted`) | controller, or plugin (`retryable: false`) | same blocker until a budget is raised (or another change) |
| final | `unsupported action in …` (a plugin defect) | controller | same blocker until the plugin changes |
| final, or recovery | `undeclared edge` (a plugin defect: the graph acted for a node no declared edge reaches) | controller | final with the same blocker until the plugin changes; when the task grants `sourceRepair` (repairable bundle, repair hooks, a supervisor) it enters recovery with trigger `plugin_inadmissible` instead, where the supervisor may re-decide along the declared edges, end the run `needs-repair`, or qualify a code repair ([graph topology §4.3.1](design-graph-topology.md#431-an-undeclared-edge-in-normal-mode-final-stop-or-recovery-under-the-repair-grant-decided)) |
| final | operator stop | controller | the resume is the operator's answer: the run runs again |

Whether a stop is the operator's to decide or a possible defect is a separate
classification, [§8.1](#81-when-a-stop-is-the-operators-real-decisions-possible-defects-loops).

### 8.1 When a stop is the operator's: real decisions, possible defects, loops

Decided 2026-12-28 (issue #541). A run stopped on a bug used to look like a
decision: the supervisor wrote a plausible question (sometimes on a wrong premise:
whether a job "can produce the RED evidence the validator needs", when the graph's
RED check had passed and the block was elsewhere), operators answered, released or
resumed, and the bug was routed around instead of fixed. A stop is the operator's
only for a real decision; the controller classes every other stop as a
**possible defect**, by data and never by a plugin's words.

The continuation of a stopped run (`observeContinuation`, carried by the hub's
observation) is `operator` with one cause, chosen in this order:

| Cause | The stop | Why it is the operator's |
|---|---|---|
| `reconciliation` | an ambiguous effect (`reconciliation required`, a pending or ambiguous child operation, an unsettled write job, `reconcile required`) | only the operator reconciles it |
| `budget` | `<budget> budget exhausted`, `budgets exhausted` | a finite budget only the operator raises |
| `operator-stop` | `operator stop` | the operator's own stop |
| `pin-drift` | `worktree mismatch`, `pin mismatch`, `executor pin mismatch`, `toolchain pin mismatch`, `repair rehydration required` | a pin the operator moved or must restore |
| `possible-defect` (loop) | a stop whose class carries `loop`: it repeats the blocker the operator answered (below) | the answer did not move the run |
| `approval` | the blocker names an approval the graph declares (`definition.approvals`) | a declared decision |
| `question` | a stop with a question (`StopSpec.question`, answerable with `--answer`), or one the operator declined | a question the run can use an answer to |
| `authority`, `environment`, `decision` | a stop that declares `StopSpec.needs` (below) | a resource only the operator controls |
| `environment` | the controller's own `environment check failed`, `environment preparation failed`, `environment changed`, `harness quota …`, `job failed: …`, `supervisor provider …`, `supervisor decide failed`, `reviewer_unavailable`, `supervisor stalled under memory pressure: …`, `delivery changed after acceptance` | the machine, a provider or a service the operator must fix; a resume checks again |
| `plugin-defect` | `unsupported action in …`, `undeclared edge`, supervisor-only node, `enter` decided by a graph, a graph's question | final until the plugin changes |
| `possible-defect` | everything else (a graph that waits on the operator declares `needs`, below): a graph or supervisor stop that names no question, approval or need (a final supervisor stop answerable only as `stop`, a retryable graph stop), `plugin host: …`, `plugin host restart failed`, `stale job result identity`, `supervisor_inadmissible`, `no-progress loop`, `step limit`, a reason the controller has no class for, a malformed managed continuation | names no decision |

`StopSpec.needs` (`"authority"`, `"environment"` or `"decision"`, wire-validated, a field of the
supervisor's stop tool) is how a stop that asks no question says what only the
operator controls: a grant, token or permission the run lacks (`authority`); the task,
its profile, the runner config, the machine or a service it depends on (`environment`);
or a ruling or work only a person can give (`decision`). The controller never reads what the need is. A stop that
declares none and asks no question is a possible defect, so a graph whose own final
stop waits on the operator for such a resource declares `needs`. The hub raises
`submission.possible-defect` (run hub §8.1), marks the row `[possible defect]` in
`hub list` and prefixes the blocker `possible defect:` in `hub inspect`; the stop
itself is unchanged, and the operator's remedies (cancel, resume after a fix,
`--update-plugin`) are as for any stop. The first move is triage: read the
evidence for the bug and fix it, not answer.

**The shipped graphs' stops** (audited 2026-12-28, issue-fix 0.41.6, pr-maintain
0.16.2, pr-review 1.7.2, pr-intake-review 0.17.2, hub-janitor 0.2.2; the review kit
decides no stop itself: its failed fetches, groundwork and measurements go to the
supervisor, whose stop declares its own need):

| Graph | Stop | Class |
|---|---|---|
| all five | `incompatible task`: no usable profile, a request that names no issue or pull request, a malformed Triage override, an unusable delivery or implementer section | `needs: environment` (the operator fixes the task or profile) |
| issue-fix | `incompatible task`: an issue snapshot or context document the agents cannot take whole | `environment` |
| issue-fix | `base refresh failed`, `delivery failed` | `environment` |
| issue-fix | `cannot reproduce` (plan or implementer) | `decision` |
| issue-fix | `needs maintainer decision`, `issue text cut`, `integration needs the maintainer` | a question (`question`) |
| issue-fix | `design ruling needs the operator`, `regression test pin needs the operator` | declared approvals (`approval`) |
| issue-fix | `incompatible task`: an executor input it built too large | undeclared: `possible-defect` |
| pr-maintain | `pushing not enabled`, `push refused` (protected branch, rejected push) | `authority` |
| pr-maintain | `changelog check fails…`, `checks fail on the rebased pull request` | `decision` (the author must fix) |
| pr-maintain | `rebase needs the maintainer` | a question |
| pr-maintain | `push`/`update`/`merge`/`approval outcome unknown`, `stage label cannot be moved`, `pull request cannot be held`, a retryable flow failure | `environment` (GitHub or the remote; a resume reads first) |
| pr-maintain | a non-retryable flow failure (a read naming no head branch, an empty compose), an executor input too large | undeclared: `possible-defect` |
| pr-review, pr-intake-review | `posting not enabled` (the review, the stage label) | `authority` |
| pr-review, pr-intake-review | the pull request touches `.graphloom/`, is past a profile limit, cannot be reviewed or reported; `report refused` (a credential in the text) | `decision` |
| pr-review, pr-intake-review | `incompatible task`: agents cannot be confined, executor input too large, the Q&A or ledger files do not fit; `ledger moved` | undeclared: `possible-defect` |
| hub-janitor | `the runner config does not serve the hub maintenance executors` | `authority` |
| all graphs | `budgets exhausted` | `budget` (by reason) |

**A stale verdict is refused.** A supervisor `stop` or question that cites a
recheck's verdict (one of the recheck's evidence refs or its operation id, in the
stop's refs or its text) is refused in the turn (`stale verdict`, as any
inadmissible proposal) while that verdict is the requirement's latest validated
recheck and check jobs of its stage settled after it (`RunView.recheckJobs[].latest.judgedBefore`):
evidence the verdict never judged, with nothing having validated it since. The
refusal names the newer jobs and the way out: `validate` with `rerun` naming one of
them, after which the new verdict postdates them and the stop is allowed. It cannot
trap the run: it applies only while a rerun of a newer job is admitted now (the
recheck is not refused as a repeat, queued, out of jobs budget or outside the
current stage); a verdict that cannot be refreshed never blocks a stop. It applies
to the supervisor in recovery only, never to a `complete` stop.

**A repeated blocker after an answer is a loop.** When a supervisor stop's reason
equals that of a question the operator answered (`operator-answer` evidence, a decline
excluded) and its question or blocker says the same (the same words, Jaccard at
least 0.8, ignoring case and punctuation), the stop records `stopClass.loop`
(`questionId`, `answerRef`) instead of a question: it is final, asks nothing again,
its blocker opens `Possible defect, a loop: …` and keeps the question text, and its
cause is `possible-defect`. A different question after an answer is a fresh one.

### The outcome of a success

A `complete` stop may label what its success amounts to, as data the controller
does not interpret: `StopSpec.outcome`, a plugin-defined label
(`[a-z][a-z0-9-]{0,31}`, the wire refuses any other), such as issue-fix's
`skipped` for a run that delivered nothing because a pull request already closes
its issue. The run still succeeds (the loop does not rerun it, the hub does not
retry it); the controller records `{ label, summary }` as the run's `outcome`, the
summary being the stop's blocker (at most 1,000 characters), and drops it on any
other end and when the run is resumed. `run`/`resume` reports and `inspect` carry
it as `outcome`; the hub's observation carries it (summary at most 500
characters), and so do its submission and archive entry; `hub list` and its
search, `hub inspect`'s overview, `graphloom watch`, the progress stop event and
a managed launch's last log line show the status as `succeeded (<label>)` with the
summary as its result. A complete stop with an outcome may also say that its
success leaves nothing on the run's branch to deliver (`StopSpec.nothingToDeliver`,
recorded as the outcome's `nothingToDeliver`): pr-maintain's runs, whose effect is a
push, or nothing. The hub's success event then reads "nothing to deliver" instead
of naming the branch (run hub §8.1). A complete stop with an outcome may also report where it delivered
(`StopSpec.delivery`: `{ branch, commit, bodyArtifact? }`, one-line strings of at most 200
characters, recorded as the outcome's `delivery`, carried by the hub's observation): the
hub's success event then names that branch and commit instead of the run's own working
branch, which a graph may leave at the base with the change uncommitted. Opaque to the
controller; absent, the event says what it always did. The hub's scheduling state stays `succeeded`
(`--state succeeded` finds it; `--grep` matches the label and result). A
success without a label is shown as before. The controller, SDK and CLI know no
label: what one means is the plugin's.

A stop's class is visible as `stopRetryable` in `run`/`resume` reports and
`inspect`. What a final stop depends on is recorded when the run stops
(`stopMark`): the plugin and executors, the active version, the workspace
change, the budgets, the effects the runner granted each executor
(`executorGrants`, by executor id), and the GraphLoom build that ran it
(product version and commit, `hostBuild`, passed by the CLI on `run` and `resume`). A fix to
GraphLoom itself, such as its runner's confinement, is therefore a change: a
resume on a different build runs the run again and records "GraphLoom changed
from X to Y" as the remedy. A mark from before builds were recorded counts as an
unrecorded build. The grants are read from the runner on every `run` and
`resume` (`ExecutorDescriptor.effect` and `effectGranted`, which the controller
does not interpret); a resume whose grants differ from the stop's runs the run
again and records "the operator changed executor grants: <executor> now grants
write" (or "no longer grants"), so an operator who grants an effect a final stop
was waiting for does not also have to change something else. A mark from before
grants were recorded counts as unknown, so the first grant-aware resume may run
again, as for the build. A run that stopped before stop marks existed has none and is
retried, as before. A class and mark belong to the stop reason they were recorded
for: a resume sets them aside, so a new stop it records (a preflight `pin
mismatch`) is classified on its own, and restores them only when it holds the
original final stop.

The runner's grants are also on the run view for graphs: `RunView.executors[]` carries, for
each pinned executor, its declared `effect` and `effectGranted` next to its input
shape. A plugin that owns an effectful step reads it to stop cleanly, with a
final stop that names what the operator must grant, instead of dispatching a job
the runner refuses and handing the refusal to the supervisor.

On every resume that runs, the controller fills `RunView.resume`:
`{ generation, at, pluginUpdated, previousStopReason, previousStopRetryable }`,
kept in durable state as `lastResume` (absent until the first resume; older
states load without it). `generation` is the generation the resume started, so
evidence from an earlier generation predates the resume.

A run resumed while in recovery first returns to normal mode, so the graph's own
`advance()` retries what failed. The trigger recorded before the stop is not
current evidence. If the failure recurs, recovery starts again with a fresh
trigger and post-resume evidence. This applies to every retryable stop, including
the supervisor's own retryable stop and a run with no supervisor. The one
exception is a run saved with the retired step-limit pause, which continues the episode.
Resume first reconciles the pending dispatch, repair, and model-switch journals.
It keeps budgets, correction trials, handoffs, repeated-proposal tracking, repair
candidates, and the case file. The return is recorded as a remedy and as a
settlement fact for the next episode. A re-opened stage runs as its next attempt
(`nextStageAttempt`), so a plugin can tell a reentry from a resume.

### Writing plugins: resume

A decision that ends the run because something failed only uses failures from
after the operator's latest resume. A failure recorded before it is stale: retry
what failed instead of stopping on it. A failure that recurs after the resume
still ends the run, so a failing step cannot loop.

- `isStaleFailure(record, view)`: whether `record` predates `view.resume`
  (always `false` in a run never resumed).
- `failuresSinceResume(evidence, view, isFailure?)`: the failures recorded since
  the latest resume. By default the job failures the controller records
  (`executorFailureOf`); pass `isFailure` for a failure the plugin reads from its
  own evidence, such as a command that ran but exited non-zero.
- Mark a stop no retry can clear `retryable: false` (a maintainer must decide, the
  task is incompatible, the plugin's own budget check). Leave failure stops
  retryable (the default), or say `retryable: true`.

For example, issue-fix's delivery:

```ts
const delivered = commandRuns(current, COMMAND.deliver)
  .filter((r) => succeeded(r.command) || !isStaleFailure(r.record, view))
  .at(-1);
if (delivered === undefined) return dispatch(deliverJob, "put the change on its branch");
if (!succeeded(delivered.command)) return stop({ reason: "delivery failed", blocker, retryable: true }, "…");
```

Keep the definition, requirements and private-state schema unchanged when
applying this to an existing plugin, so a running run can adopt it with
`resume --update-plugin`. The conformance cells in
`apps/graphloom/test/matrix/` (hello, issue-fix) and the resume tests in
`apps/graphloom/test/release-e2e.test.ts` and `issue-fix-e2e.test.ts` inject
each retryable stop a plugin can produce, resume once, and assert it retries;
a final stop resumes to the same blocker.

### Writing plugins: counting per-run limits

A per-run limit (corrections spent, attempts made) kept in the graph's private
state changes only in the decision that dispatches the job it counts. A
preparatory step before that job (writing the files its assignment points to,
observing, restoring a file) dispatches nothing the counter counts, so it
carries the private state the call started with. The next call reaches the same
branch from the committed state and counts once, with the job. A preparatory
step that commits the counter too makes that next call count again: issue-fix
0.41.1 spent two corrections on one whenever the assignment was written to
files first (fixed in 0.41.2).

- `keepStartingPrivateState(view, decision)`: `decision` with `view.privateState`
  in place of the state it set (none when the run holds none, which the
  controller reads as no change). Wrap a preparatory decision in it, or do it in
  the one function every dispatch goes through.
- Prefer a count derived from the evidence (jobs settled for a dispatch key and
  attempt) to a stored one: a derived count cannot be counted twice.
- Test every path that counts through a preparatory step, a resume between the
  step and the job, and a crash between them (a restart is a resume, a new
  generation): the counter rises exactly once, with the job.

## 9. Worktree, communication, and durable state

The controller creates `graphloom/<run-id>` from pinned source HEAD in an isolated
Git worktree. It preserves source working files, index, and current branch;
uncommitted source changes are not copied. Branch/worktree registration uses
shared Git metadata under a per-repository lock. Retain the run worktree on
success, stop, and failure. Missing/mismatched worktrees stop resume; never silently
recreate or reset them. External edits require assessment and invalidate evidence.

The run's worktree and every job's checkout (`<state>/checkouts/<operation>`) get the file
modes of a developer's clone, whatever the controller's umask: the run hub's service runs
with `UMask=0077` so the state it writes stays private, but an image a check builds from a
checkout and runs as another user (a distroless `65532`, say) must still read its sources.
So `git worktree add`, and every git command that builds a checkout (clone, checkout,
revert patch), run under umask 022 (`packages/controller/src/tree-modes.ts`); a changed
file copied in from the worktree gets git's mode for it (0755 when its owner may execute
it, else 0644, though an agent wrote it 0600), and so does a file the job supplies
(`checkout.write`); directories the controller adds are 0755. The state directory and its
`checkouts/` directory keep mode 0700, so the opened-up tree is reachable only by the
operator's own user and by what it builds. Files a job's own commands create follow the
umask they inherit; a check that hands them to another user sets `umask 022` itself.

Jobs exchange explicit immutable artifacts and the admitted workspace revision
through the controller. Agents return a typed result envelope containing run/job
identity, revision, status, summary, outputs, and evidence references. The host
rejects stale identities, escaping paths, symlinks, and oversized results, then
snapshots outputs after the child finishes. Worker assignments permit only their
worktree/output scope; reviewers and validators require read-only candidate access.
Enforcement depends on the admitted profile. Unrestricted tools receive these as
policy and are checked afterward; do not claim this prevents arbitrary writes.
Shared Git metadata, plugin repair trees, and controller state are separate scopes.

One private durable state contains pinned inputs, active versions/bindings, stages,
attempts, receipts, operation intents, mode/episode, overrides, reservations, and
supervisor continuity. Use a cross-process lock and synced atomic state replacement;
a JavaScript mutex alone cannot serialize CLI processes. Immutable artifacts are
addressed by digest. Journaling must reconcile process outcomes rather than blindly
replay a dispatched effect after a crash.

### Evidence origin

Two authors write into a run's evidence: the graph's own jobs, and the supervisor's
work, checks and rechecks in recovery. Their records can have the same shape (a
supervisor's work job may return the implementer's decision-record contract), so a
plugin reader that matches by shape takes one for the other. The controller knows
which decision dispatched each job and stamps it on the record as a generic fact,
`EvidenceRecord.origin: { by, dispatchKey? }`:

- `graph`: a graph decision dispatched the job (normal mode, or a batch).
- `supervisor`: the job was dispatched in recovery (a work dispatch, a check, a
  diagnostic), or is a recheck the supervisor requested (`validate` with `rerun`).
- `operator`: an operator's own decision produced the record (an answer or decline,
  an approval, an operator conversation), or the job is a recheck the operator
  requested (`resume --recheck`). An operator's answer does not dispatch a job: the
  jobs that follow it are the graph's or the supervisor's by the mode they run in.

`dispatchKey` is the job's (`jobId`, or `purpose:executorId`), the same value
`AgentSessionView.dispatchKey` carries; it is absent where no job produced the
record. The controller fixes the origin at admission, so a retry, a timeout
continuation or a resume of the job keeps its first dispatcher's. It stamps job
results, the job-failure record and an agent's tool calls (the parent job's origin
and key); its own
bookkeeping records (the environment preflight, executor updates, base refreshes,
stop text) carry none. A state from before origins existed has no origin on any
record: a reader treats a missing origin as unknown and does what it did before.
The origin is data the controller does not interpret and never learns a plugin's
meaning for a key.

The SDK offers `evidenceOriginOf(record)` (`graph`, `supervisor`, `operator` or
`unknown`), `isGraphOwn(record)` (true only for a known graph origin) and
`graphEvidence(records, { unknown })` (the graph's own jobs' records; records without
an origin are kept by default, `unknown: "drop"` removes them), so no plugin derives
the author from session records. What a plugin does with supervisor output is its own
decision: ignore it, or ask its own job to restate (issue-fix tells the implementer's
decision record from recovery work by this origin, falling back to the session key
for an old state).

### Evidence storage

A large run's evidence is mostly content: file reads, search output, every version
of an artifact written through command argv, agent outputs, metrics. Carried inline,
it was rewritten to `state.json` on every save and cloned into every plugin view and
validation (a 1,713-record review carried 16.1 MB). The controller therefore keeps
the **externalized form** canonical, in memory, in `state.json` and on the wire.

- **At record time.** When the controller makes an evidence record (job results,
  observations, the environment preflight, child tool calls, and every other
  record, through a sweep before each state save), every payload part, an object,
  array or string subtree, whose JSON serialization is over the threshold (8 KiB)
  moves into `<stateDir>/evidence/sha256/<hex>.json`: content-addressed, immutable,
  deduplicated, written once and fsynced **before** any state save that references
  it. The part becomes `null` in the payload and is listed on the record as
  `externalized: [{ path, sha256, bytes }]`. A part is moved at the deepest level
  that leaves its enclosing object within the threshold, so small identifying
  fields (`command.id`, `exitCode`, `path`) stay inline; the payload root and
  `producer` are never moved; many tiny members move with their container, not one
  blob each. Largest first, deterministic: the same payload always gives the same
  record. A crash between a blob write and the save leaves an orphan blob, never a
  dangling reference. Blobs live under the state directory, so deleting the run
  deletes them.
- **In the plugin worker.** Before calling `advance` or a validator's `evaluate`,
  the worker (GraphLoom's code, not the bundle's) installs an enumerable lazy getter
  at each recorded path of `view.evidence` and of the validation input's `evidence`
  and `history`. The first read loads the blob from `GRAPHLOOM_EVIDENCE_STORE` (the
  run's `evidence/`, set by the controller), verifies its digest, parses it, caches it
  for the call and replaces the getter. Plugin code is unchanged:
  `record.payload.command.argv` reads as it did. A missing or corrupt blob is the
  host observation `evidence_unavailable`, distinct from `internal`: the run goes to
  recovery with that cause, not as a plugin defect. The in-process host (scripted
  and test graphs) hydrates eagerly through a reader the controller gives it; a host
  that does not hydrate itself is handed hydrated records by the controller.
- **Readers in the controller.** Anything that shows or compares content hydrates
  first: the supervisor's `get_evidence` (bounded by the tool), settlement lines,
  the reviewer's cited evidence, replay and `record-scenario`, and an artifact's
  accepted identity (which is a digest of content however it is stored). A synchronous
  validator in the controller's process gets hydrated records; a host validator
  gets them externalized and its worker hydrates.
- **Fingerprints and keys** that hash a record's payload hash its externalized form
  (the digests stand in for the content). An inline record hashes as before; a
  record that has parts moved hashes differently from its inline form, so
  `candidateFingerprint` and the supervisor's no-progress evidence keys of a run
  change once, across the upgrade below.
- **Safety valve.** If a view's inline evidence still passes 8 MB, the view is built
  with a halved threshold (down to 256 bytes), a deterministic function of the
  state; the extra blobs are ordinary blobs and the stored state is unchanged. The
  64 MB wire bound stays as a runaway guard.
- **Format 2.** The state format is 2. The 1 to 2 migrator moves the large parts of
  an existing run's evidence into `evidence/` and sets the references; its protected
  view hydrates both sides, so the migration machinery checks that every record still
  says exactly what it said. `graphloom resume --upgrade` moves a run, writing the
  blobs durably before `state.json`.

Stop records an atomic request, fences the generation, cancels/reaps the process
group, and preserves a resumable stopped state. Late messages cannot advance it.
Inspect and stop read/control state without importing plugin code. Run status is
`active`, `stopped`, or `succeeded`; normal/recovery and repair phases are separate
progress fields. No automatic commit, push, merge, or external publication occurs.

## 10. Finite limits

| Limit | Initial default |
|---|---:|
| Agent invocations, including supervisor and repair reviewers | 64 per run |
| Executed jobs and observations, including validation/build/test jobs | 128 per run |
| Admitted/rejected decisions and mode/version transitions | 512 per run |
| Corrective attempts across coded correction, supervisor repair, and plugin patches | 8 per run |
| Individual job or agent invocation | 20 minutes |
| Plugin protocol callback | 10 seconds |
| Active run execution time | 4 hours |

These are the controller's own defaults, the bottom layer of three: a graph
may declare `defaultBudgets` in its definition (issue-fix takes them from its
repository profile), and the task's `budgets` override both, key by key. Each
value stays a finite positive integer, and `recoveryReserve` stays below
`agentInvocations`. `defaultBudgets` is not compared on resume or repair: a
run keeps the budgets it was intaken with. What a run used is kept apart from
what it has left (`budgetUsage`), so the run's budget is always used plus
left, including any budget an operator raised by hand; `graphloom stats`
reports it per stage. See [budgets](budgets.md) for the measured runs the
profile defaults come from.

These are standalone defaults. Agent-host mode preserves correction, job, decision,
and active-run limits while using separate coding/proposal deadlines, adding a
distinct host-slice allowance, and declaring explicit usage coverage; see [host accounting](design-agent-host.md#authority-accounting-and-honest-limits).
An external host without provider interception cannot promise this exact model-call
ceiling. Even the current standalone Claude harness has documented request-count
limitations; inspect must disclose the accounting profile rather than imply a
hard ceiling it cannot enforce.

Reserve before effects. One repair candidate and its first trial use one correction
reservation; a revised patch or repeated failed trial requires another. Diagnostic
steps, independent review, and activation also consume applicable job/invocation/
decision limits, without counting the same correction twice. The graph's
environment checks and preparation count as a job, reserved before they run; a
checkout job that repeats them counts as two. A prepare command may declare
`inputs` and `outputs` globs; a checkout then restores its saved output instead of
running it when the digest of the input files' contents and the command's argv
match an earlier success in the same run
([prepare cache](#14-prepare-cache)). Reentry, activation,
mode changes, session replacement, and resume never reset counters. Exhaustion
preserves the run with attempted remedies, evidence, and an exact remaining blocker.
Until those limits or hard blockers apply, the supervisor treats unfinished required
stages as work still owed. Broad repair authority does not guarantee success for
every task or plugin.

### Job wall clock and timeout continuation

A job may ask for its own wall clock with `JobSpec.timeoutMs` (a positive
integer of at most one day, `MAX_JOB_TIMEOUT_MS`), as data: a graph sizes long
work, such as issue-fix's `agent.timeoutMs` profile setting. The request stays
finite twice over. The runner clamps it to the operator's ceiling for the
executor (`ExecutorBinding.maxTimeoutMs`; the coding agent's defaults to four
hours, `maxTimeoutMs` in the runner config) and tells the executor the result
(`ExecutorContext.timeoutMs`), so a harness fits its stall watchdogs inside it.
The controller aborts any job once the run's active-time budget runs out, so no
request outlives the run's `activeMs`. A job without a request keeps the
operator's default.

A timed-out job settles as `failureKind: "timeout"`, never as a success: a
result the executor reports as `ok` after its wall clock ran out keeps its
session but not its evidence. The session does not depend on the executor
answering in time. Each coding-agent harness saves its session into the
controller's session directory while the turn runs, as soon as the harness
reveals it (Claude Code's transcript and Codex's rollout as they grow, Pi's
session file from its first assistant message, the scripted harness's
transcript as the turn begins), and reports it at once
(`ExecutorContext.keepSession`). A timed-out job keeps the newest session it
reported even when the executor is killed after the runner's stop grace
without answering; the grace is only the executor's chance at a later save
and a last report. Each harness resumes a session cut off mid-tool. An agent
job may declare `timeoutContinuations` (0 to 3,
`MAX_TIMEOUT_CONTINUATIONS`): when it times out after changing the worktree
(the controller's own before/after fingerprints, not the executor's claim) and
its session was kept, the controller queues the same job with `continueFrom`
the timed-out operation instead of opening a recovery episode, and the
executor tells the agent why (`ExecutorSession.note`): its last turn ran out of
time and the worktree keeps its changes. At most the declared count of
continuations runs per attempt. An attempt is a dispatch the graph or the
supervisor made; every continuation, declared-retryable retry, or quota resume
the controller queues for it carries the attempt's operation id
(`timeoutChain` on the queued retry and its pending dispatch) and shares its
allowance, counted in run state under that id (`timeoutContinuations`). A later
attempt of the same stage, such as a reentry after review in the same
generation, gets its own allowance. The count and the chain are durable: a
stop and resume, which bumps the generation, neither resets the count nor
drops the chain of a queued continuation. A continuation that was running when
the controller stopped is reconciled like any interrupted dispatch, and the
graph's next dispatch after that is a new attempt. Each continuation is
admitted like a queued retry: it spends a decision, a job and its agent
invocations through the usual budget checks, and continues, rather than
repeats, a correction the timed-out try already counted. A timeout that
changed nothing, kept no session, or exceeds the attempt's count goes to
recovery as `executor_failed`, with the reason it was not continued. The
plugin never sees the failure first: executor failures reach recovery from the
controller, so the continuation is a generic contract declared on the job, not
plugin code.

The Codex harness keeps and resumes sessions (`codex exec resume`), but it
serves read-only jobs only (the CLI's agent router refuses an agent job that is
not `readOnly` on it before the job is admitted, so a supervisor's dispatch is
refused in its turn as executor input it can correct), so a Codex job never
changes the worktree and is never continued after a timeout: the worktree change is the controller's
proof that the timed-out try made progress worth continuing, and a read-only
job offers none. Its kept session stays available to an explicit
`continueFrom` from the supervisor or the graph.

### 10.1 What a run cost

Budgets say what a run may spend; the cost ledger says what it truly spent,
next to its result, so a change to a graph, a prompt or a profile is judged on
data. The controller keeps it in run state (`runCost`, run-cost.ts) and books
each fact where it happens, never from a price table and never from plugin
data:

- **Tokens.** An executor's result may carry `usage`
  (`ExecutorTokenUsage`: input, output, cache-read and cache-write tokens, and
  `costUsd` only when the harness itself reported one); the runner passes a
  well-formed one through and drops anything else. The controller books it as
  soon as the result comes back, under the run lock and before it decides what
  becomes of the result, so a job stopped or fenced mid-flight still counts:
  every agent job, success or failure, and any other job that reported usage
  counts, with its usage when present. The coding-agent executor
  reports its harness's totals over every try (Claude Code and Codex report
  tokens; Claude Code also a cost; Pi reports none). `appendEpisode` books
  each supervisor `decide()` turn and the usage its episode record carries, so
  the ledger outlives the 50 records `supervisorEpisodes` keeps.
- **Interventions.** Each resume the operator gave counts once, with what it
  carried as kinds: `answer`, `decline`, `approve`, `recheck`, `reconciled`,
  `update-plugin`, `update-executors`, `upgrade`, `supervisor`, `toolchain`,
  or `resume` for one that carried none (a hub's `hub resume` included). A
  managed automatic continuation (`ManagedRunGrant.automatic`) is not counted,
  nor is a managed command the run already applied, retried under its id. A
  resume a final stop held, or that a preflight stopped again (a worktree, pin
  or toolchain mismatch, a reconciliation, an owed reconciliation), still
  counts: the operator stepped in. An operator stop (`stop reason
  operator stop`, from `graphloom stop` or a hub pause or cancel) counts as
  `stop` when it is first saved. Before the ledger, a decline, a plain resume,
  `--update-executors` and an operator stop left no durable count (only
  scattered, bounded records: evidence for answers and approvals, remedies,
  rechecks, transitions), so nothing is derived for older runs.
- **When it stopped.** `saveRunState` records `stoppedAt` (with its
  generation) the first time it saves the run stopped, succeeded or failed in
  a generation, and clears it when it saves the run running; a resume bumps the
  generation, so a stop saved from a copy that still holds the earlier stop is
  dated afresh.

`runCostSummary(state, now)` reads the ledger, the budget ledger and the
version history, and is pure. It reports tokens over agent jobs and the
supervisor as a total and split; coverage (`usage reported by 41 of 52 agent
jobs and 9 of 12 supervisor turns`); reported cost with how much of the run it
covers (`cost reported for 30 of 64`), never an estimate; wall time from the
intake record to `stoppedAt` (or now while it runs), split into running (the
`activeMs` used), waiting on a clock (the `waitMs` used: a usage-limit reset, a
retry's backoff) and not running (the rest: stopped for the operator, queued,
or down; a hard kill's in-flight active time lands here). While the run runs,
the active clock is booked as the controller saves, so running is a `lower
bound` and not running is not reported until it stops; the interventions; and the outcome,
carried verbatim (status, stop reason, and a success's outcome label, summary
and delivery). Tokens are `exact` only when every agent job and supervisor
turn since intake reported usage, else a `lower bound`. A run saved before the
ledger reports tokens, cost and interventions as unknown, never zero, and its
wall time as an `estimate` ending at its latest recorded time; one resumed on
a release that keeps the ledger starts it then (`since`), and every count is
what happened since, a lower bound for the run.

It is shown by `graphloom stats <run>` (a `cost` object in `--json`, a cost
section in the text), by the hub's usage panel, and, compact, in the run's
hub observation (`HubRunCost`, [run hub §8.3](design-run-hub.md#83-the-runs-cost)).

## 11. Minimal example and verification

Hello's required stages are Write and Review:

```text
Graph dispatches writer → agent writes GREETING.txt
  → host observes exact bytes and complete workspace change manifest
  → validator checks requirement → controller accepts Write
  → graph dispatches independent read-only reviewer
  → reviewer approves current revision → controller accepts Review → success
```

Only `GREETING.txt` may change, with exact UTF-8 bytes `Hello, GraphLoom!\n`.
The change manifest includes tracked, untracked, and ignored files, excluding Git
metadata. Review reports and run artifacts live outside the target worktree.
Write acceptance does not depend on the later Review stage; final success needs both.

The release must demonstrate these cases through the real controller interface:

| Scenario | Required result |
|---|---|
| Custom executor and built-in GitHub executor | Same lifecycle interface; install a new custom executor without rebuilding the controller; record bounded results and actual implementation identity |
| Crash after external write but before result | Reconcile remote outcome; do not blindly repeat the write |
| Executor exceeds scope, hangs, or returns stale output | Enforce scope, stop independently, reject stale results, and retain evidence for recovery |
| Correct file | Both stages accepted from observed evidence |
| Missing newline or unrelated edit | Repair output; unchanged validation catches the defect, and a job that edits outside its write scope fails |
| Review requests changes | Known graph reentry or supervisor recovery; fresh downstream review |
| Unknown launch failure with no plugin handler | Supervisor repairs invocation and returns without duplicate Write |
| Plugin process crashes or hangs | Controller remains responsive; bounded recovery or concrete stopped state |
| Faulty validator rejects correct bytes | Reproduce, patch, test invalid cases, independently review, activate, rerun gates, complete same run |
| Permissive replacement always passes | Negative tests/review reject activation; no acceptance bypass |
| Opaque gate with no readable requirement or repair authority | Stop with evidence; no invented replacement criterion |
| Replace Write validator while Review is active | Activation moves cursor back to Write, cancels dependent work, and requires fresh Write and Review receipts |
| Restart during activation | Exactly one active version and no duplicate reservation/effect |
| Stale evidence, altered candidate, or old-version reply | Reject; affected receipts cannot establish completion |
| Patch adds, deletes, renames, or reorders a step | Reject activation even if tests and patch review pass; preserve the pinned step list |
| Job or route names an undeclared step | Reject admission; supporting repair jobs cannot become hidden graph steps |
| Retry/reentry and plugin repair within existing steps | Allow under qualification and budget rules; step identities and order remain identical |
| Changed requirement or incompatible schema in patch | Reject compatibility; preserve old run |
| Repeated failures | Stop at shared limits, including across resume |

Also test scoped permissions, source-checkout preservation, independent reviewer
identity, missing worktrees, and missing immutable artifacts. Qualify a second
user-authored plugin without changes to the controller; the
[release example](../examples/plugins/release/README.md) is that plugin. Scripted runners establish
repeatable behavior; one real-backend hello run verifies actual agent integration.
These are release requirements, not claims of tests already run.

### 11.1 CI test tiers

Locally, `npm test` builds once and runs every test in every workspace. GitHub CI
(`.github/workflows/ci.yml`) runs the same tests in two tiers, so a pull request
gets a fast answer and nothing is dropped:

- **PR tier**, on every pull request: every test except the CLI suite's full-tier
  groups, plus each group whose paths the pull request touches. The slow rehearsal
  groups (`hub-rehearsal`, `issue-fix`, `pr-review`, `pr-intake-review`) and
  `matrix-hello` have no paths and never run on a pull request; each graph's smoke
  set stays in the PR tier.
- **Full tier**, everything: on every push to `main` (after the merge, so a
  failure names one commit), daily on a schedule, and on a manual dispatch. When a
  full run on `main` fails, the workflow opens an issue titled "Full test suite
  failing on main", or comments on the open one, naming the commit, the failing
  jobs and the failing test files.

The groups live in one place, `apps/graphloom/test/tiers.ts`, which
`apps/graphloom/vitest.config.ts` reads; `tiers.test.ts` checks that the PR tier
and the groups together are every test file, each exactly once. A group without
paths runs only in the full tier: these are the groups that take minutes of CI
time (on a main run, about 1000 s each for `hub-rehearsal` and `issue-fix`, 400 s
for `pr-review`, 350 s for `pr-intake-review`), and since nearly every pull request
touches a plugin, path triggers put them on almost every pull request.

| Group | Full-tier files | A pull request touching these runs it too |
|---|---|---|
| `pr-intake-review` | `pr-intake-review-rehearsal.{answers,necessity,publish,report}` | (none: full tier only) |
| `pr-review` | `pr-review-rehearsal.{context,leads,robustness}` | (none: full tier only) |
| `issue-fix` | `issue-fix-rehearsal.{arbitrate,boundaries,probe,triage}`, `matrix/issue-fix`, `matrix/issue-fix-supervisor` | (none: full tier only) |
| `hub-rehearsal` | `hub-rehearsal-shipped.full.<graph>`, one file per shipped graph, so the shards share them (all in one file took about 20 minutes on a shard) | (none: full tier only) |
| `pr-review-coverage` | `pr-review-coverage-docker` (the Docker job) | `examples/plugins/pr-review/**`, `examples/plugins/review-kit/**`, the offline npm cache check and `scripts/ci/warm-coverage-caches.sh` |
| `pr-maintain` | `pr-maintain-e2e` | `examples/plugins/pr-maintain/**`, `examples/plugins/review-kit/**`, `executors/github/src/push*` |
| `session` | `session` | `apps/graphloom/src/session*`, `packages/agent-harness/**` |
| `topology` | `topology-e2e` | `packages/controller/src/{traversal,supervisor-node}*`, `packages/sdk/src/topology*` |
| `doctor-task` | `doctor-task` | `apps/graphloom/src/doctor*` |
| `hub-janitor` | `hub-janitor-rehearsal`, `hub-janitor-loop` | `examples/plugins/hub-janitor/**`, `executors/hub-maintenance/src/rehearsal/**` |
| `matrix-hello` | `matrix/hello` | (none: full tier only) |

Each rehearsal suite is split across `<graph>-rehearsal.<group>.test.ts` files
sharing a fixture module (`<graph>-rehearsal.ts`), so vitest's workers run the
scenarios in parallel. The smoke set stays in the PR tier, in
`<graph>-rehearsal.smoke.test.ts`: pr-intake-review's check and happy scenario,
pr-review's check and prelude scenario, and issue-fix's happy scenario and L0
check. `hub-rehearsal-shipped.smoke` (each shipped graph's `happy` scenario through
the hub) is in the PR tier too.

Three variables select what the CLI suite runs; unset, it runs everything:
`GRAPHLOOM_TEST_TIER` (`pr` drops the full-tier groups; `full`), `GRAPHLOOM_TEST_GROUPS`
(comma-separated groups the PR tier runs anyway; CI sets it from
`scripts/ci/test-groups.mjs <base>`, which reads `git diff --name-only
<base>...HEAD`), and `GRAPHLOOM_TEST_DOCKER` (`exclude` or `only` the files that
need Docker: `sandbox` and `pr-review-coverage-docker`).

The workflow's jobs run in parallel, each installing and building once:
`plan` (the tier and the touched groups), `typecheck and headers`, `packages
(controller)` and `packages (others)` (`scripts/ci/test-workspaces.mjs`, vitest
against the built `dist/`), `cli (shard i/N)` (the CLI suite without its Docker
files, `vitest --shard`, four shards on a pull request and six in the full tier),
and `cli (Docker)`, the only job with `GRAPHLOOM_REQUIRE_DOCKER_TESTS=1` and,
when `pr-review-coverage-docker` runs, the warmed coverage caches
(`scripts/ci/warm-coverage-caches.sh`). The job named `test` needs all of them
and fails unless each passed; it is the one status check branch protection
requires.

### 11.2 Replay tests from real run states

Some bugs show only on a long live run: corrections spent, then a supervisor's repair,
then validation again; a stale verdict; a head another loop moved. A fixture built by
hand approximates that state. A replay test uses the run's own: the stopped run's
state, cut at the moment of a decision, neutralized, and given to the plugin's
`advance` through the controller's own view builder. Every fix for a bug found on a
live run adds its replay fixture.

- **Fixture.** `packages/testkit/fixtures/replay/<name>/fixture.json`: the run's
  `DurableRunState` (evidence inline, hydrated from the run's blob store; the
  supervisor's episodes, case file and other bookkeeping no view reads dropped, listed
  in `source.dropped`) with `source` (graph, plugin version, cut ref, the keys redacted).
  Fixtures are test data, never shipped; `packages/testkit` is unpublished.
- **Runner.** `replayDecision(fixture, { bundlePath } | { plugin })` in
  `@graphloom/testkit` builds the view with the controller's `toRunView` (plus the
  executors the run pinned and the pinned config, as the plugin host attaches it),
  calls the plugin's `advance` through the in-process host and returns
  `{ decision, view }`; it dispatches nothing and writes nothing. `bundlePath` is a
  built plugin directory (its manifest's `createGraph`), so the same fixture runs
  against another version's checkout. `replayView(fixture)` gives the view alone.
  Because the view comes from the controller, a fixture follows view-shape changes.
- **Export.** `node packages/testkit/dist/replay/cli.js export <run-state-dir> --name <name>
  --at <evidence-ref> [--episode <id[:turn]>] [--replace from=to ...] [--redact-key k]
  [--keep-key k] [--drop field]` (after `npm run build -w @graphloom/testkit`; also
  `npm run replay:export -w @graphloom/testkit -- <run-state-dir> ...`). It only reads the run directory.
  `--at` cuts the evidence at that ref, inclusive: later evidence, receipts that cite it,
  later visits, sessions and check jobs go, and the generation is the ref's. The durable
  state keeps only the run's latest counters, so `--episode` takes budgets, generation,
  plugin version, receipts, private state and escalation from the view the supervisor
  episode recorded when that decision started it (`ep-...` is its first turn).
- **Neutralizing.** Values under `body`, `bodyText`, `title`, `request`, `comment`,
  `commentBody` and any `--redact-key` become `[redacted: <key>]`; `--keep-key` leaves
  a default key readable when the graph's decision parses it (issue-fix parses the issue
  number out of `request`). A login under `author`, `operator`, `login`, `assignee(s)`
  or `committer`, and the owner in a fork's `repository` or a pull request side's
  `label`, becomes `user-N` (equal logins stay equal). `--replace` swaps literal names
  (repository, login, issue number), longest first; a number-only `from` matches a whole
  token (never inside `ev-g2-12-ab` or a digest) and, as a number, only under `number`,
  `issue`, `pull` and similar keys, never a generation or a budget. A string that is JSON
  (an agent's output, a report) is neutralized as data. Emails, tokens, `/home/<name>`,
  `/Users/<name>` and `/mnt/<drive>/<dir>` are always rewritten; the run id and
  submission id are renamed. The pinned config's digest is recomputed. Structure (keys,
  arrays, numbers, digests, evidence refs) is kept. Agent-written prose (summaries,
  decision-record text) is kept, since graphs read it: for a private run add
  `--redact-key` for its keys (and check the graph still decides the same), or
  `--replace` its names. Without `--episode`, a cut keeps the run's latest budgets,
  private state, candidate digest and resume, which may postdate the cut.
- **Privacy test.** `packages/testkit/src/replay/privacy.test.ts` scans every committed
  fixture for emails, tokens, real home or drive paths and the strings in
  `fixtures/replay/denylist.json` (the replaced values; public ones only, and a private
  run's go in a file named by `GRAPHLOOM_REPLAY_DENYLIST`, outside the repository), and
  checks that the neutralizer would change nothing in the fixture.

To add a fixture for a live bug: find the evidence ref of the decision (`graphloom
inspect`, the stop's cited evidence), copy nothing by hand, export with `--at` (and
`--episode` when the stop started one), add the replaced names to `denylist.json`, write
the test next to the plugin's other CLI tests (see
`apps/graphloom/test/replay-issue-fix.test.ts`) asserting the decision the fixed plugin
makes, and check the old version decides wrongly: extract its source with `git archive
<commit> examples/plugins/<graph>`, build it outside the repository's tree and point
`bundlePath` at it. Do not commit a second plugin copy. Check the fixture's size
(`report.bytes`) before committing: keep it to what the decision reads.

### 11.3 Supervisor evidence in every graph's readers

A graph takes the supervisor's output for its own job's when a reader matches by shape
(a work job returning the graph's result schema, a check with the same command, a rerun
under the same key): live runs found it three times (#518, #524, #534). The harness in
`@graphloom/testkit/supervisor-evidence` makes those bugs a test each shipped graph runs
on its own fixtures, in the package's PR-tier tests.

- **Variants.** From a fixture (the evidence and agent sessions a validator or the
  decide step reads) `supervisorVariants` builds, for each of the graph's own jobs'
  records, `work` (a supervisor work job, `work:graphloom.coding-agent/run`, returning the
  same result schema and output), `check` (a command the supervisor composed: another
  command id, run in the worktree, not a checkout) and `recheck` (a check command of the
  graph run again under the graph job's own key); each `appended` after the graph's own
  evidence and `replaced` in its place; each `stamped` (the controller's `origin`) and
  `session-only` (no origin, the session list tells the key: the state before origins).
  A `session-only` recheck cannot be told from the graph's own job and is not asserted.
  A fixture may `reshape` the supervisor's records (a decision record without its
  coverage, a failing check).
- **Rule.** `checkSupervisorEvidence` reads the fixture and each variant with the same
  reader and holds the answer to the graph's own evidence alone: appended, it may differ
  only by more work (never by handing the run over, stopping it or failing a validator
  that passed), or by asking the graph's own agent job again; replaced, it must answer as
  if the graph's own evidence were absent, so a validator that passes on the
  supervisor's record alone, or a decide step that goes on without its own job's result,
  is a violation. `checkCapturedReads` runs it over every view and validator input a
  plugin's simulation captured. A reader that counts supervisor output on purpose
  (issue-fix's later stages rely on the latest decision record of any work run) says so
  with a reason in `exempt`; a graph that reads the origin alone and does what it did
  before on a record with none sets `decideReadsSessions: false` for those variants.
- **Where it runs.** Each shipped plugin has a test next to its others that captures its
  simulation's states (pr-review, pr-intake-review, issue-fix, hub-janitor) or builds the
  states of its readers (pr-maintain's Re-review, Merge and Describe, hello, release), and
  the real `issue-fix-coverage-restate` fixture runs it in `apps/graphloom`. A plugin
  bundle copied alone has no testkit, and these tests skip there.

## 12. Implementation plan

1. **M1 — TypeScript SDK and isolated plugin host.** Establish public value/wire
   contracts, runtime validation, package/build identity, process lifecycle,
   deterministic graph callbacks, and hello source bundle. Test real child load,
   malformed protocols, crash/timeout containment, and a second external plugin.
2. **M2 — Durable hello execution.** Implement task intake, isolated worktree,
   artifact channels, required validation, controller-owned receipts, and complete
   Write → Review with scripted agents. Test restart, freshness, stop/resume, and
   source preservation through the same public controller interface.
3. **M3 — Pi supervisor recovery.** Implement the selected Pi session adapter,
   configured-provider switching, actual model-request accounting, automatic
   fallback, direct recovery admission, scoped overrides, reentry, and Return.
   Recover an unfamiliar failure without a plugin handler; preserve session,
   active model, modes, and reservations across restart. Qualify DeepSeek, MiniMax,
   and OpenAI switching as specified in the [Pi design](design-pi-supervisor.md).
   After `QualifyRepair` admission, enable Pi coding tools scoped to the candidate
   tree so the supervisor writes source repairs in-session.
4. **M4 — Qualified plugin repair and local release.** Add isolated snapshot /
   build/test/independent review/activation, same-run version transitions,
   validator substitution policy, and affected-evidence invalidation—with the
   supervisor Pi session as the patch author. Pass the defective-gate scenario,
   activation crash scenarios, opaque-plugin stop case, and a real-backend hello run.

The executor extension design is an additional implementation slice alongside the
existing milestones: establish the common executor lifecycle and a user-authored
executor, provide independently packaged GitHub support, then qualify supervisor
recovery and replacement through that same interface. These are design commitments,
not implemented capabilities or additional graph steps. See the
[delivery and checks](design-executors.md#delivery-and-checks).

Agent-host delivery is a separate H1–H4 sequence in the
[host plan](design-agent-host.md#delivery-and-acceptance). It reuses these modules
and does not replace outstanding standalone qualification.

Proposed package seams are npm workspaces under `packages/`: `sdk` (value/wire
contracts), `controller` (durable state and admission), `plugin-host` (process
adapter), `supervisor` (session and recovery protocol), and `runner` (jobs and
enforced scopes). `apps/graphloom` is the CLI composition root; graph authors
depend on `@graphloom/sdk`, not controller internals. Keep validation scheduling
and receipt admission independent of normal graph routing.

Switch the CLI to full run/inspect/stop/
resume only after parity for supported behavior is demonstrated. No native
plugin implementation or arbitrary Go-run state migration is required by this plan.

## 13. Relationship to Loopx

Loopx provides evidence for typed recovery outcomes, agent-driven control-plane
source repair, and regression checks that retain legitimate blocking. It does not
establish arbitrary automatic validator replacement in a running graph. GraphLoom's
source bundle contract, independent repair qualification, and same-run activation
are design decisions here. See the [source findings](research/loopx-gate-defect-handling.md)
and [issue-fix study](research/loopx-issue-fix-example.md).

## 14. Prepare cache

A prepare command (never a check) may declare `inputs` and `outputs`, together,
as repository-relative globs (`**`, `*`, `?`; a leading `!` excludes). Preparation
commands are processed strictly in declaration order. For each cacheable one the
controller reads the declared input files in the checkout as they stand at that
point (earlier commands have run or been restored) and keys the command by the
digest of their paths and contents, its argv and its declared globs. On a hit the outputs are copied into the
checkout, the command does not run, and the evidence carries `restored from
cache <key>`. On a miss the command runs; after the whole preparation succeeds,
its outputs are saved under that key. A failed preparation caches nothing (and entries saved by a
preparation that then left tracked files changed are dropped). A command without
both declarations always runs. So does one whose inputs match no file or include
a symbolic link, because a link's target content cannot be hashed without
crossing the no-follow boundary; the evidence records that bypass and why.

The cache is `prepare-cache/` in the run's state directory, so it is removed with
the run and is never writable by a job. Saving and restoring use lstat and
`O_NOFOLLOW`, never enter a symbolic link, accept only regular files and
relative symbolic links that stay inside the checkout, verify each stored file's
SHA-256 before restoring, and copy rather than link. An entry that fails
verification is a miss. Each command keeps its four newest entries. The plugin
owns correctness of the declaration: an input it omits can leave stale output
restored, so it lists everything the command reads.

Every environment check and preparation command sees `$GRAPHLOOM_PLUGIN_ROOT`
(`PLUGIN_ROOT_ENV` in the SDK): the absolute path of the graph bundle's root,
the directory that holds `graphloom.manifest.json`. This holds in the worktree
preflight, in every checkout, and under `graphloom check`. The controller passes
it in the command executor's `env` input and reads nothing about the bundle to
do so. Commands run in the worktree, so this is how a check finds what the
bundle ships, such as a tool from the bundle's own dependencies. The variable
is not part of a prepare command's cache key. Beside it, every check and
preparation command sees `$GRAPHLOOM_BASE_COMMIT` (`BASE_COMMIT_ENV`): the full
commit the run starts from (its pinned base), in the worktree, in every
checkout of a candidate, and under `graphloom check` and `graphloom doctor
--task`. Those two run the checks where the run's worktree would be made: in
the task's repository as it stands when its checked-out `HEAD` is the base (a
`local` base), otherwise in a temporary detached checkout of the base (a
`--shared` clone under umask 022 with hooks off, removed afterwards or, when
its process was killed, by the next one, writing nothing to the operator's
clone), so a remote base the clone has not checked out (the hub's
preflight, a task's `baseSource: remote` or `base:`) is checked as its run will
find it. A check
that asks what the base holds (`git cat-file -e "$GRAPHLOOM_BASE_COMMIT:<path>"`)
gets the same answer in all of them. Nor is it part of the cache key.

An environment declares at most 16 commands, checks and preparation together,
with unique ids; `describe` validation refuses more (`environment declares more
than 16 commands`). The bound is the command executor's: the controller runs
the checks and preparation as one job of it, which takes at most 16 commands,
so a declaration that passed describe can always run. A graph that adds checks
of its own to a profile's therefore leaves the profile fewer, and should fold
what it needs into one command and refuse an over-long profile by name, as
issue-fix does ([its design](design-issue-fix-graph.md#context-documents)). The run-end `teardown` commands (§20) are
bounded on their own and do not count.

## 15. Opening a recorded agent session

Status: `session list`, `session open`, conversation capture, the launcher
and its probe are implemented (pr-review P1 wave 3c); `JobSpec.forkFrom` and
the fork by a job are not (P4). Differences from the text are under
[Implementation notes](#implementation-notes-wave-3c-session). Revised
2026-10-29: the conversation is recorded, a repeated open continues it, and a
graph job may fork it.

An operator sometimes wants to talk to the agent that did a job, for
example to ask the answerer why it settled a question that way, and wants
what was said there to count: a later job of the run may start from it.
`graphloom session open` finds the recorded session, restores and forks it,
starts the real agent CLI on the fork in the operator's terminal, and, when
the agent exits, records the fork's transcript in the run as an **operator
conversation**. The recorded session itself never changes. The command is
plugin-neutral: it reads only the run's generic session records (stage id,
operation id, executor, session ref, origin, parent) and never knows a
plugin's role names.

```text
graphloom session list <run-id> [--json]
graphloom session open <run-id> [--stage <stageId> [--from-original] | <session>]
```

**List.** One row per `agentSessions` record
([timeout continuation](#job-wall-clock-and-timeout-continuation)): stage id
and attempt, operation id, dispatch key, executor and harness, session ref,
status, when its last turn settled, the operation it continued, and whether
it can be opened (`ok`, `running`, `pi: no interactive restore`, `wiped`,
`transcript omitted`). Operator conversations are rows too, with origin
`operator`, their stage, their parent's session ref (the job session or the
earlier conversation they forked), and when they started and ended, so a
chain reads conversation → conversation → job session. `<session>` names a
row by its session ref (`claude-<uuid>`, `codex-<uuid>`), its operation id,
or a conversation's record id.

**Open.** It selects the session to fork:

- With `--stage`, the stage's latest operator conversation by `endedAt`, so
  a second open continues the first conversation (a chained fork). With no
  conversation yet, or with `--from-original`, the stage's **job session**:
  the stage's latest attempt that recorded a session, the dispatch key that
  attempt dispatched first, and that key's latest session by `settledAt`. In
  a stage where an author's job is followed by a checker's, that is the
  author, corrections included. `--from-original` starts a new chain beside
  the old one, which stays recorded.
- With `<session>`, that row: any job session (a checker's, for example) or
  any conversation.
- With neither, the run's latest session.

Every open makes a new fork; nothing is resumed in place. Two opens at once
fork the same parent and are recorded as siblings; the later `endedAt` is
the stage's latest. Then:

1. **Refusals.** It refuses, naming the reason, when:
   - the session's harness is Pi (`pi-…`): Pi has no interactive restore, so
     the message points at the transcript in the run's state instead;
   - the executor is not the coding agent (a scripted harness, a custom
     executor);
   - the job that owns the session is still running: its operation, or any
     outstanding operation whose `continueFrom` or `forkFrom` lineage
     includes it, has not settled;
   - the run has succeeded or failed: the saved copies were removed then
     (`wipeAgentSessions`), so the row lists as `wiped`;
   - the saved copy is missing or corrupt, as a resume refuses it
     (`openClaudeSession`, `openCodexThread`);
   - the conversation's transcript was not stored because it exceeded the
     bound (below); the message names `--from-original`.
2. **Harness.** The session's own harness opens it, never another: a
   `claude-` ref only in Claude Code, a `codex-` ref only in Codex. There is
   no harness option. The ref's prefix, the record's harness and the saved
   metadata's shape must agree, or it refuses. opencode is not involved.
3. **Restore and fork.** The saved copy in the run's session directory is
   GraphLoom's evidence and is only read. The transcript is restored into the
   agent's own store (the same config dir or Codex home the executor used,
   so the operator's own login), then forked, so the operator's turns land in
   a new session and the recorded one never changes:
   - **Claude Code:** write the transcript and its side files into
     `<configDir>/projects/<project>/` as `openClaudeSession` does, then run
     `claude --resume <uuid> --fork-session --session-id <new uuid>`
     interactively. GraphLoom picks the fork's id before launch.
   - **Codex:** copy the rollout to `sessions/<today>/rollout-<time>-<new
     thread>.jsonl` under the Codex home, with the thread id in its
     `session_meta` record replaced by a fresh one, then run
     `codex resume <new thread>` interactively. The recorded thread's own
     rollout is never written.

   Either command may be prefixed by the operator's session launcher
   (below).
4. **Hand over the terminal.** The agent inherits stdin, stdout, stderr and
   the controlling TTY. GraphLoom prints the fork's id and waits. Without a
   TTY on stdin it refuses.
5. **Capture.** When the agent exits, whatever its exit code, GraphLoom
   reads the fork's transcript from the agent's store by the id it chose
   before launch (Claude Code's `<new uuid>.jsonl` and side directory under
   the project directory, Codex's copied rollout), never from the agent's
   or a launcher's output. If no transcript exists under that id, for
   example because a launcher dropped `--session-id` or pointed the agent at
   another store, nothing is recorded and the message says why; GraphLoom
   never guesses at another session. A fork with no operator turn is
   discarded and nothing is recorded. Otherwise it
   takes the run lock, only now and only for the write, and:
   - copies the transcript into the run's session directory
     (`agent-sessions/operator/<fork ref>`). Like a job's saved copy, it is
     self-contained: it holds the parent's turns, so a later fork needs only
     it;
   - adds an `AgentSessionRecord` with `origin: "operator"`, the stage, the
     harness and confinement of the session it forked, and `parent`;
   - records `operator-conversation` evidence: stage, base session ref (the
     parent), root job session ref, fork session ref, harness, `startedAt`,
     `endedAt`, the transcript's SHA-256 and size, its context estimate
     (below), and the **turn extract**.

   The parent's saved copy is left byte-identical. If the run finished while
   the agent ran, the capture records nothing and says so; the fork stays in
   the agent's own store. GraphLoom then exits with the agent's exit code.

**Session launcher.** Some operators start Claude Code or Codex through a
local wrapper of their own (for example `hapi claude …`, `hapi codex …`).
That is operator configuration, never code. The runner config gains, per
harness:

| Key | Meaning |
|---|---|
| `claude.sessionLauncher`, `codex.sessionLauncher` | An argv prefix, such as `["hapi", "claude"]`, that replaces the agent command for `session open` only. GraphLoom appends its own arguments: `hapi claude --resume <uuid> --fork-session --session-id <new uuid> --append-system-prompt "<note>"` |
| `claude.sessionLauncherStateDirs`, `codex.sessionLauncherStateDirs` | Directories the launcher keeps its own state in (for example `~/.hapi`), made writable inside the session's confinement as `ownState` is |

`GRAPHLOOM_CLAUDE_SESSION_LAUNCHER` and `GRAPHLOOM_CODEX_SESSION_LAUNCHER`
override the launcher for one invocation, split into words as a shell would
split them (quotes honored, no expansion); the state directories still come
from the config. The keys are per harness because a launcher wraps one CLI,
and its state is that launcher's. The existing runner-config parser, which
refuses unknown keys, gains them: a launcher must be a non-empty array of
non-empty strings, and a state directory an absolute or `~/` path. Headless
graph jobs never use a launcher: they keep `claude.command` and
`codex.command`, since their stream-json over pipes must not pass through a
wrapper.

Inside the confinement, the launcher's first word is resolved on `PATH` to
an absolute real path; that file and its directory are bound read-only, and
its state directories writable. The agent's config dir or Codex home, and
`passEnv`, are those of the harness, so the agent the launcher starts uses
the store GraphLoom restored into. Network is already on for an opened
session, so a launcher may talk to a local hub.

**Launcher probe.** A wrapper may not pass GraphLoom's arguments through.
Checked against the operator's `hapi`: `hapi claude --help` prints Claude
Code's own help, so it passes options through; `hapi codex --help` fails
with "Unsupported shared Codex launch flag: --help", so it may not accept
`resume <thread>` either. Before launching, `session open` probes the
configured launcher, with no model call and no session: for Claude Code,
`<launcher> --help` must succeed and list `--resume`, `--fork-session`,
`--session-id` and `--append-system-prompt`; for Codex, `<launcher> resume
--help` must succeed and describe `resume`. A failed probe refuses the open,
naming the launcher, the probe and its output, and suggests removing the
launcher setting (plain `claude` or `codex`) or using the launcher's own
resume outside GraphLoom. It never falls back to a fresh session or to
another one. `graphloom doctor` runs the same probes and warns with the same
message.

**Turn extract.** A harness-neutral list of the conversation's own turns,
built deterministically from the transcript: each operator message verbatim,
and the agent's final text answer of each turn (Claude Code: the last
assistant text before the next user message; Codex: the turn's last agent
message). Tool calls and results are left out. It is at most 256 KiB:
operator messages are kept whole up to 128 KiB in total, each agent answer
is cut to 4 KiB, and past the limit the oldest agent answers go first, then
the oldest operator messages, each cut marked. Plugins read the extract as
run evidence, as they read `operator-approval`; it holds no ref or path.

**Bound.** A conversation's stored transcript is at most 32 MiB
(`maxConversationBytes` in the runner config). Beyond it, the transcript is
not copied: the evidence records `transcript: omitted (<size>)`, and keeps
its digest and the turn extract. Such a conversation cannot be forked, by a
later open or by a job; a plugin that wanted it falls back to its own
seeding from the extract.

**Context estimate.** Each session record carries `contextTokens`: the
input context of the transcript's last model call, from its own usage
records (Claude Code: `input_tokens` plus cache reads and cache writes of
the last assistant message; Codex: the last `token_count` event), or its
byte size divided by four when there is none. It is generic data, listed in
`RunView.agentSessions`; a plugin compares it with its own bound.

**Forking by a job.** `JobSpec.forkFrom: <session id>` is the fork form of
`continueFrom`
([continuing an agent session](design-executors.md#continuing-an-agent-session)).
The id is an operation id (a job session) or an operator conversation's
record id. The controller admits it only for a coding-agent job whose
harness equals the session's, for a settled session with a stored
transcript, and never together with `continueFrom`. Unlike `continueFrom`,
it may cross stages and dispatch keys, and one session may be forked any
number of times. Anything else is `continuation rejected`, with the reason
(a `claude-` session cannot start a Codex job). The executor restores the
saved copy into the new job's own session directory under a fresh id
(`claude -p --resume <uuid> --fork-session`; for Codex, the rollout copied
under a new thread id, then `codex exec resume`), so the parent stays
byte-identical, and the job's session is recorded with `forkedFrom`. The
assignment starts with the continuation notice, and scopes, tools,
credentials, confinement and budget come only from the new dispatch.

**Opening note.** One line of status, built from generic run data, for
example: "This is a fork of the answers session; since it ended: the
answer checker's job settled ok (32 supported, 2 partial), run status
stopped (report ready)." The "since it ended" part is the one-line result
summary of each operation the stage settled after the session's own, and
the run's status and stop reason. Claude Code gets it as
`--append-system-prompt`, which adds no turn; Codex, which has no such flag
for an interactive resume, gets it as the first user turn
(`codex resume <thread> <note>`), which the turn extract skips. No skill is
involved: a skill inside one harness cannot hand the terminal to another
harness's session.

**Confinement.** The session runs in the run's worktree under the same
confinement kind its job used, taken from the record: each
`AgentSessionRecord` gains `harness` and the job's `confinement`, copied at
admission, and a conversation inherits its parent's. The worktree is always
mounted read-only, also for a writer job's session: the chat is not a graph
job, and an edit there would be an external edit that invalidates evidence
([§9](#9-worktree-communication-and-durable-state)). The run's state
directory is not mounted; the GraphLoom process captures the transcript
after the agent has exited, never the agent. The agent's own login state
stays writable, since the fork is written there. A confinement that cannot
be built (no bubblewrap, a non-Linux host) refuses the open; nothing runs
unconfined. bwrap runs without `--new-session` so the agent keeps the
terminal; on a kernel that still allows `TIOCSTI`
(`dev.tty.legacy_tiocsti` = 1) the open refuses, because a confined process
could otherwise push keystrokes into the operator's shell.

**Untrusted content.** A session whose job read untrusted content (its
confinement masks the workspace's agent configuration) still holds that
content in its transcript, and the operator's chat continues from it. A
prompt injection in that content can steer the opened agent as it could the
job. While the chat runs, the confinement is the defence: the agent holds
no credential beyond its own login and cannot write the worktree or the run
state. Once recorded, the operator's messages are trusted operator input,
but the agent's answers in the same transcript are not, since they may have
been steered. A job that forks a conversation gets it as a continued
transcript, context and not authority, and the plugin keeps its own
independent checks.

**Lock and budgets.** `session open` holds no run lock while the agent
runs, so the run may advance meanwhile; a job dispatched before the capture
does not see the conversation. Chat turns run on the operator's own login
and are not charged to the run's budgets. A job that forks a conversation
is charged like any job, its inherited context included. The fork also
stays in the agent's own store, where `claude --resume` or `codex resume`
reopens it outside GraphLoom; turns added there are not recorded. When the
run finishes, `wipeAgentSessions` removes the conversations' transcripts
with the jobs'; their evidence, extract included, stays in run state.

**Verification.** Opening and capturing leave the parent's saved transcript
(and Claude Code's side files, and Codex's rollout) byte-identical, and so
does a job's `forkFrom`. A second `--stage` open forks the first
conversation (its parent is that conversation, and the agent sees the first
chat's turns); `--from-original` forks the job session; `session list`
shows each conversation with its parent. A fork with no operator turn
records nothing; one over the bound records `transcript: omitted` and is
refused as a fork source; a capture after the run finished records nothing.
The turn extract of fixture transcripts (Claude Code and Codex) keeps the
operator messages verbatim and drops tool output, and its cut order holds
at the limit. `forkFrom` is refused across harnesses, together with
`continueFrom`, and for an omitted or wiped transcript, and admitted across
stages and dispatch keys. Pi sessions, non-agent executors, a ref whose
prefix disagrees with its record, a finished run, and a session whose job
(or a continuation or fork of it) still runs are refused. `--stage` picks
the stage's first-dispatched key, not a later checker. The opened session's
confinement matches its job's kind with the worktree read-only (a write
fails with `EROFS`), a masked file absent and no token in its environment.
A stub launcher prefix is applied to `session open` only, and a headless
job with the same config runs `claude.command` unchanged; the environment
override replaces the configured launcher; the launcher's state directories
are writable inside the confinement and the rest of the home is not; a
launcher whose probe fails (a stub that rejects `resume`, like `hapi
codex`) is refused before anything launches, and `doctor` warns; capture
through a stub launcher finds the fork by the id GraphLoom chose, and a
stub that drops `--session-id` records nothing. Fake `claude` and `codex`
binaries record their argv, environment and TTY and write scripted turns; a real-CLI check of `--fork-session`,
`--append-system-prompt` with `--resume`, `codex resume <thread> <prompt>`
on a copied rollout, and the non-interactive forks a job uses runs opt-in,
as the
[harness assumptions](design-supervisor-harnesses.md#11-unverified-cli-assumptions)
are checked.

### Implementation notes (wave 3c, session)

- **The opening note reaches Claude Code twice.** Checked against Claude Code
  2.1.300 (live, [harness assumptions](design-supervisor-harnesses.md#11-unverified-cli-assumptions)
  5, 7 and 8): `--resume <id> --fork-session --session-id <new>` works as
  specified, interactive and with `-p`, and `--append-system-prompt` is
  accepted on a resume but does **not** reach the model (asked for its note's
  marker word, the fork answered NONE). `session open` therefore passes the
  note as `--append-system-prompt` (it applies if a later Claude Code honors
  it) and also as the positional first prompt, so it becomes the first turn,
  as for Codex. Either way the note starts with `[GraphLoom opening note]`,
  which the turn extract and the "did the operator say anything" test skip.
- **Records.** `AgentSessionRecord` gains `harness` (from the session ref's
  prefix), `confinement` (the job's, copied at admission), `summary` (one line
  of the job's result, for the note), and for a conversation `origin:
  "operator"`, `parent` (the parent record's `operationId`), `startedAt`,
  `endedAt`, `transcript` (`sha256`, `bytes`, `omitted`) and `contextTokens`. A
  conversation's `operationId` is its record id (`conv-<hex>`) and its
  `dispatchKey` is `operator`, so a plugin's lookup of a job's session by
  dispatch key never meets one. `RunView.agentSessions` carries `harness`,
  `origin`, `parent` and `contextTokens`.
- **Capture only into a stopped run.** The capture takes the run lock and
  writes `state.json`; a controller that is running holds its own copy and
  would overwrite the write, so a run that is running (or owned by a live
  controller) records nothing and says so; the fork stays in the agent's own
  store. A run that finished records nothing either. A run stopped at `report
  ready` is the intended case.
- **Confinement.** The opened session runs through the runner's own
  `confineWorker` (bubblewrap, no `--new-session`): root read-only, the home
  an empty tmpfs with only the checkout, the agent, the launcher and its
  directory read-only, the agent's config dir or Codex home and the launcher's
  state directories writable, network on, the job's masks and read-only
  binds (binds that no longer exist are skipped), and the environment the
  harness's executor gives plus `passEnv`, with the runner config's GitHub
  token variable and the usual token names removed. A job that had no
  confinement of its own opens under the run's read-only scope without
  hiding the home; a docker confinement refuses. `~/.claude.json` lives in the
  hidden home, as for a job.
- **Codex.** `codex resume` gets `--sandbox danger-full-access` when its
  `resume --help` lists `--sandbox` (bubblewrap is the confinement). Not
  checked against a real Codex in this wave (assumptions 6 and 7 for Codex
  remain unverified); the stand-in tests cover the copied rollout.
- **Turn extract and context.** As designed; the extract is
  `[{ operator, answer?, operatorCut?, answerCut? }]`. `contextTokens` is
  computed for conversations (stored on the record); a job session's is not
  stored in this wave.
- **`session` is not dispatched** to the installed version that owns a run
  (the way `resume` is); it reads the run's state directly.
- **Not built:** `JobSpec.forkFrom` and the executor's fork (P4).

## 16. Preparing a task: `graphloom task new`

Status: implemented (pr-review P1 wave 3c); differences from the text are
under [Implementation notes](#implementation-notes-wave-3c-task-new).

Some graphs need a task that is tedious and error-prone to write by hand: a
ref fetched from a forge, a commit pinned by hash, a merge base, a request
that names them. `graphloom task new` prepares it. The plugin decides what
its arguments mean and returns a **task plan**: a short list of generic
steps, as data. The CLI validates the plan, executes it in the task
repository, and writes `task.yaml`. The CLI, the SDK and the controller never
learn what the arguments name (a pull request, an issue, a release); that
stays in the plugin, following the controller-plugin boundary.

```text
graphloom task new <graph> <args…> [--repo <dir>] [--profile <name|path>]
                   [--out <dir>] [--dry-run] [--force]
```

| Option | Meaning |
|---|---|
| `<graph>` | The graph id. The bundle is `plugins/<graph>/` in `--out`, the resolution `run` applies beside a task file ([§2](#2-task-and-operator-experience)), with the same path-traversal refusal |
| `<args…>` | Passed to the plugin verbatim. Words after `--` are never read as CLI flags. The CLI does not interpret them |
| `--repo <dir>` | The task repository (default `.`). Its top level is used, as intake does |
| `--profile <name\|path>` | The task's config. A value containing `/` or ending in `.json` is a path from the current directory; otherwise a name, looked up as `profiles/<name>.json` in `--out`, then in the bundle. Required when the manifest declares `taskConfig: "required"` |
| `--out <dir>` | The operator's workspace (default `.`): where the bundle is found and under which the task is written |
| `--dry-run` | Print the validated plan and the task it would write, with `${name}` references unresolved. No step runs and nothing is written; the CLI only reads the remotes and `HEAD` for the hook's input |
| `--force` | Replace an existing task file at the plan's path. Without it, an existing file is refused before any step runs |

**The hook.** The CLI loads the bundle in the plugin host, an isolated child
process as for every other callback, with the run's allowlisted plugin
environment ([§4](#4-public-interface-and-process-protocol)), never the CLI's
own, so no token reaches the hook, and calls `prepareTask`. A bundle
without it is refused: "graph `<id>` does not prepare tasks; write task.yaml
by hand". The input is data the CLI read, bounded like every protocol value:

```ts
interface PrepareTaskInput {
  args: string[];          // the words after <graph>, verbatim
  repo: {
    remotes: Array<{ name: string; url: string }>; // fetch URLs, as `git remote -v`
    head: string;          // HEAD's commit
  };
  profile?: unknown;       // the parsed JSON of --profile, unread by the CLI
  options: { dryRun: boolean };
}

type TaskPlanRefusal = { refused: string };     // usage or input error, printed as is

interface TaskPlan {
  summary: string;         // one line for the operator, at most 200 characters
  steps: TaskPlanStep[];   // at most 16, executed in order
}

type TaskPlanStep =
  | { kind: "fetch"; remote: string; refspec: string; intoRef: string }
  | { kind: "resolve"; name: string; revParse: string }
  | { kind: "resolve"; name: string; mergeBase: [string, string] }
  | { kind: "updateRef"; from: string; to: string }
  | { kind: "writeTask"; path: string; fields: Record<string, string> };
```

The hook reads no file, runs no process and has no network, as `advance`.
A thrown error, a timeout or a malformed reply is reported with the plugin's
message, and nothing runs.

**Validation.** `validateTaskPlan(plan, graphId)` in `@graphloom/sdk` checks
the reply's shape at run time and refuses the whole plan, naming the step
and the rule, before any step runs. No step kind runs a command; an unknown
`kind` or an extra property is refused.

- **Names.** A `resolve` binds `name` (`[A-Za-z][A-Za-z0-9]{0,31}`, unique in
  the plan). `${name}` may appear in `from`, `to`, `revParse`, the
  `mergeBase` operands and field values, only after the step that binds it.
  An unbound or malformed reference is refused; there is no other expansion.
  A bound value is always a full object id.
- **Refs.** `intoRef` and `to` must lie under `refs/graphloom/<graph>/`, the
  graph's own namespace, and pass `git check-ref-format`, after
  substitution. `refspec` is one source ref starting with `refs/` that passes
  `check-ref-format`, with no `:`, `+`, `*`, `^`, `~`, `@{` or `..`, so the
  plan cannot write outside its namespace or name a pattern. `revParse`, the
  two `mergeBase` operands and `from` are each a ref under the graph's
  namespace or a `${name}`.
- **Remotes.** `remote` is a remote configured in the repository whose fetch
  URL is `https://`, or an `https://` URL without user information. Other
  transports (`file`, `ssh`, `ext`, a local path) are refused.
- **Task.** Exactly one `writeTask`, the last step. `path` is relative, ends
  in `task.yaml`, and resolves under `--out` with no `..` segment; a
  directory on the way may not be a symlink that leaves `--out`. Field keys
  are task fields other than `graph`, `repo` and `config`, which the CLI
  writes itself. Values are strings of at most 4 KiB with no NUL. The
  composed task must parse with intake's own task parser (`parseTaskYaml`),
  so a field intake does not know is refused here, not at `run`.
- **Bounds.** At most 16 steps, 8 names and 64 KiB of plan JSON.

**Execution.** The CLI executes the steps in order with fixed argv, never a
shell, and prints one line per step with its result. Every git command runs
with `GIT_CONFIG_GLOBAL=/dev/null`, `GIT_CONFIG_NOSYSTEM=1`,
`GIT_TERMINAL_PROMPT=0` and `-c core.hooksPath=/dev/null`, so no hook
(`reference-transaction` included), user filter or credential helper runs,
and no repository code runs at all.

| Step | Command |
|---|---|
| `fetch` | `git -c core.hooksPath=/dev/null -c protocol.allow=never -c protocol.https.allow=always -c gc.auto=0 -c maintenance.auto=false fetch --no-tags --no-recurse-submodules --no-write-fetch-head -- <remote> +<refspec>:<intoRef>`. The ref is created or moved; nothing is checked out, and no branch, index or working tree changes |
| `resolve` | `git rev-parse --verify --end-of-options <ref>^{commit}`, or `git merge-base --all -- <a> <b>`, which must print exactly one commit. The full object id is bound to `name` |
| `updateRef` | `git update-ref --no-deref <to> <oid of from> <zero oid>`: create only. An existing `to` at the same commit is left as is; at another commit the step fails ("pinned ref moved") |
| `writeTask` | Writes `graph`, `repo` (relative from the task's directory), `config` (relative, when a profile is given), then the fields with `${name}` substituted, to a temporary sibling renamed into place. When the task's directory is not `--out`, a relative symlink `plugins/<graph>` beside it points at the bundle the CLI loaded, so `run` pins the same bundle; an existing one at another real path is refused without `--force` |

**Reading a private GitHub repository.** Credential helpers stay off, so a
fetch is anonymous unless the CLI authenticates it. When a `fetch` step's
URL (the configured remote's fetch URL as `git remote -v` prints it, or the
plan's literal URL) is exactly `https://github.com/<owner>/<repo>` (with an
optional `.git` or trailing `/`, no user information, port, query or
fragment), the CLI reads the runner config, and when its `github.tokenEnv`
names a set, non-empty variable (and `github.baseUrl` is unset or
`https://api.github.com`, so the token is github.com's), that fetch, and no
other git command, runs with one extra setting given through the
environment, never on the command line:

```
GIT_CONFIG_COUNT=1
GIT_CONFIG_KEY_0=http.<that URL>.extraheader
GIT_CONFIG_VALUE_0=AUTHORIZATION: basic <base64("x-access-token:" + token)>
```

This is the Basic form GitHub's Git endpoint accepts for classic and
fine-grained personal access tokens, OAuth tokens (`gh auth token`) and app
installation tokens. Git matches `http.<url>.*` against the URL it really
contacts, by scheme, host and port and then path prefix at a `/` boundary,
so the header reaches that repository's URLs alone: a remote a repository's
own `url.<base>.insteadOf` rewrites to another host does not carry it, and a
remote on any other host never gets it. The write token
(`github.writeTokenEnv`) is never used. The token is not printed (`--dry-run`
included), logged, written to the repository's config or the task, and git's
error output is scrubbed of it and of its encoded form. A public repository
needs no token and no runner config; the runner config is read only for a
plan that fetches from GitHub, and an unreadable one is refused before any
step runs. A GitHub fetch that fails as a private repository does without a
usable token (`Repository not found`, `Authentication failed`) says what to
do: name a variable in the runner config's `github.tokenEnv` and export the
token in it, export the variable it names, or, when a token was sent, check
that it can read the repository.

A failed step stops the plan: the line names the step and git's message, no
task is written, and refs already written stay in the graph's namespace,
where a repeated `task new` updates them. On success the CLI prints the
summary, the task's path, and the next command (`graphloom check <path>`).
Exit codes: 0 written (or printed, with `--dry-run`), 1 a step failed, 2 a
usage error, a refusal or an invalid plan.

**Graphs without a repository.** `task new` composes `repo:` from `--repo`, so
it refuses a bundle whose manifest declares `repository: "none"` before it asks
for a plan: `graph <id> works without a repository; write task.yaml by hand`
([section 2](#2-task-and-operator-experience)). The refusal is `task new`'s
only; `graphloom loop evaluate` reads the same bundle and accepts it.

**Adoption.** A graph implements the hook when its task needs such
preparation. The [PR review graphs](design-pr-review-graph.md#31-task),
`pr-intake-review` and `pr-review`, are the first. issue-fix may adopt it later (for example `graphloom task new
issue-fix owner/repo#N`); that is not part of this design. The
[`graphloom-run` skill](design-agent-skills.md#1-skills) uses `task new` for
a graph whose bundle implements it. That skill change lands with the
command, since the drift test requires every command and flag a skill names
to be in `graphloom --help`.

**Verification.**

- `validateTaskPlan` unit tests: a step of unknown kind (`{ kind: "run",
  argv }`) and an extra property are refused; `intoRef` and `to` outside
  `refs/graphloom/<graph>/` (another graph's namespace, `refs/heads/main`,
  a `..` segment, also after substitution) are refused; so are a refspec
  with `:`, `+` or `*`, an unbound or forward `${name}`, a duplicate name, a
  second or non-final `writeTask`, an absolute or escaping `path`, a
  `graph` or `repo` field, and a `file://`, `ssh://` or credentialed URL;
  each bound holds.
- Real-Git CLI tests in a temporary repository fetching from a local
  smart-HTTP fixture: a `fetch` runs no hook (a `reference-transaction` and a
  `post-checkout` hook in the repository that would write a marker file
  leave none) and ignores the global config (`HOME` pointing at a config
  with a hook path); the working tree, index and `HEAD` are unchanged after
  the plan; `resolve` binds the right ids and refuses a criss-cross history
  with two merge bases; `updateRef` creates, accepts the same value, and
  fails on a moved ref.
- A private repository on the local fixture, which serves only requests
  carrying `AUTHORIZATION: basic <x-access-token:token>` (the tests point
  the CLI's GitHub origin at it): with the runner config's read token set,
  the plan succeeds and every request carried the header; a stub `git` on
  `PATH` shows the token in no argv and the `GIT_CONFIG_*` entry, keyed to
  the remote's URL, on the two fetches alone; nothing printed (a dry run
  included) or written holds the token. Without a token, with the variable
  unset, and with a wrong token, the step fails with the matching advice and
  no token in the message. A remote outside GitHub's origin, and a GitHub URL
  the clone's `url.<base>.insteadOf` rewrites to the fixture, reach the
  server with no header. A public repository fetches with no runner config.
- `--dry-run` runs only the read-only input commands (a stub `git` on
  `PATH` records the argv), creates no ref and writes no file. An existing
  `task.yaml` is refused without `--force` before any step runs, and
  replaced with it. A failing step writes no task. The written task passes
  `graphloom check`, and `run` pins the bundle through the `plugins/<graph>`
  link.
- A bundle without `prepareTask`, a hook that throws, times out or returns
  a malformed plan, and a `{ refused }` reply each exit 2 with the message
  and run nothing.

### Implementation notes (wave 3c, task new)

- **Paths the task names from outside its directory are links.** Intake
  refuses `..` in `repo` and `config`, so a task written under `--out` that
  names a clone or a profile elsewhere cannot hold `repo: ../../clone`. The
  CLI instead puts a relative symbolic link beside the task (`repo`,
  `profile.json`, and `plugins/<graph>` as designed) and writes `repo: repo`
  and `config: profile.json`; a path already inside the task's directory is
  written as it is. A link already in place for the same target is left, any
  other file there is replaced only with `--force`, and every conflict is
  refused before a step runs.
- **Fields.** A plan may set only `request` and `base`; the composed task is
  parsed back by `parseTaskYaml` and must read as written (a request holding a
  quote, a backslash or a newline is written as a block scalar).
- **Remote check.** A `remote` that is a name must be configured in the
  repository with an `https://` fetch URL without user information; a URL
  must be the same. Every Git command also runs with `credential.helper=`,
  `core.sshCommand=/bin/false`, `core.fsmonitor=false` and the ambient
  `GIT_*` variables removed. The CLI asks Git itself (`check-ref-format`)
  after substitution as well.
- **`--dry-run`** reads the remotes and `HEAD` and prints the plan and the
  task with references unresolved; it writes no ref, link or file.
- Plugin arguments are every token that is not one of the CLI's five flags
  (`--repo`, `--profile`, `--out`, `--dry-run`, `--force`, each also as
  `--flag=value`), or follows `--`; so `--base main` and `--no-report` reach
  pr-review untouched.

## 17. Operator approvals and their inputs

A graph declares the decisions it asks the operator for, as data
(`GraphDefinition.approvals`); the operator answers with
`graphloom resume <run> --approve <id>` or `--decline <id> [--reason <text>]`,
which records an `operator-approval` evidence record under the run lock and
lifts a final stop that waited for it. The controller never reads what an
approval means; the graph's `advance` does
([pr-review §11](design-pr-review-graph.md#11-approvals): pr-review declared the
`review-layer` approval below until 0.21, and neither pr-review nor
pr-intake-review declares one now; the mechanism is
unchanged and these are its examples).

**Inputs.** An approval may declare named values the operator gives with it:

```ts
{ id: "review-layer", stageId: "review",
  inputs: [{ name: "areas", description: "…", pattern: "A[0-9]+(,A[0-9]+)*" }] }
```

```text
graphloom resume <run> --approve review-layer --input areas=A3,A17,A18
```

- `--input <name>=<value>` is repeated for each value and splits at the first
  `=`; a name given twice, or a value with no name, is refused by the CLI,
  and so is `--input` without `--approve`.
- `ApprovalInputDeclaration` has `name` (`[a-z][a-z0-9-]{0,31}`, unique in
  the approval; at most 8 inputs), an optional one-line `description`, an
  optional `pattern`, a regular expression (at most 500 characters) that the
  whole value must match (the controller anchors it), and an optional
  `required` flag (default false). `assertGraphDefinition` checks the shape,
  that the pattern compiles and that `required` is a boolean.
- Before anything changes, `approvalRefusal` refuses an approve that leaves
  out a `required` input (naming each missing one with its pattern and
  description), an input the approval does not declare (naming those it
  does), a value over `MAX_APPROVAL_INPUT_CHARS` (2,000) or with a control
  character, a value that does not match its pattern, and any input on a
  `--decline` (a decline needs none). A refused resume records nothing; a hub
  resume is refused the same way, by the hub at once when the run's last
  observation lists the approval as pending, else by the controller when the
  launch starts.
- The accepted values are recorded with the decision, as
  `inputs: { <name>: <value> }` in the `operator-approval` payload (absent when
  none were given). The record is run evidence like any other, so
  `RunView.evidence` shows it to the graph; the latest approve of an approval
  wins, so the operator corrects an input by approving again.
- `graphloom --help` names `--input`; the `graphloom-run` skill tells an agent to
  ask the user for the values.

**Showing a pending approval.** A stopped run's *pending approvals* are the
declared approvals its blocker names (`--approve <id>` or `--decline <id>`),
as their declarations say them (`pendingApprovals`): the blocker, the graph's
own text, only picks which declared ids are meant, and what each takes comes
from the declaration. `graphloom inspect` reports them as `pendingApprovals`;
the run's hub observation carries them (`HubObservation.approvals`), and `hub
inspect` (overview panel and `--format json`) and the hub's
`submission.blocked` event show each one's id, description and inputs (name,
pattern, description, required) with the commands that answer it, built from
the declaration (`approvalCommands`: `--input <name>=<pattern>` for a required
input, an optional one in brackets) rather than cut from the blocker's text.
The observation bounds the blocker at a line boundary (4 KiB, within the
hub's 8 KiB observation), and the hub keeps a copy of it bounded the same way
(3 KiB, `hubStopBlocker`), so a command on its own line is whole or absent,
never cut in the middle; `hub inspect` shows the run's whole blocker.

**What the controller does not check, by design.** It records an approval of a
declared id on any stopped run, whether or not the stop was waiting for that
approval (a retryable supervisor stop included), and an approve that gives only
some of the declared inputs when none of the missing ones is `required`. A stop
names no approval it waits for: which decision answers which stop, and what the
values mean, is the graph's reading of its evidence, a plugin notion the
controller does not learn. The graph decides on the record: it may act on it,
ignore it, or stop again saying why (issue-fix declares `finding` and `ruling`
required; its Arbitrate stops again when an approval it holds, recorded before
they were, gives no ruling, or names another finding than the one waiting).
Like any approval, the record lifts a final stop so the graph sees it (§8); the
latest approve wins.

**The command a blocker names.** A graph's blocker that asks for a decision
names the run's own resume command, `RunView.resumeCommand`, followed by
`--approve <id> …` or `--decline <id>`: `graphloom resume <runId>` for a run the
operator started, and the launcher's command for a run it manages. The
controller takes it, opaque, from the managed launch grant
(`ManagedRunGrant.resumeCommand`); the CLI sets it to
`graphloom hub resume <submission>` for a hub run, real or rehearsal, which
`graphloom resume` refuses. The controller's own reconcile blocker uses the same
command.

## 18. Run hub

The [run hub design](design-run-hub.md) extends local standalone execution with
a daemon that queues tasks, launches CLI child processes, observes their progress
and usage, and schedules bounded automatic continuation. Its central control is
an operator-set maximum number of concurrent runs, including startup and cleanup.
New runs and resumptions share that allowance. The controller retains ownership
of run state, acceptance, reconciliation, budgets and recovery authority.

This single-machine extension is implemented by `packages/hub` and the CLI.
It uses managed launch/ownership, crash-safe intake,
structured continuation eligibility, and verified process drainage before slots
can be reused. Standalone runs outside the hub keep their existing behavior.

New managed bindings record `initializationProtocol: 1`. After the first state
save, the controller durably writes `managed-execution-started.json` before
calling `onRunCreated`, creating a supervisor, or admitting graph execution.
Resume ensures the same marker before an upgrade or other execution mutation.
With verified drainage and matching intake provenance, an absent marker on a
new-protocol binding permits retrying failed initialization under the same run ID.
Missing state after the marker, or a legacy binding without this protocol, requires
operator reconciliation; absence of `state.json` alone never authorizes replay.

Managed remedy commands are inspected without writing intent during preflight.
Verified cleanup precedes upgrades, and the controller rechecks the launch grant
immediately before journaling the first durable remedy mutation. An approval,
cleanup, or upgrade refusal that applied nothing leaves the command ID retryable.
An applied receipt prevents duplicate remedies; an interrupted mutation keeps its
unsettled intent and requires reconciliation.

Stop intent preserves this order: explicit operator stop, planned service
interruption, then control-channel disconnect. A later disconnect retains the
planned interruption's command ID. Stop metadata is parsed once when read;
malformed or unreadable metadata still requests an explicit operator stop. Managed
quota yields recheck the persisted hold under the run lock before stopping.

The [monitoring panels](design-monitor-panels.md) render topology,
progress, usage and execution details independently in terminals and coding-agent
chats. Shared value contracts belong in the SDK; `packages/monitor`
module owns pure semantic panel projection and rendering. Terminal adapters use
character cells with ANSI or plain output; chat adapters use Markdown, with an
optional bounded KaTeX serializer for native static colors through HAPI's existing
math renderer. These share facts and identities, not identical geometry. Unknown
hosts use plain Markdown; complex graphs retain complete paginated adjacency and
charts retain numeric values, units and gaps when rich rendering is unavailable.
This route requires no HAPI change or screenshot, and does not promise interactive
or continuously updating chat messages. Future MCP Apps require host integration.

Live terminal input and on-demand chat formatting stay outside the controller
and scheduler.
Panels are read-only; rendering failure, viewer exit or watch disconnection cannot
change execution. The monitor consumes the [directed topology](design-graph-topology.md),
including cycles, live paths and supervisor-only nodes, from the owning runtime.
Legacy stage views remain a compatibility fallback.
Display code cannot introduce execution dependencies or parallel jobs. A full
dashboard is optional.

Managed execution is qualified with scripted runs and cgroup filesystem fixtures.
Real systemd/cgroup/container deployment and each HAPI rich message surface need
separate operational qualification; unknown chat surfaces use plain reports.

## 19. Questions a supervisor stop asks the operator

A run whose supervisor needs a decision only the operator can make (a design
choice the evidence cannot settle, a ruling no node can give: Arbitrate's
arbiter undecidable or capped, say) used to end with a final stop, and the
answer needed a new run that redid every accepted stage. Instead the stop asks
a question, and the run continues from where it stopped once the operator
answers. The mechanism sits beside the approvals of §17 and reuses their
path (a remedy of `resume`, recorded as evidence under the run lock, lifting a
final stop). A graph declares the decisions it can name in advance as approvals
(an id, typed inputs, a validator); a question is free text, asked by the
supervisor, which owns exceptional recovery, or by the graph itself when its
stop needs a decision no approval names (a planner that cannot go on without a
maintainer's choice between designs). Either way the answer goes to the
supervisor. The controller checks ids and bounds and never reads what a question
or an answer means.

**Asking.** A supervisor `stop` in recovery, or a graph's `stop`, may carry
`question: { id, text }` (`StopSpec.question`): `id` matches
`[a-z][a-z0-9-]{0,31}` and is not a declared approval's id (so `--decline <id>`
names one of them only); `text` is a self-contained question of at most
`MAX_QUESTION_CHARS` (2,000) characters (a graph whose question is longer asks a
part of it, cut at a sentence and saying so, and keeps the whole in its blocker,
which §8 never cuts silently). The stop's cited evidence is the evidence the
question rests on. Admission refuses, in-turn, a question whose id is an
approval's and one on a `complete` stop. (Before graphs could ask, a graph's
stop with a question stopped the run as a plugin defect, `a stop's question is
the supervisor's`; such a run still classifies so.) The "required before stop" offers of
[topology §5.6](design-graph-topology.md#56-offers-when-a-node-may-be-entered-and-an-entry-required-before-a-stop)
apply to it like any stop: while Arbitrate can be entered, the question goes
to the arbiter first. The supervisor is told to ask only when no other remedy
remains (the stop tool's `question` field, or a prompt line for a supervisor
that replies in text).

**The stop.** The controller records the question in the stop's class
(`stopClass.question`: id, text, when, the asking episode and the run's
resume command, opaque; `stopClass.by` says whether the graph or the
supervisor asked), classifies the stop `supervisor stop (waiting for an
operator answer to <id>)` (or the graph's) with `stopRetryable: false`, and
appends to the blocker (itself kept within 800 characters, the rest recorded as
§8 says) the lines `Waiting for the operator's answer to question <id>: <text>`,
`Answer: <resume command> --answer <id> --text "<answer>"` and `or decline:
<resume command> --decline <id> --reason "<why>"`, the text cut at a sentence
within 400 characters and marked when longer, so every view that shows the
blocker (`hub inspect`, `hub list`, launch logs) shows how to answer. The run
report and `inspect` carry `openQuestion` (id, text, stop reason, evidence
refs, asking episode, `askedBy: "graph"` for a graph's question,
`answerCommand`, `declineCommand`); `progressSummary` and `graphloom watch`
report it with both commands before the blocker; the hub sees the operator
cause `question`.

A plain resume holds such a stop like any final stop (§8); a change that lifts
a final stop (a plugin update, a raised budget, an approval) lifts it too, and
the graph then runs as after any final stop, the question set aside. Only an
answer sends the run to the supervisor: the one that asked, or, for a graph's
question, a supervisor episode that carries the answer back into the run (a run
with no supervisor records the answer and stops `no supervisor configured`).

**Answering.** `graphloom resume <run> --answer <id> --text "<answer>"` (and
`graphloom hub resume <submission> --answer <id> --text …`, carried to the
launch as the `answer` and `text` remedy) is refused before anything changes
when the run is not stopped on a question, when `<id>` is not the open
question's (the refusal names the open one), or when the text is empty, over
`MAX_ANSWER_CHARS` (2,000) or holds a control character other than a line
break or tab; the CLI also refuses `--text` without `--answer`, `--answer`
with `--approve`, `--decline`, `--input` or `--reason`, and `--answer` on a
rehearsal. An accepted answer counts as a change since the stop
(`the operator answered question <id>`), so the resume runs. It does what any
resume does (rechecks the worktree and pins, reconciles journals, keeps
budgets, receipts, the worktree and the case file), except that the run does
not return to its graph: at the new generation the controller

1. records `operator-answer` evidence: question id and text, the answer, the
   stop reason and its evidence refs, the asking episode, the operator (login
   name), time and generation;
2. adds the answer to the case file (`caseFile.answers`, the newest 8; an
   answer never goes stale, being the operator's decision, not a finding about
   one candidate);
3. opens a recovery episode with trigger `operator_answer`, whose message
   holds the question and the answer and whose evidence refs start with the
   answer's record; the asking episode's offers carry over, as the answer
   continues its handover.

The supervisor's prompt for that episode names the trigger's guidance (act on
the answer to make the graph advance from the existing state and receipts, for
example reenter the stage whose work it settles with an instruction that
carries the answer, then return; return when the graph can act on it itself, as it can
on an answer asking for something the graph checks or produces; do not ask
again) and lists the answer in the case file. Nothing accepted is run again unless the supervisor reenters it.
When the resume's own preflight stops the run first (a worktree or pin
mismatch, a reconciliation), nothing is recorded and the question is kept
(`pendingQuestion`, shown as `openQuestion`), so the operator fixes that and
answers again; it goes once the run runs. A check after the answer was
recorded (the executor catalog, the plugin's describe) that stops the run
leaves the `operator_answer` episode in place: the next resume continues it
rather than returning to the graph, until the supervisor has acted in it. A
hub resume's answer is journaled under its command id like any remedy, so a
retried command does not record it twice.

**Declining.** `resume <run> --decline <id> [--reason <text>]` names the open
question when the graph declares no approval of that id. It records an
`operator-answer` evidence record with `decision: "decline"`, marks the
question declined, and leaves the run stopped on the same stop, now an
ordinary final one waiting for nothing; the blocker says the operator declined
it. Nothing runs. A later resume holds it until a change, as §8 says.

**A plugin's mapping.** What an answer means for a graph stays in the
plugin. The answer is run evidence (`RunView.evidence`), so a graph may read an
`operator-answer` record the way it reads an approval, and the view lists the
case file's answers as `RunView.operatorAnswers` (question id, question,
answer, time, operator; the newest 8, oldest first, absent before the first) so
a graph can hold what it produces and checks to them; GraphLoom maps nothing.
Issue-fix keeps its own operator path for a design point inside Arbitrate (its
`design-ruling` approval, [issue-fix](design-issue-fix-graph.md#the-operator)):
a ruling is a graph decision with declared inputs and a validator, which a free
answer to the supervisor is not. Its planner or implementer that returns
`blocked` stops `needs maintainer decision` with its draft question whole as the
blocker and asks it as question `maintainer-decision`, so the operator answers
with `--answer maintainer-decision --text "…"` instead of starting a new run.
Since issue-fix 0.36.0 it also reads the answer itself: later planner and
implementer assignments quote it verbatim as binding, and a blocked record that
asks it again goes back to the agent rather than to the operator
([issue-fix](design-issue-fix-graph.md#a-maintainers-answer-binds-the-run-0360)).

**Older runs.** A final supervisor stop recorded without a question (by any
earlier GraphLoom, for example issue-fix 0.20's "Blocked on a user design
ruling") is answerable as question `stop` (`supervisor-stop` when the graph
declares an approval `stop`), whose text is the stop's blocker:
`graphloom resume <run> --answer stop --text "<answer>"`. No `--update-plugin`
is needed, since the question is the supervisor's, not the plugin's; the run
must load in this release (a state-format change needs `--upgrade` first, §8)
and its supervisor binding must restore. `inspect` shows it as `openQuestion`
with `implicit: true`, and the hub's overview appends the two commands to the
blocker. A graph's own final stop, a controller stop, and a stop recorded
before stop classes existed have no question: they are resumed as §8 says, and
a decision the graph declared is given with `--approve` (§17).

## 20. Run-end teardown

Status: implemented with issue-fix 0.25.0.

A graph's jobs may create resources outside the worktree and the state
directory that outlive the job by design: a kind cluster an end-to-end check keeps
between review rounds ([issue-fix](design-issue-fix-graph.md#keeping-a-final-checks-resources-across-rounds-0250)).
Nothing else removes them: a job's processes end with it (§3), but Docker
containers are outside the job's cgroup and its marker sweep, and the runner's
container cleanup covers only containers it labelled `graphloom.run`. A graph
therefore declares how its resources go, as data, and GraphLoom runs that when the
run ends, without knowing what it does.

**Declaration.** `EnvironmentDeclaration.teardown`: at most 4 commands
(`MAX_TEARDOWN_COMMANDS`), each `{ id, argv, timeoutMs? }` as a check is, with
ids unique across the whole declaration; no `inputs` or `outputs`; `timeoutMs`
defaults to 10 minutes and is at most 30. They do not count toward the 16 commands
of the checks and preparation (§14), which run as one job of their own. The
declaration is part of the definition, so it is pinned at intake with the rest of
the environment.

**When the run ends.** Teardown is owed once the run ends:

1. it succeeded;
2. it stopped with a final stop (§8) other than an operator stop, which a resume
   lifts;
3. its hub submission was canceled (a canceled submission is never resumed);
4. it is deleted (`graphloom delete`) or its files are purged (`hub purge`).

A retryable stop and an operator stop are not an end: the run may resume, and
until then its resources stay, also for the supervisor or the operator to read
what a failed check left. In cases 1 and 2 the controller runs the teardown at the
end of its loop, before it gives up ownership; a hub launch's controller leaves it
to the hub instead, because the hub's watchdog stops a launch whose run is final
while its controller has not exited (`ownerExitGraceMs`, two minutes by default),
and a teardown may take longer. The hub, once a launch has drained, runs it through
the run's pinned GraphLoom (`__hub-teardown`, outside the launch), as it reconciles
a run: for every settled launch it asks whether the run's own state says it ended
(cases 1 and 2), and for case 3 once the submission is canceled. In case 4 the
delete runs it after its checks and before it removes anything.

**How.** One job of the built-in command executor through the runner, as the
environment checks run: in the run's worktree (the state directory when the
worktree is gone), purpose `diagnostic`, every command run even after one fails.
Each command sees `GRAPHLOOM_RUN_ID` (the run's id), `GRAPHLOOM_TEARDOWN_TRIGGER`
(`succeeded`, `final-stop`, `canceled` or `deleted`), `$GRAPHLOOM_PLUGIN_ROOT` and
`$GRAPHLOOM_BASE_COMMIT` (§14), and a `PATH` with the run's pinned toolchains
first, so a teardown that a hub or a delete runs finds the same `kind` the job
used. A rehearsal's run ends through its own runner: in quick mode the command
stand-in answers the teardown, and with `--commands run`, whose real commands may
have created what it removes, it runs for real; a hub rehearsal's teardown, which
the hub runs after the launch, uses the runner kept in its rehearsal root, as its
reconciliation does. A delete or a purge never runs the teardown of a rehearsal's
run (`rehearsal-` id) on the operator's runner.

**Record.** The outcome is recorded in the run's state as `teardown`: the
generation, the trigger, when, `ok` or `failed`, and each command's exit and the
tail of its error output. `graphloom inspect` shows it, and `teardownOwed` while
one is owed. Teardown is owed when the definition declares one and no `ok` record
exists for the run's current generation: a resume starts a new generation, so a
run that is resumed after a final stop and ends again owes it again.

**Idempotent, at least once.** A teardown may run on a run that never created
anything, and may run more than once for the same end: a controller that crashes
after running it and before recording it, a hub restarted while it ran, and a
failed teardown are all retried by the next trigger (the hub's call after the next
settled launch or a cancel, then the delete or purge). Its
commands must therefore succeed when there is nothing to remove (`kind delete
cluster` of a cluster that does not exist does).

**Failure.** A failed teardown never changes how the run ended; it is recorded and
owed again. A delete or purge refuses while the teardown it ran fails, naming the
command and its error, unless it is forced: it does not drop the record of a
resource it could not remove. A delete with no runner to run it (no runner
config) refuses likewise unless forced.

## 21. Refreshing a run's base

A run starts from a base commit (`IntakePin.pinnedHead`, and `base` for where it
came from: the remote's default branch fetched at intake, the clone's `HEAD`, or a
task's `base:`; [run hub §3.5](design-run-hub.md#35-where-a-run-starts-the-remotes-default-branch)).
A run takes hours, and parallel runs and maintainers merge to the same branch
meanwhile, so the change a run delivers often needs to sit on a newer head, and only
running the checks there finds a clash with no text conflict (two changes that each
add a function of the same name). A graph may therefore ask the controller to
refresh the run's base. The primitive is generic: it says where the base's source
stands and moves the run onto it; what a graph does with that (issue-fix's
Integrate node; pr-maintain, which fetches a pull request's head branch and its base
branch by name and moves the run onto the base's head, [design](design-pr-maintain.md#4-how-a-task-names-a-pull-request))
stays in the plugin.

**The action.** `refresh_base` is a graph action (`GraphAction`,
`{ type: "refresh_base", refreshBase: RefreshBaseSpec }`, `refreshBase(...)` in
`@graphloom/sdk`), not a job: `{ stageId, branch?, ref?, rebase? }`. `stageId` names a
live-path node, or one a forward move reaches, as a dispatch does (§4); the
supervisor's proposals never name it (its admission refuses the type, and in
recovery the controller refuses it), since moving the base belongs to the graph's
normal routing. The wire check refuses unknown fields, a `branch` that is not a
plain branch name (no leading `-`, no `..`), a `ref` that is not a ref name under
`refs/` (no `..`, `//`, trailing `/` or `.lock`), a `branch` together with a `ref`, a
`ref` together with `rebase: true`, and a non-boolean `rebase`.

**Where the source stands** (`readBaseHead`, `packages/controller/src/run-base.ts`).
In the controller's own process, never in a confined job, with the same git setup
as the intake fetch (hooks, fsmonitor, gc, maintenance and submodule fetching off,
no prompt, 120 s, the location variables removed, the operator's own git
configuration and credentials):

| The run's base | What a refresh reads |
|---|---|
| `remote` (a hub submission, a loop start) | fetches `refs/heads/<branch>` of the recorded remote into `refs/remotes/<remote>/<branch>` again and takes its commit |
| `local` (`graphloom run`), or a run saved before bases were recorded | the clone's checked-out `HEAD`; no network |
| `task` (a task's `base:`) | the pinned commit: it does not move, and the record says so in `note` |
| any, with `branch` named | that branch of the base's remote (else the clone's default remote) |
| any, with `ref` named | that `refs/...` name of the base's remote (else the clone's default remote), fetched into the controller-owned `refs/graphloom/fetched/<remote>/<ref without refs/>`; read only, so never with `rebase`. The core attaches no meaning to the ref (a forge serves a pull request's head, fork or not, as `refs/pull/<N>/head`), and the record carries `ref` instead of `branch` |

The fetch adds objects and moves that one remote-tracking ref; it never touches the
operator clone's working tree, index or branches, and pushes nothing. A fetch that
fails is not a stop: the record carries git's words in `error`, `moved: false`,
and the graph decides (issue-fix stops retryable).

**The move** (`rebase: true` and the head differs from the run's base;
`packages/controller/src/run-base-move.ts`). The run's own branch and worktree
move, nothing of the operator's:

1. the worktree's whole state (tracked and untracked files git does not ignore)
   is written as a tree in a private index and committed as an object on the old
   base (never on a branch);
2. `git merge-tree --write-tree --merge-base=<old base> <head> <that commit>`
   merges it three-way; a file it cannot carry over keeps both sides between
   conflict markers in the merged tree and is listed;
3. the move is journaled in the run's state (`pendingBaseMove`: from, to, the
   branch's old tip, the old and merged trees, the record), and saved;
4. the run's branch `graphloom/<run>` is moved from its old tip to the head
   (`update-ref` with the old value, so a branch something else moved is refused),
   the worktree's index is reset to the old tree and then to the merged one with
   `read-tree --reset -u` (under umask 022, §9), which writes what changed and
   removes what the merge dropped, and the index is reset to the new base, so the
   change stays uncommitted exactly as before; ignored files (dependencies, build
   output) are left alone;
5. `runBase` records the new base commit and the move (from, to, source, remote
   and branch, when fetched and moved, the generation, how many files conflicted,
   the refresh record), and the journal is cleared.

A crash between 3 and 5 is finished on resume before anything reads the worktree:
the steps are idempotent from the journal, and a branch at neither the old tip nor
the head stops the run `base move unfinished` for the operator to reconcile.

**The record.** Every refresh, moved or not, leaves one `run-base-refresh-v1`
evidence record (`BaseRefreshRecord`): `source`, `remote`, `branch`, `head`
(where the source stands), `previous` and `base` (the run's base before and
after), `rebase`, `moved`, `behind` (`head` is not the base), `fastForward`, the
incoming commits (newest first, at most 50, with `incomingTotal`), the conflicts
(at most 32, each with both sides as diffs from the old base: `ours`, the run's
change, and `theirs`, what the new base changed; `conflictTotal`), `fetchedAt`,
`note`, `error`. It is stamped with the candidate as it stands after the refresh.

**What moves with the base.** Once `runBase` is set, everything measured from "the
base" uses it: the candidate change (`git diff <base>` plus untracked files), every
checkout (a `candidate` checkout is the new base plus the change, a `base` checkout
the new base plus the listed paths, and the checkout record's `base` names it), the
pinned-file checks, `$GRAPHLOOM_BASE_COMMIT` for environment and teardown commands,
the supervisor's `diff_candidate`, and a delete's "commits beyond the base" check.
`intake.pinnedHead` keeps the commit pinned at intake. The candidate's identity
names the base once it has moved (`candidateChange`'s digest includes the base
commit), so the same bytes on another base are another candidate: every receipt
bound to the candidate before the move is invalidated by identity (§5) and earned
again on the integrated change, which is how a clash that only the checks find is
found. A run whose base never moved keeps the digest it always had.

**Shown.** `graphloom inspect` reports `runBase` (the current commit and every
move) beside `base` (as pinned at intake), and `pendingBaseMove` while a move is
unfinished; a run's monitor frame carries `integratedBase`, which `graphloom watch`
and `hub inspect` print as `Integrated onto: 9ab1c2d3e4f5 (origin/main, fetched …;
moved 1 time from 3f1c9e2a7b10)` under the hub's `Base:` line (the base the
submission was captured with). The run's managed observation carries the current
base commit as `runBase` once it moved, so the hub's success event logs the run's
branch from there (`git log <runBase>..graphloom/<run>`): only the run's own commits,
not the commits the move brought.

## 22. How long a run's scratch directory lives

A run's scratch directory (`<stateDir>/scratch`, §3) holds its jobs' temporary files
and caches: `TMPDIR`, the redirected caches of a confined job, and the `@scratch/<dir>`
mounts of a docker job. A graph may put a build cache there so that the later jobs of
the run start warm, and such a cache is most of what a finished run weighs: on one hub
40 of the 53 GiB of run files were the build caches of 66 runs, which nothing would
read again.

**The rule.** Scratch is removed when the run **succeeded**, and only then. It is no
place for evidence: what a run must keep goes to its artifacts, its evidence or its
worktree, none of which this touches. A succeeded run is never resumed, so nothing of
the run can miss it. Every other run keeps its scratch until it is deleted or purged: a
stopped run may be resumed, and a failed or canceled one is there to be read. Nothing
depends on scratch being there either, since the runner makes each directory a job names
before the job starts; a run without it only builds again.

The rule is the controller's and knows no graph, tool or cache by name
(`packages/controller/src/scratch.ts`), so a graph needs no clean-up step of its own.

**When.** After the run-end teardown (§20), whose commands may need what the jobs left
there; while a teardown is still owed, scratch stays. In a standalone run the
controller removes it at the end of its loop, before it gives up ownership. For a hub
launch the hub does it through the run's pinned GraphLoom (`__hub-teardown`), once the
launch has drained, outside the launch: a large tree takes time to remove, and the hub's
watchdog stops a launch whose run is final while its controller has not exited.

**How.** Directories a job made read-only are made writable first; a symbolic link in it
is removed, never followed. In a standalone run its own controller does this while it
still owns the run; the hub, and a `resume` that finds the run already succeeded, take the
run's lock and leave a run that a live controller owns alone. A removal that fails, or that a crash or a hub restart
interrupts, changes nothing about how the run ended: what is left goes with the delete or
the purge, which names what it cannot remove. A run that an older GraphLoom started keeps
its scratch until then too, since its own version ends it.
