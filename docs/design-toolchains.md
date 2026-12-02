# Per-run toolchains

A run hub is one service with one environment, so every run it starts used to see
the same `PATH`: one Go, one Node. Repositories disagree. One pins Go through its
`go.mod` and `GOTOOLCHAIN=auto` and a Node 24.6; a second repository needs exactly
Go 1.27.4 (its `go.mod` says only `go 1.27`, so `auto` would pick 1.27.0) and Node
24.22.3 with pnpm through Corepack; a third needs kind, Helm and kubectl at exact
versions for its end-to-end tests. A task, or the graph for the task config it is
given (an issue-fix profile), names the toolchains its run needs, and every process
of that run gets them first on `PATH`, under `graphloom run` and under the hub
alike, while the hub's own environment stays as it is.

This design extends [the core design](design-typescript-core.md) (the task file,
§2; confinement, §3; pins and transitions, §8) and [the run hub](design-run-hub.md)
(the service environment, §9.1; submit preflight, §3.3).

## 1. Authority: the operator's toolchains config

Which directories may go on a run's `PATH` is the operator's decision. The task and
the plugin name a toolchain and an exact version, never a path. The operator maps
each version to the directory it is installed in, in
`~/.config/graphloom/toolchains.json` (or the file `GRAPHLOOM_TOOLCHAINS_CONFIG`
names):

```json
{
  "go":      { "1.26.9": "~/go1.26.9", "1.27.4": "~/go1.27.4" },
  "helm":    { "4.1.1": "~/helm-4.1.1" },
  "java":    { "25.0.4": "~/graalvm-jdk-25" },
  "kind":    { "0.31.0": "~/kind-0.31.0" },
  "kubectl": { "1.35.0": "~/kubectl-1.35.0" },
  "node":    { "24.6.0": "~/.nvm/versions/node/v24.6.0", "24.22.3": "~/.nvm/versions/node/v24.22.3" }
}
```

Directories are absolute or `~/`, and each holds its binary at `bin/<name>`
(`~/kind-0.31.0/bin/kind`; a tool released as a single file is placed there). A
version is an exact one (`1.27.4`, not `1.27` or `>=1.27`), written for every kind
as bare numbers without the `v` some tools print (`0.31.0`, `4.1.1`, `1.35.0`, as
Node's `24.22.3` is written though `node --version` prints `v24.22.3`); a version
with a leading `v` never resolves, and is refused saying so. Only kinds GraphLoom
knows how to compose and verify are accepted, an explicit list: `go`, `helm`,
`java`, `kind`, `kubectl` and `node`. A generic form (any name, a version command
from the config) was not chosen: the config would then name commands to run, and
each kind's version output needs its own exact parse (§3), which a list of six
keeps reviewed. There is no discovery of conventional install directories: what a
run may put first on its `PATH` stays an explicit grant.

The file is separate from the runner config on purpose. A hub submission pins the
runner config's digest, so editing it makes every unfinished hub run unresumable
(`pinned runtime configuration changed`). Adding a toolchain for a new repository
must not do that to the runs of another; each run pins what it resolved instead
(§3), so an unrelated edit of the toolchains file changes nothing for it.

## 2. Declaration: the task file and the graph

A run's toolchains are declared in two places, each as `name: version` with exact
versions and never a path: the operator's task file, and the graph's definition for
the task config it is given. The task file names them in a block:

```yaml
graph: issue-fix
repo: ./repo
config: profile.json
toolchains:
  go: 1.27.4
  java: 25.0.4
  node: 24.22.3
request: |
  ...
```

The controller's task parser accepts `toolchains:` as a block of `name: version`
lines and reads no meaning into either. A flow map (`toolchains: {go: 1.27.4}`),
an empty block, a name given twice or anything but an exact version is refused.

A graph declares them as data in its definition: `GraphDefinition.toolchains`, a
map of name to exact version that `describe(config)` returns, as it returns
`defaultBudgets`. The SDK checks its shape only (the task file's name and version
rules, at most 8). A task config links a graph to one repository (an issue-fix
profile names the project it fixes), so the versions that repository needs belong
in it, and the issue-fix profile has a `toolchains` section the graph returns as its
own:

```json
"toolchains": { "go": "1.27.4", "node": "24.22.3", "java": "25.0.4", "kind": "0.31.0", "helm": "4.1.1", "kubectl": "1.35.0" }
```

The run's toolchains are the graph's with the task's block over them, name by
name: for a name both declare, the task's version wins (an operator trying a newer
Go on one task does not edit the profile), and the graph's other names still come
with it. Nothing else is merged and nothing is refused for differing. The CLI
describes the bundle with the task's config before the run starts, in its isolated
child host with the environment the run's own plugin host gets (no credential), as
`check`, `doctor --task` and the hub's preflight describe it anyway, and resolves the
merged set; the
controller, after its own `describe`, checks that the pins it was given are exactly
that set and records them. The graph's declaration is read at intake only, like
`defaultBudgets`: a resume keeps the run's pins, and a plugin update or repair does
not move them (`resume --toolchain` does).

