// npx vitest services/code-index/processors/__tests__/file-watcher.spec.ts

import nodePath from "path"
import * as vscode from "vscode"

import { TelemetryService } from "@roo-code/telemetry"
import { TelemetryEventName } from "@roo-code/types"
import { FileWatcher } from "../file-watcher"
import { FilePreparation, SKIP_UNCHANGED } from "../file-preparation"
import { FileFailureRegistry } from "../../file-failure-registry"
import { ProviderPacerRegistry } from "../../provider-pacer"
import { ParserFatalError } from "../../parser-errors"
import type { BatchProcessingSummary, ICodeParser } from "../../interfaces"

import { clearAllMocks } from "../../../../test-utils/reset"

// Mock TelemetryService
vi.mock("../../../../../packages/telemetry/src/TelemetryService", () => ({
	TelemetryService: {
		instance: {
			captureEvent: vi.fn(),
		},
	},
}))

vi.mock("@roo-code/telemetry", () => ({ TelemetryService: { instance: { captureEvent: vi.fn() } } }))

// Mock dependencies
vi.mock("../../cache-manager")
vi.mock("../../../core/ignore/RooIgnoreController", () => ({
	RooIgnoreController: vi.fn().mockImplementation(function () {
		return {
			validateAccess: vi.fn().mockReturnValue(true),
		}
	}),
}))
vi.mock("ignore")

const parser: ICodeParser = {
	parseFile: async (filePath: string) => [
		{
			file_path: filePath,
			identifier: null,
			type: "function",
			content: "test content",
			start_line: 1,
			end_line: 1,
			fileHash: "h",
			segmentHash: `segment-${filePath}`,
		},
	],
}

const createMockEventEmitter = () => {
	const listeners = new Set<(event: any) => void>()

	return {
		event: vi.fn((listener: (event: any) => void) => {
			listeners.add(listener)
			return {
				dispose: () => listeners.delete(listener),
			}
		}),
		fire: vi.fn((event: any) => {
			for (const listener of listeners) {
				listener(event)
			}
		}),
		dispose: vi.fn(() => {
			listeners.clear()
		}),
	}
}

// Mock vscode module
vi.mock("vscode", () => ({
	workspace: {
		createFileSystemWatcher: vi.fn(),
		workspaceFolders: [
			{
				uri: {
					fsPath: "/mock/workspace",
				},
			},
		],
		fs: {
			stat: vi.fn().mockResolvedValue({ size: 1000 }),
			readFile: vi.fn().mockResolvedValue(Buffer.from("test content")),
		},
	},
	RelativePattern: vi.fn().mockImplementation(function (base, pattern) {
		return { base, pattern }
	}),
	Uri: {
		file: vi.fn().mockImplementation((path) => ({ fsPath: path })),
	},
	EventEmitter: vi.fn().mockImplementation(function () {
		return createMockEventEmitter()
	}),
	ExtensionContext: vi.fn(),
}))

