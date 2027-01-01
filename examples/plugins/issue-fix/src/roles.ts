// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/** How a profile role's harness, model and effort reach its jobs (docs/design-issue-fix-graph.md, "Model and effort per role"). */
import type { FixRole, Profile } from "./profile.js";

/** A job's input on the role's harness; a setting the profile leaves out is left out, so the harness's own holds. */
export function roleInput(profile: Profile, role: FixRole, assignment: string): { assignment: string; harness: string; harnessOptions?: Record<string, string> } {
  const harness = profile.roles[role];
  const { model, effort } = (role === "arbiter" ? profile.arbiter : profile.roleSettings[role]) ?? {};
  // A plain "pi" arbiter has always been sent `review.arbiter`'s `model`, which Pi does not read; only an explicit entry picks Pi's model.
  const modelKey = harness === "pi" && typeof profile.harnesses?.[role] === "object" ? "modelId" : "model";
  const harnessOptions = { ...(model !== undefined ? { [modelKey]: model } : {}), ...(effort !== undefined ? { effort } : {}) };
  return { assignment, harness, ...(Object.keys(harnessOptions).length > 0 ? { harnessOptions } : {}) };
}
