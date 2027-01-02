// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * Stage-agnostic pieces shared by the code-review ledger (findings.ts) and the
 * plan-review ledger (plan-findings.ts): quote verification against observed
 * file bytes, and the finding-verification-v1 result both verifiers return.
 */

/** A line of a candidate file, as a verifier quotes it. */
export interface Quote {
  path: string;
  line: number;
  text: string;
}

export type Verdict = "confirmed" | "refuted" | "uncertain";
const VERDICTS: readonly Verdict[] = ["confirmed", "refuted", "uncertain"];

export const PRIOR_STATUSES = ["resolved", "still_present", "withdrawn"] as const;
export type PriorStatus = (typeof PRIOR_STATUSES)[number];

/** Quotes a refutation may pin; the verifier is told the same bound. */
export const MAX_REFUTATION_QUOTES = 3;
/** Shorter quotes match too easily to disprove anything. */
const MIN_QUOTE_CHARS = 8;
/** How far a quote may sit from the line it cites. */
const QUOTE_WINDOW = 3;

export type FileIndex = Map<string, string>;
const fileKey = (digest: string, path: string) => `${digest}\n${path}`;

/** Observed file bytes by candidate and path; a file's bytes on one candidate never change. */
export function fileIndex(evidence: readonly { kind: string; candidateDigest?: string; payload?: unknown }[]): FileIndex {
  const files: FileIndex = new Map();
  for (const e of evidence) {
    const payload = e.payload as { path?: unknown; bytes?: unknown } | undefined;
    if (e.kind === "file" && e.candidateDigest !== undefined && typeof payload?.path === "string") {
      files.set(fileKey(e.candidateDigest, payload.path), String(payload.bytes ?? ""));
    }
  }
  return files;
}

/**
 * A repository file path the controller can observe: relative, no `.` or `..`
 * segment, outside `.git`, and naming a file by its extension, since observing
 * a directory or an escaping path stops the run.
 */
export function observablePath(p: string): boolean {
  if (!/^[A-Za-z0-9_./-]+$/.test(p)) return false;
  const parts = p.split("/");
  if (parts.some((s) => s === "" || s === "." || s === ".." || s === ".git")) return false;
  return parts.at(-1)!.indexOf(".", 1) > 0;
}

const collapse = (s: string) => s.replace(/\s+/g, " ").trim();

/** The quote's text, whitespace collapsed, is on a line within three of the one it cites. */
export function quoteMatches(q: Quote, bytes: string): boolean {
  const text = collapse(q.text);
  if (text.length < MIN_QUOTE_CHARS || q.line < 1) return false;
  const lines = bytes.split("\n");
  for (let i = Math.max(1, q.line - QUOTE_WINDOW); i <= Math.min(lines.length, q.line + QUOTE_WINDOW); i += 1) {
    if (collapse(lines[i - 1]!).includes(text)) return true;
  }
  return false;
}

/** "match", "mismatch", or the paths still to observe on `digest`; always "mismatch" when there is no candidate yet to check against. */
export function checkQuotes(quotes: Quote[], digest: string | undefined, files: FileIndex): "match" | "mismatch" | string[] {
  if (digest === undefined) return "mismatch";
  const missing: string[] = [];
  for (const q of quotes) {
    if (!observablePath(q.path)) return "mismatch";
    const bytes = files.get(fileKey(digest, q.path));
    if (bytes === undefined) {
      if (!missing.includes(q.path)) missing.push(q.path);
    } else if (!quoteMatches(q, bytes)) {
      return "mismatch";
    }
  }
  return missing.length > 0 ? missing : "match";
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

const QUOTE_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["path", "line", "text"],
  properties: { path: { type: "string" }, line: { type: "integer" }, text: { type: "string" } },
};

/** The verification contract's name: v2 adds whether a verdict turns on the design, and the ruling a refutation cites. */
export const VERIFICATION_CONTRACT = "finding-verification-v2";

