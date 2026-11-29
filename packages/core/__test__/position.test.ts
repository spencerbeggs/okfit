import { assert, describe, it } from "@effect/vitest";
import { DiagnosticRange } from "../src/Diagnostic.js";
import { toFileOffset } from "../src/internal/position.js";

const lineCharacter = (text: string, offset: number) => {
	const { line, character } = DiagnosticRange.fromOffset(text, offset, 0);
	return { line, character };
};

const LF = "---\ntype: Note\ntitle: Widget\n---\n\n# Widget\n";
const CRLF = "---\r\ntype: Note\r\ntitle: Widget\r\n---\r\n";
const CR = "---\rtype: Note\r---\r";

describe("internal/position", () => {
	it("DiagnosticRange.fromOffset is zero-based and counts LF, CR and CRLF once each", () => {
		assert.deepStrictEqual(lineCharacter(LF, 0), { line: 0, character: 0 });
		assert.deepStrictEqual(lineCharacter(LF, 4), { line: 1, character: 0 });
		assert.deepStrictEqual(lineCharacter(LF, 10), { line: 1, character: 6 });
		assert.deepStrictEqual(lineCharacter(LF, LF.indexOf("# Widget")), { line: 5, character: 0 });
		assert.deepStrictEqual(lineCharacter(CRLF, 5), { line: 1, character: 0 });
		assert.deepStrictEqual(lineCharacter(CRLF, CRLF.indexOf("title")), { line: 2, character: 0 });
		assert.deepStrictEqual(lineCharacter(CR, 4), { line: 1, character: 0 });
		// The kit fixes the old -1 at the `\n` of a `\r\n`: it stays on its own line, at the break.
		assert.deepStrictEqual(lineCharacter(CRLF, 3), { line: 0, character: 3 });
		assert.deepStrictEqual(lineCharacter(CRLF, 4), { line: 0, character: 3 });
	});

	it("toFileOffset lands a yaml offset on the same text in the file", () => {
		const yaml = "type: Note\ntitle: Widget";
		const fileOffset = toFileOffset(LF, yaml.indexOf("Widget"));
		assert.strictEqual(LF.slice(fileOffset, fileOffset + 6), "Widget");
		assert.deepStrictEqual(lineCharacter(LF, fileOffset), { line: 2, character: 7 });
		const crlfYaml = "type: Note\r\ntitle: Widget";
		const crlfOffset = toFileOffset(CRLF, crlfYaml.indexOf("Widget"));
		assert.strictEqual(CRLF.slice(crlfOffset, crlfOffset + 6), "Widget");
		const crYaml = "type: Note";
		const crOffset = toFileOffset(CR, crYaml.indexOf("Note"));
		assert.strictEqual(CR.slice(crOffset, crOffset + 4), "Note");
	});

	it("toFileOffset counts a leading BOM, so the offset lands on the same text in a BOM source", () => {
		// A BOM source reads as no fence by default, which dropped the shift to 0; the offset must count the mark.
		const bom = `\uFEFF${LF}`;
		const yaml = "type: Note\ntitle: Widget";
		const fileOffset = toFileOffset(bom, yaml.indexOf("Widget"));
		assert.strictEqual(bom.slice(fileOffset, fileOffset + 6), "Widget");
		assert.strictEqual(fileOffset, toFileOffset(LF, yaml.indexOf("Widget")) + 1);
		assert.deepStrictEqual(lineCharacter(bom, fileOffset), { line: 2, character: 7 });
	});
});
