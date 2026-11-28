/**
 * Editor coordinates for a buffer that starts with a BOM.
 *
 * A loaded concept's source is BOM-less (the loader decodes a file, and the
 * overlay reads an open buffer, as a disk read would), but the editor's
 * buffer keeps the BOM as one UTF-16 unit on line 0. So a range or position
 * computed over the loaded source differs from the editor's only on line 0,
 * by one character, and none of the server's ranges may cover the BOM. Lines
 * after the first are identical, CRLF or LF. These helpers are the one place
 * that rule lives: outgoing ranges go through `toBuffer*`, incoming positions
 * through `fromBufferPosition`. Edits computed over the buffer text itself
 * (`FrontmatterEdits` keeps a BOM in its offsets) are already in buffer
 * coordinates and are not mapped.
 *
 * @packageDocumentation
 */
import { LspUri } from "@effected/lsp";
import { Effect, Option } from "effect";
import type { Location, Position, Range } from "../protocol/types.js";
import type { OpenDocuments } from "../session/documents.js";
import { URI_OPTIONS } from "./platform.js";

/**
 * Whether `text` starts with a BOM (U+FEFF).
 *
 * @internal
 */
export const hasBom = (text: string): boolean => text.startsWith("﻿");

/**
 * `text` with one leading BOM removed.
 *
 * @internal
 */
export const withoutBom = (text: string): string => (hasBom(text) ? text.slice(1) : text);

/**
 * `position`, computed over BOM-less source, as the editor's position: one character right on line 0 when `bom`.
 *
 * @internal
 */
export const toBufferPosition = (position: Position, bom: boolean): Position =>
	bom && position.line === 0 ? { line: 0, character: position.character + 1 } : position;

/**
 * An editor `position` as a position over the BOM-less source: one character left on line 0 when `bom`, floored at 0
 * (a position on the BOM itself is the source's start).
 *
 * @internal
 */
export const fromBufferPosition = (position: Position, bom: boolean): Position =>
	bom && position.line === 0 ? { line: 0, character: Math.max(0, position.character - 1) } : position;

/**
 * `range`, computed over BOM-less source, as the editor's range.
 *
 * @internal
 */
export const toBufferRange = (range: Range, bom: boolean): Range =>
	bom ? { start: toBufferPosition(range.start, bom), end: toBufferPosition(range.end, bom) } : range;

/**
 * Whether the open buffer at `path` starts with a BOM; `false` when the file is not open.
 *
 * @internal
 */
export const bomAt = (documents: OpenDocuments, path: string): Effect.Effect<boolean> =>
	Effect.map(documents.get(path), (open) => Option.isSome(open) && hasBom(open.value.text));

/**
 * `location`, computed over BOM-less source, in the editor coordinates of the file its URI names (that file's own BOM
 * state, not the requesting document's).
 *
 * @internal
 */
export const toBufferLocation = (documents: OpenDocuments, location: Location): Effect.Effect<Location> =>
	Effect.gen(function* () {
		const path = LspUri.toPath(location.uri, URI_OPTIONS);
		if (Option.isNone(path)) return location;
		const bom = yield* bomAt(documents, path.value);
		return bom ? { uri: location.uri, range: toBufferRange(location.range, bom) } : location;
	});
