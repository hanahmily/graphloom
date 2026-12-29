# hub-janitor graph plugin

Housekeeping for a GraphLoom run hub, as a graph: it checks the hub, Docker and the disk, plans what the hub and
its graphs leave behind, optionally archives and purges old runs and removes finished containers, and reports.
No model, no repository, no network of its own: every effect goes through the `graphloom.hub-maintenance`
executors, which the operator grants in the runner config. Design: [docs/design-hub-janitor.md](../../../docs/design-hub-janitor.md).

## Layout

```text
examples/plugins/hub-janitor/
  package.json, tsconfig*.json, vitest.config.ts, graphloom.manifest.json
  profiles/default.json   # report-only, the design's ages and caps
  loops/hub-housekeeping.json   # the daily loop definition the hub's `loop add` captures
  src/constants.ts        # ids, executor pins, caps
  src/profile.ts          # profile parsing and validation (unknown keys refused)
  src/observations.ts     # the inspect sequence and what the read executors reported
  src/plan.ts             # plan(observations, profile): pure, no clock, bounded
  src/writes.ts           # write batches and how their results are read
  src/report.ts           # the apply record and the report
  src/run-data.ts         # evidence -> profile, observations, plan, write results
  src/validators.ts       # observations-complete, plan-recorded, apply-matches-plan, report
  src/graph.ts            # describe + advance
  src/loop.ts             # loopCandidates: one day:<yyyy-mm-dd> candidate
  src/samples.ts          # sample worlds and executor payloads (rehearsal, qualification, tests)
  src/rehearsal.ts        # scenarios happy, degraded, hub-down, blocked-backlog, archive-backlog, purge-backlog (and apply with `apply: true`)
  src/qualification.ts    # positive and negative cases for every validator
  scripts/generate-manifest.mjs, scripts/qualify.mjs
  test/
```

## The graph

One node, `housekeeping` (start and terminal, no edge, no agent job), whose jobs run inspect, then plan, then apply, then report; it is accepted only when all four requirements hold. The manifest declares
`repository: "none"` (a task names no `repo:`), `taskConfig: "required"` (the profile) and
`loop: { protocol: 1, reads: [] }`.

