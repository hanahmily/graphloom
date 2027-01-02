// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import type { EnvironmentCommand, EvidenceRecord } from "@graphloom/sdk";
import { COMMAND, DAY_MS, HOUR_MS, LEDGER_MOVED, LEDGER_REF, claimCommandId, fixCheckCommandId, fixClaimCommandId, reproClaimCommandId } from "./constants.js";
import { commandRuns } from "./evidence.js";
import { nameOf, type Window } from "./window.js";

/**
 * The ledger (docs/design-ci-failure-graph.md §2.4, phase 1: the seen-set): a Git ref in the run's repository whose tree holds
 *
 *   seen/<window>/<runId>-<attempt>-<jobId>   one empty file per failed job a scan of that window read
 *   windows/<window>                          the scan's headline, for the digest and the gap check
 *
 * A scan finds its failed jobs among the entries of its own window and of the hours around it (a job that failed while its run was
 * still going belongs to the window its run ended in, and the earlier scan may have read it) and drops them before Extract. A write adds its
 * window and drops windows older than `ledger.retainDays`, by compare-and-swap: it reloads the ref and merges on top of whatever
 * is there, so two runs of different windows never lose each other's entries, and at most three lost races are retried.
 */

const GIT = 'g() { git -c core.hooksPath=/dev/null -c commit.gpgsign=false "$@"; }';
const IDENTITY = "export GIT_AUTHOR_NAME=graphloom GIT_AUTHOR_EMAIL=graphloom@localhost GIT_COMMITTER_NAME=graphloom GIT_COMMITTER_EMAIL=graphloom@localhost";

/** The most failed jobs of one window a read prints; more is a refusal (the supervisor's), never a silent cut. */
export const MAX_SEEN = 1_500;

/** Characters of entries per argument of the write command. */
const ENTRY_CHUNK = 3_500;

const READ = String.raw`set -eu; ref="$1"; win="$2"; since="$3"; max="$4"; until="$5"; seenSince="$6"; histSince="$7"; dayStart="$8"; claimSince="$9"
${GIT}
body() {
if ! cur=$(g rev-parse --verify --quiet "$ref^{commit}"); then echo "ledger absent"; echo end; return 0; fi
echo "ledger $cur"
if s=$(g rev-parse --verify --quiet "$cur:seen"); then
all=$(for d in $(g ls-tree --name-only "$s" | awk -v a="$seenSince" -v b="$until" '$0 >= a && $0 <= b'); do g ls-tree --name-only "$s:$d"; done)
n=$(printf '%s' "$all" | grep -c . || true)
if [ "$n" -gt "$max" ]; then echo "limit $n"; elif [ "$n" -gt 0 ]; then printf '%s\n' "$all" | sed 's/^/seen /'; fi
fi
if t=$(g rev-parse --verify --quiet "$cur:windows"); then g ls-tree --name-only "$t" | awk -v s="$since" '$0 >= s' | head -n 48 | sed 's/^/window /'; fi
if h=$(g rev-parse --verify --quiet "$cur:hist"); then
agg=$(for d in $(g ls-tree --name-only "$h" | awk -v a="$histSince" -v b="$win" '$0 >= a && $0 < b'); do g ls-tree --name-only "$h:$d" | sed "s/^/$d /"; done | awk '{ split($2,a,"-"); fp=a[1]; f[fp]++; if (!((fp,a[2]) in r)) { r[fp,a[2]]=1; nr[fp]++ } if (!((fp,$1) in w)) { w[fp,$1]=1; nw[fp]++ } if (!(fp in first) || $1 < first[fp]) first[fp]=$1 } END { for (k in f) print "hist " k " " f[k] " " nr[k] " " nw[k] " " first[k] }' | sort -k3,3nr -k2,2)
hn=$(printf '%s\n' "$agg" | grep -c . || true); if [ "$hn" -gt 150 ]; then echo "histlimit $hn"; fi
printf '%s\n' "$agg" | grep . | head -n 150 || true
fi
if c=$(g rev-parse --verify --quiet "$cur:claims"); then
for d in $(g ls-tree --name-only "$c" | awk -v a="$claimSince" '$0 >= a'); do g ls-tree --name-only "$c:$d" | sed "s/^/claim $d /"; done | head -n 100
fi
if t=$(g rev-parse --verify --quiet "$cur:windows"); then
for d in $(g ls-tree --name-only "$t" | awk -v a="$dayStart" -v b="$win" '$0 >= a && $0 < b'); do printf 'headline %s %s\n' "$d" "$(g cat-file -p "$t:$d" | head -n 1 | tr -d '\r' | cut -c1-200)"; done
fi
echo end
}
out=$(body)
printf '%s\n' "$out" > "${"$"}{GRAPHLOOM_REPORT_FILE:-/dev/null}"
printf '%s\n' "$out"`;

