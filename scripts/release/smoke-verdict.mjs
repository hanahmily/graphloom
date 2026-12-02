#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * Judges a smoke rehearsal's report (release design §6 step 8.4): `ready` passes; `inconclusive`
 * passes only when its one cause is that the harness CLIs are not on the smoke's stripped PATH,
 * that is, every boundary passed except B2, which is unverified because a CLI's help could not be
 * read. Anything else (not-ready, another boundary unverified or failed, a B2 note of another kind)
 * fails, naming what fell short.
 *
 *   node scripts/release/smoke-verdict.mjs <rehearse.json> <label>
 */

import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

/** The harness CLI notes B2 writes when it cannot read a CLI's help. */
const MISSING_CLI = /^[a-z-]+: .+ --help could not be read$/;

/** Returns undefined when the report passes, else why it does not. */
export function smokeVerdictProblem(report) {
  const verdict = report?.verdict;
  if (verdict === "ready") return undefined;
  if (verdict !== "inconclusive") return `verdict is ${JSON.stringify(verdict)}, not ready or inconclusive`;
  const boundaries = report.boundaries;
  if (boundaries === null || typeof boundaries !== "object") return "an inconclusive report names no boundaries";
  const short = [];
  for (const [id, b] of Object.entries(boundaries)) {
    if (b?.status === "passed") continue;
    const notes = Array.isArray(b?.notes) ? b.notes : [];
    if (id === "B2" && b?.status === "unverified" && notes.length > 0 && notes.every((n) => typeof n === "string" && MISSING_CLI.test(n))) continue;
    short.push(`${id} ${b?.status ?? "missing"}${notes.length > 0 ? ` (${notes.join("; ")})` : ""}`);
  }
  if (short.length > 0) return `inconclusive for a reason other than the harness CLIs missing from the smoke PATH: ${short.join(", ")}`;
  return undefined;
}

const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const [file, label = "smoke"] = process.argv.slice(2);
  if (file === undefined) {
    console.error("usage: smoke-verdict.mjs <rehearse.json> [label]");
    process.exit(2);
  }
  let report;
  try {
    report = JSON.parse(readFileSync(file, "utf8"));
  } catch (e) {
    console.error(`graphloom rehearse --offline (${label}): unreadable report: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  }
  const problem = smokeVerdictProblem(report);
  if (problem !== undefined) {
    console.error(`graphloom rehearse --offline (${label}): ${problem}`);
    process.exit(1);
  }
  console.log(`rehearse --offline (${label}): ${report.verdict}${report.verdict === "inconclusive" ? " (only the harness CLIs are absent from the smoke PATH)" : ""}`);
}
