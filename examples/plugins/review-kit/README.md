# review-kit

The pull-request review machinery that the review graphs share
([PR-review design §14](../../../docs/design-pr-review-graph.md#14-the-review-kit)).
It is a plain source tree, not a package: each plugin that uses it carries a
byte-identical copy in its own `src/kit/`, so the copy is inside the plugin's
manifest digest and a qualified repair in one plugin's run cannot change another
plugin.

Consumers: `pr-review` (`examples/plugins/pr-review/src/kit/`), `pr-design-review`
(`examples/plugins/pr-design-review/src/kit/`) and, since issue-fix 0.23.0, `issue-fix`
(`examples/plugins/issue-fix/src/kit/`), which reads the shared review profile
(`projectreview.ts`) and, since 0.24.0, runs the aspects' rule files, the groundwork,
the static measurements and the leads (`leads.ts`) with it; and, since pr-maintain
0.1.0, `pr-maintain` (`examples/plugins/pr-maintain/src/kit/`), which reads the
issue-fix profile with issue-fix's own parser (`fixprofile.ts`, `fixconstants.ts`),
selects and runs regression tests with its runners (`runners/`) and resolves a
rebase's conflicts with the resolver issue-fix's Integrate uses (`integration.ts`);
since pr-maintain 0.3.0 and issue-fix 0.33.0 both Integrate nodes merge, place and
check the profile's changelog with `changelog.ts`.

The kit's tools live in `tools/`: `tools/gometrics`, the static Go metrics tool
(Go standard library only), which every consumer runs from its own
`tools/gometrics`.

## Changing the kit

1. Edit `src/` here, never a plugin's `src/kit/` copy.
2. Copy it into each consumer: `npm run vendor -w @graphloom/plugin-pr-review`,
   `npm run vendor -w @graphloom/plugin-pr-design-review`,
   `npm run vendor -w @graphloom/plugin-issue-fix` and
   `npm run vendor -w @graphloom/plugin-pr-maintain`
   (runs `vendor.mjs`, which replaces the plugin's `src/kit/` and each
   `tools/<name>` the kit has).
3. Rebuild and regenerate each consumer's manifest:
   `npm run build -w <plugin> && npm run manifest -w <plugin>` for each.

Each consumer's `test/kit-drift.test.ts` fails, naming the file, when its copy
differs from `src/` or `tools/` here. The kit is tested through its consumers' suites.

## What it holds

Fetch (the snapshot reads, the head checkout, the base export, the principles
read), the ledger (v2 layout, section reads and compare-and-swap writes, the v1
migration), the change report (template, detectors, briefing, claim check,
diagrams, large mode, Markdown rendering, part-set writes), the measurements and
coverage with their recomputation (`metrics/`), symbol extraction, searches and
test mapping, the leads computed from them (`leads.ts`: the lead kinds, the fixed P0
rule, `computeLeads` and the reviewer's lead statuses), the profile parser, and the `task new` plan (`taskplan.ts`). It
also holds the post of one review (`post.ts`: the item and head markers, the
reconcile before posting and the read-back of comment ids), the published-review
ledger write (`PUBLISHED_WRITE`, `publishBaselines` in `ledger.ts`), the item
text parts (`answertext.ts`), the secret scan, the treemap and the attempt
bookkeeping, and the record of the report's claim checks (`claimrecord.ts`): a
validator sees only a candidate's latest review evidence, so each graph records the
claim checks once the report is checked, and `reportFlowOf` puts a check a later
review of the same candidate superseded back from that record, so a reentry to
Fetch with the candidate unchanged can accept the Report stage again.

The shared review profile (`projectreview.ts`) is read by all three consumers: a
profile's `projectReview` section (context documents, design document globs, the
principles file, per-aspect rules) and profile sets (`graphs`, one entry per graph,
the section said once), which `profileFor(config, graph)` resolves before any
graph's own keys are read.

Where the two graphs differ, the kit takes a parameter: `parseProfile(config,
graph)` (each graph accepts the other's keys unread and refuses `rounds`; the
design review reads `comments.designPassedNote`, pr-review the reviewers' harnesses,
which default to `claude-code`), `requestedPull(request, profile, graph)`,
the head marker a post carries (`PostSpec.marker`), `metrics.staticOnly` (set by
the design review's parser: complexity and nesting only, hotspots by complexity
then nesting), `groundworkState({ perSymbol, maxSearched })` (pr-review runs the
searches of its `reuse` leads only up to `limits.maxNewSymbols` new symbols;
issue-fix also passes `inventory: false` and `baseExport: false`: no dependency
inventory and no base tree export), `measurementState(…, { hunks, base })` (issue-fix
gives the changed lines and the base itself, since its new files are untracked), the
section a ledger write advances (`ledgerWriteCommands` writes `design`,
`reviewLedgerWriteCommands` writes `review`, each migrating a v1 ledger with the
other section's migration) and the section `publishBaselines(evidence, pull, own)`
takes from the run's own write. `reportViewOf(json)` reads a `report.json` text
(pr-review reads the design section's), and `measurementsJson` is the
measurements part of `report.json` (pr-review puts its own into a design report).

The kit expects its consumer's bundle to provide `tools/gometrics/` (the vendor step
copies it from `tools/` here) and the built entry `dist/metrics/tsmetrics-cli.js`, and, for coverage (`pr-review` only),
`tools/cover/` and `dist/metrics/tscover-cli.js`, which its commands run from the
plugin root.
