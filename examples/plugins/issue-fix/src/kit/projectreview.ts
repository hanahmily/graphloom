// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * The shared review profile (docs/design-issue-fix-graph.md, "B: one shared review profile"): a profile's
 * `projectReview` section, the project's review rules and documents that issue-fix, pr-review and pr-design-review all
 * read through this one parser, and profile sets, one config file that holds every graph's profile with the section
 * said once. Every consumer of the kit (issue-fix included) calls `profileFor` before parsing its own keys, and
 * `parseProjectReview` for the section. Nothing here is read by the controller, the SDK or the CLI.
 */
import { ASPECTS, isAspect, type Aspect, type RuleEntry } from "./aspects.js";
import type { ContextRef } from "./profile.js";

/** The graphs whose parsers read the shared review profile. */
export type ProfileGraphId = "issue-fix" | "pr-review" | "pr-design-review";

export interface ProjectReview {
  /** Documents every review of the project defers to: a file of the target repository, or of `repo` at `ref`. */
  context: ContextRef[];
  /** Globs of the repository's design and architecture documents, read from the base by the agent that needs them. */
  designDocs: string[];
  /** The project's design principles file. */
  principles?: { path: string; ref?: string };
  /** Per aspect, entries over the shipped aspect rule files (aspects.ts). */
  rules: Record<Aspect, RuleEntry[]>;
}

/** A problem with the section or the set, without any graph's prefix: each parser adds its own. */
export class ProjectReviewError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProjectReviewError";
  }
}

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const isString = (v: unknown): v is string => typeof v === "string" && v.trim() !== "";

function need(ok: boolean, message: string): void {
  if (!ok) throw new ProjectReviewError(message);
}

function onlyKeys(o: Record<string, unknown>, where: string, allowed: readonly string[]): void {
  for (const key of Object.keys(o)) need(allowed.includes(key), `${where}.${key} is not a field; the fields are ${allowed.join(", ")}`);
}

const REPO_NAME = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
const REF_NAME = /^[A-Za-z0-9_.\/:-]{1,255}$/;
/** Each aspect's entries: at most this many, as `review.aspects.<aspect>.rules` allows. */
export const MAX_ASPECT_RULES = 16;
const MAX_RULE_CHARS = 2_000;
const MAX_DESIGN_DOC_CHARS = 3_000;

/** The section with nothing in it: what a profile without `projectReview` reads. */
export const emptyProjectReview = (): ProjectReview => ({ context: [], designDocs: [], rules: Object.fromEntries(ASPECTS.map((a) => [a, [] as RuleEntry[]])) as Record<Aspect, RuleEntry[]> });

/** The name a document goes by in prompts and messages: `owner/name:path@ref`, or the bare path in the target repository. */
export const documentName = (d: ContextRef): string => `${d.repo !== undefined ? `${d.repo}:` : ""}${d.path}${d.ref !== undefined ? `@${d.ref}` : ""}`;

/** The documents of `first`, then those of `second` not already named, in order. */
export function mergeDocuments(first: readonly ContextRef[], second: readonly ContextRef[]): ContextRef[] {
  const out = [...first];
  const seen = new Set(first.map(documentName));
  for (const d of second) {
    if (seen.has(documentName(d))) continue;
    seen.add(documentName(d));
    out.push(d);
  }
  return out;
}

/** A list of `{ path, rule }` entries for one aspect, checked: what `review.aspects.<aspect>.rules` and `projectReview.rules.<aspect>` both hold. */
export function checkRuleEntries(list: unknown, where: string): RuleEntry[] {
  need(Array.isArray(list) && list.length <= MAX_ASPECT_RULES, `${where} must be a list of at most ${MAX_ASPECT_RULES} entries`);
  const seen = new Set<string>();
  return (list as unknown[]).map((e, i) => {
    need(isObject(e), `${where}[${i}] must be an object with a path and a rule`);
    const entry = e as Record<string, unknown>;
    for (const key of Object.keys(entry)) need(key === "path" || key === "rule", `${where}[${i}].${key} is not a field; the fields are path, rule`);
    need(isString(entry.path) && !(entry.path as string).startsWith("/") && !(entry.path as string).split("/").includes("..") && !/[\n\u0000]/.test(entry.path as string), `${where}[${i}].path must be a repository-relative glob`);
    need(isString(entry.rule) && (entry.rule as string).length <= MAX_RULE_CHARS, `${where}[${i}].rule must be text of at most 2,000 characters`);
    need(!seen.has(entry.path as string), `${where} has the path ${JSON.stringify(entry.path)} twice`);
    seen.add(entry.path as string);
    return { path: entry.path as string, rule: entry.rule as string };
  });
}

