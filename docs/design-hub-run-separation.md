# Runs that outlive the hub

Status: accepted and built, 2026-12-24; §6 and §9 of the run hub design
absorbed it. This is the decision record: [§6 (launch, containment and
restart)](design-run-hub.md#6-launch-containment-and-restart) and [§9
(transport and deployment)](design-run-hub.md#9-transport-and-deployment),
with [§9.2 (upgrades)](design-run-hub.md#92-upgrades-the-launcher-and-restarts),
describe the behavior as built.

Where the build differs from the text below, the run hub design is right:

- Stop requests are also polled from `scheduler.json` by the launch bootstrap
  (every second, by file identity), not only read by the controller's grant verify
  at safe points.
- The log bound wraps `process.stdout` and `process.stderr` writes in the
  bootstrap; the file descriptors are not replaced.
- The per-launch memory record is written while the launch runs (a `--collect`
  unit's cgroup is gone at drain), so an OOM kill between two 5 s polls may be
  missed.
- The control socket path must be at most 104 bytes; `prepare` refuses a longer one.
- A run pinned to an older GraphLoom (managed protocol 1) cannot launch under a
  new hub; the refusal says to resume it with `--upgrade`.
- `hub drain` stops the launches, then the hub exits. `hub.close()` detaches by
  default; `close({ drain: true })` is the drain.
- `hub doctor` has no separate systemd check: the start probe refuses a host
  without a user manager, and `hub doctor` is served by a hub that passed it.
- The opt-in live check (`GRAPHLOOM_LIVE_SYSTEMD=1`) of §5 is not built.

## 1. Problem

Restarting the hub today stops every run it launched. That covers a
`systemctl --user restart`, an upgrade's idle restart, a crash, or an
`hub.env` change. A stop is cooperative: on SIGTERM the hub asks each
controller to yield at its next safe point and drains it within 60 s. After
restart, the hub launches each run again with `resume`. The run keeps its
ID, state and budgets, but it loses everything in flight:

- an agent session part way through;
- a 20-minute lint or an hour-long e2e;
- the supervisor's current turn.

A crash is worse. The run records `controller-crash`, and its continuation
spends the submission's retry allowance.

The cause is coupling, not need. A running controller makes no calls to the
hub. It reads `scheduler.json` from disk, and approvals and questions stop
the run anyway. What ties a run to the hub process:

| Coupling | Where | Effect when the hub goes away |
|---|---|---|
| Launch cgroups sit inside the hub unit's cgroup (`<unit cgroup>/l-<uuid>`) | `packages/hub/src/linux.ts`, `hub-config.ts` `cgroupRoot` | `KillMode=mixed` SIGKILLs them after the hub exits or `TimeoutStopSec` |
| fd 3, the control pipe, held by the hub | `linux.ts` spawn; `hub-managed.ts` | EOF means stop: `recoverStop` → `controller.stop(… managedDisconnect)` |
| stdout and stderr are pipes the hub copies into bounded logs | `linux.ts` `boundedLog` | the run's next write gets EPIPE with no handler (inferred, not tested) |
| Live launches are tracked only in an in-memory `children` map | `linux.ts` | a new hub can observe or SIGTERM an old launch, never re-attach to it |
| SIGTERM drains every launch | `hub.ts` `close()` | a restart is a stop |

## 2. Goal and non-goals

**Goal.** Stopping, restarting, upgrading or crashing the hub service does not
stop, pause or slow a running run. The next hub re-attaches to every run still
live, and the operator sees no difference except a gap in live updates.

**Non-goals:**
- **A host reboot.** It still ends every process, and today's durable recovery
  (resume under the same run ID) still applies.
- **Docker containers.** They already live outside the hub.
- **The hub's own short children.** Observe, cleanup, teardown and loop
  evaluators stay hub children. They are idempotent and are tried again after a
  restart, as today.

## 3. Design

### 3.1 Each launch is its own systemd unit

Under a systemd user manager, the hub starts each launch as a transient service
unit rather than as a child process:

```
systemd-run --user --unit=graphloom-launch-<launch id> --collect \
  --property=Delegate=yes \
  --property=MemoryMax=<launchMemoryMax> --property=MemoryHigh=<launchMemoryHigh> \
  --property=KillMode=control-group --property=TimeoutStopSec=60 \
  --property=StandardOutput=append:<log dir>/<launch>.stdout.log \
  --property=StandardError=append:<log dir>/<launch>.stderr.log \
  --setenv=… <graphloom executable> __hub-managed <hub dir> <submission id>
```

- **Kill scope.** The launch's cgroup is the unit's own, a sibling of the
  hub's unit rather than a child of it. Stopping the hub unit no longer
  touches it.
- **Delegation.** `Delegate=yes` keeps today's job containment. The runner
  creates `j-<uuid>` children under `GRAPHLOOM_LAUNCH_CGROUP`, which becomes the
  unit's cgroup, and kills each job's cgroup when the job settles.
- **Memory.** Unit properties replace the hub's writes to `memory.max` and
  `memory.high`, so the kernel enforces them whether or not the hub is up.
  `memory.oom.group=1` is set through `OOMPolicy=kill` where systemd supports
  it; otherwise the hub writes it into the delegated cgroup before the grant.
  `hub doctor` probes which of the two applies.
- **Start grant.** It is unchanged. The bootstrap waits for a grant before it
  loads graph code or creates a worktree, and a launch never granted is stopped
  (`systemctl --user stop`) and requeued, as today.
- **Durable launch record.** It gains the unit name and systemd's
  `InvocationID`, next to the existing boot ID, PID and start time. A launch is
  the same launch only when the boot ID and the unit's `InvocationID` both
  match.

**One mode.** Every launch is a unit; the child-process launch is removed,
not kept as a fallback. The hub needs a systemd user manager: the service
already runs under one, and a `graphloom hub serve` started from a terminal
also uses `systemd-run --user` when the user manager is running. `probe`
refuses to start the hub without it (`systemd-run --user` missing or no user
manager on the bus), naming what is missing, and `hub doctor` checks the same.
The unit name carries the hub's ID, `graphloom-launch-<hub id 8>-<launch id>`,
so two hubs of one user (separate state directories) never share a unit name.

### 3.2 The control channel survives a missing hub

The fd 3 pipe is replaced by a per-launch Unix socket that the launch
listens on and any hub can connect to:

- **Where it lives.** `<hub dir>/launches/<launch id>/control.sock`. The
  directory is mode 0700 and the socket 0600.
- **Hello.** It carries the launch ID and a per-launch secret. The hub writes
  the secret to the launch record, mode 0600, before the start; the launch
  refuses a hello without it.
- **Messages.** They are today's messages under `protocolVersion: 2`: `grant`
  and `stop` from the hub, `created` and `settled` from the launch. On every
  connect, the launch first sends `status`: granted or waiting, created or
  not, settled or not. A hub that missed messages while away therefore catches
  up from one message, as well as from the launch report and run state it
  already reads.
- **Losing the channel no longer means stop.** The launch carries on and accepts
  the next connection. `recoverStop` stays for what it is really for: a
  durable stop request in `scheduler.json`.
- **Stops without a channel.** Pause, cancel and an operator's drain must
  still arrive when no hub is connected. So the controller also reads
  `scheduler.json` for a stop request at its safe points: between decisions and
  while it waits on a job. It already reads that file in `assertHubGrant`.
  If a stop goes unanswered past its grace period, the hub stops the unit with
  `systemctl --user stop`, which replaces today's SIGTERM to a recorded PID.

### 3.3 Logs go to files the launch owns

The unit's stdout and stderr append to the launch's log files directly. No
pipe passes through the hub, so a missing hub cannot cause EPIPE.

The 1 MiB per-stream bound moves into the managed bootstrap. It replaces
fds 1 and 2 with a writer that stops appending at the bound and records that
it cut the log, as `boundedLog` does today.

Independently of this design, the managed child also handles EPIPE on
stdout and stderr by stopping writing rather than throwing, which closes the
crash the coupling table infers.

### 3.4 A hub stop is a hub stop

On SIGTERM, a hub in unit mode does the following:

- it stops admitting work and stops its timers and loop scheduler;
- it records `shutdown` in its own state and closes its control connections;
- it exits.

It does not ask runs to yield. Every run's `desiredAction` stays `execute`,
and its slot stays occupied, since slots are already persisted.
`TimeoutStopSec` can drop from 90 s to 15 s.

An operator who does want the runs stopped, before host maintenance for
example, says so: `graphloom hub drain [--timeout <ms>]`. It is today's
service-interruption stop, made explicit. Each run records
`service-interruption`, and the next hub start resumes the runs without
spending their retry allowance, as today.

### 3.5 Finding the running launches

A new hub does not search the process table. It finds runs in two places, and
the first is the authority.

1. **Its own durable records.** Every launch is written to the hub's state
   before it exists. The submission's `launch` record already persists across
   restarts, and that is why slots stay occupied today. The record gains:
   - the unit name;
   - the control socket's path;
   - the per-launch secret;
   - once the unit has started, the unit's `InvocationID`.

   The order is fixed:
   1. Write the record as `starting`.
   2. Run `systemd-run`.
   3. Read the unit's `InvocationID` (`systemctl --user show -p InvocationID,MainPID,ActiveState <unit>`).
   4. Write it into the record.
   5. Grant.

   So every unit the hub ever started has a record, apart from a crash between
   steps 1 and 4, which the second source catches. At start, the hub lists its
   unsettled launch records, the same list `tick()` walks today, and queries each
   record's unit by name.
2. **systemd's unit list, as a cross-check.** The hub runs
   `systemctl --user list-units --all 'graphloom-launch-<hub id 8>-*'`.
   - A unit whose record is still `starting`, or that has no record, never got
     a grant, because a grant needs the hub. So it never loaded graph code or
     made a worktree. The hub stops it and requeues the submission, as it does
     today for a launch never granted.
   - A unit name of another hub ID is not this hub's and is left alone.

### 3.6 Re-attach at start

For each record found, the hub compares what the record holds with what
systemd reports for the unit by name:

| The unit is | The hub |
|---|---|
| active, with the same boot ID and `InvocationID` | connects to its control socket, reads `status`, puts it back in `children`, and observes it as a live launch: slot, watchdog and pause/cancel all work again |
| active, but the socket refuses or the secret does not match | keeps the slot, reports `launch <id> is running but cannot be re-attached: <why>`, and stops it only on the operator's `hub cancel` |
| inactive or gone | settles the launch from its launch report and the run's state, as a drained launch settles today |
| a launch never granted | stops the unit and requeues it, as today |

A crash and an orderly stop therefore re-attach in the same way. A crash
no longer turns into `controller-crash`, because the controller never noticed.

### 3.7 Watchdogs while the hub is away

- **Memory limits** keep working, because the kernel enforces them through the
  unit's properties.
- **The memory-pressure watchdog and the owner-outlived-run watchdog** pause.
  Pressure counters restart at zero when the hub re-attaches; today they also
  restart on every hub start.
- **Settling, cleanup and admissions** wait for the next hub. A run that ends
  while the hub is away writes its launch report and exits. Its unit goes
  inactive, and the next hub settles it from that report.

### 3.8 Upgrades no longer wait for idle

A runtime upgrade can restart the hub at once, because running runs are not
touched, so `restartIfIdle` and its exit 75 become unnecessary in unit mode.
Running runs keep their pinned version, as they already do. The new hub must
speak the control protocol of every launch still live: it supports version 2
and refuses a launch it cannot speak, as in the "cannot be re-attached" row.

**Migration.** Launches started by a hub before this change are fd-3 children
inside the hub unit. The first restart onto the new version drains them as
today, the last time a restart stops runs.

## 4. Decisions (confirmed 2026-12-24)

1. **A plain `systemctl --user stop graphloom-hub` leaves runs running (decided).**
   Stopping runs takes `graphloom hub drain`, or `hub cancel` per submission.
2. **One launch mode only (decided).** Every launch is a systemd unit; the hub
   refuses to start without a systemd user manager. There is no child-process
   fallback to maintain.
3. **The memory-pressure watchdog pauses while the hub is away (decided)**; the
   kernel's `MemoryMax` still holds.
4. **Losing the hub's kernel lock (decided: re-attach).** Today the hub kills every launch when it
   loses its lock, for example to a second hub on the same state. The hub that holds the lock re-attaches instead; a hub never kills
   launches on lock loss.

## 5. Verification

- **Stub systemd.** The hub's tests put a stub `systemd-run` and `systemctl` on
  `PATH` that record argv and keep a fake unit table, as the install tests stub
  `gh`. The child-process launch and its tests are removed.
- **Behaviour tests:**
  - a hub SIGTERM in unit mode leaves the launch running, and the next hub
    re-attaches: same launch ID, no new launch, no resume, slot still held;
  - a hub crash (SIGKILL) re-attaches the same way, with no `controller-crash`;
  - a pause or cancel requested while no hub is connected reaches the controller
    through `scheduler.json`;
  - a launch that ends while the hub is away is settled from its report at the
    next start;
  - a stale `InvocationID` or a wrong secret refuses re-attach and holds the
    slot;
  - `hub drain` gives today's service-interruption result;
  - a unit with no record, or with a record still `starting`, is stopped and its submission requeued at start;
  - a hub without a user manager refuses to start, naming what is missing.
- **One live check (opt-in, `GRAPHLOOM_LIVE_SYSTEMD=1`).** On a real user
  manager, a sleeping rehearsal run survives `systemctl --user restart` of a
  test hub unit, and its log keeps growing.