const WRITE = String.raw`set -eu; ref="$1"; msg="$2"; win="$3"; cutoff="$4"; headline="$5"; n="$6"; shift 6
${IDENTITY}
${GIT}
ents=""; while [ "$n" -gt 0 ]; do ents="$ents$1
"; shift; n=$((n - 1)); done
m="$1"; shift; hents=""; while [ "$m" -gt 0 ]; do hents="$hents$1
"; shift; m=$((m - 1)); done
tab=$(printf '\t'); try=0
empty=$(printf '' | g hash-object -w --stdin)
hl=$(printf '%s\n' "$headline" | g hash-object -w --stdin)
wt=$(printf '%s' "$ents" | while IFS= read -r e; do if [ -n "$e" ]; then printf '100644 blob %s\t%s\n' "$empty" "$e"; fi; done | g mktree)
ht=$(printf '%s' "$hents" | while IFS= read -r e; do if [ -n "$e" ]; then printf '100644 blob %s\t%s\n' "$empty" "$e"; fi; done | g mktree)
zero=$(g hash-object --stdin </dev/null | tr '0-9a-f' '0')
while :; do
if cur=$(g rev-parse --verify --quiet "$ref^{commit}"); then seen=$(g rev-parse --verify --quiet "$cur:seen" || true); hist=$(g rev-parse --verify --quiet "$cur:hist" || true); wins=$(g rev-parse --verify --quiet "$cur:windows" || true); rest=$(g ls-tree "$cur" | awk -F"$tab" '$2 != "hist" && $2 != "seen" && $2 != "windows"'); else cur=absent; seen=""; hist=""; wins=""; rest=""; fi
old=""; if [ -n "$seen" ]; then old=$(g rev-parse --verify --quiet "$seen:$win" || true); fi
mine=$({ if [ -n "$old" ]; then g ls-tree "$old"; fi; g ls-tree "$wt"; } | sort -u | g mktree)
keep=$({ if [ -n "$seen" ]; then g ls-tree "$seen" | awk -F"$tab" -v c="$cutoff" -v w="$win" '$2 >= c && $2 != w'; fi; printf '040000 tree %s\t%s\n' "$mine" "$win"; } | g mktree)
oldh=""; if [ -n "$hist" ]; then oldh=$(g rev-parse --verify --quiet "$hist:$win" || true); fi
hmine=$({ if [ -n "$oldh" ]; then g ls-tree "$oldh"; fi; g ls-tree "$ht"; } | sort -u | g mktree)
hkeep=$({ if [ -n "$hist" ]; then g ls-tree "$hist" | awk -F"$tab" -v c="$cutoff" -v w="$win" '$2 >= c && $2 != w'; fi; printf '040000 tree %s\t%s\n' "$hmine" "$win"; } | g mktree)
wk=$({ if [ -n "$wins" ]; then g ls-tree "$wins" | awk -F"$tab" -v c="$cutoff" -v w="$win" '$2 >= c && $2 != w'; fi; printf '100644 blob %s\t%s\n' "$hl" "$win"; } | g mktree)
tree=$({ printf '040000 tree %s\thist\n040000 tree %s\tseen\n040000 tree %s\twindows\n' "$hkeep" "$keep" "$wk"; if [ -n "$rest" ]; then printf '%s\n' "$rest"; fi; } | g mktree)
if [ "$cur" = absent ]; then expect="$zero"; new=$(g commit-tree "$tree" -m "$msg"); else expect="$cur"; new=$(g commit-tree "$tree" -p "$cur" -m "$msg"); fi
if g update-ref "$ref" "$new" "$expect" 2>/dev/null; then echo "advanced $new"; echo "cur $cur"; exit 0; fi
try=$((try + 1)); if [ "$try" -gt 3 ]; then echo "ledger moved: the compare-and-swap lost $try races" >&2; exit ${LEDGER_MOVED}; fi
done`;

