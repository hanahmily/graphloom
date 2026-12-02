// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RunView } from "@graphloom/sdk";
import {
  createChildPluginHost,
  createInProcessPluginHost,
  createScriptedPluginHost,
  dispatch,
  sanitizedPluginEnv,
  type CallContext,
  type PluginHost,
} from "../src/index.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = (...parts: string[]) => path.join(here, "../test/fixtures", ...parts);
const workerJs = path.join(here, "../dist/worker.js");

const hosts: PluginHost[] = [];

afterEach(async () => {
  while (hosts.length > 0) {
    const h = hosts.pop();
    if (h) await h.close();
  }
});

function ctx(op: string): CallContext {
  return {
    runId: "run-1",
    operationId: op,
    expectedStateRevision: 0,
  };
}

function view(): RunView {
  return {
    runId: "run-1",
    task: { request: "hi" },
    current: { stageId: "write", attempt: 1 },
    receipts: [],
    evidence: [],
    outstanding: [],
    budgets: { agentInvocations: 10, jobs: 10, decisions: 10, corrections: 2 },
    validatorBindings: [],
    generation: 1,
    stateRevision: 0,
    activeVersion: "minimal@1",
  };
}

async function track(host: Promise<PluginHost>): Promise<PluginHost> {
  const h = await host;
  hosts.push(h);
  return h;
}

