// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  BUILTIN_DIAGNOSE_EXECUTOR_ID,
  createScriptedGraph,
  defineExecutor,
  stop,
  supervise,
  type ExecutorContext,
  type GraphDecision,
  type GraphDefinition,
} from "@graphloom/sdk";
import { createScriptedRunner, createTrustedInProcessRunner } from "@graphloom/runner";
import { createScriptedSupervisor, type SupervisorInput, type SupervisorProposal } from "@graphloom/supervisor";
import { createController, loadRunState, readCitedArtifact } from "@graphloom/controller";
import { createDiagnoseExecutor, diagnoseInputProblem, MAX_STDOUT_TAIL_BYTES, type DiagnoseExec, type ExecResult } from "../src/diagnose.js";

const execFileAsync = promisify(execFile);
const here = path.dirname(fileURLToPath(import.meta.url));
const helloBundle = path.join(path.resolve(here, "../../.."), "examples/plugins/hello");

const temps: string[] = [];
afterEach(async () => {
  while (temps.length > 0) await rm(temps.pop()!, { recursive: true, force: true });
});

const RUN_ID = "diag-run";

/** A kind kubeconfig as `kubectl config view --raw -o json` prints it. */
function kubeconfig(cluster: string, server = "https://127.0.0.1:18143", user: Record<string, unknown> = { "client-certificate-data": "Y2VydA==", "client-key-data": "a2V5" }) {
  return {
    apiVersion: "v1",
    kind: "Config",
    clusters: [{ name: `kind-${cluster}`, cluster: { server, "certificate-authority-data": "Y2E=" } }],
    users: [{ name: `kind-${cluster}`, user }],
    contexts: [{ name: `kind-${cluster}`, context: { cluster: `kind-${cluster}`, user: `kind-${cluster}` } }],
    "current-context": `kind-${cluster}`,
  };
}

/** A container as `docker inspect` prints it. */
function container(id: string, name: string, options: { labels?: Record<string, string>; mounts?: string[]; port?: string; image?: string } = {}) {
  return {
    Id: id.padEnd(64, "0"),
    Name: `/${name}`,
    Image: `sha256:${(options.image ?? id).padEnd(64, "a")}`,
    State: { Status: "running" },
    Config: { Image: `${name}-image:latest`, Labels: options.labels ?? {} },
    Mounts: (options.mounts ?? []).map((Source) => ({ Source })),
    NetworkSettings: { Ports: options.port !== undefined ? { "6443/tcp": [{ HostIp: "127.0.0.1", HostPort: options.port }] } : {} },
  };
}

interface Fake {
  exec: DiagnoseExec;
  calls: Array<{ file: string; args: string[]; kubeconfig?: string }>;
}

/** Stand-in kubectl and docker: `config view` prints the file it is given; the rest answer from `containers` and `outputs`. */
function fakeExec(containers: ReturnType<typeof container>[], outputs: { kubectl?: string; docker?: string; nodes?: Record<string, string[]> } = {}): Fake {
  const calls: Fake["calls"] = [];
  const ok = (stdout: string): ExecResult => ({ exitCode: 0, signal: null, timedOut: false, stdout, stderr: "" });
  const exec: DiagnoseExec = async (file, args) => {
    const at = args.indexOf("--kubeconfig");
    const config = at >= 0 ? args[at + 1] : undefined;
    calls.push({ file, args: [...args], ...(config !== undefined ? { kubeconfig: await readFile(config, "utf8") } : {}) });
    if (file === "kubectl" && args[0] === "config") return ok(await readFile(config!, "utf8"));
    if (file === "kubectl" && args[0] === "get" && args[1] === "nodes") {
      // The cluster answers only credentials it issued: here, the contexts `nodes` lists.
      const nodes = outputs.nodes?.[args[args.indexOf("--context") + 1]!];
      return nodes === undefined ? { exitCode: 1, signal: null, timedOut: false, stdout: "", stderr: "error: You must be logged in to the server (Unauthorized)" } : ok(nodes.map((n) => `node/${n}\n`).join(""));
    }
    if (file === "kubectl") return ok(outputs.kubectl ?? "NAME        READY   STATUS             RESTARTS\nmock-agent  0/1     CrashLoopBackOff   4\n");
    if (file === "docker" && args[0] === "ps" && args.includes("-aq")) return ok(containers.map((c) => c.Id).join("\n"));
    if (file === "docker" && args[0] === "inspect" && args[1] === "--type") {
      const ids = args.slice(3);
      return ok(JSON.stringify(containers.filter((c) => ids.includes(c.Id))));
    }
    return ok(outputs.docker ?? `${file} ${args.join(" ")}\n`);
  };
  return { exec, calls };
}

