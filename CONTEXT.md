# GraphLoom

GraphLoom coordinates agents through executable graphs and verifiable progress.

## Language

**Loom**:
The host that runs installed graphs and preserves the authority and evidence of
one execution.

**Graph**:
A domain harness defining nodes and the edges between them, agent tasks, checks,
and transition rules for a class of tasks.
_Avoid_: Stage list, prompt collection

**Task**:
A request to run a selected graph against a target repository for a stated result.

**Task plan**:
The data a graph's optional `prepareTask` hook returns for `graphloom task new`:
a bounded list of generic steps (fetch a ref, resolve a commit, pin a ref, write
the task) that the CLI validates and executes. It never runs a command.

**Run**:
One execution of a task, with pinned inputs, an isolated workspace, evidence,
and finite resources.

**Base refresh**:
A graph's request that the controller read where the run's base source stands now
(fetching a remote base in the trusted process, never in a job) and, when asked,
move the run onto it, carrying the change over three-way; the run's base after a
move is the commit every candidate and checkout is measured from.

**Push lease**:
The head commit a pr-maintain run read when it started; its push to the pull
request's branch (`--force-with-lease`) goes through only while the branch is still
there, so a head that moved meanwhile is never overwritten.

**Changelog merge**:
The review kit's deterministic resolution of a profile changelog after an
integration (issue-fix's and pr-maintain's Integrate): when both sides only added
entries, the base's file plus the change's entries not already present, in their
subsections of the current first release section, with no agent; the same step moves
an entry a release left under a released section. Its check (each side's entries once
in the current first section) runs after every integration.
_Avoid_: Union merge (git's `--union` keeps duplicates and order blindly)

**Approval trust policy**:
The conditions under which pr-maintain approves a contributor's workflow runs that
wait for a maintainer, each checked by plugin code: the profile's `ci.autoApprove`,
only `pull_request` runs, workflows listed in `ci.trustedWorkflows` that provably run
on GitHub-hosted runners as the base branch has them, no protected or `.github/`
change, and every approval bound to the inspected head. The first condition that
fails holds the pull request, named.

**Toolchain pin**:
A toolchain (Go, Node) and exact version a task names, or that the repository
file it names holds at the run's base commit (`go: from:go.mod`), resolved through
the operator's toolchains config to an install directory and recorded on the run
(with the file and commit it was read from); every process of the run gets it
first on `PATH`, and only an operator's `resume --toolchain` moves it.

**Hub**:
The operator's coordinator for admitting queued runs to a shared concurrency
limit, observing them, and scheduling their continuation.

**Submission**:
A request accepted by a hub to carry one task through one run, including any
later resumptions of that same run.

**Run slot**:
One unit of a hub's concurrency allowance, held while a submission starts,
executes, or still has execution to drain.

**Monitor frame**:
A timestamped view of run state, usage and available hub state used together in
one monitoring report, with the freshness of each source kept explicit.
It describes progress without establishing new acceptance evidence.

**Node**:
A declared step of a graph, called a stage in the SDK, whose identity, name and
required outcome are fixed for a run. Several attempts and supporting jobs may
satisfy it. A node is graph-entered (reached along edges) or supervisor-only.
_Avoid_: Job

**Stage**:
The SDK's name for a node (`StageDefinition`, `stageId`).

**Edge**:
A declared, directed move from one node to another. The edges, the start node
and the terminal nodes are fixed for a run; cycles are allowed and every way back
costs a correction. A graph that declares no edges is an implicit chain: forward
to the next stage and back to every earlier one.
_Avoid_: Route, transition

**Live path**:
The walk from the start node to the furthest node the run reached, with every
closed cycle erased: no node twice. Its last visit is the tail. A node is
accepted on it when its requirements hold valid receipts and it is not reopened;
a run completes when the path ends at a terminal node and every node on it is
accepted.

**Visit**:
One entry of a node, recorded with its attempt, how it was entered (start, edge,
carried, reenter, enter), the visit it came from and how it ended. Visits append
and are never removed, so the run's history stays acyclic when its walk is not.

**Supervisor-only node**:
A node no edge enters: only the supervisor enters it (Enter, a side visit off the
live path) and only the supervisor leaves it, along one of its out-edges. It is
never required for completion; its receipts are evidence other nodes' validators
read.
_Avoid_: Optional stage

**Job**:
One bounded agent or command execution requested during normal operation or recovery.
_Avoid_: Stage

**Returned failure**:
A definite failure (the executor declared its try changed nothing) of a job the graph
dispatched with `onFailure: "return"`: recorded as the job's result and handed back
to the graph instead of starting a recovery episode. An unknown outcome or an
infrastructure failure is never returned.
_Avoid_: Ignored failure

**Job containment**:
What makes everything a job started end when the job settles: a child cgroup of
the hub launch's cgroup, or, without one, an environment marker the runner sweeps for.

**Launch watchdog**:
The hub's check that stops a launch whose controller outlives its run's final
state (while it does, the submission is `exiting`), or whose cgroup stays under
memory pressure, through the ordinary drain path.

**Observation**:
A recorded result of executing a job or inspecting its inputs and outputs.
An observation alone does not establish accepted progress.

**Requirement**:
A stated outcome a task must satisfy, independent of the mechanism used to check it.

**Externalized evidence part**:
A large piece of an evidence record's payload that the controller stores in a
content-addressed file under the run's state directory instead of in the record.
The record names it by digest and path; a plugin worker reads it lazily, so plugin
code sees the full payload.

**Validator**:
An implementation that evaluates evidence against a requirement and reports a
pass, failure, or inconclusive result.

**Validator binding**:
The admitted version of a validator assigned to verify a requirement in a run.

**Receipt**:
The loom's record that a stage met its requirements for specific inputs and
admitted validator bindings.

**Supervisor**:
The run-wide agent whose job is to drive the graph to successful completion under
failure—investigating, repairing, and reentering within the task's required
outcomes, granted authority, and finite resources, rather than stopping early.

**Recovery episode**:
A period in which the supervisor directs investigation and repair before returning
to normal graph execution or stopping with an unresolved blocker.

**Reentry**:
A return to a node on the live path, along an edge for the graph, that truncates
the path there, invalidates evidence whose identity no longer holds, and creates
a new attempt while preserving prior history.

**Retryable stop / final stop**:
How a stop answers an operator's resume. After a retryable stop the resume runs
the graph again and it retries what failed; after a final stop the resume
surfaces the same blocker until something the stop depends on changes (plugin,
workspace change, budgets). Failures recorded before the resume are stale.

**Operator question**:
A question a supervisor stop asks the operator (`StopSpec.question`). The run
waits for the answer; `resume --answer <id> --text` records it as evidence and
continues the run from its state and receipts in a supervisor episode that
starts with the question and the answer. Distinct from an approval, which a
graph declares.

**Qualified repair**:
A proposed implementation change with reproduced defect evidence, regression
checks, and independent review, eligible for an authorized version transition.
Each attempt patches an isolated snapshot of a specific base plugin version so
concurrent candidates cannot share or mutate one another's trees.

**Rehearsal**:
A run of the real controller, plugin host, runner and harness adapters with
the model replaced by a stand-in that answers from the plugin's own declared
fixtures by contract name. Spends no provider calls; verifies that a
well-formed result travels every agent–harness boundary and that the graph
converges, before a live run spends its budget.

**Driver mode**:
The run's choice of who supplies its continuation: the loom itself in standalone
mode, or an attached coding-agent host in agent-host mode.

**Primary host**:
The attached agent session that performs assigned work and supplies supervisor
judgment during recovery. It cannot independently review its own output.

**Host claim**:
A time-bounded assignment of admitted work to the primary host for a particular
run and attempt. Reporting completion does not itself establish acceptance.

**Host slice**:
One admitted unit of primary-host work, whether implementation, a recovery proposal,
or repair editing, counted independently from the host's model requests.

**Host epoch**:
The durable fencing number for a run's primary-host binding. Rebind, claim expiry,
detach, and operator stop advance it; a transport reconnect to a still-valid
binding preserves it. Old-epoch requests cannot mutate the run or confirm drainage.