/**
 * The verifier's result (finding-verification-v2): every property required,
 * none extra. Over v1 each verdict adds `designLevel` (the claim turns on the
 * project's design, not on the code), `designBasis` (the design statement or
 * decision it turns on, empty when not design-level) and `ruling` (the design
 * ruling a refutation cites, `R<n>`, empty when none). Since issue-fix 0.18.0
 * it adds `behavioral` (the finding is about runtime behaviour a test can
 * show: wrong output, a crash, a race, a leak, error handling), under the same
 * name: a run keeps the contracts it pinned at intake, so a run moved onto
 * 0.18 with `--update-plugin` keeps the schema without `behavioral`, its
 * verifier never judges a finding behavioral, and its findings keep the
 * handling they had (docs/design-issue-fix-graph.md, "Test-first fixes of
 * behavioral findings").
 */
export const VERIFICATION_SCHEMA = JSON.stringify({
  type: "object",
  additionalProperties: false,
  required: ["verdicts"],
  properties: {
    verdicts: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["finding", "verdict", "reason", "quotes", "behavioral", "designLevel", "designBasis", "ruling", "pinnedTest"],
        properties: {
          finding: { type: "string" },
          verdict: { type: "string", enum: VERDICTS },
          reason: { type: "string" },
          quotes: { type: "array", items: QUOTE_SCHEMA },
          behavioral: { type: "boolean" },
          designLevel: { type: "boolean" },
          designBasis: { type: "string" },
          ruling: { type: "string" },
          pinnedTest: { type: "string" },
        },
      },
    },
  },
});

/** One verdict as the ledger reads it; a v1 verdict has no design fields and is not design-level; a v1 or v2 verdict is not behavioral. */
export interface ParsedVerdict {
  verdict: Verdict;
  reason: string;
  quotes: Quote[];
  /** The finding is about runtime behaviour a test can show (since 0.18.0); never together with `designLevel`. */
  behavioral?: boolean;
  designLevel?: boolean;
  designBasis?: string;
  /** The ruling a refutation cites, `R<n>`. */
  ruling?: string;
  /**
   * The pinned regression test file fixing the finding must change, "" when none (since 0.50.0). Undefined in a run that
   * pinned the result contract before the field was added: the verifier was never asked.
   */
  pinnedTest?: string;
}

/** The verifier's verdicts by finding; conflicting verdicts for one finding count as uncertain. */
export function parseVerification(output: unknown): { verdicts: Map<string, ParsedVerdict> } | { problem: string } {
  const list = object(output)?.verdicts;
  if (!Array.isArray(list)) return { problem: "the verifier returned no verdicts" };
  const verdicts = new Map<string, ParsedVerdict>();
  for (const raw of list) {
    const v = object(raw);
    const verdict = VERDICTS.find((x) => x === v?.verdict);
    if (v === undefined || typeof v.finding !== "string" || verdict === undefined) continue;
    const quotes = (Array.isArray(v.quotes) ? v.quotes : []).flatMap((q) => {
      const o = object(q);
      return o !== undefined && typeof o.path === "string" && typeof o.text === "string" && Number.isInteger(o.line) ? [{ path: o.path, line: o.line as number, text: o.text }] : [];
    });
    const id = v.finding.trim();
    const earlier = verdicts.get(id);
    const reason = String(v.reason ?? "");
    const designLevel = v.designLevel === true;
    const design = {
      // A design-level finding is never behavioral: it keeps going to Arbitrate.
      ...(v.behavioral === true && !designLevel ? { behavioral: true } : {}),
      ...(designLevel ? { designLevel: true, designBasis: typeof v.designBasis === "string" ? v.designBasis.trim() : "" } : {}),
      ...(typeof v.pinnedTest === "string" ? { pinnedTest: v.pinnedTest.trim() } : {}),
      ...(typeof v.ruling === "string" && /^R\d+$/.test(v.ruling.trim()) ? { ruling: v.ruling.trim() } : {}),
    };
    verdicts.set(
      id,
      earlier === undefined
        ? { verdict, reason, quotes, ...design }
        : earlier.verdict === verdict
          ? earlier
          : { verdict: "uncertain", reason: "the verifier gave conflicting verdicts", quotes: [] },
    );
  }
  return { verdicts };
}

/** A quote of a pinned text matches when, whitespace collapsed and at least eight characters long, it appears in that text. */
export function quoteInText(quote: string, text: string): boolean {
  const q = collapse(quote);
  return q.length >= MIN_QUOTE_CHARS && collapse(text).includes(q);
}

export function clip(text: string, max: number): string {
  const t = text.trim();
  return t.length <= max ? t : `${t.slice(0, max)}…`;
}
