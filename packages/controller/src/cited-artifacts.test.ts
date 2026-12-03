// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { EvidenceRecord } from "@graphloom/sdk";
import { ARTIFACT_PAGE_MARKER, createAdmissionTools, type SupervisorInspection } from "@graphloom/supervisor";
import { citedArtifacts, MAX_ARTIFACT_READ_BYTES, readCitedArtifact } from "./cited-artifacts.js";

const temps: string[] = [];
afterEach(async () => {
  while (temps.length > 0) await rm(temps.pop()!, { recursive: true, force: true });
});

const sha = (text: string) => createHash("sha256").update(text).digest("hex");

async function stateWithArtifacts(files: Record<string, string>) {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), "gl-artifacts-"));
  temps.push(stateDir);
  const dir = path.join(stateDir, "artifacts", "reports", "op-1", "e2e.artifacts");
  await mkdir(path.join(dir, "kubectl"), { recursive: true });
  for (const [rel, text] of Object.entries(files)) await writeFile(path.join(dir, rel), text);
  const record: EvidenceRecord = {
    ref: "ev-g1-7-abcd",
    kind: "command",
    payload: {
      command: { id: "e2e", exitCode: 2, artifacts: { dir, files: Object.entries(files).map(([p, text]) => ({ path: p, bytes: Buffer.byteLength(text), sha256: sha(text), tail: text.slice(-20) })) } },
      producer: { operationId: "op-1" },
    },
  };
  return { stateDir, dir, record };
}

