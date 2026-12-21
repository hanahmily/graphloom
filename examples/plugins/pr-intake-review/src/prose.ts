// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { esc } from "./kit/escape.js";

/**
 * A prose text as element content: escaped first, then each backtick span (`` `name` ``) as `<code>`. A lone backtick, left by a cut
 * text, stays as it is. The only markup it adds is `<code>`, which the page's inertness check allows.
 */
export const prose = (text: string): string => esc(text).replace(/`([^`\n]+)`/g, "<code>$1</code>");
