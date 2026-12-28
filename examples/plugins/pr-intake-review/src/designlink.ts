// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * Whether a pull request is linked to a design (docs/design-pr-intake-review.md §5.1.2), by plugin code from what Fetch read: the
 * changed files and the pull request's own text. A design document is a file under the profile's `design.paths` globs. The pull
 * request is linked to it when it changes or adds it (`changed`), or its title, body or a commit message names its path, written
 * as a repository path or as a link into this repository's tree (`mentioned`). Nothing else links: an issue or a pull request number
 * is not read in round 1, so a design that lives only in a linked issue is not found here (the question is then absent, never
 * "not applicable"). At most {@link MAX_DESIGN_DOCS} documents, the changed ones first.
 */
import { matchesGeneratedGlob } from "./kit/metrics/generated.js";
import type { PinnedText } from "./kit/pinned.js";

export const MAX_DESIGN_DOCS = 4;

export interface DesignDoc {
  path: string;
  /** `changed`: the pull request adds or edits the document; `mentioned`: its text names the path. */
  how: "changed" | "mentioned";
  /** For `mentioned`: where the path was named. */
  source?: PinnedText["source"];
}

export interface DesignLink {
  docs: DesignDoc[];
}

/** Path-like tokens of a text: repository paths ending in a document extension (at the root too; the profile's globs decide which are designs), and the path part of a link into a repository's tree. */
export function pathsIn(text: string, repo?: { owner: string; repo: string }): string[] {
  const found: string[] = [];
  const clean = (raw: string): string => raw.replace(/[#?].*$/, "").replace(/^\.\//, "").replace(/[)\]}>.,;:'"`]+$/, "");
  const url = /https?:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/(?:blob|tree)\/[^/\s]+\/([^\s)\]>"'`]+)/g;
  for (const m of text.matchAll(url)) {
    if (repo !== undefined && (m[1]!.toLowerCase() !== repo.owner.toLowerCase() || m[2]!.toLowerCase() !== repo.repo.toLowerCase())) continue;
    found.push(clean(m[3]!));
  }
  const withoutUrls = text.replace(/https?:\/\/\S+/g, " ");
  for (const m of withoutUrls.matchAll(/(?<![\w/.-])((?:\.\/)?[\w.-]+(?:\/[\w.-]+)*\.(?:md|mdx|adoc|rst|txt))(?![\w/-])/g)) found.push(clean(m[1]!));
  return [...new Set(found.filter((p) => p !== "" && !p.startsWith("/") && !p.split("/").includes("..")))];
}

/** The design documents the pull request is linked to, or undefined when it is linked to none. */
export function designLink(input: {
  paths: readonly string[];
  files: ReadonlyArray<{ path: string; previousPath?: string | null; status?: string | null }>;
  pinned: readonly PinnedText[];
  repo?: { owner: string; repo: string };
}): DesignLink | undefined {
  if (input.paths.length === 0) return undefined;
  const docs: DesignDoc[] = [];
  const have = new Set<string>();
  const add = (d: DesignDoc): void => {
    if (!have.has(d.path)) { have.add(d.path); docs.push(d); }
  };
  for (const f of input.files) if (f.status !== "removed" && matchesGeneratedGlob(input.paths, f.path)) add({ path: f.path, how: "changed" });
  for (const p of input.pinned) for (const path of pathsIn(p.text, input.repo)) if (matchesGeneratedGlob(input.paths, path)) add({ path, how: "mentioned", source: p.source });
  return docs.length === 0 ? undefined : { docs: docs.slice(0, MAX_DESIGN_DOCS) };
}