describe("FileWatcher", () => {
	let fileWatcher: FileWatcher
	let mockWatcher: any
	let mockOnDidCreate: any
	let mockOnDidChange: any
	let mockOnDidDelete: any
	let mockContext: any
	let mockCacheManager: any
	let mockEmbedder: any
	let mockVectorStore: any
	let mockIgnoreInstance: any

	const waitForNextBatch = () =>
		new Promise<BatchProcessingSummary>((resolve) => {
			const disposable = fileWatcher.onDidFinishBatchProcessing((summary) => {
				disposable.dispose()
				resolve(summary)
			})
		})

	const flushBatch = async () => {
		await vi.advanceTimersByTimeAsync(500)
	}

	beforeEach(() => {
		// Reset all mocks
		clearAllMocks()
		vi.useFakeTimers()

		// Create mock event handlers
		mockOnDidCreate = vi.fn()
		mockOnDidChange = vi.fn()
		mockOnDidDelete = vi.fn()

		// Create mock watcher
		mockWatcher = {
			onDidCreate: vi.fn().mockImplementation((handler) => {
				mockOnDidCreate = handler
				return { dispose: vi.fn() }
			}),
			onDidChange: vi.fn().mockImplementation((handler) => {
				mockOnDidChange = handler
				return { dispose: vi.fn() }
			}),
			onDidDelete: vi.fn().mockImplementation((handler) => {
				mockOnDidDelete = handler
				return { dispose: vi.fn() }
			}),
			dispose: vi.fn(),
		}

		// Mock createFileSystemWatcher to return our mock watcher
		vi.mocked(vscode.workspace.createFileSystemWatcher).mockReturnValue(mockWatcher)

		// Create mock dependencies
		mockContext = {
			subscriptions: [],
		}

		mockCacheManager = {
			getHash: vi.fn(),
			updateHash: vi.fn(),
			deleteHash: vi.fn(),
		}

		mockEmbedder = {
			rateLimitScope: "openai:1",
			createEmbeddings: vi.fn().mockResolvedValue({ embeddings: [[0.1, 0.2, 0.3]] }),
		}

		mockVectorStore = {
			rateLimitScope: "qdrant:1",
			upsertPoints: vi.fn().mockResolvedValue(undefined),
			deletePointsByFilePath: vi.fn().mockResolvedValue(undefined),
			deletePointsByMultipleFilePaths: vi.fn().mockResolvedValue(undefined),
		}

		mockIgnoreInstance = {
			ignores: vi.fn().mockReturnValue(false),
		}

		fileWatcher = new FileWatcher(
			"/mock/workspace",
			mockContext,
			mockCacheManager,
			mockEmbedder,
			mockVectorStore,
			mockIgnoreInstance,
			undefined,
			undefined,
			new FileFailureRegistry(),
			new ProviderPacerRegistry(),
			parser,
		)
	})

	afterEach(async () => {
		fileWatcher?.dispose()
		await vi.runOnlyPendingTimersAsync()
		vi.useRealTimers()
	})

	it("reuses constructor-created preparation for public processFile without writing points or cache", async () => {
		const prepare = vi.spyOn(FilePreparation.prototype, "prepareFile")
		try {
			const preparation = fileWatcher["filePreparation"]
			expect(preparation).toBeInstanceOf(FilePreparation)
			expect(preparation["dependencies"].fileSystem).toBe(vscode.workspace.fs)
			expect(preparation["dependencies"].cacheManager).toBe(mockCacheManager)
			expect(preparation["dependencies"].ignoreController).toBe(fileWatcher["ignoreController"])
			const path = "/mock/workspace/src/file.ts"
			const result = await fileWatcher.processFile(path)
			expect(prepare).toHaveBeenNthCalledWith(1, path)
			expect(result).toBe(await prepare.mock.results[0].value)
			expect(result.status).toBe("processed_for_batching")
			expect(result.blocks).toHaveLength(1)
			expect(mockEmbedder.createEmbeddings).not.toHaveBeenCalled()
			expect(vscode.workspace.fs.stat).toHaveBeenCalledWith(vscode.Uri.file(path))
			expect(vscode.workspace.fs.readFile).toHaveBeenCalledWith(vscode.Uri.file(path))
			const secondPath = "/mock/workspace/src/second.ts"
			const secondResult = await fileWatcher.processFile(secondPath)
			expect(prepare).toHaveBeenCalledTimes(2)
			expect(prepare).toHaveBeenNthCalledWith(2, secondPath)
			expect(prepare.mock.contexts[0]).toBe(preparation)
			expect(prepare.mock.contexts[1]).toBe(preparation)
			expect(secondResult).toBe(await prepare.mock.results[1].value)
			expect(secondResult.status).toBe("processed_for_batching")
			expect(mockVectorStore.upsertPoints).not.toHaveBeenCalled()
			expect(mockCacheManager.updateHash).not.toHaveBeenCalled()
			expect(mockCacheManager.deleteHash).not.toHaveBeenCalled()
		} finally {
			prepare.mockRestore()
		}
	})

	describe("file filtering", () => {
		it("should ignore files in hidden directories on create events", async () => {
			// Initialize the file watcher
			await fileWatcher.initialize()

			const batchPromise = waitForNextBatch()

			// Simulate file creation events
			const testCases = [
				{ path: "/mock/workspace/src/file.ts", shouldProcess: true },
				{ path: "/mock/workspace/.git/config", shouldProcess: false },
				{ path: "/mock/workspace/.hidden/file.ts", shouldProcess: false },
				{ path: "/mock/workspace/src/.next/static/file.js", shouldProcess: false },
				{ path: "/mock/workspace/node_modules/package/index.js", shouldProcess: false },
				{ path: "/mock/workspace/normal/file.js", shouldProcess: true },
			]

			// Trigger file creation events
			for (const { path } of testCases) {
				await mockOnDidCreate({ fsPath: path })
			}

			await flushBatch()

			const batchSummary = await batchPromise
			const successPaths = batchSummary.processedFiles
				.filter((result: any) => result.status === "success")
				.map((result: any) => result.path)
			const skippedPaths = batchSummary.processedFiles
				.filter((result: any) => result.status === "skipped")
				.map((result: any) => result.path)

			// Check that files in hidden directories were not processed
			expect(successPaths).toContain("/mock/workspace/src/file.ts")
			expect(successPaths).toContain("/mock/workspace/normal/file.js")
			expect(skippedPaths).toContain("/mock/workspace/.git/config")
			expect(skippedPaths).toContain("/mock/workspace/.hidden/file.ts")
			expect(skippedPaths).toContain("/mock/workspace/src/.next/static/file.js")
			expect(skippedPaths).toContain("/mock/workspace/node_modules/package/index.js")
		})

		it("should ignore files in hidden directories on change events", async () => {
			// Initialize the file watcher
			await fileWatcher.initialize()

			const batchPromise = waitForNextBatch()

			// Simulate file change events
			const testCases = [
				{ path: "/mock/workspace/src/file.ts", shouldProcess: true },
				{ path: "/mock/workspace/.vscode/settings.json", shouldProcess: false },
				{ path: "/mock/workspace/src/.cache/data.json", shouldProcess: false },
				{ path: "/mock/workspace/dist/bundle.js", shouldProcess: false },
			]

			// Trigger file change events
			for (const { path } of testCases) {
				await mockOnDidChange({ fsPath: path })
			}

			await flushBatch()

			const batchSummary = await batchPromise
			const successPaths = batchSummary.processedFiles
				.filter((result: any) => result.status === "success")
				.map((result: any) => result.path)
			const skippedPaths = batchSummary.processedFiles
				.filter((result: any) => result.status === "skipped")
				.map((result: any) => result.path)

			// Check that files in hidden directories were not processed
			expect(successPaths).toContain("/mock/workspace/src/file.ts")
			expect(skippedPaths).toContain("/mock/workspace/.vscode/settings.json")
			expect(skippedPaths).toContain("/mock/workspace/src/.cache/data.json")
			expect(skippedPaths).toContain("/mock/workspace/dist/bundle.js")
		})

		it("should remove deleted files after the debounce window", async () => {
			// Initialize the file watcher
			await fileWatcher.initialize()

			const deletedFiles: string[] = []
			mockVectorStore.deletePointsByFilePath.mockImplementation(async (filePath: string) => {
				deletedFiles.push(filePath)
			})
			const batchPromise = waitForNextBatch()

			// Simulate file deletion events
			const testCases = [
				{ path: "/mock/workspace/src/file.ts", shouldProcess: true },
				{ path: "/mock/workspace/.git/objects/abc123", shouldProcess: false },
				{ path: "/mock/workspace/.DS_Store", shouldProcess: false },
				{ path: "/mock/workspace/build/.cache/temp.js", shouldProcess: false },
			]

			// Trigger file deletion events
			for (const { path } of testCases) {
				await mockOnDidDelete({ fsPath: path })
			}

			await flushBatch()
			await batchPromise

			expect(deletedFiles).toEqual(testCases.map(({ path }) => path))
		})

		it("should handle nested hidden directories correctly", async () => {
			// Initialize the file watcher
			await fileWatcher.initialize()

			const batchPromise = waitForNextBatch()

			// Test deeply nested hidden directories
			const testCases = [
				{ path: "/mock/workspace/src/components/Button.tsx", shouldProcess: true },
				{ path: "/mock/workspace/src/.hidden/components/Button.tsx", shouldProcess: false },
				{ path: "/mock/workspace/.hidden/src/components/Button.tsx", shouldProcess: false },
				{ path: "/mock/workspace/src/components/.hidden/Button.tsx", shouldProcess: false },
			]

			// Trigger file creation events
			for (const { path } of testCases) {
				await mockOnDidCreate({ fsPath: path })
			}

			await flushBatch()

			const batchSummary = await batchPromise
			const successPaths = batchSummary.processedFiles
				.filter((result: any) => result.status === "success")
				.map((result: any) => result.path)
			const skippedPaths = batchSummary.processedFiles
				.filter((result: any) => result.status === "skipped")
				.map((result: any) => result.path)

			// Check that files in hidden directories were not processed
			expect(successPaths).toContain("/mock/workspace/src/components/Button.tsx")
			expect(skippedPaths).toContain("/mock/workspace/src/.hidden/components/Button.tsx")
			expect(skippedPaths).toContain("/mock/workspace/.hidden/src/components/Button.tsx")
			expect(skippedPaths).toContain("/mock/workspace/src/components/.hidden/Button.tsx")
		})
	})

	describe("failures and removals", () => {
		const path = "/mock/workspace/src/file.ts"

		function watcherWithRegistry() {
			const failures = new FileFailureRegistry()
			fileWatcher.dispose()
			fileWatcher = new FileWatcher(
				"/mock/workspace",
				mockContext,
				mockCacheManager,
				mockEmbedder,
				mockVectorStore,
				mockIgnoreInstance,
				undefined,
				undefined,
				failures,
				new ProviderPacerRegistry(),
				parser,
			)
			return failures
		}

		async function runChange() {
			await fileWatcher.initialize()
			const batchPromise = waitForNextBatch()
			await mockOnDidChange({ fsPath: path })
			await flushBatch()
			return batchPromise
		}

		it("CI-FW-01: a missing result routes to removeFile", async () => {
			const failures = watcherWithRegistry()
			vi.spyOn(FilePreparation.prototype, "prepareFile").mockResolvedValueOnce({ path, status: "missing" })
			const summary = await runChange()
			expect(mockVectorStore.deletePointsByFilePath).toHaveBeenCalledWith(path)
			expect(mockCacheManager.deleteHash).toHaveBeenCalledWith(path)
			expect(summary.processedFiles).toEqual([{ path, status: "success" }])
			expect(failures.list()).toEqual([])
		})

		it.each(["read", "parse"] as const)(
			"CI-FW-02: a local_error is recorded with the result's activity %s",
			async (activity) => {
				const failures = watcherWithRegistry()
				vi.spyOn(FilePreparation.prototype, "prepareFile").mockResolvedValueOnce({
					path,
					status: "local_error",
					activity,
					error: new Error("bad"),
				})
				await runChange()
				expect(failures.list()).toEqual([
					expect.objectContaining({ path: nodePath.normalize("src/file.ts"), activity, reason: "bad" }),
				])
				expect(mockEmbedder.createEmbeddings).not.toHaveBeenCalled()
			},
		)

		it("CI-FW-04: a ParserFatalError records awaiting-retry and fires onParserFatal once", async () => {
			const failures = watcherWithRegistry()
			const fatal = new ParserFatalError("timeout", path, "no reply")
			const onFatal = vi.fn()
			fileWatcher.onParserFatal(onFatal)
			vi.spyOn(FilePreparation.prototype, "prepareFile").mockResolvedValueOnce({
				path,
				status: "local_error",
				activity: "parse",
				error: fatal,
			})
			await runChange()
			expect(failures.list()).toEqual([
				expect.objectContaining({
					path: nodePath.normalize("src/file.ts"),
					activity: "parse",
					state: "awaiting-retry",
				}),
			])
			expect(failures.hasAwaitingRetry()).toBe(true)
			expect(onFatal).toHaveBeenCalledExactlyOnceWith(fatal)
			expect(TelemetryService.instance.captureEvent).not.toHaveBeenCalled()
		})

		it("CI-FW-04: an AbortError from a closed parse session records nothing", async () => {
			const failures = watcherWithRegistry()
			const onFatal = vi.fn()
			fileWatcher.onParserFatal(onFatal)
			vi.spyOn(FilePreparation.prototype, "prepareFile").mockResolvedValueOnce({
				path,
				status: "local_error",
				activity: "parse",
				error: Object.assign(new Error("Parsing stopped"), { name: "AbortError" }),
			})
			await runChange()
			expect(failures.list()).toEqual([])
			expect(onFatal).not.toHaveBeenCalled()
			expect(TelemetryService.instance.captureEvent).not.toHaveBeenCalled()
		})

		it("sends one telemetry event for a nonfatal parse failure and none for a read failure", async () => {
			watcherWithRegistry()
			const parseFailure = new Error("bad")
			const readFailure = new Error("busy")
			vi.spyOn(FilePreparation.prototype, "prepareFile")
				.mockResolvedValueOnce({ path, status: "local_error", activity: "parse", error: parseFailure })
				.mockResolvedValueOnce({ path, status: "local_error", activity: "read", error: readFailure })
			const parseSummary = await runChange()
			expect(parseSummary.processedFiles).toEqual([
				{ path, status: "local_error", activity: "parse", error: parseFailure },
			])
			expect(TelemetryService.instance.captureEvent).toHaveBeenCalledExactlyOnceWith(
				TelemetryEventName.CODE_INDEX_ERROR,
				{ error: "Parse failed", location: "FileWatcher.indexFile" },
			)
			const batchPromise = waitForNextBatch()
			await mockOnDidChange({ fsPath: path })
			await flushBatch()
			const readSummary = await batchPromise
			expect(readSummary.processedFiles).toEqual([
				{ path, status: "local_error", activity: "read", error: readFailure },
			])
			expect(TelemetryService.instance.captureEvent).toHaveBeenCalledOnce()
		})

		it("passes the batch's session signal to preparation so the parse is bound to that session", async () => {
			watcherWithRegistry()
			const prepare = vi
				.spyOn(FilePreparation.prototype, "prepareFile")
				.mockResolvedValueOnce({ path, status: "skipped", reason: SKIP_UNCHANGED })
			const controller = new AbortController()
			await fileWatcher.initialize(controller.signal)
			const batchPromise = waitForNextBatch()
			await mockOnDidChange({ fsPath: path })
			await flushBatch()
			await batchPromise
			expect(prepare).toHaveBeenCalledExactlyOnceWith(path, controller.signal)
		})

		it("CI-FW-02: prepared blocks are passed to the writer, which embeds and stores the hash", async () => {
			watcherWithRegistry()
			const blocks = [
				{
					file_path: path,
					identifier: null,
					type: "function",
					start_line: 1,
					end_line: 2,
					content: "code",
					fileHash: "h",
					segmentHash: "s",
				},
			]
			vi.spyOn(FilePreparation.prototype, "prepareFile").mockResolvedValueOnce({
				path,
				status: "processed_for_batching",
				newHash: "h",
				blocks,
			})
			const summary = await runChange()
			expect(mockEmbedder.createEmbeddings).toHaveBeenCalledWith(["code"])
			expect(mockVectorStore.upsertPoints).toHaveBeenCalledTimes(1)
			expect(mockCacheManager.updateHash).toHaveBeenCalledWith(path, "h")
			expect(summary.processedFiles).toEqual([{ path, status: "success" }])
		})

		it("runs a later delete batch only after an earlier change batch finishes", async () => {
			watcherWithRegistry()
			await fileWatcher.initialize()
			const order: string[] = []
			let finishUpsert!: () => void
			mockVectorStore.upsertPoints.mockImplementation(
				() =>
					new Promise<void>((resolve) => {
						finishUpsert = () => {
							order.push("upsert")
							resolve()
						}
					}),
			)
			mockVectorStore.deletePointsByFilePath.mockImplementation(async () => void order.push("delete"))
			mockCacheManager.getHash.mockReturnValue(undefined)
			mockCacheManager.updateHash.mockImplementation(() => void order.push("hash"))
			mockCacheManager.deleteHash.mockImplementation(() => void order.push("unhash"))
			await mockOnDidChange({ fsPath: path })
			await flushBatch()
			await mockOnDidDelete({ fsPath: path })
			await flushBatch()
			expect(order).toEqual([])
			finishUpsert()
			await vi.advanceTimersByTimeAsync(0)
			// The delete wins: its points and hash removal come after the change's writes.
			expect(order).toEqual(["upsert", "hash", "delete", "unhash"])
		})

		it("clears a stale read failure when the content is unchanged", async () => {
			const failures = watcherWithRegistry()
			const relativePath = nodePath.normalize("src/file.ts")
			failures.renew(relativePath, "unread")
			failures.record(relativePath, "unread", "read", "busy", 1, "exhausted")
			vi.spyOn(FilePreparation.prototype, "prepareFile").mockResolvedValueOnce({
				path,
				status: "skipped",
				reason: "File has not changed",
			})
			await runChange()
			expect(failures.list()).toEqual([])
			expect(mockVectorStore.deletePointsByFilePath).not.toHaveBeenCalled()
		})

		it.each([
			{ reason: "File is too large", hash: "h", failed: false, removed: true },
			{ reason: "File is ignored by .rooignore or .gitignore", hash: "h", failed: false, removed: true },
			{ reason: "File is too large", hash: undefined, failed: true, removed: true },
			{ reason: "File is too large", hash: undefined, failed: false, removed: false },
		])(
			"a change skipped as $reason (hash $hash, failure entry $failed) removes points: $removed",
			async ({ reason, hash, failed, removed }) => {
				const failures = watcherWithRegistry()
				const relativePath = nodePath.normalize("src/file.ts")
				if (failed) {
					failures.renew(relativePath, "h0")
					failures.record(relativePath, "h0", "upsert", "down", 3, "exhausted")
				}
				mockCacheManager.getHash.mockReturnValue(hash)
				vi.spyOn(FilePreparation.prototype, "prepareFile").mockResolvedValueOnce({
					path,
					status: "skipped",
					reason,
				})
				const summary = await runChange()
				if (removed) {
					expect(mockVectorStore.deletePointsByFilePath).toHaveBeenCalledExactlyOnceWith(path)
					expect(mockCacheManager.deleteHash).toHaveBeenCalledExactlyOnceWith(path)
					expect(summary.processedFiles).toEqual([{ path, status: "success" }])
				} else {
					expect(mockVectorStore.deletePointsByFilePath).not.toHaveBeenCalled()
					expect(mockCacheManager.deleteHash).not.toHaveBeenCalled()
					expect(summary.processedFiles).toEqual([{ path, status: "skipped", reason }])
				}
				expect(failures.list()).toEqual([])
				expect(mockEmbedder.createEmbeddings).not.toHaveBeenCalled()
			},
		)

		it("writes nothing after the session signal aborts", async () => {
			watcherWithRegistry()
			const controller = new AbortController()
			await fileWatcher.initialize(controller.signal)
			controller.abort()
			await mockOnDidChange({ fsPath: path })
			await flushBatch()
			expect(mockEmbedder.createEmbeddings).not.toHaveBeenCalled()
			expect(mockCacheManager.updateHash).not.toHaveBeenCalled()
		})

		it("fires no batch-finished or progress events for a batch whose session was stopped", async () => {
			watcherWithRegistry()
			const controller = new AbortController()
			await fileWatcher.initialize(controller.signal)
			await mockOnDidChange({ fsPath: path })
			const finished = vi.fn()
			const progress = vi.fn()
			fileWatcher.onDidFinishBatchProcessing(finished)
			fileWatcher.onBatchProgressUpdate(progress)
			controller.abort()
			await flushBatch()
			expect(finished).not.toHaveBeenCalled()
			expect(progress).not.toHaveBeenCalledWith(expect.objectContaining({ processedInBatch: 1 }))
		})

		it("fires no processed-file progress when the session stops while a chunk is in flight", async () => {
			watcherWithRegistry()
			const controller = new AbortController()
			let releasePrepare: () => void = () => {}
			vi.spyOn(FilePreparation.prototype, "prepareFile").mockImplementationOnce(
				() =>
					new Promise((resolve) => {
						releasePrepare = () =>
							resolve({ path, status: "local_error", activity: "read", error: new Error("x") })
					}),
			)
			await fileWatcher.initialize(controller.signal)
			const progress = vi.fn()
			fileWatcher.onBatchProgressUpdate(progress)
			await mockOnDidChange({ fsPath: path })
			await flushBatch()
			expect(progress).toHaveBeenCalledWith(expect.objectContaining({ processedInBatch: 0, totalInBatch: 1 }))
			controller.abort()
			releasePrepare()
			await vi.advanceTimersByTimeAsync(0)
			expect(progress).not.toHaveBeenCalledWith(expect.objectContaining({ processedInBatch: 1 }))
		})
	})

	describe("per-workspace circuit breaker", () => {
		const runBatch = async (filePath: string, type: "create" | "delete" = "create", files = 2) => {
			const batchPromise = waitForNextBatch()
			for (let index = 0; index < files; index++) {
				await (type === "delete" ? mockOnDidDelete : mockOnDidCreate)({
					fsPath: index === 0 ? filePath : `${filePath}.peer.ts`,
				})
			}
			await vi.advanceTimersByTimeAsync(60_000)
			return batchPromise
		}
		const breakerEvents = () =>
			vi
				.mocked(TelemetryService.instance.captureEvent)
				.mock.calls.filter(([, props]) => props?.errorType === "circuit_breaker_open")

		it("opens after three batches whose writes all fail and then drops events", async () => {
			await fileWatcher.initialize()
			mockEmbedder.createEmbeddings.mockRejectedValue(new Error("embedder misconfigured"))
			for (let index = 0; index < 3; index++) {
				const summary = await runBatch(`/mock/workspace/src/broken-${index}.ts`)
				expect(summary.circuitBreakerOpen).toBe(index === 2)
			}
			expect(breakerEvents()).toHaveLength(1)
			const calls = mockEmbedder.createEmbeddings.mock.calls.length
			await mockOnDidCreate({ fsPath: "/mock/workspace/src/after.ts" })
			expect(fileWatcher["accumulatedEvents"].size).toBe(0)
			await vi.advanceTimersByTimeAsync(500)
			expect(mockEmbedder.createEmbeddings).toHaveBeenCalledTimes(calls)
		})

		it.each([
			{ name: "removal on a delete event", type: "delete" as const, missing: false, cached: false },
			{
				name: "removal on a change event that finds the file missing",
				type: "change" as const,
				missing: true,
				cached: false,
			},
			{ name: "upsert", type: "create" as const, missing: false, cached: false },
			{ name: "deletion before replacement", type: "change" as const, missing: false, cached: true },
		])("counts a single failed $name as a storage failure", async ({ type, missing, cached }) => {
			await fileWatcher.initialize()
			if (cached) mockCacheManager.getHash.mockReturnValue("previous-hash")
			const storageError = new Error("Vector store unavailable")
			mockVectorStore.deletePointsByFilePath.mockRejectedValue(storageError)
			mockVectorStore.upsertPoints.mockRejectedValue(storageError)
			const prepare = missing
				? vi
						.spyOn(FilePreparation.prototype, "prepareFile")
						.mockImplementation(async (filePath) => ({ path: filePath, status: "missing" }))
				: undefined
			try {
				for (let index = 0; index < 3; index++) {
					const filePath = `/mock/workspace/src/s-${index}.ts`
					const batchPromise = waitForNextBatch()
					await (type === "delete" ? mockOnDidDelete : type === "change" ? mockOnDidChange : mockOnDidCreate)(
						{
							fsPath: filePath,
						},
					)
					await vi.advanceTimersByTimeAsync(60_000)
					const summary = await batchPromise
					expect(summary.processedFiles).toEqual([
						expect.objectContaining({ path: filePath, status: "error" }),
					])
					expect(summary.circuitBreakerOpen).toBe(index === 2)
				}
				if (cached) {
					expect(mockVectorStore.deletePointsByFilePath).toHaveBeenCalled()
					expect(mockEmbedder.createEmbeddings).not.toHaveBeenCalled()
					expect(mockVectorStore.upsertPoints).not.toHaveBeenCalled()
					expect(mockCacheManager.deleteHash).not.toHaveBeenCalled()
					expect(mockCacheManager.updateHash).not.toHaveBeenCalled()
				}
			} finally {
				prepare?.mockRestore()
			}
		})

		it.each([
			{ name: "a single failed embed", files: 1, mixed: false },
			{ name: "a batch with one successful write", files: 2, mixed: true },
		])("does not count $name", async ({ files, mixed }) => {
			await fileWatcher.initialize()
			// The peer file fails by input, so each mixed batch has exactly one success and one error.
			const parse = vi.spyOn(parser, "parseFile").mockImplementation(async (filePath: string) => [
				{
					file_path: filePath,
					identifier: null,
					type: "function",
					content: filePath,
					start_line: 1,
					end_line: 1,
					fileHash: "h",
					segmentHash: `segment-${filePath}`,
				},
			])
			mockEmbedder.createEmbeddings.mockImplementation(async (texts: string[]) => {
				if (mixed && !texts.some((text) => text.endsWith(".peer.ts"))) {
					return { embeddings: texts.map(() => [0.1]) }
				}
				throw new Error("rejected input")
			})
			try {
				for (let index = 0; index < 4; index++) {
					const filePath = `/mock/workspace/src/f-${index}.ts`
					const summary = await runBatch(filePath, "create", files)
					expect(summary.circuitBreakerOpen).toBe(false)
					const statuses = summary.processedFiles.map((result) => result.status).sort()
					expect(statuses).toEqual(mixed ? ["error", "success"] : ["error"])
				}
			} finally {
				parse.mockRestore()
			}
		})

		it("does not count read and parse failures", async () => {
			await fileWatcher.initialize()
			const prepare = vi.spyOn(FilePreparation.prototype, "prepareFile").mockImplementation(async (filePath) => ({
				path: filePath,
				status: "local_error",
				activity: "parse",
				error: new Error("bad"),
			}))
			try {
				for (let index = 0; index < 4; index++) {
					expect((await runBatch(`/mock/workspace/src/p-${index}.ts`)).circuitBreakerOpen).toBe(false)
				}
			} finally {
				prepare.mockRestore()
			}
		})

		it("closes again when the watcher is initialized again", async () => {
			await fileWatcher.initialize()
			mockEmbedder.createEmbeddings.mockRejectedValue(new Error("down"))
			for (let index = 0; index < 3; index++) await runBatch(`/mock/workspace/src/b-${index}.ts`)
			fileWatcher.dispose()
			await fileWatcher.initialize()
			mockEmbedder.createEmbeddings.mockResolvedValue({ embeddings: [[0.1]] })
			const summary = await runBatch("/mock/workspace/src/ok.ts", "create", 1)
			expect(summary.circuitBreakerOpen).toBe(false)
			expect(summary.processedFiles).toEqual([{ path: "/mock/workspace/src/ok.ts", status: "success" }])
		})
	})

	describe("dispose", () => {
		it("should dispose of the watcher when disposed", async () => {
			await fileWatcher.initialize()
			fileWatcher.dispose()

			expect(mockWatcher.dispose).toHaveBeenCalled()
		})

		it("keeps batch events working after dispose and re-initialize (restart)", async () => {
			await fileWatcher.initialize()
			fileWatcher.dispose()
			await fileWatcher.initialize()
			const batchPromise = waitForNextBatch()
			await mockOnDidChange({ fsPath: "/mock/workspace/src/file.ts" })
			await flushBatch()
			const summary = await batchPromise
			expect(summary.processedFiles).toEqual([{ path: "/mock/workspace/src/file.ts", status: "success" }])
		})
	})
})
