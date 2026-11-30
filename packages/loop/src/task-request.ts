// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/** The longest request a template may expand to. */
export const MAX_EXPANDED_REQUEST_CHARS = 4000;

export class TaskRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TaskRequestError";
  }
}

type Token = { kind: "text"; text: string } | { kind: "key" } | { kind: "args" };

/** A character below 0x20 (newline and tab included) or DEL. */
export function hasControlCharacter(value: string): boolean {
  // eslint-disable-next-line no-control-regex
  return /[\u0000-\u001f\u007f]/.test(value);
}

function controlPosition(value: string): number {
  // eslint-disable-next-line no-control-regex
  return value.search(/[\u0000-\u001f\u007f]/);
}

/**
 * Tokenize a request template in one pass. `{{` is a literal `{`, `}}` a literal `}`, `{key}` and `{args}` are the only
 * placeholders; any other brace, nested or unbalanced, is refused with its position (0-based, in UTF-16 units).
 */
function tokenize(template: string): Token[] {
  const tokens: Token[] = [];
  let text = "";
  const flush = () => { if (text !== "") { tokens.push({ kind: "text", text }); text = ""; } };
  let i = 0;
  while (i < template.length) {
    const c = template[i]!;
    if (c === "{") {
      if (template[i + 1] === "{") { text += "{"; i += 2; continue; }
      if (template.startsWith("{key}", i)) { flush(); tokens.push({ kind: "key" }); i += 5; continue; }
      if (template.startsWith("{args}", i)) { flush(); tokens.push({ kind: "args" }); i += 6; continue; }
      const close = template.indexOf("}", i);
      const nested = template.indexOf("{", i + 1);
      if (close < 0 || (nested >= 0 && nested < close)) throw new TaskRequestError(`task.request has an unbalanced "{" at position ${i}; write "{{" for a literal brace`);
      throw new TaskRequestError(`task.request has the placeholder ${JSON.stringify(template.slice(i, close + 1))} at position ${i}; only {key} and {args} are replaced`);
    }
    if (c === "}") {
      if (template[i + 1] === "}") { text += "}"; i += 2; continue; }
      throw new TaskRequestError(`task.request has an unbalanced "}" at position ${i}; write "}}" for a literal brace`);
    }
    text += c;
    i += 1;
  }
  flush();
  return tokens;
}

/** Refuse a template the expansion would refuse: control characters, a stray or unknown brace. Pure. */
export function checkTaskRequestTemplate(template: string): void {
  const at = controlPosition(template);
  if (at >= 0) throw new TaskRequestError(`task.request must not contain a control character (found U+${template.charCodeAt(at).toString(16).toUpperCase().padStart(4, "0")} at position ${at})`);
  tokenize(template);
}

/**
 * A task request from a template and a candidate: one left-to-right pass, `{key}` replaced by the candidate's subject key
 * and `{args}` by its task arguments joined with a space. Substituted text is inserted literally and never scanned again,
 * so braces in a key or argument stay braces. A key or argument with a control character, or an expansion longer than
 * MAX_EXPANDED_REQUEST_CHARS, is refused (the caller records the candidate as blocked). Pure.
 */
export function expandTaskRequest(template: string, candidate: { key: string; args: readonly string[] }): string {
  checkTaskRequestTemplate(template);
  const values = [candidate.key, ...candidate.args];
  for (const [index, value] of values.entries()) {
    if (typeof value !== "string") throw new TaskRequestError("a candidate key and its arguments must be strings");
    const at = controlPosition(value);
    if (at >= 0) throw new TaskRequestError(`candidate ${index === 0 ? "key" : `argument ${index - 1}`} contains a control character (U+${value.charCodeAt(at).toString(16).toUpperCase().padStart(4, "0")} at position ${at})`);
  }
  const args = candidate.args.join(" ");
  let out = "";
  for (const token of tokenize(template)) out += token.kind === "text" ? token.text : token.kind === "key" ? candidate.key : args;
  if (out.length > MAX_EXPANDED_REQUEST_CHARS) throw new TaskRequestError(`the expanded request is ${out.length} characters, more than ${MAX_EXPANDED_REQUEST_CHARS}`);
  if (out.trim() === "") throw new TaskRequestError("the expanded request is empty");
  return out;
}