| Phase (jobs of `housekeeping`) | Jobs | Requirement |
|---|---|---|
| inspect | `hub-health` first (its `observedAt` is the only clock), `docker-health`, `disk-usage`, `docker-list`, then, with the hub reachable, one `run-inventory` per category (succeeded, canceled, failed, rehearsal, the janitor's own, archived for purge, up to `history.purgePreviewLimit`), then further inventory pages of the runs to archive while an unlisted one could still be in the plan (at most 30), then `hub-purge-preview` calls (the hub's own dry run, 20 ids each, oldest candidates first) with a further inventory page whenever the candidates in hand are all previewed, until `maxPurgesPerRun` purgeable ones are found, the candidates run out or the limit is reached, and one or two `run-lookup` calls (the run of each stopped container old enough to go); at most about 131 jobs (about 33 when little is due) | `observations-complete` |
| plan | one `record` of the plan (one per part when it holds more archives and purges than a record carries), computed by `plan(observations, profile)`: the first `maxPurgesPerRun` candidates the hub's preview says it would purge (the ones it refuses are reported as `purgeBlocked`, never forced), containers whose run the hub's lookup says is over (a `graphloom.run` label that is not a valid run id is counted and never removed) | `plan-recorded`: recomputes the plan from the inspect evidence and compares |
| apply | report-only: one `record` saying so. Applying: `docker-remove`, `hub-archive`, `hub-purge` (planned ids only, in batches within the executors' caps), then one `record` | `apply-matches-plan` |
| report | one `record` of the report (at most 11,500 bytes, under the record executor's 12,000): the headline, findings, candidates, what is planned, what the run files take and how many archived runs are not purged (`runFiles`), `purgeBlocked`, notes. Ids and the oldest age per category, not an age per item. The run's last decision carries the headline (`janitor report: report-only: would archive N, purge M and remove K container(s); B purge(s) blocked by the hub; findings: ...`), which `graphloom inspect` prints as the blocker (it is not an error: a completed run has no summary field, so the headline shares the stop's `blocker`, marked `janitor report:`) and the hub's activity panel ends with | `report` |

A host problem (hub down, Docker down, low disk, a hub window that hides older runs) is a finding in the report,
never a failed run. What the write executors did is what their `acted` and `unknown` lists and counts say:
`notAttempted` and an unreachable hub are nothing done, and `timedOut` or `inProgress` are reported as unknown and
not retried in the run (the next day's inventory settles them). The plan never includes a run of this graph younger than
`archiveJanitorRunsAfterDays`; the executors protect the janitor's own submission as well.

A run stops only for what stops any graph: an unserved executor, an exhausted budget, or a profile the plugin refuses.
Any other failed job goes to the supervisor. A missing grant stops the run **before any job**, naming the runner config
key (`hubMaintenance.allowUnrestricted`, and `hubMaintenance.allowWrites` for an `apply: true` profile). It is a final
stop: a hub pins `runner.json` when it accepts a submission and refuses to resume after the file changes, so the remedy
is to fix `runner.json`, `graphloom hub cancel <run id>` on the blocked run (the stop text names the run's own id, which the hub resolves like a submission id) (it stays `blocked`, so the janitor never archives it) and **submit a new run** (the daily key is
`loop:hub-housekeeping:day:<date>:0`; use a different suffix such as `:1` for a same-day retry).

## Daily loop

`loops/hub-housekeeping.json` is the loop that starts the janitor once a day on the hub
(run key `loop:hub-housekeeping:day:<yyyy-mm-dd>:0`, at most one run at a time, report-only
with the default profile). Copy it next to `plugins/hub-janitor` (the hub's `--out`
directory), then `graphloom loop add <file>`, `graphloom loop enable hub-housekeeping --dry-run`,
read `graphloom loop decisions hub-housekeeping`, and `graphloom loop enable hub-housekeeping`.
It replaces the systemd timer: [operating the janitor](../../../docs/design-hub-janitor.md#daily-the-hub-loop)
has the migration.

## Runner config

```json
{ "hubMaintenance": { "allowUnrestricted": true, "allowWrites": true, "timeoutMs": 120000 } }
```

`allowUnrestricted` serves the read executors, enough for `apply: false`. `apply: true` also needs `allowWrites`.
A hub pins `runner.json` at submission: change it, then submit a new run; a resume cannot pick the change up.
The hub's purge dry run (which the janitor's preview uses) makes the purge's own checks, so `graphloom hub purge --dry-run` can now print `refused` and exit 1.
`timeoutMs` bounds each job: 120000 lets a batch of 20 purges finish (each request gets half the time left).

## Profile

`profiles/default.json`; a task names it with `config:` and `graphloom loop evaluate hub-janitor --profile default`
prints the day's candidate. Unknown keys are refused; ages are whole days; the per-run cap of removals stays
within the executor's per-call cap (50); `history.purgeAfterDays` must exceed every archive age.
`history.maxArchivesPerRun` (1 to 1,000, absent: 50, shipped: 500) is what one run archives, in batches of 50. Set it above what a day adds, or the queue grows.
`history.highWaterSubmissions` (1 to 10,000, absent: never, shipped: 2,000): with more submissions retained, succeeded runs are archived before their age, oldest first and never younger than a day, until the hub is back at the mark; the report says so (`over-high-water`, `(N early)`).
`limits.maxBytesPerRun` is refused: nothing reads a byte figure per candidate, so nothing could enforce it.
`history.maxPurgesPerRun` (1 to 500, absent: 20, shipped: 500) is what one run purges, in batches of 20. Set it above what a day adds; which ages a busy hub's disk allows is worked out in [the design](../../../docs/design-hub-janitor.md#7-run-history-cleanup) ("How age, cap and index size relate").
The recorded plan is compact (archive items `{id, expectState, expectUpdatedAt}`, purge ids with one `purgeBefore`, container ids, no per-item reasons) so 50 archives with 20 purges and 50 removals fit the plugin's 11,500-byte bound (about 11,220 measured) under the 12,000-byte record. More archives, and more than 20 purges, go on in further `plan` records (`part`, `parts`), never dropped; removals, and purges of one batch, that alone are too long are cut round-robin and the notes say what was dropped.
`history.purgePreviewLimit` (1 to 1,000, at least `maxPurgesPerRun`; absent: 200, or twice `maxPurgesPerRun` when that is more; shipped: 1,000) bounds how many oldest-first purge candidates are previewed while looking for `maxPurgesPerRun` purgeable ones: refused entries (a worktree with changes that are not a succeeded run's own) at the front are paged past, never forced, and listed in the report as `purgeBlocked` (with the count of all). The runs the hub refused before are asked about last, so they cannot fill the limit day after day, and `runFiles` counts them with the reason. Previews cost about 3.5 s per 60 worktrees of 21 MB, so 200 are about 12 s; a worktree of 90 MiB takes about 0.8 s to preview and 0.7 s to purge, so 300 purges take 7 to 8 minutes. The jobs budget is 240 (the longest run a profile allows is about 195 jobs, 500 purges about 75, 500 archives about 45, a run with little to do about 40).
The janitor's own `succeeded` and `canceled` runs follow `archiveJanitorRunsAfterDays`; a failed janitor run follows `archiveFailedAfterDays` like any failed run.

## Rehearsal

`graphloom rehearse <task> --scenario happy|degraded|hub-down|blocked-backlog|archive-backlog|purge-backlog --offline` replays recorded executor reads and never
touches the host. The `record` reads are computed by the plugin from the other reads, so a wrong plan fails the
validators in a rehearsal as it would in a real run. With an `apply: true` profile the scenarios carry write results,
and `apply` adds mixed outcomes (acted, already, refused, timed out).

```sh
npm run build -w @graphloom/plugin-hub-janitor
npm test -w @graphloom/plugin-hub-janitor
npm run manifest -w @graphloom/plugin-hub-janitor   # after any source, profile or lock change
node scripts/qualify.mjs <candidateRoot>             # as the repair preflight runs it
```
