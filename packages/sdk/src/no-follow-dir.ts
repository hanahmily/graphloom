// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * Directories and files an unconfined GraphLoom component creates below a
 * directory a confined job may write (the run's artifact directory), without
 * ever following a symbolic link a job planted there.
 *
 * Node has no `openat`, so each step goes through the directory handle the
 * previous step opened (`/proc/self/fd/<fd>/<name>`, which the kernel resolves
 * to that very directory, not to a path a job can swap): every component is
 * opened with `O_DIRECTORY | O_NOFOLLOW` and must be a real directory the
 * process's own user owns, and a file is created with `O_CREAT | O_EXCL |
 * O_NOFOLLOW` beside it. A link, a file, or another user's directory in the way
 * is refused; nothing is created through it.
 */
import { constants, existsSync } from "node:fs";
import { lstat, mkdir, open, rm, type FileHandle } from "node:fs/promises";
import path from "node:path";

const DIR_FLAGS = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const NAME = /^(?!\.\.?$)[^/\0]+$/;

/** A real directory opened below a root, held open; `path` names it through its own handle. */
export interface HeldDir {
  /** The directory's ordinary path (for messages, environment variables and mounts). */
  readonly dir: string;
  /** `/proc/self/fd/<fd>`: resolves to the opened directory itself, whatever its path names now. */
  readonly path: string;
  close(): Promise<void>;
}

// Asked on first use, never at import: a sandboxed executor child (Node's permission model) imports the SDK but
// may not read /proc, and never calls these helpers.
let procFds: boolean | undefined;
const viaProc = (): boolean => (procFds ??= existsSync("/proc/self/fd"));

async function openDir(at: string, shown: string): Promise<FileHandle> {
  let handle: FileHandle;
  try {
    handle = await open(at, DIR_FLAGS);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ELOOP" || code === "ENOTDIR") throw new Error(`${shown} is not a real directory (a link or a file is in its place); nothing was written through it`);
    throw err;
  }
  const info = await handle.stat();
  const uid = process.getuid?.();
  if (!info.isDirectory() || (uid !== undefined && info.uid !== uid)) {
    await handle.close();
    throw new Error(`${shown} is not a directory this process owns; nothing was written in it`);
  }
  return handle;
}

/**
 * Open `root`, then each of `parts` below it in turn, creating a missing one
 * (`create`), never following a link: the directory at the end, held open.
 * `root` itself must be a real directory (a run's state or artifact directory,
 * which GraphLoom created and a job cannot replace).
 */
export async function holdDirBelow(root: string, parts: readonly string[], options: { create?: boolean; mode?: number } = {}): Promise<HeldDir> {
  for (const part of parts) if (!NAME.test(part)) throw new Error(`${JSON.stringify(part)} is not a single path component`);
  if (!viaProc()) {
    // No /proc: check each component as it is reached (not proof against a concurrent swap).
    let dir = root;
    for (const part of [undefined, ...parts]) {
      if (part !== undefined) dir = path.join(dir, part);
      const info = await lstat(dir).catch(() => undefined);
      if (info === undefined && part !== undefined && options.create === true) await mkdir(dir, { mode: options.mode ?? 0o755 });
      else if (info === undefined || info.isSymbolicLink() || !info.isDirectory()) throw new Error(`${dir} is not a real directory; nothing was written through it`);
    }
    return { dir, path: dir, close: async () => undefined };
  }
  let handle = await openDir(root, root);
  let dir = root;
  try {
    for (const part of parts) {
      const below = `/proc/self/fd/${handle.fd}/${part}`;
      dir = path.join(dir, part);
      if (options.create === true) {
        await mkdir(below, { mode: options.mode ?? 0o755 }).catch((err: NodeJS.ErrnoException) => {
          if (err.code !== "EEXIST") throw err;
        });
      }
      const next = await openDir(below, dir);
      await handle.close();
      handle = next;
    }
  } catch (err) {
    await handle.close().catch(() => undefined);
    throw err;
  }
  const held = handle;
  return { dir, path: `/proc/self/fd/${held.fd}`, close: () => held.close().catch(() => undefined) };
}

/** Create `name` in a held directory, never through a link and never over an existing entry, and write `data`. */
export async function writeNewFileIn(held: HeldDir, name: string, data: string | Uint8Array, mode = 0o644): Promise<void> {
  if (!NAME.test(name)) throw new Error(`${JSON.stringify(name)} is not a single path component`);
  const file = await open(`${held.path}/${name}`, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, mode);
  try {
    await file.writeFile(data);
  } finally {
    await file.close();
  }
}

/** Remove `name` (and all below it) from a held directory; a link there is removed itself, never followed. */
export async function removeIn(held: HeldDir, name: string): Promise<void> {
  if (!NAME.test(name)) throw new Error(`${JSON.stringify(name)} is not a single path component`);
  await rm(`${held.path}/${name}`, { recursive: true, force: true });
}