Declaring is not providing. The operator's authority is unchanged: a version from
a profile resolves only through the operator's toolchains config, exactly as one
from a task does, and one the config does not map refuses the run at `check` with
the mapped versions listed (§3). The graph names no directory and runs nothing to
find its versions: they are static values in its task config. A graph that read
versions from the repository (a pins file, `.nvmrc`) would need a command to run
before the run's environment exists; that remains out. The controller and the CLI
read the declaration as opaque names and versions; which repository needs what is
the plugin's knowledge, carried in its config. A plugin keeps verifying what it
needs with its `environment.checks` (`go version`, `java -version`, `node
--version`), which run on the pinned toolchains.

## 3. Resolution and pin

Before a run starts, the CLI resolves each declared toolchain against the config
and checks that the directory holds that exact version, with the tool's own version
command, which reaches no network, cluster or download:

| Kind | Command | Must report, for `<version>` |
|---|---|---|
| `go` | `<dir>/bin/go version` (with `GOTOOLCHAIN=local`, so it cannot switch or download) | `go version go<version>` then a space or the end |
| `java` | `<dir>/bin/java -version` (with `JAVA_HOME=<dir>`) | on stderr, the quoted version of `openjdk version "25.0.4" 2026-...` or `java version "25.0.4" ...` exactly, so `25.0.4` matches neither `25.0.4.1` nor `25` |
| `node` | `<dir>/bin/node --version` | `v<version>` exactly |
| `kind` | `<dir>/bin/kind version` | `kind v<version>` then a space or the end (`kind v0.31.0 go1.25.5 linux/amd64`; not `v0.31.0-alpha`) |
| `helm` | `<dir>/bin/helm version --template {{.Version}}` | `v<version>` exactly (`v4.1.1`; not `v4.1.10`) |
| `kubectl` | `<dir>/bin/kubectl version --client -o json` | stdout parses as JSON whose `clientVersion.gitVersion` is `v<version>` exactly (the client only; no kubeconfig or server is read) |

A version the config does not map refuses the run with the versions it does map:

```text
go 1.27.0 is not in the toolchains config ~/.config/graphloom/toolchains.json (go: 1.26.9, 1.27.4)
```

The refusal is an intake error, so a hub blocks the submission at once with the
reason instead of retrying it.

The resolved `{ name, version, dir }` triples go to the controller with the run
request. The controller checks they are exactly the run's declared toolchains (the
graph's with the task's over them, §2) at their versions and records them as the
run's `toolchains`; `inspect` shows them.

On resume, the CLI resolves the pinned versions against the config as it is now.
The controller compares: the same directories, the run continues; a version whose
directory moved, or that no longer resolves (unconfigured, gone, reporting another
version), stops the run as `toolchain pin mismatch` (retryable, rechecked on
resume; a hub reports it as pin drift) with a blocker naming the difference and
the remedy. The operator moves a run explicitly; a move that does not resolve is
refused and leaves the run as it is:

```sh
graphloom resume <run> --toolchain go=1.27.5        # standalone
graphloom hub resume <submission> --toolchain go=1.27.5
```

Each `--toolchain` replaces that toolchain's version (re-resolving it; the same
version re-pins a moved directory) and authorizes only the toolchains it names:
another toolchain's drift still stops the run. The move is recorded in
`toolchainTransitions` (from, to, generation, time). Like an executor update, it
lifts a final stop: the run runs again. An automatic hub continuation never moves
toolchains.

## 4. Composition

The CLI puts the pins into the environment of the `graphloom run`/`resume` process
before it builds its runner, so everything the run starts inherits them:

- `PATH` starts with each toolchain's `bin` (in name order), with any earlier
  occurrence of those directories removed;
- a Go pin sets `GOROOT` to its directory and `GOTOOLCHAIN=local`: the pinned Go is
  used even where `go.mod` asks for a newer one, which then fails visibly instead of
  downloading another;
- a Java pin sets `JAVA_HOME` to its directory, so build tools (Gradle, Maven) that
  read it use the pinned JDK, not the one the hub's environment names;
- a Node pin sets `COREPACK_ENABLE_DOWNLOAD_PROMPT=0`, so Corepack fetches the
  package manager a repository pins without stopping to ask. The pnpm shim is in a
  Node's `bin` once the operator ran `corepack enable` with that Node; a confined
  job's Corepack cache is the run's own (`XDG_CACHE_HOME` is redirected);