describe("createChildPluginHost", () => {
  it.each(["null", "[]", "true", "42", '"text"'])("observes non-object JSON %s as malformed", async (json) => {
    const host = await track(createChildPluginHost({
      entryModule: `json-${json}`,
      activeVersion: "v1",
      generation: 1,
      workerModule: fixture("bad-worker.mjs"),
      callbackTimeoutMs: 200,
    }));
    expect(await host.describe(ctx("op-non-object"))).toMatchObject({
      ok: false,
      observation: { code: "malformed" },
    });
  });

  it("loads a minimal plugin and round-trips describe/advance", async () => {
    const host = await track(
      createChildPluginHost({
        entryModule: fixture("minimal", "graph.mjs"),
        activeVersion: "minimal@1",
        generation: 1,
        workerModule: workerJs,
        callbackTimeoutMs: 3_000,
      }),
    );

    const described = await host.describe(ctx("op-describe"));
    expect(described.ok).toBe(true);
    if (!described.ok) throw new Error("expected ok");
    expect(described.value.graphId).toBe("minimal");

    const advanced = await host.advance(ctx("op-advance"), view());
    expect(advanced.ok).toBe(true);
    if (!advanced.ok) throw new Error("expected ok");
    expect(advanced.value.action.type).toBe("dispatch");
  });

  it("leaves no callback timer pending once a call returns, so the caller's process can exit at once", async () => {
    const host = await track(
      createChildPluginHost({
        entryModule: fixture("minimal", "graph.mjs"),
        activeVersion: "minimal@1",
        generation: 1,
        workerModule: workerJs,
        callbackTimeoutMs: 600_000,
      }),
    );
    expect((await host.describe(ctx("op-warm"))).ok).toBe(true);
    // Track only the host's own callback timers (armed with callbackTimeoutMs), not every timer in the
    // test process: unrelated timers starting or expiring between two process-wide counts made this flaky.
    const armed: unknown[] = [];
    const cleared = new Set<unknown>();
    const realSetTimeout = globalThis.setTimeout;
    const realClearTimeout = globalThis.clearTimeout;
    const set = vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
      const handle = realSetTimeout(fn, ms, ...args);
      if (ms === 600_000) armed.push(handle);
      return handle;
    }) as typeof setTimeout);
    const clear = vi.spyOn(globalThis, "clearTimeout").mockImplementation(((handle?: Parameters<typeof clearTimeout>[0]) => {
      cleared.add(handle);
      realClearTimeout(handle);
    }) as typeof clearTimeout);
    try {
      expect((await host.describe(ctx("op-describe"))).ok).toBe(true);
      expect((await host.advance(ctx("op-advance"), view())).ok).toBe(true);
    } finally {
      set.mockRestore();
      clear.mockRestore();
    }
    // A timer per call left armed would keep the event loop (a CLI run) alive for the full callback timeout.
    expect(armed.length).toBeGreaterThan(0);
    expect(armed.filter((t) => !cleared.has(t))).toEqual([]);
  });

  it("reports why the plugin entry failed to load, not the error envelope's missing run id", async () => {
    const host = await track(
      createChildPluginHost({
        entryModule: fixture("empty", "graph.mjs"),
        activeVersion: "empty@1",
        generation: 1,
        workerModule: workerJs,
        callbackTimeoutMs: 3_000,
      }),
    );
    const described = await host.describe(ctx("op-describe"));
    expect(described.ok).toBe(false);
    if (described.ok) throw new Error("expected a failure");
    expect(described.observation.message).toMatch(/failed to load plugin: plugin entry must export createGraph\(\) or default GraphPlugin/);
    expect(described.observation.message).not.toMatch(/runId must be a non-empty string/);
  });

  it("reports a load failure the child wrote and exited on before any call was made", async () => {
    const host = await track(
      createChildPluginHost({
        entryModule: fixture("empty", "graph.mjs"),
        activeVersion: "empty@1",
        generation: 1,
        workerModule: workerJs,
        callbackTimeoutMs: 3_000,
      }),
    );
    // Let the worker fail to load, write its error and exit before the first
    // call registers: the order CI hit, where the line used to be dropped.
    await new Promise((r) => setTimeout(r, 1_500));
    const described = await host.describe(ctx("op-describe-late"));
    expect(described.ok).toBe(false);
    if (described.ok) throw new Error("expected a failure");
    expect(described.observation.message).toMatch(/failed to load plugin: plugin entry must export createGraph\(\) or default GraphPlugin/);
  });

  it("bounds shutdown by the child's exit even when a descendant keeps its pipes open", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "gl-host-descendant-"));
    const entry = path.join(dir, "graph.mjs");
    // The plugin starts a descendant that inherits stdout/stderr and outlives it.
    await writeFile(
      entry,
      `import { spawn } from "node:child_process";\n` +
        `spawn(process.execPath, ["-e", "setTimeout(() => {}, 5000)"], { stdio: ["ignore", "inherit", "inherit"] }).unref();\n` +
        `setTimeout(() => process.exit(0), 100);\n` +
        `export function createGraph() { return { describe() { return {}; }, advance() { return {}; } }; }\n`,
      "utf8",
    );
    const host = await createChildPluginHost({ entryModule: entry, activeVersion: "d@1", generation: 1, workerModule: workerJs, callbackTimeoutMs: 3_000 });
    await new Promise((r) => setTimeout(r, 300));
    const started = Date.now();
    await host.close();
    expect(Date.now() - started).toBeLessThan(1_500);
    await rm(dir, { recursive: true, force: true });
  });

  it("attributes an oversized advance request to its real run, not a malformed-response failure", async () => {
    const host = await track(
      createChildPluginHost({
        entryModule: fixture("minimal", "graph.mjs"),
        activeVersion: "minimal@1",
        generation: 1,
        workerModule: workerJs,
        callbackTimeoutMs: 3_000,
        // The worker's bound comes from its environment (GRAPHLOOM_MAX_WIRE_BYTES): 16 MB here keeps the request small.
        env: { ...process.env, GRAPHLOOM_MAX_WIRE_BYTES: "16000000" },
      }),
    );
    // Large enough to exceed the worker's wire byte bound once serialized as part of the request.
    const huge: RunView = { ...view(), task: { request: "x".repeat(17_000_000) } };
    const result = await host.advance(ctx("op-huge"), huge);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected failure");
    expect(result.observation.code).toBe("oversized");
  });

  it("attributes an oversized recovery-scoped advance request too, not a stale-episode failure", async () => {
    const host = await track(
      createChildPluginHost({
        entryModule: fixture("minimal", "graph.mjs"),
        activeVersion: "minimal@1",
        generation: 1,
        workerModule: workerJs,
        callbackTimeoutMs: 3_000,
        env: { ...process.env, GRAPHLOOM_MAX_WIRE_BYTES: "16000000" },
      }),
    );
    const huge: RunView = { ...view(), task: { request: "x".repeat(17_000_000) } };
    const result = await host.advance({ ...ctx("op-huge-recovery"), recoveryEpisodeId: "recovery-1" }, huge);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected failure");
    expect(result.observation.code).toBe("oversized");
  });

  it("loads a second external plugin with the same host code", async () => {
    const host = await track(
      createChildPluginHost({
        entryModule: fixture("secondary", "graph.mjs"),
        activeVersion: "secondary@2",
        generation: 3,
        workerModule: workerJs,
        callbackTimeoutMs: 3_000,
      }),
    );

    const described = await host.describe(ctx("op-sec"));
    expect(described.ok).toBe(true);
    if (!described.ok) throw new Error("expected ok");
    expect(described.value.graphId).toBe("secondary");
  });

  it("keeps NDJSON intact when the plugin writes to stdout/console", async () => {
    const host = await track(
      createChildPluginHost({
        entryModule: fixture("chatty", "graph.mjs"),
        activeVersion: "chatty@1",
        generation: 1,
        workerModule: workerJs,
        callbackTimeoutMs: 3_000,
      }),
    );

    const described = await host.describe(ctx("op-chatty"));
    expect(described.ok).toBe(true);
    if (!described.ok) throw new Error(`expected ok, got ${JSON.stringify(described)}`);
    expect(described.value.graphId).toBe("chatty");
  });

  it("surfaces spawn failures without an unhandled child error", async () => {
    await expect(
      createChildPluginHost({
        entryModule: fixture("minimal", "graph.mjs"),
        activeVersion: "spawn-fail@1",
        generation: 1,
        workerModule: workerJs,
        cwd: path.join(here, "definitely-missing-cwd"),
        callbackTimeoutMs: 3_000,
      }),
    ).rejects.toThrow(/spawn failed|ENOENT|failed during startup|exited during startup/);
  });

  it("observes process exit during advance as crash", async () => {
    const host = await track(
      createChildPluginHost({
        entryModule: fixture("crashing", "graph.mjs"),
        activeVersion: "crash@1",
        generation: 1,
        workerModule: workerJs,
        callbackTimeoutMs: 3_000,
      }),
    );

    const result = await host.advance(ctx("op-crash"), view());
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected observation");
    expect(result.observation.code).toBe("crash");
  });

  it("observes hang as timeout and keeps the caller responsive", async () => {
    const host = await track(
      createChildPluginHost({
        entryModule: fixture("hanging", "graph.mjs"),
        activeVersion: "hang@1",
        generation: 1,
        workerModule: workerJs,
        callbackTimeoutMs: 200,
      }),
    );

    const started = Date.now();
    const result = await host.advance(ctx("op-hang"), view());
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected observation");
    expect(result.observation.code).toBe("timeout");
  });

  it("rejects stale generation replies", async () => {
    const host = await track(
      createChildPluginHost({
        entryModule: "stale-generation",
        activeVersion: "v1",
        generation: 5,
        workerModule: fixture("bad-worker.mjs"),
        callbackTimeoutMs: 3_000,
      }),
    );

    // bad-worker: argv[2] is entryModule "stale-generation" which equals mode.
    const result = await host.describe(ctx("op-stale"));
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected observation");
    expect(result.observation.code).toBe("stale");
  });

  it("rejects malformed wire responses", async () => {
    const host = await track(
      createChildPluginHost({
        entryModule: "malformed",
        activeVersion: "v1",
        generation: 1,
        workerModule: fixture("bad-worker.mjs"),
        callbackTimeoutMs: 3_000,
      }),
    );

    const result = await host.describe(ctx("op-bad"));
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected observation");
    expect(["malformed", "unknown"]).toContain(result.observation.code);
  });

  it("uses a fresh process per activation (new generation/version)", async () => {
    const first = await track(
      createChildPluginHost({
        entryModule: fixture("minimal", "graph.mjs"),
        activeVersion: "minimal@1",
        generation: 1,
        workerModule: workerJs,
        callbackTimeoutMs: 3_000,
      }),
    );
    const d1 = await first.describe(ctx("g1"));
    expect(d1.ok).toBe(true);
    await first.close();

    const second = await track(
      createChildPluginHost({
        entryModule: fixture("minimal", "graph.mjs"),
        activeVersion: "minimal@2",
        generation: 2,
        workerModule: workerJs,
        callbackTimeoutMs: 3_000,
      }),
    );
    expect(second.generation).toBe(2);
    expect(second.activeVersion).toBe("minimal@2");
    const d2 = await second.describe(ctx("g2"));
    expect(d2.ok).toBe(true);
  });
});

