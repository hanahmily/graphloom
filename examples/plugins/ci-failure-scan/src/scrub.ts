// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * Scrubbing a job log's text (docs/design-ci-failure-graph.md §3.2). GitHub masks the secrets a workflow registers as `***`;
 * the executor (`graphloom.github/get-job-log`) already removes token shapes, and this is the plugin's own pass over what it
 * keeps, so the excerpts it records and shows never depend on that alone. The two share rules, not code: a plugin cannot import
 * the executor package, and a test holds this one to the same cases.
 */

export const TIMESTAMP = /^\uFEFF?\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z ?/;

const TOKEN_SHAPES: RegExp[] = [
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bnpm_[A-Za-z0-9]{30,}\b/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /\b[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s/:@]+:[^\s/@]+@/g,
];
const AUTHORIZATION = /\bAuthorization\s*[:=].*$/i;
const SECRET_KEY = /\b[A-Za-z0-9_.-]*(?:TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTH|API_?KEY|PRIVATE_?KEY|ACCESS_?KEY|SESSION)[A-Za-z0-9_.-]*\s*[:=]\s*\S.*$/i;
/** An environment dump line: `NAME=value` from `env`, `printenv` or a `set -x` trace of an assignment. */
const ENV_LINE = /^\s*(?:\++ )?(?:export )?[A-Z_][A-Z0-9_]*=\S/;
const KEY_BEGIN = /-----BEGIN [A-Z ]*PRIVATE KEY-----/;
const KEY_END = /-----END [A-Z ]*PRIVATE KEY-----/;

export const SCRUBBED = "[scrubbed]";

/** Scrubs one line at a time; a private key block spans lines, so it keeps that state. */
export class LineScrubber {
  private inKey = false;

  scrub(line: string): string {
    const stamp = TIMESTAMP.exec(line)?.[0] ?? "";
    let body = line.slice(stamp.length);
    if (this.inKey) {
      if (KEY_END.test(body)) this.inKey = false;
      return `${stamp}${SCRUBBED}`;
    }
    if (KEY_BEGIN.test(body)) {
      this.inKey = !KEY_END.test(body);
      return `${stamp}${SCRUBBED}`;
    }
    if (ENV_LINE.test(body)) return `${stamp}${SCRUBBED}`;
    body = body.replace(AUTHORIZATION, `Authorization: ${SCRUBBED}`);
    body = body.replace(SECRET_KEY, SCRUBBED);
    for (const shape of TOKEN_SHAPES) body = body.replace(shape, (m) => (m.includes("://") ? `${m.slice(0, m.indexOf("://") + 3)}${SCRUBBED}@` : SCRUBBED));
    return `${stamp}${body}`;
  }
}


/** Scrub a whole text, one line at a time (a private key block spans lines). */
export function scrubText(text: string): string {
  const scrubber = new LineScrubber();
  return text.split("\n").map((l) => scrubber.scrub(l)).join("\n");
}