/**
 * The shared entries of each aspect, then the graph's own (`own`, from `review.aspects.<aspect>.rules`): a path both name is
 * refused, since the rule for it would be said twice.
 */
export function mergeRules(shared: Readonly<Record<Aspect, RuleEntry[]>>, own: Readonly<Record<Aspect, RuleEntry[]>>): Record<Aspect, RuleEntry[]> {
  return Object.fromEntries(
    ASPECTS.map((a) => {
      for (const e of own[a]) need(!shared[a].some((s) => s.path === e.path), `review.aspects.${a}.rules and projectReview.rules.${a} both have the path ${JSON.stringify(e.path)}: say its rule once, in projectReview`);
      return [a, [...shared[a], ...own[a]]];
    }),
  ) as Record<Aspect, RuleEntry[]>;
}

function checkDocuments(raw: unknown): ContextRef[] {
  if (raw === undefined) return [];
  need(Array.isArray(raw), "projectReview.context must be a list of documents");
  const seen = new Set<string>();
  return (raw as unknown[]).map((entry, i) => {
    const where = `projectReview.context[${i}]`;
    need(isObject(entry), `${where} must be an object`);
    const d = entry as Record<string, unknown>;
    for (const key of Object.keys(d)) need(key === "repo" || key === "path" || key === "ref", `${where}.${key} is not a context document field; they are repo, path and ref`);
    need(isString(d.path), `${where}.path is required`);
    const path = d.path as string;
    need(
      path.length <= 1_000 && !path.includes("\u0000") && path.split("/").every((part) => part !== "" && part !== "." && part !== ".."),
      `${where}.path "${path}" must be repository-relative, without "..", "." or empty segments`,
    );
    need(d.repo === undefined || (typeof d.repo === "string" && REPO_NAME.test(d.repo)), `${where}.repo must be "owner/name"`);
    need(d.ref === undefined || (typeof d.ref === "string" && REF_NAME.test(d.ref)), `${where}.ref must be a branch, tag or commit name`);
    need(d.ref === undefined || d.repo !== undefined, `${where}.ref applies only to a document from another repository (set repo)`);
    const doc: ContextRef = { path, ...(d.repo !== undefined ? { repo: d.repo as string } : {}), ...(d.ref !== undefined ? { ref: d.ref as string } : {}) };
    need(!seen.has(documentName(doc)), `${where} repeats ${documentName(doc)}`);
    seen.add(documentName(doc));
    return doc;
  });
}

function checkDesignDocs(raw: unknown): string[] {
  if (raw === undefined) return [];
  need(Array.isArray(raw) && raw.every(isString), "projectReview.designDocs must be a list of repository-relative globs");
  const globs = raw as string[];
  need(globs.every((g) => !g.startsWith("/") && !g.split("/").includes("..") && !/[\n\u0000]/.test(g)), 'projectReview.designDocs globs are repository-relative, without ".." or empty entries');
  need(globs.join("\n").length <= MAX_DESIGN_DOC_CHARS, "projectReview.designDocs is too long: at most 3,000 characters in all");
  return [...new Set(globs)];
}

