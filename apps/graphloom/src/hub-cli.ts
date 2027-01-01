// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { parseArgs, stripVTControlCharacters } from "node:util";
import { realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { projectPanels, renderPanels, type ChatRenderer, type MonitorFormat } from "@graphloom/monitor";
import type { HubEnvironmentSummary, HubHealth, HubLaunchMemoryRecord, HubPurgeReport, HubRehearsal, HubSchedulingState, HubStatus, HubSubmission, HubRetryPolicy, MonitorPanelKind, MonitorSnapshot, PanelSelection } from "@graphloom/sdk";
import { HUB_REHEARSAL_STOP_AT, statusWithOutcome, type RunOutcome } from "@graphloom/sdk";
import { formatBytes, submissionExiting } from "@graphloom/hub";
import { hubPaths, integer, loadHubConfig } from "./hub-config.js";
import { hubRequest } from "./hub-client.js";
import { captureLoginEnvironment, dropInPath, launchesDropInPath, environmentDropIn, tokenEnvFileText, tokensDropIn, writeOwnerOnly, type CapturedEnvironment, type HubDoctorResult } from "./hub-environment.js";
import { formatDoctor } from "./doctor.js";
import { launchesDropIn, launchesMemoryLimits, limitsDropIn, memoryLines } from "./hub-memory.js";
import { loadRunnerConfig } from "./runner-config.js";
import { blockerOf, outcomeOf, HUB_LIST_LIMIT_MAX, HUB_STATES, listQuery, type HubListFilter } from "./hub-history.js";
import { serveHub, type HubLogPage } from "./hub-server.js";
import { blockMarkText, STORAGE_HIGH_PERCENT, storageText, type HubEventPage } from "./hub-events.js";
import { parseRemedy } from "./hub-managed.js";
import { HubHttpError } from "./hub-client.js";
import { HubStateFormatError } from "@graphloom/hub";
import { currentVersion, HUB_STATE_FORMAT_EXIT, hubServiceUnit, refreshHubService } from "./hub-service.js";
import { preflightVerdict, preflightNote, preflightRefusal } from "./hub-preflight.js";
import { hubAcknowledge, hubInbox, hubWait, parseUntil, parseWaitDuration } from "./hub-wait.js";
import { hubDigest } from "./hub-digest.js";

export { hubServiceUnit } from "./hub-service.js";

export const HUB_USAGE = [
  "graphloom hub serve [--config <file>]",
  "graphloom hub service [--config <file>] [--capture-env] [--token-env-file <file> [--write-token]] [--limits] [--write] | --refresh",
  "graphloom hub status [--json] [--socket <path>]",
  "graphloom hub doctor [--task <task.yaml>] [--json] [--socket <path>]",
  "graphloom hub drain [--timeout <ms>] [--socket <path>]",
  "graphloom hub submit <task.yaml> [--key <id>] [--subject <subject> [--force-subject]] [--no-preflight] [--rehearsal [--scenario <name>] [--commands <stub|run>] [--offline] [--stop-at <stage>]] [--socket <path>]",
  "graphloom hub list [--state <state> ...] [--graph <id>] [--repo <path|text>] [--key <text>] [--since <iso|duration>] [--until <iso|duration>] [--grep <text>] [--limit <n>] [--archived] [--json] [--socket <path>]",
  "graphloom hub inspect <submission> [--panel <overview|topology|stages|jobs|activity|job|usage|output>] [--format <text|ansi|markdown|json>] [--chat-renderer <auto|plain|katex>] [--job <operation-id>|--follow-current] [--attempt <n>] [--stage <stage>] [--width <columns>] [--cursor <cursor>] [--page-size <n>]",
  "graphloom hub watch [<submission>] [--panel <kind>] [--job <operation-id>|--follow-current] [--attempt <n>] [--stage <stage>] [--plain|--json] [--since <cursor>] [--once]",
  "graphloom hub logs <submission> [--stream <stdout|stderr>] [--follow] [--launch <id>]",
  "graphloom hub wait [--loop <name> ... | --submission <submission> ... | --all] [--until <attention|done|moves>] [--since <cursor>] [--timeout <duration>] [--json] [--socket <path>]",
  "graphloom hub inbox [--loop <name> ... | --submission <submission> ... | --all] [--done] [--resolved] [--json] [--socket <path>] | --ack <event-id> [<event-id> ...] | --ack-all [--loop <name> ... | --submission <submission> ...] [--done]",
  "graphloom hub digest [--since <duration|iso>] [--loop <name> ... | --all] [--json] [--socket <path>]",
  "graphloom hub limit <n>",
  "graphloom hub policy <submission> [--automatic <true|false>] [--max-automatic-resumes <n>] [--max-elapsed-ms <n>] [--base-delay-ms <n>] [--max-delay-ms <n>] [--renew] [--command-id <id>]",
  "graphloom hub pause <submission> [--command-id <id>]",
  "graphloom hub cancel <submission> [--command-id <id>]",
  "graphloom hub archive <submission> [--command-id <id>]",
  "graphloom hub purge <submission>... | --archived [--before <iso|duration>] [--state <state> ...] [--graph <id>] [--repo <path|text>] [--key <text>] [--since <iso|duration>] [--until <iso|duration>] [--grep <text>] [--rehearsal] [--force] [--dry-run] [--json] [--socket <path>]",
  "graphloom hub resume <submission> [--command-id <id>] [--reconciled] [--approve <id> [--input <name>=<value> ...]|--decline <id> [--reason <text>]|--answer <question-id> --text <answer>] [--recheck <requirement>] [--upgrade] [--update-plugin] [--update-executors] [--supervisor <harness>] [--toolchain <name>=<version> ...]",
];
/** One paragraph per command for `graphloom hub <command> --help`. */
const HUB_HELP: Record<string, string> = {
  serve: "Runs the hub in the foreground (normally under the systemd user service).",
  service: "Prints a systemd user unit for the hub; installs nothing. Its ExecStart is the install's launcher\n(<home>/current/bin/graphloom hub serve), so a hub start runs the installed current version.\n--refresh (graphloom upgrade runs it when a hub unit is installed) migrates a unit pinned to versions/<v>/\nto the launcher, reloads systemd and restarts the hub on this version at once (running runs keep running:\neach launch is a unit of its own and the new hub re-attaches); it prints the command when systemd is not\nreachable, then the new version's hub doctor. It never captures the environment again.\n--capture-env prints the drop-in graphloom-hub.service.d/environment.conf instead: PATH, Go's variables,\nCLAUDE_CONFIG_DIR, CODEX_HOME, LANG, LC_ALL, the proxies and GraphLoom's own non-secret settings\n(GRAPHLOOM_DISABLE_AUTOUPDATE, the harness CLIs and models, ...) from a clean login shell of $SHELL.\n--token-env-file <file> prints the drop-in tokens.conf (EnvironmentFile=-<file>); the file holds the runner\nconfig's github.tokenEnv, from that variable or gh auth token, owner-only (0600); --write-token adds\ngithub.writeTokenEnv, --push-token github.pushTokenEnv, --merge-token github.mergeTokenEnv, --approve-token github.approveTokenEnv, --close-token github.closeTokenEnv, --report-token github.reportTokenEnv.\n--limits prints the drop-in 10-limits.conf: the service's MemoryHigh/MemoryMax, from\nhub.json serviceMemoryHigh/serviceMemoryMax, else launchMemoryHigh/launchMemoryMax x maxConcurrentRuns + 1 GiB;\na systemctl --user set-property value (user.control) takes precedence over it.\n--write writes the drop-ins (and the token file) instead; nothing is written without it.\nOnly names are printed, never a token. Re-run after a shell profile, toolchain or gh auth change.",
  drain: "Stops the runs on purpose, before host maintenance for example (docs/design-hub-run-separation.md section 3.4).\nA plain systemctl --user stop/restart of the hub, an upgrade or a crash leaves every run running: each launch is its own\nsystemd user unit and the next hub re-attaches to it. drain asks every launch to yield at its next safe point (each run\nrecords service-interruption), waits up to --timeout ms (default the hub's shutdownGraceMs), kills what has not yielded,\nand then the hub exits. Start the hub again and it resumes the drained runs without spending their retry allowance.",
  doctor: "Runs graphloom doctor's checks (with --task, the task's too) inside the running hub's environment:\nwhat its runs find, not what your shell has. Exit 0 no check failed, 1 one did or the hub is unreachable.",
  status: "Reports whether the hub is reachable and healthy: id, socket, version, limit, slot and state counts, faults,\nand its environment (PATH head, where the agent CLIs resolve, which token variables are set; names only).\nExit 0 healthy, 1 unreachable, 3 faulted or shutting down.",
  submit: "Submits a task to the queue; the same --key and task return the same submission.\nFirst the hub runs the doctor for the task in its own environment (preflight): a failing check refuses\nthe submission with its fix, warnings do not; a rehearsal needs only the host checks, the plugin and,\nwith --commands run, the task's environment checks. A pass is reused for 5 minutes. --no-preflight skips it.\n--rehearsal makes a rehearsal submission: queued, launched, contained, continued and stopped like any other,\nbut its run runs on graphloom rehearse's stand-ins (scripted agents and supervisor, stubbed commands,\nno provider calls). --scenario names the bundle's scenario (default happy), --commands stub|run,\n--offline and --stop-at <stage> are rehearse's (under --stop-at the verdict is the stop's); all need\n--rehearsal. Its key is scoped apart from real submissions';\nhub resume continues it as a rehearsal, and hub list/inspect show its verdict once recorded.\n--subject names what the run works on, as an opaque string (a loop uses its candidate's key, such as\ngithub:owner/repo#12; at most 256 bytes, no control character): the hub refuses a second submission of a\nsubject while one is live (queued, starting, running, exiting, stopping, waiting, paused or blocked) or\nsucceeded and not archived, naming it; a failed, canceled or archived one releases it. --force-subject\nsubmits anyway. Without --subject nothing is inferred and no lock applies.\nThe run starts from the repository remote's default branch, fetched now (a failed fetch refuses the\nsubmission, naming the remote); baseSource: local in the task keeps the clone's checked-out HEAD, base: <commit>\npins that commit, and a rehearsal starts from HEAD unless its task says baseSource: remote.",
  list: "Lists submissions in queue order. Any filter, --limit or --archived searches instead, newest first:\n--state is repeatable (any of); exiting (the run is final, its launch still exiting) is its own state,\nso --state running --state exiting lists every launch holding a slot; --repo is an exact path (starting with /, . or ~) or a substring;\n--key is a substring; --since/--until bound acceptance time by an ISO time or a duration ago\n(90s, 10m, 2h, 3d, 1w); --grep is case-insensitive text in the request or the blocker (an archived\nentry keeps only the request's first line); --archived adds the archive index.",
  inspect: "Renders a submission's monitoring panels. --stage narrows to one stage's neighbourhood;\n--follow-current selects the current stage's running job (instead of --job).",
  watch: "Live view of all submissions or one; never exits without --once.",
  wait: "Blocks until the hub records an event that needs you, then prints it with the exact commands to run next and exits 0;\nit waits in the hub (a long-poll on its socket), never polling. Each event has an id, a severity (attention or info)\nand next. --until attention (default): what needs the operator: a loop tick blocked, a loop held (stop the line), a\nnotice of a loop's plugin, a submission blocked (a question, an approval, a recheck: the resume command is in next), succeeded with work to deliver,\nfailed, canceled, or killed for memory with its retries spent (a kill the hub retries by itself is info). An event whose\ncondition already ended (the hub resolved it: the run was resumed, the loop released) is never handed out. --until done adds a succeeded (skipped) submission; --until moves every event (a\nloop's start, a release, each state change). Scope: --loop and --submission (repeatable; a loop's submissions belong to\nit), else --all (the default). The cursor: --since <cursor>, else where the last wait on this scope (and --until) ended,\nkept per scope and hub socket under $XDG_STATE_HOME/graphloom/hub-wait/, so an event between two waits is not missed; a first wait starts\nnow (hub inbox lists what came before). --timeout <duration> (30s, 10m, 2h) ends the wait with exit 3, printing\n\"nothing yet\" and the cursor to resume from. A hub restart mid-wait is reconnected to (for up to 2 minutes).\n--json prints {hubId, cursor, gap, timedOut, events}. Exit 0 an event, 3 the timeout, 1 the hub is unreachable or refused.",
  inbox: "Lists the unacknowledged attention events in scope (--loop, --submission, else all), oldest first, each with its next\ncommands; --done adds a succeeded (skipped) submission. An event whose condition ended is resolved by the hub (a blocked\nsubmission resumed, canceled or archived; a loop released or ticking cleanly again; a disk hold cleared) and left out;\n--resolved lists those too, marked resolved. The hub never acknowledges; resolution is apart from acknowledgement. --ack <event-id>... acknowledges those events (an id is\ne<sequence>; a bare sequence number, and ids separated by spaces or commas in one argument, are read too), --ack-all\nevery one in scope (resolved ones too); acknowledgement is the hub's (every session sees it) and durable. The hub keeps an unacknowledged\nattention event for 30 days (at most 1024), other events the newest 512. Exit 1 when an id is unknown.",
  digest: "Summarizes a window, per loop and for the submissions started outside loops: how many started, how many ended and how\n(succeeded by the run's own outcome label, failed, canceled), how many stopped for you and are still blocked, how many are in\nflight, their wall time; what still needs you (the open attention events, each with its next commands) and how many the hub\nresolved without you; every other event as a count. Built from the submission history (live and archived), not the event log.\n--since <duration|iso> (10h, 2d, 2026-12-28T08:00:00Z) sets the window's start; without it the window starts where the last\ndigest on this scope and hub socket ended (kept under $XDG_STATE_HOME/graphloom/hub-digest/), and a first digest covers the\nlast 24h. Scope: --loop (repeatable), else --all (the default). --json prints the hub's reply.",
  logs: "Reads the latest (or --launch) launch's stderr or stdout.",
  limit: "Sets the hub-wide concurrency limit.",
  policy: "Changes a submission's automatic retry policy; --renew restores its allowance.",
  pause: "Holds a submission and cooperatively stops its run.",
  cancel: "Permanently withdraws a submission and drains its run; then the run's run-end teardown (environment.teardown), if its\ngraph declares one, runs in the background.",
  archive: "Moves a terminal, drained submission out of the queue into the bounded archive index.\nIts run files stay (state directory, worktree, branch) until hub purge removes them.",
  purge: "Removes archived submissions' run files: the run's state directory (<hub>/runs/<runId>: state, scratch,\nagent sessions), its worktree and its branch, as graphloom delete does, and its ownership record, so its\nversion and the one its plugin link names no longer keep self prune from removing them. The archive\nindex keeps the entry (ids, key, verdict, times, memory, blocker), marked purged with purgedAt; hub list\n--archived shows it as purged and hub inspect says the files were purged. A live submission is refused:\narchive it first. Name submissions, or --archived to purge every archived one matching hub list's\nfilters (--state, --graph, --repo, --key, --since, --until, --grep), --before (archived before an ISO time\nor a duration ago) and --rehearsal (rehearsal submissions only). A run with uncommitted worktree changes\nor branch commits beyond its pinned head is refused unless --force discards them; a succeeded run's own\nchange, unedited since the run recorded it, is no refusal. A run that still owes its\nrun-end teardown (environment.teardown) runs it first; one that fails refuses the purge unless --force. --dry-run lists what\nwould be removed and its size. Repeating a purge is harmless: it finishes one that failed partway.\nExit 0 when nothing was refused.",
  resume: "Lifts a hold or requests another attempt, with an optional operator remedy.\n--approve <id> answers an approval the run's graph declared; graphloom hub inspect <submission> lists a pending\napproval's inputs (name, pattern, description, required), each given as --input <name>=<value>. An approve that\nleaves out a required input is refused and records nothing; --decline <id> [--reason <text>] takes no input.",
};
const PANELS: MonitorPanelKind[] = ["overview", "topology", "stages", "jobs", "activity", "job", "usage", "output"];
const FORMATS: MonitorFormat[] = ["text", "ansi", "markdown", "json"];
const RENDERERS: ChatRenderer[] = ["auto", "plain", "katex"];
const valueFlags = ["until", "timeout", "subject", "before", "task", "token-env-file", "config", "socket", "key", "format", "chat-renderer", "job", "attempt", "stage", "cursor", "page-size", "width", "since", "until", "graph", "repo", "grep", "limit", "stream", "launch", "command-id", "approve", "decline", "answer", "text", "recheck", "reason", "supervisor", "automatic", "max-automatic-resumes", "max-elapsed-ms", "base-delay-ms", "max-delay-ms", "scenario", "commands", "stop-at"];
const booleanFlags = ["all", "done", "resolved", "ack-all", "force-subject", "refresh", "no-preflight", "limits", "capture-env", "write-token", "push-token", "merge-token", "approve-token", "close-token", "report-token", "write", "json", "plain", "once", "follow", "reconciled", "upgrade", "update-plugin", "update-executors", "follow-current", "renew", "archived", "rehearsal", "offline", "force", "dry-run", "help"];
const repeatable = ["panel", "input", "state", "toolchain", "loop", "submission", "ack"];

export async function hubCommand(args: string[]): Promise<number> {
  const parsed = parseArgs({ args, allowPositionals: true, strict: true, tokens: true, options: {
    ...Object.fromEntries(valueFlags.map((name) => [name, { type: "string" as const }])),
    ...Object.fromEntries(booleanFlags.map((name) => [name, { type: "boolean" as const, ...(name === "help" ? { short: "h" } : {}) }])),
    ...Object.fromEntries(repeatable.map((name) => [name, { type: "string" as const, multiple: true as const }])),
  } });
  const values: Record<string, string | boolean | string[] | undefined> = parsed.values;
  const command = parsed.positionals[0];
  const operand = parsed.positionals[1];
  const flag = (name: string) => typeof values[name] === "string" ? values[name] as string : undefined;
  const yes = (name: string) => values[name] === true;
  const socket = flag("socket") ?? hubPaths().socket;
  const need = () => { if (!operand || parsed.positionals.length !== 2) throw new Error(`hub ${command} needs one argument`); return operand; };
  if (!command || command === "help" || yes("help")) {
    if (command && Object.hasOwn(HUB_HELP, command)) console.log([...HUB_USAGE.filter((line) => line.startsWith(`graphloom hub ${command} `)), "", HUB_HELP[command]].join("\n"));
    else console.log(HUB_USAGE.join("\n"));
    return command || yes("help") ? 0 : 2;
  }
  const allowed: Record<string, string[]> = {
    serve: ["config", "socket"], drain: ["socket", "timeout"], service: ["config", "capture-env", "token-env-file", "write-token", "push-token", "merge-token", "approve-token", "close-token", "report-token", "limits", "write", "refresh"], doctor: ["task", "json", "socket"], submit: ["key", "subject", "force-subject", "socket", "no-preflight", "rehearsal", "scenario", "commands", "offline", "stop-at"], status: ["json", "socket"], limit: ["socket"],
    list: ["json", "socket", "state", "graph", "repo", "key", "since", "until", "grep", "limit", "archived"],
    pause: ["command-id", "socket"], cancel: ["command-id", "socket"], archive: ["command-id", "socket"],
    purge: ["socket", "json", "archived", "before", "state", "graph", "repo", "key", "since", "until", "grep", "rehearsal", "force", "dry-run"],
    resume: ["command-id", "socket", "reconciled", "approve", "input", "decline", "answer", "text", "recheck", "reason", "upgrade", "update-plugin", "update-executors", "supervisor", "toolchain"],
    inspect: ["socket", "panel", "format", "chat-renderer", "job", "attempt", "stage", "cursor", "page-size", "width", "follow-current"],
    watch: ["socket", "panel", "job", "attempt", "stage", "cursor", "page-size", "width", "follow-current", "plain", "json", "once", "since"],
    logs: ["socket", "stream", "follow", "launch"],
    wait: ["socket", "loop", "submission", "all", "until", "since", "timeout", "json"],
    inbox: ["socket", "loop", "submission", "all", "done", "resolved", "json", "ack", "ack-all"],
    digest: ["socket", "loop", "all", "since", "json"],
    policy: ["socket", "command-id", "automatic", "max-automatic-resumes", "max-elapsed-ms", "base-delay-ms", "max-delay-ms", "renew"],
  };
  if (!allowed[command]) throw new Error(`unknown hub command ${command}`);
  const seen = new Set<string>();
  for (const token of parsed.tokens) {
    if (token.kind !== "option") continue;
    if (!allowed[command]!.includes(token.name)) throw new Error(`--${token.name} is not valid for hub ${command}`);
    if (seen.has(token.name) && !repeatable.includes(token.name)) throw new Error(`--${token.name} is given twice`);
    if (token.value !== undefined && token.value.length === 0) throw new Error(`--${token.name} needs a nonempty value`);
    seen.add(token.name);
  }
  if (["service", "list", "status", "doctor"].includes(command) && parsed.positionals.length !== 1) throw new Error(`hub ${command} takes no positional arguments`);

  if (command === "serve") {
    if (parsed.positionals.length !== 1) throw new Error("hub serve takes configuration through --config");
    const config = await loadHubConfig(flag("config"));
    if (flag("socket") !== undefined) config.socket = path.resolve(socket);
    let stop: (code: number) => void = () => undefined;
    let service: Awaited<ReturnType<typeof serveHub>>;
    try {
      // The launches are units of their own: the hub's SIGTERM leaves them running, and `hub drain` stops them on purpose.
      service = await serveHub({ config, onDrained: () => stop(0) });
    } catch (error) {
      if (!(error instanceof HubStateFormatError)) throw error;
      console.error(`graphloom hub serve: ${error.message}`);
      return HUB_STATE_FORMAT_EXIT;
    }
    console.log(JSON.stringify({ event: "hub-ready", socket: service.socket, hubId: service.hub.list().hubId }));
    return await new Promise<number>((resolve, reject) => {
      let shutting = false;
      const onSignal = () => stop(0);
      stop = (code: number) => {
        if (shutting) return;
        shutting = true;
        void service.close().then(() => resolve(code), reject).finally(() => { process.off("SIGINT", onSignal); process.off("SIGTERM", onSignal); });
      };
      process.on("SIGINT", onSignal); process.on("SIGTERM", onSignal);
    });
  }
  if (command === "drain") {
    const timeout = flag("timeout") === undefined ? undefined : integer(Number(flag("timeout")), "timeout", 0, 3_600_000);
    let result: { interrupted: number; remaining: number };
    try { result = await hubRequest<{ interrupted: number; remaining: number }>("POST", "/v1/drain", timeout !== undefined ? { timeoutMs: timeout } : {}, socket, (timeout ?? 3_600_000) + 60_000); }
    catch (error) { console.error(error instanceof Error ? error.message : String(error)); return 1; }
    console.log(`hub drained: ${result.interrupted} launch${result.interrupted === 1 ? "" : "es"} asked to yield${result.remaining > 0 ? `, ${result.remaining} still holding a slot (killed past the timeout; the next hub settles them)` : ""}; the hub is stopping. Each run records service-interruption; start the hub again to resume them.`);
    return result.remaining > 0 ? 3 : 0;
  }
  if (command === "service") {
    if (yes("refresh")) {
      if (["capture-env", "token-env-file", "write-token", "push-token", "merge-token", "approve-token", "close-token", "report-token", "limits", "write", "config"].some((name) => values[name] !== undefined)) throw new Error("--refresh takes no other flag: it reads the hub config from the installed unit");
      await refreshHubService();
      return 0;
    }
    if (!yes("capture-env") && flag("token-env-file") === undefined && !yes("limits")) {
      if (yes("push-token")) throw new Error("--push-token needs --token-env-file");
      if (yes("merge-token")) throw new Error("--merge-token needs --token-env-file");
      if (yes("approve-token")) throw new Error("--approve-token needs --token-env-file");
      if (yes("close-token")) throw new Error("--close-token needs --token-env-file");
      if (yes("report-token")) throw new Error("--report-token needs --token-env-file");
      if (yes("write") || yes("write-token")) throw new Error("--write and --write-token need --capture-env, --token-env-file or --limits");
      console.log(hubServiceUnit(path.resolve(flag("config") ?? hubPaths().config)));
      return 0;
    }
    return hubServiceEnvironment({ config: flag("config"), capture: yes("capture-env"), tokenEnvFile: flag("token-env-file"), writeToken: yes("write-token"), pushToken: yes("push-token"), mergeToken: yes("merge-token"), approveToken: yes("approve-token"), closeToken: yes("close-token"), reportToken: yes("report-token"), limits: yes("limits"), write: yes("write") });
  }
  if (command === "doctor") {
    const task = flag("task");
    let result: HubDoctorResult;
    try { result = await hubRequest<HubDoctorResult>("POST", "/v1/doctor", task !== undefined ? { taskPath: path.resolve(task) } : {}, socket, 240_000); }
    catch (error) { console.error(error instanceof Error ? error.message : String(error)); return 1; }
    if (yes("json")) console.log(JSON.stringify(result.report, null, 2));
    else console.log(`Doctor in the hub's environment (${socket}): what its runs find, not your shell\n\n${formatDoctor(result.report)}`);
    return result.report.ok ? 0 : 1;
  }
  if (command === "submit") {
    const file = path.resolve(need());
    const rehearsal = submitRehearsal(values);
    const key = flag("key") ?? randomUUID();
    const subject = flag("subject");
    if (yes("force-subject") && subject === undefined) throw new Error("--force-subject needs --subject: it overrides the lock on that subject");
    // The hub scopes a rehearsal's key apart from real submissions' (it stores it as rehearsal:<key>).
    console.error(`submission key: ${key}${rehearsal !== undefined ? " (a rehearsal submission)" : ""}`);
    const body = { taskPath: file, key, ...(subject !== undefined ? { subject } : {}), ...(yes("force-subject") ? { forceSubject: true } : {}), ...(rehearsal !== undefined ? { rehearsal } : {}) };
    let result: Record<string, unknown>;
    try { result = await submitWithPreflight(body, rehearsal, !yes("no-preflight"), socket); }
    catch (error) {
      if (!(error instanceof HubHttpError) || error.status !== 422) throw error;
      console.error(error.message);
      return 1;
    }
    const { preflight, ...accepted } = result;
    if (typeof preflight === "string") console.error(preflight);
    else if (yes("no-preflight")) console.error("preflight: skipped (--no-preflight)");
    console.log(JSON.stringify(accepted, null, 2));
    return 0;
  }
  if (command === "status") return hubStatus(socket, yes("json"));
  if (command === "list") {
    const query = listQuery(listFilter(values, Date.now())).toString();
    const status = await hubRequest<HubStatus>("GET", `/v1/submissions${query ? `?${query}` : ""}`, undefined, socket);
    console.log(yes("json") ? JSON.stringify(status, null, 2) : query ? formatHubSearch(status) : formatHubList(status)); return 0;
  }
  if (command === "purge") return hubPurge(parsed.positionals.slice(1), values, socket);
  if (command === "digest") {
    if (parsed.positionals.length !== 1) throw new Error("hub digest takes no positional arguments");
    const loops = (values.loop ?? []) as string[];
    if (yes("all") && loops.length > 0) throw new Error("--all and --loop are alternative scopes");
    return hubDigest({ scope: { all: loops.length === 0, loops }, socket, json: yes("json"), ...(flag("since") !== undefined ? { since: pointInTime(flag("since")!, Date.now(), "since") } : {}) });
  }
  if (command === "wait" || command === "inbox") {
    const loops = (values.loop ?? []) as string[];
    const submissions = (values.submission ?? []) as string[];
    if (yes("all") && loops.length + submissions.length > 0) throw new Error(`--all and --loop/--submission are alternative scopes`);
    const scope = { all: yes("all") || loops.length + submissions.length === 0, loops, submissions };
    if (command === "wait") {
      if (parsed.positionals.length !== 1) throw new Error("hub wait takes no positional arguments");
      return hubWait({ scope, until: parseUntil(flag("until")), socket, json: yes("json"),
        ...(flag("since") !== undefined ? { since: integer(Number(flag("since")), "since") } : {}),
        ...(flag("timeout") !== undefined ? { timeoutMs: parseWaitDuration(flag("timeout")!) } : {}) });
    }
    const acks = (values.ack ?? []) as string[];
    if (acks.length > 0) {
      if (yes("ack-all") || loops.length + submissions.length > 0 || yes("all") || yes("done") || yes("resolved")) throw new Error("--ack names events; --ack-all acknowledges a scope");
      return hubAcknowledge({ ids: [...acks, ...parsed.positionals.slice(1)], done: false, json: yes("json"), socket });
    }
    if (parsed.positionals.length !== 1) throw new Error("hub inbox takes no positional arguments (event ids go with --ack)");
    if (yes("ack-all")) {
      if (yes("resolved")) throw new Error("--ack-all acknowledges resolved events too; --resolved only lists them");
      return hubAcknowledge({ scope, done: yes("done"), json: yes("json"), socket });
    }
    return hubInbox({ scope, done: yes("done"), resolved: yes("resolved"), json: yes("json"), socket });
  }
  if (command === "limit") {
    const limit = integer(Number(need()), "limit", 0, 1024);
    console.log(formatHubList(await hubRequest<HubStatus>("POST", "/v1/limit", { limit }, socket))); return 0;
  }
  if (["pause", "resume", "cancel", "archive"].includes(command)) {
    const id = need();
    const commandId = flag("command-id") ?? randomUUID();
    console.error(`command id: ${commandId}`);
    const remedyArgs = ["reconciled", "approve", "input", "decline", "answer", "text", "recheck", "reason", "upgrade", "update-plugin", "update-executors", "supervisor", "toolchain"].flatMap(name => {
      const value = values[name];
      return value === true ? [`--${name}`] : typeof value === "string" ? [`--${name}`, value] : Array.isArray(value) ? value.flatMap(item => [`--${name}`, item]) : [];
    });
    const remedy = command === "resume" ? parseRemedy(remedyArgs) : undefined;
    const reply = await hubRequest<{ notice?: unknown }>("POST", `/v1/submissions/${encodeURIComponent(id)}/${command}`, { commandId, ...(remedy !== undefined ? { remedy } : {}) }, socket);
    console.log(JSON.stringify(reply, null, 2));
    // What the hub says about the resume itself, e.g. an --update-plugin that found nothing newer.
    if (typeof reply?.notice === "string") console.error(reply.notice);
    return 0;
  }
  if (command === "policy") {
    const id = need();
    const updates = ["automatic", "max-automatic-resumes", "max-elapsed-ms", "base-delay-ms", "max-delay-ms"].filter(name => flag(name) !== undefined);
    if (!updates.length && !yes("renew")) throw new Error("hub policy needs at least one policy setting or --renew");
    if (flag("automatic") !== undefined && !["true", "false"].includes(flag("automatic")!)) throw new Error("--automatic must be true or false");
    const retry: HubRetryPolicy = { ...(await hubRequest<HubSubmission>("GET", `/v1/submissions/${encodeURIComponent(id)}`, undefined, socket)).retry };
    if (flag("automatic") !== undefined) retry.automatic = flag("automatic") === "true";
    for (const [option, key, min, max] of [
      ["max-automatic-resumes", "maxAutomaticResumes", 0, 10000], ["max-elapsed-ms", "maxElapsedMs", 1, Number.MAX_SAFE_INTEGER],
      ["base-delay-ms", "baseDelayMs", 1, 86400000], ["max-delay-ms", "maxDelayMs", 1, 86400000],
    ] as const) if (flag(option) !== undefined) retry[key] = integer(Number(flag(option)), option, min, max);
    if (retry.maxDelayMs < retry.baseDelayMs) throw new Error("max-delay-ms must be at least base-delay-ms");
    const commandId = flag("command-id") ?? randomUUID(); console.error(`command id: ${commandId}`);
    console.log(JSON.stringify(await hubRequest("POST", `/v1/submissions/${encodeURIComponent(id)}/policy`, { commandId, retry, renew: yes("renew") }, socket), null, 2));
    return 0;
  }
  const kinds = (values.panel ?? []) as string[];
  if (kinds.some((kind) => !PANELS.includes(kind as MonitorPanelKind))) throw new Error(`--panel must be one of ${PANELS.join(", ")}`);
  if (flag("attempt") !== undefined && flag("job") === undefined) throw new Error("--attempt requires --job");
  if (yes("follow-current") && flag("job") !== undefined) throw new Error("--follow-current and --job are alternative selections");
  const selection: PanelSelection = {
    ...(kinds.length ? { kinds: kinds as MonitorPanelKind[] } : {}),
    ...(flag("job") !== undefined ? { operationId: flag("job")! } : {}),
    ...(flag("stage") !== undefined ? { stageId: flag("stage")! } : {}),
    ...(flag("attempt") !== undefined ? { attempt: integer(Number(flag("attempt")), "attempt", 1) } : {}),
    ...(flag("cursor") !== undefined ? { cursor: flag("cursor")! } : {}),
    ...(flag("page-size") !== undefined ? { pageSize: integer(Number(flag("page-size")), "page-size", 1, 200) } : {}),
    ...(yes("follow-current") ? { followCurrent: true } : {}),
  };
  if (command === "inspect") {
    const id = need();
    const format = flag("format") ?? "text";
    const renderer = flag("chat-renderer") ?? "auto";
    if (!FORMATS.includes(format as MonitorFormat)) throw new Error(`--format must be ${FORMATS.join(", ")}`);
    if (!RENDERERS.includes(renderer as ChatRenderer)) throw new Error(`--chat-renderer must be ${RENDERERS.join(", ")}`);
    if (flag("chat-renderer") !== undefined && format !== "markdown") throw new Error("--chat-renderer requires --format markdown");
    const snapshot = await hubRequest<MonitorSnapshot>("GET", `/v1/submissions/${encodeURIComponent(id)}/snapshot`, undefined, socket);
    const report = await renderPanels(projectPanels(snapshot, selection), { format: format as MonitorFormat, ...(format === "markdown" ? { chatRenderer: renderer as ChatRenderer } : {}), width: integer(Number(flag("width") ?? process.stdout.columns ?? 80), "width", 20, 240), noColor: process.env.NO_COLOR !== undefined });
    console.log(report.output);
    for (const reason of report.fallbackReasons) console.error(`rendering: ${reason}`);
    return 0;
  }
  if (command === "watch") {
    if (parsed.positionals.length > 2 || yes("json") && yes("plain")) throw new Error("hub watch accepts one optional submission and either --json or --plain");
    await watchHub(socket, operand, { selection, json: yes("json"), plain: yes("plain"), once: yes("once"), ...(flag("width") !== undefined ? { width: integer(Number(flag("width")), "width", 20, 240) } : {}), ...(flag("since") !== undefined ? { since: integer(Number(flag("since")), "since") } : {}) });
    return 0;
  }
  if (command === "logs") {
    const id = need();
    let offset = 0;
    let launch = flag("launch");
    const stream = flag("stream") ?? "stderr";
    if (!["stdout", "stderr"].includes(stream)) throw new Error("--stream must be stdout or stderr");
    const abort = new AbortController();
    const stop = () => abort.abort();
    process.on("SIGINT", stop);
    try {
      do {
        const query = new URLSearchParams({ offset: String(offset), stream, ...(launch ? { launch } : {}) });
        const page = await hubRequest<HubLogPage>("GET", `/v1/submissions/${encodeURIComponent(id)}/logs?${query}`, undefined, socket);
        process.stdout.write(safeText(page.text));
        offset = page.nextOffset; launch = page.launchId ?? undefined;
        if (page.capped) { console.error("launch log reached its retention cap"); break; }
        if (!yes("follow")) break;
        await delay(1000, abort.signal);
      } while (!abort.signal.aborted);
    } finally { process.off("SIGINT", stop); }
    return 0;
  }
  throw new Error(`unknown hub command ${command}`);
}

/**
 * `hub submit`'s rehearsal settings (docs/design-run-hub.md §12), or undefined for a real submission.
 * --scenario, --commands, --offline and --stop-at are rehearsal-only: a real submission refuses them.
 */
export function submitRehearsal(values: Record<string, string | boolean | string[] | undefined>): HubRehearsal | undefined {
  const scenario = typeof values.scenario === "string" ? values.scenario : undefined;
  const commands = typeof values.commands === "string" ? values.commands : undefined;
  const offline = values.offline === true;
  const stopAt = typeof values["stop-at"] === "string" ? values["stop-at"] : undefined;
  if (values.rehearsal !== true) {
    const given = [scenario !== undefined ? "--scenario" : "", commands !== undefined ? "--commands" : "", offline ? "--offline" : "", stopAt !== undefined ? "--stop-at" : ""].filter(Boolean);
    if (given.length > 0) throw new Error(`${given.join(", ")} ${given.length === 1 ? "is a rehearsal setting" : "are rehearsal settings"}: add --rehearsal to make a rehearsal submission, or drop ${given.length === 1 ? "it" : "them"} for a real one`);
    return undefined;
  }
  if (commands !== undefined && commands !== "stub" && commands !== "run") throw new Error("--commands must be stub or run");
  if (scenario !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(scenario)) throw new Error("--scenario must name a scenario (letters, digits, '.', '_' or '-', at most 128)");
  if (stopAt !== undefined && !HUB_REHEARSAL_STOP_AT.test(stopAt)) throw new Error("--stop-at must name a stage by id or name (letters, digits, ' ', '.', '_' or '-', at most 128)");
  return { ...(scenario !== undefined ? { scenario } : {}), ...(commands !== undefined ? { commands: commands as "stub" | "run" } : {}), ...(offline ? { offline: true } : {}), ...(stopAt !== undefined ? { stopAt } : {}) };
}

/** A rehearsal submission's marker in `hub list`: its scenario and recorded verdict. */
/** A blocked submission whose run stopped final as its plugin's defect (the controller's stop class, not a plugin notion). */
const isPluginDefect = (item: { state: string; observation?: { continuation?: { kind: string; cause?: string } } }): boolean => item.state === "blocked" && item.observation?.continuation?.kind === "operator" && item.observation.continuation.cause === "plugin-defect";
const isPossibleDefect = (item: Parameters<typeof isPluginDefect>[0]): boolean => item.state === "blocked" && item.observation?.continuation?.kind === "operator" && item.observation.continuation.cause === "possible-defect";
const defectMark = (item: Parameters<typeof isPluginDefect>[0]): string => (isPluginDefect(item) ? "  [plugin defect]" : isPossibleDefect(item) ? "  [possible defect]" : "");
function rehearsalMark(item: HubSubmission, status: HubStatus): string {
  if (item.input.rehearsal === undefined) return "";
  const verdict = status.rehearsals?.[item.id]?.verdict;
  return `  [rehearsal ${item.input.rehearsal.scenario ?? "happy"}: ${verdict ?? "verdict pending"}]`;
}

/** `hub list`'s mark for a long block or a block that repeats its blocker (docs/design-run-hub.md §8.1). */
function blockMarks(mark: Parameters<typeof blockMarkText>[0]): string {
  return blockMarkText(mark).map((text) => `  [${text}]`).join("");
}

export function formatHubList(status: HubStatus): string {
  return [`Hub ${status.hubId} · occupied ${status.occupiedSlots}/${status.maxConcurrentRuns}${status.occupiedSlots > status.maxConcurrentRuns ? " · new starts held" : ""}`,
    ...(status.fault ? [`Fault: ${safeText(status.fault)}`] : []),
    ...status.submissions.map((item) => `${item.id}  ${statusWithOutcome(item.state, outcomeOf(item)).padEnd(10)}${defectMark(item)}  ${item.runId}${rehearsalMark(item, status)}${blockMarks(status.blocks?.[item.id])}${item.subject !== undefined ? `  subject ${safeText(item.subject)}` : ""}${oomMark(item.lastLaunchMemory)}${exitingMark(item)}${item.launch?.watchdog !== undefined && !item.blocker ? `  watchdog: ${safeText(item.launch.watchdog.detail).replace(/\s+/g, " ")}` : ""}${item.blocker ? `  ${safeText(item.blocker).replace(/\s+/g, " ")}` : ""}${resultMark(outcomeOf(item))}`),
    ...(status.submissions.length ? [] : ["No submissions."]),
  ].join("\n");
}

/** `hub list`'s mark for an `exiting` submission (docs/design-run-hub.md §6.3): when its run ended, and that its launch still holds the slot. */
function exitingMark(item: HubSubmission): string {
  const note = submissionExiting(item);
  return note !== undefined ? `  ${note}` : "";
}

/** `hub list`'s mark for a succeeded submission with a plugin-defined outcome: its result, so a skip never reads as delivered work. */
function resultMark(outcome: RunOutcome | undefined): string {
  return outcome !== undefined && outcome.summary.trim() !== "" ? `  result: ${safeText(outcome.summary).replace(/\s+/g, " ").trim()}` : "";
}

/**
 * `hub list`'s mark for a submission whose latest finished launch was OOM-killed:
 * the recorded peak against its limit. Only then: the list stays one short line per
 * submission, and an OOM kill is the one memory fact that calls for action (the
 * peaks of every launch are in `hub list --json` and `hub status`).
 */
function oomMark(record: HubLaunchMemoryRecord | undefined): string {
  if (record === undefined || record.oomKills === 0) return "";
  return `  OOM-killed: peak ${record.peak !== undefined ? formatBytes(record.peak) : "unknown"}${record.max !== undefined ? ` of ${formatBytes(record.max)}` : ""} (launch ${record.launchId})`;
}

/** `hub list`'s search flags as a filter; times and local paths resolve here, on the caller's clock and filesystem. */
export function listFilter(values: Record<string, string | boolean | string[] | undefined>, now: number): HubListFilter {
  const text = (name: string) => typeof values[name] === "string" ? values[name] as string : undefined;
  const states = (values.state ?? []) as string[];
  for (const state of states) if (!HUB_STATES.includes(state as HubSchedulingState)) throw new Error(`--state must be one of ${HUB_STATES.join(", ")}`);
  const repo = text("repo");
  const limit = text("limit");
  const filter: HubListFilter = {
    ...(states.length ? { states: states as HubSchedulingState[] } : {}),
    ...(text("graph") !== undefined ? { graph: text("graph")! } : {}),
    ...(repo !== undefined ? { repo: /^[/.~]/.test(repo) ? localPath(repo) : repo } : {}),
    ...(text("key") !== undefined ? { key: text("key")! } : {}),
    ...(text("since") !== undefined ? { since: pointInTime(text("since")!, now, "since") } : {}),
    ...(text("until") !== undefined ? { until: pointInTime(text("until")!, now, "until") } : {}),
    ...(text("grep") !== undefined ? { grep: text("grep")! } : {}),
    ...(limit !== undefined ? { limit: integer(Number(limit), "limit", 1, HUB_LIST_LIMIT_MAX) } : {}),
    ...(values.archived === true ? { archived: true } : {}),
  };
  if (filter.since !== undefined && filter.until !== undefined && filter.since > filter.until) throw new Error("--since is after --until");
  return filter;
}
function localPath(value: string): string {
  const absolute = path.resolve(value === "~" || value.startsWith("~/") ? path.join(os.homedir(), value.slice(1)) : value);
  try { return realpathSync(absolute); } catch { return absolute; }
}
/** An ISO time, or a duration before `now`: `90s`, `10m`, `2h`, `3d`, `1w`. */
export function pointInTime(value: string, now: number, name: string): string {
  const units = { s: 1e3, m: 6e4, h: 3.6e6, d: 8.64e7, w: 6.048e8 };
  const duration = /^(\d+(?:\.\d+)?)(s|m|h|d|w)$/.exec(value.trim());
  if (duration) return new Date(now - Number(duration[1]) * units[duration[2] as keyof typeof units]).toISOString();
  if (/^\d{4}-\d{2}-\d{2}/.test(value) && Number.isFinite(Date.parse(value))) return new Date(Date.parse(value)).toISOString();
  throw new Error(`--${name} must be an ISO time (2026-11-01, 2026-11-01T12:00:00Z) or a duration (90s, 10m, 2h, 3d, 1w)`);
}

/** A search reply: one line per match, newest first, archived entries marked. */
export function formatHubSearch(status: HubStatus): string {
  const one = (value: string) => safeText(value).replace(/\s+/g, " ").trim();
  const rows = [
    ...status.submissions.map((item) => ({ at: item.acceptedAt, id: item.id, state: statusWithOutcome(item.state, outcomeOf(item)), outcome: outcomeOf(item), runId: item.runId, graph: status.summaries?.[item.id]?.graph, line: status.summaries?.[item.id]?.firstLine, blocker: blockerOf(item) !== undefined && isPluginDefect(item) ? `plugin defect: ${blockerOf(item)}` : blockerOf(item) !== undefined && isPossibleDefect(item) ? `possible defect: ${blockerOf(item)}` : blockerOf(item), exiting: submissionExiting(item), archived: false, purged: false, rehearsal: item.input.rehearsal !== undefined ? status.rehearsals?.[item.id]?.verdict ?? "pending" : undefined })),
    ...(status.archived ?? []).map((entry) => ({ at: entry.acceptedAt, id: entry.id, state: statusWithOutcome(entry.state, entry.outcome), outcome: entry.outcome, runId: entry.runId, graph: entry.graph, line: entry.request?.firstLine, blocker: entry.state === "succeeded" ? undefined : entry.blocker, exiting: undefined, archived: true, purged: entry.purgedAt !== undefined, rehearsal: entry.rehearsal !== undefined ? entry.rehearsalVerdict ?? "pending" : undefined })),
  ].sort((a, b) => Date.parse(b.at) - Date.parse(a.at) || b.id.localeCompare(a.id));
  const matched = status.matched ?? rows.length;
  return [`Hub ${status.hubId} · ${rows.length === matched ? `${matched}` : `${rows.length} of ${matched}`} matching submission${matched === 1 ? "" : "s"}`,
    ...(status.fault ? [`Fault: ${safeText(status.fault)}`] : []),
    ...rows.map((row) => [row.at, row.id, `${row.state}${row.purged ? " (archived, purged)" : row.archived ? " (archived)" : ""}`.padEnd(21), row.runId, row.graph ?? "-", row.line ? one(row.line) : "-", ...(row.rehearsal !== undefined ? [`rehearsal: ${row.rehearsal}`] : []), ...(row.exiting !== undefined ? [row.exiting] : []), ...(row.blocker ? [`blocker: ${one(row.blocker)}`] : []), ...(row.outcome !== undefined && row.outcome.summary.trim() !== "" ? [`result: ${one(row.outcome.summary)}`] : [])].join("  ")),
    ...(rows.length ? [] : ["No matching submissions."]),
  ].join("\n");
}

const PURGE_FILTERS = ["before", "state", "graph", "repo", "key", "since", "until", "grep", "rehearsal"];
/** A purge result: the hub's report, or why it refused one submission. */
export type HubPurgeResult = HubPurgeReport | { id: string; error: string };

/**
 * `hub purge` (docs/design-run-hub.md §4.3): named submissions, or with `--archived` every
 * archived entry `hub list --archived` finds under the same filters, plus `--before`
 * (archive time) and `--rehearsal`. Entries already purged are skipped in bulk. One
 * request per submission, so one refusal never stops the rest. Exit 0 when none was refused.
 */
async function hubPurge(ids: string[], values: Record<string, string | boolean | string[] | undefined>, socket: string): Promise<number> {
  const bulk = values.archived === true;
  const filters = PURGE_FILTERS.filter((name) => values[name] !== undefined);
  if (bulk && ids.length > 0) throw new Error("hub purge takes submissions or --archived with filters, not both");
  if (!bulk && filters.length > 0) throw new Error(`${filters.map((name) => `--${name}`).join(", ")} ${filters.length === 1 ? "selects" : "select"} archived submissions: add --archived`);
  if (!bulk && ids.length === 0) throw new Error("hub purge needs submissions, or --archived (with filters) for every matching archived submission");
  const dryRun = values["dry-run"] === true;
  let targets = ids;
  let skipped = 0;
  if (bulk) {
    const now = Date.now();
    const { before, rehearsal, ...search } = values;
    const filter = listFilter({ ...Object.fromEntries(Object.entries(search).filter(([name]) => PURGE_FILTERS.includes(name))), archived: true, limit: String(HUB_LIST_LIMIT_MAX) }, now);
    const cutoff = typeof before === "string" ? Date.parse(pointInTime(before, now, "before")) : undefined;
    // A run the archive index no longer holds has only its age to be found by: any other filter leaves it out.
    const byAge = filters.every((name) => name === "before");
    const list = (unpurged: boolean) => hubRequest<HubStatus>("GET", `/v1/submissions?${listQuery({ ...filter, ...(unpurged ? { unpurged } : {}) }).toString()}`, undefined, socket);
    const status = await list(byAge).catch((error: unknown) => {
      // The running hub may be older than this command until it restarts.
      if (byAge && error instanceof HubHttpError && error.status === 400) return list(false);
      throw error;
    });
    const entries = (status.archived ?? []).filter((entry) => (cutoff === undefined || Date.parse(entry.archivedAt) < cutoff) && (rehearsal !== true || entry.rehearsal !== undefined));
    skipped = entries.filter((entry) => entry.purgedAt !== undefined).length;
    const unindexed = (status.unpurged?.unindexed ?? []).filter((item) => cutoff === undefined || Date.parse(item.archivedBy) < cutoff);
    targets = [...unindexed.map((item) => item.id), ...entries.filter((entry) => entry.purgedAt === undefined).map((entry) => entry.id)];
  }
  const results: HubPurgeResult[] = [];
  for (const id of targets) {
    try { results.push(await hubRequest<HubPurgeReport>("POST", `/v1/submissions/${encodeURIComponent(id)}/purge`, { dryRun, force: values.force === true }, socket, 30 * 60_000)); }
    catch (error) {
      if (!(error instanceof HubHttpError)) throw error;
      results.push({ id, error: error.message });
    }
  }
  const refused = results.filter((item) => "error" in item).length;
  if (values.json === true) console.log(JSON.stringify({ dryRun, results, ...(skipped > 0 ? { alreadyPurged: skipped } : {}) }, null, 2));
  else console.log(formatHubPurge(results, dryRun, skipped));
  return refused > 0 ? 1 : 0;
}

/** One line per submission, then the total. */
export function formatHubPurge(results: readonly HubPurgeResult[], dryRun: boolean, skipped = 0): string {
  const lines: string[] = [];
  let bytes = 0;
  let done = 0;
  for (const item of results) {
    if ("error" in item) { lines.push(`refused ${item.id}: ${safeText(item.error).replace(/\s+/g, " ")}`); continue; }
    const where = [item.stateDir, ...(item.worktreePath !== undefined ? [`worktree ${item.worktreePath}`] : [])].join(", ");
    if (item.alreadyPurged) lines.push(`already purged ${item.id}  ${item.runId}${item.purgedAt !== undefined ? `  (at ${item.purgedAt})` : ""}${item.indexError !== undefined ? `; archive index not updated: ${safeText(item.indexError)}` : ""}`);
    else {
      lines.push(`${dryRun ? "would purge" : "purged"} ${item.id}  ${item.runId}  ${formatBytes(item.bytes)}  ${where}${item.indexError !== undefined ? `; archive index not updated: ${safeText(item.indexError)}` : ""}`);
      bytes += item.bytes; done += 1;
    }
  }
  const refused = results.filter((item) => "error" in item).length;
  const total = `${dryRun ? "Would purge" : "Purged"} ${done} submission${done === 1 ? "" : "s"} (${formatBytes(bytes)}${dryRun ? "" : " freed"})${refused > 0 ? `, ${refused} refused` : ""}${skipped > 0 ? `, ${skipped} already purged` : ""}.`;
  return [...lines, total].join("\n");
}

/** `hub status`: exit 0 healthy, 1 unreachable, 3 faulted or shutting down. */
async function hubStatus(socket: string, json: boolean): Promise<number> {
  let health: HubHealth;
  try { health = await hubRequest<HubHealth>("GET", "/v1/health", undefined, socket); }
  catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (json) console.log(JSON.stringify({ reachable: false, healthy: false, socket, error: message }, null, 2));
    else console.error(message);
    return 1;
  }
  const counts: Partial<Record<HubSchedulingState, number>> = { ...health.counts };
  if (health.counts === undefined) for (const item of health.submissions) counts[item.state] = (counts[item.state] ?? 0) + 1;
  const healthy = !health.fault && health.closing !== true;
  if (json) {
    const { submissions, ...rest } = health;
    console.log(JSON.stringify({ reachable: true, healthy, ...rest, socket: health.socket ?? socket, counts, submissions: submissions.length }, null, 2));
  } else console.log([formatHubStatus({ ...health, counts }, socket), ...versionLines(health.version, currentVersion())].join("\n"));
  return healthy ? 0 : 3;
}
export function formatHubStatus(health: HubHealth, socket: string): string {
  const counts = health.counts ?? {};
  const states = HUB_STATES.filter((state) => counts[state]).map((state) => `${state} ${counts[state]}`);
  return [
    `Hub ${health.hubId} · ${health.fault ? "FAULTED" : health.closing ? "shutting down" : "healthy"}${health.version ? ` · GraphLoom ${health.version}` : ""}`,
    `Socket: ${health.socket ?? socket}`,
    `Limit ${health.maxConcurrentRuns} · occupied ${health.occupiedSlots}/${health.maxConcurrentRuns}${health.occupiedSlots > health.maxConcurrentRuns ? " · new starts held" : ""} · queued ${counts.queued ?? 0}`,
    `Submissions: ${health.submissions.length}${states.length ? ` (${states.join(", ")})` : ""}${health.archivedEntries !== undefined ? ` · archive index ${health.archivedEntries}` : ""}`,
    ...(health.storage !== undefined ? [`S${storageText(health.storage).slice(1)}${health.storage.usedPercent >= STORAGE_HIGH_PERCENT ? ": archive finished submissions (graphloom hub archive <submission>), at 100% new ones are refused" : ""}`] : []),
    ...rehearsalCountLine(health.rehearsalCounts),
    ...health.submissions.flatMap((item) => { const note = submissionExiting(item); return note !== undefined ? [`Exiting: ${item.id} ${item.runId}: ${note}`] : []; }),
    ...health.submissions.filter((item) => item.state === "queued" && item.diskHold !== undefined).map((item) => `Held for disk: ${item.id} ${item.runId}: ${safeText(item.blocker ?? "")} (since ${item.diskHold!.since})`),
    ...(health.fault ? [`Fault: ${safeText(health.fault)}`] : []),
    ...(health.retentionError ? [`Retention error: ${safeText(health.retentionError)}`] : []),
    ...(health.monitoringError ? [`Monitoring error: ${safeText(health.monitoringError)}`] : []),
    ...(health.archiveIndexError ? [`Archive index error: ${safeText(health.archiveIndexError)}`] : []),
    ...(health.loops?.blocked ?? []).map((b) => `Loop blocked: ${b.loop} since ${b.at}: ${safeText(b.reason)}: it starts nothing; graphloom loop status ${b.loop}`),
    ...(health.loops?.held ?? []).map((h) => `Loop held: ${h.loop} by ${safeText(h.subject)} (${safeText(h.outcome)})${h.recorded ? "" : ", recorded at its next tick"}: it starts nothing until graphloom loop release ${h.loop}`),
    ...(health.loops?.blockedSubjects ?? []).filter((b) => !(health.loops?.held ?? []).some((h) => h.loop === b.loop)).map((b) => `Loop subject blocked: ${b.loop}: ${safeText(b.subject)} (run ${b.runId}) waits for the operator and is skipped; the loop goes on with the others (graphloom loop status ${b.loop})`),
    ...(health.draining ? ["Draining: every launch is asked to yield; the hub exits afterwards (graphloom hub drain)"] : []),
    ...(health.environment ? environmentLines(health.environment) : []),
    ...(health.memory ? memoryLines(health.memory) : []),
  ].join("\n");
}
/** When the installed current version is not the one the hub runs: how the hub gets onto it (docs/design-run-hub.md §9.2). */
export function versionLines(running: string | undefined, current: string | undefined): string[] {
  if (running === undefined || current === undefined || running === current) return [];
  return [`Installed: GraphLoom ${current} is current, the hub runs ${running}: graphloom hub service --refresh restarts it on ${current} (now when idle, else once its launches finish)`];
}

