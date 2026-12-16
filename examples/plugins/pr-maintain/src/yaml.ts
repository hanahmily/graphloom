// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * A small YAML reader for GitHub Actions workflow files (docs/design-pr-maintain.md §13.7), written for one use: the
 * trust policy must know every job's `runs-on` and `uses`. It reads the subset workflows use (block mappings and
 * sequences, compact mappings in sequence items, plain, single- and double-quoted scalars, also over several lines,
 * literal and folded block scalars, single- and multi-line flow collections, comments) and **refuses** everything else
 * with the line it stopped at: anchors, aliases and merge keys (which could bring a `runs-on` in from elsewhere), tags,
 * complex keys, directives, several documents, tabs in indentation and duplicate keys. A refusal makes a workflow "not
 * provable", so the policy holds; it never guesses. Every scalar is kept as a string (no YAML 1.1 booleans: `on` stays
 * the key `on`), an empty value is null. Pure; no dependency.
 */

export type YamlValue = string | null | YamlValue[] | YamlMap;
export interface YamlMap {
  [key: string]: YamlValue;
}

export class YamlError extends Error {
  constructor(
    message: string,
    readonly line: number,
  ) {
    super(`line ${line}: ${message}`);
    this.name = "YamlError";
  }
}

interface Line {
  /** 1-based line number in the file. */
  no: number;
  indent: number;
  /** The line without its indentation; for a sequence item rewritten in place, the item's content. */
  text: string;
}

/** Largest file read: what the contents API returns inline. */
export const MAX_YAML_BYTES = 1_000_000;

export const isMap = (v: YamlValue | undefined): v is YamlMap => v !== null && v !== undefined && typeof v === "object" && !Array.isArray(v);

/** The document, or a YamlError naming the first line it does not read. */
export function parseYaml(source: string): YamlValue {
  if (source.length > MAX_YAML_BYTES) throw new YamlError(`more than ${MAX_YAML_BYTES} characters`, 1);
  const raw = source.replace(/\r\n?/g, "\n").replace(/^﻿/, "").split("\n");
  const lines: Line[] = raw.map((text, i) => {
    const m = /^( *)(.*)$/.exec(text)!;
    return { no: i + 1, indent: m[1]!.length, text: m[2]! };
  });
  const reader = new Reader(lines);
  return reader.document();
}

const blank = (l: Line): boolean => l.text.trim() === "" || l.text.trimStart().startsWith("#");

class Reader {
  private i = 0;
  constructor(private readonly lines: Line[]) {}

  document(): YamlValue {
    let seenContent = false;
    // Directives and document markers: one optional leading `---`, nothing else.
    for (const l of this.lines) {
      if (blank(l)) continue;
      if (l.indent === 0 && /^%/.test(l.text)) throw new YamlError("YAML directives are not read", l.no);
      if (l.indent === 0 && /^(---|\.\.\.)(\s|$)/.test(l.text)) {
        if (seenContent || l.text.startsWith("...")) throw new YamlError("several YAML documents in one file are not read", l.no);
        if (l.text.slice(3).trim() !== "" && !l.text.slice(3).trim().startsWith("#")) throw new YamlError("content after --- is not read", l.no);
        l.text = "";
        seenContent = true;
        continue;
      }
      seenContent = true;
    }
    const value = this.block(0);
    this.skipBlank();
    if (this.i < this.lines.length) throw new YamlError("unexpected content", this.lines[this.i]!.no);
    return value;
  }

  private skipBlank(): void {
    while (this.i < this.lines.length && blank(this.lines[this.i]!)) this.i += 1;
  }

  /** The next line that is not blank or a comment; a structural line may not be indented with a tab. */
  private peek(): Line | undefined {
    this.skipBlank();
    const l = this.lines[this.i];
    if (l !== undefined && l.text.startsWith("\t")) throw new YamlError("a tab in indentation", l.no);
    return l;
  }

  /** A block node whose lines are indented at least `min`; null when there is none. */
  private block(min: number): YamlValue {
    const l = this.peek();
    if (l === undefined || l.indent < min) return null;
    if (isSeqItem(l.text)) return this.sequence(l.indent);
    if (splitKey(l.text, l.no) !== undefined) return this.mapping(l.indent);
    // A scalar on its own lines (a value written below its key).
    this.i += 1;
    return this.scalar(l.text, l.indent - 1, l.no);
  }

