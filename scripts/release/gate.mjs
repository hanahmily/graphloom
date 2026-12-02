// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * The release gate's record and its reuse (docs/design-release.md §6 step 4,
 * "Reusing a gate result"). `prepare` gates its release commit and records the
 * result; `build` runs the same gate again only when it cannot prove it is
 * building the gated tree, or one that differs from it solely in what the
 * version bump writes. A local snapshot (`--snapshot`) may instead trust the
 * full-tier GitHub CI run on the main commit the release is cut from.
 *
 *   node scripts/release/gate.mjs record --out <file> --version <v> --source local|ci
 *        --tested-commit <sha> --tested-tree <sha> --release-commit <sha> [--node <vX.Y.Z>, for local]
 *        --started <iso> --finished <iso> [--ci <run.json>]
 *        Writes the gate record (a passed gate: a failed one stops the release first).
 *   node scripts/release/gate.mjs decide --repo <dir> --version <v> --commit <sha> --node <vX.Y.Z>
 *        [--record <file>] [--snapshot] [--unsigned] [--gh-repo <owner/name>]
 *        Prints `{ reuse, reason, gateResult }`: whether `build` may skip the gate's
 *        typecheck and test, why, and what release.json records.
 *   node scripts/release/gate.mjs ci-run --gh-repo <owner/name> --sha <sha>
 *        Prints the newest successful full-tier CI run on <sha> (a push to main), or
 *        exits 1 saying why there is none. Read-only: `gh run list`.
 *   node scripts/release/gate.mjs bump-only --repo <dir> --from <tree-ish> --to <tree-ish>
 *        Prints how the trees differ: "same", "bump-only", or each file the bump
 *        does not write (exit 1).
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { GATE } from "./assemble.mjs";
import { parseArgs, runMain } from "./lib.mjs";

/** The workflow whose push-to-main runs are the full test tier (.github/workflows/ci.yml, core design §11.1). */
export const CI_WORKFLOW = "ci.yml";

const DEP_FIELDS = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"];
/** A plugin's own declaration of its graph version, the one source line `bumpComponents` (prepare.mjs) rewrites. */
const VERSION_LINE = /^(\s*(?:export const GRAPH_VERSION = |version: ))"\d+\.\d+\.\d+"(.*)$/;

