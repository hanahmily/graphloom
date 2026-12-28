#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { exportReplayFixture, readRunState, writeReplayFixture } from "./export.js";

/** The testkit package's fixtures directory, whatever the working directory (this file is `dist/replay/cli.js`). */
const FIXTURES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../fixtures/replay");

const USAGE = `usage: node packages/testkit/dist/replay/cli.js export <run-state-dir> --name <fixture-name> [options]

Turns a stopped run's state directory into a neutralized replay fixture (docs/design-typescript-core.md §11.2).
The run directory is only read.

  --name <name>        fixture directory name under --out (required)
  --out <dir>          where fixtures live (default: the testkit package's fixtures/replay)
  --at <evidence-ref>  cut the evidence here, inclusive: the state when the decision on it was made
  --episode <id[:turn]> take the counters at the cut from this supervisor episode's recorded view (needs --at)
  --description <text> what the fixture shows
  --replace <from=to>  literal replacement (repeatable): repository names, logins, the issue number
  --redact-key <key>   one more key whose string values become placeholders (repeatable)
  --keep-key <key>     a default redacted key to leave readable (repeatable)
  --drop <field>       one more top-level state field to drop (repeatable)
`;

function main(argv: string[]): number {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      name: { type: "string" },
      out: { type: "string" },
      at: { type: "string" },
      episode: { type: "string" },
      description: { type: "string" },
      replace: { type: "string", multiple: true },
      "redact-key": { type: "string", multiple: true },
      "keep-key": { type: "string", multiple: true },
      drop: { type: "string", multiple: true },
      help: { type: "boolean", short: "h" },
    },
  });
  const [command, runDir] = positionals;
  if (values.help === true || command !== "export" || runDir === undefined || values.name === undefined) {
    process.stderr.write(USAGE);
    return values.help === true ? 0 : 2;
  }
  const replace = (values.replace ?? []).map((pair): [string, string] => {
    const at = pair.indexOf("=");
    if (at <= 0) throw new Error(`--replace wants from=to, got ${pair}`);
    return [pair.slice(0, at), pair.slice(at + 1)];
  });
  const state = readRunState(runDir);
  const { fixture, report } = exportReplayFixture(state, {
    name: values.name,
    ...(values.description !== undefined ? { description: values.description } : {}),
    ...(values.at !== undefined ? { at: values.at } : {}),
    ...(values.episode !== undefined ? { episode: values.episode } : {}),
    ...(values.drop !== undefined ? { drop: values.drop } : {}),
    sanitize: { replace, ...(values["redact-key"] !== undefined ? { redactKeys: values["redact-key"] } : {}), ...(values["keep-key"] !== undefined ? { keepKeys: values["keep-key"] } : {}) },
  });
  const file = writeReplayFixture(fixture, path.resolve(values.out ?? FIXTURES));
  process.stdout.write(`${JSON.stringify({ wrote: file, ...report }, null, 2)}\n`);
  return 0;
}

process.exitCode = main(process.argv.slice(2));
