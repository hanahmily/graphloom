// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * Expiry for a GraphLoom reports repository (docs/design-pr-review-graph.md §6.11.1). GitHub Pages has no time to live, so this
 * runs on a schedule inside the reports repository itself. Layout, as `graphloom.github/publish-report` writes it:
 *
 *   <project>/<pull request>/<head12>/review.html
 *   <project>/<pull request>/index.json          { "heads": [{ "name": "<head12>", "publishedAt": "<ISO time>" }] }
 *
 * A pull request's directory is deleted when its newest page is older than the TTL, or when the pull request has been closed or
 * merged for longer than the closed grace. Then `index.html`, the site's front page, is written again. Nothing outside a
 * `<project>/<number>` directory is touched.
 *
 * Usage: node scripts/prune.mjs [--root <dir>] [--ttl-days 30] [--closed-days 7] [--owner <login>] [--dry-run]
 * GITHUB_TOKEN (read access to public data) and --owner turn on the closed-pull-request rule; without them only the TTL applies.
 */
import { existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DAY_MS = 86_400_000;

/** Whether a pull request's directory is deleted, and why. Pure. */
export function decide({ now, newestAt, ttlDays, closedAt, closedDays }) {
  if (newestAt === undefined || Number.isNaN(newestAt)) return { delete: false, reason: "no publication time recorded" };
  if (now - newestAt > ttlDays * DAY_MS) return { delete: true, reason: `newest page is ${Math.floor((now - newestAt) / DAY_MS)} days old (TTL ${ttlDays})` };
  if (closedAt !== undefined && now - closedAt > closedDays * DAY_MS) return { delete: true, reason: `closed ${Math.floor((now - closedAt) / DAY_MS)} days ago (grace ${closedDays})` };
  return { delete: false, reason: "within its TTL" };
}

const dirs = (dir) => (existsSync(dir) ? readdirSync(dir).filter((n) => !n.startsWith(".") && statSync(path.join(dir, n)).isDirectory()) : []);

/** The newest publication time of a pull request's directory, in ms: from its index.json, else the newest file time. */
export function newestPublication(prDir) {
  try {
    const index = JSON.parse(readFileSync(path.join(prDir, "index.json"), "utf8"));
    const times = (Array.isArray(index.heads) ? index.heads : []).map((h) => Date.parse(h.publishedAt)).filter((t) => !Number.isNaN(t));
    if (times.length > 0) return Math.max(...times);
  } catch {
    // fall through to the file times
  }
  const times = dirs(prDir).flatMap((head) => readdirSync(path.join(prDir, head)).map((f) => statSync(path.join(prDir, head, f)).mtimeMs));
  return times.length > 0 ? Math.max(...times) : undefined;
}

/** Every `<project>/<number>` directory under `root`. */
export function pullDirs(root) {
  return dirs(root)
    .filter((p) => p !== "scripts" && p !== "node_modules")
    .flatMap((project) => dirs(path.join(root, project)).filter((n) => /^[0-9]+$/.test(n)).map((n) => ({ project, number: Number(n), dir: path.join(root, project, n) })));
}

const escapeHtml = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** The front page: each pull request still held, newest first, with its heads. Pure; every name is escaped. */
export function indexHtml(entries) {
  const rows = [...entries]
    .sort((a, b) => b.newestAt - a.newestAt)
    .map((e) => {
      const links = e.heads.map((h) => `<a href="${encodeURI(e.project)}/${e.number}/${encodeURI(h)}/review.html">${escapeHtml(h)}</a>`).join(" ");
      return `<tr><td>${escapeHtml(e.project)}</td><td>#${e.number}</td><td>${escapeHtml(new Date(e.newestAt).toISOString().slice(0, 10))}</td><td>${links}</td></tr>`;
    });
  return `<!doctype html>\n<html lang="en"><head><meta charset="utf-8"><title>Review reports</title><style>body{font:15px system-ui;margin:2rem}td,th{padding:.25rem .75rem;text-align:left}</style></head><body><h1>Review reports</h1><p>Reports expire; the newest heads of each pull request are kept.</p><table><tr><th>Project</th><th>Pull request</th><th>Published</th><th>Heads</th></tr>${rows.join("")}</table></body></html>\n`;
}

async function pullState(owner, project, number, token, fetchImpl) {
  const res = await fetchImpl(`https://api.github.com/repos/${owner}/${project}/pulls/${number}`, {
    headers: { accept: "application/vnd.github+json", "user-agent": "graphloom-reports-prune", ...(token ? { authorization: `Bearer ${token}` } : {}) },
  });
  if (!res.ok) return undefined;
  const pr = await res.json();
  return pr.state === "closed" && pr.closed_at ? Date.parse(pr.closed_at) : undefined;
}

/** Prunes `root`; returns what it did. `fetchImpl` and `now` are injectable for tests. */
export async function prune({ root, ttlDays = 30, closedDays = 7, owner, token, dryRun = false, now = Date.now(), fetchImpl = fetch }) {
  const removed = [];
  const kept = [];
  for (const p of pullDirs(root)) {
    const newestAt = newestPublication(p.dir);
    const closedAt = owner !== undefined ? await pullState(owner, p.project, p.number, token, fetchImpl).catch(() => undefined) : undefined;
    const verdict = decide({ now, newestAt, ttlDays, closedAt, closedDays });
    if (verdict.delete) {
      removed.push({ project: p.project, number: p.number, reason: verdict.reason });
      if (!dryRun) rmSync(p.dir, { recursive: true, force: true });
    } else {
      kept.push({ project: p.project, number: p.number, newestAt: newestAt ?? now, heads: dirs(p.dir) });
    }
  }
  if (!dryRun) writeFileSync(path.join(root, "index.html"), indexHtml(kept));
  return { removed, kept };
}

function flag(args, name, fallback) {
  const at = args.indexOf(`--${name}`);
  return at >= 0 ? args[at + 1] : fallback;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const result = await prune({
    root: path.resolve(flag(args, "root", ".")),
    ttlDays: Number(flag(args, "ttl-days", "30")),
    closedDays: Number(flag(args, "closed-days", "7")),
    owner: flag(args, "owner", undefined) || undefined,
    token: process.env.GITHUB_TOKEN,
    dryRun: args.includes("--dry-run"),
  });
  for (const r of result.removed) console.log(`${args.includes("--dry-run") ? "would delete" : "deleted"} ${r.project}/${r.number}: ${r.reason}`);
  console.log(`${result.removed.length} removed, ${result.kept.length} kept`);
}
