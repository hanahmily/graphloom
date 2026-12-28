// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

// The pr-intake-review rehearsal's Round 1 scenarios on the questions and their answers (full tier; test/tiers.ts).

import { round1Scenarios } from "./pr-intake-review-rehearsal.js";

round1Scenarios(["bug-fix-clean", "bug-fix-not-reproduced", "bug-fix-by-design", "bug-fix-test-symptom-only", "bug-fix-no-test", "feature-design-matches", "feature-design-deviates", "unlabelled-both-sets", "answer-finds-existing-feature", "answer-reuses-existing-feature", "answer-no-library-with-whole-repo-search", "answer-checker-contradicts"]);