/**
 * Claims the cluster `fp` for an analysis, atomically with the day's cap: refused when the cluster was claimed on a day since
 * `since` or the day already holds `max` claims (with `dry` it only looks: `free` in place of `claimed`, nothing is written). A claim is the tree entry `claims/<day>/<fp>`; days before `cutoff` are dropped.
 * Prints `claimed <commit>` or `refused claimed <day>` / `refused day-cap <n>` / `refused no-ledger`.
 */
const CLAIM = String.raw`set -eu; ref="$1"; day="$2"; fp="$3"; max="$4"; since="$5"; cutoff="$6"; tree="${"$"}{7:-claims}"; dry="${"$"}{8:-}"
${IDENTITY}
${GIT}
tab=$(printf '\t'); try=0
empty=$(printf '' | g hash-object -w --stdin)
while :; do
if ! cur=$(g rev-parse --verify --quiet "$ref^{commit}"); then echo "refused no-ledger"; exit 0; fi
cl=$(g rev-parse --verify --quiet "$cur:$tree" || true); today=""
if [ -n "$cl" ]; then
hit=$(for d in $(g ls-tree --name-only "$cl" | awk -v a="$since" '$0 >= a'); do if g ls-tree --name-only "$cl:$d" | grep -qx "$fp"; then echo "$d"; fi; done | head -n 1)
if [ -n "$hit" ]; then echo "refused claimed $hit"; exit 0; fi
today=$(g rev-parse --verify --quiet "$cl:$day" || true)
n=0; if [ -n "$today" ]; then n=$(g ls-tree --name-only "$today" | grep -c . || true); fi
if [ "$n" -ge "$max" ]; then echo "refused day-cap $n"; exit 0; fi
fi
if [ "$dry" = dry ]; then echo "free"; echo "head $(g rev-parse --verify -q HEAD || echo none)"; exit 0; fi
mine=$({ if [ -n "$today" ]; then g ls-tree "$today"; fi; printf '100644 blob %s\t%s\n' "$empty" "$fp"; } | sort -u | g mktree)
ck=$({ if [ -n "$cl" ]; then g ls-tree "$cl" | awk -F"$tab" -v c="$cutoff" -v d="$day" '$2 >= c && $2 != d'; fi; printf '040000 tree %s\t%s\n' "$mine" "$day"; } | g mktree)
root=$({ g ls-tree "$cur" | awk -F"$tab" -v t="$tree" '$2 != t'; printf '040000 tree %s\t%s\n' "$ck" "$tree"; } | g mktree)
new=$(g commit-tree "$root" -p "$cur" -m "ci-failure-scan $tree $fp")
if g update-ref "$ref" "$new" "$cur" 2>/dev/null; then echo "claimed $new"; echo "head $(g rev-parse --verify -q HEAD || echo none)"; exit 0; fi
try=$((try + 1)); if [ "$try" -gt 3 ]; then echo "ledger moved: the compare-and-swap lost $try races" >&2; exit ${LEDGER_MOVED}; fi
done`;

const RECORD = String.raw`set -eu; n="$1"; shift; s=""; while [ "$n" -gt 0 ]; do s="$s$1"; shift; n=$((n - 1)); done
printf '%s' "$s" > "$GRAPHLOOM_REPORT_FILE"; echo recorded`;

/** Windows named in the ledger that far before the scanned one are looked at to find a gap in the scans. */
export const GAP_HOURS = 12;

/**
 * The read of a window's ledger: the windows scanned in the last `GAP_HOURS` (for the gap check) and the failed jobs held in the
 * windows around it, as far as a deferred failure can reach (`marginHours`, the profile's `ci.scan.createdMarginHours`): a job that
 * completed before a window and was taken by the window its run ended in is held there, up to the margin away.
 */