describe("reading a file an evidence record cites (read_artifact)", () => {
  it("pages through a cited file by byte offset", async () => {
    const log = `${"pod starting\n".repeat(1000)}agent.py: [Errno 13] Permission denied\n`;
    const { stateDir, record } = await stateWithArtifacts({ "kubectl/logs.txt": log, "agent.log": "short\n" });
    expect(citedArtifacts(record.payload).map((a) => a.path)).toEqual(["kubectl/logs.txt", "agent.log"]);
    const first = await readCitedArtifact(stateDir, record, "kubectl/logs.txt");
    expect(first).toMatchObject({ offset: 0, nextOffset: MAX_ARTIFACT_READ_BYTES, size: Buffer.byteLength(log), eof: false });
    let page = first as { nextOffset: number; eof: boolean; text: string };
    let text = page.text;
    while (!page.eof) {
      page = (await readCitedArtifact(stateDir, record, "kubectl/logs.txt", page.nextOffset, 100_000)) as typeof page;
      text += page.text;
    }
    expect(text).toBe(log);
    expect(await readCitedArtifact(stateDir, record, "agent.log", 0, 5)).toMatchObject({ text: "short", eof: false });
  });

  it("never cuts a UTF-8 character at a page's end: the pages join back to the file losslessly", async () => {
    const log = `${"a".repeat(MAX_ARTIFACT_READ_BYTES - 1)}你好, 🌏 done\n${"é".repeat(5000)}`;
    const { stateDir, record } = await stateWithArtifacts({ "agent.log": log });
    const first = (await readCitedArtifact(stateDir, record, "agent.log")) as { nextOffset: number; eof: boolean; text: string };
    // 5,999 ASCII bytes, then a three-byte character the limit would cut: the page ends before it.
    expect(first.nextOffset).toBe(MAX_ARTIFACT_READ_BYTES - 1);
    expect(first.text).not.toContain("�");
    let page = first;
    let text = first.text;
    while (!page.eof) {
      page = (await readCitedArtifact(stateDir, record, "agent.log", page.nextOffset, 4097)) as typeof page;
      expect(page.text).not.toContain("�");
      text += page.text;
    }
    expect(text).toBe(log);

    // A page limit smaller than a character still returns whole characters.
    const small = await stateWithArtifacts({ "cn.log": "你好🌏" });
    let tiny = { nextOffset: 0, eof: false, text: "" };
    let joined = "";
    while (!tiny.eof) {
      tiny = (await readCitedArtifact(small.stateDir, small.record, "cn.log", tiny.nextOffset, 1)) as typeof tiny;
      expect(tiny.text).not.toContain("�");
      joined += tiny.text;
    }
    expect(joined).toBe("你好🌏");
  });

  it("pages through the supervisor's read_artifact tool losslessly, an escape-heavy log included, never cut", async () => {
    // Every byte JSON would escape: ANSI colour codes, quotes, backslashes, tabs and newlines, plus multibyte text.
    const line = `\u001b[31mERROR\u001b[0m "pod" \\ C:\\tmp\t${"\u0001".repeat(3)} 你好 🌏\n`;
    const log = line.repeat(Math.ceil(40_000 / Buffer.byteLength(line)));
    const { stateDir, record } = await stateWithArtifacts({ "kubectl/logs.txt": log });
    const inspect = {
      getEvidence: () => record,
      listEvidence: () => [record],
      listReceipts: () => [],
      readCandidate: async () => ({ error: "none" }),
      diffCandidate: async () => ({ error: "none" }),
      checkValidate: async () => ({ probeId: "p", accepted: false, reason: "", stateRevision: 0 }),
      checkActivation: async () => ({ probeId: "p", accepted: false, reason: "", stateRevision: 0 }),
      checkCheckout: async () => ({ probeId: "p", accepted: false, reason: "", stateRevision: 0 }),
      readArtifact: (spec: { ref: string; path: string; offset?: number; limit?: number }) => readCitedArtifact(stateDir, record, spec.path, spec.offset ?? 0, spec.limit),
    } satisfies SupervisorInspection;
    const tool = createAdmissionTools([{ provider: "p", modelId: "m" }], [], 1, undefined, {}, undefined, undefined, inspect).tools.find((t) => t.name === "read_artifact")!;
    const execute = (tool as unknown as { execute: (id: string, p: Record<string, unknown>) => Promise<{ content: Array<{ text: string }> }> }).execute;
    let offset = 0;
    let joined = "";
    for (let pages = 0; pages < 100; pages += 1) {
      const reply = (await execute("1", { ref: record.ref, path: "kubectl/logs.txt", offset })).content[0]!.text;
      expect(reply.length).toBeLessThanOrEqual(8_000);
      expect(reply).not.toContain("[truncated:");
      const at = reply.indexOf(`\n${ARTIFACT_PAGE_MARKER}\n`);
      const header = JSON.parse(reply.slice(0, at)) as { offset: number; nextOffset: number; eof: boolean };
      expect(header.offset).toBe(offset);
      joined += reply.slice(at + ARTIFACT_PAGE_MARKER.length + 2);
      offset = header.nextOffset;
      if (header.eof) break;
    }
    expect(joined).toBe(log);
  });

  it("refuses a file the record does not cite, one that changed, a symbolic link and one outside the run's state", async () => {
    const { stateDir, dir, record } = await stateWithArtifacts({ "agent.log": "recorded\n" });
    expect(await readCitedArtifact(stateDir, record, "../../../../state.json")).toEqual({ error: "ev-g1-7-abcd does not cite ../../../../state.json; it cites agent.log" });
    await writeFile(path.join(dir, "agent.log"), "rewritten\n");
    expect(await readCitedArtifact(stateDir, record, "agent.log")).toEqual({ error: "agent.log changed since ev-g1-7-abcd recorded it" });

    const outside = await mkdtemp(path.join(os.tmpdir(), "gl-outside-"));
    temps.push(outside);
    await writeFile(path.join(outside, "secret"), "x");
    await rm(path.join(dir, "agent.log"));
    await symlink(path.join(outside, "secret"), path.join(dir, "agent.log"));
    expect(await readCitedArtifact(stateDir, record, "agent.log")).toEqual({ error: "agent.log is not a file under the run's state directory" });

    const foreign: EvidenceRecord = { ...record, payload: { command: { artifacts: { dir: outside, files: [{ path: "secret", sha256: sha("x") }] } } } };
    expect(await readCitedArtifact(stateDir, foreign, "secret")).toEqual({ error: "secret is not a file under the run's state directory" });
    expect(await readCitedArtifact(stateDir, { ...record, payload: { command: { id: "x" } } }, "agent.log")).toEqual({ error: "ev-g1-7-abcd cites no artifact" });
  });

  it("refuses a FIFO left in a cited file's place at once, never blocking on it", async () => {
    const { stateDir, dir, record } = await stateWithArtifacts({ "agent.log": "recorded\n" });
    await rm(path.join(dir, "agent.log"));
    execFileSync("mkfifo", [path.join(dir, "agent.log")]);
    expect(await readCitedArtifact(stateDir, record, "agent.log")).toEqual({ error: "agent.log is not a regular file" });
  }, 5_000);

  it("refuses a citation without a digest: its bytes could not be told from a replacement", async () => {
    const { stateDir, dir, record } = await stateWithArtifacts({ "agent.log": "original" });
    await writeFile(path.join(dir, "agent.log"), "replaced");
    const undigested: EvidenceRecord = { ...record, payload: { command: { artifacts: { dir, files: [{ path: "agent.log", bytes: 8 }] } } } };
    expect(await readCitedArtifact(stateDir, undigested, "agent.log")).toEqual({ error: "ev-g1-7-abcd cites agent.log without its SHA-256, so it cannot be read as the cited bytes" });
  });
});
