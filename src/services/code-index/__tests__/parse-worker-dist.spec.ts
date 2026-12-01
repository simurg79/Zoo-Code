import { stat, readFile } from "node:fs/promises"
import * as path from "node:path"
import { build } from "esbuild"

// Runs in the dist lane after `bundle`; paths are relative to the src/ package root.
const distDirectory = path.resolve("dist")
const builtWorker = path.join(distDirectory, "workers", "codeIndexParse.js")

describe("built code-index parse worker", () => {
	it("CI-PW-08: the worker's inputs exclude telemetry, i18n and the ignore controller", async () => {
		const result = await build({
			entryPoints: ["workers/codeIndexParse.ts"],
			bundle: true,
			platform: "node",
			format: "cjs",
			write: false,
			metafile: true,
			logLevel: "silent",
		})
		const inputs = Object.keys(result.metafile.inputs).map((input) => input.replaceAll("\\", "/"))
		expect(inputs).toContain("services/code-index/processors/parser.ts")
		const hostOnly = /packages\/telemetry\/|(^|\/)src\/i18n\/|^i18n\/|core\/ignore\//
		expect(inputs.filter((input) => hostOnly.test(input))).toEqual([])
	})

	it("CI-PW-08: the built worker stays small and does not require vscode", async () => {
		// Guards against pulling a large host graph in; @roo-code/types is expected for two constants.
		expect((await stat(builtWorker)).size).toBeLessThan(4 * 1024 * 1024)
		expect(await readFile(builtWorker, "utf8")).not.toMatch(/require\(["']vscode["']\)/)
	})
})
