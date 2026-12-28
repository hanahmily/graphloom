// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * The export's neutralizer (docs/design-typescript-core.md §11.2). It rewrites a run state's private text and keeps its
 * structure: every object key, array, number and boolean stays, and every string stays a string (a neutral one), so a graph
 * reads the fixture as it read the run.
 *
 * Three rules, in this order:
 *  1. a value under a redacted key (`body`, `title`, `request`, ... plus the caller's) becomes `[redacted: <key>]`;
 *  2. the caller's literal replacements (repository names, logins, the issue number, as text and as a number) apply, longest first;
 *  3. patterns: emails, tokens, absolute home paths and mounted drive paths.
 *
 * The same function checks a fixture: a string it would still change is private text left behind.
 */

/** Keys whose string values carry what people wrote (issue and pull request texts, the task's request, comments). */
export const DEFAULT_REDACT_KEYS: readonly string[] = ["body", "bodyText", "title", "request", "comment", "commentBody", "message_body"];

export const EMAIL = "user@example.invalid";
export const TOKEN = "[redacted-token]";
export const HOME_USER = "user";
export const MOUNT_DIR = "/work/dir";

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g;
const TOKEN_RES: readonly RegExp[] = [
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bsk-[A-Za-z0-9_-]{20,}/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{20,}/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
];
/** `/home/<name>` and `/Users/<name>` (and the Windows spelling); the neutral name is left alone. */
const HOME_RES: ReadonlyArray<[RegExp, string]> = [
  [/\/home\/(?!user(?![A-Za-z0-9._-]))[^/\s"'`:;,)\\]+/g, `/home/${HOME_USER}`],
  [/\/Users\/(?!user(?![A-Za-z0-9._-]))[^/\s"'`:;,)\\]+/g, `/Users/${HOME_USER}`],
  [/[A-Za-z]:\\Users\\(?!user(?![A-Za-z0-9._-]))[^\\\s"'`]+/g, `C:\\Users\\${HOME_USER}`],
];
/** A drive mounted under WSL (`/mnt/d/project`): the first directory below it is a name of the operator's. */
const MOUNT_RE = /\/mnt\/[a-z]\/[^/\s"'`:;,)\\]+/g;

export interface SanitizeOptions {
  /** Literal replacements, `[from, to]`; longer `from` first. A number-only `from` matches whole tokens only. */
  replace?: ReadonlyArray<readonly [string, string]>;
  /** Keys redacted besides DEFAULT_REDACT_KEYS. */
  redactKeys?: readonly string[];
  /** Defaults to leave readable, for a graph whose decision reads one of those keys. */
  keepKeys?: readonly string[];
}

export interface Sanitizer {
  /** The value with private text neutralized, as a copy. */
  value<T>(input: T): T;
  /** One string, as a value outside any redacted key. */
  text(input: string): string;
  /** How often each literal replacement matched, for the export's report. */
  counts(): Record<string, number>;
  /** The keys whose string values this sanitizer redacts, sorted. */
  redactedKeys(): string[];
}

export const placeholder = (key: string): string => `[redacted: ${key}]`;

function literal(from: string): RegExp {
  const escaped = from.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // A bare number or word must not match inside a longer token, such as a hex digest that happens to contain it.
  return /^[A-Za-z0-9]+$/.test(from) ? new RegExp(`(?<![A-Za-z0-9])${escaped}(?![A-Za-z0-9])`, "g") : new RegExp(escaped, "g");
}

export function createSanitizer(options: SanitizeOptions = {}): Sanitizer {
  const redact = new Set([...DEFAULT_REDACT_KEYS, ...(options.redactKeys ?? [])].filter((k) => !(options.keepKeys ?? []).includes(k)));
  const pairs = [...(options.replace ?? [])]
    .sort((a, b) => b[0].length - a[0].length)
    .map(([from, to]) => ({ from, to, re: literal(from) }));
  const counted: Record<string, number> = {};

  const text = (input: string): string => {
    let out = input;
    for (const { from, to, re } of pairs) {
      out = out.replace(re, () => {
        counted[from] = (counted[from] ?? 0) + 1;
        return to;
      });
    }
    for (const re of TOKEN_RES) out = out.replace(re, TOKEN);
    out = out.replace(EMAIL_RE, EMAIL);
    for (const [re, to] of HOME_RES) out = out.replace(re, to);
    return out.replace(MOUNT_RE, MOUNT_DIR);
  };

  // An issue number is a number in a structured read (`"number": 14472`) and text elsewhere: both follow the replacement.
  const numeric = new Map(pairs.filter((p) => /^\d+$/.test(p.from) && /^\d+$/.test(p.to)).map((p) => [Number(p.from), p]));

  const walk = (input: unknown, key?: string): unknown => {
    if (typeof input === "number") {
      const hit = numeric.get(input);
      if (hit === undefined) return input;
      counted[hit.from] = (counted[hit.from] ?? 0) + 1;
      return Number(hit.to);
    }
    if (typeof input === "string") return key !== undefined && redact.has(key) && input !== "" ? placeholder(key) : text(input);
    if (Array.isArray(input)) return input.map((v) => walk(v, key));
    if (input !== null && typeof input === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(input as Record<string, unknown>)) out[text(k)] = walk(v, k);
      return out;
    }
    return input;
  };

  return { value: <T>(input: T): T => walk(input) as T, text, counts: () => ({ ...counted }), redactedKeys: () => [...redact].sort() };
}
