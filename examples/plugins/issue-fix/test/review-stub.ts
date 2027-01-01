// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * What the test controllers answer for the Review stage's groundwork (src/review-aspects.ts): the change listing, the rule
 * file writes, the base reads and the static tools. The static tools run for real (gometrics with `go`, tsmetrics with this
 * plugin's build) over the observed bytes, except for a batch of empty files, whose document is written here; the base reads
 * find nothing, so a modified function's base is reported unknown.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseHunkFile } from "../src/kit/metrics/hunks.js";
import { isTestPath, languageOf } from "../src/kit/metrics/record.js";

/** This plugin's directory: where `tools/gometrics` and `dist/metrics/tsmetrics-cli.js` are. */
export const PLUGIN_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
export const BASE_SHA = "b".repeat(40);

export interface StubResult {
  exitCode?: number;
  report?: string;
  stdout?: string;
  stderr?: string;
}

/**
 * A change listing: each changed path with its status, for a modified file its hunk headers (`@@ -a,b +c,d @@`), and the size
 * of each file there is, from `read` (a file it has no text for is not there).
 */
export function changeReport(paths: Array<{ path: string; status: "A" | "M" | "D" | "?"; hunks?: string[] }>, read: (p: string) => string | undefined, base = BASE_SHA): string {
  const lines = [`# base ${base}`, "# status", ...paths.filter((p) => p.status !== "?").map((p) => `${p.status}\t${p.path}`), "# untracked", ...paths.filter((p) => p.status === "?").map((p) => p.path), "# hunks"];
  for (const p of paths) {
    if (p.status !== "M" || (p.hunks ?? []).length === 0) continue;
    lines.push(`+++ b/${p.path}`, ...p.hunks!);
  }
  lines.push("# sizes");
  for (const p of paths) {
    const text = p.status === "D" ? undefined : read(p.path);
    if (text !== undefined) lines.push(`${String(Buffer.byteLength(text, "utf8")).padStart(6)} ${p.path}`);
  }
  return `${lines.join("\n")}\n# end\n`;
}

/** A modified file's one hunk over its whole head text: every line of it changed. */
export const wholeHunk = (text: string): string => {
  const n = Math.max(1, text.split("\n").length - (text.endsWith("\n") ? 1 : 0));
  return `@@ -1,${n} +1,${n} @@`;
};

/** The answer to one groundwork command, or undefined when it is not one. `read` gives a path's observed bytes. */
export function groundworkAnswer(c: { id: string; argv: string[] }, read: (p: string) => string | undefined, listing: () => string): StubResult | undefined {
  if (c.id === "change-files") return { report: listing() };
  if (c.id === "change-diff") return { stdout: "lines=12\nfiles=3\nopaque=0\n" };
  if (c.id.startsWith("change-text-")) {
    // tail -c +<start> <path> | head -c <length>
    const [start, p, length] = [Number(c.argv[4]), c.argv[5]!, Number(c.argv[6])];
    return { report: Buffer.from(read(p) ?? "", "utf8").subarray(start - 1, start - 1 + length).toString("base64") };
  }
  if (c.id.startsWith("review-rules-")) return { stdout: "written\n" };
  if (c.id.startsWith("base-defs-")) return { report: "# end\n" };
  if (c.id.startsWith("search-") || c.id.startsWith("cand-")) return { report: "" };
  if (c.id.startsWith("base-file-")) return { exitCode: 128, stderr: "fatal: path not in the base commit\n" };
  if (c.id.startsWith("static-")) return staticAnswer(c.argv, read);
  return undefined;
}

/** A static tool's document: written for a batch of empty files, else the tool's own over the observed bytes. */
function staticAnswer(argv: string[], read: (p: string) => string | undefined): StubResult {
  const n = Number(argv[4]);
  const hunks = parseHunkFile(argv.slice(5, 5 + n).join(""));
  const paths = [...hunks.keys()];
  const language = argv[5 + n] === "go" ? "go" : "typescript";
  if (paths.every((p) => (read(p) ?? "").trim() === "")) {
    const files = paths.filter((p) => languageOf(p) === language).map((p) => ({ path: p, language, test: isTestPath(p), functions: [] }));
    return { report: JSON.stringify({ schema: "graphloom-metrics-v1", tool: language === "go" ? "gometrics" : "tsmetrics", records: [], files, skipped: [] }) };
  }
  const head = mkdtempSync(path.join(tmpdir(), "issue-fix-head-"));
  try {
    for (const p of paths) {
      mkdirSync(path.dirname(path.join(head, p)), { recursive: true });
      // An empty observed Go file (a test's placeholder) declares nothing; the tool needs a package clause to parse it.
      const text = read(p) ?? "";
      writeFileSync(path.join(head, p), text.trim() === "" && p.endsWith(".go") ? "package stub\n" : text);
    }
    const out = path.join(head, ".report");
    const r = spawnSync(argv[0]!, argv.slice(1), { cwd: head, encoding: "utf8", env: { ...process.env, GRAPHLOOM_REPORT_FILE: out } });
    if (r.status !== 0) return { exitCode: r.status ?? 1, stderr: r.stderr };
    return { report: readFileSync(out, "utf8") };
  } finally {
    rmSync(head, { recursive: true, force: true });
  }
}

/** The aspect a review job's assignment asks for. */
export const assignedAspect = (assignment: string): string => /Your result: `aspect` "([a-z]+)"/.exec(assignment)?.[1] ?? "all";

/** A review result with the job's aspect, which the canned results of these tests do not carry. */
export function withAspect(output: unknown, aspect: string): unknown {
  if (output === null || typeof output !== "object") return output;
  const o = output as Record<string, unknown>;
  return { leads: [], ...o, aspect: o.aspect ?? aspect };
}