export function ledgerReadCommand(w: Window, marginHours = GAP_HOURS, retainDays = 14, cooldownDays = 7): EnvironmentCommand {
  const since = nameOf(w.startMs - GAP_HOURS * HOUR_MS);
  const reach = Math.max(GAP_HOURS, marginHours) * HOUR_MS;
  return { id: COMMAND.ledgerRead, argv: ["sh", "-c", READ, COMMAND.ledgerRead, LEDGER_REF, w.name, since, String(MAX_SEEN), nameOf(w.startMs + reach), nameOf(w.startMs - reach), nameOf(w.startMs - retainDays * DAY_MS), nameOf(Math.floor(w.startMs / DAY_MS) * DAY_MS), dayOf(w.startMs - cooldownDays * DAY_MS)], timeoutMs: 60_000 };
}

const dayOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

/** The claim of the cluster `fp` by a scan of window `w` (see `CLAIM`): the cap is `maxPerDay` claims of the window's UTC day. `key` is the ledger entry when it is not the fingerprint (a pull request's cluster is claimed per pull request). */
export function claimCommand(w: Window, fp: string, maxPerDay: number, cooldownDays: number, retainDays: number, tree: "claims" | "fixes" | "repros" = "claims", key: string = fp, dry = false): EnvironmentCommand {
  const day = w.name.slice(0, 10);
  const id = dry ? fixCheckCommandId(fp) : tree === "claims" ? claimCommandId(fp) : tree === "fixes" ? fixClaimCommandId(fp) : reproClaimCommandId(fp);
  return { id, argv: ["sh", "-c", CLAIM, id, LEDGER_REF, day, key, String(maxPerDay), dayOf(w.startMs - cooldownDays * DAY_MS), dayOf(w.startMs - Math.max(retainDays, cooldownDays) * DAY_MS), tree, ...(dry ? ["dry"] : [])], timeoutMs: 60_000 };
}

export function ledgerWriteCommand(w: Window, entries: readonly string[], hist: readonly string[], headline: string, retainDays: number): EnvironmentCommand {
  const cutoff = nameOf(Math.floor((w.startMs - retainDays * DAY_MS) / HOUR_MS) * HOUR_MS);
  // The command executor takes at most 64 arguments of 4,096 characters: the entries travel packed, one per line, in a few chunks.
  const pack = (list: readonly string[]): string[] => {
    const out: string[] = [];
    let chunk = "";
    for (const entry of list) {
      if (chunk !== "" && chunk.length + entry.length + 1 > ENTRY_CHUNK) {
        out.push(chunk);
        chunk = "";
      }
      chunk = chunk === "" ? entry : `${chunk}\n${entry}`;
    }
    if (chunk !== "") out.push(chunk);
    return out;
  };
  const chunks = pack(entries);
  const histChunks = pack(hist);
  return {
    id: COMMAND.ledgerWrite,
    argv: ["sh", "-c", WRITE, COMMAND.ledgerWrite, LEDGER_REF, `ci-failure-scan ${w.name}: ${entries.length} failed job(s)`, w.name, cutoff, headline.replace(/[\r\n\0]+/g, " ").slice(0, 500), String(chunks.length), ...chunks, String(histChunks.length), ...histChunks],
    timeoutMs: 60_000,
  };
}

/** Writes `text` to the command's report file (the evidence keeps the whole of it, up to 64 KiB): the summary record. */
export function recordCommand(id: string, text: string): EnvironmentCommand {
  const chunks: string[] = [];
  for (let i = 0; i < text.length; ) {
    let end = Math.min(i + 3_500, text.length);
    const last = text.charCodeAt(end - 1);
    if (end < text.length && last >= 0xd800 && last <= 0xdbff) end -= 1;
    chunks.push(text.slice(i, end));
    i = end;
  }
  return { id, argv: ["sh", "-c", RECORD, id, String(chunks.length), ...chunks], timeoutMs: 60_000 };
}