describe("createScriptedPluginHost", () => {
  it("keeps an in-process scripted adapter for CI paths", async () => {
    const host = createScriptedPluginHost(
      {
        definition: {
          graphId: "scripted",
          version: "0",
          stages: [{ id: "write", name: "Write", requirementIds: ["r"] }],
          requirements: [
            { id: "r", statement: "s", evidenceSchema: "e" },
          ],
          defaultValidators: [
            { requirementId: "r", validatorId: "v", version: "1" },
          ],
        },
        advances: [
          dispatch(
            {
              stageId: "write",
              kind: "agent",
              purpose: "work",
              instruction: "go",
            },
            "scripted",
          ),
        ],
      },
      { activeVersion: "scripted@0", generation: 1 },
    );
    hosts.push(host);

    const d = await host.describe(ctx("s0"));
    expect(d.ok).toBe(true);
    const a = await host.advance(ctx("s1"), view());
    expect(a.ok).toBe(true);
    if (!a.ok) throw new Error("expected ok");
    expect(a.value.action.type).toBe("dispatch");
  });
});

describe("task config", () => {
  const configured = (config?: unknown) =>
    track(
      createChildPluginHost({
        entryModule: fixture("configured", "graph.mjs"),
        activeVersion: "configured@1",
        generation: 1,
        workerModule: workerJs,
        callbackTimeoutMs: 3_000,
        ...(config !== undefined ? { config } : {}),
      }),
    );

  it("attaches the run's config to describe, advance, evaluate and rehearsal, unread", async () => {
    const config = { profile: { nested: [1, "two", null] }, graph: "not-the-task-graph" };
    const host = await configured(config);
    const described = await host.describe(ctx("op-describe"));
    expect(described.ok && described.value.requirements[0]!.statement).toBe(`describe saw ${JSON.stringify(config)}`);
    const advanced = await host.advance(ctx("op-advance"), view());
    expect(advanced.ok && advanced.value.action).toEqual({ type: "stop", stop: { reason: "echo", blocker: JSON.stringify(config) } });
    const evaluated = await host.evaluate!(ctx("op-evaluate"), "echo", { requirementId: "r", statement: "s", evidence: [] });
    expect(evaluated.ok && evaluated.value.reason).toBe(JSON.stringify(config));
    const rehearsal = await host.rehearsal!(ctx("op-rehearsal"), fixture("configured", "graph.mjs"));
    expect(rehearsal.ok && rehearsal.value?.scenarios.happy!.expect.stopReason).toBe(JSON.stringify(config));
  });

  it("sends no config when the run has none", async () => {
    const host = await configured();
    const described = await host.describe(ctx("op-describe"));
    expect(described.ok && described.value.requirements[0]!.statement).toBe("describe saw null");
    const advanced = await host.advance(ctx("op-advance"), view());
    expect(advanced.ok && advanced.value.action).toEqual({ type: "stop", stop: { reason: "echo", blocker: "null" } });
  });

  it("passes the config to an in-process plugin's describe and advance", async () => {
    const seen: unknown[] = [];
    const host = createInProcessPluginHost(
      {
        describe: (config?: unknown) => {
          seen.push(config);
          return { graphId: "g", version: "1", stages: [], requirements: [], defaultValidators: [] };
        },
        advance: (v) => {
          seen.push(v.config);
          return { action: { type: "stop", stop: { reason: "r", blocker: "b" } }, reason: "r" };
        },
      },
      { activeVersion: "g@1", config: [42] },
    );
    hosts.push(host);
    await host.describe(ctx("d"));
    await host.advance(ctx("a"), view());
    expect(seen).toEqual([[42], [42]]);
  });
});

