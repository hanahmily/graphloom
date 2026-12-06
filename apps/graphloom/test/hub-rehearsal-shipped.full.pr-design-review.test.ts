// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

// Every scenario of the shipped pr-design-review graph, direct and through a temporary hub (full tier; test/tiers.ts). One file per
// graph, so the vitest shards share the shipped graphs' rehearsals.

import { shippedHubSuite } from "./hub-rehearsal-shipped.js";

shippedHubSuite((_graph, scenarios) => scenarios, 1_800_000, ["pr-design-review"]);