export interface ClusterHistory {
  /** Windows before this one that held the cluster, its earliest, and the failed jobs and distinct runs over them. */
  windows: number;
  first: string;
  failures: number;
  runs: number;
}

export interface LedgerState {
  /** The ref's commit, or `absent`. */
  baseline: string;
  /** `<runId>-<attempt>-<jobId>` of the window's failed jobs a scan already read. */
  seen: ReadonlySet<string>;
  /** Windows the ledger names within `GAP_HOURS` before the scanned one. */
  windows: ReadonlySet<string>;
  /** Per cluster fingerprint, what the windows before this one (within `ledger.retainDays`) held: the recurrence. */
  history: ReadonlyMap<string, ClusterHistory>;
  /** The clusters claimed for analysis on a day within the cooldown, by fingerprint: the day. */
  claims: ReadonlyMap<string, string>;
  /** More fingerprints were held than the read prints: a cluster missing from `history` may still have recurred. */
  historyTruncated: boolean;
  /** The headlines of the scans earlier the same UTC day, by window. */
  headlines: ReadonlyMap<string, string>;
}

export type Ledger = { ok: true; value: LedgerState; record: EvidenceRecord } | { ok: false; reason: string; failed: boolean };

/** The ledger as the latest `ledger-read` command saw it. */
export function readLedger(evidence: readonly EvidenceRecord[]): Ledger {
  const run = commandRuns(evidence, COMMAND.ledgerRead).at(-1);
  if (run === undefined) return { ok: false, reason: "the ledger has not been read", failed: false };
  if (!run.ok) return { ok: false, reason: `the ledger read exited ${run.exitCode ?? "abnormally"}: ${run.text.trim().slice(-200)}`, failed: true };
  const lines = run.text.split("\n").map((l) => l.trim()).filter((l) => l !== "");
  if (lines.at(-1) !== "end") return { ok: false, reason: "the ledger read did not finish: no `end` line", failed: true };
  const head = /^ledger (absent|[0-9a-f]{40,64})$/.exec(lines[0] ?? "");
  if (head === null) return { ok: false, reason: `the ledger read printed no ledger line: ${lines[0] ?? ""}`, failed: true };
  const seen = new Set<string>();
  const windows = new Set<string>();
  const history = new Map<string, ClusterHistory>();
  const headlines = new Map<string, string>();
  let historyTruncated = false;
  const claims = new Map<string, string>();
  for (const line of lines.slice(1, -1)) {
    if (/^histlimit \d+$/.test(line)) {
      historyTruncated = true;
      continue;
    }
    const hist = /^hist ([0-9a-f]{12}) (\d{1,9}) (\d{1,9}) (\d{1,9}) ([0-9A-Za-z._-]{1,64})$/.exec(line);
    if (hist !== null) {
      history.set(hist[1]!, { failures: Number(hist[2]), runs: Number(hist[3]), windows: Number(hist[4]), first: hist[5]! });
      continue;
    }
    const claim = /^claim (\d{4}-\d{2}-\d{2}) ([0-9a-f]{12}(?:-p[0-9]{1,9})?)$/.exec(line);
    if (claim !== null) {
      if ((claims.get(claim[2]!) ?? "") < claim[1]!) claims.set(claim[2]!, claim[1]!);
      continue;
    }
    const headline = /^headline ([0-9A-Za-z._-]{1,64}) (.*)$/.exec(line);
    if (headline !== null) {
      headlines.set(headline[1]!, headline[2]!);
      continue;
    }
    const limit = /^limit (\d+)$/.exec(line);
    if (limit !== null) return { ok: false, reason: `the ledger holds ${limit[1]} failed jobs of the last hours, more than the ${MAX_SEEN} a read prints: the seen-set cannot be read whole`, failed: true };
    const m = /^(seen|window) ([0-9A-Za-z._-]{1,64})$/.exec(line);
    if (m === null) return { ok: false, reason: `the ledger read printed an unexpected line: ${line.slice(0, 80)}`, failed: true };
    (m[1] === "seen" ? seen : windows).add(m[2]!);
  }
  return { ok: true, value: { baseline: head[1]!, seen, windows, history, historyTruncated, claims, headlines }, record: run.record };
}