describe("loopCandidates", () => {
  const input = (profile: unknown) => ({ protocol: 1 as const, profile, now: "2026-03-04T05:06:07.000Z", round: 0, results: [] });
  const open = (timeout = 2_000) => track(createChildPluginHost({ entryModule: fixture("looping", "graph.mjs"), activeVersion: "looping@1", generation: 1, workerModule: workerJs, callbackTimeoutMs: timeout }));

  it("carries the input to the hook in the child and the reply back, sync or async", async () => {
    const host = await open();
    expect(await host.loopCandidates!(ctx("op-1"), input({}))).toEqual({ ok: true, value: { candidates: [{ key: "round:0", taskArgs: ["0"] }] } });
    expect(await host.loopCandidates!(ctx("op-2"), input({ mode: "async" }))).toEqual({ ok: true, value: { candidates: [{ key: "day:2026-03-04", taskArgs: [] }] } });
  });

  it("reports a thrown hook error as an observation naming the message", async () => {
    const host = await open();
    const result = await host.loopCandidates!(ctx("op-throw"), input({ mode: "throw" }));
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected observation");
    expect(result.observation.message).toContain("hook exploded");
  });

  it("observes a hanging hook as a timeout", async () => {
    const host = await open(200);
    const started = Date.now();
    const result = await host.loopCandidates!(ctx("op-hang"), input({ mode: "hang" }));
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(result).toMatchObject({ ok: false, observation: { code: "timeout" } });
  });

  it("answers no reply from a graph without the hook", async () => {
    const host = await track(createChildPluginHost({ entryModule: fixture("minimal", "graph.mjs"), activeVersion: "minimal@1", generation: 1, workerModule: workerJs, callbackTimeoutMs: 2_000 }));
    expect(await host.loopCandidates!(ctx("op-none"), input({}))).toEqual({ ok: true });
  });

  it("answers a thrown error and a missing hook in process too", async () => {
    const plugin = { describe: () => ({}) as never, advance: () => ({}) as never };
    const none = createInProcessPluginHost(plugin, { activeVersion: "v1" });
    expect(await none.loopCandidates!(ctx("a"), input({}))).toEqual({ ok: true, value: undefined });
    const bad = createInProcessPluginHost({ ...plugin, loopCandidates: () => { throw new Error("boom"); } }, { activeVersion: "v1" });
    expect(await bad.loopCandidates!(ctx("b"), input({}))).toMatchObject({ ok: false, observation: { message: "boom" } });
  });
});

