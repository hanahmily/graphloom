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
  src/rehearsal.ts        # scenarios happy, degraded, hub-down (and apply with `apply: true`)
  src/qualification.ts    # positive and negative cases for every validator
  scripts/generate-manifest.mjs, scripts/qualify.mjs
  test/
```

## The graph

`inspect` then `plan` then `apply` then `report` (terminal), no edge back, no agent job. The manifest declares
`repository: "none"` (a task names no `repo:`), `taskConfig: "required"` (the profile) and
`loop: { protocol: 1, reads: [] }`.

| Stage | Jobs | Requirement |
|---|---|---|
| inspect | `hub-health` first (its `observedAt` is the only clock), `docker-health`, `disk-usage`, `docker-list`, then, with the hub reachable, one `run-inventory` per category (succeeded, canceled, failed, rehearsal, the janitor's own, archived for purge) and, with containers present, two lookups of terminal runs | `observations-complete` |
| plan | one `record` of the plan, computed by `plan(observations, profile)` | `plan-recorded`: recomputes the plan from the inspect evidence and compares |
| apply | report-only: one `record` saying so. Applying: `docker-remove`, `hub-archive`, `hub-purge` (planned ids only, in batches within the executors' caps), then one `record` | `apply-matches-plan` |
| report | one `record` of the report (at most 11,500 bytes, under the record executor's 12,000) | `report` |

A host problem (hub down, Docker down, low disk, a hub window that hides older runs) is a finding in the report,
never a failed run. What the write executors did is what their `acted` and `unknown` lists and counts say:
`notAttempted` and an unreachable hub are nothing done, and `timedOut` or `inProgress` are reported as unknown and
not retried in the run (the next day's inventory settles them). The plan never includes a run of this graph younger than
`archiveJanitorRunsAfterDays`; the executors protect the janitor's own submission as well.

A run stops only for what stops any graph: an unserved executor (the stop names the runner config key and a resume
asks again), an exhausted budget, or a profile the plugin refuses. Any other failed job goes to the supervisor.

## Runner config

```json
{ "hubMaintenance": { "allowUnrestricted": true, "allowWrites": true, "timeoutMs": 120000 } }
```

`allowUnrestricted` serves the read executors, enough for `apply: false`. `apply: true` also needs `allowWrites`.
`timeoutMs` bounds each job: 120000 lets a batch of 20 purges finish (each request gets half the time left).

## Profile

`profiles/default.json`; a task names it with `config:` and `graphloom loop evaluate hub-janitor --profile default`
prints the day's candidate. Unknown keys are refused; ages are whole days; the per-run caps stay within the
executors' per-call caps (50 archives, 20 purges, 50 removals); `history.purgeAfterDays` must exceed every archive age.
`limits.maxBytesPerRun` is refused: nothing reads a byte figure per candidate, so nothing could enforce it; `history.maxPurgesPerRun` bounds how much one run purges.
The recorded plan is compact (archive items `{id, expectState, expectUpdatedAt}`, purge ids with one `purgeBefore`, container ids, no per-item reasons) so the full caps (50, 20, 50) fit the 12,000-byte record; a plan still too long is cut round-robin across the three lists and its notes say what was dropped.
The janitor's own `succeeded` and `canceled` runs follow `archiveJanitorRunsAfterDays`; a failed janitor run follows `archiveFailedAfterDays` like any failed run.

## Rehearsal

`graphloom rehearse <task> --scenario happy|degraded|hub-down --offline` replays recorded executor reads and never
touches the host. The `record` reads are computed by the plugin from the other reads, so a wrong plan fails the
validators in a rehearsal as it would in a real run. With an `apply: true` profile the scenarios carry write results,
and `apply` adds mixed outcomes (acted, already, refused, timed out).

```sh
npm run build -w @graphloom/plugin-hub-janitor
npm test -w @graphloom/plugin-hub-janitor
npm run manifest -w @graphloom/plugin-hub-janitor   # after any source, profile or lock change
node scripts/qualify.mjs <candidateRoot>             # as the repair preflight runs it
```
