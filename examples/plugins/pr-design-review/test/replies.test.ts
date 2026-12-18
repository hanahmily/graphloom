// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { describe, expect, it } from "vitest";
import { authorReplies } from "../src/replies.js";
import type { PriorItem } from "../src/prior.js";

describe("the author's replies the answer checker reads", () => {
  const item = { id: "Q1", origin: "round1", status: "open", commentId: 10 } as unknown as PriorItem;
  const thread = (reply: Record<string, unknown>) => [{ comments: [{ id: 10, author: "graphloom", body: "Is this needed?" }, { id: 11, author: "dev", ...reply }] }];

  it("keeps a short reply whole", () => {
    expect(authorReplies([item], thread({ body: "Yes, for the stream path." }))).toEqual([{ question: "Q1", replies: [{ author: "dev", body: "Yes, for the stream path." }] }]);
  });

  it("says where it cuts a long reply, and when the GitHub read cut it, never silently", () => {
    const [long] = authorReplies([item], thread({ body: "w ".repeat(500).trim() }))[0]!.replies;
    expect(long!.body).toMatch(/… \[cut here: 400 more characters of 999\]$/);
    const [read] = authorReplies([item], thread({ body: "short", bodyTruncated: true, bodyLength: 70_000 }))[0]!.replies;
    expect(read!.body).toBe("short [the GitHub read returned only part of this reply: cut at 5 characters of 70,000 (69,995 characters missing)]");
  });
});
