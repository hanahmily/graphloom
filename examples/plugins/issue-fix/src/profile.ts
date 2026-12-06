// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * The repository profile's parser lives in the review kit (kit/fixprofile.ts) since pr-maintain 0.1.0 reads the same
 * profile for the checks it runs again on a rebased pull request (docs/design-pr-maintain.md); this module keeps the
 * graph's own import path.
 */
export * from "./kit/fixprofile.js";
