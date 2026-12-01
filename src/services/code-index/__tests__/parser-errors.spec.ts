import { isParserAbort } from "../parser-errors"

describe("parser errors", () => {
	it.each([
		["Aborted()", true],
		[new Error("Aborted(OOM)"), true],
		[new Error("MEMORY ACCESS OUT OF BOUNDS"), true],
		[new Error("ordinary parse failure"), false],
		["Aborted", false],
		[undefined, false],
	])("CI-PW-06: isParserAbort(%s) is %s", (error, expected) => {
		expect(isParserAbort(error)).toBe(expected)
	})
})