/** A run's directories: its state directory (with a checkout holding a kind kubeconfig) and its worktree. */
async function runDirs(kubeconfigs: Record<string, unknown> = { "checkouts/op-1/.build/gl-1/kubeconfig": kubeconfig("obs-gl-1") }) {
  const root = await mkdtemp(path.join(os.tmpdir(), "gl-diagnose-"));
  temps.push(root);
  const stateDir = path.join(root, "state");
  const worktreePath = path.join(root, "worktree");
  await mkdir(path.join(stateDir, "artifacts"), { recursive: true });
  await mkdir(worktreePath, { recursive: true });
  for (const [rel, config] of Object.entries(kubeconfigs)) {
    await mkdir(path.dirname(path.join(stateDir, rel)), { recursive: true });
    await writeFile(path.join(stateDir, rel), JSON.stringify(config));
  }
  const ctx: ExecutorContext = { runId: RUN_ID, operationId: "op-9", generation: 1, worktreePath, artifactDir: path.join(stateDir, "artifacts"), readOnly: true };
  return { root, stateDir, worktreePath, ctx };
}

type Out = { status: string; summary: string; evidence: Array<{ payload: { diagnose: Record<string, unknown> } }> };
const run = async (fake: Fake, input: unknown, ctx: ExecutorContext): Promise<{ out: Out; diagnose: Record<string, unknown> }> => {
  const def = createDiagnoseExecutor({ exec: fake.exec, env: {} });
  expect(def.inputProblem!(input)).toBeUndefined();
  const out = (await def.execute(input, ctx)) as Out;
  return { out, diagnose: out.evidence[0]!.payload.diagnose };
};

