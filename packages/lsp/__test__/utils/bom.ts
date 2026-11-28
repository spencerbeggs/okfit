/**
 * BOM concept sources for the editor-coordinate tests (#532): each is the file's text as a client that sends raw text
 * would hand it over, a leading U+FEFF included. Test-only.
 */

/** A concept with no `status` (a range-less `status-missing` lint falls back to the frontmatter block) a body link to `beta.md`, and a broken one (a diagnostic on a later line). */
const concept = (title: string, extra: string): string => `---
type: Module
title: ${title}
description: A synthetic concept for the BOM editor-coordinate tests.
${extra}---

# ${title}

See [Beta](beta.md) and [Gone](gone.md) for detail.
`;

/** The BOM-less sources, LF. */
export const PLAIN_LF = concept("Bom Concept", "");

/** `PLAIN_LF` with `status: stable` and a `generated` block, so every status action and the trust hint exist. */
export const STATUSED_LF = concept(
	"Bom Concept",
	'status: stable\ngenerated:\n  by: "human:fixture-author"\n  at: "2026-01-01T00:00:00Z"\n',
);

/** `text` with every line ending as `eol`. */
export const withEol = (text: string, eol: "\n" | "\r\n"): string =>
	text.replaceAll("\r\n", "\n").replaceAll("\n", eol);

/** `text` as a BOM buffer. */
export const withBom = (text: string): string => `﻿${text}`;

/** Both line endings, each name with its separator. */
export const EOLS = [
	["LF", "\n"],
	["CRLF", "\r\n"],
] as const;

/** A concept with no heading, so its definition location falls back to its frontmatter block (starting at 0:0). */
export const NO_HEADING_LF = `---
type: Module
title: Headless Target
description: A synthetic concept with no heading.
---

Body only.
`;

/** `source.md`'s text: links to `target.md` on a later line. */
export const LINKS_TO_TARGET_LF = `---
type: Module
title: Linker
description: A synthetic concept that links to the headless target.
---

# Linker

See [Target](target.md).
`;
