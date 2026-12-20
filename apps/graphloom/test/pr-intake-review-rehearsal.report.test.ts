// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

// The pr-intake-review rehearsal's Round 1 scenarios on the change report and its robustness (full tier; test/tiers.ts).

import { round1Scenarios } from "./pr-intake-review-rehearsal.js";

round1Scenarios(["report", "report-corrections", "injection", "large-pull-request", "state-lifecycle"]);