function git(repo, args, { allowFail = false } = {}) {
  const r = spawnSync("git", ["-C", repo, ...args], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  if (r.status !== 0) {
    if (allowFail) return undefined;
    throw new Error(`git ${args.join(" ")}: ${(r.stderr || "").trim()}`);
  }
  return r.stdout;
}

/** The tree object of a commit or tree, or undefined when the repository does not have it. */
export function treeOf(repo, rev) {
  return git(repo, ["rev-parse", "-q", "--verify", `${rev}^{tree}`], { allowFail: true })?.trim() || undefined;
}

/** The workspace directory globs (`dir/*`) of the tree's root package.json. */
function workspaceParents(repo, tree) {
  const raw = git(repo, ["show", `${tree}:package.json`], { allowFail: true });
  if (raw === undefined) return [];
  try {
    return (JSON.parse(raw).workspaces ?? []).filter((g) => g.endsWith("/*")).map((g) => g.slice(0, -2));
  } catch {
    return [];
  }
}

/** Whether `rel` is directly in the root or a workspace directory (`<parent>/<name>/<file>`). */
function atPackageRoot(rel, file, parents) {
  if (rel === file) return true;
  return parents.some((p) => rel.startsWith(`${p}/`) && rel.slice(p.length + 1).split("/").length === 2 && rel.endsWith(`/${file}`));
}

/** The names of the in-repository packages (root and workspaces) in a tree. */
function packageNames(repo, tree, parents) {
  const names = new Set();
  const files = (git(repo, ["ls-tree", "-r", "--name-only", tree]) ?? "").split("\n").filter((f) => atPackageRoot(f, "package.json", parents));
  for (const f of files) {
    try {
      const name = JSON.parse(git(repo, ["show", `${tree}:${f}`])).name;
      if (typeof name === "string") names.add(name);
    } catch {
      // An unparseable package.json is compared byte for byte below.
    }
  }
  return names;
}

/**
 * A package.json without what the bump sets: its version, and the version in
 * each range on an in-repository package (`bumpVersions` writes an exact
 * version, `bumpComponents` keeps a `^` or `~`). Every dependency stays
 * listed, so adding or removing one is a change; a `file:` or other protocol
 * dependency is kept as it is.
 */
function normalizePackage(pkg, names) {
  const out = structuredClone(pkg);
  delete out.version;
  for (const field of DEP_FIELDS) {
    if (!out[field] || typeof out[field] !== "object") continue;
    for (const [dep, range] of Object.entries(out[field])) {
      if (names.has(dep) && typeof range === "string" && /^[\^~]?\d/.test(range)) out[field][dep] = "<version>";
    }
  }
  return out;
}

/**
 * A lockfile without what the bump and `npm install --package-lock-only` set for
 * the in-repository packages: its own version, the version of each local
 * (non-`node_modules/`) entry, and every range on an in-repository package.
 * Every registry entry must stay as it is.
 */
function normalizeLock(lock, names) {
  const out = structuredClone(lock);
  delete out.version;
  for (const [key, entry] of Object.entries(out.packages ?? {})) {
    if (!entry || typeof entry !== "object") continue;
    const local = key === "" || !key.split("/").includes("node_modules");
    const next = normalizePackage(entry, names);
    if (!local && "version" in entry) next.version = entry.version;
    out.packages[key] = next;
  }
  return out;
}

/** A plugin manifest without what regenerating it after a version bump changes: its version and digests. */
function normalizeManifest(manifest) {
  const out = structuredClone(manifest);
  delete out.version;
  delete out.digests;
  return out;
}

const canon = (v) => JSON.stringify(v, (_, x) => (x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => a.localeCompare(b))) : x));

/** Whether two versions of a plugin source differ only in the graph's version declaration. */
function onlyVersionLine(before, after) {
  const a = before.split("\n");
  const b = after.split("\n");
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] === b[i]) continue;
    const x = VERSION_LINE.exec(a[i]);
    const y = VERSION_LINE.exec(b[i]);
    if (!x || !y || x[1] !== y[1] || x[2] !== y[2]) return false;
  }
  return true;
}

/**
 * How the tree `to` differs from `from`: `{ same, others }`, where `others`
 * lists each changed path that is not a change the release bump makes (§6
 * step 2; prepare.mjs `bumpVersions` and `bumpComponents`, the lockfile
 * refresh, and the manifest regeneration). A bump change is one of:
 *
 * - `CHANGELOG.md`, added or modified;
 * - the root's or a workspace's `package.json`, differing only in its
 *   `version` and its ranges on in-repository packages;
 * - the root's or a workspace's `package-lock.json`, differing only in its
 *   version, the versions of its local entries, and ranges on in-repository
 *   packages (every registry entry unchanged);
 * - a plugin's `graphloom.manifest.json`, differing only in `version` and `digests`;
 * - a `.ts` file under a plugin's `src/`, differing only in the graph's
 *   version declaration (`GRAPH_VERSION = "x"` or `version: "x"`).
 *
 * Anything else (another file, an added, deleted, or renamed file, a mode
 * change) is listed in `others`.
 */