- a kind, Helm or kubectl pin sets nothing but its place on `PATH`: their
  configuration (a kubeconfig, Helm's repositories and cache) stays what the run's
  environment and confinement give them.

That covers command jobs and environment checks (the command executor inherits the
process environment), coding-agent sessions and the supervisor (the harnesses keep
`PATH`, `GOROOT`, `GOTOOLCHAIN`, `JAVA_HOME` and `COREPACK_ENABLE_DOWNLOAD_PROMPT` in their
minimal environment), and the supervisor's own commands. `graphloom session open`
reads the run's pins and gives the opened agent the same environment. `check` and
`doctor --task` run a task's environment checks on the toolchains that resolve, and
a rehearsal applies them without pinning, again when a kept one continues (a
stubbed-commands rehearsal only notes one that does not resolve). Docker-confined
command jobs run in their image and are not affected.

Each run is its own process, under a hub as well, so two runs on different
toolchains never share an environment, and the hub's own `PATH` (a drop-in pinned
for one repository, say) stays the default for runs that declare none.

## 5. Confinement

A bwrap confinement mounts the whole filesystem read-only, so a toolchain is
visible but cannot be written. A job's own sandbox hides the home directory; the
runner is given the run's toolchain directories and gives each back read-only, as
it does the executor's modules, and nothing else of the home. A toolchain under
`/tmp` keeps `/tmp` shared instead of private, so it stays visible. No writable
path is added, and no variable but the five above; a secret is never part of a pin.

## 6. Hub and operator surfaces

- `graphloom check` reports a toolchain that does not resolve as a problem, a
  graph's declared one as well as a task's.
- `graphloom doctor --task` adds one `toolchain <name>` check per declared toolchain (pass:
  directory and what the binary reported; fail: why, with the configured versions).
  The hub's `hub doctor --task` and the submit preflight run the same doctor in the
  hub's environment, so a submission whose toolchain does not resolve is refused
  before it is queued; a rehearsal needs it only with `--commands run`. The
  preflight's cached pass is keyed on the toolchains file too.
- `hub service --capture-env` captures `GRAPHLOOM_TOOLCHAINS_CONFIG` like the other
  GraphLoom settings.

## 7. Verification

Behavior tests use fake `go`, `java`, `node`, `kind`, `helm` and `kubectl` scripts
in temporary directories that answer only the exact version command (the fake
`java` prints its version to stderr, the fake `helm` with no newline, the fake
`kubectl` its client JSON, as the real ones do): resolution and refusal of unknown
or mismatched versions, a longer version that starts with the pinned one, a leading
`v` and kubectl output that is not JSON; toolchains a graph declares from its task
config reaching `check`, `doctor --task` (the hub's preflight), the run's pin and
its processes, with the task's block winning per name and an unmapped one refused
naming the mapped versions; the composed `PATH`,
`GOROOT`, `GOTOOLCHAIN`, `JAVA_HOME` and Corepack variable seen by an environment check and by a
coding-agent session; a toolchain under a hidden home visible read-only to a
bwrap-sandboxed command only when the runner was given it; the pin at intake, the
`toolchain pin mismatch` on resume and a `--toolchain` transition; `check` and
`doctor --task`; and two hub submissions on different toolchains whose checks run
at the same time.

## 8. Loops

A [loop](design-loop.md) declares its toolchains in its definition's `task` block
(`"toolchains": { "go": "1.27.4", "java": "25.0.4", "node": "24.22.3" }`, a map of name to exact
version, validated with the task file's name and version rules), and every task
the loop composes carries them as the `toolchains:` block of section 2, written
through `composeLoopTask` only, so a candidate's text can never write or alter it.
A loop's profile is the task config of every run it composes, so the toolchains the
graph declares for it (§2) come with each run at its intake, under the loop's own:
the loop's version wins for a name both declare.

The hub process resolves the declared toolchains against the operator's config
(section 3, read from the hub service's environment: its `HOME` and
`GRAPHLOOM_TOOLCHAINS_CONFIG`, which `environment.conf` can carry, not the shell's;
the runs it launches inherit the same environment, so the checks and the intake
pin agree) at `loop add`, at `loop enable` (every mode, stricter than a rehearsal
submitted by hand, which only notes an unresolved toolchain) and at every tick,
dry runs included. The ones the bundle declares for the profile are not resolved
there: that would run bundle code in the hub process, outside the contained child
the evaluator runs in. A live tick's submit preflight (`doctor --task` on the
composed task, in a child of the hub) resolves them with the loop's before anything
is submitted, and blocks the tick naming the mapped versions when one does not
resolve; each run pins them at its intake. An unmapped
version is refused, or blocks the tick before anything is submitted, with the
mapped versions listed; a toolchain removed after add therefore stops the loop
rather than starting runs that would be refused at intake. The loop capture records
the declared versions, never directories: each run pins its own at intake like a
hand-written task. `loop status` shows them, and a `loop add --replace` that
changes them disables the loop again.
