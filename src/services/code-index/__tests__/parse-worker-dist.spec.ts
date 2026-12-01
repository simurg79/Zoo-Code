import { stat, readFile } from "node:fs/promises"
import * as path from "node:path"
import { build } from "esbuild"
import { Worker } from "node:worker_threads"

// Runs in the dist lane after `bundle`; paths are relative to the src/ package root.
const distDirectory = path.resolve("dist")
const builtWorker = path.join(distDirectory, "workers", "codeIndexParse.js")

describe("built code-index parse worker", () => {
	it.each(["js", "txt", "elm", "htm", "ejs", "erb"])(
		"parses %s through the built worker's message boundary",
		async (extension) => {
			const worker = new Worker(builtWorker, { workerData: { wasmDirectory: distDirectory } })
			try {
				const response = new Promise<{ id: number; blocks?: { fileHash: string }[]; error?: unknown }>(
					(resolve, reject) => {
						worker.once("message", resolve)
						worker.once("error", reject)
					},
				)
				worker.postMessage({
					id: 42,
					filePath: `example.${extension}`,
					content:
						"const example = 'worker boundary content with enough characters for fallback chunking';\n".repeat(
							3,
						),
					fileHash: "worker-file-hash",
				})
				const result = await response
				expect(result.id).toBe(42)
				expect(result.error).toBeUndefined()
				expect(result.blocks?.length).toBeGreaterThan(0)
				expect(result.blocks?.every((block) => block.fileHash === "worker-file-hash")).toBe(true)
			} finally {
				await worker.terminate()
			}
		},
	)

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