export function bumpOnlyDiff(repo, from, to) {
  const fromTree = treeOf(repo, from);
  const toTree = treeOf(repo, to);
  if (!fromTree) throw new Error(`the repository has no tree ${from}`);
  if (!toTree) throw new Error(`the repository has no tree ${to}`);
  if (fromTree === toTree) return { same: true, files: [], others: [] };
  const raw = git(repo, ["diff", "--no-renames", "--name-status", "-z", fromTree, toTree]);
  const parts = raw.split("\0").filter(Boolean);
  const changes = [];
  for (let i = 0; i + 1 < parts.length; i += 2) changes.push({ status: parts[i], file: parts[i + 1] });
  // Mode changes show as M too; compare the modes explicitly.
  const modes = (tree, file) => git(repo, ["ls-tree", tree, "--", file], { allowFail: true })?.split(" ")[0];
  const parents = [...new Set([...workspaceParents(repo, fromTree), ...workspaceParents(repo, toTree)])];
  let names;
  const nameSet = () => (names ??= new Set([...packageNames(repo, fromTree, parents), ...packageNames(repo, toTree, parents)]));
  const show = (tree, file) => git(repo, ["show", `${tree}:${file}`]);
  const json = (tree, file) => {
    try {
      return JSON.parse(show(tree, file));
    } catch {
      return undefined;
    }
  };
  const others = [];
  for (const { status, file } of changes) {
    const bump = (() => {
      if (file === "CHANGELOG.md") return status === "M" || status === "A";
      if (status !== "M" || modes(fromTree, file) !== modes(toTree, file)) return false;
      if (atPackageRoot(file, "package.json", parents)) {
        const a = json(fromTree, file);
        const b = json(toTree, file);
        return a !== undefined && b !== undefined && canon(normalizePackage(a, nameSet())) === canon(normalizePackage(b, nameSet()));
      }
      if (atPackageRoot(file, "package-lock.json", parents)) {
        const a = json(fromTree, file);
        const b = json(toTree, file);
        return a !== undefined && b !== undefined && canon(normalizeLock(a, nameSet())) === canon(normalizeLock(b, nameSet()));
      }
      if (/^examples\/plugins\/[^/]+\/graphloom\.manifest\.json$/.test(file)) {
        const a = json(fromTree, file);
        const b = json(toTree, file);
        return a !== undefined && b !== undefined && canon(normalizeManifest(a)) === canon(normalizeManifest(b));
      }
      if (/^examples\/plugins\/[^/]+\/src\/.+\.ts$/.test(file) && !file.split("/").includes("vendor")) {
        return onlyVersionLine(show(fromTree, file), show(toTree, file));
      }
      return false;
    })();
    if (!bump) others.push(`${status} ${file}`);
  }
  return { same: false, files: changes.map((c) => c.file), others };
}

/** The gate record `prepare` writes once its gate passed (or it trusted a CI run). */
export function gateRecord(flags, ci) {
  return {
    kind: "graphloom-release-gate",
    version: flags.version,
    result: "pass",
    source: flags.source,
    commands: GATE,
    node: flags.node,
    testedCommit: flags["tested-commit"],
    testedTree: flags["tested-tree"],
    releaseCommit: flags["release-commit"],
    startedAt: flags.started,
    finishedAt: flags.finished,
    ...(ci ? { ci } : {}),
  };
}

/** The successful full-tier CI runs on `sha`, from `gh run list` output: pushes to main of ci.yml, completed with success. */
export function successfulFullTierRuns(runs, sha) {
  return (Array.isArray(runs) ? runs : [])
    .filter((r) => r && r.headSha === sha && r.event === "push" && r.headBranch === "main" && r.status === "completed" && r.conclusion === "success")
    .sort((a, b) => Number(b.databaseId) - Number(a.databaseId));
}