function checkPrinciples(raw: unknown): { path: string; ref?: string } | undefined {
  if (raw === undefined) return undefined;
  need(isObject(raw), "projectReview.principles must be an object with a path and an optional ref");
  const pr = raw as Record<string, unknown>;
  onlyKeys(pr, "projectReview.principles", ["path", "ref"]);
  need(isString(pr.path) && (pr.path as string).endsWith(".md") && !(pr.path as string).startsWith("/") && !(pr.path as string).split("/").some((x) => x === ".." || x === "" || x === ".") && !/[\n\u0000]/.test(pr.path as string), 'projectReview.principles.path must be a repository-relative path to a .md file, without ".."');
  need(pr.ref === undefined || (isString(pr.ref) && (pr.ref as string).length <= 200 && /^[A-Za-z0-9._/-]+$/.test(pr.ref as string) && !(pr.ref as string).startsWith("-") && !(pr.ref as string).includes("..")), "projectReview.principles.ref must be a git ref name (letters, digits, . _ / -; at most 200 characters)");
  return { path: pr.path as string, ...(pr.ref !== undefined ? { ref: pr.ref as string } : {}) };
}

/** A profile's `projectReview`, checked (a ProjectReviewError names the first problem), or the empty section when absent. */
export function parseProjectReview(raw: unknown): ProjectReview {
  const out = emptyProjectReview();
  if (raw === undefined) return out;
  need(isObject(raw), "projectReview must be an object with context, designDocs, principles and rules");
  const r = raw as Record<string, unknown>;
  onlyKeys(r, "projectReview", ["context", "designDocs", "principles", "rules"]);
  out.context = checkDocuments(r.context);
  out.designDocs = checkDesignDocs(r.designDocs);
  const principles = checkPrinciples(r.principles);
  if (principles !== undefined) out.principles = principles;
  if (r.rules !== undefined) {
    need(isObject(r.rules), "projectReview.rules must be an object of rule lists by aspect");
    for (const [name, list] of Object.entries(r.rules as Record<string, unknown>)) {
      need(isAspect(name), `projectReview.rules.${name} is not an aspect; the aspects are ${ASPECTS.join(", ")}`);
      out.rules[name as Aspect] = checkRuleEntries(list, `projectReview.rules.${name}`);
    }
  }
  return out;
}

/** The keys of a profile set. */
const SET_KEYS: readonly string[] = ["description", "projectReview", "graphs"];

/** The review graph whose profile another review graph may read: one review profile may hold both graphs' keys. */
const PEER: Partial<Record<ProfileGraphId, ProfileGraphId>> = { "pr-review": "pr-design-review", "pr-design-review": "pr-review" };

/**
 * The profile `graph` reads from a task config. A config without `graphs` is the graph's profile itself. A config with
 * `graphs` is a profile set: the graph's own entry (a review graph without one takes the other review graph's), with the
 * set's `projectReview` given to it. An entry with its own `projectReview` under a set that has one, a set key other than
 * description, projectReview and graphs, and a set with no entry for the graph are refused.
 */
export function profileFor(config: unknown, graph: ProfileGraphId): unknown {
  if (!isObject(config) || config.graphs === undefined) return config;
  for (const key of Object.keys(config)) need(SET_KEYS.includes(key), `${key} is not a profile set field; a set holds ${SET_KEYS.join(", ")}, and each graph's own keys go in its profile under graphs`);
  need(isObject(config.graphs) && Object.keys(config.graphs).length > 0, "graphs must be an object of profiles by graph id, such as { \"issue-fix\": { … }, \"pr-review\": { … } }");
  const graphs = config.graphs as Record<string, unknown>;
  const peer = PEER[graph];
  const which = graphs[graph] !== undefined ? graph : peer !== undefined && graphs[peer] !== undefined ? peer : undefined;
  need(which !== undefined, `the profile set has no ${graph} profile under graphs (it has ${Object.keys(graphs).join(", ")})`);
  const entry = graphs[which!];
  need(isObject(entry), `graphs.${which} must be a profile object`);
  const profile = entry as Record<string, unknown>;
  need(profile.graphs === undefined, `graphs.${which} is a profile, not another set: it may not have graphs`);
  if (config.projectReview === undefined) return profile;
  need(profile.projectReview === undefined, `graphs.${which}.projectReview: the set's projectReview is every graph's; say it once, at the set's top level`);
  return { ...profile, projectReview: config.projectReview };
}