  private mapping(indent: number): YamlMap {
    const out: YamlMap = Object.create(null) as YamlMap;
    for (;;) {
      const l = this.peek();
      if (l === undefined || l.indent < indent) break;
      if (l.indent > indent) throw new YamlError("unexpected indentation", l.no);
      if (isSeqItem(l.text)) throw new YamlError("a sequence item where a mapping key was expected", l.no);
      const kv = splitKey(l.text, l.no);
      if (kv === undefined) throw new YamlError("expected `key: value`", l.no);
      if (kv.key === "<<") throw new YamlError("merge keys (<<) are not read", l.no);
      if (Object.prototype.hasOwnProperty.call(out, kv.key)) throw new YamlError(`duplicate key ${JSON.stringify(kv.key)}`, l.no);
      this.i += 1;
      out[kv.key] = this.value(kv.rest, indent, l.no);
    }
    return out;
  }

  private sequence(indent: number): YamlValue[] {
    const out: YamlValue[] = [];
    for (;;) {
      const l = this.peek();
      if (l === undefined || l.indent < indent) break;
      if (l.indent > indent) throw new YamlError("unexpected indentation", l.no);
      if (!isSeqItem(l.text)) break;
      const after = l.text.slice(1);
      const content = after.trimStart();
      if (content === "" || content.startsWith("#")) {
        this.i += 1;
        out.push(this.block(indent + 1));
        continue;
      }
      // The item's content as a line of its own, at its column: a compact mapping's later keys line up with it.
      const column = indent + 1 + (after.length - content.length);
      if (isSeqItem(content) || splitKey(content, l.no) !== undefined) {
        l.indent = column;
        l.text = content;
        out.push(this.block(column));
        continue;
      }
      this.i += 1;
      out.push(this.scalar(content, indent, l.no));
    }
    return out;
  }

  /** A mapping value: below its key when empty (also a sequence at the key's own indentation), else a scalar or a flow collection. */
  private value(rest: string, indent: number, no: number): YamlValue {
    const text = rest.trim();
    if (text === "" || text.startsWith("#")) {
      const next = this.peek();
      if (next !== undefined && next.indent === indent && isSeqItem(next.text)) return this.sequence(indent);
      return this.block(indent + 1);
    }
    return this.scalar(text, indent, no);
  }

  /** A scalar or flow collection starting with `text` (already consumed); continuation lines must be indented more than `parent`. */
  private scalar(text: string, parent: number, no: number): YamlValue {
    const first = text[0]!;
    if (first === "&" || first === "*") throw new YamlError("anchors and aliases are not read", no);
    if (first === "!") throw new YamlError("tags are not read", no);
    if (first === "?" && (text.length === 1 || text[1] === " ")) throw new YamlError("complex keys are not read", no);
    if (first === "@" || first === "`") throw new YamlError(`a reserved indicator ${first}`, no);
    if (first === "|" || first === ">") return this.blockScalar(text, parent, no);
    if (first === '"' || first === "'") {
      let source = text;
      for (;;) {
        const q = readQuoted(source, 0, no);
        if (q !== undefined) {
          const tail = source.slice(q.end).trim();
          if (tail !== "" && !tail.startsWith("#")) throw new YamlError("content after a quoted scalar", no);
          return q.value;
        }
        const next = this.lines[this.i];
        if (next === undefined) throw new YamlError("an unterminated quoted scalar", no);
        if (next.text.trim() !== "" && next.indent <= parent) throw new YamlError("a quoted scalar's continuation is not indented", next.no);
        // An escaped line break (a double-quoted line ending in an odd run of backslashes) joins with nothing between.
        const escapedBreak = first === '"' && /(?:^|[^\\])(?:\\\\)*\\$/.test(source);
        if (escapedBreak) source = source.slice(0, -1) + next.text.trim();
        else {
          source = source.replace(/[ \t]+$/, "");
          source += next.text.trim() === "" ? "\n" : `${source.endsWith("\n") ? "" : " "}${next.text.trim()}`;
        }
        this.i += 1;
      }
    }
    if (first === "[" || first === "{") {
      let source = stripComment(text);
      while (!balanced(source, no)) {
        const next = this.lines[this.i];
        if (next === undefined) throw new YamlError("an unterminated flow collection", no);
        if (!blank(next) && next.indent <= parent) throw new YamlError("a flow collection's continuation is not indented", next.no);
        this.i += 1;
        if (!blank(next)) source += ` ${stripComment(next.text)}`;
      }
      return new Flow(source, no).whole();
    }
    // A plain scalar, folded over the more indented lines that follow it.
    const parts = [stripComment(text)];
    if (text.includes(" #") && parts[0] !== text.trim()) {
      if (/:(\s|$)/.test(parts[0]!)) throw new YamlError("a plain scalar holding `: ` (a mapping where a value was expected)", no);
      return checkPlain(parts[0]!, no);
    }
    for (;;) {
      const next = this.lines[this.i];
      if (next === undefined || next.text.trim() === "" || next.text.trimStart().startsWith("#") || next.indent <= parent) break;
      parts.push(stripComment(next.text));
      this.i += 1;
    }
    const after = this.peek();
    if (after !== undefined && after.indent > parent && after.no > no) throw new YamlError("unexpected indentation after a plain scalar", after.no);
    const joined = parts.join(" ");
    // YAML allows no `: ` in a block plain scalar (a mapping value is not allowed there): a line folded in by mistake is refused.
    if (/:(\s|$)/.test(joined)) throw new YamlError("a plain scalar holding `: ` (a mapping where a value was expected)", no);
    return checkPlain(joined, no);
  }