/**
 * Submits, with the hub's preflight unless skipped (docs/design-run-hub.md §3.3). A hub older
 * than the preflight refuses the field: then it runs here, on the hub's doctor endpoint, with the same rules.
 */
/** A submit waits for the hub's capture, which fetches the repository's remote (§3.5): its ls-remote, fetch and one retry. */
const SUBMIT_TIMEOUT_MS = 3 * 120_000 + 30_000;

async function submitWithPreflight(body: Record<string, unknown>, rehearsal: HubRehearsal | undefined, preflight: boolean, socket: string): Promise<Record<string, unknown>> {
  if (!preflight) return hubRequest("POST", "/v1/submissions", body, socket, SUBMIT_TIMEOUT_MS);
  try { return await hubRequest("POST", "/v1/submissions", { ...body, preflight: true }, socket, 240_000 + SUBMIT_TIMEOUT_MS); }
  catch (error) {
    if (!(error instanceof HubHttpError) || error.status !== 400 || !/unknown request field: preflight/.test(error.message)) throw error;
  }
  const { report } = await hubRequest<HubDoctorResult>("POST", "/v1/doctor", { taskPath: body.taskPath }, socket, 240_000);
  const verdict = preflightVerdict(report, rehearsal);
  if (verdict.failures.length > 0) throw new HubHttpError(preflightRefusal(verdict, String(body.taskPath), rehearsal !== undefined), 422);
  return { ...(await hubRequest<Record<string, unknown>>("POST", "/v1/submissions", body, socket, SUBMIT_TIMEOUT_MS)), preflight: preflightNote(verdict, false) };
}
/** The rehearsal submissions among the counts, when there are any. */
function rehearsalCountLine(counts: HubHealth["rehearsalCounts"]): string[] {
  const states = HUB_STATES.filter((state) => counts?.[state]).map((state) => `${state} ${counts![state]}`);
  const total = HUB_STATES.reduce((sum, state) => sum + (counts?.[state] ?? 0), 0);
  return total > 0 ? [`Rehearsals: ${total} (${states.join(", ")}); they run on stand-ins and count against the limit like any submission`] : [];
}
/** The hub's environment, names only: the PATH head, where each tool resolves, which variables are set. */
function environmentLines(env: HubEnvironmentSummary): string[] {
  const more = env.pathEntries - env.pathHead.length;
  return [
    `Environment PATH: ${env.pathHead.length ? safeText(env.pathHead.join(":")) : "(empty)"}${more > 0 ? ` (+${more} more)` : ""}`,
    `Tools: ${env.tools.map((tool) => `${tool.name}${tool.command !== tool.name && tool.path === null ? ` (${safeText(tool.command)})` : ""} ${tool.path === null ? "not found" : safeText(tool.path)}`).join(" · ")}`,
    ...(env.variables.length ? [`Variables: ${env.variables.map((v) => `${v.name} ${v.set ? "set" : "unset"} (${v.source})`).join(" · ")}`] : []),
    ...(env.error ? [`Environment error: ${safeText(env.error)}`] : []),
    ...env.warnings.map((warning) => `Warning: ${safeText(warning)}`),
  ];
}

