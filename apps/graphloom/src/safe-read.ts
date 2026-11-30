// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { constants } from "node:fs";
import { open } from "node:fs/promises";

/** A file that cannot be read as a bounded regular file: a FIFO, a device, a directory, or larger than the bound. */
export class UnreadableFileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnreadableFileError";
  }
}

/**
 * The bytes of a regular file of at most `max` bytes, for a path a caller or an operator named. The file is opened
 * with O_NONBLOCK (so opening a FIFO with no writer returns at once instead of holding a threadpool thread forever)
 * and, unless `follow`, O_NOFOLLOW (the final component only); the open descriptor is fstat'ed and anything that is
 * not a regular file, or is larger than `max`, is refused before a byte is read. The read goes through that descriptor
 * and stops one byte past `max`, so a file that grows meanwhile is still bounded. A missing file throws the ENOENT
 * error as it is, so callers can tell absence from refusal.
 */
export async function readRegularFile(file: string, max: number, options: { follow?: boolean; what?: string } = {}): Promise<Buffer> {
  const what = options.what ?? "file";
  const flags = constants.O_RDONLY | constants.O_NONBLOCK | (options.follow === true ? 0 : constants.O_NOFOLLOW);
  let handle;
  try { handle = await open(file, flags); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") throw error;
    throw new UnreadableFileError(`${what} ${file} cannot be read: ${code === "ELOOP" ? "it is a symbolic link" : (error as Error).message}`);
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new UnreadableFileError(`${what} ${file} is not a regular file`);
    if (stat.size > max) throw new UnreadableFileError(`${what} ${file} is ${stat.size} bytes, more than ${max}`);
    const buffer = Buffer.alloc(stat.size + 1);
    let length = 0;
    for (;;) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
      if (length > stat.size) throw new UnreadableFileError(`${what} ${file} grew while it was read`);
    }
    return buffer.subarray(0, length);
  } finally { await handle.close(); }
}
