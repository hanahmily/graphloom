#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * Compares the draft.json files of K pr-review runs on one head (design §9.5): which issues each draft has, matched by aspect,
 * file and overlapping lines, the set Jaccard index, and whether priority and bucket (comment or judgment) agree. Reads files only;
 * runs no graph and no model. Run after `npm run build`:
 *
 *   npm run compare-drafts -w @graphloom/plugin-pr-review -- [--json] <draft.json> <draft.json> [...]
 *
 * A relative path is read from the directory npm was started in.
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const built = path.join(root, "dist", "compare.js");
const args = process.argv.slice(2);
const json = args.includes("--json");
const files = args.filter((a) => a !== "--json");
if (files.length < 2 || files.some((f) => f.startsWith("--"))) {
  process.stderr.write("usage: compare-drafts [--json] <draft.json> <draft.json> [...]\n");
  process.exit(2);
}
if (!existsSync(built)) {
  process.stderr.write("dist/compare.js is missing: run `npm run build -w @graphloom/plugin-pr-review` first\n");
  process.exit(2);
}
const { compareDrafts, comparedDraft, comparisonText } = await import(pathToFileURL(built).href);
const base = process.env.INIT_CWD ?? process.cwd();
try {
  const drafts = files.map((f) => {
    const full = path.resolve(base, f);
    return comparedDraft(f, JSON.parse(readFileSync(full, "utf8")));
  });
  const c = compareDrafts(drafts);
  process.stdout.write(json ? `${JSON.stringify(c, null, 2)}\n` : comparisonText(c));
} catch (err) {
  process.stderr.write(`compare-drafts: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
}