/** The newest successful full-tier CI run on `sha`: `{ run }` or `{ reason }`. Read-only. */
export function findCiRun(ghRepo, sha) {
  const r = spawnSync(
    "gh",
    ["run", "list", "-R", ghRepo, "--workflow", CI_WORKFLOW, "--commit", sha, "--event", "push", "--branch", "main", "--limit", "20", "--json", "databaseId,url,headSha,headBranch,event,status,conclusion,workflowName"],
    { encoding: "utf8" },
  );
  if (r.error) return { reason: r.error.code === "ENOENT" ? "gh is not on PATH" : `gh failed: ${r.error.message}` };
  if (r.status !== 0) return { reason: `gh run list failed: ${(r.stderr || "").trim().split("\n")[0] || `exit ${r.status}`}` };
  let runs;
  try {
    runs = JSON.parse(r.stdout || "[]");
  } catch {
    return { reason: "gh run list printed no JSON" };
  }
  const [run] = successfulFullTierRuns(runs, sha);
  if (!run) return { reason: `${ghRepo} has no successful full-tier CI run (${CI_WORKFLOW}, a push to main) on ${sha}` };
  return { run: { id: run.databaseId, url: run.url, workflow: run.workflowName ?? CI_WORKFLOW, event: run.event, branch: run.headBranch, headSha: run.headSha, conclusion: run.conclusion } };
}

const sameList = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => x === b[i]);

/**
 * Whether `build` may rely on an earlier gate result for `commit` instead of
 * running the typecheck and tests again. Returns `{ reuse, reason, gateResult }`;
 * `gateResult` is what release.json records (§2.4).
 *
 * A record is reused when it passed for this version with the same commands
 * and, for a local gate, the same pinned Node, and the commit's tree is the
 * tested tree or differs from it solely in what the bump writes
 * (`bumpOnlyDiff`). A CI record, and a CI run found here, count only for a
 * `--snapshot --unsigned` build.
 */
export function decide({ repo, version, commit, node, record, snapshot = false, unsigned = false, ghRepo, findRun = findCiRun }) {
  const tree = treeOf(repo, commit);
  if (!tree) throw new Error(`the repository has no commit ${commit}`);
  const ran = (reason) => ({ reuse: false, reason, gateResult: { source: "build" } });
  const notes = [];
  const compare = (testedTree) => {
    if (!treeOf(repo, testedTree)) return { why: `the tested tree ${testedTree} is not in this repository` };
    const d = bumpOnlyDiff(repo, testedTree, tree);
    if (d.same) return { diff: "same" };
    if (d.others.length === 0) return { diff: "bump-only" };
    const shown = d.others.slice(0, 10).join(", ");
    return { why: `${commit}'s tree differs from the tested tree ${testedTree} beyond the version bump: ${shown}${d.others.length > 10 ? `, and ${d.others.length - 10} more` : ""}` };
  };
  const fromCi = (run, testedCommit, testedTree, diff) => ({
    reuse: true,
    reason: `CI run ${run.id} (${run.url}) passed the full tier on ${testedCommit}${diff === "same" ? "" : ", which differs from this commit only by the version bump"}`,
    gateResult: { source: "ci", testedCommit, testedTree, diff, run },
  });

  if (record) {
    const problem = (() => {
      if (record.kind !== "graphloom-release-gate" || record.result !== "pass") return "it is not a passed gate record";
      if (record.version !== version) return `it is for ${record.version}, not ${version}`;
      if (!sameList(record.commands, GATE)) return `its commands (${JSON.stringify(record.commands)}) are not this commit's gate (${JSON.stringify(GATE)})`;
      if (record.source === "local" && record.node !== node) return `it ran on Node ${record.node}, not the pinned ${node}`;
      if (record.source === "ci" && !(snapshot && unsigned)) return `it trusts CI run ${record.ci?.id}, which only a --snapshot --unsigned build may rely on`;
      if (record.source !== "local" && record.source !== "ci") return `its source ${record.source} is unknown`;
      return undefined;
    })();
    if (problem) notes.push(`the gate record cannot be reused: ${problem}`);
    else {
      const c = compare(record.testedTree);
      if (c.why) notes.push(`the gate record cannot be reused: ${c.why}`);
      else if (record.source === "ci") return fromCi(record.ci, record.testedCommit, record.testedTree, c.diff);
      else
        return {
          reuse: true,
          reason: `release.sh prepare's gate passed on ${record.node} at ${record.finishedAt} for ${record.testedCommit}${c.diff === "same" ? ", the same tree" : ", whose tree differs from this commit's only by the version bump"}`,
          gateResult: { source: "prepare", testedCommit: record.testedCommit, testedTree: record.testedTree, diff: c.diff, node: record.node, finishedAt: record.finishedAt },
        };
    }
  } else {
    notes.push("there is no gate record from release.sh prepare");
  }

  if (snapshot && unsigned) {
    if (!ghRepo) notes.push("no GitHub repository to ask for a CI run");
    else {
      // The commit itself, or the main commit it was prepared from (its first parent).
      const candidates = [commit, git(repo, ["rev-parse", "-q", "--verify", `${commit}^1`], { allowFail: true })?.trim()].filter(Boolean);
      for (const sha of candidates) {
        const found = findRun(ghRepo, sha);
        if (!found.run) {
          notes.push(found.reason);
          continue;
        }
        const testedTree = treeOf(repo, sha);
        const c = compare(testedTree);
        if (c.why) notes.push(`CI run ${found.run.id} cannot be relied on: ${c.why}`);
        else return fromCi(found.run, sha, testedTree, c.diff);
      }
    }
  }
  return ran(notes.join("; "));
}

