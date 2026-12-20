// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

// The expiry script of examples/pr-reports-repo (docs/design-pr-review-graph.md §6.11.1): TTL, closed pull requests, the index page.
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoDir = path.resolve(here, "../../../examples/pr-reports-repo");
interface Prune {
  decide(i: { now: number; newestAt?: number; ttlDays: number; closedAt?: number; closedDays: number }): { delete: boolean; reason: string };
  indexHtml(entries: Array<{ project: string; number: number; newestAt: number; heads: string[] }>): string;
  prune(o: { root: string; ttlDays?: number; closedDays?: number; owner?: string; dryRun?: boolean; now?: number; fetchImpl?: unknown }): Promise<{ removed: Array<{ project: string; number: number; reason: string }>; kept: unknown[] }>;
}
const script = (await import(pathToFileURL(path.join(repoDir, "scripts/prune.mjs")).href)) as Prune;

const DAY = 86_400_000;
const NOW = Date.parse("2026-12-20T00:00:00Z");
const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

async function site(pulls: Array<{ project: string; number: number; ageDays: number; heads?: string[] }>): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "gl-reports-"));
  dirs.push(root);
  for (const p of pulls) {
    const heads = p.heads ?? ["0123456789ab"];
    for (const h of heads) {
      await mkdir(path.join(root, p.project, String(p.number), h), { recursive: true });
      await writeFile(path.join(root, p.project, String(p.number), h, "review.html"), "<p>x</p>");
    }
    const at = new Date(NOW - p.ageDays * DAY).toISOString();
    await writeFile(path.join(root, p.project, String(p.number), "index.json"), JSON.stringify({ heads: heads.map((name) => ({ name, publishedAt: at })) }));
  }
  return root;
}
const github = (states: Record<string, { state: string; closed_at?: string }>) => async (url: string) => {
  const n = url.split("/").at(-1)!;
  const pr = states[n];
  return pr === undefined ? { ok: false, json: async () => ({}) } : { ok: true, json: async () => pr };
};

describe("the reports repository's expiry", () => {
  it("decides by the TTL, then by how long a pull request has been closed", () => {
    expect(script.decide({ now: NOW, newestAt: NOW - 31 * DAY, ttlDays: 30, closedDays: 7 })).toMatchObject({ delete: true });
    expect(script.decide({ now: NOW, newestAt: NOW - 29 * DAY, ttlDays: 30, closedDays: 7 })).toMatchObject({ delete: false });
    expect(script.decide({ now: NOW, newestAt: NOW - DAY, ttlDays: 30, closedAt: NOW - 8 * DAY, closedDays: 7 })).toMatchObject({ delete: true });
    expect(script.decide({ now: NOW, newestAt: NOW - DAY, ttlDays: 30, closedAt: NOW - 6 * DAY, closedDays: 7 })).toMatchObject({ delete: false });
    // A directory with no recorded time is never deleted by guessing.
    expect(script.decide({ now: NOW, ttlDays: 30, closedDays: 7 })).toMatchObject({ delete: false });
  });

  it("deletes the pull requests past the TTL, keeps the others, and writes the front page of what is left", async () => {
    const root = await site([{ project: "banyandb", number: 1, ageDays: 40 }, { project: "banyandb", number: 2, ageDays: 3, heads: ["aaaaaaaaaaaa", "bbbbbbbbbbbb"] }, { project: "other", number: 9, ageDays: 31 }]);
    const out = await script.prune({ root, now: NOW });
    expect(out.removed.map((r) => `${r.project}/${r.number}`).sort()).toEqual(["banyandb/1", "other/9"]);
    expect(await readdir(path.join(root, "banyandb"))).toEqual(["2"]);
    const html = await readFile(path.join(root, "index.html"), "utf8");
    expect(html).toContain('href="banyandb/2/aaaaaaaaaaaa/review.html"');
    expect(html).not.toContain("banyandb/1/");
  });

  it("deletes a pull request closed longer ago than the grace, from the public state, and keeps an open or recently closed one", async () => {
    const root = await site([{ project: "r", number: 1, ageDays: 2 }, { project: "r", number: 2, ageDays: 2 }, { project: "r", number: 3, ageDays: 2 }, { project: "r", number: 4, ageDays: 2 }]);
    const closed = (daysAgo: number) => ({ state: "closed", closed_at: new Date(NOW - daysAgo * DAY).toISOString() });
    const fetchImpl = github({ "1": closed(10), "2": closed(2), "3": { state: "open" } });
    const out = await script.prune({ root, owner: "acme", now: NOW, fetchImpl });
    // Pull request 4 is unknown to GitHub (404): never deleted for that.
    expect(out.removed.map((r) => r.number)).toEqual([1]);
    expect((await readdir(path.join(root, "r"))).sort()).toEqual(["2", "3", "4"]);
  });

  it("without an owner the closed rule is off; a dry run deletes nothing", async () => {
    const root = await site([{ project: "r", number: 1, ageDays: 40 }]);
    const out = await script.prune({ root, now: NOW, dryRun: true, fetchImpl: () => { throw new Error("no request without an owner"); } });
    expect(out.removed).toHaveLength(1);
    expect(await readdir(path.join(root, "r"))).toEqual(["1"]);
  });

  it("escapes every name in the front page", () => {
    const html = script.indexHtml([{ project: '"><script>x</script>', number: 1, newestAt: NOW, heads: ["<b>"] }]);
    expect(html).not.toContain("<script>x");
    expect(html).not.toContain("<b>");
  });

  it("ships the workflow with the knobs the README names", async () => {
    const yml = await readFile(path.join(repoDir, ".github/workflows/prune.yml"), "utf8");
    for (const word of ["TTL_DAYS", "CLOSED_DAYS", "SOURCE_OWNER", "schedule", "workflow_dispatch", "git push --force"]) expect(yml).toContain(word);
    await expect(readFile(path.join(repoDir, ".nojekyll"), "utf8")).resolves.toBe("");
  });
});
