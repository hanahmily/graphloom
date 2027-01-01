// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * `graphloom task new pr-maintain <owner/repo> <N>` (or `<owner/repo#N>`, or the pull request's URL), docs/design-pr-maintain.md
 * §4: the plan fetches the pull request's head (`refs/pull/<N>/head`, which GitHub serves for a pull request from a fork
 * too) into the graph's own ref namespace, keeps it by its commit, and writes the task with that commit as its base and
 * the request `Keep <owner>/<repo>#<N> at <head> current.`, so the run's worktree starts at the pull request's head.
 * Pure over its input, as the hook protocol requires.
 */
import type { PrepareTaskInput, PrepareTaskReply, TaskPlanStep } from "@graphloom/sdk";
import { GRAPH_ID } from "./constants.js";
import { parseMaintainProfile, ProfileError } from "./profile.js";
import { parsePullText, requestText } from "./request.js";

export const USAGE = "graphloom task new pr-maintain <owner/repo> <N> --profile <issue-fix profile or profile set> (or <owner/repo#N>, or the pull request's URL)";

export function prepareTask(input: PrepareTaskInput): PrepareTaskReply {
  if (input.profile === undefined) return { refused: `pr-maintain needs the issue-fix profile its pull requests were made with: ${USAGE}` };
  let profile;
  try {
    profile = parseMaintainProfile(input.profile);
  } catch (err) {
    if (err instanceof ProfileError) return { refused: `the profile is not usable: ${err.message}` };
    throw err;
  }
  const flag = input.args.find((a) => a.startsWith("-"));
  if (flag !== undefined) return { refused: `unknown argument ${JSON.stringify(flag)}; usage: ${USAGE}` };
  const text = input.args.length === 2 && /^\d{1,9}$/.test(input.args[1]!) ? `${input.args[0]}#${input.args[1]}` : input.args.length === 1 ? input.args[0]! : undefined;
  const pull = text === undefined ? undefined : parsePullText(text);
  if (pull === undefined || pull.head !== undefined || pull.reminder === true) return { refused: `name one pull request; usage: ${USAGE}` };
  const { owner, repo, number } = pull;
  if (`${owner}/${repo}`.toLowerCase() !== `${profile.owner}/${profile.repo}`.toLowerCase()) {
    return { refused: `${owner}/${repo} is not this profile's project (${profile.owner}/${profile.repo}); name a pull request of ${profile.owner}/${profile.repo}, or another profile` };
  }
  if ([owner, repo].some((part) => part.startsWith(".") || part.endsWith(".lock"))) return { refused: `${owner}/${repo} cannot name refs (a component starts with . or ends with .lock)` };
  // The clone's remote for the repository, else its URL.
  const literal = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const url = new RegExp(`^(?:https://github\\.com/|git@github\\.com:|ssh://git@github\\.com/)${literal(owner)}/${literal(repo)}(?:\\.git)?/?$`, "i");
  const remote = input.repo.remotes.find((r) => url.test(r.url))?.name ?? `https://github.com/${owner}/${repo}.git`;
  const R = `refs/graphloom/${GRAPH_ID}/${owner}/${repo}/${number}`;
  const steps: TaskPlanStep[] = [
    { kind: "fetch", remote, refspec: `refs/pull/${number}/head`, intoRef: `${R}/head` },
    { kind: "resolve", name: "headSha", revParse: `${R}/head` },
    { kind: "updateRef", from: "${headSha}", to: `${R}/heads/\${headSha}` },
    { kind: "writeTask", path: `pr-maintain/${repo}-${number}/task.yaml`, fields: { base: "${headSha}", request: requestText(pull, "${headSha}") } },
  ];
  return { summary: `keep ${owner}/${repo}#${number} current: fetch its head from ${remote} and start the run there`, steps };
}