interface ServiceEnvironmentOptions { config: string | undefined; capture: boolean; tokenEnvFile: string | undefined; writeToken: boolean; pushToken?: boolean; mergeToken?: boolean; approveToken?: boolean; closeToken?: boolean; reportToken?: boolean; limits?: boolean; write: boolean; }

/**
 * The token variables any runner config the hub's runs may read names: the hub
 * config's `runnerConfig`, else the one the captured environment names, else
 * the default; and the caller's own too. A config that cannot be read leaves its
 * names unknown: `undefined`, and the caller then keeps no GraphLoom setting.
 */
async function tokenNames(configFile: string | undefined, captured: CapturedEnvironment): Promise<Set<string> | undefined> {
  const capturedRunner = captured.variables.find(([name]) => name === "GRAPHLOOM_RUNNER_CONFIG")?.[1];
  const names = new Set<string>();
  try {
    const forRuns = (await loadHubConfig(configFile)).runnerConfig ?? capturedRunner;
    // The service's: the override the hub config or the profile gives, else the default (never the caller's own override).
    const { GRAPHLOOM_RUNNER_CONFIG: _callers, ...withoutOverride } = process.env;
    const service: NodeJS.ProcessEnv = forRuns !== undefined ? { ...withoutOverride, GRAPHLOOM_RUNNER_CONFIG: forRuns } : withoutOverride;
    for (const env of [service, process.env]) {
      const runner = await loadRunnerConfig(env);
      for (const name of [runner?.github?.tokenEnv, runner?.github?.writeTokenEnv, runner?.github?.pushTokenEnv, runner?.github?.mergeTokenEnv, runner?.github?.approveTokenEnv, runner?.github?.closeTokenEnv, runner?.github?.reportTokenEnv]) if (name) names.add(name);
    }
  } catch {
    return undefined;
  }
  return names;
}

