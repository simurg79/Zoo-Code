export function isParserAbort(error: unknown): boolean {
	return /Aborted\(|memory access out of bounds/i.test(error instanceof Error ? error.message : String(error))
}
