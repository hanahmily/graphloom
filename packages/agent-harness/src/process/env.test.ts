// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { describe, expect, it } from "vitest";
import { minimalEnv } from "./env.js";

describe("minimalEnv", () => {
  it("keeps what the runner sets for the Go programs an agent starts: the caches and the heap limit", () => {
    const env = minimalEnv(
      { PATH: "/bin", GOCACHE: "/c/go-build", GOLANGCI_LINT_CACHE: "/c/golangci-lint", GOMEMLIMIT: "2073MiB", SECRET_TOKEN: "x" },
      [],
    );
    expect(env).toEqual({ PATH: "/bin", GOCACHE: "/c/go-build", GOLANGCI_LINT_CACHE: "/c/golangci-lint", GOMEMLIMIT: "2073MiB" });
  });
});