  private blockScalar(header: string, parent: number, no: number): string {
    const m = /^([|>])([1-9])?([+-])?([1-9])?\s*(#.*)?$/.exec(header);
    if (m === null || (m[2] !== undefined && m[4] !== undefined)) throw new YamlError(`a block scalar header ${JSON.stringify(header)} is not read`, no);
    const explicit = m[2] ?? m[4];
    const body: Line[] = [];
    while (this.i < this.lines.length) {
      const l = this.lines[this.i]!;
      if (l.text.trim() !== "" && l.indent <= parent) break;
      body.push(l);
      this.i += 1;
    }
    while (body.length > 0 && body.at(-1)!.text.trim() === "") body.pop();
    if (body.length === 0) return "";
    const contentIndent = explicit !== undefined ? parent + Number(explicit) : body.find((l) => l.text.trim() !== "")!.indent;
    if (contentIndent <= parent) throw new YamlError("a block scalar's lines are not indented", body[0]!.no);
    return body
      .map((l) => {
        if (l.text.trim() === "") return "";
        if (l.indent < contentIndent) throw new YamlError("a block scalar line is indented less than its first line", l.no);
        return " ".repeat(l.indent - contentIndent) + l.text;
      })
      .join("\n");
  }
}

const isSeqItem = (text: string): boolean => text === "-" || text.startsWith("- ") || text.startsWith("-\t");

/** A plain key's colon: `key: value` or `key:` at the end; a quoted key too. Undefined when the line is no mapping entry. */
function splitKey(text: string, no: number): { key: string; rest: string } | undefined {
  if (text.startsWith('"') || text.startsWith("'")) {
    const q = readQuoted(text, 0, no);
    if (q === undefined) return undefined;
    const tail = text.slice(q.end);
    const m = /^\s*:(\s|$)/.exec(tail);
    return m === null ? undefined : { key: q.value, rest: tail.slice(tail.indexOf(":") + 1) };
  }
  if (/^[[\]{}&*!|>%@`#,]/.test(text) || isSeqItem(text) || (text.startsWith("?") && (text.length === 1 || text[1] === " "))) return undefined;
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i]!;
    if (c === "#" && i > 0 && /\s/.test(text[i - 1]!)) return undefined;
    if (c === ":" && (i + 1 === text.length || /\s/.test(text[i + 1]!))) {
      const key = text.slice(0, i).trim();
      if (key === "") return undefined;
      return { key, rest: text.slice(i + 1) };
    }
  }
  return undefined;
}

/** A quoted scalar starting at `start`, unescaped, and where it ends; undefined when it does not end in `text`. */
function readQuoted(text: string, start: number, no: number): { value: string; end: number } | undefined {
  const quote = text[start]!;
  let out = "";
  for (let i = start + 1; i < text.length; i += 1) {
    const c = text[i]!;
    if (quote === "'") {
      if (c === "'") {
        if (text[i + 1] === "'") { out += "'"; i += 1; continue; }
        return { value: out, end: i + 1 };
      }
      out += c;
      continue;
    }
    if (c === '"') return { value: out, end: i + 1 };
    if (c === "\\") {
      const e = text[i + 1];
      if (e === undefined) return undefined;
      const simple: Record<string, string> = { n: "\n", t: "\t", r: "\r", '"': '"', "\\": "\\", "/": "/", "0": "\0", " ": " ", e: "\x1b", a: "\x07", b: "\b", f: "\f", v: "\v" };
      if (e in simple) { out += simple[e]; i += 1; continue; }
      const hex = e === "x" ? 2 : e === "u" ? 4 : e === "U" ? 8 : 0;
      if (hex > 0 && /^[0-9a-fA-F]+$/.test(text.slice(i + 2, i + 2 + hex)) && text.slice(i + 2, i + 2 + hex).length === hex) {
        out += String.fromCodePoint(Number.parseInt(text.slice(i + 2, i + 2 + hex), 16));
        i += 1 + hex;
        continue;
      }
      throw new YamlError(`an unknown escape \\${e}`, no);
    }
    out += c;
  }
  return undefined;
}

/** The text before a comment (` #` outside quotes), trimmed. */
function stripComment(text: string): string {
  let quote: string | undefined;
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i]!;
    if (quote !== undefined) {
      if (c === quote) quote = undefined;
      else if (c === "\\" && quote === '"') i += 1;
      continue;
    }
    if (c === '"' || c === "'") {
      // Quotes open only at a token's start inside flow text; inside a plain scalar they are characters.
      if (i === 0 || /[\s[{,:]/.test(text[i - 1]!)) quote = c;
      continue;
    }
    if (c === "#" && (i === 0 || /\s/.test(text[i - 1]!))) return text.slice(0, i).trim();
  }
  return text.trim();
}

function checkPlain(text: string, no: number): string | null {
  if (text === "" || text === "~" || text === "null" || text === "Null" || text === "NULL") return null;
  if (/^[&*!]/.test(text)) throw new YamlError("anchors, aliases and tags are not read", no);
  return text;
}

/** Whether a flow collection's brackets close (quotes respected). */
function balanced(text: string, no: number): boolean {
  let depth = 0;
  let quote: string | undefined;
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i]!;
    if (quote !== undefined) {
      if (quote === '"' && c === "\\") i += 1;
      else if (c === quote) {
        if (quote === "'" && text[i + 1] === "'") i += 1;
        else quote = undefined;
      }
      continue;
    }
    if ((c === '"' || c === "'") && (i === 0 || /[\s[{,:]/.test(text[i - 1]!))) quote = c;
    else if (c === "[" || c === "{") depth += 1;
    else if (c === "]" || c === "}") {
      depth -= 1;
      if (depth < 0) throw new YamlError("a flow collection closes more than it opens", no);
    }
  }
  return depth === 0;
}

/** A flow collection (`[a, b]`, `{k: v}`), nested, with quoted and plain scalars. */
class Flow {
  private i = 0;
  constructor(
    private readonly s: string,
    private readonly no: number,
  ) {}

  whole(): YamlValue {
    const v = this.node();
    this.ws();
    if (this.i < this.s.length) throw new YamlError("content after a flow collection", this.no);
    return v;
  }

  private ws(): void {
    while (this.i < this.s.length && /\s/.test(this.s[this.i]!)) this.i += 1;
  }

  private node(): YamlValue {
    this.ws();
    const c = this.s[this.i];
    if (c === "[") return this.seq();
    if (c === "{") return this.map();
    if (c === '"' || c === "'") {
      const q = readQuoted(this.s, this.i, this.no);
      if (q === undefined) throw new YamlError("an unterminated quoted scalar", this.no);
      this.i = q.end;
      return q.value;
    }
    if (c === "&" || c === "*" || c === "!") throw new YamlError("anchors, aliases and tags are not read", this.no);
    return this.plain();
  }

  private plain(): string | null {
    const start = this.i;
    while (this.i < this.s.length) {
      const c = this.s[this.i]!;
      if (c === "," || c === "]" || c === "}" || c === "[" || c === "{") break;
      if (c === ":" && (this.i + 1 >= this.s.length || /[\s,\]}]/.test(this.s[this.i + 1]!))) break;
      this.i += 1;
    }
    const text = this.s.slice(start, this.i).trim();
    return text === "" ? null : checkPlain(text, this.no);
  }

  private seq(): YamlValue[] {
    this.i += 1;
    const out: YamlValue[] = [];
    for (;;) {
      this.ws();
      if (this.s[this.i] === "]") { this.i += 1; return out; }
      const item = this.node();
      this.ws();
      if (this.s[this.i] === ":") throw new YamlError("a mapping inside a flow sequence is not read", this.no);
      out.push(item);
      this.ws();
      if (this.s[this.i] === ",") { this.i += 1; continue; }
      if (this.s[this.i] === "]") { this.i += 1; return out; }
      throw new YamlError("expected , or ] in a flow sequence", this.no);
    }
  }

  private map(): YamlMap {
    this.i += 1;
    const out: YamlMap = Object.create(null) as YamlMap;
    for (;;) {
      this.ws();
      if (this.s[this.i] === "}") { this.i += 1; return out; }
      const key = this.node();
      if (typeof key !== "string") throw new YamlError("a flow mapping key must be a scalar", this.no);
      if (key === "<<") throw new YamlError("merge keys (<<) are not read", this.no);
      if (Object.prototype.hasOwnProperty.call(out, key)) throw new YamlError(`duplicate key ${JSON.stringify(key)}`, this.no);
      this.ws();
      let value: YamlValue = null;
      if (this.s[this.i] === ":") {
        this.i += 1;
        this.ws();
        value = this.s[this.i] === "," || this.s[this.i] === "}" ? null : this.node();
      }
      out[key] = value;
      this.ws();
      if (this.s[this.i] === ",") { this.i += 1; continue; }
      if (this.s[this.i] === "}") { this.i += 1; return out; }
      throw new YamlError("expected , or } in a flow mapping", this.no);
    }
  }
}
