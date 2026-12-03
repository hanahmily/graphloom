// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * Reading a file an evidence record cites (the supervisor's `read_artifact`).
 *
 * A command job's evidence cites the files it kept as `artifacts: { dir,
 * files: [{ path, bytes, sha256, ... }] }` (the command executor's kept
 * artifacts, the diagnostic executor's full output). `get_evidence` shows a
 * record bounded, so a long log is read here, a page at a time: only a file the
 * named record cites, only under the run's state directory, never through a
 * symbolic link, and only while its bytes are still the ones the record cites.
 * The controller reads no other field of the payload.
 */
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, realpath, stat, type FileHandle } from "node:fs/promises";
import path from "node:path";
import type { EvidenceRecord } from "@graphloom/sdk";

/** Most bytes one read returns; a reply stays under the inspection tools' bound. */
export const MAX_ARTIFACT_READ_BYTES = 6_000;
/** Largest cited file whose digest is checked before it is read. */
const MAX_DIGEST_BYTES = 256 * 1024 * 1024;
const MAX_SEARCH_DEPTH = 8;

export interface CitedArtifact {
  dir: string;
  path: string;
  bytes?: number;
  sha256?: string;
}

/** Every file the payload cites under an `artifacts` object (`{ dir, files: [{ path, ... }] }`), at any depth. */
export function citedArtifacts(payload: unknown): CitedArtifact[] {
  const found: CitedArtifact[] = [];
  const walk = (value: unknown, depth: number): void => {
    if (depth > MAX_SEARCH_DEPTH || value === null || typeof value !== "object") return;
    if (Array.isArray(value)) {
      for (const item of value) walk(item, depth + 1);
      return;
    }
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      if (key === "artifacts" && child !== null && typeof child === "object" && !Array.isArray(child)) {
        const { dir, files } = child as { dir?: unknown; files?: unknown };
        if (typeof dir === "string" && path.isAbsolute(dir) && Array.isArray(files)) {
          for (const f of files) {
            const file = f as { path?: unknown; bytes?: unknown; sha256?: unknown } | null;
            if (file === null || typeof file !== "object" || typeof file.path !== "string" || file.path === "") continue;
            found.push({
              dir,
              path: file.path,
              ...(typeof file.bytes === "number" ? { bytes: file.bytes } : {}),
              ...(typeof file.sha256 === "string" ? { sha256: file.sha256 } : {}),
            });
          }
          continue;
        }
      }
      walk(child, depth + 1);
    }
  };
  walk(payload, 0);
  return found;
}

export interface ArtifactPage {
  ref: string;
  path: string;
  /** Byte offset of this page, the offset of the next one, and the file's size. */
  offset: number;
  nextOffset: number;
  size: number;
  eof: boolean;
  text: string;
}

/** Read `limit` bytes from `offset` of a file `record` cites, or say why not. */
export async function readCitedArtifact(
  stateDir: string,
  record: EvidenceRecord,
  file: string,
  offset = 0,
  limit = MAX_ARTIFACT_READ_BYTES,
): Promise<ArtifactPage | { error: string }> {
  const cited = citedArtifacts(record.payload);
  const match = cited.find((c) => c.path === file);
  if (match === undefined) {
    const named = cited.map((c) => c.path);
    return { error: named.length === 0 ? `${record.ref} cites no artifact` : `${record.ref} does not cite ${file}; it cites ${named.slice(0, 20).join(", ")}${named.length > 20 ? ", ..." : ""}` };
  }
  if (match.sha256 === undefined || !/^[0-9a-f]{64}$/.test(match.sha256)) return { error: `${record.ref} cites ${file} without its SHA-256, so it cannot be read as the cited bytes` };
  if (!Number.isInteger(offset) || offset < 0) return { error: "offset must be a non-negative integer" };
  if (!Number.isInteger(limit) || limit < 1) return { error: "limit must be a positive integer" };
  // At least one whole UTF-8 character (four bytes) a page, so a page never has to cut one.
  const take = Math.min(Math.max(limit, 4), MAX_ARTIFACT_READ_BYTES);
  const resolved = path.resolve(match.dir, match.path);
  let real: string;
  let root: string;
  try {
    real = await realpath(resolved);
    root = await realpath(stateDir);
  } catch {
    return { error: `${file} is no longer in the run's state` };
  }
  const rel = path.relative(root, real);
  if (real !== resolved || rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) {
    return { error: `${file} is not a file under the run's state directory` };
  }
  // One handle, opened without following a symbolic link, is checked, verified and read: a file swapped after the
  // checks is never the one read.
  let handle: FileHandle;
  try {
    handle = await open(real, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    return { error: `${file} is not a file under the run's state directory` };
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) return { error: `${file} is not a regular file` };
    // The path still names the file the handle holds, inside the run's state.
    const again = await realpath(resolved).catch(() => undefined);
    const named = again === real ? await stat(real).catch(() => undefined) : undefined;
    if (named === undefined || named.ino !== info.ino || named.dev !== info.dev) return { error: `${file} is not a file under the run's state directory` };
    // Only the bytes the record cites are read: a citation without a digest, a size that differs, or one too large to check, is refused.
    if (match.bytes !== undefined && info.size !== match.bytes) return { error: `${file} changed since ${record.ref} recorded it` };
    if (match.sha256 !== undefined && info.size > MAX_DIGEST_BYTES) return { error: `${file} is too large to check against ${record.ref}` };
    if (match.sha256 !== undefined) {
      const hash = createHash("sha256");
      const chunk = Buffer.alloc(1024 * 1024);
      for (let at = 0; at < info.size; ) {
        const { bytesRead } = await handle.read(chunk, 0, chunk.length, at);
        if (bytesRead === 0) break;
        hash.update(chunk.subarray(0, bytesRead));
        at += bytesRead;
      }
      if (hash.digest("hex") !== match.sha256) return { error: `${file} changed since ${record.ref} recorded it` };
    }
    const start = Math.min(offset, info.size);
    const buffer = Buffer.alloc(Math.min(take, info.size - start));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, start);
    // A page that is not the file's last ends before a UTF-8 character it would cut, which the next page starts with.
    const end = start + bytesRead < info.size ? utf8Boundary(buffer, bytesRead) : bytesRead;
    const next = start + end;
    return { ref: record.ref, path: file, offset: start, nextOffset: next, size: info.size, eof: next >= info.size, text: buffer.subarray(0, end).toString("utf8") };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/**
 * The largest length at most `length` that does not end inside a UTF-8
 * character: a trailing lead byte whose continuation bytes are not all there is
 * left for the next page. Text that is not UTF-8 (no lead byte within four
 * bytes of the end) is cut where it is.
 */
export function utf8Boundary(buffer: Buffer, length: number): number {
  for (let i = length - 1; i >= Math.max(0, length - 4); i -= 1) {
    const byte = buffer[i]!;
    if ((byte & 0xc0) === 0x80) continue; // a continuation byte: look further back for its lead
    const size = byte < 0x80 ? 1 : (byte & 0xe0) === 0xc0 ? 2 : (byte & 0xf0) === 0xe0 ? 3 : (byte & 0xf8) === 0xf0 ? 4 : 1;
    // Never an empty page: a character cut at the very start of the page is returned as is.
    return i + size <= length || i === 0 ? length : i;
  }
  return length;
}