/** A captured environment without the runner configs' token variables (or, when those are unknown, without any GraphLoom setting). */
function withoutTokens(captured: CapturedEnvironment, tokens: Set<string> | undefined): CapturedEnvironment {
  const drop = (name: string): string | undefined => tokens === undefined
    ? (name.startsWith("GRAPHLOOM_") ? "the runner config cannot be read, so its token variables are unknown; fix it and capture again" : undefined)
    : (tokens.has(name) ? "the runner config names it as a token; --token-env-file puts tokens in the owner-only file" : undefined);
  return {
    variables: captured.variables.filter(([name]) => drop(name) === undefined),
    skipped: [...captured.skipped, ...captured.variables.flatMap(([name]) => { const reason = drop(name); return reason === undefined ? [] : [{ name, reason }]; })],
  };
}
/**
 * `hub service --capture-env` / `--token-env-file`: the drop-in that gives the
 * service what a login shell has, and the owner-only token file it loads.
 * Prints names, never values but the drop-in itself (which holds no secret).
 */
async function hubServiceEnvironment(options: ServiceEnvironmentOptions): Promise<number> {
  if (options.writeToken && options.tokenEnvFile === undefined) throw new Error("--write-token needs --token-env-file");
  if (options.pushToken && options.tokenEnvFile === undefined) throw new Error("--push-token needs --token-env-file");
  if (options.mergeToken && options.tokenEnvFile === undefined) throw new Error("--merge-token needs --token-env-file");
  if (options.approveToken && options.tokenEnvFile === undefined) throw new Error("--approve-token needs --token-env-file");
  if (options.closeToken && options.tokenEnvFile === undefined) throw new Error("--close-token needs --token-env-file");
  if (options.reportToken && options.tokenEnvFile === undefined) throw new Error("--report-token needs --token-env-file");
  const note = (line: string) => console.error(line);
  let captured: CapturedEnvironment | undefined;
  const shell = process.env.SHELL || "/bin/sh";
  if (options.capture) {
    captured = await captureLoginEnvironment({ shell, home: process.env.HOME ?? os.homedir(), ...(process.env.USER ? { user: process.env.USER } : {}) });
    if (!captured.variables.some(([name]) => name === "PATH")) throw new Error(`a login shell of ${shell} set no PATH; nothing to capture`);
    captured = withoutTokens(captured, await tokenNames(options.config, captured));
    note(`captured from a clean login shell of ${shell}: ${captured.variables.map(([name]) => name).join(", ")}`);
    for (const skip of captured.skipped) note(`not captured: ${skip.name} (${skip.reason})`);
  }
  let tokenFile: string | undefined;
  let tokens: Array<[string, string]> = [];
  if (options.tokenEnvFile !== undefined) {
    tokenFile = path.resolve(options.tokenEnvFile);
    const hubConfig = await loadHubConfig(options.config);
    const runner = await loadRunnerConfig(hubConfig.runnerConfig !== undefined ? { ...process.env, GRAPHLOOM_RUNNER_CONFIG: hubConfig.runnerConfig } : process.env);
    const names = [runner?.github?.tokenEnv, ...(options.writeToken ? [runner?.github?.writeTokenEnv] : []), ...(options.pushToken ? [runner?.github?.pushTokenEnv] : []), ...(options.mergeToken ? [runner?.github?.mergeTokenEnv] : []), ...(options.approveToken ? [runner?.github?.approveTokenEnv] : []), ...(options.closeToken ? [runner?.github?.closeTokenEnv] : []), ...(options.reportToken ? [runner?.github?.reportTokenEnv] : [])].filter((name): name is string => Boolean(name));
    if (options.writeToken && !runner?.github?.writeTokenEnv) throw new Error("--write-token, but the runner config names no github.writeTokenEnv");
    if (options.pushToken && !runner?.github?.pushTokenEnv) throw new Error("--push-token, but the runner config names no github.pushTokenEnv");
    if (options.mergeToken && !runner?.github?.mergeTokenEnv) throw new Error("--merge-token, but the runner config names no github.mergeTokenEnv");
    if (options.approveToken && !runner?.github?.approveTokenEnv) throw new Error("--approve-token, but the runner config names no github.approveTokenEnv");
    if (options.closeToken && !runner?.github?.closeTokenEnv) throw new Error("--close-token, but the runner config names no github.closeTokenEnv");
    if (options.reportToken && !runner?.github?.reportTokenEnv) throw new Error("--report-token, but the runner config names no github.reportTokenEnv");
    if (names.length === 0) throw new Error("the runner config names no github.tokenEnv: no token to put in --token-env-file");
    let ghToken: string | undefined;
    for (const name of [...new Set(names)]) {
      const own = process.env[name];
      if (own) { tokens.push([name, own]); note(`token env file: ${name} from your environment`); continue; }
      ghToken ??= await new Promise<string>((done, fail) => execFile("gh", ["auth", "token"], { timeout: 20_000 }, (error, stdout) => error ? fail(new Error(`gh auth token failed: ${error.message.split("\n")[0]}`)) : done(stdout.trim())));
      if (!ghToken) throw new Error("gh auth token printed no token; run gh auth login");
      tokens.push([name, ghToken]); note(`token env file: ${name} from gh auth token`);
    }
    if (!options.writeToken && runner?.github?.writeTokenEnv) note(`token env file: ${runner.github.writeTokenEnv} (github.writeTokenEnv) left out; --write-token adds it`);
    if (!options.pushToken && runner?.github?.pushTokenEnv) note(`token env file: ${runner.github.pushTokenEnv} (github.pushTokenEnv) left out; --push-token adds it`);
    if (!options.mergeToken && runner?.github?.mergeTokenEnv) note(`token env file: ${runner.github.mergeTokenEnv} (github.mergeTokenEnv) left out; --merge-token adds it`);
    if (!options.approveToken && runner?.github?.approveTokenEnv) note(`token env file: ${runner.github.approveTokenEnv} (github.approveTokenEnv) left out; --approve-token adds it`);
    if (!options.closeToken && runner?.github?.closeTokenEnv) note(`token env file: ${runner.github.closeTokenEnv} (github.closeTokenEnv) left out; --close-token adds it`);
    if (!options.reportToken && runner?.github?.reportTokenEnv) note(`token env file: ${runner.github.reportTokenEnv} (github.reportTokenEnv) left out; --report-token adds it`);
  }
  // Separate drop-ins, so capturing again never drops the token file or the limits, and the reverse.
  const dropIns: Array<[string, string]> = [
    ...(captured ? [[dropInPath("environment.conf"), environmentDropIn({ captured, shell })] as [string, string]] : []),
    ...(tokenFile !== undefined ? [[dropInPath("tokens.conf"), tokensDropIn(tokenFile)] as [string, string]] : []),
    ...(options.limits ? await limitDropIns(options.config) : []),
  ];
  if (options.limits) note("limits: a MemoryHigh/MemoryMax set with systemctl --user set-property (~/.config/systemd/user.control/graphloom-hub.service.d/ or graphloom-launches.slice.d/, 50-Memory*.conf) takes precedence over 10-limits.conf; remove those files for these to apply. The service's limits bound the hub process; the launches slice's bound all launches together");
  if (!options.write) {
    for (const [file, text] of dropIns) process.stdout.write(`${dropIns.length > 1 ? `# ${file}\n` : ""}${text}`);
    note(`printed only; with --write it writes ${[...dropIns.map(([file]) => file), ...(tokenFile !== undefined ? [tokenFile] : [])].join(" and ")}`);
    return 0;
  }
  if (tokenFile !== undefined) { await writeOwnerOnly(tokenFile, tokenEnvFileText(tokens)); note(`wrote ${tokenFile} (mode 0600): ${tokens.map(([name]) => name).join(", ")}`); }
  tokens = [];
  for (const [file, text] of dropIns) { await writeOwnerOnly(file, text); note(`wrote ${file}`); }
  note("apply it: systemctl --user daemon-reload && systemctl --user restart graphloom-hub.service (a restart stops active runs cooperatively and continues them afterwards)");
  return 0;
}

/** The service's limits drop-in and the launches slice's (every launch unit runs in the slice), from hub.json. */
async function limitDropIns(file: string | undefined): Promise<Array<[string, string]>> {
  const config = await loadHubConfig(file);
  const at = new Date();
  const explicit = config.launchesMemoryHigh !== undefined || config.launchesMemoryMax !== undefined;
  return [
    [dropInPath("10-limits.conf"), limitsDropIn(config, at)],
    [launchesDropInPath(), launchesDropIn(launchesMemoryLimits(config), explicit ? "hub.json launchesMemoryHigh/launchesMemoryMax, the rest as the service's derived limits" : "as the service's: derived from launchMemoryHigh/launchMemoryMax x maxConcurrentRuns + 1 GiB, or hub.json serviceMemoryHigh/serviceMemoryMax", at)],
  ];
}

async function watchHub(socket: string, id: string | undefined, options: { selection: PanelSelection; json: boolean; plain: boolean; once: boolean; since?: number; width?: number }): Promise<void> {
  const terminal = process.stdout.isTTY === true && !options.plain && !options.json;
  const abort = new AbortController();
  const stop = () => abort.abort();
  process.on("SIGINT", stop); process.on("SIGTERM", stop);
  let cursor = options.since;
  let first = true;
  let lastPlain = "";
  const paint = (text: string) => process.stdout.write(terminal ? `\u001b[H\u001b[2J${text}\n` : `${text}\n`);
  if (terminal) process.stdout.write("\u001b[?1049h\u001b[?25l");
  try {
    do {
      try {
        const query = new URLSearchParams({ ...(cursor !== undefined ? { since: String(cursor) } : {}), ...(id ? { submission: id } : {}) });
        const events = await hubRequest<HubEventPage>("GET", `/v1/events?${query}`, undefined, socket);
        cursor = events.cursor;
        if (options.json) {
          if (first || events.gap) paint(JSON.stringify({ type: "snapshot", cursor, gap: events.gap, snapshot: await hubRequest("GET", id ? `/v1/submissions/${encodeURIComponent(id)}/snapshot` : "/v1/submissions", undefined, socket) }));
          for (const event of events.events) paint(JSON.stringify({ ...event, type: "event", eventType: event.type }));
        } else if (id) {
          const snapshot = await hubRequest<MonitorSnapshot>("GET", `/v1/submissions/${encodeURIComponent(id)}/snapshot`, undefined, socket);
          const report = await renderPanels(projectPanels(snapshot, { kinds: ["overview", "topology"], ...options.selection }), { format: terminal ? "ansi" : "text", width: Math.max(20, Math.min(240, options.width ?? process.stdout.columns ?? 80)), noColor: process.env.NO_COLOR !== undefined });
          if (terminal || first || events.gap || events.events.length) paint(`${events.gap ? "Event gap; refreshed snapshot.\n" : ""}${report.output}`);
        } else {
          const text = formatHubList(await hubRequest<HubStatus>("GET", "/v1/submissions", undefined, socket));
          if (terminal || first || text !== lastPlain) paint(text);
          lastPlain = text;
        }
        first = false;
      } catch (error) {
        if (options.once) throw error;
        paint(options.json ? JSON.stringify({ type: "disconnected", cursor, error: String(error) }) : `Disconnected/stale: ${safeText(String(error))}`);
      }
      if (options.once) break;
      await delay(5000, abort.signal);
    } while (!abort.signal.aborted);
  } finally {
    process.off("SIGINT", stop); process.off("SIGTERM", stop);
    if (terminal) process.stdout.write("\u001b[?25h\u001b[?1049l");
  }
}
function safeText(value: string): string { return stripVTControlCharacters(value).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, ""); }
function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) { resolve(); return; }
    const done = () => { clearTimeout(timer); signal.removeEventListener("abort", done); resolve(); };
    const timer = setTimeout(done, ms); signal.addEventListener("abort", done, { once: true });
  });
}