const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  runMain(async () => {
    const [cmd, ...rest] = process.argv.slice(2);
    const { flags } = parseArgs(rest, { booleans: ["snapshot", "unsigned"] });
    const need = (...names) => {
      for (const n of names) if (!flags[n]) throw new Error(`gate.mjs ${cmd}: --${n} is required`);
    };
    switch (cmd) {
      case "record": {
        need("out", "version", "source", "tested-commit", "tested-tree", "release-commit", "started", "finished");
        if (flags.source === "local") need("node");
        if (flags.source !== "local" && flags.source !== "ci") throw new Error(`gate.mjs record: --source is local or ci, not ${flags.source}`);
        if (flags.source === "ci" && !flags.ci) throw new Error("gate.mjs record: --source ci needs --ci <run.json>");
        const ci = flags.ci ? JSON.parse(readFileSync(path.resolve(flags.ci), "utf8")) : undefined;
        const out = path.resolve(flags.out);
        mkdirSync(path.dirname(out), { recursive: true });
        writeFileSync(out, `${JSON.stringify(gateRecord(flags, ci), null, 2)}\n`);
        return;
      }
      case "decide": {
        need("repo", "version", "commit", "node");
        let record;
        if (flags.record && existsSync(path.resolve(flags.record))) {
          try {
            record = JSON.parse(readFileSync(path.resolve(flags.record), "utf8"));
          } catch {
            record = { kind: "unparseable" };
          }
        }
        const d = decide({ repo: path.resolve(flags.repo), version: flags.version, commit: flags.commit, node: flags.node, record, snapshot: flags.snapshot === true, unsigned: flags.unsigned === true, ghRepo: flags["gh-repo"] });
        process.stdout.write(`${JSON.stringify(d)}\n`);
        return;
      }
      case "ci-run": {
        need("gh-repo", "sha");
        const found = findCiRun(flags["gh-repo"], flags.sha);
        if (!found.run) throw new Error(found.reason);
        process.stdout.write(`${JSON.stringify(found.run)}\n`);
        return;
      }
      case "bump-only": {
        need("repo", "from", "to");
        const d = bumpOnlyDiff(path.resolve(flags.repo), flags.from, flags.to);
        if (d.same) console.log("same");
        else if (d.others.length === 0) console.log("bump-only");
        else {
          for (const o of d.others) console.log(o);
          process.exit(1);
        }
        return;
      }
      default:
        throw new Error(`gate.mjs: unknown command ${cmd ?? ""}`);
    }
  });
}