describe("the diagnostic executor's allowlist", () => {
  it("accepts kubectl get|describe|logs and docker ps|inspect|logs|images with validated parameters", () => {
    for (const input of [
      { tool: "inventory" },
      { tool: "kubectl", verb: "get", resource: "jobs,pods", allNamespaces: true, output: "wide" },
      { tool: "kubectl", verb: "get", resource: "pods", namespace: "observability", selector: "app=mock-agent" },
      { tool: "kubectl", verb: "describe", resource: "job", name: "schemas-1", namespace: "default" },
      { tool: "kubectl", verb: "logs", resource: "job", name: "schemas-1", namespace: "default", tail: 200, previous: true },
      { tool: "kubectl", verb: "logs", selector: "app=mock-agent", allContainers: true },
      { tool: "docker", verb: "ps" },
      { tool: "docker", verb: "images" },
      { tool: "docker", verb: "inspect", target: "obs-gl-1-control-plane" },
      { tool: "docker", verb: "logs", target: "obs-gl-1-control-plane", tail: 100 },
    ]) {
      expect(diagnoseInputProblem(input), JSON.stringify(input)).toBeUndefined();
    }
  });

  it("refuses anything else: other verbs and tools, secrets, shell text, unknown fields, unbounded logs", () => {
    const refused: Array<[unknown, RegExp]> = [
      [{ tool: "kubectl", verb: "delete", resource: "pods" }, /kubectl verb must be one of get, describe, logs/],
      [{ tool: "kubectl", verb: "exec", name: "x" }, /kubectl verb/],
      [{ tool: "docker", verb: "exec", target: "x" }, /docker verb must be one of ps, inspect, logs, images/],
      [{ tool: "docker", verb: "run", target: "alpine" }, /docker verb/],
      [{ tool: "sh", verb: "-c" }, /tool must be kubectl, docker or inventory/],
      [{ tool: "kubectl", verb: "get", resource: "secrets" }, /secrets: secrets are never read/],
      [{ tool: "kubectl", verb: "get", resource: "pods,secret" }, /secret: secrets are never read/],
      [{ tool: "kubectl", verb: "describe", resource: "secrets.v1" }, /secrets are never read/],
      [{ tool: "kubectl", verb: "get", resource: "pods; rm -rf ~" }, /resource must be/],
      [{ tool: "kubectl", verb: "logs", name: "$(id)" }, /name must be/],
      [{ tool: "kubectl", verb: "get", resource: "pods", selector: "app in (a, b)" }, /selector must be/],
      [{ tool: "kubectl", verb: "get", resource: "pods", raw: "/api" }, /raw: unknown property/],
      [{ tool: "kubectl", verb: "get", resource: "pods", container: "x" }, /container does not apply to kubectl get/],
      [{ tool: "kubectl", verb: "logs" }, /needs a name or a selector/],
      [{ tool: "kubectl", verb: "logs", name: "p", tail: 100_000 }, /tail must be an integer from 1 to 5000/],
      [{ tool: "kubectl", verb: "get" }, /kubectl get needs resource/],
      [{ tool: "docker", verb: "logs" }, /docker logs needs target/],
      [{ tool: "docker", verb: "ps", target: "x" }, /target does not apply to docker ps/],
      [{ tool: "docker", verb: "inspect", target: "--format={{.}}" }, /target must be/],
      [{ tool: "inventory", verb: "ls" }, /inventory takes no verb/],
    ];
    for (const [input, message] of refused) expect(diagnoseInputProblem(input), JSON.stringify(input)).toMatch(message);
  });
});