describe("launcher", () => {
  it("starts the worker through the wrapper it is given, with the worker command passed to it, and the protocol on stdin/stdout", async () => {
    const seen: Array<readonly string[]> = [];
    const host = await track(createChildPluginHost({
      entryModule: fixture("looping", "graph.mjs"),
      activeVersion: "looping@1",
      generation: 1,
      workerModule: workerJs,
      callbackTimeoutMs: 2_000,
      launcher: (worker) => {
        seen.push(worker);
        return { command: "sh", args: ["-c", '"$@"; exit $?', "sh", ...worker] };
      },
    }));
    expect(seen).toEqual([[process.execPath, workerJs, fixture("looping", "graph.mjs")]]);
    expect(await host.loopCandidates!(ctx("op-1"), { protocol: 1, profile: {}, now: "2026-03-04T05:06:07.000Z", round: 0, results: [] })).toMatchObject({ ok: true });
  });

  it("reports a wrapper that cannot start as a startup failure", async () => {
    await expect(createChildPluginHost({
      entryModule: fixture("looping", "graph.mjs"), activeVersion: "looping@1", generation: 1, workerModule: workerJs,
      launcher: () => ({ command: "/nonexistent/launcher", args: [] }),
    })).rejects.toThrow(/spawn failed/);
  });
});

describe("the child's environment", () => {
  /** A plugin whose prepareTask reports the names (never the values) of the environment it was started with. */
  const ENV_REPORTER = `export function createGraph() {
  return {
    describe: () => ({ graphId: "env", version: "1", stages: [{ id: "s", name: "S", requirementIds: [] }], requirements: [], defaultValidators: [] }),
    advance: () => ({ action: { type: "stop", stop: { reason: "complete" } }, reason: "x" }),
    prepareTask: () => ({ refused: Object.keys(process.env).sort().join(",") }),
  };
}
`;
  const SECRETS = { GITHUB_TOKEN: "s1", GRAPHLOOM_REVIEW_WRITE_TOKEN: "s2", SOME_SERVICE_TOKEN: "s3", ANTHROPIC_API_KEY: "s4", NODE_OPTIONS: "--no-warnings" } as const;

  async function seenNames(env?: NodeJS.ProcessEnv): Promise<string[]> {
    const dir = await mkdtemp(path.join(os.tmpdir(), "gl-host-env-"));
    try {
      await writeFile(path.join(dir, "graph.mjs"), ENV_REPORTER);
      const host = await track(createChildPluginHost({ entryModule: path.join(dir, "graph.mjs"), activeVersion: "env@1", generation: 1, workerModule: workerJs, cwd: dir, callbackTimeoutMs: 5_000, ...(env !== undefined ? { env } : {}) }));
      const r = await host.prepareTask!(ctx("op-env"), { args: [], repo: { remotes: [], head: "" }, options: { dryRun: false } });
      if (!r.ok) throw new Error(`prepareTask failed: ${JSON.stringify(r.observation)}`);
      return (r.value as { refused: string }).refused.split(",");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  it("is the filtered plugin environment when the caller names none: no token or key reaches plugin code", async () => {
    const saved = { ...process.env };
    Object.assign(process.env, SECRETS);
    try {
      const names = await seenNames();
      for (const name of Object.keys(SECRETS)) expect(names).not.toContain(name);
      expect(names).toEqual(expect.arrayContaining(["PATH", "HOME", "GRAPHLOOM_PLUGIN_CWD"]));
    } finally {
      process.env = saved;
    }
  });

  it("sanitizedPluginEnv filters a caller's own environment the same way", async () => {
    const names = await seenNames(sanitizedPluginEnv("/bundle", undefined, { PATH: process.env.PATH, HOME: "/home/x", ...SECRETS }));
    for (const name of Object.keys(SECRETS)) expect(names).not.toContain(name);
    expect(names).toEqual(expect.arrayContaining(["PATH", "HOME", "GRAPHLOOM_PLUGIN_CWD"]));
  });
});