describe("the diagnostic executor on the run's own cluster and containers", () => {
  it("runs kubectl against the run's own kubeconfig, as checked, and records the bounded output as evidence", async () => {
    const { ctx, stateDir } = await runDirs();
    const big = `${"x".repeat(MAX_STDOUT_TAIL_BYTES)}\nthe last line names the cause\n`;
    const fake = fakeExec([], { kubectl: big });
    const { out, diagnose } = await run(fake, { tool: "kubectl", verb: "get", resource: "jobs,pods", allNamespaces: true, output: "wide" }, ctx);
    expect(out.status).toBe("ok");
    const call = fake.calls.find((c) => c.file === "kubectl" && c.args[0] === "get")!;
    expect(call.args.slice(0, 4)).toEqual(["get", "jobs,pods", "--all-namespaces", "--output"]);
    // kubectl reads the configuration that was checked, a copy, never the run's file again.
    const used = call.args[call.args.indexOf("--kubeconfig") + 1]!;
    expect(used.startsWith(stateDir)).toBe(false);
    expect(JSON.parse(call.kubeconfig!).clusters[0].name).toBe("kind-obs-gl-1");
    expect(call.args).toContain("--request-timeout=20s");
    expect(diagnose).toMatchObject({ tool: "kubectl", verb: "get", exitCode: 0, timedOut: false, truncated: { stdout: true, stderr: false } });
    expect(diagnose.kubeconfig).toBe(path.join(stateDir, "checkouts/op-1/.build/gl-1/kubeconfig"));
    expect(Buffer.byteLength(diagnose.stdoutTail as string)).toBeLessThanOrEqual(MAX_STDOUT_TAIL_BYTES);
    expect(diagnose.stdoutTail).toContain("the last line names the cause");
    // The whole output is kept in the run's artifacts and cited, so read_artifact pages past the tail.
    expect(diagnose.artifacts).toMatchObject({ dir: path.join(stateDir, "diagnose", "op-9"), files: [{ path: "stdout.txt", bytes: Buffer.byteLength(big) }] });
    const record = { ref: "ev-g1-3-aaaa", kind: "other" as const, payload: { diagnose } };
    const first = await readCitedArtifact(stateDir, record, "stdout.txt");
    expect(first).toMatchObject({ offset: 0, size: Buffer.byteLength(big), eof: false, text: "x".repeat(6000) });
    const last = await readCitedArtifact(stateDir, record, "stdout.txt", Buffer.byteLength(big) - 30);
    expect(last).toMatchObject({ eof: true, text: "\nthe last line names the cause\n".slice(-30) });
  });

  it("keeps its output only where no job writes, and never through a link", async () => {
    // A confined job writes the run's artifact directory: links it planted there are never reached.
    const { ctx, stateDir, root } = await runDirs();
    const outside = path.join(root, "host");
    await mkdir(outside);
    await symlink(outside, path.join(stateDir, "artifacts", "reports"));
    const kept = await run(fakeExec([]), { tool: "kubectl", verb: "get", resource: "pods" }, ctx);
    expect(kept.diagnose.artifacts).toMatchObject({ dir: path.join(stateDir, "diagnose", "op-9"), files: [{ path: "stdout.txt" }] });
    // And a link in its own place (no job can put one there) is refused, not followed.
    const again = await runDirs();
    await symlink(outside, path.join(again.stateDir, "diagnose"));
    const refused = await run(fakeExec([]), { tool: "kubectl", verb: "get", resource: "pods" }, again.ctx);
    expect(refused.diagnose.artifacts).toMatchObject({ files: [], unreadable: expect.stringMatching(/is not a real directory/) });
    expect(await readdir(outside)).toEqual([]);
  });

  it("refuses a kubeconfig that could run code or reach another cluster, one outside the run, and a run with none", async () => {
    const withExec = await runDirs({ "scratch/kubeconfig": kubeconfig("x", undefined, { exec: { command: "/bin/sh", args: ["-c", "id"] } }) });
    const execUser = await run(fakeExec([]), { tool: "kubectl", verb: "get", resource: "pods" }, withExec.ctx);
    expect(execUser.diagnose.refused).toMatch(/sets exec: only inline credentials are allowed/);

    const remote = await runDirs({ "scratch/kubeconfig": kubeconfig("x", "https://prod.example.com:6443") });
    expect((await run(fakeExec([]), { tool: "kubectl", verb: "get", resource: "pods" }, remote.ctx)).diagnose.refused).toMatch(/not on this machine's loopback/);

    const tokenFile = await runDirs({ "scratch/kubeconfig": kubeconfig("x", undefined, { tokenFile: "/home/op/.kube/token" }) });
    expect((await run(fakeExec([]), { tool: "kubectl", verb: "get", resource: "pods" }, tokenFile.ctx)).diagnose.refused).toMatch(/sets tokenFile/);

    const outside = await runDirs();
    const elsewhere = path.join(outside.root, "kubeconfig");
    await writeFile(elsewhere, JSON.stringify(kubeconfig("y")));
    const named = await run(fakeExec([]), { tool: "kubectl", verb: "get", resource: "pods", kubeconfig: elsewhere }, outside.ctx);
    expect(named.diagnose.refused).toMatch(/is not inside the run's directories/);

    const none = await runDirs({});
    const fake = fakeExec([]);
    expect((await run(fake, { tool: "kubectl", verb: "get", resource: "pods" }, none.ctx)).diagnose.refused).toMatch(/the run has no kubeconfig/);
    expect(fake.calls).toEqual([]);
  });

  it("reads only the run's own containers: GraphLoom's label, its authenticated kind cluster's nodes, a mount inside the run", async () => {
    // The run wrote three kubeconfigs: its own cluster's; one naming another cluster at that cluster's port, without
    // its credentials; one naming a third cluster but pointing at a server of the run's own, which accepts anything.
    const { ctx, worktreePath } = await runDirs({
      "checkouts/op-1/.build/gl-1/kubeconfig": kubeconfig("obs-gl-1"),
      "scratch/kubeconfig": kubeconfig("other", "https://127.0.0.1:5432"),
      "scratch/fake/kubeconfig": kubeconfig("third", "https://127.0.0.1:19999"),
      "scratch/v6/kubeconfig": kubeconfig("fourth", "https://[::1]:25443"),
    });
    const containers = [
      container("aaaaaaaaaaaa", "gl-job", { labels: { "graphloom.run": RUN_ID } }),
      container("bbbbbbbbbbbb", "obs-gl-1-control-plane", { labels: { "io.x-k8s.kind.cluster": "obs-gl-1" }, port: "18143" }),
      container("cccccccccccc", "builder", { mounts: [path.join(worktreePath, "src")] }),
      container("dddddddddddd", "someone-elses-db", { labels: { "graphloom.run": "another-run" }, port: "5432", mounts: [path.join(worktreePath, "src")] }),
      container("eeeeeeeeeeee", "other-control-plane", { labels: { "io.x-k8s.kind.cluster": "other" }, port: "5432" }),
      container("ffffffffffff", "third-control-plane", { labels: { "io.x-k8s.kind.cluster": "third" }, port: "24443" }),
      // Published on 127.0.0.1 only: a listener of the run's own at [::1] with the same port is not this cluster.
      container("abababababab", "fourth-control-plane", { labels: { "io.x-k8s.kind.cluster": "fourth" }, port: "25443" }),
    ];
    const fake = fakeExec(containers, { nodes: { "kind-obs-gl-1": ["obs-gl-1-control-plane"], "kind-third": ["third-control-plane"], "kind-fourth": ["fourth-control-plane"] } });
    const inventory = await run(fake, { tool: "inventory" }, ctx);
    expect((inventory.diagnose.containers as Array<{ name: string; why: string }>).map((c) => [c.name, c.why])).toEqual([
      ["gl-job", `label graphloom.run=${RUN_ID}`],
      ["obs-gl-1-control-plane", "node of kind cluster obs-gl-1, whose API server accepts the run's kubeconfig"],
      ["builder", `mounts ${path.join(worktreePath, "src")}, inside the run's directories`],
    ]);

    const ps = await run(fake, { tool: "docker", verb: "ps" }, ctx);
    const listed = fake.calls.at(-1)!;
    expect(listed.args.filter((a) => a.startsWith("id="))).toEqual(containers.slice(0, 3).map((c) => `id=${c.Id}`));
    expect(ps.diagnose.argv).toEqual(["docker", ...listed.args]);

    const logs = await run(fake, { tool: "docker", verb: "logs", target: "obs-gl-1-control-plane", tail: 50 }, ctx);
    expect(fake.calls.at(-1)!.args).toEqual(["logs", "--timestamps", "--tail", "50", containers[1]!.Id]);
    expect(logs.diagnose).toMatchObject({ exitCode: 0, container: { name: "obs-gl-1-control-plane" } });

    const before = fake.calls.length;
    const unauthenticated = await run(fake, { tool: "docker", verb: "inspect", target: "other-control-plane" }, ctx);
    expect(unauthenticated.diagnose.refused).toMatch(/other-control-plane is not a container or image of this run/);
    // A server of the run's own answering for another cluster is never asked: its port is not that cluster's.
    const spoofed = await run(fake, { tool: "docker", verb: "logs", target: "third-control-plane" }, ctx);
    expect(spoofed.diagnose.refused).toMatch(/third-control-plane is not a container of this run/);
    expect(fake.calls.some((c) => c.args.includes("kind-third"))).toBe(false);
    expect((await run(fake, { tool: "docker", verb: "logs", target: "fourth-control-plane" }, ctx)).diagnose.refused).toMatch(/is not a container of this run/);
    expect(fake.calls.some((c) => c.args.includes("kind-fourth"))).toBe(false);
    const foreign = await run(fake, { tool: "docker", verb: "logs", target: "someone-elses-db" }, ctx);
    expect(foreign.diagnose.refused).toMatch(/someone-elses-db is not a container of this run/);
    const image = await run(fake, { tool: "docker", verb: "inspect", target: "postgres:16" }, ctx);
    expect(image.diagnose.refused).toMatch(/is not a container or image of this run/);
    // Refused targets ran nothing but the listing that found them foreign.
    expect(fake.calls.slice(before).every((c) => c.args[0] !== "logs" && !(c.args[0] === "image"))).toBe(true);
  });
});

describe("the supervisor's diagnostic job", () => {
  const definition: GraphDefinition = {
    graphId: "hello",
    version: (JSON.parse(readFileSync(path.join(helloBundle, "graphloom.manifest.json"), "utf8")) as { version: string }).version,
    stages: [
      { id: "write", name: "Write", requirementIds: ["greeting-bytes"] },
      { id: "review", name: "Review", requirementIds: ["independent-review"] },
    ],
    requirements: [
      {
        id: "greeting-bytes",
        statement: "GREETING.txt contains exactly the UTF-8 bytes Hello, GraphLoom!\\n and is the only changed path in the workspace (excluding Git metadata).",
        evidenceSchema: "workspace-bytes-v1",
      },
      { id: "independent-review", statement: "An independent read-only reviewer approves the current GREETING.txt revision against the pinned task.", evidenceSchema: "review-verdict-v1" },
    ],
    defaultValidators: [
      { requirementId: "greeting-bytes", validatorId: "never", version: "1" },
      { requirementId: "independent-review", validatorId: "never", version: "1" },
    ],
  };
  const diagnoseJob = (input: unknown): GraphDecision => ({
    reason: "read the run's own cluster: the e2e check's pods",
    action: {
      type: "dispatch",
      job: { stageId: "write", kind: "command", purpose: "diagnostic", readOnly: true, instruction: "list the e2e cluster's jobs and pods", executor: { id: BUILTIN_DIAGNOSE_EXECUTOR_ID }, input },
    },
  });

  it("reaches a run pinned before it existed: a resume adds it to the run's executors, input shape and all", async () => {
    const env = await makeEnv();
    const echo = defineExecutor({ id: "test.echo/run", effect: "read", execute: () => ({ status: "ok", summary: "echo" }) });
    const older = createTrustedInProcessRunner({ executors: [echo], fallback: createScriptedRunner({ jobs: [] }) });
    const controller = createController();
    const plugin = () => createScriptedGraph({ definition, advances: [supervise({ reason: "the e2e check failed" }, "hand over")] });
    const report = await controller.run({
      taskPath: env.taskPath,
      plugin: plugin(),
      validators: { never: { evaluate: () => ({ status: "inconclusive", reason: "test" }) } },
      runner: older,
      stateRoot: env.stateRoot,
      runId: "pinned-before",
      supervisor: createScriptedSupervisor({ decisions: [stop({ reason: "host limits", blocker: "raise them" }, "stop")] }),
    });
    expect((await loadRunState(report.stateDir)).executorCatalog?.map((e) => e.id)).toEqual(["test.echo/run"]);

    const current = createTrustedInProcessRunner({
      executors: [createDiagnoseExecutor({ exec: fakeExec([]).exec, env: {} })],
      builtin: true,
      fallback: older,
    });
    const seen: SupervisorInput[] = [];
    const resumed = await controller.resume({
      runRef: report.stateDir,
      plugin: plugin(),
      validators: { never: { evaluate: () => ({ status: "inconclusive", reason: "test" }) } },
      runner: current,
      supervisor: createScriptedSupervisor({ decisions: [(input) => (seen.push(input), stop({ reason: "seen", blocker: "test ends here" }, "stop"))] }),
    });
    expect(resumed.stopReason, resumed.blocker).toBe("seen");
    expect((await loadRunState(report.stateDir)).executorCatalog?.map((e) => e.id)).toEqual(["test.echo/run", BUILTIN_DIAGNOSE_EXECUTOR_ID]);
    const view = seen[0]!.view.executors?.find((e) => e.id === BUILTIN_DIAGNOSE_EXECUTOR_ID);
    expect(view?.inputShape?.example).toMatchObject({ tool: "kubectl", verb: "get" });
  }, 60_000);

  it("is dispatched in recovery, refused in-turn outside the allowlist, charged as a job, and recorded as evidence", async () => {
    const env = await makeEnv();
    const fake = fakeExec([]);
    const runner = createTrustedInProcessRunner({
      executors: [createDiagnoseExecutor({ exec: fake.exec, env: {} })],
      builtin: true,
      fallback: createScriptedRunner({ jobs: [] }),
    });
    const seen: SupervisorInput[] = [];
    const record = (p: SupervisorProposal) => (input: SupervisorInput): SupervisorProposal => {
      seen.push(input);
      return p;
    };
    const report = await createController().run({
      taskPath: env.taskPath,
      plugin: createScriptedGraph({ definition, advances: [supervise({ reason: "the e2e check failed and its pods are gone from the evidence" }, "hand over")] }),
      validators: { never: { evaluate: () => ({ status: "inconclusive", reason: "test" }) } },
      runner,
      stateRoot: env.stateRoot,
      runId: "diagnosed",
      supervisor: createScriptedSupervisor({
        decisions: [
          record(diagnoseJob({ tool: "docker", verb: "exec", target: "x" })),
          record(diagnoseJob({ tool: "inventory" })),
          record(stop({ reason: "diagnosed", blocker: "test ends here" }, "done")),
        ],
      }),
    });
    expect(report.stopReason).toBe("diagnosed");
    // Outside the allowlist: refused in the supervisor's turn, before anything ran.
    expect(seen[1]!.rejection?.reason).toMatch(/executor input rejected.*docker verb must be one of ps, inspect, logs, images/);
    const state = await loadRunState(report.stateDir);
    const recorded = state.evidence.filter((e) => (e.payload as { diagnose?: unknown }).diagnose !== undefined);
    expect(recorded).toHaveLength(1);
    expect(recorded[0]!.payload).toMatchObject({ diagnose: { tool: "inventory", containers: [] }, producer: { purpose: "diagnostic", executorId: BUILTIN_DIAGNOSE_EXECUTOR_ID, readOnly: true } });
    expect(seen[1]!.view.budgets.jobs - seen[2]!.view.budgets.jobs).toBe(1);
    // It ran where Docker is: the stand-in was asked, unconfined.
    expect(fake.calls.map((c) => `${c.file} ${c.args[0]}`)).toEqual(["docker ps"]);
    // A diagnostic job is never a check a recheck runs again.
    expect(state.checkJobs ?? []).toEqual([]);
  }, 60_000);
});

async function makeEnv(): Promise<{ taskPath: string; stateRoot: string }> {
  const taskDir = await mkdtemp(path.join(os.tmpdir(), "gl-diagnose-run-"));
  temps.push(taskDir);
  const repoPath = path.join(taskDir, "test-repo");
  await mkdir(repoPath, { recursive: true });
  const git = (...args: string[]) => execFileAsync("git", args, { cwd: repoPath });
  await git("init", "-q");
  await git("config", "user.email", "test@example.com");
  await git("config", "user.name", "Test");
  await writeFile(path.join(repoPath, "README.md"), "repo\n", "utf8");
  await git("add", "README.md");
  await git("commit", "-q", "-m", "init");
  await mkdir(path.join(taskDir, "plugins"), { recursive: true });
  await symlink(helloBundle, path.join(taskDir, "plugins/hello"));
  const taskPath = path.join(taskDir, "task.yaml");
  await writeFile(taskPath, `graph: hello\nrepo: ./test-repo\nrequest: |\n  Create GREETING.txt.\n`, "utf8");
  return { taskPath, stateRoot: path.join(taskDir, "state") };
}
